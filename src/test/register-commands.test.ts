import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { createFlashAndRttCommands } from '../commands/register-commands';
import type { RttHandler } from '../rtt/rtt-handler';

suite('Auto-flash and RTT commands', () => {
  function fixture(autoOpen = true, outcome: 'found' | 'missing' | 'error' = 'found') {
    let connected = false;
    let enabled = false;
    let hex: vscode.Uri | undefined;
    const calls: unknown[] = [];
    const messages: string[] = [];
    const settings: Record<string, unknown> = { 'rtt.autoOpenTerminal': autoOpen, 'rtt.pollingInterval': 222 };
    const commands = createFlashAndRttCommands({
      hexUriFromConfig: () => hex,
      refreshFlasherTree: () => calls.push('refresh'),
      autoFlash: { update: async (uri) => { calls.push(uri); } },
      rttSession: {
        isConnected: () => connected,
        openTerminal: (interval) => { calls.push(interval); },
        async connect() {
          calls.push('connect');
          if (outcome === 'error') { throw new Error('Probe disconnected'); }
          connected = outcome === 'found';
          return connected ? { getState: () => ({ numBufUp: 1, numBufDown: 0 }) } as RttHandler : null;
        }
      }
    }, (err) => messages.push(String(err)), {
      getConfiguration: () => ({
        get<T>(key: string): T { return (key === 'autoFlash.enabled' ? enabled : settings[key]) as T; },
        update: async (_key: string, value: boolean) => { enabled = value; calls.push(value); },
        has: () => false,
        inspect: () => undefined
      }),
      asRelativePath: () => 'firmware.hex',
      showInformationMessage: (message) => messages.push(message),
      showWarningMessage: (message) => messages.push(message)
    });
    return { commands, calls, messages, setHex: (uri: vscode.Uri) => { hex = uri; }, isEnabled: () => enabled };
  }

  for (const autoOpen of [true, false]) {
    test(`opens exactly once per explicit command with auto-open=${autoOpen}`, async () => {
      const f = fixture(autoOpen);
      await f.commands.openRttTerminal();
      assert.deepEqual(f.calls, ['connect', 222]);
      await f.commands.openRttTerminal();
      assert.deepEqual(f.calls, ['connect', 222, 222]);
      assert.deepEqual(f.messages, ['RTT connected (1 up, 0 down buffers).']);

      const direct = fixture(autoOpen);
      await direct.commands.connectRtt();
      assert.deepEqual(direct.calls, autoOpen ? ['connect', 222] : ['connect']);
    });
  }

  for (const outcome of ['missing', 'error'] as const) {
    test(`does not open a new terminal when discovery returns ${outcome}`, async () => {
      const f = fixture(true, outcome);
      await f.commands.openRttTerminal();
      assert.deepEqual(f.calls, ['connect']);
      assert.match(f.messages[0], outcome === 'missing' ? /not found/u : /Probe disconnected/u);
    });
  }

  test('requires a HEX file to enable auto-flash, and keeps setting, watcher and message in sync', async () => {
    const f = fixture();
    await f.commands.toggleAutoFlash();
    assert.equal(f.isEnabled(), false);
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.messages, ['Select a HEX file before enabling auto-flash.']);

    const hex = vscode.Uri.file('/firmware.hex');
    f.setHex(hex);
    await f.commands.toggleAutoFlash();
    assert.equal(f.isEnabled(), true);
    assert.deepEqual(f.calls, [true, hex, 'refresh']);
    await f.commands.toggleAutoFlash();
    assert.equal(f.isEnabled(), false);
    assert.deepEqual(f.calls, [true, hex, 'refresh', false, undefined, 'refresh']);
    assert.deepEqual(f.messages.slice(1), ['Auto-flash enabled for firmware.hex', 'Auto-flash disabled.']);
  });
});
