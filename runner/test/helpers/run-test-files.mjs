// Runs test files as `node --test` does, but the slowest first. check.sh
// runs the runner's unit tests through this (runner_unit_tests), as
// `node <this> --import=./test/helpers/clean-env.ts [options] <files>`:
// each file's own process loads clean-env.ts, as with node --test, and this
// one doesn't. (Loaded here too, it gave every file a temp HOME inside this
// process's temp HOME, and the Codex adapter tests' socket paths went past
// Linux's 108 characters: both files hung, each test to its 300 s timeout,
// 24 Nov 2026.)
//
// Why: `node --test` sorts the files it's given by name, so a long file
// late in the alphabet started late and the whole run waited on it. On the
// cloud box's 15 workers (24 Nov 2026) the run took 200 s, with every
// other file done for the last minute while worktrees-landing.test.ts,
// started at 141 s, ran on; the same files longest first fit in about 160.
// So each file's time is kept (--times: "<ms> <file>" lines, in the
// check's records folder), and the next run starts the longest first,
// files with no time yet before them all. The order changes nothing else:
// each file still runs in a process of its own. And on a machine with 12
// cores or more it runs more files at once than node would
// (defaultConcurrency, below).
//
// Options, spelt as node's own (only these):
//   --import=<module>    loaded first in each file's process
//   --test-reporter=<name or path> --test-reporter-destination=<stdout,
//       stderr or a file>, in pairs, as many as wanted
//   --test-timeout=<ms>  --test-force-exit  --test-concurrency=<n>
//   --file-limit=<ms>    a file's process still there after this long is
//       killed, and the file fails by name (default 20 minutes; not on Windows)
//   --times=<file>       read for the order, written with this run's times;
//       <file>.failed keeps the files that failed, which go first next time
//   --fail-fast=<file>   stop at the first file with a failing test, and
//       write {"failed", "tests", "unfinished"} there: the file(s), the
//       tests that failed, and the files that hadn't passed when it stopped
//       (paths from here). Nothing failed: no file. check.sh's --quick runs
//       the failed file again alone, and the rest after it if it passes.
// The files are paths from runner/, or globs, as node takes them. It
// exits 1 when a test failed, as node does. Plain .mjs so node loads it
// without a loader.
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compose } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { run } from 'node:test';
import * as builtin from 'node:test/reporters';

const reporters = [];
const destinations = [];
const patterns = [];
const imports = [];
let timeout;
let forceExit = false;
let concurrency = true;
let times;
let failFast;
let fileLimit = 20 * 60_000;
for (const arg of process.argv.slice(2)) {
  const [flag, value] = arg.startsWith('--') ? [arg.split('=')[0], arg.slice(arg.indexOf('=') + 1)] : ['', arg];
  if (flag === '--test-reporter') reporters.push(value);
  else if (flag === '--test-reporter-destination') destinations.push(value);
  else if (flag === '--import') imports.push(value);
  else if (flag === '--test-timeout') timeout = Number(value);
  else if (flag === '--test-force-exit' && !arg.includes('=')) forceExit = true;
  else if (flag === '--test-concurrency') concurrency = Number(value);
  else if (flag === '--file-limit') fileLimit = Number(value);
  else if (flag === '--times') times = value;
  else if (flag === '--fail-fast' && arg.includes('=') && value) failFast = value;
  else if (flag === '') patterns.push(value);
  else {
    console.error(`run-test-files.mjs: unknown option ${arg}`);
    process.exit(2);
  }
}
// A name filter or --test-only given to node itself (NODE_OPTIONS) would
// reach run() here and leave out whole files, which then pass by not
// running; node --test sends them on to each file's process instead
// (Codex's review). They're for running a file by hand, never a check.
const filters = /--test-(?:name-pattern|skip-pattern|only)\b/;
if (process.execArgv.some((a) => filters.test(a)) || filters.test(process.env.NODE_OPTIONS ?? '')) {
  console.error('run-test-files.mjs: runs every test of the files it is given; leave --test-name-pattern, --test-skip-pattern and --test-only out of NODE_OPTIONS');
  process.exit(2);
}
if (reporters.length === 0 && destinations.length === 0) reporters.push('spec');
if (reporters.length === 1 && destinations.length === 0) destinations.push('stdout');
if (reporters.length !== destinations.length || (timeout !== undefined && !(timeout > 0)) || !(fileLimit > 0)
  || (concurrency !== true && !(Number.isInteger(concurrency) && concurrency > 0))) {
  console.error('run-test-files.mjs: each --test-reporter needs a --test-reporter-destination, and the numbers must be numbers');
  process.exit(2);
}

