// test/helpers/run-test-files.mjs: check.sh's way of running the unit test
// files, as `node --test` does but the longest first.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { PATIENCE_MS } from '../helpers/patience.ts';
import { NO_SIGNALS_ON_WINDOWS } from '../helpers/platform.ts';
import { test } from 'node:test';
import { resolveProgramOnPath } from '../../src/script-trust.ts';

const helpers = path.resolve(import.meta.dirname, '../helpers');
const DRIVER = path.join(helpers, 'run-test-files.mjs');

// A folder of test files, each writing its name to `log` as it starts.
function files(t: { after: (fn: () => void) => void }, names: Record<string, string>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-run-files-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'test'));
  for (const [name, body] of Object.entries(names)) {
    fs.writeFileSync(path.join(dir, 'test', `${name}.test.mjs`), `import { test } from 'node:test';
import fs from 'node:fs';
test(${JSON.stringify(name)}, () => { fs.appendFileSync(${JSON.stringify(path.join(dir, 'log'))}, ${JSON.stringify(`${name}\n`)}); ${body} });
`);
  }
  const run = (...args: string[]) => {
    fs.rmSync(path.join(dir, 'log'), { force: true });
    const r = spawnSync(process.execPath, [DRIVER, '--test-concurrency=1', ...args], { cwd: dir, encoding: 'utf8', timeout: 60_000 });
    const log = fs.existsSync(path.join(dir, 'log')) ? fs.readFileSync(path.join(dir, 'log'), 'utf8').trim().split('\n') : [];
    return { status: r.status, out: r.stdout + r.stderr, log };
  };
  return { dir, run };
}

