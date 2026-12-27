/*
 * SPDX-License-Identifier: BSD-3-Clause
 * SPDX-FileCopyrightText: Copyright (c) 2026, FreeOCD. All Rights Reserved.
 */

/**
 * Watches the currently selected `.hex` file and (optionally) re-flashes on
 * change. Uses `vscode.workspace.createFileSystemWatcher` with a
 * `RelativePattern` so remote / WSL / devcontainer workspaces work.
 */

import * as vscode from 'vscode';
import type { Flasher } from './flasher';
import { log } from '../common/logger';

const DEBOUNCE_MS = 200;

export class AutoFlashWatcher {
  private watcher: vscode.FileSystemWatcher | undefined;
  private disposed = false;
  private currentUri: vscode.Uri | undefined;
  private generation = 0;
  private debounce: ReturnType<typeof setTimeout> | undefined;
  private pending: { uri: vscode.Uri; generation: number } | undefined;
  private flashing = false;

  constructor(
    private readonly flasher: Pick<Flasher, 'flash'>,
    private readonly confirmFlash = (message: string, yes: string, no: string) =>
      vscode.window.showInformationMessage(message, yes, no),
    private readonly createWatcher = (pattern: vscode.RelativePattern) =>
      vscode.workspace.createFileSystemWatcher(pattern, false, false, true),
    private readonly debounceMs = DEBOUNCE_MS
  ) {}

  public dispose(): void {
    this.disposed = true;
    this.generation++;
    this.clearPending();
    this.watcher?.dispose();
    this.watcher = undefined;
  }

  public getUri(): vscode.Uri | undefined {
    return this.currentUri;
  }

  /**
   * (Re)configure the watcher. Pass `undefined` to stop watching.
   */
  public async update(uri: vscode.Uri | undefined): Promise<void> {
    this.generation++;
    this.clearPending();
    this.watcher?.dispose();
    this.watcher = undefined;
    this.currentUri = uri;

    if (this.disposed || !uri) {
      log.info('Auto-flash disabled.');
      return;
    }

    const folder = vscode.workspace.getWorkspaceFolder(uri);
    const pattern = folder
      ? new vscode.RelativePattern(folder, vscode.workspace.asRelativePath(uri, false))
      : new vscode.RelativePattern(vscode.Uri.joinPath(uri, '..'), basename(uri));

    const watcher = this.createWatcher(pattern);
    this.watcher = watcher;
    watcher.onDidChange(() => this.onChange(uri, watcher));
    watcher.onDidCreate(() => this.onChange(uri, watcher));
    log.info(`Auto-flash watching ${uri.fsPath}`);
  }

  private clearPending(): void {
    clearTimeout(this.debounce);
    this.debounce = undefined;
    this.pending = undefined;
  }

  private onChange(uri: vscode.Uri, watcher: vscode.FileSystemWatcher): void {
    if (this.watcher !== watcher) {
      return;
    }
    clearTimeout(this.debounce);
    this.pending = { uri, generation: ++this.generation };
    this.debounce = setTimeout(() => {
      this.debounce = undefined;
      this.flushPending();
    }, this.debounceMs);
  }

  private flushPending(): void {
    if (this.flashing || this.debounce || !this.pending) {
      return;
    }
    const { uri, generation } = this.pending;
    this.pending = undefined;
    void this.flashChange(uri, generation).catch((err: Error) => log.error(err));
  }

  private async flashChange(uri: vscode.Uri, generation: number): Promise<void> {
    const config = vscode.workspace.getConfiguration('freeocd');
    const confirm = config.get<boolean>('autoFlash.confirmBeforeFlash', true);
    const verify = config.get<boolean>('flash.verifyAfterFlash', true);

    if (confirm) {
      const choice = await this.confirmFlash(
        vscode.l10n.t('The file {0} has changed. Flash now?', basename(uri)),
        vscode.l10n.t('Yes'),
        vscode.l10n.t('No')
      );
      if (choice !== vscode.l10n.t('Yes')) {
        return;
      }
    }

    if (generation !== this.generation) {
      return;
    }
    this.flashing = true;
    try {
      await this.flasher.flash(uri, { verifyAfterFlash: verify });
    } finally {
      this.flashing = false;
      this.flushPending();
    }
  }
}

function basename(uri: vscode.Uri): string {
  const segments = uri.path.split('/');
  return segments[segments.length - 1] || uri.path;
}
