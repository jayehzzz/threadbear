import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import {
  ARTIFACT_CSP,
  ARTIFACT_TICKET_COOKIE,
  MAX_ARTIFACT_BYTES,
  artifactAccessRequestSlug,
  artifactAccessStatusSlug,
  artifactPage,
  artifactSlug,
  artifactTicketCookie,
  clearArtifactTicketCookie,
  injectBridge,
  findDownloadName,
  canQueueDownload,
  type ArtifactDataConfig,
  privateArtifactGate,
  readArtifactTicket,
  sanitizeRequesterName,
  slugFromUrl,
} from '../../../convex/artifactPage.ts';

const slug = '8fd09e30f5903a93471048c1c6c32d33';
const ticket = 'a'.repeat(48);

test('the public route takes exactly one artifact slug', () => {
  assert.equal(artifactSlug(`/a/${slug}`), slug);
  assert.equal(slugFromUrl(`https://threadbear.example/a/${slug}#cost`), slug);
  assert.equal(slugFromUrl('not-a-url'), null);
  for (const path of ['/a/', '/a/auth', '/s/' + slug, `/a/${slug}/more`, `/a/${slug}/`, '/a/%ff', '/a/Trip']) {
    assert.equal(artifactSlug(path), null, path);
  }
});

test('the download tray accepts bounded data and media exports under plain file names', () => {
  assert.equal(findDownloadName('dashboard.example.com.har', 'application/json', 1024), 'dashboard.example.com.har');
  assert.equal(findDownloadName('dashboard.har', 'application/json', 1024), 'dashboard.har');
  assert.equal(findDownloadName('Résultats 1.csv', 'text/csv;charset=utf-8', 5), 'Résultats 1.csv');
  assert.equal(findDownloadName('', 'image/png', 3), 'download.png');
  assert.equal(findDownloadName('report.csv', '', 0), 'report.csv');
  for (const name of ['../log.txt', 'C:\\log.txt', 'log.txt.exe', 'log.exe.txt', '.hidden.txt', 'log\u202etxt.txt', 'log.txt ', 'NUL.txt', 'x'.repeat(200) + '.txt']) {
    assert.equal(findDownloadName(name, 'text/plain', 1), null, name);
  }
  assert.equal(findDownloadName('v1.2.csv', 'text/csv', 22), 'v1.2.csv');
  assert.equal(findDownloadName('log.txt', 'text/plain', NaN), null);
  assert.equal(findDownloadName('huge.txt', 'text/plain', 32 * 1024 * 1024 + 1), null);
  assert.equal(findDownloadName('report.csv', 'text/html', 1), null);
  assert.equal(findDownloadName('report.csv', 'image/png', 1), null);
});

test('the tray limits file count and total bytes independently', () => {
  const full = 64 * 1024 * 1024;
  assert.equal(canQueueDownload(7, full - 1, 1), true);
  assert.equal(canQueueDownload(8, 0, 0), false);
  assert.equal(canQueueDownload(2, full, 1), false);
});

test('artifacts allow up to 10 MiB and run authored scripts inside an opaque offline sandbox', async () => {
  assert.equal(MAX_ARTIFACT_BYTES, 10 * 1024 * 1024);
  const html = '<!doctype html><title>Interactive</title><script>window.ok = true;</script><p>Hi</p>';
  const response = artifactPage(html);
  assert.equal(response.status, 200);
  const page = await response.text();
  assert.ok(!page.includes(html));
  assert.match(page, /sandbox="allow-scripts allow-forms"/);
  const encoded = [...page.matchAll(/parts.push\("([A-Za-z0-9+/=]+)"\)/g)].map((m) => Buffer.from(m[1], 'base64'));
  assert.equal(Buffer.concat(encoded).toString('utf8'), html);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(response.headers.get('x-frame-options'), 'DENY');
  // No opener to postMessage to (cross-lab review of Daybreak 229).
  assert.equal(response.headers.get('cross-origin-opener-policy'), 'same-origin');
  const policy = response.headers.get('content-security-policy') ?? '';
  assert.equal(policy, ARTIFACT_CSP);
  assert.match(policy, /^sandbox [^;]*\ballow-downloads\b/); // the outer viewer's Save button
  assert.match(policy, /(?:^|; )frame-src 'none'(?:;|$)/);
  assert.doesNotMatch(policy, /allow-same-origin/);
  assert.match(policy, /(?:^|; )default-src 'none'(?:;|$)/);
  assert.match(policy, /(?:^|; )connect-src 'none'(?:;|$)/);
  assert.match(policy, /(?:^|; )form-action 'none'(?:;|$)/);
  assert.match(policy, /(?:^|; )frame-ancestors 'none'(?:;|$)/);
  assert.match(policy, /(?:^|; )base-uri about:(?:;|$)/);
  assert.match(policy, /(?:^|; )script-src 'unsafe-inline' 'unsafe-eval' blob: data:(?:;|$)/);
  assert.match(policy, /(?:^|; )media-src data: blob:(?:;|$)/);
});

