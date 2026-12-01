// In-memory worktree operation lifecycle on a thread's Runtime (`preparing`,
// `cleaning`, `archivePending`, `trashed`), complementing the persisted record
// state machine in `slot.ts`.
//
// Before this, those four fields were written by hand across `runner.ts` and
// `runner/worktrees.ts`: `archiveWhenGone` didn't check `rt.cleaning` before
// clearing `rt.archivePending` (silently dropping a re-archive's cleanup if a
// sweep was running), `settleLostCleanups` / `sweepArchivedWorktrees` didn't
// re-check `archiveWhenGone` on completion, and delete/trash handoff was
// duplicated across three `finally` blocks.
//
// As with `cli-session.ts` and `slot.ts`, the Runtime keeps its four fields so
// read-only sites (`handover.ts`, `runner/moves.ts`, `runner/patches.ts`, etc.)
// stay simple, while EVERY write goes through `worktreeRuntime(rt, event)`,
// enforced by `worktree-runtime.test.ts`.
//
// States:
//   idle       no worktree prepare or cleanup is running.
//   preparing  making/setting up a worktree or leaving a removed/lent slot.
//   cleaning   tearing down, removing, or settling a worktree cleanup.
//
// Every state carries two flags:
//   archivePending  an archive was requested while the CLI, hooks, actions,
//                   prepare, or an earlier cleanup held the thread.
//   trashed         delete() trashed this thread; any in-flight prepare cleans
//                   up the worktree once it finishes, and no archive cleanup
//                   runs after trash.

export const WORKTREE_RT_FIELDS = ['preparing', 'cleaning', 'archivePending', 'trashed'] as const;
export type WorktreeRtField = (typeof WORKTREE_RT_FIELDS)[number];

export type WorktreeRtFields = {
  preparing?: Promise<void>;
  cleaning?: Promise<void>;
  archivePending?: boolean;
  trashed?: boolean;
};

export type WorktreeOpKind = 'idle' | 'preparing' | 'cleaning';

export type WorktreeOp =
  | { kind: 'idle'; archivePending: boolean; trashed: boolean }
  | { kind: 'preparing'; promise: Promise<void>; archivePending: boolean; trashed: boolean }
  | { kind: 'cleaning'; promise: Promise<void>; archivePending: boolean; trashed: boolean };

export type TrashAction =
  | { kind: 'cleanNow' }
  | { kind: 'deferToPrepare' }
  | { kind: 'chainAfterCleaning'; wait: Promise<void> };

export type WorktreeOpEvent =
  | { kind: 'requestArchive' }
  | { kind: 'takeArchive' }
  | { kind: 'beginPrepare'; promise: Promise<void> }
  | { kind: 'endPrepare'; promise: Promise<void> }
  | { kind: 'beginCleanup'; promise: Promise<void> }
  | { kind: 'endCleanup'; promise: Promise<void> }
  | { kind: 'trash' };

export type WorktreeOpOut = {
  /** `endPrepare` / `endCleanup`: true only when the ending promise matched the active op. */
  matched?: boolean;
  /** `takeArchive`: true when `archivePending` was taken (only from `idle` and not trashed). */
  archiveTaken?: boolean;
  /** `endPrepare` / `endCleanup`: true when `archivePending` is waiting and the thread wasn't trashed. */
  checkArchive?: boolean;
  /** `endPrepare`: true when the thread was trashed during prepare, so prepare must run delete cleanup. */
  runTrashCleanup?: boolean;
  /** `trash`: how `delete()` should handle worktree cleanup. */
  trashAction?: TrashAction;
};

export type WorktreeOpMove =
  | { ok: true; state: WorktreeOp; out: WorktreeOpOut }
  | { ok: false; reason: string; state: WorktreeOp; out: WorktreeOpOut };

export const WORKTREE_OP_STATES: Record<WorktreeOpKind, { description: string }> = {
  idle: { description: 'No worktree prepare or cleanup is running for this thread.' },
  preparing: { description: 'Making/setting up a worktree or leaving a removed/lent slot; archives and deletes wait for this to finish.' },
  cleaning: { description: 'Running archive/delete/sweep worktree cleanup or lost-cleanup settlement; turns and re-archives wait for this to finish.' },
};