// As node finds them: each argument a path or a glob, from here, sorted.
const files = [];
for (const p of patterns) {
  const found = fs.globSync(p, { exclude: (name) => path.basename(String(name)) === 'node_modules' });
  if (found.length === 0 && !/[*?[\]{}]/.test(p)) {
    console.error(`Could not find '${p}'`);
    process.exit(1);
  }
  for (const f of found.sort()) if (!files.includes(f)) files.push(f);
}

// The longest first. A file with no time yet (a new one) goes before them:
// it could be the longest, and a short one first costs next to nothing.
// By real path: node reports a file under the folder it was given, which on
// macOS can be /var/... while the cwd reads /private/var/..., and the key
// came out as ../../../var/... (seen on the M5, 24 Nov).
const real = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
};
const key = (f) => path.relative(real(process.cwd()), real(path.resolve(f))).split(path.sep).join('/');
const took = new Map();
// And before all of those, the files that failed last time (<times>.failed):
// after a fix, the check that lands it hears about that file in minutes,
// and with --fail-fast one still broken stops the run at once.
const failedBefore = new Set();
if (times) {
  try {
    for (const line of fs.readFileSync(times, 'utf8').split('\n')) {
      const m = /^(\d+) (\S.*)$/.exec(line);
      if (m) took.set(m[2], Number(m[1]));
    }
  } catch {
    // none yet
  }
  try {
    for (const line of fs.readFileSync(`${times}.failed`, 'utf8').split('\n')) if (line) failedBefore.add(line);
  } catch {
    // none failed
  }
}
const order = files.map((f, i) => [f, failedBefore.has(key(f)) ? 1 : 0, took.get(key(f)) ?? Infinity, i]);
order.sort((a, b) => b[1] - a[1] || b[2] - a[2] || a[3] - b[3]);

// How many files at once, with no --test-concurrency: node's one fewer than
// the cores, except on a machine with 12 or more, where half as many again
// as it has. Most files spend their time waiting on processes they start,
// not working: the cloud box's 16 ran at a load of 9 with node's 15, and
// with 24 the whole run took 138 s rather than 200, with nothing failing
// that hadn't (24 Nov 2026). A machine with fewer is left as it was:
// Tinker Desk's 8 also run other threads' builds. THREADBEAR_TEST_CONCURRENCY
// sets it, as for scripts/test-windows.mjs.
function defaultConcurrency() {
  const asked = Number(process.env.THREADBEAR_TEST_CONCURRENCY);
  if (Number.isInteger(asked) && asked > 0) return asked;
  const cores = os.availableParallelism();
  return cores >= 12 ? Math.floor(cores * 1.5) : Math.max(cores - 1, 1);
}

