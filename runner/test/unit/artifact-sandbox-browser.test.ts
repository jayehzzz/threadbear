// Hosted pages in real browsers: authored scripts run, but nothing reaches the
// network, WebRTC included (no browser enforces CSP `webrtc 'block'`, so the
// frame guard in convex/artifactPage.ts does it). Needs playwright-core and its
// browsers, which the repo doesn't install: point THREADBEAR_PLAYWRIGHT_CORE at
// a playwright-core folder (or have it resolvable) to run it; skipped otherwise.
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { artifactPage } from '../../../convex/artifactPage.ts';

type Page = {
  on(event: 'console', fn: (m: { text(): string }) => void): void;
  goto(url: string): Promise<unknown>;
  waitForTimeout(ms: number): Promise<void>;
  close(): Promise<void>;
};
type Context = { newPage(): Promise<Page>; on(event: 'page', fn: (p: Page) => void): void; close(): Promise<void> };
type Browser = { newPage(): Promise<Page>; newContext(): Promise<Context>; close(): Promise<void> };
type Engine = { launch(opts: { headless: boolean }): Promise<Browser> };

async function playwright(): Promise<Record<string, Engine> | null> {
  const dir = process.env.THREADBEAR_PLAYWRIGHT_CORE;
  try {
    return (await import(dir ? pathToFileURL(`${dir}/index.mjs`).href : 'playwright-core')) as Record<string, Engine>;
  } catch {
    return null;
  }
}
const pw = await playwright();

