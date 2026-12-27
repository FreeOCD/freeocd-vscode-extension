/*
 * SPDX-License-Identifier: BSD-3-Clause
 * SPDX-FileCopyrightText: Copyright (c) 2026, FreeOCD. All Rights Reserved.
 *
 * Mirrors the `OperationLock` class in `freeocd-web`
 * (`public/js/main.js`), BSD 3-Clause License, Copyright (c) 2026, FreeOCD.
 */

/**
 * Shared single-holder lock for Flash / Verify / Recover / Reset / RTT.
 *
 * The extension is driven from multiple, independent entry points (the
 * command palette, the TreeView buttons, the `FreeocdTaskProvider`, the
 * `AutoFlashWatcher`, and the MCP bridge), and every one of those entry
 * points ultimately talks to the same probe over a single CMSIS-DAP HID
 * transport. Without a shared exclusive-operation gate, two long-running
 * operations — e.g. an RTT polling session and a recover triggered via
 * MCP — can race on the DAP transport and wedge `node-hid`.
 *
 * `OperationLock` centralises that gate:
 *   - A caller obtains an ownership token before issuing DAP transfers and
 *     releases it in a `finally` block.
 *   - All further acquisitions are rejected until that token is released.
 *
 * This is deliberately simpler than `Flasher.runExclusive()` (which only
 * covers the flasher): it is the authoritative gate across all entry
 * points into the probe.
 */

import { EventEmitter } from 'events';
import { FreeOcdError } from './errors';

export type OperationType = 'FLASH' | 'VERIFY' | 'RECOVER' | 'RESET' | 'RTT' | 'DAP';

export class OperationBusyError extends FreeOcdError {
  constructor(
    public readonly requested: OperationType,
    public readonly held: OperationType,
    public readonly heldOwner: string | null
  ) {
    super(
      heldOwner
        ? `Cannot start ${requested}: ${held} (${heldOwner}) is already in progress.`
        : `Cannot start ${requested}: ${held} is already in progress.`,
      'OPERATION_BUSY'
    );
    this.name = 'OperationBusyError';
  }
}

/**
 * Events:
 *  - `changed` — emitted whenever the held operation transitions, with the
 *    new operation (or `null` when released). Useful for driving button
 *    enabled/disabled state in the UI.
 */
export class OperationLock extends EventEmitter {
  private current: { operation: OperationType; owner: string; token: symbol } | null = null;

  /**
   * Try to acquire the lock. Returns an ownership token, or `undefined` if
   * the lock is already held.
   */
  public tryAcquire(operation: OperationType, owner: string): symbol | undefined {
    if (this.current !== null) {
      return undefined;
    }
    const token = Symbol();
    this.current = { operation, owner, token };
    this.emit('changed', operation);
    return token;
  }

  /**
   * Same as `tryAcquire` but throws `OperationBusyError` on conflict. Useful
   * at API boundaries where the caller does not want to handle the boolean
   * result (MCP tool handlers, VS Code commands).
   */
  public acquireOrThrow(operation: OperationType, owner: string): symbol {
    if (this.current !== null) {
      throw new OperationBusyError(operation, this.current.operation, this.current.owner);
    }
    return this.tryAcquire(operation, owner)!;
  }

  /**
   * Release the lock only if the caller still holds the ownership token.
   */
  public release(token: symbol): boolean {
    if (this.owns(token)) {
      this.current = null;
      this.emit('changed', null);
      return true;
    }
    return false;
  }

  public getCurrent(): OperationType | null {
    return this.current?.operation ?? null;
  }

  public getOwner(): string | null {
    return this.current?.owner ?? null;
  }

  public isLocked(): boolean {
    return this.current !== null;
  }

  public owns(token: symbol): boolean {
    return this.current?.token === token;
  }

  /**
   * `true` if another operation (different from `operation`) currently
   * holds the lock.
   */
  public isConflicting(operation: OperationType): boolean {
    return this.current !== null && this.current.operation !== operation;
  }

  public dispose(): void {
    this.removeAllListeners();
    this.current = null;
  }
}
