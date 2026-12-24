// The GPUI build folders on a shared host (desktop/scripts/remote.sh). They
// filled the cloud box on 9 Nov, and that box also runs a runner, whose saves
// then failed (THREADBEAR-1R). An age limit alone doesn't help when four
// checkouts are all in use, so low disk has to give room back as well.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { testSkippedOnWindows } from '../helpers/platform.ts';
import { closedTmpParent } from '../helpers/closed-tmp.ts';

// These run Mike's build-host scripts for a Linux or Mac box with a stand-in
// df on PATH, so there is nothing on Windows to run them against.
const test = testSkippedOnWindows("desktop/scripts/remote.sh and trim-remote-cache.sh are for a Linux or Mac build host, and the tests fake df with a bash script on PATH");
// The runs that invoke remote.sh need ps (perf-children.pl finds the guardian
// with it). A sandboxed shell (macOS Seatbelt) can't run ps at all; skip only
// those four tests there while running them everywhere ps works.
const psRuns = process.platform === 'win32' || spawnSync('ps', ['-o', 'pid=', '-p', String(process.pid)]).status === 0;
const needsPs = { skip: !psRuns && "ps can't run here (a sandboxed shell): the host's guard finds its guardian with ps" };

const SCRIPTS = path.join(import.meta.dirname, '..', '..', '..', 'desktop', 'scripts');
const TRIM = path.join(SCRIPTS, 'trim-remote-cache.sh');
const HOUR = 3_600_000;
// How long a script may take before it counts as stuck. Only a hang reaches
// it, so it's generous: a deploy's rerun on a busy Mac took 34 s over a run
// that takes 3 (12 Nov), and a 30 s limit called that a hang.
const STUCK = 240_000;