test('a page without data gets no title strip, one with data keeps it for its access controls', async () => {
  const plain = await artifactPage('<p>hi</p>', undefined, 'Mockup').text();
  assert.doesNotMatch(plain, /<header>/);
  assert.match(plain, /<title>Mockup<\/title>/);
  const data = await artifactPage('<p>hi</p>', undefined, 'Party', { endpoint: `https://site.example/a/${slug}/data`, mode: 'owner', tables: [] }).text();
  assert.match(data, /<header><span>Party<\/span><span class="badge">Owner access<\/span><\/header>/);
});

test('artifactPage streams stored Blob content as inert base64 for the viewer', async () => {
  const blob = new Blob(['<h1>Stored</h1>'], { type: 'application/octet-stream' });
  const response = artifactPage(blob, { 'Set-Cookie': clearArtifactTicketCookie(slug, true) });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8');
  const text = await response.text();
  assert.ok(text.includes(Buffer.from('<h1>Stored</h1>').toString('base64')));
  assert.ok(!text.includes('<h1>Stored</h1>'));
  assert.match(response.headers.get('set-cookie') ?? '', /Max-Age=0/);
});

test('private artifact gate uses a fresh nonce CSP and never embeds authored HTML', async () => {
  const a = privateArtifactGate(slug);
  const b = privateArtifactGate(slug);
  assert.equal(a.status, 200);
  assert.equal(a.headers.get('cache-control'), 'no-store');
  const policyA = a.headers.get('content-security-policy') ?? '';
  const policyB = b.headers.get('content-security-policy') ?? '';
  const nonceA = policyA.match(/script-src 'nonce-([+/a-zA-Z0-9=]+)'/)?.[1];
  assert.ok(nonceA);
  assert.equal(Buffer.from(nonceA, 'base64').length, 16);
  assert.notEqual(policyA, policyB);
  assert.match(policyA, /(?:^|; )connect-src 'self'(?:;|$)/);
  assert.match(policyA, /(?:^|; )frame-ancestors 'none'(?:;|$)/);
  const html = await a.text();
  assert.ok(html.includes(`<script nonce="${nonceA}">`));
  assert.ok(html.includes("localStorage.getItem('threadbear.token')"));
  assert.ok(html.includes('"/a/auth"'));
  // Same specificity, so the dark rules only win if they come after the light card.
  assert.ok(html.indexOf('@media (prefers-color-scheme: dark)') > html.indexOf('.card {'));
});

test('ticket cookie helpers format, parse, skip malformed values, and clear cleanly', () => {
  const cookie = artifactTicketCookie(slug, ticket, true);
  assert.match(cookie, new RegExp(`^${ARTIFACT_TICKET_COOKIE}=${ticket}; Path=/a/${slug}; HttpOnly; SameSite=Lax; Max-Age=30; Secure$`));
  assert.equal(readArtifactTicket(`other=1; ${ARTIFACT_TICKET_COOKIE}=bad; ${ARTIFACT_TICKET_COOKIE}=${ticket}`), ticket);
  assert.equal(readArtifactTicket(`${ARTIFACT_TICKET_COOKIE}=not-hex`), null);
  assert.equal(readArtifactTicket(null), null);
  assert.match(clearArtifactTicketCookie(slug, false), new RegExp(`^${ARTIFACT_TICKET_COOKIE}=; Path=/a/${slug}; HttpOnly; SameSite=Lax; Max-Age=0$`));
});

test('missing and unpublished links return an uncached 404', async () => {
  const response = artifactPage(null);
  assert.equal(response.status, 404);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(await response.text(), 'This artifact is unavailable.');
});

test('artifact viewer streams stop cleanly on a reader cancellation', async () => {
  const response = artifactPage(new Blob(['x'.repeat(MAX_ARTIFACT_BYTES)]));
  const reader = response.body!.getReader();
  assert.equal((await reader.read()).done, false);
  await reader.cancel();
  const tooBig = artifactPage(new Blob(['x'.repeat(MAX_ARTIFACT_BYTES + 1)]), { 'Set-Cookie': 'cleared' });
  assert.equal(tooBig.status, 413);
  assert.equal(tooBig.headers.get('set-cookie'), 'cleared');
});

type Listener = (event: Record<string, unknown>) => void;
// EventTarget's own methods, which the frame bridge borrows, on a fake window's.
type Target = { addEventListener(t: string, f: Listener): void; removeEventListener(t: string, f: Listener): void };
const fakeEventTarget = { prototype: {
  addEventListener(this: Target, t: string, f: Listener) { this.addEventListener(t, f); },
  removeEventListener(this: Target, t: string, f: Listener) { this.removeEventListener(t, f); },
  dispatchEvent() { return true; },
} };
function fakeWindow<T extends object>(extra: T) {
  const listeners = new Map<string, Listener[]>();
  return {
    ...extra,
    addEventListener(type: string, fn: Listener) { listeners.set(type, [...(listeners.get(type) ?? []), fn]); },
    removeEventListener(type: string, fn: Listener) { listeners.set(type, (listeners.get(type) ?? []).filter((l) => l !== fn)); },
    dispatch(type: string, event: Record<string, unknown> = {}) { for (const fn of listeners.get(type) ?? []) fn(event); },
  };
}

