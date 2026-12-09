// check.sh's "unused exports" step (scripts/unused-exports.mjs): an export
// nothing imports any more fails a landing, so dead code and old APIs don't
// sit around for agents to copy (Mike, 8 Dec 2026). Each test builds a small
// repo in a temp folder, laid out like this one, and reads what the scan
// says about it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
// @ts-expect-error a plain .mjs script, no types
import { scanExports, parseAllowList } from '../../../scripts/unused-exports.mjs';
import { tmpDir } from '../helpers/tmp.ts';

type Finding = { file: string; name: string; line: number; ownUse: boolean };
type Scan = { unused: Finding[]; testOnly: Finding[] };

const script = path.resolve(import.meta.dirname, '../../../scripts/unused-exports.mjs');

function repoOf(files: Record<string, string>): string {
  const root = tmpDir('tb-unused-exports-');
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  return root;
}
const scan = (files: Record<string, string>): Scan => scanExports(repoOf(files)) as Scan;
const keys = (list: Finding[]) => list.map((f) => `${f.file}:${f.name}`).sort();
function run(root: string, ...args: string[]) {
  const r = spawnSync(process.execPath, [script, '--root', root, ...args], { encoding: 'utf8' });
  return { status: r.status, out: r.stdout + r.stderr };
}

test('an export nothing imports is found, and one its own file still uses says so', () => {
  const found = scan({
    'runner/src/a.ts': 'export const used = 1;\nexport const dead = 2;\nexport function helper() {}\nhelper();\nconst late = 3;\nexport { late, late as other };\n',
    'runner/src/b.ts': "import { used, other } from './a.ts';\nconsole.log(used, other);\n",
  });
  assert.deepEqual(keys(found.unused), ['runner/src/a.ts:dead', 'runner/src/a.ts:helper', 'runner/src/a.ts:late']);
  const by = new Map(found.unused.map((f) => [f.name, f]));
  assert.equal(by.get('dead')?.ownUse, false);
  assert.equal(by.get('dead')?.line, 2);
  assert.equal(by.get('helper')?.ownUse, true);
  // `late` is still exported under another name that is imported.
  assert.equal(by.get('late')?.ownUse, true);
  assert.deepEqual(found.testOnly, []);
});

test('a property or a word in a comment with the same name is not the file using it', () => {
  const found = scan({
    'runner/src/a.ts': '// dead is gone\nexport const dead = 1;\nexport const short = 3;\nexport const box = { dead: 2, short };\nconsole.log(box.dead);\n',
    'runner/src/b.ts': "import { box } from './a.ts';\nconsole.log(box);\n",
  });
  assert.deepEqual(keys(found.unused), ['runner/src/a.ts:dead', 'runner/src/a.ts:short']);
  assert.equal(found.unused[0]?.ownUse, false);
  // `{ short }` is a use of it.
  assert.equal(found.unused[1]?.ownUse, true);
});

test('a re-export uses what it names, and is itself an export that needs a user', () => {
  const found = scan({
    'runner/src/x.ts': 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\nexport default 4;\n',
    'runner/src/barrel.ts': "export { a, b as bee } from './x.ts';\nexport { default as four } from './x.ts';\n",
    'runner/src/user.ts': "import { a } from './barrel.ts';\nconsole.log(a);\n",
  });
  assert.deepEqual(keys(found.unused), ['runner/src/barrel.ts:bee', 'runner/src/barrel.ts:four', 'runner/src/x.ts:c']);
});

test('export * and a namespace import use everything in the file they name', () => {
  const found = scan({
    'runner/src/x.ts': 'export const a = 1;\nexport const b = 2;\n',
    'runner/src/y.ts': 'export const c = 1;\nexport type D = string;\n',
    'runner/src/z.ts': 'export const e = 1;\n',
    'runner/src/barrel.ts': "export * from './x.ts';\nexport * as zed from './z.ts';\n",
    'runner/src/user.ts': "import * as y from './y.ts';\nconsole.log(y);\n",
  });
  // Only the barrel's own name is left with no user.
  assert.deepEqual(keys(found.unused), ['runner/src/barrel.ts:zed']);
});

