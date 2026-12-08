// Drives a booted Android emulator with the debug APK installed to capture every
// story in jobs.json, starting throwaway local Convex backends per session
// ("seeded" vs "empty"), writing <out>/<theme>/<slug>.png and <out>/results.json.
//
//   node scripts/stories/android-emu-drive.mjs <adb> <serial> <repo-root> <jobs.json> <out-dir> <app-id>
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { startLocalConvex } from './local-convex.mjs';

const [adb, serial, repoRoot, jobsFile, outDir, appId] = process.argv.slice(2);
if (!adb || !serial || !repoRoot || !jobsFile || !outDir || !appId) {
  console.error('Usage: android-emu-drive.mjs <adb> <serial> <repo-root> <jobs.json> <out-dir> <app-id>');
  process.exit(2);
}

const jobs = JSON.parse(fs.readFileSync(jobsFile, 'utf8'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const runAdb = (args, opts = {}) =>
  execFileSync(adb, ['-s', serial, ...args], { timeout: 30_000, maxBuffer: 64 << 20, ...opts });

const entityMap = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unescapeXml = (s) =>
  s.replace(/&(#x?[0-9a-f]+|\w+);/gi, (m, e) =>
    e[0] === '#'
      ? String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1)))
      : (entityMap[e] ?? m),
  );

