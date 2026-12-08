// The What's new page's cards for a fork's Updates panel (src/changelog.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CHANGELOG_SITES, changelogFor, fetchFeed, readFeed } from '../../src/changelog.ts';
import { commit, git, signedTag, upstreamFor, world } from '../helpers/upstream-harness.ts';

const SITE = 'https://threadbear.mikecann.app';

const feed = {
  releases: [
    {
      release: '2026-11-16',
      highlights: [{ kind: 'changed', title: 'Pick who reviews code', text: 'Settings lists them in order.', media: { type: 'image', src: 'code-reviewers.webp' } }],
      added: 1,
      changed: 3,
      fixed: 6,
    },
    {
      release: '2026-11-14',
      highlights: [
        { kind: 'added', title: 'Open Anything', text: 'Press it and type.', media: { type: 'clip', src: 'open-anything.mp4', poster: 'open-anything.webp' } },
        // Each of these is left out, and only it.
        { kind: 'removed', title: 'A kind there is no such thing as', text: 'x', media: { type: 'image', src: 'a.webp' } },
        { kind: 'added', title: 'A picture outside its folder', text: 'x', media: { type: 'image', src: '../../evil.webp' } },
        { kind: 'added', title: 'A clip as its own picture', text: 'x', media: { type: 'clip', src: 'a.mp4', poster: 'a.mp4' } },
        { kind: 'added', title: 'Elsewhere', text: 'x', media: { type: 'image', src: 'https://evil.example/a.webp' } },
        { kind: 'added', title: '', text: 'x', media: { type: 'image', src: 'a.webp' } },
        { kind: 'added', title: 'x'.repeat(121), text: 'x', media: { type: 'image', src: 'a.webp' } },
      ],
      added: 4,
      changed: -2,
      fixed: 'seven',
    },
    { release: '2026-11-12', highlights: [], added: 2, changed: 0, fixed: 0 },
  ],
};

test("readFeed: the releases asked for, in their order, each card checked and pointed at the site's own files", () => {
  const got = readFeed(SITE, feed, ['release/2026-11-16', 'release/2026-11-15', 'release/2026-11-14']);
  assert.deepEqual(got, {
    page: `${SITE}/changelog`,
    releases: [
      {
        tag: 'release/2026-11-16',
        link: `${SITE}/changelog#2026-11-16`,
        highlights: [{ kind: 'changed', title: 'Pick who reviews code', text: 'Settings lists them in order.', picture: `${SITE}/media/changelog/2026-11-16/code-reviewers.webp` }],
        added: 1,
        changed: 3,
        fixed: 6,
      },
      // 15 Nov has no entry (yet), so it isn't here and the panel shows its notes.
      {
        tag: 'release/2026-11-14',
        link: `${SITE}/changelog#2026-11-14`,
        highlights: [{ kind: 'added', title: 'Open Anything', text: 'Press it and type.', picture: `${SITE}/media/changelog/2026-11-14/open-anything.webp`, clip: true }],
        added: 4,
        changed: 0,
        fixed: 0,
      },
    ],
  });
});

test('readFeed: nothing for a feed that has none of them, or that is not a feed', () => {
  assert.equal(readFeed(SITE, feed, ['release/2026-11-15']), undefined);
  for (const bad of [null, 'x', {}, { releases: 'x' }, { releases: [{ release: '../x' }] }]) assert.equal(readFeed(SITE, bad, ['release/2026-11-16']), undefined);
});

test("changelogFor: only Mike's repo has a page; anyone else's releases keep their notes", async () => {
  let asked = '';
  const get = async (site: string) => {
    asked = site;
    return feed;
  };
  assert.equal(CHANGELOG_SITES['github.com/mikecann/threadbear'], SITE);
  assert.equal((await changelogFor('github.com/mikecann/threadbear', ['release/2026-11-16'], get))?.releases.length, 1);
  assert.equal(asked, SITE);
  asked = '';
  assert.equal(await changelogFor('github.com/someone/threadbear', ['release/2026-11-16'], get), undefined);
  assert.equal(asked, '');
});

