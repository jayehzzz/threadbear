#!/usr/bin/env node
// Mutation testing for the runner: would its tests catch a planted bug?
// Mike asked on 8 Dec 2026, after an audit of the repo against Lauren Tan's
// list of what keeps agent-written code honest ("mutation testing, which
// checks whether your tests would actually catch a bug"). It plants one small
// bug (a mutant) in a module of runner/src, runs the test files that reach
// that module, puts the module back, and goes on to the next. A mutant some
// test fails on is killed. One every test passes with has survived: nothing
// would have said so had it been a real bug. A survivor is a gap in the
// tests, not a bug in the product, and some are no gap at all (the planted
// change means the same as what was there): docs/dev-tools.md, "Mutation
// testing", says how to read one.
//
//   node scripts/mutate.ts src/secure-url.ts --cap 5   one module (run from runner/)
//   node scripts/mutate.ts --list src/secure-url.ts     its mutants and tests, nothing run
//   node scripts/mutate.ts --minutes 40                 the priority list, then the rest
//   node scripts/mutate.ts --report                     the last night, in a few lines
//   node scripts/mutate.ts --survivors [part of a path] every survivor on record
//
// More than a handful of mutants is heavy work: on Tinker Desk through
// `heavy`, never Mike's Mac. scripts/nightly-mutation.sh runs it there each
// evening.
//
// Written here rather than taking Stryker: it has no runner for node:test,
// and it brings a large tree of packages, which every worktree shares
// (test/helpers/prop.ts says the same of fast-check). oxc-parser is here
// already (src/module-scan.ts).
//
// Options:
//   --source DIR     the checkout to read (default: the one this file is in)
//   --results DIR    state.json and nights/ (default: <temp folder>/threadbear-mutation)
//   --scratch DIR    the copy that gets mutated (default: <results>/scratch).
//                    Never the checkout: a run stopped halfway would leave
//                    a bug planted in someone's work.
//   --night DIR      write this run's summary there as mutation.json
//   --minutes N      stop starting mutants after N minutes; the next run
//                    carries on where this one stopped
//   --cap N          at most N mutants a file, picked by --seed (default 40;
//                    0 is all of them)
//   --seed N         which ones (default 1)
//   --line N         only the mutants on that line of the one file named,
//                    all of them: for trying a survivor again with a bigger
//                    --budget, in a results folder of its own
//   --budget S       seconds of test time a mutant may cost (default 60): the
//                    nearest tests whose own times add up to it are run
//                    (five times that for the tests that import the module
//                    themselves)
//   --slowest S      a test file slower than this is never run (default 30;
//                    three times that for the tests that import the module
//                    themselves)
//   --concurrency N  test files at once (default: up to 4)
//   --times FILE     check.sh's test times, for picking tests before any ran
//   --glue           after everything else, the process-starting glue too
//   --redo           run files again though nothing they depend on changed
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseSync } from 'oxc-parser';

// ---- which bugs get planted -------------------------------------------------

const KINDS = ['comparison', 'arithmetic', 'logical', 'condition', 'boolean', 'early-exit', 'number', 'string'] as const;
export type MutantKind = (typeof KINDS)[number];
// One planted bug: the text from `start` to `end` becomes `replacement`.
// `sig` names it by what it changes and the line it's on, not where the line
// is, so a survivor keeps its name when lines above it come and go.
export type Mutant = { kind: MutantKind; start: number; end: number; line: number; column: number; original: string; replacement: string; sig: string };

// oxc's syntax tree, loosely: only a few fields are read.
type Ast = { type: string; start: number; end: number; [field: string]: unknown };
const isAst = (v: unknown): v is Ast => typeof v === 'object' && v !== null && typeof (v as { type?: unknown }).type === 'string';

// Relational operators move their boundary (the off-by-one), equality ones
// flip. One swap each: every extra mutant costs a test run.
const COMPARISONS: Record<string, string> = { '===': '!==', '!==': '===', '==': '!=', '!=': '==', '<': '<=', '<=': '<', '>': '>=', '>=': '>' };
const ARITHMETIC: Record<string, string> = { '+': '-', '-': '+', '*': '/', '/': '*', '%': '*', '+=': '-=', '-=': '+=', '++': '--', '--': '++' };
const LOGICAL: Record<string, string> = { '&&': '||', '||': '&&' };
const EQUALITY = new Set(['===', '!==', '==', '!=']);
// A string handed to one of these decides a yes or no.
const STRING_CHECKS = new Set(['startsWith', 'endsWith', 'includes', 'indexOf', 'lastIndexOf', 'split', 'has']);
// TypeScript's types are gone before the code runs: nothing in them to break.
const TYPE_KEYS = new Set(['typeAnnotation', 'typeArguments', 'typeParameters', 'returnType', 'superTypeArguments', 'implements']);
// Except these, which wrap a value: `x as T`, `x!`, `x satisfies T`.
const TS_VALUE_WRAPPERS = new Set(['TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression', 'TSTypeAssertion', 'TSInstantiationExpression']);

type Skip = 'all' | Set<string> | undefined;

