/*
 * SPDX-License-Identifier: BSD-3-Clause
 * SPDX-FileCopyrightText: Copyright (c) 2026, FreeOCD. All Rights Reserved.
 */

/**
 * `vscode.Pseudoterminal` wrapper around `RttHandler`.
 *
 * Provides bidirectional RTT I/O inside an integrated terminal:
 *   - Incoming target bytes are decoded as UTF-8 and LF→CRLF-translated.
 *   - User keystrokes are echoed locally and queued as down-buffer writes.
 *   - Polling runs on the interval configured by `freeocd.rtt.pollingInterval`.
 */

import * as vscode from 'vscode';
import type { RttHandler } from './rtt-handler';
import { log } from '../common/logger';

const TERMINAL_NAME = 'FreeOCD RTT';

export class RttTerminal implements vscode.Pseudoterminal {
  private readonly writeEmitter = new vscode.EventEmitter<string>();
  private readonly closeEmitter = new vscode.EventEmitter<number | void>();
  public readonly onDidWrite = this.writeEmitter.event;
  public readonly onDidClose = this.closeEmitter.event;

  private terminal: vscode.Terminal | undefined;
  private pollHandle: ReturnType<typeof setInterval> | undefined;
  private inputBuffer: number[] = [];
  private closed = false;
  private disposed = false;
  private polling = false;
  private previousOutputEndedWithCr = false;
  private readonly decoder = new TextDecoder('utf-8');
  private readonly encoder = new TextEncoder();
  private pollingIntervalMs = 100;

  constructor(
    private readonly rtt: RttHandler,
    pollingIntervalMs: number = 100
  ) {
    this.setPollingInterval(pollingIntervalMs);
  }

  public setPollingInterval(interval: number): void {
    const clamped = typeof interval !== 'number' || Number.isNaN(interval)
      ? 100
      : Math.trunc(Math.min(5000, Math.max(10, interval)));
    if (clamped === this.pollingIntervalMs) {
      return;
    }
    this.pollingIntervalMs = clamped;
    if (this.pollHandle) {
      clearInterval(this.pollHandle);
      this.startPolling();
    }
  }

  public show(): vscode.Terminal {
    if (!this.terminal) {
      this.terminal = vscode.window.createTerminal({
        name: TERMINAL_NAME,
        pty: this
      });
    }
    this.terminal.show(true);
    return this.terminal;
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.stopPolling();
    this.writeEmitter.dispose();
    this.closeEmitter.dispose();
    this.terminal?.dispose();
    this.terminal = undefined;
  }

  // ==========================================================================
  // vscode.Pseudoterminal
  // ==========================================================================

  public open(): void {
    if (this.closed || this.pollHandle) {
      return;
    }
    this.writeEmitter.fire('\x1b[2m[FreeOCD RTT connected]\x1b[0m\r\n');
    this.startPolling();
  }

  private startPolling(): void {
    this.pollHandle = setInterval(() => {
      void this.pollOnce();
    }, this.pollingIntervalMs);
  }

  public close(): void {
    if (this.closed) {
      return;
    }
    this.stopPolling();
    this.closeEmitter.fire();
  }

  private stopPolling(): void {
    this.closed = true;
    this.inputBuffer = [];
    if (this.pollHandle) {
      clearInterval(this.pollHandle);
      this.pollHandle = undefined;
    }
  }

  public handleInput(data: string): void {
    if (this.closed) {
      return;
    }
    // Local echo so the user sees what they typed.
    this.writeEmitter.fire(data.replace(/\r/gu, '\r\n'));
    for (const byte of this.encoder.encode(data.replace(/\r\n?/gu, '\n'))) {
      this.inputBuffer.push(byte);
    }
  }

  // ==========================================================================
  // Internal polling
  // ==========================================================================

  private async pollOnce(): Promise<void> {
    if (this.closed || this.polling) {
      return;
    }
    this.polling = true;
    try {
      const bytes = await this.rtt.read(0);
      if (this.closed) {
        return;
      }
      if (bytes.length > 0) {
        const text = this.decoder.decode(bytes, { stream: true });
        if (text) {
          const prefix = this.previousOutputEndedWithCr ? '\r' : '';
          this.previousOutputEndedWithCr = text.endsWith('\r');
          this.writeEmitter.fire((prefix + text).replace(/(?<!\r)\n/gu, '\r\n').slice(prefix.length));
        }
      }
      if (this.inputBuffer.length > 0) {
        const pending = Uint8Array.from(this.inputBuffer);
        this.inputBuffer = [];
        const written = await this.rtt.write(pending, 0);
        if (!this.closed && written === -1) {
          // Buffer full; put the bytes back at the head.
          this.inputBuffer.unshift(...Array.from(pending));
        }
      }
    } catch (err) {
      if (!this.closed) {
        log.warn(`RTT poll error: ${(err as Error).message}`);
      }
    } finally {
      this.polling = false;
    }
  }
}
