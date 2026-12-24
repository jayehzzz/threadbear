// Threads waiting on this Mac to start on the owner's cloud runner
// (docs/protocol/cloud-start.md). Each is an ordinary thread here with its
// message in its queue and its turns held. Once Cloud is up it's asked to get
// the repo and a login ready, then for the thread itself, under an id chosen
// here before the first try, each message under the id it has here. A lost
// answer, a restart or a handover only means asking again: Cloud takes each id
// once (cloud-arrivals.ts). Then the thread here is deleted, saying where it
// went.
import crypto from 'node:crypto';
import type { Clock, TimerHandle } from './clock.ts';
import type { Logger } from './log.ts';
import type { Prepared } from './cloud-folders.ts';
import type { GitHubState } from './github-sign-in.ts';
import type { ThreadRecord, CloudStart, QueuedSend } from './store.ts';
import type { ImageRef, PermissionMode, ThreadSummary } from './protocol.ts';
import { ErrorCode, RpcError } from './protocol.ts';
import { changedFiles, repoTop } from './move-git.ts';
import { untrustedGit } from './safe-git.ts';
import { repoOf, type Repo } from './virtual-runners.ts';

type Login = { provider: string; email: string; title: string };
/** One queued message as Cloud is given it, under the id it has here, still held to what it was here. */
type CloudMessage = { messageId: string; text: string; images: ImageRef[]; notOwner?: true; outside?: string; ceiling?: PermissionMode; origin?: 'runner' | 'schedule' };
type Ask = CloudMessage & { cwd?: string; accountId?: string; model?: string; effort?: string; permissionMode?: string };

export type CloudStartsDeps = {
  threads(): ThreadRecord[];
  get(threadId: string): ThreadRecord | undefined;
  // Written before it returns: what's sent to Cloud is on disk first.
  save(threadId: string, start: CloudStart): void;
  release(threadId: string): ThreadSummary;
  remove(threadId: string, movedTo: string): void;
  // Cloud, and whether it has checked in; undefined while there's none at all.
  cloud(): Promise<{ runnerId: string; ready: boolean } | undefined>;
  // GitHub's code came, or went.
  codeChanged(): void;
  // Its repo, a note for the thread about what stays here, or nothing for a folder in no repo.
  repo(cwd: string): Promise<{ repo?: Repo; note?: string }>;
  // The login it's on, or with a pool, all it could be on.
  logins(rec: ThreadRecord): Login[];
  // This Mac's Claude logins sent there, if they're to be.
  shareLogins(runnerId: string): Promise<{ state: string; message?: string }>;
  prepare(runnerId: string, p: { repo?: Repo; logins: { provider: string; email: string }[] }): Promise<Prepared>;
  gitHub(runnerId: string, action: 'start' | 'check'): Promise<GitHubState>;
  // The thread with this message in it: made if it isn't there, and given a message it hasn't had (cloud-arrivals.ts).
  // `threadId`: the one here, whose folder its pictures are in.
  give(runnerId: string, p: Ask, own: { id: string; note?: string; threadId: string }): Promise<void>;
  // Whether Cloud has started that thread, or has said it never will; with `refuse`, it says so if not.
  has(runnerId: string, threadId: string, refuse?: true): Promise<{ had: boolean; refused?: true }>;
  clock: Clock;
  log: Logger;
};

const AGAIN_MS = 3000;
// Cloud not answering, before it's called a failure.
const PATIENCE_MS = 4 * 60_000;
const AWAY = /can't be used yet|offline|hasn't answered yet|couldn't reach|could not be reached|fetch failed|timed? ?out|ENOTFOUND|ECONN|EAI_AGAIN/i;

/** What a new thread for Cloud waits with. */
export const newCloudStart = (): CloudStart => ({ newId: crypto.randomUUID(), step: 'starting' });

export class CloudStarts {
  private going = new Map<string, Promise<void>>();
  private since = new Map<string, number>();
  // Asking Cloud not to start these: nothing else is done with them meanwhile.
  private leaving = new Set<string>();
  private out?: { code: string; url: string };
  // Whether Cloud has been asked about a sign-in begun before this runner started.
  private askedAfter = false;
  private timer?: TimerHandle;
  private stopped = false;
  private deps: CloudStartsDeps;
  constructor(deps: CloudStartsDeps) {
    this.deps = deps;
  }