// location as a browser has it (hash reads "" for both no fragment and a
// bare "#"); a fragment navigation queues a hashchange, replaceState doesn't.
function fakeLocation(href: string, queue: (task: () => void) => void, win: () => { dispatch(type: string): void }) {
  const url = new URL(href);
  const navigations: string[] = [];
  const location = {
    get href() { return url.href; },
    get hash() { return url.hash; },
    get pathname() { return url.pathname; },
    get search() { return url.search; },
    replace(value: string) {
      const before = url.href;
      url.href = new URL(value, url.href).href;
      navigations.push(url.href);
      if (url.href !== before) queue(() => win().dispatch('hashchange'));
    },
  };
  const history = { state: null, replaceState(_: unknown, __: string, value: string) { url.href = new URL(value, url.href).href; } };
  return { location, history, navigations };
}

// The real viewer script and the real frame bridge, joined by one ordered task queue.
async function artifactInBrowser(href: string, data?: ArtifactDataConfig, html = '<h2 id="cost">Cost</h2>') {
  const page = await artifactPage(html, undefined, 'T', data).text();
  const finish = page.slice(page.lastIndexOf('<script>(()=>{') + 8, page.lastIndexOf('</script>'));
  const tasks: (() => void)[] = [];
  const queue = (task: () => void) => tasks.push(task);
  const flush = () => { while (tasks.length) tasks.shift()!(); };

  const top = fakeLocation(href, queue, () => viewer);
  const inner = fakeLocation('about:srcdoc', queue, () => frame);
  const sent: { seq: number }[] = [];
  const contentWindow = { postMessage(data: unknown, origin: string) {
    assert.equal(origin, '*');
    const copy = structuredClone(data);
    sent.push(copy as { seq: number });
    queue(() => frame.dispatch('message', { source: parent, data: copy }));
  } };
  const parent = { postMessage(data: unknown, origin: string) {
    assert.equal(origin, '*');
    const copy = structuredClone(data);
    queue(() => viewer.dispatch('message', { source: contentWindow, data: copy }));
  } };
  const iframe = fakeWindow({ contentWindow, srcdoc: '' });
  const elements = new Map<string, { hidden: boolean; textContent: string; href: string }>();
  const element = (id: string) => elements.get(id) ?? elements.set(id, { hidden: true, textContent: '', href: '', removeAttribute() {}, set onclick(_: unknown) {} } as never).get(id)!;
  const viewer = fakeWindow({
    location: top.location, history: top.history,
    document: { querySelector: () => iframe, getElementById: element },
    parts: [...page.matchAll(/parts.push\("([^"]+)"\)/g)].map((m) => m[1]),
    TextDecoder, atob, Uint8Array, URL, URLSearchParams,
  });
  const frame = fakeWindow({ parent, location: inner.location, history: inner.history, URL: class extends URL {}, Element: class {}, HTMLFormElement: class {}, HTMLAnchorElement: class {}, HTMLAreaElement: class {}, EventTarget: fakeEventTarget, Event: class {}, Blob, TextEncoder, TextDecoder, window: {} });
  runInNewContext(finish, viewer);
  // The frame parses its srcdoc: the bridge's script runs before anything authored.
  assert.match(iframe.srcdoc, /^<base href="about:srcdoc"><meta http-equiv="Content-Security-Policy" content="connect-src 'none'"><script>/);
  // The first script is the frame guard (artifact-sandbox-browser.test.ts runs it in real browsers); then the bridge.
  const [guard, bridge] = [...iframe.srcdoc.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  runInNewContext(bridge!, frame);
  // A #link clicked in the frame: a native jump within its about:srcdoc.
  const follow = (hash: string) => inner.location.replace('about:srcdoc' + hash);
  const load = () => { iframe.dispatch('load'); flush(); };
  const typeHash = (value: string) => { top.location.replace(value); flush(); };
  return { top: top.location, inner: inner.location, scrolls: inner.navigations, viewer, frame, contentWindow, follow, load, flush, typeHash, element, srcdoc: iframe.srcdoc, guard: guard!, seq: () => sent.at(-1)!.seq };
}

test('a #section in the link scrolls the page there, and #links in the page move the address bar', async () => {
  const at = await artifactInBrowser('https://threadbear.example/a/x#cost');
  // The page's own scripts already see the hash; the frame scrolls there once it has loaded.
  assert.equal(at.inner.href, 'about:srcdoc#cost');
  at.load();
  assert.deepEqual(at.scrolls, ['about:srcdoc#cost']);
  assert.equal(at.top.href, 'https://threadbear.example/a/x#cost');

  // A #link in the page: the address bar follows, "#" (the top) included.
  at.follow('#hint-ignored');
  at.flush();
  assert.equal(at.top.href, 'https://threadbear.example/a/x#hint-ignored');
  at.follow('#');
  at.flush();
  assert.equal(at.top.href, 'https://threadbear.example/a/x#');
  at.follow('#café');
  at.flush();
  assert.equal(at.top.href, 'https://threadbear.example/a/x#caf%C3%A9');

  // A hash typed in the address bar (or Back to one) scrolls the page.
  at.typeHash('#cost');
  assert.equal(at.inner.href, 'about:srcdoc#cost');
  // Back to the bare link, with a report from before it still on its way up (WebKit): it stays bare.
  at.follow('#hint-ignored');
  at.top.replace('https://threadbear.example/a/x');
  at.flush();
  assert.equal(at.top.href, 'https://threadbear.example/a/x');
  assert.equal(at.inner.href, 'about:srcdoc#');

  // Only the frame, only a fragment, only a current report.
  const report = (hash: unknown, source: unknown, seq: number) =>
    at.viewer.dispatch('message', { source, data: { type: 'threadbear.artifact.hash', hash, seq } });
  for (const [hash, source, seq] of [['#elsewhere', {}, at.seq()], ['https://evil.example/', at.contentWindow, at.seq()], ['/other', at.contentWindow, at.seq()], [7, at.contentWindow, at.seq()], ['#cost', at.contentWindow, at.seq() - 1]] as const) {
    report(hash, source, seq);
  }
  assert.equal(at.top.href, 'https://threadbear.example/a/x');
  report('#cost', at.contentWindow, at.seq());
  assert.equal(at.top.href, 'https://threadbear.example/a/x#cost');
  at.top.replace('https://threadbear.example/a/x');
  at.flush();
  assert.equal(at.top.href, 'https://threadbear.example/a/x');
});

test('an oversized hash in the address bar leaves later #links working', async () => {
  const at = await artifactInBrowser('https://threadbear.example/a/x');
  at.load();
  at.typeHash('#' + 'x'.repeat(20000));
  assert.equal(at.inner.href, 'about:srcdoc');
  at.follow('#cost');
  at.flush();
  assert.equal(at.top.href, 'https://threadbear.example/a/x#cost');
});

test('a hash the page sets for itself stays unless the link asked for one', async () => {
  // Opened bare: the page picks its own hash while it loads, and the address bar shows it once loaded.
  const bare = await artifactInBrowser('https://threadbear.example/a/x');
  assert.equal(bare.inner.href, 'about:srcdoc');
  bare.follow('#overview');
  bare.flush();
  assert.equal(bare.top.href, 'https://threadbear.example/a/x');
  bare.load();
  assert.equal(bare.top.href, 'https://threadbear.example/a/x#overview');
  assert.equal(bare.inner.href, 'about:srcdoc#overview');

  // Opened at #cost: a page that moves away while loading still ends up at #cost.
  const deep = await artifactInBrowser('https://threadbear.example/a/x#cost');
  deep.follow('#overview');
  deep.load();
  assert.equal(deep.top.href, 'https://threadbear.example/a/x#cost');
  assert.equal(deep.inner.href, 'about:srcdoc#cost');
});

test('outside links still reach the Open link bar under the about:srcdoc base', async () => {
  for (const data of [undefined, { endpoint: `https://threadbear.example/a/${slug}/data`, mode: 'public' as const, tables: [] }]) {
    const at = await artifactInBrowser(`https://threadbear.example/a/${slug}?owner=1#cost`, data);
    // The base comes before any authored markup, so a page's own base can't come first.
    const html = injectBridge('<!doctype html><base href="https://evil.example/"><a href="#cost">', at.srcdoc.slice(0, at.srcdoc.indexOf('</script>') + 9));
    assert.ok(html.indexOf('about:srcdoc') < html.indexOf('evil.example'));

    // Links resolve against the viewer's URL as they would without the base; #links stay in the page.
    const click = (raw: string) => {
      let prevented = false;
      // Under the base a.href can't resolve a relative link, so the bridge must not use it.
      const anchor = { href: raw.startsWith('#') ? 'about:srcdoc' + raw : raw, getAttribute: () => raw, hasAttribute: () => false };
      at.frame.dispatch('click', { target: { closest: () => anchor }, composedPath: () => [anchor], preventDefault() { prevented = true; } });
      at.flush();
      const shown = at.element('destination').textContent;
      at.element('link').hidden = true;
      return prevented ? shown : null;
    };
    assert.equal(click(' #cost'), null);
    assert.equal(click('https://example.com/'), 'https://example.com/');
    assert.equal(click('//example.org/x'), 'https://example.org/x');
    assert.equal(click('/a/other'), 'https://threadbear.example/a/other');
    assert.equal(click('next'), 'https://threadbear.example/a/next');
    assert.equal(click(''), `https://threadbear.example/a/${slug}?owner=1`);
    assert.equal(click('?tab=2'), `https://threadbear.example/a/${slug}?tab=2`);
    assert.equal(click('javascript:alert(1)'), null);
  }
});

test('artifactPage never forwards #code= or #token= fragments into the untrusted iframe', async () => {
  for (const frag of [
    '#code=tbp_0123456789abcdef',
    '#%63ode=tbp_0123456789abcdef',
    '#foo=1&code=tbp_0123456789abcdef',
    '#token=tb_deadbeef',
    '#%74oken=tb_deadbeef',
  ]) {
    const at = await artifactInBrowser(`https://threadbear.example/a/${slug}${frag}`);
    at.load();
    assert.equal(at.inner.hash, '', `leaked ${frag}`);
    assert.ok(!at.srcdoc.includes('tbp_') && !at.srcdoc.includes('tb_deadbeef'), `embedded ${frag}`);
  }
});

test('private artifact gate offers request access for visitors, deep-links owners, auto-unlocks on storage, and polls until public', async () => {
  type FakeEl = {
    textContent: string;
    href: string;
    value: string;
    disabled: boolean;
    hidden: boolean;
    attrs: Record<string, string>;
    listeners: Record<string, Listener[]>;
    setAttribute(k: string, v: string): void;
    addEventListener(t: string, fn: Listener): void;
  };
  const ALL_GATE_IDS = [
    'title', 'note', 'actions', 'action', 'secondary',
    'req-form', 'req-name', 'req-submit', 'req-error', 'req-wait',
    'owner-footer', 'owner-signin', 'other', 'other-primary', 'help',
  ];
  async function runGate(opts?: {
    publicFallbackUrl?: string;
    initialToken?: string;
    authStatus?: number;
    requestResponse?: { status: number; body?: unknown };
    statusResponse?: { status: number; body?: unknown };
  }) {
    const html = await privateArtifactGate(slug, undefined, opts?.publicFallbackUrl ? { publicFallbackUrl: opts.publicFallbackUrl } : undefined).text();
    const match = html.match(/<script nonce="[^"]+">([\s\S]+)<\/script>/);
    assert.ok(match);
    const store = new Map<string, string>(opts?.initialToken ? [['threadbear.token', opts.initialToken]] : []);
    const session = new Map<string, string>();
    const elements: Record<string, FakeEl> = {};
    for (const id of ALL_GATE_IDS) {
      elements[id] = {
        textContent: '',
        href: '',
        value: '',
        disabled: false,
        hidden: true,
        attrs: {},
        listeners: {},
        setAttribute(k, v) { this.attrs[k] = v; },
        addEventListener(t, fn) { (this.listeners[t] ??= []).push(fn); },
      };
    }
    const docListeners = new Map<string, Listener[]>();
    let visibilityState = 'visible';
    let cookie = '';
    let reloads = 0;
    let status = opts?.authStatus ?? 204;
    let statusResp = opts?.statusResponse ?? { status: 200, body: { ok: true, public: false } };
    const intervals = new Map<number, () => void>();
    let nextTimer = 1;
    const fetches: { url: string; auth: string; body?: string }[] = [];
    const win = fakeWindow({
      document: {
        getElementById: (id: string) => elements[id],
        addEventListener: (t: string, fn: Listener) => { docListeners.set(t, [...(docListeners.get(t) ?? []), fn]); },
        get visibilityState() { return visibilityState; },
        get cookie() { return cookie; },
        set cookie(v: string) {
          if (v.includes('Max-Age=0')) cookie = '';
          else cookie = v.split(';')[0] ?? '';
        },
      },
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, v),
        removeItem: (k: string) => void store.delete(k),
      },
      sessionStorage: {
        getItem: (k: string) => session.get(k) ?? null,
        setItem: (k: string, v: string) => void session.set(k, v),
        removeItem: (k: string) => void session.delete(k),
      },
      setInterval: (fn: () => void) => { const id = nextTimer++; intervals.set(id, fn); return id; },
      clearInterval: (id: number) => { intervals.delete(id); },
      location: { href: `https://threadbear.example/a/${slug}`, reload() { reloads++; } },
      fetch: async (url: string, init: { headers?: Record<string, string>; body?: string } = {}) => {
        fetches.push({ url, auth: init.headers?.Authorization ?? '', body: init.body });
        if (url.endsWith('/access-request')) {
          const r = opts?.requestResponse ?? { status: 200, body: { ok: true, status: 'pending' } };
          return { status: r.status, ok: r.status >= 200 && r.status < 300, json: async () => r.body };
        }
        if (url.endsWith('/access-status')) {
          return { status: statusResp.status, ok: statusResp.status >= 200 && statusResp.status < 300, json: async () => statusResp.body };
        }
        return { status };
      },
    });
    const flushMicrotasks = async () => {
      for (let i = 0; i < 6; i++) await Promise.resolve();
    };
    runInNewContext(match[1], win);
    await flushMicrotasks();
    return {
      elements,
      store,
      fetches,
      flushMicrotasks,
      get reloads() { return reloads; },
      setStatus(next: number) { status = next; },
      setStatusResponse(next: { status: number; body?: unknown }) { statusResp = next; },
      setVisibility(v: string) { visibilityState = v; },
      tickPoll() { for (const fn of [...intervals.values()]) fn(); },
      dispatchStorage(key: string, newValue: string | null) {
        if (newValue !== null) store.set(key, newValue);
        win.dispatch('storage', { key, newValue });
      },
    };
  }

  // Unsigned visitor on a private page sees Request access form + subtle Owner sign-in footer.
  const unsigned = await runGate();
  assert.equal(unsigned.elements['req-form'].hidden, false);
  assert.equal(unsigned.elements['owner-footer'].hidden, false);
  assert.equal(unsigned.elements['owner-signin'].href, `threadbear://sign-in?page=${slug}`);
  assert.equal(unsigned.elements.help.hidden, true);
  unsigned.elements.other.listeners.click[0]({});
  assert.equal(unsigned.elements.help.hidden, false);

  // Submitting Request access posts name, enters waiting state, and reloads once public.
  unsigned.elements['req-name'].value = 'Mike';
  unsigned.elements['req-form'].listeners.submit[0]({ preventDefault() {} });
  await unsigned.flushMicrotasks();
  assert.equal(unsigned.fetches[0].url, `/a/${slug}/access-request`);
  assert.equal(unsigned.fetches[0].body, JSON.stringify({ name: 'Mike' }));
  assert.equal(unsigned.elements.title.textContent, 'Request sent');
  assert.equal(unsigned.elements['req-wait'].hidden, false);
  assert.equal(unsigned.reloads, 0);
  unsigned.tickPoll();
  await unsigned.flushMicrotasks();
  assert.equal(unsigned.reloads, 0);
  unsigned.setStatusResponse({ status: 200, body: { ok: true, public: true } });
  unsigned.tickPoll();
  await unsigned.flushMicrotasks();
  assert.equal(unsigned.reloads, 1);

  // Signing in from another tab fires a storage event and unlocks automatically.
  const unsignedOwner = await runGate();
  unsignedOwner.dispatchStorage('threadbear.token', 'tb_fresh');
  await unsignedOwner.flushMicrotasks();
  assert.equal(unsignedOwner.fetches.length, 1);
  assert.equal(unsignedOwner.fetches[0].auth, 'Bearer tb_fresh');
  assert.equal(unsignedOwner.reloads, 1);

  // Public page ?owner=1 carries &owner=1 in the deep link and does not show Request access.
  const owner = await runGate({ publicFallbackUrl: `/a/${slug}` });
  assert.equal(owner.elements['req-form'].hidden, true);
  assert.equal(owner.elements.action.href, `threadbear://sign-in?page=${slug}&owner=1`);
  assert.equal(owner.elements.secondary.href, `/a/${slug}`);

  // Expired token (401) is cleared and shows the request gate with owner sign-in footer.
  const expired = await runGate({ initialToken: 'tb_old', authStatus: 401 });
  assert.equal(expired.store.get('threadbear.token'), undefined);
  assert.equal(expired.elements['req-form'].hidden, false);
  assert.equal(expired.elements['owner-signin'].href, `threadbear://sign-in?page=${slug}`);

  // Fresh token arriving via storage while an old-token check is still in flight retries and unlocks.
  const html = await privateArtifactGate(slug).text();
  const match = html.match(/<script nonce="[^"]+">([\s\S]+)<\/script>/);
  assert.ok(match);
  const store = new Map<string, string>([['threadbear.token', 'tb_old']]);
  const session = new Map<string, string>();
  const elements: Record<string, { textContent: string; href: string; value: string; disabled: boolean; hidden: boolean; setAttribute(): void; addEventListener(): void }> = {};
  for (const id of ALL_GATE_IDS) {
    elements[id] = { textContent: '', href: '', value: '', disabled: false, hidden: true, setAttribute() {}, addEventListener() {} };
  }
  let cookie = '';
  let reloads = 0;
  const fetches: { auth: string; resolve: (res: { status: number }) => void }[] = [];
  const win = fakeWindow({
    document: {
      getElementById: (id: string) => elements[id],
      addEventListener() {},
      visibilityState: 'visible',
      get cookie() { return cookie; },
      set cookie(v: string) { cookie = v.includes('Max-Age=0') ? '' : (v.split(';')[0] ?? ''); },
    },
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    },
    sessionStorage: {
      getItem: (k: string) => session.get(k) ?? null,
      setItem: (k: string, v: string) => void session.set(k, v),
      removeItem: (k: string) => void session.delete(k),
    },
    setInterval: () => 1,
    clearInterval: () => {},
    location: { href: `https://threadbear.example/a/${slug}`, reload() { reloads++; } },
    fetch: (_url: string, init: { headers?: Record<string, string> }) =>
      new Promise<{ status: number }>((resolve) => {
        fetches.push({ auth: init.headers?.Authorization ?? '', resolve });
      }),
  });
  runInNewContext(match[1], win);
  assert.equal(fetches.length, 1);
  assert.equal(fetches[0].auth, 'Bearer tb_old');
  // Another tab signs in before the old 401 returns.
  store.set('threadbear.token', 'tb_new');
  win.dispatch('storage', { key: 'threadbear.token', newValue: 'tb_new' });
  fetches[0].resolve({ status: 401 });
  for (let i = 0; i < 6; i++) await Promise.resolve();
  assert.equal(store.get('threadbear.token'), 'tb_new');
  assert.equal(fetches.length, 2);
  assert.equal(fetches[1].auth, 'Bearer tb_new');
  fetches[1].resolve({ status: 204 });
  for (let i = 0; i < 6; i++) await Promise.resolve();
  assert.equal(reloads, 1);
});

