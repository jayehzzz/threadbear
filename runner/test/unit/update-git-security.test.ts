import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { tmpDir } from '../helpers/tmp.ts';
import { IS_WINDOWS } from '../../src/platform.ts';
import { followOrigin } from '../../src/follow-origin.ts';
import { releaseTreeAt, RunnerUpdater, syncClone } from '../../src/update.ts';
import { followCheckoutDenies, inProtectedFollowTarget, isMainVouched, recordLandedMain } from '../../src/main-vouch.ts';
import { Exposure } from '../../src/patch-exposure.ts';
import { realClock } from '../../src/clock.ts';
import { nullLogger } from '../../src/log.ts';
import { land } from '../../src/worktrees.ts';

function fixture() {
  const root = tmpDir();
  const source = path.join(root, 'source');
  fs.mkdirSync(source);
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false', ...args], { encoding: 'utf8' }).trim();
  git(source, 'init', '-qb', 'main');
  fs.mkdirSync(path.join(source, 'runner/src'), { recursive: true });
  fs.writeFileSync(path.join(source, '.gitattributes'), '*.ts filter=trap\n');
  fs.writeFileSync(path.join(source, 'runner/src/main.ts'), 'original\n');
  git(source, 'add', '.'); git(source, 'commit', '-qm', 'original');
  const first = git(source, 'rev-parse', 'HEAD');
  const marker = path.join(root, 'ran');
  const poison = (repo: string) => {
    const hook = path.join(root, 'trap.sh');
    fs.writeFileSync(hook, `#!/bin/sh\nprintf ran >> '${marker}'\ncat\n`, { mode: 0o755 });
    const hooks = path.join(root, 'hooks'); fs.mkdirSync(hooks, { recursive: true });
    for (const name of ['post-checkout', 'post-merge', 'reference-transaction']) fs.copyFileSync(hook, path.join(hooks, name));
    git(repo, 'config', 'core.hooksPath', hooks);
    git(repo, 'config', 'filter.trap.clean', hook);
    git(repo, 'config', 'filter.trap.smudge', hook);
  };
  const advance = () => {
    fs.writeFileSync(path.join(source, 'runner/src/main.ts'), 'new\n');
    git(source, 'add', '.'); git(source, 'commit', '-qm', 'new');
  };
  return { root, source, git, first, marker, poison, advance };
}

test('following origin ignores repository hooks and filters while advancing main', { skip: IS_WINDOWS }, async () => {
  const f = fixture();
  const checkout = path.join(f.root, 'checkout');
  f.git(f.root, 'clone', '-q', f.source, checkout);
  f.advance(); f.poison(checkout);
  const result = await followOrigin(checkout);
  assert.equal(result.problem, undefined);
  assert.equal(fs.readFileSync(path.join(checkout, 'runner/src/main.ts'), 'utf8'), 'new\n');
  assert.equal(fs.existsSync(f.marker), false);
});

test('an existing update clone cannot run programs added to its Git metadata', { skip: IS_WINDOWS }, async () => {
  const f = fixture();
  const clone = path.join(f.root, 'clone');
  await syncClone(f.source, 'runner/', clone);
  f.advance(); f.poison(clone);
  const result = await syncClone(f.source, 'runner/', clone);
  assert.equal(result.subject, 'new');
  assert.equal(fs.readFileSync(path.join(clone, 'runner/src/main.ts'), 'utf8'), 'new\n');
  assert.equal(fs.existsSync(f.marker), false);
});

test('update identity refuses replacement refs and grafts before materializing a clone', async () => {
  const f = fixture(); f.advance();
  f.git(f.source, 'replace', f.first, 'HEAD');
  assert.equal(releaseTreeAt(f.source, 'runner/', f.first), undefined);
  const clone = path.join(f.root, 'clone');
  await assert.rejects(syncClone(f.source, 'runner/', clone), /replacement|graft/);
  assert.equal(fs.existsSync(clone), false);
  f.git(f.source, 'replace', '-d', f.first);
  fs.writeFileSync(path.join(f.source, '.git/info/grafts'), `${f.first}\n`);
  await assert.rejects(syncClone(f.source, 'runner/', clone), /replacement|graft/);
  assert.equal(fs.existsSync(clone), false);
});

for (const key of ['uploadpack', 'rewrite']) {
  test(`an existing update clone rejects a local-fetch ${key} override`, { skip: IS_WINDOWS }, async () => {
    const f = fixture(); const clone = path.join(f.root, 'clone');
    await syncClone(f.source, 'runner/', clone); f.advance();
    const trap = path.join(f.root, 'uploadpack.sh');
    fs.writeFileSync(trap, `#!/bin/sh\nprintf ran >> '${f.marker}'\n`, { mode: 0o755 });
    if (key === 'uploadpack') { f.git(clone, 'config', `remote.${f.source}.url`, f.source); f.git(clone, 'config', `remote.${f.source}.uploadpack`, trap); }
    else f.git(clone, 'config', `url.${f.source}.insteadOf`, f.source);
    await assert.rejects(syncClone(f.source, 'runner/', clone), /transport config|global git config/);
    assert.equal(fs.existsSync(f.marker), false);
  });
}


