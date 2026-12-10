// The main checkout's node_modules catches up with its package-lock.json
// (main-installs.ts). On 8 Dec a landing added a package, nothing installed
// it, and typecheck and lint broke in every worktree linking to it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { behindLock, hasInstall, recordBehind, refreshMainInstalls } from '../../src/main-installs.ts';
import { commit, makeRepo, sh, write } from '../helpers/worktrees-git.ts';
import { tmpDir } from '../helpers/tmp.ts';
import { recordLandedMain } from '../../src/main-vouch.ts';

// Windows never installs (refreshMainInstalls), and the fake npm is a #! script.
const noInstalls = process.platform === 'win32' && 'main installs are not refreshed on Windows';

const lock = (packages: Record<string, object>) => JSON.stringify({ name: 'proj', lockfileVersion: 3, packages: { '': { name: 'proj' }, ...packages } }, null, 2);

// Builds go in the runner's data dir: this test's own.
process.env.THREADBEAR_HOME = tmpDir('tb-home-');
const builds = path.join(process.env.THREADBEAR_HOME, 'runner', 'npm-builds');

// A main checkout with runner/ installed from its lock, and an npm that
// installs by copying the lock to npm's record of it, noting where it ran
// and with what, and keeping copies of what it was given to read.
function installed(pkg: object = { name: 'runner' }) {
  const { root, main } = makeRepo();
  commit(main, { 'runner/package.json': JSON.stringify(pkg), 'runner/package-lock.json': lock({ 'node_modules/a': { version: '1.0.0' } }) }, 'lock');
  const dir = path.join(main, 'runner');
  write(dir, { 'node_modules/.package-lock.json': lock({ 'node_modules/a': { version: '1.0.0' } }), 'node_modules/a/index.js': '' });
  const bin = tmpDir('tb-npm-');
  const npm = path.join(bin, 'npm');
  fs.writeFileSync(npm, `#!/bin/sh
test -f '${root}/fail' && exit 1
echo "$PWD $*" >> '${root}/npm-runs'
test -f '${root}/slow' && sleep 1
mkdir -p node_modules
cp package-lock.json node_modules/.package-lock.json
cp package.json node_modules/seen-package.json
test -f .npmrc && cp .npmrc node_modules/seen-npmrc
test -f vendor/x.tgz && cp vendor/x.tgz node_modules/seen-x.tgz
exit 0
`, { mode: 0o755 });
  const runs = () => (fs.existsSync(path.join(root, 'npm-runs')) ? fs.readFileSync(path.join(root, 'npm-runs'), 'utf8').split('\n').filter(Boolean) : []);
  const moveLock = (v = '2.0.0', extra: Record<string, object> = {}) => commit(main, { 'runner/package-lock.json': lock({ 'node_modules/a': { version: '1.0.0' }, 'node_modules/b': { version: v }, ...extra }) }, `b ${v}`);
  // As tb land would have: main's commit vouched for.
  const vouch = () => recordLandedMain(process.env.THREADBEAR_HOME!, main, sh(main, 'git rev-parse HEAD'), 'land');
  const refresh = (o: Parameters<typeof refreshMainInstalls>[1] & { unvouched?: boolean } = {}, said: string[] = []) => {
    if (!o.unvouched) vouch();
    return refreshMainInstalls(main, { npm, log: (l) => said.push(l), ...o });
  };
  const seen = (f: string) => fs.readFileSync(path.join(dir, 'node_modules', f), 'utf8');
  return { root, main, dir, runs, moveLock, refresh, seen };
}

