// CLI sessions: releasing idle ones, and moving them onto a new Claude or Codex version (CLI updates).
// Part of the Runner (runner.ts), split out on 4 Nov 2026 as a plain move so a
// fork's change to one area doesn't clash with another's. Each method's `this`
// is the Runner; runner.ts puts them on its prototype.
import type { Runner } from '../runner.ts';
import type { RunnerPart } from './part.ts';
import { runningSession } from '../cli-session.ts';
import type { CliStatus, Provider } from '../protocol.ts';
import type { AgentAdapter } from '../adapters/types.ts';
import type { BinaryReporter, CliControl, CliHooks, ThreadState } from '../runner.ts';

export const clisPart = {
  scheduleIdle(this: Runner, st: ThreadState): void {
    const { rec, rt } = st;
    rt.idleTimer?.cancel();
    rt.idleTimer = undefined;
    if (!runningSession(rt) || rt.turn || rt.approvals.size) return;
    // Snoozed or archived: the CLI goes now, stopping any background work
    // (with a note), as Mike or the agent put the thread away. Before the
    // queue's check: a put-away thread keeps its queue until it's back, and
    // returning on it here left the CLI alive with its work (13 Nov 2026,
    // the implicit state machines scan).
    if (this.bucket(rec) !== 'inbox') {
      this.releaseSession(st);
      return;
    }
    // Saved user instructions hold automatic inputs, not the idle process.
    // Background work still keeps its session until it finishes as usual.
    if (this.queueHeld(st)) {
      if (!rt.tasks.length && !rt.wakeTimer) this.releaseSession(st);
      return;
    }
    if (rec.queue.length) return;
    // A fresh CLI is wanted (another login or folder, /clear, a setting
    // the live one couldn't take), which the next message would get anyway.
    // Never at the cost of background work, or of the turn the CLI is about
    // to start to read a finished task's result: the tasks list emptying
    // and the wake grace ending both come back here. Releasing it as the
    // turn ended killed a sub-agent seconds into its work (thread 8a971407,
    // 12 Nov 2026).
    if (rt.releaseWhenIdle) {
      if (rt.tasks.length === 0 && !rt.wakeTimer) this.releaseSession(st);
      return;
    }
    // A CLI update is waiting for this session to be idle. Never at the
    // cost of background work, or of the turn the CLI is about to start to
    // read a finished task's result.
    if (rt.versionMove && rt.tasks.length === 0 && !rt.wakeTimer) {
      this.log.info('releasing a CLI on an old version', { threadId: rec.id, version: rt.cliVersion, wanted: this.wantedVersion[rec.provider] });
      this.releaseSession(st);
      return;
    }
    // A background shell or subagent is still working; the countdown starts
    // when it finishes.
    if (rt.tasks.length) return;
    rt.idleTimer = this.clock.setTimeout(() => {
      rt.idleTimer = undefined;
      if (!rt.turn && rec.queue.length === 0 && rt.tasks.length === 0 && !rt.wakeTimer && rt.approvals.size === 0) this.releaseSession(st);
    }, this.cfg.idleMs);
  },

  // Ends the CLI's input so it exits; the next send resumes the session.
  // Background work would keep the CLI alive (and could start a turn in a
  // thread that's just been snoozed), so if there is any it's stopped
  // straight away, with a note saying what was stopped.
  releaseSession(this: Runner, st: ThreadState): void {
    const { rt, rec } = st;
    rt.idleTimer?.cancel();
    rt.idleTimer = undefined;
    // No CLI to let go of: nothing is due to be released, or the flag would
    // outlive this release and take the next CLI as its first turn ended
    // (a hibernation after the idle release, thread 8a971407). A CLI still
    // leaving is going anyway; the one after it starts with what it's asked.
    // `done` is what waits for it (rt.closing): settled once it has gone.
    let settle!: () => void;
    const done = new Promise<void>((resolve) => (settle = resolve));
    const move = this.cli(st, { kind: 'release', done });
    const end = move.ok ? move.out.end : undefined;
    if (!end) return;
    const { session, hard } = end;
    if (hard) {
      const what = end.stopped.map((t) => t.description || t.type).join('; ');
      try {
        this.emit(st, { type: 'system.note', text: `Stopped background work when the session was released: ${what}` }, rt.turn?.turnId);
      } catch (e) {
        this.log.error('could not save a note', { threadId: rec.id, error: String(e) });
      }
    }
    rt.finished = [];
    // A synchronous throw from end() still settles `done`, or every turn
    // after it would wait on it for ever (Gemini's review).
    let ending: Promise<void>;
    try {
      this.log.info('releasing CLI', { threadId: rec.id, hard });
      ending = session.end({ hard });
    } catch (e) {
      ending = Promise.reject(e instanceof Error ? e : new Error(String(e)));
    }
    ending
      .catch((e: unknown) => this.log.warn('release failed', { threadId: rec.id, error: String(e) }))
      .finally(() => {
        try {
          // The adapter may not have reported an exit; then it's gone now.
          this.cli(st, { kind: 'closed', session });
          this.markDirty(st);
          this.archiveWhenGone(st);
        } finally {
          settle();
        }
      })
      .catch((e: unknown) => this.log.error('could not settle a released CLI', { threadId: rec.id, error: String(e) }));
  },

  // The hooks E's CliUpdates calls (restartPending comes from the
  // Restarter, in main.ts).
  cliHooks(this: Runner, restartPending: () => boolean): CliHooks {
    return {
      restartPending,
      releaseIdle: (p, v) => this.releaseIdle(p, v),
      versionsInUse: (p) => this.versionsInUse(p),
      codexBinariesInUse: () => this.codexBinariesInUse(),
    };
  },

  // A new version of a provider's CLI is in place. Live sessions on another
  // version are released now if they're idle, with the soft release (so
  // background work is never stopped by an update), and the rest as soon
  // as they are (scheduleIdle). The next message resumes on the new one.
  releaseIdle(this: Runner, provider: Provider, keepVersion: string): void {
    this.wantedVersion[provider] = keepVersion;
    for (const st of this.threads.values()) {
      const { rec, rt } = st;
      if (rec.provider !== provider || !runningSession(rt)) continue;
      if (rt.cliVersion === keepVersion) {
        this.cli(st, { kind: 'versionMove', move: false });
        continue;
      }
      this.cli(st, { kind: 'versionMove', move: true });
      if (this.idleForUpdate(st)) {
        this.log.info('releasing an idle CLI for an update', { threadId: rec.id, version: rt.cliVersion, wanted: keepVersion });
        this.releaseSession(st);
      }
    }
  },

  // Nothing would be cut short by releasing it: no turn (starting, running
  // or interrupting), approval or question, queued message, background
  // work or wake grace, and not already due to go.
  idleForUpdate(this: Runner, st: ThreadState): boolean {
    const { rec, rt } = st;
    return !rt.turn && rt.approvals.size === 0 && rec.queue.length === 0 && rt.tasks.length === 0 && !rt.wakeTimer && !rt.releaseWhenIdle;
  },

  // Which versions of a provider's CLI the live sessions run, from their
  // cliVersion outputs.
  versionsInUse(this: Runner, provider: Provider): { version: string; threadIds: string[] }[] {
    const by = new Map<string, string[]>();
    for (const { rec, rt } of this.threads.values()) {
      if (rec.provider !== provider || !rt.session || !rt.cliVersion) continue;
      by.set(rt.cliVersion, [...(by.get(rt.cliVersion) ?? []), rec.id]);
    }
    return [...by].map(([version, threadIds]) => ({ version, threadIds }));
  },

  // The Codex binaries live processes run, so E only deletes version
  // folders nothing uses.
  codexBinariesInUse(this: Runner): string[] {
    const codex = this.adapters.codex as (AgentAdapter & BinaryReporter) | undefined;
    try {
      return codex?.binariesInUse?.() ?? [];
    } catch (e) {
      this.log.warn('could not list the Codex binaries in use', { error: String(e) });
      return [];
    }
  },

  // Remember the installed versions so a change can bypass the picker's
  // cooldown, even when the previous CLI is still listing its models.
  attachClis(this: Runner, clis: CliControl): void {
    this.clis = clis;
    for (const c of this.cliList() ?? []) {
      if (c.provider === 'codex' || c.provider === 'claude') this.modelCliVersions[c.provider] = c.status === 'missing' ? null : c.installedVersion;
    }
    this.unsubs.push(clis.onChange((list) => this.clisChanged(list)));
  },

  cliList(this: Runner): CliStatus[] | undefined {
    if (!this.clis) return undefined;
    try {
      return this.clis.list();
    } catch (e) {
      this.log.warn('could not read the CLI statuses', { error: String(e) });
      return undefined;
    }
  },

  tellStarted(this: Runner, p: Provider, version: string | undefined, ok: boolean): void {
    try {
      this.clis?.sessionStarted?.(p, version, ok);
    } catch (e) {
      this.log.warn('could not report a session start', { error: String(e) });
    }
  },

  clisChanged(this: Runner, list: CliStatus[]): void {
    this.notify({ method: 'clis.updated', params: { clis: list } });
    for (const { provider, installedVersion, status } of list) {
      if (provider !== 'codex' && provider !== 'claude') continue;
      const previous = this.modelCliVersions[provider];
      if (status === 'missing') this.modelCliVersions[provider] = null;
      else if (installedVersion && installedVersion !== previous) {
        this.modelCliVersions[provider] = installedVersion;
        if (previous !== undefined && !this.stopping) void this.probeModels((a) => a.provider === provider, true);
      }
    }
  },
};

export type ClisPart = RunnerPart<typeof clisPart>;
