import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { McpBridge } from '../mcp/mcp-bridge';
import { SessionLog } from '../mcp/session-log';

function fixture() {
  const completions: ((error?: Error) => void)[] = [];
  const watchers: { disposed: boolean }[] = [];
  const bridge = new McpBridge(vscode.Uri.file('/mcp-watcher-test'), new SessionLog(), {
    createDirectory: () => new Promise<void>((resolve, reject) => completions.push((error) => {
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    })),
    createFileSystemWatcher: () => {
      const state = { disposed: false };
      watchers.push(state);
      const event: vscode.Event<vscode.Uri> = () => new vscode.Disposable(() => {});
      return {
        ignoreCreateEvents: false,
        ignoreChangeEvents: false,
        ignoreDeleteEvents: false,
        onDidCreate: event,
        onDidChange: event,
        onDidDelete: event,
        dispose: () => { state.disposed = true; }
      };
    }
  });
  return { bridge, completions, watchers };
}

suite('McpBridge watcher lifecycle', () => {
  for (const stop of ['disable', 'dispose'] as const) {
    test(`does not install a watcher after ${stop} during directory creation`, async () => {
      const { bridge, completions, watchers } = fixture();
      const activation = bridge.activate(async () => null);
      if (stop === 'disable') {
        bridge.setEnabled(false);
      } else {
        bridge.dispose();
      }
      completions[0]();
      await activation;
      assert.deepEqual(watchers, []);
      bridge.dispose();
    });
  }

  test('installs only the current watcher when starts overlap, and disposes it', async () => {
    const { bridge, completions, watchers } = fixture();
    const first = bridge.activate(async () => null);
    bridge.setEnabled(false);
    bridge.setEnabled(true);
    bridge.setEnabled(true);
    const second = bridge.activate(async () => null);
    assert.equal(completions.length, 2);
    completions[1]();
    await second;
    completions[0]();
    await first;
    assert.deepEqual(watchers, [{ disposed: false }]);
    bridge.dispose();
    assert.deepEqual(watchers, [{ disposed: true }]);
  });

  test('surfaces a directory failure and permits retry', async () => {
    const { bridge, completions, watchers } = fixture();
    const failed = bridge.activate(async () => null);
    completions[0](new Error('directory unavailable'));
    await assert.rejects(failed, /directory unavailable/u);
    assert.deepEqual(watchers, []);
    const retry = bridge.activate(async () => null);
    completions[1]();
    await retry;
    assert.deepEqual(watchers, [{ disposed: false }]);
    bridge.dispose();
  });
});