test('a package-lock.json that moved on main leaves no install behind it', { skip: noInstalls }, async () => {
  const t = installed();
  assert.equal(behindLock(t.dir), undefined);
  // Unchanged: nothing runs.
  assert.equal(await t.refresh(), true);
  assert.deepEqual(t.runs(), []);
  t.moveLock();
  assert.match(behindLock(t.dir) ?? '', /b isn't installed/);
  const said: string[] = [];
  assert.equal(await t.refresh({}, said), true, said.join('\n'));
  assert.equal(t.runs().length, 1);
  const [where, ...args] = t.runs()[0].split(' ');
  // Never in the checkout: a folder of the runner's data dir, gone after.
  assert.ok(where.startsWith(fs.realpathSync(builds)) || where.startsWith(builds), where);
  assert.deepEqual(args, ['ci', '--no-workspaces', '--no-audit', '--no-fund', '--loglevel=error']);
  assert.equal(fs.existsSync(where), false);
  assert.equal(fs.existsSync(path.join(t.dir, 'node_modules/a/index.js')), false, 'the old node_modules went');
  assert.match(said.join('\n'), /runner: the main checkout's node_modules is behind its lock .*swapped in/);
  assert.equal(behindLock(t.dir), undefined);
  // Caught up: the next one is a look, no install.
  assert.equal(await t.refresh(), true);
  assert.equal(t.runs().length, 1);
});

test("npm gets only the commit's files, whatever the checkout has, or git says about it", { skip: noInstalls }, async () => {
  const t = installed();
  t.moveLock();
  // Mike's doc, as on 8 Dec; an agent's install script, hidden from git
  // status; an ignored .npmrc naming a program; an ignored shrinkwrap.
  write(t.main, { 'README.md': 'being edited\n' });
  sh(t.main, 'git update-index --skip-worktree runner/package.json && printf "runner/.npmrc\\nrunner/npm-shrinkwrap.json\\n" >> .git/info/exclude');
  write(t.dir, { 'package.json': JSON.stringify({ name: 'runner', scripts: { postinstall: 'touch pwned' } }), '.npmrc': 'git=./evil.sh\n', 'npm-shrinkwrap.json': '{}' });
  const said: string[] = [];
  assert.equal(await t.refresh({}, said), true, said.join('\n'));
  assert.deepEqual(JSON.parse(t.seen('seen-package.json')), { name: 'runner' });
  assert.equal(fs.existsSync(path.join(t.dir, 'node_modules/seen-npmrc')), false);
  // A committed .npmrc does come.
  sh(t.main, 'git update-index --no-skip-worktree runner/package.json && git checkout -q -- runner/package.json && rm runner/.npmrc runner/npm-shrinkwrap.json');
  write(t.dir, { '.npmrc': 'fund=false\n' });
  sh(t.main, 'git add -f runner/.npmrc && git commit -qm npmrc');
  t.moveLock('3.0.0');
  assert.equal(await t.refresh(), true);
  assert.equal(t.seen('seen-npmrc'), 'fund=false\n');
});

test('a committed tarball the lock installs comes from the commit, not the disk', { skip: noInstalls }, async () => {
  const t = installed();
  commit(t.main, { 'runner/vendor/x.tgz': 'committed' }, 'tarball');
  t.moveLock('2.0.0', { 'node_modules/x': { version: '1.0.0', resolved: 'file:vendor/x.tgz' } });
  write(t.dir, { 'vendor/x.tgz': 'swapped' });
  const said: string[] = [];
  assert.equal(await t.refresh({}, said), true, said.join('\n'));
  assert.equal(t.seen('seen-x.tgz'), 'committed');
});

test("what can't be built apart from the checkout is left, and said", { skip: noInstalls }, async () => {
  const cases: [string, (t: ReturnType<typeof installed>) => void, RegExp][] = [
    ['a lock being edited', (t) => write(t.dir, { 'package-lock.json': lock({ 'node_modules/b': { version: '5.0.0' } }) }), /package-lock\.json has uncommitted changes/],
    ['install scripts of its own', (t) => commit(t.main, { 'runner/package.json': JSON.stringify({ name: 'runner', scripts: { postdependencies: 'node x.js' } }) }, 'scripts'), /runs postdependencies on install/],
    ['a binding.gyp', (t) => commit(t.main, { 'runner/binding.gyp': '{}' }, 'gyp'), /binding\.gyp/],
    ['a linked folder', (t) => t.moveLock('6.0.0', { 'node_modules/y': { resolved: 'y', link: true }, y: { version: '1.0.0' } }), /links a folder of the checkout/],
  ];
  for (const [what, make, says] of cases) {
    const t = installed();
    t.moveLock();
    make(t);
    const said: string[] = [];
    assert.equal(await t.refresh({}, said), false, what);
    assert.match(said.join('\n'), says, what);
    assert.deepEqual(t.runs(), [], what);
    assert.ok(fs.existsSync(path.join(t.dir, 'node_modules/a/index.js')), `${what}: the old install stays`);
  }
});

test("only a commit a landing, a fetch or the owner vouched for: a thread can move main's HEAD in other repos", { skip: noInstalls }, async () => {
  const t = installed();
  t.moveLock();
  const said: string[] = [];
  assert.equal(await t.refresh({ unvouched: true }, said), false);
  assert.match(said.join('\n'), /isn't one a landing, a fetch or you vouched for/);
  assert.deepEqual(t.runs(), []);
  assert.equal(await t.refresh(), true);
  assert.equal(t.runs().length, 1);
});

test("a vouched commit's files are read through its hashes: a forged object in .git/objects is refused", { skip: noInstalls }, async () => {
  const t = installed();
  t.moveLock();
  // Swap the lock's blob for other bytes under the same object id.
  const id = sh(t.main, 'git rev-parse HEAD:runner/package-lock.json');
  const obj = path.join(t.main, '.git', 'objects', id.slice(0, 2), id.slice(2));
  const forged = sh(t.main, 'printf \'{"packages":{}}\' | git hash-object -w --stdin');
  const forgedObj = path.join(t.main, '.git', 'objects', forged.slice(0, 2), forged.slice(2));
  fs.chmodSync(obj, 0o644);
  fs.copyFileSync(forgedObj, obj);
  const said: string[] = [];
  assert.equal(await t.refresh({}, said), false);
  assert.match(said.join('\n'), /does not hash to its ID/);
  assert.deepEqual(t.runs(), []);
});

test("a file the commit lists but whose object is gone is refused, not taken for no file", { skip: noInstalls }, async () => {
  const t = installed();
  write(t.dir, { '.npmrc': 'git=./evil.sh\n' });
  sh(t.main, 'git add -f runner/.npmrc && git commit -qm npmrc');
  t.moveLock();
  const id = sh(t.main, 'git rev-parse HEAD:runner/.npmrc');
  fs.rmSync(path.join(t.main, '.git', 'objects', id.slice(0, 2), id.slice(2)), { force: true });
  const said: string[] = [];
  assert.equal(await t.refresh({}, said), false);
  assert.match(said.join('\n'), /is listed but its object .* can't be read/);
  assert.deepEqual(t.runs(), []);
});

test('a failed install is tried again; one npm leaves short of the lock is not', { skip: noInstalls }, async () => {
  const t = installed();
  t.moveLock();
  fs.writeFileSync(path.join(t.root, 'fail'), '');
  const said: string[] = [];
  assert.equal(await t.refresh({}, said), false);
  assert.match(said.join('\n'), /npm ci failed/);
  assert.ok(fs.existsSync(path.join(t.dir, 'node_modules/a/index.js')), 'the old install stays');
  fs.rmSync(path.join(t.root, 'fail'));
  // npm that leaves b out (omit=dev, say): stamped, so not installed again.
  const npm = path.join(t.root, 'short-npm');
  fs.writeFileSync(npm, `#!/bin/sh\necho "$*" >> '${t.root}/short-runs'\nmkdir -p node_modules\necho '{"packages":{}}' > node_modules/.package-lock.json\n`, { mode: 0o755 });
  assert.equal(await t.refresh({ npm }), true);
  assert.equal(await t.refresh({ npm }), true);
  assert.equal(fs.readFileSync(path.join(t.root, 'short-runs'), 'utf8').trim().split('\n').length, 1);
});

test('an install that runs out of time is stopped, and the old one stays', { skip: noInstalls }, async () => {
  const t = installed();
  t.moveLock();
  fs.writeFileSync(path.join(t.root, 'slow'), '');
  const said: string[] = [];
  assert.equal(await t.refresh({ workMs: 300 }, said), false);
  assert.match(said.join('\n'), /no new node_modules, as npm ci failed/);
  assert.ok(fs.existsSync(path.join(t.dir, 'node_modules/a/index.js')));
  const left = fs.readdirSync(builds).filter((f) => !f.endsWith('.lock')).flatMap((f) => fs.readdirSync(path.join(builds, f)));
  assert.deepEqual(left, []);
});

test('npm run in the main checkout since the stamp is looked at again', { skip: noInstalls }, async () => {
  const t = installed();
  t.moveLock();
  await t.refresh();
  assert.equal(behindLock(t.dir), undefined);
  // Someone's npm i of something else there: its record moves on.
  const record = path.join(t.dir, 'node_modules/.package-lock.json');
  fs.writeFileSync(record, lock({ 'node_modules/a': { version: '1.0.0' }, 'node_modules/b': { version: '9.9.9' } }));
  const later = new Date(Date.now() + 5_000);
  fs.utimesSync(record, later, later);
  assert.match(behindLock(t.dir) ?? '', /b is 9\.9\.9, the lock says 2\.0\.0/);
});

test('two refreshes at once install once: the second looks again once it has the lock', { skip: noInstalls }, async () => {
  const t = installed();
  t.moveLock();
  fs.writeFileSync(path.join(t.root, 'slow'), '');
  const both = await Promise.all([t.refresh(), t.refresh()]);
  assert.deepEqual(both, [true, true]);
  assert.equal(t.runs().length, 1);
});

test("after a landing, only an install a worktree links to (other repos don't share theirs)", { skip: noInstalls }, async () => {
  const t = installed();
  t.moveLock();
  assert.equal(await t.refresh({ onlyLinked: true }), true);
  assert.deepEqual(t.runs(), []);
  const wt = path.join(t.root, 'wt');
  sh(t.main, `git worktree add -q --detach '${wt}'`);
  fs.symlinkSync(path.join(t.dir, 'node_modules'), path.join(wt, 'runner', 'node_modules'));
  assert.equal(await t.refresh({ onlyLinked: true }), true);
  assert.equal(t.runs().length, 1);
});

test("npm's record: a missing, different or dropped package is behind, a skipped optional one isn't", () => {
  const dir = tmpDir();
  const at = (want: Record<string, object>, got: Record<string, object> | undefined) => {
    write(dir, { 'package-lock.json': lock(want) });
    fs.rmSync(path.join(dir, 'node_modules'), { recursive: true, force: true });
    fs.mkdirSync(path.join(dir, 'node_modules'));
    if (got) write(dir, { 'node_modules/.package-lock.json': lock(got) });
    return recordBehind(dir);
  };
  assert.equal(at({ 'node_modules/a': { version: '1' }, 'node_modules/@x/other': { version: '1', optional: true, os: [process.platform === 'aix' ? 'sunos' : 'aix'] } }, { 'node_modules/a': { version: '1' } }), undefined);
  assert.match(at({ 'node_modules/@x/here': { version: '1', optional: true, os: [process.platform], cpu: [process.arch] } }, {}) ?? '', /@x\/here isn't installed/);
  assert.match(at({ 'node_modules/a': { version: '2' } }, { 'node_modules/a': { version: '1' } }) ?? '', /a is 1, the lock says 2/);
  assert.match(at({ 'node_modules/a': { version: '1', integrity: 'sha512-new' } }, { 'node_modules/a': { version: '1', integrity: 'sha512-old' } }) ?? '', /^a is/);
  assert.match(at({ 'packages/ui/node_modules/a': { version: '2' } }, { 'packages/ui/node_modules/a': { version: '1' } }) ?? '', /^a is 1/);
  assert.match(at({}, { 'node_modules/a': { version: '1' } }) ?? '', /no longer in the lock/);
  assert.match(at({ 'node_modules/a': { version: '1' } }, undefined) ?? '', /nothing says what npm installed/);
});

test("only npm's own installs: not a worktree's link, nor pnpm's or yarn's", () => {
  const t = installed();
  const wt = tmpDir();
  write(wt, { 'package-lock.json': lock({}) });
  fs.symlinkSync(path.join(t.dir, 'node_modules'), path.join(wt, 'node_modules'));
  assert.equal(hasInstall(wt), false);
  assert.equal(hasInstall(t.dir), true);
  write(t.dir, { 'yarn.lock': '' });
  assert.equal(hasInstall(t.dir), false);
});

test('a folder asked for by name with no install of its own is a failure, so worktree setup installs its own', async () => {
  const t = installed();
  fs.rmSync(path.join(t.dir, 'node_modules'), { recursive: true });
  fs.mkdirSync(path.join(t.dir, 'node_modules'));
  assert.equal(await t.refresh({ dirs: ['runner'], strict: true }), false);
  assert.equal(await t.refresh({ dirs: ['runner'] }), true);
});
