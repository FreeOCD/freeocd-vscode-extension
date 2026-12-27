/*
 * SPDX-License-Identifier: MIT
 * SPDX-FileCopyrightText: Copyright (C) 2021 Ciro Cattuto
 *
 * Portions of this file are derived from `dapjs/examples/rtt/rtt.js`
 * (MIT License, Copyright (C) 2021 Ciro Cattuto) via `freeocd-web`
 * (`public/js/core/rtt-handler.js`, BSD 3-Clause License,
 * Copyright (c) 2026, FreeOCD).
 *
 * The original DAPjs RTT example is the authoritative reference for the
 * SEGGER RTT control block layout and buffer offsets used below.
 */

/**
 * SEGGER RTT (Real-Time Transfer) handler.
 *
 * Locates the RTT control block in the target's SRAM by scanning for the
 * "SEGGER RTT" signature, then exposes `read / write` primitives over the
 * up / down ring buffers.
 */

import { log } from '../common/logger';
import { FreeOcdError } from '../common/errors';
import type { RttState } from '../common/types';

interface Processor {
  readBlock(addr: number, words: number): Promise<Uint32Array>;
  readMem32(addr: number): Promise<number>;
  readBytes(addr: number, len: number): Promise<Uint8Array>;
  writeMem8(addr: number, value: number): Promise<void>;
  writeMem32(addr: number, value: number): Promise<void>;
}

interface RttBuffer {
  bufAddr: number;
  pBuffer: number;
  sizeOfBuffer: number;
  wrOff: number;
  rdOff: number;
  flags: number;
}

export interface RttOptions {
  scanStartAddress?: number;
  scanRange?: number;
  scanBlockSize?: number;
  scanStride?: number;
}

// "SEGGER RTT" as raw bytes. We search the byte stream directly rather than
// a hex string, so the match offset cannot fall on a nibble boundary
// (`indexOf` on a hex string can match at odd indices, which would yield a
// non-integer byte offset and an incorrect control-block address).
const RTT_SIGNATURE_BYTES = new Uint8Array([
  0x53, 0x45, 0x47, 0x47, 0x45, 0x52, 0x20, 0x52, 0x54, 0x54
]); // "SEGGER RTT"
const HEADER_SIZE = 24;
const DESCRIPTOR_SIZE = 24;
const MAX_BUFFERS_PER_DIRECTION = 64;

export class RttHandler {
  private readonly scanStartAddress: number;
  private readonly scanRange: number;
  private readonly scanBlockSize: number;
  private readonly scanStride: number;

  private numBufUp = 0;
  private numBufDown = 0;
  private bufUp: Record<number, RttBuffer> = {};
  private bufDown: Record<number, RttBuffer> = {};
  private rttCtrlAddr: number | null = null;
  private initialized = false;
  private readQueue = Promise.resolve();

  constructor(private readonly processor: Processor, options: RttOptions = {}) {
    this.scanStartAddress = options.scanStartAddress ?? 0x20000000;
    this.scanRange = options.scanRange ?? 0x10000;
    if (!Number.isInteger(this.scanStartAddress) || this.scanStartAddress < 0 || this.scanStartAddress % 4 !== 0 ||
        !Number.isInteger(this.scanRange) || this.scanRange < 1 || this.scanStartAddress + this.scanRange > 0x1_0000_0000) {
      throw new FreeOcdError('RTT scan requires a word-aligned 32-bit start and a positive byte range within the 32-bit address space.', 'ARG_VALIDATION');
    }
    this.scanBlockSize = options.scanBlockSize ?? 0x1000;
    this.scanStride = options.scanStride ?? 0x0800;
  }

  public getState(): RttState {
    return {
      connected: this.initialized,
      numBufUp: this.numBufUp,
      numBufDown: this.numBufDown,
      controlBlockAddress: this.rttCtrlAddr ?? undefined
    };
  }

