import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';
import type { Flasher } from '../flasher/flasher';
import { FreeocdTaskTerminal } from '../tasks/task-provider';

suite('Verify task', () => {
  async function run(verify: Flasher['verify']): Promise<{ code: number | void; output: string }> {
    const terminal = new FreeocdTaskTerminal(
      { type: 'freeocd', action: 'verify', file: 'firmware.hex' },
      vscode.TaskScope.Workspace,
      { verify, flash: async () => { throw new Error('Unexpected flash'); }, recover: async () => {} },
      { getCurrent: () => undefined, select: () => { throw new Error('Unexpected target selection'); } }
    );
    let output = '';
    const subscription = terminal.onDidWrite((text) => { output += text; });
    try {
      const exited = new Promise<number | void>((resolve) => terminal.onDidClose(resolve));
      terminal.open();
      const code = await exited;
      return { code, output };
    } finally {
      subscription.dispose();
      terminal.close();
    }
  }

  test('exits successfully on a match', async () => {
    const { code, output } = await run(async () => ({ success: true, mismatches: 0 }));
    assert.equal(code, 0);
    assert.match(output, /Done\./);
  });

  test('reports the mismatch count and exits nonzero', async () => {
    const { code, output } = await run(async () => ({ success: false, mismatches: 2 }));
    assert.equal(code, 1);
    assert.match(output, /2 byte mismatch/);
    assert.doesNotMatch(output, /Done\./);
  });

  test('reports a verify exception and exits nonzero', async () => {
    const { code, output } = await run(async () => { throw new Error('Probe disconnected'); });
    assert.equal(code, 1);
    assert.match(output, /Probe disconnected/);
  });
});
