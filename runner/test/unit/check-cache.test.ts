// check.sh's pass records (scripts/check-cache.mjs): a step or a runner unit
// test file that passed with the same inputs is skipped, in any worktree,
// after a rebase or a release coming in (Ville, 21 Nov 2026: "Keep track of
// changes and only run the deltas").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// @ts-expect-error a plain .mjs script, no types
import { treeOf, stepKey, testKeys, passed, sameAsRelease } from '../../../scripts/check-cache.mjs';
import { copyCheckGitFiles } from '../helpers/check-git-files.ts';

const repo = path.resolve(import.meta.dirname, '../../..');

function tmp(name: string) {
  return fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), `tb-check-cache-${name}-`));
}
function writer(root: string) {
  return (rel: string, text: string, mode?: number) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
    if (mode) fs.chmodSync(path.join(root, rel), mode);
  };
}
const git = (root: string, ...args: string[]) => {
  const r = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
};

test('a git checkout and a plain copy with the same files agree, dirty files included', () => {
  const a = tmp('git');
  const b = tmp('plain');
  try {
    for (const root of [a, b]) {
      const put = writer(root);
      put('runner/src/x.ts', 'export const x = 1;\n');
      put('docs/guide.md', '# guide\n');
    }
    git(a, 'init', '-q');
    git(a, 'add', '.');
    git(a, '-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'one');
    assert.deepEqual([...treeOf(a)].sort(), [...treeOf(b)].sort());
    // An edit not yet committed, and a new file, count as what they hold.
    for (const root of [a, b]) {
      writer(root)('runner/src/x.ts', 'export const x = 2;\n');
      writer(root)('runner/src/y.ts', 'export const y = 1;\n');
    }
    assert.deepEqual([...treeOf(a)].sort(), [...treeOf(b)].sort());
    assert.equal(treeOf(a).size, 3);
  } finally {
    fs.rmSync(a, { recursive: true, force: true });
    fs.rmSync(b, { recursive: true, force: true });
  }
});

test("a step's key changes with what it reads, its command, the check and Node, not with other files", () => {
  const tree = new Map([
    ['site/build.mjs', 'a1'], ['docs/guide.md', 'b1'], ['runner/src/x.ts', 'c1'], ['check.sh', 'd1'], ['README.md', 'e1'],
  ]);
  const key = (t: Map<string, string>, name = 'site build', args = ['node', 'scripts/build.mjs', '--check']) => stepKey(t, name, args);
  const base = key(tree);
  assert.match(base, /^[0-9a-f]{64}$/);
  assert.equal(key(new Map([...tree, ['runner/src/x.ts', 'c2']])), base, 'the runner is nothing the site reads');
  assert.notEqual(key(new Map([...tree, ['docs/guide.md', 'b2']])), base);
  assert.notEqual(key(new Map([...tree, ['check.sh', 'd2']])), base);
  assert.notEqual(key(tree, 'site build', ['node', 'scripts/build.mjs']), base);
  // Where the checkout is doesn't matter.
  assert.equal(stepKey(tree, 'site build', ['/a/b/site/x'], { root: '/a/b' }), stepKey(tree, 'site build', ['/c/site/x'], { root: '/c' }));
  // The tool's version is part of it.
  assert.notEqual(stepKey(tree, 'desktop lint', ['cargo'], { tools: 'cargo 1.90' }), stepKey(tree, 'desktop lint', ['cargo'], { tools: 'cargo 1.91' }));
  // A step it doesn't know reads everything: skipped only when nothing changed.
  assert.notEqual(key(new Map([...tree, ['README.md', 'e2']]), 'brand new step'), key(tree, 'brand new step'));
  // Lint reads the files it's given, and the types of all the code they
  // might import (its type-aware rules), but no docs.
  const lint = (t: Map<string, string>) => stepKey(t, 'lint', ['npm', 'run', 'lint:files', '--', 'runner/src/x.ts']);
  assert.equal(lint(new Map([...tree, ['docs/guide.md', 'b2']])), lint(tree));
  assert.notEqual(lint(new Map([...tree, ['runner/src/x.ts', 'c2']])), lint(tree));
  assert.notEqual(lint(new Map([...tree, ['site/build.mjs', 'a2']])), lint(tree), 'code it could import');
  // The unused exports check reads every module, wherever it is, the pages
  // that load them and its own list of what passes, but no docs.
  const unused = (t: Map<string, string>) => stepKey(t, 'unused exports', ['node', 'scripts/unused-exports.mjs']);
  assert.equal(unused(new Map([...tree, ['docs/guide.md', 'b2']])), unused(tree));
  assert.notEqual(unused(new Map([...tree, ['site/build.mjs', 'a2']])), unused(tree));
  assert.notEqual(unused(new Map([...tree, ['web/index.html', 'h1']])), unused(tree));
  assert.notEqual(unused(new Map([...tree, ['scripts/unused-exports-allow.txt', 'l1']])), unused(tree));
  // The runner's typecheck follows its imports out of runner/ (convex/,
  // web/), so any code counts; docs don't.
  const tsc = (t: Map<string, string>) => stepKey(t, 'runner typecheck', ['npm', 'run', 'typecheck']);
  assert.notEqual(tsc(new Map([...tree, ['convex/push.ts', 'x']])), tsc(tree));
  assert.equal(tsc(new Map([...tree, ['docs/guide.md', 'b2']])), tsc(tree));
  // web's tests read shared/cases; the features' typecheck desktop/scripts'
  // own-folder.ts; the Swift app links to the iPhone kit's files.
  const web = (t: Map<string, string>) => stepKey(t, 'web tests', ['npm', 'run', 'web:test']);
  assert.notEqual(web(new Map([...tree, ['shared/cases/turns.json', 'x']])), web(tree));
  const features = (t: Map<string, string>) => stepKey(t, 'features typecheck', ['npm', 'run', 'typecheck']);
  assert.notEqual(features(new Map([...tree, ['desktop/scripts/own-folder.ts', 'x']])), features(tree));
  const app = (t: Map<string, string>) => stepKey(t, 'app build', ['swift', 'build']);
  assert.notEqual(app(new Map([...tree, ['ios/ThreadbearKit/Sources/ThreadbearKit/Wire.swift', 'x']])), app(tree));
  // The deploy tests aren't in the table: they read everything.
  const deploy = (t: Map<string, string>) => stepKey(t, 'runner deploy tests', ['bash', 'test/deploy/run.sh']);
  assert.notEqual(deploy(new Map([...tree, ['README.md', 'e2']])), deploy(tree));
  // Installs and end-to-end runs are never skipped.
  assert.equal(stepKey(tree, 'runner packages', ['npm', 'ci']), '');
  assert.equal(stepKey(tree, 'runner e2e', ['node']), '');
  // Nor the raised lint counts: the same files pass against one main and
  // fail against another, and main's copy of the file is no part of the tree.
  assert.equal(stepKey(tree, 'lint suppressions', ['node', 'scripts/check-suppressions.mjs']), '');
});

test('guide wording keeps the cached instruction link, but a missing guide or a content reader reruns', (t) => {
  const root = tmp('guide');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const put = writer(root);
  const mcp = 'runner/src/threadbear-mcp.ts';
  const instructions = [
    'export function guidePath() {',
    "  return path.join(release?.checkout ?? sourceRepo, 'docs', 'guide.md');",
    '}',
    'export function guideLine(file = guidePath(), exists: (p: string) => boolean = fs.existsSync): string {',
    "  if (!exists(file)) return '';",
    '  return `Read ${file}`;',
    '}',
    'export function patchesLine(guide = guidePath(), exists: (p: string) => boolean = fs.existsSync): string {',
    "  const protocol = path.join(path.dirname(guide), 'protocol', 'patches.md');",
    '  return protocol;',
    '}',
  ].join('\n');
  put(mcp, instructions);
  const use = "import { guideLine } from '../../src/threadbear-mcp.ts';\nguideLine();\n";
  put('runner/test/unit/link.test.ts', use);
  put('runner/test/unit/read.test.ts', use + "readFileSync('docs/guide.md');");
  put('runner/test/unit/path.test.ts', "import { guidePath } from '../../src/threadbear-mcp.ts';\nreadFileSync(guidePath());");
  put('docs/guide.md', 'first');
  const files = ['link', 'read', 'path'].map((n) => `test/unit/${n}.test.ts`);
  const initial = treeOf(root);
  const old = testKeys(root, initial, files);
  function check(expected: boolean[]) {
    const tree = treeOf(root);
    const keys = testKeys(root, tree, files, { withFiles: true });
    assert.deepEqual(files.map((f) => keys.get(f).key === old.get(f)), expected);
    assert.deepEqual(files.map((f) => sameAsRelease(tree, { tree: initial }, keys.get(f).files)), expected);
  }
  put('docs/guide.md', 'second');
  check([true, false, false]);
  fs.unlinkSync(path.join(root, 'docs/guide.md'));
  check([false, false, false]);
  put('docs/guide.md', 'See docs/detail.md');
  put('docs/detail.md', 'keep this dependency');
  put('runner/test/unit/path.test.ts', "guidePath(); readFileSync('docs/guide.md');");
  const both = testKeys(root, treeOf(root), files, { withFiles: true }).get(files[2]);
  assert.ok(both.files.includes('docs/detail.md'));
  // A fork may include the guide text in its instructions.
  for (const reader of [
    'fs.readFileSync(`${file}`, "utf8")',
    'fs.readFileSync(path.join(path.dirname(file), "guide.md"))',
  ]) {
    put(mcp, instructions.replace('return `Read ${file}`', 'return ' + reader));
    put('docs/guide.md', 'first');
    const fork = treeOf(root);
    const before = testKeys(root, fork, files).get(files[0]);
    put('docs/guide.md', 'second');
    const after = testKeys(root, treeOf(root), files, { withFiles: true }).get(files[0]);
    assert.notEqual(after.key, before);
    assert.equal(sameAsRelease(treeOf(root), { tree: fork }, after.files), false);
  }
});

test("a test file's key follows its imports and the files it names, and the test helpers change them all", () => {
  const root = tmp('tests');
  try {
    const put = writer(root);
    put('runner/src/a.ts', "import { b } from './b.ts';\nexport const a = b;\n");
    put('runner/src/b.ts', 'export const b = 1;\n');
    // The app's code names docs to tell people about them; a test names
    // the ones it reads.
    put('runner/src/c.ts', "export const c = 'see docs/protocol.md';\n");
    put('runner/test/unit/a.test.ts', "import { a } from '../../src/a.ts';\n");
    put('runner/test/unit/c.test.ts', "import { c } from '../../src/c.ts';\nconst guide = path.join(ROOT, 'docs/guide.md');\n");
    put('runner/test/unit/s.test.ts', "const s = path.join(ROOT, 'scripts', 'go.sh');\n");
    put('scripts/go.sh', 'bash "$ROOT/scripts/inner.sh"\n');
    put('scripts/inner.sh', 'true\n');
    put('docs/guide.md', '# guide\n');
    put('docs/protocol.md', '# protocol\n');
    put('runner/test/helpers/clean-env.ts', '');
    put('check.sh', '');
    const files = ['test/unit/a.test.ts', 'test/unit/c.test.ts', 'test/unit/s.test.ts'];
    const keys = () => testKeys(root, treeOf(root), files) as Map<string, string>;
    const before = keys();
    const changed = (rel: string, text: string) => {
      const old = fs.readFileSync(path.join(root, rel), 'utf8');
      put(rel, text);
      const after = keys();
      put(rel, old);
      return files.filter((f) => after.get(f) !== before.get(f));
    };
    assert.deepEqual(changed('runner/src/b.ts', 'export const b = 2;\n'), ['test/unit/a.test.ts'], 'through an import of an import');
    assert.deepEqual(changed('docs/guide.md', '# new\n'), ['test/unit/c.test.ts'], 'a file the test names');
    assert.deepEqual(changed('docs/protocol.md', '# new\n'), [], 'a file only the code names');
    assert.deepEqual(changed('scripts/inner.sh', 'false\n'), ['test/unit/s.test.ts'], 'a script the script it runs runs');
    assert.deepEqual(changed('runner/test/helpers/clean-env.ts', '// x\n'), files);
    assert.deepEqual(changed('check.sh', '# x\n'), files);
    // Copied somewhere else, the keys are the same.
    const copy = tmp('copy');
    fs.cpSync(root, copy, { recursive: true });
    assert.deepEqual([...testKeys(copy, treeOf(copy), files)], [...before]);
    fs.rmSync(copy, { recursive: true, force: true });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a type-only import isn't read: Node strips it before the test runs", () => {
  const root = tmp('types');
  try {
    const put = writer(root);
    put('runner/src/big.ts', 'export type Big = { a: number };\nexport const big = 1;\n');
    put('runner/src/t.ts', "import type { Big } from './big.ts';\nexport type { Big } from './big.ts';\nexport const t: Big | null = null;\n");
    // `import { type X }` still loads the file, so it counts.
    put('runner/src/v.ts', "import { type Big } from './big.ts';\nexport const v: Big | null = null;\n");
    put('runner/test/unit/t.test.ts', "import { t } from '../../src/t.ts';\n");
    put('runner/test/unit/v.test.ts', "import { v } from '../../src/v.ts';\n");
    const files = ['test/unit/t.test.ts', 'test/unit/v.test.ts'];
    const before = testKeys(root, treeOf(root), files) as Map<string, string>;
    put('runner/src/big.ts', 'export type Big = { a: string };\nexport const big = 2;\n');
    const after = testKeys(root, treeOf(root), files) as Map<string, string>;
    assert.equal(after.get('test/unit/t.test.ts'), before.get('test/unit/t.test.ts'));
    assert.notEqual(after.get('test/unit/v.test.ts'), before.get('test/unit/v.test.ts'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("in a fork, a test file that reads just what Mike's newest release has is skipped as passed there", () => {
  const root = tmp('release');
  const commit = (msg: string) => {
    git(root, 'add', '-A');
    git(root, '-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', 'commit', '-qm', msg);
  };
  try {
    const put = writer(root);
    git(root, 'init', '-q');
    git(root, 'remote', 'add', 'origin', 'git@github.com:ville/threadbear.git');
    put('runner/src/mike.ts', 'export const mike = 1;\n');
    put('runner/src/shared.ts', 'export const shared = 1;\n');
    put('runner/test/unit/mike.test.ts', "import { mike } from '../../src/mike.ts';\n");
    put('runner/test/unit/shared.test.ts', "import { shared } from '../../src/shared.ts';\n");
    put('runner/test/helpers/clean-env.ts', '');
    put('check.sh', '');
    commit('release');
    git(root, 'update-ref', 'refs/threadbear/upstream/2026-11-21', 'HEAD');
    // The fork's own change to one file.
    put('runner/src/shared.ts', 'export const shared = 2;\n');
    commit('fork');
    const records = path.join(root, '.records');
    const files = ['test/unit/mike.test.ts', 'test/unit/shared.test.ts'];
    const tree = path.join(root, '.tree');
    const cli = (env: NodeJS.ProcessEnv = {}) => {
      const r = spawnSync(process.execPath, [path.join(repo, 'scripts/check-cache.mjs'), 'tests', tree, root, records, ...files],
        { cwd: path.join(root, 'runner'), encoding: 'utf8', env: { ...process.env, ...env } });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout.trim().split('\n').map((l) => l.split(' ').slice(0, 2).join(' ') + (l.includes("Mike's release 2026-11-21") ? ' (release)' : ''));
    };
    assert.equal(spawnSync(process.execPath, [path.join(repo, 'scripts/check-cache.mjs'), 'tree', root, tree]).status, 0);
    assert.deepEqual(cli(), ['skip test/unit/mike.test.ts (release)', 'run test/unit/shared.test.ts']);
    assert.deepEqual(cli({ THREADBEAR_CHECK_TRUST_RELEASE: 'off' }), ['run test/unit/mike.test.ts', 'run test/unit/shared.test.ts']);
    // Never in Mike's own copy, however origin is written, nor in a copy
    // with no origin (a check host's).
    for (const url of ['https://github.com/mikecann/threadbear.git', 'git@github.com:MikeCann/threadbear', 'ssh://git@github.com/mikecann/threadbear.git/']) {
      git(root, 'remote', 'set-url', 'origin', url);
      assert.deepEqual(cli(), ['run test/unit/mike.test.ts', 'run test/unit/shared.test.ts'], url);
    }
    git(root, 'remote', 'remove', 'origin');
    assert.deepEqual(cli(), ['run test/unit/mike.test.ts', 'run test/unit/shared.test.ts']);
    git(root, 'remote', 'add', 'origin', 'git@github.com:ville/threadbear.git');
    assert.deepEqual(cli(), ['skip test/unit/mike.test.ts (release)', 'run test/unit/shared.test.ts']);
    // A fork that changes the check or the helpers around every test file
    // runs them all: with the helpers broken, nothing would load them.
    put('runner/test/helpers/clean-env.ts', 'throw new Error("broken");\n');
    commit('fork helper');
    assert.equal(spawnSync(process.execPath, [path.join(repo, 'scripts/check-cache.mjs'), 'tree', root, tree]).status, 0);
    assert.deepEqual(cli(), ['run test/unit/mike.test.ts', 'run test/unit/shared.test.ts']);
    put('runner/test/helpers/clean-env.ts', '');
    commit('fork helper back');
    assert.equal(spawnSync(process.execPath, [path.join(repo, 'scripts/check-cache.mjs'), 'tree', root, tree]).status, 0);
    assert.deepEqual(cli(), ['skip test/unit/mike.test.ts (release)', 'run test/unit/shared.test.ts']);
    // And a release/ tag, which anyone can make, vouches for nothing.
    git(root, 'update-ref', '-d', 'refs/threadbear/upstream/2026-11-21');
    git(root, 'tag', 'release/2099-01-01');
    assert.deepEqual(cli(), ['run test/unit/mike.test.ts', 'run test/unit/shared.test.ts']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// Misses found by running every runner test file under strace on Linux and
// comparing what each opened with its key (22 Nov 2026): each of these let
// a change skip a test that reads it.
test("a test file's key holds what the app's code reads at run time, and what a test reaches by a name it makes", () => {
  const root = tmp('reads');
  try {
    const put = writer(root);
    // The runner's experiments, read from the folder beside experiments.ts,
    // and the guide, read by a whole path; a child script started from
    // beside the code, and what it imports.
    put('runner/src/experiments.ts', "export const DIR = path.join(import.meta.dirname, 'experiments');\n");
    put('runner/src/experiments/a.md', 'a\n');
    put('runner/src/guide.ts', "export const guide = () => readFileSync(join(repo, 'docs', 'guide.md'));\n");
    put('docs/guide.md', '# guide\n');
    put('runner/src/patches.ts', "const CHILD = path.join(import.meta.dirname, 'patch-child.ts');\n");
    put('runner/src/patch-child.ts', "import { x } from './child-dep.ts';\n");
    put('runner/src/child-dep.ts', 'export const x = 1;\n');
    put('runner/test/unit/app.test.ts', "import '../../src/experiments.ts';\nimport '../../src/guide.ts';\nimport '../../src/patches.ts';\n");
    // Folders a test goes through by name, and the one it joins a made-up
    // name to.
    put('runner/test/unit/walk.test.ts', "for (const dir of ['convex', 'relay/convex']) readdirSync(join(root, dir));\nfor (const c of ['core']) walk(path.join(root, 'desktop', c));\n");
    put('convex/a.ts', '');
    put('relay/convex/b.ts', '');
    put('desktop/core/x.rs', '');
    // A script's loop over files named bare, beside it.
    put('runner/test/unit/guard.test.ts', "const LIB = path.join(import.meta.dirname, '..', '..', '..', 'scripts', 'lib.sh');\n");
    put('scripts/lib.sh', '# the comment names scripts/other.sh\ncat "$here/guard.sh"\nfor f in helper.pl; do :; done\n');
    put('scripts/guard.sh', '');
    put('scripts/helper.pl', '');
    put('scripts/other.sh', '');
    // Another test file named is read, not run; Node reads package.json
    // above each module for its type.
    put('runner/test/unit/names.test.ts', "const see = 'runner/test/unit/app.test.ts';\nimport '../../../relay/convex/b.ts';\n");
    put('relay/package.json', '{"type":"module"}\n');
    // A test that runs git in the checkout itself can read anything.
    put('runner/test/unit/grep.test.ts', "const REPO = path.resolve(import.meta.dirname, '..', '..', '..');\nspawnSync('git', ['grep', 'x'], { cwd: REPO });\n");
    put('site/far.txt', 'far\n');
    // Or hands the checkout to code that goes through it.
    put('runner/test/unit/hand.test.ts', "const ROOT = path.join(import.meta.dirname, '..', '..', '..');\nconst bad = pc.check(ROOT);\n");
    // A bundler resolves './_generated/server' to server.js, and reads the
    // tsconfig.json above.
    put('runner/test/unit/bundle.test.ts', "build({ entryPoints: [path.join(base, 'convex/http.ts')] });\n");
    put('convex/http.ts', "import { httpRouter } from './_generated/server';\n");
    put('convex/_generated/server.js', 'export {};\n');
    put('runner/test/helpers/clean-env.ts', '');
    put('check.sh', '');
    const files = ['test/unit/app.test.ts', 'test/unit/walk.test.ts', 'test/unit/guard.test.ts', 'test/unit/names.test.ts', 'test/unit/grep.test.ts', 'test/unit/hand.test.ts', 'test/unit/bundle.test.ts'];
    const keys = () => testKeys(root, treeOf(root), files) as Map<string, string>;
    const before = keys();
    const changed = (rel: string, text: string) => {
      const old = fs.existsSync(path.join(root, rel)) ? fs.readFileSync(path.join(root, rel), 'utf8') : undefined;
      put(rel, text);
      const after = keys();
      if (old === undefined) fs.rmSync(path.join(root, rel)); else put(rel, old);
      return files.filter((f) => after.get(f) !== before.get(f));
    };
    // (Both of these read everything.)
    const grep = ['test/unit/grep.test.ts', 'test/unit/hand.test.ts'];
    assert.deepEqual(changed('runner/src/experiments/a.md', 'b\n'), ['test/unit/app.test.ts', ...grep], 'a folder beside the code');
    assert.deepEqual(changed('runner/src/experiments/new.md', 'n\n'), ['test/unit/app.test.ts', ...grep], 'a new file in it');
    assert.deepEqual(changed('docs/guide.md', '# new\n'), ['test/unit/app.test.ts', ...grep], 'a path the code joins');
    assert.deepEqual(changed('runner/src/child-dep.ts', 'export const x = 2;\n'), ['test/unit/app.test.ts', ...grep], "a script it starts, and that script's imports");
    assert.deepEqual(changed('relay/convex/b.ts', 'x\n'), ['test/unit/walk.test.ts', 'test/unit/names.test.ts', ...grep], 'a folder named in a list');
    assert.deepEqual(changed('convex/c.ts', 'x\n'), ['test/unit/walk.test.ts', ...grep], 'a new file in a folder named bare in a list');
    assert.deepEqual(changed('desktop/core/y.rs', 'x\n'), ['test/unit/walk.test.ts', ...grep], 'the folder a made-up name is joined to');
    assert.deepEqual(changed('scripts/guard.sh', 'x\n'), ['test/unit/guard.test.ts', ...grep], "a file a script reads from beside it");
    assert.deepEqual(changed('scripts/helper.pl', 'x\n'), ['test/unit/guard.test.ts', ...grep], "a bare name in a script's loop");
    assert.deepEqual(changed('scripts/other.sh', 'x\n'), grep, "a script's comment runs nothing");
    assert.deepEqual(changed('runner/src/patches.ts', "const CHILD = path.join(import.meta.dirname, 'patch-child.ts');\n// x\n"), ['test/unit/app.test.ts', ...grep]);
    assert.deepEqual(changed('relay/package.json', '{}\n'), ['test/unit/walk.test.ts', 'test/unit/names.test.ts', ...grep], 'a module\'s package.json');
    assert.deepEqual(changed('relay/convex/package.json', '{}\n'), ['test/unit/walk.test.ts', 'test/unit/names.test.ts', ...grep], 'one appearing nearer (and a new file in a folder walk lists)');
    assert.deepEqual(changed('site/far.txt', 'x\n'), grep, 'anything, for a test that runs git in the checkout');
    // The other test file it names is read, not followed: what it imports
    // isn't this one's.
    assert.ok(!changed('runner/src/child-dep.ts', 'export const x = 3;\n').includes('test/unit/names.test.ts'));
    assert.deepEqual(changed('.gitattributes', '* text\n'), files, "git's settings, for every test");
    assert.deepEqual(changed('convex/_generated/server.js', 'export const x = 1;\n'), ['test/unit/walk.test.ts', ...grep, 'test/unit/bundle.test.ts'], 'what a bundled file imports (in a folder walk lists)');
    assert.deepEqual(changed('convex/tsconfig.json', '{}\n'), ['test/unit/walk.test.ts', ...grep, 'test/unit/bundle.test.ts'], 'the tsconfig.json above it');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// From the cross-lab reviews of 22 Nov 2026.
test("a file's mode counts, a script the app starts is followed, and so is a path after a braced variable", () => {
  const root = tmp('modes');
  try {
    const put = writer(root);
    put('runner/test/unit/run.test.ts', "spawnSync(path.join(import.meta.dirname, '..', '..', '..', 'scripts', 'go.sh'));\n");
    put('scripts/go.sh', 'echo\n', 0o755);
    put('runner/src/update.ts', "export const deploy = (dir: string) => spawn(process.execPath, [path.join(dir, 'scripts', 'deploy.mjs')]);\n");
    put('runner/scripts/deploy.mjs', "import './deploy-steps.mjs';\n");
    put('runner/scripts/deploy-steps.mjs', 'export {};\n');
    put('runner/test/unit/update.test.ts', "import { deploy } from '../../src/update.ts';\n");
    put('runner/test/unit/braced.test.ts', 'const s = `bash "${ROOT}/scripts/inner.sh"`;\n');
    put('scripts/inner.sh', 'true\n');
    const files = ['test/unit/run.test.ts', 'test/unit/update.test.ts', 'test/unit/braced.test.ts'];
    const before = testKeys(root, treeOf(root), files) as Map<string, string>;
    const changedBy = (fn: () => void, undo: () => void) => {
      fn();
      const after = testKeys(root, treeOf(root), files) as Map<string, string>;
      undo();
      return files.filter((f) => after.get(f) !== before.get(f));
    };
    const go = path.join(root, 'scripts/go.sh');
    assert.deepEqual(changedBy(() => fs.chmodSync(go, 0o644), () => fs.chmodSync(go, 0o755)), ['test/unit/run.test.ts'], 'a script no longer executable');
    const steps = path.join(root, 'runner/scripts/deploy-steps.mjs');
    assert.deepEqual(changedBy(() => fs.writeFileSync(steps, 'x\n'), () => fs.writeFileSync(steps, 'export {};\n')), ['test/unit/update.test.ts'], "what the script the app starts imports");
    const inner = path.join(root, 'scripts/inner.sh');
    assert.deepEqual(changedBy(() => fs.writeFileSync(inner, 'false\n'), () => fs.writeFileSync(inner, 'true\n')), ['test/unit/braced.test.ts']);
    // A link and a plain file holding its target differ.
    fs.symlinkSync('go.sh', path.join(root, 'scripts/link'));
    const linked = treeOf(root).get('scripts/link');
    fs.rmSync(path.join(root, 'scripts/link'));
    fs.writeFileSync(path.join(root, 'scripts/link'), 'go.sh');
    assert.notEqual(treeOf(root).get('scripts/link'), linked);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a record counts for a week', () => {
  const dir = tmp('records');
  try {
    fs.mkdirSync(path.join(dir, 'tests'));
    fs.writeFileSync(path.join(dir, 'tests', 'k'), '21 Nov 17:00 on thread/x\n');
    assert.equal(passed(dir, 'tests', 'k'), '21 Nov 17:00 on thread/x');
    assert.equal(passed(dir, 'tests', 'k', Date.now() + 8 * 86_400_000), undefined);
    assert.equal(passed(dir, 'tests', 'none'), undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Hetzner Cloud's release lives under "Application Support": the script
// compared import.meta.url (%20) with a bare file:// path, never ran its main,
// and printed nothing (couldn't update to 27ea98efe, 22 Nov 2026).
test('the script runs from a folder with a space in its name', () => {
  const root = tmp('space');
  try {
    // A checkout's layout: check-cache.mjs reads git through the runner's
    // hardened wrapper beside it (runner/scripts/deploy-git.mjs).
    const dir = path.join(root, 'Application Support');
    fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
    fs.copyFileSync(path.join(repo, 'scripts/check-cache.mjs'), path.join(dir, 'scripts', 'check-cache.mjs'));
    copyCheckGitFiles(dir);
    const r = spawnSync(process.execPath, [path.join(dir, 'scripts', 'check-cache.mjs')], { encoding: 'utf8' });
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /usage: check-cache\.mjs/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('runtime stat/release joins, deploy-git, and scoped git reads stay narrow while soundness edge cases still invalidate', () => {
  const root = tmp('narrow');
  try {
    const put = writer(root);
    put('runner/src/main.ts', "import { x } from './deep.ts';\nexport const m = x;\n");
    put('runner/src/deep.ts', 'export const x = 1;\n');
    put('runner/src/dyn.ts', 'export const d = 1;\n');
    put('runner/src/release.ts', "export const has = (home: string, id: string) => fs.existsSync(path.join(home, 'runner', 'releases', id, 'src', 'main.ts'));\n");
    put('runner/src/restart.ts', "export const bin = (current: string) => fs.statSync(path.join(current, 'bin', 'tb')).isFile();\n");
    put('runner/bin/tb', '#!/usr/bin/env node\nimport "../src/main.ts";\n', 0o755);
    put('runner/src/patches.ts', "export const isConvex = (dir: string) => dirs.isDir(path.join(dir, 'convex'));\nexport const wave = (out: string) => path.join(out, 'wave.png');\n");
    // Soundness checks from Codex's review (30 Nov 2026):
    // 1. Dynamic import().valueOf() is a real runtime import.
    put('runner/src/dyn-val.ts', "export const load = async () => await import('./dyn.ts').valueOf();\n");
    // 2. Later literal run after a dynamic subdir in join() still counts.
    put('runner/src/sub-load.ts', "export const load = (sub: string) => import(path.join(import.meta.dirname, '..', sub, 'src', 'dyn.ts'));\n");
    // 3. Non-stat bare-folder join in app code (readdirSync(join(root, 'shared'))) still hashes shared/,
    // and dirname aliases (`const here = import.meta.dirname; join(here, 'templates')`) still hash adjacent folders.
    put('runner/src/read-shared.ts', "export const list = (r: string) => fs.readdirSync(path.join(r, 'shared'));\n");
    put('runner/src/widget.ts', "const here = import.meta.dirname;\nexport const load = () => fs.readdirSync(path.join(here, 'templates'));\n");
    put('runner/src/templates/a.txt', 'v1\n');
    // 4. Bare adjacent executable name in a test still follows its imports.
    put('runner/test/unit/go.mjs', "import '../../src/dyn.ts';\n");
    put('convex/schema.ts', 'export const s = 1;\n');
    put('shared/a.json', '{}\n');
    put('desktop/gpui/wave.png', 'png\n');
    put('ios/App.swift', 'let x = 1\n');
    put('site/other.txt', 'other\n');
    put('.claude/settings.json', '{}\n');
    put('runner/test/unit/rel.test.ts', "import '../../src/release.ts';\nimport '../../src/restart.ts';\nimport '../../src/patches.ts';\n");
    put('runner/test/unit/dyn-val.test.ts', "import '../../src/dyn-val.ts';\n");
    put('runner/test/unit/sub-load.test.ts', "import '../../src/sub-load.ts';\n");
    put('runner/test/unit/read-shared.test.ts', "import '../../src/read-shared.ts';\n");
    put('runner/test/unit/widget.test.ts', "import '../../src/widget.ts';\n");
    put('runner/test/unit/bare-exec.test.ts', "spawnSync(process.execPath, ['go.mjs'], { cwd: import.meta.dirname });\n");
    // Fixture string containing cwd: REPO and rmSync(root) on a temp var don't
    // make the test read the whole checkout.
    put('runner/test/unit/str.test.ts', [
      "const root = path.resolve(import.meta.dirname, '../../..');",
      'const fixture = "spawnSync(\'git\', [\'grep\'], { cwd: REPO }); pc.check(ROOT);";',
      'fs.rmSync(root, { recursive: true, force: true });',
      "fs.mkdirSync(path.join(root, 'convex'), { recursive: true });",
    ].join('\n') + '\n');
    // Scoped git read on ios/ depends on ios/ (including new files there), not site/.
    // Scoped git read on an ancestor dir (`-- runner`) still hashes runner/ descendants.
    put('runner/test/unit/scoped.test.ts', "const REPO = path.resolve(import.meta.dirname, '../../..');\nspawnSync('git', ['grep', '-l', '-e', pat, '--', 'ios', ':!ios/skip'], { cwd: REPO });\n");
    put('runner/test/unit/scoped-runner.test.ts', "const REPO = path.resolve(import.meta.dirname, '../../..');\nspawnSync('git', ['grep', 'needle', '--', 'runner'], { cwd: REPO });\n");
    // Unscoped / tricky git reads still read everything:
    // -- ., only exclusions, variable pathspec, grep with no pattern or unknown flag (-A 1) or spread or bare dynamic pattern,
    // ls-tree on a subdir tree-ish (HEAD:runner), ls-files with --exclude-from=,
    // cwd: REPO + '/runner', and regex literal after if (...) / if (...) {} / else if (...) / else/**/if (...).
    put('runner/test/unit/dot.test.ts', "const REPO = path.resolve(import.meta.dirname, '../../..');\nspawnSync('git', ['grep', 'x', '--', '.'], { cwd: REPO });\n");
    put('runner/test/unit/excl.test.ts', "const REPO = path.resolve(import.meta.dirname, '../../..');\nspawnSync('git', ['grep', 'x', '--', ':!ios'], { cwd: REPO });\n");
    put('runner/test/unit/spread.test.ts', "const REPO = path.resolve(import.meta.dirname, '../../..');\nspawnSync('git', ['-C', REPO, 'ls-tree', 'HEAD', '--', ...paths]);\n");
    put('runner/test/unit/grep-nopat.test.ts', "const REPO = path.resolve(import.meta.dirname, '../../..');\nspawnSync('git', ['grep', '--', 'ios'], { cwd: REPO });\n");
    put('runner/test/unit/grep-ctx.test.ts', "const REPO = path.resolve(import.meta.dirname, '../../..');\nspawnSync('git', ['grep', '-A', '1', '--', 'ios'], { cwd: REPO });\n");
    put('runner/test/unit/grep-spread.test.ts', "const REPO = path.resolve(import.meta.dirname, '../../..');\nconst flags = ['-A', '1'];\nspawnSync('git', ['grep', ...flags, '--', 'ios'], { cwd: REPO });\n");
    put('runner/test/unit/grep-dynpat.test.ts', "const REPO = path.resolve(import.meta.dirname, '../../..');\nconst pattern = '-i';\nspawnSync('git', ['grep', pattern, '--', 'ios'], { cwd: REPO });\n");
    put('runner/test/unit/lstree-sub.test.ts', "const REPO = path.resolve(import.meta.dirname, '../../..');\nspawnSync('git', ['-C', REPO, 'ls-tree', '-r', 'HEAD:runner', '--', 'scripts']);\n");
    put('runner/test/unit/lsfiles-excl.test.ts', "const REPO = path.resolve(import.meta.dirname, '../../..');\nspawnSync('git', ['ls-files', '--others', '--exclude-from=rules', '--', 'ios'], { cwd: REPO });\n");
    put('runner/test/unit/cwd-expr.test.ts', "const REPO = path.resolve(import.meta.dirname, '../../..');\nspawnSync('git', ['ls-files', '--', 'ios'], { cwd: REPO + '/runner' });\n");
    put('runner/test/unit/regex-ctrl.test.ts', "const REPO = path.resolve(import.meta.dirname, '../../..');\nif (true) /\"/.test('x'); spawnSync('git', ['grep', 'ios'], { cwd: REPO });\n");
    put('runner/test/unit/regex-block.test.ts', "const REPO = path.resolve(import.meta.dirname, '../../..');\nif (true) {} /\"/.test('x'); spawnSync('git', ['grep', 'ios'], { cwd: REPO }); const s = \"\";\n");
    put('runner/test/unit/regex-elseif.test.ts', "const REPO = path.resolve(import.meta.dirname, '../../..');\nif (false) {} else if (true) /\"/.test('x'); spawnSync('git', ['grep', 'needle'], { cwd: REPO }); const s = \"\";\n");
    put('runner/test/unit/regex-comment.test.ts', "const REPO = path.resolve(import.meta.dirname, '../../..');\nif (false) {} else/**/if (true) /\"/.test('x'); spawnSync('git', ['grep', 'needle'], { cwd: REPO }); const s = \"\";\n");
    put('runner/test/unit/regex-do.test.ts', "const REPO = path.resolve(import.meta.dirname, '../../..');\ndo /\"/.test('x'); while (false); spawnSync('git', ['grep', 'needle'], { cwd: REPO }); const s = \"\";\n");
    put('runner/test/unit/member-do.test.ts', "const REPO = path.resolve(import.meta.dirname, '../../..');\nconst obj = { do: 4 }; const n = obj.do / 2; const s = \"/\"; spawnSync('git', ['grep', 'needle'], { cwd: REPO }); const t = \"\";\n");
    put('runner/test/unit/private-do.test.ts', "const REPO = path.resolve(import.meta.dirname, '../../..');\nclass Scan { #do = 4; run() { const n = this.#do / 2; const s = \"/\"; spawnSync('git', ['grep', 'needle'], { cwd: REPO }); const t = \"\"; } }\n");
    put('runner/test/unit/subdir-root.test.ts', "const REPO = path.resolve(import.meta.dirname, '../..');\nspawnSync('git', ['grep', '-e', 'needle', '--', 'scripts'], { cwd: REPO });\n");
    put('runner/test/unit/init-and.test.ts', "const REPO = path.resolve(import.meta.dirname, '../../..') && path.resolve(import.meta.dirname, '../..');\nspawnSync('git', ['grep', '-e', 'needle', '--', 'scripts'], { cwd: REPO });\n");
    put('runner/test/unit/destruct-shadow.test.ts', "const REPO = path.resolve(import.meta.dirname, '../../..');\nfunction scan(opts: any) { const { root: REPO } = opts; spawnSync('git', ['grep', '-e', 'needle', '--', 'scripts'], { cwd: REPO }); }\n");
    put('runner/test/unit/typed-destruct-shadow.test.ts', "const REPO = path.resolve(import.meta.dirname, '../../..');\nfunction scan(opts: { root: string }) { const { root: REPO }: { root: string } = opts; spawnSync('git', ['grep', '-e', 'needle', '--', 'scripts'], { cwd: REPO }); }\n");
    put('runner/test/unit/forof-shadow.test.ts', "const REPO = path.resolve(import.meta.dirname, '../../..');\nfor (const { root: REPO } of list) spawnSync('git', ['grep', '-e', 'needle', '--', 'scripts'], { cwd: REPO });\n");
    put('runner/test/unit/opts-spread.test.ts', "const REPO = path.resolve(import.meta.dirname, '../../..');\nconst opts = { cwd: path.resolve(REPO, 'runner') };\nspawnSync('git', ['grep', '-e', 'needle', '--', 'scripts'], { cwd: REPO, ...opts });\n");
    put('runner/test/unit/opts-regex-spread.test.ts', "const REPO = path.resolve(import.meta.dirname, '../../..');\nconst opts = { cwd: path.resolve(import.meta.dirname, '../..') };\nspawnSync('git', ['grep', '-e', 'needle', '--', 'scripts'], { cwd: REPO, maxBuffer: /}{/.test('') ? 1024 : 2048, ...opts });\n");
    put('runner/test/unit/git-cfg.test.ts', "const REPO = path.resolve(import.meta.dirname, '../../..');\nspawnSync('git', ['-c', 'core.attributesFile=rules', 'grep', '-I', '-e', 'needle', '--', 'ios'], { cwd: REPO });\n");
    // runner/scripts/deploy-git.mjs (code side) naming ['launch.mjs'] does not
    // pull launch.mjs -> main.ts; `$base/src` in a top-level script doesn't pull runner/src/.
    put('runner/launch.mjs', "spawn(process.execPath, [path.join(root, 'src', 'main.ts')]);\n");
    put('runner/scripts/deploy-git.mjs', "export const names = ['launch.mjs'];\n");
    put('scripts/remote.sh', 'cp -R "$ROOT/scripts" "$base/src"\n');
    put('runner/test/unit/helper-user.test.ts', "import '../../scripts/deploy-git.mjs';\nconst r = path.join(ROOT, 'scripts', 'remote.sh');\n");
    put('runner/test/helpers/clean-env.ts', '');
    put('check.sh', '');
    const files = [
      'test/unit/rel.test.ts', 'test/unit/dyn-val.test.ts', 'test/unit/sub-load.test.ts', 'test/unit/read-shared.test.ts',
      'test/unit/widget.test.ts', 'test/unit/bare-exec.test.ts', 'test/unit/str.test.ts', 'test/unit/scoped.test.ts',
      'test/unit/scoped-runner.test.ts', 'test/unit/dot.test.ts', 'test/unit/excl.test.ts', 'test/unit/spread.test.ts',
      'test/unit/grep-nopat.test.ts', 'test/unit/grep-ctx.test.ts', 'test/unit/grep-spread.test.ts', 'test/unit/grep-dynpat.test.ts',
      'test/unit/lstree-sub.test.ts', 'test/unit/lsfiles-excl.test.ts', 'test/unit/cwd-expr.test.ts', 'test/unit/regex-ctrl.test.ts',
      'test/unit/regex-block.test.ts', 'test/unit/regex-elseif.test.ts', 'test/unit/regex-comment.test.ts', 'test/unit/regex-do.test.ts',
      'test/unit/member-do.test.ts', 'test/unit/private-do.test.ts', 'test/unit/subdir-root.test.ts', 'test/unit/init-and.test.ts',
      'test/unit/destruct-shadow.test.ts', 'test/unit/typed-destruct-shadow.test.ts', 'test/unit/forof-shadow.test.ts',
      'test/unit/opts-spread.test.ts', 'test/unit/opts-regex-spread.test.ts', 'test/unit/git-cfg.test.ts', 'test/unit/helper-user.test.ts',
    ];
    const wild = [
      'test/unit/dot.test.ts', 'test/unit/excl.test.ts', 'test/unit/spread.test.ts', 'test/unit/grep-nopat.test.ts',
      'test/unit/grep-ctx.test.ts', 'test/unit/grep-spread.test.ts', 'test/unit/grep-dynpat.test.ts', 'test/unit/lstree-sub.test.ts',
      'test/unit/lsfiles-excl.test.ts', 'test/unit/cwd-expr.test.ts', 'test/unit/regex-ctrl.test.ts', 'test/unit/regex-block.test.ts',
      'test/unit/regex-elseif.test.ts', 'test/unit/regex-comment.test.ts', 'test/unit/regex-do.test.ts', 'test/unit/member-do.test.ts',
      'test/unit/private-do.test.ts', 'test/unit/subdir-root.test.ts', 'test/unit/init-and.test.ts', 'test/unit/destruct-shadow.test.ts',
      'test/unit/typed-destruct-shadow.test.ts', 'test/unit/forof-shadow.test.ts', 'test/unit/opts-spread.test.ts',
      'test/unit/opts-regex-spread.test.ts', 'test/unit/git-cfg.test.ts',
    ];
    const keys = () => testKeys(root, treeOf(root), files) as Map<string, string>;
    const before = keys();
    const changed = (rel: string, text: string) => {
      const abs = path.join(root, rel);
      const old = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : undefined;
      put(rel, text);
      const after = keys();
      if (old === undefined) fs.rmSync(abs); else put(rel, old);
      return files.filter((f) => after.get(f) !== before.get(f));
    };
    assert.deepEqual(changed('runner/src/deep.ts', 'export const x = 2;\n'), ['test/unit/scoped-runner.test.ts', ...wild], 'release/restart stat/release joins, deploy-git, and $base/src do not pull in main.ts/runner/src; scoped -- runner catches runner/src');
    assert.deepEqual(changed('runner/src/dyn.ts', 'export const d = 2;\n'), ['test/unit/dyn-val.test.ts', 'test/unit/sub-load.test.ts', 'test/unit/bare-exec.test.ts', 'test/unit/scoped-runner.test.ts', ...wild], 'dynamic import().valueOf(), second join run, and bare adjacent script imports all invalidate');
    assert.deepEqual(changed('shared/a.json', '{"a":1}\n'), ['test/unit/read-shared.test.ts', ...wild], 'non-stat bare-folder join in app code hashes shared/');
    assert.deepEqual(changed('runner/src/templates/a.txt', 'v2\n'), ['test/unit/widget.test.ts', 'test/unit/scoped-runner.test.ts', ...wild], 'dirname alias join in app code hashes adjacent folder');
    assert.deepEqual(changed('convex/schema.ts', 'export const s = 2;\n'), wild, 'isDir(join(dir, convex)) and mkdirSync do not pull in convex/');
    assert.deepEqual(changed('desktop/gpui/wave.png', 'png2\n'), wild, 'distant bare asset name in app code does not match desktop/');
    assert.deepEqual(changed('site/other.txt', 'other2\n'), wild, 'string fixtures, rmSync and scoped git grep do not depend on site/; regex-ctrl/grep-nopat/lstree-sub stay wildcard');
    assert.deepEqual(changed('ios/App.swift', 'let x = 2\n'), ['test/unit/scoped.test.ts', ...wild], 'scoped git grep depends on ios/');
    assert.deepEqual(changed('ios/New.swift', 'let y = 1\n'), ['test/unit/scoped.test.ts', ...wild], 'scoped git grep catches a new file in ios/');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('desktop lint skips runner/src changes and desktop core tests keys on mock-runner closure', () => {
  const root = tmp('desktop-step');
  try {
    const put = writer(root);
    put('desktop/core/src/lib.rs', 'pub fn x() {}\n');
    put('mock-runner/server.mjs', "import '../runner/src/used.ts';\n");
    put('runner/src/used.ts', 'export const u = 1;\n');
    put('runner/src/unused.ts', 'export const z = 1;\n');
    put('check.sh', '');
    const t0 = treeOf(root);
    const lint0 = stepKey(t0, 'desktop lint', ['cargo'], { root });
    const core0 = stepKey(t0, 'desktop core tests', ['cargo'], { root });
    put('runner/src/unused.ts', 'export const z = 2;\n');
    const tUnused = treeOf(root);
    assert.equal(stepKey(tUnused, 'desktop lint', ['cargo'], { root }), lint0);
    assert.equal(stepKey(tUnused, 'desktop core tests', ['cargo'], { root }), core0);
    put('runner/src/used.ts', 'export const u = 2;\n');
    const tUsed = treeOf(root);
    assert.equal(stepKey(tUsed, 'desktop lint', ['cargo'], { root }), lint0);
    assert.notEqual(stepKey(tUsed, 'desktop core tests', ['cargo'], { root }), core0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
