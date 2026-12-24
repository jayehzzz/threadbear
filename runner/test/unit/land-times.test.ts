// tb land keeps each check's step times in a log (docs/thread-worktrees.md,
// "Where a landing's time goes"): a passing check prints nothing of its own,
// so on 9 Nov finding out where landings were spending their time took
// scraping transcripts and running timed checks by hand.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { tmpDir } from '../helpers/tmp.ts';
import { failedBefore } from '../../src/land-queue.ts';
import { land, parseCheckTimes, LAND_TIMES_KEEP, LAND_TIMES_MAX_BYTES, type LandTarget } from '../../src/worktrees.ts';

const sh = (cwd: string, cmd: string) => execSync(cmd, { cwd, encoding: 'utf8' }).trim();

function repo(): { main: string; t: LandTarget; log: string } {
  const root = tmpDir('land-times-');
  const main = path.join(root, 'proj');
  fs.mkdirSync(main);
  sh(main, 'git init -q -b main && git config user.email t@t && git config user.name t && echo a > a && git add a && git commit -qm base');
  const wt = path.join(root, 'wt');
  sh(main, `git worktree add -q -b thread/abcd1234 ${wt} main`);
  fs.writeFileSync(path.join(wt, 'b'), 'b\n');
  sh(wt, 'git add b && git commit -qm "Add b"');
  return { main, t: { path: wt, branch: 'thread/abcd1234', mainCheckout: main }, log: path.join(main, '.git', 'threadbear-land-times.log') };
}

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, opts: { out: (l: string) => out.push(l), err: (l: string) => err.push(l) } };
}

const entries = (log: string) => fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));

test('parseCheckTimes reads check.sh lines: host, copy, steps, skips and a step that needed a second run', () => {
  const text = [
    'Checking on build-box (copied in 2s; THREADBEAR_CHECK_HOST= ./check.sh --local runs here)',
    'ok    runner typecheck        1s',
    'ok    runner unit tests     304s  (passed on a second run of the files that failed:)',
    '        ✖ a test that needed it (6622.234ms)',
    'FAIL  web tests               7s  /tmp/logs/web-tests.log',
    'FAIL  runner deploy tests    12s  /tmp/logs/again.log (failed again on its own; the whole run: /tmp/logs/deploy.log)',
    'FAIL  runner unit tests      30s  /tmp/logs/unit.log',
    'skip  app release build    (nothing in app/ or dock/ changed; --all runs it)',
  ].join('\n');
  assert.deepEqual(parseCheckTimes(text), {
    host: 'build-box',
    copySeconds: 2,
    steps: [
      { name: 'runner typecheck', status: 'ok', seconds: 1 },
      { name: 'runner unit tests', status: 'ok', seconds: 304, secondRun: ['a test that needed it'] },
      { name: 'web tests', status: 'FAIL', seconds: 7 },
      // How it failed, in the step's own words, up to its first semicolon.
      { name: 'runner deploy tests', status: 'FAIL', seconds: 12, why: 'failed again on its own' },
      { name: 'runner unit tests', status: 'FAIL', seconds: 30 },
      { name: 'app release build', status: 'skip' },
    ],
  });
});

test('parallel hosts wait at the same time and quick failures are distinct from a timeout', () => {
  const r = parseCheckTimes([
    'Checking on busy (copied in 3s)', 'Left check host queue after 27s',
    'Checking on cloud+desk (copied in 4s; split)',
    'Check host wait: 11s', 'Check host wait: 3s', 'Quick check stopped before the slow steps.',
  ].join('\n'));
  assert.equal(r.hostWaitSeconds, 11);
  assert.equal(r.abandonedWaitSeconds, 27);
  assert.equal(r.stoppedEarly, true);
});

// The updater reads `host` as where the steps ran (update.ts,
// passedLandCheck), so steps from a host that dropped out, or run here
// after none could take it, mustn't be logged as a host's.
test('parseCheckTimes: the host and steps are the last run\'s, and a run that fell back to this Mac has no host', () => {
  const dropped = ['Checking on build-box (copied in 2s; x)', 'Check host wait: 94s', 'ok    runner typecheck        1s', 'FAIL  runner unit tests      9s  /x.log'];
  assert.deepEqual(parseCheckTimes([...dropped, 'Checking on cloud (its copy is already there)', 'ok    runner typecheck        2s', 'ok    runner unit tests    300s'].join('\n')), {
    host: 'cloud',
    steps: [{ name: 'runner typecheck', status: 'ok', seconds: 2 }, { name: 'runner unit tests', status: 'ok', seconds: 300 }],
  });
  assert.deepEqual(parseCheckTimes([...dropped, 'So the checks run on this Mac instead, at low priority.', 'ok    runner typecheck        2s', 'ok    runner unit tests    300s'].join('\n')), {
    here: true,
    steps: [{ name: 'runner typecheck', status: 'ok', seconds: 2 }, { name: 'runner unit tests', status: 'ok', seconds: 300 }],
  });
});

