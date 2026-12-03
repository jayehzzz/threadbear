// Hosted pages' own tables (API 121): the declaration a page carries, who
// may do what to a table, and the backend path from publish to purge, with
// the artifactData component running in memory beside the app.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { call, load, memoryBackend } from '../helpers/convex-memory.ts';
import { applyRowPatch, canPerformTableOp, parseArtifactTables, validateRowData } from '../../src/artifact-tables.ts';
import { artifactCsp, artifactPage, injectBridge, leadingDoctypeEnd, slugFromUrl } from '../../../convex/artifactPage.ts';

const OWNER = 'owner-key';
const TOKEN = 'browser-token';
const SOURCE = '2'.repeat(64);
const DAY = 24 * 60 * 60_000;

const { sha256 } = load('lib') as { sha256: (s: string) => Promise<string> };
const sync = load('sync');
const { parseArtifactDataRequest } = load('http');

const decl = (json: unknown) => `<!doctype html><html><head><script id="threadbear-tables" type="application/json">${JSON.stringify(json)}</script></head><body>RSVP</body></html>`;

async function setup() {
  process.env.RUNNER_KEY = OWNER;
  delete process.env.RUNNER_KEY_NEXT;
  process.env.CONVEX_SITE_URL = 'https://site.example';
  const b = memoryBackend();
  const now = Date.now();
  await b.ctx.db.insert('tokens', { hash: await sha256(TOKEN), name: 'browser', kind: 'browser', expiresAt: now + 30 * DAY, createdAt: now });
  return b;
}

async function publish(b: ReturnType<typeof memoryBackend>, html: string, visibility: 'private' | 'public' = 'private') {
  const res = await call(b.ctx, sync.manageArtifact, { key: OWNER, source: SOURCE, change: { action: 'sync', title: 'Party', html, visibility } });
  return { res, slug: slugFromUrl(res.url)! };
}

async function ownerToken(b: ReturnType<typeof memoryBackend>, slug: string): Promise<string> {
  const issued = await call(b.ctx, sync.issueArtifactView, { token: TOKEN, slug });
  const out = await call(b.ctx, sync.consumeArtifactViewWithData, { ticket: issued.ticket, slug, mintDataToken: true });
  assert.equal(out.allowed, true);
  return out.dataToken;
}

const visitor = (b: ReturnType<typeof memoryBackend>, slug: string, req: unknown, token?: string) =>
  call(b.ctx, sync.artifactDataHttp, { slug, req, ...(token ? { token } : {}) });

test('a page declares its tables in one JSON script, with defaults and strict options', () => {
  assert.deepEqual(parseArtifactTables('<html><body>no tables</body></html>'), { ok: true, tables: [] });
  assert.deepEqual(parseArtifactTables(decl({ rsvps: { access: 'public-write', fields: { name: { type: 'string', required: true }, coming: 'boolean' } }, notes: {} })), {
    ok: true,
    tables: [
      { name: 'notes', access: 'owner', maxRows: 500 },
      { name: 'rsvps', access: 'public-write', maxRows: 500, fields: [{ name: 'coming', type: 'boolean' }, { name: 'name', type: 'string', required: true }] },
    ],
  });
  // An ordinary script that mentions the id isn't a declaration.
  assert.deepEqual(parseArtifactTables('<script>const s = "<script id=threadbear-tables>";</script>'), { ok: true, tables: [] });
  for (const bad of [
    '<script id="threadbear-tables" type="application/json">{nope</script>',
    '<script id="threadbear-tables">{}</script>',
    decl({ t: { access: 'everyone' } }),
    decl({ t: { maxRows: 5000 } }),
    decl({ t: { colour: 'red' } }),
    decl({ 'bad name!': {} }),
    decl({ t: { fields: { x: 'date' } } }),
    decl([]),
    decl({ a: {} }) + decl({ b: {} }),
  ]) {
    assert.equal(parseArtifactTables(bad).ok, false, bad);
  }
});

