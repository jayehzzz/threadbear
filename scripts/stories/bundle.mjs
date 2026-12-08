#!/usr/bin/env node
// Builds a single self-contained HTML bundle from .stories/ (for sharing or viewing inline in Threadbear).
// Deduplicates identical assets (such as unchanged baselines) via SHA-256 aliases, embeds current
// freshness status, and optionally re-encodes via macOS `sips` so the bundle stays well under 10 MB.
//
// Usage:
//   node scripts/stories/bundle.mjs [--dir .stories] [--out .stories/gallery.html] [--max-px 1400] [--raw]
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBundlePayload, computeFreshness, injectBundleIntoViewer, loadManifest, resolveStoriesDir } from './lib.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = fs.realpathSync(path.resolve(here, '../..'));

let explicitDir = '';
let outFile = '';
let maxPx = 1400;
let rawPng = false;

const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--dir') explicitDir = argv[++i] ?? '';
  else if (argv[i] === '--out') outFile = path.resolve(argv[++i] ?? '');
  else if (argv[i] === '--max-px') maxPx = Number(argv[++i] ?? maxPx);
  else if (argv[i] === '--raw') rawPng = true;
}
const dir = resolveStoriesDir(repoRoot, explicitDir || undefined).dir;
if (!outFile) outFile = path.join(dir, 'gallery.html');

const manifest = loadManifest(dir);
if (!manifest) {
  console.error(`No manifest.json in ${dir}; capture stories first.`);
  process.exit(1);
}

const freshness = computeFreshness(repoRoot, manifest);
const viewerHtml = fs.readFileSync(path.join(here, 'viewer.html'), 'utf8');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-stories-bundle-'));
const hasSips = process.platform === 'darwin' && !rawPng && spawnSync('which', ['sips']).status === 0;

function encodeImage(relPath, data) {
  if (hasSips) {
    const safeName = relPath.replace(/[^a-zA-Z0-9._-]/g, '_');
    const inPng = path.join(tmpDir, `${safeName}.in.png`);
    const outJpg = path.join(tmpDir, `${safeName}.jpg`);
    // Write the exact hashed Buffer to a private temp file so sips encodes those exact bytes.
    fs.writeFileSync(inPng, data);
    const r = spawnSync('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '80', '-Z', String(maxPx), inPng, '--out', outJpg], {
      encoding: 'utf8',
    });
    if (r.status === 0 && fs.existsSync(outJpg)) {
      return `data:image/jpeg;base64,${fs.readFileSync(outJpg).toString('base64')}`;
    }
  }
  return `data:image/png;base64,${data.toString('base64')}`;
}

let bundle;
try {
  bundle = buildBundlePayload(dir, manifest, encodeImage, freshness);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

const injected = injectBundleIntoViewer(viewerHtml, bundle);
fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, injected);
const mb = (fs.statSync(outFile).size / (1024 * 1024)).toFixed(2);
const aliasCount = Object.keys(bundle.aliases).length;
console.log(`Wrote ${outFile} (${Object.keys(bundle.assets).length} unique images${aliasCount ? `, ${aliasCount} deduplicated` : ''}, ${mb} MB)`);
