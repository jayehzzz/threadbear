import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { FakeClock } from '../../src/clock.ts';
import { nullLogger } from '../../src/log.ts';
import { LivePagesStore, livePageMethods, pageSource, wireLivePages, type HostedPage, type LivePage } from '../../src/live-pages-store.ts';
import { pagesInEvent, PIN_TOOL } from '../../src/share-images.ts';
import type { Notification } from '../../src/runner.ts';
import { tmpDir } from '../helpers/tmp.ts';

const HOME = '/Users/ann';
const ev = (seq: number, rest: object) => ({ threadId: 't', turnId: 'u', ts: '2026-12-11T00:00:00.000Z', seq, ...rest }) as never;
const reply = (text: string) => ev(1, { type: 'assistant.text', itemId: 'm', text });
const pin = (input: object) => ev(2, { type: 'tool.call', itemId: 'i', name: PIN_TOOL, kind: 'mcp', title: 'pin', input });

type Thread = { title: string; projects: { id: string; title: string }[] };

function setup(opts: { threads?: Record<string, Thread>; hosted?: () => Promise<HostedPage[] | undefined>; dir?: string } = {}) {
  const dir = opts.dir ?? fs.realpathSync(tmpDir());
  const clock = new FakeClock();
  const sent: Notification[] = [];
  const threads = opts.threads ?? {};
  const make = () =>
    new LivePagesStore({
      file: path.join(dir, 'live-pages.json'),
      clock,
      log: nullLogger,
      thread: (id) => threads[id],
      hosted: opts.hosted ?? (() => Promise.resolve(undefined)),
      publish: (n) => sent.push(n),
    });
  const page = (name: string) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, '<!doctype html><title>x</title>');
    return file;
  };
  return { dir, clock, sent, threads, make, store: make(), page };
}

const only = (pages: LivePage[]) => {
  assert.equal(pages.length, 1);
  return pages[0];
};

test('live pages: the pages an event shows, from a reply and from a pin', () => {
  assert.deepEqual(pagesInEvent(reply('Here: ![Garden lights](/w/garden.html) and ![shot](/w/a.png) and ![web](https://x.io/b.html)'), '/w', HOME), [
    { path: '/w/garden.html', title: 'Garden lights' },
  ]);
  assert.deepEqual(pagesInEvent(reply('![](<~/my page.HTM> "t") twice ![again](<~/my page.HTM>)'), undefined, HOME), [{ path: '/Users/ann/my page.HTM' }]);
  assert.deepEqual(pagesInEvent(pin({ path: 'out/board.html', title: 'Thumbnail board' }), '/w', HOME), [{ path: path.resolve('/w', 'out/board.html'), title: 'Thumbnail board' }]);
  assert.deepEqual(pagesInEvent(pin({ path: 'out/board.html' }), undefined, HOME), []);
  assert.deepEqual(pagesInEvent(reply('![Preview](/Library/Application%20Support/first%20use.html)'), '/w', HOME), [
    { path: '/Library/Application Support/first use.html', title: 'Preview' },
  ]);
  assert.deepEqual(pagesInEvent(pin({ path: '/w/notes.md' }), '/w', HOME), []);
  assert.deepEqual(pagesInEvent(pin({ url: 'https://x.io/a.html' }), '/w', HOME), []);
  assert.deepEqual(pagesInEvent(ev(3, { type: 'reasoning', itemId: 'r', text: '![x](/w/x.html)' }), '/w', HOME), []);
  // A title is one line of at most 120 characters.
  assert.deepEqual(pagesInEvent(reply(`![${'a'.repeat(200)}](/w/long.html)`), '/w', HOME), [{ path: '/w/long.html', title: 'a'.repeat(120) }]);
});

