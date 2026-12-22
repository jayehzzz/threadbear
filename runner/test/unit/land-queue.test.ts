// tb land's queue (docs/thread-worktrees.md, "Landing together"): on 12 Nov
// a dozen landings each waited for a check of their own, 40 minutes and
// more. Now everyone waiting goes into the next check together.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { checkHostSet, land, landLimits, type LandTarget } from '../../src/worktrees.ts';
import { CARRY_MS, joinQueue, leaveQueue, queueDir, readEntry, readRunning, setRunning, waiting, waitingLine, writeEntry, type QueueEntry } from '../../src/land-queue.ts';
import { PATCH, capture, commit, holdUntil, makeBranch, makeRepo, sh, startTb, until, write } from '../helpers/worktrees-harness.ts';

// A check that writes down which of the files it saw, and holds the first
// landing (a.txt alone) until the test lets it go, so the rest queue up.
function slowCheck(root: string, failIf = 'never-there.txt'): string {
  return `ls *.txt | tr '\\n' ' ' >> '${root}/checks'; echo >> '${root}/checks'; ` +
    `if test -f a.txt && ! test -f b.txt; then touch '${root}/checking'; ${holdUntil(`${root}/release`)}; fi; ` +
    `! test -f ${failIf}`;
}

function branches(main: string, names: string[]): LandTarget[] {
  return names.map((n) => {
    const t = makeBranch(main, `${n}0000000`);
    commit(t.path, { [`${n}.txt`]: `${n}\n` }, `Add ${n}`);
    return t;
  });
}

async function queuedBehindA(root: string, main: string, others: LandTarget[], a: LandTarget, check: string) {
  const first = land({ ...a, check }, capture().opts);
  await until(() => fs.existsSync(path.join(root, 'checking')), "a's check");
  const common = path.join(main, '.git');
  const running = readRunning(common);
  const holderEntries = waiting(common).filter((e) => e.branch === a.branch).map((e) => e.id);
  const caps = others.map(() => capture());
  const rest = others.map((t, i) => land({ ...t, check }, caps[i].opts));
  try {
    assert.equal(running?.pid, process.pid);
    assert.deepEqual(running?.entries, holderEntries);
    await until(() => caps.every((c) => c.out.some((l) => l.startsWith('Waiting for another landing'))), 'the others waiting');
  } finally {
    write(root, { release: '' });
  }
  return { first: await first, codes: await Promise.all(rest), caps };
}

test('Threadbear checks for unused exports before joining the queue and still checks the combined tree', async () => {
  const { root, main } = makeRepo();
  commit(main, {
    'scripts/unused-exports-allow.txt': '',
    'scripts/unused-exports.mjs': "export * from '../runner/src/unused-exports.mjs'; throw Error('use the shipped scanner');",
    'runner/src/unused-exports.mjs': fs.readFileSync(path.resolve(import.meta.dirname, '../../src/unused-exports.mjs'), 'utf8'),
    'runner/src/helper.ts': 'export const helper = 1;',
    'runner/bin/tb': "#!/usr/bin/env node\nimport { helper } from '../src/helper.ts'; console.log(helper);",
    'check.sh': `#!/bin/sh
echo checked >> '${root}/checks'
`,
  }, 'Install the quick check');
  sh(main, 'git update-index --chmod=+x check.sh && git commit -qm executable');
  const t = makeBranch(main);
  const opts = capture();
  const queued = () => land(t, { ...opts.opts, readCheck: async () => './check.sh --quick' });
  commit(t.path, { 'runner/bin/tb': '#!/usr/bin/env node\nconsole.log(1);' }, 'Remove the last import');
  // The local checkout can have ignored files that the remote check never sees.
  fs.appendFileSync(path.join(main, '.git', 'info', 'exclude'), '\nrunner/src/local.ts\n');
  write(t.path, { 'runner/src/local.ts': "import { helper } from './helper.ts';" });
  assert.equal(await queued(), 1);
  assert.match(opts.err.join('\n'), /runner\/src\/helper.ts:1 +helper/);
  assert.equal(fs.existsSync(path.join(main, '.git', 'threadbear-land.lock')), false);
  assert.equal(fs.existsSync(path.join(main, '.git', 'threadbear-land-queue')), false);
  assert.equal(fs.existsSync(path.join(root, 'checks')), false);
  const common = path.join(main, '.git');
  const old = joinQueue(common, { branch: t.branch, path: t.path, base: sh(main, 'git rev-parse main'), commit: sh(t.path, 'git rev-parse HEAD') });
  writeEntry(common, { ...old, pid: 2 ** 22 + 12345, inCheckAt: Date.now() });
  setRunning(common, { branches: [t.branch], startedAt: Date.now(), entries: [old.id] });
  try {
    assert.equal(await queued(), 1);
  } finally {
    setRunning(common, undefined);
  }
  assert.equal(readEntry(common, old.id), undefined, 'a stopped tb cannot keep submitting the rejected change');
  write(t.path, { 'runner/src/local.ts': 'broken syntax !' });
  commit(t.path, { 'runner/src/helper.ts': '' }, 'Remove the unused helper');
  assert.equal(await queued(), 0, opts.err.join('\n'));
  assert.equal(fs.readFileSync(path.join(root, 'checks'), 'utf8').trim(), 'checked');
});

