// The What's new page's cards for a fork's Updates panel (src/changelog.ts).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { askAboutLateCards, findTour, selectHighlights, type LateCards } from '../../src/whats-new-tour.ts';
import { releaseTreeAtAsync } from '../../src/update.ts';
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

const release = '2026-12-14';
const tag = 'release/' + release;
const picture = 'a.webp';
const highlight = { kind: 'added', title: 'Video', text: 'Play a clip.', audience: 'public', media: { type: 'clip', poster: picture, src: 'a.mp4' } };
const tourFeed = (highlights: unknown[]) => ({ releases: [{ release, highlights }] });

test('tour requires a public card even on a machine with all experiments on', () => {
  for (const changes of [
    { audience: undefined }, { audience: 'experimental' }, { experiment: 'sendFastOnce' },
    { experimental: true }, { flag: 'anything' }, { featureFlag: 'setting' }, { text: 'Enable this experiment.' },
    { media: { type: 'image', src: '../no.webp' } },
  ]) assert.deepEqual(selectHighlights(tourFeed([{ ...highlight, ...changes }]), tag), []);
  const many = Array.from({ length: 8 }, (_, i) => ({ ...highlight, media: { type: 'image', src: 'image-' + i + '.webp' } }));
  assert.equal(selectHighlights(tourFeed(many), tag).length, 6);
  const cards = selectHighlights(tourFeed([highlight]), tag);
  assert.deepEqual(cards, [{ kind: 'added', title: 'Video', text: 'Play a clip.', picture: SITE + '/media/changelog/' + release + '/a.webp', video: SITE + '/media/changelog/' + release + '/a.mp4' }]);
  assert.deepEqual(selectHighlights(tourFeed([highlight]), tag, []), []);
  assert.deepEqual(selectHighlights(tourFeed([highlight]), tag, ['b.webp']), []);
  assert.equal(selectHighlights(tourFeed([{ ...highlight, media: { ...highlight.media, src: 'https://example.com/b.mp4' } }]), tag)[0].video, undefined);
});

test('a verified release alone cannot invite a fork. Its retained cards wait for both running builds', async () => {
  const w = world();
  for (const dir of ['runner/src', 'desktop']) fs.mkdirSync(path.join(w.mike, dir), { recursive: true });
  commit(w.mike, 'runner/src/a', 'New runner');
  const released = commit(w.mike, 'desktop/a', 'New desktop');
  signedTag(w.mike, tag, w.mikeKey.priv);
  git(w.mike, 'push', '-q', 'origin', 'main', '--tags');
  const fork = upstreamFor(w.theirs, w.home);
  assert.equal((await fork.check()).release?.commit, released);
  const old = git(w.theirs, 'rev-parse', 'HEAD');
  git(w.theirs, 'merge', '--no-ff', '-q', '--no-edit', released);
  const landed = git(w.theirs, 'rev-parse', 'HEAD');
  git(w.theirs, 'remote', 'set-url', 'upstream', 'https://github.com/mikecann/threadbear.git');
  const desktop = { commit: landed, short: landed.slice(0, 7), tree: git(w.theirs, 'rev-parse', 'HEAD:desktop') };
  const runner = { commit: landed, checkout: w.theirs, dirty: false, tree: await releaseTreeAtAsync(w.theirs, 'runner/', landed) };
  const get = async () => tourFeed([highlight, { ...highlight, media: { type: 'image', src: 'b.webp' } }]);
  const options = { runner, desktop, upstream: fork, publisher: false, get };
  assert.equal(await findTour(options), undefined);
  const threadId = '99531f70-0731-47a8-835c-335c4ed18cd9';
  execFileSync(process.execPath, [path.resolve(import.meta.dirname, '../../../scripts/record-tour.mjs'), release, landed, picture], { cwd: w.theirs, env: { ...process.env, THREADBEAR_THREAD_ID: threadId } });
  assert.equal(await findTour({ ...options, runner: { ...runner, dirty: true } }), undefined);
  assert.equal(await findTour({ ...options, desktop: { ...desktop, commit: old, tree: 'old' } }), undefined);
  assert.equal(await findTour({ ...options, runner: { ...runner, commit: old, tree: 'old' } }), undefined);
  assert.equal(await findTour({ ...options, get: async () => tourFeed([]) }), undefined);
  const offer = await findTour({ ...options, desktop: { ...desktop, commit: old }, runner: { ...runner, commit: old } });
  assert.deepEqual(offer, { tag, link: SITE + '/changelog#' + release, offer: true, threadId, highlights: selectHighlights(tourFeed([highlight]), tag) });

  // Landed before the pictures were out: a check is asked for once they are, and nothing shows until it answers.
  const record = (...args: string[]) => execFileSync(process.execPath, [path.resolve(import.meta.dirname, '../../../scripts/record-tour.mjs'), ...args], { cwd: w.theirs, stdio: 'pipe', env: { ...process.env, THREADBEAR_THREAD_ID: threadId } });
  const late: LateCards[] = [];
  const waiting = { ...options, late: (c: LateCards) => void late.push(c) };
  record(release, landed, '--pending');
  assert.equal(await findTour({ ...waiting, get: async () => tourFeed([{ ...highlight, audience: 'experimental' }]) }), undefined);
  assert.equal(await findTour({ ...waiting, runner: { ...runner, commit: old, tree: 'old' } }), undefined);
  assert.deepEqual(late, []);
  assert.equal(await findTour(waiting), undefined);
  assert.deepEqual(late, [{ date: release, commit: landed, threadId }]);
  record(release, landed, '--late', picture);
  assert.deepEqual(await findTour(waiting), offer);
  assert.equal(late.length, 1);

  git(w.theirs, 'update-ref', 'refs/threadbear/upstream/' + release, released);
  assert.equal(await findTour(options), undefined);

  // The publisher can replay the last illustrated, signed release while the next one waits for its cards.
  git(w.mike, 'remote', 'set-url', 'origin', 'https://github.com/mikecann/threadbear.git');
  fs.mkdirSync(path.join(w.mike, 'site/changelog'), { recursive: true });
  commit(w.mike, 'site/changelog/' + release + '.json', JSON.stringify(tourFeed([highlight]).releases[0]));
  signedTag(w.mike, 'release/2026-12-15', w.mikeKey.priv);
  const replay = await findTour({ ...options, publisher: true, runner: { ...runner, checkout: w.mike, commit: released }, upstream: upstreamFor(w.mike, w.home), desktop: { ...desktop, commit: released } });
  assert.deepEqual(replay, { tag, link: SITE + '/changelog#' + release, offer: false, highlights: selectHighlights(tourFeed([highlight]), tag) });
});

