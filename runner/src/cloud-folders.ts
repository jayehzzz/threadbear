// The owner's cloud runner getting ready for a thread the main Mac starts on
// it (docs/protocol/cloud-start.md): the repo's copy in ~/work, found by its
// origin or cloned, on the branch asked for, and one of the logins named.
// Asked again it carries on where it was, so a slow clone or a lost answer is
// only another ask. The create that follows is an ordinary one.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { untrustedGit } from './safe-git.ts';
import { changedFiles, cloneRepo, repoKey, repoTop } from './move-git.ts';
import { realpath } from './worktrees.ts';
import type { Account } from './protocol.ts';
import type { Repo } from './virtual-runners.ts';

export type Prepared =
  | { state: 'ready'; cwd: string; accountId: string; note?: string }
  | { state: 'working' }
  | { state: 'noLogin' }
  | { state: 'github'; repo: string }
  | { state: 'failed'; message: string };
type Folder = { top: string; note?: string } | { github: true } | { failed: string };

export type CloudFoldersDeps = {
  work: string;
  accounts(): Account[];
  // Which of several logins a new thread would start on.
  pick(accounts: Account[]): string | undefined;
  // Folders of threads that aren't archived, and whether each is at work.
  folders(): { cwd: string; busy: boolean }[];
  // Where a clone is made before it's put in `work`, on the same disk. Only for that.
  scratch: string;
  now(): number;
  gitHubLogin(): Promise<string | undefined>;
  // git's two trips to the network.
  clone?: typeof cloneRepo;
  fetch?: (top: string) => Promise<{ ok: boolean; stderr: string }>;
};

// An answer goes back well inside the main Mac's wait for one.
// Short, as everything else asked of this runner waits behind it.
const ANSWER_MS = 8_000;
// Long enough for the thread a folder was got ready for to start in it, and
// for what a slow one came to to be asked for.
const KEPT_MS = 2 * 60_000;