test('everyone waiting lands in one check, each branch moved to what landed', async () => {
  const { root, main } = makeRepo();
  const [a, b, c, d] = branches(main, ['a', 'b', 'c', 'd']);
  const check = slowCheck(root);
  const { first, codes, caps } = await queuedBehindA(root, main, [b, c, d], a, check);
  assert.equal(first, 0);
  assert.deepEqual(codes, [0, 0, 0], caps.map((c) => c.err.join('\n')).join('\n'));
  // a's check, then one for the other three.
  assert.deepEqual(fs.readFileSync(path.join(root, 'checks'), 'utf8').trim().split('\n').map((l) => l.trim()), ['a.txt', 'a.txt b.txt c.txt d.txt']);
  for (const n of ['a', 'b', 'c', 'd']) assert.ok(fs.existsSync(path.join(main, `${n}.txt`)));
  assert.equal(sh(main, 'git log --format=%s main | head -4 | sort | tr "\\n" " "'), 'Add a Add b Add c Add d');
  // Each branch is now on main, so its next tb land lands only what's new.
  for (const t of [b, c, d]) {
    assert.equal(sh(t.path, `git log --oneline main..${t.branch}`), '');
    assert.equal(sh(t.path, 'git rev-parse --abbrev-ref HEAD'), t.branch);
    assert.equal(sh(t.path, 'git status --porcelain'), '');
  }
  const all = caps.map((c) => c.out.join('\n'));
  assert.equal(all.filter((o) => /In the same check, and landed with it: /.test(o)).length, 1, all.join('\n---\n'));
  assert.equal(all.filter((o) => /, in one check with /.test(o)).length, 2, all.join('\n---\n'));
  // Each says what was its own.
  for (const [i, n] of ['b', 'c', 'd'].entries()) assert.match(all[i], new RegExp(`Add ${n}`));
  assert.ok(all.some((o) => /the check for thread\/a0000000 has been running/.test(o)), all.join('\n---\n'));
  assert.deepEqual(waiting(path.join(main, '.git')), [], 'nobody left in the line');
});

test('checkHostSet picks hosts as check.sh does', () => {
  assert.equal(checkHostSet({}, {}), false);
  assert.equal(checkHostSet({}, { checkHost: 'cloud' }), true);
  assert.equal(checkHostSet({}, { checkHosts: ['cloud', 'tinker-desk'] }), true);
  // The list wins over the single one, as in check.sh.
  assert.equal(checkHostSet({}, { checkHosts: [], checkHost: 'cloud' }), false);
  assert.equal(checkHostSet({}, { checkHost: '-oProxyCommand=x' }), false);
  // Set in the environment, it wins, and set empty means none.
  assert.equal(checkHostSet({ THREADBEAR_CHECK_HOST: '' }, { checkHost: 'cloud' }), false);
  assert.equal(checkHostSet({ THREADBEAR_CHECK_HOST: 'cloud' }, {}), true);
  // A split check's pair, as check-remote.sh takes it.
  assert.equal(checkHostSet({ THREADBEAR_CHECK_HOST: 'cloud+tinker-desk' }, {}), true);
  // runner.json's entries are plain names, as check.sh reads them.
  assert.equal(checkHostSet({}, { checkHosts: ['cloud+tinker-desk'] }), false);
  assert.equal(checkHostSet({}, { checkHost: 'cloud,tinker-desk' }), false);
  assert.equal(checkHostSet({ THREADBEAR_CHECK_HOST: 'cloud+' }, {}), false);
  assert.equal(checkHostSet({ THREADBEAR_CHECK_HOST: 'a+b+c' }, {}), false);
  assert.equal(checkHostSet({ THREADBEAR_CHECK_HOST: 'cloud,tinker-desk' }, {}), true);
});

