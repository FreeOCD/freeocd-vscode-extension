import * as assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { targetDefinitionJsonSchema, targetDefinitionSchema } from '../target/target-schema';

const { validateTargets } = require('../../scripts/validate-targets.js') as {
  validateTargets(root: string): { errors: string[] };
};

suite('Target validation parity', () => {
  const id = 'test/family/target';
  const target = {
    id, name: 'Target', platform: 'test', cpu: 'cortex-m4', cputapid: '0x1',
    flashController: { type: 'test', base: '0x1', registers: {} },
    flash: { address: '0x0' }, sram: { address: '0x20000000' }, capabilities: ['flash']
  };
  const validateJsonSchema = new AjvJsonSchemaValidator().getValidator(targetDefinitionJsonSchema());
  let root: string;
  function write(file: string, data: unknown): void {
    const destination = join(root, file);
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, JSON.stringify(data));
  }

  setup(() => {
    root = mkdtempSync(join(tmpdir(), 'freeocd-target-test-'));
    write(`${id}.json`, target);
    write('index.json', { targets: [id] });
    write('probe-filters.json', { vendorIds: [{ vid: '0xABCD' }] });
  });
  teardown(() => rmSync(root, { recursive: true, force: true }));

  for (const [label, definition, valid] of [
    ['valid definitions with extension fields', { ...target, customField: true }, true],
    ['empty names', { ...target, name: '' }, false],
    ['legacy USB filters', { ...target, usbFilters: [] }, false],
    ['missing registers', { ...target, flashController: { type: 'test', base: '0x1' } }, false],
    ['invalid register offsets', { ...target, flashController: { ...target.flashController, registers: { config: {} } } }, false],
    ['empty capability lists', { ...target, capabilities: [] }, false],
    ['incomplete access ports', { ...target, accessPort: { type: 'mem-ap' } }, false]
  ] as const) {
    test(`agrees on ${label}`, () => {
      write(`${id}.json`, definition);
      assert.equal(targetDefinitionSchema.safeParse(definition).success, valid);
      assert.equal(validateJsonSchema(definition).valid, valid);
      const { errors } = validateTargets(root);
      assert.equal(errors.length === 0, valid, errors.join('\n'));
    });
  }

  test('rejects a mismatched file ID and an unresolved index entry', () => {
    write(`${id}.json`, { ...target, id: 'test/family/other' });
    write('index.json', { targets: ['test/family/missing'] });
    const { errors } = validateTargets(root);
    assert.match(errors.join('\n'), /does not match its path/);
    assert.match(errors.join('\n'), /no valid target definition/);
  });

  test('rejects empty, invalid, and duplicate probe filters', () => {
    write('probe-filters.json', { vendorIds: [] });
    assert.match(validateTargets(root).errors.join('\n'), /non-empty array/);
    write('probe-filters.json', { vendorIds: [{ vid: '0xABCD' }, { vid: '0xabcd' }, { vid: '0x10000' }] });
    assert.match(validateTargets(root).errors.join('\n'), /duplicate VID/);
    assert.match(validateTargets(root).errors.join('\n'), /invalid 16-bit VID/);
  });
});