test('who may do what: the owner always, others only on a public page and only as the table allows', () => {
  const ops = ['list', 'add', 'update', 'remove'] as const;
  const allowed = (access: Parameters<typeof canPerformTableOp>[0]['access'], visibility: 'private' | 'public') =>
    ops.filter((op) => canPerformTableOp({ visibility, access, isOwner: false, op }));
  assert.deepEqual(allowed('public-read-write', 'private'), []);
  assert.deepEqual(allowed('owner', 'public'), []);
  assert.deepEqual(allowed('public-read', 'public'), ['list']);
  assert.deepEqual(allowed('public-write', 'public'), ['add']);
  assert.deepEqual(allowed('public-read-write', 'public'), ['list', 'add', 'update', 'remove']);
  assert.ok(ops.every((op) => canPerformTableOp({ visibility: 'private', access: 'owner', isOwner: true, op })));
});

test('an RSVP page: visitors add on a public page, only the owner reads, and owner tokens fit one page', async () => {
  const b = await setup();
  const { res, slug } = await publish(b, decl({ rsvps: { access: 'public-write', maxRows: 2, fields: { name: { type: 'string', required: true } } } }));
  assert.equal(res.hasTables, true);
  assert.deepEqual(b.componentRows('tables').map((t) => t.name), ['rsvps']);

  // Private: a visitor gets nothing.
  assert.equal((await visitor(b, slug, { op: 'add', table: 'rsvps', data: { name: 'Ann' } })).status, 401);
  await call(b.ctx, sync.manageArtifact, { key: OWNER, source: SOURCE, change: { action: 'setVisibility', visibility: 'public', expected: res.url } });

  const added = await visitor(b, slug, { op: 'add', table: 'rsvps', data: { name: 'Ann' } });
  assert.equal(added.ok, true);
  // A visitor who can't list may not choose ids: a blind add with an id
  // could tell whether that id is taken (cross-lab review, rounds 1 and 2).
  assert.equal((await visitor(b, slug, { op: 'add', table: 'rsvps', data: { name: 'probe' }, id: 'ann' })).status, 400);
  assert.equal((await visitor(b, slug, { op: 'add', table: 'rsvps', data: { nom: 'Bob' } })).status, 400);
  assert.equal((await visitor(b, slug, { op: 'add', table: 'rsvps', data: { name: 7 } })).status, 400);
  assert.equal((await visitor(b, slug, { op: 'list', table: 'rsvps' })).status, 403);
  assert.equal((await visitor(b, slug, { op: 'remove', table: 'rsvps', id: 'ann' })).status, 403);
  assert.equal((await visitor(b, slug, { op: 'add', table: 'rsvps', data: { name: 'Cat' } })).ok, true);
  assert.equal((await visitor(b, slug, { op: 'add', table: 'rsvps', data: { name: 'Dan' } })).status, 409);
  // A visitor sees no owner-only tables in the list of tables.
  assert.deepEqual((await visitor(b, slug, { op: 'tables' })).result.tables.map((t: { name: string }) => t.name), ['rsvps']);

  const token = await ownerToken(b, slug);
  const listed = await visitor(b, slug, { op: 'list', table: 'rsvps', order: 'asc' }, token);
  assert.deepEqual(listed.result.rows.map((r: { data: { name: string } }) => r.data.name), ['Ann', 'Cat']);
  // The runner (owner key) can read them too.
  assert.equal((await call(b.ctx, sync.artifactData, { key: OWNER, slug, req: { op: 'list', table: 'rsvps' } })).result.rows.length, 2);
  assert.equal((await visitor(b, slug, { op: 'list', table: 'rsvps' }, 'f'.repeat(48))).status, 401);

  // A token for this page opens no other.
  const other = await call(b.ctx, sync.manageArtifact, { key: OWNER, source: '3'.repeat(64), change: { action: 'sync', title: 'Other', html: decl({ secrets: {} }), visibility: 'public' } });
  const otherSlug = slugFromUrl(other.url)!;
  assert.equal((await visitor(b, otherSlug, { op: 'list', table: 'secrets' }, token)).status, 401);
  assert.equal((await visitor(b, otherSlug, { op: 'list', table: 'secrets' })).status, 403);
});

