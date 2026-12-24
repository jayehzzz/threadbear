// Explicit state machines, sleep-aware timeouts, offline recovery, and carried
// entry supersession for `tb land` (runner/src/land-machine.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  CARRIED_MAX_FAILS,
  CARRY_MS,
  CHECK_MAX_MS,
  DEFAULT_LAND_RUN_LIMITS,
  OFFLINE_RETRY_MAX_MS,
  STALE_ENTRY_LOCK_MS,
  classifyLandEntry,
  createActiveClock,
  createInitialLandRun,
  moveLandEntry,
  moveLandRun,
  type QueueEntry,
} from '../../src/land-machine.ts';
import { CHECK_HOSTS_OFFLINE, land, landLimits } from '../../src/worktrees.ts';
import { joinQueue, queueDir, readEntry, setRunning, waiting, waitingLine, writeEntry } from '../../src/land-queue.ts';
import { capture, commit, makeBranch, makeRepo, sh } from '../helpers/worktrees-git.ts';

function sampleEntry(extra: Partial<QueueEntry> = {}): QueueEntry {
  return {
    id: '1-100-abc',
    pid: 100,
    at: 1000,
    branch: 'thread/a0000000',
    path: '/tmp/wt',
    base: 'aaaa',
    commit: 'bbbb',
    ...extra,
  };
}

test('ActiveClock clamps laptop sleep jumps while keeping wall-clock elapsed time', () => {
  const clock = createActiveClock(0, 5_000, 30_000);
  // Normal 5s tick while awake
  assert.deepEqual(clock.sample(5_000), { sleptMs: 0, activeMs: 5_000, wallMs: 5_000 });
  // Normal 10s tick while awake
  assert.deepEqual(clock.sample(15_000), { sleptMs: 0, activeMs: 15_000, wallMs: 15_000 });
  // Laptop sleeps for 1 hour (3,600,000 ms jump): active advances by 5s, slept is 3,595,000 ms
  assert.deepEqual(clock.sample(3_615_000), { sleptMs: 3_595_000, activeMs: 20_000, wallMs: 3_615_000 });
  // Another normal 5s awake tick
  assert.deepEqual(clock.sample(3_620_000), { sleptMs: 0, activeMs: 25_000, wallMs: 3_620_000 });
});

test('classifyLandEntry classifies every queue entry state and drop reason', () => {
  const now = 10_000_000;
  assert.equal(classifyLandEntry(sampleEntry({ result: { landed: 'c', commits: 'x', together: [] } }), { ownerAlive: true, inRunning: false, now }).kind, 'landed');
  assert.deepEqual(classifyLandEntry(sampleEntry({ result: { landed: 'c', commits: 'x', together: [] } }), { ownerAlive: false, inRunning: false, now }), { kind: 'dropped', reason: 'owner_gone' });
  assert.equal(classifyLandEntry(sampleEntry({ refused: { text: 'no', at: 'm' } }), { ownerAlive: true, inRunning: false, now }).kind, 'refused');
  assert.deepEqual(classifyLandEntry(sampleEntry({ refused: { text: 'no', at: 'm' } }), { ownerAlive: false, inRunning: false, now }), { kind: 'dropped', reason: 'owner_gone' });
  assert.equal(classifyLandEntry(sampleEntry(), { ownerAlive: false, inRunning: true, now }).kind, 'checking');
  assert.equal(classifyLandEntry(sampleEntry({ alone: { why: 'x', at: now } }), { ownerAlive: true, inRunning: false, now }).kind, 'alone');
  assert.deepEqual(classifyLandEntry(sampleEntry({ alone: { why: 'x', at: now } }), { ownerAlive: false, inRunning: false, now }), { kind: 'dropped', reason: 'alone_owner_gone' });
  assert.equal(classifyLandEntry(sampleEntry(), { ownerAlive: true, inRunning: false, now }).kind, 'queued');
  assert.deepEqual(classifyLandEntry(sampleEntry(), { ownerAlive: false, inRunning: false, now }), { kind: 'dropped', reason: 'owner_gone' });
  assert.deepEqual(classifyLandEntry(sampleEntry({ inCheckAt: now - 1000 }), { ownerAlive: false, inRunning: false, liveBranchExists: true, now }), { kind: 'dropped', reason: 'superseded' });
  assert.deepEqual(classifyLandEntry(sampleEntry({ inCheckAt: now - 1000, carriedFails: CARRIED_MAX_FAILS }), { ownerAlive: false, inRunning: false, now }), { kind: 'dropped', reason: 'carry_failed_limit' });
  assert.deepEqual(classifyLandEntry(sampleEntry({ inCheckAt: now - CARRY_MS }), { ownerAlive: false, inRunning: false, now }), { kind: 'dropped', reason: 'carry_expired' });
  const carried = classifyLandEntry(sampleEntry({ inCheckAt: now - 5_000, carriedFails: 1 }), { ownerAlive: false, inRunning: false, now });
  assert.deepEqual(carried, { kind: 'carried', inCheckAt: now - 5_000, expiresAt: now - 5_000 + CARRY_MS, fails: 1 });
});