test("a fork's available release carries the page's cards for the releases main doesn't have, and a page that can't be read changes nothing else", async () => {
  const w = world();
  commit(w.mike, 'b.txt', 'Second');
  signedTag(w.mike, 'release/2026-10-30', w.mikeKey.priv);
  git(w.mike, 'push', '-q', 'origin', 'main', '--tags');

  const asked: string[][] = [];
  const cards = { page: `${SITE}/changelog`, releases: [{ tag: 'release/2026-10-30', link: `${SITE}/changelog#2026-10-30`, highlights: [], added: 1, changed: 0, fixed: 0 }] };
  let s = await upstreamFor(w.theirs, w.home, undefined, {
    changelog: async (_key: string, tags: string[]) => {
      asked.push(tags);
      return cards;
    },
  }).check();
  assert.equal(s.state, 'available');
  assert.deepEqual(s.release?.changelog, cards);
  assert.deepEqual(asked, [['release/2026-10-30']]);

  s = await upstreamFor(w.theirs, w.home, undefined, {
    changelog: async () => {
      throw new Error('offline');
    },
  }).check();
  assert.equal(s.state, 'available');
  assert.equal(s.release?.tag, 'release/2026-10-30');
  assert.equal(s.release?.changelog, undefined);

  // Nothing to bring in, nothing to ask the page.
  git(w.theirs, 'merge', '-q', '--no-edit', 'refs/threadbear/upstream/2026-10-30');
  asked.length = 0;
  s = await upstreamFor(w.theirs, w.home, undefined, { changelog: async (_k: string, tags: string[]) => (asked.push(tags), cards) }).check();
  assert.equal(s.state, 'idle');
  assert.deepEqual(asked, []);
});

// Finding 227 (Daybreak, 3 Dec 2026): the feed was read whole before its
// size was checked, so an origin streaming without end filled the runner's memory.
const LIMIT = 512 * 1024;
function streamed(chunks: () => Iterator<Uint8Array>, headers: Record<string, string> = {}) {
  let pulled = 0;
  let cancelled = false;
  const it = chunks();
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      const n = it.next();
      if (n.done) return c.close();
      pulled += n.value.byteLength;
      c.enqueue(n.value);
    },
    cancel() {
      cancelled = true;
    },
  });
  const fetchFn = (async () => new Response(body, { headers: { 'content-type': 'application/json', ...headers } })) as typeof fetch;
  return { fetchFn, pulled: () => pulled, cancelled: () => cancelled };
}

test('finding 227: a feed streamed past the limit with no Content-Length is cut off at the limit', async () => {
  const chunk = new Uint8Array(64 * 1024).fill(0x20);
  const s = streamed(function* () {
    for (;;) yield chunk;
  });
  await assert.rejects(fetchFeed(SITE, 15_000, s.fetchFn), /too big/);
  assert.equal(s.cancelled(), true, 'the download was stopped');
  assert.ok(s.pulled() <= LIMIT + 2 * chunk.byteLength, `read ${s.pulled()} bytes`);
});

test('finding 227: a declared Content-Length over the limit is refused before reading', async () => {
  const s = streamed(function* () {
    yield new TextEncoder().encode('{}');
  }, { 'content-length': String(LIMIT + 1) });
  await assert.rejects(fetchFeed(SITE, 15_000, s.fetchFn), /too big/);
  assert.equal(s.cancelled(), true, 'the body was dropped unread');
});

test('finding 227: multibyte text split across chunks is counted in bytes and decoded whole', async () => {
  const json = new TextEncoder().encode(JSON.stringify({ releases: [], note: 'café 🐻 naïve' }));
  const s = streamed(function* () {
    for (let i = 0; i < json.length; i += 3) yield json.slice(i, i + 3);
  });
  assert.deepEqual(await fetchFeed(SITE, 15_000, s.fetchFn), { releases: [], note: 'café 🐻 naïve' });
  // Just under the limit in characters but over it in bytes: refused.
  const wide = new TextEncoder().encode(`"${'é'.repeat(LIMIT / 2)}"`);
  const t = streamed(function* () {
    for (let i = 0; i < wide.length; i += 4096) yield wide.slice(i, i + 4096);
  });
  await assert.rejects(fetchFeed(SITE, 15_000, t.fetchFn), /too big/);
});

test('finding 227: a small feed reads as before, and a stalled one still times out', async () => {
  const s = streamed(function* () {
    yield new TextEncoder().encode(JSON.stringify(feed));
  });
  assert.deepEqual(await fetchFeed(SITE, 15_000, s.fetchFn), feed);
  // A leading BOM is dropped, as Response.text() dropped it.
  const bom = streamed(function* () {
    yield new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('{"releases":[]}')]);
  });
  assert.deepEqual(await fetchFeed(SITE, 15_000, bom.fetchFn), { releases: [] });
  const stalled = (async (_u: unknown, init?: RequestInit) => {
    const signal = init?.signal;
    return new Response(new ReadableStream({
      start(c) {
        signal?.addEventListener('abort', () => c.error(signal.reason));
      },
    }));
  }) as typeof fetch;
  // AbortSignal.timeout's timer doesn't keep Node running by itself.
  const alive = setTimeout(() => undefined, 5_000);
  try {
    await assert.rejects(fetchFeed(SITE, 50, stalled), (e: Error) => e.name === 'TimeoutError');
  } finally {
    clearTimeout(alive);
  }
});
