// Explicit state machine for ConvexSync's incoming phone/relay command intake
// (docs/lifecycles.md, "Next on the runner").
//
// Replaces five loose parallel collections (`inFlight`, `untaken`, `attempts`,
// `unfinished`, `finishing`) with one per-command discriminated union so every
// command is in exactly one phase at a time:
//
//   absent -> taking -> running -> finishing -> absent (done)
//               |  ^      |          |   ^
//               v  |      v          v   |
//            retryTake  deferredFinish -> retryFinish -> absent (dropped)
//
// Having one state map prevents a command in `retryFinish`/`deferredFinish`
// from being re-entered by a stale `pendingCommands` push, guarantees `attempt`
// UUIDs cannot leak past `taking`/`retryTake`, and keeps finish retries
// serialized with `flushAll`'s pre-save barrier with zero microtask gaps.

export type IntakeCommand = {
  commandId: string;
  threadId?: string;
  createdAt: number;
};

type CommandPhase =
  | 'taking'
  | 'retryTake'
  | 'running'
  | 'deferredFinish'
  | 'finishing'
  | 'retryFinish';

export const COMMAND_INTAKE_STATES: Record<CommandPhase, { description: string }> = {
  taking: { description: 'Queued in per-thread order or calling sync:takeCommand.' },
  retryTake: { description: 'Waiting for backendHeard, an earlier command on the same thread, or the next heartbeat to retry takeCommand.' },
  running: { description: 'Taken by this runner; applying the command locally.' },
  deferredFinish: { description: 'Applied locally while a box save is under way; waiting for save completion before calling sync:finishCommand.' },
  finishing: { description: 'Calling sync:finishCommand (at most one in-flight call per command, with any queued retries chained on tail).' },
  retryFinish: { description: 'sync:finishCommand failed transiently; waiting for the next heartbeat or pre-save flush barrier.' },
};

export const COMMAND_INTAKE_MOVES: { from: (CommandPhase | 'absent')[]; to: CommandPhase | 'absent'; on: string }[] = [
  { from: ['absent', 'retryTake'], to: 'taking', on: 'pendingCommands delivers the command or retryCommands retries untaken commands' },
  { from: ['taking'], to: 'retryTake', on: 'backendHeard is false, an earlier command on the same thread is pending take, its thread is between two runners, or takeCommand fails transiently' },
  { from: ['taking'], to: 'running', on: 'takeCommand returns true' },
  { from: ['taking'], to: 'absent', on: 'takeCommand returns false (taken elsewhere), fails permanently, or sync stopped before taking' },
  { from: ['running'], to: 'deferredFinish', on: 'command applied while a box save is under way' },
  { from: ['running', 'deferredFinish', 'retryFinish'], to: 'finishing', on: 'sync:finishCommand starts' },
  { from: ['finishing'], to: 'absent', on: 'sync:finishCommand succeeds, fails permanently, or exhausts max retries' },
  { from: ['finishing'], to: 'retryFinish', on: 'sync:finishCommand fails transiently with no queued retry waiting behind it' },
];

export type CommandState<C extends IntakeCommand = IntakeCommand> =
  | { phase: 'taking'; command: C; attempt?: string; retried?: true }
  | { phase: 'retryTake'; command: C; attempt?: string }
  | { phase: 'running'; command: C }
  | { phase: 'deferredFinish'; args: Record<string, unknown>; tries: number }
  | { phase: 'finishing'; args: Record<string, unknown>; tries: number; queued: number; needsRetry: boolean; tail: Promise<void> }
  | { phase: 'retryFinish'; args: Record<string, unknown>; tries: number };

export class CommandIntake<C extends IntakeCommand = IntakeCommand> {
  private states = new Map<string, CommandState<C>>();

  get size(): number {
    return this.states.size;
  }

  stateOf(commandId: string): CommandState<C> | undefined {
    return this.states.get(commandId);
  }

