// The website's half of the parity run (scripts/parity/run.sh): opens each
// scenario's thread in headless Chrome, signed in with the run's phone token,
// waits until the page shows the words the scenario must show (or 20 s),
// and saves a picture of it. Drives Chrome over its DevTools protocol with
// Node's own WebSocket, so the run needs nothing installed beyond Chrome.
// Prints JSON: each scenario's file and the words it didn't find.
//
//   node scripts/parity/web-shots.mjs <site url> <seed.json> <out dir>
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const [site, seedFile, out] = process.argv.slice(2);
if (!site || !seedFile || !out) {
  console.error('usage: web-shots.mjs <site url> <seed.json> <out dir>');
  process.exit(2);
}
const seed = JSON.parse(fs.readFileSync(seedFile, 'utf8'));
fs.mkdirSync(out, { recursive: true });

const CHROME = ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium'].find((p) => fs.existsSync(p));
if (!CHROME) throw new Error('no Chrome to take the website\'s pictures with');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-parity-chrome-'));
const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--window-size=1280,900', '--hide-scrollbars', '--force-dark-mode', '--no-first-run', 'about:blank'], { stdio: 'ignore' });

try {
  const port = await waitFor(() => {
    const f = path.join(profile, 'DevToolsActivePort');
    return fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8').split('\n')[0]) : undefined;
  }, 15000, 'Chrome to start');
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const page = targets.find((t) => t.type === 'page');
  const cdp = await connect(page.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
  const results = [];
  // The seed's browser token (parity-seed.ts traded a sign-in code for it)
  // goes straight into the site's localStorage, where the site keeps it: a
  // link's #token= isn't taken any more (web/src/token.ts).
  await cdp.send('Page.navigate', { url: `${site}/` });
  for (const until = Date.now() + 15000; ; ) {
    const { result } = await cdp.send('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true });
    if (result.value === 'complete') break;
    if (Date.now() > until) throw new Error('timed out waiting for the site to load');
    await new Promise((r) => setTimeout(r, 200));
  }
  await cdp.send('Runtime.evaluate', { expression: `localStorage.setItem('threadbear.token', ${JSON.stringify(seed.token)})` });
  for (const [i, t] of seed.threads.entries()) {
    await cdp.send('Page.navigate', { url: `${site}/t/${encodeURIComponent(t.threadId)}` });
    let missing = t.shows;
    const until = Date.now() + 20000;
    while (Date.now() < until) {
      // A card of several asks may show one at a time (web/src/ask-pager.ts,
      // as the Mac does): read every page, then go back to the first for the
      // picture. The Mac's check reads the card's data, so sees them all too.
      const text = await allPages(cdp);
      missing = t.shows.filter((w) => !text.includes(w));
      if (!missing.length) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    // A moment for pictures and fonts.
    await new Promise((r) => setTimeout(r, 800));
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
    const file = `web-${i + 1}.png`;
    fs.writeFileSync(path.join(out, file), Buffer.from(data, 'base64'));
    results.push({ name: t.name, file, missing });
  }
  cdp.close();
  console.log(JSON.stringify(results, null, 2));
} finally {
  // Chrome goes on writing its profile for a moment after it's told to go.
  const gone = new Promise((r) => chrome.once('exit', r));
  chrome.kill();
  await Promise.race([gone, new Promise((r) => setTimeout(r, 5000))]);
  try {
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {}
}

// The page's text, with each page of a paged asks card in it.
async function allPages(cdp) {
  const read = async (expression) => (await cdp.send('Runtime.evaluate', { expression, returnByValue: true })).result.value;
  let text = String(await read('document.body ? document.body.innerText : ""'));
  let turned = 0;
  for (; turned < 20; turned++) {
    const clicked = await read(`(() => { const b = document.querySelector('button[aria-label="Next ask"]'); if (!b || b.disabled) return false; b.click(); return true; })()`);
    if (!clicked) break;
    await new Promise((r) => setTimeout(r, 150));
    text += '\n' + String(await read('document.body.innerText'));
  }
  for (let i = 0; i < turned; i++) {
    await read(`document.querySelector('button[aria-label="Previous ask"]')?.click()`);
    await new Promise((r) => setTimeout(r, 50));
  }
  return text;
}

async function waitFor(get, ms, what) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const v = get();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`timed out waiting for ${what}`);
}

// A tiny DevTools client: one socket, calls by id.
function connect(url) {
  const ws = new WebSocket(url);
  let next = 1;
  const pending = new Map();
  ws.onmessage = (m) => {
    const msg = JSON.parse(String(m.data));
    const p = msg.id && pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if (msg.error) p.reject(new Error(msg.error.message));
    else p.resolve(msg.result);
  };
  return new Promise((resolve, reject) => {
    ws.onerror = () => reject(new Error(`couldn't reach Chrome at ${url}`));
    ws.onopen = () =>
      resolve({
        send: (method, params = {}) =>
          new Promise((res, rej) => {
            const id = next++;
            pending.set(id, { resolve: res, reject: rej });
            ws.send(JSON.stringify({ id, method, params }));
          }),
        close: () => ws.close(),
      });
  });
}
