import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';
import type { Flasher } from '../flasher/flasher';
import type { TargetDefinition } from '../common/types';
import { FreeocdTaskTerminal } from '../tasks/task-provider';

suite('Verify task', () => {
  async function run(verify: Flasher['verify']): Promise<{ code: number | void; output: string }> {
    const terminal = new FreeocdTaskTerminal(
      { type: 'freeocd', action: 'verify', file: 'firmware.hex' },
      vscode.TaskScope.Workspace,
      { verify, flash: async () => { throw new Error('Unexpected flash'); }, recover: async () => {} },
      { getCurrent: () => undefined, select: () => { throw new Error('Unexpected target selection'); } }
    );
    let output = '';
    const subscription = terminal.onDidWrite((text) => { output += text; });
    try {
      const exited = new Promise<number | void>((resolve) => terminal.onDidClose(resolve));
      terminal.open();
      const code = await exited;
      return { code, output };
    } finally {
      subscription.dispose();
      terminal.close();
    }
  }

  test('exits successfully on a match', async () => {
    const { code, output } = await run(async () => ({ success: true, mismatches: 0 }));
    assert.equal(code, 0);
    assert.match(output, /Done\./);
  });

  test('reports the mismatch count and exits nonzero', async () => {
    const { code, output } = await run(async () => ({ success: false, mismatches: 2 }));
    assert.equal(code, 1);
    assert.match(output, /2 byte mismatch/);
    assert.doesNotMatch(output, /Done\./);
  });

  test('reports a verify exception and exits nonzero', async () => {
    const { code, output } = await run(async () => { throw new Error('Probe disconnected'); });
    assert.equal(code, 1);
    assert.match(output, /Probe disconnected/);
  });
});

suite('Task target selection', () => {
  for (const change of ['none', 'manual', 'error'] as const) {
    test(`preserves the appropriate target after ${change}`, async () => {
      const previous = { id: 'previous' } as TargetDefinition;
      const temporary = { id: 'temporary' } as TargetDefinition;
      const manual = { id: 'manual' } as TargetDefinition;
      let current = previous;
      const terminal = new FreeocdTaskTerminal(
        { type: 'freeocd', action: 'recover', target: temporary.id },
        vscode.TaskScope.Workspace,
        {
          flash: async () => assert.fail('Unexpected flash'),
          verify: async () => assert.fail('Unexpected verify'),
          recover: async () => {
            assert.equal(current, temporary);
            if (change === 'manual') { current = manual; }
            if (change === 'error') { throw new Error('Recovery failed'); }
          }
        },
        { getCurrent: () => current, select: (id) => (current = id === temporary.id ? temporary : previous) }
      );
      try {
        const exited = new Promise<number | void>((resolve) => terminal.onDidClose(resolve));
        terminal.open();
        assert.equal(await exited, change === 'error' ? 1 : 0);
        assert.equal(current, change === 'manual' ? manual : previous);
      } finally {
        terminal.close();
      }
    });
  }
});
