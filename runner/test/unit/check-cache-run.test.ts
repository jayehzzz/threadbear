// End-to-end check.sh pass-record runs (split from check-cache.test.ts so
// pure check-cache.mjs unit tests run in seconds and these run in parallel).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// @ts-expect-error a plain .mjs script, no types
import { treeOf } from '../../../scripts/check-cache.mjs';
import { copyCheckGitFiles } from '../helpers/check-git-files.ts';
import { parseCheckTimes } from '../../src/worktrees.ts';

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

// The real check.sh in a throwaway checkout whose steps are stand-ins, as
// check-only.test.ts does it.
const PASSES = "import { test } from 'node:test';\ntest('ok', () => {});\n";
const FAILS = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('broken', () => assert.equal(1, 2));\n";

// Its HOME and temp folder are a folder of their own, beside the checkout,
// and every tool a step asks for its version has a stand-in (bin/). From 22
// Nov 2026 HOME was the checkout itself and rustc the real one: on GitHub's
// Macs that's Homebrew's rustup, which, asked its version with a HOME it had
// never seen, installed a whole toolchain into it (17 s). A checkout with no
// .git is hashed file by file, before the run and after every step, so each
// of this file's 19 runs of check.sh then hashed that toolchain 3 to 15
// times, 15 to 35 s a time: 17 minutes for this one file, where Linux took
// 21 s. runner.yml's Mac jobs went from 17 to 20 minutes to over their 30,
// 18 runs in a row, and GitHub called each cancelled, not failed.
function checkout() {
  const root = tmp('run');
  const home = tmp('home');
  const put = writer(root);
  const copy = (rel: string, mode?: number) => put(rel, fs.readFileSync(path.join(repo, rel), 'utf8'), mode);
  copy('check.sh', 0o755);
  copy('scripts/check-cache.mjs');
  copyCheckGitFiles(root);
  copy('runner/scripts/find-node.sh');
  copy('scripts/limit-step.mjs');
  copy('runner/test/helpers/failed-files-reporter.mjs');
  copy('runner/test/helpers/passed-files-reporter.mjs');
  copy('runner/test/helpers/progress-reporter.mjs');
  copy('runner/test/helpers/run-test-files.mjs');
  put('runner/package.json', JSON.stringify({ scripts: { typecheck: 'true' } }));
  put('runner/node_modules/.package-lock.json', '{}');
  put('runner/test/helpers/clean-env.ts', '');
  put('runner/src/one.ts', 'export const one = 1;\n');
  put('runner/test/unit/one.test.ts', `import '../../src/one.ts';\n${PASSES}`);
  put('runner/test/unit/two.test.ts', PASSES);
  put('package.json', JSON.stringify({ scripts: { 'convex:typecheck': 'true', 'web:typecheck': 'true', 'web:test': 'true', lint: 'true', 'lint:files': 'true', 'lint:mock-runner': 'true' } }));
  put('node_modules/.package-lock.json', '{}');
  put('mock-runner/ok.mjs', '');
  put('scripts/unused-exports.mjs', '');
  put('mock-runner/node_modules/.package-lock.json', '{}');
  put('desktop/.keep', '');
  put('bin/swift', '#!/bin/bash\n', 0o755);
  // rustc beside cargo, where its version is asked before the PATH's
  // (toolVersion). Each writes down how it was asked its version for a key.
  put('bin/cargo', '#!/bin/bash\n[ "$*" != "--version --verbose" ] || echo "cargo ${RUSTUP_AUTO_INSTALL:-may install}" >>"$HOME/versions-asked"\n', 0o755);
  put('bin/rustc', '#!/bin/bash\necho "rustc ${RUSTUP_AUTO_INSTALL:-may install}" >>"$HOME/versions-asked"\n', 0o755);
  const records = process.platform === 'darwin' ? path.join(home, 'Library', 'Caches', 'Threadbear', 'check-passes') : path.join(home, '.cache', 'threadbear', 'check-passes');
  const remove = () => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  };
  return { root, home, put, records, remove };
}

