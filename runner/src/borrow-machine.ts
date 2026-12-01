// Explicit state machine for reclaiming borrowed / loose worktree slots
// (`borrows.ts`, docs/thread-worktrees.md "Borrows nobody gives back").
//
// Splits borrow reclaim into:
//   1. Pure eligibility evaluation (`evaluateBorrowEligibility`) — decides
//      whether a candidate slot should be kept, skipped with a reason, or
//      reclaimed (with whether it is a disposable scratch borrow).
//   2. Explicit step-by-step reclaim state (`BorrowReclaimState` +
//      `moveBorrowReclaim`) that records every irreversible side effect taken
//      so far (`detached`, `branchDeleted`, `recordRemoved`) and drives a
//      single centralized rollback plan (`rollbackPlanOf`) whenever any step
//      fails or a concurrent change is detected.
//
// Before this, `borrows.ts` duplicated inline rollback checks across five
// branches and forgot to restore a deleted borrow branch when the final
// `still(tip)` check or `worktree lock`/`remove` failed — leaving the checkout
// detached with a `BORROW_FILE` still naming the deleted branch.
import { BORROW_PREFIX, type Borrower } from './borrow-marks.ts';

export type BorrowEligibilityInput = {
  /** Checked-out branch name (`thread/borrow-...`), or undefined if detached. */
  checkoutBranch?: string;
  /** Working branch including an in-progress rebase (`refs/heads/...`), or undefined if detached. */
  workingBranch?: string;
  /** Parsed `threadbear-borrow` metadata (empty object if absent). */
  who: Borrower;
  /** Whether the slot has been unused for at least `BORROW_IDLE_MS`. */
  idle: boolean;
  /** True when the borrow belongs to a different still-existing runner home. */
  elsewhere: boolean;
  /** Liveness check when `who.pid` is present. */
  pidAlive: boolean;
  /** Thread status on this runner when `who.thread` is present. */
  threadStatus: 'open' | 'archived' | 'unknown';
  /** True when a live process currently has its cwd inside this slot. */
  processInside: boolean;
};

export type BorrowEligibility =
  | { kind: 'keep' }
  | { kind: 'skip'; reason: string }
  | { kind: 'reclaim'; why: string; scratch: boolean };

/**
 * Pure check of whether a candidate checkout's current working branch still
 * belongs to this borrow (never touches a folder someone switched to their own
 * branch).
 */
export function workingBranchMatchesBorrow(workingBranch: string | undefined, who: Borrower, idle: boolean, scratch: boolean): boolean {
  if (workingBranch === undefined) return !scratch && (!who.branch || idle);
  return workingBranch.startsWith(`refs/heads/${BORROW_PREFIX}`) && (!who.branch || workingBranch === `refs/heads/${who.branch}`);
}

/** Pure eligibility classifier for one candidate slot in `sweepBorrows`. */
export function evaluateBorrowEligibility(input: BorrowEligibilityInput): BorrowEligibility {
  const { who, idle, elsewhere } = input;
  let why: string | undefined;
  let scratch = false;
  if (who.pid !== undefined) {
    if (input.pidAlive) return { kind: 'keep' };
    why = 'the script that borrowed it has ended';
    scratch = who.scratch === true;
  } else if (elsewhere) {
    return { kind: 'keep' };
  } else if (who.thread && input.threadStatus === 'archived') {
    why = 'the thread that borrowed it is archived';
  } else if (who.thread && input.threadStatus === 'open') {
    return { kind: 'keep' };
  } else if (idle) {
    why = 'unused for a day';
  }
  if (!why) return { kind: 'keep' };
  if (!input.checkoutBranch && !idle && !scratch) return { kind: 'keep' };
  if (input.processInside) return { kind: 'skip', reason: 'a process is working in it' };
  if (!workingBranchMatchesBorrow(input.workingBranch, who, idle, scratch)) return { kind: 'keep' };
  return { kind: 'reclaim', why, scratch };
}

export type BorrowReclaimPhase =
  | 'eligible'
  | 'scratchReset'
  | 'preChecked'
  | 'detached'
  | 'branchDeleted'
  | 'recordRemoved'
  | 'reclaimed'
  | 'aborted';

export const BORROW_RECLAIM_STATES: Record<BorrowReclaimPhase, { description: string }> = {
  eligible: { description: 'Candidate passed eligibility checks and is ready for optional scratch reset and safety verification.' },
  scratchReset: { description: 'Disposable scratch borrow aborted any half-done git op and reset hard to main.' },
  preChecked: { description: 'Worktree verified clean, no half-done git op, and HEAD landed on main.' },
  detached: { description: 'HEAD detached from borrow branch and re-verified clean at tip.' },
  branchDeleted: { description: 'Borrow branch ref verified landed on main and deleted.' },
  recordRemoved: { description: 'threadbear-borrow metadata file removed right before locking as spare or removing.' },
  reclaimed: { description: 'Slot locked as a spare or removed via git worktree remove.' },
  aborted: { description: 'Reclaim aborted after concurrent change or failure; rollback actions applied.' },
};

