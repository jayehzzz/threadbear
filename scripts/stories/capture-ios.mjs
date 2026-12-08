#!/usr/bin/env node
// Capture real iPhone (SwiftUI) screenshots for every supported story in shared/stories/catalog.json.
// Automatically offloads to a Mac in runner.json's updateBuildHosts when configured (never silently
// falling back to local Xcode/simulator unless --local is passed or no build hosts are configured).
//
// Usage:
//   node scripts/stories/capture-ios.mjs [--out .stories] [--themes dark,light]
//                                        [--story <id-or-prefix>] [--host <ssh-host> | --local]
//                                        [--sim-name NAME] [--save-baseline]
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
  pickIosHost,
  resolveIosBundleId,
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
    host: process.env.THREADBEAR_STORIES_IOS_HOST ?? '',
    local: false,
    simName: process.env.SIM_NAME ?? '',
    saveBaseline: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out') opts.out = path.resolve(argv[++i] ?? '');
    else if (a === '--themes') opts.themes = argv[++i] ?? 'dark,light';
    else if (a === '--story') opts.story = argv[++i] ?? '';
    else if (a === '--host') opts.host = argv[++i] ?? '';
    else if (a === '--local') opts.local = true;
    else if (a === '--sim-name') opts.simName = argv[++i] ?? '';
    else if (a === '--save-baseline') opts.saveBaseline = true;
    else if (a === '-h' || a === '--help') {
      console.log(`Usage: node scripts/stories/capture-ios.mjs [--out DIR] [--themes dark,light] [--story FILTER] [--host SSH_HOST | --local] [--sim-name NAME] [--save-baseline]`);
      process.exit(0);
    } else {
      console.error(`Unknown option: ${a}`);
      process.exit(2);
    }
  }
  return opts;
}

function canRunXcodeOnHost(host) {
  const r = spawnSync(
    'ssh',
    ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', host, 'uname -s && command -v xcodebuild >/dev/null && echo OK'],
    { encoding: 'utf8' },
  );
  return r.status === 0 && r.stdout.includes('Darwin') && r.stdout.includes('OK');
}

function shellQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

const opts = parseArgs(process.argv.slice(2));
const catalog = loadCatalog(repoRoot);
const themes = parseThemes(opts.themes);
const bundleId = resolveIosBundleId(repoRoot);
const allSupportedIos = catalog.stories.filter((s) => s.platforms.ios.status === 'supported');
const matching = filterStories(catalog, opts.story).filter((s) => s.platforms.ios.status === 'supported');

if (matching.length === 0) {
  console.log('No supported iOS stories matched.');
  process.exit(0);
}
const sourceSnapshot = captureSourceSnapshot(repoRoot, 'ios');
const isPartial = matching.length < allSupportedIos.length || themes.length < catalog.themes.length;

const jobs = [];
for (const theme of themes) {
  for (const story of matching) {
    const recipe = story.platforms.ios;
    jobs.push({
      storyId: story.id,
      slug: storySlug(story.id),
      theme,
      unpaired: Boolean(recipe.unpaired),
      args: recipe.args,
      waitSeconds: recipe.waitSeconds ?? 4.5,
    });
  }
}

const remoteHost = pickIosHost({
  host: opts.host || undefined,
  local: opts.local,
  configuredHosts: configuredBuildHosts(),
  probeHost: canRunXcodeOnHost,
});

const iosShotsDir = path.join(opts.out, 'shots', 'ios');
fs.mkdirSync(iosShotsDir, { recursive: true });

// Stage captures into a temp directory so a build or transport error leaves existing
// screenshots and manifest.json intact instead of deleting files before updating the manifest.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-ios-stories-'));
const stagingOut = path.join(tmpDir, 'out');
fs.mkdirSync(stagingOut, { recursive: true });
const jobsFile = path.join(tmpDir, 'jobs.json');
fs.writeFileSync(jobsFile, JSON.stringify(jobs, null, 2));

const captured = [];
const errors = [];