test('taking a table out of the page deletes its rows, and removing the web copy deletes everything and its tokens', async () => {
  const b = await setup();
  const { slug } = await publish(b, decl({ votes: { access: 'public-read-write' }, log: {} }), 'public');
  await visitor(b, slug, { op: 'add', table: 'votes', data: { pick: 'a' } });
  await call(b.ctx, sync.artifactData, { key: OWNER, slug, req: { op: 'add', table: 'log', data: { at: 1 } } });
  assert.equal(b.componentRows('rows').length, 2);

  const { res } = await publish(b, decl({ log: {} }), 'public');
  assert.deepEqual(b.componentRows('tables').map((t) => t.name), ['log']);
  await b.drainComponent();
  const logId = b.componentRows('tables')[0]!._id;
  assert.deepEqual(b.componentRows('rows').map((r) => r.tableId), [logId]);

  await ownerToken(b, slug);
  assert.equal(b.rows('artifactDataTokens').length, 1);
  await call(b.ctx, sync.manageArtifact, { key: OWNER, source: SOURCE, change: { action: 'unpublish', expected: res.url } });
  await b.drainComponent();
  assert.equal(b.componentRows('tables').length, 0);
  assert.equal(b.componentRows('rows').length, 0);
  assert.equal(b.rows('artifactDataTokens').length, 0);
});

test('a table taken out and put back before its purge runs starts empty, and the purge leaves its new rows alone', async () => {
  const b = await setup();
  const { slug } = await publish(b, decl({ notes: {} }), 'public');
  await call(b.ctx, sync.artifactData, { key: OWNER, slug, req: { op: 'add', table: 'notes', data: { secret: 'old' } } });
  await publish(b, decl({}), 'public');
  await publish(b, decl({ notes: { access: 'public-read-write' } }), 'public');
  // The old private row isn't readable in the new public table.
  assert.deepEqual((await visitor(b, slug, { op: 'list', table: 'notes' })).result.rows, []);
  await visitor(b, slug, { op: 'add', table: 'notes', data: { fresh: true } });
  await b.drainComponent();
  assert.deepEqual((await visitor(b, slug, { op: 'list', table: 'notes' })).result.rows.map((r: { data: unknown }) => r.data), [{ fresh: true }]);
});

test('a full table answers from its count, and removing a row makes room', async () => {
  const b = await setup();
  const { slug } = await publish(b, decl({ votes: { access: 'public-read-write', maxRows: 2 } }), 'public');
  const first = await visitor(b, slug, { op: 'add', table: 'votes', data: {} });
  await visitor(b, slug, { op: 'add', table: 'votes', data: {} });
  assert.equal((await visitor(b, slug, { op: 'add', table: 'votes', data: {} })).status, 409);
  assert.equal(b.componentRows('tables')[0]!.rowCount, 2);
  assert.equal((await visitor(b, slug, { op: 'remove', table: 'votes', id: first.result.row.id })).result.removed, true);
  assert.equal((await visitor(b, slug, { op: 'add', table: 'votes', data: {} })).ok, true);
});

test('taking every table out ends owner tokens, even if tables come back before cleanup', async () => {
  const b = await setup();
  const { slug } = await publish(b, decl({ notes: {} }), 'private');
  const token = await ownerToken(b, slug);
  await publish(b, decl({}), 'private');
  await publish(b, decl({ notes: {} }), 'private');
  assert.equal((await visitor(b, slug, { op: 'list', table: 'notes' }, token)).status, 401);
  // A token minted now works.
  assert.equal((await visitor(b, slug, { op: 'list', table: 'notes' }, await ownerToken(b, slug))).ok, true);
});

test('revoking the browser sign-in ends the owner token it made', async () => {
  const b = await setup();
  const { slug } = await publish(b, decl({ notes: {} }), 'private');
  const token = await ownerToken(b, slug);
  assert.equal((await visitor(b, slug, { op: 'list', table: 'notes' }, token)).ok, true);
  const signIn = b.rows('tokens')[0]!;
  await b.ctx.db.patch('tokens', signIn._id, { revokedAt: Date.now() });
  assert.equal((await visitor(b, slug, { op: 'list', table: 'notes' }, token)).status, 401);
  // Reads go through the query too.
  assert.equal((await call(b.ctx, sync.artifactDataHttpRead, { slug, token, req: { op: 'tables' } })).status, 401);
});