test('Mac workers use the selected Apple Git directly and leave custom Git first', { skip: process.platform !== 'darwin' }, (t) => {
  const f = files(t, { probe: `return import('node:child_process').then(({ execFileSync }) => fs.writeFileSync('found', execFileSync('/usr/bin/which', ['git'])))` });
  const lookup = (search: string, env = {}) => {
    const result = spawnSync(process.execPath, [DRIVER, '--import=' + path.join(helpers, 'clean-env.ts'), 'test/probe.test.mjs'], {
      cwd: f.dir, env: { ...process.env, ...env, PATH: search }, encoding: 'utf8', timeout: 30_000,
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return fs.realpathSync(fs.readFileSync(path.join(f.dir, 'found'), 'utf8').trim());
  };
  assert.equal(lookup('/usr/bin:/bin', { DEVELOPER_DIR: path.join(f.dir, 'absent') }), '/usr/bin/git');
  fs.writeFileSync(path.join(f.dir, 'git'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  assert.equal(lookup(f.dir + ':/usr/bin:/bin'), fs.realpathSync(path.join(f.dir, 'git')));
  const selected = spawnSync('/usr/bin/xcrun', ['--find', 'git'], { encoding: 'utf8' }).stdout?.trim();
  if (!selected) return t.skip('no developer tools');
  const core = path.resolve(path.dirname(selected), '../libexec/git-core/git');
  if (!fs.existsSync(core) || fs.realpathSync(core) !== fs.realpathSync(selected)) return t.skip('no matching git-core link');
  const choice = resolveProgramOnPath('git', [path.dirname(core)], { strict: true, top: path.resolve(helpers, '../../..') });
  const expected = choice.ok && choice.resolved ? fs.realpathSync(selected) : '/usr/bin/git';
  assert.equal(lookup('/usr/bin/:/bin'), expected);
});

test('Mac workers skip a Git installation under a temporary directory', { skip: process.platform !== 'darwin' }, (t) => {
  if (spawnSync('/usr/bin/xcrun', ['--find', 'git']).status !== 0) return t.skip('no Apple Git for the fallback');
  const f = files(t, { paths: `fs.writeFileSync('paths', process.env.PATH);
return import('node:child_process').then(({ execFileSync }) => execFileSync('git', ['--version']));` });
  // Simulate xcrun selecting a developer directory that strict PATH checks reject.
  const executable = path.join(f.dir, 'bin/git');
  const core = path.join(f.dir, 'libexec/git-core');
  fs.mkdirSync(path.dirname(executable));
  fs.mkdirSync(core, { recursive: true });
  fs.writeFileSync(executable, '', { mode: 0o755 });
  fs.symlinkSync(executable, path.join(core, 'git'));
  const preload = path.join(f.dir, 'developer.mjs');
  fs.writeFileSync(preload, `import child from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const original = child.execFileSync;
child.execFileSync = (file, ...args) => file === '/usr/bin/xcrun' ? ${JSON.stringify(executable)} : original(file, ...args);
syncBuiltinESMExports();`);
  const result = spawnSync(process.execPath, ['--import', preload, DRIVER, '--import=' + path.join(helpers, 'clean-env.ts'), 'test/paths.test.mjs'], {
    cwd: f.dir, env: { ...process.env, PATH: '/usr/bin:/bin' }, encoding: 'utf8', timeout: 30_000,
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(fs.readFileSync(path.join(f.dir, 'paths'), 'utf8'), '/usr/bin:/bin');
});

test('files run longest first by the times kept, new ones before them all, and each run writes its times', (t) => {
  const f = files(t, { a: '', b: '', c: '', d: '' });
  const times = path.join(f.dir, 'times');
  // With no times yet, in order of name, as node --test.
  const first = f.run(`--times=${times}`, 'test/*.test.mjs');
  assert.equal(first.status, 0, first.out);
  assert.deepEqual(first.log, ['a', 'b', 'c', 'd']);
  const kept = fs.readFileSync(times, 'utf8').trim().split('\n').map((l) => l.split(' ')[1]).sort();
  assert.deepEqual(kept, ['test/a.test.mjs', 'test/b.test.mjs', 'test/c.test.mjs', 'test/d.test.mjs']);
  assert.match(fs.readFileSync(times, 'utf8'), /^\d+ test\/a\.test\.mjs$/m);
  // c took longest, then a; d is new (no line): it goes first.
  fs.writeFileSync(times, '10 test/a.test.mjs\n5 test/b.test.mjs\n900 test/c.test.mjs\n');
  const again = f.run(`--times=${times}`, 'test/a.test.mjs', 'test/b.test.mjs', 'test/c.test.mjs', 'test/d.test.mjs');
  assert.equal(again.status, 0, again.out);
  assert.deepEqual(again.log, ['d', 'c', 'a', 'b']);
  // Whole paths, as the failed-files reporter hands back for a second run,
  // are the same files.
  fs.writeFileSync(times, '900 test/b.test.mjs\n');
  const whole = f.run(`--times=${times}`, path.join(f.dir, 'test/a.test.mjs'), path.join(f.dir, 'test/b.test.mjs'));
  assert.deepEqual(whole.log, ['a', 'b'], 'a, with no time, first');
  assert.match(fs.readFileSync(times, 'utf8'), /^\d+ test\/a\.test\.mjs$/m);
});

test('a failure exits 1, and each reporter gets every event, as node --test gives them', (t) => {
  const f = files(t, { a: '', b: "throw new Error('b broke');", c: '' });
  const failed = path.join(f.dir, 'failed');
  const passed = path.join(f.dir, 'passed');
  const r = f.run(
    '--test-reporter=spec', '--test-reporter-destination=stdout',
    `--test-reporter=${path.join(helpers, 'failed-files-reporter.mjs')}`, `--test-reporter-destination=${failed}`,
    `--test-reporter=${path.join(helpers, 'passed-files-reporter.mjs')}`, `--test-reporter-destination=${passed}`,
    'test/*.test.mjs',
  );
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /✖ b/);
  assert.match(r.out, /ℹ pass 2/);
  assert.doesNotMatch(r.out, /MaxListenersExceededWarning/);
  assert.deepEqual(fs.readFileSync(failed, 'utf8').trim().split('\n').map((p) => path.basename(p)), ['b.test.mjs']);
  assert.deepEqual(fs.readFileSync(passed, 'utf8').trim().split('\n').map((p) => path.basename(p)).sort(), ['a.test.mjs', 'c.test.mjs']);
  const ok = f.run('test/a.test.mjs', 'test/c.test.mjs');
  assert.equal(ok.status, 0, ok.out);
});

test('an option it does not know, a reporter without a destination, or a missing file stops it before anything runs', (t) => {
  const f = files(t, { a: '' });
  for (const args of [['--test-only', 'test/a.test.mjs'], ['--test-reporter=spec', '--test-reporter=dot', '--test-reporter-destination=stdout', 'test/a.test.mjs'], ['test/missing.test.mjs']]) {
    const r = f.run(...args);
    assert.notEqual(r.status, 0, `${args.join(' ')}: ${r.out}`);
    assert.deepEqual(r.log, [], args.join(' '));
  }
});

// Codex's review: run() alone, unlike node --test, leaves the files' own
// processes running when it's stopped, and the reporters never finish.
test('stopped with SIGTERM, it ends the files still running and the reporters still say what failed', NO_SIGNALS_ON_WINDOWS, async (t) => {
  const f = files(t, { a: '', long: "fs.writeFileSync(process.env.PID_FILE, String(process.pid)); return new Promise((r) => setTimeout(r, 120_000));" });
  const pidFile = path.join(f.dir, 'pid');
  const failed = path.join(f.dir, 'failed');
  const child = spawn(process.execPath, [DRIVER, '--test-concurrency=1',
    `--test-reporter=${path.join(helpers, 'failed-files-reporter.mjs')}`, `--test-reporter-destination=${failed}`,
    'test/a.test.mjs', 'test/long.test.mjs'], { cwd: f.dir, env: { ...process.env, PID_FILE: pidFile }, stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  const end = Date.now() + PATIENCE_MS;
  while (!fs.existsSync(pidFile) || !fs.readFileSync(pidFile, 'utf8')) {
    assert.ok(Date.now() < end, 'the long file never started');
    await new Promise((r) => setTimeout(r, 20));
  }
  const worker = Number(fs.readFileSync(pidFile, 'utf8'));
  child.kill('SIGTERM');
  assert.equal(await new Promise((r) => child.once('exit', (code) => r(code))), 143);
  assert.throws(() => process.kill(worker, 0), 'the long file\'s process outlived the run');
  assert.deepEqual(fs.readFileSync(failed, 'utf8').trim().split('\n').map((p) => path.basename(p)), ['long.test.mjs']);
});

// Loaded in the driver too, clean-env.ts gave each file a temp HOME inside
// the driver's own, and the Codex adapter tests' socket paths grew past
// Linux's limit: both files hung (24 Nov 2026). node --test loads it only
// in the files' processes, and so does this.
test('a file whose process freezes as it exits is killed and fails by name, and the rest still run', NO_SIGNALS_ON_WINDOWS, (t) => {
  const f = files(t, { a: "process.on('SIGTERM', () => {}); process.on('exit', () => { for (;;); });", b: '' });
  const r = f.run('--test-force-exit', '--test-timeout=60000', '--file-limit=4000', 'test/*.test.mjs');
  assert.equal(r.status, 1, r.out);
  assert.deepEqual(r.log, ['a', 'b']);
  assert.match(r.out, /test\/a\.test\.mjs was still running after 4 s, so its process was killed/);
  // The line deploy-steps.mjs's failedTestFiles reads to run it again alone.
  assert.match(r.out, /^test at test\/a\.test\.mjs:1:1$/m);
  assert.doesNotMatch(r.out, /^test at test\/b\.test\.mjs/m);
});

test('--import is loaded in each file\'s process, and not in the one that runs them', (t) => {
  const f = files(t, { a: '', b: '' });
  const seen = path.join(f.dir, 'imported');
  const preload = path.join(f.dir, 'preload.mjs');
  fs.writeFileSync(preload, `import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(seen)}, process.argv.slice(1).join(' ') + '\\n');`);
  const r = f.run(`--import=${pathToFileURL(preload).href}`, 'test/a.test.mjs', 'test/b.test.mjs');
  assert.equal(r.status, 0, r.out);
  const lines = fs.readFileSync(seen, 'utf8').trim().split('\n').sort();
  assert.equal(lines.length, 2, lines.join('\n'));
  assert.match(lines[0], /a\.test\.mjs$/);
  assert.match(lines[1], /b\.test\.mjs$/);
});

// Codex's review: given to node itself, a name filter reached run() and
// left out whole files, which then passed by not running.
test('a test filter in NODE_OPTIONS stops it, rather than leaving files out', (t) => {
  const f = files(t, { a: "throw new Error('a broke');" });
  const r = spawnSync(process.execPath, [DRIVER, 'test/a.test.mjs'], { cwd: f.dir, encoding: 'utf8', timeout: 60_000, env: { ...process.env, NODE_OPTIONS: '--test-name-pattern=nothing' } });
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /NODE_OPTIONS/);
});

// tb land's check (check.sh --quick) stops at the first file that fails,
// rather than finishing the rest: a 2 s failure was reported after 52
// minutes (1 Dec 2026). check.sh then runs that file again alone, and the
// files that hadn't finished after it if it passes there. Idea and first
// version: Ville Lahdenvuo-Malta's fork.
test('--fail-fast stops at the first failing file and writes which failed, which tests, and which never finished', (t) => {
  const f = files(t, { a: '', b: "throw new Error('b broke');", c: '', d: '' });
  const report = path.join(f.dir, 'stopped.json');
  const r = f.run(`--fail-fast=${report}`, 'test/*.test.mjs');
  assert.equal(r.status, 1, r.out);
  assert.deepEqual(r.log, ['a', 'b'], 'c and d never start');
  assert.deepEqual(JSON.parse(fs.readFileSync(report, 'utf8')), {
    failed: ['test/b.test.mjs'], tests: ['b'], unfinished: ['test/c.test.mjs', 'test/d.test.mjs'],
  });
  // Nothing failed: no report, and every file ran. A todo that fails isn't
  // a failure, as node --test has it.
  fs.rmSync(report);
  fs.writeFileSync(path.join(f.dir, 'test', 'todo.test.mjs'), "import { test } from 'node:test';\ntest('later', { todo: true }, () => { throw new Error('not yet'); });\n");
  const ok = f.run(`--fail-fast=${report}`, 'test/todo.test.mjs', 'test/a.test.mjs', 'test/c.test.mjs');
  assert.equal(ok.status, 0, ok.out);
  assert.deepEqual(ok.log, ['a', 'c']);
  assert.ok(!fs.existsSync(report));
  // With no file to write to, it's a mistake, not a run without it.
  const bare = f.run('--fail-fast=', 'test/a.test.mjs');
  assert.equal(bare.status, 2, bare.out);
  assert.deepEqual(bare.log, []);
});

test('a file that failed in the last run goes first in the next, before new and long ones, until it passes', (t) => {
  const f = files(t, { a: '', b: "if (!process.env.FIXED) throw new Error('b broke');", c: '', d: '' });
  const times = path.join(f.dir, 'times');
  fs.writeFileSync(times, '900 test/a.test.mjs\n5 test/b.test.mjs\n10 test/c.test.mjs\n');
  const broke = f.run(`--times=${times}`, 'test/*.test.mjs');
  assert.equal(broke.status, 1, broke.out);
  assert.deepEqual(broke.log, ['d', 'a', 'c', 'b'], 'new, then longest first');
  assert.equal(fs.readFileSync(`${times}.failed`, 'utf8'), 'test/b.test.mjs\n');
  // Not run this time: still first next time.
  assert.equal(f.run(`--times=${times}`, 'test/a.test.mjs').status, 0);
  assert.equal(fs.readFileSync(`${times}.failed`, 'utf8'), 'test/b.test.mjs\n');
  process.env.FIXED = '1';
  t.after(() => delete process.env.FIXED);
  const fixed = f.run(`--times=${times}`, 'test/*.test.mjs');
  assert.equal(fixed.status, 0, fixed.out);
  assert.equal(fixed.log[0], 'b');
  // Passed: no longer put first.
  assert.equal(fs.readFileSync(`${times}.failed`, 'utf8'), '');
});

// Codex's review: a test defined in a helper the file imports reports the
// helper as its file (and the test file as entryFile). It counts against the
// test file: run alone, the helper does nothing, and recorded as passed, the
// test file would be skipped next time with that test still failing.
test('a failing test defined in a helper counts against the test file that imports it', (t) => {
  const f = files(t, {});
  fs.writeFileSync(path.join(f.dir, 'test', 'shared.mjs'), "import { test } from 'node:test';\ntest('shared', () => { throw new Error('shared broke'); });\n");
  fs.writeFileSync(path.join(f.dir, 'test', 'uses.test.mjs'), "import { test } from 'node:test';\nimport './shared.mjs';\ntest('own', () => {});\n");
  const report = path.join(f.dir, 'stopped.json');
  const failed = path.join(f.dir, 'failed');
  const passed = path.join(f.dir, 'passed');
  const r = f.run(`--fail-fast=${report}`,
    `--test-reporter=${path.join(helpers, 'failed-files-reporter.mjs')}`, `--test-reporter-destination=${failed}`,
    `--test-reporter=${path.join(helpers, 'passed-files-reporter.mjs')}`, `--test-reporter-destination=${passed}`,
    'test/uses.test.mjs');
  assert.equal(r.status, 1, r.out);
  assert.deepEqual(JSON.parse(fs.readFileSync(report, 'utf8')).failed, ['test/uses.test.mjs']);
  assert.deepEqual(fs.readFileSync(failed, 'utf8').trim().split('\n').map((p) => path.basename(p)), ['uses.test.mjs']);
  assert.ok(!fs.readFileSync(passed, 'utf8').includes('uses.test.mjs'), fs.readFileSync(passed, 'utf8'));
});

test('reporters count a helper failure against the test file even without entryFile (Node before 24.22)', async () => {
  type Reporter = { default: (source: AsyncIterable<unknown>) => AsyncGenerator<string> };
  const { default: failedFiles } = await import(pathToFileURL(path.join(helpers, 'failed-files-reporter.mjs')).href) as Reporter;
  const { default: passedFiles } = await import(pathToFileURL(path.join(helpers, 'passed-files-reporter.mjs')).href) as Reporter;
  const collect = async (gen: AsyncGenerator<string>) => {
    let out = '';
    for await (const chunk of gen) out += chunk;
    return out.trim() ? out.trim().split('\n') : [];
  };
  const helperFailEvents = [
    { type: 'test:fail', data: { name: 'shared', nesting: 0, file: '/repo/test/shared.mjs', line: 2, column: 1 } },
    { type: 'test:pass', data: { name: 'own', nesting: 0, file: '/repo/test/uses.test.mjs', line: 3, column: 1 } },
    { type: 'test:complete', data: { name: 'test/uses.test.mjs', nesting: 0, file: '/repo/test/uses.test.mjs', line: 1, column: 1, details: { passed: false } } },
    { type: 'test:pass', data: { name: 'ok', nesting: 0, file: '/repo/test/ok.test.mjs', line: 2, column: 1 } },
    { type: 'test:complete', data: { name: 'test/ok.test.mjs', nesting: 0, file: '/repo/test/ok.test.mjs', line: 1, column: 1, details: { passed: true } } },
    // A file killed mid-run can emit test:fail for the file itself without test:complete.
    { type: 'test:fail', data: { name: 'test/killed.test.mjs', nesting: 0, file: '/repo/test/killed.test.mjs', line: 1, column: 1 } },
  ];
  async function* stream() {
    for (const e of helperFailEvents) yield e;
  }
  assert.deepEqual(await collect(failedFiles(stream())), ['/repo/test/uses.test.mjs', '/repo/test/killed.test.mjs']);
  assert.deepEqual(await collect(passedFiles(stream())), ['/repo/test/ok.test.mjs']);
});
