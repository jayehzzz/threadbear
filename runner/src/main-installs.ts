// Keeps the main checkout's node_modules matching its package-lock.json
// (docs/thread-worktrees.md, "node_modules"). Threads' worktrees link their
// node_modules to the main checkout's (worktree-setup.sh), so an install
// there that's behind its lock breaks typecheck and lint in every one of
// them. On 8 Dec a landing added @tanstack/oracles and nothing installed it:
// worktree-setup.sh was the only thing that refreshed the main checkout's
// install, only for a new thread, and never with anything at all
// uncommitted there (an unrelated doc was). So now it's done where main
// moves: after `tb land` (for the locks that landing changed, in a repo
// whose worktrees link to the main checkout's installs), after
// scripts/sync-main.sh, and from worktree-setup.sh.
//
// npm never runs in the checkout. It reads more there than anyone can list
// (a parent workspace, .npmrc settings that name programs, binding.gyp, a
// shrinkwrap) and runs scripts, a thread below Full access can write the
// checkout's files, and git status there can be told to look away (the
// index's skip-worktree bits, info/exclude): three reviews broke every
// "is it clean?" rule (Codex and Gemini, Opus, 9 Dec). So it's `npm ci` of
// main's commit, in a folder in the runner's data dir that no thread can
// write, from that commit's package.json, lock, .npmrc and tarballs alone,
// and that node_modules is renamed in. Only a commit a landing, a fetch from
// GitHub or the owner vouched for (landed-main.json, which the self-update
// trusts the same way): a thread can write main's HEAD in other repos, and
// .git/objects in this one, so each file is read through its commit's
// hashes (verifiedGitBlob). Scripts run there, as that commit is trusted. A
// folder whose own package.json runs install scripts, or has a binding.gyp,
// can't be built apart from the checkout, so it's left for a person.
//
// Behind: the lock isn't the one this last installed (a stamp in
// node_modules), or npm's record of what it installed
// (node_modules/.package-lock.json) has changed since the stamp and differs
// from the lock (someone ran npm there), or, with no stamp yet, that record
// lacks a package the lock has.
//
// One refresh at a time per main checkout: the work runs in a child of this
// file (`--locked`) under an OS lock (lockf, flock), and looks again once it
// holds it. Not on Windows, where a folder in use can't be renamed.
//
// Builtins and safe-git only, so it runs from a checkout whose own
// node_modules is the stale one: `node runner/src/main-installs.ts <main>
// [folder...]` (no folders: every folder git tracks a package-lock.json in).
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { untrustedGit, verifiedGitBlob } from './safe-git.ts';
import { dataDirFor } from './platform.ts';
import { isMainVouched } from './vouched-main.ts';

type Entry = { version?: string; optional?: boolean; link?: boolean; resolved?: string; integrity?: string; os?: string[]; cpu?: string[]; libc?: string[] };
type Lock = { packages?: Record<string, Entry> };

const STAMP = '.threadbear-installed.json';
const SELF = fileURLToPath(import.meta.url);
// Scripts npm runs from the folder's own package.json on ci.
const LIFECYCLE = ['preinstall', 'install', 'postinstall', 'prepublish', 'preprepare', 'prepare', 'postprepare', 'dependencies', 'predependencies', 'postdependencies'];

const readJson = (file: string): unknown => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
};

const hashOf = (b: Buffer): string => createHash('sha256').update(b).digest('hex');
const lockHash = (dir: string): string | undefined => {
  try {
    return hashOf(fs.readFileSync(path.join(dir, 'package-lock.json')));
  } catch {
    return undefined;
  }
};
const mtime = (f: string): number => {
  try {
    return fs.lstatSync(f).mtimeMs;
  } catch {
    return 0;
  }
};

const readStamp = (modules: string): string | undefined => {
  const s = readJson(path.join(modules, STAMP)) as { lock?: unknown } | undefined;
  return typeof s?.lock === 'string' ? s.lock : undefined;
};

// Written beside and renamed over, so a link put there is replaced, never
// followed.
const writeStamp = (modules: string, lock: string): void => {
  const tmp = path.join(modules, `${STAMP}.${process.pid}`);
  try {
    fs.writeFileSync(tmp, JSON.stringify({ lock }) + '\n', { flag: 'wx' });
    fs.renameSync(tmp, path.join(modules, STAMP));
  } catch {
    fs.rmSync(tmp, { force: true });
  }
};

