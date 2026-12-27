import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { CancelledError } from '../common/errors';
import { OperationLock } from '../common/operation-lock';
import type { FlashProgress } from '../common/types';
import type { DapAdi } from '../dap/dapjs-types';
import { Flasher } from '../flasher/flasher';
import type { PlatformHandler } from '../target/platform-handler';

suite('Flash operation terminal progress', () => {
  const uri = vscode.Uri.file('/firmware.hex');

  for (const mode of ['success', 'write-only', 'mismatch', 'verify-error', 'reset-error', 'cancelled', 'missing'] as const) {
    test(`reports one terminal result for ${mode}`, async () => {
      const phases: FlashProgress[] = [];
      const messages: Array<[string, string]> = [];
      const calls: string[] = [];
      const lock = new OperationLock();
      const token = new vscode.CancellationTokenSource();
      const handler: Pick<PlatformHandler, 'flash' | 'verify' | 'reset'> = {
        async flash(_dap, _data, _address, progress, cancellation) {
          calls.push('write');
          progress(50);
          if (mode === 'cancelled') {
            token.cancel();
            assert.ok(cancellation.isCancelled());
            throw new CancelledError();
          }
        },
        async verify() {
          calls.push('verify');
          assert.ok(phases.every(({ phase }) => phase !== 'done' && phase !== 'error'));
          assert.deepEqual(messages, []);
          if (mode === 'verify-error') { throw new Error('Probe read failed'); }
          return { success: mode !== 'mismatch', mismatches: mode === 'mismatch' ? 1 : 0 };
        },
        async reset() {
          calls.push('reset');
          if (mode === 'reset-error') { throw new Error('Probe reset failed'); }
        }
      };
      const flasher = new Flasher({ lock, getHandler: () => handler as PlatformHandler, getDap: () => ({} as DapAdi) }, {
        withProgress: async (_options, task) => task({ report: () => {} }, token.token),
        showInformationMessage: (message) => messages.push(['info', message]),
        showWarningMessage: (message) => messages.push(['warn', message]),
        showErrorMessage: (message) => messages.push(['error', message])
      });
      flasher.loadHex = async () => {
        if (mode === 'missing') { throw new Error('HEX not found'); }
        return { startAddress: 0, size: 1, data: Uint8Array.of(42) };
      };
      flasher.onDidReportProgress((update) => phases.push(update));
      try {
        const flash = flasher.flash(uri, { verifyAfterFlash: mode !== 'write-only', requestId: mode });
        if (mode === 'success' || mode === 'reset-error' || mode === 'write-only') {
          await flash;
          assert.deepEqual(calls, mode === 'write-only' ? ['write', 'reset'] : ['write', 'verify', 'reset']);
          assert.deepEqual(phases.filter(({ phase }) => phase === 'done' || phase === 'error').map(({ phase }) => phase), ['done']);
          assert.equal(messages[0][0], mode === 'reset-error' ? 'warn' : 'info');
          assert.match(messages[0][1], mode === 'reset-error' ? /verification succeeded, but resetting the target failed/u : /Flash completed successfully/u);
        } else {
          await assert.rejects(flash);
          assert.ok(!calls.includes('reset'));
          assert.deepEqual(phases.filter(({ phase }) => phase === 'done' || phase === 'error').map(({ phase }) => phase), ['error']);
          assert.equal(messages[0][0], mode === 'cancelled' ? 'warn' : 'error');
        }
        assert.equal(messages.length, 1);
        assert.equal(lock.getCurrent(), null);
      } finally {
        flasher.dispose();
        token.dispose();
      }
    });
  }
});
