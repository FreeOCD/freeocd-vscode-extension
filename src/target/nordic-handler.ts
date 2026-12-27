/*
 * SPDX-License-Identifier: BSD-3-Clause
 * SPDX-FileCopyrightText: Copyright (c) 2026, FreeOCD. All Rights Reserved.
 *
 * Portions of this file are derived from `freeocd-web`
 * (`public/js/platform/nordic-handler.js`), BSD 3-Clause License,
 * Copyright (c) 2026, FreeOCD.
 */

/**
 * Nordic Semiconductor platform handler.
 *
 * Implements CTRL-AP mass erase recovery, RRAMC / NVMC flash programming,
 * verification, and reset for the Nordic nRF series microcontrollers.
 */

import { PlatformHandler, type Cancellable, type ProgressCallback } from './platform-handler';
import {
  readAPReg,
  writeAPReg,
  rawDapTransferWrite,
  getProxy,
  getTransport,
  sleep,
  DAP_PORT_DEBUG,
  DAP_PORT_ACCESS,
  DAP_TRANSFER_WRITE,
  DP_REG_SELECT,
  AP_CSW,
  AP_TAR,
  AP_DRW,
  CSW_VALUE
} from '../dap/dap-operations';
import { CancelledError, DapTransferError, FreeOcdError } from '../common/errors';
import { log } from '../common/logger';
import type { TargetDefinition } from '../common/types';
import type { DapAdi } from '../dap/dapjs-types';
import type { DapjsTransport } from '../transport/transport-interface';

// CTRL-AP register offsets (common across Nordic nRF series)
const CTRL_AP_RESET = 0x000;
const CTRL_AP_ERASEALL = 0x004;
const CTRL_AP_ERASEALLSTATUS = 0x008;
const CTRL_AP_ERASEPROTECTSTATUS = 0x00c;
const CTRL_AP_IDR_REG = 0x0fc;

export class NordicHandler extends PlatformHandler {
  private readonly ctrlApNum: number;
  private readonly ctrlApIdr: number;
  private readonly eraseAllStatus: { ready: number; readyToReset: number; busy: number; error: number };

  constructor(target: TargetDefinition) {
    super(target);
    if (!target.ctrlAp) {
      throw new FreeOcdError(
        `Nordic target definition is missing ctrlAp block: ${target.id}`,
        'INVALID_TARGET'
      );
    }
    this.ctrlApNum = target.ctrlAp.num;
    this.ctrlApIdr = parseInt(target.ctrlAp.idr, 16);
    const es = target.eraseAllStatus ?? { ready: 0, readyToReset: 1, busy: 2, error: 3 };
    this.eraseAllStatus = es;
  }

  public async recover(
    dap: DapAdi,
    onProgress: ProgressCallback,
    token: Cancellable
  ): Promise<void> {
    log.info('Initializing DAP connection for recovery...');

    const idr = await readAPReg(dap, this.ctrlApNum, CTRL_AP_IDR_REG);
    if (idr === undefined) {
      throw new DapTransferError('Could not read CTRL-AP IDR; mass erase aborted.');
    }
    if (idr !== this.ctrlApIdr) {
      throw new FreeOcdError(
        `Unexpected CTRL-AP IDR 0x${idr.toString(16)} (expected 0x${this.ctrlApIdr.toString(16)}); mass erase aborted.`,
        'RECOVER_FAILED'
      );
    }

    throwIfCancelled(token);
    let eraseSuccess = await this.attemptEraseAll(dap, onProgress, false, token);

    if (!eraseSuccess) {
      log.warn('Mass erase failed, attempting fallback (reconnect + retry)...');
      try {
        await dap.disconnect();
        await sleep(500);
        await dap.connect();
        log.info('Reconnected for fallback erase');
        await sleep(200);
        throwIfCancelled(token);
        eraseSuccess = await this.attemptEraseAll(dap, onProgress, true, token);
        if (!eraseSuccess) {
          throw new FreeOcdError('Both mass erase and fallback erase failed.', 'RECOVER_FAILED');
        }
      } catch (fallbackErr) {
        throw new FreeOcdError(
          `Erase failed: ${(fallbackErr as Error).message}`,
          'RECOVER_FAILED'
        );
      }
    }

    onProgress(80);

    await sleep(10);
    log.info('Resetting device...');
    await writeAPReg(dap, this.ctrlApNum, CTRL_AP_RESET, 2);
    await sleep(10);
    await writeAPReg(dap, this.ctrlApNum, CTRL_AP_RESET, 0);
    await writeAPReg(dap, this.ctrlApNum, CTRL_AP_ERASEALL, 0);

    log.info('Waiting for device to stabilize...');
    await sleep(500);
    onProgress(85);

    log.info('Reconnecting to verify recovery...');
    try {
      await dap.reconnect();
      log.info('Reconnected successfully');
    } catch (reconnectErr) {
      log.warn(`Reconnect warning: ${(reconnectErr as Error).message}`);
    }

    await sleep(200);
    onProgress(90);
    await this.verifyRecovery(dap);
    onProgress(100);
    log.info('Mass erase completed successfully!');
  }