// Whether `dir` has an npm install of its own to keep up: a real
// node_modules folder (not a worktree's link to another's) that npm made
// (pnpm, yarn and bun leave no .package-lock.json there).
export function hasInstall(dir: string): boolean {
  try {
    if (!fs.lstatSync(path.join(dir, 'node_modules')).isDirectory()) return false;
  } catch {
    return false;
  }
  if (!fs.existsSync(path.join(dir, 'package-lock.json'))) return false;
  if (['pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb'].some((f) => fs.existsSync(path.join(dir, f)))) return false;
  return fs.existsSync(path.join(dir, 'node_modules', '.package-lock.json')) || fs.existsSync(path.join(dir, 'node_modules', STAMP));
}

// Whether npm would install an optional package here (its os, cpu, and on
// Linux its libc).
let libc: string | undefined | null = null;
const LIBC = (): string | undefined => (libc !== null ? libc : (libc = process.platform === 'linux' ? ((process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined)?.header?.glibcVersionRuntime ? 'glibc' : 'musl') : undefined));
const fits = (e: Entry): boolean => {
  const ok = (list: string[] | undefined, v: string | undefined) => !list?.length || v === undefined || list.includes(v) || (list.every((x) => x.startsWith('!')) && !list.includes(`!${v}`));
  return ok(e.os, process.platform) && ok(e.cpu, process.arch) && ok(e.libc, LIBC());
};

// Where npm's record of what it installed differs from the lock, or
// undefined.
export function recordBehind(dir: string): string | undefined {
  const lock = (readJson(path.join(dir, 'package-lock.json')) as Lock | undefined)?.packages;
  if (!lock) return undefined;
  const had = (readJson(path.join(dir, 'node_modules', '.package-lock.json')) as Lock | undefined)?.packages;
  if (!had) return 'nothing says what npm installed';
  const name = (k: string) => k.slice(k.lastIndexOf('node_modules/') + 'node_modules/'.length);
  for (const [k, want] of Object.entries(lock)) {
    if (!k.includes('node_modules/')) continue;
    const got = had[k];
    if (!got) {
      if (!want.optional || fits(want)) return `${name(k)} isn't installed`;
    } else if (got.version !== want.version || got.resolved !== want.resolved || got.integrity !== want.integrity) {
      return `${name(k)} is ${got.version ?? got.resolved ?? '?'}, the lock says ${want.version ?? want.resolved ?? '?'}`;
    }
  }
  for (const k of Object.keys(had)) if (k.includes('node_modules/') && !lock[k]) return `${name(k)} is no longer in the lock`;
  return undefined;
}

// Why `dir`'s install is behind its lock, or undefined. Writes nothing.
export function behindLock(dir: string): string | undefined {
  const hash = lockHash(dir);
  if (!hash) return undefined;
  const modules = path.join(dir, 'node_modules');
  const stamp = readStamp(modules);
  if (stamp && stamp !== hash) return 'its package-lock.json changed since the last install';
  // npm has been run there since (by hand, or through a link): ask its record.
  if (stamp && mtime(path.join(modules, '.package-lock.json')) <= mtime(path.join(modules, STAMP))) return undefined;
  return recordBehind(dir);
}

export type RefreshOptions = {
  // Folders to look at, absolute or relative to `main`; left out, every
  // folder git tracks a package-lock.json in.
  dirs?: string[];
  // One that has no npm install counts as a failure (worktree setup then
  // installs its own) rather than nothing to do.
  strict?: boolean;
  // Only folders some worktree of the repo links its node_modules to (tb
  // land, in any repo: one that doesn't share installs isn't touched).
  onlyLinked?: boolean;
  log?: (line: string) => void;
  // The npm to run. Default: THREADBEAR_NPM, else the one beside this node.
  npm?: string;
  // The runner's data dir (cfg.home): its landed-main.json and its builds.
  // Default: THREADBEAR_HOME (or the Mac app's THREADBEAR_DATA_DIR), else the
  // usual place.
  home?: string;
  // How long to wait for another refresh, and how long the installs may take.
  waitMs?: number;
  workMs?: number;
};