  /** What to enter on GitHub, while a code is out. For the owner's apps only. */
  code(): { code: string; url: string } | undefined {
    return this.out;
  }

  /** Cloud changed, or the runner has just started: every waiting thread looks again. */
  look(): void {
    if (this.stopped) return;
    this.timer?.cancel();
    this.timer = undefined;
    // One asks after GitHub's code for all of them.
    let github = false;
    for (const rec of this.deps.threads()) {
      if (!this.moves(rec) || (rec.cloudStart?.step === 'github' && github)) continue;
      github ||= rec.cloudStart?.step === 'github';
      void this.step(rec.id);
    }
  }

  stop(): void {
    this.stopped = true;
    this.timer?.cancel();
  }

  /** threads.cloudStart, its card's buttons. */
  async act(threadId: string, action: string): Promise<{ thread?: ThreadSummary }> {
    const rec = this.deps.get(threadId);
    if (!rec?.cloudStart) throw new RpcError(ErrorCode.badParams, "That thread isn't waiting to start on Cloud.");
    if (this.leaving.has(threadId)) throw new RpcError(ErrorCode.busy, 'Cloud is being asked not to start it.');
    if (action === 'here') {
      this.leaving.add(threadId);
      try {
        return { thread: await this.here(threadId, rec.cloudStart) };
      } finally {
        this.leaving.delete(threadId);
        this.look();
      }
    }
    if (action !== rec.cloudStart.step && !(action === 'retry' && rec.cloudStart.step === 'failed') && ['retry', 'github'].includes(action)) throw new RpcError(ErrorCode.busy, 'That just changed. Look again.');
    if (action === 'retry') {
      this.since.delete(threadId);
      this.save(threadId, { step: 'starting' });
      void this.step(threadId);
      return {};
    }
    if (action !== 'github') throw new RpcError(ErrorCode.badParams, 'action is here, retry or github');
    const cloud = await this.deps.cloud();
    if (!cloud?.ready) throw new RpcError(ErrorCode.other, "Cloud isn't ready.");
    this.asked(await this.deps.gitHub(cloud.runnerId, 'start'));
    return {};
  }

  // Never in both places: once Cloud has been asked for it, only Cloud can say
  // it won't start it, as what was asked may still be on its way there. One
  // that has been deleted since can't.
  private async here(threadId: string, start: CloudStart): Promise<ThreadSummary> {
    const { at, step, newId } = start;
    if (this.stopped) throw new RpcError(ErrorCode.busy, 'This runner is handing over to a new one; try again in a moment.');
    if (at && step === 'starting') throw new RpcError(ErrorCode.busy, "It's starting on Cloud now.");
    if (at) {
      const cloud = await this.deps.cloud();
      if (cloud?.runnerId === at) {
        if (!cloud.ready) throw new RpcError(ErrorCode.busy, 'Cloud was asked to start it and is being deleted. Try again once it has gone.');
        const { had } = await this.deps.has(at, newId, true).catch((e: unknown) => {
          throw new RpcError(ErrorCode.other, `Cloud was asked to start this, and can't say whether it has: ${e instanceof Error ? e.message : String(e)} Try again in a minute.`);
        });
        if (had) {
          this.save(threadId, { step: 'starting' });
          throw new RpcError(ErrorCode.busy, 'Cloud has started it already, so it goes on there.');
        }
      }
    }
    if (this.stopped || this.deps.get(threadId)?.cloudStart !== start) throw new RpcError(ErrorCode.busy, 'That just changed. Look again.');
    this.since.delete(threadId);
    return this.deps.release(threadId);
  }

  // Whether anything here moves it on: not one waiting for a person.
  private moves(rec: ThreadRecord): boolean {
    if (this.leaving.has(rec.id)) return false;
    const step = rec.cloudStart?.step;
    return step === 'setup' || step === 'starting' || (step === 'github' && (Boolean(this.out) || !this.askedAfter));
  }

  private soon(ms: number): void {
    if (this.stopped || this.timer) return;
    this.timer = this.deps.clock.setTimeout(() => this.look(), ms);
  }

  private setCode(code: { code: string; url: string } | undefined): void {
    this.askedAfter = true;
    if (this.out?.code === code?.code) return;
    this.out = code;
    this.deps.codeChanged();
  }

