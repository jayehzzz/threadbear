// tb land, when a group's check fails (docs/thread-worktrees.md, "Finding
// who broke a group"): in the four days to 17 Nov about a third of branches
// reached the line already broken, and each took its group's check down
// with it, then one whole check per halving to find. Now what failed is run
// on each landing by itself first, which names the broken ones in one pass.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { land, landLimits, type LandTarget } from '../../src/worktrees.ts';
import { LAND_TIMES_FILE, typicalCheckSeconds, waiting } from '../../src/land-queue.ts';
import { passedLandCheck } from '../../src/update.ts';
import { capture, commit, holdUntil, makeBranch, makeRepo, sh, until, write } from '../helpers/worktrees-git.ts';

// A waiting landing looks for having been left out this often.
landLimits.goneMs = 50;

const SAID = 'To run only what failed again: --only "unit tests=test/unit/x.test.ts"';

// A check that writes down the files it saw and whether it was asked for
// only what failed, holds the first landing (a.txt alone) until the test
// lets it go so the rest queue up, and fails as `fails` says: a shell test
// that's true when this checkout is broken. `alone` is what a run of only
// what failed does instead, when that differs. Asked for only what failed,
// it says it ran it, as check.sh does (`ranIf`: only where that's true).
function check(root: string, fails: string, alone = '', ranIf = 'true'): string {
  const failing = `echo '${SAID}'; exit 1`;
  // LC_ALL=C: a Linux check host's locale sorts bad.txt before b.txt,
  // where the expected lists below (and a Mac) have it after (17 Nov: every
  // landing's check failed on cloud and tinker-desk for hours over it).
  return `echo "$(LC_ALL=C ls *.txt | tr '\\n' ' ')| only=\${THREADBEAR_CHECK_ONLY:-} host=\${THREADBEAR_CHECK_HOST_ONLY:-}" >> '${root}/checks'; ` +
    `if test -z "\${THREADBEAR_CHECK_ONLY:-}" && test -f a.txt && ! test -f b.txt; then touch '${root}/checking'; ${holdUntil(`${root}/release`)}; fi; ` +
    `if test -n "\${THREADBEAR_CHECK_ONLY:-}"; then if ${ranIf}; then echo '--only ran: "unit tests"'; else echo '--only ran: ""'; fi; ${alone || 'true'}; fi; ` +
    `if ${fails}; then ${failing}; fi`;
}

function branches(main: string, names: string[]): LandTarget[] {
  return names.map((n) => {
    const t = makeBranch(main, `${n}0000000`);
    commit(t.path, { [`${n}.txt`]: `${n}\n` }, `Add ${n}`);
    return t;
  });
}

// a lands first while the others queue behind it; they're then one group.
async function queued(root: string, _main: string, a: LandTarget, others: LandTarget[], cmd: string) {
  const first = land({ ...a, check: cmd }, capture().opts);
  await until(() => fs.existsSync(path.join(root, 'checking')), "a's check");
  const caps = others.map(() => capture());
  const rest = others.map((t, i) => land({ ...t, check: cmd }, caps[i].opts));
  try {
    await until(() => caps.every((c) => c.out.some((l) => l.startsWith('Waiting for another landing'))), 'the others waiting');
  } finally {
    write(root, { release: '' });
  }
  return { first, rest, caps };
}

// How many times a holder went looking for who broke its group.
const rounds = (caps: ReturnType<typeof capture>[]): number => caps.flatMap((c) => c.out).filter((l) => l.startsWith('Running only what failed')).length;
const said = (caps: ReturnType<typeof capture>[]): string => caps.map((c) => c.out.concat(c.err).join('\n')).join('\n---\n');
const checks = (root: string): { files: string[]; only: string; host: string }[] =>
  fs.readFileSync(path.join(root, 'checks'), 'utf8').trim().split('\n').map((l) => {
    const m = /^(.*)\| only=(.*) host=(.*)$/.exec(l)!;
    return { files: m[1].trim().split(' '), only: m[2], host: m[3] };
  });