test('type-only imports, default imports and imports with no extension or a .js one count', () => {
  const found = scan({
    'web/src/types.ts': 'export type Used = string;\nexport interface Also { a: number }\nexport type Dead = number;\n',
    'web/src/view.tsx': 'export default function View() { return null; }\nexport const extra = 1;\n',
    'web/src/lib/index.ts': 'export const fromIndex = 1;\n',
    'web/src/main.tsx': "import type { Used } from './types';\nimport { type Also } from './types.js';\nimport View from './view';\nimport { fromIndex } from './lib';\nconsole.log(View, fromIndex, null as unknown as Used | Also);\n",
  });
  assert.deepEqual(keys(found.unused), ['web/src/types.ts:Dead', 'web/src/view.tsx:extra']);
});

test('import() and typeof import() of a plain string use the whole file, in code, types and JSDoc', () => {
  const found = scan({
    'runner/src/lazy.ts': 'export const a = 1;\nexport const b = 2;\n',
    'runner/src/shape.ts': 'export type A = 1;\nexport const b = 2;\n',
    'runner/src/doc.ts': 'export type A = 1;\n',
    'runner/src/req.ts': 'export const a = 1;\n',
    'runner/src/none.ts': 'export const a = 1;\n',
    'runner/src/user.ts':
      "const lazy = await import('./lazy.ts');\ntype Shape = typeof import('./shape.ts');\n" +
      "const m = await import(process.argv[2]!);\nconsole.log(lazy, m, './none.ts', null as unknown as Shape);\n",
    'scripts/tool.mjs': "/** @param {import('../runner/src/doc.ts').A} a */\nfunction f(a) { return a; }\nf(1);\n",
    'scripts/old.cjs': "const req = require('../runner/src/req.ts');\nconsole.log(req);\n",
  });
  assert.deepEqual(keys(found.unused), ['runner/src/none.ts:a']);
});

test('an import() whose names are read where it is used takes just those names', () => {
  const found = scan({
    'runner/src/picked.ts': 'export type A = 1;\nexport type B = 2;\nexport namespace N { export type Inner = 1 }\n',
    'runner/src/parts.ts': 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\nexport const d = 4;\n',
    'runner/src/rest.ts': 'export const a = 1;\nexport const b = 2;\n',
    'runner/src/user.ts':
      "type P = import('./picked.ts').A | import('./picked.ts').N.Inner;\n" +
      "const { a, b: renamed } = await import('./parts.ts');\nconst c = (await import('./parts.ts')).c;\n" +
      "const { a: first, ...others } = await import('./rest.ts');\nconsole.log(a, renamed, c, first, others, null as unknown as P);\n",
  });
  assert.deepEqual(keys(found.unused), ['runner/src/parts.ts:d', 'runner/src/picked.ts:B']);
});

test('a type in the signature of an export that is used goes with it; one only a body or an unused export names does not', () => {
  const found = scan({
    'runner/src/a.ts':
      'export type Options = { n: number };\nexport type Result = { ok: boolean };\nexport type Inner = number;\nexport type Lost = string;\nexport type Field = 1;\nexport type Arg = 2;\nexport type Mixed = 3;\n' +
      'export function run(o: Options): Result | null { const x: Inner = o.n; return x ? { ok: true } : null; }\n' +
      'export function unusedFn(l: Lost): void { void l; }\n' +
      'export class Box { size?: Field; grow(by: Arg): void { void by; } }\n' +
      'export const methods = { mix(m: Mixed): void { void m; } };\n' +
      'export type Holder = { lost: Lost };\n',
    'runner/src/b.ts': "import { run, Box, methods, type Holder } from './a.ts';\nconsole.log(run, Box, methods, null as unknown as Holder);\n",
  });
  // Lost is named by an export nothing imports and by a type, which is no function's shape.
  assert.deepEqual(keys(found.unused), ['runner/src/a.ts:Inner', 'runner/src/a.ts:Lost', 'runner/src/a.ts:unusedFn']);
  assert.equal(found.unused.find((f) => f.name === 'Inner')?.ownUse, true);
});