async function trackedLockDirs(main: string): Promise<string[]> {
  const r = await untrustedGit(main, ['ls-files', '-z', '--', ':(glob)**/package-lock.json']);
  if (!r.ok) return [];
  return r.stdout.split('\0').filter((f) => f && !f.split('/').includes('node_modules')).map((f) => path.join(main, path.dirname(f)));
}

const realOf = (p: string): string | undefined => {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return undefined;
  }
};

// The folders of `dirs` some other worktree of the repo links node_modules to.
async function linkedTo(main: string, dirs: string[]): Promise<string[]> {
  const r = await untrustedGit(main, ['worktree', 'list', '--porcelain']);
  if (!r.ok) return [];
  const mainReal = realOf(main);
  const trees = r.stdout.split('\n').filter((l) => l.startsWith('worktree ')).map((l) => l.slice('worktree '.length)).filter((t) => realOf(t) !== mainReal);
  return dirs.filter((d) => {
    const target = realOf(path.join(d, 'node_modules'));
    const rel = path.relative(main, d);
    return !!target && trees.some((t) => {
      const link = path.join(t, rel, 'node_modules');
      return !!fs.lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink() && realOf(link) === target;
    });
  });
}

// npm as a command: THREADBEAR_NPM, else the npm beside this node.
function npmCommand(): string[] {
  if (process.env.THREADBEAR_NPM) return [process.env.THREADBEAR_NPM];
  const beside = path.join(path.dirname(process.execPath), 'npm');
  return [fs.existsSync(beside) ? beside : 'npm'];
}

// npm config from the caller's environment stays out (a script-shell or
// node-options), and so does NODE_ENV=production, which leaves devDependencies out.
const npmEnv = (): NodeJS.ProcessEnv => Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^npm_/i.test(k) && k !== 'NODE_ENV' && k !== 'THREADBEAR_NPM'));

// `cmd`, stopped at the deadline (or by `stop`): TERM, then KILL 10 s
// later. `group`: in a process group of its own, which the signals reach
// all of (the lock, the child holding it, and npm under that, which stays in
// the child's group so one signal reaches it too).
function run(cmd: string[], cwd: string, env: NodeJS.ProcessEnv, deadlineMs: number, opts: { onLine?: (line: string) => void; group?: boolean } = {}): { done: Promise<{ ok: boolean; out: string; err: string }>; stop: () => void } {
  const { onLine, group = false } = opts;
  const p = spawn(cmd[0], cmd.slice(1), { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: group });
  const signal = (s: NodeJS.Signals) => {
    try {
      if (p.pid) process.kill(group ? -p.pid : p.pid, s);
    } catch { /* gone */ }
  };
  let killer: NodeJS.Timeout | undefined;
  const stop = () => {
    signal('SIGTERM');
    killer ??= setTimeout(() => signal('SIGKILL'), 10_000);
  };
  const timer = setTimeout(stop, deadlineMs);
  const done = new Promise<{ ok: boolean; out: string; err: string }>((resolve) => {
    let out = '';
    let err = '';
    let partial = '';
    p.stdout.on('data', (d: Buffer) => {
      out += d;
      if (!onLine) return;
      partial += d;
      const lines = partial.split('\n');
      partial = lines.pop()!;
      for (const l of lines) onLine(l);
    });
    p.stderr.on('data', (d: Buffer) => { out += d; err += d; });
    const finish = (ok: boolean, extra = '') => {
      clearTimeout(timer);
      clearTimeout(killer);
      if (onLine && partial) onLine(partial);
      resolve({ ok, out: out + extra, err: err + extra });
    };
    p.once('error', (e) => finish(false, e.message));
    p.once('close', (code) => finish(code === 0));
  });
  return { done, stop };
}

const tail = (out: string) => out.trim().split('\n').slice(-3).join(' / ');

const homeDir = (home?: string): string => home ?? [process.env.THREADBEAR_HOME, process.env.THREADBEAR_DATA_DIR].find((h) => h && path.isAbsolute(h)) ?? dataDirFor();