// A fork with no check host (the fork-aware council, 20 Dec 2026): a failed
// group is narrowed on a check host, so with none each landing is checked
// by itself, here, one after another.
test('with no check host, each waiting landing is checked by itself', async () => {
  const { root, main } = makeRepo();
  const [a, b, c] = branches(main, ['a', 'b', 'c']);
  const check = slowCheck(root);
  const capA = capture();
  const first = land({ ...a, check }, { ...capA.opts, checkHere: true });
  await until(() => fs.existsSync(path.join(root, 'checking')), "a's check");
  const caps = [b, c].map(() => capture());
  const rest = [b, c].map((t, i) => land({ ...t, check }, { ...caps[i].opts, checkHere: true }));
  try {
    await until(() => caps.every((cap) => cap.out.some((l) => l.startsWith('Waiting for another landing'))), 'the others waiting');
  } finally {
    write(root, { release: '' });
  }
  assert.equal(await first, 0, capA.err.join('\n'));
  assert.deepEqual(await Promise.all(rest), [0, 0], caps.map((cap) => cap.err.join('\n')).join('\n'));
  const checks = fs.readFileSync(path.join(root, 'checks'), 'utf8').trim().split('\n').map((l) => l.trim());
  assert.equal(checks.length, 3, checks.join('\n'));
  assert.equal(checks[0], 'a.txt');
  const all = [capA, ...caps].map((cap) => cap.out.join('\n'));
  for (const o of all) {
    assert.match(o, /No check host is set, so this landing is checked by itself, on this machine\./);
    assert.doesNotMatch(o, /in one check with|In the same check/);
  }
  for (const n of ['a', 'b', 'c']) assert.ok(fs.existsSync(path.join(main, `${n}.txt`)));
  assert.deepEqual(waiting(path.join(main, '.git')), [], 'nobody left in the line');
});

// One with no check host waiting beside one with hosts (Codex's and
// Gemini's reviews, 21 Dec 2026): whichever holds the lock next, the
// no-host one is never put in a group, whose check would go to a host.
test("a landing with no check host isn't put in another landing's group", async () => {
  const { root, main } = makeRepo();
  const [a, b, c] = branches(main, ['a', 'b', 'c']);
  const check = slowCheck(root);
  const first = land({ ...a, check }, capture().opts);
  await until(() => fs.existsSync(path.join(root, 'checking')), "a's check");
  const caps = [b, c].map(() => capture());
  // c, with hosts, first in the line, so it holds the lock next.
  const cLands = land({ ...c, check }, caps[1].opts);
  await until(() => caps[1].out.some((l) => l.startsWith('Waiting for another landing')), 'c waiting');
  const rest = [land({ ...b, check }, { ...caps[0].opts, checkHere: true }), cLands];
  try {
    await until(() => caps.every((cap) => cap.out.some((l) => l.startsWith('Waiting for another landing'))), 'the others waiting');
    assert.ok(waiting(path.join(main, '.git')).some((e) => e.branch === b.branch && e.here), 'its entry says so');
  } finally {
    write(root, { release: '' });
  }
  assert.equal(await first, 0);
  assert.deepEqual(await Promise.all(rest), [0, 0], caps.map((cap) => cap.err.join('\n')).join('\n'));
  const checks = fs.readFileSync(path.join(root, 'checks'), 'utf8').trim().split('\n');
  assert.equal(checks.length, 3, checks.join('\n'));
  for (const o of caps.map((cap) => cap.out.join('\n'))) assert.doesNotMatch(o, /in one check with|In the same check/);
});

test('a real group check records every entry id and identifies each member as being checked', async () => {
  const { root, main } = makeRepo();
  const [a, b, c] = branches(main, ['a', 'b', 'c']);
  const common = path.join(main, '.git');
  const check = `${slowCheck(root)}; if test -f b.txt; then touch '${root}/group-checking'; ` +
    `${holdUntil(`${root}/group-release`)}; fi`;
  const first = land({ ...a, check }, capture().opts);
  const caps = [capture(), capture()];
  const rest: Promise<number>[] = [];
  let codes: number[] = [];
  try {
    await until(() => fs.existsSync(path.join(root, 'checking')), "a's check");
    rest.push(...[b, c].map((t, i) => land({ ...t, check }, caps[i].opts)));
    await until(() => caps.every((cap) => cap.out.some((line) => line.startsWith('Waiting for another landing'))), 'both queued');
    write(root, { release: '' });
    await until(() => fs.existsSync(path.join(root, 'group-checking')), 'the real group check');
    const running = readRunning(common);
    const entries = waiting(common).filter((entry) => [b.branch, c.branch].includes(entry.branch));
    assert.deepEqual(running?.branches.slice().sort(), [b.branch, c.branch].sort());
    assert.equal(running?.pid, process.pid);
    assert.equal(entries.length, 2);
    assert.deepEqual(running?.entries?.slice().sort(), entries.map((entry) => entry.id).sort());
    for (const entry of entries) {
      assert.match(waitingLine(common, path.join(common, 'no-times'), entry), /this landing is being checked with 1 other landing/);
    }
  } finally {
    write(root, { release: '', 'group-release': '' });
    codes = await Promise.all([first, ...rest]);
  }
  assert.deepEqual(codes, [0, 0, 0], caps.map((cap) => cap.err.join('\n')).join('\n'));
});

