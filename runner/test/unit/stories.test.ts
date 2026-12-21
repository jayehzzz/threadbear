import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildBundlePayload,
  buildCapturedShot,
  captureSourceSnapshot,
  computeFreshness,
  configuredBuildHosts,
  decodeRequestPath,
  filterStories,
  formatRelativeAge,
  injectBundleIntoViewer,
  loadCatalog,
  mergePlatformCaptures,
  parseThemes,
  pickIosHost,
  pickRemoteHost,
  readPngSize,
  resolveAndroidAppId,
  resolveIosBundleId,
  resolveStoriesDir,
  saveBaseline,
  shotKey,
  shotRelativePath,
  type StoryCatalog,
  validateCatalog,
} from '../../../scripts/stories/lib.ts';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

// Minimal valid 2x3 PNG (only signature + IHDR needed by readPngSize).
function makeFakePng(width: number, height: number, fillByte: number): Buffer {
  const buf = Buffer.alloc(32, fillByte);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

test('shared/stories/catalog.json is valid and references existing mock-runner fixtures', () => {
  const catalog = loadCatalog(REPO);
  assert.equal(catalog.version, 1);
  assert.ok(catalog.stories.length >= 10, 'expected at least 10 core UI stories');
  assert.deepEqual(
    catalog.platforms.map((p) => p.id),
    ['desktop', 'ios', 'android', 'web'],
  );
  // Every desktop story with an open step was checked against mock-runner/fixtures by loadCatalog.
  const desktopSupported = catalog.stories.filter((s) => s.platforms.desktop.status === 'supported');
  const iosSupported = catalog.stories.filter((s) => s.platforms.ios.status === 'supported');
  const androidSupported = catalog.stories.filter((s) => s.platforms.android.status === 'supported');
  const webSupported = catalog.stories.filter((s) => s.platforms.web.status === 'supported');
  assert.ok(desktopSupported.length >= 9);
  assert.ok(iosSupported.length >= 10);
  assert.ok(androidSupported.length >= 10);
  assert.ok(webSupported.length >= 10);
});

test('validateCatalog rejects unsafe ids, duplicate ids, missing fixtures, and unsupported without reason', () => {
  const bad = {
    version: 1,
    themes: ['dark', 'neon'],
    platforms: [
      { id: 'desktop', label: 'Mac', engine: 'GPUI', kind: 'desktop', defaultSize: '1280x820' },
      { id: 'ios', label: 'iPhone', engine: 'SwiftUI', kind: 'mobile', defaultSize: '1320x2868' },
      { id: 'android', label: 'Android', engine: 'Compose', kind: 'mobile', defaultSize: '1080x2400' },
      { id: 'web', label: 'Web', engine: 'React', kind: 'web', defaultSize: '1280x820' },
    ],
    stories: [
      {
        id: '../escape',
        group: 'Bad',
        title: 'Escape',
        description: 'Unsafe path',
        platforms: {
          desktop: { status: 'planned' },
          ios: { status: 'planned' },
          android: { status: 'planned' },
          web: { status: 'planned' },
        },
      },
      {
        id: 'thread/dup',
        group: 'Thread',
        title: 'First',
        description: 'Missing fixture',
        platforms: {
          desktop: { status: 'supported', steps: [{ cmd: 'open', id: 'does_not_exist_123' }] },
          ios: { status: 'planned' },
          android: { status: 'planned' },
          web: { status: 'unsupported', reason: '' },
        },
      },
      {
        id: 'thread/dup',
        group: 'Thread',
        title: 'Second',
        description: 'Duplicate id',
        platforms: {
          desktop: { status: 'planned' },
          ios: { status: 'planned' },
          android: { status: 'planned' },
          web: { status: 'planned' },
        },
      },
    ],
  };

  const { errors } = validateCatalog(bad, REPO);
  assert.ok(errors.some((e) => e.includes('unknown theme')));
  assert.ok(errors.some((e) => e.includes('invalid story id')));
  assert.ok(errors.some((e) => e.includes('duplicate story id')));
  assert.ok(errors.some((e) => e.includes('not found in mock-runner/fixtures')));
  assert.ok(errors.some((e) => e.includes('unsupported recipe needs a reason')));
});

test('shotRelativePath prevents path traversal and produces deterministic paths', () => {
  assert.equal(shotRelativePath('desktop', 'dark', 'thread/approval'), 'shots/desktop/dark/thread__approval.png');
  assert.equal(shotRelativePath('ios', 'light', 'inbox/empty', 'baseline'), 'baseline/ios/light/inbox__empty.png');
  assert.throws(() => shotRelativePath('desktop', 'dark', '../etc/passwd'));
  assert.throws(() => shotRelativePath('desktop', 'dark', 'a/b/c'));
});

test('manifest merge preserves other platforms, scopes errors to attempted stories, drops failed shots, and clears stale baselines', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-stories-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const catalog = loadCatalog(REPO);
  const macRel = shotRelativePath('desktop', 'dark', 'thread/approval');
  const macFull = path.join(dir, macRel);
  fs.mkdirSync(path.dirname(macFull), { recursive: true });
  fs.writeFileSync(macFull, makeFakePng(2560, 1640, 1));

  assert.deepEqual(readPngSize(macFull), { width: 2560, height: 1640 });

  const shot1 = buildCapturedShot(dir, 'desktop', 'dark', 'thread/approval', null, '2026-12-02T00:00:00Z');
  assert.equal(shot1.baselineDiff, 'no-baseline');
  mergePlatformCaptures(dir, catalog, 'desktop', {
    host: 'test-mac',
    themes: ['dark'],
    shots: [shot1],
    errors: [],
    attemptedStoryIds: ['thread/approval'],
    capturedAt: '2026-12-02T00:00:00Z',
  });

  // Save baseline, then capture an iOS shot (new vs baseline) and modify the Mac shot (changed vs baseline).
  const baseline = saveBaseline(dir, '2026-12-02T00:01:00Z');
  assert.ok(baseline.shots[shotKey('desktop', 'dark', 'thread/approval')]);

  const iosRel = shotRelativePath('ios', 'dark', 'thread/approval');
  const iosFull = path.join(dir, iosRel);
  fs.mkdirSync(path.dirname(iosFull), { recursive: true });
  fs.writeFileSync(iosFull, makeFakePng(1320, 2868, 2));

  const iosShot = buildCapturedShot(dir, 'ios', 'dark', 'thread/approval', baseline, '2026-12-02T00:02:00Z');
  assert.equal(iosShot.baselineDiff, 'new');
  const afterIos = mergePlatformCaptures(dir, catalog, 'ios', {
    host: 'test-sim',
    themes: ['dark'],
    shots: [iosShot],
    errors: [],
    attemptedStoryIds: ['thread/approval'],
    capturedAt: '2026-12-02T00:02:00Z',
  });

  assert.equal(afterIos.shots[shotKey('desktop', 'dark', 'thread/approval')]?.baselineDiff, 'unchanged');
  assert.equal(afterIos.shots[shotKey('ios', 'dark', 'thread/approval')]?.baselineDiff, 'new');

  // If the baseline PNG is removed later, re-merging drops any dangling baselineFile reference.
  fs.rmSync(path.join(dir, 'baseline', 'desktop', 'dark', 'thread__approval.png'));
  const afterMissingBase = mergePlatformCaptures(dir, catalog, 'ios', {
    host: 'test-sim',
    themes: ['dark'],
    shots: [],
    errors: [],
    attemptedStoryIds: [],
    capturedAt: '2026-12-02T00:02:30Z',
  });
  assert.equal(afterMissingBase.shots[shotKey('desktop', 'dark', 'thread/approval')]?.baselineFile, undefined);
  assert.equal(afterMissingBase.shots[shotKey('desktop', 'dark', 'thread/approval')]?.baselineDiff, 'new');

  // A failed recapture of thread/approval drops the stale shot and records the error.
  const afterFail = mergePlatformCaptures(dir, catalog, 'desktop', {
    host: 'test-mac',
    themes: ['dark'],
    shots: [],
    errors: [{ storyId: 'thread/approval', platform: 'desktop', theme: 'dark', error: 'shot failed', at: '2026-12-02T00:03:00Z' }],
    attemptedStoryIds: ['thread/approval'],
    capturedAt: '2026-12-02T00:03:00Z',
  });
  assert.equal(afterFail.shots[shotKey('desktop', 'dark', 'thread/approval')], undefined);
  assert.equal(afterFail.errors.length, 1);

  // A filtered capture of inbox/default in dark must NOT erase thread/approval's error.
  const inboxRel = shotRelativePath('desktop', 'dark', 'inbox/default');
  const inboxFull = path.join(dir, inboxRel);
  fs.writeFileSync(inboxFull, makeFakePng(2560, 1640, 3));
  const inboxShot = buildCapturedShot(dir, 'desktop', 'dark', 'inbox/default', null, '2026-12-02T00:04:00Z');
  const afterFiltered = mergePlatformCaptures(dir, catalog, 'desktop', {
    host: 'test-mac',
    themes: ['dark'],
    shots: [inboxShot],
    errors: [],
    attemptedStoryIds: ['inbox/default'],
    capturedAt: '2026-12-02T00:04:00Z',
  });
  assert.ok(afterFiltered.shots[shotKey('desktop', 'dark', 'inbox/default')]);
  assert.equal(afterFiltered.errors.length, 1);
  assert.equal(afterFiltered.errors[0]?.storyId, 'thread/approval');

  // saveBaseline must refuse to overwrite the baseline while retained errors exist in the manifest.
  assert.throws(() => saveBaseline(dir), /unresolved capture error/);

  // If thread/approval is removed from catalog.json, merging drops its obsolete error so saveBaseline works.
  const prunedCatalog = {
    ...catalog,
    stories: catalog.stories.filter((s) => s.id !== 'thread/approval'),
  };
  const afterPrune = mergePlatformCaptures(dir, prunedCatalog, 'desktop', {
    host: 'test-mac',
    themes: ['dark'],
    shots: [inboxShot],
    errors: [],
    attemptedStoryIds: ['inbox/default'],
    capturedAt: '2026-12-02T00:05:00Z',
  });
  assert.equal(afterPrune.errors.length, 0);
  const resaved = saveBaseline(dir, '2026-12-02T00:05:01Z');
  assert.ok(resaved.shots[shotKey('desktop', 'dark', 'inbox/default')]);
});