test('the landing that broke a group is found by running what failed on each alone, and the rest land in the next check', async () => {
  const { root, main } = makeRepo();
  const [a, b, c, d] = branches(main, ['a', 'b', 'c', 'd']);
  commit(c.path, { 'bad.txt': 'bad\n' }, 'Break it');
  const { first, rest, caps } = await queued(root, main, a, [b, c, d], check(root, 'test -f bad.txt'));
  assert.equal(await first, 0);
  assert.deepEqual(await Promise.all(rest), [0, 1, 0], said(caps));
  for (const n of ['a', 'b', 'd']) assert.ok(fs.existsSync(path.join(main, `${n}.txt`)), n);
  assert.ok(!fs.existsSync(path.join(main, 'bad.txt')));
  // c hears it was its own, with that run's output, and how to go on.
  const cSaid = caps[1].err.join('\n');
  assert.match(cSaid, /The check failed with 3 landings together, and what failed in it fails on thread\/c0000000 by itself too/);
  assert.match(cSaid, /To run only what failed again/);
  assert.match(cSaid, /Fix it, commit, and run tb land again\./);
  assert.equal(sh(c.path, 'git rev-parse --abbrev-ref HEAD'), c.branch);
  assert.equal(sh(c.path, 'git status --porcelain'), '');
  // No halving: a's check, the group's, and one more for the two that passed.
  assert.doesNotMatch(said(caps), /Checking them in smaller groups/);
  const all = checks(root);
  const whole = all.filter((x) => !x.only);
  assert.deepEqual(whole.map((x) => x.files.join(' ')), ['a.txt', 'a.txt b.txt bad.txt c.txt d.txt', 'a.txt b.txt d.txt'], JSON.stringify(all));
  // Main first, then each of the three alone on it, asked for only what
  // failed, on a host or nowhere.
  const alone = all.filter((x) => x.only);
  assert.deepEqual(alone[0].files, ['a.txt']);
  assert.deepEqual(alone.map((x) => x.files.join(' ')).sort(), ['a.txt', 'a.txt b.txt', 'a.txt bad.txt c.txt', 'a.txt d.txt']);
  for (const x of alone) assert.deepEqual([x.only, x.host], ['unit tests=test/unit/x.test.ts', '1']);
  assert.deepEqual(waiting(path.join(main, '.git')), [], 'nobody left in the line');
  // Those runs are in a checkout of tb land's own, which is no worktree.
  assert.ok(fs.existsSync(path.join(main, '.git', 'threadbear-land-alone', '.git')));
  assert.doesNotMatch(sh(main, 'git worktree list'), /threadbear-land-alone/);
});

test("a run of only what failed is never taken for a check: not by the updater, nor for how long checks take", async () => {
  const { root, main } = makeRepo();
  const [a, b, c] = branches(main, ['a', 'b', 'c']);
  commit(c.path, { 'bad.txt': 'bad\n' }, 'Break it');
  const { first, rest, caps } = await queued(root, main, a, [b, c], check(root, 'test -f bad.txt'));
  assert.equal(await first, 0);
  assert.deepEqual(await Promise.all(rest), [0, 1], said(caps));
  const file = path.join(main, '.git', LAND_TIMES_FILE);
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
  const alone = lines.filter((l) => l.alone);
  assert.equal(alone.length, 3, 'main and the two of them');
  for (const l of alone) {
    assert.equal(typeof l.passed, 'boolean');
    for (const k of ['ok', 'check', 'intact']) assert.ok(!(k in l), `${k} in ${JSON.stringify(l)}`);
    assert.equal(passedLandCheck(file, String(l.commit)), undefined);
  }
  // The same lines with nothing else in the file say nothing about a check's time.
  const only = path.join(root, 'alone-only.log');
  fs.writeFileSync(only, alone.map((l) => JSON.stringify(l)).join('\n') + '\n');
  assert.equal(typicalCheckSeconds(only), undefined);
});

test('two broken landings in one group are both left out after one round', async () => {
  const { root, main } = makeRepo();
  const [a, b, c, d, e] = branches(main, ['a', 'b', 'c', 'd', 'e']);
  commit(b.path, { 'bad-b.txt': 'bad\n' }, 'Break it');
  commit(d.path, { 'bad-d.txt': 'bad\n' }, 'Break it too');
  const { first, rest, caps } = await queued(root, main, a, [b, c, d, e], check(root, 'ls bad-*.txt >/dev/null 2>&1'));
  assert.equal(await first, 0);
  assert.deepEqual(await Promise.all(rest), [1, 0, 1, 0], said(caps));
  for (const i of [0, 2]) assert.match(caps[i].err.join('\n'), /by itself too/);
  const whole = checks(root).filter((x) => !x.only).map((x) => x.files.join(' '));
  assert.deepEqual(whole, ['a.txt', 'a.txt b.txt bad-b.txt bad-d.txt c.txt d.txt e.txt', 'a.txt c.txt e.txt']);
  assert.doesNotMatch(said(caps), /Checking them in smaller groups/);
});

