import * as assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

suite('Bundled MCP server', () => {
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
});