test('bundle deduplicates unchanged baselines from one in-memory Buffer and safely escapes $ replacement patterns', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-stories-bundle-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const catalog = loadCatalog(REPO);
  const rel = shotRelativePath('desktop', 'dark', 'thread/approval');
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, makeFakePng(100, 80, 7));

  const shot = buildCapturedShot(dir, 'desktop', 'dark', 'thread/approval', null);
  mergePlatformCaptures(dir, catalog, 'desktop', {
    host: 'test-mac',
    themes: ['dark'],
    shots: [shot],
    errors: [],
    attemptedStoryIds: ['thread/approval'],
  });
  saveBaseline(dir);

  // Add an error containing $' / $& / $$ into manifest.json to verify callback escaping.
  const manifestPath = path.join(dir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.errors.push({ storyId: 'inbox/empty', platform: 'desktop', theme: 'dark', error: "bash $'quoted' $& $$", at: '2026-12-02T00:00:00Z' });
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));

  let encodes = 0;
  const bundle = buildBundlePayload(dir, manifest, (_p, data) => {
    encodes++;
    return `data:image/png;base64,${data.toString('base64')}`;
  });
  // Unchanged baseline must alias the current shot rather than embedding a second copy.
  assert.equal(encodes, 1);
  assert.equal(Object.keys(bundle.assets).length, 1);
  assert.equal(bundle.aliases['baseline/desktop/dark/thread__approval.png'], rel);

  const html = '<!doctype html><html><head><title>T</title></head><body><script>ok()</script></body></html>';
  const injected = injectBundleIntoViewer(html, bundle);
  // Replacement callback must preserve $' literally instead of splicing the rest of the document.
  assert.ok(injected.includes(`bash $'quoted' $& $$`));
  assert.equal(injected.match(/<body>/g)?.length, 1);

  // Overwrite current shot on disk while encodeFile is running (simulating a concurrent recapture):
  // because buildBundlePayload hashes and passes the same Buffer, the encoded asset matches its hash.
  const oldBytes = fs.readFileSync(full);
  const newBytes = makeFakePng(100, 80, 99);
  const raceBundle = buildBundlePayload(dir, manifest, (p, data) => {
    if (p === rel) fs.writeFileSync(full, newBytes);
    return `data:image/png;base64,${data.toString('base64')}`;
  });
  assert.equal(raceBundle.assets[rel], `data:image/png;base64,${oldBytes.toString('base64')}`);

  // And after the file on disk has changed (with manifest.json still holding the old sha256),
  // bundling keeps the new shot and old baseline distinct.
  const changedBundle = buildBundlePayload(dir, manifest, (_p, data) => `data:image/png;base64,${data.toString('base64')}`);
  assert.equal(Object.keys(changedBundle.assets).length, 2);
  assert.equal(changedBundle.aliases['baseline/desktop/dark/thread__approval.png'], undefined);
  assert.notEqual(changedBundle.assets[rel], changedBundle.assets['baseline/desktop/dark/thread__approval.png']);
});