test('a late tour answer only replaces the record that waits for it', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'tour-record-'));
  try {
    git(repo, 'init', '-q', '-b', 'main');
    const landed = commit(repo, 'a', 'Landed');
    for (const date of [release, '2026-12-15']) git(repo, 'update-ref', 'refs/threadbear/upstream/' + date, landed);
    const file = path.join(repo, '.git', 'threadbear-tour.json');
    const record = (thread: string, ...args: string[]) => execFileSync(process.execPath, [path.resolve(import.meta.dirname, '../../../scripts/record-tour.mjs'), ...args], { cwd: repo, stdio: 'pipe', env: { ...process.env, THREADBEAR_THREAD_ID: thread } });
    const saved = () => JSON.parse(fs.readFileSync(file, 'utf8'));
    const [first, second] = ['99531f70-0731-47a8-835c-335c4ed18cd9', '11111111-0731-47a8-835c-335c4ed18cd9'];
    record(first, release, landed);
    assert.throws(() => record(second, release, landed, '--late', picture), /moved on/, 'keeping none was an answer');
    record(first, release, landed, '--pending');
    fs.writeFileSync(file + '.lock', '');
    assert.throws(() => record(second, release, landed, '--late', picture), /Another thread/);
    fs.rmSync(file + '.lock');
    record(second, release, landed, '--late', picture);
    assert.deepEqual(saved(), { date: release, commit: landed, threadId: first, pictures: [picture] });
    record(first, '2026-12-15', landed, '--pending');
    assert.throws(() => record(second, release, landed, '--late', picture), /moved on/);
    assert.throws(() => record(second, release, landed, picture), /moved on/);
    assert.throws(() => record(second, '2027-12-15', landed, picture), /2027-12-15/, 'a date with no signed release');
    assert.deepEqual(saved(), { date: '2026-12-15', commit: landed, threadId: first, pictures: [], pending: true });
    fs.writeFileSync(file, JSON.stringify({ ...saved(), date: '2027-12-15' }));
    record(first, release, landed, picture);
    assert.equal(saved().date, release, 'a mistyped date from before the check gives way');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('one thread is started per release to check late cards, and a start that fails is tried again', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tour-asked-'));
  try {
    const cards = { date: release, commit: 'a'.repeat(40), threadId: '99531f70-0731-47a8-835c-335c4ed18cd9' };
    const sent: string[] = [];
    const start = (r: { text: string }) => `t${sent.push(r.text)}`;
    assert.throws(() => askAboutLateCards(cards, home, () => { throw new Error('busy'); }), /busy/);
    assert.equal(askAboutLateCards(cards, home, start), 't1');
    assert.equal(askAboutLateCards(cards, home, start), undefined);
    assert.match(sent[0], /record-tour\.mjs 2026-12-14 a{40} --late/);
    assert.equal(askAboutLateCards({ ...cards, commit: 'b'.repeat(40) }, home, start), 't2');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