test('the parser reads tags as a browser does', () => {
  const real = '<script id="threadbear-tables" type="application/json">{"rsvps":{}}</script>';
  const names = (html: string) => {
    const parsed = parseArtifactTables(html);
    return parsed.ok ? parsed.tables.map((t) => t.name) : parsed.error;
  };
  // Characters that change length when lowercased don't shift what's read.
  assert.deepEqual(names(`<title>İstanbul İİİ</title>${real}`), ['rsvps']);
  // A comment's <script never opens a tag, and a commented-out declaration is no declaration.
  assert.deepEqual(names(`<!-- TODO: add <script> tag -->${real}`), ['rsvps']);
  assert.deepEqual(names(`<!-- ${real} -->`), []);
  // A quote inside an unquoted value doesn't swallow the document.
  assert.deepEqual(names(`<script data-x=don't></script>${real}`), ['rsvps']);
  // Text elements hide what's inside them.
  assert.deepEqual(names(`<textarea>${real}</textarea>`), []);
  // An id written with character references is refused, not missed.
  assert.match(names(real.replace('threadbear-tables', 'threadbear&#45;tables')) as string, /plainly/);
  assert.match(names(real.replace('threadbear-tables', '&#116;hreadbear-tables')) as string, /plainly/);
  assert.deepEqual(names('<SCRIPT ID="threadbear-tables" TYPE="application/json">{"a":{}}</SCRIPT>'), ['a']);
  assert.match(names(real.replace('threadbear-tables', '&#0000000116;hreadbear-&#0000000116;ables')) as string, /plainly/);
  // Every way a browser ends a comment (round 2).
  assert.deepEqual(names(`<!-- banner --!>${real}`), ['rsvps']);
  assert.deepEqual(names(`<!-->${real}`), ['rsvps']);
  assert.deepEqual(names(`<!--->${real}`), ['rsvps']);
  assert.deepEqual(names(`<!x <script id=threadbear-tables>${real}`), ['rsvps']);
  assert.deepEqual(names(`<? ${real}`), []);
  assert.deepEqual(names(`</p <script id="threadbear-tables">${real}`), ['rsvps']);
  // Tag names run to whitespace, / or >, and SVG's <title/> closes itself (Gemini, round 2).
  assert.deepEqual(names(`<p>Edit <style.css> or <title:main></p>${real}`), ['rsvps']);
  assert.deepEqual(names(`<svg viewBox="0 0 10 10"><title/><style/></svg>${real}`), ['rsvps']);
  assert.deepEqual(names(`<script_v2 id="threadbear-tables" type="application/json">{"x":{}}</script_v2>`), []);
  // Other ids with & in them still publish.
  assert.deepEqual(names(`<script id="my-tables&v=1"></script>${real}`), ['rsvps']);
});

test('the status tells a runner which tables are stored, for unchanged bytes synced by an older runner', async () => {
  const b = await setup();
  await publish(b, decl({ b: {}, a: { access: 'public-read', fields: { n: 'number' } } }));
  const status = await call(b.ctx, sync.manageArtifact, { key: OWNER, source: SOURCE, change: { action: 'status' } });
  const parsed = parseArtifactTables(decl({ b: {}, a: { access: 'public-read', fields: { n: 'number' } } }));
  assert.ok(parsed.ok);
  assert.equal(JSON.stringify(status.tables), JSON.stringify(parsed.tables));
});