test('filterStories, parseThemes, resolveIosBundleId, pickIosHost, and decodeRequestPath behave cleanly', (t) => {
  const catalog = loadCatalog(REPO);
  assert.ok(filterStories(catalog, 'thread/').every((s) => s.id.startsWith('thread/')));
  assert.equal(filterStories(catalog, 'inbox/empty').length, 1);
  assert.deepEqual(parseThemes('dark'), ['dark']);
  assert.deepEqual(parseThemes('light,dark,light'), ['light', 'dark']);
  assert.throws(() => parseThemes('sepia'));

  // Fork-safe check on real repo for both iOS and Android identifiers.
  const repoBundleId = resolveIosBundleId(REPO, {});
  assert.match(repoBundleId, /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/);
  assert.ok(!repoBundleId.includes('NotificationService') && !repoBundleId.includes('Tests'));
  assert.equal(resolveIosBundleId(REPO, { TB_IOS_BUNDLE_ID: 'dev.fork.threadbear' }), 'dev.fork.threadbear');

  const repoAndroidId = resolveAndroidAppId(REPO, {});
  assert.match(repoAndroidId, /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/);
  assert.equal(resolveAndroidAppId(REPO, { TB_ANDROID_APP_ID: 'dev.fork.threadbear.android' }), 'dev.fork.threadbear.android');

  // Verify pbxproj and build.gradle.kts parsing on synthetic fork fixtures.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-stories-cfg-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const pbxDir = path.join(tmp, 'ios', 'Threadbear.xcodeproj');
  fs.mkdirSync(pbxDir, { recursive: true });
  fs.writeFileSync(
    path.join(pbxDir, 'project.pbxproj'),
    [
      'PRODUCT_BUNDLE_IDENTIFIER = com.fork.threadbear.NotificationService;',
      'PRODUCT_BUNDLE_IDENTIFIER = com.fork.threadbear.Tests;',
      'PRODUCT_BUNDLE_IDENTIFIER = com.fork.threadbear;',
    ].join('\n'),
  );
  assert.equal(resolveIosBundleId(tmp, {}), 'com.fork.threadbear');

  const gradleDir = path.join(tmp, 'android-native', 'app');
  fs.mkdirSync(gradleDir, { recursive: true });
  fs.writeFileSync(
    path.join(gradleDir, 'build.gradle.kts'),
    'android { defaultConfig { applicationId = "com.fork.threadbear.android" } }\n',
  );
  assert.equal(resolveAndroidAppId(tmp, {}), 'com.fork.threadbear.android');

  const cfg = path.join(tmp, 'runner.json');
  fs.writeFileSync(cfg, JSON.stringify({ updateBuildHosts: ['tinker-desk', 'bad host; rm -rf /', 'mac-2.local'] }));
  assert.deepEqual(configuredBuildHosts(cfg), ['tinker-desk', 'mac-2.local']);
  assert.deepEqual(configuredBuildHosts(path.join(tmp, 'missing.json')), []);

  // pickIosHost & pickRemoteHost never silently fall back to local when build hosts are configured but unreachable.
  assert.equal(pickIosHost({ local: true, configuredHosts: ['tinker-desk'], probeHost: () => false }), null);
  assert.equal(pickIosHost({ configuredHosts: [], probeHost: () => false }), null);
  assert.equal(pickIosHost({ configuredHosts: ['down', 'up'], probeHost: (h) => h === 'up' }), 'up');
  assert.throws(() => pickIosHost({ configuredHosts: ['tinker-desk'], probeHost: () => false }), /pass --local/);
  assert.throws(() => pickIosHost({ host: 'tinker-desk', configuredHosts: [], probeHost: () => false }), /unreachable/);
  assert.throws(
    () => pickRemoteHost({ label: 'Android', requirement: 'Android emulator', configuredHosts: ['tinker-desk'], probeHost: () => false }),
    /Android emulator.*pass --local/,
  );

  // decodeRequestPath handles valid paths and malformed escapes without throwing.
  assert.equal(decodeRequestPath('/shots/desktop/dark/inbox__default.png'), '/shots/desktop/dark/inbox__default.png');
  assert.equal(decodeRequestPath('/%'), null);
  assert.equal(decodeRequestPath('/%E0%A4%A'), null);
});

