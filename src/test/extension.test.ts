import * as assert from 'assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as vscode from 'vscode';

suite('Extension activation', () => {
  test('Extension is present', () => {
    const ext = vscode.extensions.getExtension('FreeOCD.freeocd-extension');
    assert.ok(ext, 'Extension should be registered');
  });

  test('Extension activates without error', async () => {
    const ext = vscode.extensions.getExtension('FreeOCD.freeocd-extension');
    if (ext && !ext.isActive) {
      await ext.activate();
    }
    assert.ok(ext?.isActive, 'Extension should be active after activate()');
  });

  test('registers every contributed command in the test workspace', async () => {
    assert.ok(vscode.workspace.workspaceFolders?.length);
    const ext = vscode.extensions.getExtension('FreeOCD.freeocd-extension');
    assert.ok(ext);
    await ext.activate();

    const manifest = JSON.parse(readFileSync(join(ext.extensionPath, 'package.json'), 'utf8')) as {
      contributes: { commands: { command: string }[] };
    };
    const expected = manifest.contributes.commands.map(({ command }) => command);
    assert.equal(expected.length, 17);
    const registered = new Set(await vscode.commands.getCommands(true));
    assert.deepStrictEqual(expected.filter((command) => !registered.has(command)), []);
  });
});
