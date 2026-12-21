// Takes back worktrees borrowed with borrow-worktree.sh and never given back
// (docs/thread-worktrees.md, "Borrows nobody gives back").
//
// On 17 Nov 2026 all 50 slots of Mike's threadbear-threads were taken: 25
// were on thread/borrow-* branches from the six days before, landed and
// left (threads that borrow, land and never run --give-back, and a
// sync-main killed mid-check), and the next sync-main couldn't borrow one,
// so main wasn't pushed. Asking every borrower to remember hasn't worked,
// so the runner takes them back, hourly, once that's safe.
//
// A borrow is a checkout in the repo's <repo>-threads folder that isn't
// locked and is on a thread/borrow-* branch, or detached (a spare claimed
// and never set up, a borrow given back half way), and that no thread's
// record holds. It goes back when its borrower has gone and nothing in it
// would be lost:
//
// - The borrower, from the `threadbear-borrow` file borrow-worktree.sh
//   writes beside git's own: a process (sync-main's) that has ended, a
//   thread that's archived, or, with neither recorded or the thread not
//   one of this runner's, a day with nothing done there (git's HEAD log).
//   A thread still open keeps its borrow however long it's quiet.
// - Nothing lost: no rebase, merge or the like half done, no changes or
//   untracked files, HEAD all on main, and no process working in it (its
//   current folder inside). Detached ones always need the quiet day too.
//   A scratch borrow (sync-main's, whose script throws its work away) is
//   the exception: once its process has gone, what it left is aborted and
//   reset to main first.
//
// Then, like --give-back: detached, its borrow branch deleted, and locked as
// a spare, or removed when the repo has MAX_SPARES already. Borrow branches
// nobody has checked out and that are all on main are deleted too.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { CLAIMED, git, listCheckouts, MAIN, MAX_SPARES, readPlainFile, realpath, removeWorktree, SPARE } from './worktrees.ts';
import { LANDING_MARKER, readSlots, type SlotClaim } from './slot.ts';
import { BORROW_FILE, BORROW_PREFIX, parseBorrower, type Borrower } from './borrow-marks.ts';
import { evaluateBorrowEligibility, initBorrowReclaim, moveBorrowReclaim, rollbackPlanOf, workingBranchMatchesBorrow, type BorrowReclaimState } from './borrow-machine.ts';
export { BORROW_FILE };

// How long a borrow nobody's said is still theirs sits unused before it
// goes back. A day: a thread that borrowed and is still working commits,
// rebases or lands well inside that.
const BORROW_IDLE_MS = 24 * 3_600_000;
// Git's own markers of something half done in a checkout.
const HALF_DONE = ['rebase-merge', 'rebase-apply', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'sequencer', 'BISECT_LOG'];

// Never a blocking read: a fifo in its place would hold the runner up.
export function readBorrower(admin: string): Borrower | undefined {
  const text = readPlainFile(path.join(admin, BORROW_FILE), 8192);
  return text === undefined ? undefined : parseBorrower(text);
}

export type SweepOptions = {
  now?: number;
  // This runner's data dir: a borrow recorded from another runner's thread
  // (a dev runner's) is that runner's to judge, while its data dir is there.
  home?: string;
  // The thread's state on this runner: 'unknown' for an id it doesn't have.
  thread: (id: string) => 'open' | 'archived' | 'unknown';
  // Folders threads use (realpaths): their worktrees and current folders.
  // A borrow with one of them in it is never touched.
  held: Set<string>;
  // The threads' worktrees, for what each folder is (slot.ts): one a
  // thread's record names is that thread's, never a borrow.
  claims?: SlotClaim[];
  pidAlive?: (pid: number) => boolean;
  // Every process's current folder; undefined when that can't be read in
  // full, and then nothing is taken back.
  cwds?: () => Promise<string[] | undefined>;
};

type Reclaimed = { path: string; branch?: string; to: 'spare' | 'removed'; why: string; thread?: string };
export type SweepResult = { reclaimed: Reclaimed[]; branches: string[]; skipped: { path: string; why: string }[] };

