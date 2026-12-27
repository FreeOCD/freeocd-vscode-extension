/*
 * SPDX-License-Identifier: BSD-3-Clause
 * SPDX-FileCopyrightText: Copyright (c) 2026, FreeOCD. All Rights Reserved.
 *
 * The `HidTransport` class below mirrors the protocol handling in
 * `vendor/dapjs/src/transport/hid.ts` (DAPjs, MIT License,
 * Copyright Arm Limited 2018). Only the minimum amount of code required
 * for node-hid integration is adapted; the original file is the authoritative
 * reference for protocol framing.
 */

/**
 * node-hid-backed transport for CMSIS-DAP v1 probes.
 *
 * A CMSIS-DAP v1 probe exposes a 64-byte HID report. We send commands by
 * calling `device.write` (prefixing an extra byte on Windows, per node-hid
 * documentation) and read responses via the async `device.read` callback.
 */

import { platform } from 'os';
import { readFileSync } from 'fs';
import { join } from 'path';
import type { HID } from 'node-hid';
import type { BufferSource, DapjsTransport, TransportBackend } from './transport-interface';
import type { ProbeInfo, TransportMethod } from '../common/types';
import { log } from '../common/logger';

const DEFAULT_PACKET_SIZE = 64;
const READ_TIMEOUT_MS = 5000;

/**
 * CMSIS-DAP v1 HID vendor-specific usage page.
 *
 * Probes that follow the CMSIS-DAP spec expose a vendor-specific HID usage
 * page of `0xFF00`. It is used together with the product-string regexes
 * below as the "looks like a CMSIS-DAP probe" identity check in
 * `HidBackend.list()`, alongside the vendor-ID whitelist loaded from
 * `probe-filters.json`.
 */
export const CMSIS_DAP_USAGE_PAGE = 0xff00;

/**
 * Known CMSIS-DAP probe vendor IDs loaded from `probe-filters.json`.
 *
 * A vendor-ID match is a **necessary but not sufficient** condition for a
 * device to appear as a selectable probe — the device must *also* pass the
 * CMSIS-DAP identity check (`CMSIS_DAP_USAGE_PAGE` or a recognized product
 * string). This prevents unrelated HID devices from the same vendor
 * (e.g. a Raspberry Pi Pico running user firmware rather than Picoprobe,
 * or a Seeed Studio keyboard) from being misidentified as probes.
 */
let KNOWN_CMSIS_DAP_VENDOR_IDS: number[] = [];

/**
 * Initialize vendor ID filter from JSON file.
 * This must be called after the extension context is available.
 *
 * The canonical `probe-filters.json` is maintained in the `freeocd-web`
 * sister project and vendored in as a git submodule at
 * `vendor/freeocd-web/public/targets/probe-filters.json`. Webpack's
 * `CopyWebpackPlugin` copies the whole `public/targets/` tree into
 * `out/targets/` for packaged VSIXs. When running from source (extension
 * development host) the file is loaded directly from the submodule path as a
 * fallback.
 */
export function initProbeFilters(extensionPath: string): void {
  const candidates = [
    join(extensionPath, 'out', 'targets', 'probe-filters.json'),
    join(extensionPath, 'vendor', 'freeocd-web', 'public', 'targets', 'probe-filters.json')
  ];

  for (const filtersPath of candidates) {
    if (tryLoadProbeFilters(filtersPath)) {
      return;
    }
  }

  log.warn(
    'Failed to load probe-filters.json from any known location ' +
      `(${candidates.join(', ')}). No devices will be detected.`
  );
}