test('moveLandEntry separates tentative halve from post-isolation record_carried_fail', () => {
  const e = sampleEntry({ inCheckAt: 1000 });
  // Tentative group_failed halves limit without touching carriedFails.
  const halved = moveLandEntry(e, { kind: 'group_failed', main: 'm1', limit: 2, demoteFix: true }, { ownerAlive: false, inRunning: false });
  assert.equal(halved.action, 'write');
  assert.equal(halved.entry.limit, 2);
  assert.equal(halved.entry.carriedFails, undefined);

  // Post-isolation record_carried_fail increments for dead entries and drops at CARRIED_MAX_FAILS.
  const fail1 = moveLandEntry(halved.entry, { kind: 'record_carried_fail' }, { ownerAlive: false, inRunning: false });
  assert.equal(fail1.action, 'write');
  assert.equal(fail1.entry.carriedFails, 1);

  const fail2 = moveLandEntry(fail1.entry, { kind: 'record_carried_fail' }, { ownerAlive: false, inRunning: false });
  assert.deepEqual(fail2, { action: 'drop', reason: 'carry_failed_limit' });

  // Restoring halve clears limit/limitAt cleanly.
  const restored = moveLandEntry(halved.entry, { kind: 'restore_halve', before: { limit: undefined, limitAt: undefined, ordinaryAt: undefined, carriedFails: undefined } }, { ownerAlive: false, inRunning: false });
  assert.equal(restored.action, 'write');
  assert.equal(restored.entry.limit, undefined);

  // Live entries do not accumulate carriedFails.
  const liveFail = moveLandEntry(e, { kind: 'record_carried_fail' }, { ownerAlive: true, inRunning: false });
  assert.equal(liveFail.action, 'keep');

  // Setting aside or refusing a dead entry drops it cleanly.
  assert.deepEqual(moveLandEntry(e, { kind: 'set_aside', why: 'x', at: 2000 }, { ownerAlive: false, inRunning: false }), { action: 'drop', reason: 'alone_owner_gone' });
  assert.deepEqual(moveLandEntry(e, { kind: 'refuse', text: 'bad', at: 'm1' }, { ownerAlive: false, inRunning: false }), { action: 'drop', reason: 'owner_gone' });
});