  public async flash(
    dap: DapAdi,
    firmware: Uint8Array,
    startAddress: number,
    onProgress: ProgressCallback,
    token: Cancellable
  ): Promise<void> {
    log.info(`Flashing ${firmware.length} bytes starting at 0x${startAddress.toString(16)}...`);

    const paddedSize = Math.ceil(firmware.length / 4) * 4;
    const flashBase = Number(this.target.flash.address);
    const addressSpaceEnd = 0x100000000;
    let flashEnd = addressSpaceEnd;
    if (this.target.flash.size !== undefined) {
      const flashSize = Number(this.target.flash.size);
      flashEnd = flashBase + flashSize;
      if (!Number.isSafeInteger(flashSize) || flashSize <= 0 || flashEnd > addressSpaceEnd) {
        throw new FreeOcdError('Target has invalid flash bounds.', 'INVALID_TARGET');
      }
    }
    if (!Number.isSafeInteger(flashBase) || flashBase < 0 || flashBase >= addressSpaceEnd) {
      throw new FreeOcdError('Target has an invalid flash base address.', 'INVALID_TARGET');
    }
    if (!Number.isSafeInteger(startAddress) || startAddress % 4 !== 0) {
      throw new FreeOcdError('Firmware start address must be 4-byte aligned.', 'INVALID_FIRMWARE');
    }
    if (paddedSize === 0 || startAddress < flashBase || startAddress + paddedSize > flashEnd) {
      throw new FreeOcdError('Firmware including word padding is empty or outside target flash.', 'INVALID_FIRMWARE');
    }

    const proxy = getProxy(dap);
    const transport = getTransport(proxy);
    if (!transport) {
      throw new FreeOcdError('Could not find transport object in proxy.', 'NO_TRANSPORT');
    }

    const padded = new Uint8Array(paddedSize);
    padded.fill(0xff);
    padded.set(firmware);
    const words = new Uint32Array(padded.buffer);
    const totalWords = words.length;

    // Select MEM-AP (AP #0) bank 0
    await rawDapTransferWrite(transport, [
      {
        port: DAP_PORT_DEBUG,
        mode: DAP_TRANSFER_WRITE,
        register: DP_REG_SELECT,
        value: 0x00000000
      }
    ]);

    // Write CSW for 32-bit access with auto-increment
    await rawDapTransferWrite(transport, [
      {
        port: DAP_PORT_ACCESS,
        mode: DAP_TRANSFER_WRITE,
        register: AP_CSW,
        value: CSW_VALUE
      }
    ]);

    await this.initFlashController(dap, transport);

    log.info(`Writing ${totalWords} words...`);
    // Use ADI.writeBlock, which internally batches multiple words per
    // `DAP_TRANSFER_BLOCK` HID packet and splits on the MEM-AP TAR
    // auto-increment page boundary (1 KiB). Writing one word per
    // `DAP_TRANSFER` is both much slower and, in practice, makes node-hid
    // unstable after tens of thousands of round trips.
    const CHUNK_WORDS = 256; // 1 KiB — matches TAR autoinc page on nRF
    let wordsWritten = 0;
    while (wordsWritten < totalWords) {
      throwIfCancelled(token);
      const chunk = words.subarray(wordsWritten, wordsWritten + CHUNK_WORDS);
      await dap.writeBlock(startAddress + wordsWritten * 4, chunk);
      wordsWritten += chunk.length;
      const progress = (wordsWritten / totalWords) * 100;
      onProgress(progress, `Flashed ${wordsWritten * 4} / ${firmware.length} bytes`);
    }

    // Flush the flash controller's write buffer. The nRF54L RRAM holds the
    // most recently written word(s) in a small buffer and only commits them
    // to non-volatile storage on a coherency event; a MEM-AP read of the
    // RRAM forces that commit, whereas the peripheral-register writes used to
    // program it do not. Reading the tail of the freshly written region back
    // guarantees the final word is committed before the device is reset.
    // Without it the last word is silently lost (an enabled verify pass hides
    // the bug because reading the whole image back performs the same flush).
    const flushWords = Math.min(totalWords, CHUNK_WORDS);
    if (flushWords > 0) {
      const tailAddr = startAddress + (totalWords - flushWords) * 4;
      try {
        const tail = await dap.readBlock(tailAddr, flushWords);
        if (tail.length !== flushWords) {
          throw new DapTransferError(`Flash flush expected ${flushWords} words, received ${tail.length}.`);
        }
      } catch (err) {
        // The multi-word block read can fail to assemble its
        // `DAP_TRANSFER_BLOCK` packet even when a plain single MEM-AP read
        // would still reach the hardware. Fall back to reading just the last
        // written word, which is the minimal read needed to force the RRAM
        // coherency commit, so a block-transfer hiccup does not leave the
        // final word uncommitted while flashing still reports success.
        const lastWordAddr = startAddress + (totalWords - 1) * 4;
        log.warn(
          `Flash flush block read-back failed at 0x${tailAddr.toString(16)}: ` +
            `${(err as Error).message}; retrying last word at 0x${lastWordAddr.toString(16)}`
        );
        try {
          await dap.readMem32(lastWordAddr);
        } catch (retryErr) {
          throw new DapTransferError(
            `Flash commit could not be confirmed at 0x${lastWordAddr.toString(16)}: ${(retryErr as Error).message}`
          );
        }
      }
    }

    log.info('Firmware write completed!');
  }