// On 18 Nov a holder's tb waited 1 h 55 min, took the lock and started the
// check for a group of nine, and a few minutes in the agent's two-hour tool
// limit killed it: the check was lost for all nine. The landing now runs in a
// process of its own (land-detach.ts), so killing the tb that was run, and its
// whole process group, leaves the group's check to finish and land them all.
test("a holder's tb killed during its group check still lands the whole group", async () => {
  const { root, main } = makeRepo(PATCH(`{ check: "./check.sh" }`));
  commit(main, { 'check.sh': `#!/bin/sh
ls *.txt | tr '\\n' ' ' >> '${root}/checks'; echo >> '${root}/checks'
if test -f b.txt; then touch '${root}/group-checking'; ${holdUntil(`${root}/group-release`)}; fi
` }, 'Add check');
  sh(main, 'chmod +x check.sh && git add check.sh && git commit -qm executable');
  const [b, c, d] = branches(main, ['b', 'c', 'd']);
  const common = path.join(main, '.git');
  const base = sh(main, 'git rev-parse main');
  // c and d already waiting in the line, each with its tb's lock on its entry.
  const entries = [c, d].map((t) => joinQueue(common, { branch: t.branch, path: t.path, base, commit: sh(t.path, 'git rev-parse HEAD'), check: './check.sh', checkFrom: '' }));
  const holders = entries.map((e, i) => {
    const lock = path.join(queueDir(common), `${e.id}.lock`);
    const hold = `touch '${root}/held-${i}'; ${holdUntil(`${root}/drop`)}`;
    const p = spawn('/bin/sh', ['-c', process.platform === 'darwin' ? `/usr/bin/lockf -k '${lock}' /bin/sh -c "${hold}"` : `flock -x '${lock}' /bin/sh -c "${hold}"`], { stdio: 'ignore' });
    p.on('error', () => {});
    return p;
  });
  // A check host named, as only then are landings checked together (this
  // check.sh never goes to it).
  const env = { THREADBEAR_HOME: path.join(root, 'no-runner'), THREADBEAR_THREAD_ID: undefined, THREADBEAR_CHECK_HOST: 'group-host' };
  try {
    await until(() => [0, 1].every((i) => fs.existsSync(path.join(root, `held-${i}`))), 'the others waiting');
    const tb = startTb(['land'], b.path, env);
    try {
      await until(() => fs.existsSync(path.join(root, 'group-checking')), 'the group check');
      const running = readRunning(common);
      assert.deepEqual(running?.branches, [b.branch, c.branch, d.branch]);
      assert.notEqual(running?.pid, tb.child.pid, 'the check runs in a process of its own');
      // As a tool's time limit does: a signal, then everything in its group.
      tb.child.kill('SIGTERM');
      const { code, out } = await tb.done;
      assert.equal(code, 143, out);
      assert.match(out, /stopped \(SIGTERM\) during its check, which carries on in a process of its own \(pid \d+\) and lands what passes/);
      try { process.kill(-tb.child.pid!, 'SIGKILL'); } catch { /* gone */ }
      assert.equal(readRunning(common)?.pid, running?.pid, 'still checking');
    } finally {
      write(root, { 'group-release': '' });
    }
    await until(() => ['b', 'c', 'd'].every((n) => fs.existsSync(path.join(main, `${n}.txt`))) && entries.every((e) => readEntry(common, e.id)?.result), 'the group landed');
    for (const e of entries) assert.deepEqual(readEntry(common, e.id)?.result?.together, [b.branch, ...[c, d].map((t) => t.branch).filter((x) => x !== e.branch)]);
    assert.deepEqual(fs.readFileSync(path.join(root, 'checks'), 'utf8').trim().split('\n').map((l) => l.trim()), ['b.txt c.txt d.txt'], 'one check');
    // Its next tb land waits for it to finish, then has nothing to land.
    const again = capture();
    assert.equal(await land(b, again.opts), 0, again.err.join('\n'));
    assert.equal(sh(b.path, `git log --oneline main..${b.branch}`), '');
  } finally {
    write(root, { 'group-release': '', drop: '' });
    await Promise.all(holders.map((p) => new Promise((r) => (p.exitCode !== null ? r(null) : p.once('close', r)))));
  }
});