  /**
   * absent | retryTake -> taking.
   * Returns false if the command is already taking, running, finishing, or
   * waiting to retry its finish (deduping duplicate subscription deliveries).
   */
  enter(command: C): boolean {
    const cur = this.states.get(command.commandId);
    if (cur && cur.phase !== 'retryTake') return false;
    this.states.set(command.commandId, {
      phase: 'taking',
      command,
      ...(cur?.attempt ? { attempt: cur.attempt } : {}),
      ...(cur?.phase === 'retryTake' ? { retried: true as const } : {}),
    });
    return true;
  }

  /**
   * Whether an earlier command for the same thread is still waiting to be
   * retried (either sitting in `retryTake` or just re-entered into `taking`
   * from `retryTake` behind a newer command in the per-thread queue).
   */
  hasEarlierRetryTake(threadId: string, commandId: string, createdAt: number): boolean {
    for (const st of this.states.values()) {
      const earlier =
        (st.phase === 'retryTake' || (st.phase === 'taking' && st.retried === true)) &&
        st.command.threadId === threadId &&
        st.command.commandId !== commandId &&
        st.command.createdAt < createdAt;
      if (earlier) return true;
    }
    return false;
  }

  /** taking -> retryTake (preserving any existing take attempt UUID). */
  deferTake(commandId: string): void {
    const cur = this.states.get(commandId);
    if (cur?.phase !== 'taking') return;
    this.states.set(commandId, {
      phase: 'retryTake',
      command: cur.command,
      ...(cur.attempt ? { attempt: cur.attempt } : {}),
    });
  }

  /** taking | running -> absent when sync stopped or an unexpected error threw outside finish. */
  abandonInProgress(commandId: string): void {
    const cur = this.states.get(commandId);
    if (cur?.phase === 'taking' || cur?.phase === 'running') {
      this.states.delete(commandId);
    }
  }

  /** Returns (or allocates once) the idempotent `attempt` UUID for a `taking` command. */
  ensureAttempt(commandId: string, createAttempt: () => string): string | undefined {
    const cur = this.states.get(commandId);
    if (cur?.phase !== 'taking') return undefined;
    if (cur.attempt) return cur.attempt;
    const attempt = createAttempt();
    this.states.set(commandId, { ...cur, attempt });
    return attempt;
  }

  /** taking -> retryTake (transient) or absent (permanent refusal). */
  takeFailed(commandId: string, permanent: boolean): void {
    const cur = this.states.get(commandId);
    if (cur?.phase !== 'taking') return;
    if (permanent) {
      this.states.delete(commandId);
      return;
    }
    this.states.set(commandId, {
      phase: 'retryTake',
      command: cur.command,
      ...(cur.attempt ? { attempt: cur.attempt } : {}),
    });
  }

  /** taking -> running (taken === true) or absent (taken elsewhere). */
  takeResolved(commandId: string, taken: boolean): void {
    const cur = this.states.get(commandId);
    if (cur?.phase !== 'taking') return;
    if (!taken) {
      this.states.delete(commandId);
      return;
    }
    this.states.set(commandId, { phase: 'running', command: cur.command });
  }

  /** running -> deferredFinish while a box save is under way. */
  deferFinishForSave(commandId: string, args: Record<string, unknown>): void {
    const cur = this.states.get(commandId);
    if (cur?.phase !== 'running') return;
    this.states.set(commandId, { phase: 'deferredFinish', args, tries: 0 });
  }

