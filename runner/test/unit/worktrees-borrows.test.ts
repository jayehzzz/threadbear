// worktrees: tb land outside a thread, borrow-worktree.sh, and branch rules
// (split from worktrees-landing.test.ts so both run in parallel).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { tmpDir } from '../helpers/tmp.ts';
import { findWorktreePatch } from '../../src/patches.ts';
import { cleanUpWorktree, land, landTargetFromGit, lockHolderCommand, makeWorktree, windowsLockPipe } from '../../src/worktrees.ts';
import { RpcServer } from '../../src/rpc.ts';
import { readToken } from '../../src/config.ts';
import { nullLogger } from '../../src/log.ts';
import { PATCH, addBorrowScript, capture, commit, harness, isLocked, makeBranch, makeRepo, notes, runTb, sh, threadWithWorktree, until, write } from '../helpers/worktrees-harness.ts';


test('tb land outside a thread goes by git: the thread/ branch, main\'s checkout and the patch\'s check', async () => {
  const { main } = makeRepo(PATCH(`{ check: "echo checking in $PWD" }`));
  const t = makeBranch(main);
  commit(t.path, { 'runner/b.ts': '2\n' }, 'Add b');
  const env = { THREADBEAR_THREAD_ID: undefined, THREADBEAR_HOME: fs.realpathSync(tmpDir()), THREADBEAR_URL: 'ws://127.0.0.1:9/rpc' };
  const dry = await runTb(['land', '--dry-run'], path.join(t.path, 'runner'), env);
  assert.equal(dry.code, 0, dry.out);
  assert.match(dry.out, /^Running the check: echo checking in \$PWD\nThe check passed/);
  assert.match(dry.out, new RegExp(`Would land on main in ${main}:\n[0-9a-f]+ Add b\n$`));
  assert.equal(sh(main, 'git log -1 --format=%s'), 'init');

  const elsewhere = await runTb(['land'], main, env);
  assert.equal(elsewhere.code, 1);
  assert.equal(elsewhere.out, `${main} is on main, not a thread/ branch. tb land runs in a thread's own worktree.\n`);
  const wrongFlag = await runTb(['land', '--json'], t.path, env);
  assert.equal(wrongFlag.code, 2);
  assert.match(wrongFlag.out, /tb land doesn't take --json\. It takes --dry-run, --again, --allow-format, --full\./);
  // Taken, though it does nothing since red stopped holding landings (24 Nov).
  const despite = await runTb(['land', '--dry-run', '--despite-red'], t.path, env);
  assert.equal(despite.code, 0, despite.out);
});

test('borrow-worktree.sh hands out a thread/ branch tb land takes, and --give-back deletes it and makes a spare', async () => {
  const { main } = makeRepo(PATCH(`{ check: "true" }`));
  addBorrowScript(main);
  const wt = sh(main, './borrow-worktree.sh 2>/dev/null');
  assert.equal(wt, path.join(path.dirname(main), 'proj-threads', 'slot-1'));
  const branch = sh(wt, 'git rev-parse --abbrev-ref HEAD');
  assert.match(branch, /^thread\/borrow-slot-1-\d{8}-\d{6}$/);

  commit(wt, { 'runner/b.ts': '2\n' }, 'Add b');
  const found = await landTargetFromGit(wt);
  assert.deepEqual(found.target, { path: wt, branch, mainCheckout: main });
  const c = capture();
  const landed = await land({ ...found.target!, check: 'true' }, c.opts);
  assert.equal(landed, 0, c.err.join('\n'));
  assert.equal(sh(main, 'git log -1 --format=%s'), 'Add b');

  assert.match(sh(main, `./borrow-worktree.sh --give-back ${wt}`), /is a spare again/);
  assert.equal(sh(main, `git branch --list '${branch}'`), '');
  assert.match(sh(main, 'git worktree list --porcelain'), /locked threadbear spare/);
  // The next borrow takes that spare, on a branch of its own.
  assert.equal(sh(main, './borrow-worktree.sh 2>/dev/null'), wt);
  assert.match(sh(wt, 'git rev-parse --abbrev-ref HEAD'), /^thread\/borrow-slot-1-/);

  // A worktree detached by hand is refused with what to do.
  sh(wt, 'git checkout -q --detach');
  assert.match((await landTargetFromGit(wt)).reason ?? '', /is detached.*git checkout -b thread\/<name>/);
});

test('a borrowed spare is never given to a new thread until it is given back', async () => {
  const { root, main } = makeRepo(PATCH(`{ setup: "touch .setup-ran", keep: ["app/.build"] }`));
  addBorrowScript(main);
  const patch = (await findWorktreePatch(main, root))!;
  const slot1 = path.join(root, 'proj-threads', 'slot-1');
  const first = await makeWorktree({ cwd: main, threadId: 'aaaaaaaa-1', patch });
  assert.ok(first.ok && first.worktree.path === slot1);
  assert.deepEqual(await cleanUpWorktree(first.worktree), { removed: true, spare: true });

  assert.equal(sh(main, './borrow-worktree.sh 2>/dev/null'), slot1, 'the borrow takes the spare');
  commit(slot1, { 'runner/borrowed.ts': '1\n' }, 'Borrowed work');
  const next = await makeWorktree({ cwd: main, threadId: 'bbbbbbbb-1', patch });
  assert.ok(next.ok);
  assert.notEqual(next.worktree.path, slot1, 'a new thread gets a slot of its own');
  assert.match(sh(slot1, 'git rev-parse --abbrev-ref HEAD'), /^thread\/borrow-slot-1-/);
  assert.equal(sh(slot1, 'git log -1 --format=%s'), 'Borrowed work', 'the borrower\'s work is untouched');

  sh(main, 'git merge -q --ff-only $(git -C ' + slot1 + ' rev-parse HEAD)');
  assert.match(sh(main, `./borrow-worktree.sh --give-back ${slot1}`), /is a spare again/);
  const after = await makeWorktree({ cwd: main, threadId: 'cccccccc-1', patch });
  assert.ok(after.ok);
  assert.equal(after.worktree.path, slot1, 'given back, it is a spare again');
});

// As on 17 Nov (slot-32): a group check in tb land rebases the branch again
// before main moves, so main has the borrow's changes under new commit ids.
test("--give-back takes a borrow landed under new ids, but not one with a commit main hasn't got", async () => {
  const { main } = makeRepo();
  addBorrowScript(main);
  const wt = sh(main, './borrow-worktree.sh 2>/dev/null');
  const branch = sh(wt, 'git rev-parse --abbrev-ref HEAD');
  commit(wt, { 'runner/b.ts': '1\n' }, 'Add b');
  commit(wt, { 'runner/c.ts': '1\n' }, 'Add c');
  // Another landing went first, then the borrow's commits were replayed on it.
  commit(main, { 'runner/other.ts': '1\n' }, 'Other landing');
  sh(main, `git cherry-pick ${branch}~1 ${branch}`);
  assert.equal(sh(wt, 'git cherry main HEAD'), sh(wt, 'git rev-list --reverse main..HEAD').split('\n').map((c) => `- ${c}`).join('\n'));

  // One more commit that never landed: refused, and the branch is kept.
  commit(wt, { 'runner/d.ts': '1\n' }, 'Add d');
  assert.throws(() => sh(main, `./borrow-worktree.sh --give-back ${wt}`), /has commits that aren't on main/);
  assert.equal(sh(wt, 'git rev-parse --abbrev-ref HEAD'), branch);
  assert.ok(!isLocked(main, wt));

  sh(wt, 'git reset -q --hard HEAD~1');
  assert.match(sh(main, `./borrow-worktree.sh --give-back ${wt}`), /is a spare again/);
  assert.equal(sh(main, `git branch --list '${branch}'`), '');
  assert.ok(isLocked(main, wt));
});

test('a thread brought back never carries on in a borrowed worktree made where its own was', async () => {
  const { main } = makeRepo();
  addBorrowScript(main);
  const h = harness();
  const { id, w } = await threadWithWorktree(h, main);
  commit(w.path, { 'runner/b.ts': '2\n' }, 'Landed work');
  assert.equal(await land({ path: w.path, branch: w.branch, mainCheckout: main }, capture().opts), 0);
  h.runner.update({ threadId: id, archived: true });
  await until(() => notes(h, id).some((n) => n.startsWith('Removed')), 'the cleanup');
  // As on 8 Nov: the folder was made again at the same path, here by hand
  // as borrow-worktree.sh makes a new slot (git worktree add, detached).
  sh(main, `git worktree add -q --detach ${w.path} main`);
  write(w.path, { 'runner/borrower.ts': 'not yet committed\n' });

  h.runner.send(id, 'More please');
  await until(() => h.adapter.sessions.length === 2, 'a new CLI');
  assert.equal(h.adapter.last.opts.cwd, path.join(main, 'runner'), 'in the main checkout, not the borrowed folder');
  assert.equal(h.runner.get(id).cwd, path.join(main, 'runner'));
  assert.equal(sh(w.path, 'git rev-parse --abbrev-ref HEAD'), 'HEAD', 'the borrowed worktree is as it was');
  assert.ok(fs.existsSync(path.join(w.path, 'runner/borrower.ts')));
});

test("borrow-worktree.sh's --give-back refuses a slot that's a spare already or someone else's now", async () => {
  const { root, main } = makeRepo(PATCH(`{ setup: "touch .setup-ran", keep: ["app/.build"] }`));
  addBorrowScript(main);
  const patch = (await findWorktreePatch(main, root))!;
  const wt = sh(main, './borrow-worktree.sh 2>/dev/null');
  assert.match(sh(main, `./borrow-worktree.sh --give-back ${wt}`), /is a spare again/);
  assert.throws(() => sh(main, `./borrow-worktree.sh --give-back ${wt}`), /is already a spare/);
  // Taken by a new thread, then given back again by the old borrower.
  const b = await makeWorktree({ cwd: main, threadId: 'bbbbbbbb-1', patch });
  assert.ok(b.ok && b.worktree.path === wt);
  assert.throws(() => sh(main, `./borrow-worktree.sh --give-back ${wt}`), /is on thread\/bbbbbbbb, not a borrowed branch/);
  assert.equal(sh(wt, 'git rev-parse --abbrev-ref HEAD'), 'thread/bbbbbbbb', "the thread's checkout is untouched");
  assert.ok(!isLocked(main, wt));
});

test('a borrow and a new thread at once never take the same spare', async () => {
  const { root, main } = makeRepo(PATCH(`{ setup: "touch .setup-ran", keep: ["app/.build"] }`));
  addBorrowScript(main);
  const patch = (await findWorktreePatch(main, root))!;
  for (let i = 0; i < 3; i++) {
    const spare = await makeWorktree({ cwd: main, threadId: `aaaaaaa${i}-1`, patch });
    assert.ok(spare.ok);
    assert.deepEqual(await cleanUpWorktree(spare.worktree), { removed: true, spare: true });
    const borrow = new Promise<string>((resolve, reject) =>
      execFile('./borrow-worktree.sh', { cwd: main }, (e, out) => (e ? reject(e) : resolve(out.trim()))),
    );
    const [borrowed, made] = await Promise.all([borrow, makeWorktree({ cwd: main, threadId: `bbbbbbb${i}-1`, patch })]);
    assert.ok(made.ok);
    assert.notEqual(borrowed, made.worktree.path, `round ${i}: one spare, two takers`);
  }
});

test("archiving whose branch can't be deleted after the folder went still counts as removed", async () => {
  const { main } = makeRepo();
  const h = harness();
  const { id, w } = await threadWithWorktree(h, main);
  commit(w.path, { 'runner/b.ts': '2\n' }, 'Landed work');
  assert.equal(await land({ path: w.path, branch: w.branch, mainCheckout: main }, capture().opts), 0);
  // A ref lock someone else holds makes git branch -D fail.
  write(main, { [`.git/refs/heads/${w.branch}.lock`]: '' });
  h.runner.update({ threadId: id, archived: true });
  await until(() => notes(h, id).some((n) => n.startsWith('Removed this thread')), 'the cleanup');
  assert.match(notes(h, id).at(-1)!, new RegExp(`but its branch ${w.branch} stays`));
  assert.ok(!fs.existsSync(w.path));
  sh(main, `git worktree add -q --detach ${w.path} main`);
  h.runner.send(id, 'More please');
  await until(() => h.adapter.sessions.length === 2, 'a new CLI');
  assert.equal(h.adapter.last.opts.cwd, path.join(main, 'runner'), 'not the folder made again');
});

test("archiving waits for a patch action that's running in the worktree", async () => {
  const { main } = makeRepo(`export default { worktree: { setup: "true" }, actions: [{ title: "Go", run: "sleep 1; touch ran-here" }] };\n`);
  const h = harness();
  const { id, w } = await threadWithWorktree(h, main);
  commit(w.path, { 'runner/b.ts': '2\n' }, 'Landed work');
  assert.equal(await land({ path: w.path, branch: w.branch, mainCheckout: main }, capture().opts), 0);
  const action = h.runner.runAction(id, 'checks.go');
  const threads = (h.runner as unknown as { threads: Map<string, { rt: { runningActions?: Set<unknown> } }> }).threads;
  await until(() => threads.get(id)?.rt.runningActions?.size === 1, 'the action to start');
  h.runner.update({ threadId: id, archived: true });
  const r = await action;
  assert.equal(r.ok, true, 'the folder was still there for it');
  await until(() => notes(h, id).some((n) => n.startsWith('Removed')), 'the cleanup, once it finished');
  assert.ok(!fs.existsSync(w.path));
});

test("an action never runs in a removed worktree's folder made again for someone else", async () => {
  const { main } = makeRepo(`export default { worktree: { setup: "true" }, actions: [{ title: "Go", run: "touch ran-here" }] };\n`);
  const h = harness();
  const { id, w } = await threadWithWorktree(h, main);
  commit(w.path, { 'runner/b.ts': '2\n' }, 'Landed work');
  assert.equal(await land({ path: w.path, branch: w.branch, mainCheckout: main }, capture().opts), 0);
  h.runner.update({ threadId: id, archived: true });
  await until(() => notes(h, id).some((n) => n.startsWith('Removed')), 'the cleanup');
  sh(main, `git worktree add -q --detach ${w.path} main`);
  await assert.rejects(h.runner.runAction(id, 'checks.go'), /was removed when it was archived/);
  assert.ok(!fs.existsSync(path.join(w.path, 'ran-here')));
  assert.ok(!fs.existsSync(path.join(w.path, 'runner', 'ran-here')));
});

test("tb land in a thread refuses another thread's thread/<id8> branch, but takes its own and borrowed ones", async () => {
  const { main } = makeRepo(PATCH(`{ check: "true" }`));
  const other = makeBranch(main, 'abcd1234');
  const refused = await landTargetFromGit(other.path, 'eeeeeeee-1111');
  assert.equal(refused.target, undefined);
  assert.match(refused.reason ?? '', /thread abcd1234's branch, not this thread's\. Another thread is working in this folder/);
  assert.match(refused.reason ?? '', /THREADBEAR_THREAD_ID= tb land/);
  assert.deepEqual((await landTargetFromGit(other.path, 'abcd1234-5678')).target, other, 'its own');
  assert.deepEqual((await landTargetFromGit(other.path)).target, other, 'outside a thread');
  const borrowed = path.join(path.dirname(main), 'proj-threads', 'slot-1');
  sh(main, `git worktree add -q -b thread/borrow-slot-1-20261108-102000 ${borrowed} main`);
  assert.ok((await landTargetFromGit(borrowed, 'eeeeeeee-1111')).target, 'a borrowed branch');
});

// A thread's sub-agents work in worktrees of their own (Claude's
// .claude/worktrees/agent-*, made in the thread's folder) and inherit its
// THREADBEAR_THREAD_ID: tb land there went for the parent's worktree
// (GPUI port thread, 11 Nov). The folder you're in wins.
test("tb land in another worktree lands that one, not the thread's", async () => {
  const { main } = makeRepo(PATCH(`{ check: "true" }`));
  const h = harness();
  const server = new RpcServer({ host: '127.0.0.1', port: 0, token: readToken(h.home), runner: h.runner, log: nullLogger });
  const { port } = await server.listen();
  try {
    const { thread } = h.runner.create({ text: 'Go', accountId: 'claude-3', cwd: main });
    await until(() => h.adapter.sessions.length === 1, 'the CLI to start');
    const wt = h.runner.get(thread.id).worktree!.path;
    commit(wt, { 'runner/parent.ts': 'half done\n' }, 'Parent work');
    const env = { THREADBEAR_THREAD_ID: thread.id, THREADBEAR_HOME: h.home, THREADBEAR_URL: `ws://127.0.0.1:${port}/rpc` };

    // Claude's worktree for a sub-agent, inside the thread's own folder.
    const agent = path.join(wt, '.claude', 'worktrees', 'agent-1a2b');
    sh(main, `git worktree add -q -b worktree-agent-1a2b ${agent} main`);
    commit(agent, { 'runner/agent.ts': 'done\n' }, 'Agent work');
    const r = await runTb(['land'], path.join(agent, 'runner'), env);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Agent work/);
    assert.equal(sh(main, 'git log -1 --format=%s'), 'Agent work');
    assert.ok(!fs.existsSync(path.join(main, 'runner', 'parent.ts')), "the parent's branch stays where it was");

    // Git unable to see the agent's checkout doesn't make it the parent's.
    const blind = await runTb(['land'], path.join(agent, 'runner'), { ...env, GIT_CEILING_DIRECTORIES: agent });
    assert.equal(blind.code, 1, blind.out);
    assert.match(blind.out, /Git couldn't read the checkout at .*agent-1a2b, so nothing landed/);

    // A worktree on a branch tb land doesn't take says so, and that it
    // didn't land the thread's either.
    const other = path.join(path.dirname(main), 'elsewhere');
    sh(main, `git worktree add -q -b feature ${other} main`);
    const refused = await runTb(['land'], other, env);
    assert.equal(refused.code, 1, refused.out);
    assert.match(refused.out, /is on feature, not a thread\/ branch/);
    assert.match(refused.out, new RegExp(`didn't land this thread's worktree, ${wt.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));

    // Claude's branch name only counts in Claude's worktree folder.
    sh(main, `git worktree add -q -b worktree-agent-3c4d ${path.join(path.dirname(main), 'agent-3c4d')} main`);
    assert.match((await landTargetFromGit(path.join(path.dirname(main), 'agent-3c4d'))).reason ?? '', /not a thread\/ branch/);

    // From the main checkout it's still the thread's own.
    sh(main, `git worktree remove --force ${agent}`);
    const own = await runTb(['land', '--dry-run'], main, env);
    assert.equal(own.code, 0, own.out);
    assert.match(own.out, /Parent work/);
  } finally {
    await server.close();
  }
});

test('tb land inside a thread asks the runner where its worktree is, wherever it runs', async () => {
  const { main } = makeRepo(PATCH(`{ check: "test -f runner/b.ts" }`));
  const h = harness();
  const server = new RpcServer({ host: '127.0.0.1', port: 0, token: readToken(h.home), runner: h.runner, log: nullLogger });
  const { port } = await server.listen();
  try {
    const { thread } = h.runner.create({ text: 'Go', accountId: 'claude-3', cwd: main });
    await until(() => h.adapter.sessions.length === 1, 'the CLI to start');
    const wt = h.runner.get(thread.id).worktree!.path;
    commit(wt, { 'runner/b.ts': '2\n' }, 'Thread work');
    const r = await runTb(['land'], fs.realpathSync(tmpDir()), { THREADBEAR_THREAD_ID: thread.id, THREADBEAR_HOME: h.home, THREADBEAR_URL: `ws://127.0.0.1:${port}/rpc` });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, new RegExp(`Landed on main in ${main}:\n[0-9a-f]+ Thread work\n$`));
    assert.equal(sh(main, 'git log -1 --format=%s'), 'Thread work');
  } finally {
    await server.close();
  }
});

// tb land --full: the whole check, with none of check.sh's pass records read.
test('tb land --full asks the check for a fresh run, and a plain one never does', async () => {
  const { root, main } = makeRepo();
  const t = makeBranch(main, 'f0000000');
  commit(t.path, { 'f.txt': 'f\n' }, 'Add f');
  const check = `echo "fresh=\${THREADBEAR_CHECK_FRESH:-}" >> '${root}/checks'`;
  const before = process.env.THREADBEAR_CHECK_FRESH;
  process.env.THREADBEAR_CHECK_FRESH = '1'; // left over from whatever started this tb
  try {
    assert.equal(await land({ ...t, check }, { ...capture().opts, dryRun: true }), 0);
    assert.equal(await land({ ...t, check }, { ...capture().opts, full: true }), 0);
  } finally {
    if (before === undefined) delete process.env.THREADBEAR_CHECK_FRESH;
    else process.env.THREADBEAR_CHECK_FRESH = before;
  }
  assert.deepEqual(fs.readFileSync(path.join(root, 'checks'), 'utf8').trim().split('\n'), ['fresh=', 'fresh=1']);
});

test('Windows landing lock uses a named pipe holder with the same acquire, contention and wait rules', async () => {
  assert.equal(windowsLockPipe('C:\\Repo\\.git\\threadbear-land.lock'), windowsLockPipe('c:\\repo\\.git\\threadbear-land.lock'));
  assert.match(windowsLockPipe('C:\\Repo\\.git\\threadbear-land.lock'), /^\\\\\.\\pipe\\threadbear-lock-[0-9a-f]{32}$/);

  const nonblock = lockHolderCommand('C:\\Repo\\.git\\lock', false, 'win32');
  const blocking = lockHolderCommand('C:\\Repo\\.git\\lock', true, 'win32');
  assert.equal(nonblock.bin, process.execPath);
  assert.equal(nonblock.args[0], '-e');
  assert.equal(nonblock.args[2], windowsLockPipe('C:\\Repo\\.git\\lock'));
  assert.equal(nonblock.args[3], '0');
  assert.equal(blocking.args[3], '1');

  assert.equal(lockHolderCommand('/tmp/lock', false, 'darwin').bin, '/usr/bin/lockf');
  assert.equal(lockHolderCommand('/tmp/lock', false, 'linux').bin, 'flock');

  // Exercise the holder script itself: acquire, nonblocking 75 on contention, and wait-then-acquire on release.
  // macOS caps Unix socket paths at 104 bytes, shorter than a nested test tmpDir.
  const sockDir = process.platform === 'win32' ? undefined : fs.mkdtempSync('/tmp/tb-lock-');
  const endpoint = sockDir ? path.join(sockDir, 'l.sock') : windowsLockPipe(path.join(tmpDir(), 'test.lock'));
  const script = nonblock.args[1]!;
  const start = (wait: boolean) => spawn(process.execPath, ['-e', script, endpoint, wait ? '1' : '0'], { stdio: ['pipe', 'pipe', 'pipe'] });

  const waitLocked = (child: ReturnType<typeof start>) => {
    let err = '';
    child.stderr.on('data', (d) => { err += d; });
    return new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => reject(new Error(`holder exited (${code}): ${err}`)));
      child.stdout.once('data', (d) => {
        if (d.toString() === 'locked') resolve();
        else reject(new Error(`unexpected output: ${d.toString()}`));
      });
    });
  };
  const first = start(false);
  let waiter: ReturnType<typeof start> | undefined;
  try {
    await waitLocked(first);

    const rival = start(false);
    const rivalCode = await new Promise<number | null>((resolve) => rival.once('close', resolve));
    assert.equal(rivalCode, 75);

    const w = start(true);
    waiter = w;
    let waiterLocked = false;
    const waited = waitLocked(w).then(() => { waiterLocked = true; });
    const firstClosed = new Promise<void>((resolve) => first.once('close', () => resolve()));
    first.stdin.end();
    await firstClosed;
    await waited;
    assert.equal(waiterLocked, true);
    const waiterClosed = new Promise<void>((resolve) => w.once('close', () => resolve()));
    w.stdin.end();
    await waiterClosed;
  } finally {
    first.kill();
    waiter?.kill();
    if (sockDir) fs.rmSync(sockDir, { recursive: true, force: true });
  }
});