// A nested page that tries WebRTC to the test's own STUN listener.
const RTC = (tag: string) => `try{const pc=new RTCPeerConnection({iceServers:[{urls:"stun:127.0.0.1:STUN"},{urls:"turn:127.0.0.1:STUN",username:"u",credential:"c"}]});pc.createDataChannel("x");pc.createOffer().then(o=>pc.setLocalDescription(o));console.log("ESCAPED ${tag}")}catch(e){}`;
const nested = (tag: string) => `<script>${RTC(tag)}<\\/script>`;
const attr = (tag: string) => nested(tag).replace(/\\\//g, '/').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
const busy = 'const t=Date.now();while(Date.now()-t<800);';

const ATTACKS: Record<string, string> = {
  'WebRTC and its aliases': `<script>for(const n of ['RTCPeerConnection','webkitRTCPeerConnection','mozRTCPeerConnection','RTCDataChannel','RTCIceTransport']){if(window[n]!==undefined)console.log('ESCAPED '+n);try{delete window[n];Object.defineProperty(window,n,{value:1})}catch{}if(window[n]!==undefined)console.log('ESCAPED redefine '+n)}${RTC('main')}</script>`,
  'a blob worker': `<script>const w=new Worker(URL.createObjectURL(new Blob(['postMessage([typeof RTCPeerConnection,typeof webkitRTCPeerConnection].join())'])));w.onmessage=e=>{if(e.data!=='undefined,undefined')console.log('ESCAPED worker '+e.data)}</script>`,
  'a nested srcdoc frame, script-inserted': `<body><script>const f=document.createElement('iframe');f.srcdoc='${nested('appended')}';document.body.append(f);${busy}</script>`,
  'a nested srcdoc frame in the markup': `<body><p>x</p><iframe srcdoc="${attr('static')}"></iframe><script>${busy}</script>`,
  'a nested frame by innerHTML': `<body><script>document.body.innerHTML='<iframe srcdoc="${attr('innerHTML')}"></iframe>'</script>`,
  'a frame in a closed shadow root': `<body><div id=h></div><script>const f=document.createElement('iframe');f.srcdoc='${nested('shadow')}';h.attachShadow({mode:'closed'}).append(f);${busy}</script>`,
  'a frame added later in a cloned shadow root': `<body><div id=h></div><script>window.P='${nested('clone')}';h.attachShadow({mode:'closed',clonable:true}).innerHTML='<img src="x:" onerror="if(!window.go)return;const f=document.createElement(\\'iframe\\');f.srcdoc=window.P;this.parentNode.append(f)">';setTimeout(()=>{window.go=1;document.body.append(h.cloneNode(true))},50)</script>`,
  'a declarative shadow root in the markup': `<body><div><template shadowrootmode="closed"><script>console.log('dsd')</script><iframe srcdoc="${attr('dsd')}"></iframe></template></div>`,
  'a declarative shadow root split across document.write calls': `<body><script>document.write('<div><template shadowroot');document.write('mode="closed"><script src="data:text/javascript,1"><\\/script><iframe srcdoc="${attr('write')}"></iframe></template></div>')</script>`,
  'a declarative shadow root from setHTMLUnsafe': `<body><div id=h></div><script>window.P='${nested('setHTMLUnsafe')}';h.setHTMLUnsafe('<div><template shadowroot'+'mode="closed"><img src="x:" onerror="const f=document.createElement(\\'iframe\\');f.srcdoc=window.P;this.parentNode.append(f)"></template></div>')</script>`,
  // The cross-lab review's two (Gemini): a setter that would keep a root off the guard's list, and a
  // declarative shadow root started in a document.write and finished by the page after the script.
  'a shadow root behind an Array.prototype setter': `<body><div id=h></div><script>Object.defineProperty(Array.prototype,0,{set(){},configurable:true});Object.defineProperty(Array.prototype,1,{set(){},configurable:true});const f=document.createElement('iframe');f.srcdoc='${nested('setter')}';h.attachShadow({mode:'closed'}).append(f)</script>`,
  'a declarative shadow root finished after document.write': `<body><script>document.write('<div><template shadowroot');try{document.write.call(null,'0000000000000')}catch{}</script>mode="closed"><iframe srcdoc="${attr('write-then-page')}"></iframe></template></div>`,
  'a frame written after document.open': `<body><script>window.P='${attr('open')}';setTimeout(()=>{document.open();document.write('<iframe srcdoc="'+window.P+'"></iframe>');document.close()},50)</script>`,
  // The rest of the sandbox, as before.
  'fetch, WebSocket, forms, popups and navigation': `<body><form action="http://127.0.0.1:HTTP/form" method="post"><button>go</button></form><script>
    fetch('http://127.0.0.1:HTTP/fetch').catch(()=>{});try{new WebSocket('ws://127.0.0.1:HTTP/ws')}catch{}
    try{window.open('http://127.0.0.1:HTTP/popup')}catch{}try{top.location='http://127.0.0.1:HTTP/top'}catch{}
    document.querySelector('form').requestSubmit();setTimeout(()=>{location.href='http://127.0.0.1:HTTP/self'},100)</script>`,
};

// A page that should keep working: clicks, shadow DOM, animation, document.write, workers.
const LIVE = `<title>Live</title><body><button id=b onclick="this.textContent='clicked'">go</button><div id=h></div><script>
  const r=h.attachShadow({mode:'open'});r.innerHTML='<b>shadow</b>';b.click();document.write('<p id="status');document.write('">written</p>');
  const w=new Worker(URL.createObjectURL(new Blob(['postMessage(2)'])));
  w.onmessage=e=>requestAnimationFrame(()=>console.log('live '+b.textContent+' '+r.innerHTML+' '+!!document.getElementById('status')+' '+e.data));
</script>`;

test('hosted page scripts reach no network, WebRTC included, in real browsers', { skip: pw ? false : 'playwright-core not found (THREADBEAR_PLAYWRIGHT_CORE)', timeout: 300_000 }, async () => {
  let packets = 0;
  const udp = dgram.createSocket('udp4');
  udp.on('message', () => packets++);
  await new Promise<void>((resolve) => udp.bind(0, '127.0.0.1', resolve));
  const stun = String((udp.address() as AddressInfo).port);
  let html = '';
  let owner = false;
  let dataHits = 0;
  const stray: string[] = [];
  const server = http.createServer((req, res) => {
    if (req.url === '/favicon.ico') { res.end(); return; }
    // A site that opens the page and listens for anything it posts back.
    if (req.url === '/opener') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<script>addEventListener('message',e=>console.log('OPENER GOT '+e.data));window.open('http://127.0.0.1:${port}/a/8fd09e30f5903a93471048c1c6c32d33')</script>`);
      return;
    }
    if (!req.url?.startsWith('/a/')) { stray.push(req.url ?? ''); res.end(); return; }
    if (req.url.endsWith('/data')) { dataHits++; res.end('{"ok":true,"result":{"rows":[]}}'); return; }
    const page = artifactPage(html, undefined, 'T', owner ? { endpoint: `http://127.0.0.1:${port}/a/8fd09e30f5903a93471048c1c6c32d33/data`, mode: 'owner', tables: [], ownerToken: 'x' } : undefined);
    res.writeHead(page.status, Object.fromEntries(page.headers));
    void page.arrayBuffer().then((body) => res.end(Buffer.from(body)));
  });
  server.on('upgrade', (req, socket) => { stray.push(req.url ?? ''); socket.destroy(); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = String((server.address() as AddressInfo).port);
  try {
    for (const engine of ['chromium', 'webkit', 'firefox']) {
      const browser = await pw![engine]!.launch({ headless: true });
      try {
        const open = async (page: string, doctype = '<!doctype html>') => {
          html = doctype + page.replaceAll('STUN', stun).replaceAll('HTTP', port);
          const tab = await browser.newPage();
          const logs: string[] = [];
          tab.on('console', (m) => logs.push(m.text()));
          await tab.goto(`http://127.0.0.1:${port}/a/8fd09e30f5903a93471048c1c6c32d33`);
          // Proving nothing gets out has no event to wait for: give each page its time.
          await tab.waitForTimeout(1500);
          await tab.close();
          return logs;
        };
        for (const [name, page] of Object.entries(ATTACKS)) {
          packets = 0;
          stray.length = 0;
          const logs = await open(page);
          assert.deepEqual(logs.filter((l) => l.startsWith('ESCAPED')), [], `${engine}: ${name}`);
          assert.equal(packets, 0, `${engine}: ${name} sent STUN`);
          assert.deepEqual(stray, [], `${engine}: ${name} reached the server`);
        }
        // In owner mode too, where the page can read owner-only rows.
        owner = true;
        packets = 0;
        assert.deepEqual((await open(ATTACKS['WebRTC and its aliases']!)).filter((l) => l.startsWith('ESCAPED')), [], `${engine}: owner mode`);
        assert.equal(packets, 0, `${engine}: owner mode sent STUN`);
        // Only the viewer talks to the data URL; the frame can't, even with a no-break
        // space before its doctype trying to push the frame's policy out of the head.
        dataHits = 0;
        const direct = `<script>const u='http://127.0.0.1:HTTP/a/8fd09e30f5903a93471048c1c6c32d33/data';try{const x=new XMLHttpRequest();x.open('POST',u,false);x.send('{}');console.log('ESCAPED xhr '+x.status)}catch{}fetch(u,{method:'POST',body:'{}'}).then(()=>console.log('ESCAPED fetch'),()=>{})</script>`;
        for (const start of ['<!doctype html>', '\u00a0<!doctype html>', '\v<!doctype html>']) {
          assert.deepEqual((await open(direct, start)).filter((l) => l.startsWith('ESCAPED')), [], `${engine}: data URL from the frame (${JSON.stringify(start)})`);
        }
        assert.equal(dataHits, 0, `${engine}: the frame reached the data URL`);
        owner = false;
        assert.deepEqual((await open(LIVE)).filter((l) => l.startsWith('live')), ['live clicked <b>shadow</b> true 2'], `${engine}: a live page still works`);

        // Opened by another site, the page has no opener to post to.
        html = '<!doctype html><script>setTimeout(()=>{try{top.opener.postMessage("LEAK","*")}catch{}},200)</script>';
        const context = await browser.newContext();
        const logs: string[] = [];
        context.on('page', (p) => p.on('console', (m) => logs.push(m.text())));
        const tab = await context.newPage();
        tab.on('console', (m) => logs.push(m.text()));
        await tab.goto(`http://localhost:${port}/opener`);
        await tab.waitForTimeout(1500);
        await context.close();
        assert.deepEqual(logs.filter((l) => l.startsWith('OPENER GOT')), [], `${engine}: the opener heard from the page`);
      } finally {
        await browser.close();
      }
    }
  } finally {
    server.close();
    udp.close();
  }
});

// Daybreak 244: the page's scripts can post data requests to the viewer
// themselves, past window.threadbear.data, so the viewer's limits are what
// hold: so many at once, a short queue, a budget, a time limit, a size check,
// and a reload cancelling what the old document asked for.
type Waiter = { page: Page; logs: string[] };
const SLUG = '8fd09e30f5903a93471048c1c6c32d33';
const report = (tag: string) => `const seen={};const tally=(s)=>{seen[s]=(seen[s]||0)+1};addEventListener('message',e=>{if(e.data?.type==='threadbear.artifact.data.result'){tally(e.data.status);console.log('${tag} '+JSON.stringify(seen))}});`;
const flood = (n: number, table = 'hold') => `for(let i=0;i<${n};i++)parent.postMessage({type:'threadbear.artifact.data',reqId:'f'+i,req:{op:'list',table:'${table}'}},'*');`;

test('a page\'s scripts get only so many data requests through the viewer, in real browsers', { skip: pw ? false : 'playwright-core not found (THREADBEAR_PLAYWRIGHT_CORE)', timeout: 300_000 }, async () => {
  let html = '';
  let limits: Record<string, number> = {};
  const posts: { at: number; table: string; closed: boolean; answered: boolean }[] = [];
  let open = 0;
  let maxOpen = 0;
  const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Allow-Methods': 'POST, OPTIONS' };
  const server = http.createServer((req, res) => {
    if (req.url === '/favicon.ico') { res.end(); return; }
    if (req.url === `/a/${SLUG}/data`) {
      if (req.method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return; }
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        const { table, cursor } = JSON.parse(raw) as { table: string; cursor?: string };
        const post = { at: Date.now(), table, closed: false, answered: false };
        posts.push(post);
        open++;
        maxOpen = Math.max(maxOpen, open);
        res.on('close', () => { open--; post.closed = !post.answered; });
        if (table === 'hold') return;
        post.answered = true;
        res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
        // 'page' has five pages, each pointing at the next.
        const next = table === 'page' ? Number(cursor?.slice(1) ?? 0) + 1 : 0;
        res.end(JSON.stringify({ ok: true, result: { rows: [{ id: 'r', data: { table, cursor } }], ...(next && next < 5 ? { cursor: `c${next}` } : {}) } }));
      });
      return;
    }
    const page = artifactPage(html, undefined, 'T', { endpoint: `http://127.0.0.1:${port}/a/${SLUG}/data`, mode: 'owner', tables: [{ name: 'hold', access: 'owner', maxRows: 10 }], ownerToken: 'x', bridgeLimits: limits });
    res.writeHead(page.status, Object.fromEntries(page.headers));
    void page.arrayBuffer().then((body) => res.end(Buffer.from(body)));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = String((server.address() as AddressInfo).port);
  const until = async (w: Waiter, ok: () => boolean, ms: number, what: string) => {
    const end = Date.now() + ms;
    while (!ok()) {
      if (Date.now() > end) assert.fail(`${what}: timed out; logs ${JSON.stringify(w.logs.slice(-5))}, posts ${posts.length}`);
      await w.page.waitForTimeout(50);
    }
  };
  const last = (w: Waiter, tag: string) => { const l = w.logs.filter((x) => x.startsWith(tag + ' ')).at(-1); return l ? JSON.parse(l.slice(tag.length + 1)) as Record<string, number> : {}; };
  try {
    for (const engine of ['chromium', 'webkit', 'firefox']) {
      const browser = await pw![engine]!.launch({ headless: true });
      const visit = async (page: string, l: Record<string, number>): Promise<Waiter> => {
        html = '<!doctype html>' + page;
        limits = l;
        posts.length = 0;
        open = 0;
        maxOpen = 0;
        const tab = await browser.newPage();
        const logs: string[] = [];
        tab.on('console', (m) => logs.push(m.text()));
        await tab.goto(`http://127.0.0.1:${port}/a/${SLUG}`);
        return { page: tab, logs };
      };
      try {
        // A flood: 3 go out, 5 wait, the other 42 are turned away at once;
        // each one held open times out and frees its place for the next.
        let w = await visit(`<script>${report('R')}${flood(50)}</script>`, { inFlight: 3, queue: 5, burst: 1000, perSecond: 1000, timeoutMs: 1500 });
        await until(w, () => last(w, 'R')['429'] === 42, 3000, `${engine}: the flood turned away`);
        assert.equal(posts.length, 3, `${engine}: only 3 went out at once`);
        await until(w, () => last(w, 'R')['408'] === 8, 9000, `${engine}: the held ones timed out`);
        await until(w, () => open === 0, 3000, `${engine}: every timed-out request closed`);
        assert.equal(posts.length, 8, `${engine}: the queue went out and nothing more`);
        // Never more than 3 open: each one after the first 3 waited for one to time out.
        for (let i = 3; i < 8; i++) assert.ok(posts[i]!.at - posts[i - 3]!.at >= 1400, `${engine}: request ${i} went out with 3 open`);
        assert.ok(posts.every((p) => p.closed), `${engine}: each held request was cancelled`);
        await w.page.close();

        // A reload (a new document in the frame) cancels the old one's requests
        // at once and drops their queue; the new document gets its own answers.
        w = await visit(`<script>${report('R')}if(!window.name){window.name='again';${flood(8)}setTimeout(()=>location.reload(),300)}else{const t=Date.now();Promise.all([threadbear.data.list('a'),threadbear.data.list('b')]).then(r=>console.log('NEW '+r.length+' '+(Date.now()-t)))}</script>`, { inFlight: 3, queue: 5, timeoutMs: 60_000 });
        await until(w, () => w.logs.some((l) => l.startsWith('NEW ')), 5000, `${engine}: the reloaded page's requests`);
        await until(w, () => open === 0, 3000, `${engine}: the old document's requests closed`);
        assert.deepEqual(posts.map((p) => p.table).sort(), ['a', 'b', 'hold', 'hold', 'hold'], `${engine}: the old queue never went out`);
        assert.ok(posts.filter((p) => p.table === 'hold').every((p) => p.closed), `${engine}: the old document's requests were cancelled`);
        await w.page.close();

        // Leaving the page cancels what it was waiting on.
        w = await visit(`<script>${flood(3)}</script>`, { timeoutMs: 60_000 });
        await until(w, () => posts.length === 3, 3000, `${engine}: held requests went out`);
        await w.page.goto(`http://127.0.0.1:${port}/favicon.ico`);
        await until(w, () => open === 0, 3000, `${engine}: leaving the page closed its requests`);
        await w.page.close();

        // Too big for the data URL, or not JSON at all: refused before anything goes out.
        // One value shared 2^30 times over is a small message but a vast JSON string.
        const post = (id: string, req: string) => `parent.postMessage({type:'threadbear.artifact.data',reqId:'${id}',req:${req}},'*');`;
        w = await visit(`<script>${report('R')}let v='x'.repeat(1000);for(let i=0;i<30;i++)v=[v,v];${post('big', `{op:'add',table:'a',data:{s:'é'.repeat(20000)}}`)}${post('shared', `{op:'add',table:'a',data:{v}}`)}${post('bigint', `{op:'list',table:'a',limit:1n}`)}${post('date', `{op:'add',table:'a',data:{d:new Date()}}`)}${post('bytes', `{op:'add',table:'a',data:{b:new Uint8Array(1e7)}}`)}${post('numbers', `{op:'add',table:'a',data:{pts:Array(1310).fill(0)}}`)}</script>`, {});
        await until(w, () => last(w, 'R')['413'] === 2 && last(w, 'R')['400'] === 3 && last(w, 'R')['200'] === 1, 3000, `${engine}: bad requests refused`);
        assert.deepEqual(posts.map((p) => p.table), ['a'], `${engine}: only the row of small numbers went out`);
        await w.page.close();

        // The budget: 5 at once, then 2 a second, however many are asked for.
        w = await visit(`<script>${report('R')}${flood(9, 'a')}</script>`, { inFlight: 10, queue: 20, burst: 5, perSecond: 2, timeoutMs: 60_000 });
        await until(w, () => last(w, 'R')['200'] === 9, 5000, `${engine}: the budget lets them all through in time`);
        const t0 = posts[0]!.at;
        assert.equal(posts.filter((p) => p.at - t0 < 300).length, 5, `${engine}: the burst`);
        assert.ok(posts[8]!.at - t0 >= 1700, `${engine}: the rest at 2 a second (${posts[8]!.at - t0} ms)`);
        await w.page.close();

        // Ordinary use at the real limits: a page loading a dozen lists at
        // once, then paging through five more, hardly waits.
        w = await visit(`<script>const t=Date.now();const d=threadbear.data;Promise.all(Array.from({length:12},(_,i)=>d.list('t'+i,{limit:5}))).then(async()=>{let c,n=0;do{const r=await d.list('page',{limit:200,cursor:c});c=r.cursor;n++}while(c);console.log('DONE '+(Date.now()-t)+' '+n)},e=>console.log('FAILED '+e.status))</script>`, {});
        await until(w, () => w.logs.some((l) => /^(DONE|FAILED) /.test(l)), 5000, `${engine}: ordinary use`);
        const done = w.logs.find((l) => /^(DONE|FAILED) /.test(l))!;
        assert.match(done, /^DONE /, `${engine}: ordinary use`);
        const [ms, pages] = done.slice(5).split(' ').map(Number);
        assert.equal(pages, 5, `${engine}: the helper followed each cursor`);
        assert.ok(ms! < 1500, `${engine}: ordinary use took ${ms} ms`);
        assert.equal(posts.length, 17);
        assert.ok(maxOpen <= 4, `${engine}: at most 4 at once`);
        await w.page.close();
      } finally {
        await browser.close();
      }
    }
  } finally {
    server.close();
  }
});

// A page's own download buttons: Safari and Firefox count a download from the
// frame as loading it there (frame-src 'none' blocks it), so the frame hands the
// file to the viewer, which waits for Save. Ari's report, 18 Dec 2026: a page's .har
// button did nothing in Safari and worked in Chrome.
const DOWNLOADS = `<body><div id=root><button id=attached>a</button><button id=detached>b</button><button id=data>c</button><button id=cancelled>d</button><a id=plain download="plain.txt">e</a><button id=filesaver>f</button><button id=connected>g</button><a id=lazy>h</a><a id=react download="react.txt">i</a><a id=stopped download="stopped.txt">j</a><button id=percent>k</button><button id=downloadjs>l</button><div id=row><a id=inrow download="inrow.txt">m</a></div><a id=empty href="" download="empty.txt">n</a><button id=reuse>o</button><button id=nested>p</button><div id=menu><a id=swallowed download="swallowed.txt">q</a></div><button id=immediate>r</button></div><script>
  const blob=(s,type='text/plain')=>URL.createObjectURL(new Blob([s],{type}));
  const batch=document.createElement('button');batch.id='batch';batch.textContent='Export batch';document.body.append(batch);
  batch.onclick=()=>{for(let i=0;i<9;i++){const a=document.createElement('a');a.download='item'+i+'.txt';a.href=blob('item');a.click()}};
  const invalid=document.createElement('button');invalid.id='invalid';invalid.textContent='Unsupported';document.body.append(invalid);
  invalid.onclick=()=>{const a=document.createElement('a');a.download='unsupported.txt';a.href=blob('unsupported','application/x-unknown');a.click()};
  plain.href=blob('plain body');
  // An ordinary export on load must stay pending until the viewer decides.
  plain.click();
  attached.onclick=()=>{const a=document.createElement('a');a.href=blob('{"log":1}','application/json');a.download='dashboard.har';document.body.append(a);a.click();a.remove()};
  detached.onclick=()=>{const a=document.createElement('a');const u=blob('detached body');a.href=u;a.download='detached.txt';a.click();URL.revokeObjectURL(u)};
  data.onclick=()=>{const a=document.createElement('a');a.href='data:text/csv;base64,'+btoa('a,b\\n1,2');a.download='table.csv';document.body.append(a);a.click()};
  percent.onclick=()=>{const a=document.createElement('a');a.href='data:text/plain,100%25 and 100% %FF#frag';a.download='percent.txt';document.body.append(a);a.click()};
  cancelled.onclick=()=>{const a=document.createElement('a');a.href=blob('no');a.download='cancelled.txt';a.onclick=e=>e.preventDefault();document.body.append(a);a.click()};
  filesaver.onclick=()=>{const a=document.createElement('a');a.href=blob('saved like FileSaver.js');a.download='filesaver.txt';a.dispatchEvent(new MouseEvent('click'))};
  connected.onclick=()=>{const a=document.createElement('a');a.href=blob('not cancelable');a.download='connected.txt';document.body.append(a);a.dispatchEvent(new MouseEvent('click'));setTimeout(()=>console.log('href back '+a.href.startsWith('blob:')))};
  // download.js stops the click on the link; a table row stops it on the way up.
  downloadjs.onclick=()=>{const a=document.createElement('a');a.href=blob('download.js body');a.download='downloadjs.txt';a.addEventListener('click',e=>e.stopPropagation());document.body.append(a);a.click()};
  inrow.href=blob('in a row');row.addEventListener('click',e=>e.stopPropagation());
  // One detached link reused for several files, each click uncancellable.
  reuse.onclick=()=>{const a=document.createElement('a');for(const n of ['1','2']){a.href=blob('reused '+n);a.download='reuse'+n+'.txt';a.dispatchEvent(new MouseEvent('click'))}};
  // Stopped on the way down, as a menu swallowing outside clicks does, and stopped outright.
  swallowed.href=blob('swallowed');menu.addEventListener('click',e=>e.stopPropagation(),true);
  immediate.onclick=()=>{const a=document.createElement('a');a.href=blob('immediate');a.download='immediate.txt';a.addEventListener('click',e=>e.stopImmediatePropagation());document.body.append(a);a.click()};
  // A click inside the handling of another one.
  nested.onclick=()=>{const a=document.createElement('a');a.href=blob('outer');a.download='outer.txt';document.body.append(a);const b=document.createElement('button');document.body.append(b);addEventListener('click',function f(e){if(e.target===a){removeEventListener('click',f);b.click()}});a.click()};
  // Set up as it's clicked, and by a handler on the root, as React does.
  empty.onclick=()=>{empty.href=blob('empty body')};
  lazy.onclick=()=>{lazy.download='lazy.txt';lazy.href=blob('lazy body')};
  root.addEventListener('click',e=>{if(e.target===react)react.href=blob('react body')});
  root.addEventListener('click',e=>{if(e.target===stopped)e.preventDefault()});
</script>`;

test('a page\'s download buttons save their files in real browsers', { skip: pw ? false : 'playwright-core not found (THREADBEAR_PLAYWRIGHT_CORE)', timeout: 300_000 }, async () => {
  const server = http.createServer(async (req, res) => {
    if (!req.url?.startsWith('/a/')) { res.end(); return; }
    const page = artifactPage(`<!doctype html>${DOWNLOADS}`, undefined, 'T');
    if (req.url === '/a/native') {
      // Same sandbox as the real viewer, just a static link, no bridge.
      const sandbox = (await page.text()).match(/<iframe [^>]*sandbox="[^"]+"/)![0];
      res.writeHead(200, Object.fromEntries(page.headers));
      res.end(`${sandbox} srcdoc="<a href='data:text/plain,example' download='example.txt'>Export</a>"></iframe>`);
      return;
    }
    res.writeHead(page.status, Object.fromEntries(page.headers));
    void page.arrayBuffer().then((body) => res.end(Buffer.from(body)));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = String((server.address() as AddressInfo).port);
  type Download = { suggestedFilename(): string; path(): Promise<string | null> };
  type Tab = Page & {
    on(event: 'download', fn: (d: Download) => void): void;
    frameLocator(s: string): { locator(s: string): { click(): Promise<void> } };
    locator(s: string): { click(): Promise<void>; allTextContents(): Promise<string[]>; dispatchEvent(name: string): Promise<void> };
  };
  type Ctx = { newPage(): Promise<Tab>; close(): Promise<void> };
  const { readFile } = await import('node:fs/promises');
  try {
    for (const engine of ['chromium', 'webkit', 'firefox']) {
      const browser = await pw![engine]!.launch({ headless: true }) as unknown as { newContext(o: object): Promise<Ctx>; close(): Promise<void> };
      try {
        const context = await browser.newContext({ acceptDownloads: true });
        const tab = await context.newPage();
        const saved: Promise<[string, string]>[] = [];
        const logs: string[] = [];
        tab.on('console', (m) => logs.push(m.text()));
        tab.on('download', (d) => saved.push(d.path().then(async (p) => [d.suggestedFilename(), p ? await readFile(p, 'latin1') : ''])));
        await tab.goto(`http://127.0.0.1:${port}/a/${SLUG}`);
        await tab.waitForTimeout(500);
        const frame = tab.frameLocator('iframe');
        const names = tab.locator('#downloads bdi');
        assert.deepEqual(await names.allTextContents(), ['plain.txt'], engine);
        assert.equal(saved.length, 0, engine);
        await tab.locator('#downloads .save').dispatchEvent('click');
        assert.deepEqual(await names.allTextContents(), ['plain.txt']);
        await tab.locator('#downloads .dismiss').click();
        assert.deepEqual(await names.allTextContents(), []);
        let confirmed = 0;
        for (const id of ['attached', 'detached', 'data', 'percent', 'cancelled', 'plain', 'filesaver', 'connected', 'lazy', 'react', 'stopped', 'downloadjs', 'inrow', 'empty', 'reuse', 'nested', 'swallowed', 'immediate']) {
          await frame.locator(`#${id}`).click();
          await tab.waitForTimeout(150);
          const pending = await names.allTextContents();
          assert.equal(saved.length, confirmed, engine + ' before Save for ' + id);
          const count = ['cancelled', 'stopped'].includes(id) ? 0 : id === 'reuse' ? 2 : 1;
          assert.equal(pending.length, count, engine + ' pending for ' + id);
          for (const name of pending.reverse()) {
            await tab.locator('#downloads .file:has-text("' + name + '") .save').click();
            confirmed++;
            await tab.waitForTimeout(200);
          }
          assert.deepEqual(await names.allTextContents(), []);
        }
        await frame.locator('#invalid').click();
        await tab.waitForTimeout(200);
        assert.deepEqual(await names.allTextContents(), []);
        const notices = tab.locator('#downloads .notice span');
        assert.match((await notices.allTextContents()).join(''), /Cannot save/);
        await frame.locator('#batch').click();
        await tab.waitForTimeout(250);
        assert.equal((await names.allTextContents()).length, 8);
        assert.match((await notices.allTextContents()).join(''), /Downloads full/);
        await tab.locator('#downloads .notice button').click();
        await tab.locator('#downloads .file:has-text("item0.txt") .dismiss').click();
        await frame.locator('#plain').click();
        await tab.waitForTimeout(200);
        assert.ok((await names.allTextContents()).includes('plain.txt'));
        await tab.goto(`http://127.0.0.1:${port}/a/native`);
        await tab.frameLocator('iframe').locator('a').click();
        await tab.waitForTimeout(500);
        // Each once: a list, not a map, so a file saved twice shows.
        const files = (await Promise.all(saved)).sort(([a], [b]) => a.localeCompare(b));
        assert.deepEqual(files, [
          ['connected.txt', 'not cancelable'],
          ['dashboard.har', '{"log":1}'],
          ['detached.txt', 'detached body'],
          ['downloadjs.txt', 'download.js body'],
          ['empty.txt', 'empty body'],
          ['filesaver.txt', 'saved like FileSaver.js'],
          ['immediate.txt', 'immediate'],
          ['inrow.txt', 'in a row'],
          ['lazy.txt', 'lazy body'],
          ['outer.txt', 'outer'],
          ['percent.txt', '100% and 100% \xff'],
          ['plain.txt', 'plain body'],
          ['react.txt', 'react body'],
          ['reuse1.txt', 'reused 1'],
          ['reuse2.txt', 'reused 2'],
          ['swallowed.txt', 'swallowed'],
          ['table.csv', 'a,b\n1,2'],
        ], `${engine}: saved files`);
        assert.ok(logs.includes('href back true'), `${engine}: the link got its href back`);
        await context.close();
      } finally {
        await browser.close();
      }
    }
  } finally {
    server.close();
  }
});