function dumpUiXml() {
  try {
    runAdb(['shell', 'uiautomator', 'dump', '/sdcard/tb-stories-ui.xml'], { stdio: 'ignore' });
    const xml = runAdb(['exec-out', 'cat', '/sdcard/tb-stories-ui.xml'], { encoding: 'utf8' });
    // Dismiss "System UI isn't responding" dialog if the emulator slowed down under load.
    if (/isn(?:'|&apos;|&#39;)t responding/.test(xml)) {
      const waitBtn = xml.match(/text="Wait"[^>]*bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/);
      if (waitBtn) {
        const [x1, y1, x2, y2] = waitBtn.slice(1).map(Number);
        runAdb(['shell', 'input', 'tap', String((x1 + x2) >> 1), String((y1 + y2) >> 1)], { stdio: 'ignore' });
        return '';
      }
    }
    return xml;
  } catch {
    return '';
  }
}

function extractScreenText(xml) {
  return [...xml.matchAll(/\s(?:text|content-desc)=(?:"([^"]*)"|'([^']*)')/g)]
    .map((m) => unescapeXml(m[1] ?? m[2] ?? ''))
    .filter(Boolean)
    .join('\n');
}

function findNodeCenter(xml, matcher) {
  const nodes = xml.match(/<node\b[^>]*>/g) ?? [];
  for (const node of nodes) {
    if (!matcher(node)) continue;
    const m = node.match(/bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/);
    if (m) {
      const [x1, y1, x2, y2] = m.slice(1).map(Number);
      return { x: (x1 + x2) >> 1, y: (y1 + y2) >> 1 };
    }
  }
  return null;
}

async function waitForText(needle, timeoutMs = 22_000) {
  const until = Date.now() + timeoutMs;
  const target = needle.toLowerCase();
  while (Date.now() < until) {
    const xml = dumpUiXml();
    const text = extractScreenText(xml);
    if (text.toLowerCase().includes(target)) return { ok: true, xml, text };
    await sleep(1000);
  }
  return { ok: false, xml: '', text: '' };
}

function inputTextEscaped(text) {
  // adb shell input text expects %s for spaces and escaped shell metacharacters.
  const escaped = text
    .replace(/\\/g, '\\\\')
    .replace(/ /g, '%s')
    .replace(/([()<>|;&*~$`"'])/g, '\\$1');
  runAdb(['shell', 'input', 'text', escaped], { stdio: 'ignore' });
}

function setTheme(theme) {
  runAdb(['shell', 'cmd', 'uimode', 'night', theme === 'dark' ? 'yes' : 'no'], { stdio: 'ignore' });
}

function startMainActivity(extras = []) {
  runAdb(['shell', 'am', 'start', '-S', '-W', '-n', `${appId}/.MainActivity`, ...extras], { stdio: 'ignore' });
}

// Group jobs by backend session ("seeded" vs "empty").
const bySession = new Map();
for (const job of jobs) {
  const session = job.session || 'seeded';
  const list = bySession.get(session) ?? [];
  list.push(job);
  bySession.set(session, list);
}

const results = [];

for (const [session, sessionJobs] of bySession.entries()) {
  const backend = await startLocalConvex(repoRoot, { empty: session === 'empty', serveCommands: true });
  try {
    runAdb(['reverse', `tcp:${backend.port}`, `tcp:${backend.port}`], { stdio: 'ignore' });

    // Group within session by theme to avoid redundant uimode flips.
    let currentTheme = null;
    let pairedForSession = false;

    const ensurePaired = async () => {
      if (pairedForSession) return;
      startMainActivity(['--es', 'parityUrl', backend.url, '--es', 'parityToken', backend.seed.token]);
      await sleep(3500);
      pairedForSession = true;
    };

    for (const job of sessionJobs) {
      if (job.theme !== currentTheme) {
        setTheme(job.theme);
        await sleep(800);
        currentTheme = job.theme;
      }

      const dest = path.join(outDir, job.theme, `${job.slug}.png`);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.rmSync(dest, { force: true });

      try {
        if (job.screen === 'pair') {
          runAdb(['shell', 'pm', 'clear', appId], { stdio: 'ignore' });
          pairedForSession = false;
          startMainActivity();
          await sleep(2500);
        } else if (job.screen === 'inbox') {
          startMainActivity(['--es', 'parityUrl', backend.url, '--es', 'parityToken', backend.seed.token]);
          pairedForSession = true;
          await sleep(3500);
        } else if (job.screen === 'thread') {
          await ensurePaired();
          startMainActivity([
            '--es', 'parityUrl', backend.url,
            '--es', 'parityToken', backend.seed.token,
            '--es', 'threadId', job.threadId,
          ]);
          await sleep(3500);
        } else if (job.screen === 'new-thread') {
          startMainActivity(['--es', 'parityUrl', backend.url, '--es', 'parityToken', backend.seed.token]);
          pairedForSession = true;
          await sleep(3000);
          let pt = null;
          for (let tries = 0; tries < 8 && !pt; tries++) {
            const xml = dumpUiXml();
            pt = findNodeCenter(xml, (n) => /content-desc="New thread"/.test(n));
            if (!pt) await sleep(800);
          }
          if (!pt) throw new Error('Could not find New thread button in inbox accessibility tree');
          runAdb(['shell', 'input', 'tap', String(pt.x), String(pt.y)], { stdio: 'ignore' });
          await sleep(1800);
          if (job.draftText) {
            const xml = dumpUiXml();
            const field =
              findNodeCenter(xml, (n) => /What should it do\?/.test(n)) ||
              findNodeCenter(xml, (n) => /class="android\.widget\.EditText"/.test(n));
            if (field) {
              runAdb(['shell', 'input', 'tap', String(field.x), String(field.y)], { stdio: 'ignore' });
              await sleep(600);
              inputTextEscaped(job.draftText);
              await sleep(1000);
            }
          }
        } else if (job.screen === 'slash') {
          await ensurePaired();
          startMainActivity([
            '--es', 'parityUrl', backend.url,
            '--es', 'parityToken', backend.seed.token,
            '--es', 'threadId', job.threadId,
          ]);
          await sleep(3500);
          let field = null;
          for (let tries = 0; tries < 8 && !field; tries++) {
            const xml = dumpUiXml();
            field =
              findNodeCenter(xml, (n) => /text="Reply"/.test(n) || /hint="Reply"/.test(n)) ||
              findNodeCenter(xml, (n) => /class="android\.widget\.EditText"/.test(n));
            if (!field) await sleep(800);
          }
          if (!field) throw new Error('Could not find Reply composer field in thread accessibility tree');
          runAdb(['shell', 'input', 'tap', String(field.x), String(field.y)], { stdio: 'ignore' });
          await sleep(700);
          inputTextEscaped(job.draftText || '/co');
          await sleep(2500);
        } else {
          throw new Error(`Unsupported Android screen kind: ${job.screen}`);
        }

        if (job.waitFor) {
          const waited = await waitForText(job.waitFor, 22_000);
          if (!waited.ok) {
            throw new Error(`Timed out waiting for text "${job.waitFor}" on Android`);
          }
        }
        // Let Compose animations/layout finish before snapping.
        await sleep(700);

        const png = runAdb(['exec-out', 'screencap', '-p']);
        if (!png || png.length < 1024 || png[0] !== 0x89 || png[1] !== 0x50) {
          throw new Error('adb screencap did not return a valid PNG');
        }
        fs.writeFileSync(dest, png);
        console.log(`OK ${job.theme} ${job.storyId} -> ${dest}`);
        results.push({ storyId: job.storyId, theme: job.theme, slug: job.slug, ok: true });
      } catch (err) {
        fs.rmSync(dest, { force: true });
        const message = err instanceof Error ? err.message : String(err);
        console.error(`ERROR ${job.storyId} (${job.theme}): ${message}`);
        results.push({ storyId: job.storyId, theme: job.theme, slug: job.slug, ok: false, error: message });
      }
    }
  } finally {
    try { runAdb(['reverse', '--remove', `tcp:${backend.port}`], { stdio: 'ignore' }); } catch {}
    await backend.stop();
  }
}

fs.writeFileSync(path.join(outDir, 'results.json'), `${JSON.stringify(results, null, 2)}\n`);
