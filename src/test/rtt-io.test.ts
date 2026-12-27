import * as assert from 'node:assert/strict';
import { RttHandler } from '../rtt/rtt-handler';
import { RttTerminal } from '../rtt/rtt-terminal';

const base = 0x20000000;
const ring = base + 0x200;

function memory(options = { scanBlockSize: 256, scanRange: 256, scanStride: 256 }, start = base) {
  const words = new Uint32Array(256);
  const bytes = new Uint8Array(words.buffer);
  const view = new DataView(words.buffer);
  const reads: [number, number][] = [];
  const transfers: number[][] = [];
  const handler = new RttHandler({
    async readBlock(address, count) {
      reads.push([address - start, count]);
      return words.subarray((address - start) / 4, (address - start) / 4 + count);
    },
    async readMem32(address) { return view.getUint32(address - base, true); },
    async readBytes(address, count) { transfers.push([address, count]); return bytes.slice(address - base, address - base + count); },
    async writeMem8(address, value) { transfers.push([address, value]); },
    async writeMem32(address, value) { transfers.push([address, value]); }
  }, { ...options, scanStartAddress: start });
  return {
    handler, reads, transfers,
    header(offset: number, up: number, down: number) {
      bytes.set(Buffer.from('SEGGER RTT'), offset);
      view.setUint32(offset + 16, up, true);
      view.setUint32(offset + 20, down, true);
    },
    descriptor(offset: number, size: number, wr: number, rd: number) {
      [ring, size, wr, rd].forEach((value, i) => view.setUint32(offset + 4 + i * 4, value, true));
    }
  };
}

suite('RTT control block validation', () => {
  test('allows descriptors past the scan end when they fit in 32-bit memory', async () => {
    const start = 0xffff_ffd0;
    const f = memory({ scanBlockSize: 64, scanRange: 24, scanStride: 64 }, start);
    f.header(0, 1, 0);
    f.descriptor(24, 8, 0, 0);
    assert.equal(await f.handler.init(() => true), 1);
    assert.equal(f.handler.getState().controlBlockAddress, start);
    assert.deepEqual(f.reads, [[0, 6], [0, 6], [24, 6]]);
  });

  test('rejects a descriptor table that would wrap past 32-bit memory', async () => {
    const f = memory({ scanBlockSize: 64, scanRange: 24, scanStride: 64 }, 0xffff_ffd4);
    f.header(0, 1, 0);
    f.descriptor(24, 8, 0, 0);
    assert.equal(await f.handler.init(() => true), -1);
    assert.deepEqual(f.reads, [[0, 6], [0, 6]]);
  });

  test('clamps final scan and ignores a candidate whose header would leave the range', async () => {
    const f = memory({ scanBlockSize: 64, scanRange: 83, scanStride: 64 });
    f.header(68, 1, 0);
    assert.equal(await f.handler.init(() => true), -1);
    assert.deepEqual(f.reads, [[0, 16], [64, 4]]);
  });

  test('skips reads when the scan range contains less than one word', async () => {
    const f = memory({ scanBlockSize: 64, scanRange: 3, scanStride: 64 });
    assert.equal(await f.handler.init(() => true), -1);
    assert.deepEqual(f.reads, []);
  });
  test('skips unaligned, oversized, empty and invalid candidates within the same scan block', async () => {
    const f = memory();
    f.header(1, 1, 0);
    f.header(32, 0xffffffff, 0);
    f.header(56, 0, 1000000);
    f.header(80, 0, 0);
    f.header(104, 1, 0);
    f.descriptor(128, 0, 0, 0);
    f.header(152, 1, 0);
    f.descriptor(176, 8, 0, 0);
    assert.equal(await f.handler.init(() => true), 1);
    assert.equal(f.handler.getState().controlBlockAddress, base + 152);
    assert.deepEqual(f.reads, [[0, 64], [32, 6], [56, 6], [80, 6], [104, 6], [128, 6], [152, 6], [176, 6]]);
  });

  test('a block with no valid descriptors cannot establish a session', async () => {
    const f = memory();
    f.header(0, 1, 1);
    f.descriptor(24, 8, 8, 0);
    f.descriptor(48, 8, 0, 8);
    assert.equal(await f.handler.init(() => true), -1);
    assert.equal(f.handler.getState().connected, false);
    assert.deepEqual(f.transfers, []);
  });

  test('validates live ring offsets before any transfer or pointer update', async () => {
    const f = memory();
    f.header(0, 1, 2);
    f.descriptor(24, 8, 1, 0);
    f.descriptor(48, 8, 0, 7);
    assert.equal(await f.handler.init(() => true), 3);
    f.descriptor(24, 8, 8, 0);
    f.descriptor(48, 8, 0, 9);
    await assert.rejects(f.handler.read(), /Invalid RTT up buffer/u);
    await assert.rejects(f.handler.write(Uint8Array.of(42)), /Invalid RTT down buffer/u);
    await assert.rejects(f.handler.write(Uint8Array.of(42), 1), /Invalid RTT down buffer/u);
    assert.deepEqual(f.transfers, []);
    f.descriptor(48, 8, 7, 2);
    assert.equal(await f.handler.write(Uint8Array.of(12, 34)), 2);
    assert.deepEqual(f.transfers, [[ring + 7, 12], [ring, 34], [base + 60, 1]]);
  });
});

