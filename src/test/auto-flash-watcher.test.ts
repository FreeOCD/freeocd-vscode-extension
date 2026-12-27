import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { setTimeout as delay } from 'node:timers/promises';
import { AutoFlashWatcher } from '../flasher/auto-flash-watcher';

suite('Auto-flash confirmation', () => {
  function fixture(flash?: () => Promise<void>) {
    const callbacks: Array<() => void> = [];
    const onDidChange = new vscode.EventEmitter<vscode.Uri>();
    const onDidCreate = new vscode.EventEmitter<vscode.Uri>();
    const onDidDelete = new vscode.EventEmitter<vscode.Uri>();
    const flashEvents: vscode.Uri[] = [];
    const uri = vscode.Uri.joinPath(vscode.workspace.workspaceFolders![0].uri, 'firmware.hex');
    const watcher = new AutoFlashWatcher(
      { flash: async (file) => { flashEvents.push(file); await flash?.(); } },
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
      }),
      1
    );
    return { watcher, uri, callbacks, onDidChange, onDidCreate, flashEvents };
  }

  async function waitFor(predicate: () => boolean): Promise<void> {
    for (let attempt = 0; attempt < 100 && !predicate(); attempt++) {
      await delay(5);
    }
    assert.ok(predicate(), 'Timed out waiting for auto-flash');
  }

  for (const action of ['disable', 'dispose', 'new change', 'approve'] as const) {
    test(`handles confirmation after ${action}`, async () => {
      const { watcher, uri, callbacks, onDidChange, flashEvents } = fixture();
      try {
        await watcher.update(uri);
        onDidChange.fire(uri);
        await waitFor(() => callbacks.length === 1);
        assert.equal(callbacks.length, 1);
        if (action === 'disable') {
          await watcher.update(undefined);
        } else if (action === 'dispose') {
          watcher.dispose();
        } else if (action === 'new change') {
          onDidChange.fire(uri);
          await waitFor(() => callbacks.length === 2);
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

  test('debounces create/change bursts and runs one follow-up after a failed flash', async () => {
    let fail!: (error: Error) => void;
    const firstFlash = new Promise<void>((_resolve, reject) => { fail = reject; });
    let flashes = 0;
    const { watcher, uri, callbacks, onDidChange, onDidCreate, flashEvents } = fixture(async () => {
      if (++flashes === 1) {
        await firstFlash;
      }
    });
    try {
      await watcher.update(uri);
      onDidCreate.fire(uri);
      onDidChange.fire(uri);
      onDidChange.fire(uri);
      assert.equal(callbacks.length, 0);
      await waitFor(() => callbacks.length === 1);
      callbacks[0]();
      await waitFor(() => flashes === 1);
      onDidChange.fire(uri);
      onDidCreate.fire(uri);
      await delay(15);
      assert.equal(callbacks.length, 1);
      fail(new Error('First flash failed'));
      await waitFor(() => callbacks.length === 2);
      callbacks[1]();
      await waitFor(() => flashes === 2);
      assert.deepEqual(flashEvents, [uri, uri]);
    } finally {
      watcher.dispose();
    }
  });
});