test('access-request path parsers and requester name sanitizer enforce strict bounds and strip bidi/combining spoofing', () => {
  assert.equal(artifactAccessRequestSlug(`/a/${slug}/access-request`), slug);
  assert.equal(artifactAccessRequestSlug(`/a/${slug}`), null);
  assert.equal(artifactAccessStatusSlug(`/a/${slug}/access-status`), slug);
  assert.equal(artifactAccessStatusSlug(`/a/bad/access-status`), null);
  assert.equal(sanitizeRequesterName('  Mike\t\nCann  '), 'Mike Cann');
  assert.equal(sanitizeRequesterName('   \u0007  '), undefined);
  assert.equal(sanitizeRequesterName('a'.repeat(80))?.length, 40);
  // Bidi override, zero-width joiner, and combining marks are stripped.
  assert.equal(sanitizeRequesterName('Mike\u202E\u200B\u0301'), 'Mike');
});

// The frame guard on its own, in a stand-in for the frame's window: just
// enough DOM for it to take hold of (the real thing: artifact-sandbox-browser.test.ts).
function guardedFrame(guard: string, opts: { noObserver?: boolean; inBody?: boolean } = {}) {
  class NodeList { items: unknown[]; constructor(items: unknown[]) { this.items = items; } get length() { return this.items.length; } item(i: number) { return this.items[i]; } }
  const removed: unknown[] = [];
  const observed: unknown[] = [];
  const written: string[] = [];
  const parsed: string[] = [];
  const shadowInits: Record<string, unknown>[] = [];
  let frames: unknown[] = [];
  let cleared = 0;
  let stopped = 0;
  let notify = () => {};
  class Element {
    remove() { removed.push(this); frames = frames.filter((f) => f !== this); }
    attachShadow(init: Record<string, unknown>) { shadowInits.push({ ...init }); return new ShadowRoot(); }
    setHTMLUnsafe(html: string) { parsed.push(html); }
  }
  class DocumentFragment { querySelectorAll() { return new NodeList(frames.filter((f) => (f as { root?: unknown }).root === this)); } }
  class ShadowRoot extends DocumentFragment { setHTMLUnsafe(html: string) { parsed.push(html); } }
  class Document {
    static parseHTMLUnsafe(html: string) { parsed.push(html); }
    querySelectorAll() { return new NodeList(frames.filter((f) => !(f as { root?: unknown }).root)); }
    replaceChildren() { cleared++; frames = []; }
    // The guard joins a call's arguments into one string before it gets here.
    write(...s: string[]) { written.push(s.join('')); }
    writeln(...s: string[]) { written.push(s.join('')); }
  }
  class MutationObserver {
    constructor(fn: () => void) { notify = fn; }
    observe(target: unknown, o: Record<string, unknown>) { assert.equal(Object.getPrototypeOf(o), null); assert.equal(o.subtree, true); observed.push(target); }
  }
  const document = new Document();
  const win: Record<string, unknown> = {
    Object, Reflect, String, TypeError, NodeList, Element, DocumentFragment, ShadowRoot, Document, Range: class {},
    ...(opts.noObserver ? {} : { MutationObserver }),
    document: Object.assign(document, { documentElement: { replaceChildren() { cleared++; } }, body: opts.inBody ? {} : null }),
    stop() { stopped++; },
    RTCPeerConnection: class {}, webkitRTCPeerConnection: class {}, RTCDataChannel: class {}, RTCSessionDescription: class {},
  };
  // window.length counts the document's frames, and one the page has hidden where no query finds it.
  Object.defineProperty(win, 'length', { get: () => frames.filter((f) => [undefined, 'hidden'].includes((f as { root?: string }).root)).length, configurable: true });
  win.window = win;
  runInNewContext(guard, win);
  return {
    win, document, removed, observed, written, parsed, shadowInits,
    cleared: () => cleared, stopped: () => stopped,
    addFrame(root?: unknown) { const f = Object.assign(new Element(), { root }); frames.push(f); notify(); return f; },
    hideFrame() { frames.push(Object.assign(new Element(), { root: 'hidden' })); notify(); },
  };
}

