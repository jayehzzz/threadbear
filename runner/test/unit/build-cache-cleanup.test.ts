import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  BuildCacheCleaner,
  findCargoBuildDirs,
  findCargoProfileDirs,
  hasCacheDirTag,
  LOW_DISK_FREE_BYTES,
  OPEN_WORKTREE_IDLE_MS,
  OPEN_WORKTREE_LOW_IDLE_MS,
  QUIET_WINDOW_MS,
  SHARED_CACHE_MAX_AGE_MS,
  TARGET_DISK_FREE_BYTES,
  withFileLocks,
  type ThreadSummaryLike,
} from '../../src/build-cache-cleanup.ts';
import { nullLogger } from '../../src/log.ts';
import { LANDING_MARKER } from '../../src/slot.ts';
import { SPARE } from '../../src/worktrees.ts';
import { tmpDir } from '../helpers/tmp.ts';

const TAG = 'Signature: 8a477f597d28d172789f06886806bc55\n# Created by cargo\n';
const NOW = Date.parse('2026-11-26T12:00:00Z');
const OLD = NOW - SHARED_CACHE_MAX_AGE_MS - 3_600_000;
const QUIET = NOW - QUIET_WINDOW_MS - 60_000;
const FRESH = NOW - 5 * 60_000;

function setMtimeRecursive(dir: string, ms: number): void {
  const sec = ms / 1000;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) setMtimeRecursive(p, ms);
    else fs.utimesSync(p, sec, sec);
  }
  fs.utimesSync(dir, sec, sec);
}

function makeCargoDir(dir: string, mtime = QUIET): void {
  fs.mkdirSync(path.join(dir, 'debug', 'deps'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'CACHEDIR.TAG'), TAG);
  fs.writeFileSync(path.join(dir, 'debug', '.cargo-lock'), '');
  fs.writeFileSync(path.join(dir, 'debug', 'deps', 'a.rlib'), 'x');
  setMtimeRecursive(dir, mtime);
}

