#!/usr/bin/env node
// Capture real Mac (GPUI) screenshots for every supported story in shared/stories/catalog.json.
// Drives desktop/scripts/dev-app.sh --mock headlessly so it never steals focus or touches real data.
//
// Usage:
//   node scripts/stories/capture-desktop.mjs [--out .stories] [--themes dark,light]
//                                            [--story <id-or-prefix>] [--size 1280x820]
//                                            [--no-build] [--build-here] [--save-baseline]
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildCapturedShot,
  captureSourceSnapshot,
  filterStories,
  loadBaseline,
  loadCatalog,
  mergePlatformCaptures,
  parseThemes,
  saveBaseline,
  shotRelativePath,
  storySlug,
  syncViewerHtml,
} from './lib.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = fs.realpathSync(path.resolve(here, '../..'));
const devApp = path.join(repoRoot, 'desktop', 'scripts', 'dev-app.sh');

function parseArgs(argv) {
  const opts = {
    out: path.join(repoRoot, '.stories'),
    themes: 'dark,light',
    story: '',
    size: '',
    noBuild: false,
    buildHere: false,
    saveBaseline: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out') opts.out = path.resolve(argv[++i] ?? '');
    else if (a === '--themes') opts.themes = argv[++i] ?? 'dark,light';
    else if (a === '--story') opts.story = argv[++i] ?? '';
    else if (a === '--size') opts.size = argv[++i] ?? '';
    else if (a === '--no-build') opts.noBuild = true;
    else if (a === '--build-here') opts.buildHere = true;
    else if (a === '--save-baseline') opts.saveBaseline = true;
    else if (a === '-h' || a === '--help') {
      console.log(`Usage: node scripts/stories/capture-desktop.mjs [--out DIR] [--themes dark,light] [--story FILTER] [--size WxH] [--no-build] [--build-here] [--save-baseline]`);
      process.exit(0);
    } else {
      console.error(`Unknown option: ${a}`);
      process.exit(2);
    }
  }
  return opts;
}

function runDevApp(args, { allowFail = false, inherit = false } = {}) {
  const res = spawnSync(devApp, args, {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: inherit ? 'inherit' : 'pipe',
    maxBuffer: 10 * 1024 * 1024,
  });
  if (res.status !== 0 && !allowFail) {
    const msg = `${res.stderr ?? ''}\n${res.stdout ?? ''}`.trim();
    throw new Error(`dev-app.sh ${args.join(' ')} failed (${res.status}): ${msg}`);
  }
  return res;
}

const opts = parseArgs(process.argv.slice(2));
const catalog = loadCatalog(repoRoot);
const themes = parseThemes(opts.themes);
const desktopInfo = catalog.platforms.find((p) => p.id === 'desktop');
const size = opts.size || desktopInfo?.defaultSize || '1280x820';

const allSupportedDesktop = catalog.stories.filter((s) => s.platforms.desktop.status === 'supported');
const matching = filterStories(catalog, opts.story).filter((s) => s.platforms.desktop.status === 'supported');
if (matching.length === 0) {
  console.log('No supported desktop stories matched.');
  process.exit(0);
}
const sourceSnapshot = captureSourceSnapshot(repoRoot, 'desktop');
const isPartial = matching.length < allSupportedDesktop.length || themes.length < catalog.themes.length;

// Group by mock session ("mock" vs "empty") so we build once and minimize app launches.
const bySession = new Map();
for (const story of matching) {
  const session = story.platforms.desktop.session ?? 'mock';
  const list = bySession.get(session) ?? [];
  list.push(story);
  bySession.set(session, list);
}

const baseline = loadBaseline(opts.out);
const stagedCaptures = [];
const captured = [];
const errors = [];
let builtOnce = opts.noBuild;

// Stage desktop screenshots into a temp directory so an app crash, start error,
// or theme-switch failure never deletes or overwrites live PNGs ahead of manifest.json.
const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-desktop-stories-'));

