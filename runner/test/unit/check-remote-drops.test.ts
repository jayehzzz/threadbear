// scripts/check-remote.sh against fake hosts (helpers/check-remote-harness.ts
// says how, and why it's several files): hosts that stop answering, connections lost, and runs past their limits.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { GiB, SCRIPT, macDf, setup, shortHome, test } from '../helpers/check-remote-harness.ts';

// THREADBEAR_NODE: find-node.sh finds the Node nvm installed in its home.
function onHost(checkExit: number, df: string, opts: { hang?: boolean; leave?: string; env?: Record<string, string>; body?: string; before?: (base: string) => void; dfFile?: string; cargo?: { system: string; version: string; custom?: boolean } } = {}) {
  const home = shortHome();
  const base = path.join(home, '.cache', 'threadbear-check');
  const copy = path.join(base, 'runs', '1-1-0');
  fs.mkdirSync(path.join(copy, 'scripts'), { recursive: true });
  fs.copyFileSync(SCRIPT, path.join(copy, 'scripts', 'check-remote.sh'));
  fs.copyFileSync(path.join(path.dirname(SCRIPT), 'limit-step.mjs'), path.join(copy, 'scripts', 'limit-step.mjs'));
  fs.mkdirSync(path.join(copy, 'runner', 'scripts'), { recursive: true });
  fs.copyFileSync(path.join(path.dirname(SCRIPT), '..', 'runner', 'scripts', 'find-node.sh'), path.join(copy, 'runner', 'scripts', 'find-node.sh'));
  fs.writeFileSync(path.join(copy, 'check.sh'), `#!/bin/bash\necho made >"$TMPDIR/big"\n${opts.body ?? ''}${opts.hang ? 'sleep 60\n' : ''}${opts.leave ? `mkdir -p "$TMPDIR/wt"; (cd "$TMPDIR/wt" && exec sleep 300) >/dev/null 2>&1 </dev/null &\necho $! >'${opts.leave}'\n(exec sleep 300) >/dev/null 2>&1 </dev/null &\necho $! >>'${opts.leave}'\n` : ''}exit ${checkExit}\n`, { mode: 0o755 });
  const nodeBin = path.join(home, '.nvm', 'versions', 'node', 'v24.0.0', 'bin');
  fs.mkdirSync(nodeBin, { recursive: true });
  fs.symlinkSync(process.execPath, path.join(nodeBin, 'node'));
  if (opts.cargo) {
    fs.mkdirSync(path.join(copy, 'desktop'));
    fs.writeFileSync(path.join(copy, 'rust-toolchain.toml'), '[toolchain]\n  channel = "1.99.1"\n');
    fs.writeFileSync(path.join(nodeBin, 'uname'), `#!/bin/bash\necho ${opts.cargo.system}\n`, { mode: 0o755 });
    const internal = path.join(home, '.cargo/bin'), external = path.join(base, 'gpui/cargo/bin');
    for (const dir of [internal, external]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(internal, 'cargo'), `#!/bin/bash
[[ "$PWD" == */src/desktop && "$RUSTUP_AUTO_INSTALL" = 0 && "$*" = --version ]] || exit 8
echo 'cargo ${opts.cargo.version} (fixture)'
`, { mode: 0o755 });
    fs.writeFileSync(path.join(external, 'cargo'), '#!/bin/bash\ntouch "$HOME/probed-gpui"\nexit 7\n', { mode: 0o755 });
  }
  // dfFile: the KiB free is read from it each time, so a run can change it.
  const dfBody = opts.dfFile ? `${macDf('$(cat ' + JSON.stringify(opts.dfFile) + ')')}` : df;
  fs.writeFileSync(path.join(nodeBin, 'df'), `#!/bin/bash\n[ "$*" = "-Pk ." ] || exit 9\ncat <<${opts.dfFile ? 'END' : "'END'"}\n${dfBody}END\n`, { mode: 0o755 });
  const empty = path.join(home, 'empty-bin');
  fs.mkdirSync(empty, { recursive: true });
  const env: Record<string, string | undefined> = { ...process.env, HOME: home, PATH: empty, ...opts.env };
  if (opts.cargo) env.RUSTUP_HOME = opts.cargo.custom ? path.join(home, '.local/share/rustup') : undefined;
  delete env.THREADBEAR_NODE;
  delete env.NVM_DIR;
  opts.before?.(base);
  const r = spawnSync('/bin/bash', [path.join(copy, 'scripts', 'check-remote.sh'), '--on-host', '1-1-0'], { encoding: 'utf8', env });
  return { r, base, kept: path.join(base, 'kept-1-1-0', 'free-kb') };
}