  public async verify(
    dap: DapAdi,
    firmware: Uint8Array,
    startAddress: number,
    onProgress: ProgressCallback,
    token: Cancellable
  ): Promise<{ success: boolean; mismatches: number }> {
    log.info('Verifying firmware (reading back entire image)...');

    const verifySize = firmware.length;
    const verifyWords = Math.ceil(verifySize / 4);
    let mismatchCount = 0;

    // Read back the image in 1 KiB chunks using ADI.readBlock (which uses
    // `DAP_TRANSFER_BLOCK` internally). Reading a single word at a time via
    // `readMem32` would issue ~3x the DAP transfers per word and stall the
    // HID transport after thousands of iterations.
    const CHUNK_WORDS = 256; // 1 KiB TAR autoinc page
    let wordIdx = 0;
    while (wordIdx < verifyWords) {
      throwIfCancelled(token);
      const chunkCount = Math.min(CHUNK_WORDS, verifyWords - wordIdx);
      const addr = startAddress + wordIdx * 4;
      const chunk = await dap.readBlock(addr, chunkCount);
      if (chunk.length !== chunkCount) {
        throw new DapTransferError(
          `Verify readback at 0x${addr.toString(16)} expected ${chunkCount} words, received ${chunk.length}.`
        );
      }

      for (let i = 0; i < chunk.length; i++) {
        const actualWord = chunk[i];
        for (let byteOffset = 0; byteOffset < 4; byteOffset++) {
          const byteIdx = (wordIdx + i) * 4 + byteOffset;
          if (byteIdx >= verifySize) {
            break;
          }
          const actualByte = (actualWord >>> (8 * byteOffset)) & 0xff;
          const expectedByte = firmware[byteIdx];
          if (actualByte !== expectedByte) {
            mismatchCount++;
            if (mismatchCount <= 5) {
              log.warn(
                `Verify mismatch at 0x${(startAddress + byteIdx).toString(16)}: ` +
                  `expected 0x${expectedByte.toString(16).padStart(2, '0')}, ` +
                  `got 0x${actualByte.toString(16).padStart(2, '0')}`
              );
            }
          }
        }
      }

      wordIdx += chunkCount;
      onProgress((wordIdx / verifyWords) * 100);
    }

    if (mismatchCount > 0) {
      log.error(`Verification failed: ${mismatchCount} byte mismatches in ${verifySize} bytes`);
      return { success: false, mismatches: mismatchCount };
    }
    log.info(`Verification passed: all ${verifySize} bytes match`);
    return { success: true, mismatches: 0 };
  }

