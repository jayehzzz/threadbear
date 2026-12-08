#!/usr/bin/env node
// Capture real Web (React) screenshots for every supported story in shared/stories/catalog.json.
// Starts a throwaway local Convex backend, builds & serves web/ with Vite, and drives headless
// Chrome via Node 24's built-in WebSocket CDP (zero Puppeteer/Playwright deps).
//
// Usage:
//   node scripts/stories/capture-web.mjs [--out .stories] [--themes dark,light]
//                                        [--story <id-or-prefix>] [--size 1280x820]
//                                        [--save-baseline]
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildCapturedShot,
  captureSourceSnapshot,
  decodeRequestPath,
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
import { startLocalConvex } from './local-convex.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = fs.realpathSync(path.resolve(here, '../..'));

function parseArgs(argv) {
  const opts = {
    out: path.join(repoRoot, '.stories'),
    themes: 'dark,light',
    story: '',
    size: '',
    saveBaseline: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out') opts.out = path.resolve(argv[++i] ?? '');
    else if (a === '--themes') opts.themes = argv[++i] ?? 'dark,light';
    else if (a === '--story') opts.story = argv[++i] ?? '';
    else if (a === '--size') opts.size = argv[++i] ?? '';
    else if (a === '--save-baseline') opts.saveBaseline = true;
    else if (a === '-h' || a === '--help') {
      console.log('Usage: node scripts/stories/capture-web.mjs [--out DIR] [--themes dark,light] [--story FILTER] [--size WxH] [--save-baseline]');
      process.exit(0);
    } else {
      console.error(`Unknown option: ${a}`);
      process.exit(2);
    }
  }
  return opts;
}

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p)) ?? null;
}

async function waitFor(fn, timeoutMs, label) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function connectCdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let nextId = 1;
  const pending = new Map();
  ws.onmessage = (event) => {
    const msg = JSON.parse(String(event.data));
    const entry = msg.id && pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    if (msg.error) entry.reject(new Error(msg.error.message));
    else entry.resolve(msg.result);
  };
  return new Promise((resolve, reject) => {
    ws.onerror = () => reject(new Error(`Could not connect to Chrome CDP at ${wsUrl}`));
    ws.onopen = () =>
      resolve({
        send: (method, params = {}) =>
          new Promise((res, rej) => {
            const id = nextId++;
            pending.set(id, { resolve: res, reject: rej });
            ws.send(JSON.stringify({ id, method, params }));
          }),
        close: () => ws.close(),
      });
  });
}

const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
};