test('one left out while it waits stops waiting and says why, before the next check is over', async () => {
  const { root, main } = makeRepo();
  const [a, b, c, d] = branches(main, ['a', 'b', 'c', 'd']);
  commit(c.path, { 'bad.txt': 'bad\n' }, 'Break it');
  // The check of the two that passed is held until c has heard.
  const cmd = check(root, 'test -f bad.txt') +
    `; if test -z "\${THREADBEAR_CHECK_ONLY:-}" && test -f b.txt && test -f d.txt; then touch '${root}/second'; ${holdUntil(`${root}/release2`)}; fi`;
  const { first, rest, caps } = await queued(root, main, a, [b, c, d], cmd);
  assert.equal(await first, 0);
  try {
    await until(() => fs.existsSync(path.join(root, 'second')), 'the check of b and d');
    assert.equal(await rest[1], 1, said(caps));
    assert.match(caps[1].err.join('\n'), /by itself too/);
    assert.ok(!fs.existsSync(path.join(main, 'b.txt')) || !fs.existsSync(path.join(main, 'd.txt')), 'the others were still being checked');
  } finally {
    write(root, { release2: '' });
  }
  assert.deepEqual(await Promise.all(rest), [0, 1, 0], said(caps));
});

test('when each passes what failed alone, the group is halved as before', async () => {
  const { root, main } = makeRepo();
  const [a, b, c, d] = branches(main, ['a', 'b', 'c', 'd']);
  // b and c only fail together.
  const { first, rest, caps } = await queued(root, main, a, [b, c, d], check(root, 'test -f b.txt && test -f c.txt'));
  assert.equal(await first, 0);
  const codes = await Promise.all(rest);
  assert.match(said(caps), /Each of them passes it alone/);
  assert.match(said(caps), /Checking them in smaller groups/);
  // Whichever of b and c comes second is refused, on a main with the other
  // (by its own check, or alone in a later group: by then it does fail alone).
  assert.equal(codes[2], 0, said(caps));
  assert.deepEqual([codes[0], codes[1]].sort(), [0, 1], said(caps));
  assert.ok(fs.existsSync(path.join(main, 'd.txt')));
  // The first round ran all three alone, on a main with neither b nor c, and
  // each passed; that landing then halves, and never runs them alone again.
  const firstRound = checks(root).filter((x) => x.only).slice(0, 4).map((x) => x.files.join(' ')).sort();
  assert.deepEqual(firstRound, ['a.txt', 'a.txt b.txt', 'a.txt c.txt', 'a.txt d.txt']);
  const holder = caps.find((x) => x.out.some((l) => /Each of them passes it alone/.test(l)))!;
  assert.equal(holder.out.filter((l) => l.startsWith('Running only what failed')).length, 1);
});

test('when main fails what failed too, nobody is blamed for it', async () => {
  const { root, main } = makeRepo();
  const [a, b, c, d] = branches(main, ['a', 'b', 'c', 'd']);
  commit(c.path, { 'bad.txt': 'bad\n' }, 'Break it');
  // Run alone, what failed fails everywhere, main included.
  const { first, rest, caps } = await queued(root, main, a, [b, c, d], check(root, 'test -f bad.txt', `echo '${SAID}'; exit 1`));
  assert.equal(await first, 0);
  assert.deepEqual(await Promise.all(rest), [0, 1, 0], said(caps));
  assert.doesNotMatch(said(caps), /by itself too|Left out/);
  assert.match(said(caps), /Checking them in smaller groups/);
  assert.match(caps[1].err.join('\n'), /^The check failed \(exit 1\), so main wasn't touched/);
  // Main is run first, and that's the end of it: one run for each time a
  // failed group was looked at, and none of a landing alone.
  const alone = checks(root).filter((x) => x.only);
  assert.deepEqual(alone[0].files, ['a.txt']);
  assert.equal(alone.length, rounds(caps), JSON.stringify(alone));
});

test("when main didn't run what failed (exit 0 with the step skipped), that's no pass, and nobody is blamed", async () => {
  const { root, main } = makeRepo();
  const [a, b, c, d] = branches(main, ['a', 'b', 'c', 'd']);
  commit(c.path, { 'bad.txt': 'bad\n' }, 'Break it');
  // As check.sh's Swift steps: skipped on main with nothing changed, and
  // here run only where the broken change is.
  const { first, rest, caps } = await queued(root, main, a, [b, c, d], check(root, 'test -f bad.txt', '', 'test -f bad.txt'));
  assert.equal(await first, 0);
  assert.deepEqual(await Promise.all(rest), [0, 1, 0], said(caps));
  assert.doesNotMatch(said(caps), /by itself too|Left out/);
  assert.match(said(caps), /Checking them in smaller groups/);
  const alone = checks(root).filter((x) => x.only);
  assert.deepEqual(alone[0].files, ['a.txt']);
  assert.equal(alone.length, rounds(caps), JSON.stringify(alone));
});
