// Entity-level semantic merge during `tb land` (experiment: weaveMerge).
//
// `tb land` runs git through untrustedGit (safe-git.ts), which intentionally
// ignores core.attributesFile, refuses .git/info/attributes and overrides every
// repo-configured merge.*.driver with git merge-file. When the weaveMerge
// experiment is on and Ataraxy's `weave-driver` binary is installed on this
// machine, `tb land` passes `-c merge.default=weave` and our resolved binary
// path after safe-git's overrides so rebases and group merge-tree stacks merge
// by function instead of by line — without trusting repo git config or editing
// .gitattributes.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const WEAVE_MERGE = 'weaveMerge';

export type MergeDriverOption = string | { driver: string; logPath?: string; repo?: string };

// Inline CommonJS merge-driver shim passed to `node --input-type=commonjs -e`
// so `tb land` has zero dependency on files inside its own release folder
// (which `deploy.mjs` may prune during a long queued land) and never resolves
// shell helpers (`mktemp`, `cat`, `rm`, `git`) from an inherited PATH.
// Must contain no `'`, `%`, `\r`, `\n`, or `\0` because Git expands `%` tokens
// in `merge.<name>.driver` and the source is single-quoted for `sh`.
export const WEAVE_SHIM_SOURCE = [
  'const { spawnSync } = require("node:child_process");',
  'const fs = require("node:fs");',
  'const os = require("node:os");',
  'const path = require("node:path");',
  'function resolveGit() {',
  '  const dir = process.env.GIT_EXEC_PATH;',
  '  if (!dir || !path.isAbsolute(dir)) return;',
  '  const win = process.platform === "win32";',
  '  const gitBin = path.join(dir, win ? "git.exe" : "git");',
  '  try { if (fs.statSync(gitBin).isFile()) return { cmd: gitBin, prefix: ["merge-file"] }; } catch {}',
  '  const mfBin = path.join(dir, win ? "git-merge-file.exe" : "git-merge-file");',
  '  try { if (fs.statSync(mfBin).isFile()) return { cmd: mfBin, prefix: [] }; } catch {}',
  '}',
  'function logOutcome(outcome, file) {',
  '  const lp = process.env.THREADBEAR_WEAVE_LOG;',
  '  if (!lp || !path.isAbsolute(lp)) return;',
  '  try {',
  '    fs.mkdirSync(path.dirname(lp), { recursive: true, mode: 0o700 });',
  '    const flags = fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);',
  '    const repo = process.env.THREADBEAR_WEAVE_REPO;',
  '    const rec = { ts: new Date().toISOString(), outcome, file: String(file).slice(0, 512) };',
  '    if (repo) rec.repo = repo.slice(0, 128);',
  '    const buf = Buffer.from(JSON.stringify(rec) + "\\n");',
  '    const lfd = fs.openSync(lp, flags, 0o600);',
  '    try {',
  '      if (!fs.fstatSync(lfd).isFile()) return;',
  '      let off = 0;',
  '      while (off < buf.length) off += fs.writeSync(lfd, buf, off, buf.length - off);',
  '    } finally { fs.closeSync(lfd); }',
  '  } catch {}',
  '}',
  'function main() {',
  '  const [driver, base, ours, theirs, marker, file] = process.argv.slice(1);',
  '  if (!driver || !base || !ours || !theirs || !marker || file === undefined) { process.stderr.write("weave-shim: missing merge driver arguments\\n"); return 129; }',
  '  const git = resolveGit();',
  '  if (!git) { process.stderr.write("weave-shim: could not locate git merge-file inside GIT_EXEC_PATH\\n"); return 129; }',
  '  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-weave-"));',
  '  const tmpOut = path.join(tmpDir, "merged");',
  '  try {',
  '    const fd = fs.openSync(tmpOut, "w", 0o600);',
  '    let gm;',
  '    try { gm = spawnSync(git.cmd, [...git.prefix, "-p", "--marker-size=" + marker, "--", ours, base, theirs], { stdio: ["ignore", fd, "pipe"], env: { ...process.env, LC_ALL: "C" }, encoding: "utf8" }); } finally { fs.closeSync(fd); }',
  '    if (gm.error) { process.stderr.write("weave-shim: git merge-file failed: " + gm.error.message + "\\n"); return 129; }',
  '    const gs = gm.status;',
  '    const err = typeof gm.stderr === "string" ? gm.stderr : "";',
  '    if (gs === 0) { fs.copyFileSync(tmpOut, ours); return 0; }',
  '    if ((gs === 255 || gs === -1 || gs === 0xffffffff) && err.includes("Cannot merge binary files")) return 1;',
  '    if (gs === null || gs < 0 || gs > 127) { if (err) process.stderr.write(err); return gs !== null && gs > 127 ? gs : 129; }',
  '    const w = spawnSync(driver, [base, ours, theirs, marker, "./" + file], { stdio: "inherit" });',
  '    if (!w.error && (w.status === 0 || w.status === 1)) {',
  '      logOutcome(w.status === 0 ? "resolved" : "conflict", file);',
  '      return w.status;',
  '    }',
  '    fs.copyFileSync(tmpOut, ours);',
  '    logOutcome("fallback", file);',
  '    return 1;',
  '  } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }',
  '}',
  'try { process.exit(main()); } catch (e) { process.stderr.write("weave-shim: " + (e && e.message ? e.message : String(e)) + "\\n"); process.exit(129); }',
].join(' ');