test('a test that loads a file by a path it works out still counts: import(path.join(...)), new URL, the Convex loader', () => {
  const found = scan({
    'runner/src/joined.ts': 'export const a = 1;\n',
    'runner/src/named.ts': 'export const a = 1;\n',
    'runner/src/url.ts': 'export const a = 1;\n',
    'features/support/gpui.ts': 'export const a = 1;\n',
    'runner/src/fixture.ts': 'export const a = 1;\n',
    'runner/test/unit/a.test.ts':
      "import path from 'node:path';\nimport { pathToFileURL } from 'node:url';\nconst ROOT = path.resolve(import.meta.dirname, '../../..');\n" +
      "const joined = await import(pathToFileURL(path.join(import.meta.dirname, '..', '..', 'src', 'joined.ts')).href);\n" +
      "const named = '../../src/named.ts';\nconst n = await import(named);\n" +
      "const g = await import(path.join(ROOT, 'features/support/gpui.ts'));\n" +
      "const script = `await import(${JSON.stringify(new URL('../../src/url.ts', import.meta.url).href)})`;\n" +
      // A path that is only a string in the file is not a load.
      "console.log(joined, n, g, script, 'runner/src/fixture.ts', '../../src/fixture.ts');\n",
    'convex/boxes.ts': 'export const helper = 1;\n',
    'convex/boxProviders/fly.ts': 'export const flyProvider = 1;\n',
    'convex/other.ts': 'export const helper = 1;\n',
    'relay/convex/relay.ts': 'export const helper = 1;\n',
    'runner/test/helpers/convex-memory.ts': 'export function load(name: string, root = "convex") { return { name, root }; }\n',
    'runner/test/unit/b.test.ts':
      "import { load } from '../helpers/convex-memory.ts';\nconst RELAY = 'relay/convex';\nconsole.log(load('boxes'), load('boxProviders/fly'), load('relay', RELAY));\n",
  });
  assert.deepEqual(keys(found.unused), ['convex/other.ts:helper', 'runner/src/fixture.ts:a']);
  // (features/ is itself tests, so a test loading its driver is simply a use.)
  assert.deepEqual(keys(found.testOnly), [
    'convex/boxProviders/fly.ts:flyProvider',
    'convex/boxes.ts:helper',
    'relay/convex/relay.ts:helper',
    'runner/src/joined.ts:a',
    'runner/src/named.ts:a',
    'runner/src/url.ts:a',
  ]);
});

test('an export only test files import is reported apart, not as unused', () => {
  const found = scan({
    'runner/src/a.ts': 'export function inner() {}\nexport function both() {}\nexport function dead() {}\ninner();\n',
    'runner/src/b.ts': "import { both } from './a.ts';\nboth();\n",
    'runner/test/unit/a.test.ts': "import { inner, both } from '../../src/a.ts';\ninner();\nboth();\n",
    'web/src/math.ts': 'export const add = 1;\n',
    'web/src/math.test.ts': "import { add } from './math.ts';\nexport const shared = add;\n",
    'web/src/other.test.ts': "import { shared } from './math.test.ts';\nconsole.log(shared);\n",
  });
  assert.deepEqual(keys(found.unused), ['runner/src/a.ts:dead']);
  // A test file's own export used by another test file is simply used.
  assert.deepEqual(keys(found.testOnly), ['runner/src/a.ts:inner', 'web/src/math.ts:add']);
});

