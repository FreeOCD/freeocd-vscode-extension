import * as assert from 'node:assert/strict';
import { OperationLock } from '../common/operation-lock';
import { StateManager } from '../common/state-manager';
import type { TargetDefinition } from '../common/types';
import type { CmsisDapProxy, CortexMProcessor } from '../dap/dapjs-types';
import { RttSession } from '../rtt/rtt-session';

suite('RTT unsuccessful scan', () => {
  const scanError = new Error('Failed to read RTT header');

  function fixture(wasHalted: boolean | Error, failRead: boolean) {
    const events: string[] = [];
    const lock = new OperationLock();
    let reads = 0;
    const processor = {
      isHalted: async () => {
        if (wasHalted instanceof Error) {
          throw wasHalted;
        }
        return wasHalted;
      },
      softReset: async () => {},
      halt: async () => { events.push('halt'); },
      resume: async () => {
        assert.equal(lock.getCurrent(), 'RTT');
        events.push('resume');
        if (failRead) {
          throw new Error('Resume failed');
        }
      },
      readBlock: async () => {
        events.push('read');
        if (failRead) {
          if (reads++ > 0) {
            throw scanError;
          }
          const header = new Uint32Array(6);
          new Uint8Array(header.buffer).set(Buffer.from('SEGGER RTT'));
          return header;
        }
        return new Uint32Array(6);
      }
    } satisfies Pick<CortexMProcessor, 'isHalted' | 'softReset' | 'halt' | 'resume' | 'readBlock'>;
    const session = new RttSession({
      connection: { isConnected: () => true, getDap: () => ({ proxy: {} as CmsisDapProxy }) },
      targets: { getCurrent: () => ({ id: 'test/family/target' }) as TargetDefinition },
      operationLock: lock,
      stateManager: new StateManager(),
      onSessionChanged: () => {}
    }, () => processor as unknown as CortexMProcessor);
    return { events, lock, processor, session, connect: () => session.connect({ scanRange: 48 }) };
  }

  test('resumes a previously running core before releasing the lock when no signature is found', async () => {
    const { events, lock, connect } = fixture(false, false);
    assert.equal(await connect(), null);
    assert.deepEqual(events, ['halt', 'read', 'resume']);
    assert.equal(lock.getCurrent(), null);
  });

  test('rejects malformed scan ranges before any CPU or memory operation', async () => {
    const { events, lock, processor, session } = fixture(false, false);
    processor.softReset = async () => { events.push('reset'); };
    for (const options of [
      { scanStart: NaN }, { scanStart: -4 }, { scanStart: 1 }, { scanStart: 0x1_0000_0000 },
      { scanRange: 0 }, { scanRange: -1 }, { scanRange: 2.5 },
      { scanStart: 0xffff_fffc, scanRange: 5 }
    ]) {
      await assert.rejects(session.connect(options), { code: 'ARG_VALIDATION' });
      assert.deepEqual(events, []);
      assert.equal(lock.getCurrent(), null);
    }
  });

  test('preserves the scan exception even if restoring the core fails', async () => {
    const { events, lock, connect } = fixture(false, true);
    await assert.rejects(connect(), (err) => err === scanError);
    assert.deepEqual(events, ['halt', 'read', 'read', 'resume']);
    assert.equal(lock.getCurrent(), null);
  });

  test('does not resume a core that was already halted before scanning', async () => {
    const { events, lock, connect } = fixture(true, false);
    assert.equal(await connect(), null);
    assert.deepEqual(events, ['halt', 'read']);
    assert.equal(lock.getCurrent(), null);
  });

  test('does not resume when the pre-scan run state is unknown', async () => {
    const { events, lock, connect } = fixture(new Error('DHCSR read failed'), false);
    assert.equal(await connect(), null);
    assert.deepEqual(events, ['halt', 'read']);
    assert.equal(lock.getCurrent(), null);
  });

  test('resumes on a successful scan and keeps the RTT lock until teardown', async () => {
    const { events, lock, processor, session, connect } = fixture(false, false);
    processor.readBlock = async () => {
      events.push('read');
      if (events.length === 4) {
        return Uint32Array.of(0, 0x20001000, 8, 0, 0, 0);
      }
      const header = new Uint32Array(6);
      new Uint8Array(header.buffer).set(Buffer.from('SEGGER RTT'));
      header[4] = 1;
      return header;
    };
    try {
      const handler = await connect();
      assert.ok(handler?.getState().connected);
      assert.equal(await connect(), handler);
      assert.deepEqual(events, ['halt', 'read', 'read', 'read', 'resume']);
      assert.equal(lock.getCurrent(), 'RTT');
    } finally {
      await session.teardown();
    }
    assert.equal(lock.getCurrent(), null);
  });

  for (const nextOperation of ['FLASH', 'RTT'] as const) {
    test(`does not issue more DAP commands or release the lock after teardown hands it to ${nextOperation}`, async () => {
      const { events, lock, processor, session } = fixture(false, false);
      processor.readBlock = async () => {
        events.push('read');
        await session.teardown();
        assert.ok(lock.tryAcquire(nextOperation, 'next operation'));
        return new Uint32Array(6);
      };
      assert.equal(await session.connect({ scanRange: 0x1000 }), null);
      assert.deepEqual(events, ['halt', 'read']);
      assert.equal(lock.getCurrent(), nextOperation);
      assert.equal(lock.getOwner(), 'next operation');
    });
  }
});