test('the frame guard takes WebRTC away for good before the page runs', async () => {
  const at = await artifactInBrowser('https://threadbear.example/a/x');
  assert.ok(at.srcdoc.indexOf(at.guard) < at.srcdoc.indexOf('threadbear.artifact.hash'), 'the guard runs before the bridge and the page');
  const frame = guardedFrame(at.guard);
  for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'mozRTCPeerConnection', 'RTCDataChannel', 'RTCSessionDescription', 'RTCIceTransport']) {
    assert.equal(frame.win[name], undefined, name);
    const d = Object.getOwnPropertyDescriptor(frame.win, name)!;
    assert.equal(d.configurable, false, name);
    assert.equal(d.writable, false, name);
  }
  assert.equal(frame.stopped(), 0);
  assert.deepEqual(frame.observed, [frame.document]);
});

test('the frame guard removes nested frames, in shadow roots too, and clears a page hiding one', async () => {
  const { guard } = await artifactInBrowser('https://threadbear.example/a/x');
  const frame = guardedFrame(guard);
  const inDocument = frame.addFrame();
  assert.deepEqual(frame.removed, [inDocument]);

  // attachShadow reports each root, closed ones included, and a clone never copies one.
  const host = new (frame.win.Element as new () => { attachShadow(init: object): unknown })();
  const root = host.attachShadow({ mode: 'closed', clonable: true, delegatesFocus: true });
  assert.deepEqual(frame.shadowInits, [{ mode: 'closed', clonable: false, delegatesFocus: true, slotAssignment: undefined, serializable: undefined, customElementRegistry: undefined, referenceTarget: undefined }]);
  assert.equal(frame.observed.at(-1), root);
  const inShadow = frame.addFrame(root);
  assert.equal(frame.removed.at(-1), inShadow);
  // A setter on Array.prototype can't keep a root off the list (Gemini's review).
  runInNewContext('Object.defineProperty(Array.prototype, 1, { set() {}, configurable: true })', frame.win);
  const hidden = host.attachShadow({ mode: 'closed' });
  const inHidden = frame.addFrame(hidden);
  assert.equal(frame.removed.at(-1), inHidden);
  assert.equal(frame.cleared(), 0);

  // A frame it can't find or remove but the window still counts: the whole page goes.
  frame.hideFrame();
  assert.equal(frame.cleared(), 1);
});