test('live pages: a page shown in a reply is listed with its thread and projects before anyone opens it', () => {
  const s = setup({ threads: { t1: { title: 'Christmas BBQ invites', projects: [{ id: 'p1', title: 'Home' }] } } });
  const file = s.page('rsvp.html');
  s.store.shown('t1', [{ path: file, title: 'Christmas BBQ RSVP' }]);
  const row = only(s.store.list());
  assert.deepEqual(row, {
    id: pageSource(file),
    title: 'Christmas BBQ RSVP',
    path: file,
    threads: [{ id: 't1', title: 'Christmas BBQ invites' }],
    projects: [{ id: 'p1', title: 'Home' }],
    shownByAgent: true,
    opens: 0,
    oneOff: true,
    at: s.clock.now(),
  });
});

test('live pages: on reload only a missing escaped duplicate from the same thread disappears', () => {
  const s = setup();
  const file = s.page('First use.html');
  const escaped = file.replace('First use', 'First%20use');
  const link = reply(`![Preview](<${escaped}>)`);
  assert.equal(pagesInEvent(link, s.dir)[0].path, file);
  s.store.shown('t1', [{ path: escaped, title: 'Broken link' }]);
  s.store.opened(escaped, 't1');
  s.store.shown('t2', [{ path: file, title: 'First use' }]);
  assert.equal(s.make().list().length, 2);
  s.store.shown('t1', [{ path: file }]);
  const reloaded = s.make();
  const row = only(reloaded.list());
  assert.equal(row.title, 'First use');
  assert.equal(row.opens, 0);
  reloaded.opened(file, 't1');
  s.page('First%20use.html');
  assert.equal(pagesInEvent(link, s.dir)[0].path, escaped);
  assert.equal(s.make().list().find((r) => r.path === escaped)?.opens, 1);
});

test('live pages: opening counts, and a second open is no longer a one-off', () => {
  const s = setup({ threads: { t1: { title: 'One', projects: [] }, t2: { title: 'Two', projects: [{ id: 'p2', title: 'Threadbear' }] } } });
  const file = s.page('mock.html');
  s.store.opened(file, 't1');
  let row = only(s.store.list());
  assert.equal(row.title, 'mock');
  assert.equal(row.opens, 1);
  assert.equal(row.oneOff, true);
  assert.equal(row.shownByAgent, undefined);
  // Again within the hour is the same visit: the thread is noted, the count isn't.
  s.clock.advance(60_000);
  s.store.opened(file, 't2');
  assert.equal(only(s.store.list()).opens, 1);
  s.clock.advance(2 * 60 * 60_000);
  s.store.opened(file, 't2');
  row = only(s.store.list());
  assert.equal(row.opens, 2);
  assert.equal(row.oneOff, undefined);
  assert.equal(row.at, s.clock.now());
  // The thread it was last opened from comes first; projects come from every thread.
  assert.deepEqual(row.threads, [{ id: 't2', title: 'Two' }, { id: 't1', title: 'One' }]);
  assert.deepEqual(row.projects, [{ id: 'p2', title: 'Threadbear' }]);
  // A thread since deleted drops out, and an unknown one is never listed.
  delete s.threads.t1;
  s.store.opened(file, 'gone');
  assert.deepEqual(only(s.store.list()).threads, [{ id: 't2', title: 'Two' }]);
});

test('live pages: a link to the same file is the same page', () => {
  const s = setup();
  const file = s.page('real.html');
  const link = path.join(s.dir, 'link.html');
  fs.symlinkSync(file, link);
  s.store.opened(link);
  s.clock.advance(2 * 60 * 60_000);
  s.store.opened(file);
  const row = only(s.store.list());
  assert.equal(row.id, pageSource(file));
  assert.equal(row.path, file);
  assert.equal(row.opens, 2);
});

test('live pages: a page whose file has gone says so, and can be taken off the list', () => {
  const s = setup();
  const file = s.page('gone.html');
  s.store.opened(file);
  fs.rmSync(file);
  const row = only(s.store.list());
  assert.equal(row.missing, true);
  assert.equal(s.store.forget(row.id), true);
  assert.deepEqual(s.store.list(), []);
  assert.equal(s.store.forget(row.id), false);
});

