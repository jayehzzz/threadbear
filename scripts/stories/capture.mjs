#!/usr/bin/env node
// Run cross-platform story captures, check screenshot freshness, save baselines,
// or open the local side-by-side viewer.
//
// Usage:
//   node scripts/stories/capture.mjs [--platforms desktop,ios,android,web] [--themes dark,light]
//                                    [--story FILTER] [--out .stories]
//                                    [--status [--json]] [--stale-only] [--skip-dirty]
//                                    [--save-baseline] [--bundle] [--no-build]
//                                    [--local-ios] [--ios-host HOST]
//                                    [--local-android] [--android-host HOST] [--serve]
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  computeFreshness,
  formatRelativeAge,
  KNOWN_PLATFORMS,
  loadCatalog,
  loadManifest,
  resolveStoriesDir,
  saveBaseline,
  syncViewerHtml,
} from './lib.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = fs.realpathSync(path.resolve(here, '../..'));

const opts = {
  platforms: [...KNOWN_PLATFORMS],
  themes: 'dark,light',
  story: '',
  out: '',
  status: false,
  json: false,
  staleOnly: false,
  skipDirty: false,
  saveBaseline: false,
  bundle: false,
  noBuild: false,
  buildHere: false,
  localIos: false,
  iosHost: '',
  localAndroid: false,
  androidHost: '',
  serve: false,
};

const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--platforms') opts.platforms = (argv[++i] ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  else if (a === '--themes') opts.themes = argv[++i] ?? 'dark,light';
  else if (a === '--story') opts.story = argv[++i] ?? '';
  else if (a === '--out') opts.out = path.resolve(argv[++i] ?? '');
  else if (a === '--status') opts.status = true;
  else if (a === '--json') opts.json = true;
  else if (a === '--stale-only') opts.staleOnly = true;
  else if (a === '--skip-dirty') opts.skipDirty = true;
  else if (a === '--save-baseline') opts.saveBaseline = true;
  else if (a === '--bundle') opts.bundle = true;
  else if (a === '--no-build') opts.noBuild = true;
  else if (a === '--build-here') opts.buildHere = true;
  else if (a === '--local-ios') opts.localIos = true;
  else if (a === '--ios-host') opts.iosHost = argv[++i] ?? '';
  else if (a === '--local-android') opts.localAndroid = true;
  else if (a === '--android-host') opts.androidHost = argv[++i] ?? '';
  else if (a === '--serve') opts.serve = true;
  else if (a === '-h' || a === '--help') {
    console.log(
      'Usage: node scripts/stories/capture.mjs [--platforms desktop,ios,android,web] [--themes dark,light] [--story FILTER] [--out DIR] [--status [--json]] [--stale-only] [--skip-dirty] [--save-baseline] [--bundle] [--no-build] [--local-ios] [--ios-host HOST] [--local-android] [--android-host HOST] [--serve]',
    );
    process.exit(0);
  } else {
    console.error(`Unknown option: ${a}`);
    process.exit(2);
  }
}

for (const platform of opts.platforms) {
  if (!KNOWN_PLATFORMS.includes(platform)) {
    console.error(`Unknown platform: ${platform}`);
    process.exit(2);
  }
}

function printStatus() {
  const resolved = resolveStoriesDir(repoRoot, opts.out || undefined);
  const manifest = loadManifest(resolved.dir);
  const catalog = loadCatalog(repoRoot);
  const freshness = computeFreshness(repoRoot, manifest);

  // Fill expected counts from catalog when no manifest exists yet.
  if (!manifest) {
    for (const pid of KNOWN_PLATFORMS) {
      const expected = catalog.stories.filter((s) => s.platforms[pid].status === 'supported').length * catalog.themes.length;
      freshness.platforms[pid].expectedShots = expected;
      freshness.platforms[pid].reason = expected > 0 ? `0 of ${expected} shots captured.` : 'No supported stories.';
    }
  }

  const stalePlatforms = opts.platforms.filter((pid) => {
    const pf = freshness.platforms[pid];
    if (opts.skipDirty && pf.dirtyFileCount > 0) return false;
    return pf.state !== 'fresh';
  });

  if (opts.json) {
    const galleryFile = path.join(resolved.dir, 'gallery.html');
    const shotPaths = {};
    if (manifest) {
      for (const [key, shot] of Object.entries(manifest.shots)) {
        if (!opts.platforms.includes(shot.platform)) continue;
        shotPaths[key] = path.join(resolved.dir, shot.file);
      }
    }
    console.log(
      JSON.stringify(
        {
          storiesDir: resolved.dir,
          fromMainWorktree: resolved.fromMainWorktree,
          galleryPath: fs.existsSync(galleryFile) ? galleryFile : null,
          stalePlatforms,
          freshness,
          shotPaths,
        },
        null,
        2,
      ),
    );
    return;
  }

  const header = `Stories cache: ${resolved.dir}${resolved.fromMainWorktree ? ' (main checkout)' : ''}  [HEAD ${freshness.repoShortCommit || 'unknown'}]`;
  console.log(header);
  console.log('');
  console.log(`${'Platform'.padEnd(10)} ${'Status'.padEnd(22)} ${'Shots'.padEnd(9)} ${'Commit'.padEnd(11)} ${'Age'.padEnd(6)} Details`);
  for (const pid of opts.platforms) {
    const pf = freshness.platforms[pid];
    const shotsCol = `${pf.totalShots}/${pf.expectedShots}`;
    const commitCol = pf.capturedShortCommit ? `${pf.capturedShortCommit}${pf.capturedDirty ? '*' : ''}` : '-';
    const ageCol = formatRelativeAge(pf.capturedAt);
    let detail = '-';
    if (pf.dirtyFiles.length > 0) {
      const extra = pf.dirtyFileCount > 1 ? ` (+${pf.dirtyFileCount - 1} more)` : '';
      detail = `dirty: ${pf.dirtyFiles[0]}${extra}`;
    } else if (pf.changedFiles.length > 0) {
      const extra = pf.changedFileCount > 1 ? ` (+${pf.changedFileCount - 1} more)` : '';
      detail = `${pf.changedFiles[0]}${extra}`;
    } else if (pf.state !== 'fresh') {
      detail = pf.reason;
    }
    console.log(
      `${pid.padEnd(10)} ${pf.label.padEnd(22)} ${shotsCol.padEnd(9)} ${commitCol.padEnd(11)} ${ageCol.padEnd(6)} ${detail}`,
    );
  }
  const galleryFile = path.join(resolved.dir, 'gallery.html');
  if (fs.existsSync(galleryFile)) {
    console.log(`\nBundle: ${galleryFile}`);
  }
}