function makeGitRepoWithSlots() {
  const base = tmpDir('tb-cache-clean-');
  const main = path.join(base, 'repo');
  const slotsDir = path.join(base, 'repo-threads');
  fs.mkdirSync(main, { recursive: true });
  fs.mkdirSync(slotsDir, { recursive: true });
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  const runGit = (cwd: string, ...args: string[]) => {
    const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  fs.writeFileSync(path.join(main, '.gitignore'), 'desktop/target/\napp/.build/\n');
  fs.mkdirSync(path.join(main, 'desktop'), { recursive: true });
  fs.writeFileSync(path.join(main, 'desktop', 'Cargo.toml'), '[package]\nname = "x"\n');
  runGit(main, 'init', '-q', '-b', 'main');
  runGit(main, 'add', '-A');
  runGit(main, 'commit', '-q', '-m', 'init');

  const addSlot = (name: string, branch?: string) => {
    const wt = path.join(slotsDir, name);
    if (branch) runGit(main, 'worktree', 'add', '-q', '-b', branch, wt, 'main');
    else runGit(main, 'worktree', 'add', '-q', '--detach', wt, 'main');
    const admin = runGit(wt, 'rev-parse', '--absolute-git-dir');
    return { wt, admin };
  };
  return { base, main, addSlot, runGit };
}

function mockLocks(isHeld: (file: string) => boolean) {
  return {
    lockHeld: async (file: string) => isHeld(file),
    withLocks: async (locks: string[], fn: () => boolean | Promise<boolean>) => {
      if (locks.some(isHeld)) return false;
      return Boolean(await fn());
    },
  };
}

test('hasCacheDirTag and findCargoBuildDirs detect Cargo caches only', () => {
  const wt = tmpDir('tb-cache-find-');
  makeCargoDir(path.join(wt, 'desktop', 'target'));
  fs.mkdirSync(path.join(wt, 'desktop', 'src'), { recursive: true });
  fs.mkdirSync(path.join(wt, 'node_modules', 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(wt, 'node_modules', 'pkg', 'CACHEDIR.TAG'), TAG);
  assert.equal(hasCacheDirTag(path.join(wt, 'desktop', 'target')), true);
  assert.equal(hasCacheDirTag(path.join(wt, 'desktop', 'src')), false);
  assert.deepEqual(findCargoBuildDirs(wt), ['desktop/target']);
});

test('does nothing when disabled', async () => {
  const home = tmpDir('tb-cache-off-');
  const cacheRoot = path.join(home, 'caches');
  makeCargoDir(path.join(cacheRoot, 'check-desktop-target'), OLD);
  const off = new BuildCacheCleaner({
    home,
    log: nullLogger,
    enabled: false,
    records: () => [],
    cacheRoot,
    sharedBuildsRoot: path.join(home, 'shared'),
    now: () => NOW,
    freeBytes: () => 1024,
    lockHeld: async () => false,
  });
  assert.deepEqual(await off.sweep('hourly'), []);
  assert.deepEqual(await off.ifLow('before a build'), []);
  assert.ok(fs.existsSync(path.join(cacheRoot, 'check-desktop-target')));
});

test('worktrees: cleans spare, archived, and idle open worktrees while protecting active, kept, locked, borrowed and busy ones', async () => {
  const { base, main, addSlot, runGit } = makeGitRepoWithSlots();
  const home = path.join(base, 'home');
  fs.mkdirSync(home, { recursive: true });

  const spare = addSlot('slot-spare');
  runGit(main, 'worktree', 'lock', '--reason', SPARE, spare.wt);
  makeCargoDir(path.join(spare.wt, 'desktop', 'target'), QUIET);
  // Kept folder (e.g. app/.build) must be preserved even if tagged.
  makeCargoDir(path.join(spare.wt, 'app', '.build'), QUIET);
  // Untracked/tracked non-ignored folder must never be deleted.
  makeCargoDir(path.join(spare.wt, 'not-ignored'), QUIET);

  const archived = addSlot('slot-archived', 'thread/11111111');
  makeCargoDir(path.join(archived.wt, 'desktop', 'target'), QUIET);

  const openIdle = addSlot('slot-open-idle', 'thread/22222222');
  makeCargoDir(path.join(openIdle.wt, 'desktop', 'target'), QUIET);

  const openRecent = addSlot('slot-open-recent', 'thread/33333333');
  makeCargoDir(path.join(openRecent.wt, 'desktop', 'target'), QUIET);

  const openRunning = addSlot('slot-open-running', 'thread/44444444');
  makeCargoDir(path.join(openRunning.wt, 'desktop', 'target'), QUIET);

  const busyCwd = addSlot('slot-busy-cwd', 'thread/55555555');
  makeCargoDir(path.join(busyCwd.wt, 'desktop', 'target'), QUIET);

  const lockedCargo = addSlot('slot-locked', 'thread/66666666');
  makeCargoDir(path.join(lockedCargo.wt, 'desktop', 'target'), QUIET);
  const cargoLock = path.join(lockedCargo.wt, 'desktop', 'target', 'debug', '.cargo-lock');
  fs.writeFileSync(cargoLock, '');
  setMtimeRecursive(path.join(lockedCargo.wt, 'desktop', 'target'), QUIET);

  const landing = addSlot('slot-landing', 'thread/77777777');
  makeCargoDir(path.join(landing.wt, 'desktop', 'target'), QUIET);
  fs.writeFileSync(path.join(landing.admin, LANDING_MARKER), '{}');

  const borrowed = addSlot('slot-borrow', 'thread/borrow-slot-9-20261126');
  makeCargoDir(path.join(borrowed.wt, 'desktop', 'target'), QUIET);

  // Main checkout target must never be touched.
  makeCargoDir(path.join(main, 'desktop', 'target'), QUIET);

  const makeRec = (id: string, slotPath: string, branch: string, extra: Partial<ThreadSummaryLike> = {}): ThreadSummaryLike => ({
    id,
    status: 'idle',
    lastActivityAt: new Date(NOW - OPEN_WORKTREE_IDLE_MS - 3_600_000).toISOString(),
    worktree: { repo: main, mainCheckout: main, path: slotPath, branch, base: 'HEAD', keep: ['app/.build'] },
    ...extra,
  });

  const records: ThreadSummaryLike[] = [
    makeRec('11111111-aaaa', archived.wt, 'thread/11111111', { archivedAt: new Date(NOW - 3_600_000).toISOString() }),
    makeRec('22222222-aaaa', openIdle.wt, 'thread/22222222'),
    makeRec('33333333-aaaa', openRecent.wt, 'thread/33333333', { lastActivityAt: new Date(NOW - 3 * 3_600_000).toISOString() }),
    makeRec('44444444-aaaa', openRunning.wt, 'thread/44444444', { status: 'running' }),
    makeRec('55555555-aaaa', busyCwd.wt, 'thread/55555555'),
    makeRec('66666666-aaaa', lockedCargo.wt, 'thread/66666666'),
    makeRec('77777777-aaaa', landing.wt, 'thread/77777777'),
  ];

  // If cwds cannot be enumerated, no worktree target is touched.
  const noCwds = new BuildCacheCleaner({
    home,
    log: nullLogger,
    enabled: true,
    records: () => records,
    cacheRoot: path.join(base, 'empty-caches'),
    sharedBuildsRoot: path.join(base, 'empty-shared'),
    now: () => NOW,
    freeBytes: () => 50 * 1024 ** 3,
    cwds: async () => undefined,
    lockHeld: async () => false,
  });
  assert.deepEqual(await noCwds.sweep('hourly'), []);
  assert.ok(fs.existsSync(path.join(spare.wt, 'desktop', 'target')));

  const cleaner = new BuildCacheCleaner({
    home,
    log: nullLogger,
    enabled: true,
    records: () => records,
    cacheRoot: path.join(base, 'empty-caches'),
    sharedBuildsRoot: path.join(base, 'empty-shared'),
    now: () => NOW,
    freeBytes: () => 50 * 1024 ** 3,
    cwds: async () => [path.join(busyCwd.wt, 'desktop')],
    ...mockLocks((file) => file === cargoLock),
  });

  const cleared = await cleaner.sweep('hourly');
  const paths = new Set(cleared.map((c) => path.basename(path.dirname(path.dirname(path.dirname(c.path))))));
  assert.deepEqual(paths, new Set(['slot-spare', 'slot-archived', 'slot-open-idle']));

  assert.equal(fs.existsSync(path.join(spare.wt, 'desktop', 'target', 'debug', 'deps')), false);
  assert.equal(fs.existsSync(path.join(spare.wt, 'desktop', 'target', 'debug', '.cargo-lock')), true, 'lock file stays in place');
  assert.equal(fs.existsSync(path.join(spare.wt, 'app', '.build', 'debug', 'deps')), true, 'keep folder stays');
  assert.equal(fs.existsSync(path.join(spare.wt, 'not-ignored', 'debug', 'deps')), true, 'non-ignored folder stays');
  assert.equal(fs.existsSync(path.join(archived.wt, 'desktop', 'target', 'debug', 'deps')), false);
  assert.equal(fs.existsSync(path.join(openIdle.wt, 'desktop', 'target', 'debug', 'deps')), false);
  assert.equal(fs.existsSync(path.join(openRecent.wt, 'desktop', 'target', 'debug', 'deps')), true);
  assert.equal(fs.existsSync(path.join(openRunning.wt, 'desktop', 'target', 'debug', 'deps')), true);
  assert.equal(fs.existsSync(path.join(busyCwd.wt, 'desktop', 'target', 'debug', 'deps')), true);
  assert.equal(fs.existsSync(path.join(lockedCargo.wt, 'desktop', 'target', 'debug', 'deps')), true);
  assert.equal(fs.existsSync(path.join(landing.wt, 'desktop', 'target', 'debug', 'deps')), true);
  assert.equal(fs.existsSync(path.join(borrowed.wt, 'desktop', 'target', 'debug', 'deps')), true);
  assert.equal(fs.existsSync(path.join(main, 'desktop', 'target', 'debug', 'deps')), true);

  // A follow-up sweep is a no-op once only .cargo-lock remains in cleaned profiles.
  assert.deepEqual(await cleaner.sweep('hourly'), []);

  // Under low disk, an open thread idle > 2h is also cleared.
  const lowCleaner = new BuildCacheCleaner({
    home,
    log: nullLogger,
    enabled: true,
    records: () => records,
    cacheRoot: path.join(base, 'empty-caches'),
    sharedBuildsRoot: path.join(base, 'empty-shared'),
    now: () => NOW,
    freeBytes: () => LOW_DISK_FREE_BYTES - 1,
    cwds: async () => [path.join(busyCwd.wt, 'desktop')],
    ...mockLocks((file) => file === cargoLock),
  });
  const lowCleared = await lowCleaner.ifLow('low disk');
  assert.equal(lowCleared.length, 1);
  assert.equal(fs.existsSync(path.join(openRecent.wt, 'desktop', 'target', 'debug', 'deps')), false);
  assert.ok(3 * 3_600_000 >= OPEN_WORKTREE_LOW_IDLE_MS);
});

test('shared caches: cleans stale update-desktop, update/build, ios-builds, check-desktop-target and local-builds while honoring locks and appstore', async () => {
  const base = tmpDir('tb-cache-shared-');
  const home = path.join(base, 'home');
  const cacheRoot = path.join(base, 'caches');
  const sharedBuildsRoot = path.join(base, 'local-builds');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(cacheRoot, { recursive: true });
  fs.mkdirSync(sharedBuildsRoot, { recursive: true });

  // update-desktop with a dead-PID stale lock
  const udTarget = path.join(cacheRoot, 'update-desktop', 'target');
  makeCargoDir(udTarget, OLD);
  fs.mkdirSync(path.join(cacheRoot, 'update-desktop', 'lock'), { recursive: true });
  fs.writeFileSync(path.join(cacheRoot, 'update-desktop', 'lock', 'pid'), '999999\n');

  // Swift update/build (old)
  const swiftBuild = path.join(cacheRoot, 'update', 'build');
  fs.mkdirSync(swiftBuild, { recursive: true });
  fs.writeFileSync(path.join(swiftBuild, 'a'), '1');
  setMtimeRecursive(swiftBuild, OLD);

  // ios-builds: old dd-device should go, appstore must stay, fresh dd-sim must stay
  const iosDd = path.join(cacheRoot, 'ios-builds', 'dd-device');
  const iosAppstore = path.join(cacheRoot, 'ios-builds', 'appstore');
  const iosFresh = path.join(cacheRoot, 'ios-builds', 'dd-sim');
  for (const [d, m] of [[iosDd, OLD], [iosAppstore, OLD], [iosFresh, FRESH]] as const) {
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'x'), '1');
    setMtimeRecursive(d, m);
  }

  // check-desktop-target
  const checkTarget = path.join(cacheRoot, 'check-desktop-target');
  makeCargoDir(checkTarget, OLD);

  // local-builds: shared-1 (old, free) should go; shared-2 (old, locked) stays; other stays
  const s1 = path.join(sharedBuildsRoot, 'shared-1');
  const s2 = path.join(sharedBuildsRoot, 'shared-2');
  const other = path.join(sharedBuildsRoot, 'notes');
  for (const d of [s1, s2, other]) {
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'x'), '1');
    setMtimeRecursive(d, OLD);
  }
  fs.writeFileSync(`${s1}.lock`, '');
  fs.writeFileSync(`${s2}.lock`, '');

  const cleaner = new BuildCacheCleaner({
    home,
    log: nullLogger,
    enabled: true,
    records: () => [],
    cacheRoot,
    sharedBuildsRoot,
    now: () => NOW,
    freeBytes: () => 50 * 1024 ** 3,
    ...mockLocks((file) => file === `${s2}.lock`),
  });

  const cleared = await cleaner.sweep('hourly');
  assert.equal(fs.existsSync(path.join(udTarget, 'debug', 'deps')), false);
  assert.equal(fs.existsSync(path.join(udTarget, 'debug', '.cargo-lock')), true);
  assert.equal(fs.existsSync(path.join(cacheRoot, 'update-desktop', 'lock')), false);
  assert.equal(fs.existsSync(swiftBuild), false);
  assert.equal(fs.existsSync(iosDd), false);
  assert.equal(fs.existsSync(iosAppstore), true, 'appstore builds are never deleted');
  assert.equal(fs.existsSync(iosFresh), true, 'fresh ios build stays');
  assert.equal(fs.existsSync(path.join(checkTarget, 'debug', 'deps')), false);
  assert.equal(fs.existsSync(path.join(checkTarget, 'debug', '.cargo-lock')), true);
  assert.equal(fs.existsSync(s1), false);
  assert.equal(fs.existsSync(s2), true, 'locked shared-2 stays');
  assert.equal(fs.existsSync(other), true, 'non-shared folder stays');
  assert.equal(cleared.length, 5);
});