test('moveLandRun steps through offline retries with backoff and enforces check/round/offline caps', () => {
  const limits = {
    checkMaxMs: CHECK_MAX_MS,
    offlineMaxMs: 100_000,
    offlineRetryDelaysMs: [15_000, 30_000, 60_000],
    maxRounds: 3,
  };
  let s = createInitialLandRun();
  assert.deepEqual(s, { kind: 'ready', round: 1, offlineAttempts: 0 });

  s = moveLandRun(s, { kind: 'start_check', groupSize: 2 }, limits);
  assert.deepEqual(s, { kind: 'checking', round: 1, groupSize: 2, timeoutMs: CHECK_MAX_MS, offlineAttempts: 0 });

  // First offline hit: 15s backoff.
  s = moveLandRun(s, { kind: 'hosts_offline', elapsedActiveMs: 0 }, limits);
  assert.deepEqual(s, { kind: 'waiting_hosts', round: 1, attempt: 1, retryAfterMs: 15_000, elapsedActiveMs: 0 });

  // Retry due -> ready keeping offlineAttempts = 1.
  s = moveLandRun(s, { kind: 'retry_due', elapsedActiveMs: 15_000 }, limits);
  assert.deepEqual(s, { kind: 'ready', round: 1, offlineAttempts: 1 });

  // Second offline hit -> 30s backoff.
  s = moveLandRun(s, { kind: 'start_check', groupSize: 2 }, limits);
  s = moveLandRun(s, { kind: 'hosts_offline', elapsedActiveMs: 20_000 }, limits);
  assert.deepEqual(s, { kind: 'waiting_hosts', round: 1, attempt: 2, retryAfterMs: 30_000, elapsedActiveMs: 20_000 });

  // Third offline hit near cap -> clamped to remaining budget (10s).
  s = moveLandRun(s, { kind: 'retry_due', elapsedActiveMs: 90_000 }, limits);
  s = moveLandRun(s, { kind: 'start_check', groupSize: 2 }, limits);
  s = moveLandRun(s, { kind: 'hosts_offline', elapsedActiveMs: 90_000 }, limits);
  assert.deepEqual(s, { kind: 'waiting_hosts', round: 1, attempt: 3, retryAfterMs: 10_000, elapsedActiveMs: 90_000 });

  // Past offlineMaxMs -> terminal offline_timed_out.
  s = moveLandRun(s, { kind: 'retry_due', elapsedActiveMs: 100_000 }, limits);
  assert.deepEqual(s, { kind: 'failed', reason: 'offline_timed_out' });

  // Round cap stops an unbounded halving or restack-before-check loop.
  let r = createInitialLandRun();
  for (let i = 1; i <= 3; i++) {
    r = moveLandRun(r, { kind: 'start_check', groupSize: 2 }, limits);
    r = moveLandRun(r, { kind: 'check_failed', hasGroup: true, canIsolate: false }, limits);
  }
  assert.deepEqual(r, { kind: 'failed', reason: 'max_rounds' });
  let restack = createInitialLandRun();
  for (let i = 1; i <= 3; i++) restack = moveLandRun(restack, { kind: 'restack_before_check' }, limits);
  assert.deepEqual(restack, { kind: 'failed', reason: 'max_rounds' });

  // Check timeout transitions cleanly to check_timed_out.
  const t = moveLandRun(moveLandRun(createInitialLandRun(), { kind: 'start_check', groupSize: 1 }, DEFAULT_LAND_RUN_LIMITS), { kind: 'check_timed_out' }, DEFAULT_LAND_RUN_LIMITS);
  assert.deepEqual(t, { kind: 'failed', reason: 'check_timed_out' });
  assert.equal(OFFLINE_RETRY_MAX_MS, 15 * 60_000);
});

test('waiting() drops a dead carried entry superseded by a live entry on the same branch and prunes stale .lock files', () => {
  const { main } = makeRepo();
  const common = path.join(main, '.git');
  const base = sh(main, 'git rev-parse main');
  const now = Date.now();

  const old = joinQueue(common, { branch: 'thread/slot7', path: main, base, commit: base });
  fs.writeFileSync(path.join(queueDir(common), `${old.id}.json`), JSON.stringify({ ...old, pid: 2 ** 22 + 12345, inCheckAt: now - 5_000 }));
  const live = joinQueue(common, { branch: 'thread/slot7', path: main, base, commit: base });

  // Add an orphaned .lock file older than STALE_ENTRY_LOCK_MS.
  const orphanLock = path.join(queueDir(common), '100-99999-deadbe.lock');
  fs.writeFileSync(orphanLock, '');
  const past = new Date(now - STALE_ENTRY_LOCK_MS - 60_000);
  fs.utimesSync(orphanLock, past, past);

  const kept = waiting(common, now);
  assert.deepEqual(kept.map((e) => e.id), [live.id]);
  assert.equal(readEntry(common, old.id), undefined, 'dead carried entry superseded by live entry was dropped');
  assert.ok(!fs.existsSync(orphanLock), 'stale orphan .lock file was pruned');
});