async function startWebServer(convexUrl, buildDir) {
  const buildArgs = ['vite', 'build', '--config', 'web/vite.config.ts', '--outDir', buildDir, '--emptyOutDir'];
  const buildCmd = process.platform === 'darwin' ? 'taskpolicy' : 'npx';
  const fullBuildArgs = process.platform === 'darwin' ? ['-b', 'npx', ...buildArgs] : buildArgs;
  const built = spawnSync(buildCmd, fullBuildArgs, {
    cwd: repoRoot,
    env: { ...process.env, VITE_CONVEX_URL: convexUrl },
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
  });
  if (built.status !== 0) {
    throw new Error(`Vite build for web/ failed:\n${built.stderr}\n${built.stdout}`);
  }

  const resolvedBuild = path.resolve(buildDir);
  const indexHtml = path.join(resolvedBuild, 'index.html');
  const server = http.createServer((req, res) => {
    const pathname = decodeRequestPath(req.url);
    if (pathname === null) {
      res.writeHead(400);
      res.end('Bad Request');
      return;
    }
    const candidate = path.resolve(resolvedBuild, `.${pathname}`);
    const file =
      candidate.startsWith(`${resolvedBuild}${path.sep}`) &&
      fs.existsSync(candidate) &&
      fs.statSync(candidate).isFile()
        ? candidate
        : indexHtml;
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, { 'content-type': STATIC_MIME[ext] ?? 'application/octet-stream', 'cache-control': 'no-store' });
    fs.createReadStream(file).pipe(res);
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  const webPort = typeof addr === 'object' && addr ? addr.port : 0;
  const siteUrl = `http://127.0.0.1:${webPort}`;

  return {
    siteUrl,
    stop: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

async function launchHeadlessChrome(width, height) {
  const chromeBin = findChrome();
  if (!chromeBin) {
    throw new Error('Google Chrome / Chromium not found; set CHROME_PATH to capture web stories.');
  }
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-stories-chrome-'));
  const chromeArgs = [
    '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    `--window-size=${width},${height}`,
    '--hide-scrollbars',
    '--no-first-run',
    '--disable-background-timer-throttling',
    'about:blank',
  ];
  // Follow compute rules: headless browser runs use taskpolicy -c utility on macOS.
  const cmd = process.platform === 'darwin' ? 'taskpolicy' : chromeBin;
  const args = process.platform === 'darwin' ? ['-c', 'utility', chromeBin, ...chromeArgs] : chromeArgs;
  const proc = spawn(cmd, args, { stdio: 'ignore' });

  const stop = async () => {
    if (proc.exitCode === null) {
      const gone = new Promise((r) => proc.once('exit', r));
      proc.kill('SIGTERM');
      await Promise.race([gone, new Promise((r) => setTimeout(r, 5000))]);
      if (proc.exitCode === null) proc.kill('SIGKILL');
    }
    try {
      fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {}
  };

  try {
    const port = await waitFor(
      () => {
        const f = path.join(profileDir, 'DevToolsActivePort');
        if (!fs.existsSync(f)) return null;
        const p = Number(fs.readFileSync(f, 'utf8').split('\n')[0]);
        return Number.isFinite(p) && p > 0 ? p : null;
      },
      15_000,
      'Chrome DevTools port',
    );
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const page = targets.find((t) => t.type === 'page');
    if (!page?.webSocketDebuggerUrl) throw new Error('Chrome did not expose a page target');
    const cdp = await connectCdp(page.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 2,
      mobile: false,
    });
    return { cdp, stop };
  } catch (err) {
    await stop();
    throw err;
  }
}

const opts = parseArgs(process.argv.slice(2));
const catalog = loadCatalog(repoRoot);
const themes = parseThemes(opts.themes);
const webInfo = catalog.platforms.find((p) => p.id === 'web');
const defaultSize = opts.size || webInfo?.defaultSize || '1280x820';
const [defaultW, defaultH] = defaultSize.split('x').map(Number);

const allSupportedWeb = catalog.stories.filter((s) => s.platforms.web.status === 'supported');
const matching = filterStories(catalog, opts.story).filter((s) => s.platforms.web.status === 'supported');
if (matching.length === 0) {
  console.log('No supported web stories matched.');
  process.exit(0);
}
const sourceSnapshot = captureSourceSnapshot(repoRoot, 'web');
const isPartial = matching.length < allSupportedWeb.length || themes.length < catalog.themes.length;

const bySession = new Map();
for (const story of matching) {
  const session = story.platforms.web.session ?? 'seeded';
  const list = bySession.get(session) ?? [];
  list.push(story);
  bySession.set(session, list);
}

const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-web-stories-'));
const buildTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-web-stories-dist-'));
const stagedCaptures = [];
const captured = [];
const errors = [];

try {
  for (const [session, stories] of bySession.entries()) {
    console.log(`Starting throwaway Convex + web server (${session}, ${stories.length} stories, ${themes.join('/')})...`);
    const backend = await startLocalConvex(repoRoot, { empty: session === 'empty', serveCommands: true });
    let webSrv = null;
    let browser = null;
    try {
      webSrv = await startWebServer(backend.url, path.join(buildTmpDir, session));
      browser = await launchHeadlessChrome(defaultW || 1280, defaultH || 820);
      const { cdp } = browser;
      let currentSize = defaultSize;

      // Visit origin once so localStorage is accessible for this origin.
      await cdp.send('Page.navigate', { url: `${webSrv.siteUrl}/` });
      await waitFor(
        async () => {
          const { result } = await cdp.send('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true });
          return result?.value === 'complete';
        },
        15_000,
        'web app initial load',
      );

      for (const theme of themes) {
        await cdp.send('Emulation.setEmulatedMedia', {
          features: [{ name: 'prefers-color-scheme', value: theme }],
        });

        for (const story of stories) {
          const recipe = story.platforms.web;
          const staged = path.join(stagingDir, theme, `${storySlug(story.id)}.png`);
          fs.mkdirSync(path.dirname(staged), { recursive: true });
          try {
            const targetSize = recipe.size || defaultSize;
            if (targetSize !== currentSize) {
              const [w, h] = targetSize.split('x').map(Number);
              if (Number.isFinite(w) && Number.isFinite(h)) {
                await cdp.send('Emulation.setDeviceMetricsOverride', {
                  width: w,
                  height: h,
                  deviceScaleFactor: 2,
                  mobile: false,
                });
                currentSize = targetSize;
              }
            }

            // Configure auth token & theme before navigating to the story route.
            const setupExpr = recipe.unauthenticated
              ? `localStorage.removeItem('threadbear.token'); localStorage.setItem('threadbear.theme', ${JSON.stringify(theme)}); document.documentElement.setAttribute('data-theme', ${JSON.stringify(theme)});`
              : `localStorage.setItem('threadbear.token', ${JSON.stringify(backend.seed.token)}); localStorage.setItem('threadbear.theme', ${JSON.stringify(theme)}); document.documentElement.setAttribute('data-theme', ${JSON.stringify(theme)});`;
            await cdp.send('Runtime.evaluate', { expression: setupExpr });

            await cdp.send('Page.navigate', { url: `${webSrv.siteUrl}${recipe.path}` });
            await waitFor(
              async () => {
                const { result } = await cdp.send('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true });
                return result?.value === 'complete';
              },
              15_000,
              `${story.id} document ready`,
            );
            // Enforce explicit data-theme after navigation too (in case React reads system theme first).
            await cdp.send('Runtime.evaluate', {
              expression: `document.documentElement.setAttribute('data-theme', ${JSON.stringify(theme)});`,
            });

            if (recipe.waitFor) {
              const needle = recipe.waitFor;
              await waitFor(
                async () => {
                  const { result } = await cdp.send('Runtime.evaluate', {
                    expression: 'document.body ? document.body.innerText : ""',
                    returnByValue: true,
                  });
                  return String(result?.value ?? '').includes(needle);
                },
                18_000,
                `${story.id} text "${needle}"`,
              );
            }

            if (recipe.typeText) {
              await cdp.send('Runtime.evaluate', {
                expression: `(() => {
                  const el = document.querySelector('textarea');
                  if (!el) return false;
                  el.focus();
                  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
                  setter.call(el, ${JSON.stringify(recipe.typeText)});
                  el.dispatchEvent(new Event('input', { bubbles: true }));
                  return true;
                })()`,
                returnByValue: true,
              });
            }

            // Let fonts, layout, and icons settle.
            await new Promise((r) => setTimeout(r, 700));

            const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
            fs.writeFileSync(staged, Buffer.from(data, 'base64'));
            stagedCaptures.push({ storyId: story.id, theme, staged });
          } catch (err) {
            fs.rmSync(staged, { force: true });
            const message = err instanceof Error ? err.message : String(err);
            errors.push({ storyId: story.id, platform: 'web', theme, error: message, at: new Date().toISOString() });
            console.error(`  fail web      ${theme.padEnd(5)}  ${story.id}: ${message}`);
          }
        }
      }
    } finally {
      if (browser) {
        try { browser.cdp.close(); } catch {}
        await browser.stop();
      }
      if (webSrv) await webSrv.stop();
      await backend.stop();
    }
  }

  // Commit staged captures atomically after all sessions completed cleanly.
  const baseline = loadBaseline(opts.out);
  for (const item of stagedCaptures) {
    const rel = shotRelativePath('web', item.theme, item.storyId, 'shots');
    const dest = path.join(opts.out, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(item.staged, dest);
    const shot = buildCapturedShot(opts.out, 'web', item.theme, item.storyId, baseline, undefined, sourceSnapshot);
    captured.push(shot);
    console.log(`  ok   web      ${item.theme.padEnd(5)}  ${item.storyId} (${shot.width ?? '?'}x${shot.height ?? '?'}${shot.baselineDiff !== 'no-baseline' ? `, ${shot.baselineDiff}` : ''})`);
  }
  for (const err of errors) {
    const dest = path.join(opts.out, shotRelativePath('web', err.theme, err.storyId, 'shots'));
    fs.rmSync(dest, { force: true });
  }
} finally {
  fs.rmSync(stagingDir, { recursive: true, force: true });
  fs.rmSync(buildTmpDir, { recursive: true, force: true });
}

const merged = mergePlatformCaptures(opts.out, catalog, 'web', {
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

console.log(`Web capture done: ${captured.length} captured, ${errors.length} failed.`);
if (errors.length > 0 || baselineFailed) process.exit(1);
