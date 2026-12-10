// The mutation-testing tool (runner/scripts/mutate.ts): which bugs it plants
// and where it won't, that a planted bug is one edit that goes back cleanly,
// which test files it runs for a module, and how it scores. The last test
// runs the whole loop on a tiny stand-in checkout.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseSync } from 'oxc-parser';
import {
  applyMutant, buildReverseGraph, countOutcomes, formatReport, getFileKey, isGlue, listMutants, listNewSurvivors, listTargets, mergeTimes, pickTests, runMutation,
  sampleMutants, type FileResult, type Mutant, type State,
} from '../../scripts/mutate.ts';
import { tmpDir } from '../helpers/tmp.ts';

// "kind original -> replacement" for each mutant, in the order given.
const show = (mutants: Mutant[]) => mutants.map((m) => `${m.kind} ${m.original} -> ${m.replacement}`);
const mutantsOf = (src: string) => show(listMutants(src, 'x.ts').mutants);

test('comparisons, arithmetic and && / || each get one swap', () => {
  assert.deepEqual(mutantsOf('const a = x === y;'), ['comparison === -> !==']);
  assert.deepEqual(mutantsOf('const a = x != y;'), ['comparison != -> ==']);
  assert.deepEqual(mutantsOf('const a = [x < y, x <= y, x > y, x >= y];'), ['comparison < -> <=', 'comparison <= -> <', 'comparison > -> >=', 'comparison >= -> >']);
  assert.deepEqual(mutantsOf('const a = [x + y, x - y, x * y, x / y, x % y];'), ['arithmetic + -> -', 'arithmetic - -> +', 'arithmetic * -> /', 'arithmetic / -> *', 'arithmetic % -> *']);
  assert.deepEqual(mutantsOf('n += x; n -= x; n++; n--;'), ['arithmetic += -> -=', 'arithmetic -= -> +=', 'arithmetic ++ -> --', 'arithmetic -- -> ++']);
  assert.deepEqual(mutantsOf('const a = x && y; const b = x || y; const c = x ?? y;'), ['logical && -> ||', 'logical || -> &&']);
  // Joining text isn't arithmetic: `'a' - b` is only ever NaN.
  assert.deepEqual(mutantsOf("const a = 'id-' + x; const b = `${x}` + y; s += 'x';"), []);
  // `in` and `instanceof` are left alone.
  assert.deepEqual(mutantsOf('const a = k in o; const b = e instanceof Error;'), []);
});

test('an if or ternary condition is negated, unless swapping its === says the same', () => {
  assert.deepEqual(mutantsOf('if (ready(x)) go();'), ['condition ready(x) -> !(ready(x))']);
  assert.deepEqual(mutantsOf('const a = ok ? x : y;'), ['condition ok -> !(ok)']);
  assert.deepEqual(mutantsOf('if (a < b) go();'), ['condition a < b -> !(a < b)', 'comparison < -> <=']);
  assert.deepEqual(mutantsOf('if (a === b) go();'), ['comparison === -> !==']);
  // Loop conditions aren't negated: that's a hang or a loop that never runs.
  assert.deepEqual(mutantsOf('while (more()) step();'), []);
});

test('true and false flip, small whole numbers move by one, and bigger ones are left', () => {
  assert.deepEqual(mutantsOf('const a = true; const b = false;'), ['boolean true -> false', 'boolean false -> true']);
  assert.deepEqual(mutantsOf('const a = [0, 1, 2, 10];'), ['number 0 -> 1', 'number 1 -> 0', 'number 2 -> 3', 'number 10 -> 11']);
  assert.deepEqual(mutantsOf('const a = [11, 5000, 1.5, 0x10, 2n, 1_0];'), []);
  assert.deepEqual(mutantsOf('const a = s.slice(0, -1);'), ['number 0 -> 1', 'number 1 -> 0']);
});

test('a guarded return, continue or throw is taken out; a function\'s last return is not', () => {
  assert.deepEqual(mutantsOf('function f(x) { if (bad(x)) return; go(x); }'), ['condition bad(x) -> !(bad(x))', 'early-exit return; -> ;']);
  assert.deepEqual(mutantsOf('function f(x) { if (bad(x)) { note(x); throw err; } return go(x); }'), ['condition bad(x) -> !(bad(x))', 'early-exit throw err; -> ;']);
  assert.deepEqual(mutantsOf('for (const k of ks) { if (skip(k)) continue; go(k); }'), ['condition skip(k) -> !(skip(k))', 'early-exit continue; -> ;']);
  assert.deepEqual(mutantsOf('function f(x) { if (a(x)) return go(x); else return stop(x); }'),
    ['condition a(x) -> !(a(x))', 'early-exit return go(x); -> ;', 'early-exit return stop(x); -> ;']);
  assert.deepEqual(mutantsOf('function f(x) { return go(x); }'), []);
});

