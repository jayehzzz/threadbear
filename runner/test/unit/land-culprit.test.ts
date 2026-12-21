// tb land, finding the landing that broke a group (docs/thread-worktrees.md,
// "Finding who broke a group"). On 17 Nov a line of eleven took over four
// hours and landed nothing of the line: half of it had landed with
// --despite-red, which switched off the runs of what failed on each alone;
// main skipped the failing Swift step with nothing changed, which would
// have too; and the halving that was left kept the broken landing, at the
// front of the line, in every holder's group, each halving down to the
// holder alone and landing only that.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { land, landLimits, type LandTarget } from '../../src/worktrees.ts';
import { queueDir } from '../../src/land-queue.ts';
import { capture, commit, holdUntil, makeBranch, makeRepo, until, write } from '../helpers/worktrees-git.ts';

landLimits.goneMs = 50;

function branches(main: string, names: string[]): LandTarget[] {
  return names.map((n) => {
    const t = makeBranch(main, `${n}0000000`);
    commit(t.path, { [`${n}.txt`]: `${n}\n` }, `Add ${n}`);
    return t;
  });
}

// Writes down each run: the files it saw, the --only it was asked for and
// whether it was asked to run every step (main's run). Holds a's own check
// so the rest queue behind it. `body` decides the rest.
function recorded(root: string, body: string): string {
  return `echo "$(LC_ALL=C ls *.txt | tr '\\n' ' ')| only=\${THREADBEAR_CHECK_ONLY:-} all=\${THREADBEAR_CHECK_ALL:-}" >> '${root}/checks'; ` +
    `if test -z "\${THREADBEAR_CHECK_ONLY:-}" && test -f a.txt && ! test -f b.txt && ! test -f c.txt && ! test -f d.txt; then touch '${root}/checking'; ${holdUntil(`${root}/release`)}; fi; ` +
    body;
}
const runs = (root: string): { files: string; only: string; all: string }[] =>
  fs.readFileSync(path.join(root, 'checks'), 'utf8').trim().split('\n').map((l) => {
    const m = /^(.*)\| only=(.*) all=(.*)$/.exec(l)!;
    return { files: m[1].trim(), only: m[2], all: m[3] };
  });

async function queued(root: string, _main: string, a: LandTarget, others: { t: LandTarget; despiteRed?: boolean }[], check: string) {
  const first = land({ ...a, check }, capture().opts);
  await until(() => fs.existsSync(path.join(root, 'checking')), "a's check");
  const caps = others.map(() => capture());
  const rest = others.map((o, i) => land({ ...o.t, check }, { ...caps[i].opts, ...(o.despiteRed ? { despiteRed: true } : {}) }));
  try {
    await until(() => caps.every((c) => c.out.some((l) => l.startsWith('Waiting for another landing'))), 'the others waiting');
  } finally {
    write(root, { release: '' });
  }
  return { first: await first, codes: await Promise.all(rest), caps };
}
const said = (caps: ReturnType<typeof capture>[]): string => caps.map((c) => c.out.concat(c.err).join('\n')).join('\n---\n');

// As check.sh's Swift mock tests: run only where the mock changed (here,
// with bad.txt), or with --all; failing where bad.txt is.
const SWIFT_LIKE = 'if test -n "${THREADBEAR_CHECK_ONLY:-}"; then ' +
  'if test -f bad.txt || test "${THREADBEAR_CHECK_ALL:-}" = 1; then echo \'--only ran: "mock tests"\'; else echo \'--only ran: ""\'; fi; fi; ' +
  'if test -f bad.txt; then echo \'To run only what failed again: --only "mock tests"\'; exit 1; fi';

test('main runs what failed even where it would skip it with nothing changed, so the one that broke it is found', async () => {
  const { root, main } = makeRepo();
  const [a, b, c, d] = branches(main, ['a', 'b', 'c', 'd']);
  commit(c.path, { 'bad.txt': 'bad\n' }, 'Break the mock');
  const { first, codes, caps } = await queued(root, main, a, [{ t: b }, { t: c }, { t: d }], recorded(root, SWIFT_LIKE));
  assert.equal(first, 0);
  assert.deepEqual(codes, [0, 1, 0], said(caps));
  assert.match(caps[1].err.join('\n'), /fails on thread\/c0000000 by itself too/);
  assert.doesNotMatch(said(caps), /Checking them in smaller groups/);
  const log = fs.readFileSync(path.join(main, '.git', 'threadbear-land-times.log'), 'utf8');
  const rows = log.trim().split('\n').map((line) => JSON.parse(line));
  const batch = rows.find((r) => r.together?.length === 2);
  assert.equal(batch.togetherWaitSeconds.length, 2);
  assert.ok(batch.landingId);
  assert.ok(rows.some((r) => r.alone && r.landingId === batch.landingId && r.attempt === batch.attempt));
  // Only main's run is asked for every step; each landing's is as it would be.
  const alone = runs(root).filter((r) => r.only);
  assert.deepEqual(alone[0], { files: 'a.txt', only: 'mock tests', all: '1' });
  for (const r of alone.slice(1)) assert.equal(r.all, '', JSON.stringify(r));
  for (const n of ['b', 'd']) assert.ok(fs.existsSync(path.join(main, `${n}.txt`)), n);
});

