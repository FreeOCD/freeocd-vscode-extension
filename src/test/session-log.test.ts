import * as assert from 'node:assert/strict';
import { SessionLog } from '../mcp/session-log';

suite('MCP session log capacity', () => {
  test('clamps startup and resize and retains the newest entries', () => {
    const log = new SessionLog(5000);
    for (let i = 0; i < 1002; i++) {
      log.record({ id: String(i), timestamp: '', source: 'mcp', command: '', success: true });
    }
    assert.equal(log.list().length, 1000);
    assert.equal(log.list()[0].id, '2');
    log.setCapacity(NaN);
    assert.equal(log.list().length, 200);
    log.setCapacity(0);
    assert.equal(log.list().length, 10);
    assert.equal(log.list()[0].id, '992');
    assert.equal(log.list().at(-1)?.id, '1001');
    log.clear();
    assert.deepEqual(log.list(), []);
  });
});