test('waitingLine reports when the holder is waiting for check hosts to come back online', () => {
  const { main } = makeRepo();
  const common = path.join(main, '.git');
  const times = path.join(common, 'threadbear-land-times.log');
  const now = Date.now();
  setRunning(common, {
    startedAt: now - 10_000,
    branches: ['thread/holder'],
    pid: process.pid,
    waitingHosts: { attempt: 2, retryAt: now + 25_000 },
  });
  const line = waitingLine(common, times, { waitingSince: now }, now);
  assert.match(line, /waiting for check hosts to come back online \(retry #2, next try in 25s\)/);
  setRunning(common, undefined);
});

test('land retries automatically when check exits CHECK_HOSTS_OFFLINE and lands once hosts return', async () => {
  const { root, main } = makeRepo();
  const a = makeBranch(main, 'a0000000');
  commit(a.path, { 'a.txt': 'a\n' }, 'Add a');
  const before = { ...landLimits };
  Object.assign(landLimits, { offlineMaxMs: 10_000, offlineRetryDelaysMs: [50, 50] });
  try {
    const marker = path.join(root, 'offline-once');
    const cmd = `if [ ! -f '${marker}' ]; then touch '${marker}'; echo "None of cloud,tinker-desk can be reached" >&2; exit ${CHECK_HOSTS_OFFLINE}; fi; true`;
    const cap = capture();
    const code = await land({ ...a, check: cmd }, cap.opts);
    assert.equal(code, 0, cap.err.join('\n'));
    assert.match(cap.out.join('\n'), /waiting \d+s before retrying \(attempt 1\)/);
    assert.ok(fs.existsSync(path.join(main, 'a.txt')));
    const log = fs.readFileSync(path.join(main, '.git', 'threadbear-land-times.log'), 'utf8');
    const [first, wait, retry] = log.trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(first.attempt, 1);
    assert.equal(retry.attempt, 2);
    assert.equal(first.landingId, retry.landingId);
    assert.equal(typeof first.waitedSeconds, 'number');
    assert.equal(retry.waitedSeconds, undefined);
    assert.equal(wait.landingId, first.landingId);
    assert.equal(wait.attempt, first.attempt);
    assert.equal(wait.seconds, undefined);
    assert.ok(wait.offlineWaitMs >= 40);
  } finally {
    Object.assign(landLimits, before);
  }
});

test('land stops cleanly when check hits checkMaxMs timeout', async () => {
  const { main } = makeRepo();
  const a = makeBranch(main, 'a0000000');
  commit(a.path, { 'a.txt': 'a\n' }, 'Add a');
  const before = { ...landLimits };
  Object.assign(landLimits, { checkMaxMs: 250, checkWallMaxMs: 5_000 });
  try {
    const cap = capture();
    const code = await land({ ...a, check: 'sleep 30' }, cap.opts);
    assert.equal(code, 1);
    assert.match(cap.err.join('\n'), /The check timed out/);
    assert.ok(!fs.existsSync(path.join(main, 'a.txt')));
  } finally {
    Object.assign(landLimits, before);
  }
});

test('a dead carried entry that already failed is dropped when its branch commits fixes on top', async () => {
  const { main } = makeRepo();
  const common = path.join(main, '.git');
  const a = makeBranch(main, 'a0000000');
  const b = makeBranch(main, 'b0000000');
  commit(a.path, { 'a.txt': 'a\n' }, 'Add a');
  commit(b.path, { 'b.txt': 'bad\n' }, 'Add b broken');
  const base = sh(main, 'git rev-parse main');
  const brokenCommit = sh(b.path, 'git rev-parse HEAD');

  // Old dead carried entry for b's broken commit, already failed once.
  const old = joinQueue(common, { branch: b.branch, path: b.path, base, commit: brokenCommit, check: 'test ! -f b.txt || grep -q fixed b.txt', checkFrom: '' });
  writeEntry(common, { ...old, pid: 2 ** 22 + 12345, inCheckAt: Date.now() - 1000, carriedFails: 1, limit: 1, limitAt: base });

  // Thread b commits a fix on top of its branch without starting a new tb land yet.
  commit(b.path, { 'b.txt': 'fixed\n' }, 'Fix b');

  // Holder a lands cleanly without stacking b's old broken commit, and drops the stale entry.
  const cap = capture();
  const code = await land({ ...a, check: 'test ! -f b.txt || grep -q fixed b.txt' }, cap.opts);
  assert.equal(code, 0, cap.err.join('\n'));
  assert.ok(fs.existsSync(path.join(main, 'a.txt')));
  assert.ok(!fs.existsSync(path.join(main, 'b.txt')), 'old broken commit of b was not stacked');
  assert.equal(readEntry(common, old.id), undefined, 'stale failed carried entry was dropped');
});

test('a failure on main does not increment carriedFails or evict a carried entry across halved retries', async () => {
  const { main } = makeRepo();
  const common = path.join(main, '.git');
  const a = makeBranch(main, 'a0000000');
  const b = makeBranch(main, 'b0000000');
  const c = makeBranch(main, 'c0000000');
  commit(a.path, { 'a.txt': 'a\n' }, 'Add a');
  commit(b.path, { 'b.txt': 'b\n' }, 'Add b');
  commit(c.path, { 'c.txt': 'c\n' }, 'Add c');
  const base = sh(main, 'git rev-parse main');
  const bCommit = sh(b.path, 'git rev-parse HEAD');
  const cCommit = sh(c.path, 'git rev-parse HEAD');

  // Check fails on main and every branch with --only naming unit tests.
  const failingOnMain =
    'if [ -n "${THREADBEAR_CHECK_ONLY:-}" ]; then echo \'FAIL  unit tests  1s\'; echo \'To run only what failed again: --only "unit tests"\'; echo \'--only ran: "unit tests"\'; exit 1; fi; ' +
    'echo \'FAIL  unit tests  1s\'; echo \'To run only what failed again: --only "unit tests"\'; exit 1';

  // Two companions: b is dead carried at 1 failure, c is also carried at 0
  // failures so round 1 has [a, b, c] (halves to limit 2 -> round 2 has [a, b],
  // skipping repeat findBroken via `looked` while still failing on main).
  const carriedB = joinQueue(common, { branch: b.branch, path: b.path, base, commit: bCommit, check: failingOnMain, checkFrom: '' });
  writeEntry(common, { ...carriedB, pid: 2 ** 22 + 12345, inCheckAt: Date.now() - 2000, carriedFails: 1 });
  const carriedC = joinQueue(common, { branch: c.branch, path: c.path, base, commit: cCommit, check: failingOnMain, checkFrom: '' });
  writeEntry(common, { ...carriedC, pid: 2 ** 22 + 12346, inCheckAt: Date.now() - 1000 });

  const cap = capture();
  const code = await land({ ...a, check: failingOnMain }, cap.opts);
  assert.equal(code, 1);
  const after = readEntry(common, carriedB.id);
  assert.ok(after, 'carried entry must stay queued across halved retries when main itself fails');
  assert.equal(after.carriedFails, 1, 'carriedFails must not increment on a repeat failure on main');
});

test('a timed-out check whose wrapper exits early still kills its reparented background worker', { skip: process.platform === 'win32' }, async () => {
  const { root, main } = makeRepo();
  const a = makeBranch(main, 'a0000000');
  commit(a.path, { 'a.txt': 'a\n' }, 'Add a');
  const pidFile = path.join(root, 'worker.pid');
  const before = { ...landLimits };
  Object.assign(landLimits, { checkMaxMs: 500, checkWallMaxMs: 5_000 });
  try {
    // Wrapper spawns a background worker that inherits stdout and ignores TERM,
    // then the wrapper exits immediately (reparenting the worker).
    const cmd = `sh -c 'trap "" TERM; echo $$ > "${pidFile}"; exec sleep 60' & exit 0`;
    const cap = capture();
    const code = await land({ ...a, check: cmd }, cap.opts);
    assert.equal(code, 1);
    assert.match(cap.err.join('\n'), /The check timed out/);
    const workerPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.ok(Number.isInteger(workerPid) && workerPid > 0);
    // Worker must be dead shortly after SIGKILL fires.
    let alive = true;
    for (let i = 0; i < 60; i++) {
      try {
        process.kill(workerPid, 0);
      } catch {
        alive = false;
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(alive, false, `reparented worker pid ${workerPid} should have been killed`);
  } finally {
    Object.assign(landLimits, before);
  }
});

test('a halved retry does not evict a carried entry already cleared by isolation', async () => {
  const { main } = makeRepo();
  const common = path.join(main, '.git');
  const a = makeBranch(main, 'a0000000');
  const b = makeBranch(main, 'b0000000');
  const c = makeBranch(main, 'c0000000');
  const u = makeBranch(main, 'd0000000');
  const d = makeBranch(main, 'e0000000');
  const e = makeBranch(main, 'f0000000');
  const f = makeBranch(main, '10000000');
  commit(a.path, { 'a.txt': 'a\n' }, 'Add a');
  commit(b.path, { 'b.txt': 'b\n' }, 'Add b');
  commit(c.path, { 'c.txt': 'c\n' }, 'Add c');
  commit(u.path, { 'u.txt': 'u\n' }, 'Add u');
  commit(d.path, { 'd.txt': 'd\n' }, 'Add d');
  commit(e.path, { 'e.txt': 'e\n' }, 'Add e');
  commit(f.path, { 'f.txt': 'f\n' }, 'Add f');
  const base = sh(main, 'git rev-parse main');

  // Pairwise failure: b.txt and c.txt fail "unit tests" only together; every
  // branch passes alone (including u, which is unrelated and already at 1 fail).
  const pairCheck =
    'if [ -n "${THREADBEAR_CHECK_ONLY:-}" ]; then ' +
    'if [ -f b.txt ] && [ -f c.txt ]; then echo \'FAIL  unit tests  1s\'; echo \'To run only what failed again: --only "unit tests"\'; echo \'--only ran: "unit tests"\'; exit 1; fi; ' +
    'echo \'ok    unit tests  1s\'; echo \'--only ran: "unit tests"\'; exit 0; fi; ' +
    'if [ -f b.txt ] && [ -f c.txt ]; then echo \'FAIL  unit tests  1s\'; echo \'To run only what failed again: --only "unit tests"\'; exit 1; fi; exit 0';

  const enqueueDead = (wt: ReturnType<typeof makeBranch>, idx: number, carriedFails = 0) => {
    const commitSha = sh(wt.path, 'git rev-parse HEAD');
    const entry = joinQueue(common, { branch: wt.branch, path: wt.path, base, commit: commitSha, check: pairCheck, checkFrom: '' });
    writeEntry(common, { ...entry, pid: 2 ** 22 + 12000 + idx, at: 1000 + idx, inCheckAt: Date.now() - 5000 + idx * 100, ...(carriedFails ? { carriedFails } : {}) });
    return entry;
  };
  enqueueDead(b, 1);
  enqueueDead(c, 2);
  const carriedU = enqueueDead(u, 3, 1);
  enqueueDead(d, 4);
  enqueueDead(e, 5);
  enqueueDead(f, 6);

  const cap = capture();
  const code = await land({ ...a, check: pairCheck }, cap.opts);
  assert.equal(code, 0, cap.err.join('\n'));
  const afterU = readEntry(common, carriedU.id);
  assert.ok(afterU, 'cleared carried entry u must not be evicted on halved retry');
  assert.equal(afterU.carriedFails, 1, 'carriedFails must not increment on halved retry for an already-cleared part');
});

test('a reparented background worker dies when the landing process gets SIGKILL after wrapper exit', { skip: process.platform === 'win32' }, async () => {
  const { root, main } = makeRepo();
  const a = makeBranch(main, 'a0000000');
  commit(a.path, { 'a.txt': 'a\n' }, 'Add a');
  const pidFile = path.join(root, 'worker.pid');
  const wrapperPidFile = path.join(root, 'wrapper.pid');
  const runnerScript = path.join(root, 'run-land.ts');
  const worktreesMod = path.resolve(import.meta.dirname, '../../src/worktrees.ts');
  const checkCmd = `echo $$ > "${wrapperPidFile}"; sh -c 'trap "" TERM; echo $$ > "${pidFile}"; exec sleep 60' & exit 0`;
  fs.writeFileSync(
    runnerScript,
    [
      `import { land, landLimits } from ${JSON.stringify(worktreesMod)};`,
      'landLimits.checkMaxMs = 60_000;',
      'landLimits.checkWallMaxMs = 60_000;',
      `await land({ ...(${JSON.stringify(a)}), check: ${JSON.stringify(checkCmd)} }, { out: () => {}, err: () => {} });`,
    ].join('\n'),
  );
  const child = spawn(process.execPath, [runnerScript], { stdio: 'ignore' });
  let childExited = false;
  child.once('exit', () => { childExited = true; });
  let workerPid = 0;
  try {
    let wrapperPid = 0;
    // Wait for the landing process to reach its check, not a fixed few seconds: on a
    // loaded check host starting node and the land's git steps alone can take over 15 s.
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline && !childExited) {
      if (fs.existsSync(pidFile) && fs.existsSync(wrapperPidFile)) {
        const w = Number(fs.readFileSync(pidFile, 'utf8').trim());
        const wp = Number(fs.readFileSync(wrapperPidFile, 'utf8').trim());
        if (w > 0 && wp > 0) {
          workerPid = w;
          wrapperPid = wp;
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(workerPid > 0 && wrapperPid > 0, `worker and wrapper should have recorded their pids (landing process ${childExited ? 'exited first' : 'still running after 120 s'})`);

    // Wait until the wrapper process itself has exited before killing the landing process.
    let wrapperAlive = true;
    for (let i = 0; i < 400; i++) {
      try {
        process.kill(wrapperPid, 0);
      } catch {
        wrapperAlive = false;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(wrapperAlive, false, 'wrapper should have exited before landing SIGKILL');

    child.kill('SIGKILL');
    if (!childExited) await new Promise<void>((resolve) => child.once('exit', () => resolve()));

    let alive = true;
    for (let i = 0; i < 200; i++) {
      try {
        process.kill(workerPid, 0);
      } catch {
        alive = false;
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(alive, false, `background worker pid ${workerPid} should have been killed after landing SIGKILL`);
  } finally {
    try { child.kill('SIGKILL'); } catch {}
    if (workerPid > 0) {
      try { process.kill(workerPid, 'SIGKILL'); } catch {}
    }
  }
});

test('a setsid helper holding stderr open keeps the guard PGID reserved until timeout SIGKILL', { skip: process.platform === 'win32' }, async () => {
  const { root, main } = makeRepo();
  const a = makeBranch(main, 'a0000000');
  commit(a.path, { 'a.txt': 'a\n' }, 'Add a');
  const pgidFile = path.join(root, 'guard.pgid');
  const wrapperPidFile = path.join(root, 'wrapper.pid');
  const termFile = path.join(root, 'term.seen');
  const helperPidFile = path.join(root, 'helper.pid');
  const helperScript = path.join(root, 'spawn-setsid.mjs');
  // The check runs at background priority, so on a loaded Mac starting the
  // node helper can take seconds: a 1 s limit killed the wrapper before it
  // ever spawned the helper (bruce, 21 Dec). The limit leaves room for that,
  // and the helper outlives the SIGKILL at limit + 5 s.
  const limitMs = 5_000;
  const helperMs = limitMs + 6_000;
  fs.writeFileSync(
    helperScript,
    [
      'import { spawn } from "node:child_process";',
      'import fs from "node:fs";',
      `const h = spawn(process.execPath, ["-e", "setTimeout(() => {}, ${helperMs})"], { detached: true, stdio: ["ignore", "ignore", 2] });`,
      `fs.writeFileSync(${JSON.stringify(helperPidFile)}, String(h.pid));`,
      'h.unref();',
    ].join('\n'),
  );
  const before = { ...landLimits };
  Object.assign(landLimits, { checkMaxMs: limitMs, checkWallMaxMs: 30_000 });
  let helperPid = 0;
  try {
    const cmd =
      `ps -o pgid= -p $$ | tr -d " " > "${pgidFile}"; ` +
      `echo $$ > "${wrapperPidFile}"; ` +
      `sh -c 'trap "echo term > \"${termFile}\"; exit 0" TERM; sleep 60 & wait' >/dev/null 2>&1 & ` +
      `"${process.execPath}" "${helperScript}"; exit 0`;
    const cap = capture();
    const landPromise = land({ ...a, check: cmd }, cap.opts);

    let guardPgid = 0;
    let wrapperPid = 0;
    for (let i = 0; i < 600; i++) {
      if (fs.existsSync(pgidFile) && fs.existsSync(wrapperPidFile) && fs.existsSync(helperPidFile)) {
        const g = Number(fs.readFileSync(pgidFile, 'utf8').trim());
        const wp = Number(fs.readFileSync(wrapperPidFile, 'utf8').trim());
        const h = Number(fs.readFileSync(helperPidFile, 'utf8').trim());
        if (g > 0 && wp > 0 && h > 0) {
          guardPgid = g;
          wrapperPid = wp;
          helperPid = h;
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(guardPgid > 0 && wrapperPid > 0, 'guard PGID and wrapper PID should be recorded');

    // Wait for wrapper to exit, then verify guard is still alive reserving PGID.
    let wrapperAlive = true;
    for (let i = 0; i < 400; i++) {
      try {
        process.kill(wrapperPid, 0);
      } catch {
        wrapperAlive = false;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(wrapperAlive, false, 'wrapper should have exited');
    assert.doesNotThrow(() => process.kill(guardPgid, 0), 'guard must stay alive after wrapper exits while stderr is open');

    // Wait until timeout SIGTERM actually reaches the process group, then verify
    // the guard is still alive (reserving PGID until SIGKILL fires at +5s).
    let termSeen = false;
    for (let i = 0; i < 600; i++) {
      if (fs.existsSync(termFile)) {
        termSeen = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(termSeen, true, 'timeout SIGTERM should have reached the check process group');
    assert.doesNotThrow(() => process.kill(guardPgid, 0), 'guard must stay alive after timeout SIGTERM until SIGKILL');

    const code = await landPromise;
    assert.equal(code, 1);
    assert.match(cap.err.join('\n'), /The check timed out/);

    let guardAlive = true;
    try { process.kill(guardPgid, 0); } catch { guardAlive = false; }
    assert.equal(guardAlive, false, 'guard should be gone once timeout SIGKILL fires');
  } finally {
    Object.assign(landLimits, before);
    if (helperPid > 0) {
      try { process.kill(helperPid, 'SIGKILL'); } catch {}
    }
  }
});

// The first land reaches its check after a rebase and a few git calls, which take
// well over 10 s on a slow, busy runner building a release: wait for it to get
// there or give up, rather than for a fixed count of polls.
async function waitForHolder(readyFile: string, first: Promise<number>, cap: ReturnType<typeof capture>): Promise<void> {
  let ended: number | undefined;
  void first.then((code) => { ended = code; }, () => { ended = -1; });
  const deadline = Date.now() + 60_000;
  while (!fs.existsSync(readyFile) && ended === undefined && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
  if (!fs.existsSync(readyFile)) {
    assert.fail(`first land never reached its check (ended: ${ended}):\n${cap.out.join('\n')}\n${cap.err.join('\n')}`);
  }
}

test('a second land waiting on the same worktree lock times out cleanly instead of hanging forever', async () => {
  const { main } = makeRepo();
  const a = makeBranch(main, 'a0000000');
  commit(a.path, { 'a.txt': 'a\n' }, 'Add a');
  const readyFile = path.join(path.dirname(main), 'holder-ready');
  const gateFile = path.join(path.dirname(main), 'holder-gate');
  const firstCheck =
    `"${process.execPath}" -e ` +
    JSON.stringify(
      `const fs = require('fs'); fs.writeFileSync(${JSON.stringify(readyFile)}, '1'); ` +
      `const end = Date.now() + 30000; const t = setInterval(() => { if (fs.existsSync(${JSON.stringify(gateFile)}) || Date.now() >= end) { clearInterval(t); process.exit(0); } }, 50);`,
    );
  const before = { ...landLimits };
  Object.assign(landLimits, { waitMaxMs: 350, waitWallMaxMs: 15_000, checkMaxMs: 35_000, checkWallMaxMs: 35_000 });
  const cap1 = capture();
  const cap2 = capture();
  try {
    const firstPromise = land({ ...a, check: firstCheck }, cap1.opts);
    await waitForHolder(readyFile, firstPromise, cap1);
    assert.equal(fs.existsSync(readyFile), true, 'first land should be holding the worktree lock inside its check');

    const startedAt = Date.now();
    const secondCode = await land({ ...a, check: 'true' }, cap2.opts);
    const elapsedMs = Date.now() - startedAt;

    assert.equal(secondCode, 1);
    assert.ok(elapsedMs < 10_000, `second land should time out quickly, took ${elapsedMs}ms`);
    assert.match(cap2.out.join('\n'), /Another tb land is running in this worktree/);
    assert.match(cap2.err.join('\n'), /Timed out waiting for another tb land in this worktree/);

    // First land still holds its worktree lock cleanly and finishes once released.
    fs.writeFileSync(gateFile, 'go');
    const firstCode = await firstPromise;
    assert.equal(firstCode, 0);
  } finally {
    fs.writeFileSync(gateFile, 'go');
    Object.assign(landLimits, before);
  }
});

test('worktree lock wait respects waitWallMaxMs ceiling when active waitMaxMs is disabled', async () => {
  const { main } = makeRepo();
  const a = makeBranch(main, 'a0000000');
  commit(a.path, { 'a.txt': 'a\n' }, 'Add a');
  const readyFile = path.join(path.dirname(main), 'holder-ready-wall');
  const gateFile = path.join(path.dirname(main), 'holder-gate-wall');
  const firstCheck =
    `"${process.execPath}" -e ` +
    JSON.stringify(
      `const fs = require('fs'); fs.writeFileSync(${JSON.stringify(readyFile)}, '1'); ` +
      `const end = Date.now() + 30000; const t = setInterval(() => { if (fs.existsSync(${JSON.stringify(gateFile)}) || Date.now() >= end) { clearInterval(t); process.exit(0); } }, 50);`,
    );
  const before = { ...landLimits };
  Object.assign(landLimits, { waitMaxMs: 0, waitWallMaxMs: 350, checkMaxMs: 35_000, checkWallMaxMs: 35_000 });
  const cap1 = capture();
  const cap2 = capture();
  try {
    const firstPromise = land({ ...a, check: firstCheck }, cap1.opts);
    await waitForHolder(readyFile, firstPromise, cap1);
    assert.equal(fs.existsSync(readyFile), true, 'first land should be holding the worktree lock');

    const secondCode = await land({ ...a, check: 'true' }, cap2.opts);
    assert.equal(secondCode, 1);
    assert.match(cap2.err.join('\n'), /Timed out waiting for another tb land in this worktree.*wall time/);

    fs.writeFileSync(gateFile, 'go');
    assert.equal(await firstPromise, 0);
  } finally {
    fs.writeFileSync(gateFile, 'go');
    Object.assign(landLimits, before);
  }
});
