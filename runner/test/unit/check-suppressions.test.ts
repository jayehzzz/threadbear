// check.sh's "lint suppressions" step (scripts/check-suppressions.mjs): a
// count in eslint-suppressions.json that a change raised, or an entry it
// added, has to be what ESLint finds. "Don't hand-edit it" was a line of
// AGENTS.md only, and with the line taken out 4 runs of 5 bumped a count in
// the JSON (runner/evals/repo-rules, 10 Dec 2026). A count above the real
// number is slack the next problems hide in.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir } from '../helpers/tmp.ts';
// @ts-expect-error: a plain .mjs script, no types
import { parseSuppressions, raisedEntries, report, wrongCounts } from '../../../scripts/check-suppressions.mjs';
// @ts-expect-error: a plain .mjs script, no types
import { mergeSuppressions } from '../../../scripts/merge-suppressions.mjs';

const ROOT = path.join(import.meta.dirname, '..', '..', '..');
const SCRIPT = path.join(ROOT, 'scripts', 'check-suppressions.mjs');

type Counts = Record<string, Record<string, number>>;
type Finding = { file: string; rule: string; was: number; count: number; real: number };
const text = (c: Counts) =>
  JSON.stringify(Object.fromEntries(Object.entries(c).map(([f, rules]) => [f, Object.fromEntries(Object.entries(rules).map(([r, count]) => [r, { count }]))])), null, 2);
const supp = (c: Counts) => parseSuppressions(text(c));
const wrong = (base: Counts, now: Counts, real: Counts): Finding[] => wrongCounts(supp(base), supp(now), real);

const BASE: Counts = { 'a.ts': { x: 3 }, 'b.ts': { x: 2, y: 1 } };

test('check-suppressions: only what rose is looked at, and it has to be the real count', () => {
  // Unchanged and lowered counts aren't looked at, whatever the code has:
  // one left too high after a fix is tolerated (--pass-on-unpruned-suppressions).
  assert.deepEqual(raisedEntries(supp(BASE), supp(BASE)), []);
  assert.deepEqual(wrong(BASE, { 'a.ts': { x: 1 }, 'b.ts': { x: 2 } }, {}), []);
  // Raised to what ESLint finds, as --suppress-rule writes it: fine.
  assert.deepEqual(wrong(BASE, { ...BASE, 'a.ts': { x: 5 } }, { 'a.ts': { x: 5 } }), []);
  // Raised past it: slack. Raised short of it fails too (the lint itself would).
  assert.deepEqual(wrong(BASE, { ...BASE, 'a.ts': { x: 5 } }, { 'a.ts': { x: 4 } }), [{ file: 'a.ts', rule: 'x', was: 3, count: 5, real: 4 }]);
  assert.deepEqual(wrong(BASE, { ...BASE, 'a.ts': { x: 4 } }, { 'a.ts': { x: 6 } }), [{ file: 'a.ts', rule: 'x', was: 3, count: 4, real: 6 }]);
  // A new rule in a file, and a new file: each needs its problems to be there.
  assert.deepEqual(wrong(BASE, { ...BASE, 'a.ts': { x: 3, z: 2 }, 'c.ts': { x: 1 } }, { 'a.ts': { x: 3, z: 2 } }), [{ file: 'c.ts', rule: 'x', was: 0, count: 1, real: 0 }]);
  // The other entries of a file that was linted aren't held to it.
  assert.deepEqual(wrong(BASE, { 'a.ts': { x: 3 }, 'b.ts': { x: 3, y: 1 } }, { 'b.ts': { x: 3 } }), []);
});