test('--on-host prefers a matching Cargo in the Mac home to the removable GPUI cache', () => {
  for (const [system, version, internal, custom] of [['Darwin', '1.99.1', true, false], ['Darwin', '1.99.1', true, true], ['Darwin', '1.99.10', false, false], ['Linux', '1.99.1', false, false]] as const) {
    const { r } = onHost(0, macDf(100 * GiB), {
      cargo: { system, version, custom },
      body: `expected="$HOME/${internal ? '.' : '.cache/threadbear-check/gpui/'}"
[[ "$(command -v cargo)" == "\${expected}cargo/bin/cargo" ]] || exit 20
[[ "$CARGO_HOME" == "\${expected}cargo" && "$RUSTUP_HOME" == "\${expected}${custom ? 'local/share/' : ''}rustup" ]] || exit 21
[[ ! -e "$HOME/probed-gpui" ]] || exit 22
`,
    });
    assert.equal(r.status, 0, `${system} ${version}: ${r.stdout}${r.stderr}`);
  }
});

test('--on-host records the free space of a failed run for this Mac, before clearing up', () => {
  const { r, base, kept } = onHost(3, macDf(GiB));
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.equal(fs.readFileSync(kept, 'utf8').trim(), String(GiB));
  assert.ok(!fs.existsSync(path.join(base, 'tmp-1-1-0')), 'temp files gone');
  assert.ok(!fs.existsSync(path.join(base, 'src')), 'copy gone');
});