test('a string is emptied only where its value decides something', () => {
  assert.deepEqual(mutantsOf("const a = kind === 'user';"), ['comparison === -> !==', "string 'user' -> ''"]);
  assert.deepEqual(mutantsOf("switch (k) { case 'a': go(); }"), ["string 'a' -> ''"]);
  assert.deepEqual(mutantsOf("const a = u.startsWith('http:') || s.includes(\"@\");"), ["string 'http:' -> ''", 'logical || -> &&', 'string "@" -> \'\'']);
  assert.deepEqual(mutantsOf("const ALLOWED = ['https:', 'http:'];"), ["string 'https:' -> ''", "string 'http:' -> ''"]);
  // Not: a value handed on, an object's key, a typeof check's word, an empty string, a template.
  assert.deepEqual(mutantsOf("const a = 'title'; const o = { 'k': go('v') }; const e = s === ''; const t = k === `x`;"), ['comparison === -> !==', 'comparison === -> !==']);
  assert.deepEqual(mutantsOf("const a = typeof x === 'string';"), ['comparison === -> !==']);
});

test('types, imports, enums and log and error messages are never mutated', () => {
  assert.deepEqual(mutantsOf("import { a } from './a.ts'; export { b } from './b.ts'; const c = await import('./c.ts');"), []);
  assert.deepEqual(mutantsOf("type T = { on: true; n: 1; kind: 'a' | 'b' }; interface I { ok: false } enum E { A = 1 }"), []);
  assert.deepEqual(mutantsOf("function f(x: 1 | 2 = 1): x is 1 { return (x as 1) === 1; }"), ['number 1 -> 0', 'comparison === -> !==', 'number 1 -> 0']);
  assert.deepEqual(mutantsOf("console.log('n', n + 1, n === 0); log.warn(`x ${a - b}`); this.log.info('a' + (b * 2)); logger.debug(x || y);"), []);
  assert.deepEqual(mutantsOf("throw new Error('took ' + (ms / 1000) + ' s'); const e = new RpcError(1, a && b);"), []);
  // What isn't a message still counts beside one.
  assert.deepEqual(mutantsOf("if (n > 3) throw new Error('too many');"), ['condition n > 3 -> !(n > 3)', 'comparison > -> >=', 'number 3 -> 4', "early-exit throw new Error('too many'); -> ;"]);
});

