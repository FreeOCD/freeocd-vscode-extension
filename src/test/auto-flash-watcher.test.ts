import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { AutoFlashWatcher } from '../flasher/auto-flash-watcher';

suite('Auto-flash confirmation', () => {
  function fixture() {
    const callbacks: Array<() => void> = [];
    const onDidChange = new vscode.EventEmitter<vscode.Uri>();
    const onDidCreate = new vscode.EventEmitter<vscode.Uri>();
    const onDidDelete = new vscode.EventEmitter<vscode.Uri>();
    const flashEvents: vscode.Uri[] = [];
    const uri = vscode.Uri.joinPath(vscode.workspace.workspaceFolders![0].uri, 'firmware.hex');
    const watcher = new AutoFlashWatcher(
      { flash: async (file) => { flashEvents.push(file); } },
      async (_message, yes) => new Promise<string>((resolve) => callbacks.push(() => resolve(yes))),
      () => ({
        ignoreCreateEvents: false,
        ignoreChangeEvents: false,
        ignoreDeleteEvents: true,
        onDidChange: onDidChange.event,
        onDidCreate: onDidCreate.event,
        onDidDelete: onDidDelete.event,
        dispose() {
          onDidChange.dispose();
          onDidCreate.dispose();
          onDidDelete.dispose();
        }
      })
    );
    return { watcher, uri, callbacks, onDidChange, flashEvents };
  }

  for (const action of ['disable', 'dispose', 'new change', 'approve'] as const) {
    test(`handles confirmation after ${action}`, async () => {
      const { watcher, uri, callbacks, onDidChange, flashEvents } = fixture();
      try {
        await watcher.update(uri);
        onDidChange.fire(uri);
        assert.equal(callbacks.length, 1);
        if (action === 'disable') {
          await watcher.update(undefined);
        } else if (action === 'dispose') {
          watcher.dispose();
        } else if (action === 'new change') {
          onDidChange.fire(uri);
          assert.equal(callbacks.length, 2);
        }
        callbacks[0]();
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.deepEqual(flashEvents, action === 'approve' ? [uri] : []);
        if (action === 'new change') {
          callbacks[1]();
          await new Promise<void>((resolve) => setImmediate(resolve));
          assert.deepEqual(flashEvents, [uri]);
        }
      } finally {
        watcher.dispose();
      }
    });
  }
});