test('check-suppressions: a merge by count of two branches that each recorded problems holds', () => {
  const merged = (base: Counts, ours: Counts, theirs: Counts) => parseSuppressions(mergeSuppressions(text(base), text(ours), text(theirs)));
  // Main recorded two more in a.ts and the thread one more: 3 + 2 + 1, and
  // the rebased code has all six. The check, against main's 5, sees 6 of 6.
  const main = { ...BASE, 'a.ts': { x: 5 } };
  const now = merged(BASE, main, { ...BASE, 'a.ts': { x: 4 } });
  assert.equal(now['a.ts'].x.count, 6);
  assert.deepEqual(wrongCounts(supp(main), now, { 'a.ts': { x: 6 } }), []);
  // Main fixed two and pruned, the thread recorded one: 3 - 2 + 1.
  const pruned = { ...BASE, 'a.ts': { x: 1 } };
  const after = merged(BASE, pruned, { ...BASE, 'a.ts': { x: 4 } });
  assert.deepEqual(wrongCounts(supp(pruned), after, { 'a.ts': { x: 2 } }), []);
  // Both fixed some, whichever landed first: the merge takes the larger
  // fix, so the count is never above main's and never reads as raised.
  // (It took the smaller until 10 Dec 2026: base 3, main pruned to 1, the
  // thread to 2, merged 2, and a branch that had only fixed things was
  // stopped for a count "raised" from 1 to 2 with nothing left in the code.)
  for (const [mains, threads] of [[1, 2], [2, 1], [2, 2]] as const) {
    const landed = { ...BASE, 'a.ts': { x: mains } };
    const both = merged(BASE, landed, { ...BASE, 'a.ts': { x: threads } });
    assert.ok(both['a.ts'].x.count <= mains, `main ${mains}, thread ${threads}`);
    assert.deepEqual(raisedEntries(supp(landed), both), [], `main ${mains}, thread ${threads}`);
    assert.deepEqual(wrongCounts(supp(landed), both, { 'a.ts': { x: 0 } }), []);
  }
  // The one way a clean branch is stopped: main fixed two and left its count
  // (5 written, 3 real), while the thread recorded one more (6). Rebased, 6
  // is written and 4 are there. It says so, with the command that sets it right.
  const slack = wrongCounts(supp(main), merged(main, main, { ...main, 'a.ts': { x: 6 } }), { 'a.ts': { x: 4 } });
  assert.deepEqual(slack, [{ file: 'a.ts', rule: 'x', was: 5, count: 6, real: 4 }]);
  assert.match(report(slack), /npx eslint a\.ts --prune-suppressions/);
});