// Tests' hooks into the moments a race would hit.
export type SweepHooks = {
  afterPick?: () => void;
  beforeDetach?: () => void;
  beforeFinalCheck?: () => void;
  beforeFinalize?: () => void;
  beforeOrphanCheck?: () => void;
};

export async function sweepBorrows(mainCheckout: string, opts: SweepOptions, hooks: SweepHooks = {}): Promise<SweepResult> {
  const result: SweepResult = { reclaimed: [], branches: [], skipped: [] };
  const now = opts.now ?? Date.now();
  const alive = opts.pidAlive ?? pidAlive;
  const checkouts = await listCheckouts(mainCheckout);
  if (!checkouts || !checkouts.some((c) => c.branch === MAIN)) return result;
  const slots = (await readSlots(mainCheckout, opts.claims ?? [], checkouts))!;
  let spares = slots.filter((s) => s.is.kind === 'spare').length;

  // A borrow, or a loose folder (detached, unlocked, no thread's), that no
  // thread works in.
  const candidates = slots
    .filter((s) => (s.is.kind === 'borrowed' || s.is.kind === 'loose') && !holds(opts.held, realpath(s.checkout.path)))
    .map((s) => s.checkout);
  let cwds: string[] | undefined;
  if (candidates.length) {
    cwds = await (opts.cwds ?? processCwds)();
    if (!cwds) return result;
  }
  for (const c of candidates) {
    const skip = (why: string) => void result.skipped.push({ path: c.path, why });
    const admin = (await git(c.path, ['rev-parse', '--absolute-git-dir'])).stdout.trim();
    if (!admin || !fs.existsSync(admin)) continue;
    const record = readPlainFile(path.join(admin, BORROW_FILE), 8192);
    const who = record === undefined ? {} : parseBorrower(record);
    const idle = now - lastUsed(admin) >= BORROW_IDLE_MS;
    const elsewhere = who.home !== undefined && opts.home !== undefined && realpath(who.home) !== realpath(opts.home) && fs.existsSync(who.home);
    const eligibility = evaluateBorrowEligibility({
      checkoutBranch: c.branch,
      workingBranch: workingBranch(admin),
      who,
      idle,
      elsewhere,
      pidAlive: who.pid !== undefined ? alive(who.pid) : false,
      threadStatus: who.thread ? opts.thread(who.thread) : 'unknown',
      processInside: holds(cwds!, realpath(c.path)),
    });
    if (eligibility.kind === 'keep') continue;
    if (eligibility.kind === 'skip') {
      skip(eligibility.reason);
      continue;
    }
    const { why, scratch } = eligibility;
    const ours = () => workingBranchMatchesBorrow(workingBranch(admin), who, idle, scratch);
    // Snapshot any existing `locked.claimed-*` markers (name -> mtimeMs) so a
    // 24h-old abandoned claim can be reclaimed as a loose slot, while any lock
    // (`locked`) or newly-created/fresh claim file blocks reclaim & rollback.
    const snapshotClaims = (): Map<string, number> | undefined => {
      try {
        const out = new Map<string, number>();
        for (const f of fs.readdirSync(admin)) {
          if (f.startsWith(`locked${CLAIMED}`)) {
            try {
              out.set(f, fs.statSync(path.join(admin, f)).mtimeMs);
            } catch {
              // Removed concurrently.
            }
          }
        }
        return out;
      } catch {
        return undefined;
      }
    };
    const initialClaims = snapshotClaims();
    const hasLockOrNewClaim = (): boolean => {
      try {
        for (const f of fs.readdirSync(admin)) {
          if (f === 'locked') return true;
          if (f.startsWith(`locked${CLAIMED}`)) {
            let mtime: number;
            try {
              mtime = fs.statSync(path.join(admin, f)).mtimeMs;
            } catch {
              continue;
            }
            if (!initialClaims || initialClaims.get(f) !== mtime || now - mtime < BORROW_IDLE_MS) return true;
          }
        }
        return false;
      } catch {
        return true;
      }
    };
    // Before each git that changes it: still the checkout git made there
    // (not a link to somewhere else, main say), still unlocked/unclaimed,
    // still this borrow (its record unchanged: given back and borrowed again,
    // it's someone else's), and, given `head`, still on that.
    const stillExclusivelyOurs = (head?: string) => {
      const here = checkoutItself(c.path, admin);
      if (!here || hasLockOrNewClaim() || readPlainFile(path.join(admin, BORROW_FILE), 8192) !== record) return undefined;
      if (head !== undefined && readHead(admin) !== head) return undefined;
      // A detached one claimed meanwhile (its claimer is setting it up).
      if (!c.branch && now - lastUsed(admin) < BORROW_IDLE_MS && !scratch) return undefined;
      return here;
    };
    const threadReopened = () => Boolean(who.thread && !elsewhere && who.pid === undefined && opts.thread(who.thread) === 'open');
    const still = (head?: string) => (threadReopened() ? undefined : stillExclusivelyOurs(head));
    const CHANGED = 'it changed while it was looked at';
    const recordFile = path.join(admin, BORROW_FILE);
    let reclaim: BorrowReclaimState = initBorrowReclaim({ why, scratch, ...(record !== undefined ? { record } : {}) });
    const abortReclaim = async (reason: string, optsRollback?: { recreateBranch?: boolean; skipBranchRestore?: boolean }) => {
      reclaim = moveBorrowReclaim(reclaim, { kind: 'abort', reason });
      const plan = rollbackPlanOf(reclaim, { recreateBranch: optsRollback?.recreateBranch });
      let restoredRecord = !plan.restoreRecord;
      if (plan.restoreRecord && record !== undefined) {
        // Never write a stale BORROW_FILE into a slot another sweeper/claimer
        // already locked or claimed, and create atomically without following
        // symlinks (`wx`).
        const here = checkoutItself(c.path, admin);
        if (here && !hasLockOrNewClaim() && (!plan.restoreBranch || readHead(admin) === plan.restoreBranch.expectedHead)) {
          try {
            fs.writeFileSync(recordFile, record, { flag: 'wx' });
            restoredRecord = true;
          } catch {
            // Someone else already wrote a record or symlink: do not touch it.
          }
        }
      }
      if (plan.restoreBranch && !optsRollback?.skipBranchRestore && restoredRecord) {
        // Rollback guards against concurrent ownership/HEAD changes, never
        // against the borrowing thread reopening: putting the branch back is
        // what leaves the reopened thread on its branch instead of detached.
        const here = stillExclusivelyOurs(plan.restoreBranch.expectedHead);
        if (here) {
          const args = plan.restoreBranch.mode === 'recreate' ? ['checkout', '-q', '-B', plan.restoreBranch.branch] : ['checkout', '-q', plan.restoreBranch.branch];
          await git(here, args);
        }
      }
      skip(reason);
    };
    hooks.afterPick?.();
    let head = readHead(admin);
    if (scratch) {
      // Its script's work, thrown away as the script itself would have.
      let here: string | undefined;
      for (const args of [['rebase', '--abort'], ['merge', '--abort'], ['cherry-pick', '--abort']]) {
        if (!(here = still()) || !ours()) {
          here = undefined;
          break;
        }
        await git(here, args);
      }
      // Back on its borrow branch, as it always is outside a rebase.
      head = readHead(admin);
      if (!here || !head?.startsWith(`ref: refs/heads/${BORROW_PREFIX}`) || !(here = still(head))) {
        await abortReclaim(CHANGED);
        continue;
      }
      if (!(await git(here, ['reset', '-q', '--hard', MAIN])).ok) {
        await abortReclaim("git couldn't reset it");
        continue;
      }
      if ((here = still(head))) await git(here, ['clean', '-fdq']);
      reclaim = moveBorrowReclaim(reclaim, { kind: 'scratchResetDone' });
    }
    const branch = head?.startsWith('ref: refs/heads/') ? head.slice('ref: refs/heads/'.length) : undefined;
    if (branch !== undefined && !branch.startsWith(BORROW_PREFIX)) continue;
    reclaim = moveBorrowReclaim(reclaim, { kind: 'branchResolved', ...(branch !== undefined ? { branch } : {}) });
    // Clean, nothing half done, and all on main: asked again after the
    // detach, so a commit or an edit made meanwhile keeps it.
    const unsafe = async (): Promise<string | undefined> => {
      if (HALF_DONE.some((f) => fs.existsSync(path.join(admin, f)))) return 'something is half done there (a rebase, a merge)';
      const status = await git(c.path, ['status', '--porcelain', '--untracked-files=all']);
      if (!status.ok || status.stdout.trim()) return status.ok ? 'it has changes or untracked files' : "git couldn't read it";
      const tip = (await git(c.path, ['rev-parse', 'HEAD'])).stdout.trim();
      if (!tip || !(await landed(mainCheckout, tip))) return `it has commits that aren't on ${MAIN}`;
      return undefined;
    };
    const first = await unsafe();
    if (first) {
      await abortReclaim(first);
      continue;
    }
    reclaim = moveBorrowReclaim(reclaim, { kind: 'preCheckPassed' });
    hooks.beforeDetach?.();
    const hereBeforeDetach = still(head);
    if (!hereBeforeDetach) {
      await abortReclaim(CHANGED);
      continue;
    }
    if (branch && !(await git(hereBeforeDetach, ['checkout', '-q', '--detach'])).ok) {
      await abortReclaim("git couldn't detach it");
      continue;
    }
    const tip = (await git(c.path, ['rev-parse', 'HEAD'])).stdout.trim();
    reclaim = moveBorrowReclaim(reclaim, { kind: 'detached', tip, didDetach: Boolean(branch) });
    const second = await unsafe();
    if (second) {
      // A commit or an edit came in while it was looked at: back on its
      // branch, moved to what's there now so a new commit stays on it.
      await abortReclaim(second, { recreateBranch: true });
      continue;
    }
    // The branch itself landed too (nothing else has it checked out to
    // move it now).
    if (branch) {
      if (!((await landed(mainCheckout, `refs/heads/${branch}`)) && (await git(mainCheckout, ['branch', '-q', '-D', branch])).ok)) {
        await abortReclaim(`its branch has commits that aren't on ${MAIN}`);
        continue;
      }
      reclaim = moveBorrowReclaim(reclaim, { kind: 'branchDeleted', didDelete: true });
    } else {
      reclaim = moveBorrowReclaim(reclaim, { kind: 'branchDeleted', didDelete: false });
    }
    // Its status once more, then straight to the lock: once it's a spare,
    // the next borrower's reset would take an edit made before this.
    const last = await git(c.path, ['status', '--porcelain', '--untracked-files=all']);
    if (!last.ok || last.stdout.trim()) {
      await abortReclaim('it changed as it was being set aside', { recreateBranch: true });
      continue;
    }
    hooks.beforeFinalCheck?.();
    if (!still(tip)) {
      if (threadReopened() && stillExclusivelyOurs(tip)) {
        // The checkout is still exclusively ours; only the borrowing thread
        // reopened, so put its branch back instead of leaving it detached.
        await abortReclaim(CHANGED, { recreateBranch: true });
      } else {
        // Ownership or HEAD changed concurrently (e.g. locked as spare or
        // re-borrowed): fail closed and do NOT touch the checkout.
        await abortReclaim(CHANGED, { skipBranchRestore: true });
      }
      continue;
    }
    // Its record goes first: once locked, the next borrower may write its own.
    fs.rmSync(recordFile, { force: true });
    reclaim = moveBorrowReclaim(reclaim, { kind: 'recordRemoved' });
    hooks.beforeFinalize?.();
    let to: Reclaimed['to'];
    if (spares < MAX_SPARES && (await git(mainCheckout, ['worktree', 'lock', '--reason', SPARE, c.path])).ok) {
      spares++;
      to = 'spare';
    } else if ((await removeWorktree(mainCheckout, c.path, () => !threadReopened() && !hasLockOrNewClaim() && readHead(admin) === tip && !!checkoutItself(c.path, admin))).ok) {
      // Refused for one with changes or untracked files, and if it changed
      // or was claimed while that was checked (its record's gone by now).
      to = 'removed';
    } else {
      await abortReclaim("git couldn't lock or remove it", { recreateBranch: true });
      continue;
    }
    reclaim = moveBorrowReclaim(reclaim, { kind: 'reclaimed', to });
    result.reclaimed.push({ path: c.path, ...(branch ? { branch } : {}), to, why, ...(who.thread ? { thread: who.thread } : {}) });
  }

  // Borrow branches left behind with no checkout (their folder was reused
  // or removed by hand), all on main.
  const refs = await git(mainCheckout, ['for-each-ref', '--format=%(refname:short)', `refs/heads/${BORROW_PREFIX}*`]);
  const out = await listCheckouts(mainCheckout);
  if (out && refs.ok) {
    hooks.beforeOrphanCheck?.();
    // During a group check HEAD points at the combined commits. On 15 Dec
    // the hourly sweep deleted the branch tb land needed to switch back to.
    // Check ownership after listing refs so a new borrow can't slip in.
    const inUse = new Set(out.map((c) => c.branch).filter(Boolean));
    // A worktree can move between the listing and this read. Its
    // administrative directory stays put, including both records.
    const dirs = await git(mainCheckout, ['rev-parse', '--git-path', 'worktrees']);
    if (!dirs.ok || !dirs.stdout.trim()) return result;
    const root = path.resolve(mainCheckout, dirs.stdout.trim());
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return result;
      entries = []; // A repo with no linked worktrees.
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const admin = path.join(root, entry.name);
      // A spare has been given back, even if an old marker remains.
      if (readPlainFile(path.join(admin, 'locked'), 8192)?.trim() === SPARE) continue;
      const branch = readBorrower(admin)?.branch;
      if (branch) inUse.add(branch);
      // Older borrows may have only the group check's marker. As in
      // landTargetFromGit, it applies only while detached.
      const head = readHead(admin);
      if (head?.startsWith('ref: refs/heads/')) {
        // Between retries it can be back on its branch just for this
        // read, detached both at the listing and again at deletion.
        inUse.add(head.slice('ref: refs/heads/'.length));
        continue;
      }
      const text = readPlainFile(path.join(admin, LANDING_MARKER), 8192);
      if (!text) continue;
      try {
        const marker = JSON.parse(text) as { branch?: unknown };
        if (typeof marker?.branch === 'string') inUse.add(marker.branch);
      } catch {
        // A broken marker can't put a branch back. Its borrow record
        // still counts, and other abandoned branches can still go.
      }
    }
    for (const b of refs.stdout.split('\n').map((l) => l.trim()).filter(Boolean)) {
      if (inUse.has(b)) continue;
      // Asked of main itself: -d alone goes by a branch's upstream when it
      // has one, and a pushed branch's work needn't be on main.
      if (!(await landed(mainCheckout, `refs/heads/${b}`))) continue;
      if ((await git(mainCheckout, ['branch', '-q', '-D', b])).ok) result.branches.push(b);
    }
  }
  return result;
}