// The main checkout's folder in the runner's data dir, which no thread can
// write: its builds, and beside it the lock file.
function buildRoot(main: string, home: string): string {
  const root = path.join(home, 'runner', 'npm-builds', hashOf(Buffer.from(fs.realpathSync(main))).slice(0, 16));
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  return root;
}

// What one commit has at `rel`, read through its hashes, or undefined when
// the commit hasn't it. Throws when it lists the file but can't read it.
async function blob(main: string, commit: string, rel: string): Promise<Buffer | undefined> {
  return verifiedGitBlob(main, `${commit}:${rel}`, { strict: true });
}

// The folder `dir` of the checkout `main`, rebuilt from `commit` in a folder
// in `root` and swapped in. Says why not, or undefined when it's done.
async function rebuild(main: string, dir: string, commit: string, root: string, endAt: number, stopping: { stopped: boolean; stop?: () => void }): Promise<string | undefined> {
  const rel = path.relative(main, dir).split(path.sep).join('/');
  const at = (f: string) => (rel ? `${rel}/${f}` : f);
  const lockBytes = await blob(main, commit, at('package-lock.json'));
  const pkgBytes = await blob(main, commit, at('package.json'));
  if (!lockBytes || !pkgBytes) return "main hasn't a package.json and package-lock.json there";
  if (lockHash(dir) !== hashOf(lockBytes)) return 'its package-lock.json has uncommitted changes';
  if (await blob(main, commit, at('npm-shrinkwrap.json'))) return 'it has an npm-shrinkwrap.json, which this leaves to npm in the checkout';
  if (await blob(main, commit, at('binding.gyp'))) return 'it has a binding.gyp, which builds from the rest of the checkout';
  let pkg: { scripts?: Record<string, unknown>; workspaces?: unknown; gypfile?: unknown } | null;
  let locked: Lock | null;
  try {
    pkg = JSON.parse(pkgBytes.toString('utf8')) as typeof pkg;
    locked = JSON.parse(lockBytes.toString('utf8')) as typeof locked;
  } catch {
    return "its package.json or lock isn't JSON";
  }
  if (!pkg || typeof pkg !== 'object' || !locked || typeof locked !== 'object') return "its package.json or lock isn't an object";
  const own = LIFECYCLE.find((s) => pkg.scripts?.[s] !== undefined);
  if (own || pkg.workspaces !== undefined || pkg.gypfile) return `its package.json ${own ? `runs ${own} on install` : 'has workspaces or a gypfile'}, which needs the rest of the checkout`;
  const expectDir = realOf(dir);
  // The swap is a rename: on another disk from the data dir, not worth a build.
  try {
    if (fs.statSync(root).dev !== fs.statSync(dir).dev) return "the runner's data dir is on another disk from the checkout";
  } catch {
    return "the folder can't be read";
  }
  if (!expectDir || !expectDir.startsWith((realOf(main) ?? main) + path.sep) && expectDir !== realOf(main)) return 'the folder is outside the main checkout';
  const build = fs.mkdtempSync(path.join(root, 'build-'));
  let keepBuild = false;
  let cwdMoved: string | undefined;
  try {
    fs.writeFileSync(path.join(build, 'package.json'), pkgBytes);
    fs.writeFileSync(path.join(build, 'package-lock.json'), lockBytes);
    const npmrc = await blob(main, commit, at('.npmrc'));
    if (npmrc) fs.writeFileSync(path.join(build, '.npmrc'), npmrc);
    // Local packages: tarballs as committed; a linked folder can't come
    // without the rest of the checkout.
    for (const [k, p] of Object.entries(locked.packages ?? {})) {
      if (!p || typeof p !== 'object') return 'its lock has an entry that isn\'t an object';
      if (p.link || (k && !k.includes('node_modules/'))) return `its lock links a folder of the checkout (${p.resolved ?? k})`;
      if (typeof p.resolved !== 'string' || !p.resolved.startsWith('file:')) continue;
      let f: string;
      try {
        f = decodeURIComponent(p.resolved.slice('file:'.length));
      } catch {
        return `its lock names ${p.resolved}, which isn't a path`;
      }
      const into = path.resolve(build, f);
      const local = path.posix.normalize(rel ? `${rel}/${f}` : f);
      if (path.relative(build, into).startsWith('..') || local.startsWith('..') || path.isAbsolute(f)) return `its lock installs ${f} from outside its folder`;
      const b = await blob(main, commit, local);
      if (!b) return `main hasn't ${local}, which its lock installs`;
      fs.mkdirSync(path.dirname(into), { recursive: true });
      fs.writeFileSync(into, b);
    }
    if (stopping.stopped) return 'it was stopped';
    // --no-workspaces: npm doesn't go looking up the folders for a root.
    const r = run([...npmCommand(), 'ci', '--no-workspaces', '--no-audit', '--no-fund', '--loglevel=error'], build, npmEnv(), Math.max(1, endAt - Date.now()));
    stopping.stop = r.stop;
    const done = await r.done;
    stopping.stop = undefined;
    if (stopping.stopped) return 'it was stopped';
    if (!done.ok) return `npm ci failed: ${tail(done.out)}`;
    const fresh = path.join(build, 'node_modules');
    fs.mkdirSync(fresh, { recursive: true });
    writeStamp(fresh, hashOf(lockBytes));
    // Two renames, back to back: the old one aside, the new one in. Done
    // from inside the folder, by a name relative to it: a folder above it
    // (the checkout threads can write) swapped for a link from here on can't
    // send them anywhere else. It's asked first that it's still the folder.
    const back = process.cwd();
    process.chdir(dir);
    cwdMoved = back;
    const target = 'node_modules';
    const old = path.join(build, 'old-node_modules');
    if (realOf('.') !== expectDir || !fs.lstatSync(target, { throwIfNoEntry: false })?.isDirectory()) return 'the folder moved while npm ran';
    try {
      fs.renameSync(target, old);
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'EXDEV' ? "the runner's data dir is on another disk from the checkout" : `couldn't move the old node_modules aside: ${(e as Error).message}`;
    }
    try {
      fs.renameSync(fresh, target);
    } catch (e) {
      try {
        fs.renameSync(old, target);
      } catch {
        // Kept where it can be put back by hand, not removed with the build.
        const kept = `node_modules.threadbear-old-${process.pid}`;
        try {
          fs.renameSync(old, kept);
        } catch {
          keepBuild = true;
          return `couldn't move the new node_modules in (${(e as Error).message}), nor the old one back: it's at ${old}`;
        }
        return `couldn't move the new node_modules in (${(e as Error).message}), nor the old one back: it's at ${path.join(dir, kept)}`;
      }
      return `couldn't move the new node_modules in: ${(e as Error).message}`;
    }
    return undefined;
  } finally {
    if (cwdMoved) process.chdir(cwdMoved);
    if (!keepBuild) fs.rmSync(build, { recursive: true, force: true });
  }
}