test('check-suppressions: the message names the file, the rule, both counts and how the file is changed', () => {
  const said: string = report([
    { file: 'runner/src/a.ts', rule: '@typescript-eslint/no-explicit-any', was: 3, count: 5, real: 4 },
    { file: 'web/src/b.ts', rule: 'no-var', was: 0, count: 1, real: 2 },
    { file: 'web/src/gone.ts', rule: 'no-var', was: 0, count: 1, real: 0, gone: true },
  ]);
  assert.match(said, /runner\/src\/a\.ts {2}@typescript-eslint\/no-explicit-any: 5 written \(was 3\), ESLint finds 4\n {4}npx eslint runner\/src\/a\.ts --prune-suppressions/);
  assert.match(said, /web\/src\/b\.ts {2}no-var: 1 written \(a new entry\), ESLint finds 2\n {4}fix what was added, or: npx eslint web\/src\/b\.ts --suppress-rule no-var/);
  assert.match(said, /web\/src\/gone\.ts .*\n {4}the file isn't in the checkout/);
  assert.match(said, /Don't edit eslint-suppressions\.json by hand/);
  assert.match(said, /npx eslint <file> --suppress-rule <rule>/);
  assert.match(said, /npx eslint <file> --prune-suppressions/);
  assert.match(said, /Fixing the problem is better than recording it\./);
});

test("check-suppressions: a file that isn't what ESLint writes is refused, and the real one passes", () => {
  for (const [bad, why] of [
    ['', /isn't JSON/], ['{ "a.ts": ', /isn't JSON/], ['[]', /an object of files/], ['{"a.ts": 3}', /an object of rules/],
    ['{"a.ts": {"x": 3}}', /"a\.ts" "x" should be \{ "count"/], ['{"a.ts": {"x": {"count": 0}}}', /above 0/],
    ['{"a.ts": {"x": {"count": 1.5}}}', /whole number/], ['{"a.ts": {"x": {"count": "2"}}}', /whole number/],
    ['{"a.ts": {"x": {"count": 2, "why": "mine"}}}', /should be \{ "count"/],
  ] as const) assert.throws(() => parseSuppressions(bad), why, bad);
  assert.doesNotThrow(() => parseSuppressions(fs.readFileSync(path.join(ROOT, 'eslint-suppressions.json'), 'utf8')));
});

// The whole script, on a small project with a config of its own and git
// history: ESLint is this checkout's, run in that project.
const eslintHere = fs.existsSync(path.join(ROOT, 'node_modules', 'eslint', 'package.json'));
test('check-suppressions: the script, against where a branch left main, with ESLint really run', { skip: !eslintHere && "the root's packages aren't installed here" }, () => {
  const dir = fs.realpathSync(tmpDir('check-suppressions-'));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@t' };
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, env, encoding: 'utf8', stdio: 'pipe' });
  const write = (name: string, body: string) => fs.writeFileSync(path.join(dir, name), body);
  const record = (c: Counts) => write('eslint-suppressions.json', text(c));
  const run = (...args: string[]) => spawnSync(process.execPath, [SCRIPT, '--root', dir, ...args], { env, encoding: 'utf8' });

  write('eslint.config.mjs', "export default [{ files: ['**/*.js'], rules: { 'no-var': 'error', 'no-debugger': 'error' } }];\n");
  write('a.js', 'var one = 1;\nexport default one;\n');
  write('b.js', 'export default 2;\n');
  record({ 'a.js': { 'no-var': 1 } });
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-qm', 'base');
  git('checkout', '-qb', 'thread/x');

  // Nothing raised: passes without a lint.
  const same = run();
  assert.equal(same.status, 0, same.stdout + same.stderr);
  assert.match(same.stdout, /no count raised, nothing to check/);

  // One more problem in a.js, and the count bumped by hand to one too many;
  // an entry for a file with no such problem; committed, as a landing's is.
  write('a.js', 'var one = 1;\nvar two = 2;\nexport default one + two;\n');
  record({ 'a.js': { 'no-var': 3 }, 'b.js': { 'no-debugger': 1 } });
  git('commit', '-qam', 'by hand');
  const by = run();
  assert.equal(by.status, 1, by.stdout + by.stderr);
  assert.match(by.stdout, /a\.js {2}no-var: 3 written \(was 1\), ESLint finds 2/);
  assert.match(by.stdout, /b\.js {2}no-debugger: 1 written \(a new entry\), ESLint finds 0/);
  assert.match(by.stdout, /Don't edit eslint-suppressions\.json by hand/);

  // Main is the branch. A tag called main on this tip is what a bare `main`
  // means to git, and made HEAD its own base, so the raise went unseen.
  git('tag', 'main', 'HEAD');
  const tagged = run();
  assert.equal(tagged.status, 1, tagged.stdout + tagged.stderr);
  assert.match(tagged.stdout, /a\.js {2}no-var: 3 written \(was 1\), ESLint finds 2/);
  git('tag', '-d', 'main');
  // No main branch at all: nothing to hold the counts against, which fails
  // and says so, where passing would wave a changed file through.
  git('branch', '-m', 'main', 'trunk');
  const none = run();
  assert.equal(none.status, 1, none.stdout + none.stderr);
  assert.match(none.stdout, /counts can't be checked: this checkout has no main branch/);
  assert.match(none.stdout, /--base <commit>/);
  const nowhere = path.join(dir, 'nowhere.json');
  assert.equal(run('--write-base', nowhere).status, 1);
  assert.equal(fs.existsSync(nowhere), false, 'no base written when there is none');
  assert.match(run('--base', 'trunk').stdout, /a\.js {2}no-var: 3 written \(was 1\), ESLint finds 2/, 'and with the commit named it looks');
  git('branch', '-m', 'trunk', 'main');

  // What `eslint a.js --suppress-rule no-var` writes passes, uncommitted too.
  record({ 'a.js': { 'no-var': 2 } });
  const right = run();
  assert.equal(right.status, 0, right.stdout + right.stderr);
  assert.match(right.stdout, /1 raised count matches what ESLint finds \(1 file linted\)/);

  // A check host's copy has no history: the base comes as a file, which
  // --write-base makes on the Mac that has it.
  const base = path.join(dir, 'base.json');
  assert.equal(run('--write-base', base).status, 0);
  assert.equal(fs.readFileSync(base, 'utf8'), text({ 'a.js': { 'no-var': 1 } }));
  record({ 'a.js': { 'no-var': 4 } });
  const host = run('--base-file', base);
  assert.equal(host.status, 1, host.stdout + host.stderr);
  assert.match(host.stdout, /a\.js {2}no-var: 4 written \(was 1\), ESLint finds 2/);
  // A base that was to come with the copy and didn't is a failure, never
  // "nothing to compare": check-remote.sh takes any file of that name out
  // of the copy, so this is what a base that wasn't sent comes to.
  const unsent = run('--base-file', path.join(dir, 'not-sent.json'));
  assert.equal(unsent.status, 1, unsent.stdout + unsent.stderr);
  assert.match(unsent.stdout, /didn't come with this copy of the checkout, so its counts can't be checked here/);
  // And GitHub's run names the commit to hold it against.
  assert.match(run('--base', 'main').stdout, /a\.js {2}no-var: 4 written \(was 1\), ESLint finds 2/);

  // Mangled by hand: said as that, before any lint.
  write('eslint-suppressions.json', '{ "a.js": { "no-var": 2 } }');
  const mangled = run();
  assert.equal(mangled.status, 1);
  assert.match(mangled.stdout, /isn't what ESLint writes: "a\.js" "no-var" should be \{ "count"/);
});