// The folder as the checkout git made there, by its real path: a real
// folder, no link in its last part, whose .git names `admin`. Synchronous,
// so it's the last thing before the git it guards (worktreeFolderNow in
// worktrees.ts does the same for a thread's own).
function checkoutItself(dir: string, admin: string): string | undefined {
  try {
    if (!fs.lstatSync(dir).isDirectory()) return undefined;
  } catch {
    return undefined;
  }
  const real = realpath(dir);
  if (real !== path.join(realpath(path.dirname(dir)), path.basename(dir))) return undefined;
  const named = readPlainFile(path.join(real, '.git'), 8192)?.split('\n').find((l) => l.startsWith('gitdir:'))?.slice('gitdir:'.length).trim();
  return named && realpath(path.resolve(real, named)) === realpath(admin) ? real : undefined;
}

// Everything at `ref` is on main: as an ancestor, or by patch, as
// --give-back allows (a group check in tb land rebases a branch again before
// main moves, so main can have the same changes under new ids). `git cherry`
// marks each commit main has no equal of with "+".
async function landed(mainCheckout: string, ref: string): Promise<boolean> {
  if ((await git(mainCheckout, ['merge-base', '--is-ancestor', ref, MAIN])).ok) return true;
  const cherry = await git(mainCheckout, ['cherry', MAIN, ref]);
  return cherry.ok && !cherry.stdout.split('\n').some((l) => l.startsWith('+'));
}