test('update-desktop skips when lock is held by a live PID, and low-disk stops once enough space is free', async () => {
  const base = tmpDir('tb-cache-live-');
  const home = path.join(base, 'home');
  const cacheRoot = path.join(base, 'caches');
  const sharedBuildsRoot = path.join(base, 'local-builds');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(cacheRoot, { recursive: true });
  fs.mkdirSync(sharedBuildsRoot, { recursive: true });

  // Live PID holds update-desktop/lock
  const udTarget = path.join(cacheRoot, 'update-desktop', 'target');
  makeCargoDir(udTarget, OLD);
  fs.mkdirSync(path.join(cacheRoot, 'update-desktop', 'lock'), { recursive: true });
  fs.writeFileSync(path.join(cacheRoot, 'update-desktop', 'lock', 'pid'), `${process.pid}\n`);

  // ios-builds clears first and simulates freeing enough disk to stop before local-builds.
  const iosDd = path.join(cacheRoot, 'ios-builds', 'dd-device');
  fs.mkdirSync(iosDd, { recursive: true });
  fs.writeFileSync(path.join(iosDd, 'x'), '1');
  setMtimeRecursive(iosDd, QUIET);

  const s1 = path.join(sharedBuildsRoot, 'shared-1');
  fs.mkdirSync(s1, { recursive: true });
  fs.writeFileSync(path.join(s1, 'x'), '1');
  setMtimeRecursive(s1, QUIET);

  const cleaner = new BuildCacheCleaner({
    home,
    log: nullLogger,
    enabled: true,
    records: () => [],
    cacheRoot,
    sharedBuildsRoot,
    now: () => NOW,
    freeBytes: () => (fs.existsSync(iosDd) ? LOW_DISK_FREE_BYTES - 1 : TARGET_DISK_FREE_BYTES),
    ...mockLocks(() => false),
  });

  const cleared = await cleaner.ifLow('low disk');
  assert.equal(cleared.length, 1);
  assert.equal(fs.existsSync(path.join(udTarget, 'debug', 'deps')), true, 'live lock protects update-desktop/target');
  assert.equal(fs.existsSync(iosDd), false);
  assert.equal(fs.existsSync(s1), true, 'stopped once free disk reached target');
});