  private save(threadId: string, next: Pick<CloudStart, 'step'> & Partial<CloudStart>): void {
    const was = this.deps.get(threadId)?.cloudStart;
    // A new runner has it from here on.
    if (was && !this.stopped) this.deps.save(threadId, { newId: was.newId, ...(was.at ? { at: was.at } : {}), ...next });
  }

  private step(threadId: string): Promise<void> {
    let run = this.going.get(threadId);
    if (!run) {
      let away = false;
      run = this.once(threadId)
        .catch((e: unknown) => {
          const message = e instanceof Error ? e.message : String(e);
          const since = this.since.get(threadId) ?? this.deps.clock.now();
          if (AWAY.test(message) && this.deps.clock.now() - since < PATIENCE_MS) {
            away = true;
            this.deps.log.info('Cloud is not answering yet', { threadId, message });
            return;
          }
          this.since.delete(threadId);
          // Only asking after the code. Its sign-in may have finished and Cloud
          // gone to sleep: getting the repo again wakes it, and says.
          if (this.deps.get(threadId)?.cloudStart?.step === 'github') {
            for (const rec of this.deps.threads()) if (rec.cloudStart?.step === 'github' && !this.leaving.has(rec.id)) this.save(rec.id, { step: 'starting' });
            return this.setCode(undefined);
          }
          this.save(threadId, { step: 'failed', message });
        })
        .finally(() => {
          this.going.delete(threadId);
          const rec = this.deps.get(threadId);
          // Nothing asks for a thread waiting on Cloud's setup: look() does, as that changes.
          if (rec && (away || rec.cloudStart?.step !== 'setup') && this.moves(rec)) this.soon(AGAIN_MS);
        });
      this.going.set(threadId, run);
    }
    return run;
  }

  private asked(r: GitHubState): void {
    const waiting = this.deps.threads().filter((rec) => rec.cloudStart?.step === 'github' && !this.leaving.has(rec.id));
    const again = (step: 'github' | 'starting', message?: string) => {
      for (const { id, cloudStart: c } of waiting) if (step !== 'github' || c?.message !== message) this.save(id, { step, ...(c?.repo ? { repo: c.repo } : {}), ...(message ? { message } : {}) });
    };
    if (r.state === 'waiting' && r.code && r.url) {
      this.setCode({ code: r.code, url: r.url });
      for (const { id } of waiting) this.since.delete(id);
      again('github');
      return this.soon(AGAIN_MS);
    }
    const had = this.out;
    this.setCode(undefined);
    if (r.state !== 'signedIn') return r.message || had ? again('github', r.message ?? 'That code ran out.') : undefined;
    again('starting');
    this.soon(0);
  }

  private async once(threadId: string): Promise<void> {
    const rec = this.deps.get(threadId);
    if (!rec?.cloudStart || this.stopped) return;
    if (!this.since.has(threadId)) this.since.set(threadId, this.deps.clock.now());
    const cloud = await this.deps.cloud();
    if (!cloud?.ready) {
      this.since.delete(threadId);
      if (rec.cloudStart.step === 'starting') this.save(threadId, { step: 'setup' });
      return;
    }
    const { runnerId } = cloud;
    if (rec.cloudStart.step === 'github') return this.asked(await this.deps.gitHub(runnerId, 'check'));
    if (this.stopped) return;
    if (rec.cloudStart.at && rec.cloudStart.at !== runnerId) {
      this.since.delete(threadId);
      return this.deps.save(threadId, { ...newCloudStart(), step: 'failed', message: 'This was sent to the Cloud you deleted, which may have started it. Try again to start it on the new one, or run it here.' });
    }
    if (rec.cloudStart.step === 'setup') this.save(threadId, { step: 'starting' });
    // Asked for before, and there: only its messages are left to give it,
    // whatever has become of its repo or login here since.
    const { at, newId: id } = this.deps.get(threadId)!.cloudStart!;
    if (at) {
      const there = await this.deps.has(runnerId, id);
      if (there.had) return this.give(threadId, runnerId, {}, '');
      // Said for a "run here" a restart cut off: it can still go, as another.
      if (there.refused && !this.stopped) this.deps.save(threadId, newCloudStart());
    }

    const logins = this.deps.logins(rec);
    if (!logins.length) throw new Error("Cloud can't use this login. Pick a Claude login that shows its email, or run this here.");
    const shared = await this.deps.shareLogins(runnerId);
    if (shared.state === 'waiting') throw new Error(shared.message ?? "Cloud hasn't answered yet.");
    const { repo, note } = await this.deps.repo(rec.cwd);
    const ready = await this.deps.prepare(runnerId, { ...(repo ? { repo } : {}), logins: logins.map(({ provider, email }) => ({ provider, email })) });
    if (ready.state === 'working') return void this.since.delete(threadId);
    if (ready.state === 'github') return this.save(threadId, { step: 'github', repo: ready.repo });
    if (ready.state === 'failed') throw new Error(ready.message);
    if (ready.state === 'noLogin') throw new Error(noLogin(logins, shared));

    return this.give(threadId, runnerId, { cwd: ready.cwd, accountId: ready.accountId }, [note, ready.note].filter(Boolean).join(' '));
  }

