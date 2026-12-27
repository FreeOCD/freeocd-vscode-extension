/*
 * SPDX-License-Identifier: BSD-3-Clause
 * SPDX-FileCopyrightText: Copyright (c) 2026, FreeOCD. All Rights Reserved.
 */

import * as assert from 'assert';
import {
  OperationLock,
  OperationBusyError,
  type OperationType
} from '../common/operation-lock';

suite('OperationLock', () => {
  test('starts unlocked', () => {
    const lock = new OperationLock();
    assert.strictEqual(lock.isLocked(), false);
    assert.strictEqual(lock.getCurrent(), null);
    assert.strictEqual(lock.getOwner(), null);
  });

  test('tryAcquire succeeds when idle', () => {
    const lock = new OperationLock();
    assert.equal(typeof lock.tryAcquire('FLASH', 'test'), 'symbol');
    assert.strictEqual(lock.getCurrent(), 'FLASH');
    assert.strictEqual(lock.getOwner(), 'test');
    assert.strictEqual(lock.isLocked(), true);
  });

  test('tryAcquire rejects another acquisition of the same op type', () => {
    const lock = new OperationLock();
    assert.ok(lock.tryAcquire('FLASH', 'first'));
    assert.strictEqual(lock.tryAcquire('FLASH', 'second'), undefined);
    assert.strictEqual(lock.getOwner(), 'first');
  });

  test('tryAcquire rejects a conflicting op type', () => {
    const lock = new OperationLock();
    assert.ok(lock.tryAcquire('FLASH', 'flash'));
    assert.strictEqual(lock.tryAcquire('RTT', 'rtt'), undefined);
    assert.strictEqual(lock.getCurrent(), 'FLASH');
  });

  test('release clears the holder', () => {
    const lock = new OperationLock();
    const token = lock.tryAcquire('RECOVER', 'test');
    assert.ok(token);
    assert.strictEqual(lock.release(token), true);
    assert.strictEqual(lock.isLocked(), false);
    assert.strictEqual(lock.getCurrent(), null);
    assert.strictEqual(lock.getOwner(), null);
  });

  test('release from a foreign or stale holder is a no-op', () => {
    const lock = new OperationLock();
    const stale = lock.acquireOrThrow('FLASH', 'first');
    assert.strictEqual(lock.release(stale), true);
    const token = lock.acquireOrThrow('FLASH', 'second');
    const foreign = new OperationLock().acquireOrThrow('FLASH', 'second');
    assert.strictEqual(lock.release(foreign), false);
    assert.strictEqual(lock.release(stale), false);
    assert.strictEqual(lock.owns(token), true);
    assert.strictEqual(lock.getCurrent(), 'FLASH');
  });

  test('acquireOrThrow throws OperationBusyError on conflict', () => {
    const lock = new OperationLock();
    lock.acquireOrThrow('FLASH', 'flash');
    assert.throws(() => lock.acquireOrThrow('VERIFY', 'verify'), (err: unknown) => {
      assert.ok(err instanceof OperationBusyError);
      assert.strictEqual(err.requested, 'VERIFY');
      assert.strictEqual(err.held, 'FLASH');
      assert.strictEqual(err.heldOwner, 'flash');
      assert.strictEqual(err.code, 'OPERATION_BUSY');
      return true;
    });
  });

  test('emits `changed` on acquire and release', () => {
    const lock = new OperationLock();
    const events: (OperationType | null)[] = [];
    lock.on('changed', (op) => events.push(op));

    const token = lock.acquireOrThrow('FLASH', 'test');
    assert.strictEqual(lock.tryAcquire('FLASH', 'test-again'), undefined);
    lock.release(token);

    assert.deepStrictEqual(events, ['FLASH', null]);
  });

  test('isConflicting distinguishes self from others', () => {
    const lock = new OperationLock();
    lock.tryAcquire('FLASH', 'flash');
    assert.strictEqual(lock.isConflicting('FLASH'), false);
    assert.strictEqual(lock.isConflicting('RTT'), true);
  });

  test('dispose clears state and removes listeners', () => {
    const lock = new OperationLock();
    let fired = 0;
    lock.on('changed', () => fired++);
    lock.tryAcquire('FLASH', 'test');
    lock.dispose();
    // Listener was removed, so further state changes don't reach us.
    lock.tryAcquire('RTT', 'test');
    assert.strictEqual(fired, 1);
    assert.strictEqual(lock.getCurrent(), 'RTT');
  });
});