try {
  if (remoteHost) {
    const key = crypto.createHash('sha1').update(repoRoot).digest('hex').slice(0, 10);
    // Prefer /Volumes/TinkerSSD when present on the remote host so its boot drive stays free.
    const probe = spawnSync(
      'ssh',
      [
        '-o',
        'BatchMode=yes',
        '-o',
        'ConnectTimeout=10',
        remoteHost,
        `if [ -d /Volumes/TinkerSSD ] && [ -w /Volumes/TinkerSSD ]; then echo /Volumes/TinkerSSD/threadbear-stories/${key}; else echo "$HOME/.cache/threadbear-stories/${key}"; fi`,
      ],
      { encoding: 'utf8' },
    );
    if (probe.status !== 0) {
      throw new Error(`Could not connect to iOS build host ${remoteHost}: ${probe.stderr}`);
    }
    const remoteBase = probe.stdout.trim();
    const remoteSrc = `${remoteBase}/src`;
    const remoteOut = `${remoteBase}/out`;
    const remoteDd = `${remoteBase}/dd`;
    const remoteJobs = `${remoteBase}/jobs.json`;

    // Unique simulator per checkout so concurrent worktree runs under heavy never collide.
    const slotTag = path.basename(repoRoot).replace(/[^A-Za-z0-9._-]/g, '');
    const simName = opts.simName || `Threadbear Stories ${slotTag || key}-${key.slice(0, 6)}`;
    console.log(`Capturing ${jobs.length} iPhone shots on ${remoteHost} (${simName}, ${remoteBase})...`);

    const mk = spawnSync(
      'ssh',
      ['-o', 'ServerAliveInterval=30', remoteHost, `mkdir -p ${shellQuote(remoteSrc)} ${shellQuote(remoteOut)} ${shellQuote(remoteDd)} ${shellQuote(`${remoteSrc}/scripts/stories`)}`],
      { encoding: 'utf8' },
    );
    if (mk.status !== 0) throw new Error(`Remote mkdir failed: ${mk.stderr}`);

    // Sync only ios/, shared/, and the tiny helper scripts needed for the simulator build.
    const syncList = [
      ['ios/', `${remoteHost}:${remoteSrc}/ios/`],
      ['shared/', `${remoteHost}:${remoteSrc}/shared/`],
      ['scripts/one-build.sh', `${remoteHost}:${remoteSrc}/scripts/one-build.sh`],
      ['scripts/stories/ios-sim-runner.sh', `${remoteHost}:${remoteSrc}/scripts/stories/ios-sim-runner.sh`],
      [jobsFile, `${remoteHost}:${remoteJobs}`],
    ];
    for (const [srcRel, dst] of syncList) {
      const src = path.isAbsolute(srcRel) ? srcRel : path.join(repoRoot, srcRel);
      const r = spawnSync(
        'rsync',
        [
          '-az',
          '--delete',
          '--exclude=.build/',
          '--exclude=xcuserdata/',
          '--exclude=*.xcworkspace/xcuserdata/',
          src,
          dst,
        ],
        { encoding: 'utf8' },
      );
      if (r.status !== 0) throw new Error(`rsync ${srcRel} failed: ${r.stderr}`);
    }

    const remoteCmd = [
      `chmod +x ${shellQuote(`${remoteSrc}/scripts/stories/ios-sim-runner.sh`)} ${shellQuote(`${remoteSrc}/scripts/one-build.sh`)}`,
      `rm -rf ${shellQuote(remoteOut)} && mkdir -p ${shellQuote(remoteOut)}`,
      `RUNNER=(env TB_STORIES_REMOTE=1 SIM_NAME=${shellQuote(simName)} /bin/zsh ${shellQuote(`${remoteSrc}/scripts/stories/ios-sim-runner.sh`)} ${shellQuote(remoteSrc)} ${shellQuote(remoteJobs)} ${shellQuote(remoteOut)} ${shellQuote(bundleId)} ${shellQuote(remoteDd)})`,
      `if [ -x "$HOME/.local/bin/heavy" ]; then "$HOME/.local/bin/heavy" "\${RUNNER[@]}"; else "\${RUNNER[@]}"; fi`,
    ].join(' && ');

    const run = spawnSync('ssh', ['-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=4', remoteHost, remoteCmd], {
      stdio: 'inherit',
    });
    if (run.status !== 0) {
      throw new Error(`Remote iOS capture failed on ${remoteHost} (exit ${run.status})`);
    }

    const pull = spawnSync('rsync', ['-az', `${remoteHost}:${remoteOut}/`, `${stagingOut}/`], { encoding: 'utf8' });
    if (pull.status !== 0) throw new Error(`Failed to copy screenshots from ${remoteHost}: ${pull.stderr}`);
  } else {
    console.log(`Capturing ${jobs.length} iPhone shots locally (${opts.simName || 'worktree simulator'})...`);
    const env = { ...process.env };
    if (opts.simName) env.SIM_NAME = opts.simName;
    const run = spawnSync(
      '/bin/zsh',
      [path.join(repoRoot, 'scripts', 'stories', 'ios-sim-runner.sh'), repoRoot, jobsFile, stagingOut, bundleId],
      { cwd: repoRoot, env, stdio: 'inherit' },
    );
    if (run.status !== 0) {
      throw new Error(`Local iOS capture failed (exit ${run.status})`);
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
      // Missing or malformed results will be caught per job below.
    }
  }

  const baseline = loadBaseline(opts.out);
  for (const job of jobs) {
    const rel = shotRelativePath('ios', job.theme, job.storyId, 'shots');
    const full = path.join(opts.out, rel);
    const staged = path.join(stagingOut, job.theme, `${job.slug}.png`);
    const res = runnerResults.get(`${job.theme}:${job.storyId}`);
    if (res?.ok === true && fs.existsSync(staged)) {
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.copyFileSync(staged, full);
      const shot = buildCapturedShot(opts.out, 'ios', job.theme, job.storyId, baseline, undefined, sourceSnapshot);
      captured.push(shot);
      console.log(`  ok   ios      ${job.theme.padEnd(5)}  ${job.storyId} (${shot.width ?? '?'}x${shot.height ?? '?'}${shot.baselineDiff !== 'no-baseline' ? `, ${shot.baselineDiff}` : ''})`);
    } else {
      fs.rmSync(full, { force: true });
      const message = res?.error || `capture did not succeed for ${rel}`;
      errors.push({
        storyId: job.storyId,
        platform: 'ios',
        theme: job.theme,
        error: message,
        at: new Date().toISOString(),
      });
      console.error(`  fail ios      ${job.theme.padEnd(5)}  ${job.storyId}: ${message}`);
    }
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

const merged = mergePlatformCaptures(opts.out, catalog, 'ios', {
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

console.log(`iOS capture done: ${captured.length} captured, ${errors.length} failed.`);
if (errors.length > 0 || baselineFailed) process.exit(1);