function holds(folders: Iterable<string>, dir: string): boolean {
  for (const f of folders) if (f === dir || f.startsWith(dir + path.sep)) return true;
  return false;
}

// When anything last happened in the checkout: git appends to its HEAD log
// on every commit, checkout, reset and rebase step. Not the index, which a
// plain `git status` (this sweep's own) rewrites.
function lastUsed(admin: string): number {
  let last = 0;
  // A claim being set up (worktrees.ts claimSpare, borrow-worktree.sh).
  let claims: string[] = [];
  try {
    claims = fs.readdirSync(admin).filter((f) => f.startsWith(`locked${CLAIMED}`));
  } catch {
    // Gone.
  }
  for (const f of [path.join(admin, 'logs', 'HEAD'), path.join(admin, 'HEAD'), path.join(admin, BORROW_FILE), ...claims.map((c) => path.join(admin, c))]) {
    try {
      last = Math.max(last, fs.statSync(f).mtimeMs);
    } catch {
      // Not there.
    }
  }
  return last;
}

// The branch a checkout is working on: a rebase's own (HEAD is detached
// while it runs), or HEAD's. undefined when detached.
function workingBranch(admin: string): string | undefined {
  for (const d of ['rebase-merge', 'rebase-apply']) {
    const name = readPlainFile(path.join(admin, d, 'head-name'), 8192)?.trim();
    if (name) return name.startsWith('refs/heads/') ? name : undefined;
  }
  const head = readHead(admin);
  return head?.startsWith('ref: ') ? head.slice('ref: '.length) : undefined;
}