  public async reset(dap: DapAdi): Promise<void> {
    log.info('Resetting device via CTRL-AP...');
    try {
      await writeAPReg(dap, this.ctrlApNum, CTRL_AP_RESET, 2);
      await sleep(10);
      await writeAPReg(dap, this.ctrlApNum, CTRL_AP_RESET, 0);
      await sleep(100);
      log.info('Device reset completed');
    } catch (err) {
      log.warn(`CTRL-AP reset error: ${(err as Error).message}`);
      log.info('Attempting fallback reset via DAP_RESET_TARGET...');
      try {
        await dap.reset();
        log.info('Fallback reset succeeded');
      } catch (fallbackErr) {
        log.error(`Fallback reset also failed: ${(fallbackErr as Error).message}`);
        throw fallbackErr;
      }
    }
  }

  private async attemptEraseAll(
    dap: DapAdi,
    onProgress: ProgressCallback,
    isRetry: boolean,
    token: Cancellable
  ): Promise<boolean> {
    const prefix = isRetry ? '[Retry] ' : '';
    const timeout = 300;

    log.info(`${prefix}Resetting ERASEALL task...`);
    await writeAPReg(dap, this.ctrlApNum, CTRL_AP_ERASEALL, 0);
    await sleep(10);

    log.info(`${prefix}Triggering mass erase (ERASEALL)...`);
    await writeAPReg(dap, this.ctrlApNum, CTRL_AP_ERASEALL, 1);

    log.info(`${prefix}Waiting for erase to start...`);
    let status: number | undefined;

    for (let i = 0; i < timeout; i++) {
      throwIfCancelled(token);
      status = await readAPReg(dap, this.ctrlApNum, CTRL_AP_ERASEALLSTATUS);
      if (status === undefined) {
        await sleep(100);
        onProgress((i / timeout) * 30);
        continue;
      }
      if (status === this.eraseAllStatus.busy) {
        log.info(`${prefix}Erase in progress (BUSY)...`);
        break;
      }
      if (status === this.eraseAllStatus.error) {
        log.error(`${prefix}Erase failed with ERROR status`);
        return false;
      }
      if (status === this.eraseAllStatus.readyToReset) {
        log.info(`${prefix}Device already erased (READYTORESET)`);
        return true;
      }
      await sleep(100);
      onProgress((i / timeout) * 30);
    }

    if (
      status === undefined ||
      (status !== this.eraseAllStatus.busy && status !== this.eraseAllStatus.readyToReset)
    ) {
      log.error(`${prefix}Timeout waiting for erase to start`);
      return false;
    }

    if (status === this.eraseAllStatus.busy) {
      log.info(`${prefix}Waiting for erase to complete...`);
      for (let i = 0; i < timeout; i++) {
        throwIfCancelled(token);
        status = await readAPReg(dap, this.ctrlApNum, CTRL_AP_ERASEALLSTATUS);
        if (status === undefined) {
          await sleep(100);
          onProgress(30 + (i / timeout) * 50);
          continue;
        }
        if (status === this.eraseAllStatus.readyToReset) {
          log.info(`${prefix}Erase completed successfully (READYTORESET)`);
          return true;
        }
        if (status === this.eraseAllStatus.error) {
          log.error(`${prefix}Erase failed with ERROR status`);
          return false;
        }
        await sleep(100);
        onProgress(30 + (i / timeout) * 50);
      }
      log.error(`${prefix}Timeout waiting for erase to complete`);
      return false;
    }

    return true;
  }

