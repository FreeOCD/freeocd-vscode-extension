import * as assert from 'node:assert/strict';
import type { HID } from 'node-hid';
import { HidTransport } from '../transport/hid-transport';

function fixture(readTimeout?: number) {
  let callback: ((error: Error | null, data: number[]) => void) | undefined;
  let failClose = false;
  const writes: number[][] = [];
  const events: string[] = [];
  const device = {
    read(cb: typeof callback) { callback = cb; },
    close() {
      events.push('close');
      if (callback || failClose) {
        throw new Error(callback ? 'read is still running' : 'close failed');
      }
    },
    pause() { events.push('pause'); },
    write(bytes: number[]) { writes.push(bytes); return bytes.length; }
  };
  const transport = new HidTransport(device as unknown as HID, () => {
    events.push('reopen');
    return device as unknown as HID;
  }, readTimeout);
  return {
    transport, writes, events,
    failClose(value: boolean) { failClose = value; },
    finish(error: Error | null, bytes: number[] = []) {
      const cb = callback;
      assert.ok(cb);
      callback = undefined;
      cb(error, bytes);
    }
  };
}

suite('HidTransport', () => {
  test('interrupts a pending read, retries native close, and serializes reopening', async () => {
    const f = fixture();
    const read = f.transport.read();
    const rejected = assert.rejects(read, /interrupted/u);
    await assert.rejects(f.transport.read(), /already in progress/u);
    const close = f.transport.close();
    const otherClose = f.transport.close();
    const open = f.transport.open();
    await Promise.resolve();
    assert.deepEqual(f.events, ['close', 'pause']);
    await assert.rejects(f.transport.write(Uint8Array.of(1)), /closed or closing/u);
    f.finish(new Error('interrupted'));
    await Promise.all([rejected, close, otherClose, open]);
    assert.deepEqual(f.events, ['close', 'pause', 'close', 'reopen']);
    const next = f.transport.read();
    f.finish(null, [1, 2]);
    assert.equal((await next).getUint8(1), 2);
  });

  test('a silent probe is interrupted at the deadline without closing its handle', async () => {
    const f = fixture(5);
    const read = f.transport.read();
    const rejected = assert.rejects(read, /timed out/u);
    while (!f.events.includes('pause')) {
      await new Promise<void>((resolve) => setTimeout(resolve, 1));
    }
    f.finish(new Error('interrupted'));
    await rejected;
    assert.deepEqual(f.events, ['pause']);
    await f.transport.write(Uint8Array.of(1));
    const next = f.transport.read();
    f.finish(null, [2]);
    assert.equal((await next).getUint8(0), 2);
    await f.transport.close();
    assert.deepEqual(f.events, ['pause', 'close']);
  });

  test('a failed close is surfaced and can be retried', async () => {
    const f = fixture();
    f.failClose(true);
    await assert.rejects(f.transport.close(), /close failed/u);
    f.failClose(false);
    await f.transport.close();
    assert.deepEqual(f.events, ['close', 'close']);
  });

  test('rejects empty and oversized payloads, but pads valid views for the platform', async () => {
    const f = fixture();
    await assert.rejects(f.transport.write(new Uint8Array()), /got 0/u);
    await assert.rejects(f.transport.write(new Uint8Array(65)), /got 65/u);
    const payload = Uint8Array.of(1, 2, 3).subarray(1, 2);
    await f.transport.write(payload);
    await f.transport.write(new Uint8Array(64).fill(7));
    const reportId = process.platform === 'win32' ? [0] : [];
    assert.deepEqual(f.writes, [
      [...reportId, 2, ...Array<number>(63).fill(0)],
      [...reportId, ...Array<number>(64).fill(7)]
    ]);
  });
});