test('a fix in the group no longer stops the search, and a broken fix is found like any other', async () => {
  const { root, main } = makeRepo();
  const [a, f, b, c] = branches(main, ['a', 'f', 'b', 'c']);
  commit(f.path, { 'bad.txt': 'bad\n' }, 'A "fix" that breaks the mock');
  const { first, codes, caps } = await queued(root, main, a, [{ t: f, despiteRed: true }, { t: b }, { t: c }], recorded(root, SWIFT_LIKE));
  assert.equal(first, 0);
  assert.deepEqual(codes, [1, 0, 0], said(caps));
  assert.match(caps[0].err.join('\n'), /fails on thread\/f0000000 by itself too/);
  assert.doesNotMatch(said(caps), /Checking them in smaller groups/);
  // a's, the group's, and the one that landed b and c: never the fix again.
  const whole = runs(root).filter((r) => !r.only).map((r) => r.files);
  assert.deepEqual(whole, ['a.txt', 'a.txt b.txt bad.txt c.txt f.txt', 'a.txt b.txt c.txt'], JSON.stringify(runs(root)));
});

test('what main fails by itself is left out, and the rest of what failed is still run on each', async () => {
  const { root, main } = makeRepo();
  const [a, b, c, d] = branches(main, ['a', 'b', 'c', 'd']);
  commit(c.path, { 'bad.txt': 'bad\n' }, 'Break the unit tests');
  // "other step" fails wherever it's run alone (main too); "unit tests"
  // fails where bad.txt is. The group's whole check fails on bad.txt.
  const body = 'if test -n "${THREADBEAR_CHECK_ONLY:-}"; then ' +
    'echo "--only ran: \\"${THREADBEAR_CHECK_ONLY}\\""; failed=""; ' +
    'if test -f bad.txt; then echo "FAIL  unit tests            1s  log"; failed="unit tests"; else echo "ok    unit tests            1s"; fi; ' +
    'case "$THREADBEAR_CHECK_ONLY" in *"other step"*) echo "FAIL  other step            1s  log"; failed="${failed:+$failed;}other step";; esac; ' +
    'if test -n "$failed"; then echo "To run only what failed again: --only \\"$failed\\""; exit 1; fi; exit 0; fi; ' +
    'if test -f bad.txt; then echo \'To run only what failed again: --only "unit tests;other step"\'; exit 1; fi';
  const { first, codes, caps } = await queued(root, main, a, [{ t: b }, { t: c }, { t: d }], recorded(root, body));
  assert.equal(first, 0);
  assert.deepEqual(codes, [0, 1, 0], said(caps));
  assert.match(said(caps), /main fails other step by itself too, so only unit tests is run on each\./);
  assert.match(caps[1].err.join('\n'), /fails on thread\/c0000000 by itself too/);
  const alone = runs(root).filter((r) => r.only);
  assert.equal(alone[0].only, 'unit tests;other step');
  for (const r of alone.slice(1)) assert.equal(r.only, 'unit tests', JSON.stringify(r));
});