// Someone else holds the landing lock until `drop` is written.
async function lockHeld(root: string, common: string) {
  const lock = path.join(common, 'threadbear-land.lock');
  const hold = `touch '${root}/lock-held'; ${holdUntil(`${root}/lock-drop`)}`;
  const p = spawn('/bin/sh', ['-c', process.platform === 'darwin' ? `/usr/bin/lockf -k '${lock}' /bin/sh -c "${hold}"` : `flock -x '${lock}' /bin/sh -c "${hold}"`], { stdio: 'ignore' });
  p.on('error', () => {});
  await until(() => fs.existsSync(path.join(root, 'lock-held')), 'the lock held');
  return async () => {
    write(root, { 'lock-drop': '' });
    if (p.exitCode === null) await new Promise((r) => p.once('close', r));
  };
}

// Landed with its group while it waits for the lock (another landing holds
// it, for a check of its own): it stops waiting and says so, rather than
// queue for the lock with nothing left to do (24 Nov: about an hour).
test('a landing its group has landed stops waiting for the lock', async () => {
  const { root, main } = makeRepo(PATCH(`{ check: "true" }`));
  const [b] = branches(main, ['b']);
  const common = path.join(main, '.git');
  const goneMs = landLimits.goneMs;
  landLimits.goneMs = 50;
  const drop = await lockHeld(root, common);
  try {
    const cap = capture();
    const landing = land(b, cap.opts);
    await until(() => cap.out.some((l) => l.startsWith('Waiting for another landing')), 'b waiting');
    const [e] = waiting(common);
    // As the holder of a group check with b in it does once main has moved:
    // b rebased on the holder's own commit.
    commit(main, { 'h.txt': 'h\n' }, 'Add h');
    sh(main, `git cherry-pick ${b.branch} >/dev/null`);
    const tip = sh(main, 'git rev-parse HEAD');
    writeEntry(common, { ...e, result: { landed: tip, commits: `${tip.slice(0, 9)} Add b`, together: ['thread/h0000000'] } });
    assert.equal(await landing, 0, cap.err.join('\n'));
    assert.equal(sh(b.path, 'git rev-parse HEAD'), tip, 'its branch moved to b as it landed');
    assert.equal(sh(b.path, 'git rev-parse --abbrev-ref HEAD'), b.branch);
    assert.match(cap.out.join('\n'), /Landed on main in .*, in one check with thread\/h0000000:/);
    assert.deepEqual(waiting(common), [], 'out of the line');
    assert.ok(!fs.existsSync(path.join(root, 'lock-drop')), 'with the lock still held by the other');
  } finally {
    landLimits.goneMs = goneMs;
    await drop();
  }
});

// Stopped before its check starts, a landing still leaves the line: it may
// have been stopped on purpose, and nobody would hear how it went. The tb
// that was run passes the signal on to the landing's own process, or, killed
// outright, the landing notices its tb has gone.
for (const signal of ['SIGTERM', 'SIGKILL'] as const) test(`a tb land ${signal === 'SIGTERM' ? 'stopped' : 'killed outright'} while it waits takes its landing out of the line`, async () => {
  const { root, main } = makeRepo(PATCH(`{ check: "true" }`));
  const [b] = branches(main, ['b']);
  const common = path.join(main, '.git');
  const drop = await lockHeld(root, common);
  try {
    const tb = startTb(['land'], b.path, { THREADBEAR_HOME: path.join(root, 'no-runner'), THREADBEAR_THREAD_ID: undefined });
    await until(() => tb.output().includes('Waiting for another landing'), 'tb waiting');
    assert.equal(waiting(common).length, 1);
    tb.child.kill(signal);
    const { code, out } = await tb.done;
    if (signal === 'SIGTERM') {
      assert.equal(code, 143, out);
      assert.match(out, /stopped \(SIGTERM\) while it waited in the landing queue: thread\/b0000000 is out of the line and nothing of it landed/);
    }
    await until(() => waiting(common).length === 0, 'out of the line');
  } finally {
    await drop();
  }
  // Nothing landed later either.
  await new Promise((r) => setTimeout(r, 1500));
  assert.ok(!fs.existsSync(path.join(main, 'b.txt')));
});

// Its tb gone in the second before the landing's process looked again, just
// as the lock came: it stops there rather than check and land (Codex's review).
test('a landing whose tb has gone by the time it gets the lock stops before its check', async () => {
  const { root, main } = makeRepo();
  const [b] = branches(main, ['b']);
  const before = sh(main, 'git rev-parse main');
  const c = capture();
  assert.equal(await land({ ...b, check: `touch '${root}/checked'` }, { ...c.opts, onLocked: () => false }), 129);
  assert.match(c.err.join('\n'), /stopped just as it got the landing lock, before its check: thread\/b0000000 is out of the line/);
  assert.ok(!fs.existsSync(path.join(root, 'checked')));
  assert.equal(sh(main, 'git rev-parse main'), before);
  assert.deepEqual(waiting(path.join(main, '.git')), []);
  // And the lock is free again.
  assert.equal(await land({ ...b, check: 'true' }, capture().opts), 0);
});