test('the folders that only use code count as users: scripts, the mock runner, patches, configs', () => {
  const found = scan({
    'runner/src/a.ts': 'export const one = 1;\nexport const two = 2;\nexport const three = 3;\nexport const four = 4;\nexport const five = 5;\nexport const six = 6;\n',
    'scripts/setup.mjs': "import { one } from '../runner/src/a.ts';\nconsole.log(one);\n",
    'mock-runner/server.mjs': "import { two } from '../runner/src/a.ts';\nconsole.log(two);\n",
    '.threadbear/patches/land.ts': "import { three } from '../../runner/src/a.ts';\nexport default { three };\n",
    'web/vite.config.ts': "import { four } from '../runner/src/a.ts';\nexport default { four };\n",
    'runner/bin/tb': "#!/usr/bin/env node\nimport { five } from '../src/a.ts';\nconsole.log(five);\n",
    'runner/bin/tb.cmd': '@echo off\r\nnode "%~dp0tb" %*\r\n',
    'runner/bin/helper': '#!/bin/sh\nexec true\n',
    // Another checkout's files under a dot folder, and packages, are nobody's users.
    '.claude/worktrees/x/runner/src/b.ts': "import { six } from '../../../../../runner/src/a.ts';\nconsole.log(six);\n",
    'node_modules/pkg/index.js': "import { six } from '../../runner/src/a.ts';\nconsole.log(six);\n",
  });
  assert.deepEqual(keys(found.unused), ['runner/src/a.ts:six']);
});

test('Convex functions are called by name from other languages, so only their helpers are held to imports', () => {
  const found = scan({
    'convex/boxes.ts':
      "import { mutation, internalQuery } from './_generated/server';\nimport { machines } from './machines';\n" +
      'export const create = mutation({ args: {}, handler: async () => null });\n' +
      'export const peek = internalQuery({ args: {}, handler: async () => null });\n' +
      'export const step = machines.internalMutation({ args: {}, handler: async () => null });\n' +
      'const later = mutation({ args: {}, handler: async () => null });\nexport { later };\n' +
      'export const helper = () => 1;\nexport const table = v.object({});\n',
    'convex/machines.ts': 'export const machines = {} as { internalMutation: (x: unknown) => unknown };\n',
    'convex/schema.ts': 'export default defineSchema({});\nexport const leftover = 1;\n',
    'convex/http.ts': 'const http = httpRouter();\nexport default http;\n',
    'convex/lib.ts': 'export default 1;\n',
    // The generated api imports every file whole: it isn't a user.
    'convex/_generated/api.d.ts': 'import type * as boxes from "../boxes.js";\nimport type * as schema from "../schema.js";\nexport declare const api: typeof boxes & typeof schema;\n',
    'relay/convex/relay.ts': 'export const send = action({ args: {}, handler: async () => null });\nexport const dead = 1;\n',
    // Outside a Convex folder the same shape is an ordinary export.
    'runner/src/fake.ts': 'export const create = mutation({});\n',
  });
  assert.deepEqual(keys(found.unused), [
    'convex/boxes.ts:helper',
    'convex/boxes.ts:table',
    'convex/lib.ts:default',
    'convex/schema.ts:leftover',
    'relay/convex/relay.ts:dead',
    'runner/src/fake.ts:create',
  ]);
});