// A df that answers from how many target folders are left, so deleting one
// really does free room. Each is worth 6 GiB.
function host(t: TestContext, freeGib: number, folders: Record<string, number>) {
  const root = fs.mkdtempSync(path.join(closedTmpParent(), '.tb-remote-cache-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin');
  const base = path.join(root, 'home', '.cache', 'threadbear-check', 'gpui');
  fs.mkdirSync(bin);
  fs.mkdirSync(base, { recursive: true });
  const now = Date.now();
  for (const [name, hoursAgo] of Object.entries(folders)) {
    const p = path.join(base, name);
    fs.mkdirSync(p);
    const when = new Date(now - hoursAgo * HOUR);
    // A negative age: an empty folder, a checkout that has never built.
    if (hoursAgo >= 0 && name.startsWith('target')) {
      fs.mkdirSync(path.join(p, 'debug'));
      fs.writeFileSync(path.join(p, 'debug', 'out'), 'x');
      fs.utimesSync(path.join(p, 'debug', 'out'), when, when);
      fs.utimesSync(path.join(p, 'debug'), when, when);
    }
    fs.utimesSync(p, when, when);
  }
  const targets = Object.keys(folders).filter((n) => /^target(-|$)/.test(n)).length;
  fs.writeFileSync(path.join(bin, 'df'), `#!/bin/bash
n=$(ls -d target target-* 2>/dev/null | wc -l)
echo "Filesystem 1024-blocks Used Available Capacity Mounted"
f=$(( (${freeGib} + (${targets} - n) * 6) * 1048576 ))
[ "$f" -ge 0 ] || f=0
echo "fake 0 0 $f 0% /"
`, { mode: 0o755 });
  // remote.sh prepends Node's directory. Keep the host's df and cargo
  // ahead of any installed alongside the real Node.
  const node = path.join(bin, 'node');
  fs.symlinkSync(process.execPath, node);
  const env = { ...process.env, THREADBEAR_NODE: node, PATH: `${bin}:${process.env.PATH}`, HOME: path.join(root, 'home'),
    // A built target is many GiB and these are tiny: one with anything in it is warm.
    THREADBEAR_WARM_KB: '1' };
  const left = () => fs.readdirSync(base).filter((n) => /^target(-|$)/.test(n)).sort();
  const trim = (own = 'aaa') => spawnSync('/bin/bash', [TRIM, own], { cwd: base, env, encoding: 'utf8', timeout: STUCK });
  return { root, bin, base, env, left, trim };
}

// An ssh that runs the command here, stdin and all, past remote.sh's -o options.
const FAKE_SSH = `#!/bin/bash\nwhile [ "$1" = -o ]; do shift 2; done\nshift\ncd "$HOME" && eval "$*"\n`;

const WORK = {
  'src-aaa': 0, 'target-aaa': 0, // this checkout
  'src-bbb': 30, 'target-bbb': 30, // idle the longest
  'src-ccc': 10, 'target-ccc': 10, // idle
  'src-ddd': 0.1, 'target-ddd': 0.1, // building now
};

test('a disk with room is left alone', (t) => {
  const h = host(t, 40, WORK);
  assert.equal(h.trim().status, 0);
  assert.deepEqual(h.left(), ['target-aaa', 'target-bbb', 'target-ccc', 'target-ddd']);
});

test('low on disk, the checkout idle longest goes first, and only until there is room', (t) => {
  const h = host(t, 8, WORK);
  const r = h.trim();
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(h.left(), ['target-aaa', 'target-ccc', 'target-ddd']);
  assert.match(r.stderr, /target-bbb/);
});

test("this checkout's folder and one in use are never taken, however low the disk", (t) => {
  const h = host(t, 4, WORK);
  assert.equal(h.trim().status, 0);
  assert.deepEqual(h.left(), ['target-aaa', 'target-ddd']);
});

test('the old shared folder goes before any checkout loses its own', (t) => {
  const h = host(t, 8, { ...WORK, target: 5 });
  assert.equal(h.trim().status, 0);
  assert.deepEqual(h.left(), ['target-aaa', 'target-bbb', 'target-ccc', 'target-ddd']);
});

test("what's inside a target says whether it's in use, not the folder's own time", (t) => {
  const h = host(t, 8, { 'target-aaa': 0, 'target-eee': 50 });
  // A long run: the folder itself hasn't changed since it started.
  fs.writeFileSync(path.join(h.base, 'target-eee', '.in-use'), '');
  fs.utimesSync(path.join(h.base, 'target-eee'), new Date(Date.now() - 50 * HOUR), new Date(Date.now() - 50 * HOUR));
  assert.equal(h.trim().status, 0);
  assert.deepEqual(h.left(), ['target-aaa', 'target-eee']);
});

test('a disk still nearly full refuses the run and says why', (t) => {
  const h = host(t, 2, { 'target-aaa': 0, 'target-ddd': 0.1 });
  const r = h.trim();
  assert.equal(r.status, 3);
  assert.match(r.stderr, /2 GiB free/);
  assert.deepEqual(h.left(), ['target-aaa', 'target-ddd']);
});

test('a first build wants more room than one with a target to build on', (t) => {
  // Warm is the shared folder ordinary builds go to; a checkout's own only
  // holds the programs they hand back.
  const warm = host(t, 5, { 'target-aaa': 0, 'target-ddd': 0.1 });
  assert.equal(warm.trim().status, 3, 'its own handed-back programs counted as warm');
  sharedSlot(warm, 1, true);
  assert.equal(warm.trim().status, 0);
  const cold = host(t, 5, { 'target-aaa': -1, 'target-ddd': 0.1 });
  const r = cold.trim();
  assert.equal(r.status, 3);
  assert.match(r.stderr, /wants 8/);
  // A first build that died early left a folder, and still nothing to build on.
  const died = host(t, 5, { 'target-aaa': -1, 'target-ddd': 0.1 });
  fs.mkdirSync(path.join(died.base, 'target-aaa', 'debug'));
  fs.writeFileSync(path.join(died.base, 'target-aaa', 'CACHEDIR.TAG'), '');
  assert.equal(died.trim().status, 3);
});

test('nothing is left behind by a folder given back', (t) => {
  const h = host(t, 8, WORK);
  assert.equal(h.trim().status, 0);
  assert.deepEqual(fs.readdirSync(h.base).filter((n) => n.includes('gone')), []);
});

test('a df reporting less than nothing counts as full, and one it can not read blocks nothing', (t) => {
  const h = host(t, 5, { 'target-aaa': 0 });
  const df = (kb: string) => fs.writeFileSync(path.join(h.bin, 'df'), `#!/bin/bash\necho header\necho "fake 0 0 ${kb} 0% /"\n`, { mode: 0o755 });
  df('-100');
  assert.equal(h.trim().status, 3);
  df('n/a');
  assert.equal(h.trim().status, 0);
});

test('remote.sh stops before copying anything when the host refuses, and marks its target as used', needsPs, (t) => {
  const h = host(t, 2, {});
  const log = path.join(h.root, 'rsync-ran');
  fs.writeFileSync(path.join(h.bin, 'ssh'), FAKE_SSH, { mode: 0o755 });
  fs.writeFileSync(path.join(h.bin, 'rsync'), `#!/bin/bash\ntouch ${JSON.stringify(log)}\n`, { mode: 0o755 });
  const r = spawnSync('/bin/bash', [path.join(SCRIPTS, 'remote.sh'), 'somehost', '--', 'true'], { env: h.env, encoding: 'utf8', timeout: STUCK });
  assert.equal(r.status, 3, r.stderr);
  assert.equal(fs.existsSync(log), false, 'nothing copied to a full disk');
  assert.equal(fs.readdirSync(h.base).filter((n) => n.startsWith('target-')).length, 1, 'its target folder exists, so the age limit sees it used');
  const own = fs.readdirSync(h.base).find((n) => n.startsWith('target-'))!;
  assert.ok(Date.now() - fs.statSync(path.join(h.base, own)).mtimeMs < HOUR);
});

test('a run marks its target in use and its copy as used, and ssh does not wait on the marking', needsPs, (t) => {
  const h = host(t, 40, {});
  fs.writeFileSync(path.join(h.bin, 'ssh'), FAKE_SSH, { mode: 0o755 });
  fs.writeFileSync(path.join(h.bin, 'npm'), '#!/bin/bash\nexit 0\n', { mode: 0o755 });
  // The real rsync sets the copy's time to the Mac's, which is the point here.
  const findNode = path.join(import.meta.dirname, '..', '..', 'scripts', 'find-node.sh');
  fs.writeFileSync(path.join(h.bin, 'rsync'), `#!/bin/bash
dest="$HOME/\${!##*:}"
mkdir -p "$dest/runner/scripts" "$dest/scripts"
cp ${JSON.stringify(findNode)} "$dest/runner/scripts/"
source="\${@: -2:1}"
for helper in perf-lock.pl perf-children.pl hangup-guard.sh remote-guard-lib.sh build-priority.sh perf-build.sh; do
  cp "$source/scripts/$helper" "$dest/scripts/"
done
touch -t 202601010000 "$dest"
# The host was too full for the first mkdir, and the trim then made room.
rm -rf "$HOME"/.cache/threadbear-check/gpui/target-*
`, { mode: 0o755 });
  // The marker loop sleeps 60 s a turn, and an ssh that waited on it would
  // come back once that ended: too close to a slow run on a busy Mac to tell
  // apart by the clock. So its sleep here outlasts the limit, and waiting on
  // it is a timeout however slow the rest is.
  const sleeping = path.join(h.root, 'sleeping');
  fs.writeFileSync(path.join(h.bin, 'sleep'), `#!/bin/bash
[ "$1" = 60 ] || exec /bin/sleep "$@"
echo $$ >>${JSON.stringify(sleeping)}
exec /bin/sleep 600
`, { mode: 0o755 });
  const r = spawnSync('/bin/bash', [path.join(SCRIPTS, 'remote.sh'), 'somehost', '--', 'true'], { env: h.env, encoding: 'utf8', timeout: STUCK });
  // Its sleep would otherwise sit there for ten minutes. The loop is on its
  // own by now, so its sleep may be a moment behind the run's end.
  for (let i = 0; i < 100 && !fs.existsSync(sleeping); i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  const slept = fs.existsSync(sleeping) ? fs.readFileSync(sleeping, 'utf8').split('\n').filter(Boolean) : [];
  for (const pid of slept) {
    try { process.kill(Number(pid)); } catch { /* already gone */ }
  }
  assert.equal(r.error, undefined, 'it returned rather than waiting for the marker loop');
  assert.ok(slept.length > 0, 'the marker loop ran, with the sleep this test gave it');
  assert.equal(r.status, 0, r.stderr);
  const names = fs.readdirSync(h.base);
  const target = names.find((n) => n.startsWith('target-'))!;
  const src = names.find((n) => n.startsWith('src-'))!;
  assert.ok(fs.existsSync(path.join(h.base, target, '.in-use')));
  assert.ok(Date.now() - fs.statSync(path.join(h.base, src)).mtimeMs < HOUR, 'the copy looks used, whatever rsync set');
});

// 12 Nov: seven targets of 5 to 7 GiB on Tinker Desk, grown between runs
// until it had 1.8 GiB free and no check could run there.
const MANY = {
  'src-aaa': 0, 'target-aaa': 0, // this checkout
  'src-bbb': 1, 'target-bbb': 1,
  'src-ccc': 2, 'target-ccc': 2,
  'src-ddd': 3, 'target-ddd': 3,
  'src-eee': 4, 'target-eee': 4,
  'src-fff': 5, 'target-fff': 5,
  'src-ggg': 0.1, 'target-ggg': 0.1, // building now
};

test('past the cap, the idle ones longest unused go even with room to spare, copies and all', (t) => {
  const h = host(t, 400, MANY);
  const r = h.trim();
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(h.left(), ['target-aaa', 'target-bbb', 'target-ccc', 'target-ggg']);
  assert.match(r.stderr, /More than 4 build folders/);
  const srcs = fs.readdirSync(h.base).filter((n) => n.startsWith('src-')).sort();
  assert.deepEqual(srcs, ['src-aaa', 'src-bbb', 'src-ccc', 'src-ggg']);
});

test('the cap never takes one in use, so a busy host can go past it', (t) => {
  const h = host(t, 400, MANY);
  // Long runs: the marker's new, the folders' own times as old as they were.
  for (const [k, hours] of [['ddd', 3], ['eee', 4], ['fff', 5]] as const) {
    const p = path.join(h.base, `target-${k}`);
    fs.writeFileSync(path.join(p, '.in-use'), '');
    fs.utimesSync(p, new Date(Date.now() - hours * HOUR), new Date(Date.now() - hours * HOUR));
  }
  assert.equal(h.trim().status, 0);
  assert.equal(h.left().length, 7);
});

test('with no checkout of its own (check-remote.sh) it gives room back and never refuses', (t) => {
  const h = host(t, 1, WORK);
  const r = h.trim('-');
  assert.equal(r.status, 0, r.stderr);
  // No folder is its own, so aaa (idle a moment) is fair game too, but only
  // until there's room: bbb and ccc are enough.
  assert.deepEqual(h.left(), ['target-aaa', 'target-ddd']);
  const full = host(t, 0, { 'target-ggg': 0.1 });
  assert.equal(full.trim('-').status, 0);
});

test('a copy whose target has gone goes too, unless it was touched lately', (t) => {
  const h = host(t, 400, { 'src-aaa': 0, 'target-aaa': 0, 'src-old': 5, 'src-new': 0.1 });
  assert.equal(h.trim().status, 0);
  assert.deepEqual(fs.readdirSync(h.base).filter((n) => n.startsWith('src-')).sort(), ['src-aaa', 'src-new']);
});

test("a target whose copy is being written to stays, though nothing in the target changed (a long rsync)", (t) => {
  const h = host(t, 1, { 'target-aaa': 0, 'src-bbb': 30, 'target-bbb': 30 });
  fs.writeFileSync(path.join(h.base, 'src-bbb', 'just-copied'), '');
  fs.utimesSync(path.join(h.base, 'src-bbb'), new Date(Date.now() - 30 * HOUR), new Date(Date.now() - 30 * HOUR));
  h.trim();
  assert.deepEqual(h.left(), ['target-aaa', 'target-bbb']);
  assert.ok(fs.existsSync(path.join(h.base, 'src-bbb', 'just-copied')));
});

test("old temp files go, but a SwiftPM lock file stays while the copy it's named for is here", (t) => {
  const h = host(t, 400, { 'src-aaa': 0, 'target-aaa': 0 });
  fs.mkdirSync(path.join(h.base, 'tmp'));
  // Only holding a lock file open shows it's in use, not its time.
  const live = '_Users_x_.cache_threadbear-check_gpui_src-aaa_app_.build.lock';
  const dead = '_Users_x_.cache_threadbear-check_gpui_src-zzz_app_.build.lock';
  for (const [name, hoursAgo] of [['old.txt', 72], ['new.txt', 1], [live, 72], [dead, 72]] as const) {
    const p = path.join(h.base, 'tmp', name);
    fs.writeFileSync(p, '');
    const when = new Date(Date.now() - hoursAgo * HOUR);
    fs.utimesSync(p, when, when);
  }
  assert.equal(h.trim().status, 0);
  assert.deepEqual(fs.readdirSync(path.join(h.base, 'tmp')).sort(), [live, 'new.txt']);
});

test("a trim waits for another one on the same host, so a run can't start between its look and its move", (t) => {
  const h = host(t, 40, {});
  // Another trim holding the lock for 3 s. Only the trim's own time counts:
  // the pipe waits for the holder either way.
  const holder = path.join(h.root, 'hold.pl');
  fs.writeFileSync(holder, 'use Fcntl ":flock"; open(my $f, "<", ".") or die; flock($f, LOCK_EX) or die; $| = 1; print "held\\n"; sleep 3;');
  const r = spawnSync('/bin/bash', ['-c', `perl ${JSON.stringify(holder)} | { read -r _; SECONDS=0; bash ${JSON.stringify(TRIM)} aaa; echo "took $SECONDS"; }`], { cwd: h.base, env: h.env, encoding: 'utf8', timeout: STUCK });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(Number(/took (\d+)/.exec(r.stdout)![1]) >= 2, r.stdout);
});

// 13 Nov: the cloud box filled during a spec run, every scenario failed with
// ENOSPC, and the run still ended 0.
test('a run that leaves the host nearly full fails, whatever its command said, and says why', needsPs, (t) => {
  const h = host(t, 40, {});
  const full = path.join(h.root, 'full');
  fs.writeFileSync(path.join(h.bin, 'ssh'), FAKE_SSH, { mode: 0o755 });
  fs.writeFileSync(path.join(h.bin, 'npm'), '#!/bin/bash\nexit 0\n', { mode: 0o755 });
  // Room to start, then 300 MiB once the command has run.
  fs.writeFileSync(path.join(h.bin, 'df'), `#!/bin/bash
echo "Filesystem 1024-blocks Used Available Capacity Mounted"
if [ -e ${JSON.stringify(full)} ]; then echo "fake 0 0 307200 0% /"; else echo "fake 0 0 $((40 * 1048576)) 0% /"; fi
`, { mode: 0o755 });
  const findNode = path.join(import.meta.dirname, '..', '..', 'scripts', 'find-node.sh');
  fs.writeFileSync(path.join(h.bin, 'rsync'), `#!/bin/bash
dest="$HOME/\${!##*:}"
mkdir -p "$dest/runner/scripts" "$dest/scripts"
cp ${JSON.stringify(findNode)} "$dest/runner/scripts/"
source="\${@: -2:1}"
for helper in perf-lock.pl perf-children.pl hangup-guard.sh remote-guard-lib.sh build-priority.sh perf-build.sh; do
  cp "$source/scripts/$helper" "$dest/scripts/"
done
`, { mode: 0o755 });
  // A host each: the fake ssh runs here, so a run's in-use marker keeps the
  // last run's turn lock open, which the real ssh would have dropped.
  const run = (where: string, ...cmd: string[]) => spawnSync('/bin/bash', [path.join(SCRIPTS, 'remote.sh'), where, '--', ...cmd], { env: h.env, encoding: 'utf8', timeout: STUCK });

  // Remote builds keep line numbers, not the full debug info that filled it.
  const fine = run('host1', 'bash', '-c', 'echo "debug=$CARGO_PROFILE_DEV_DEBUG"; [ -d "$THREADBEAR_WEB_RUNTIME_PARENT" ] && echo "runtimes=$THREADBEAR_WEB_RUNTIME_PARENT"');
  assert.equal(fine.status, 0, fine.stderr);
  assert.match(fine.stdout, /debug=line-tables-only/);
  // Web runtimes go on the home disk, off the build volume (Tinker Desk's
  // external SSD, whose prompts held --desk runs, 19 Nov), and go after.
  const runtimes = /runtimes=(.+)/.exec(fine.stdout)?.[1];
  assert.ok(runtimes, fine.stdout);
  assert.ok(!runtimes.includes('/gpui/'), runtimes);
  assert.ok(!fs.existsSync(runtimes), 'the run left its web runtimes behind');

  const filled = run('host2', 'touch', full);
  assert.equal(filled.status, 1);
  assert.match(filled.stderr, /host2 has only 300 MiB free after this run/);
  // A failure keeps its own code.
  fs.rmSync(full);
  const failed = run('host3', 'bash', '-c', `touch ${JSON.stringify(full)}; exit 7`);
  assert.equal(failed.status, 7);
  assert.match(failed.stderr, /300 MiB free/);
});

test('the shared performance target survives ordinary cache eviction', (t) => {
  const h = host(t, 400, MANY);
  fs.mkdirSync(path.join(h.base, 'perf-target'));
  assert.equal(h.trim().status, 0);
  assert.ok(fs.existsSync(path.join(h.base, 'perf-target')));
});

test('a warm shared performance target needs warm-build space rather than cold-build space', (t) => {
  const h = host(t, 6, { 'src-aaa': 0, 'target-aaa': -1 });
  fs.mkdirSync(path.join(h.base, 'perf-target/debug'), { recursive: true });
  fs.writeFileSync(path.join(h.base, 'perf-target/debug/out'), 'warm');
  const r = spawnSync('/bin/bash', [TRIM, 'aaa', 'perf-target'], { cwd: h.base, env: h.env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
});


test('perf mode consumes no per-checkout target slot', (t) => {
  const h = host(t, 400, MANY);
  fs.mkdirSync(path.join(h.base, 'perf-target'));
  const r = spawnSync('/bin/bash', [TRIM, 'perfcheckout', 'perf-target'], { cwd: h.base, env: h.env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!fs.existsSync(path.join(h.base, 'target-perfcheckout')));
  assert.equal(h.left().length, 4);
});

test('perf mode counts and evicts an old normal target without deleting its active source', (t) => {
  const folders = { 'src-aaa': 20, 'target-aaa': 20, 'src-bbb': 1, 'target-bbb': 1, 'src-ccc': 2, 'target-ccc': 2, 'src-ddd': 3, 'target-ddd': 3, 'src-eee': 4, 'target-eee': 4 };
  const h = host(t, 400, folders);
  fs.mkdirSync(path.join(h.base, 'perf-target'));
  const r = spawnSync('/bin/bash', [TRIM, 'aaa', 'perf-target'], { cwd: h.base, env: h.env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(h.left().length, 4);
  assert.ok(!fs.existsSync(path.join(h.base, 'target-aaa')));
  assert.ok(fs.existsSync(path.join(h.base, 'src-aaa')), 'perf run still needs its source');
});

// 13 Nov: one target per checkout, six of them, 34 GB, filled the cloud box.
// Builds now share a few targets (desktop/scripts/shared-cargo/cargo), each
// under a lock its build holds.
function sharedSlot(h: ReturnType<typeof host>, n: number, built: boolean) {
  const t = path.join(h.base, `shared-${n}`, 'target');
  fs.mkdirSync(path.join(t, 'debug'), { recursive: true });
  if (built) fs.writeFileSync(path.join(t, 'debug', 'out'), 'x');
  fs.writeFileSync(path.join(h.base, `shared-${n}.lock`), '');
  return t;
}

test('too short to build at all, a shared target no build holds goes, but only after every idle checkout', (t) => {
  const h = host(t, 1, { 'target-aaa': 0 });
  const slot = sharedSlot(h, 1, true);
  const r = h.trim();
  assert.equal(r.status, 3, r.stderr); // the fake df only counts per-checkout targets
  assert.equal(fs.existsSync(slot), false);
  assert.match(r.stderr, /shared-1\/target, a shared build folder/);
  assert.equal(fs.existsSync(path.join(h.base, 'shared-1')), true, 'its copy of the source stays');
  assert.deepEqual(fs.readdirSync(h.base).filter((n) => n.includes('gone')), []);
  // An idle checkout's target first: that's room enough, so the warm one stays.
  const idle = host(t, 0, { 'target-aaa': 0, 'src-bbb': 30, 'target-bbb': 30 });
  const kept = sharedSlot(idle, 1, true);
  assert.equal(idle.trim().status, 0);
  assert.equal(fs.existsSync(path.join(idle.base, 'target-bbb')), false);
  assert.equal(fs.existsSync(kept), true);
});

test('a shared target a build holds stays, however low the disk', (t) => {
  const h = host(t, 1, { 'target-aaa': 0 });
  const slot = sharedSlot(h, 1, true);
  // A build holding the slot's lock, as shared-cargo's flock does.
  const holder = path.join(h.root, 'hold.pl');
  fs.writeFileSync(holder, `use Fcntl ":flock"; open(my $f, ">>", "shared-1.lock") or die; flock($f, LOCK_EX) or die; $| = 1; print "held\\n"; sleep 4;`);
  const r = spawnSync('/bin/bash', ['-c', `perl ${JSON.stringify(holder)} | { read -r _; bash ${JSON.stringify(TRIM)} aaa; }`], { cwd: h.base, env: h.env, encoding: 'utf8', timeout: STUCK });
  assert.match(r.stderr, /won't start/);
  assert.equal(fs.existsSync(path.join(slot, 'debug', 'out')), true);
});

test("a checkout with no build of its own isn't cold when a shared target is warm", (t) => {
  const h = host(t, 5, { 'target-aaa': -1 });
  assert.equal(h.trim().status, 3);
  // The one folder a host with one slot builds in (shared-cargo/cargo).
  sharedSlot(h, 1, true);
  const r = h.trim();
  assert.equal(r.status, 0, r.stderr);
});

test('on a host running builds side by side, one warm shared folder beside a cold one is still a cold build', (t) => {
  // Build A in warm shared-1 leaves this build shared-2, from nothing.
  const h = host(t, 6, { 'target-aaa': -1 });
  fs.writeFileSync(path.join(h.base, '..', 'builds-at-once'), '2\n');
  sharedSlot(h, 1, true);
  assert.equal(h.trim().status, 3, 'started cold with 6 GiB');
  // Its own folder's handed-back programs build nothing.
  fs.mkdirSync(path.join(h.base, 'target-aaa', 'debug'), { recursive: true });
  fs.writeFileSync(path.join(h.base, 'target-aaa', 'debug', 'out'), 'x');
  assert.equal(h.trim().status, 3, 'its own programs counted as a warm build');
  sharedSlot(h, 2, true);
  const r = h.trim();
  assert.equal(r.status, 0, r.stderr);
});

test("remote.sh puts the shared cargo first and clears a checkout's target from before", needsPs, (t) => {
  const h = host(t, 40, {});
  fs.writeFileSync(path.join(h.bin, 'ssh'), FAKE_SSH, { mode: 0o755 });
  fs.writeFileSync(path.join(h.bin, 'npm'), '#!/bin/bash\nexit 0\n', { mode: 0o755 });
  const findNode = path.join(import.meta.dirname, '..', '..', 'scripts', 'find-node.sh');
  // The shim's own copy, from the checkout's copy to its slot, is a real one.
  fs.writeFileSync(path.join(h.bin, 'rsync'), `#!/bin/bash
case "\${!#}" in *:*) ;; *) exec /usr/bin/rsync "$@" ;; esac
dest="$HOME/\${!##*:}"
mkdir -p "$dest/runner/scripts" "$dest/scripts"
cp ${JSON.stringify(findNode)} "$dest/runner/scripts/"
source="\${@: -2:1}"
for helper in perf-lock.pl perf-children.pl hangup-guard.sh remote-guard-lib.sh build-priority.sh perf-build.sh; do
  cp "$source/scripts/$helper" "$dest/scripts/"
done
mkdir -p "$dest/desktop/scripts"
cp -R "$source/desktop/scripts/shared-cargo" "$dest/desktop/scripts/"
`, { mode: 0o755 });
  // The first run makes this checkout's folders; then its target gets an old-style build in it.
  const { env } = h;
  // A host each: the fake ssh runs here, so a run's in-use marker keeps the
  // last run's turn lock open.
  const run = (where: string, ...cmd: string[]) => spawnSync('/bin/bash', [path.join(SCRIPTS, 'remote.sh'), where, '--', ...cmd], { env, encoding: 'utf8', timeout: STUCK });
  assert.equal(run('host1', 'true').status, 0);
  const target = path.join(h.base, fs.readdirSync(h.base).find((n) => n.startsWith('target-'))!);
  fs.mkdirSync(path.join(target, 'debug', '.fingerprint'), { recursive: true });
  fs.writeFileSync(path.join(target, 'debug', 'big'), 'x');
  const r = run('host2', 'bash', '-c', 'echo "path=$PATH"; echo "base=$THREADBEAR_SHARED_CARGO_BASE src=$THREADBEAR_SHARED_CARGO_SRC target=$CARGO_TARGET_DIR"');
  assert.equal(r.status, 0, r.stderr);
  const first = /path=([^:\n]*)/.exec(r.stdout)![1];
  assert.match(first, /\/src-[0-9a-f]+\/desktop\/scripts\/shared-cargo$/);
  assert.match(r.stdout, new RegExp(`base=${h.base} src=${h.base}/src-[0-9a-f]+ target=${target}`));
  assert.equal(fs.existsSync(path.join(target, 'debug', 'big')), false, 'the old build went');
  assert.equal(fs.existsSync(target), true);
  // And cargo through the whole chain: this, build-priority's, then the real one, once.
  const log = path.join(h.root, 'cargo.log');
  fs.writeFileSync(path.join(h.bin, 'cargo'), `#!/bin/bash\necho "$(pwd -P) $CARGO_TARGET_DIR $*" >>${JSON.stringify(log)}\n`, { mode: 0o755 });
  const built = run('host3', 'bash', '-c', 'cd desktop && cargo build -p x');
  assert.equal(built.status, 0, built.stderr);
  const lines = fs.readFileSync(log, 'utf8').trim().split('\n');
  assert.equal(lines.length, 1, lines.join('\n'));
  assert.match(lines[0], new RegExp(`/shared-1/src/desktop ${h.base}/shared-1/target build -p x$`));
  // The three-day age limit spares a folder whose run is still marking it in use.
  const days = new Date(Date.now() - 4 * 24 * HOUR);
  for (const name of ['target-leased', 'target-stale', 'src-stale']) {
    fs.mkdirSync(path.join(h.base, name), { recursive: true });
    if (name === 'target-leased') fs.writeFileSync(path.join(h.base, name, '.in-use'), '');
    else fs.writeFileSync(path.join(h.base, name, 'old'), '');
    fs.utimesSync(path.join(h.base, name, name === 'target-leased' ? '.in-use' : 'old'), name === 'target-leased' ? new Date() : days, name === 'target-leased' ? new Date() : days);
    fs.utimesSync(path.join(h.base, name), days, days);
  }
  assert.equal(run('host4', 'true').status, 0);
  assert.equal(fs.existsSync(path.join(h.base, 'target-leased')), true, 'a run still in it');
  assert.equal(fs.existsSync(path.join(h.base, 'target-stale')), false);
  assert.equal(fs.existsSync(path.join(h.base, 'src-stale')), false);
});

test("an idle checkout's whole build from before the shared targets goes, even with room", (t) => {
  const h = host(t, 400, { 'target-aaa': 0, 'src-old': 2, 'target-old': 2, 'src-busy': 0.1, 'target-busy': 0.1, 'src-new': 2, 'target-new': 2 });
  for (const k of ['old', 'busy']) fs.mkdirSync(path.join(h.base, `target-${k}`, 'debug', '.fingerprint'));
  // mkdir changed the folders' times: put the idle one's back.
  const when = new Date(Date.now() - 2 * HOUR);
  fs.utimesSync(path.join(h.base, 'target-old', 'debug', '.fingerprint'), when, when);
  fs.utimesSync(path.join(h.base, 'target-old', 'debug'), when, when);
  const r = h.trim();
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(h.left(), ['target-aaa', 'target-busy', 'target-new']);
  assert.match(r.stderr, /target-old, a whole build from before/);
});

test("check-remote.sh's trim gives nothing back while a build or measurement holds the host", (t) => {
  const h = host(t, 1, WORK);
  const lock = path.join(h.root, 'home', '.cache', 'threadbear-perf.lock');
  fs.writeFileSync(lock, '');
  const holder = path.join(h.root, 'hold.pl');
  fs.writeFileSync(holder, `use Fcntl ":flock"; open(my $f, ">>", ${JSON.stringify(lock)}) or die; flock($f, LOCK_EX) or die; $| = 1; print "held\\n"; sleep 4;`);
  const r = spawnSync('/bin/bash', ['-c', `perl ${JSON.stringify(holder)} | { read -r _; bash ${JSON.stringify(TRIM)} -; }`], { cwd: h.base, env: h.env, encoding: 'utf8', timeout: STUCK });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /no build folders are given back now/);
  assert.deepEqual(h.left(), ['target-aaa', 'target-bbb', 'target-ccc', 'target-ddd']);
  // Free again, it does.
  assert.equal(h.trim('-').status, 0);
  assert.deepEqual(h.left(), ['target-aaa', 'target-ddd']);
});

// Cargo targets agents built into by hand in the check folder itself (one up
// from gpui/), which nothing gave back: 13 GiB of them on the cloud box when
// a group check ran it out of disk (20 Nov). Each is worth 5 GiB here.
function withStrays(t: TestContext, freeGib: number, strays: Record<string, number>) {
  const h = host(t, freeGib, WORK);
  const check = path.dirname(h.base);
  const now = Date.now();
  const make = (dir: string, hoursAgo: number) => {
    fs.mkdirSync(path.join(dir, 'debug'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'CACHEDIR.TAG'), 'Signature: 8a477f597d28d172789f06886806bc55\n');
    fs.writeFileSync(path.join(dir, 'debug', 'out'), 'x');
    const when = new Date(now - hoursAgo * HOUR);
    for (const p of [path.join(dir, 'debug', 'out'), path.join(dir, 'CACHEDIR.TAG'), path.join(dir, 'debug'), dir]) fs.utimesSync(p, when, when);
  };
  for (const [name, hoursAgo] of Object.entries(strays)) make(path.join(check, name), hoursAgo);
  // The check's own target, a level down, idle as long as any: never a stray.
  make(path.join(check, 'build', 'desktop-target'), 100);
  const names = Object.keys(strays);
  fs.writeFileSync(path.join(h.bin, 'df'), `#!/bin/bash
n=$(ls -d target target-* 2>/dev/null | wc -l)
s=0; for x in ${names.join(' ')}; do [ -d "../$x" ] && s=$((s + 1)); done
echo "Filesystem 1024-blocks Used Available Capacity Mounted"
echo "fake 0 0 $(( (${freeGib} + (4 - n) * 6 + (${names.length} - s) * 5) * 1048576 )) 0% /"
`, { mode: 0o755 });
  const strayLeft = () => names.filter((n) => fs.existsSync(path.join(check, n))).sort();
  return { ...h, check, strayLeft };
}

test("low on disk, cargo targets left in the check folder by hand go first, longest unused first, before any checkout's", (t) => {
  const h = withStrays(t, 8, { 'kit-target': 30, 'kx-target': 3, 'busy-target': 0.05 });
  const r = h.trim('-');
  assert.equal(r.status, 0, r.stderr);
  // kit-target alone brings it to 13 GiB, past the 12 it trims to.
  assert.deepEqual(h.strayLeft(), ['busy-target', 'kx-target']);
  assert.match(r.stderr, /removing ~\/\.cache\/threadbear-check\/kit-target, a cargo build folder made by hand/);
  assert.deepEqual(h.left(), ['target-aaa', 'target-bbb', 'target-ccc', 'target-ddd']);
  assert.ok(fs.existsSync(path.join(h.check, 'build', 'desktop-target', 'debug', 'out')), "the check's own target stays");
  // However low the disk, one in use stays, and so does the check's own.
  const low = withStrays(t, 0, { 'kit-target': 30, 'busy-target': 0.05 });
  assert.equal(low.trim('-').status, 0);
  assert.deepEqual(low.strayLeft(), ['busy-target']);
  assert.ok(fs.existsSync(path.join(low.check, 'build', 'desktop-target', 'debug', 'out')));
});

test('with room to spare, a hand-made cargo target goes only once nothing has touched it for three days', (t) => {
  const h = withStrays(t, 40, { 'old-target': 80, 'kx-target': 30 });
  const r = h.trim('aaa');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(h.strayLeft(), ['kx-target']);
  assert.match(r.stderr, /old-target, a cargo build folder made by hand that nothing has used for three days/);
});

test("a check that holds the host's check lock itself still gets room back (held)", (t) => {
  const h = withStrays(t, 8, { 'kit-target': 30 });
  const lock = path.join(h.check, 'lock');
  fs.writeFileSync(lock, '');
  const holder = path.join(h.root, 'hold.pl');
  fs.writeFileSync(holder, `use Fcntl ":flock"; open(my $f, ">>", ${JSON.stringify(lock)}) or die; flock($f, LOCK_EX) or die; $| = 1; print "held\\n"; sleep 4;`);
  const run = (args: string) => spawnSync('/bin/bash', ['-c', `perl ${JSON.stringify(holder)} | { read -r _; bash ${JSON.stringify(TRIM)} ${args}; }`], { cwd: h.base, env: h.env, encoding: 'utf8', timeout: STUCK });
  // Another check holds it: nothing goes.
  const other = run('-');
  assert.equal(other.status, 0, other.stderr);
  assert.match(other.stderr, /no build folders are given back now/);
  assert.deepEqual(h.strayLeft(), ['kit-target']);
  // This check holds it.
  const own = run('- held');
  assert.equal(own.status, 0, own.stderr);
  assert.deepEqual(h.strayLeft(), []);
});

// Before the copy, a run holds none of the host's locks, so marking its folders
// as used mustn't give anything back: that could be in someone's measurement.
test('marking a checkout before its copy deletes nothing, and says when there is no room to copy', (t) => {
  const mark = (h: ReturnType<typeof host>) => spawnSync('/bin/bash', [TRIM, 'aaa', 'target-aaa', 'mark'], { cwd: h.base, env: h.env, encoding: 'utf8', timeout: STUCK });
  const roomy = host(t, 4, { ...MANY, 'src-aaa': 20, 'target-aaa': 20, 'src-old': 200, 'target-old': 200 });
  const before = fs.readdirSync(roomy.base).sort();
  const r = mark(roomy);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(fs.readdirSync(roomy.base).sort(), before);
  for (const n of ['src-aaa', 'target-aaa']) assert.ok(Date.now() - fs.statSync(path.join(roomy.base, n)).mtimeMs < HOUR, `${n} looks used`);
  const full = host(t, 2, WORK);
  assert.equal(mark(full).status, 4);
  assert.deepEqual(full.left(), ['target-aaa', 'target-bbb', 'target-ccc', 'target-ddd']);
  // An older remote.sh's age limit may be deleting one this old, holding only
  // the host's lock, so it's left for a turn under that.
  const old = host(t, 40, { 'src-aaa': 200, 'target-aaa': 200 });
  assert.equal(mark(old).status, 4);
  assert.ok(Date.now() - fs.statSync(path.join(old.base, 'src-aaa')).mtimeMs > 100 * HOUR, 'not marked as used');
  // Once it has begun, the folder looks new, but its rm is there to see.
  fs.writeFileSync(path.join(old.bin, 'ps'), '#!/bin/bash\necho "rm -rf .cache/threadbear-check/gpui/src-aaa"\n', { mode: 0o755 });
  fs.utimesSync(path.join(old.base, 'src-aaa'), new Date(), new Date());
  assert.equal(mark(old).status, 4);
  fs.writeFileSync(path.join(old.bin, 'ps'), '#!/bin/bash\necho "rm -rf .cache/threadbear-check/gpui/src-aaab"\n', { mode: 0o755 });
  assert.equal(mark(old).status, 0, "another checkout's");
});

// A dropped ssh ends remote.sh, so its turn on the Mac goes while its command
// is still being stopped on the host. The next run mustn't copy over that.
test("a retry after a dropped ssh waits for the last run's command to stop before it copies", needsPs, async (t) => {
  const h = host(t, 40, { 'src-aaa': 0, 'target-aaa': 0 });
  const src = path.join(h.base, 'src-aaa');
  const [started, ended] = ['started', 'ended'].map((n) => path.join(h.root, n));
  // Its command takes no notice of being asked to stop, for 3 s.
  const last = spawn('perl', [path.join(SCRIPTS, '..', '..', 'scripts', 'perf-lock.pl'), '-', 'bash', '-c', `trap '' TERM; touch ${JSON.stringify(started)}; for i in 1 2 3 4 5 6; do sleep 0.5; done; touch ${JSON.stringify(ended)}`], { env: { ...h.env, THREADBEAR_PERF_LOCK_OWNER: '', THREADBEAR_REMOTE_SOURCE: src }, stdio: ['pipe', 'ignore', 'ignore'] });
  t.after(() => last.kill('SIGKILL'));
  const end = Date.now() + STUCK;
  while (!fs.existsSync(started)) {
    assert.ok(Date.now() < end, 'the last run never started');
    await new Promise((r) => setTimeout(r, 20));
  }
  // Only the guard on the host is left to say its command is still going.
  last.kill('SIGKILL');
  const r = spawnSync('/bin/bash', [TRIM, 'aaa', 'target-aaa', 'mark'], { cwd: h.base, env: h.env, encoding: 'utf8', timeout: STUCK });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /Waiting for this checkout's last run on this host to finish stopping/);
  assert.ok(fs.existsSync(ended), 'marked while the last command was still going');
});

test("a copy that can't be marked to build again stops the run, before the copy and in its turn", needsPs, (t) => {
  const h = host(t, 40, {});
  const log = path.join(h.root, 'rsync-ran');
  const failing = path.join(h.root, 'touch-fails');
  fs.writeFileSync(path.join(h.bin, 'ssh'), FAKE_SSH, { mode: 0o755 });
  fs.writeFileSync(path.join(h.bin, 'find'), `#!/bin/bash\ncase "$*" in *"-exec touch"*) [ ! -e ${JSON.stringify(failing)} ] || exit 1 ;; esac\nexec /usr/bin/find "$@"\n`, { mode: 0o755 });
  // The first run gets past the copy, which takes its marker and has touching
  // fail from then on. The second fails before its copy.
  fs.writeFileSync(path.join(h.bin, 'rsync'), `#!/bin/bash
dest="$HOME/\${!##*:}"
mkdir -p "$dest/scripts"
source="\${@: -2:1}"
for helper in perf-lock.pl perf-children.pl hangup-guard.sh; do cp "$source/scripts/$helper" "$dest/scripts/"; done
touch ${JSON.stringify(log)} ${JSON.stringify(failing)}
rm -f "$HOME"/.cache/threadbear-check/gpui/target-*/.synced-by-content
`, { mode: 0o755 });
  const run = (where: string) => spawnSync('/bin/bash', [path.join(SCRIPTS, 'remote.sh'), where, '--', 'echo', 'the command ran'], { env: h.env, encoding: 'utf8', timeout: STUCK });
  for (const [where, copies] of [['host1', true], ['host2', false]] as const) {
    fs.rmSync(log, { force: true });
    const r = run(where);
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /may hold a stale build. Not running/);
    assert.doesNotMatch(r.stdout, /the command ran/);
    assert.equal(fs.existsSync(log), copies);
  }
});