suite('RTT polling configuration', () => {
  test('clamps startup and live changes without opening a second terminal', () => {
    const delays: number[] = [];
    let clears = 0;
    const start = global.setInterval;
    const stop = global.clearInterval;
    global.setInterval = ((_callback: () => void, delay: number) => {
      delays.push(delay);
      return {};
    }) as typeof setInterval;
    global.clearInterval = () => { clears++; };
    const terminal = new RttTerminal(memory().handler, -1);
    try {
      terminal.open();
      terminal.setPollingInterval(100000);
      terminal.setPollingInterval(0);
      terminal.setPollingInterval(NaN);
      terminal.setPollingInterval(100);
      assert.deepEqual(delays, [10, 5000, 10, 100]);
      assert.equal(clears, 3);
      terminal.close();
      terminal.setPollingInterval(1000);
      assert.equal(delays.length, 4);
      assert.equal(clears, 4);
    } finally {
      terminal.dispose();
      global.setInterval = start;
      global.clearInterval = stop;
    }
  });
});

suite('RTT terminal I/O', () => {
  test('polls single-flight and discards the pending output after close', async () => {
    let resolve!: (value: Uint8Array) => void;
    let reads = 0;
    const pending = new Promise<Uint8Array>((done) => { resolve = done; });
    const terminal = new RttTerminal({
      read: () => { reads++; return pending; }
    } as unknown as RttHandler);
    const output: string[] = [];
    terminal.onDidWrite((text) => output.push(text));
    try {
      const poll = terminal['pollOnce']();
      await terminal['pollOnce']();
      assert.equal(reads, 1);
      terminal.close();
      terminal.handleInput('ignored');
      resolve(Uint8Array.of(65));
      await poll;
      await terminal['pollOnce']();
      assert.equal(reads, 1);
      assert.deepEqual(output, []);
    } finally {
      terminal.dispose();
    }
  });

  test('streams UTF-8 and preserves split CRLF while encoding input', async () => {
    const chunks = [Uint8Array.of(0xe3), Uint8Array.of(0x81, 0x82, 13), Uint8Array.of(10, 10)];
    const writes: Uint8Array[] = [];
    const terminal = new RttTerminal({
      async read() { return chunks.shift() ?? new Uint8Array(); },
      async write(bytes: Uint8Array) { writes.push(bytes); return bytes.length; }
    } as unknown as RttHandler);
    const output: string[] = [];
    terminal.onDidWrite((text) => output.push(text));
    try {
      terminal.handleInput('あ😀\r');
      assert.deepEqual(output.splice(0), ['あ😀\r\n']);
      await terminal['pollOnce']();
      assert.deepEqual(output, []);
      await terminal['pollOnce']();
      await terminal['pollOnce']();
      assert.deepEqual(output, ['あ\r', '\n\r\n']);
      assert.deepEqual(writes, [new TextEncoder().encode('あ😀\n')]);
    } finally {
      terminal.dispose();
    }
  });
});