test('live pages: web copies join by the hash of the path, and one with no file here is listed as web only', async () => {
  const s = setup({ hosted: () => Promise.resolve(hosted) });
  const file = s.page('rsvp.html');
  const other = s.page('private.html');
  const hosted: HostedPage[] = [
    { url: 'https://site.example/a/' + 'a'.repeat(32), title: 'rsvp', visibility: 'public', hasTables: true, source: pageSource(file), updatedAt: s.clock.now() + 5_000 },
    { url: 'https://site.example/a/' + 'b'.repeat(32), title: 'Old report', visibility: 'private', hasTables: false, source: 'f'.repeat(64), updatedAt: 1_000 },
    { url: 'https://site.example/a/' + 'c'.repeat(32), title: 'From the CLI', visibility: 'public', hasTables: false },
  ];
  s.store.opened(file);
  s.store.opened(other);
  await s.store.refresh();
  const rows = s.store.list();
  assert.equal(rows.length, 4);
  const by = (title: string) => rows.find((r) => r.title === title)!;
  // A shared page, or one holding data, is never a one-off.
  assert.deepEqual(
    { url: by('rsvp').url, visibility: by('rsvp').visibility, hasTables: by('rsvp').hasTables, oneOff: by('rsvp').oneOff, at: by('rsvp').at },
    { url: hosted[0].url, visibility: 'public', hasTables: true, oneOff: undefined, at: s.clock.now() + 5_000 },
  );
  assert.equal(by('private').url, undefined);
  assert.equal(by('private').oneOff, true);
  // Known only to the backend: no path, opened in a browser, found again by its hash once the file is opened here.
  assert.deepEqual(by('Old report'), { id: 'f'.repeat(64), title: 'Old report', url: hosted[1].url, visibility: 'private', threads: [], projects: [], opens: 0, oneOff: true, at: 1_000 });
  assert.deepEqual(by('From the CLI'), { id: 'web:' + 'c'.repeat(32), title: 'From the CLI', url: hosted[2].url, visibility: 'public', threads: [], projects: [], opens: 0, at: 0 });
  // Newest first.
  assert.equal(rows[0].title, 'rsvp');
  assert.equal(rows[rows.length - 1].title, 'From the CLI');
});

test('live pages: what a sync or a removal answers updates the list without asking the backend again', async () => {
  let asked = 0;
  const s = setup({
    hosted: () => {
      asked++;
      return Promise.resolve([]);
    },
  });
  const file = s.page('a.html');
  await s.store.refresh();
  assert.equal(asked, 1);
  const url = 'https://site.example/a/' + 'd'.repeat(32);
  s.store.managed(pageSource(file), { path: file, result: { available: true, url, visibility: 'private', hasTables: false, changed: true } });
  let row = only(s.store.list());
  assert.deepEqual({ url: row.url, visibility: row.visibility, opens: row.opens, path: row.path }, { url, visibility: 'private', opens: 0, path: file });
  s.store.managed(pageSource(file), { result: { available: true, url, visibility: 'public', changed: true } });
  assert.equal(only(s.store.list()).visibility, 'public');
  s.store.visibilityChanged('d'.repeat(32), 'private');
  assert.equal(only(s.store.list()).visibility, 'private');
  s.store.managed(pageSource(file), { result: { available: true, url: null, visibility: null, changed: true } });
  row = only(s.store.list());
  assert.equal(row.url, undefined);
  assert.equal(row.path, file);
  // No backend to ask: nothing is recorded as hosted.
  s.store.managed(pageSource(file), { result: { available: false } });
  assert.equal(only(s.store.list()).url, undefined);
  assert.equal(asked, 1);
});