function gitIn(dir: string, args: string[]): string {
  const r = spawnSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
  assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

function makeMiniCatalog(): StoryCatalog {
  return {
    version: 1,
    themes: ['dark'],
    platforms: [
      { id: 'desktop', label: 'Mac', engine: 'GPUI', kind: 'desktop', defaultSize: '1280x820' },
      { id: 'ios', label: 'iPhone', engine: 'SwiftUI', kind: 'mobile', defaultSize: '1320x2868' },
      { id: 'android', label: 'Android', engine: 'Compose', kind: 'mobile', defaultSize: '1080x2400' },
      { id: 'web', label: 'Web', engine: 'React', kind: 'web', defaultSize: '1280x820' },
    ],
    stories: [
      {
        id: 'inbox/default',
        group: 'Inbox',
        title: 'Inbox',
        description: 'Inbox view',
        platforms: {
          desktop: { status: 'supported', steps: [{ cmd: 'mode', mode: 'inbox' }] },
          ios: { status: 'supported', args: [] },
          android: { status: 'supported', screen: 'inbox' },
          web: { status: 'supported', path: '/' },
        },
      },
      {
        id: 'thread/approval',
        group: 'Thread',
        title: 'Approval',
        description: 'Approval view',
        platforms: {
          desktop: { status: 'supported', steps: [{ cmd: 'mode', mode: 'inbox' }] },
          ios: { status: 'supported', args: [] },
          android: { status: 'supported', screen: 'thread', threadId: 't1' },
          web: { status: 'supported', path: '/t/t1' },
        },
      },
    ],
  };
}

test('freshness tracks per-platform commits, ignores unrelated folders, detects dirty edits and partial captures', (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-stories-git-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));

  gitIn(repo, ['init', '-b', 'main']);
  for (const rel of [
    'desktop/app.rs',
    'ios/View.swift',
    'android-native/App.kt',
    'web/App.tsx',
    'shared/stories/catalog.json',
    'runner/src/main.ts',
    'scripts/stories/seed-convex.ts',
  ]) {
    const full = path.join(repo, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, `initial ${rel}\n`);
  }
  gitIn(repo, ['add', '.']);
  gitIn(repo, ['commit', '-m', 'initial']);

  const catalog = makeMiniCatalog();
  const outDir = path.join(repo, '.stories');

  const writeShot = (platform: 'desktop' | 'ios' | 'android' | 'web', storyId: string, byte: number, snap = captureSourceSnapshot(repo, platform)) => {
    const rel = shotRelativePath(platform, 'dark', storyId);
    const full = path.join(outDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, makeFakePng(200, 100, byte));
    return buildCapturedShot(outDir, platform, 'dark', storyId, null, '2026-12-06T00:00:00Z', snap);
  };

  // Capture all four platforms cleanly at initial commit.
  for (const pid of ['desktop', 'ios', 'android', 'web'] as const) {
    const snap = captureSourceSnapshot(repo, pid);
    assert.ok(snap);
    assert.equal(snap.dirty, false);
    const shots = [writeShot(pid, 'inbox/default', 1, snap), writeShot(pid, 'thread/approval', 2, snap)];
    mergePlatformCaptures(outDir, catalog, pid, {
      host: 'test',
      themes: ['dark'],
      shots,
      errors: [],
      attemptedStoryIds: ['inbox/default', 'thread/approval'],
      capturedAt: '2026-12-06T00:00:00Z',
      source: snap,
    });
  }

  let manifest = JSON.parse(fs.readFileSync(path.join(outDir, 'manifest.json'), 'utf8'));
  let report = computeFreshness(repo, manifest, '2026-12-06T00:05:00Z');
  for (const pid of ['desktop', 'ios', 'android', 'web'] as const) {
    assert.equal(report.platforms[pid].state, 'fresh');
    assert.equal(report.platforms[pid].label, 'Fresh');
  }

  // Commit in runner/ only (unrelated to UI watched paths): all 4 platforms stay Fresh.
  fs.writeFileSync(path.join(repo, 'runner/src/main.ts'), 'runner tweak\n');
  gitIn(repo, ['add', 'runner/src/main.ts']);
  gitIn(repo, ['commit', '-m', 'runner change']);

  report = computeFreshness(repo, manifest, '2026-12-06T00:10:00Z');
  for (const pid of ['desktop', 'ios', 'android', 'web'] as const) {
    assert.equal(report.platforms[pid].state, 'fresh', `${pid} should stay fresh after runner-only commit`);
  }

  // Commit in ios/: ONLY ios becomes Stale (1 commit), others stay Fresh.
  fs.writeFileSync(path.join(repo, 'ios/View.swift'), 'updated ios view\n');
  gitIn(repo, ['add', 'ios/View.swift']);
  gitIn(repo, ['commit', '-m', 'tweak ios view']);

  report = computeFreshness(repo, manifest, '2026-12-06T00:15:00Z');
  assert.equal(report.platforms.ios.state, 'stale');
  assert.equal(report.platforms.ios.label, 'Stale · 1 commit');
  assert.equal(report.platforms.ios.commitsBehind, 1);
  assert.deepEqual(report.platforms.ios.changedFiles, ['ios/View.swift']);
  assert.ok(report.platforms.ios.recentCommits[0]?.includes('tweak ios view'));
  assert.equal(report.platforms.desktop.state, 'fresh');
  assert.equal(report.platforms.android.state, 'fresh');
  assert.equal(report.platforms.web.state, 'fresh');

  // Partial capture of just 1 iOS story must NOT falsely mark the other iOS story or whole platform Fresh.
  const iosSnapNew = captureSourceSnapshot(repo, 'ios');
  const partialShot = writeShot('ios', 'inbox/default', 3, iosSnapNew);
  manifest = mergePlatformCaptures(outDir, catalog, 'ios', {
    host: 'test',
    themes: ['dark'],
    shots: [partialShot],
    errors: [],
    attemptedStoryIds: ['inbox/default'],
    capturedAt: '2026-12-06T00:16:00Z',
    source: iosSnapNew,
    partial: true,
  });
  report = computeFreshness(repo, manifest, '2026-12-06T00:17:00Z');
  assert.equal(report.shots[shotKey('ios', 'dark', 'inbox/default')]?.state, 'fresh');
  assert.equal(report.shots[shotKey('ios', 'dark', 'thread/approval')]?.state, 'stale');
  assert.equal(report.platforms.ios.state, 'stale');
  assert.equal(report.platforms.ios.freshShots, 1);
  assert.equal(report.platforms.ios.staleShots, 1);

  // Dirty uncommitted edit in web/ marks web Dirty while leaving others unaffected.
  fs.writeFileSync(path.join(repo, 'web/App.tsx'), 'uncommitted web edit\n');
  report = computeFreshness(repo, manifest, '2026-12-06T00:18:00Z');
  assert.equal(report.platforms.web.state, 'dirty');
  assert.equal(report.platforms.web.label, 'Dirty · 1 file');
  assert.deepEqual(report.platforms.web.dirtyFiles, ['web/App.tsx']);

  // Capturing web while dirty marks it "Local edits", then changing the dirty file again marks it Stale.
  const dirtyWebSnap = captureSourceSnapshot(repo, 'web');
  assert.equal(dirtyWebSnap?.dirty, true);
  manifest = mergePlatformCaptures(outDir, catalog, 'web', {
    host: 'test',
    themes: ['dark'],
    shots: [writeShot('web', 'inbox/default', 4, dirtyWebSnap), writeShot('web', 'thread/approval', 5, dirtyWebSnap)],
    errors: [],
    attemptedStoryIds: ['inbox/default', 'thread/approval'],
    capturedAt: '2026-12-06T00:19:00Z',
    source: dirtyWebSnap,
  });
  report = computeFreshness(repo, manifest, '2026-12-06T00:20:00Z');
  assert.equal(report.platforms.web.state, 'dirty');
  assert.equal(report.platforms.web.label, 'Local edits');

  fs.writeFileSync(path.join(repo, 'web/App.tsx'), 'second dirty edit\n');
  report = computeFreshness(repo, manifest, '2026-12-06T00:21:00Z');
  assert.equal(report.platforms.web.state, 'stale');

  // Bundle payload embeds freshness report cleanly when provided.
  const bundle = buildBundlePayload(outDir, manifest, (_p, data) => `data:image/png;base64,${data.toString('base64')}`, report);
  assert.equal(bundle.freshness?.repoShortCommit, report.repoShortCommit);
  assert.equal(bundle.freshness?.platforms.web.state, 'stale');

  // Linked worktree without its own .stories/ resolves to the main worktree's .stories/ cache.
  const wtDir = path.join(os.tmpdir(), `tb-stories-wt-${process.pid}-${Date.now()}`);
  t.after(() => fs.rmSync(wtDir, { recursive: true, force: true }));
  gitIn(repo, ['worktree', 'add', '-b', 'feature-wt', wtDir]);
  const resolved = resolveStoriesDir(wtDir);
  assert.equal(resolved.fromMainWorktree, true);
  assert.equal(fs.realpathSync(resolved.dir), fs.realpathSync(outDir));

  // Relative age helper formats compact intervals cleanly.
  const base = Date.parse('2026-12-06T12:00:00Z');
  assert.equal(formatRelativeAge('2026-12-06T11:59:30Z', base), '30s');
  assert.equal(formatRelativeAge('2026-12-06T11:45:00Z', base), '15m');
  assert.equal(formatRelativeAge('2026-12-06T09:00:00Z', base), '3h');
  assert.equal(formatRelativeAge('2026-12-03T12:00:00Z', base), '3d');
});

