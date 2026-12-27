import * as assert from 'node:assert/strict';
import { NordicHandler } from '../target/nordic-handler';
import type { TargetDefinition } from '../common/types';
import type { DapAdi } from '../dap/dapjs-types';
import {
  DAP_PORT_ACCESS, DAP_PORT_DEBUG, DAP_TRANSFER_READ, DAP_TRANSFER_WRITE,
  DP_REG_SELECT, DP_REG_RDBUFF, type DapTransferOp
} from '../dap/dap-operations';

const target: TargetDefinition = {
  id: 'nordic/test/chip', name: 'Test chip', platform: 'nordic', cpu: 'test', cputapid: '0x0',
  ctrlAp: { num: 4, idr: '0x1234' },
  flashController: {
    type: 'rramc', base: '0x50000000',
    registers: { config: { offset: '0x500' }, ready: { offset: '0x400' } }
  },
  flash: { address: '0x1000', size: '0x8' }, sram: { address: '0x2000' },
  capabilities: ['flash', 'verify', 'recover']
};
const noop = () => {};
const token = { isCancelled: () => false };
const firmware = Uint8Array.of(1, 2, 3, 4, 5);

function fixture(options: {
  flash?: TargetDefinition['flash'];
  controller?: 'rramc' | 'nvmc';
  block?: () => Uint32Array;
  single?: () => number;
  ready?: number;
  config?: number;
  idr?: number;
  unlocked?: number | null;
} = {}) {
  const definition = {
    ...target,
    flash: options.flash ?? target.flash,
    flashController: { ...target.flashController, type: options.controller ?? 'rramc' }
  };
  let count = 0, bank = 0, lastAddress = 0, eraseTriggers = 0;
  const writes: Uint32Array[] = [];
  const fallbackAddresses: number[] = [];
  const dap = {
    proxy: {
      transferBlock: noop,
      transport: {
        async write(packet: Uint8Array) { count = packet[2]; },
        async read() { return new DataView(Uint8Array.of(5, count, 1).buffer); }
      },
      async transfer([op]: DapTransferOp[]) {
        if (op.port === DAP_PORT_DEBUG && op.mode === DAP_TRANSFER_WRITE && op.register === DP_REG_SELECT) {
          bank = (op.value ?? 0) & 0xf0;
        } else if (op.port === DAP_PORT_ACCESS && op.mode === DAP_TRANSFER_READ) {
          lastAddress = bank + op.register;
        } else if (op.port === DAP_PORT_ACCESS && op.mode === DAP_TRANSFER_WRITE) {
          if (bank + op.register === 4 && op.value === 1) {
            eraseTriggers++;
          }
        } else if (op.port === DAP_PORT_DEBUG && op.mode === DAP_TRANSFER_READ && op.register === DP_REG_RDBUFF) {
          const value = lastAddress === 0xfc ? options.idr ?? 0x1234 :
            lastAddress === 0x08 ? 1 : options.unlocked === null ? undefined : options.unlocked ?? 1;
          return value === undefined ? [] : [value];
        }
        return [];
      }
    },
    async readMem32(address: number) {
      if (address === 0x50000400) {
        return options.ready ?? 1;
      }
      if (address === 0x50000500 || address === 0x50000504) {
        return options.config ?? 1;
      }
      fallbackAddresses.push(address);
      return options.single?.() ?? 0;
    },
    async readBlock() { return options.block?.() ?? Uint32Array.of(0x04030201, 0xffffff05); },
    async writeBlock(_address: number, words: Uint32Array) { writes.push(words); },
    async reconnect() {}
  } as unknown as DapAdi;
  const handler = new NordicHandler(definition);
  return {
    flash: (address = 0x1000, data = firmware) => handler.flash(dap, data, address, noop, token),
    verify: () => handler.verify(dap, firmware, 0x1000, noop, token),
    recover: () => handler.recover(dap, noop, token),
    writes, fallbackAddresses, get eraseTriggers() { return eraseTriggers; }
  };
}

suite('NordicHandler', () => {
  test('verifies matching firmware and reports real byte mismatches', async () => {
    assert.deepEqual(await fixture().verify(), { success: true, mismatches: 0 });
    assert.deepEqual(await fixture({ block: () => Uint32Array.of(0x04030200, 5) }).verify(),
      { success: false, mismatches: 1 });
  });

  for (const count of [0, 1]) {
    test(`rejects a verify response with ${count} of 2 words`, async () => {
      await assert.rejects(fixture({ block: () => new Uint32Array(count) }).verify(),
        { code: 'DAP_TRANSFER', message: new RegExp(`expected 2 words, received ${count}`) });
    });
  }

  test('flashes to the exact padded boundary and falls back to the final word', async () => {
    const f = fixture({ block: () => { throw new Error('block failure'); } });
    await f.flash();
    assert.deepEqual(f.writes, [Uint32Array.of(0x04030201, 0xffffff05)]);
    assert.deepEqual(f.fallbackAddresses, [0x1004]);
  });

  test('rejects flash when neither flush readback confirms the commit', async () => {
    const f = fixture({
      block: () => new Uint32Array(0),
      single: () => { throw new Error('single read failure'); }
    });
    await assert.rejects(f.flash(), /Flash commit could not be confirmed.*single read failure/u);
    assert.equal(f.writes.length, 1);
  });

  for (const controller of ['rramc', 'nvmc'] as const) {
    test(`does not write when ${controller} rejects write mode or never becomes ready`, async () => {
      const wen = fixture({ controller, config: 0 });
      await assert.rejects(wen.flash(), /WEN bit not set/u);
      assert.equal(wen.writes.length, 0);
      const ready = fixture({ controller, ready: 0 });
      await assert.rejects(ready.flash(), /not ready after timeout/u);
      assert.equal(ready.writes.length, 0);
    });
  }

  test('rejects unaligned, empty, and out-of-bounds images before writes', async () => {
    const f = fixture();
    await assert.rejects(f.flash(0x1001), /4-byte aligned/u);
    await assert.rejects(f.flash(0x0ffc), /outside target flash/u);
    await assert.rejects(f.flash(0x1004), /outside target flash/u);
    await assert.rejects(f.flash(0x1000, new Uint8Array(0)), /empty/u);
    assert.deepEqual(f.writes, []);
  });

  test('accepts a target without flash.size but enforces alignment and the 32-bit range', async () => {
    const f = fixture({ flash: { address: '0x1000' } });
    await assert.rejects(f.flash(0x0ffc), /outside target flash/u);
    await assert.rejects(f.flash(0x1001), /4-byte aligned/u);
    await assert.rejects(f.flash(0xfffffffc), /outside target flash/u);
    assert.deepEqual(f.writes, []);
    await f.flash(0xfffffff8);
    assert.deepEqual(f.writes, [Uint32Array.of(0x04030201, 0xffffff05)]);
  });

  test('does not trigger mass erase on a CTRL-AP mismatch', async () => {
    const f = fixture({ idr: 0x5678 });
    await assert.rejects(f.recover(), /Unexpected CTRL-AP IDR.*mass erase aborted/u);
    assert.equal(f.eraseTriggers, 0);
  });

  test('reports recovery success only when the unlock state is verified', async () => {
    const good = fixture();
    await good.recover();
    assert.equal(good.eraseTriggers, 1);
    const missing = fixture({ unlocked: null });
    await assert.rejects(missing.recover(), /could not verify that the device is unlocked/u);
    assert.equal(missing.eraseTriggers, 1);
  });
});