  public async init(shouldContinue: () => boolean): Promise<number> {
    this.reset();
    log.info('Locating RTT control block...');
    const scanned = new Set<number>();
    let candidateError: unknown;

    for (let offset = 0; offset < this.scanRange; offset += this.scanStride) {
      if (!shouldContinue()) {
        return -1;
      }
      try {
        const words = Math.floor(Math.min(this.scanBlockSize, this.scanRange - offset) / 4);
        if (words === 0) {
          break;
        }
        const data32 = await this.processor.readBlock(
          this.scanStartAddress + offset,
          words
        );
        const data = new Uint8Array(data32.buffer, data32.byteOffset, data32.byteLength);
        for (let from = 0; from < data.length;) {
          const sigIndex = indexOfBytes(data, RTT_SIGNATURE_BYTES, from);
          if (sigIndex < 0) {
            break;
          }
          from = sigIndex + RTT_SIGNATURE_BYTES.length;
          const address = this.scanStartAddress + offset + sigIndex;
          if (address % 4 !== 0 || address >= this.scanStartAddress + this.scanRange || scanned.has(address)) {
            continue;
          }
          scanned.add(address);
          if (!shouldContinue()) {
            return -1;
          }
          try {
            const candidate = await this.readCandidate(address, shouldContinue);
            if (!shouldContinue()) {
              return -1;
            }
            if (candidate) {
              this.rttCtrlAddr = address;
              this.numBufUp = candidate.numBufUp;
              this.numBufDown = candidate.numBufDown;
              this.bufUp = candidate.bufUp;
              this.bufDown = candidate.bufDown;
              this.initialized = true;
              log.info(`RTT control block found at 0x${address.toString(16)}: ${this.numBufUp} up buffers, ${this.numBufDown} down buffers`);
              return this.numBufUp + this.numBufDown;
            }
          } catch (err) {
            candidateError ??= err;
            log.warn(`RTT candidate error at 0x${address.toString(16)}: ${(err as Error).message}`);
          }
        }
      } catch (err) {
        log.warn(`Scan error at offset 0x${offset.toString(16)}: ${(err as Error).message}`);
      }
    }

    if (shouldContinue() && candidateError) {
      throw candidateError;
    }
    log.warn('RTT control block not found.');
    return -1;
  }