// check.sh's own words when no host could take a run, which the above goes by.
test('check.sh still says when a run falls back to this Mac', () => {
  const sh = fs.readFileSync(new URL('../../../check.sh', import.meta.url), 'utf8');
  assert.match(sh, /^\s*echo "So the checks run on this Mac instead, at low priority\."$/m);
  const remote = fs.readFileSync(new URL('../../../scripts/check-remote.sh', import.meta.url), 'utf8');
  assert.equal(remote.match(/^\s*echo "Checking on \$HOST \(/gm)?.length, 2, 'both of check-remote.sh\'s lines for a run starting on a host');
});

test('parseCheckTimes copes with a copy already on the host, and with a check that prints no steps', () => {
  assert.deepEqual(parseCheckTimes('Checking on cloud (its copy is already there)\n'), { host: 'cloud', steps: [] });
  assert.deepEqual(parseCheckTimes('anything else a repo prints\nok then\n'), { steps: [] });
});

test('a landing logs its check, and what it prints is unchanged', async () => {
  const { main, t, log } = repo();
  const c = capture();
  assert.equal(await land({ ...t, check: 'echo "ok    runner typecheck        3s"' }, c.opts), 0, c.err.join('\n'));
  assert.equal(c.out[0], 'Running the check: echo "ok    runner typecheck        3s"');
  assert.match(c.out[1], /^The check passed \(\d+ s\)\.$/);
  assert.equal(c.out.length, 4);
  const [e] = entries(log);
  assert.equal(e.branch, 'thread/abcd1234');
  assert.equal(e.commit, sh(main, 'git rev-parse main'));
  assert.equal(e.ok, true);
  assert.equal(typeof e.seconds, 'number');
  assert.equal(typeof e.waitedSeconds, 'number');
  assert.equal(typeof e.lockGapSeconds, 'number');
  assert.equal(e.attempt, 1);
  assert.equal(typeof e.landingId, 'string');
  assert.equal(typeof e.checkGapSeconds, 'number');
  assert.deepEqual(e.steps, [{ name: 'runner typecheck', status: 'ok', seconds: 3 }]);
  assert.ok(!Number.isNaN(Date.parse(e.at)));
  assert.equal(e.dryRun, undefined);
  // What the runner's updater goes by (update.ts, passedLandCheck): which
  // command it was, and that the worktree was still at that commit,
  // unchanged, when it ended.
  assert.equal(e.check, 'echo "ok    runner typecheck        3s"');
  assert.equal(e.intact, true);
});

// The updater takes a passing line as proof for its commit, so a check
// that ran on edited files mustn't leave one that says so (Codex, 13 Nov:
// the line was written before the landing found the edit and refused).
test('a check that passed on files changed meanwhile is logged, but not as a check of that commit', async () => {
  for (const meanwhile of ['echo edited >> b', 'echo new > c', 'git commit -q --allow-empty -m moved']) {
    const { main, t, log } = repo();
    const before = sh(main, 'git rev-parse main');
    const c = capture();
    assert.equal(await land({ ...t, check: `${meanwhile}; echo "ok    runner typecheck   1s"; echo "ok    runner unit tests   1s"` }, c.opts), 1, meanwhile);
    assert.match(c.err.join('\n'), /changed while the check ran/);
    assert.equal(sh(main, 'git rev-parse main'), before);
    const [e] = entries(log);
    assert.equal(e.ok, true, meanwhile);
    assert.equal(e.intact, undefined, meanwhile);
  }
  // A failed check and nothing a check prints can say it either.
  const { t, log } = repo();
  assert.equal(await land({ ...t, check: 'echo \'{"intact":true}\'; exit 1' }, capture().opts), 1);
  assert.equal(entries(log)[0].intact, undefined);
});

test('a failed check is logged too, with its exit code, and a dry run says so', async () => {
  const { main, t, log } = repo();
  const before = sh(main, 'git rev-parse main');
  assert.equal(await land({ ...t, check: 'echo "FAIL  web tests   7s  /x.log"; exit 3' }, capture().opts), 1);
  assert.equal(sh(main, 'git rev-parse main'), before);
  const [failed] = entries(log);
  assert.equal(failed.ok, false);
  assert.equal(failed.exit, 3);
  assert.deepEqual(failed.steps, [{ name: 'web tests', status: 'FAIL', seconds: 7 }]);
  assert.equal(await land({ ...t, check: 'true' }, { ...capture().opts, dryRun: true }), 0);
  assert.equal(entries(log)[1].dryRun, true);
});

test('a log that cannot be written never stops a landing', async () => {
  const { main, t, log } = repo();
  fs.mkdirSync(log);
  const c = capture();
  assert.equal(await land({ ...t, check: 'true' }, c.opts), 0, c.err.join('\n'));
  assert.equal(sh(main, 'git log -1 --format=%s main'), 'Add b');
});

test('the log is cut back to the newest entries once it gets big', async () => {
  const { t, log } = repo();
  const old = JSON.stringify({ at: '2026-01-01T00:00:00Z', pad: 'x'.repeat(200) });
  const lines = Math.ceil(LAND_TIMES_MAX_BYTES / old.length) + 10;
  fs.writeFileSync(log, `${old}\n`.repeat(lines));
  assert.equal(await land({ ...t, check: 'true' }, capture().opts), 0);
  const kept = entries(log);
  assert.equal(kept.length, LAND_TIMES_KEEP);
  assert.equal(kept.at(-1).branch, 'thread/abcd1234');
});

// 22 Dec 2026: `tb land || tb land` checked one failed commit twice, 14
// minutes with two landings waiting behind it.
test('a commit that failed its own check is refused at once, unchecked, until it changes or --again', async () => {
  const { main, t, log } = repo();
  const ran = path.join(main, '..', 'ran');
  const check = `echo x >> ${ran}; echo 'FAIL  runner unit tests      30s  /tmp/logs/unit.log'; test -f fixed`;
  const runs = () => fs.readFileSync(ran, 'utf8').trim().split('\n').length;
  const go = async (more = {}) => {
    const c = capture();
    return { code: await land({ ...t, check }, { ...c.opts, shell: ['/bin/sh', '-c'], ...more }), said: c.err.join('\n') };
  };
  assert.equal((await go()).code, 1);
  assert.equal(runs(), 1);
  const second = await go();
  assert.equal(second.code, 1);
  assert.equal(runs(), 1, 'nothing ran');
  assert.match(second.said, /already failed this check under a minute ago \(runner unit tests\).*tb land --again/);
  assert.deepEqual(fs.readdirSync(path.join(main, '.git', 'threadbear-land-queue')).filter((f) => f.endsWith('.json')), [], 'it never joined the line');
  assert.equal(entries(log).length, 1);
  await go({ again: true });
  assert.equal(runs(), 2, '--again checks it');
  await go({ full: true });
  assert.equal(runs(), 3, 'and so does --full');
  await go({ checkHost: '' });
  assert.equal(runs(), 4, 'and asking where it runs, or for no host');
  // A new commit is checked, and lands.
  fs.writeFileSync(path.join(t.path, 'fixed'), 'x\n');
  sh(t.path, 'git add fixed && git commit -qm Fix');
  assert.equal((await go()).code, 0);
  assert.equal(sh(main, 'git log -1 --format=%s main'), 'Fix');
});

test('failedBefore counts only the commit\'s own finished check', () => {
  const log = path.join(tmpDir('failed-before-'), 'times.log');
  const now = Date.parse('2026-12-22T02:00:00Z');
  const own = { at: '2026-12-22T01:46:00Z', commit: 'c'.repeat(40), ok: false, exit: 1, failedClean: true, base: 'b'.repeat(40), check: './check.sh', steps: [{ name: 'lint', status: 'FAIL' }] };
  const says = (...rows: object[]) => {
    fs.writeFileSync(log, rows.map((r) => JSON.stringify(r)).join('\n') + '\n{"cut sho');
    return failedBefore(log, own, './check.sh', now);
  };
  assert.match(says(own)!, /^ccccccccc already failed this check 14 min ago \(lint\)/);
  assert.match(says({ ...own, at: '2026-12-21T22:00:00Z' })!, /4 hours ago/);
  for (const [why, row] of Object.entries({
    'another commit': { commit: 'd'.repeat(40) },
    'another check': { check: './check.sh --quick' },
    "a group's": { together: ['thread/x'] },
    'a run of what failed': { alone: true },
    'hosts offline': { exit: 68 },
    'hosts full': { exit: 69 },
    'stopped by a signal': { exit: 143 },
    'timed out': { exit: null },
    'on another main': { base: 'a'.repeat(40) },
    'no step named': { steps: [] },
    'files changed under it, or the host was in trouble': { failedClean: undefined },
  })) assert.equal(says({ ...own, ...row }), undefined, why);
  assert.equal(says(own, { ...own, ok: true, exit: undefined }), undefined, 'it passed since');
  assert.equal(failedBefore(path.join(path.dirname(log), 'none'), own, './check.sh', now), undefined);
  assert.equal(failedBefore(log, own, undefined, now), undefined, 'no check');
});

test('a failure that may not be the commit\'s own is checked again', async () => {
  const { main, t } = repo();
  const ran = path.join(main, '..', 'ran');
  const runs = () => fs.readFileSync(ran, 'utf8').trim().split('\n').length;
  const fail = `echo x >> ${ran}; echo 'FAIL  runner unit tests      30s  /tmp/logs/unit.log'`;
  const go = (check: string) => land({ ...t, check }, { ...capture().opts, shell: ['/bin/sh', '-c'] });
  const late = `${fail}; echo 'This check has been going for 60 minutes, waiting in line included, so it was stopped.'; exit 1`;
  assert.deepEqual([await go(late), await go(late), runs()], [1, 1, 2], 'over its time limit');
  const slow = `${fail}; echo 'limit-step: error: no output for 600 s, so it was killed.'; exit 1`;
  assert.deepEqual([await go(slow), await go(slow), runs()], [1, 1, 4], 'a step over its own');
  const dirty = `${fail}; echo x > left-behind; exit 1`;
  assert.equal(await go(dirty), 1);
  fs.rmSync(path.join(t.path, 'left-behind'));
  assert.equal(await go(dirty), 1);
  assert.equal(runs(), 6, 'files changed under it');
});