function run(c: { root: string, home: string }, flags: string[] = ['--quick'], extra: NodeJS.ProcessEnv = {}) {
  const list = path.join(c.root, '.changed');
  fs.writeFileSync(list, 'runner/src/one.ts\n');
  const env: NodeJS.ProcessEnv = {
    ...process.env, PATH: `${path.join(c.root, 'bin')}:${process.env.PATH}`,
    THREADBEAR_CHECK_CHANGED_FILE: list, THREADBEAR_NODE: process.execPath, TMPDIR: c.home, HOME: c.home,
    XDG_CACHE_HOME: path.join(c.home, '.cache'),
  };
  delete env.GITHUB_ACTIONS;
  for (const k of Object.keys(env)) if (/^THREAD(BEAR|BARE)_(CHECK_|HOME$)/.test(k) && k !== 'THREADBEAR_CHECK_CHANGED_FILE') delete env[k];
  delete env.NODE_TEST_CONTEXT;
  // As a thread's tb land runs it: THREADBEAR_HOME is the real one (this
  // test's HOME's), so the records go in the real folder.
  env.THREADBEAR_HOME = path.join(c.home, 'Library', 'Application Support', 'Threadbear');
  Object.assign(env, extra);
  const r = spawnSync('bash', [path.join(c.root, 'check.sh'), ...flags, '--local'], { env, encoding: 'utf8', timeout: 120_000 });
  return { status: r.status, out: (r.stdout ?? '') + (r.stderr ?? '') };
}
const line = (out: string, name: string) => out.split('\n').find((l) => new RegExp(`^(ok|FAIL|skip)\\s+${name}\\b`).test(l)) ?? '';