function tryLoadProbeFilters(filtersPath: string): boolean {
  let raw: string;
  try {
    raw = readFileSync(filtersPath, 'utf-8');
  } catch {
    return false;
  }
  let filtersData: unknown;
  try {
    filtersData = JSON.parse(raw);
  } catch (err) {
    log.warn(`probe-filters.json at ${filtersPath} is not valid JSON: ${(err as Error).message}`);
    return false;
  }
  const vendorIds = (filtersData as { vendorIds?: unknown }).vendorIds;
  if (!Array.isArray(vendorIds)) {
    return false;
  }
  // Each entry must be an object of the form
  // `{ "vid": "0x2E8A", "$comment": "Raspberry Pi — ..." }`.
  //
  // The legacy bare-hex-string form (`"0x2E8A"`) is no longer accepted —
  // the canonical `probe-filters.json` ships in `freeocd-web` and has been
  // migrated to the object form to carry a `$comment` describing each VID.
  // Mirror this in `freeocd-web`'s `core/probe-filters.js` when bumping the
  // submodule pin.
  const parsed: number[] = [];
  for (const entry of vendorIds) {
    if (!entry || typeof entry !== 'object') {
      log.warn(
        'Skipping invalid vendor entry in probe-filters.json ' +
          `(expected { vid: "0x..." }): ${JSON.stringify(entry)}`
      );
      continue;
    }
    const vidStr = (entry as { vid?: unknown }).vid;
    if (typeof vidStr !== 'string') {
      log.warn(
        'Skipping invalid vendor entry in probe-filters.json ' +
          `(missing string \`vid\`): ${JSON.stringify(entry)}`
      );
      continue;
    }
    const vid = parseInt(vidStr, 16);
    if (Number.isNaN(vid)) {
      log.warn(`Skipping invalid vendor ID in probe-filters.json: ${vidStr}`);
      continue;
    }
    parsed.push(vid);
  }
  KNOWN_CMSIS_DAP_VENDOR_IDS = parsed;
  log.info(
    `Loaded ${KNOWN_CMSIS_DAP_VENDOR_IDS.length} CMSIS-DAP vendor IDs from ${filtersPath}: ` +
      KNOWN_CMSIS_DAP_VENDOR_IDS.map((vid) => '0x' + vid.toString(16)).join(', ')
  );
  return true;
}

/**
 * node-hid transport implementation conforming to `DapjsTransport`.
 */
export class HidTransport implements DapjsTransport {
  public readonly packetSize = DEFAULT_PACKET_SIZE;
  private readonly os = platform();
  private device: HID;
  private closed = false;
  private closing: Promise<void> | undefined;
  private pendingRead: { promise: Promise<number[]>; reject: (error: Error) => void } | undefined;

  constructor(device: HID, private readonly reopen: () => HID, private readonly readTimeoutMs = READ_TIMEOUT_MS) {
    this.device = device;
  }

  public async open(): Promise<void> {
    if (this.closing) {
      await this.closing;
    }
    // Re-create the underlying node-hid device if we were previously closed
    // (e.g. after DAPjs `ADI.reconnect()` which closes the transport then
    // re-opens it). node-hid does not support reopening a closed HID handle,
    // so we ask the backend to construct a fresh one via the `reopen` factory.
    if (this.closed) {
      this.device = this.reopen();
      this.closed = false;
    }
  }