try {
  for (const [session, stories] of bySession.entries()) {
    const id = `stories-${session}-${process.pid}`.slice(0, 38);
    const emptyDir = session === 'empty' ? fs.mkdtempSync(path.join(os.tmpdir(), 'tb-stories-empty-')) : null;
    const startArgs = ['start', '--mock', '--appearance', themes[0], '--size', size, '--id', id];
    if (emptyDir) startArgs.push('--fixtures', emptyDir);
    if (builtOnce) startArgs.push('--no-build');
    else if (opts.buildHere) startArgs.push('--build-here');

    console.log(`Starting headless GPUI app (${session}, ${stories.length} stories, ${themes.join('/')})...`);
    try {
      runDevApp(startArgs, { inherit: true });
      builtOnce = true;
      let currentSize = size;

      for (const theme of themes) {
        runDevApp(['do', JSON.stringify({ cmd: 'appearance', mode: theme }), '--id', id]);
        for (const story of stories) {
          const recipe = story.platforms.desktop;
          const staged = path.join(stagingDir, theme, `${storySlug(story.id)}.png`);
          fs.mkdirSync(path.dirname(staged), { recursive: true });
          try {
            const targetSize = recipe.size || size;
            if (targetSize !== currentSize) {
              const [w, h] = targetSize.split('x').map(Number);
              if (Number.isFinite(w) && Number.isFinite(h)) {
                runDevApp(['do', JSON.stringify({ cmd: 'resize', w, h }), '--id', id]);
                currentSize = targetSize;
              }
            }
            const stepArgs = recipe.steps.map((step) => JSON.stringify(step));
            runDevApp(['do', ...stepArgs, '--id', id]);
            runDevApp(['shot', staged, '--id', id]);
            stagedCaptures.push({ storyId: story.id, theme, staged });
          } catch (err) {
            fs.rmSync(staged, { force: true });
            const message = err instanceof Error ? err.message : String(err);
            errors.push({ storyId: story.id, platform: 'desktop', theme, error: message, at: new Date().toISOString() });
            console.error(`  fail desktop  ${theme.padEnd(5)}  ${story.id}: ${message}`);
          } finally {
            if (recipe.cleanup?.length) {
              runDevApp(['do', ...recipe.cleanup.map((step) => JSON.stringify(step)), '--id', id], { allowFail: true });
            }
          }
        }
      }
    } finally {
      runDevApp(['stop', '--id', id], { allowFail: true });
      if (emptyDir) fs.rmSync(emptyDir, { recursive: true, force: true });
    }
  }

  // Commit staged captures and removals only once all sessions completed cleanly.
  for (const item of stagedCaptures) {
    const rel = shotRelativePath('desktop', item.theme, item.storyId, 'shots');
    const dest = path.join(opts.out, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(item.staged, dest);
    const shot = buildCapturedShot(opts.out, 'desktop', item.theme, item.storyId, baseline, undefined, sourceSnapshot);
    captured.push(shot);
    console.log(`  ok   desktop  ${item.theme.padEnd(5)}  ${item.storyId} (${shot.width ?? '?'}x${shot.height ?? '?'}${shot.baselineDiff !== 'no-baseline' ? `, ${shot.baselineDiff}` : ''})`);
  }
  for (const err of errors) {
    const dest = path.join(opts.out, shotRelativePath('desktop', err.theme, err.storyId, 'shots'));
    fs.rmSync(dest, { force: true });
  }
} finally {
  fs.rmSync(stagingDir, { recursive: true, force: true });
}

const merged = mergePlatformCaptures(opts.out, catalog, 'desktop', {
  host: os.hostname(),
  themes,
  shots: captured,
  errors,
  attemptedStoryIds: matching.map((s) => s.id),
  source: sourceSnapshot,
  partial: isPartial,
});
syncViewerHtml(repoRoot, opts.out);

let baselineFailed = false;
if (opts.saveBaseline) {
  if (errors.length === 0 && merged.errors.length === 0 && captured.length > 0) {
    const b = saveBaseline(opts.out);
    console.log(`Saved baseline (${Object.keys(b.shots).length} shots) to ${path.join(opts.out, 'baseline')}`);
  } else {
    console.error('Refusing --save-baseline because the manifest still has capture errors.');
    baselineFailed = true;
  }
}

console.log(`Desktop capture done: ${captured.length} captured, ${errors.length} failed.`);
if (errors.length > 0 || baselineFailed) process.exit(1);
