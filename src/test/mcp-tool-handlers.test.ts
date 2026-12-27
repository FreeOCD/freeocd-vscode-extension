import * as assert from 'node:assert/strict';
import { OperationLock } from '../common/operation-lock';
import { dispatchMcpTool, type McpToolContext } from '../mcp/tool-handlers';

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
