import * as assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ErrorCode } from '@modelcontextprotocol/sdk/types.js';

suite('Bundled MCP server', () => {
  test('rejects invalid request timeout configuration before starting the server', () => {
    for (const timeout of ['', '0', '-1', '1.5', 'Infinity', 'NaN', '600001']) {
      const result = spawnSync(process.execPath, [join(__dirname, '..', 'mcp-server.js')], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', FREEOCD_IPC_DIR: tmpdir(), FREEOCD_REQUEST_TIMEOUT_MS: timeout },
        encoding: 'utf8',
        timeout: 3000
      });
      assert.equal(result.status, 2, timeout);
      assert.match(result.stderr, /FREEOCD_REQUEST_TIMEOUT_MS must be an integer between 1 and 600000/u);
    }
  });
  test('initializes and lists tools over stdio with an empty IPC directory', async () => {
    const ipcDir = mkdtempSync(join(tmpdir(), 'freeocd-mcp-test-'));
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [join(__dirname, '..', 'mcp-server.js')],
      env: { ELECTRON_RUN_AS_NODE: '1', FREEOCD_IPC_DIR: ipcDir }
    });
    const client = new Client({ name: 'freeocd-test', version: '1.0.0' });

    try {
      await client.connect(transport, { timeout: 5000 });
      const { tools } = await client.listTools(undefined, { timeout: 5000 });
      assert.ok(tools.some((tool) => tool.name === 'describe_capabilities'));
      assert.ok(tools.every((tool) => tool.inputSchema.type === 'object'));
    } finally {
      await client.close();
      rmSync(ipcDir, { recursive: true, force: true });
    }
  });

  test('validates required prompt arguments and rejects corrupt status snapshots over stdio', async () => {
    const ipcDir = mkdtempSync(join(tmpdir(), 'freeocd-mcp-contract-'));
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [join(__dirname, '..', 'mcp-server.js')],
      env: { ELECTRON_RUN_AS_NODE: '1', FREEOCD_IPC_DIR: ipcDir }
    });
    const client = new Client({ name: 'freeocd-test', version: '1.0.0' });
    try {
      await client.connect(transport, { timeout: 5000 });
      const name = 'create_target_from_datasheet';
      await assert.rejects(client.getPrompt({ name }), {
        code: ErrorCode.InvalidParams, message: /mcu_name, datasheet_text/u
      });
      await assert.rejects(client.getPrompt({ name, arguments: { mcu_name: 'Example', datasheet_text: ' ' } }), {
        code: ErrorCode.InvalidParams, message: /datasheet_text/u
      });
      const { messages } = await client.getPrompt({ name, arguments: { mcu_name: 'Example', datasheet_text: 'Register map' } });
      assert.match(JSON.stringify(messages), /Register map/u);
      async function readStatus(): Promise<string> {
        const [status] = (await client.readResource({ uri: 'freeocd://status' })).contents;
        assert.ok(status && 'text' in status);
        return status.text;
      }
      assert.match(String(await readStatus()), /"available": false/u);
      writeFileSync(join(ipcDir, 'status.json'), '{');
      await assert.rejects(readStatus(), { code: ErrorCode.InternalError, message: /status\.json contains invalid JSON/u });
      writeFileSync(join(ipcDir, 'status.json'), '{"available":true}');
      assert.equal(await readStatus(), '{"available":true}');
    } finally {
      await client.close();
      rmSync(ipcDir, { recursive: true, force: true });
    }
  });

  for (const pending of [false, true]) {
    test(pending ? 'cleans up an outstanding bridge request on EOF' : 'exits cleanly when stdin closes after a handshake', async () => {
      const ipcDir = mkdtempSync(join(tmpdir(), 'freeocd-mcp-eof-'));
      const child = spawn(process.execPath, [join(__dirname, '..', 'mcp-server.js')], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', FREEOCD_IPC_DIR: ipcDir, FREEOCD_REQUEST_TIMEOUT_MS: '30000' }
      });
      const lines = createInterface({ input: child.stdout });
      const timeout = AbortSignal.timeout(5000);
      const exited = once(child, 'exit', { signal: timeout });
      try {
        const reply = once(lines, 'line', { signal: timeout });
        child.stdin.write(JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } }
        }) + '\n');
        const [line] = await Promise.race([reply, exited.then(() => { throw new Error('Exited before initialization'); })]);
        assert.ok(JSON.parse(line).result.serverInfo);
        if (pending) {
          child.stdin.write(JSON.stringify({
            jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_targets' }
          }) + '\n');
          while (!readdirSync(ipcDir).some((name) => name.startsWith('request-') && name.endsWith('.json'))) {
            await delay(25, undefined, { signal: timeout });
          }
        }
        child.stdin.end();
        assert.deepEqual(await exited, [0, null]);
        assert.deepEqual(readdirSync(ipcDir), []);
      } finally {
        lines.close();
        if (child.exitCode === null && child.signalCode === null && child.pid) {
          const closed = once(child, 'close');
          child.kill();
          await closed;
        }
        rmSync(ipcDir, { recursive: true, force: true });
      }
    });
  }
});