// Every reporter loaded before the run starts, and all of them attached at
// once, as node does: one attached after the events began would miss some.
const loaded = [];
for (let i = 0; i < reporters.length; i++) {
  const name = reporters[i];
  let reporter = builtin[name];
  if (!reporter) {
    const mod = await import(/^\.{0,2}\//.test(name) || path.isAbsolute(name) ? pathToFileURL(path.resolve(name)).href : name);
    reporter = mod.default ?? mod;
  }
  if (reporter?.prototype && Object.getOwnPropertyDescriptor(reporter.prototype, 'constructor')) reporter = new reporter();
  const to = destinations[i] === 'stdout' ? process.stdout : destinations[i] === 'stderr' ? process.stderr
    : fs.createWriteStream(destinations[i], { flush: true });
  loaded.push([reporter, to]);
}

// Started from inside a test (check-cache.test.ts's runs of check.sh), it
// would hear the test's NODE_TEST_CONTEXT, and run() would then run nothing
// and pass: this process is only ever a runner of files, never a test.
delete process.env.NODE_TEST_CONTEXT;
// Stopped (Ctrl-C, or a check stopped by what runs it), the files' own
// processes go too, as node --test's do: the run is cancelled, which ends
// them, and the cancelled tests are reported. Never longer than 10 s.
const stopped = new AbortController();
// A second signal changes nothing: the first is still being acted on, and
// node's default (ending at once) would cut the reporters short (Codex).
for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  process.on(signal, () => {
    if (stopped.signal.aborted) return;
    stopped.abort();
    process.exitCode = code;
    setTimeout(() => process.exit(code), 10_000).unref();
  });
}
// /usr/bin/git checks the Xcode licence again for each worker's private
// HOME. Resolve Apple's Git once here. Its git-core directory has a link
// to that same binary, without putting all of Xcode's tools ahead of ours.
async function useAppleGit() {
  const dirs = (process.env.PATH ?? '').split(':');
  const index = dirs.findIndex((dir) => path.join(dir, 'git') === '/usr/bin/git');
  if (index < 0) return;
  try {
    const opts = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 };
    if (path.normalize(execFileSync('/usr/bin/which', ['git'], opts).trim()) !== '/usr/bin/git') return;
    const git = execFileSync('/usr/bin/xcrun', ['--find', 'git'], opts).trim();
    if (!path.isAbsolute(git) || git.includes(':') || git === '/usr/bin/git') return;
    const core = path.resolve(path.dirname(git), '../libexec/git-core');
    // A developer directory owned by another account would invalidate
    // the entire PATH for workers that use strict program lookup.
    const { resolveProgramOnPath } = await import('../../src/script-trust.ts');
    const lookup = resolveProgramOnPath('git', [core], { strict: true, top: path.resolve(import.meta.dirname, '../../..') });
    if (!lookup.ok || lookup.resolved?.real !== fs.realpathSync(git)) return;
    dirs.splice(index, 0, core);
    process.env.PATH = dirs.join(':');
  } catch {
    // No developer tools or a different layout: leave the usual lookup alone.
  }
}
if (process.platform === 'darwin') await useAppleGit();

// --test-timeout is for a test, not for the process its file runs in: one
// that freezes as it exits (Node 24's deadlock, in clean-env.ts) was waited on
// for good, and held the Hetzner runner's update for ten hours (22 Dec 2026).
// Killed, the file fails by name, and the update or check runs it again alone.
// Counted in looks rather than by the clock, so a Mac's sleep doesn't count.
// SIGKILL, as a frozen process doesn't answer SIGTERM if it handles it.
function killFrozenFiles() {
  const LOOKS = 20;
  const seen = new Map();
  setInterval(() => {
    execFile('ps', ['-A', '-o', 'pid=,ppid=,args='], { maxBuffer: 64 * 1024 * 1024 }, (error, out) => {
      if (error) return;
      const now = new Set();
      for (const line of out.split('\n')) {
        const m = /^\s*(\d+)\s+(\d+)\s+(.*?)\s*$/.exec(line);
        const file = m && Number(m[2]) === process.pid && files.find((f) => m[3].endsWith(` ${f}`));
        if (!file) continue;
        const pid = Number(m[1]);
        now.add(pid);
        seen.set(pid, (seen.get(pid) ?? 0) + 1);
        if (seen.get(pid) <= LOOKS) continue;
        console.error(`run-test-files.mjs: ${file} was still running after ${Math.round(fileLimit / 1000)} s, so its process was killed`);
        try { process.kill(pid, 'SIGKILL'); } catch { /* it just ended */ }
      }
      for (const pid of seen.keys()) if (!now.has(pid)) seen.delete(pid);
    });
  }, fileLimit / LOOKS).unref();
}
if (process.platform !== 'win32') killFrozenFiles();