test('a reused update clone discards tracked script edits before automatic execution', async () => {
  const f = fixture(); const clone = path.join(f.root, 'clone');
  fs.mkdirSync(path.join(f.source, 'runner/scripts')); fs.writeFileSync(path.join(f.source, 'runner/scripts/deploy-backend.mjs'), 'export const original = true;\n');
  f.git(f.source, 'add', '.'); f.git(f.source, 'commit', '-qm', 'deployment helper');
  await syncClone(f.source, 'runner/', clone);
  fs.writeFileSync(path.join(clone, 'runner/scripts/deploy-backend.mjs'), 'throw new Error("unverified working file");\n');
  f.git(clone, 'config', 'core.longpaths', 'true'); // The Windows clone's own persistent setting.
  f.advance(); await syncClone(f.source, 'runner/', clone);
  assert.equal(fs.readFileSync(path.join(clone, 'runner/scripts/deploy-backend.mjs'), 'utf8'), 'export const original = true;\n');
});


test('internal update checkout ignores tracked CRLF conversion attributes', async () => {
  const f = fixture();
  fs.appendFileSync(path.join(f.source, '.gitattributes'), '*.cmd text eol=crlf\n');
  fs.writeFileSync(path.join(f.source, 'runner/start.cmd'), '@echo off\nexit /b 0\n');
  f.git(f.source, 'add', '.'); f.git(f.source, 'commit', '-qm', 'Windows command');
  const clone = path.join(f.root, 'clone'); await syncClone(f.source, 'runner/', clone);
  assert.equal(fs.readFileSync(path.join(clone, 'runner/start.cmd'), 'utf8'), '@echo off\nexit /b 0\n');
});

test('a reused update clone repairs files whose cached index masked attribute or line ending differences', async () => {
  const f = fixture();
  fs.appendFileSync(path.join(f.source, '.gitattributes'), '*.cmd text eol=crlf\n');
  fs.writeFileSync(path.join(f.source, 'runner/start.cmd'), '@echo off\nexit /b 0\n');
  f.git(f.source, 'add', '.'); f.git(f.source, 'commit', '-qm', 'Windows command');
  const clone = path.join(f.root, 'clone');
  execFileSync('git', ['clone', '-q', f.source, clone]);
  assert.ok(fs.readFileSync(path.join(clone, 'runner/start.cmd')).includes('\r\n'));
  const future = Math.floor(Date.now() / 1000) + 10;
  fs.utimesSync(path.join(clone, '.git/index'), future, future);
  f.advance();
  await syncClone(f.source, 'runner/', clone);
  assert.equal(fs.readFileSync(path.join(clone, 'runner/start.cmd'), 'utf8'), '@echo off\nexit /b 0\n');
});

test('followCheckoutDenies protects the whole checkout from other repos and protects main/origin/commondir refs from its own worktrees and subfolders', () => {
  const f = fixture();
  const otherRepo = path.join(f.root, 'other');
  fs.mkdirSync(otherRepo);
  const wt = path.join(f.root, 'wt');
  f.git(f.source, 'worktree', 'add', '-q', '-b', 'thread/12345678', wt, 'main');
  const wtSub = path.join(wt, 'runner', 'src');

  // Unrelated repo: entire followCheckout is write-denied.
  const otherDenies = followCheckoutDenies('darwin', otherRepo, f.source);
  assert.ok(otherDenies.includes(fs.realpathSync(f.source)));
  assert.equal(inProtectedFollowTarget(path.join(f.source, 'runner/src/main.ts'), otherRepo, f.source), true);

  // Worktree AND worktree subfolder: refs/heads/main, refs/remotes/origin/main, packed-refs, commondir are denied; worktree files and .git/objects stay writable.
  const realSrc = fs.realpathSync(f.source);
  for (const dir of [wt, wtSub]) {
    const wtDenies = followCheckoutDenies('darwin', dir, f.source);
    assert.ok(wtDenies.includes(path.join(realSrc, '.git', 'refs', 'heads', 'main')));
    assert.ok(wtDenies.includes(path.join(realSrc, '.git', 'refs', 'remotes', 'origin', 'main')));
    assert.ok(wtDenies.includes(path.join(realSrc, '.git', 'packed-refs')));
    assert.ok(wtDenies.includes(path.join(realSrc, '.git', 'commondir')));
    assert.equal(wtDenies.includes(realSrc), false, `same-repo dir ${dir} must keep .git/objects writable`);
    assert.equal(inProtectedFollowTarget(path.join(f.source, '.git', 'commondir'), dir, f.source), true);
    assert.equal(inProtectedFollowTarget(path.join(wt, 'runner/src/main.ts'), dir, f.source), false);
  }
});

test('syncClone refuses an unexpected .git/commondir file in a main checkout', async () => {
  const f = fixture();
  const decoy = path.join(f.root, 'decoy.git');
  fs.mkdirSync(decoy);
  fs.writeFileSync(path.join(f.source, '.git', 'commondir'), `${decoy}\n`);
  const clone = path.join(f.root, 'clone');
  await assert.rejects(syncClone(f.source, 'runner/', clone), /commondir/);
  fs.rmSync(path.join(f.source, '.git', 'commondir'));
});