test('nightly.sh --check reports an unreported failure once and stays silent afterwards', { skip: process.platform === 'win32' }, (t) => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-stories-nightly-test-'));
  t.after(() => fs.rmSync(outDir, { recursive: true, force: true }));

  const nightly = path.join(REPO, 'scripts', 'stories', 'nightly.sh');
  fs.writeFileSync(path.join(outDir, 'nightly.log'), 'capture error: boom\n');
  fs.writeFileSync(path.join(outDir, '.nightly-failed'), 'exit 1\n');

  const first = spawnSync('bash', [nightly, '--check'], {
    cwd: REPO,
    env: { ...process.env, THREADBEAR_STORIES_OUT: outDir },
    encoding: 'utf8',
  });
  assert.equal(first.status, 0);
  assert.match(first.stdout, /capture error: boom/);
  assert.ok(fs.existsSync(path.join(outDir, '.nightly-reported')));

  // Simulate an active run lock so the second --check stays completely silent.
  const lockDir = path.join(outDir, '.nightly.lock');
  fs.mkdirSync(lockDir, { recursive: true });
  fs.writeFileSync(path.join(lockDir, 'pid'), String(process.pid));
  const second = spawnSync('bash', [nightly, '--check'], {
    cwd: REPO,
    env: { ...process.env, THREADBEAR_STORIES_OUT: outDir },
    encoding: 'utf8',
  });
  assert.equal(second.status, 0);
  assert.equal(second.stdout, '');
});

