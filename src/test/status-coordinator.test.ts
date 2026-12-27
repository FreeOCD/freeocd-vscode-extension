import * as assert from 'node:assert/strict';
import { OperationLock } from '../common/operation-lock';
import { SessionLog } from '../mcp/session-log';
import { StatusCoordinator } from '../ui/status-coordinator';

suite('StatusCoordinator', () => {
  test('publishes flash.inProgress only while FLASH holds the lock', () => {
    const operationLock = new OperationLock();
    const updates: boolean[] = [];
    const status = new StatusCoordinator({
      connection: { getInfo: () => ({ method: 'hid', state: 'disconnected' }) },
      targets: { getCurrent: () => undefined },
      bridge: { publishStatus: (snapshot) => updates.push(snapshot.flash.inProgress) },
      operationLock,
      sessionLog: new SessionLog(),
      hexUri: () => undefined,
      rttState: () => ({ connected: false, numBufUp: 0, numBufDown: 0 }),
      onPublished: () => {}
    });
    status.publish();
    const flash = operationLock.acquireOrThrow('FLASH', 'test');
    status.publish();
    operationLock.release(flash);
    status.publish();
    operationLock.acquireOrThrow('VERIFY', 'test');
    status.publish();
    assert.deepEqual(updates, [false, true, false, false]);
  });
});