test('live pages: the record outlives a restart and a burst of changes tells the app once', () => {
  const s = setup({ threads: { t1: { title: 'One', projects: [] } } });
  const a = s.page('a.html');
  const b = s.page('b.html');
  s.store.shown('t1', [{ path: a, title: 'A' }]);
  s.store.opened(a, 't1');
  s.store.opened(b);
  assert.equal(s.sent.length, 0);
  s.clock.advance(300);
  assert.equal(s.sent.length, 1);
  const told = s.sent[0];
  assert.equal(told.method, 'artifacts.updated');
  assert.deepEqual((told.params as { pages: LivePage[] }).pages, s.store.list());
  // Seeing the same page shown again changes nothing, so nothing is sent.
  s.store.shown('t1', [{ path: a, title: 'A' }]);
  s.clock.advance(300);
  assert.equal(s.sent.length, 1);
  const again = s.make();
  assert.deepEqual(again.list(), s.store.list());
  // A damaged file starts empty rather than stopping the runner.
  fs.writeFileSync(path.join(s.dir, 'live-pages.json'), '{"pages": [1, {"path": 5}, {"path": "relative.html"}]}');
  assert.deepEqual(s.make().list(), []);
});

test('live pages: only so many are kept, oldest one-offs dropped first', () => {
  const s = setup();
  const kept = s.page('kept.html');
  s.store.opened(kept);
  s.clock.advance(2 * 60 * 60_000);
  s.store.opened(kept);
  for (let i = 0; i < 12; i++) {
    s.clock.advance(1_000);
    s.store.opened(path.join(s.dir, `one-${i}.html`));
  }
  s.store.prune(5);
  const titles = s.store.list().map((r) => r.title);
  assert.equal(titles.length, 5);
  assert.ok(titles.includes('kept'));
  assert.deepEqual(titles.filter((t) => t !== 'kept'), ['one-11', 'one-10', 'one-9', 'one-8']);
});

test('live pages: the requests check what they are given', async () => {
  const s = setup();
  const file = s.page('a.html');
  const m = livePageMethods(s.store);
  assert.deepEqual(await m['artifacts.recordOpen']({ path: file, threadId: 't9' }), {});
  assert.equal(only((await m['artifacts.list']({})).pages as LivePage[]).opens, 1);
  assert.throws(() => m['artifacts.recordOpen']({ path: 'relative.html' }), /local HTML file/);
  assert.throws(() => m['artifacts.recordOpen']({ path: path.join(s.dir, 'notes.md') }), /local HTML file/);
  assert.throws(() => m['artifacts.forget']({ id: 5 }), /Name the page/);
  assert.deepEqual(await m['artifacts.forget']({ id: pageSource(file) }), { forgotten: true });
  // With the experiment off nothing is listed or recorded.
  const off = livePageMethods(s.store, () => false);
  off['artifacts.recordOpen']({ path: file });
  assert.deepEqual(off['artifacts.list']({}), { on: false, pages: [] });
  assert.deepEqual(s.store.list(), []);
});

test('live pages: wireLivePages records pinned HTML pages from runner.pin into the store', async () => {
  const { makeHarness } = await import('../helpers/fakes.ts');
  const dir = fs.realpathSync(tmpDir());
  const html = path.join(dir, 'demo.html');
  const secondHtml = path.join(dir, 'second.html');
  const md = path.join(dir, 'notes.md');
  fs.writeFileSync(html, '<!doctype html><p>hi</p>');
  fs.writeFileSync(secondHtml, '<!doctype html><p>two</p>');
  fs.writeFileSync(md, '# hi');
  const h = makeHarness();
  const { thread } = h.runner.create({ cwd: dir, text: 'Pin test' });
  const s = setup({ dir, threads: { [thread.id]: { title: 'Pin test', projects: [] } } });
  let on = true;
  wireLivePages(h.runner, s.store, () => on);
  await h.runner.pin(thread.id, { path: html, title: 'Demo page' });
  await h.runner.pin(thread.id, { path: md, title: 'Notes' });
  await h.runner.pin(thread.id, { url: 'https://example.com', title: 'Link' });
  const row = only(s.store.list());
  assert.equal(row.path, html);
  assert.equal(row.title, 'Demo page');
  assert.equal(row.shownByAgent, true);
  assert.deepEqual(row.threads, [{ id: thread.id, title: 'Pin test' }]);
  on = false;
  await h.runner.pin(thread.id, { path: secondHtml, title: 'Ignored while off' });
  assert.equal(s.store.list().length, 1);
});