test('remote iPhone capture uses a ready Xcode when the selected one still needs setup', { skip: process.platform !== 'darwin' }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-stories-xcode-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ready = path.join(root, 'Xcode.app/Contents/Developer');
  fs.mkdirSync(ready, { recursive: true });
  fs.mkdirSync(path.join(root, 'ios'));
  const script = fs.readFileSync(path.join(REPO, 'scripts/stories/ios-sim-runner.sh'), 'utf8')
    .replaceAll('/Applications/', '"$1"/');
  // Stop at the first simulator query. Never launch a build or a simulator.
  const stubs = [
    'xcodebuild() { [[ "$1" == -checkFirstLaunchStatus && "${DEVELOPER_DIR:-}" == "$READY" ]] }',
    'xcrun() { print -r -- "${DEVELOPER_DIR:-default}" >&2; return 41 }',
  ].join('\n');
  function runCapture(selected: string, available: string) {
    return spawnSync('/bin/zsh', ['-fc', stubs + '\n' + script, 'capture', root, 'jobs', root, 'demo'], {
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', SIM_NAME: 'test', TB_STORIES_REMOTE: '1', DEVELOPER_DIR: selected, READY: available },
    });
  }
  assert.match(runCapture('', ready).stderr, /Xcode\.app\/Contents\/Developer$/m);
  assert.match(runCapture('', '').stderr, /^default$/m);
  assert.match(runCapture('/explicit', ready).stderr, /^\/explicit$/m);
  assert.match(runCapture('', '/missing').stderr, /needs setup/);
});