// Every mutant of a module, in the file's order, and what's wrong with the
// file's skip comments (or with the file, when it doesn't parse).
//
// Left alone: types, imports, enums, what's said to a log or put in an
// error (its words aren't behaviour, and every test would need to pin
// them), a `for` loop's step and a `while`'s condition (those only hang),
// and anything under a `// mutate: skip <why>` comment: on a line with code
// it covers that line, on a line of its own the statement under it.
// `// mutate: skip(comparison, number) <why>` covers only those kinds. The
// reason is required: a skip nobody can check is a hole in the net.
export function listMutants(src: string, file: string): { mutants: Mutant[]; problems: string[] } {
  const lineStarts = [0];
  for (let i = 0; i < src.length; i++) if (src[i] === '\n') lineStarts.push(i + 1);
  const lineOf = (at: number): number => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid]! <= at) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  let parsed: ReturnType<typeof parseSync>;
  try {
    parsed = parseSync(file, src, { preserveParens: false });
  } catch (e) {
    return { mutants: [], problems: [`${file}:1: doesn't parse (${e instanceof Error ? e.message : String(e)})`] };
  }
  const broken = parsed.errors[0];
  if (broken) return { mutants: [], problems: [`${file}:${lineOf(broken.labels[0]?.start ?? 0)}: doesn't parse (${broken.message})`] };

  const problems: string[] = [];
  const lineSkips = new Map<number, Skip>();
  const underSkips = new Map<number, Skip>();
  const comments = parsed.comments;
  for (const c of comments) {
    const m = /^\s*mutate:\s*skip(?:\(([^)]*)\))?(.*)$/s.exec(c.value);
    if (!m) continue;
    const line = lineOf(c.start);
    const kinds = m[1]?.split(',').map((k) => k.trim()).filter(Boolean);
    if (kinds && !(kinds.length > 0 && kinds.every((k) => (KINDS as readonly string[]).includes(k)))) {
      problems.push(`${file}:${line}: "mutate: skip(${m[1]})" names no kind of mutant, so it was not skipped`);
      continue;
    }
    if (!m[2]!.trim()) {
      problems.push(`${file}:${line}: "mutate: skip" needs the reason after it, so it was not skipped`);
      continue;
    }
    const skip: Skip = kinds ? new Set(kinds) : 'all';
    if (src.slice(lineStarts[line - 1], c.start).trim() !== '') {
      lineSkips.set(line, skip);
      continue;
    }
    // On a line of its own: the code that starts after it, past any
    // comments in between.
    let at = c.end;
    for (;;) {
      while (at < src.length && /\s/.test(src[at]!)) at++;
      const next = comments.find((o) => o.start === at);
      if (!next) break;
      at = next.end;
    }
    underSkips.set(at, skip);
  }
  const isSkipped = (skip: Skip, kind: MutantKind) => skip === 'all' || (skip !== undefined && skip.has(kind));

  const found: Omit<Mutant, 'sig'>[] = [];
  const add = (kind: MutantKind, start: number, end: number, replacement: string, skip: Skip) => {
    const line = lineOf(start);
    if (isSkipped(skip, kind) || isSkipped(lineSkips.get(line), kind)) return;
    found.push({ kind, start, end, line, column: start - lineStarts[line - 1]! + 1, original: src.slice(start, end), replacement });
  };
  // Where an operator is: between its two sides. Not when a comment sits
  // there too, which could hold the same characters.
  const findOperator = (left: Ast, right: Ast, op: string): number | null => {
    const at = src.slice(left.end, right.start).indexOf(op);
    if (at < 0 || comments.some((c) => c.start >= left.end && c.end <= right.start)) return null;
    return left.end + at;
  };
  // Text being joined: `'a' + b` is never arithmetic.
  const isText = (n: Ast): boolean =>
    (n.type === 'Literal' && typeof n.value === 'string') || n.type === 'TemplateLiteral' || (n.type === 'BinaryExpression' && n.operator === '+' && (isText(n.left as Ast) || isText(n.right as Ast)));
  // What's said to a log or put in an error.
  const isMessage = (n: Ast): boolean => {
    const callee = n.callee as Ast | undefined;
    if (!callee) return false;
    if (n.type === 'CallExpression') return /^(?:this\.)?(?:console|log|logger)(?:\.\w+)?$/.test(src.slice(callee.start, callee.end));
    return n.type === 'NewExpression' && callee.type === 'Identifier' && String(callee.name).endsWith('Error');
  };
  // Whether a string's value decides something where it stands.
  const decides = (parent: Ast | undefined, key: string): boolean => {
    if (!parent) return false;
    if (parent.type === 'BinaryExpression') {
      const isTypeof = (n: Ast) => n.type === 'UnaryExpression' && n.operator === 'typeof';
      return EQUALITY.has(String(parent.operator)) && !isTypeof(parent.left as Ast) && !isTypeof(parent.right as Ast);
    }
    if (parent.type === 'SwitchCase') return key === 'test';
    if (parent.type === 'ArrayExpression') return true;
    if (parent.type !== 'CallExpression' || key !== 'arguments') return false;
    const callee = parent.callee as Ast;
    const property = callee.type === 'MemberExpression' ? (callee.property as Ast) : undefined;
    return property?.type === 'Identifier' && STRING_CHECKS.has(String(property.name));
  };

  const visit = (node: Ast, ancestors: Ast[], key: string, inherited: Skip) => {
    if (node.type.startsWith('TS') && !TS_VALUE_WRAPPERS.has(node.type)) return;
    if (node.type === 'ImportDeclaration' || node.type === 'ExportAllDeclaration' || node.type === 'ImportExpression') return;
    const parent = ancestors[ancestors.length - 1];
    // (Not the whole program, which starts where its first statement does.)
    const skip = inherited === 'all' || !parent ? inherited : (underSkips.get(node.start) ?? inherited);
    const op = String(node.operator);
    switch (node.type) {
      case 'BinaryExpression':
      case 'LogicalExpression':
      case 'AssignmentExpression': {
        const [left, right] = [node.left as Ast, node.right as Ast];
        const kind = node.type === 'LogicalExpression' ? 'logical' : COMPARISONS[op] ? 'comparison' : 'arithmetic';
        const swap = { logical: LOGICAL, comparison: COMPARISONS, arithmetic: ARITHMETIC }[kind][op];
        if (!swap || (kind === 'arithmetic' && (op === '+' || op === '+=') && (isText(left) || isText(right)))) break;
        const at = findOperator(left, right, op);
        if (at !== null) add(kind, at, at + op.length, swap, skip);
        break;
      }
      case 'UpdateExpression': {
        const at = node.prefix ? node.start : node.end - 2;
        add('arithmetic', at, at + 2, ARITHMETIC[op]!, skip);
        break;
      }
      case 'IfStatement':
      case 'ConditionalExpression': {
        const test = node.test as Ast;
        // `a === b` negated is `a !== b`, which the comparison swap plants.
        if (test.type === 'BinaryExpression' && EQUALITY.has(String(test.operator))) break;
        add('condition', test.start, test.end, `!(${src.slice(test.start, test.end)})`, skip);
        break;
      }
      case 'ReturnStatement':
      case 'ContinueStatement':
      case 'ThrowStatement': {
        // Only a guarded one, `if (bad) return;`: a function's last return
        // taken out just returns nothing, which says little.
        const guard = parent?.type === 'BlockStatement' ? ancestors[ancestors.length - 2] : parent;
        if (guard?.type === 'IfStatement') add('early-exit', node.start, node.end, ';', skip);
        break;
      }
      case 'Literal': {
        const value = node.value;
        if (typeof value === 'boolean') add('boolean', node.start, node.end, String(!value), skip);
        else if (typeof value === 'number' && /^\d+$/.test(String(node.raw)) && value <= 10) add('number', node.start, node.end, value === 1 ? '0' : String(value + 1), skip);
        else if (typeof value === 'string' && value !== '' && decides(parent, key)) add('string', node.start, node.end, "''", skip);
        break;
      }
    }
    const inner = [...ancestors, node];
    for (const [childKey, value] of Object.entries(node)) {
      if (TYPE_KEYS.has(childKey)) continue;
      if (node.type.startsWith('TS') && childKey !== 'expression') continue;
      if (childKey === 'source' && node.type === 'ExportNamedDeclaration') continue;
      if (childKey === 'arguments' && isMessage(node)) continue;
      if (childKey === 'update' && node.type === 'ForStatement') continue;
      // `{ 1: x }` and `{ 'k': v }`: a key's name, not a value.
      if (childKey === 'key' && node.type === 'Property' && !node.computed) continue;
      for (const child of Array.isArray(value) ? value : [value]) if (isAst(child)) visit(child, inner, childKey, skip);
    }
  };
  visit(parsed.program as unknown as Ast, [], '', undefined);

  found.sort((a, b) => a.start - b.start || a.end - b.end || a.kind.localeCompare(b.kind) || a.replacement.localeCompare(b.replacement));
  const seen = new Map<string, number>();
  const mutants = found.map((m) => {
    const lineEnd = lineStarts[m.line] ?? src.length + 1;
    const what = [m.kind, src.slice(lineStarts[m.line - 1], lineEnd - 1).trim(), m.original, m.replacement].join('\n');
    const nth = seen.get(what) ?? 0;
    seen.set(what, nth + 1);
    return { ...m, sig: sha(`${what}\n${nth}`).slice(0, 12) };
  });
  return { mutants, problems };
}

export function applyMutant(src: string, mutant: Pick<Mutant, 'start' | 'end' | 'replacement'>): string {
  return src.slice(0, mutant.start) + mutant.replacement + src.slice(mutant.end);
}