test('declarative shadow roots are switched off, in the page and in what its scripts parse', async () => {
  const at = await artifactInBrowser('https://threadbear.example/a/x', undefined, '<div><template ShadowRootMode="closed"><iframe></iframe></template></div>');
  const authored = at.srcdoc.slice(at.srcdoc.lastIndexOf('</script>') + 9);
  assert.equal(authored, '<div><template tbDsdOff="closed"><iframe></iframe></template></div>');

  const frame = guardedFrame(at.guard);
  const el = new (frame.win.Element as new () => { setHTMLUnsafe(html: string): void })();
  el.setHTMLUnsafe('<template SHADOWROOTMODE=open>');
  (frame.win.Document as unknown as { parseHTMLUnsafe(html: string): void }).parseHTMLUnsafe('<template shadowrootmode=open>');
  assert.deepEqual(frame.parsed, ['<template tbDsdOff=open>', '<template tbDsdOff=open>']);
  // A write that ends partway into the name gets a zero-width space, so the
  // next write (or the page after the script) can't finish it.
  frame.document.write('<div><template shadowroot');
  frame.document.write('mode="closed">', '<p>');
  frame.document.writeln('<template shadowrootmode=open>');
  frame.document.write('plain', ' S');
  frame.document.write('<template a="x"sh');
  frame.document.write('shadowroot');
  assert.deepEqual(frame.written, ['<div><template shadowroot\u200b', 'mode="closed"><p>', '<template tbDsdOff=open>', 'plain S\u200b', '<template a="x"sh\u200b', 'shadowroot\u200b']);
  // Only where an attribute name could start: ordinary writes split anywhere else stay as they are.
  frame.written.length = 0;
  frame.document.write('<div id="status');
  frame.document.write('<p>Thanks');
  frame.document.write('<style>.cards');
  frame.document.writeln('<script>const x = this s');
  assert.deepEqual(frame.written, ['<div id="status', '<p>Thanks', '<style>.cards', '<script>const x = this s']);
});