test('a group halved down to its holder sets aside the one it was narrowed to, and the next holder lands without it', async () => {
  // The check names nothing to run again, so it's the halving alone. The
  // broken one is a fix, first in every group and outside the limit: as on
  // 17 Nov. Before, each holder in turn halved down to itself.
  const { root, main } = makeRepo();
  const [a, f, b, c, d] = branches(main, ['a', 'f', 'b', 'c', 'd']);
  commit(f.path, { 'bad.txt': 'bad\n' }, 'A "fix" that breaks it');
  const body = '! test -f bad.txt';
  const { first, codes, caps } = await queued(root, main, a, [{ t: f, despiteRed: true }, { t: b }, { t: c }, { t: d }], recorded(root, body));
  assert.equal(first, 0);
  assert.deepEqual(codes, [1, 0, 0, 0], said(caps));
  for (const n of ['b', 'c', 'd']) assert.ok(fs.existsSync(path.join(main, `${n}.txt`)), n);
  // Once set aside, the fix is only ever checked by itself.
  const all = runs(root).map((r) => r.files);
  const asideAt = caps.flatMap((c) => c.out).some((l) => /^Set aside to be checked by itself, as the group failed with it and passed without: thread\/f0000000\.$/.test(l));
  const withBad = all.filter((x) => x.includes('bad.txt'));
  if (asideAt) {
    assert.match(caps[0].out.join('\n'), /Checking thread\/f0000000 by itself: a group check with it and thread\/\w+ failed/);
    // After the holder's check without it, it's checked once more, by
    // itself, and the rest land in one check without it. Which comes first
    // is whichever tb takes the lock first: a busy Linux follower saw its
    // own check before the rest's, 1 run in 4 (18 Nov).
    // Halved like any other since 18 Nov (ordinaryAt), it may first be in
    // one more group with another left out with it, before it's the only
    // one left out and set aside.
    const holderAlone = all.findIndex((x, i) => i > 0 && !x.includes('bad.txt'));
    assert.ok(all.slice(holderAlone + 1).filter((x) => x.includes('bad.txt')).length <= 2, JSON.stringify(all));
    const rest = all.findLast((x) => !x.includes('bad.txt'))!;
    assert.ok(['b', 'c', 'd'].every((n) => rest.includes(`${n}.txt`)), JSON.stringify(all));
  }
  // At most: the group (fbcd), halved to two with the fix (f + one + the
  // holder), the holder and the fix, the holder alone, then the rest in one,
  // and the fix alone. Before, every later holder went through it again.
  assert.ok(all.length <= 7, JSON.stringify(all));
  assert.ok(withBad.length <= 4, JSON.stringify(all));
});

// 18 Nov: two landings that each passed feature pairing alone failed it
// together (one added a scenario, the other made verify-pairing ask every
// scenario for a tag). Groups of eight and nine failed on it at 07:01 and
// 08:03 and nothing was narrowed: each holder's tb was killed by its
// agent's two-hour command limit before the halving was written, so the
// next holder stacked the same mix again. The halving is on the entries
// before findBroken's first run now, and the pair is still split apart.
test("a failed group's halving is on everyone's entry before anything slow, and two that only fail together are split", async () => {
  const { root, main } = makeRepo();
  const [a, b, c, d] = branches(main, ['a', 'b', 'c', 'd']);
  const q = queueDir(path.join(main, '.git'));
  // Fails where b and c are both there. A run of only that (findBroken's)
  // also writes down the limits on the queue's entries as it starts.
  const body = `if test -n "\${THREADBEAR_CHECK_ONLY:-}"; then cat '${q}'/*.json 2>/dev/null | tr -d '\\n' >> '${root}/limits'; echo >> '${root}/limits'; ` +
    'echo \'--only ran: "feature pairing"\'; fi; ' +
    'if test -f b.txt && test -f c.txt; then echo \'To run only what failed again: --only "feature pairing"\'; exit 1; fi';
  const { first, codes, caps } = await queued(root, main, a, [{ t: b }, { t: c }, { t: d }], recorded(root, body));
  assert.equal(first, 0);
  // Whichever of b and c lands first, the other then fails on that main by
  // itself and is told so; d lands.
  assert.deepEqual(codes.filter((x) => x === 1).length, 1, said(caps));
  assert.equal(codes[2], 0, said(caps));
  assert.ok(fs.existsSync(path.join(main, 'd.txt')));
  assert.notEqual(fs.existsSync(path.join(main, 'b.txt')), fs.existsSync(path.join(main, 'c.txt')));
  assert.match(said(caps), /Each of them passes it alone/);
  // While main and each landing were run alone after the first failed group
  // (holder and two others), the two others already had a limit of 2 there.
  const first3 = fs.readFileSync(path.join(root, 'limits'), 'utf8').trim().split('\n')[0];
  const limits = [...first3.matchAll(/"limit":(\d+)/g)].map((m) => Number(m[1]));
  assert.deepEqual(limits, [2, 2], first3);
});

// The same day most of the line had landed with --despite-red (GitHub's
// desktop workflow was red), and fixes ride in every group outside the
// limit, so the halving couldn't split a pair of them: only drop them all,
// then check each by itself. Once main passes what failed, they're halved
// like any other.