export type MergeDriverSpec = {
  args: string[];
  env: Record<string, string>;
};

type Probe = {
  env?: NodeJS.ProcessEnv;
  home?: string;
  platform?: NodeJS.Platform;
  executable?: (file: string) => boolean;
  realpath?: (file: string) => string;
  // Repository/worktree roots that may never supply the merge driver, even
  // via PATH (e.g. node_modules/.bin) or a symlink pointing into the repo.
  excludeRoots?: readonly string[];
};

function isExecutable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function safeDriverPath(file: string, platform: NodeJS.Platform): boolean {
  const isAbs = platform === 'win32' ? path.win32.isAbsolute(file) : path.posix.isAbsolute(file);
  return isAbs && !/[\r\n\0%]/.test(file);
}

function realOrNull(file: string, rp: (f: string) => string): string | undefined {
  try {
    return rp(file);
  } catch {
    return undefined;
  }
}

function insideAny(file: string, roots: readonly string[], platform: NodeJS.Platform): boolean {
  const api = platform === 'win32' ? path.win32 : path.posix;
  const norm = (p: string) => {
    if (platform === 'win32') return p.toLowerCase();
    if (platform === 'darwin') return p.normalize('NFC').toLowerCase();
    return p;
  };
  const f = norm(file);
  for (const r of roots) {
    const rel = api.relative(norm(r), f);
    if (
      rel === '' ||
      (rel !== '..' &&
        !rel.startsWith('../') &&
        !(platform === 'win32' && rel.startsWith('..\\')) &&
        !api.isAbsolute(rel))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Finds the installed `weave-driver` executable by canonical absolute path,
 * checking absolute PATH directories first and then standard user/Homebrew
 * install locations. Never returns relative paths, `node_modules` entries, or
 * executables (or symlink targets) inside `excludeRoots`.
 */
export function findWeaveDriver(p: Probe = {}): string | undefined {
  const platform = p.platform ?? process.platform;
  const env = p.env ?? process.env;
  const home = p.home ?? env.HOME ?? env.USERPROFILE ?? os.homedir();
  const executable = p.executable ?? isExecutable;
  const rp = p.realpath ?? (p.executable ? (f: string) => f : (f: string) => fs.realpathSync.native(f));
  const join = platform === 'win32' ? path.win32.join : path.posix.join;
  const isAbs = platform === 'win32' ? path.win32.isAbsolute : path.posix.isAbsolute;
  const sep = platform === 'win32' ? ';' : ':';
  const name = platform === 'win32' ? 'weave-driver.exe' : 'weave-driver';

  const excluded: string[] = [];
  for (const r of p.excludeRoots ?? []) {
    if (!r) continue;
    excluded.push(r);
    const resolved = realOrNull(r, rp);
    if (resolved && resolved !== r) excluded.push(resolved);
  }

  const dirs: string[] = [];
  const seen = new Set<string>();
  const addDir = (dir: string | undefined) => {
    if (!dir || !isAbs(dir) || /[\r\n\0%]/.test(dir)) return;
    if (/(^|[\\/])node_modules([\\/]|$)/i.test(dir)) return;
    if (insideAny(dir, excluded, platform)) return;
    const realDir = realOrNull(dir, rp);
    if (realDir && (/(^|[\\/])node_modules([\\/]|$)/i.test(realDir) || insideAny(realDir, excluded, platform))) return;
    if (seen.has(dir)) return;
    seen.add(dir);
    dirs.push(dir);
  };

  for (const entry of (env.PATH ?? env.Path ?? '').split(sep)) addDir(entry.trim());
  if (home) {
    addDir(join(home, '.local', 'bin'));
    addDir(join(home, '.cargo', 'bin'));
  }
  if (platform !== 'win32') {
    addDir(join('/opt', 'homebrew', 'bin'));
    addDir(join('/usr', 'local', 'bin'));
  }

  for (const dir of dirs) {
    const full = join(dir, name);
    if (!safeDriverPath(full, platform) || insideAny(full, excluded, platform) || !executable(full)) continue;
    const canonical = realOrNull(full, rp);
    if (!canonical || !safeDriverPath(canonical, platform)) continue;
    if (/(^|[\\/])node_modules([\\/]|$)/i.test(canonical)) continue;
    if (insideAny(canonical, excluded, platform)) continue;
    return canonical;
  }
  return undefined;
}

function quoteShellArg(file: string, platform: NodeJS.Platform): string {
  const shellPath = platform === 'win32' ? file.replace(/\\/g, '/') : file;
  return `'${shellPath.replace(/'/g, `'\\''`)}'`;
}

/**
 * Git `-c` flags and environment for running a merge/rebase/merge-tree through
 * a runner-vetted `weave-driver` binary via an inline Node shim:
 * - invokes `exec <node> --input-type=commonjs -e '<shim>' -- <driver> %O %A %B %L %P`
 *   so no shell helper (`mktemp`, `cat`, `rm`, `git`) is ever resolved from an
 *   inherited `PATH`, and no file inside the launching Threadbear release
 *   folder is needed if deploys prune old releases during a queued land;
 * - the shim runs `git merge-file -p` (from `GIT_EXEC_PATH`) first so clean
 *   line-level merges (including files quoting literal conflict markers or
 *   non-UTF-8 text) land cleanly without invoking weave-driver, and binary
 *   files (exit 255 "Cannot merge binary files") leave `%A` untouched and exit
 *   1 like Git's built-in binary merge;
 * - on line-level text conflicts (exit 1..127), invokes `weave-driver` with
 *   `%P` prefixed by `./` so root filenames like `--help` or `--version`
 *   cannot trigger weave-driver's CLI flag parser and exit 0 silently;
 * - if `weave-driver` exits outside 0/1 (e.g. exit 2 on conflicting non-UTF-8
 *   text), writes `git merge-file`'s conflict markers to `%A` and exits 1;
 * - disables `WEAVE_STATS` by default (`WEAVE_STATS=0`) so parallel `tb land`
 *   preflights and tests never race on or pollute `~/.weave/stats.json`.
 */
export function weaveMergeArgs(
  driverOrOption: MergeDriverOption,
  opts: { stats?: boolean; platform?: NodeJS.Platform; nodePath?: string; logPath?: string; repo?: string } = {},
): MergeDriverSpec {
  const driverPath = typeof driverOrOption === 'string' ? driverOrOption : driverOrOption.driver;
  const logPath = opts.logPath ?? (typeof driverOrOption === 'string' ? undefined : driverOrOption.logPath);
  const repo = opts.repo ?? (typeof driverOrOption === 'string' ? undefined : driverOrOption.repo);
  const platform = opts.platform ?? process.platform;
  const nodePath = opts.nodePath ?? process.execPath;
  if (!safeDriverPath(driverPath, platform)) {
    throw new Error(`Invalid weave-driver path: ${JSON.stringify(driverPath)}`);
  }
  if (!safeDriverPath(nodePath, opts.nodePath ? platform : process.platform)) {
    throw new Error(`Invalid node path: ${JSON.stringify(nodePath)}`);
  }
  if (logPath !== undefined) {
    const isAbs = platform === 'win32' ? path.win32.isAbsolute(logPath) : path.posix.isAbsolute(logPath);
    if (!isAbs || /[\r\n\0]/.test(logPath)) {
      throw new Error(`Invalid weave log path: ${JSON.stringify(logPath)}`);
    }
  }
  const shimQuoted = `'${WEAVE_SHIM_SOURCE.replace(/'/g, `'\\''`)}'`;
  const cmd = `exec ${quoteShellArg(nodePath, platform)} --input-type=commonjs -e ${shimQuoted} -- ${quoteShellArg(driverPath, platform)} %O %A %B %L %P`;
  return {
    args: [
      '-c', 'merge.default=weave',
      '-c', 'merge.weave.name=Weave',
      '-c', `merge.weave.driver=${cmd}`,
    ],
    env: {
      WEAVE_STATS: opts.stats === true ? '1' : '0',
      THREADBEAR_WEAVE_LOG: logPath ?? '',
      THREADBEAR_WEAVE_REPO: repo ?? '',
    },
  };
}

export type WeaveOutcome = 'resolved' | 'conflict' | 'fallback';

export type WeaveLogBuffer = {
  driver: MergeDriverOption;
  flush: (opts?: { outcomes?: readonly WeaveOutcome[] }) => void;
  discard: () => void;
};

/**
 * Returns `opt` with any `logPath` stripped, for diagnostic-only merges
 * (such as `findBroken` bisect replays) that never land on main.
 */
export function stripWeaveLog(opt: MergeDriverOption | undefined): MergeDriverOption | undefined {
  if (!opt || typeof opt === 'string') return opt;
  return { driver: opt.driver, ...(opt.repo ? { repo: opt.repo } : {}) };
}

function appendWeaveLogLines(logPath: string, lines: readonly string[]): void {
  if (!lines.length || !path.isAbsolute(logPath)) return;
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true, mode: 0o700 });
    const flags =
      fs.constants.O_WRONLY |
      fs.constants.O_APPEND |
      fs.constants.O_CREAT |
      (fs.constants.O_NOFOLLOW ?? 0) |
      (fs.constants.O_NONBLOCK ?? 0);
    const fd = fs.openSync(logPath, flags, 0o600);
    try {
      if (!fs.fstatSync(fd).isFile()) return;
      for (const line of lines) {
        const buf = Buffer.from(line + '\n');
        let off = 0;
        while (off < buf.length) off += fs.writeSync(fd, buf, off, buf.length - off);
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Logging must never break or stall a merge/landing.
  }
}