test('// mutate: skip <why> leaves out its own line, or the statement under it; with no reason it does nothing', () => {
  const trailing = listMutants('const a = x < y; // mutate: skip the two ends are the same value here\nconst b = x > y;\n', 'x.ts');
  assert.deepEqual(show(trailing.mutants), ['comparison > -> >=']);
  assert.deepEqual(trailing.problems, []);
  const above = listMutants('// mutate: skip a table of words, each pinned by its own test\nfunction f(x) {\n  if (x === 1) return 2;\n  return 3;\n}\nconst b = x > y;\n', 'x.ts');
  assert.deepEqual(show(above.mutants), ['comparison > -> >=']);
  // skip(kind, kind) leaves out only those kinds, so the line's other mutants still count.
  assert.deepEqual(show(listMutants('function f() { if (a < b) return 1; } // mutate: skip(comparison, number) the ends are equal here\n', 'x.ts').mutants),
    ['condition a < b -> !(a < b)', 'early-exit return 1; -> ;']);
  assert.deepEqual(listMutants('const a = x < y; // mutate: skip(comparisons) a typo\n', 'src/x.ts').problems, ['src/x.ts:1: "mutate: skip(comparisons)" names no kind of mutant, so it was not skipped']);
  const bare = listMutants('// mutate: skip\nconst a = x < y;\n', 'src/x.ts');
  assert.deepEqual(show(bare.mutants), ['comparison < -> <=']);
  assert.deepEqual(bare.problems, ['src/x.ts:1: "mutate: skip" needs the reason after it, so it was not skipped']);
  // A file that doesn't parse has no mutants, and says so.
  const broken = listMutants('const = ;', 'src/x.ts');
  assert.equal(broken.mutants.length, 0);
  assert.match(broken.problems[0] ?? '', /^src\/x\.ts:1: doesn't parse/);
});

const SAMPLE = `// 😀 astral characters before the code: spans are by UTF-16 offset
export function clamp(n: number, lo = 0, hi = 10): number {
  const label = '😀é';
  if (n < lo || label === 'x') return lo;
  for (const k of [1, 2]) {
    if (k > n) continue;
  }
  return n > hi ? hi : n - 0;
}
`;

test('each mutant is one edit of its span: the rest of the file is untouched, it still parses, and it goes back', () => {
  const { mutants } = listMutants(SAMPLE, 'x.ts');
  assert.ok(mutants.length >= 12, `${mutants.length} mutants`);
  for (const m of mutants) {
    assert.equal(SAMPLE.slice(m.start, m.end), m.original, `${m.kind} at ${m.line}:${m.column}`);
    const mutated = applyMutant(SAMPLE, m);
    assert.notEqual(mutated, SAMPLE);
    assert.equal(mutated.slice(0, m.start), SAMPLE.slice(0, m.start));
    assert.equal(mutated.slice(m.start + m.replacement.length), SAMPLE.slice(m.end));
    assert.equal(parseSync('x.ts', mutated).errors.length, 0, `${m.original} -> ${m.replacement}`);
    // Back again: the same edit the other way round.
    assert.equal(applyMutant(mutated, { start: m.start, end: m.start + m.replacement.length, replacement: m.original }), SAMPLE);
    assert.equal(SAMPLE.split('\n')[m.line - 1]?.slice(m.column - 1, m.column - 1 + m.original.split('\n')[0]!.length), m.original.split('\n')[0]);
  }
  // In the file's order, and the same every time.
  assert.deepEqual(mutants.map((m) => m.start), [...mutants.map((m) => m.start)].sort((a, b) => a - b));
  assert.deepEqual(listMutants(SAMPLE, 'x.ts').mutants, mutants);
  assert.equal(new Set(mutants.map((m) => m.sig)).size, mutants.length, 'every mutant has a name of its own');
});

test('a mutant keeps its name when lines above it change, so an old survivor is not a new one', () => {
  const before = listMutants('const a = x < y;\nconst b = x < y;\n', 'x.ts').mutants;
  const after = listMutants('// a new comment\n\nconst a = x < y;\nconst b = x < y;\n', 'x.ts').mutants;
  assert.deepEqual(after.map((m) => m.sig), before.map((m) => m.sig));
  assert.notEqual(before[0]!.sig, before[1]!.sig);
  assert.equal(after[0]!.line, 3);
});

test('a big file is sampled: the same seed picks the same mutants, in file order, and another seed picks others', () => {
  const { mutants } = listMutants(Array.from({ length: 60 }, (_, i) => `const v${i} = a${i} < b${i};`).join('\n'), 'x.ts');
  assert.equal(mutants.length, 60);
  const picked = sampleMutants(mutants, 10, '1:src/x.ts');
  assert.equal(picked.length, 10);
  assert.deepEqual(picked, sampleMutants(mutants, 10, '1:src/x.ts'));
  assert.deepEqual(picked.map((m) => m.start), [...picked.map((m) => m.start)].sort((a, b) => a - b));
  assert.notDeepEqual(picked, sampleMutants(mutants, 10, '2:src/x.ts'));
  assert.notDeepEqual(picked, sampleMutants(mutants, 10, '1:src/y.ts'));
  assert.deepEqual(sampleMutants(mutants, 60, '1:src/x.ts'), mutants);
  assert.deepEqual(sampleMutants(mutants, 0, '1:src/x.ts'), mutants, 'no cap');
});

// A stand-in runner folder: files by path from it.
function makeRunner(files: Record<string, string>): string {
  const dir = path.join(tmpDir('tb-mutate-'), 'runner');
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  return dir;
}

test('the reverse graph: every test file that reaches a module by imports that run, with how far away it is', () => {
  const dir = makeRunner({
    'src/url.ts': 'export const a = 1;',
    'src/gate.ts': "import { a } from './url.ts'; export const g = a;",
    'src/types.ts': "import type { T } from './url.ts'; export type { U } from './gate.ts'; export type V = T;",
    'src/inline-type.ts': "import { type T } from './lazy.ts'; export const n = 0 as unknown as T;",
    'src/hub.ts': "export * from './gate.ts'; export const load = () => import('./lazy.ts');",
    'src/lazy.ts': 'export const z = 1;',
    'src/alone.ts': 'export const q = 1;',
    'src/data.json': '{}',
    'test/helpers/harness.ts': "import '../../src/hub.ts'; import data from '../../src/data.json' with { type: 'json' }; export const h = data;",
    'test/unit/url.test.ts': "import { a } from '../../src/url.ts';",
    'test/unit/gate.test.ts': "import { g } from '../../src/gate.ts';",
    'test/unit/misc.test.ts': "import { h } from '../helpers/harness.ts';",
    'test/unit/types.test.ts': "import '../../src/types.ts'; import '../../src/inline-type.ts';",
  });
  const graph = buildReverseGraph(dir, ['test/unit/url.test.ts', 'test/unit/gate.test.ts', 'test/unit/misc.test.ts', 'test/unit/types.test.ts']);
  const reach = (file: string) => Object.fromEntries([...(graph.get(file) ?? [])].sort());
  assert.deepEqual(reach('src/url.ts'), { 'test/unit/gate.test.ts': 2, 'test/unit/misc.test.ts': 4, 'test/unit/url.test.ts': 1 });
  // `export * from` and import() count.
  assert.deepEqual(reach('src/gate.ts'), { 'test/unit/gate.test.ts': 1, 'test/unit/misc.test.ts': 3 });
  // `import type` and `export type` are gone before the code runs, so they
  // reach nothing. `import { type T }` still loads the module (it's left as
  // `import {}`), so it does.
  assert.deepEqual(reach('src/types.ts'), { 'test/unit/types.test.ts': 1 });
  assert.deepEqual(reach('src/lazy.ts'), { 'test/unit/misc.test.ts': 3, 'test/unit/types.test.ts': 2 });
  assert.deepEqual(reach('src/alone.ts'), {});
});

test('the tests run for a module: nearest first, then quickest, within the budget, and never one too slow to repeat', () => {
  const reach = new Map([['test/unit/far-quick.test.ts', 3], ['test/unit/own-slow.test.ts', 1], ['test/unit/own-quick.test.ts', 1], ['test/unit/near.test.ts', 2], ['test/unit/new.test.ts', 2], ['test/unit/huge.test.ts', 1], ['test/unit/far-huge.test.ts', 3], ['test/unit/own-big.test.ts', 1]]);
  const times = new Map([['test/unit/far-quick.test.ts', 100], ['test/unit/own-slow.test.ts', 4000], ['test/unit/own-quick.test.ts', 200], ['test/unit/near.test.ts', 900], ['test/unit/huge.test.ts', 280_000], ['test/unit/far-huge.test.ts', 35_000], ['test/unit/own-big.test.ts', 35_000]]);
  const all = pickTests(reach, times, { budgetMs: 60_000, slowestMs: 30_000 });
  // A file with no time yet counts as 5 s. A test that imports the module
  // itself may be three times as slow as any other (35 s here, over the 30):
  // the first real run left thread-keys.test.ts (45 s), the test of
  // rpc-gate.ts, out of that module's tests.
  assert.deepEqual(all.tests, ['test/unit/own-quick.test.ts', 'test/unit/own-slow.test.ts', 'test/unit/own-big.test.ts', 'test/unit/near.test.ts', 'test/unit/new.test.ts', 'test/unit/far-quick.test.ts']);
  assert.equal(all.covering, 8);
  // Named when it's one of the module's own tests: that's a test of it nobody ran.
  assert.deepEqual(all.tooSlow, ['test/unit/huge.test.ts']);
  // The budget is the tests' own times added up (each with a second to start): the one that crosses it is the last.
  assert.deepEqual(pickTests(reach, times, { budgetMs: 1200, slowestMs: 30_000 }).tests, ['test/unit/own-quick.test.ts', 'test/unit/own-slow.test.ts']);
  assert.deepEqual(pickTests(reach, times, { budgetMs: 1, slowestMs: 30_000 }).tests, ['test/unit/own-quick.test.ts']);
  // The tests that import the module themselves get five times the budget:
  // its own tests are often the slow ones, and they're the ones that matter.
  // (1.2 s for the first is over 1 s and under 5; the second's 5 s is over.)
  assert.deepEqual(pickTests(reach, times, { budgetMs: 1000, slowestMs: 30_000 }).tests, ['test/unit/own-quick.test.ts', 'test/unit/own-slow.test.ts']);
  assert.deepEqual(pickTests(reach, times, { budgetMs: 300, slowestMs: 30_000 }).tests, ['test/unit/own-quick.test.ts', 'test/unit/own-slow.test.ts']);
  assert.deepEqual(pickTests(reach, times, { budgetMs: 200, slowestMs: 30_000 }).tests, ['test/unit/own-quick.test.ts']);
  assert.deepEqual(pickTests(new Map([['test/unit/far.test.ts', 4], ['test/unit/far-too.test.ts', 4], ['test/unit/further.test.ts', 5]]), new Map(), { budgetMs: 4000, slowestMs: 30_000 }).tests,
    ['test/unit/far-too.test.ts', 'test/unit/far.test.ts']);
  assert.deepEqual(pickTests(undefined, times, { budgetMs: 60_000, slowestMs: 30_000 }), { tests: [], covering: 0, tooSlow: [] });
});

test('a test file takes the smaller of check.sh\'s time and the one measured here, so one slow night does not leave it out for good', () => {
  const check = new Map([['test/unit/gate.test.ts', 45_000], ['test/unit/quick.test.ts', 900], ['test/unit/unmeasured.test.ts', 2000]]);
  const times = mergeTimes(check, { 'test/unit/gate.test.ts': 160_000, 'test/unit/quick.test.ts': 300, 'test/unit/mine-only.test.ts': 7000 });
  assert.deepEqual([...times].sort(), [['test/unit/gate.test.ts', 45_000], ['test/unit/mine-only.test.ts', 7000], ['test/unit/quick.test.ts', 300], ['test/unit/unmeasured.test.ts', 2000]]);
  // Which keeps the module's own test in: 160 s is over three times the 30, and 45 s isn't.
  const reach = new Map([['test/unit/gate.test.ts', 1]]);
  assert.deepEqual(pickTests(reach, new Map([['test/unit/gate.test.ts', 160_000]]), { budgetMs: 60_000, slowestMs: 30_000 }).tooSlow, ['test/unit/gate.test.ts']);
  assert.deepEqual(pickTests(reach, times, { budgetMs: 60_000, slowestMs: 30_000 }).tests, ['test/unit/gate.test.ts']);
  assert.deepEqual(check.get('test/unit/quick.test.ts'), 900);
});

const result = (outcome: 'killed' | 'survived' | 'timeout', sig: string, line = 1) => ({ sig, kind: 'comparison' as const, line, column: 1, original: '<', replacement: '<=', outcome, ms: 1 });
const fileResult = (over: Partial<FileResult>): FileResult => ({ key: 'k', at: '2026-12-08T12:00:00.000Z', status: 'done', covering: 2, tests: ['test/unit/a.test.ts'], mutants: 4, results: [], ...over });

test('the score is killed out of killed and survived: timeouts and untested mutants are counted beside it', () => {
  const counts = countOutcomes([
    fileResult({ results: [result('killed', 'a'), result('killed', 'b'), result('killed', 'c'), result('survived', 'd'), result('timeout', 'e')] }),
    fileResult({ status: 'uncovered', mutants: 7 }),
    fileResult({ status: 'untestable', mutants: 3, why: 'test/unit/a.test.ts fails with nothing changed' }),
  ]);
  assert.deepEqual(counts, { killed: 3, survived: 1, timedOut: 1, uncovered: 7, untestable: 3, score: 75 });
  assert.equal(countOutcomes([]).score, null);
  assert.equal(countOutcomes([fileResult({ results: [result('timeout', 'a')] })]).score, null);
});

test('a survivor is new when the state before the run did not have it', () => {
  const before: State = { version: 1, times: {}, files: { 'src/a.ts': fileResult({ results: [result('survived', 'old'), result('killed', 'was-killed')] }) } };
  const after: State = { version: 1, times: {}, files: {
    'src/a.ts': fileResult({ results: [result('survived', 'old', 9), result('survived', 'was-killed', 4)] }),
    'src/b.ts': fileResult({ results: [result('survived', 'old'), result('killed', 'x')] }),
  } };
  assert.deepEqual(listNewSurvivors(before, after).map((s) => `${s.file}:${s.line} ${s.sig}`), ['src/a.ts:4 was-killed', 'src/b.ts:1 old']);
});

test('the key of a file changes with the file, a test run for it, or how it was sampled', () => {
  const dir = makeRunner({ 'src/a.ts': 'export const a = 1;', 'test/unit/a.test.ts': '// one', 'test/unit/b.test.ts': '// two' });
  const settings = { cap: 40, seed: 1, budgetMs: 60_000, slowestMs: 30_000 };
  const key = getFileKey(dir, 'src/a.ts', ['test/unit/a.test.ts'], settings);
  assert.equal(getFileKey(dir, 'src/a.ts', ['test/unit/a.test.ts'], settings), key);
  assert.notEqual(getFileKey(dir, 'src/a.ts', ['test/unit/a.test.ts', 'test/unit/b.test.ts'], settings), key);
  assert.notEqual(getFileKey(dir, 'src/a.ts', ['test/unit/a.test.ts'], { ...settings, seed: 2 }), key);
  // A new test file right beside the module, though it isn't one of those run yet.
  assert.notEqual(getFileKey(dir, 'src/a.ts', ['test/unit/a.test.ts'], settings, ['test/unit/b.test.ts']), key);
  fs.writeFileSync(path.join(dir, 'test/unit/a.test.ts'), '// one more test');
  const changedTest = getFileKey(dir, 'src/a.ts', ['test/unit/a.test.ts'], settings);
  assert.notEqual(changedTest, key);
  fs.writeFileSync(path.join(dir, 'src/a.ts'), 'export const a = 2;');
  assert.notEqual(getFileKey(dir, 'src/a.ts', ['test/unit/a.test.ts'], settings), changedTest);
});

// A module's path from its name. The names are put together here, never
// written whole: check.sh's pass records take a path a test file spells out
// for a file the test reads (scripts/check-cache.mjs), and this one would
// then be rerun for every change to the runner.
const moduleFile = (name: string) => ['src', `${name}.ts`].join('/');

test('the order of work: the priority list first, then the rest by name, and the glue only when asked for', () => {
  const glue = 'adapters/claude/adapter main runner runner/moves'.split(' ').map(moduleFile);
  const [secureUrl, cron, normalize, apple, zebra] = 'secure-url cron adapters/claude/normalize apple zebra'.split(' ').map(moduleFile) as [string, string, string, string, string];
  const dir = makeRunner(Object.fromEntries([zebra, apple, cron, secureUrl, normalize, ...glue, ['src', 'types.d.ts'].join('/'), ['src', 'helper.mjs'].join('/')].map((f) => [f, ''])));
  const order = listTargets(dir, [], false);
  // The three the priority list names, in its order, then the others by name.
  assert.deepEqual(order, [secureUrl, cron, normalize, apple, zebra]);
  for (const file of glue) assert.ok(isGlue(file), file);
  assert.ok(!isGlue(normalize));
  assert.deepEqual(listTargets(dir, [], true), [...order, ...glue]);
  // Named files are taken as given, glue or not, with or without runner/ in front; one that isn't there is refused.
  assert.deepEqual(listTargets(dir, [glue[1]!, `runner/${apple}`], false), [glue[1], apple]);
  assert.throws(() => listTargets(dir, [moduleFile('nope')], false), /nope\.ts isn't a file/);
});

// A stand-in checkout with one module and one test file, which leaves two
// planted bugs unnoticed: `>` for `>=` in isBig (a real gap: nothing tries
// 100 itself) and `>=` for `>` in clamp (no gap: both give the same answer).
const CLAMP = `export function clamp(n: number, hi: number): number {
  if (n > hi) return hi;
  return n;
}
export function isBig(n: number): boolean {
  return n >= 100;
}
`;
const CLAMP_TEST = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clamp, isBig } from '../../src/clamp.ts';
test('clamp', () => { assert.equal(clamp(5, 3), 3); assert.equal(clamp(2, 3), 2); });
test('isBig', () => { assert.equal(isBig(150), true); assert.equal(isBig(50), false); });
`;

test('a whole run: kills, survivors, the file left as it was, nothing redone until something changes', async () => {
  const runner = makeRunner({
    'package.json': '{ "type": "module" }',
    'src/clamp.ts': CLAMP,
    'src/unused.ts': 'export const isOn = (n: number) => n > 1;\n',
    'test/helpers/clean-env.ts': 'export {};\n',
    'test/unit/clamp.test.ts': CLAMP_TEST,
  });
  const source = path.dirname(runner);
  const work = tmpDir('tb-mutate-work-');
  const options = { source, scratch: path.join(work, 'scratch'), results: path.join(work, 'results'), files: ['src/clamp.ts', 'src/unused.ts'], concurrency: 1, quiet: true };
  const first = await runMutation(options);
  assert.deepEqual(first.ran.map((f) => `${f.file} ${f.status} ${f.killed}/${f.survived}/${f.timedOut}`), ['src/clamp.ts done 2/2/0', 'src/unused.ts uncovered 0/0/0']);
  assert.deepEqual(first.newSurvivors.map((s) => `${s.file}:${s.line}:${s.column} ${s.original} -> ${s.replacement}`), ['src/clamp.ts:2:9 > -> >=', 'src/clamp.ts:6:12 >= -> >']);
  assert.deepEqual(first.totals, { killed: 2, survived: 2, timedOut: 0, uncovered: 2, untestable: 0, score: 50 });
  // The checkout itself was never touched, and the scratch copy is back as it was.
  assert.equal(fs.readFileSync(path.join(runner, 'src/clamp.ts'), 'utf8'), CLAMP);
  assert.equal(fs.readFileSync(path.join(work, 'scratch/runner/src/clamp.ts'), 'utf8'), CLAMP);
  const state = JSON.parse(fs.readFileSync(path.join(work, 'results/state.json'), 'utf8')) as State;
  assert.deepEqual(state.files['src/clamp.ts']?.results.map((r) => `${r.kind} ${r.outcome}${r.by ? ` by ${r.by}` : ''}`),
    ['condition killed by test/unit/clamp.test.ts', 'comparison survived', 'early-exit killed by test/unit/clamp.test.ts', 'comparison survived']);

  // Again with nothing changed: nothing runs, and the survivors aren't news.
  const second = await runMutation(options);
  assert.deepEqual(second.ran, []);
  assert.equal(second.carried, 2);
  assert.deepEqual(second.newSurvivors, []);
  assert.deepEqual(second.totals, first.totals);

  // The gap closed by a test, the other marked as no gap: both are redone, and nothing survives.
  fs.writeFileSync(path.join(runner, 'test/unit/clamp.test.ts'), `${CLAMP_TEST}test('100 is big', () => { assert.equal(isBig(100), true); });\n`);
  fs.writeFileSync(path.join(runner, 'src/clamp.ts'), CLAMP.replace('if (n > hi) return hi;', 'if (n > hi) return hi; // mutate: skip(comparison) at n === hi both sides give hi'));
  const night = path.join(work, 'results/nights/2026-12-08');
  const third = await runMutation({ ...options, files: ['src/clamp.ts'], night });
  assert.deepEqual(third.ran.map((f) => `${f.file} ${f.status} ${f.killed}/${f.survived}/${f.timedOut}`), ['src/clamp.ts done 3/0/0']);
  assert.deepEqual(third.totals, { killed: 3, survived: 0, timedOut: 0, uncovered: 2, untestable: 0, score: 100 });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(night, 'mutation.json'), 'utf8')).totals, third.totals);

  // One line of it alone, for trying a survivor again: every mutant on the line, whatever the cap.
  const oneLine = await runMutation({ ...options, files: ['src/clamp.ts'], results: path.join(work, 'line-results'), scratch: path.join(work, 'line-scratch'), line: 6, cap: 1 });
  assert.deepEqual(oneLine.ran.map((f) => `${f.file} ${f.status} ${f.killed}/${f.survived}/${f.timedOut} of ${f.mutants}`), ['src/clamp.ts done 1/0/0 of 1']);

  const report = formatReport(path.join(work, 'results'));
  assert.match(report, /2026-12-08/);
  assert.match(report, /score 100% \(3 killed, 0 survived, 0 timed out\)/);
  assert.match(report, /no test reaches: src\/unused\.ts/);
});

test('a module whose tests fail with nothing changed is reported as one that could not be tested', async () => {
  const runner = makeRunner({
    'package.json': '{ "type": "module" }',
    'src/clamp.ts': CLAMP,
    'test/helpers/clean-env.ts': 'export {};\n',
    'test/unit/clamp.test.ts': CLAMP_TEST.replace('clamp(5, 3), 3', 'clamp(5, 3), 4'),
  });
  const work = tmpDir('tb-mutate-work-');
  const night = await runMutation({ source: path.dirname(runner), scratch: path.join(work, 'scratch'), results: path.join(work, 'results'), files: ['src/clamp.ts'], concurrency: 1, quiet: true });
  assert.deepEqual(night.ran.map((f) => `${f.file} ${f.status}`), ['src/clamp.ts untestable']);
  assert.match(night.ran[0]?.why ?? '', /test\/unit\/clamp\.test\.ts fails with nothing changed/);
  assert.deepEqual(night.totals, { killed: 0, survived: 0, timedOut: 0, uncovered: 0, untestable: 4, score: null });
  assert.match(formatReport(path.join(work, 'results')), /could not be tested: src\/clamp\.ts/);
});

test('the scratch copy is never the checkout, and never a folder this tool did not make', async () => {
  const runner = makeRunner({ 'package.json': '{ "type": "module" }', 'src/clamp.ts': CLAMP });
  const source = path.dirname(runner);
  const work = tmpDir('tb-mutate-work-');
  const base = { source, results: path.join(work, 'results'), files: ['src/clamp.ts'], concurrency: 1, quiet: true };
  await assert.rejects(runMutation({ ...base, scratch: source }), /scratch copy can't be the checkout/);
  await assert.rejects(runMutation({ ...base, scratch: path.join(source, 'runner') }), /scratch copy can't be the checkout/);
  await assert.rejects(runMutation({ ...base, scratch: path.dirname(source) }), /scratch copy can't be the checkout/);
  const mine = path.join(work, 'someone-elses');
  fs.mkdirSync(mine);
  fs.writeFileSync(path.join(mine, 'notes.txt'), 'keep me');
  await assert.rejects(runMutation({ ...base, scratch: mine }), /isn't a scratch copy this tool made/);
  assert.equal(fs.readFileSync(path.join(mine, 'notes.txt'), 'utf8'), 'keep me');
});

test('a module is run again when a test of its own that was too slow to run no longer is', async () => {
  const runner = makeRunner({
    'package.json': '{ "type": "module" }',
    'src/clamp.ts': CLAMP,
    'test/helpers/clean-env.ts': 'export {};\n',
    'test/unit/clamp.test.ts': CLAMP_TEST,
    'test/unit/big.test.ts': "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { isBig } from '../../src/clamp.ts';\ntest('100 is big', () => { assert.equal(isBig(100), true); });\n",
  });
  const work = tmpDir('tb-mutate-work-');
  const times = path.join(work, 'test-times');
  const options = { source: path.dirname(runner), scratch: path.join(work, 'scratch'), results: path.join(work, 'results'), files: ['src/clamp.ts'], times, concurrency: 1, quiet: true };
  const summary = (night: Awaited<ReturnType<typeof runMutation>>) => night.ran.map((f) => `${f.file} ${f.status} ${f.killed}/${f.survived}/${f.timedOut} with ${f.tests} of ${f.covering}`);
  const tooSlow = () => (JSON.parse(fs.readFileSync(path.join(work, 'results/state.json'), 'utf8')) as State).files['src/clamp.ts']?.tooSlow;

  // The test that tries 100 itself is too slow to run for each mutant, so `>` for `>=` goes unnoticed.
  fs.writeFileSync(times, '300 test/unit/clamp.test.ts\n200000 test/unit/big.test.ts\n');
  assert.deepEqual(summary(await runMutation(options)), ['src/clamp.ts done 2/2/0 with 1 of 2']);
  assert.deepEqual(tooSlow(), ['test/unit/big.test.ts']);
  assert.deepEqual((await runMutation(options)).ran, []);

  // It's quick again: the module is done again with it, and that survivor is gone.
  fs.writeFileSync(times, '300 test/unit/clamp.test.ts\n400 test/unit/big.test.ts\n');
  assert.deepEqual(summary(await runMutation(options)), ['src/clamp.ts done 3/1/0 with 2 of 2']);
  assert.equal(tooSlow(), undefined);
  assert.deepEqual((await runMutation(options)).ran, []);
});

test('a read-only folder a stopped test left in the temp folder goes with it, and does not cost the night its record', async () => {
  // The test file leaves a folder in its temp folder that can't be emptied
  // as it is, as a test stopped before it tidied its plugin snapshots does.
  const leaveStuck = "import fs from 'node:fs';\nimport path from 'node:path';\nconst stuck = path.join(process.env.TMPDIR ?? '', 'stuck');\nif (!fs.existsSync(stuck)) { fs.mkdirSync(stuck, { recursive: true }); fs.writeFileSync(path.join(stuck, 'f'), ''); fs.chmodSync(stuck, 0o555); }\n";
  const runner = makeRunner({
    'package.json': '{ "type": "module" }',
    'src/clamp.ts': CLAMP,
    'test/helpers/clean-env.ts': 'export {};\n',
    'test/unit/clamp.test.ts': leaveStuck + CLAMP_TEST,
  });
  const work = tmpDir('tb-mutate-work-');
  const night = path.join(work, 'results/nights/2026-12-09');
  // The temp folder a run gives its tests (mutate.ts names it from its pid, which is this one).
  const stuck = path.join(fs.realpathSync(os.tmpdir()), `tbm${process.pid.toString(36)}`, 'stuck');
  try {
    const ran = await runMutation({ source: path.dirname(runner), scratch: path.join(work, 'scratch'), results: path.join(work, 'results'), files: ['src/clamp.ts'], night, concurrency: 1, quiet: true });
    assert.deepEqual(ran.ran.map((f) => `${f.file} ${f.status} ${f.killed}/${f.survived}/${f.timedOut}`), ['src/clamp.ts done 2/2/0']);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(night, 'mutation.json'), 'utf8')).totals, ran.totals);
    assert.ok(!fs.existsSync(path.dirname(stuck)), 'the temp folder is gone, read-only folder and all');
  } finally {
    if (fs.existsSync(stuck)) fs.chmodSync(stuck, 0o755);
    fs.rmSync(path.dirname(stuck), { recursive: true, force: true });
  }
});