test('check.sh skips what passed with the same inputs, says so, and runs what changed', () => {
  const c = checkout();
  try {
    const first = run(c);
    assert.equal(first.status, 0, first.out);
    assert.match(line(first.out, 'web tests'), /^ok/, first.out);
    assert.match(line(first.out, 'runner unit tests'), /^ok/, first.out);

    assert.equal(fs.readdirSync(path.join(c.records, 'tests')).length, 2, 'both test files recorded');
    // No real tool ran with the made-up HOME and left its own files there
    // (rustup's toolchains), and what's hashed as the checkout is still the
    // few files put there, not what a run writes to its HOME or temp folder
    // (npm's logs and cache, node's compile cache, check.sh's own logs).
    assert.deepEqual(fs.readdirSync(c.home).filter((n) => /^\.(rustup|cargo)$/.test(n)), []);
    // And a real rustup asked a version for a key is told to install nothing.
    assert.deepEqual([...new Set(fs.readFileSync(path.join(c.home, 'versions-asked'), 'utf8').trim().split('\n'))].sort(), ['cargo 0', 'rustc 0']);
    assert.ok(treeOf(c.root).size < 40, [...treeOf(c.root).keys()].join('\n'));
    const again = run(c);
    assert.equal(again.status, 0, again.out);
    // (When; a check host's copy is always on main, so it says no branch.)
    assert.match(line(again.out, 'web tests'), /^ok\s+web tests\s+0s  \(skipped: passed with the same inputs \d\d \S+ \d\d:\d\d\)$/, again.out);
    assert.match(line(again.out, 'runner unit tests'), /^ok .*\(skipped: all 2 test files passed/, again.out);

    // One test's import changes: just that file runs, and the line says so.
    c.put('runner/src/one.ts', 'export const one = 2;\n');
    const one = run(c);
    assert.equal(one.status, 0, one.out);
    assert.match(line(one.out, 'runner unit tests'), /^ok .*skipped 1 test files/, one.out);
    assert.match(one.out, /ran: test\/unit\/one\.test\.ts$/m, one.out);
    assert.match(line(one.out, 'web tests'), /skipped: passed/, 'nothing web reads changed');

    // A failing file: the others still count, and the next run is just it.
    c.put('runner/test/unit/bad.test.ts', FAILS);
    const bad = run(c);
    assert.equal(bad.status, 1, bad.out);
    c.put('runner/test/unit/bad.test.ts', PASSES);
    const fixed = run(c);
    assert.equal(fixed.status, 0, fixed.out);
    assert.match(fixed.out, /ran: test\/unit\/bad\.test\.ts$/m, fixed.out);

    // A file with a test that skipped itself isn't recorded (why it
    // skipped isn't in its key), nor is one that changed a file it reads
    // while it ran: it passed on the new files, not the ones it was keyed on.
    c.put('runner/test/unit/skips.test.ts', "import { test } from 'node:test';\ntest('ok', () => {});\ntest('later', { skip: 'no esbuild' }, () => {});\n");
    c.put('runner/test/unit/writes.test.ts', `import { test } from 'node:test';\nimport fs from 'node:fs';\ntest('rewrites', () => fs.writeFileSync(${JSON.stringify(path.join(c.root, 'runner/src/one.ts'))}, 'export const one = 3;\\n'));\nimport '../../src/one.ts';\n`);
    const odd = run(c);
    assert.equal(odd.status, 0, odd.out);
    c.put('runner/src/one.ts', 'export const one = 2;\n');
    const again2 = run(c);
    assert.match(again2.out, /ran: .*test\/unit\/skips\.test\.ts/, again2.out);
    assert.match(again2.out, /ran: .*test\/unit\/writes\.test\.ts/, again2.out);
    fs.rmSync(path.join(c.root, 'runner/test/unit/skips.test.ts'));
    fs.rmSync(path.join(c.root, 'runner/test/unit/writes.test.ts'));
    c.put('runner/src/one.ts', 'export const one = 2;\n');

    // A file that passes on the second run is recorded, unless a test of it
    // skipped itself there.
    const flaky = (name: string, skip: boolean) => `import { test } from 'node:test';\nimport fs from 'node:fs';\nconst mark = ${JSON.stringify(path.join(c.root, `${name}.mark`))};\ntest('flaky', () => { if (!fs.existsSync(mark)) { fs.writeFileSync(mark, ''); throw new Error('first'); } });\n${skip ? "test('later', { skip: 'no esbuild' }, () => {});\n" : ''}`;
    c.put('runner/test/unit/flaky.test.ts', flaky('flaky', false));
    c.put('runner/test/unit/flaky-skip.test.ts', flaky('flaky-skip', true));
    const retried = run(c);
    assert.equal(retried.status, 0, retried.out);
    assert.match(retried.out, /passed on a second run/, retried.out);
    const after = run(c);
    assert.doesNotMatch(after.out, /ran: .*test\/unit\/flaky\.test\.ts/, after.out);
    assert.match(after.out, /ran: .*test\/unit\/flaky-skip\.test\.ts/, after.out);
    fs.rmSync(path.join(c.root, 'runner/test/unit/flaky.test.ts'));
    fs.rmSync(path.join(c.root, 'runner/test/unit/flaky-skip.test.ts'));

    // --all runs everything (and the steps this stand-in checkout can't
    // pass, which nothing else asks for).
    const all = run(c, ['--quick', '--all']);
    assert.match(line(all.out, 'web tests'), /^ok\s+web tests\s+\d+s$/, all.out);
    assert.match(line(all.out, 'runner unit tests'), /^ok/, all.out);
    assert.doesNotMatch(all.out, /skipped \d+ test files/);

    // --fresh (tb land --full) runs everything again without --all's extra
    // steps, the same through THREADBEAR_CHECK_FRESH, and still records.
    for (const fresh of [run(c, ['--quick', '--fresh']), run(c, ['--quick'], { THREADBEAR_CHECK_FRESH: '1' })]) {
      assert.equal(fresh.status, 0, fresh.out);
      assert.match(line(fresh.out, 'web tests'), /^ok\s+web tests\s+\d+s$/, fresh.out);
      assert.doesNotMatch(fresh.out, /skipped/, fresh.out);
    }
    assert.match(line(run(c).out, 'web tests'), /skipped: passed/);

    // A change to the check itself runs everything again.
    fs.appendFileSync(path.join(c.root, 'check.sh'), '\n');
    const changed = run(c);
    assert.match(line(changed.out, 'web tests'), /^ok\s+web tests\s+\d+s$/, changed.out);
    assert.match(line(changed.out, 'runner unit tests'), /^ok/, changed.out);
    assert.doesNotMatch(changed.out, /skipped \d+ test files/);
  } finally {
    c.remove();
  }
});

test("GitHub's runs read no records, and no test file inherits the records folder a check names", () => {
  const c = checkout();
  try {
    const seen = path.join(c.home, 'seen');
    c.put('runner/test/unit/env.test.ts', `import { test } from 'node:test';\nimport fs from 'node:fs';\ntest('env', () => fs.appendFileSync(${JSON.stringify(seen)}, (process.env.THREADBEAR_CHECK_PASSES ?? 'unset') + '\\n'));\n`);
    const named = path.join(c.home, 'named-records');
    const first = run(c, ['--quick'], { THREADBEAR_CHECK_PASSES: named });
    assert.equal(first.status, 0, first.out);
    assert.deepEqual(fs.readFileSync(seen, 'utf8').trim().split('\n'), ['unset']);
    assert.ok(fs.readdirSync(path.join(named, 'tests')).length >= 3, 'recorded in the folder named');
    assert.ok(!fs.existsSync(c.records), 'and not the usual one');
    assert.match(line(run(c, ['--quick'], { THREADBEAR_CHECK_PASSES: named }).out, 'runner unit tests'), /skipped: all/);
    // On GitHub everything runs, whatever the folder holds.
    const gh = run(c, ['--quick'], { THREADBEAR_CHECK_PASSES: named, GITHUB_ACTIONS: 'true' });
    assert.equal(gh.status, 0, gh.out);
    assert.doesNotMatch(gh.out, /skipped:/, gh.out);
    // And there the unit tests say where they are as they go, into the
    // job's log (progress-reporter.mjs): here, the slowest files at the end.
    assert.match(gh.out, /^ {8}slowest test files: .*\bone\.test\.ts \d+s.*\nok +runner unit tests/m, gh.out);
    assert.doesNotMatch(first.out, /slowest test files/, first.out);
    // A run with a data dir of its own (a test's) keeps none.
    const own = run(c, ['--quick'], { THREADBEAR_HOME: path.join(c.home, 'other-home') });
    assert.doesNotMatch(own.out, /skipped:/, own.out);
    assert.ok(!fs.existsSync(c.records));
  } finally {
    c.remove();
  }
});

// tb land's check (--quick) stops at the first test file that fails, rather
// than finishing the rest: a 2 s failure was reported after 52 minutes (1 Dec
// 2026). Idea and first version: Ville Lahdenvuo-Malta's fork.
test('--quick stops at the first failing test file: failing alone too fails the step, passing alone runs the rest on', () => {
  const c = checkout();
  try {
    const one = { THREADBEAR_TEST_CONCURRENCY: '1' };
    c.put('runner/test/unit/bad.test.ts', FAILS);
    const bad = run(c, ['--quick'], one);
    assert.equal(bad.status, 1, bad.out);
    assert.match(line(bad.out, 'runner unit tests'), /^FAIL .*stopped at the first file that failed, which failed again alone; 2 files not run/, bad.out);
    assert.match(bad.out, /--only "runner unit tests=test\/unit\/bad\.test\.ts"/, bad.out);
    fs.rmSync(path.join(c.root, 'runner/test/unit/bad.test.ts'));

    // Four that fail only the first time, as tests under load do: each stops
    // the run, passes alone, and the rest carry on, three times; then the
    // rest run to the end, and the one that fails there runs again alone.
    for (const n of [1, 2, 3, 4]) {
      const mark = path.join(c.root, `flaky-${n}.mark`);
      c.put(`runner/test/unit/flaky-${n}.test.ts`, `import { test } from 'node:test';\nimport fs from 'node:fs';\ntest('flaky ${n}', () => { if (!fs.existsSync(${JSON.stringify(mark)})) { fs.writeFileSync(${JSON.stringify(mark)}, ''); throw new Error('first'); } });\n`);
    }
    const flaky = run(c, ['--quick', '--fresh'], one);
    assert.equal(flaky.status, 0, flaky.out);
    // As tb land reads it: a flaky step, with each test that needed it.
    const step = parseCheckTimes(flaky.out).steps.find((s) => s.name === 'runner unit tests');
    assert.equal(step?.status, 'ok', flaky.out);
    assert.deepEqual(step?.secondRun?.sort(), ['flaky 1', 'flaky 2', 'flaky 3', 'flaky 4'], flaky.out);
  } finally {
    c.remove();
  }
});

// A run that dies without naming a test file (node killed, a reporter lost)
// isn't a test failing: the step runs once more before it fails (the
// fork-aware council, 20 Dec 2026). Twice, it fails.
test('a unit test run that dies without naming a file runs once more', () => {
  const c = checkout();
  try {
    const one = { THREADBEAR_TEST_CONCURRENCY: '1' };
    const dies = (times: number) => `import { test } from 'node:test';\nimport fs from 'node:fs';\n` +
      `const mark = ${JSON.stringify(path.join(c.root, 'died'))};\n` +
      `test('dies', () => { const n = fs.existsSync(mark) ? Number(fs.readFileSync(mark, 'utf8')) : 0; ` +
      `if (n < ${times}) { fs.writeFileSync(mark, String(n + 1)); process.kill(process.ppid, 'SIGKILL'); process.kill(process.pid, 'SIGKILL'); } });\n`;
    c.put('runner/test/unit/dies.test.ts', dies(1));
    const once = run(c, ['--quick', '--fresh'], one);
    assert.equal(once.status, 0, once.out);
    assert.match(line(once.out, 'runner unit tests'), /^ok .*passed on a second run: the first failed, and said nothing of where it stopped/, once.out);
    assert.equal(parseCheckTimes(once.out).steps.find((s) => s.name === 'runner unit tests')?.status, 'ok');

    fs.rmSync(path.join(c.root, 'died'));
    c.put('runner/test/unit/dies.test.ts', dies(2));
    const twice = run(c, ['--quick', '--fresh'], one);
    assert.equal(twice.status, 1, twice.out);
    assert.match(line(twice.out, 'runner unit tests'), /^FAIL .*failed again on a second run/, twice.out);

    // Dies once, then fails as a test does: the file is named for --only,
    // so a group's narrowing runs just it (Codex's review, 21 Dec 2026).
    fs.rmSync(path.join(c.root, 'died'));
    c.put('runner/test/unit/dies.test.ts', `import { test } from 'node:test';\nimport fs from 'node:fs';\n` +
      `const mark = ${JSON.stringify(path.join(c.root, 'died'))};\n` +
      `test('dies', () => { if (!fs.existsSync(mark)) { fs.writeFileSync(mark, '1'); process.kill(process.ppid, 'SIGKILL'); process.kill(process.pid, 'SIGKILL'); } throw new Error('broken'); });\n`);
    const broken = run(c, ['--quick', '--fresh'], one);
    assert.equal(broken.status, 1, broken.out);
    assert.match(line(broken.out, 'runner unit tests'), /^FAIL .*failed again on a second run/, broken.out);
    assert.match(broken.out, /--only "runner unit tests=test\/unit\/dies\.test\.ts"/, broken.out);
  } finally {
    c.remove();
  }
});

// Strip directories containing a real cargo so pick_cargo only sees the test's
// shims and fallback binaries.
const pathWithoutCargo = (...first: string[]) =>
  [...first, ...(process.env.PATH ?? '').split(':').filter((d) => d && !fs.existsSync(path.join(d, 'cargo')))].join(':');

test("a cargo that can't answer --version is passed over for rustup's", () => {
  const c = checkout();
  try {
    c.put('bin/cargo', '#!/bin/bash\necho "mise ERROR No version is set for shim: cargo" >&2\nexit 1\n', 0o755);
    c.put('bin/rustc', '#!/bin/bash\nexit 1\n', 0o755);
    c.put('bin/npm', '#!/bin/bash\n[ "$1" != --version ] || echo "10.9.4"\nexit 0\n', 0o755);
    const cargoHome = path.join(c.home, '.cargo', 'bin');
    fs.mkdirSync(cargoHome, { recursive: true });
    const used = path.join(c.home, 'cargo-used');
    fs.writeFileSync(path.join(cargoHome, 'cargo'), `#!/bin/bash\necho "$*" >>${JSON.stringify(used)}\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(cargoHome, 'rustc'), '#!/bin/bash\n[ "$1" != --version ] || echo "rustc 1.99.1"\n', { mode: 0o755 });
    const r = run(c, ['--quick'], { PATH: pathWithoutCargo(path.join(c.root, 'bin')) });
    assert.equal(r.status, 0, r.out);
    assert.match(line(r.out, 'desktop core tests'), /^ok/, r.out);
    assert.ok(fs.existsSync(used), "rustup's cargo ran the desktop steps");
    assert.match(fs.readFileSync(used, 'utf8'), /--locked --no-fail-fast/);
  } finally {
    c.remove();
  }
});

test('a broken shim on PATH falls through to the next answering cargo on PATH', () => {
  const c = checkout();
  try {
    c.put('bin/cargo', '#!/bin/bash\necho "mise ERROR No version is set for shim: cargo" >&2\nexit 1\n', 0o755);
    c.put('bin/rustc', '#!/bin/bash\nexit 1\n', 0o755);
    c.put('bin/npm', '#!/bin/bash\n[ "$1" != --version ] || echo "10.9.4"\nexit 0\n', 0o755);
    const used = path.join(c.home, 'cargo-used');
    c.put('bin2/cargo', `#!/bin/bash\necho "$*" >>${JSON.stringify(used)}\n`, 0o755);
    c.put('bin2/rustc', '#!/bin/bash\n[ "$1" != --version ] || echo "rustc 1.99.1"\n', 0o755);
    const r = run(c, ['--quick'], { PATH: pathWithoutCargo(path.join(c.root, 'bin'), path.join(c.root, 'bin2')) });
    assert.equal(r.status, 0, r.out);
    assert.match(line(r.out, 'desktop core tests'), /^ok/, r.out);
    assert.ok(fs.existsSync(used), 'the cargo further down PATH ran the desktop steps');
    assert.match(fs.readFileSync(used, 'utf8'), /--locked --no-fail-fast/);
  } finally {
    c.remove();
  }
});

test('when every cargo on PATH fails --version with no fallback, check.sh fails rather than silently skipping desktop checks', () => {
  const c = checkout();
  try {
    c.put('bin/cargo', '#!/bin/bash\necho "error: toolchain not installed" >&2\nexit 1\n', 0o755);
    c.put('bin/rustc', '#!/bin/bash\nexit 1\n', 0o755);
    c.put('bin/npm', '#!/bin/bash\n[ "$1" != --version ] || echo "10.9.4"\nexit 0\n', 0o755);
    const r = run(c, ['--quick'], { PATH: pathWithoutCargo(path.join(c.root, 'bin')) });
    assert.notEqual(r.status, 0, r.out);
    assert.doesNotMatch(r.out, /no cargo here/, r.out);
  } finally {
    c.remove();
  }
});