const stream = run({
  files: order.map(([f]) => f),
  concurrency: concurrency === true ? defaultConcurrency() : concurrency,
  ...(timeout ? { timeout } : {}),
  forceExit,
  signal: stopped.signal,
  execArgv: imports.map((m) => `--import=${m}`),
});
// node warns of a leak once a run has more than three reporters (spec, the
// failed and passed files, progress-reporter.mjs on GitHub): it isn't one.
stream.setMaxListeners(50);
stream.on('test:summary', (data) => {
  if (!data.success && !stopped.signal.aborted) process.exitCode = 1;
});
for (const [reporter, to] of loaded) compose(stream, reporter).pipe(to);

// Each file's own time: the events node sends for the file itself (its
// process), told apart as progress-reporter.mjs does.
const fileItself = (d) => d.nesting === 0 && d.entryFile === undefined && (d.line ?? 1) === 1 && (d.column ?? 1) === 1
  && typeof d.file === 'string' && d.name !== undefined && String(d.file).split(path.sep).join('/').endsWith(String(d.name).split(path.sep).join('/'));

// Which files passed and failed, and which tests failed, up to a stop: once
// stopped, the files still running report their cancelled tests as failures
// too, and their part-run times. A failing todo isn't a failure (node's own
// summary leaves it out too).
const passedFiles = new Set();
const failedFiles = new Set();
const failedTests = [];
const runFiles = new Set(order.map(([f]) => key(f)));
const recordFail = (file) => {
  failedFiles.add(file);
  if (!failFast) return;
  process.exitCode = 1;
  // Never longer than 10 s, as for a signal: the reporters are cut short
  // rather than the check waiting on them.
  setTimeout(() => process.exit(1), 10_000).unref();
  // After this event's other listeners (the reporters) have it.
  queueMicrotask(() => stopped.abort());
};
stream.on('test:complete', (d) => {
  if (!fileItself(d) || stopped.signal.aborted) return;
  if (d.details?.passed) passedFiles.add(key(d.file));
  else if (d.details?.passed === false) recordFail(key(d.file));
});
stream.on('test:fail', (d) => {
  if (typeof d.file !== 'string' || d.todo !== undefined || stopped.signal.aborted) return;
  if (!fileItself(d) && !failedTests.includes(d.name)) failedTests.push(d.name);
  // A test a helper defines has the helper as its file, and the test file
  // that imported it as entryFile: it's the test file that runs again.
  // Before Node 24.22 there's no entryFile: the helper isn't a file this
  // run was given, and the test file's own test:complete says it failed.
  const file = key(d.entryFile ?? d.file);
  if (d.entryFile === undefined && !runFiles.has(file)) return;
  recordFail(file);
});
process.on('exit', () => {
  if (failFast && failedFiles.size > 0) {
    const unfinished = order.map(([f]) => key(f)).filter((f) => !passedFiles.has(f) && !failedFiles.has(f));
    try {
      fs.writeFileSync(failFast, `${JSON.stringify({ failed: [...failedFiles], tests: failedTests, unfinished })}\n`);
    } catch (e) {
      console.error(`run-test-files.mjs: could not write ${failFast}: ${e.message}`);
      process.exitCode = 1;
    }
  }
  if (!times) return;
  // A file that's gone keeps its line: harmless, as only the files a run
  // is given are looked up.
  const failedNow = [...failedBefore].filter((f) => !passedFiles.has(f));
  for (const f of failedFiles) if (!failedNow.includes(f)) failedNow.push(f);
  for (const [to, text] of [[times, [...took].map(([f, ms]) => `${ms} ${f}\n`).join('')], [`${times}.failed`, failedNow.map((f) => `${f}\n`).join('')]]) {
    const tmp = `${to}.${process.pid}`;
    try {
      fs.writeFileSync(tmp, text);
      fs.renameSync(tmp, to);
    } catch {
      try { fs.rmSync(tmp, { force: true }); } catch {}
    }
  }
});
if (times) {
  stream.on('test:complete', (d) => {
    if (fileItself(d) && d.details?.duration_ms >= 0 && !stopped.signal.aborted) took.set(key(d.file), Math.round(d.details.duration_ms));
  });
}