  public async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    if (this.closing) {
      return this.closing;
    }
    this.closing = Promise.resolve().then(() => this.closeDevice());
    try {
      await this.closing;
    } finally {
      this.closing = undefined;
    }
  }

  private async closeDevice(): Promise<void> {
    const pending = this.pendingRead;
    try {
      this.device.close();
    } catch (err) {
      if (!pending) {
        throw err;
      }
      // node-hid refuses to close the native handle while a callback read is running.
      this.device.pause();
      await pending.promise.catch(() => undefined);
      this.device.close();
    }
    this.closed = true;
    pending?.reject(new Error('HID transport was closed during read'));
  }

  public async read(): Promise<DataView> {
    if (this.closed || this.closing) {
      throw new Error('HID transport is closed or closing');
    }
    if (this.pendingRead) {
      throw new Error('HID read is already in progress');
    }
    // Always use the async read callback (which runs on a node-hid background
    // thread) rather than the synchronous `readTimeout`. The sync variant
    // blocks the JS event loop and — on macOS — reliably causes `Cannot write
    // to hid device` errors after a few thousand iterations of a flash loop.
    let resolveRead!: (bytes: number[]) => void;
    let rejectRead!: (error: Error) => void;
    const promise = new Promise<number[]>((resolve, reject) => {
      resolveRead = resolve;
      rejectRead = reject;
    });
    this.pendingRead = { promise, reject: rejectRead };
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      try {
        this.device.pause();
      } catch (err) {
        log.warn(`HID interrupt after read timeout failed: ${(err as Error).message}`);
      }
    }, this.readTimeoutMs);
    try {
      this.device.read((error, bytes) => {
        if (error) {
          rejectRead(error instanceof Error ? error : new Error(String(error)));
        } else {
          resolveRead(bytes);
        }
      });
      const data = await promise;
      if (this.closing || this.closed) {
        throw new Error('HID transport was closed during read');
      }
      if (!timedOut) {
        return new DataView(new Uint8Array(data).buffer);
      }
    } catch (err) {
      if (!timedOut) {
        throw err;
      }
    } finally {
      clearTimeout(timeout);
      this.pendingRead = undefined;
    }
    throw new Error(`HID read timed out after ${this.readTimeoutMs} ms`);
  }

  public async write(data: BufferSource): Promise<void> {
    const view = ArrayBuffer.isView(data)
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : new Uint8Array(data);
    if (this.closed || this.closing) {
      throw new Error('HID transport is closed or closing');
    }
    if (view.byteLength === 0 || view.byteLength > this.packetSize) {
      throw new Error(`HID payload must contain 1–${this.packetSize} bytes (got ${view.byteLength})`);
    }
    const array: number[] = Array.from(view);

    // Pad to packet size.
    while (array.length < this.packetSize) {
      array.push(0);
    }

    // Windows requires prepending a throwaway report ID byte.
    if (this.os === 'win32') {
      array.unshift(0);
    }

    const bytesWritten = this.device.write(array);
    if (bytesWritten !== array.length) {
      throw new Error(`HID write mismatch: expected ${array.length} bytes, wrote ${bytesWritten}`);
    }
  }
}

/**
 * Backend that uses `node-hid` to enumerate and open CMSIS-DAP v1 probes.
 *
 * We require the caller to pass the `node-hid` module so this file stays
 * unit-testable and the main extension can decide when to pay the native
 * binding cost.
 */
export class HidBackend implements TransportBackend {
  public readonly method: TransportMethod = 'hid';
  public readonly displayName = 'HID (CMSIS-DAP v1)';

  // Keep the node-hid module private; we intentionally avoid taking a compile-
  // time dependency on node-hid so the MCP server bundle (which never opens a
  // probe) does not pull it in.
  constructor(private readonly nodeHid: typeof import('node-hid')) {}

  public async list(): Promise<ProbeInfo[]> {
    const devices = this.nodeHid.devices();
    const candidates: ProbeInfo[] = [];

    for (const device of devices) {
      // Stage 1: vendor-ID whitelist loaded from probe-filters.json.
      // Cheaply rejects the vast majority of unrelated HID devices.
      const isKnownProbe = KNOWN_CMSIS_DAP_VENDOR_IDS.includes(device.vendorId);

      // Stage 2: CMSIS-DAP identity check. Without this, any HID interface
      // from a known probe vendor would be surfaced — e.g. a Raspberry Pi
      // Pico running user firmware instead of Picoprobe, or a keyboard /
      // mouse from a vendor that also ships a debug probe. Opening such a
      // device and issuing DAP commands produces confusing transport
      // errors.
      const product = device.product ?? '';
      const isCmsisDap =
        device.usagePage === CMSIS_DAP_USAGE_PAGE ||
        /CMSIS-?DAP/i.test(product) ||
        /DAPLink/i.test(product) ||
        /Picoprobe/i.test(product);

      if (!isKnownProbe || !isCmsisDap) {
        continue;
      }

      candidates.push({
        path: device.path ?? '',
        vendorId: device.vendorId,
        productId: device.productId,
        serialNumber: device.serialNumber,
        manufacturer: device.manufacturer,
        product: device.product,
        release: device.release,
        interface: device.interface,
        usagePage: device.usagePage,
        usage: device.usage
      });
    }

    return candidates;
  }

  public async open(probe: ProbeInfo): Promise<DapjsTransport> {
    if (!probe.path) {
      throw new Error('Probe path is empty.');
    }
    const HID = this.nodeHid.HID;
    const path = probe.path;
    const device = new HID(path);
    return new HidTransport(device, () => new HID(path));
  }
}