  /**
   * Serializes finish attempts per command with zero microtask gaps:
   * - While any queued retry is chained behind an in-flight finish, the entry
   *   stays in `finishing` (tracking `queued`, `needsRetry`, and the latest
   *   `tail` promise) so overlapping callers never clobber `tail` or race
   *   duplicate `send()` calls.
   */
  runFinish(
    commandId: string,
    args: Record<string, unknown>,
    send: () => Promise<void>,
    opts: { retry?: boolean; maxTries: number; isPermanent: (e: unknown) => boolean; onFailed?: (e: unknown, tries: number, dropped: boolean) => void },
  ): Promise<void> {
    const cur = this.states.get(commandId);

    const runAttempt = async (): Promise<void> => {
      const st = this.states.get(commandId);
      if (st?.phase !== 'finishing') return;
      st.needsRetry = false;
      try {
        await send();
        this.states.delete(commandId);
      } catch (e) {
        const after = this.states.get(commandId);
        const tries = (after?.phase === 'finishing' ? after.tries : st.tries) + 1;
        const dropped = opts.isPermanent(e) || tries > opts.maxTries;
        if (after?.phase === 'finishing') {
          if (dropped) {
            this.states.delete(commandId);
          } else if (after.queued > 0) {
            // Keep phase === 'finishing' so the next queued step takes over
            // without opening a `retryFinish` gap or losing `tail`.
            after.tries = tries;
            after.needsRetry = true;
          } else {
            this.states.set(commandId, { phase: 'retryFinish', args, tries });
          }
        }
        opts.onFailed?.(e, tries, dropped);
      }
    };

    if (cur?.phase === 'finishing') {
      cur.queued += 1;
      const prev = cur.tail;
      const run = prev.then(async () => {
        const now = this.states.get(commandId);
        if (now?.phase !== 'finishing') return;
        now.queued = Math.max(0, now.queued - 1);
        if (!now.needsRetry) {
          if (now.queued === 0) this.states.delete(commandId);
          return;
        }
        await runAttempt();
      });
      cur.tail = run;
      return run;
    }

    if (opts.retry) {
      if (!cur || (cur.phase !== 'retryFinish' && cur.phase !== 'deferredFinish')) return Promise.resolve();
      const prevTries = cur.tries;
      const run = Promise.resolve().then(runAttempt);
      this.states.set(commandId, { phase: 'finishing', args, tries: prevTries, queued: 0, needsRetry: true, tail: run });
      return run;
    }

    if (!cur || cur.phase !== 'running') return Promise.resolve();
    const run = Promise.resolve().then(runAttempt);
    this.states.set(commandId, { phase: 'finishing', args, tries: 0, queued: 0, needsRetry: true, tail: run });
    return run;
  }

  /** All finish chains currently in flight (awaited by `flushAll` before box save). */
  activeFinishPromises(): Promise<void>[] {
    const out: Promise<void>[] = [];
    for (const st of this.states.values()) {
      if (st.phase === 'finishing') out.push(st.tail);
    }
    return out;
  }

  /** Non-deferred finishes still waiting to retry (`flushAll` barrier). */
  nonDeferredRetryFinishes(): { commandId: string; args: Record<string, unknown> }[] {
    const out: { commandId: string; args: Record<string, unknown> }[] = [];
    for (const [commandId, st] of this.states) {
      if (st.phase === 'retryFinish') out.push({ commandId, args: st.args });
    }
    return out;
  }

  /** Whether `commandId` still has an unsent or in-flight finish. */
  hasUnfinished(commandId: string): boolean {
    const st = this.states.get(commandId);
    return st?.phase === 'retryFinish' || st?.phase === 'deferredFinish' || st?.phase === 'finishing';
  }

  /** Finishes eligible for retry on heartbeat. */
  retryableFinishes(boxSaving: boolean): { commandId: string; args: Record<string, unknown> }[] {
    const out: { commandId: string; args: Record<string, unknown> }[] = [];
    for (const [commandId, st] of this.states) {
      if (st.phase === 'retryFinish' || (st.phase === 'deferredFinish' && !boxSaving)) {
        out.push({ commandId, args: st.args });
      }
    }
    return out;
  }

  /** Commands in `retryTake` ordered oldest-first for the next heartbeat retry. */
  retryableTakes(): C[] {
    const out: C[] = [];
    for (const st of this.states.values()) {
      if (st.phase === 'retryTake') out.push(st.command);
    }
    return out.sort((a, b) => a.createdAt - b.createdAt);
  }
}
