/*
 * SPDX-License-Identifier: BSD-3-Clause
 * SPDX-FileCopyrightText: Copyright (c) 2026, FreeOCD. All Rights Reserved.
 */

/**
 * Central manager for probe lifecycle: list / connect / disconnect.
 *
 * Wraps a `TransportBackend` (currently only `HidBackend`) and exposes the
 * connected DAPjs `Transport` + high-level `ADI` / `DAP` handles that the
 * flasher, RTT handler, and MCP layer consume.
 *
 * The manager emits a `ConnectionInfo` on every state change so UI and MCP
 * status views can update reactively.
 */

import { EventEmitter } from 'events';
import type { DapjsTransport, TransportBackend } from '../transport/transport-interface';
import type { ConnectionInfo, ProbeInfo } from '../common/types';
import { CancelledError, NotConnectedError, FreeOcdError } from '../common/errors';
import { log } from '../common/logger';
import { loadDapjs } from '../common/dapjs-loader';
import type { CmsisDapProxy, DapAdi } from '../dap/dapjs-types';

export interface Dap {
  /** DAPjs `CmsisDAP` / proxy instance. */
  proxy: CmsisDapProxy;
  /** DAPjs `ADI` instance (provides readMem32 / writeMem32 / etc.). */
  adi: DapAdi;
}

interface PendingTransport {
  close(): Promise<void>;
}

/**
 * Events emitted by `ConnectionManager`:
 *   - `stateChanged` → `(info: ConnectionInfo) => void`
 */
export class ConnectionManager extends EventEmitter {
  private backend: TransportBackend | undefined;
  private transport: DapjsTransport | undefined;
  private pendingTransport: PendingTransport | undefined;
  private current: ConnectionInfo;
  private dap: Dap | undefined;
  private generation = 0;
  private disconnecting: Promise<void> | undefined;

  constructor(backend?: TransportBackend, private readonly getDapjs = loadDapjs) {
    super();
    this.backend = backend;
    this.current = { state: 'disconnected', method: 'hid' };
  }

  public setBackend(backend: TransportBackend): void {
    this.backend = backend;
  }

  public getInfo(): ConnectionInfo {
    return this.current;
  }

  public isConnected(): boolean {
    return this.current.state === 'connected';
  }

  public getTransport(): DapjsTransport {
    if (!this.transport) {
      throw new NotConnectedError();
    }
    return this.transport;
  }

  public getDap(): Dap {
    if (!this.dap) {
      throw new NotConnectedError();
    }
    return this.dap;
  }

  public async listProbes(): Promise<ProbeInfo[]> {
    if (!this.backend) {
      throw new FreeOcdError('No transport backend registered.', 'NO_BACKEND');
    }
    return this.backend.list();
  }

  public async connect(probe: ProbeInfo): Promise<void> {
    const backend = this.backend;
    if (!backend) {
      throw new FreeOcdError('No transport backend registered.', 'NO_BACKEND');
    }

    if (this.current.state === 'connecting' || this.disconnecting) {
      throw new FreeOcdError(
        'A connection attempt is already in progress.',
        'ALREADY_CONNECTING'
      );
    }
    if (this.transport) {
      const expected = this.generation + 1;
      await this.disconnect();
      if (expected !== this.generation) {
        throw new CancelledError();
      }
    }

    const generation = ++this.generation;
    const assertCurrent = (): void => {
      if (generation !== this.generation) {
        throw new CancelledError();
      }
    };
    this.updateState({ state: 'connecting', method: backend.method, probe });
    log.info(`Connecting to probe ${describe(probe)}...`);

    let pending: PendingTransport | undefined;
    try {
      assertCurrent();
      const transport = await backend.open(probe);
      let closing: Promise<void> | undefined;
      pending = { close: () => closing ??= Promise.resolve().then(() => transport.close()) };
      assertCurrent();
      this.pendingTransport = pending;
      await transport.open();
      assertCurrent();

      // Lazy-require DAPjs so the MCP bundle doesn't pull it in. DAPjs is
      // distributed as UMD; we access it through the `out/dap.umd.js` file
      // that `webpack` copies from `vendor/dapjs/dist/`.
      const dapjs = this.getDapjs();
      const proxy = new dapjs.CmsisDAP(transport, 0);
      // Wrap the CmsisDAP proxy so ADI (and anything derived from it) shares
      // the same connection. Passing `transport` here would cause ADI to
      // construct its own unconnected CmsisDAP internally.
      // ADI accepts either a raw transport or a wrapping CmsisDAP proxy;
      // the `DapjsModule` type declares this union so we don't need a cast.
      const adi = new dapjs.ADI(proxy);
      // ADI.connect() performs CmsisDAP.connect() + DP power-up
      // (CSYSPWRUPREQ / CDBGPWRUPREQ). Without the power-up step, raw
      // DAP_Transfer operations to DP/AP will be silently dropped by the
      // probe (count=0 in the response), so we must call ADI.connect() here
      // rather than only proxy.connect().
      await adi.connect();
      assertCurrent();

      this.pendingTransport = undefined;
      this.transport = transport;
      this.dap = { proxy, adi };
      this.updateState({ state: 'connected', method: backend.method, probe });
      log.info(`Connected to probe ${describe(probe)}.`);
    } catch (err) {
      if (pending) {
        try {
          await pending.close();
        } catch (closeErr) {
          log.warn(`Transport close warning: ${(closeErr as Error).message}`);
        }
        if (this.pendingTransport === pending) {
          this.pendingTransport = undefined;
        }
      }
      assertCurrent();
      this.updateState({
        state: 'error',
        method: backend.method,
        probe,
        error: (err as Error).message
      });
      log.error(err as Error);
      throw err;
    }
  }

  public async disconnect(): Promise<void> {
    this.generation++;
    if (this.disconnecting) {
      return this.disconnecting;
    }
    const { dap, transport, pendingTransport } = this;
    const { probe } = this.current;
    this.dap = undefined;
    this.transport = undefined;
    this.pendingTransport = undefined;
    const closeTransport = pendingTransport?.close ?? (transport && (() => transport.close()));
    if (!dap && !closeTransport) {
      this.updateState({ state: 'disconnected', method: this.backend?.method ?? 'hid', probe });
      return;
    }
    this.disconnecting = this.closeConnection(dap, closeTransport, probe);
    try {
      await this.disconnecting;
    } finally {
      this.disconnecting = undefined;
    }
  }

  private async closeConnection(
    dap: Dap | undefined, closeTransport: (() => Promise<void>) | undefined, probe: ProbeInfo | undefined
  ): Promise<void> {
    try {
      if (dap) {
        try {
          await dap.proxy.disconnect();
        } catch (err) {
          log.warn(`Proxy disconnect warning: ${(err as Error).message}`);
        }
      }
      await closeTransport?.();
    } finally {
      this.updateState({
        state: 'disconnected',
        method: this.backend?.method ?? 'hid',
        probe
      });
    }
  }

  private updateState(next: ConnectionInfo): void {
    this.current = next;
    this.emit('stateChanged', next);
  }
}

function describe(p: ProbeInfo): string {
  const label = p.product ?? `VID:0x${p.vendorId.toString(16)} PID:0x${p.productId.toString(16)}`;
  return p.serialNumber ? `${label} (${p.serialNumber})` : label;
}