test('a page that still mentions its declaration never loses its tables to a misread', async () => {
  const b = await setup();
  const D = '<script id="threadbear-tables" type="application/json">{"notes":{}}</script>';
  const { slug } = await publish(b, D, 'public');
  await call(b.ctx, sync.artifactData, { key: OWNER, slug, req: { op: 'add', table: 'notes', data: { keep: true } } });
  // Codex, round 3: places where a browser and the scanner disagree.
  for (const page of [
    `<svg><foreignObject>${D}</foreignObject></svg>`,
    `<svg><p></p>${D}`,
    `<style></style data-x="><style>">${D}`,
    `<style\u00a0></style\u00a0>${D}`,
    `<script>const x = '<!--<script></script><style>-->';</script>${D}`,
    // Gemini, round 3.
    `<svg><text><![CDATA[a > b <svg>]]></text></svg>${D}`,
    `<svg xmlns=http://www.w3.org/2000/svg/><title/></svg>${D}`,
    `<svg><foreignObject><script>const s = "<svg>";</script></foreignObject></svg>${D}`,
    `<svg><circle r="5"/><div>Hello</div>${D}`,
    // Codex, round 4: a fake empty declaration hidden in a script's text.
    `<script type="text/plain"><!--<script></script>\n<script id="threadbear-tables" type="application/json">{}</script>\n<style>--></script>\n${D}\n</style>`,
    `<script type="text/plain"><!--<script></script>\n<script id="threadbear-tables" type="application/json">{"other":{}}</script>\n<style>--></script>\n${D}\n</style>`,
  ]) {
    const res = await call(b.ctx, sync.manageArtifact, { key: OWNER, source: SOURCE, change: { action: 'sync', title: 'Party', html: page } });
    assert.ok(res.hasTables || /could not be sure/.test(res.error), page);
    assert.ok(b.componentRows('tables').some((t) => t.name === 'notes'), page);
  }
  await b.drainComponent();
  assert.equal(b.componentRows('rows').length, 1);
  // One plain declaration still changes them, and taking every mention out drops them.
  await publish(b, '<script id="threadbear-tables" type="application/json">{"other":{}}</script>', 'public');
  assert.deepEqual(b.componentRows('tables').map((t) => t.name), ['other']);
  await publish(b, '<p>no more tables</p>', 'public');
  assert.deepEqual(b.componentRows('tables'), []);
});

test('an upload the runner found ambiguous is checked against the tables stored as it saves', async () => {
  const b = await setup();
  await publish(b, decl({ other: {}, notes: {} }), 'public');
  // A storage upload of an ambiguous page whose read declaration has only
  // "other" (Codex, round 5: another sync added "notes" after this one's status).
  const f = b.file('ambiguous', 2048);
  const res = await call(b.ctx, sync.manageArtifact, { key: OWNER, source: SOURCE, change: { action: 'sync', title: 'Party', storageId: f, digest: 'c'.repeat(64), tables: [{ name: 'other', access: 'owner', maxRows: 500 }], tablesAmbiguous: true } });
  assert.match(res.error, /could not be sure/);
  assert.deepEqual(b.componentRows('tables').map((t) => t.name).sort(), ['notes', 'other']);
  assert.equal(b.hasFile(f), false);
  // Not ambiguous: the same change goes through.
  const g = b.file('plain', 2048);
  await call(b.ctx, sync.manageArtifact, { key: OWNER, source: SOURCE, change: { action: 'sync', title: 'Party', storageId: g, digest: 'd'.repeat(64), tables: [{ name: 'other', access: 'owner', maxRows: 500 }] } });
  assert.deepEqual(b.componentRows('tables').map((t) => t.name), ['other']);
});

