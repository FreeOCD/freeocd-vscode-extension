import * as assert from 'node:assert/strict';
import { ConnectionManager } from '../connection/connection-manager';
import type { DapjsTransport, TransportBackend } from '../transport/transport-interface';

const probe = { vendorId: 1, productId: 2, path: '/test/probe' };

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function fixture(stage?: 'backend' | 'transport' | 'adi', fail = false) {
  const entered = deferred();
  const pending = deferred();
  let closed = 0;
  async function pause(current: typeof stage): Promise<void> {
    if (stage === current) {
      entered.resolve();
      await pending.promise;
      if (fail) {
        throw new Error('initialization failed');
      }
    }
  }
  const transport: DapjsTransport = {
    packetSize: 64,
    open: () => pause('transport'),
    async close() { closed++; },
    async read() { throw new Error('unexpected read'); },
    async write() { throw new Error('unexpected write'); }
  };
  const backend: TransportBackend = {
    method: 'hid',
    displayName: 'Test HID',
    async list() { return [probe]; },
    async open() { await pause('backend'); return transport; }
  };
  const dapjs = {
    CmsisDAP: class { async disconnect() {} },
    ADI: class { connect() { return pause('adi'); } }
  } as unknown as ReturnType<NonNullable<ConstructorParameters<typeof ConnectionManager>[1]>>;
  const connection = new ConnectionManager(backend, () => dapjs);
  const states: string[] = [];
  connection.on('stateChanged', (info) => states.push(info.state));
  return { connection, entered, pending, states, get closed() { return closed; } };
}

suite('ConnectionManager', () => {
  for (const stage of ['backend', 'transport', 'adi'] as const) {
    test(`closes a connection cancelled during ${stage} open`, async () => {
      const f = fixture(stage);
      const connect = f.connection.connect(probe);
      const rejected = assert.rejects(connect, { code: 'CANCELLED' });
      await f.entered.promise;
      await f.connection.disconnect();
      assert.equal(f.connection.getInfo().state, 'disconnected');
      assert.equal(f.closed, stage === 'backend' ? 0 : 1, 'close any available handle before init settles');
      f.pending.resolve();
      await rejected;
      assert.equal(f.closed, 1);
      assert.deepEqual(f.states, ['connecting', 'disconnected']);
    });
  }

  test('publishes only a fully initialized connection and closes it on disconnect', async () => {
    const f = fixture();
    await f.connection.connect(probe);
    assert.equal(f.connection.isConnected(), true);
    await f.connection.disconnect();
    assert.equal(f.closed, 1);
    assert.deepEqual(f.states, ['connecting', 'connected', 'disconnected']);
  });

  test('closes the handle after initialization fails', async () => {
    const f = fixture('adi', true);
    const rejected = assert.rejects(f.connection.connect(probe), /initialization failed/u);
    await f.entered.promise;
    f.pending.resolve();
    await rejected;
    assert.equal(f.closed, 1);
    assert.deepEqual(f.states, ['connecting', 'error']);
  });
});
