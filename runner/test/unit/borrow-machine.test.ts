import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateBorrowEligibility,
  initBorrowReclaim,
  moveBorrowReclaim,
  rollbackPlanOf,
  workingBranchMatchesBorrow,
} from '../../src/borrow-machine.ts';

test('evaluateBorrowEligibility handles pid, archived/open thread, idle, elsewhere, processInside, and branch checks', () => {
  const base = {
    checkoutBranch: 'thread/borrow-slot-1-100',
    workingBranch: 'refs/heads/thread/borrow-slot-1-100',
    who: { branch: 'thread/borrow-slot-1-100' },
    idle: false,
    elsewhere: false,
    pidAlive: false,
    threadStatus: 'unknown' as const,
    processInside: false,
  };

  // Live pid keeps it even when idle.
  assert.deepEqual(evaluateBorrowEligibility({ ...base, who: { ...base.who, pid: 123 }, pidAlive: true, idle: true }), { kind: 'keep' });
  // Dead scratch script reclaims even when not idle.
  assert.deepEqual(evaluateBorrowEligibility({ ...base, who: { ...base.who, pid: 123, scratch: true }, pidAlive: false }), {
    kind: 'reclaim',
    why: 'the script that borrowed it has ended',
    scratch: true,
  });
  // Open thread keeps it; archived thread reclaims.
  assert.deepEqual(evaluateBorrowEligibility({ ...base, who: { ...base.who, thread: 't1' }, threadStatus: 'open', idle: true }), { kind: 'keep' });
  assert.deepEqual(evaluateBorrowEligibility({ ...base, who: { ...base.who, thread: 't1' }, threadStatus: 'archived' }), {
    kind: 'reclaim',
    why: 'the thread that borrowed it is archived',
    scratch: false,
  });
  // Process working inside skips with reason.
  assert.deepEqual(evaluateBorrowEligibility({ ...base, who: { ...base.who, thread: 't1' }, threadStatus: 'archived', processInside: true }), {
    kind: 'skip',
    reason: 'a process is working in it',
  });
  // Switched to another branch by hand -> keep.
  assert.deepEqual(evaluateBorrowEligibility({ ...base, workingBranch: 'refs/heads/feature/mine', idle: true }), { kind: 'keep' });
  // Detached non-scratch with recorded branch requires idle.
  assert.equal(workingBranchMatchesBorrow(undefined, { branch: 'thread/borrow-slot-1-100' }, false, false), false);
  assert.equal(workingBranchMatchesBorrow(undefined, { branch: 'thread/borrow-slot-1-100' }, true, false), true);
});

test('rollbackPlanOf restores both BORROW_FILE and deleted borrow branch when lock/remove fails after branch -D', () => {
  let st = initBorrowReclaim({ why: 'the thread that borrowed it is archived', scratch: false, record: 'thread=t1\nbranch=thread/borrow-slot-1-100\n' });
  st = moveBorrowReclaim(st, { kind: 'branchResolved', branch: 'thread/borrow-slot-1-100' });
  st = moveBorrowReclaim(st, { kind: 'preCheckPassed' });
  st = moveBorrowReclaim(st, { kind: 'detached', tip: 'abc123', didDetach: true });
  st = moveBorrowReclaim(st, { kind: 'branchDeleted', didDelete: true });
  st = moveBorrowReclaim(st, { kind: 'recordRemoved' });
  st = moveBorrowReclaim(st, { kind: 'abort', reason: "git couldn't lock or remove it" });

  assert.deepEqual(rollbackPlanOf(st), {
    restoreRecord: true,
    restoreBranch: {
      mode: 'recreate',
      branch: 'thread/borrow-slot-1-100',
      expectedHead: 'abc123',
    },
  });
});

test('rollbackPlanOf checks out existing branch when abort happens before branch -D', () => {
  let st = initBorrowReclaim({ why: 'unused for a day', scratch: false });
  st = moveBorrowReclaim(st, { kind: 'branchResolved', branch: 'thread/borrow-slot-2-200' });
  st = moveBorrowReclaim(st, { kind: 'preCheckPassed' });
  st = moveBorrowReclaim(st, { kind: 'detached', tip: 'def456', didDetach: true });
  st = moveBorrowReclaim(st, { kind: 'abort', reason: 'branch not on main' });

  assert.deepEqual(rollbackPlanOf(st), {
    restoreRecord: false,
    restoreBranch: {
      mode: 'checkout',
      branch: 'thread/borrow-slot-2-200',
      expectedHead: 'def456',
    },
  });
  assert.deepEqual(rollbackPlanOf(st, { recreateBranch: true }), {
    restoreRecord: false,
    restoreBranch: {
      mode: 'recreate',
      branch: 'thread/borrow-slot-2-200',
      expectedHead: 'def456',
    },
  });
});

test('rollbackPlanOf fails closed (omits restoreBranch) when tip is empty', () => {
  let st = initBorrowReclaim({ why: 'unused for a day', scratch: false });
  st = moveBorrowReclaim(st, { kind: 'branchResolved', branch: 'thread/borrow-slot-3-300' });
  st = moveBorrowReclaim(st, { kind: 'preCheckPassed' });
  st = moveBorrowReclaim(st, { kind: 'detached', tip: '', didDetach: true });
  st = moveBorrowReclaim(st, { kind: 'abort', reason: 'rev-parse failed' });

  assert.deepEqual(rollbackPlanOf(st, { recreateBranch: true }), { restoreRecord: false });
});