// 23 Dec: 385 temp folders sat on the cloud box, each held by a plugin's kept
// copy, a read-only folder rm can't empty.
test('--on-host clears read-only folders, its own and ones left half a day ago', () => {
  const lock = (dir: string) => {
    fs.mkdirSync(path.join(dir, 'kept', 'lib'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'kept', 'lib', 'a.mjs'), '');
    for (const at of ['kept/lib', 'kept']) fs.chmodSync(path.join(dir, at), 0o500);
  };
  const { r, base } = onHost(0, macDf(100 * GiB), {
    body: 'mkdir -p "$TMPDIR/kept/lib" && touch "$TMPDIR/kept/lib/a.mjs" && chmod 500 "$TMPDIR/kept/lib" "$TMPDIR/kept" || exit 9\n',
    before: (at) => {
      for (const name of ['tmp-old', 'tmp-recent']) lock(path.join(at, name));
      const old = new Date(Date.now() - 13 * 3600_000);
      fs.utimesSync(path.join(at, 'tmp-old'), old, old);
    },
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(fs.readdirSync(base).filter((name) => name.startsWith('tmp-')), ['tmp-recent']);
  for (const at of ['kept', 'kept/lib']) fs.chmodSync(path.join(base, 'tmp-recent', at), 0o700);
});

// 20 Nov: the cloud box was at 0.1 GiB mid-check and 8.3 by the time anyone
// asked. The lowest is what says the run ran out of disk.
test('--on-host keeps the lowest the disk went during the run, for this Mac to read', () => {
  const dfFile = path.join(shortHome(), 'free');
  fs.writeFileSync(dfFile, String(20 * GiB));
  const { r, base } = onHost(1, '', {
    dfFile,
    env: { THREADBEAR_CHECK_SAMPLE_SECS: '0.2' },
    body: `echo ${Math.round(0.1 * GiB)} >'${dfFile}'; sleep 1.5; echo ${8 * GiB} >'${dfFile}'; sleep 0.5\n`,
  });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  const low = fs.readFileSync(path.join(base, 'kept-1-1-0', 'min-free-kb'), 'utf8');
  assert.equal(Number(low), Math.round(0.1 * GiB), low);
  // At the end it had room again.
  assert.equal(fs.readFileSync(path.join(base, 'kept-1-1-0', 'free-kb'), 'utf8').trim(), String(8 * GiB));
});

test('--on-host records nothing when the run passed', () => {
  const { r, kept } = onHost(0, macDf(GiB));
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(!fs.existsSync(kept));
});

test('--on-host finds a tool the host installed in its own bin, after the system\'s', () => {
  const { r } = onHost(0, macDf(100 * GiB), {
    body: '[[ "$PATH" == *":/usr/bin:"*":$HOME/.cache/threadbear-check/bin" ]] || exit 18\n',
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

// A test that timed out left a `tb land` in its temp worktree, and with the
// run gone it sat on Tinker Desk for days (7 to 14 Nov).
test('--on-host stops what the run left working in its temp folder or its copy', () => {
  const pidFile = path.join(shortHome(), 'left.pid');
  const { r } = onHost(0, macDf(100 * GiB), { leave: pidFile });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  // One in the temp folder, one in the run's copy of the checkout.
  const pids = fs.readFileSync(pidFile, 'utf8').trim().split('\n').map(Number);
  assert.equal(pids.length, 2);
  for (const pid of pids) assert.throws(() => process.kill(pid, 0), /ESRCH/, `${pid} is gone`);
});

// A host that stops answering partway: 8 Nov, Tinker Desk stopped taking ssh
// connections and a check sat in its ssh for 79 minutes, holding every landing.
const quickPing = { THREADBEAR_CHECK_PING_SECS: '1', THREADBEAR_CHECK_PING_MISSES: '2' };

test('a host that stops answering during the check is dropped, and the next one runs it', () => {
  const s = setup({ h1: { state: 'free', hang: true }, h2: { state: 'free' } });
  const started = Date.now();
  const r = s.run('h1,h2', 3600, '', quickPing);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(Date.now() - started < 60_000, 'not left to wait out the hang');
  assert.match(r.stderr, /h1 stopped answering over ssh \(2 tries in a row, 1 s apart, couldn't log in\); trying the others\./);
  assert.match(r.stdout, /ran on h2 now/);
  assert.match(r.ssh, /^-O exit h1$/m, "h1's shared connection is closed");
});

test('with no other host, one that stops answering ends as unreachable, so check.sh runs it here', () => {
  const s = setup({ h1: { state: 'free', hang: true } });
  const r = s.run('h1', 3600, '', quickPing);
  assert.equal(r.status, 255, r.stdout + r.stderr);
  assert.match(r.stderr, /h1 stopped answering/);
  assert.match(r.stderr, /None of h1 can be reached/);
});

test('a host that stops answering during the copy is dropped too', () => {
  const s = setup({ h1: { state: 'free', hangCopy: true }, h2: { state: 'free' } });
  const r = s.run('h1,h2', 3600, '', quickPing);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stderr, /h1 stopped answering/);
  assert.match(r.stdout, /ran on h2 now/);
});

test('a host that is slow but still answers its pings is left to finish', () => {
  // Every ping logs in, so a check that's merely quiet is never cut off.
  const s = setup({ h1: { state: 'free' } });
  const r = s.run('h1', 3600, 'sleep 4', quickPing);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stderr, /stopped answering/);
  assert.match(r.ssh, /^h1 true$/m, 'it was pinged while it ran');
});

test('a run past the overall limit is stopped, and not as unreachable', () => {
  const s = setup({ h1: { state: 'free' } });
  const r = s.run('h1', 3600, 'sleep 30', { THREADBEAR_CHECK_PING_SECS: '1', THREADBEAR_CHECK_MAX_SECS: '3' });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /This check has been going for 0 minutes, waiting in line included, so it was stopped\./);
});

test('a connection lost during the check goes to the next host, and with none to this Mac only if the host is gone (255)', () => {
  const s = setup({ h1: { state: 'free', drop: true }, h2: { state: 'free' } });
  const r = s.run('h1,h2', 3600);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stderr, /Lost the connection to h1 during the check; trying the others\./);
  assert.match(r.stdout, /ran on h2 now/);
  // The host gone with it: unreachable, so this Mac's.
  const gone = setup({ h1: { state: 'free', drop: true, dropDead: true } }).run('h1', 3600);
  assert.equal(gone.status, 255, gone.stdout + gone.stderr);
  // Still answering a new connection: the check's channel broke, not the
  // host, so it fails rather than run here (Codex, 14 Nov).
  const alone = setup({ h1: { state: 'free', drop: true } }).run('h1', 3600);
  assert.equal(alone.status, 1, alone.stdout + alone.stderr);
  assert.match(alone.stderr, /h1: the check's connection broke, though it still answers/);
});

test('--on-host stops a run past its own limit, so a host this Mac gave up on frees its lock', () => {
  const started = Date.now();
  const { r } = onHost(0, macDf(100 * GiB), { hang: true, env: { THREADBEAR_CHECK_HOST_MAX_SECS: '2', THREADBEAR_LIMIT_STEP_SAMPLE: 'off' } });
  // Not 124, which this Mac takes for a host that dropped out.
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.ok(Date.now() - started < 40_000);
  assert.match(r.stdout, /limit-step: error: still going after 2 s/);
});

test('a hung check that ignores SIGTERM is still killed, and the next host runs it', () => {
  const s = setup({ h1: { state: 'free', stubborn: true }, h2: { state: 'free' } });
  const started = Date.now();
  const r = s.run('h1,h2', 3600, '', quickPing);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(Date.now() - started < 60_000, `took ${Date.now() - started} ms`);
  assert.match(r.stdout, /ran on h2 now/);
});

test("a host whose probe fails as ssh's own 255 but takes a fresh connection is never this Mac's to stand in for", () => {
  const s = setup({ h1: { state: 'free' } });
  fs.writeFileSync(path.join(s.fake, 'h1', 'probe-255'), '');
  const r = s.run('h1', 3600);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /but h1 still answers, so it doesn't run on this Mac instead/);
});

// 15 Dec: as this Mac woke from sleep, a group's check found its connection
// to the cloud box broken and Tinker Desk's probe failing, and both answered
// fresh logins seconds later; the check gave up, and four landings with it.
test("a host whose probe failed as 255 but answers a fresh login is tried again, before another host it can't use ends it", () => {
  // h2 is Linux and this check needs a Mac: a reason of its own to stop.
  const s = setup({ h2: { state: 'free', os: 'Linux' }, h1: { state: 'free' } });
  fs.writeFileSync(path.join(s.fake, 'h1', 'probe-255'), '1');
  const r = s.run('h2,h1', 3600, '', {}, ['--all']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stderr, /Couldn't reach h1 over ssh\./);
  assert.match(r.stderr, /h1 answers again .*; choosing again\./);
  assert.match(r.stdout, /ran on h1 now/);
});

test('a check whose connection broke while the host still answers runs there again, on connections of its own', () => {
  const s = setup({ h1: { state: 'free', drop: true } });
  fs.writeFileSync(path.join(s.fake, 'h1', 'drop'), '1');
  fs.writeFileSync(path.join(s.fake, 'h1', 'probe-255'), 'mux');
  // The first probe goes through the shared connection, so it fails too
  // until the run moves to its own.
  const r = s.run('h1', 3600);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stderr, /h1 answers again/);
  assert.match(r.stdout, /ran on h1 now/);
});

// The 15 Dec case whole: the connection found dead as the Mac wakes, hours
// past the run's limit by the clock, and the sleep must still not count.
test('a check whose connection died while this Mac slept past its limit runs again, rather than stopping as past its time', () => {
  const s = setup({ h1: { state: 'free', drop: true } });
  fs.writeFileSync(path.join(s.fake, 'h1', 'drop'), '1');
  fs.writeFileSync(path.join(s.fake, 'h1', 'drop-sleeps'), '');
  const r = s.run('h1', 3600);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stderr, /has been going for/);
  assert.match(r.stdout, /ran on h1 now/);
});

test('a login whose shell exits 124 still counts as answering, not as a timeout', () => {
  const s = setup({ h1: { state: 'free' } });
  fs.writeFileSync(path.join(s.fake, 'h1', 'probe-255'), '');
  fs.writeFileSync(path.join(s.fake, 'h1', 'login-124'), '');
  const r = s.run('h1', 3600);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /but h1 still answers/);
});