export const BORROW_RECLAIM_MOVES: { from: BorrowReclaimPhase[]; to: BorrowReclaimPhase; on: string }[] = [
  { from: ['eligible'], to: 'scratchReset', on: 'scratch borrow aborted and reset to main' },
  { from: ['eligible', 'scratchReset'], to: 'preChecked', on: 'worktree verified clean and landed on main' },
  { from: ['preChecked'], to: 'detached', on: 'HEAD detached (or already detached) and tip read' },
  { from: ['detached'], to: 'branchDeleted', on: 'borrow branch verified landed and deleted (or no branch)' },
  { from: ['branchDeleted'], to: 'recordRemoved', on: 'final clean check passed and BORROW_FILE removed' },
  { from: ['recordRemoved'], to: 'reclaimed', on: 'locked as spare or removed cleanly' },
  { from: ['eligible', 'scratchReset', 'preChecked', 'detached', 'branchDeleted', 'recordRemoved'], to: 'aborted', on: 'safety check, git command, or concurrency guard failed' },
];

export type BorrowReclaimState = {
  phase: BorrowReclaimPhase;
  why: string;
  scratch: boolean;
  /** Borrow branch name if checked out on a borrow branch. */
  branch?: string;
  /** Original raw `threadbear-borrow` file contents if present. */
  record?: string;
  /** Commit SHA at detach time, used to guard rollback checkouts. */
  tip?: string;
  /** Side effects performed so far, driving centralized rollback. */
  detached: boolean;
  branchDeleted: boolean;
  recordRemoved: boolean;
  /** Final disposition when `phase === 'reclaimed'`. */
  to?: 'spare' | 'removed';
  /** Skip reason when `phase === 'aborted'`. */
  abortReason?: string;
};

export type BorrowReclaimEvent =
  | { kind: 'scratchResetDone' }
  | { kind: 'branchResolved'; branch?: string }
  | { kind: 'preCheckPassed' }
  | { kind: 'detached'; tip: string; didDetach: boolean }
  | { kind: 'branchDeleted'; didDelete: boolean }
  | { kind: 'recordRemoved' }
  | { kind: 'reclaimed'; to: 'spare' | 'removed' }
  | { kind: 'abort'; reason: string; branchMoved?: boolean };

export type RollbackPlan = {
  restoreRecord: boolean;
  /**
   * `recreate`: `checkout -q -B branch` (when branch was deleted or worktree moved);
   * `checkout`: `checkout -q branch`. Only populated when `expectedHead` is a
   * non-empty SHA (fail-closed if `rev-parse HEAD` failed).
   */
  restoreBranch?: { mode: 'recreate' | 'checkout'; branch: string; expectedHead: string };
};

export function initBorrowReclaim(opts: { why: string; scratch: boolean; record?: string }): BorrowReclaimState {
  return {
    phase: 'eligible',
    why: opts.why,
    scratch: opts.scratch,
    ...(opts.record !== undefined ? { record: opts.record } : {}),
    detached: false,
    branchDeleted: false,
    recordRemoved: false,
  };
}

export function moveBorrowReclaim(state: BorrowReclaimState, event: BorrowReclaimEvent): BorrowReclaimState {
  switch (event.kind) {
    case 'scratchResetDone':
      return { ...state, phase: 'scratchReset' };
    case 'branchResolved':
      return { ...state, ...(event.branch !== undefined ? { branch: event.branch } : {}) };
    case 'preCheckPassed':
      return { ...state, phase: 'preChecked' };
    case 'detached':
      return { ...state, phase: 'detached', tip: event.tip, detached: state.detached || event.didDetach };
    case 'branchDeleted':
      return { ...state, phase: 'branchDeleted', branchDeleted: state.branchDeleted || event.didDelete };
    case 'recordRemoved':
      return { ...state, phase: 'recordRemoved', recordRemoved: true };
    case 'reclaimed':
      return { ...state, phase: 'reclaimed', to: event.to };
    case 'abort':
      return { ...state, phase: 'aborted', abortReason: event.reason };
  }
}

/**
 * Computes exact rollback actions from the state reached before an `abort`.
 * Restores `BORROW_FILE` and a deleted borrow branch whenever the checkout is
 * still exclusively ours (unlocked, unclaimed, matching `expectedHead`), and
 * fails closed if ownership or `HEAD` changed concurrently or `tip` is empty.
 */
export function rollbackPlanOf(state: BorrowReclaimState, opts: { recreateBranch?: boolean } = {}): RollbackPlan {
  const restoreRecord = state.recordRemoved && state.record !== undefined;
  let restoreBranch: RollbackPlan['restoreBranch'];
  // Require a non-empty `tip` (fail-closed when `rev-parse HEAD` failed, so
  // rollback never calls `still(undefined)` and ignores HEAD).
  if (state.branch && state.tip && (state.branchDeleted || state.detached)) {
    const mode = state.branchDeleted || opts.recreateBranch ? 'recreate' : 'checkout';
    restoreBranch = {
      mode,
      branch: state.branch,
      expectedHead: state.tip,
    };
  }
  return { restoreRecord, ...(restoreBranch ? { restoreBranch } : {}) };
}