const sha = (text: string) => crypto.createHash('sha256').update(text).digest('hex');

// At most `cap` of them (0: all), picked by the seed and kept in the file's
// order: the same seed picks the same ones, so a run can be repeated, and
// another seed tries others.
export function sampleMutants(mutants: Mutant[], cap: number, seed: string): Mutant[] {
  if (cap <= 0 || mutants.length <= cap) return mutants;
  let a = Number.parseInt(sha(seed).slice(0, 8), 16);
  // mulberry32, as test/helpers/prop.ts has it.
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 0x100000000;
  };
  const order = mutants.map((_, i) => i);
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [order[i], order[j]] = [order[j]!, order[i]!];
  }
  return order.slice(0, cap).sort((x, y) => x - y).map((i) => mutants[i]!);
}

// ---- which tests see a module -----------------------------------------------

const slashed = (p: string) => p.split(path.sep).join('/');
const isFile = (p: string) => fs.statSync(p, { throwIfNoEntry: false })?.isFile() === true;

// For every file a test file reaches, the tests that reach it and how many
// imports away each is (1: the test imports it itself). Paths are from
// runner/, as check.sh's test times name them.
//
// Not the test file of the same name: tests here are gathered into shared
// area files (runner-misc.test.ts, scenarios.test.ts) and most reach a
// module through the harness. Only imports that run count: `import type` is
// gone before the code runs, while `import { type T }` still loads the
// module. What this can't see is a module a test reaches by starting a
// process (bin/tb, a script run by name): such a module reads as reached by
// fewer tests than it is, or by none.
export function buildReverseGraph(runnerDir: string, tests: string[]): Map<string, Map<string, number>> {
  const memo = new Map<string, string[]>();
  const listImports = (file: string): string[] => {
    const had = memo.get(file);
    if (had) return had;
    const out: string[] = [];
    memo.set(file, out);
    if (!/\.(?:[cm]?[jt]s|tsx)$/.test(file)) return out;
    let src: string;
    let parsed: ReturnType<typeof parseSync>;
    try {
      src = fs.readFileSync(file, 'utf8');
      parsed = parseSync(file, src);
    } catch {
      return out;
    }
    const specifiers: string[] = [];
    for (const node of parsed.program.body as unknown as Ast[]) {
      const source = node.source as Ast | null | undefined;
      const isTypeOnly = node.importKind === 'type' || node.exportKind === 'type';
      if (source && typeof source.value === 'string' && !isTypeOnly && /^(?:Import|ExportNamed|ExportAll)Declaration$/.test(node.type)) specifiers.push(source.value);
    }
    for (const dynamic of parsed.module.dynamicImports) {
      const literal = /^(['"`])([^'"`$\\]+)\1$/.exec(src.slice(dynamic.moduleRequest.start, dynamic.moduleRequest.end));
      if (literal) specifiers.push(literal[2]!);
    }
    for (const specifier of specifiers) {
      if (!specifier.startsWith('.')) continue;
      // As written, which is all Node itself resolves: no added extension, no index file.
      const hit = path.resolve(path.dirname(file), specifier);
      if (isFile(hit)) out.push(hit);
    }
    return out;
  };
  const graph = new Map<string, Map<string, number>>();
  for (const test of tests) {
    const start = path.resolve(runnerDir, test);
    const distance = new Map([[start, 0]]);
    const queue = [start];
    for (let i = 0; i < queue.length; i++) {
      for (const next of listImports(queue[i]!)) {
        if (distance.has(next)) continue;
        distance.set(next, distance.get(queue[i]!)! + 1);
        queue.push(next);
      }
    }
    for (const [file, hops] of distance) {
      if (hops === 0) continue;
      const rel = slashed(path.relative(runnerDir, file));
      const reach = graph.get(rel) ?? new Map<string, number>();
      graph.set(rel, reach);
      reach.set(test, hops);
    }
  }
  return graph;
}

// A test file with no time on record yet, and what starting any test file
// costs on top of its own time (node, and stripping the types).
const UNKNOWN_MS = 5000;
const START_MS = 1000;

// The test files run for each mutant of a module: nearest first (a test
// that imports the module itself is the likeliest to notice), then
// quickest, until their times add up to the budget. Most modules are
// reached by over a hundred test files through runner.ts (209 of 328 on
// 8 Dec 2026), and a mutant that survives has run every one of its tests,
// so all of them would be half an hour a survivor. A survivor here means
// "none of the nearest tests noticed", and the report says how many of the
// covering tests that was. A file too slow to repeat (claude-trust.test.ts
// takes 280 s) is never run.
//
// The nearest tests of all get five times the budget, and may be three
// times as slow. A module's own tests are often its slowest, and
// quickest-first left them out: the first runs (8 Dec 2026) gave rpc-gate.ts
// ten quick files that import it in passing and not all of
// permission-ceilings.test.ts (17 s), schedules.test.ts (24 s) and
// thread-keys.test.ts (45 s), which are the tests of the gate, so half its
// mutants "survived" that those tests catch. Five times is all of the
// nearest tests for nine modules in ten (that day they added up to 10 s for
// the middle module, 255 s for the one in ten, and 285 s for rpc-gate.ts).
const NEAREST_BUDGET = 5;
const NEAREST_SLOWEST = 3;

export function pickTests(reach: Map<string, number> | undefined, times: Map<string, number>, limits: { budgetMs: number; slowestMs: number }): { tests: string[]; covering: number; tooSlow: string[] } {
  const all = [...(reach ?? [])].map(([test, hops]) => ({ test, hops, ms: times.get(test) ?? UNKNOWN_MS }));
  all.sort((a, b) => a.hops - b.hops || a.ms - b.ms || a.test.localeCompare(b.test));
  const tests: string[] = [];
  let sum = 0;
  const nearest = (t: { hops: number }): boolean => t.hops === all[0]!.hops;
  const slowest = (t: { hops: number }): number => limits.slowestMs * (nearest(t) ? NEAREST_SLOWEST : 1);
  for (const t of all) {
    if (t.ms > slowest(t) || sum >= limits.budgetMs * (nearest(t) ? NEAREST_BUDGET : 1)) continue;
    tests.push(t.test);
    sum += t.ms + START_MS;
  }
  // Which of the module's own tests were too slow, as those are the ones missed.
  return { tests, covering: all.length, tooSlow: all.filter((t) => nearest(t) && t.ms > slowest(t)).map((t) => t.test).sort() };
}

// How long each test file takes: the smaller of check.sh's time and what a
// run here last measured. Not this tool's own alone: a test left out as too
// slow is never run here again, so one slow measurement would leave it out
// for good (on 9 Dec 2026 a busy machine gave thread-keys.test.ts 160 s
// against check.sh's 45 s, and rpc-gate.ts and rpc-auth.ts were scored
// without the tests of the gate).
export function mergeTimes(check: Map<string, number>, mine: Record<string, number>): Map<string, number> {
  const times = new Map(check);
  for (const [test, ms] of Object.entries(mine)) times.set(test, Math.min(ms, times.get(test) ?? Infinity));
  return times;
}

// ---- what to mutate, in what order ------------------------------------------

// First the modules where a bug nobody notices costs the most, and where a
// mutant is cheap to judge: pure logic that guards something (a path, a
// URL, quoting, parsing, a gate, a trust decision), the cron and schedule
// maths, and the state machines. Most already have a *-property.test.ts,
// so a survivor in one says the properties miss something. Small ones
// before the giants of the same sort, so a short run still covers many
// modules. Names are from src/, without the .ts (so check.sh's pass
// records don't take this list for files the tool's own test reads).
const PRIORITY = [
  // Paths, URLs, quoting and parsing.
  'secure-url', 'safe-cut', 'well-formed-json', 'scrub', 'redaction', 'terminal-text', 'linear-text', 'no-fifo-reads', 'base64-stream', 'thread-id',
  // Gates and trust.
  'rpc-gate', 'rpc-auth', 'spawn-gate', 'access', 'adapters/tool-gate', 'follow-origin', 'land-gate', 'box-token', 'year-token', 'withhold', 'secrets-guard',
  'secret-values', 'trusted-fs', 'module-scan', 'patch-trust-legacy', 'patch-trust', 'claude-trust', 'safe-git', 'shell-allowlist', 'script-trust',
  // Cron and schedule maths.
  'cron', 'when', 'wake-when', 'schedule-authority', 'schedule-follow', 'schedule-check',
  // State and its transitions.
  'wait-state', 'machine', 'land-machine', 'borrow-machine', 'inbox-empty', 'needs', 'artifact-tables', 'ci-runs', 'full-sync', 'relay', 'codex-home-share',
  'adapters/claude/normalize', 'adapters/codex/normalize', 'adapters/acp/normalize',
];

// Left for last, and only with --glue: code that mostly starts processes
// and waits on them (the adapters, main.ts, runner.ts and the parts it's
// split into). A mutant there rarely fails a test quickly: it hangs one, and
// a hang costs a whole timeout to learn almost nothing.
const GLUE = [/^src\/(?:main|runner|restart|proc|update)\.ts$/, /^src\/runner\//, /^src\/adapters\/[^/]+\/(?:adapter|appserver|connection)\.ts$/];
export const isGlue = (file: string): boolean => GLUE.some((re) => re.test(file));

// The modules to mutate, as paths from runner/: the ones named, or the
// priority list, then the rest of src/ by name, then (asked for) the glue.
export function listTargets(runnerDir: string, named: string[], withGlue: boolean): string[] {
  if (named.length > 0) {
    return named.map((name) => {
      const rel = slashed(path.relative(runnerDir, path.resolve(runnerDir, name.replace(/^runner\//, ''))));
      if (rel.startsWith('..') || !isFile(path.join(runnerDir, rel))) throw new Error(`${name} isn't a file in ${runnerDir}`);
      return rel;
    });
  }
  const all = fs.globSync('src/**/*.ts', { cwd: runnerDir }).map(slashed).filter((f) => !f.endsWith('.d.ts')).sort();
  const first = PRIORITY.map((name) => `src/${name}.ts`).filter((f) => all.includes(f));
  const rest = all.filter((f) => !first.includes(f));
  return [...first, ...rest.filter((f) => !isGlue(f)), ...(withGlue ? rest.filter(isGlue) : [])];
}

// ---- results ----------------------------------------------------------------

export type MutantResult = {
  sig: string; kind: MutantKind; line: number; column: number; original: string; replacement: string;
  // invalid: the edit didn't parse, so it was never run (a bug in this tool).
  outcome: 'killed' | 'survived' | 'timeout' | 'invalid';
  // The test file that failed, the mutant's line as it was, and how long it took.
  by?: string; text?: string; ms: number;
};
// One module's results. done: every sampled mutant was run. partial: the
// time ran out, and the next run carries on. uncovered: no test file
// reaches it. untestable: its tests fail with nothing changed (`why`).
export type FileResult = {
  key: string; at: string; status: 'done' | 'partial' | 'uncovered' | 'untestable'; why?: string;
  // How many test files reach it, the ones run (and the nearest ones that
  // were too slow to), how many mutants were to run.
  covering: number; tests: string[]; tooSlow?: string[]; mutants: number; results: MutantResult[];
};
// state.json, in the results folder: what's known of each module, and each
// test file's time with nothing changed.
export type State = { version: 1; times: Record<string, number>; files: Record<string, FileResult> };
export type Counts = { killed: number; survived: number; timedOut: number; uncovered: number; untestable: number; score: number | null };
export type Survivor = MutantResult & { file: string };

// The score is killed out of killed and survived, as a percentage. A
// timeout isn't a kill (the mutant made a test hang, which nobody would
// read as "the tests caught it"), and a mutant no test could have seen
// isn't a survivor: both are counted beside the score, not in it.
export function countOutcomes(files: FileResult[]): Counts {
  const counts = { killed: 0, survived: 0, timedOut: 0, uncovered: 0, untestable: 0 };
  for (const f of files) {
    if (f.status === 'uncovered') counts.uncovered += f.mutants;
    if (f.status === 'untestable') counts.untestable += f.mutants;
    for (const r of f.results) {
      if (r.outcome === 'killed') counts.killed++;
      if (r.outcome === 'survived') counts.survived++;
      if (r.outcome === 'timeout') counts.timedOut++;
    }
  }
  const judged = counts.killed + counts.survived;
  return { ...counts, score: judged === 0 ? null : Math.round((counts.killed / judged) * 1000) / 10 };
}

const listSurvivors = (state: State): Survivor[] =>
  Object.entries(state.files).sort(([a], [b]) => a.localeCompare(b)).flatMap(([file, f]) => f.results.filter((r) => r.outcome === 'survived').map((r) => ({ ...r, file })));

// The survivors `after` has that `before` didn't: what a night found.
export function listNewSurvivors(before: State, after: State): Survivor[] {
  const had = new Set(listSurvivors(before).map((s) => `${s.file} ${s.sig}`));
  return listSurvivors(after).filter((s) => !had.has(`${s.file} ${s.sig}`)).sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column);
}

export type Settings = { cap: number; seed: number; budgetMs: number; slowestMs: number; line?: number };

// What a module's results hang on: the module, the test files run for it,
// how its mutants were picked, and which test files sit nearest to it (so a
// new test file written for it counts as a change). While the key stays
// the same the module isn't redone, and a night carries on from the last.
// Not the times: they change every run, and would redo everything. So a
// module keeps the tests it was first given, and the number at the front
// (KEY_RULES) goes up when the rules for picking tests or making mutants
// change, which redoes them all: 2 is from 8 Dec 2026, when a module's own
// tests were given more of the budget and let be three times as slow.
const KEY_RULES = 'mutate 2';
export function getFileKey(runnerDir: string, file: string, tests: string[], settings: Settings, nearest: string[] = []): string {
  const read = (rel: string) => `${rel} ${sha(fs.readFileSync(path.join(runnerDir, rel), 'utf8'))}`;
  return sha([KEY_RULES, JSON.stringify([settings.cap, settings.seed, settings.budgetMs, settings.slowestMs, ...(settings.line ? [settings.line] : [])]), read(file), ...[...tests].sort().map(read), ...[...nearest].sort()].join('\n'));
}

function readState(results: string): State {
  try {
    const state = JSON.parse(fs.readFileSync(path.join(results, 'state.json'), 'utf8')) as State;
    if (state.version === 1 && state.files && state.times) return state;
  } catch {
    // none yet
  }
  return { version: 1, times: {}, files: {} };
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.${process.pid}`, `${JSON.stringify(value, null, 1)}\n`);
  fs.renameSync(`${file}.${process.pid}`, file);
}

// ---- the scratch copy -------------------------------------------------------

const SKIP_DIRS = new Set(['node_modules', '.git', '.build', 'target', '.fixtures', 'dist', '.swiftpm']);
// The packages the runner's tests load: its own, and the repo root's
// (test/helpers/convex-memory.ts); the others when they're installed.
const PACKAGE_DIRS = ['.', 'runner', 'mock-runner', 'features'];
// How scripts/check-remote.sh makes a check host's copy a repo: nobody's
// git settings, hooks or attributes.
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1' };
const GIT_PLAIN = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.attributesFile=/dev/null'];

// A path's real form, though its last parts may not be there yet.
function resolveReal(p: string): string {
  const missing: string[] = [];
  let at = path.resolve(p);
  while (!fs.existsSync(at) && path.dirname(at) !== at) {
    missing.unshift(path.basename(at));
    at = path.dirname(at);
  }
  return path.join(fs.realpathSync(at), ...missing);
}

const isInside = (inner: string, outer: string) => {
  const rel = path.relative(outer, inner);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

// A fresh copy of the checkout to plant bugs in: its files (what git has
// and what's new, or everything when it isn't a repo), committed as a repo
// of its own as a check host's copy is (some tests run git in the repo),
// with the checkout's node_modules linked in. Made again every run, so a
// run that was killed with a bug planted leaves nothing behind.
function makeScratch(source: string, scratch: string): void {
  const [from, to] = [resolveReal(source), resolveReal(scratch)];
  if (isInside(to, from) || isInside(from, to)) throw new Error(`The scratch copy can't be the checkout, in it or around it (${scratch}): a planted bug would land in someone's work.`);
  const marker = path.join(to, '.git', 'mutation-scratch');
  if (fs.existsSync(to) && fs.readdirSync(to).length > 0 && !fs.existsSync(marker)) throw new Error(`${scratch} isn't a scratch copy this tool made, so it's left alone. Name another folder, or an empty one.`);
  fs.rmSync(to, { recursive: true, force: true });
  const listed = fs.existsSync(path.join(from, '.git')) ? spawnSync('git', ['-C', from, 'ls-files', '-co', '--exclude-standard', '-z'], { encoding: 'utf8', maxBuffer: 1 << 28 }) : undefined;
  const files = listed?.status === 0 ? listed.stdout.split('\0').filter(Boolean) : [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(path.join(from, dir), { withFileTypes: true })) {
      if (!e.isDirectory()) files.push(path.join(dir, e.name));
      else if (!SKIP_DIRS.has(e.name)) walk(path.join(dir, e.name));
    }
  };
  if (listed?.status !== 0) walk('');
  for (const rel of files) {
    const stat = fs.lstatSync(path.join(from, rel), { throwIfNoEntry: false });
    if (!stat || stat.isDirectory()) continue;
    fs.mkdirSync(path.dirname(path.join(to, rel)), { recursive: true });
    if (stat.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(path.join(from, rel)), path.join(to, rel));
    else fs.copyFileSync(path.join(from, rel), path.join(to, rel));
  }
  const git = (...args: string[]) => {
    const done = spawnSync('git', args, { cwd: to, env: GIT_ENV, encoding: 'utf8', maxBuffer: 1 << 28 });
    if (done.status !== 0) throw new Error(`Couldn't make the scratch copy a git repo (git ${args[0]}: ${done.stderr.trim() || done.error?.message})`);
  };
  git('init', '-q', '-b', 'main', '--template=');
  git(...GIT_PLAIN, 'add', '-A');
  git(...GIT_PLAIN, '-c', 'commit.gpgSign=false', '-c', 'user.name=mutate', '-c', 'user.email=mutate@localhost', 'commit', '-qm', 'scratch copy');
  fs.writeFileSync(marker, 'Made by runner/scripts/mutate.ts, which empties this folder at the start of every run.\n');
  for (const dir of PACKAGE_DIRS) {
    const packages = path.join(from, dir, 'node_modules');
    if (fs.existsSync(packages) && fs.existsSync(path.join(to, dir))) fs.symlinkSync(fs.realpathSync(packages), path.join(to, dir, 'node_modules'));
  }
}

// ---- running tests ----------------------------------------------------------

type TestRun = { outcome: 'passed' | 'failed' | 'timeout'; ms: number; tail: string };

// The switches check.sh and the workflows give the unit tests, and none of
// what names the live runner or the thread this was started from.
// Every folder under `dir` made one its owner can empty.
function makeWritable(dir: string): void {
  fs.chmodSync(dir, 0o700);
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) makeWritable(path.join(dir, e.name));
  }
}

function makeTestEnv(tmp: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, THREADBEAR_JOB_PRIORITY: 'normal', THREADBEAR_CLI_UPDATES: 'off', THREADBEAR_SYNC: 'off', THREADBEAR_NODE: process.execPath, NSUnbufferedIO: 'YES', TMPDIR: tmp };
  env.PATH = `${path.dirname(process.execPath)}${path.delimiter}${env.PATH ?? ''}`;
  for (const name of Object.keys(env)) {
    if (name.startsWith('THREADBARE_') || /^THREADBEAR_(?:HOME|DATA_DIR|PORT|URL|LOG|THREAD_ID|THREAD_KEY|RUNNER_VERSION|RUNNER_HOME|CHECK_.*)$/.test(name)) delete env[name];
  }
  // Started from inside a test, a child would take itself for part of that run.
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_OPTIONS;
  return env;
}

// One test file, run as the suite runs it (run-test-files.mjs: its own
// process, clean-env.ts loaded first, the suite's timeout for a test), in a
// process group of its own so that stopping it stops what it started. It
// ends at the first test that fails: one is enough to kill a mutant.
function startTest(cwd: string, test: string, env: NodeJS.ProcessEnv, timeoutMs: number): { done: Promise<TestRun>; stop: () => void } {
  const started = Date.now();
  const child = spawn(process.execPath, ['--import=./test/helpers/clean-env.ts', '--test', '--test-force-exit', '--test-timeout=300000', '--test-reporter=tap', test], { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let tail = '';
  let verdict: TestRun['outcome'] | undefined;
  const stop = () => {
    try {
      if (child.pid) process.kill(-child.pid, 'SIGKILL');
    } catch {
      // gone already
    }
  };
  const timer = setTimeout(() => {
    verdict ??= 'timeout';
    stop();
  }, timeoutMs);
  const read = (chunk: Buffer) => {
    tail = (tail + chunk.toString('utf8')).slice(-4000);
    // A failing todo isn't a failure, as in node's own summary.
    if (verdict === undefined && /^\s*not ok \d+ (?!.*# (?:TODO|SKIP)\b)/m.test(tail)) {
      verdict = 'failed';
      stop();
    }
  };
  // Only what the reporter prints: a test's own stderr could say anything.
  child.stdout.on('data', read);
  child.stderr.on('data', (chunk: Buffer) => {
    tail = (tail + chunk.toString('utf8')).slice(-4000);
  });
  const done = new Promise<TestRun>((resolve) => {
    const finish = (code: number | null) => {
      clearTimeout(timer);
      resolve({ outcome: verdict ?? (code === 0 ? 'passed' : 'failed'), ms: Date.now() - started, tail });
    };
    child.on('error', () => finish(1));
    child.on('close', finish);
  });
  return { done, stop };
}

// ---- a run ------------------------------------------------------------------

export type Options = {
  source: string; scratch: string; results: string; files: string[];
  night?: string; minutes?: number; cap?: number; seed?: number; line?: number; budgetMs?: number; slowestMs?: number; concurrency?: number; times?: string; glue?: boolean; redo?: boolean; quiet?: boolean;
};
export type RanFile = Counts & { file: string; status: FileResult['status']; why?: string; mutants: number; of: number; tests: number; covering: number; seconds: number };
// A run's summary: nights/<date>/mutation.json. `totals` is everything on
// record (a night only redoes what changed), `ran` what this run did.
export type Night = {
  version: 1; started: string; ended: string; commit: string; settings: Settings; stopped: 'finished' | 'out of time' | 'interrupted';
  ran: RanFile[]; carried: number; totals: Counts; newSurvivors: Survivor[]; problems: string[];
};

export async function runMutation(options: Options): Promise<Night> {
  const started = new Date();
  const source = path.resolve(options.source);
  const runnerDir = path.join(source, 'runner');
  const settings: Settings = { cap: options.cap ?? 40, seed: options.seed ?? 1, budgetMs: options.budgetMs ?? 60_000, slowestMs: options.slowestMs ?? 30_000, ...(options.line ? { line: options.line } : {}) };
  const concurrency = options.concurrency ?? Math.max(1, Math.min(4, os.availableParallelism() - 2));
  const deadline = options.minutes ? started.getTime() + options.minutes * 60_000 : Infinity;
  const say = (line: string) => {
    if (!options.quiet) console.log(line);
  };

  const targets = listTargets(runnerDir, options.files, options.glue ?? false);
  makeScratch(source, options.scratch);
  const scratchRunner = path.join(resolveReal(options.scratch), 'runner');
  const graph = buildReverseGraph(runnerDir, fs.globSync('test/unit/**/*.test.ts', { cwd: runnerDir }).map(slashed).sort());
  const state = readState(options.results);
  const before = structuredClone(state);
  const times = mergeTimes(readTimes(options.times), state.times);
  const save = () => writeJson(path.join(options.results, 'state.json'), state);

  // Tests leave their temp folders behind when they're stopped, and a night
  // stops thousands: they get a temp folder of their own (this run's, as
  // two runs may share a machine), emptied after every mutant. A short
  // name, as some tests make sockets under it and a socket's path can't be
  // long.
  const tmp = path.join(fs.realpathSync(os.tmpdir()), `tbm${process.pid.toString(36)}`);
  const removeTmp = () => {
    // The second go is for folders a stopped test left read-only (the
    // plugin snapshots are, and the test that makes them never got to
    // take them away): rmSync says ENOTEMPTY of those.
    for (const unlock of [false, true]) {
      try {
        if (unlock) makeWritable(tmp);
        fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 2 });
        return;
      } catch {
        // or something a stopped test left running is still writing there:
        // next time, or never. Not worth the night: thrown at the end of a
        // run, it once cost the night its record (9 Dec 2026).
      }
    }
  };
  const emptyTmp = () => {
    removeTmp();
    fs.mkdirSync(tmp, { recursive: true });
  };
  const env = makeTestEnv(tmp);

  // The test files given, a few at a time, until one says stop.
  const running = new Set<() => void>();
  let interrupted = false;
  const runTests = async (tests: string[], atOnce: number, timeoutOf: (test: string) => number, isEnough: (run: TestRun) => boolean): Promise<Map<string, TestRun>> => {
    const runs = new Map<string, TestRun>();
    let next = 0;
    let halted = false;
    await new Promise<void>((resolve) => {
      const fill = () => {
        while (!halted && !interrupted && running.size < atOnce && next < tests.length) {
          const test = tests[next++]!;
          const { done, stop } = startTest(scratchRunner, test, env, timeoutOf(test));
          running.add(stop);
          void done.then((run) => {
            running.delete(stop);
            if (!halted && !interrupted) {
              runs.set(test, run);
              if (isEnough(run)) {
                halted = true;
                for (const other of running) other();
              }
            }
            fill();
          });
        }
        if (running.size === 0) resolve();
      };
      fill();
    });
    return runs;
  };
  const interrupt = () => {
    interrupted = true;
    for (const stop of running) stop();
  };
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);

  const ran: RanFile[] = [];
  // A module renamed or deleted drops out of the priority list without a word otherwise.
  const problems: string[] = options.files.length > 0 ? [] : PRIORITY.map((name) => `src/${name}.ts`).filter((f) => !isFile(path.join(runnerDir, f))).map((f) => `the priority list names ${f}, which isn't there`);
  let carried = 0;
  let stopped: Night['stopped'] = 'finished';
  try {
    for (const file of targets) {
      if (interrupted) break;
      if (Date.now() > deadline - 30_000) {
        stopped = 'out of time';
        break;
      }
      const fileStarted = Date.now();
      const original = fs.readFileSync(path.join(runnerDir, file), 'utf8');
      const listed = listMutants(original, file);
      problems.push(...listed.problems);
      const sampled = settings.line ? listed.mutants.filter((m) => m.line === settings.line) : sampleMutants(listed.mutants, settings.cap, `${settings.seed}:${file}`);
      const reach = graph.get(file);
      const closest = Math.min(...(reach?.values() ?? []));
      const nearest = [...(reach ?? [])].filter(([, hops]) => hops === closest).map(([test]) => test);
      const prior = state.files[file];
      const fresh = pickTests(reach, times, settings);
      // A test of its own that was too slow to run and now isn't: its
      // survivors may be that test's to catch, so it's all run again.
      const regained = (prior?.tooSlow ?? []).some((t) => fresh.tests.includes(t));
      const priorHolds = prior !== undefined && !options.redo && !regained && prior.tests.every((t) => reach?.has(t) && isFile(path.join(runnerDir, t))) && prior.key === getFileKey(runnerDir, file, prior.tests, settings, nearest);
      if (priorHolds && (prior.status === 'done' || prior.status === 'uncovered')) {
        carried++;
        continue;
      }
      // Carrying on a module the last run left partway: with the tests it had.
      const picked = priorHolds && prior.status === 'partial' ? { ...fresh, tests: prior.tests } : fresh;
      const entry: FileResult = priorHolds && prior.status === 'partial' ? prior
        : { key: getFileKey(runnerDir, file, picked.tests, settings, nearest), at: '', status: 'partial', covering: picked.covering, tests: picked.tests, ...(picked.tooSlow.length > 0 ? { tooSlow: picked.tooSlow } : {}), mutants: sampled.length, results: [] };
      state.files[file] = entry;
      const finish = (status: FileResult['status'], why?: string) => {
        entry.status = status;
        entry.at = new Date().toISOString();
        if (why === undefined) delete entry.why;
        else entry.why = why;
        save();
        const counts = countOutcomes([entry]);
        ran.push({ file, status, ...(why === undefined ? {} : { why }), mutants: sampled.length, of: listed.mutants.length, tests: entry.tests.length, covering: entry.covering, seconds: Math.round((Date.now() - fileStarted) / 1000), ...counts });
        const pct = counts.score === null ? '' : ` ${counts.score}%:`;
        say(`${file}${pct} ${status === 'uncovered' ? `no test reaches it (${sampled.length} mutants not run)` : status === 'untestable' ? `couldn't test: ${why}` : `${counts.killed} killed, ${counts.survived} survived, ${counts.timedOut} timed out${status === 'partial' ? ' so far' : ''} (${sampled.length} of ${listed.mutants.length} mutants, ${entry.tests.length} of ${entry.covering} test files${entry.tooSlow ? `; too slow to run: ${entry.tooSlow.slice(0, 4).join(' ')}` : ''})`}`);
      };
      // Nothing to plant (a file of types), nothing that would notice, or
      // nothing quick enough to run again and again.
      if (sampled.length === 0 || entry.tests.length === 0) {
        if (sampled.length === 0) finish('done');
        else if (picked.covering === 0) finish('uncovered');
        else finish('untestable', `every test file that reaches it is too slow to run for each mutant (--slowest ${settings.slowestMs / 1000})`);
        continue;
      }

      // With nothing changed, every test must pass, or a failure under a
      // mutant would mean nothing. One that fails gets a second go alone:
      // plenty of these start real processes, and fail on a busy machine.
      emptyTmp();
      const baseline = await runTests(entry.tests, concurrency, () => 330_000, () => false);
      for (const [test, run] of baseline) {
        if (run.outcome !== 'passed' && !interrupted) baseline.set(test, (await runTests([test], 1, () => 330_000, () => false)).get(test) ?? run);
      }
      if (interrupted) break;
      const failing = [...baseline].find(([, run]) => run.outcome !== 'passed');
      if (failing) {
        finish('untestable', `${failing[0]} fails with nothing changed, in the scratch copy (${failing[1].tail.trim().split('\n').slice(-3).join(' | ').slice(-300)})`);
        continue;
      }
      for (const [test, run] of baseline) state.times[test] = run.ms;
      // Nearest first as picked, the quickest of each distance first by what they just took.
      const order = [...entry.tests].sort((a, b) => (reach?.get(a) ?? 0) - (reach?.get(b) ?? 0) || baseline.get(a)!.ms - baseline.get(b)!.ms);
      // A mutant's test gets four times what it took with nothing changed
      // (or 20 s more, for the quick ones): past that it's a hang.
      const timeoutOf = (test: string) => Math.max(baseline.get(test)!.ms * 4, baseline.get(test)!.ms + 20_000);

      const target = path.join(scratchRunner, file);
      for (const mutant of sampled) {
        if (entry.results.some((r) => r.sig === mutant.sig)) continue;
        if (interrupted || Date.now() > deadline) break;
        const record = (outcome: MutantResult['outcome'], ms: number, by?: string) => {
          const text = original.split('\n')[mutant.line - 1]!.trim().slice(0, 200);
          entry.results.push({ sig: mutant.sig, kind: mutant.kind, line: mutant.line, column: mutant.column, original: mutant.original, replacement: mutant.replacement, outcome, ...(by ? { by } : {}), ...(outcome === 'killed' ? {} : { text }), ms });
          save();
          if (outcome !== 'killed') say(`  ${outcome === 'survived' ? 'survived' : outcome === 'timeout' ? 'timed out' : 'not run (a bad edit)'}  ${file}:${mutant.line}:${mutant.column}  ${mutant.kind}  ${shorten(mutant.original)} -> ${mutant.replacement}`);
        };
        const mutated = applyMutant(original, mutant);
        if (parseSync(file, mutated).errors.length > 0) {
          record('invalid', 0);
          continue;
        }
        const mutantStarted = Date.now();
        let runs: Map<string, TestRun>;
        try {
          fs.writeFileSync(target, mutated);
          runs = await runTests(order, concurrency, timeoutOf, (run) => run.outcome !== 'passed');
        } finally {
          fs.writeFileSync(target, original);
          emptyTmp();
        }
        // Stopped partway, the tests that were killed say nothing of the mutant.
        if (interrupted) break;
        const failed = [...runs].find(([, run]) => run.outcome === 'failed') ?? [...runs].find(([, run]) => run.outcome === 'timeout');
        record(!failed ? 'survived' : failed[1].outcome === 'failed' ? 'killed' : 'timeout', Date.now() - mutantStarted, failed?.[0]);
      }
      const isDone = sampled.every((m) => entry.results.some((r) => r.sig === m.sig));
      if (!isDone && !interrupted) stopped = 'out of time';
      finish(isDone ? 'done' : 'partial');
      if (!isDone) break;
    }
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
    removeTmp();
  }
  if (interrupted) stopped = 'interrupted';
  save();

  // (Only a checkout that's a repo itself: a plain copy inside another repo would give that one's.)
  const head = fs.existsSync(path.join(source, '.git')) ? spawnSync('git', ['-C', source, 'log', '-1', '--format=%h %s'], { encoding: 'utf8' }) : undefined;
  const night: Night = {
    version: 1, started: started.toISOString(), ended: new Date().toISOString(), commit: head?.status === 0 ? head.stdout.trim().slice(0, 100) : '', settings, stopped,
    ran, carried, totals: countOutcomes(Object.values(state.files)), newSurvivors: listNewSurvivors(before, state), problems: [...new Set(problems)],
  };
  if (options.night) writeJson(path.join(options.night, 'mutation.json'), night);
  return night;
}

// check.sh's times for the test files ("<ms> <file>" lines, written by
// test/helpers/run-test-files.mjs --times): the one given, or the first of
// the places check.sh keeps its records.
function readTimes(file: string | undefined): Map<string, number> {
  const home = os.homedir();
  const places = file ? [file] : ['.cache/threadbear-check/passes', 'Library/Caches/Threadbear/check-passes', '.cache/threadbear/check-passes'].map((d) => path.join(home, d, 'test-times'));
  const out = new Map<string, number>();
  for (const place of places) {
    let text: string;
    try {
      text = fs.readFileSync(place, 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split('\n')) {
      const m = /^(\d+) (\S.*)$/.exec(line);
      if (m) out.set(m[2]!, Number(m[1]));
    }
    break;
  }
  return out;
}

// ---- reading the results ----------------------------------------------------

// On one line, however long what it replaced was (a removed return can be a paragraph).
const shorten = (text: string, most = 70) => (text.replace(/\s+/g, ' ').length > most ? `${text.replace(/\s+/g, ' ').slice(0, most)}…` : text.replace(/\s+/g, ' '));
const showSurvivor = (s: Survivor) => `  ${s.file}:${s.line}:${s.column}  ${s.kind}  ${shorten(s.original)} -> ${s.replacement}${s.text ? `    in: ${shorten(s.text, 160)}` : ''}`;
const showScore = (c: Counts) => `${c.score === null ? 'no score yet' : `score ${c.score}%`} (${c.killed} killed, ${c.survived} survived, ${c.timedOut} timed out)`;

// The latest night in a few lines: the score, the weakest modules, the new
// survivors, and what couldn't be judged. For an agent or Mike over ssh.
export function formatReport(results: string, most = 10): string {
  const state = readState(results);
  const nights = fs.globSync('nights/*/mutation.json', { cwd: results }).map(slashed).sort();
  const latest = nights[nights.length - 1];
  const lines: string[] = [];
  const files = Object.entries(state.files).sort(([a], [b]) => a.localeCompare(b));
  const totals = countOutcomes(files.map(([, f]) => f));
  let fresh: Survivor[] | undefined;
  if (latest) {
    const night = JSON.parse(fs.readFileSync(path.join(results, latest), 'utf8')) as Night;
    const minutes = Math.round((Date.parse(night.ended) - Date.parse(night.started)) / 60_000);
    lines.push(`Mutation testing, night ${latest.split('/')[1]}${night.commit ? ` (main at ${night.commit})` : ''}: ${night.ran.length} modules run in ${minutes} min (${night.stopped}), ${night.carried} unchanged since an earlier night.`);
    const sum = (pick: (r: RanFile) => number) => night.ran.reduce((n, r) => n + pick(r), 0);
    const [killed, survived] = [sum((r) => r.killed), sum((r) => r.survived)];
    lines.push(`That night: ${showScore({ killed, survived, timedOut: sum((r) => r.timedOut), uncovered: 0, untestable: 0, score: killed + survived === 0 ? null : Math.round((killed / (killed + survived)) * 1000) / 10 })}.`);
    fresh = night.newSurvivors;
    for (const problem of night.problems.slice(0, most)) lines.push(`problem: ${problem}`);
  } else lines.push('Mutation testing: no night on record yet.');
  const judged = files.filter(([, f]) => f.results.length > 0);
  lines.push(`On record: ${showScore(totals)} over ${judged.length} modules${judged.some(([, f]) => f.status === 'partial') ? ' (one of them partway)' : ''}.`);
  const weakest = judged.map(([file, f]) => ({ file, ...countOutcomes([f]) })).filter((f) => f.score !== null && f.survived > 0).sort((a, b) => a.score! - b.score! || b.survived - a.survived).slice(0, 5);
  if (weakest.length > 0) lines.push(`Weakest: ${weakest.map((f) => `${f.file} ${f.score}% (${f.survived} of ${f.killed + f.survived} survived)`).join(', ')}.`);
  if (fresh) {
    lines.push(fresh.length === 0 ? 'No new survivors.' : `New survivors (${fresh.length}${fresh.length > most ? `, the first ${most}` : ''}):`);
    lines.push(...fresh.slice(0, most).map(showSurvivor));
  }
  const names = (status: FileResult['status']) => files.filter(([, f]) => f.status === status).map(([file, f]) => (f.why ? `${file} (${f.why.slice(0, 120)})` : file));
  if (names('uncovered').length > 0) lines.push(`no test reaches: ${names('uncovered').join(', ')}`);
  if (names('untestable').length > 0) lines.push(`could not be tested: ${names('untestable').join(', ')}`);
  lines.push(`Every survivor: node runner/scripts/mutate.ts --survivors [part of a path] --results ${results}`);
  return lines.join('\n');
}

// ---- the command ------------------------------------------------------------

async function main(argv: string[]): Promise<number> {
  const flags = new Map<string, string>();
  const files: string[] = [];
  const WITH_VALUE = ['source', 'results', 'scratch', 'night', 'minutes', 'cap', 'seed', 'line', 'budget', 'slowest', 'concurrency', 'times'];
  const ALONE = ['list', 'report', 'survivors', 'glue', 'redo'];
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i]!.startsWith('--') ? argv[i]!.slice(2) : undefined;
    if (name === undefined) files.push(argv[i]!);
    else if (WITH_VALUE.includes(name) && argv[i + 1] !== undefined) flags.set(name, argv[++i]!);
    else if (ALONE.includes(name)) flags.set(name, '');
    else {
      console.error(`mutate.ts: unknown option ${argv[i]}, or one with its value missing (the top of the file lists them)`);
      return 2;
    }
  }
  const count = (name: string): number | undefined => {
    const value = flags.get(name);
    if (value === undefined) return undefined;
    if (!/^\d+$/.test(value)) throw new Error(`--${name} takes a whole number, not ${value}`);
    return Number(value);
  };
  // (Its own checkout as a URL, not a path joined to this file's folder:
  // scripts/check-cache.mjs reads that as "this file's tests read the whole
  // checkout", and they read none of it.)
  const source = path.resolve(flags.get('source') ?? fileURLToPath(new URL('../../', import.meta.url)));
  const results = path.resolve(flags.get('results') ?? path.join(os.tmpdir(), 'threadbear-mutation'));
  if (flags.has('report')) {
    console.log(formatReport(results));
    return 0;
  }
  if (flags.has('survivors')) {
    const survivors = listSurvivors(readState(results)).filter((s) => files.length === 0 || files.some((part) => s.file.includes(part)));
    console.log(survivors.length === 0 ? 'No survivors on record.' : survivors.map(showSurvivor).join('\n'));
    return 0;
  }
  const runnerDir = path.join(source, 'runner');
  if (flags.has('list')) {
    const graph = buildReverseGraph(runnerDir, fs.globSync('test/unit/**/*.test.ts', { cwd: runnerDir }).map(slashed).sort());
    // The times a run with these results would pick by: its own, where it has them.
    const times = new Map<string, number>([...readTimes(flags.get('times')), ...Object.entries(readState(results).times)]);
    const most = files.length > 0 ? Infinity : 8;
    for (const file of listTargets(runnerDir, files, flags.has('glue'))) {
      const { mutants, problems } = listMutants(fs.readFileSync(path.join(runnerDir, file), 'utf8'), file);
      const picked = pickTests(graph.get(file), times, { budgetMs: (count('budget') ?? 60) * 1000, slowestMs: (count('slowest') ?? 30) * 1000 });
      console.log(`${file}: ${mutants.length} mutants; ${picked.covering} test files reach it, and ${picked.tests.length} would be run: ${picked.tests.slice(0, most).join(' ')}${picked.tests.length > most ? ' ...' : ''}${picked.tooSlow.length > 0 ? `; too slow to run: ${picked.tooSlow.join(' ')}` : ''}`);
      for (const m of files.length > 0 ? mutants : []) console.log(`  ${file}:${m.line}:${m.column}  ${m.kind}  ${m.original} -> ${m.replacement}`);
      for (const problem of problems) console.log(`  problem: ${problem}`);
    }
    return 0;
  }
  const options: Options = { source, results, files, scratch: path.resolve(flags.get('scratch') ?? path.join(results, 'scratch')), glue: flags.has('glue'), redo: flags.has('redo') };
  const [night, times, minutes, cap, seed, line, concurrency, budget, slowest] = [flags.get('night'), flags.get('times'), count('minutes'), count('cap'), count('seed'), count('line'), count('concurrency'), count('budget'), count('slowest')];
  if (line !== undefined && files.length !== 1) throw new Error('--line goes with the one file it is a line of');
  if (night !== undefined) options.night = path.resolve(night);
  if (times !== undefined) options.times = times;
  if (minutes !== undefined) options.minutes = minutes;
  if (cap !== undefined) options.cap = cap;
  if (seed !== undefined) options.seed = seed;
  if (line !== undefined) options.line = line;
  if (concurrency !== undefined) options.concurrency = Math.max(1, concurrency);
  if (budget !== undefined) options.budgetMs = budget * 1000;
  if (slowest !== undefined) options.slowestMs = slowest * 1000;
  const done = await runMutation(options);
  console.log(`${done.ran.length} modules run, ${done.carried} unchanged (${done.stopped}). On record: ${showScore(done.totals)}; ${done.newSurvivors.length} new survivors. Results in ${results}.`);
  for (const problem of done.problems) console.log(`problem: ${problem}`);
  return done.stopped === 'interrupted' ? 130 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e: unknown) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