test('Cargo cleanup runs per profile, keeps .cargo-lock inode in place, and leaves newly started profiles untouched', async () => {
  const base = tmpDir('tb-cache-cargo-locks-');
  const home = path.join(base, 'home');
  const cacheRoot = path.join(base, 'caches');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(cacheRoot, { recursive: true });

  const checkTarget = path.join(cacheRoot, 'check-desktop-target');
  makeCargoDir(checkTarget, OLD);
  const debugDir = path.join(checkTarget, 'debug');
  const debugLock = path.join(debugDir, '.cargo-lock');
  const tripleDir = path.join(checkTarget, 'aarch64-apple-darwin', 'release');
  fs.mkdirSync(path.join(tripleDir, 'deps'), { recursive: true });
  const tripleLock = path.join(tripleDir, '.cargo-lock');
  fs.writeFileSync(tripleLock, '');
  fs.writeFileSync(path.join(tripleDir, 'deps', 'b.rlib'), 'y');
  setMtimeRecursive(checkTarget, OLD);

  const found = new Set(findCargoProfileDirs(checkTarget));
  assert.deepEqual(found, new Set([debugDir, tripleDir]));

  // Holding debug/.cargo-lock protects debug/ while allowing unlocked triple release/ to clean
  // (and preserving triple release/.cargo-lock at its exact inode).
  const tripleInodeBefore = fs.statSync(tripleLock).ino;
  const cleanerDebugLocked = new BuildCacheCleaner({
    home,
    log: nullLogger,
    enabled: true,
    records: () => [],
    cacheRoot,
    sharedBuildsRoot: path.join(base, 'empty-shared'),
    now: () => NOW,
    freeBytes: () => LOW_DISK_FREE_BYTES - 1,
    ...mockLocks((file) => file === debugLock),
  });
  const clearedTriple = await cleanerDebugLocked.ifLow('low disk');
  assert.equal(clearedTriple.length, 1);
  assert.equal(fs.existsSync(path.join(debugDir, 'deps', 'a.rlib')), true, 'locked debug profile stays');
  assert.equal(fs.existsSync(path.join(tripleDir, 'deps')), false, 'unlocked triple profile artifacts removed');
  assert.equal(fs.existsSync(tripleLock), true, 'triple .cargo-lock stays in place');
  assert.equal(fs.statSync(tripleLock).ino, tripleInodeBefore, 'triple .cargo-lock keeps same inode');

  // If Cargo starts a brand-new release profile while debug/.cargo-lock is held,
  // cleaning debug/ never touches the new release/ profile and keeps debug/.cargo-lock inode intact.
  const debugInodeBefore = fs.statSync(debugLock).ino;
  const newReleaseDir = path.join(checkTarget, 'release');
  const newReleaseArtifact = path.join(newReleaseDir, 'deps', 'new.rlib');
  const cleanerConcurrentProfile = new BuildCacheCleaner({
    home,
    log: nullLogger,
    enabled: true,
    records: () => [],
    cacheRoot,
    sharedBuildsRoot: path.join(base, 'empty-shared'),
    now: () => NOW,
    freeBytes: () => LOW_DISK_FREE_BYTES - 1,
    withLocks: async (_locks, fn) => {
      // Simulate Cargo starting `cargo build --release` while cleanup holds debug/.cargo-lock.
      fs.mkdirSync(path.join(newReleaseDir, 'deps'), { recursive: true });
      fs.writeFileSync(path.join(newReleaseDir, '.cargo-lock'), '');
      fs.writeFileSync(newReleaseArtifact, 'fresh-release-build');
      return Boolean(await fn());
    },
  });
  const clearedDebug = await cleanerConcurrentProfile.ifLow('low disk');
  assert.equal(clearedDebug.length, 1);
  assert.equal(fs.existsSync(path.join(debugDir, 'deps')), false, 'debug artifacts cleaned');
  assert.equal(fs.existsSync(debugLock), true, 'debug .cargo-lock stays in place');
  assert.equal(fs.statSync(debugLock).ino, debugInodeBefore, 'debug .cargo-lock keeps same inode');
  assert.equal(fs.existsSync(newReleaseArtifact), true, 'concurrent new release profile is untouched');
});