/**
 * Buffers merge-driver outcome records into a per-attempt temporary file so
 * speculative or discarded group/rebase retries are never counted in the real
 * `weave-merges.jsonl`. Call `flush()` only once the merge is accepted (or
 * `flush({ outcomes: ['conflict', 'fallback'] })` for a terminal conflict),
 * and `discard()` in `finally` to clean up the temporary folder.
 */
export function createWeaveLogBuffer(opt: MergeDriverOption | undefined): WeaveLogBuffer | undefined {
  if (!opt || typeof opt === 'string' || !opt.logPath) return undefined;
  const targetLog = opt.logPath;
  let tmpDir: string;
  try {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-weave-log-'));
  } catch {
    // Logging setup must never abort a landing; disable logging for this attempt.
    return {
      driver: stripWeaveLog(opt)!,
      flush: () => {},
      discard: () => {},
    };
  }
  const bufPath = path.join(tmpDir, 'events.jsonl');
  let closed = false;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Best-effort temp cleanup.
    }
  };

  return {
    driver: { driver: opt.driver, logPath: bufPath, ...(opt.repo ? { repo: opt.repo } : {}) },
    flush: (flushOpts) => {
      if (closed) return;
      try {
        if (fs.existsSync(bufPath)) {
          const raw = fs.readFileSync(bufPath, 'utf8').split('\n').filter(Boolean);
          const wanted = flushOpts?.outcomes ? new Set<string>(flushOpts.outcomes) : undefined;
          const lines = wanted
            ? raw.filter((l) => {
                try {
                  const parsed = JSON.parse(l) as { outcome?: string };
                  return typeof parsed.outcome === 'string' && wanted.has(parsed.outcome);
                } catch {
                  return false;
                }
              })
            : raw;
          appendWeaveLogLines(targetLog, lines);
        }
      } catch {
        // Logging must never break a landing.
      } finally {
        cleanup();
      }
    },
    discard: cleanup,
  };
}