  private async readCandidate(address: number, shouldContinue: () => boolean) {
    const scanEnd = this.scanStartAddress + this.scanRange;
    if (address + HEADER_SIZE > scanEnd) {
      return undefined;
    }
    const header = await this.processor.readBlock(address, HEADER_SIZE / 4);
    const bytes = new Uint8Array(header.buffer, header.byteOffset, header.byteLength);
    if (bytes.length < HEADER_SIZE || indexOfBytes(bytes, RTT_SIGNATURE_BYTES, 0) !== 0) {
      return undefined;
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const numBufUp = view.getUint32(16, true);
    const numBufDown = view.getUint32(20, true);
    const count = numBufUp + numBufDown;
    const size = count * DESCRIPTOR_SIZE;
    const base = address + HEADER_SIZE;
    if (!count || numBufUp > MAX_BUFFERS_PER_DIRECTION || numBufDown > MAX_BUFFERS_PER_DIRECTION ||
        base + size > 0x1_0000_0000 || !shouldContinue()) {
      return undefined;
    }
    const descriptors = await this.processor.readBlock(base, size / 4);
    if (descriptors.byteLength < size) {
      return undefined;
    }
    const table = new DataView(descriptors.buffer, descriptors.byteOffset, descriptors.byteLength);
    const bufUp: Record<number, RttBuffer> = {};
    const bufDown: Record<number, RttBuffer> = {};
    let hasValidBuffer = false;
    for (let i = 0; i < count; i++) {
      const buffer = parseBuffer(table, i * DESCRIPTOR_SIZE, base);
      hasValidBuffer ||= isValidBuffer(buffer);
      if (i < numBufUp) {
        bufUp[i] = buffer;
      } else {
        bufDown[i - numBufUp] = buffer;
      }
    }
    if (!hasValidBuffer) {
      return undefined;
    }
    return { numBufUp, numBufDown, bufUp, bufDown };
  }

  public read(bufId: number = 0, maxBytes?: number): Promise<Uint8Array> {
    const read = this.readQueue.then(() => this.readRing(bufId, maxBytes));
    this.readQueue = read.then(() => undefined, () => undefined);
    return read;
  }

  private async readRing(bufId: number, maxBytes?: number): Promise<Uint8Array> {
    if (!this.initialized) {
      throw new Error('RTT not initialized.');
    }
    const buf = this.bufUp[bufId];
    if (!buf) {
      throw new Error(`Up buffer ${bufId} not found.`);
    }
    buf.rdOff = await this.processor.readMem32(buf.bufAddr + 16);
    buf.wrOff = await this.processor.readMem32(buf.bufAddr + 12);
    if (!isValidBuffer(buf)) {
      throw new Error(`Invalid RTT up buffer ${bufId} ring pointers.`);
    }

    const available = buf.wrOff >= buf.rdOff
      ? buf.wrOff - buf.rdOff
      : buf.sizeOfBuffer - buf.rdOff + buf.wrOff;
    const count = Math.min(available, maxBytes ?? available);
    if (count === 0) {
      return new Uint8Array(0);
    }
    const firstCount = Math.min(count, buf.sizeOfBuffer - buf.rdOff);
    const first = await this.processor.readBytes(buf.pBuffer + buf.rdOff, firstCount);
    const remaining = count - firstCount;
    const second = remaining > 0 ? await this.processor.readBytes(buf.pBuffer, remaining) : undefined;
    if (first.length !== firstCount || (second && second.length !== remaining)) {
      throw new Error('RTT read returned fewer bytes than requested.');
    }
    buf.rdOff = (buf.rdOff + count) % buf.sizeOfBuffer;
    await this.processor.writeMem32(buf.bufAddr + 16, buf.rdOff);
    if (!second) {
      return first;
    }
    const data = new Uint8Array(count);
    data.set(first);
    data.set(second, firstCount);
    return data;
  }

  public async write(data: Uint8Array, bufId: number = 0): Promise<number> {
    if (!this.initialized) {
      throw new Error('RTT not initialized.');
    }
    const buf = this.bufDown[bufId];
    if (!buf) {
      throw new Error(`Down buffer ${bufId} not found.`);
    }
    buf.rdOff = await this.processor.readMem32(buf.bufAddr + 16);
    buf.wrOff = await this.processor.readMem32(buf.bufAddr + 12);
    if (!isValidBuffer(buf)) {
      throw new Error(`Invalid RTT down buffer ${bufId} ring pointers.`);
    }

    let numAvail: number;
    // Per the SEGGER RTT ring-buffer protocol, one byte must always remain
    // free so the empty state (wrOff == rdOff) is distinguishable from the
    // full state. Both branches therefore subtract 1.
    if (buf.wrOff >= buf.rdOff) {
      numAvail = buf.sizeOfBuffer - (buf.wrOff - buf.rdOff) - 1;
    } else {
      numAvail = buf.rdOff - buf.wrOff - 1;
    }

    if (numAvail < data.length) {
      return -1;
    }

    for (let i = 0; i < data.length; i++) {
      await this.processor.writeMem8(buf.pBuffer + buf.wrOff, data[i]);
      if (++buf.wrOff === buf.sizeOfBuffer) {
        buf.wrOff = 0;
      }
    }
    await this.processor.writeMem32(buf.bufAddr + 12, buf.wrOff);
    return data.length;
  }

  public reset(): void {
    this.numBufUp = 0;
    this.numBufDown = 0;
    this.bufUp = {};
    this.bufDown = {};
    this.rttCtrlAddr = null;
    this.initialized = false;
  }
}

function isValidBuffer(buf: RttBuffer): boolean {
  return buf.pBuffer !== 0 && buf.sizeOfBuffer > 0 &&
    buf.pBuffer + buf.sizeOfBuffer <= 0x100000000 &&
    buf.wrOff >= 0 && buf.wrOff < buf.sizeOfBuffer && buf.rdOff >= 0 && buf.rdOff < buf.sizeOfBuffer;
}

function parseBuffer(dv: DataView, bufOffset: number, baseAddr: number): RttBuffer {
  return {
    bufAddr: baseAddr + bufOffset,
    pBuffer: dv.getUint32(bufOffset + 4, true),
    sizeOfBuffer: dv.getUint32(bufOffset + 8, true),
    wrOff: dv.getUint32(bufOffset + 12, true),
    rdOff: dv.getUint32(bufOffset + 16, true),
    flags: dv.getUint32(bufOffset + 20, true)
  };
}

/**
 * Byte-wise search: return the first index in `haystack` where `needle` is
 * found, or -1 if not present. Unlike converting to a hex string and running
 * `indexOf`, this guarantees byte-aligned matches.
 */
function indexOfBytes(haystack: Uint8Array, needle: Uint8Array, from: number): number {
  if (needle.length === 0 || haystack.length < needle.length) {
    return -1;
  }
  const end = haystack.length - needle.length;
  outer: for (let i = from; i <= end; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) {
        continue outer;
      }
    }
    return i;
  }
  return -1;
}
