#!/usr/bin/env node
// Capture real Android (Jetpack Compose) screenshots for every supported story in
// shared/stories/catalog.json. Offloads to a Mac build host in runner.json's
// updateBuildHosts when configured (never silently falling back to local Android
// emulator unless --local is passed or no build hosts are configured).
//
// Usage:
//   node scripts/stories/capture-android.mjs [--out .stories] [--themes dark,light]
//                                            [--story <id-or-prefix>] [--host <ssh-host> | --local]
//                                            [--avd NAME] [--save-baseline]
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildCapturedShot,
  captureSourceSnapshot,
  configuredBuildHosts,
  filterStories,
  loadBaseline,
  loadCatalog,
  mergePlatformCaptures,
  parseThemes,
  pickRemoteHost,
  resolveAndroidAppId,
  saveBaseline,
  shotRelativePath,
  storySlug,
  syncViewerHtml,
} from './lib.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = fs.realpathSync(path.resolve(here, '../..'));

function parseArgs(argv) {
  const opts = {
    out: path.join(repoRoot, '.stories'),
    themes: 'dark,light',
    story: '',
    host: process.env.THREADBEAR_STORIES_ANDROID_HOST ?? '',
    local: false,
    avd: process.env.TB_ANDROID_AVD ?? '',
    saveBaseline: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out') opts.out = path.resolve(argv[++i] ?? '');
    else if (a === '--themes') opts.themes = argv[++i] ?? 'dark,light';
    else if (a === '--story') opts.story = argv[++i] ?? '';
    else if (a === '--host') opts.host = argv[++i] ?? '';
    else if (a === '--local') opts.local = true;
    else if (a === '--avd') opts.avd = argv[++i] ?? '';
    else if (a === '--save-baseline') opts.saveBaseline = true;
    else if (a === '-h' || a === '--help') {
      console.log('Usage: node scripts/stories/capture-android.mjs [--out DIR] [--themes dark,light] [--story FILTER] [--host SSH_HOST | --local] [--avd NAME] [--save-baseline]');
      process.exit(0);
    } else {
      console.error(`Unknown option: ${a}`);
      process.exit(2);
    }
  }
  return opts;
}

function canRunAndroidOnHost(host) {
  const probe = `
    AND="\${THREADBEAR_STORIES_ANDROID:-\${THREADBEAR_PARITY_ANDROID:-/Volumes/TinkerSSD/android-parity}}"
    EMU="$AND/sdk/emulator/emulator"
    [ -x "$EMU" ] || EMU="\${ANDROID_HOME:-\$HOME/Library/Android/sdk}/emulator/emulator"
    [ -x "$EMU" ] && ls "$HOME"/.cache/convex/binaries/*/convex-local-backend >/dev/null 2>&1 && echo OK
  `;
  const r = spawnSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', host, probe], { encoding: 'utf8' });
  return r.status === 0 && r.stdout.includes('OK');
}

function shellQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

const opts = parseArgs(process.argv.slice(2));
const catalog = loadCatalog(repoRoot);
const themes = parseThemes(opts.themes);
const appId = resolveAndroidAppId(repoRoot);
const allSupportedAndroid = catalog.stories.filter((s) => s.platforms.android.status === 'supported');
const matching = filterStories(catalog, opts.story).filter((s) => s.platforms.android.status === 'supported');

if (matching.length === 0) {
  console.log('No supported Android stories matched.');
  process.exit(0);
}
const sourceSnapshot = captureSourceSnapshot(repoRoot, 'android');
const isPartial = matching.length < allSupportedAndroid.length || themes.length < catalog.themes.length;

const jobs = [];
for (const theme of themes) {
  for (const story of matching) {
    const recipe = story.platforms.android;
    jobs.push({
      storyId: story.id,
      slug: storySlug(story.id),
      theme,
      session: recipe.session ?? 'seeded',
      screen: recipe.screen,
      ...(recipe.threadId ? { threadId: recipe.threadId } : {}),
      ...(recipe.unpaired ? { unpaired: true } : {}),
      ...(recipe.draftText ? { draftText: recipe.draftText } : {}),
      ...(recipe.waitFor ? { waitFor: recipe.waitFor } : {}),
    });
  }
}