function readHead(admin: string): string | undefined {
  return readPlainFile(path.join(admin, 'HEAD'), 8192)?.trim();
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: there, but someone else's.
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

// Every process's current folder (this user's, which is whose would be
// working in a borrow). /proc on Linux; lsof elsewhere.
export function processCwds(): Promise<string[] | undefined> {
  if (process.platform === 'linux') {
    try {
      const out: string[] = [];
      for (const p of fs.readdirSync('/proc')) {
        if (!/^\d+$/.test(p)) continue;
        try {
          out.push(fs.readlinkSync(`/proc/${p}/cwd`));
        } catch {
          // Gone, or not ours.
        }
      }
      return Promise.resolve(out);
    } catch {
      return Promise.resolve(undefined);
    }
  }
  if (process.platform === 'win32') return Promise.resolve(undefined);
  return new Promise((resolve) => {
    // This user's processes only, so it can read them all and exits 0; any
    // failure (a timeout, too much output) means the list may be missing
    // the very process working in a borrow, so it counts as unknown.
    execFile('lsof', ['-n', '-P', '-a', '-u', String(process.getuid?.() ?? ''), '-d', 'cwd', '-Fn'], { maxBuffer: 64 * 1024 * 1024, timeout: 60_000 }, (err, stdout) => {
      if (err) return resolve(undefined);
      resolve(String(stdout).split('\n').filter((l) => l.startsWith('n')).map((l) => l.slice(1)));
    });
  });
}