async function headOf(main: string): Promise<string | undefined> {
  const r = await untrustedGit(main, ['rev-parse', '--verify', 'HEAD^{commit}']);
  return r.ok ? r.stdout.trim() : undefined;
}

// Holding the lock: each folder looked at again, and rebuilt if behind,
// all within `workMs`. A signal stops npm and anything not yet started; a
// swap already going finishes (it's two renames, done before a signal is
// handled).
async function refreshLocked(main: string, dirs: string[], workMs: number, home: string): Promise<boolean> {
  const endAt = Date.now() + workMs;
  const stopping: { stopped: boolean; stop?: () => void } = { stopped: false };
  for (const s of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    process.once(s, () => {
      stopping.stopped = true;
      stopping.stop?.();
    });
  }
  const root = buildRoot(main, home);
  // Builds a killed refresh left behind, but not one holding an old
  // node_modules a failed swap couldn't put back.
  for (const f of fs.readdirSync(root)) if (f.startsWith('build-') && !fs.existsSync(path.join(root, f, 'old-node_modules'))) fs.rmSync(path.join(root, f), { recursive: true, force: true });
  let ok = true;
  for (const dir of dirs) {
    if (stopping.stopped || Date.now() >= endAt) return false;
    if (!hasInstall(dir)) continue;
    const why = behindLock(dir);
    if (!why) continue;
    const name = path.relative(main, dir) || '.';
    const commit = await headOf(main);
    if (!commit || !isMainVouched(home, main, commit)) {
      console.log(`${name}: the main checkout's node_modules is behind its lock (${why}), but its commit ${commit?.slice(0, 9) ?? '(unreadable)'} isn't one a landing, a fetch or you vouched for, so it's left. tb land vouches for what it lands; tb updates approve for a commit you moved main to.`);
      ok = false;
      continue;
    }
    console.log(`${name}: the main checkout's node_modules is behind its lock (${why}); npm ci of ${commit.slice(0, 9)} in the runner's data dir, then swapped in`);
    let refused: string | undefined;
    try {
      refused = await rebuild(main, dir, commit, root, endAt, stopping);
    } catch (e) {
      refused = (e as Error).message;
    }
    if (refused) {
      console.log(`${name}: no new node_modules, as ${refused}. Run npm install in ${dir}.`);
      ok = false;
    }
  }
  return ok;
}