test('ios-builds rechecks freshness inside build.lock and stops mid-pass once free disk hits target', async () => {
  const base = tmpDir('tb-cache-ios-lock-');
  const home = path.join(base, 'home');
  const cacheRoot = path.join(base, 'caches');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(cacheRoot, { recursive: true });

  const dd1 = path.join(cacheRoot, 'ios-builds', 'dd-1');
  const dd2 = path.join(cacheRoot, 'ios-builds', 'dd-2');
  const dd3 = path.join(cacheRoot, 'ios-builds', 'dd-3');
  for (const d of [dd1, dd2, dd3]) {
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'x'), '1');
    setMtimeRecursive(d, QUIET);
  }

  // Case A: build.lock is unlocked at initial probe, then acquired before rename (interleaving).
  const buildLock = path.join(cacheRoot, 'build.lock');
  let lockAcquired = false;
  const interleaved = new BuildCacheCleaner({
    home,
    log: nullLogger,
    enabled: true,
    records: () => [],
    cacheRoot,
    sharedBuildsRoot: path.join(base, 'empty-shared'),
    now: () => NOW,
    freeBytes: () => LOW_DISK_FREE_BYTES - 1,
    lockHeld: async (file) => {
      if (file !== buildLock) return false;
      const held = lockAcquired;
      // Simulate install-phone.sh acquiring build.lock right after the initial probe.
      lockAcquired = true;
      return held;
    },
    withLocks: async (locks, fn) => {
      if (locks.includes(buildLock) && lockAcquired) return false;
      return Boolean(await fn());
    },
  });
  assert.deepEqual(await interleaved.ifLow('low disk'), []);
  assert.equal(fs.existsSync(dd1), true, 'dd-1 protected when build.lock acquired before rename');
  assert.equal(fs.existsSync(dd2), true);
  assert.equal(fs.existsSync(dd3), true);

  // Case B: install-phone.sh finishes a build into dd-1 and releases build.lock before we acquire it.
  // Rechecking mtime inside build.lock preserves the fresh build products.
  let builtBeforeLock = false;
  const rebuiltBeforeLock = new BuildCacheCleaner({
    home,
    log: nullLogger,
    enabled: true,
    records: () => [],
    cacheRoot,
    sharedBuildsRoot: path.join(base, 'empty-shared'),
    now: () => NOW,
    freeBytes: () => LOW_DISK_FREE_BYTES - 1,
    lockHeld: async () => false,
    withLocks: async (_locks, fn) => {
      if (!builtBeforeLock) {
        builtBeforeLock = true;
        setMtimeRecursive(dd1, NOW);
      }
      return Boolean(await fn());
    },
  });
  const afterRebuild = await rebuiltBeforeLock.ifLow('low disk');
  assert.equal(fs.existsSync(dd1), true, 'freshly rebuilt dd-1 is preserved by inside-lock recheck');
  assert.equal(afterRebuild.length, 2, 'only the two still-stale caches were cleared');

  // Re-create dd2 and dd3 for Case C.
  setMtimeRecursive(dd1, QUIET);
  for (const d of [dd2, dd3]) {
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'x'), '1');
    setMtimeRecursive(d, QUIET);
  }

  // Case C: deleting one iOS cache reaches TARGET_DISK_FREE_BYTES; remaining two stay intact.
  const stopMidPass = new BuildCacheCleaner({
    home,
    log: nullLogger,
    enabled: true,
    records: () => [],
    cacheRoot,
    sharedBuildsRoot: path.join(base, 'empty-shared'),
    now: () => NOW,
    freeBytes: () => {
      const remaining = [dd1, dd2, dd3].filter((d) => fs.existsSync(d)).length;
      return remaining === 3 ? LOW_DISK_FREE_BYTES - 1 : TARGET_DISK_FREE_BYTES;
    },
    ...mockLocks(() => false),
  });
  const cleared = await stopMidPass.ifLow('low disk');
  assert.equal(cleared.length, 1, 'stops deleting within ios-builds once target free space is reached');
  const surviving = [dd1, dd2, dd3].filter((d) => fs.existsSync(d));
  assert.equal(surviving.length, 2, 'two of three iOS caches stay intact');
});