test('the owner sees row counts and can read every row a page at a time (API 123)', async () => {
  const b = await setup();
  const { slug } = await publish(b, decl({ votes: { access: 'public-read-write' }, empty: {} }), 'public');
  for (let i = 0; i < 5; i++) await call(b.ctx, sync.artifactData, { key: OWNER, slug, req: { op: 'add', table: 'votes', data: { i } } });
  const tables = (await call(b.ctx, sync.artifactData, { key: OWNER, slug, req: { op: 'tables' } })).result.tables;
  assert.deepEqual(tables.map((t: { name: string; rows: number }) => [t.name, t.rows]), [['empty', 0], ['votes', 5]]);
  // A visitor's list of tables has no counts.
  assert.equal((await visitor(b, slug, { op: 'tables' })).result.tables[0].rows, undefined);
  const seen: number[] = [];
  let cursor: string | undefined;
  do {
    const page = (await call(b.ctx, sync.artifactData, { key: OWNER, slug, req: { op: 'list', table: 'votes', order: 'asc', limit: 2, ...(cursor ? { cursor } : {}) } })).result;
    seen.push(...page.rows.map((r: { data: { i: number } }) => r.data.i));
    cursor = page.cursor;
  } while (cursor);
  assert.deepEqual(seen, [0, 1, 2, 3, 4]);
  // A delete names the row as seen: one put back under its id since stays.
  await call(b.ctx, sync.artifactData, { key: OWNER, slug, req: { op: 'add', table: 'votes', data: { v: 'old' }, id: 'same' } });
  const seenAt = (await call(b.ctx, sync.artifactData, { key: OWNER, slug, req: { op: 'list', table: 'votes', limit: 1 } })).result.rows[0].createdAt;
  await call(b.ctx, sync.artifactData, { key: OWNER, slug, req: { op: 'remove', table: 'votes', id: 'same' } });
  await call(b.ctx, sync.artifactData, { key: OWNER, slug, req: { op: 'add', table: 'votes', data: { v: 'new' }, id: 'same' } });
  // As seen before the new one went in (an earlier time than it has).
  assert.equal((await call(b.ctx, sync.artifactData, { key: OWNER, slug, req: { op: 'remove', table: 'votes', id: 'same', createdAt: seenAt - 1 } })).result.removed, false);
  const tableId = (await call(b.ctx, sync.artifactData, { key: OWNER, slug, req: { op: 'tables' } })).result.tables.find((t: { name: string }) => t.name === 'votes').id;
  assert.equal((await call(b.ctx, sync.artifactData, { key: OWNER, slug, req: { op: 'remove', table: 'votes', id: 'same', tableId: 'tables:other' } })).status, 404);
  assert.equal((await call(b.ctx, sync.artifactData, { key: OWNER, slug, req: { op: 'remove', table: 'votes', id: 'same', tableId } })).result.removed, true);
  // A made-up cursor is the caller's mistake, not the server's.
  assert.equal((await visitor(b, slug, { op: 'list', table: 'votes', cursor: 'bogus' })).status, 400);
  assert.equal(parseArtifactDataRequest({ op: 'list', table: 'votes', cursor: '' }), null);
});

test('rows keep to keys Convex stores, and updates can clear a field or outlive a dropped one', () => {
  for (const bad of [{ $a: 1 }, { 'café': 1 }, { '': 1 }, Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`k${i}`, 0])), { a: { $b: 1 } }]) {
    assert.equal(validateRowData(bad).ok, false, JSON.stringify(bad).slice(0, 40));
  }
  assert.equal(validateRowData({ s: 'x'.repeat(9000) }).ok, false);
  // Numbers cost far more stored than as JSON.
  assert.equal(validateRowData({ a: Array.from({ length: 4000 }, () => 0) }).ok, false);
  assert.equal(validateRowData({ a: Array.from({ length: 1000 }, () => 0) }).ok, true);
  const fields = [{ name: 'name', type: 'string' as const }, { name: 'note', type: 'string' as const }];
  assert.deepEqual(applyRowPatch({ name: 'Ann', note: 'hi' }, { note: null }, fields), { ok: true, data: { name: 'Ann' } });
  assert.deepEqual(applyRowPatch({ name: 'Ann', phone: '555' }, { name: 'Bo' }, fields), { ok: true, data: { name: 'Bo' } });
  assert.equal(applyRowPatch({}, [], fields).ok, false);
});

test('the bridge goes after a leading doctype or first, never inside authored markup', () => {
  // Linear on many comments with no doctype, and safe to put in a <script>.
  const started = performance.now();
  assert.equal(leadingDoctypeEnd('<!--x-->'.repeat(20_000) + '<html>'), 0);
  assert.ok(performance.now() - started < 500);
  assert.equal(leadingDoctypeEnd('<!--x--!> <!--> <!DOCTYPE html><p>'), '<!--x--!> <!--> <!DOCTYPE html>'.length);
  assert.ok(!leadingDoctypeEnd.toString().includes('<'));
  const B = '<script>bridge</script>';
  assert.equal(injectBridge('<!doctype html><!-- <head> --><html><head></head></html>', B), `<!doctype html>${B}<!-- <head> --><html><head></head></html>`);
  assert.equal(injectBridge('<p>x</p><script>const s = "<head></head>";</script>', B), `${B}<p>x</p><script>const s = "<head></head>";</script>`);
  assert.equal(injectBridge('\uFEFF<!-- hi -->\n<!DOCTYPE html><head data-x="a>b">', B), `\uFEFF<!-- hi -->\n<!DOCTYPE html>${B}<head data-x="a>b">`);
});

