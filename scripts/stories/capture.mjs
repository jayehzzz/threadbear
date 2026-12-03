#!/usr/bin/env node
// Run cross-platform story captures and optionally save a baseline or start the local viewer.
//
// Usage:
//   node scripts/stories/capture.mjs [--platforms desktop,ios] [--themes dark,light]
//                                    [--story FILTER] [--out .stories]
//                                    [--save-baseline] [--no-build] [--local-ios] [--serve]
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadManifest, saveBaseline, syncViewerHtml } from './lib.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = fs.realpathSync(path.resolve(here, '../..'));

const opts = {
  platforms: ['desktop', 'ios'],
  themes: 'dark,light',
  story: '',
  out: path.join(repoRoot, '.stories'),
  saveBaseline: false,
  noBuild: false,
  buildHere: false,
  localIos: false,
  iosHost: '',
  serve: false,
};

const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--platforms') opts.platforms = (argv[++i] ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  else if (a === '--themes') opts.themes = argv[++i] ?? 'dark,light';
  else if (a === '--story') opts.story = argv[++i] ?? '';
  else if (a === '--out') opts.out = path.resolve(argv[++i] ?? '');
  else if (a === '--save-baseline') opts.saveBaseline = true;
  else if (a === '--no-build') opts.noBuild = true;
  else if (a === '--build-here') opts.buildHere = true;
  else if (a === '--local-ios') opts.localIos = true;
  else if (a === '--ios-host') opts.iosHost = argv[++i] ?? '';
  else if (a === '--serve') opts.serve = true;
  else if (a === '-h' || a === '--help') {
    console.log(`Usage: node scripts/stories/capture.mjs [--platforms desktop,ios] [--themes dark,light] [--story FILTER] [--out DIR] [--save-baseline] [--no-build] [--local-ios] [--ios-host HOST] [--serve]`);
    process.exit(0);
  } else {
    console.error(`Unknown option: ${a}`);
    process.exit(2);
  }
}

let failed = false;

for (const platform of opts.platforms) {
  if (platform === 'desktop') {
    const args = [path.join(here, 'capture-desktop.mjs'), '--out', opts.out, '--themes', opts.themes];
    if (opts.story) args.push('--story', opts.story);
    if (opts.noBuild) args.push('--no-build');
    if (opts.buildHere) args.push('--build-here');
    const r = spawnSync(process.execPath, args, { cwd: repoRoot, stdio: 'inherit' });
    if (r.status !== 0) failed = true;
  } else if (platform === 'ios') {
    const args = [path.join(here, 'capture-ios.mjs'), '--out', opts.out, '--themes', opts.themes];
    if (opts.story) args.push('--story', opts.story);
    if (opts.localIos) args.push('--local');
    if (opts.iosHost) args.push('--host', opts.iosHost);
    const r = spawnSync(process.execPath, args, { cwd: repoRoot, stdio: 'inherit' });
    if (r.status !== 0) failed = true;
  } else if (platform === 'android' || platform === 'web') {
    console.log(`Skipping ${platform}: capture script not added yet (shown as "Not captured yet" in viewer).`);
  } else {
    console.error(`Unknown platform: ${platform}`);
    process.exit(2);
  }
}

syncViewerHtml(repoRoot, opts.out);

let baselineFailed = false;
if (opts.saveBaseline) {
  const manifest = loadManifest(opts.out);
  if (!failed && manifest && manifest.errors.length === 0 && Object.keys(manifest.shots).length > 0) {
    const b = saveBaseline(opts.out);
    console.log(`Saved baseline (${Object.keys(b.shots).length} shots) to ${path.join(opts.out, 'baseline')}`);
  } else {
    console.error('Refusing --save-baseline because the manifest still has capture errors.');
    baselineFailed = true;
  }
}

if (opts.serve) {
  spawnSync(process.execPath, [path.join(here, 'serve.mjs'), '--dir', opts.out], { cwd: repoRoot, stdio: 'inherit' });
}

if (failed || baselineFailed) process.exit(1);