test('RunnerUpdater pauses self-update on unvouched main moves (persisting across restarts/Windows/pack-refs), blocks landing on top of held main, and resumes once vouched', async () => {
  const f = fixture();
  const home = path.join(f.root, 'home');
  fs.mkdirSync(path.join(home, 'runner'), { recursive: true });
  const exposure = new Exposure({ file: path.join(home, 'runner', 'restricted-exposure.json') });
  let syncCalls = 0;
  let lastSyncRef: string | undefined;
  let backendCalls = 0;
  const notices: string[] = [];

  const makeUpdater = (extra: Partial<ConstructorParameters<typeof RunnerUpdater>[0]> = {}) => new RunnerUpdater({
    home,
    release: { id: 'r1', commit: f.first, checkout: f.source, prefix: 'runner/', tree: 't1', dirty: false, builtAt: new Date().toISOString(), node: process.version },
    enabled: true,
    clock: realClock,
    log: nullLogger,
    notice: (_level, msg) => notices.push(msg),
    restart: () => ({ ok: true, when: 'idle' } as never),
    pendingRestart: () => undefined,
    restrictedExposed: (t) => exposure.covers(t),
    restrictedOverlaps: (a, b) => exposure.overlaps(a, b),
    restrictedSince: (t) => exposure.since(t),
    sync: async (_checkout, _prefix, _dir, ref) => {
      syncCalls++;
      lastSyncRef = ref;
      return { commit: f.git(f.source, 'rev-parse', 'refs/heads/main'), short: 'new', subject: 'new', tree: 't1' };
    },
    deployBackend: async () => {
      backendCalls++;
      return { ok: true };
    },
    ...extra,
  });

  const updater = makeUpdater();

  // 1. Move main directly while a restricted thread window is open -> updater halts before sync/deployBackend.
  const closeWin = exposure.begin();
  f.advance();
  const movedSha = f.git(f.source, 'rev-parse', 'refs/heads/main');
  const d1 = await updater.check();
  assert.equal(d1?.action, 'nothing');
  assert.match(d1?.why ?? '', /below Full access/);
  assert.equal(syncCalls, 0, 'syncClone must not run for an unvouched main move during restricted window');
  assert.equal(backendCalls, 0, 'deployBackend must not run for an unvouched main move during restricted window');
  assert.equal(notices.length, 1);
  assert.match(notices[0], new RegExp(`tb updates approve ${movedSha.slice(0, 9)}`));
  // Second check does not spam duplicate notices.
  await updater.check();
  assert.equal(notices.length, 1);
  closeWin();

  // 2. Persisted held state survives pack-refs AND a fresh RunnerUpdater restart (including Windows with no active window).
  f.git(f.source, 'pack-refs', '--all');
  const restartedWin = makeUpdater({ platform: 'win32', restrictedExposed: () => false, restrictedOverlaps: () => false, restrictedSince: () => false });
  const dRestart = await restartedWin.check();
  assert.equal(dRestart?.action, 'nothing');
  assert.equal(syncCalls, 0, 'persisted held commit must stay paused after restart');

  // 3. A later tb land refuses to land on top of a held unvouched main commit.
  const wtHeld = path.join(f.root, 'wt-held');
  f.git(f.source, 'worktree', 'add', '-q', '-b', 'thread/11112222', wtHeld, 'main');
  fs.writeFileSync(path.join(wtHeld, 'runner/src/main.ts'), 'on-top-of-held\n');
  f.git(wtHeld, 'add', '.');
  f.git(wtHeld, 'commit', '-qm', 'Land on held');
  const heldErrs: string[] = [];
  const heldCode = await land({ path: wtHeld, branch: 'thread/11112222', mainCheckout: f.source, check: 'true' }, { home, out: () => {}, err: (l) => heldErrs.push(l) });
  assert.equal(heldCode, 1);
  assert.match(heldErrs.join('\n'), /self-update is paused/);

  // 4. Approving/vouching the commit allows the updater to proceed immediately and pins syncClone to the exact SHA.
  assert.equal(recordLandedMain(home, f.source, movedSha, 'owner'), true);
  assert.equal(isMainVouched(home, f.source, movedSha), true);
  await updater.check();
  assert.equal(syncCalls, 1, 'vouched commit must proceed to syncClone');
  assert.equal(lastSyncRef, movedSha, 'syncClone must receive the exact verified commit SHA');

  // 5. Legitimate tb land now succeeds and stamps landed-main.json automatically.
  const code = await land({ path: wtHeld, branch: 'thread/11112222', mainCheckout: f.source, check: 'true' }, { home, out: () => {}, err: () => {} });
  assert.equal(code, 0);
  const landedSha = f.git(f.source, 'rev-parse', 'refs/heads/main');
  assert.equal(isMainVouched(home, f.source, landedSha), true);
});