// Brings each npm install in the main checkout `main` up to its lock where
// it's behind. True when none is left behind.
export async function refreshMainInstalls(main: string, opts: RefreshOptions = {}): Promise<boolean> {
  const log = opts.log ?? ((line: string) => console.log(line));
  let dirs = opts.dirs ? opts.dirs.map((d) => path.resolve(main, d)) : await trackedLockDirs(main);
  // Not done on Windows; one behind is still a failure, so worktree setup
  // installs its own rather than linking to it.
  if (process.platform === 'win32') return !dirs.some((d) => hasInstall(d) && behindLock(d)) && !(opts.strict && dirs.some((d) => !hasInstall(d)));
  // A look first, without the lock: most of the time there's nothing to do.
  const missing = opts.strict && dirs.some((d) => !hasInstall(d));
  dirs = dirs.filter((d) => hasInstall(d) && behindLock(d));
  if (dirs.length && opts.onlyLinked) dirs = await linkedTo(main, dirs);
  if (!dirs.length) return !missing;
  const waitMs = opts.waitMs ?? 20 * 60_000;
  const workMs = opts.workMs ?? 15 * 60_000;
  const home = homeDir(opts.home);
  let lockFile: string;
  try {
    lockFile = `${buildRoot(main, home)}.lock`;
  } catch (e) {
    log(`The main checkout's node_modules wasn't brought up to its lock: ${(e as Error).message}`);
    return false;
  }
  const child = [process.execPath, SELF, '--locked', String(workMs), home, main, ...dirs];
  const waitS = String(Math.ceil(waitMs / 1000));
  const cmd = process.platform === 'darwin' ? ['/usr/bin/lockf', '-k', '-t', waitS, lockFile, ...child] : ['flock', '-x', '-o', '-w', waitS, lockFile, ...child];
  const env = { ...process.env, ...(opts.npm ? { THREADBEAR_NPM: opts.npm } : {}) };
  // The child keeps to workMs once it has the lock; this is the backstop.
  const r = await run(cmd, main, env, waitMs + workMs + 60_000, { onLine: log, group: true }).done;
  if (!r.ok && r.err.trim()) log(`The main checkout's node_modules wasn't brought up to its lock: ${tail(r.err)}`);
  else if (!r.ok && !r.out.trim()) log("The main checkout's node_modules wasn't brought up to its lock (stopped, or waited too long for another refresh).");
  return r.ok && !missing;
}

const runDirectly = (): boolean => {
  try {
    return !!process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(SELF);
  } catch {
    return false;
  }
};
if (runDirectly()) {
  const args = process.argv.slice(2);
  if (args[0] === '--locked') {
    const [, workMs, home, main, ...dirs] = args;
    process.exit((await refreshLocked(main, dirs, Number(workMs), home)) ? 0 : 1);
  }
  const [main, ...dirs] = args;
  if (!main) {
    console.error('Usage: node runner/src/main-installs.ts <main checkout> [folder...]');
    process.exit(2);
  }
  // From worktree setup, which the runner stops at 10 minutes: a short wait
  // for another refresh, after which it installs its own.
  process.exit((await refreshMainInstalls(path.resolve(main), { ...(dirs.length ? { dirs, strict: true } : {}), waitMs: 90_000, workMs: 6 * 60_000 })) ? 0 : 1);
}