  // Each message in turn, what's added meanwhile too. Cloud takes one it has
  // had already as given, so all of them can go again after a lost answer.
  private async give(threadId: string, runnerId: string, on: { cwd?: string; accountId?: string }, note: string): Promise<void> {
    const given = new Set<string>();
    for (;;) {
      // As it is now: they may have picked "run here", or changed its model.
      const now = this.deps.get(threadId);
      if (!now?.cloudStart || now.cloudStart.step !== 'starting' || this.stopped || (now.archivedAt && !now.cloudStart.at)) return;
      const { newId } = now.cloudStart;
      const next = now.queue.find((q) => !given.has(q.turnId));
      // (All of it taken back since, when it's there already.)
      if (!next && (given.size || !on.cwd)) {
        this.since.delete(threadId);
        this.deps.log.info('a thread started on Cloud', { threadId, newId });
        return this.deps.remove(threadId, newId);
      }
      if (!next) throw new Error('Its message was taken back, so there is nothing to start on Cloud.');
      if (next.videos?.length) throw new Error(given.size || !on.cwd ? "Videos can't go to Cloud yet, and the rest of this has started there. Take that message back, then try again." : "Videos can't go to Cloud yet. Run this here, or send it without them.");
      if (!now.cloudStart.at) this.save(threadId, { step: 'starting', at: runnerId });
      await this.deps.give(
        runnerId,
        { ...asCloudMessage(next), ...on, ...(now.model ? { model: now.model } : {}), ...(now.effort ? { effort: now.effort } : {}), permissionMode: now.permissionMode },
        { id: newId, threadId, ...(note ? { note } : {}) },
      );
      given.add(next.turnId);
    }
  }
}

function asCloudMessage(q: QueuedSend): CloudMessage {
  return {
    messageId: q.turnId, text: q.text, images: q.images,
    ...(q.notOwner ? { notOwner: true as const } : {}),
    ...(q.outside ? { outside: q.outside } : {}),
    // 'full' is a message with no ceiling of its own (sendTo).
    ...(q.ceiling && q.ceiling !== 'full' ? { ceiling: q.ceiling } : {}),
    ...(q.origin === 'runner' || q.origin === 'schedule' ? { origin: q.origin } : {}),
  };
}

function noLogin(logins: Login[], shared: { state: string; message?: string }): string {
  if (logins.every((l) => l.provider !== 'claude')) return `${logins[0]!.title} isn't signed in on Cloud, which runs your Claude logins for now. Pick one of those, or run this here.`;
  if (shared.state === 'failed') return `Your Claude logins couldn't be sent to Cloud. ${shared.message ?? ''}`.trim();
  return `Cloud doesn't have ${logins.length === 1 ? logins[0]!.title : 'any of this pool\'s logins'}. Turn on Use this Mac's Claude logins for Cloud in Settings > Runners, then try again. It needs a year-long token, which you make there.`;
}

/** What Cloud needs to know of a folder here: its repo, and a line on what stays behind. */
export async function repoForCloud(cwd: string): Promise<{ repo?: Repo; note?: string }> {
  const top = await repoTop(cwd);
  if (!top) return { note: "The folder on your Mac isn't in a git repo, so this started in Cloud's work folder, without its files." };
  const repo = await repoOf(cwd, 'Cloud');
  const ahead = await untrustedGit(top, ['rev-list', '--count', `refs/remotes/origin/${repo.baseBranch}..HEAD`]);
  const unpushed = (await changedFiles(top, 1)).length > 0 || (ahead.ok && Number(ahead.stdout.trim()) > 0);
  return { repo, ...(unpushed ? { note: "Changes on your Mac that aren't pushed stayed there." } : {}) };
}