export const WORKTREE_OP_MOVES: { from: WorktreeOpKind[]; to: WorktreeOpKind; on: string }[] = [
  { from: ['idle', 'preparing', 'cleaning'], to: 'idle', on: 'requestArchive / trash preserve active op; takeArchive clears archivePending only in idle' },
  { from: ['idle'], to: 'preparing', on: 'beginPrepare starts making/setting up a worktree or leaving a removed/lent folder' },
  { from: ['preparing'], to: 'idle', on: 'endPrepare clears matching promise and signals runTrashCleanup or checkArchive' },
  { from: ['idle'], to: 'cleaning', on: 'beginCleanup starts archive cleanup, settleLostCleanups, or sweepArchivedWorktrees' },
  { from: ['cleaning'], to: 'idle', on: 'endCleanup clears matching promise and signals checkArchive if archivePending waited' },
];

export function worktreeOpOf(rt: WorktreeRtFields): WorktreeOp {
  const archivePending = Boolean(rt.archivePending);
  const trashed = Boolean(rt.trashed);
  if (rt.preparing) return { kind: 'preparing', promise: rt.preparing, archivePending, trashed };
  if (rt.cleaning) return { kind: 'cleaning', promise: rt.cleaning, archivePending, trashed };
  return { kind: 'idle', archivePending, trashed };
}

export function moveWorktreeOp(state: WorktreeOp, event: WorktreeOpEvent): WorktreeOpMove {
  switch (event.kind) {
    case 'requestArchive': {
      if (state.trashed) return { ok: true, state, out: {} };
      return { ok: true, state: { ...state, archivePending: true }, out: {} };
    }
    case 'takeArchive': {
      if (state.kind !== 'idle' || !state.archivePending || state.trashed) {
        return { ok: true, state, out: { archiveTaken: false } };
      }
      return {
        ok: true,
        state: { kind: 'idle', archivePending: false, trashed: false },
        out: { archiveTaken: true },
      };
    }
    case 'beginPrepare': {
      if (state.trashed) {
        return { ok: false, reason: 'cannot begin prepare after trash', state, out: {} };
      }
      if (state.kind !== 'idle') {
        return { ok: false, reason: `cannot begin prepare while ${state.kind}`, state, out: {} };
      }
      return {
        ok: true,
        state: { kind: 'preparing', promise: event.promise, archivePending: state.archivePending, trashed: state.trashed },
        out: {},
      };
    }
    case 'endPrepare': {
      if (state.kind !== 'preparing' || state.promise !== event.promise) {
        return { ok: true, state, out: { matched: false } };
      }
      const next: WorktreeOp = { kind: 'idle', archivePending: state.archivePending, trashed: state.trashed };
      return {
        ok: true,
        state: next,
        out: {
          matched: true,
          runTrashCleanup: state.trashed,
          checkArchive: state.archivePending && !state.trashed,
        },
      };
    }
    case 'beginCleanup': {
      if (state.kind !== 'idle') {
        return { ok: false, reason: `cannot begin cleanup while ${state.kind}`, state, out: {} };
      }
      return {
        ok: true,
        state: { kind: 'cleaning', promise: event.promise, archivePending: state.archivePending, trashed: state.trashed },
        out: {},
      };
    }
    case 'endCleanup': {
      if (state.kind !== 'cleaning' || state.promise !== event.promise) {
        return { ok: true, state, out: { matched: false } };
      }
      const next: WorktreeOp = { kind: 'idle', archivePending: state.archivePending, trashed: state.trashed };
      return {
        ok: true,
        state: next,
        out: {
          matched: true,
          checkArchive: state.archivePending && !state.trashed,
        },
      };
    }
    case 'trash': {
      const next: WorktreeOp = { ...state, archivePending: false, trashed: true };
      const trashAction: TrashAction =
        state.kind === 'preparing'
          ? { kind: 'deferToPrepare' }
          : state.kind === 'cleaning'
            ? { kind: 'chainAfterCleaning', wait: state.promise }
            : { kind: 'cleanNow' };
      return { ok: true, state: next, out: { trashAction } };
    }
  }
}

function writeFields(rt: WorktreeRtFields, state: WorktreeOp, event: WorktreeOpEvent): void {
  rt.preparing = state.kind === 'preparing' ? state.promise : undefined;
  rt.cleaning = state.kind === 'cleaning' ? state.promise : undefined;
  if (state.archivePending) rt.archivePending = true;
  else if (event.kind === 'takeArchive' || event.kind === 'trash' || rt.archivePending !== undefined) rt.archivePending = false;
  rt.trashed = state.trashed ? true : undefined;
}

/** The single writer of `rt.preparing`, `rt.cleaning`, `rt.archivePending`, and `rt.trashed`. */
export function worktreeRuntime(rt: WorktreeRtFields, event: WorktreeOpEvent): WorktreeOpMove {
  const move = moveWorktreeOp(worktreeOpOf(rt), event);
  if (move.ok) writeFields(rt, move.state, event);
  return move;
}