  private async verifyRecovery(dap: DapAdi): Promise<void> {
    log.info('Verifying device accessibility...');
    let status = await readAPReg(dap, this.ctrlApNum, CTRL_AP_ERASEPROTECTSTATUS);
    if (status === 0 || status === undefined) {
      await sleep(500);
      await dap.reconnect();
      await sleep(200);
      status = await readAPReg(dap, this.ctrlApNum, CTRL_AP_ERASEPROTECTSTATUS);
    }
    if (status === undefined || status < 1) {
      throw new FreeOcdError('Recovery could not verify that the device is unlocked.', 'RECOVER_FAILED');
    }
    log.info('Device is unlocked');
  }

  private async initFlashController(dap: DapAdi, transport: DapjsTransport): Promise<void> {
    const type = this.target.flashController.type;
    const base = parseInt(this.target.flashController.base, 16);
    if (type === 'rramc') {
      await this.initRRAMC(dap, transport, base);
    } else if (type === 'nvmc') {
      await this.initNVMC(dap, transport, base);
    } else {
      throw new FreeOcdError(`Unknown flash controller type: ${type}`, 'INVALID_TARGET');
    }
  }

  private async initRRAMC(dap: DapAdi, transport: DapjsTransport, base: number): Promise<void> {
    const { config, ready } = this.target.flashController.registers;
    if (!config || !ready) {
      throw new FreeOcdError('Target is missing RRAMC configuration or ready registers.', 'INVALID_TARGET');
    }
    await this.enableWriteMode(
      dap, transport, 'RRAMC', base + Number(config.offset), base + Number(ready.offset),
      Number(config.enableValue ?? '0x101'), 0x1
    );
  }

  private async initNVMC(dap: DapAdi, transport: DapjsTransport, base: number): Promise<void> {
    await this.enableWriteMode(dap, transport, 'NVMC', base + 0x504, base + 0x400, 1, 0x3);
  }

  private async enableWriteMode(
    dap: DapAdi, transport: DapjsTransport, controller: string,
    configAddr: number, readyAddr: number, configValue: number, modeMask: number
  ): Promise<void> {
    log.info(`Configuring ${controller} for flash programming...`);
    await rawDapTransferWrite(transport, [
      { port: DAP_PORT_ACCESS, mode: DAP_TRANSFER_WRITE, register: AP_TAR, value: configAddr }
    ]);
    await rawDapTransferWrite(transport, [
      { port: DAP_PORT_ACCESS, mode: DAP_TRANSFER_WRITE, register: AP_DRW, value: configValue }
    ]);

    for (let retries = 0; retries <= 100; retries++) {
      if ((await dap.readMem32(readyAddr) & 0x1) !== 0) {
        if ((await dap.readMem32(configAddr) & modeMask) !== 1) {
          throw new DapTransferError(`${controller} WEN bit not set in write mode.`);
        }
        return;
      }
      if (retries < 100) {
        await sleep(10);
      }
    }
    throw new DapTransferError(`${controller} not ready after timeout.`);
  }
}

function throwIfCancelled(token: Cancellable): void {
  if (token.isCancelled()) {
    throw new CancelledError();
  }
}