test('update-desktop and swift update stop after leftover removal reaches free-space target', async () => {
  const base = tmpDir('tb-cache-update-leftover-');
  const home = path.join(base, 'home');
  const cacheRoot = path.join(base, 'caches');
  fs.mkdirSync(home, { recursive: true });

  // update-desktop has an interrupted clearing leftover and an eligible target.
  const udDir = path.join(cacheRoot, 'update-desktop');
  const udLeftover = path.join(udDir, '.threadbear-clearing-target-old');
  const udTarget = path.join(udDir, 'target');
  fs.mkdirSync(udLeftover, { recursive: true });
  setMtimeRecursive(udLeftover, OLD);
  makeCargoDir(udTarget, OLD);

  // update (Swift) also has a leftover and an eligible build dir.
  const swDir = path.join(cacheRoot, 'update');
  const swLeftover = path.join(swDir, '.threadbear-clearing-build-old');
  const swBuild = path.join(swDir, 'build');
  fs.mkdirSync(swLeftover, { recursive: true });
  setMtimeRecursive(swLeftover, OLD);
  fs.mkdirSync(swBuild, { recursive: true });
  fs.writeFileSync(path.join(swBuild, 'a'), '1');
  setMtimeRecursive(swBuild, OLD);

  // Removing udLeftover raises free space to TARGET_DISK_FREE_BYTES; udTarget must stay.
  const cleanerDesktop = new BuildCacheCleaner({
    home,
    log: nullLogger,
    enabled: true,
    records: () => [],
    cacheRoot,
    sharedBuildsRoot: path.join(base, 'empty-shared'),
    now: () => NOW,
    freeBytes: () => (fs.existsSync(udLeftover) ? LOW_DISK_FREE_BYTES - 1 : TARGET_DISK_FREE_BYTES),
    ...mockLocks(() => false),
  });
  assert.deepEqual(await cleanerDesktop.ifLow('low disk'), []);
  assert.equal(fs.existsSync(udLeftover), false, 'leftover was removed');
  assert.equal(fs.existsSync(path.join(udTarget, 'debug', 'deps')), true, 'update-desktop/target preserved once leftover freed target space');
  assert.equal(fs.existsSync(swBuild), true);

  // Same for Swift update: removing swLeftover reaches target so swBuild stays.
  const cleanerSwift = new BuildCacheCleaner({
    home,
    log: nullLogger,
    enabled: true,
    records: () => [],
    cacheRoot,
    sharedBuildsRoot: path.join(base, 'empty-shared'),
    now: () => NOW,
    freeBytes: () => (fs.existsSync(swLeftover) ? LOW_DISK_FREE_BYTES - 1 : TARGET_DISK_FREE_BYTES),
    ...mockLocks(() => false),
  });
  // Keep udTarget fresh so only update/ is eligible for this check.
  setMtimeRecursive(udTarget, NOW);
  assert.deepEqual(await cleanerSwift.ifLow('low disk'), []);
  assert.equal(fs.existsSync(swLeftover), false, 'swift leftover was removed');
  assert.equal(fs.existsSync(swBuild), true, 'update/build preserved once leftover freed target space');
});