test('a landing that has waited long says a tool time limit may stop it', async () => {
  const { root, main } = makeRepo();
  const [b] = branches(main, ['b']);
  const drop = await lockHeld(root, path.join(main, '.git'));
  const before = { ...landLimits };
  Object.assign(landLimits, { longWaitMs: 0, progressMs: 50 });
  const c = capture();
  try {
    const landing = land({ ...b, check: 'true' }, c.opts);
    await until(() => c.out.some((l) => l.startsWith('Still waiting to land')), 'a second line');
    await drop();
    assert.equal(await landing, 0);
  } finally {
    Object.assign(landLimits, before);
    await drop();
  }
  assert.match(c.out.find((l) => l.startsWith('Still waiting'))!, /It has waited 0 min: if what ran tb land stops it before it gets the lock \(an agent's tool time limit\), it leaves the line/);
});

test('a group check that fails is narrowed down, and only the one that broke it is refused', async () => {
  const { root, main } = makeRepo();
  const [a, b, c, d] = branches(main, ['a', 'b', 'c', 'd']);
  commit(c.path, { 'bad.txt': 'bad\n' }, 'Break it');
  const check = `${slowCheck(root)}; if test -f bad.txt; then ` +
    `{ for i in $(seq 1 80); do echo "passing output $i"; done; ` +
    `printf '%12000s\\n' '' | tr ' ' x; ` +
    `echo 'FAIL desktop core tests /retained/group/desktop-core-tests.log'; ` +
    `echo 'open_gate_source: hostname URI format failed'; } >&2; exit 3; fi`;
  const { first, codes, caps } = await queuedBehindA(root, main, [b, c, d], a, check);
  assert.equal(first, 0);
  assert.deepEqual(codes, [0, 1, 0], caps.map((x) => x.out.concat(x.err).join('\n')).join('\n---\n'));
  assert.match(caps[1].err.join('\n'), /^The check failed \(exit 3\), so main wasn't touched/);
  assert.ok(!fs.existsSync(path.join(main, 'bad.txt')));
  for (const n of ['a', 'b', 'd']) assert.ok(fs.existsSync(path.join(main, `${n}.txt`)));
  assert.ok(caps.some((x) => x.out.some((l) => /Checking them in smaller groups/.test(l))));
  // The group holder reports what failed before starting a smaller check,
  // while each landing still gets its own eventual result.
  assert.ok(caps.some((cap) => cap.out.some((line) => line.startsWith('The check failed with'))), 'the holder prints the grouped failure diagnostic');
  for (const cap of caps) {
    for (const [i, line] of cap.out.entries()) {
      if (!line.startsWith('The check failed with')) continue;
      const retry = cap.out.findIndex((l, j) => j > i && l.startsWith('Running the check'));
      assert.ok(retry > i, 'the holder retries after reporting the grouped failure');
      const beforeRetry = cap.out.slice(i, retry).join('\n');
      assert.match(beforeRetry, /exit 3/);
      assert.match(beforeRetry, /FAIL desktop core tests \/retained\/group\/desktop-core-tests.log/);
      assert.match(beforeRetry, /open_gate_source: hostname URI format failed/);
      assert.doesNotMatch(beforeRetry, /passing output 1\n/);
      assert.ok(beforeRetry.length < 8500, 'long lines cannot flood the grouped diagnostic');
      assert.ok(line.split('\n').length <= 43, 'header, edit precaution, blank line, and at most 40 output lines');
      assert.match(beforeRetry, /Wait for tb land to finish before editing this worktree/);
    }
  }
  // Every check that passed had no bad.txt in it: main only moved to those.
  // At most 7: a's, the group's, then halves. Which half goes first is
  // timing: if d lands from [c, d] first, main moves and the limits lapse,
  // so b and c are checked together again before c alone (a, abcd, cd, d,
  // bc, c, b). The slower cloud box took that order (14 Nov).
  const checks = fs.readFileSync(path.join(root, 'checks'), 'utf8').trim().split('\n');
  assert.ok(checks.length <= 7, checks.join('\n'));
  assert.equal(sh(c.path, 'git rev-parse --abbrev-ref HEAD'), c.branch, 'the failed one is back on its branch');
});

test("the line keeps one whose tb has gone only once a check of it started, and not for ever", () => {
  const { main } = makeRepo();
  const common = path.join(main, '.git');
  const base = sh(main, 'git rev-parse main');
  const make = (branch: string, extra: Partial<QueueEntry>) => {
    const e = joinQueue(common, { branch, path: main, base, commit: base });
    fs.writeFileSync(path.join(queueDir(common), `${e.id}.json`), JSON.stringify({ ...e, pid: 2 ** 22 + 12345, ...extra }));
    return e;
  };
  const now = Date.now();
  const kept = make('thread/checked', { inCheckAt: now });
  make('thread/never-checked', {});
  make('thread/too-old', { inCheckAt: now - CARRY_MS - 1000 });
  make('thread/set-aside', { inCheckAt: now, alone: { why: 'alone', at: now } });
  make('thread/refused', { inCheckAt: now, refused: { text: 'no', at: base } });
  assert.deepEqual(waiting(common).map((e) => e.id), [kept.id]);
  assert.deepEqual(fs.readdirSync(queueDir(common)).filter((n) => n.endsWith('.json')), [`${kept.id}.json`]);
});

test('the waiting line says where it is in the line and roughly how long', () => {
  const { main } = makeRepo();
  const common = path.join(main, '.git');
  const times = path.join(common, 'threadbear-land-times.log');
  fs.writeFileSync(times, [300, 360, 420].map((s) => JSON.stringify({ ok: true, seconds: s })).join('\n') + '\n');
  const now = Date.now();
  setRunning(common, { startedAt: now - 120_000, branches: ['thread/x', 'thread/y'] });
  const ahead = joinQueue(common, { branch: 'thread/z', path: '/z', base: 'b', commit: 'c' });
  const me = joinQueue(common, { branch: 'thread/me', path: '/me', base: 'b', commit: 'c' });
  if (me.at === ahead.at) me.at += 1;
  const line = waitingLine(common, times, me, now);
  assert.equal(line, ': the check for thread/x and 1 more has been running 2 min; 1 more waiting ahead of this one, all checked together with it next, so roughly 10 min to go (a check takes about 6 min here).');
  setRunning(common, undefined);
  assert.equal(waitingLine(common, times, { ...ahead, at: ahead.at - 1 }, now), '...');
});

test('the waiting line reads a completed result from disk before describing another check', () => {
  const { main } = makeRepo();
  const common = path.join(main, '.git');
  const times = path.join(common, 'threadbear-land-times.log');
  fs.writeFileSync(times, JSON.stringify({ ok: true, seconds: 360 }) + '\n');
  const now = Date.now();
  const me = joinQueue(common, { branch: 'thread/me', path: '/me', base: 'b', commit: 'c' });
  const completed = { ...me, result: { landed: 'landed-tip', commits: 'Add me', together: ['thread/holder'] } };
  writeEntry(common, completed);
  assert.equal(me.result, undefined, 'the caller still has its original queue entry');
  const expected = ': already landed with its group; waiting for the landing lock to finish up.';
  setRunning(common, { startedAt: now - 180_000, branches: ['thread/unrelated'], pid: process.pid, entries: ['another-entry'] });
  assert.equal(waitingLine(common, times, me, now), expected);
  setRunning(common, undefined);
  assert.equal(waitingLine(common, times, me, now), expected);
  leaveQueue(common, me.id);
  assert.equal(waitingLine(common, times, completed, now), expected, 'an already-read result also works');
});

test('the waiting line recognises a landing already in the running group', () => {
  const { main } = makeRepo();
  const common = path.join(main, '.git');
  const times = path.join(common, 'threadbear-land-times.log');
  fs.writeFileSync(times, JSON.stringify({ ok: true, seconds: 360 }) + '\n');
  const now = Date.now();
  joinQueue(common, { branch: 'thread/peer', path: '/peer', base: 'b', commit: 'c' });
  const me = joinQueue(common, { branch: 'thread/me', path: '/me', base: 'b', commit: 'c' });
  // The holder and any position in its group use the same remaining check.
  for (const branches of [['thread/me', 'thread/peer'], ['thread/peer', 'thread/me']]) {
    setRunning(common, { startedAt: now - 120_000, branches });
    assert.equal(waitingLine(common, times, me, now), ': this landing is being checked with 1 other landing; the check has been running 2 min, so roughly 4 min to go (a check takes about 6 min here).');
  }
  setRunning(common, { startedAt: now - 180_000, branches: ['thread/holder', me.branch, 'thread/peer', 'thread/another'] });
  assert.equal(waitingLine(common, times, me, now), ': this landing is being checked with 3 other landings; the check has been running 3 min, so roughly 3 min to go (a check takes about 6 min here).');
  setRunning(common, { startedAt: now - 600_000, branches: [me.branch] });
  assert.equal(waitingLine(common, times, me, now), ': this landing is being checked; the check has been running 10 min, longer than usual (a check takes about 6 min here).');
  fs.rmSync(times);
  assert.equal(waitingLine(common, times, me, now), ': this landing is being checked; the check has been running 10 min.');
});

test('the waiting line counts only landings outside the running group as ahead', () => {
  const { main } = makeRepo();
  const common = path.join(main, '.git');
  const times = path.join(common, 'threadbear-land-times.log');
  fs.writeFileSync(times, JSON.stringify({ ok: true, seconds: 360 }) + '\n');
  const now = Date.now();
  const active = joinQueue(common, { branch: 'thread/active', path: '/active', base: 'b', commit: 'c' });
  const ahead = joinQueue(common, { branch: 'thread/ahead', path: '/ahead', base: 'b', commit: 'c' });
  const me = joinQueue(common, { branch: 'thread/me', path: '/me', base: 'b', commit: 'c' });
  // Fix the ordering independently of the clock and random queue ids.
  me.at = Math.max(active.at, ahead.at, me.at) + 1;
  setRunning(common, { startedAt: now - 120_000, branches: ['thread/holder', active.branch] });
  assert.equal(waitingLine(common, times, me, now), ': the check for thread/holder and 1 more has been running 2 min; 1 more waiting ahead of this one, all checked together with it next, so roughly 10 min to go (a check takes about 6 min here).');
  // A caller without an entry (such as a dry run) is outside this check.
  assert.equal(waitingLine(common, times, undefined, now), ': the check for thread/holder and 1 more has been running 2 min; 2 more waiting ahead of this one, all checked together with it next, so roughly 10 min to go (a check takes about 6 min here).');
});

test('the waiting line distinguishes a new entry on a branch already being checked', () => {
  const { main } = makeRepo();
  const common = path.join(main, '.git');
  const times = path.join(common, 'threadbear-land-times.log');
  fs.writeFileSync(times, JSON.stringify({ ok: true, seconds: 360 }) + '\n');
  const now = Date.now();
  const me = joinQueue(common, { branch: 'thread/me', path: '/me', base: 'b', commit: 'new' });
  setRunning(common, { startedAt: now - 120_000, branches: ['thread/holder', me.branch], pid: process.pid, entries: ['holder', 'old-entry'] });
  assert.equal(waitingLine(common, times, me, now), ': the check for thread/holder and 1 more has been running 2 min; this one is checked next, so roughly 10 min to go (a check takes about 6 min here).');
  setRunning(common, { startedAt: now - 120_000, branches: ['thread/holder', me.branch], pid: process.pid, entries: ['holder', me.id] });
  assert.equal(waitingLine(common, times, me, now), ': this landing is being checked with 1 other landing; the check has been running 2 min, so roughly 4 min to go (a check takes about 6 min here).');
});

test('the waiting line ignores a running record left by a dead holder', () => {
  const { main } = makeRepo();
  const common = path.join(main, '.git');
  const me = joinQueue(common, { branch: 'thread/me', path: '/me', base: 'b', commit: 'c' });
  setRunning(common, { startedAt: Date.now() - 45 * 60_000, branches: ['thread/dead', me.branch], pid: 2 ** 22 + 12345, entries: [me.id] });
  assert.equal(waitingLine(common, path.join(common, 'no-times'), me), '...');
  assert.ok(fs.existsSync(path.join(common, 'threadbear-land-running.json')), 'reading status does not change the record');
});

test('a landing that asks for a different check is never put in another one', async () => {
  const { root, main } = makeRepo();
  const [a, b, c] = branches(main, ['a', 'b', 'c']);
  const check = slowCheck(root);
  const first = land({ ...a, check }, capture().opts);
  await until(() => fs.existsSync(path.join(root, 'checking')), "a's check");
  const cb = capture();
  const cc = capture();
  const rest = [land({ ...b, check: `${check}; true` }, cb.opts), land({ ...c, check }, cc.opts)];
  try {
    await until(() => [cb, cc].every((x) => x.out.some((l) => l.startsWith('Waiting for another landing'))), 'both waiting');
  } finally {
    write(root, { release: '' });
  }
  assert.equal(await first, 0);
  assert.deepEqual(await Promise.all(rest), [0, 0]);
  assert.equal(fs.readFileSync(path.join(root, 'checks'), 'utf8').trim().split('\n').length, 3, 'each checked with its own check');
});

test('two tb lands in one worktree take turns rather than abort each other', async () => {
  const { main } = makeRepo();
  const [a] = branches(main, ['a']);
  commit(main, { 'other.txt': 'x\n' }, 'Main moved');
  const one = capture();
  const two = capture();
  const codes = await Promise.all([land({ ...a, check: 'sleep 0.3' }, one.opts), land({ ...a, check: 'sleep 0.3' }, two.opts)]);
  assert.deepEqual(codes, [0, 0], one.err.concat(two.err).join('\n'));
  assert.ok(one.out.concat(two.out).some((l) => /Another tb land is running in this worktree/.test(l)));
  assert.ok(fs.existsSync(path.join(main, 'a.txt')));
});
