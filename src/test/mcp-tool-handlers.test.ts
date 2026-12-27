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
    let count = 0;
    let select = 0;
    let failApWrite = false;
    let failApRead = false;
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
        count = packet[2];
        if (command === 5 && packet[3] === 8) {
          select = Buffer.from(packet).readUInt32LE(4);
        }
      },
      async read() {
        const request = packets.at(-1)?.[3];
        const status = (failApWrite && request === 0x0d) || (failApRead && request === 0x0f) ? 4 : 1;
        return new DataView(Uint8Array.of(command, ...(command === 5 ? [count, status, 0, 0, 0, 0] : [0])).buffer);
      }
    }, 0);
    const adi = new ADI(proxy);
    const ctx = {
      connection: { isConnected: () => true, getDap: () => ({ adi, proxy }) } as McpToolContext['connection'],
      operationLock
    };
    await call(ctx, 'dap_write_dp', { reg: 8, value: 0 });
    packets.length = 0;
    assert.deepEqual(await call(ctx, 'dap_write_ap', { apNum: 1, regOffset: 0xfc, value: 0x12345678 }), { ok: true });
    assert.equal(select, 0);
    assert.deepEqual(await call(ctx, 'dap_transfer_configure', { idleCycles: 2, waitRetry: 0x1234, matchRetry: 0x5678 }), { ok: true });
    assert.deepEqual(await call(ctx, 'dap_swj_sequence', { bits: 9, sequence: 'aA01' }), { ok: true });
    await call(ctx, 'dap_swj_sequence', { bits: 256, sequence: 'ff'.repeat(32) });
    assert.deepEqual(packets, [
      [5, 0, 1, 8, 0xf0, 0, 0, 1], [5, 0, 1, 0x0d, 0x78, 0x56, 0x34, 0x12],
      [5, 0, 1, 8, 0, 0, 0, 0], [5, 0, 0],
      [4, 2, 0x34, 0x12, 0x78, 0x56], [0x12, 9, 0xaa, 1], [0x12, 0, ...Array<number>(32).fill(255)]
    ]);
    for (const sequence of ['', 'a', 'aazz', 'aa']) {
      await assert.rejects(call(ctx, 'dap_swj_sequence', { bits: 9, sequence }), { code: 'ARG_VALIDATION' });
    }
    await assert.rejects(call(ctx, 'dap_transfer_configure', { idleCycles: 0, waitRetry: 65536, matchRetry: 0 }), { code: 'ARG_VALIDATION' });
    for (const invalid of [
      { apNum: -1 }, { apNum: 256 }, { apNum: 0.5 },
      { regOffset: -4 }, { regOffset: 256 }, { regOffset: 4.5 }, { regOffset: 0xfd }
    ]) {
      await assert.rejects(call(ctx, 'dap_write_ap', { apNum: 0, regOffset: 0, value: 0, ...invalid }), { code: 'ARG_VALIDATION' });
    }
    assert.equal(packets.length, 7);

    await call(ctx, 'dap_write_dp', { reg: 8, value: 0x010000f0 });
    failApWrite = true;
    await assert.rejects(call(ctx, 'dap_write_ap', { apNum: 2, regOffset: 0xfc, value: 0 }), /FAULT/u);
    assert.equal(select, 0);
    await call(ctx, 'dap_write_dp', { reg: 8, value: 0x010000f0 });
    assert.equal(select, 0x010000f0);

    await call(ctx, 'dap_write_dp', { reg: 8, value: 0 });
    assert.equal(await call(ctx, 'dap_read_ap', { apNum: 1, regOffset: 0xfc }), 0);
    assert.equal(select, 0);
    assert.equal(await call(ctx, 'dap_read_mem32', { address: 0 }), 0);
    assert.equal(select, 0);
    failApRead = true;
    await assert.rejects(call(ctx, 'dap_read_ap', { apNum: 1, regOffset: 0xfc }), /FAULT/u);
    assert.equal(select, 0);
    const previousCount = packets.length;
    for (const invalid of [{ apNum: 256 }, { regOffset: 0xfd }, { regOffset: 256 }]) {
      await assert.rejects(call(ctx, 'dap_read_ap', { apNum: 0, regOffset: 0, ...invalid }), { code: 'ARG_VALIDATION' });
    }
    assert.equal(packets.length, previousCount);
  });

  test('rejects unaligned, empty and overflowing MEM-AP ranges before calling ADI', async () => {
    const transfers: number[] = [];
    const adi = {
      readMem32(address: number) { transfers.push(address); return 0; },
      readBytes(address: number) { transfers.push(address); return Uint8Array.of(42); },
      writeBytes(address: number) { transfers.push(address); }
    };
    const ctx = {
      connection: { isConnected: () => true, getDap: () => ({ adi, proxy: {} }) } as unknown as McpToolContext['connection'],
      operationLock: new OperationLock()
    };
    const invalid: Array<[string, Record<string, unknown>]> = [
      ['dap_read_mem16', { address: 1 }],
      ['dap_write_mem16', { address: 1, value: 0 }],
      ['dap_read_mem32', { address: 2 }],
      ['dap_write_mem32', { address: 2, value: 0 }],
      ['dap_read_block', { address: 1023, words: 1 }],
      ['dap_read_block', { address: 0xfffffffc, words: 2 }],
      ['dap_write_block', { address: 0xfffffffc, values: [0, 0] }],
      ['dap_write_block', { address: 0, values: [] }],
      ['dap_read_bytes', { address: 1, length: 0 }],
      ['dap_read_bytes', { address: 0xffffffff, length: 2 }],
      ['dap_write_bytes', { address: 0xffffffff, dataBase64: 'AAA=' }],
      ['dap_write_bytes', { address: 1, dataBase64: '' }]
    ];
    for (const [tool, args] of invalid) {
      await assert.rejects(call(ctx, tool, args), { code: 'ARG_VALIDATION' });
    }
    assert.deepEqual(transfers, []);
    assert.equal(await call(ctx, 'dap_read_mem32', { address: 0xfffffffc }), 0);
    assert.deepEqual(await call(ctx, 'dap_read_bytes', { address: 0xffffffff, length: 1 }), { bytesBase64: 'Kg==', length: 1 });
    await call(ctx, 'dap_write_bytes', { address: 0xffffffff, dataBase64: 'Kg==' });
    assert.deepEqual(transfers, [0xfffffffc, 0xffffffff, 0xffffffff]);
  });

  test('bounds decoded DAP writes and RTT read sizes', async () => {
    const transfers: number[] = [];
    const ctx = {
      connection: {
        isConnected: () => true,
        getDap: () => ({ adi: { writeBytes: (_address: number, bytes: Uint8Array) => transfers.push(bytes.length) } })
      },
      getRtt: () => ({ read: (_id: number, max: number) => { transfers.push(max); return new Uint8Array(); } }),
      operationLock: new OperationLock()
    } as unknown as McpToolContext;
    const write = (size: number) => call(ctx, 'dap_write_bytes', { address: 0, dataBase64: Buffer.alloc(size).toString('base64') });
    await assert.rejects(write(16385), { code: 'ARG_VALIDATION' });
    await assert.rejects(write(50000), { code: 'ARG_VALIDATION' });
    await assert.rejects(call(ctx, 'rtt_read', { maxBytes: 65537 }), { code: 'ARG_VALIDATION' });
    await assert.rejects(call(ctx, 'rtt_read', { maxBytes: 0 }), { code: 'ARG_VALIDATION' });
    assert.deepEqual(transfers, []);
    await write(16384);
    assert.deepEqual(await call(ctx, 'rtt_read', { maxBytes: 65536 }), { bytesBase64: '', length: 0 });
    assert.deepEqual(transfers, [16384, 65536]);
  });

  test('reads the explicit Cortex-M register list and bounds individual register IDs', async () => {
    const { CortexM, CmsisDAP } = require('../dap.umd.js') as DapjsModule;
    const proxy = new CmsisDAP({
      packetSize: 64,
      async open() {},
      async close() {},
      async write() {},
      async read() { return new DataView(new ArrayBuffer(0)); }
    }, 0);
    const original = CortexM.prototype.readCoreRegister;
    const originalWrite = CortexM.prototype.writeCoreRegister;
    const read: number[] = [];
    const written: Array<[number, number]> = [];
    CortexM.prototype.readCoreRegister = async (id: number) => { read.push(id); return id; };
    CortexM.prototype.writeCoreRegister = async (id: number, value: number) => { written.push([id, value]); };
    try {
      const ctx = {
        connection: { isConnected: () => true, getDap: () => ({ proxy }) },
        operationLock: new OperationLock()
      } as unknown as McpToolContext;
      for (const registerId of [-1, 128, 0.5]) {
        await assert.rejects(call(ctx, 'processor_read_core_register', { registerId }), { code: 'ARG_VALIDATION' });
        await assert.rejects(call(ctx, 'processor_write_core_register', { registerId, value: 0 }), { code: 'ARG_VALIDATION' });
      }
      assert.deepEqual(read, []);
      assert.deepEqual(written, []);
      const registers = [...Array.from({ length: 19 }, (_, id) => id), 20];
      assert.deepEqual(await call(ctx, 'processor_read_core_registers', {}), registers);
      assert.equal(await call(ctx, 'processor_read_core_register', { registerId: 20 }), 20);
      assert.deepEqual(read, [...registers, 20]);
      const fpu = [33, 64, 95];
      for (const registerId of fpu) {
        assert.equal(await call(ctx, 'processor_read_core_register', { registerId }), registerId);
        assert.deepEqual(await call(ctx, 'processor_write_core_register', { registerId, value: 42 }), { ok: true });
      }
      assert.deepEqual(read, [...registers, 20, ...fpu]);
      assert.deepEqual(written, fpu.map((id) => [id, 42]));
    } finally {
      CortexM.prototype.readCoreRegister = original;
      CortexM.prototype.writeCoreRegister = originalWrite;
    }
  });

  test('queues overlapping RTT consumers through the cursor update and recovers after a failed read', async () => {
    const base = 0x20000000;
    const ring = base + 0x1000;
    const control = new Uint32Array(12);
    new Uint8Array(control.buffer).set(Buffer.from('SEGGER RTT'));
    control[4] = 1;
    control[7] = ring;
    control[8] = 8;
    let rd = 0;
    let offsetReads = 0;
    let resume!: () => void;
    let entered!: () => void;
    const readStarted = new Promise<void>((resolve) => { entered = resolve; });
    const pause = new Promise<void>((resolve) => { resume = resolve; });
    let failRead = false;
    const rtt = new RttHandler({
      async readBlock(address, count) {
        const offset = (address - base) / 4;
        return control.subarray(offset, offset + count);
      },
      async readMem32(address) {
        if (address === base + 40) { offsetReads++; return rd; }
        return 2;
      },
      async readBytes(address) {
        if (failRead) { failRead = false; throw new Error('Read failed'); }
        return Uint8Array.of(address - ring + 65);
      },
      async writeMem32(_address, value) {
        if (rd === 0) { entered(); await pause; }
        rd = value;
      },
      async writeMem8() { assert.fail('Unexpected write'); }
    });
    assert.equal(await rtt.init(() => true), 1);
    const inFlight = rtt.read(0, 1);
    await readStarted;
    const ctx = { connection: { isConnected: () => true } as McpToolContext['connection'], getRtt: () => rtt };
    const mcpRead = call(ctx, 'rtt_read', { maxBytes: 1 });
    await Promise.resolve();
    assert.equal(offsetReads, 1);
    resume();
    assert.deepEqual(await inFlight, Uint8Array.of(65));
    assert.deepEqual(await mcpRead, { bytesBase64: 'Qg==', length: 1 });
    assert.equal(rd, 2);
    rd = 1;
    failRead = true;
    const failed = assert.rejects(rtt.read(0, 1), /Read failed/u);
    const next = rtt.read(0, 1);
    await failed;
    assert.deepEqual(await next, Uint8Array.of(66));
    assert.deepEqual(await rtt.read(), new Uint8Array());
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
