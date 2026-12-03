import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildBundlePayload,
  buildCapturedShot,
  configuredBuildHosts,
  decodeRequestPath,
  filterStories,
  injectBundleIntoViewer,
  loadCatalog,
  mergePlatformCaptures,
  parseThemes,
  pickIosHost,
  readPngSize,
  resolveIosBundleId,
  saveBaseline,
  shotKey,
  shotRelativePath,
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
  assert.ok(desktopSupported.length >= 9);
  assert.ok(iosSupported.length >= 10);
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

  // Fork-safe check on real repo: any valid reverse-DNS bundle ID that isn't an extension/test target.
  const repoBundleId = resolveIosBundleId(REPO, {});
  assert.match(repoBundleId, /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/);
  assert.ok(!repoBundleId.includes('NotificationService') && !repoBundleId.includes('Tests'));
  assert.equal(resolveIosBundleId(REPO, { TB_IOS_BUNDLE_ID: 'dev.fork.threadbear' }), 'dev.fork.threadbear');

  // Verify pbxproj parsing on a synthetic fork fixture.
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

  const cfg = path.join(tmp, 'runner.json');
  fs.writeFileSync(cfg, JSON.stringify({ updateBuildHosts: ['tinker-desk', 'bad host; rm -rf /', 'mac-2.local'] }));
  assert.deepEqual(configuredBuildHosts(cfg), ['tinker-desk', 'mac-2.local']);
  assert.deepEqual(configuredBuildHosts(path.join(tmp, 'missing.json')), []);

  // pickIosHost never silently falls back to local when build hosts are configured but unreachable.
  assert.equal(pickIosHost({ local: true, configuredHosts: ['tinker-desk'], probeHost: () => false }), null);
  assert.equal(pickIosHost({ configuredHosts: [], probeHost: () => false }), null);
  assert.equal(pickIosHost({ configuredHosts: ['down', 'up'], probeHost: (h) => h === 'up' }), 'up');
  assert.throws(() => pickIosHost({ configuredHosts: ['tinker-desk'], probeHost: () => false }), /pass --local/);
  assert.throws(() => pickIosHost({ host: 'tinker-desk', configuredHosts: [], probeHost: () => false }), /unreachable/);

  // decodeRequestPath handles valid paths and malformed escapes without throwing.
  assert.equal(decodeRequestPath('/shots/desktop/dark/inbox__default.png'), '/shots/desktop/dark/inbox__default.png');
  assert.equal(decodeRequestPath('/%'), null);
  assert.equal(decodeRequestPath('/%E0%A4%A'), null);
});