const remoteHost = pickRemoteHost({
  label: 'Android',
  requirement: 'Android emulator and convex-local-backend',
  host: opts.host || undefined,
  local: opts.local,
  configuredHosts: configuredBuildHosts(),
  probeHost: canRunAndroidOnHost,
});

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-android-stories-'));
const stagingOut = path.join(tmpDir, 'out');
fs.mkdirSync(stagingOut, { recursive: true });
const jobsFile = path.join(tmpDir, 'jobs.json');
fs.writeFileSync(jobsFile, JSON.stringify(jobs, null, 2));

const captured = [];
const errors = [];

try {
  if (remoteHost) {
    const key = crypto.createHash('sha1').update(repoRoot).digest('hex').slice(0, 10);
    const probe = spawnSync(
      'ssh',
      [
        '-o',
        'BatchMode=yes',
        '-o',
        'ConnectTimeout=10',
        remoteHost,
        `if [ -d /Volumes/TinkerSSD ] && [ -w /Volumes/TinkerSSD ]; then echo /Volumes/TinkerSSD/threadbear-stories-android/${key}; else echo "$HOME/.cache/threadbear-stories-android/${key}"; fi`,
      ],
      { encoding: 'utf8' },
    );
    if (probe.status !== 0) {
      throw new Error(`Could not connect to Android build host ${remoteHost}: ${probe.stderr}`);
    }
    const remoteBase = probe.stdout.trim();
    const remoteSrc = `${remoteBase}/src`;
    const remoteOut = `${remoteBase}/out`;
    const remoteJobs = `${remoteBase}/jobs.json`;
    const avdName = opts.avd || `tb-stories-${key.slice(0, 8)}`;

    console.log(`Capturing ${jobs.length} Android shots on ${remoteHost} (${avdName}, ${remoteBase})...`);

    const mk = spawnSync(
      'ssh',
      [
        '-o',
        'ServerAliveInterval=30',
        remoteHost,
        `mkdir -p ${shellQuote(remoteSrc)} ${shellQuote(remoteOut)} ${shellQuote(`${remoteSrc}/scripts/stories`)} ${shellQuote(`${remoteSrc}/runner/scripts`)} ${shellQuote(`${remoteSrc}/runner/src`)}`,
      ],
      { encoding: 'utf8' },
    );
    if (mk.status !== 0) throw new Error(`Remote mkdir failed: ${mk.stderr}`);

    const syncPairs = [
      ['android-native/', `${remoteHost}:${remoteSrc}/android-native/`],
      ['convex/', `${remoteHost}:${remoteSrc}/convex/`],
      ['shared/', `${remoteHost}:${remoteSrc}/shared/`],
      ['vendor/', `${remoteHost}:${remoteSrc}/vendor/`],
      ['runner/src/', `${remoteHost}:${remoteSrc}/runner/src/`],
      ['runner/scripts/find-node.sh', `${remoteHost}:${remoteSrc}/runner/scripts/find-node.sh`],
      ['scripts/stories/', `${remoteHost}:${remoteSrc}/scripts/stories/`],
      ['package.json', `${remoteHost}:${remoteSrc}/package.json`],
      ['package-lock.json', `${remoteHost}:${remoteSrc}/package-lock.json`],
      [jobsFile, `${remoteHost}:${remoteJobs}`],
    ];
    for (const [srcRel, dst] of syncPairs) {
      const src = path.isAbsolute(srcRel) ? srcRel : path.join(repoRoot, srcRel);
      const r = spawnSync(
        'rsync',
        [
          '-az',
          '--delete',
          '--exclude=build/',
          '--exclude=.gradle/',
          '--exclude=node_modules/',
          '--exclude=*.apk',
          src,
          dst,
        ],
        { encoding: 'utf8' },
      );
      if (r.status !== 0) throw new Error(`rsync ${srcRel} failed: ${r.stderr}`);
    }

    const remoteCmd = [
      `chmod +x ${shellQuote(`${remoteSrc}/scripts/stories/android-emu-runner.sh`)} ${shellQuote(`${remoteSrc}/android-native/build.sh`)} ${shellQuote(`${remoteSrc}/android-native/gradlew`)}`,
      `rm -rf ${shellQuote(remoteOut)} && mkdir -p ${shellQuote(remoteOut)}`,
      `RUNNER=(env TB_STORIES_REMOTE=1 bash ${shellQuote(`${remoteSrc}/scripts/stories/android-emu-runner.sh`)} ${shellQuote(remoteSrc)} ${shellQuote(remoteJobs)} ${shellQuote(remoteOut)} ${shellQuote(appId)} ${shellQuote(avdName)})`,
      `if [ -x "$HOME/.local/bin/heavy" ]; then "$HOME/.local/bin/heavy" "\${RUNNER[@]}"; else "\${RUNNER[@]}"; fi`,
    ].join(' && ');

    const run = spawnSync('ssh', ['-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=4', remoteHost, remoteCmd], {
      stdio: 'inherit',
    });
    if (run.status !== 0) {
      throw new Error(`Remote Android capture failed on ${remoteHost} (exit ${run.status})`);
    }

    const pull = spawnSync('rsync', ['-az', `${remoteHost}:${remoteOut}/`, `${stagingOut}/`], { encoding: 'utf8' });
    if (pull.status !== 0) throw new Error(`Failed to copy Android screenshots from ${remoteHost}: ${pull.stderr}`);
  } else {
    const key = crypto.createHash('sha1').update(repoRoot).digest('hex').slice(0, 8);
    const avdName = opts.avd || `tb-stories-${key}`;
    console.log(`Capturing ${jobs.length} Android shots locally (${avdName})...`);
    const run = spawnSync(
      'bash',
      [path.join(repoRoot, 'scripts', 'stories', 'android-emu-runner.sh'), repoRoot, jobsFile, stagingOut, appId, avdName],
      { cwd: repoRoot, stdio: 'inherit' },
    );
    if (run.status !== 0) {
      throw new Error(`Local Android capture failed (exit ${run.status})`);
    }
  }

  const runnerResults = new Map();
  const resultsPath = path.join(stagingOut, 'results.json');
  if (fs.existsSync(resultsPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(resultsPath, 'utf8'));
      if (Array.isArray(parsed)) {
        for (const entry of parsed) {
          runnerResults.set(`${entry.theme}:${entry.storyId}`, entry);
        }
      }
    } catch {
      // Missing or malformed results handled per job below.
    }
  }

  const baseline = loadBaseline(opts.out);
  for (const job of jobs) {
    const rel = shotRelativePath('android', job.theme, job.storyId, 'shots');
    const full = path.join(opts.out, rel);
    const staged = path.join(stagingOut, job.theme, `${job.slug}.png`);
    const res = runnerResults.get(`${job.theme}:${job.storyId}`);
    if (res?.ok === true && fs.existsSync(staged)) {
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.copyFileSync(staged, full);
      const shot = buildCapturedShot(opts.out, 'android', job.theme, job.storyId, baseline, undefined, sourceSnapshot);
      captured.push(shot);
      console.log(`  ok   android  ${job.theme.padEnd(5)}  ${job.storyId} (${shot.width ?? '?'}x${shot.height ?? '?'}${shot.baselineDiff !== 'no-baseline' ? `, ${shot.baselineDiff}` : ''})`);
    } else {
      fs.rmSync(full, { force: true });
      const message = res?.error || `capture did not succeed for ${rel}`;
      errors.push({
        storyId: job.storyId,
        platform: 'android',
        theme: job.theme,
        error: message,
        at: new Date().toISOString(),
      });
      console.error(`  fail android  ${job.theme.padEnd(5)}  ${job.storyId}: ${message}`);
    }
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

const merged = mergePlatformCaptures(opts.out, catalog, 'android', {
  host: remoteHost || os.hostname(),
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

console.log(`Android capture done: ${captured.length} captured, ${errors.length} failed.`);
if (errors.length > 0 || baselineFailed) process.exit(1);