test('entry points are used without an import: package.json, HTML pages and config files', () => {
  const found = scan({
    'features/package.json': JSON.stringify({ main: './tools/main.ts', bin: { spec: 'tools/cli.ts' }, exports: { '.': { import: './tools/api.ts' }, './x': './tools/x.ts' } }),
    'features/tools/main.ts': 'export const a = 1;\n',
    'features/tools/cli.ts': 'export const a = 1;\n',
    'features/tools/api.ts': 'export const a = 1;\n',
    'features/tools/x.ts': 'export const a = 1;\n',
    'features/tools/loose.ts': 'export const a = 1;\n',
    'features/cucumber.mjs': 'export default { import: [] };\nexport const extra = 1;\n',
    'web/index.html': '<html><body><script type="module" src="/src/main.tsx"></script><script src="./src/second.ts"></script></body></html>\n',
    'web/src/main.tsx': 'export const mounted = true;\n',
    'web/src/second.ts': 'export const b = 1;\n',
    'web/src/app.config.ts': 'export default {};\nexport const other = 1;\n',
  });
  assert.deepEqual(keys(found.unused), ['features/cucumber.mjs:extra', 'features/tools/loose.ts:a', 'web/src/app.config.ts:other']);
});

test('folders outside the checked ones are never reported', () => {
  const found = scan({
    'scripts/tool.mjs': 'export const a = 1;\n',
    'runner/test/helpers/x.ts': 'export const a = 1;\n',
    'site/src/site.js': 'export const a = 1;\n',
    'runner/evals/run.ts': 'export const dead = 1;\n',
  });
  assert.deepEqual(keys(found.unused), ['runner/evals/run.ts:dead']);
});

test('a checked file that does not parse fails the scan and names the file; one elsewhere is only noted', () => {
  assert.throws(() => scan({ 'runner/src/broken.ts': 'export const = ;\n' }), /runner\/src\/broken\.ts:1/);
  const found = scanExports(repoOf({ 'docs/mockup/page.js': 'const = {{ template }};\n', 'runner/src/a.ts': 'export const dead = 1;\n' })) as Scan & { unread: string[] };
  assert.deepEqual(keys(found.unused), ['runner/src/a.ts:dead']);
  assert.match(found.unread.join('\n'), /^docs\/mockup\/page\.js:1 /);
});

test('the allow list: listed findings pass, a new one fails and says what to do, a stale line never fails', () => {
  const root = repoOf({
    'runner/src/a.ts': 'export const old = 1;\nexport const fresh = 2;\nexport function mine() {}\nmine();\n',
    'scripts/unused-exports-allow.txt': '# kept\nrunner/src/a.ts:old\nrunner/src/a.ts:mine  # the app calls it by name\nrunner/src/gone.ts:removed\n',
  });
  const failed = run(root);
  assert.equal(failed.status, 1, failed.out);
  assert.match(failed.out, /runner\/src\/a\.ts:2 +fresh/);
  assert.doesNotMatch(failed.out, /a\.ts:1 +old|a\.ts:3 +mine/);
  assert.match(failed.out, /delete it/i);
  assert.match(failed.out, /drop `export`/);
  assert.match(failed.out, /--update/);

  fs.writeFileSync(path.join(root, 'runner/src/a.ts'), 'export const old = 1;\nexport function mine() {}\nmine();\n');
  const passed = run(root);
  assert.equal(passed.status, 0, passed.out);
  assert.match(passed.out, /1 line.*no longer/);

  // --update writes what's found now: the stale line goes, a reason stays.
  fs.writeFileSync(path.join(root, 'runner/src/a.ts'), 'export const old = 1;\nexport const fresh = 2;\nexport function mine() {}\nmine();\n');
  const updated = run(root, '--update');
  assert.equal(updated.status, 0, updated.out);
  const text = fs.readFileSync(path.join(root, 'scripts/unused-exports-allow.txt'), 'utf8');
  assert.deepEqual([...(parseAllowList(text) as Map<string, string>)], [
    ['runner/src/a.ts:fresh', ''],
    ['runner/src/a.ts:mine', 'the app calls it by name'],
    ['runner/src/a.ts:old', ''],
  ]);
  assert.match(text, /^#/);
  assert.equal(run(root).status, 0);
});

test('with no allow list yet, every finding is new', () => {
  const root = repoOf({ 'runner/src/a.ts': 'export const dead = 1;\n' });
  const r = run(root);
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /runner\/src\/a\.ts:1 +dead/);
});