test('a frame guard that cannot take hold stops the page before anything authored runs', async () => {
  const { guard } = await artifactInBrowser('https://threadbear.example/a/x');
  const frame = guardedFrame(guard, { noObserver: true });
  assert.equal(frame.stopped(), 1);
  assert.equal(frame.cleared(), 1);
  // Nor if it finds itself in the body, where the frame's own CSP meta wouldn't count.
  const late = guardedFrame(guard, { inBody: true });
  assert.equal(late.stopped(), 1);
  assert.equal(guardedFrame(guard).stopped(), 0);
});

test('Live page previews use authored metadata or visible text within a bounded prefix', async () => {
  const { readPreviewText } = await import('../../../convex/livePagePreview.ts');
  const read = (html: string) => readPreviewText(new Blob([html]), 'index');
  const intro = 'Bring a picnic to the foreshore on Saturday. Tap to RSVP.';
  assert.deepEqual(await read(`<title>Picnic</title><meta content="Party &amp; lunch" property="og:title">
    <meta name="description" content="old"><meta property='og:description' content="A &quot;new&quot; plan">`),
  { title: 'Party & lunch', description: 'A "new" plan' });
  assert.deepEqual(await read(`<!-- <title>old</title> --><script>const s = '<h1>ignore</h1>'</script>
    <template><p>${intro} old</p></template><svg><title>icon</title></svg>
    <h1>Southwest <em>Tech</em> picnic</h1><p>Skip</p><p hidden>${intro} cancelled</p><p>${intro}</p>`),
  { title: 'Southwest Tech picnic', description: intro });
  assert.deepEqual(await read(' '.repeat(140_000) + '<title>Too late</title>'), { title: 'index', description: '' });
  assert.deepEqual(await readPreviewText('<title>A &amp; B</title><h1>C</h1>', 'index'), { title: 'A & B', description: '' });
});

test('the Live page renderer makes a landscape PNG using Threadbear’s static assets', async () => {
  const { readFile } = await import('node:fs/promises');
  const { drawPreview } = await import('../../../convex/drawPreview.ts');
  const asset = (path: string) => readFile(new URL('../../../web/public/' + path, import.meta.url));
  const icon = await asset('icon.png');
  const fontBuffers = await Promise.all(['fonts/allo/Allo-Bold.otf', 'fonts/allo/Allo-Regular.otf', 'fonts/Caveat-Bold.ttf'].map(asset));
  const text = { title: 'A & B <picnic>', description: 'Saturday '.repeat(22) };
  const png = Buffer.from(await drawPreview(text, { icon, fontBuffers }));
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(png.readUInt32BE(16), 1200);
  assert.equal(png.readUInt32BE(20), 630);
  assert.ok(png.length < 1_000_000);
});