test('a page without tables keeps the offline sandbox; one with them can reach only its own data URL', async () => {
  assert.match(artifactCsp(), /connect-src 'none'/);
  const endpoint = `https://site.example/a/${'a'.repeat(32)}/data`;
  assert.match(artifactCsp(endpoint), new RegExp(`connect-src ${endpoint}(;|$)`));
  for (const bad of ['https://evil.example/x', `https://site.example/a/${'a'.repeat(32)}/data?x=1`, `javascript:alert(1)//a/${'a'.repeat(32)}/data`, `https://site.example/a/${'a'.repeat(32)}/data; script-src *`]) {
    assert.match(artifactCsp(bad), /connect-src 'none'/, bad);
  }
  const page = await artifactPage('<p>hi</p>', undefined, 'Party', { endpoint, mode: 'public', tables: [], ownerSignInUrl: '/a/x?owner=1' }).text();
  assert.match(page, /Owner sign-in/);
  assert.doesNotMatch(page, /Authorization','Bearer/);
});

test('the data route takes only well-formed requests', () => {
  assert.deepEqual(parseArtifactDataRequest({ op: 'tables' }), { op: 'tables' });
  assert.deepEqual(parseArtifactDataRequest({ op: 'list', table: 't', limit: 5, order: 'asc' }), { op: 'list', table: 't', limit: 5, order: 'asc' });
  for (const bad of [{ op: 'add', table: 't', data: { $a: 1 } }, { op: 'add', table: 't', data: { 'café': 1 } }, { op: 'update', table: 't', id: 'x', patch: { a: { $b: 1 } } }, {}, { op: 'drop', table: 't' }, { op: 'list' }, { op: 'list', table: 't', order: 'up' }, { op: 'list', table: 't', limit: 1.5 }, { op: 'update', table: 't' }, { op: 'add', table: 't', id: 5 }, { op: 'list', table: 'x'.repeat(200) }]) {
    assert.equal(parseArtifactDataRequest(bad), null, JSON.stringify(bad));
  }
});

test('the owner\'s watch changes with every row added, changed or removed, and only for the owner (API 125)', async () => {
  const b = await setup();
  const { slug } = await publish(b, decl({ rsvps: { access: 'public-write' } }), 'public');
  const watch = () => call(b.ctx, sync.artifactDataWatch, { key: OWNER, slug });
  const seen = [JSON.stringify(await watch())];
  const changed = async () => {
    const now = JSON.stringify(await watch());
    assert.notEqual(now, seen.at(-1));
    seen.push(now);
  };
  assert.equal((await visitor(b, slug, { op: 'add', table: 'rsvps', data: { name: 'Ann' } })).ok, true);
  await changed();
  const row = (await call(b.ctx, sync.artifactData, { key: OWNER, slug, req: { op: 'list', table: 'rsvps' } })).result.rows[0];
  // Edits in the same millisecond each count: the table keeps a counter.
  for (const name of ['Anna', 'Annie']) {
    await call(b.ctx, sync.artifactData, { key: OWNER, slug, req: { op: 'update', table: 'rsvps', id: row.id, patch: { name } } });
    await changed();
  }
  await call(b.ctx, sync.artifactData, { key: OWNER, slug, req: { op: 'remove', table: 'rsvps', id: row.id } });
  await changed();
  // Redeclaring the table counts too.
  await publish(b, decl({ rsvps: { access: 'public-write', maxRows: 50 } }), 'public');
  await changed();
  // A page without tables, or an unknown one, has nothing to follow.
  assert.deepEqual(await call(b.ctx, sync.artifactDataWatch, { key: OWNER, slug: 'f'.repeat(32) }), []);
  await assert.rejects(call(b.ctx, sync.artifactDataWatch, { key: 'not-a-key', slug }));
});