/** `owner/name`, or the address without its scheme. */
export function repoName(origin: string): string {
  return origin.replace(/^https:\/\//i, '').replace(/^github\.com\//i, '').replace(/\.git\/?$/i, '').replace(/\/+$/, '');
}

const fetchOrigin = (top: string) => untrustedGit(top, ['fetch', '--quiet', 'origin'], { network: 'remote', timeoutMs: 10 * 60_000 });

export class CloudFolders {
  private jobs = new Map<string, Promise<Folder>>();
  // What came of one whose asker had been told it was still going.
  private done = new Map<string, { folder: Folder; at: number }>();
  private told = new Set<string>();
  // Folders got ready for a thread that may not be in them yet.
  private promised = new Map<string, number>();
  private tail: Promise<unknown> = Promise.resolve();
  private deps: CloudFoldersDeps;
  private answerMs: number;
  constructor(deps: CloudFoldersDeps, answerMs = ANSWER_MS) {
    this.deps = deps;
    this.answerMs = answerMs;
  }

  /** Cloning or fetching: the runner stays up for it. */
  busy(): boolean {
    return this.jobs.size > 0;
  }

  async prepare(p: { repo?: Repo; logins: { provider: string; email: string }[] }): Promise<Prepared> {
    const wanted = new Set(p.logins.map((l) => `${l.provider}:${l.email.toLowerCase()}`));
    const logins = this.deps.accounts().filter((a) => a.email && !a.signedOut && !a.planEnded && wanted.has(`${a.provider}:${a.email.toLowerCase()}`));
    const accountId = logins.length > 1 ? (this.deps.pick(logins) ?? logins[0]!.id) : logins[0]?.id;
    if (!accountId) return { state: 'noLogin' };
    if (!p.repo) return { state: 'ready', cwd: this.deps.work, accountId };
    const { repo } = p;
    const key = JSON.stringify([repoKey(repo.origin), repo.baseBranch]);
    const kept = this.done.get(key);
    this.done.delete(key);
    let job = this.jobs.get(key) ?? (kept && this.deps.now() - kept.at < KEPT_MS ? Promise.resolve(kept.folder) : undefined);
    if (!job) {
      // One at a time: two threads of one repo share its copy.
      job = this.tail.then(() => this.folder(repo)).then((f) => ('top' in f && this.promised.set(f.top, this.deps.now()), f)).catch((e: unknown) => ({ failed: e instanceof Error ? e.message : String(e) }));
      this.tail = job;
      this.jobs.set(key, job);
      void job.then((folder) => {
        this.jobs.delete(key);
        if (this.told.delete(key)) this.done.set(key, { folder, at: this.deps.now() });
      });
    }
    let timer: NodeJS.Timeout | undefined;
    const done = await Promise.race([job, new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), this.answerMs)))]);
    clearTimeout(timer);
    if (!done) {
      this.told.add(key);
      return { state: 'working' };
    }
    this.told.delete(key);
    this.done.delete(key);
    if ('failed' in done) return { state: 'failed', message: done.failed };
    if ('github' in done) return { state: 'github', repo: repoName(repo.origin) };
    this.promised.set(done.top, this.deps.now());
    const at = realpath(path.join(done.top, repo.subfolder));
    const inside = (at === done.top || at.startsWith(done.top + path.sep)) && fs.statSync(at, { throwIfNoEntry: false })?.isDirectory();
    const note = [done.note, inside ? undefined : `${repo.subfolder} isn't in Cloud's copy, so this started at the top of the repo.`].filter(Boolean).join(' ');
    return { state: 'ready', cwd: inside ? at : done.top, accountId, ...(note ? { note } : {}) };
  }

  private async folder(repo: Repo): Promise<Folder> {
    fs.mkdirSync(this.deps.work, { recursive: true });
    const names = fs.readdirSync(this.deps.work, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    for (const n of names.filter((n) => !n.startsWith('.'))) {
      const dir = realpath(path.join(this.deps.work, n));
      if (!fs.existsSync(path.join(dir, '.git'))) continue;
      // git writes a Windows path with forward slashes.
      const top = await repoTop(dir);
      if (!top || realpath(top) !== dir) continue;
      // As it was cloned, before any address of git's own is put in its place.
      const origin = (await untrustedGit(dir, ['config', '--get', 'remote.origin.url'])).stdout.trim();
      if (origin && repoKey(origin) === repoKey(repo.origin)) return this.upToDate(dir, repo);
    }
    // One left half cloned by a runner that stopped goes first.
    fs.rmSync(this.deps.scratch, { recursive: true, force: true });
    fs.mkdirSync(this.deps.scratch, { recursive: true });
    const tmp = path.join(this.deps.scratch, crypto.randomBytes(4).toString('hex'));
    const cloned = await (this.deps.clone ?? cloneRepo)(repo.origin, tmp);
    if (!cloned.ok) {
      fs.rmSync(tmp, { recursive: true, force: true });
      return this.refused(repo, cloned.reason);
    }
    const name = path.basename(repoName(repo.origin)).replace(/^\.+/, '') || 'repo';
    let top = path.join(this.deps.work, name);
    for (let i = 2; fs.existsSync(top); i++) top = path.join(this.deps.work, `${name}-${i}`);
    fs.renameSync(tmp, top);
    top = realpath(top);
    return { top, ...(await this.onBranch(top, repo.baseBranch)) };
  }

  // Why a repo can't be had: GitHub says the same of one that isn't there as
  // of one this login can't see.
  private async refused(repo: Repo, reason: string): Promise<Folder> {
    if (!/^https:\/\/github\.com\//i.test(repo.origin) || !/could not read|authentication failed|not found|\b40[13]\b/i.test(reason)) return { failed: reason };
    const login = await this.deps.gitHubLogin();
    return login ? { failed: `GitHub says there's no ${repoName(repo.origin)}, or that ${login} can't see it.` } : { github: true };
  }

  private async upToDate(top: string, repo: Repo): Promise<Folder> {
    const fetched = await (this.deps.fetch ?? fetchOrigin)(top);
    if (!fetched.ok) {
      const no = await this.refused(repo, fetched.stderr);
      if ('github' in no) return no;
      return { top, note: `Cloud couldn't fetch ${repoName(repo.origin)}, so this started from the copy it had.` };
    }
    return { top, ...(await this.onBranch(top, repo.baseBranch)) };
  }

  // The branch as origin has it, unless that would touch another thread's work.
  private async onBranch(top: string, branch: string): Promise<{ note?: string }> {
    const git = async (...args: string[]) => {
      const r = await untrustedGit(top, args);
      return r.ok ? r.stdout.trim() : undefined;
    };
    const now = (await git('rev-parse', '--abbrev-ref', 'HEAD')) ?? 'HEAD';
    const there = `refs/remotes/origin/${branch}`;
    if (branch.startsWith('-') || !(await git('rev-parse', '--verify', '--quiet', `${there}^{commit}`))) return { note: `${branch} isn't on origin, so this started on ${now}.` };
    if ((await changedFiles(top, 1)).length) return { note: `Cloud's copy has changes of its own on ${now}, so this started from those.` };
    const here = () => this.deps.folders().filter((f) => f.cwd === top || f.cwd.startsWith(top + path.sep));
    if (now !== branch) {
      const used = here().length > 0 || this.deps.now() - (this.promised.get(top) ?? -Infinity) < KEPT_MS;
      const pushed = await git('for-each-ref', '--count=1', '--contains', 'HEAD', 'refs/remotes/origin');
      const local = await git('rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`);
      const moved = !used && pushed && (await git(...(local ? ['checkout', '--quiet', branch] : ['checkout', '--quiet', '-b', branch, there]))) !== undefined;
      if (!moved) return { note: `Cloud's copy is on ${now}, ${used ? 'which another thread there is using' : 'with commits origin doesn\'t have'}, so this started on it and not on ${branch}.` };
    }
    if ((await git('rev-parse', 'HEAD')) === (await git('rev-parse', there))) return {};
    // Asked last, right before the files change.
    if (here().some((f) => f.busy)) return { note: `Another thread on Cloud is at work in this folder, so it wasn't brought up to date with origin first.` };
    if ((await git('merge', '--quiet', '--ff-only', there)) === undefined) return { note: `${branch} on Cloud has commits origin doesn't, so this started from those.` };
    return {};
  }
}
