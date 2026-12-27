import * as assert from 'node:assert/strict';
import { OperationLock } from '../common/operation-lock';
import type { DapjsModule } from '../common/dapjs-loader';
import { dispatchMcpTool, type McpToolContext } from '../mcp/tool-handlers';
import { RttHandler } from '../rtt/rtt-handler';

suite('MCP DAP locking', () => {
  for (const operation of ['FLASH', 'RTT'] as const) {
    test(`rejects a DAP tool without invoking ADI while ${operation} holds the lock`, async () => {
      const operationLock = new OperationLock();
      const token = operationLock.acquireOrThrow(operation, 'test');
      let calls = 0;
      const connection = {
        isConnected: () => true,
        getDap: () => ({ adi: { async readDP() { calls++; } }, proxy: {} })
      };
      const ctx = { connection, operationLock } as unknown as McpToolContext;
      await assert.rejects(dispatchMcpTool(
        { requestId: 'test', tool: 'dap_read_dp', args: { reg: 0 }, timestamp: new Date().toISOString() }, ctx
      ), { code: 'OPERATION_BUSY' });
      assert.equal(calls, 0);
      assert.equal(operationLock.owns(token), true);
    });
  }

  test('holds its token through the DAP call and releases it after success and failure', async () => {
    const operationLock = new OperationLock();
    let fail = false;
    const connection = {
      isConnected: () => true,
      getDap: () => ({ adi: { async readDP() {
        assert.equal(operationLock.getCurrent(), 'DAP');
        if (fail) {
          throw new Error('transfer failed');
        }
        return 21;
      } }, proxy: {} })
    };
    const ctx = { connection, operationLock } as unknown as McpToolContext;
    const call = () => dispatchMcpTool(
      { requestId: 'test', tool: 'dap_read_dp', args: { reg: 0 }, timestamp: new Date().toISOString() }, ctx
    );
    assert.equal(await call(), 21);
    assert.equal(operationLock.isLocked(), false);
    fail = true;
    await assert.rejects(call(), /transfer failed/u);
    assert.equal(operationLock.isLocked(), false);
  });
});

suite('MCP DAP and RTT contracts', () => {
  function call(ctx: Partial<McpToolContext>, tool: string, args: Record<string, unknown>) {
    return dispatchMcpTool(
      { requestId: 'test', tool, args, timestamp: new Date().toISOString() }, ctx as McpToolContext
    );
  }

  test('sends the expected AP and proxy packets using DAP.js', async () => {
    const { CmsisDAP, ADI } = require('../dap.umd.js') as DapjsModule;
    const packets: number[][] = [];
    const operationLock = new OperationLock();
    let command = 0;
    const proxy = new CmsisDAP({
      packetSize: 64,
      async open() {},
      async close() {},
      async write(data) {
        assert.equal(operationLock.getCurrent(), 'DAP');
        assert.ok(ArrayBuffer.isView(data));
        const packet = [...new Uint8Array(data.buffer, data.byteOffset, data.byteLength)];
        packets.push(packet);
        command = packet[0];
      },
      async read() {
        return new DataView(Uint8Array.of(command, ...(command === 5 ? [1, 1, 0, 0, 0, 0] : [0])).buffer);
      }
    }, 0);
    const adi = new ADI(proxy);
    const ctx = {
      connection: { isConnected: () => true, getDap: () => ({ adi, proxy }) } as McpToolContext['connection'],
      operationLock
    };
    assert.deepEqual(await call(ctx, 'dap_write_ap', { apNum: 1, regOffset: 0xfc, value: 0x12345678 }), { ok: true });
    assert.deepEqual(await call(ctx, 'dap_transfer_configure', { idleCycles: 2, waitRetry: 0x1234, matchRetry: 0x5678 }), { ok: true });
    assert.deepEqual(await call(ctx, 'dap_swj_sequence', { bits: 9, sequence: 'aA01' }), { ok: true });
    await call(ctx, 'dap_swj_sequence', { bits: 256, sequence: 'ff'.repeat(32) });
    assert.deepEqual(packets, [
      [5, 0, 1, 8, 0xf0, 0, 0, 1], [5, 0, 1, 0x0d, 0x78, 0x56, 0x34, 0x12],
      [4, 2, 0x34, 0x12, 0x78, 0x56], [0x12, 9, 0xaa, 1], [0x12, 0, ...Array<number>(32).fill(255)]
    ]);
    for (const sequence of ['', 'a', 'aazz', 'aa']) {
      await assert.rejects(call(ctx, 'dap_swj_sequence', { bits: 9, sequence }), { code: 'ARG_VALIDATION' });
    }
    await assert.rejects(call(ctx, 'dap_transfer_configure', { idleCycles: 0, waitRetry: 65536, matchRetry: 0 }), { code: 'ARG_VALIDATION' });
    assert.equal(packets.length, 5);
  });

  test('limits RTT consumption across wrap-around and leaves the remainder in the ring', async () => {
    const base = 0x20000000;
    const ring = base + 0x1000;
    const control = new Uint32Array(1024);
    new Uint8Array(control.buffer).set(Buffer.from('SEGGER RTT'));
    control[4] = 1;
    control[7] = ring;
    control[8] = 8;
    let rd = 6;
    let short = false;
    const reads: [number, number][] = [];
    const rtt = new RttHandler({
      async readBlock(address, words) {
        const offset = (address - base) / 4;
        return control.subarray(offset, offset + words);
      },
      async readMem32(address) { return address === base + 40 ? rd : 2; },
      async readBytes(address, count) {
        reads.push([address - ring, count]);
        return Uint8Array.from({ length: short ? 0 : count }, (_, i) => address - ring + i);
      },
      async writeMem32(address, value) { assert.equal(address, base + 40); rd = value; },
      async writeMem8() { assert.fail('Unexpected byte write'); }
    });
    assert.equal(await rtt.init(() => true), 1);
    const ctx = { connection: { isConnected: () => true } as McpToolContext['connection'], getRtt: () => rtt };
    assert.deepEqual(await call(ctx, 'rtt_read', { maxBytes: 3 }), { bytesBase64: 'BgcA', length: 3 });
    assert.equal(rd, 1);
    short = true;
    await assert.rejects(call(ctx, 'rtt_read', {}), /fewer bytes/u);
    assert.equal(rd, 1);
    short = false;
    assert.deepEqual(await call(ctx, 'rtt_read', {}), { bytesBase64: 'AQ==', length: 1 });
    assert.equal(rd, 2);
    assert.deepEqual(await call(ctx, 'rtt_read', {}), { bytesBase64: '', length: 0 });
    await assert.rejects(call(ctx, 'rtt_read', { maxBytes: 0 }), { code: 'ARG_VALIDATION' });
    assert.deepEqual(reads, [[6, 2], [0, 1], [1, 1], [1, 1]]);
  });
});