test('withFileLocks holds multiple OS locks simultaneously and rejects when any lock is held', async (t) => {
  if (process.platform !== 'darwin' && process.platform !== 'linux') {
    t.skip('OS flock/lockf test only runs on darwin/linux');
    return;
  }
  const base = tmpDir('tb-cache-real-lock-');
  const lock1 = path.join(base, 'debug.lock');
  const lock2 = path.join(base, 'release.lock');
  fs.writeFileSync(lock1, '');
  fs.writeFileSync(lock2, '');

  const holdCmd = (lockFile: string): [string, string[]] =>
    process.platform === 'darwin'
      ? ['/usr/bin/lockf', ['-k', lockFile, '/bin/sh', '-c', 'echo ready; read _']]
      : ['flock', [lockFile, '/bin/sh', '-c', 'echo ready; read _']];
  const probeLocked = (lockFile: string) =>
    process.platform === 'darwin'
      ? spawnSync('/usr/bin/lockf', ['-k', '-s', '-t', '0', lockFile, 'true']).status !== 0
      : spawnSync('flock', ['-n', lockFile, 'true']).status !== 0;

  // Holding the second lock blocks acquiring [lock1, lock2].
  const [bin, args] = holdCmd(lock2);
  const holder = spawn(bin, args, { stdio: ['pipe', 'pipe', 'ignore'] });
  try {
    await new Promise<void>((resolve, reject) => {
      holder.stdout.once('data', () => resolve());
      holder.once('error', reject);
      holder.once('exit', (code) => reject(new Error(`lock holder exited early: ${code}`)));
    });
    let ran = false;
    assert.equal(await withFileLocks([lock1, lock2], () => {
      ran = true;
      return true;
    }), false);
    assert.equal(ran, false, 'callback never runs when any lock is held');
  } finally {
    holder.stdin.end();
    await new Promise<void>((resolve) => holder.once('exit', () => resolve()));
  }

  // Once released, both locks are held simultaneously while fn runs and released after.
  let bothHeldInside = false;
  assert.equal(await withFileLocks([lock1, lock2], () => {
    bothHeldInside = probeLocked(lock1) && probeLocked(lock2);
    return true;
  }), true);
  assert.equal(bothHeldInside, true, 'both locks held concurrently inside callback');
  assert.equal(probeLocked(lock1), false, 'lock1 released');
  assert.equal(probeLocked(lock2), false, 'lock2 released');

  // End-to-end with real OS locks: cleans artifacts in place while keeping .cargo-lock at the same inode,
  // and handles a profile directory whose .cargo-lock does not exist yet.
  const home = path.join(base, 'home');
  const cacheRoot = path.join(base, 'caches');
  fs.mkdirSync(home, { recursive: true });
  const checkTarget = path.join(cacheRoot, 'check-desktop-target');
  makeCargoDir(checkTarget, OLD);
  const debugLock = path.join(checkTarget, 'debug', '.cargo-lock');
  const debugInode = fs.statSync(debugLock).ino;
  const noLockProfile = path.join(checkTarget, 'release');
  fs.mkdirSync(path.join(noLockProfile, 'deps'), { recursive: true });
  fs.writeFileSync(path.join(noLockProfile, 'deps', 'r.rlib'), 'r');
  setMtimeRecursive(noLockProfile, OLD);

  const realCleaner = new BuildCacheCleaner({
    home,
    log: nullLogger,
    enabled: true,
    records: () => [],
    cacheRoot,
    sharedBuildsRoot: path.join(base, 'empty-shared'),
    now: () => NOW,
    freeBytes: () => LOW_DISK_FREE_BYTES - 1,
  });
  const realCleared = await realCleaner.ifLow('low disk');
  assert.equal(realCleared.length, 2);
  assert.equal(fs.existsSync(path.join(checkTarget, 'debug', 'deps')), false);
  assert.equal(fs.statSync(debugLock).ino, debugInode, 'existing .cargo-lock inode preserved under real OS lock');
  assert.equal(fs.existsSync(path.join(noLockProfile, 'deps')), false, 'profile without prior .cargo-lock also cleaned');
  assert.equal(fs.existsSync(path.join(noLockProfile, '.cargo-lock')), true);
});