if (opts.status) {
  printStatus();
  process.exit(0);
}

const outDir = opts.out || path.join(repoRoot, '.stories');

let targetPlatforms = [...opts.platforms];
if (opts.staleOnly || opts.skipDirty) {
  const manifest = loadManifest(outDir);
  const freshness = computeFreshness(repoRoot, manifest);
  const filtered = [];
  for (const pid of targetPlatforms) {
    const pf = freshness.platforms[pid];
    if (opts.skipDirty && pf.dirtyFileCount > 0) {
      console.log(`Skipping ${pid} (${pf.dirtyFileCount} uncommitted local edit(s) in watched paths)`);
      continue;
    }
    if (opts.staleOnly && !opts.story && pf.state === 'fresh' && pf.errorCount === 0 && pf.totalShots >= pf.expectedShots) {
      console.log(`Skipping ${pid} (fresh at ${pf.capturedShortCommit ?? 'HEAD'}, ${pf.totalShots}/${pf.expectedShots} shots)`);
      continue;
    }
    filtered.push(pid);
  }
  targetPlatforms = filtered;
}

let failed = false;

for (const platform of targetPlatforms) {
  if (platform === 'desktop') {
    const args = [path.join(here, 'capture-desktop.mjs'), '--out', outDir, '--themes', opts.themes];
    if (opts.story) args.push('--story', opts.story);
    if (opts.noBuild) args.push('--no-build');
    if (opts.buildHere) args.push('--build-here');
    const r = spawnSync(process.execPath, args, { cwd: repoRoot, stdio: 'inherit' });
    if (r.status !== 0) failed = true;
  } else if (platform === 'ios') {
    const args = [path.join(here, 'capture-ios.mjs'), '--out', outDir, '--themes', opts.themes];
    if (opts.story) args.push('--story', opts.story);
    if (opts.localIos) args.push('--local');
    if (opts.iosHost) args.push('--host', opts.iosHost);
    const r = spawnSync(process.execPath, args, { cwd: repoRoot, stdio: 'inherit' });
    if (r.status !== 0) failed = true;
  } else if (platform === 'android') {
    const args = [path.join(here, 'capture-android.mjs'), '--out', outDir, '--themes', opts.themes];
    if (opts.story) args.push('--story', opts.story);
    if (opts.localAndroid) args.push('--local');
    if (opts.androidHost) args.push('--host', opts.androidHost);
    const r = spawnSync(process.execPath, args, { cwd: repoRoot, stdio: 'inherit' });
    if (r.status !== 0) failed = true;
  } else if (platform === 'web') {
    const args = [path.join(here, 'capture-web.mjs'), '--out', outDir, '--themes', opts.themes];
    if (opts.story) args.push('--story', opts.story);
    const r = spawnSync(process.execPath, args, { cwd: repoRoot, stdio: 'inherit' });
    if (r.status !== 0) failed = true;
  }
}

if (targetPlatforms.length > 0 || fs.existsSync(path.join(outDir, 'manifest.json'))) {
  syncViewerHtml(repoRoot, outDir);
}

let baselineFailed = false;
if (opts.saveBaseline) {
  const manifest = loadManifest(outDir);
  if (!failed && manifest && manifest.errors.length === 0 && Object.keys(manifest.shots).length > 0) {
    const b = saveBaseline(outDir);
    console.log(`Saved baseline (${Object.keys(b.shots).length} shots) to ${path.join(outDir, 'baseline')}`);
  } else {
    console.error('Refusing --save-baseline because the manifest still has capture errors.');
    baselineFailed = true;
  }
}

if (opts.bundle && fs.existsSync(path.join(outDir, 'manifest.json'))) {
  const r = spawnSync(process.execPath, [path.join(here, 'bundle.mjs'), '--dir', outDir], { cwd: repoRoot, stdio: 'inherit' });
  if (r.status !== 0) failed = true;
}

if (opts.serve) {
  spawnSync(process.execPath, [path.join(here, 'serve.mjs'), '--dir', outDir], { cwd: repoRoot, stdio: 'inherit' });
}

if (failed || baselineFailed) process.exit(1);
