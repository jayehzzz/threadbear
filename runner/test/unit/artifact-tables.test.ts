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
const { parseArtifactDataRequest, requestSource } = load('http');
const artifacts = load('artifacts');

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

const visitor = (b: ReturnType<typeof memoryBackend>, slug: string, req: unknown, token?: string, source?: string) =>
  call(b.ctx, sync.artifactDataHttp, { slug, req, ...(token ? { token } : {}), ...(source !== undefined ? { source } : {}) });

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
  // Each from a place of their own: one place may hold only a share of a table (Daybreak 233).
  assert.equal((await visitor(b, slug, { op: 'add', table: 'rsvps', data: { name: 'Cat' } }, undefined, 'cat')).ok, true);
  assert.equal((await visitor(b, slug, { op: 'add', table: 'rsvps', data: { name: 'Dan' } }, undefined, 'dan')).status, 409);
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
  const first = await visitor(b, slug, { op: 'add', table: 'votes', data: {} }, undefined, 'a');
  await visitor(b, slug, { op: 'add', table: 'votes', data: {} }, undefined, 'b');
  assert.equal((await visitor(b, slug, { op: 'add', table: 'votes', data: {} }, undefined, 'c')).status, 409);
  assert.equal(b.componentRows('tables')[0]!.rowCount, 2);
  assert.equal((await visitor(b, slug, { op: 'remove', table: 'votes', id: first.result.row.id }, undefined, 'c')).result.removed, true);
  assert.equal((await visitor(b, slug, { op: 'add', table: 'votes', data: {} }, undefined, 'c')).ok, true);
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
  // Only the whitespace the parser skips: a no-break space (or \v) before the doctype starts the body.
  assert.equal(leadingDoctypeEnd(' \t\n\f\r<!doctype html>'), ' \t\n\f\r<!doctype html>'.length);
  for (const ws of ['\u00a0', '\v', '\u2028', '\u3000']) assert.equal(leadingDoctypeEnd(`${ws}<!doctype html><p>`), 0);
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

// Daybreak 233: one visitor can't fill a public table and lock everyone else out.
async function withClock(fn: (advance: (ms: number) => void) => Promise<void>) {
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    await fn((ms) => { now += ms; });
  } finally {
    Date.now = realNow;
  }
}

test('visitors\' writes are limited per source and per page, and the owner\'s are not', async () => {
  const b = await setup();
  const { slug, res } = await publish(b, decl({ rsvps: { access: 'public-read-write', maxRows: 1000 }, notes: {} }), 'public');
  const add = (source: string) => visitor(b, slug, { op: 'add', table: 'rsvps', data: { from: source } }, undefined, source);
  const rows = () => b.componentRows('tables').find((t) => t.name === 'rsvps')!.rowCount;
  await withClock(async (advance) => {
    // One source is throttled long before the table is full.
    for (let i = 0; i < 30; i++) assert.equal((await add('203.0.113.7')).ok, true);
    const throttled = await add('203.0.113.7');
    assert.equal(throttled.status, 429);
    assert.match(throttled.error, /Try again in 10 minutes/);
    // Changes count too, and a refused write takes no room.
    assert.equal((await visitor(b, slug, { op: 'remove', table: 'rsvps', id: 'nope' }, undefined, '203.0.113.7')).status, 429);
    assert.equal(rows(), 30);

    // Others still get in, and the owner's own writes never count.
    assert.equal((await add('198.51.100.2')).ok, true);
    const token = await ownerToken(b, slug);
    for (let i = 0; i < 40; i++) assert.equal((await visitor(b, slug, { op: 'add', table: 'notes', data: { i } }, token, '203.0.113.7')).ok, true);
    assert.equal((await call(b.ctx, sync.artifactData, { key: OWNER, slug, req: { op: 'add', table: 'rsvps', data: { from: 'owner' } } })).ok, true);

    // Many sources (or one making them up) still meet the page's own limit...
    for (let i = 0; (await add(`made-up-${i}`)).ok; i++);
    assert.equal(rows(), 1 + 200, 'the owner\'s row and 200 from visitors');
    assert.equal((await add('192.0.2.1')).status, 429);
    // ...and its day's 400, however the windows fall.
    advance(10 * 60_000);
    assert.equal((await add('203.0.113.7')).ok, true, 'the source is back once its window is over');
    for (let i = 0; (await add(`more-${i}`)).ok; i++);
    assert.equal(rows(), 1 + 400);
    advance(10 * 60_000);
    const day = await add('192.0.2.1');
    assert.equal(day.status, 429);
    assert.match(day.error, /Try again in 24 hours/);

    // A day on, the page takes writes again; limits long over are pruned a batch at a time.
    advance(24 * 60 * 60_000);
    assert.equal((await add('192.0.2.1')).ok, true);
    const before = b.componentRows('writeLimits').length;
    for (let i = 0; i < 10; i++) await call(b.ctx, artifacts.pruneWriteLimits, {});
    assert.ok(b.componentRows('writeLimits').length < before);
    assert.ok(b.componentRows('writeLimits').every((r) => r.windowEnd > Date.now()));
  });

  // Removing the web copy takes all of the page's limits with it, however many.
  await call(b.ctx, sync.manageArtifact, { key: OWNER, source: SOURCE, change: { action: 'unpublish', expected: res.url } });
  await b.drainComponent();
  // What's left counts across pages (the deployment's, and each source's), and is pruned as it ends.
  assert.deepEqual(b.componentRows('writeLimits').filter((r) => r.slug !== undefined || !/^(everyone|visitor:)/.test(r.key as string)), []);
});

test('one visitor can hold only a share of a table, and the owner removing rows frees it', async () => {
  const b = await setup();
  const { slug } = await publish(b, decl({ rsvps: { access: 'public-write', maxRows: 20 } }), 'public');
  const add = (source: string) => visitor(b, slug, { op: 'add', table: 'rsvps', data: {} }, undefined, source);
  for (let i = 0; i < 5; i++) assert.equal((await add('203.0.113.7')).ok, true);
  const capped = await add('203.0.113.7');
  assert.equal(capped.status, 429);
  assert.match(capped.error, /as many rows to "rsvps" as one visitor can \(5\)/);
  // Room stays for everyone else.
  for (let i = 0; i < 15; i++) assert.equal((await add(`guest-${i}`)).ok, true, `guest ${i}`);
  assert.equal((await add('guest-x')).status, 409);
  // The owner clears one of the first visitor's rows: there's room again, for them too.
  const token = await ownerToken(b, slug);
  const listed = await visitor(b, slug, { op: 'list', table: 'rsvps', order: 'asc' }, token);
  assert.equal((await visitor(b, slug, { op: 'remove', table: 'rsvps', id: listed.result.rows[0].id }, token)).result.removed, true);
  assert.equal((await add('203.0.113.7')).ok, true);
  // Who added a row is never shown, not even to the owner.
  const again = await visitor(b, slug, { op: 'list', table: 'rsvps' }, token);
  assert.ok(again.result.rows.every((r: Record<string, unknown>) => !('source' in r)));
  assert.ok(b.componentRows('rows').every((r) => r.source === undefined || /^[0-9a-f]{64}$/.test(r.source as string)));
});

test('a table of a few rows can\'t be taken by one visitor either', async () => {
  const { visitorShare } = artifacts as { visitorShare: (n: number) => number };
  assert.deepEqual([1, 2, 5, 10, 20, 100, 500, 1000].map(visitorShare), [1, 1, 2, 5, 5, 10, 50, 100]);
  const b = await setup();
  const { slug } = await publish(b, decl({ seats: { access: 'public-write', maxRows: 5 } }), 'public');
  const add = (source: string) => visitor(b, slug, { op: 'add', table: 'seats', data: {} }, undefined, source);
  assert.equal((await add('one')).ok, true);
  assert.equal((await add('one')).ok, true);
  assert.equal((await add('one')).status, 429);
  for (const other of ['two', 'three', 'four']) assert.equal((await add(other)).ok, true);
});

test('only a change counts: repeated adds and removes of rows already gone cost nothing', async () => {
  const b = await setup();
  const { slug } = await publish(b, decl({ votes: { access: 'public-read-write', maxRows: 1000 } }), 'public');
  assert.equal((await visitor(b, slug, { op: 'add', table: 'votes', data: {}, id: 'mine' }, undefined, 'one')).ok, true);
  for (let i = 0; i < 300; i++) {
    const again = await visitor(b, slug, { op: 'add', table: 'votes', data: {}, id: 'mine' }, undefined, `s${i}`);
    assert.equal(again.result.deduplicated, true);
    assert.equal((await visitor(b, slug, { op: 'remove', table: 'votes', id: 'gone' }, undefined, `s${i}`)).result.removed, false);
  }
  const counts = b.componentRows('writeLimits').filter((r) => r.key.startsWith('page:')).map((r) => r.count);
  assert.deepEqual(counts, [1, 1]);
  assert.equal((await visitor(b, slug, { op: 'add', table: 'votes', data: {} }, undefined, 'one')).ok, true);
});

test('removing a page clears its limits however many there are', async () => {
  const b = await setup();
  const { slug, res } = await publish(b, decl({ votes: { access: 'public-write', maxRows: 1000 } }), 'public');
  await withClock(async (advance) => {
    for (let i = 0; i < 250; i++) {
      if (i === 200) advance(10 * 60_000);
      assert.equal((await visitor(b, slug, { op: 'add', table: 'votes', data: {} }, undefined, `s${i}`)).ok, true, `vote ${i}`);
    }
  });
  assert.ok(b.componentRows('writeLimits').length > 250);
  await call(b.ctx, sync.manageArtifact, { key: OWNER, source: SOURCE, change: { action: 'unpublish', expected: res.url } });
  await b.drainComponent();
  // What's left counts across pages (the deployment's, and each source's), and is pruned as it ends.
  assert.deepEqual(b.componentRows('writeLimits').filter((r) => r.slug !== undefined || !/^(everyone|visitor:)/.test(r.key as string)), []);
});

test('requests for missing pages, tables or rights cost nothing', async () => {
  const b = await setup();
  const { slug } = await publish(b, decl({ rsvps: { access: 'public-write', maxRows: 1000 } }), 'public');
  for (let i = 0; i < 1100; i++) {
    const missing = await visitor(b, i.toString(16).padStart(32, '0'), { op: 'add', table: 'x', data: {} }, undefined, 'one');
    assert.equal(missing.status, 404);
  }
  for (let i = 0; i < 250; i++) assert.equal((await visitor(b, slug, { op: 'remove', table: 'rsvps', id: 'a' }, undefined, `s${i}`)).status, 403);
  assert.equal((await visitor(b, slug, { op: 'add', table: 'nope', data: {} }, undefined, 'one')).status, 404);
  assert.deepEqual(b.componentRows('writeLimits'), []);
  assert.equal((await visitor(b, slug, { op: 'add', table: 'rsvps', data: {} }, undefined, 'one')).ok, true);
  // Past a limit, a request that isn't allowed still says why, not "too many".
  for (let i = 0; i < 29; i++) await visitor(b, slug, { op: 'add', table: 'rsvps', data: {} }, undefined, 'one');
  assert.equal((await visitor(b, slug, { op: 'add', table: 'rsvps', data: {} }, undefined, 'one')).status, 429);
  assert.equal((await visitor(b, slug, { op: 'add', table: 'nope', data: {} }, undefined, 'one')).status, 404);
  assert.equal((await visitor(b, slug, { op: 'remove', table: 'rsvps', id: 'a' }, undefined, 'one')).status, 403);
});

test('the deployment takes only so many visitor writes in all', async () => {
  const b = await setup();
  const pages = [];
  for (let i = 0; i < 6; i++) pages.push((await call(b.ctx, sync.manageArtifact, { key: OWNER, source: String(i).repeat(64), change: { action: 'sync', title: 'Vote', html: decl({ votes: { access: 'public-write', maxRows: 1000 } }), visibility: 'public' } })).url);
  let taken = 0;
  for (const url of pages) {
    for (let i = 0; i < 200; i++) if ((await visitor(b, slugFromUrl(url)!, { op: 'add', table: 'votes', data: {} }, undefined, `s${i}`)).ok) taken++;
  }
  assert.equal(taken, 1000);
});

test('one source takes at most a quarter of a page\'s day, so it can\'t shut the page for everyone', async () => {
  const b = await setup();
  const { slug } = await publish(b, decl({ votes: { access: 'public-read-write', maxRows: 1000 } }), 'public');
  const listed = await visitor(b, slug, { op: 'add', table: 'votes', data: { n: 0 } }, undefined, '203.0.113.7');
  const id = listed.result.row.id as string;
  await withClock(async (advance) => {
    let taken = 1;
    for (let w = 0; w < 10; w++, advance(10 * 60_000)) {
      for (let i = 0; i < 30; i++) if ((await visitor(b, slug, { op: 'update', table: 'votes', id, patch: { n: i } }, undefined, '203.0.113.7')).ok) taken++;
    }
    assert.equal(taken, 100);
    const day = await visitor(b, slug, { op: 'update', table: 'votes', id, patch: { n: 1 } }, undefined, '203.0.113.7');
    assert.equal(day.status, 429);
    assert.match(day.error, /Try again in \d+ hours/);
    assert.equal((await visitor(b, slug, { op: 'add', table: 'votes', data: {} }, undefined, '198.51.100.2')).ok, true, 'others still get in');
  });
});

test('with no address to go on, every visitor counts as one source', async () => {
  const b = await setup();
  const { slug } = await publish(b, decl({ rsvps: { access: 'public-write', maxRows: 1000 } }), 'public');
  let taken = 0;
  for (let i = 0; i < 250; i++) if ((await visitor(b, slug, { op: 'add', table: 'rsvps', data: {} }, undefined, i % 2 ? '' : undefined)).ok) taken++;
  assert.equal(taken, 30);
});

test('one source can\'t use up the deployment\'s allowance across many pages', async () => {
  const b = await setup();
  const slugs: string[] = [];
  for (let i = 0; i < 6; i++) slugs.push(slugFromUrl((await call(b.ctx, sync.manageArtifact, { key: OWNER, source: String(i).repeat(64), change: { action: 'sync', title: 'Vote', html: decl({ votes: { access: 'public-write', maxRows: 1000 } }), visibility: 'public' } })).url)!);
  let taken = 0;
  for (const slug of slugs) for (let i = 0; i < 30; i++) if ((await visitor(b, slug, { op: 'add', table: 'votes', data: {} }, undefined, '203.0.113.7')).ok) taken++;
  assert.equal(taken, 100);
  assert.equal((await visitor(b, slugs[5]!, { op: 'add', table: 'votes', data: {} }, undefined, '198.51.100.2')).ok, true, 'others still get in');
});

test('a request\'s source is its forwarded address, an IPv6 one by its /56', () => {
  const req = (xff?: string) => new Request('https://site.example/a/x/data', { method: 'POST', ...(xff ? { headers: { 'x-forwarded-for': xff } } : {}) });
  assert.equal(requestSource(req('203.0.113.7, 10.0.0.1')), '203.0.113.7');
  assert.equal(requestSource(req(' , 203.0.113.7')), '203.0.113.7');
  assert.equal(requestSource(req()), '');
  assert.equal(requestSource(req('x'.repeat(500))).length, 64);
  // One IPv6 connection can pick any address in its allocation: all of these are one source.
  const one = ['2001:db8:12:3400::1', '2001:0db8:0012:34ff:ffff:ffff:ffff:ffff', '[2001:db8:12:3456::9]:443', '2001:DB8:12:3401:a:b:c:d%eth0'];
  assert.deepEqual(new Set(one.map((ip) => requestSource(req(ip)))), new Set(['2001:db8:12:3400::/56']));
  assert.notEqual(requestSource(req('2001:db8:12:3500::1')), requestSource(req('2001:db8:12:3400::1')));
  assert.equal(requestSource(req('::ffff:198.51.100.2')), '198.51.100.2');
  assert.equal(requestSource(req('::ffff:c633:6402')), '198.51.100.2');
  assert.equal(requestSource(req('0:0:0:0:0:ffff:198.51.100.2')), '198.51.100.2');
  assert.equal(requestSource(req('2001:db8:12:3456::192.0.2.1')), '2001:db8:12:3400::/56');
  // Malformed addresses are kept as they are, never thrown on.
  for (const bad of ['1:2:3:4:5::6:7:8:9', '1:2:3', '::ffff:999.1.1.1', 'a::b::c', '1:2:3:4:5:6:7:8:9']) assert.equal(requestSource(req(bad)), bad);
  assert.equal(requestSource(req('::1')), '0:0:0:0::/56');
});

// Daybreak 244: reads through the data URL, and the owner's writes through a
// page, have limits too. The route plays the real HTTP handler; reads are
// counted one in READ_SAMPLE, so Math.random decides which.
type DataRoute = { pathPrefix?: string; method: string; handler: (ctx: unknown, req: Request) => Promise<Response> };
const dataRoute = (load('http').__default as { routes: DataRoute[] }).routes.find((r) => r.pathPrefix === '/a/' && r.method === 'POST')!;
function viaRoute(b: ReturnType<typeof memoryBackend>) {
  const run = (fn: unknown, args: Record<string, unknown>) => call(b.ctx, sync[String(fn).split('.').at(-1)!], args);
  const ctx = { runQuery: run, runMutation: run };
  return async (slug: string, req: unknown, opts: { token?: string; from?: string } = {}) => {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    if (opts.from) headers['x-forwarded-for'] = opts.from;
    const res = await dataRoute.handler(ctx, new Request(`https://site.example/a/${slug}/data`, { method: 'POST', headers, body: JSON.stringify(req) }));
    return { status: res.status, ...(await res.json()) as { ok: boolean; result: { rows: unknown[]; cursor?: string; row: { id: string } }; error?: string } };
  };
}
async function withRandom(value: number, fn: () => Promise<void>) {
  const real = Math.random;
  Math.random = () => value;
  try { await fn(); } finally { Math.random = real; }
}
const { READ_LIMITS, READ_SAMPLE, OWNER_WRITE_LIMITS } = artifacts;

test('reads through the data URL are limited per source, per page and in all, a write only one read in ten', async () => {
  const b = await setup();
  const { slug } = await publish(b, decl({ votes: { access: 'public-read-write', maxRows: 1000 } }), 'public');
  const route = viaRoute(b);
  const list = { op: 'list', table: 'votes' };
  const token = await ownerToken(b, slug);
  await withClock(async (advance) => {
    // Most reads write nothing at all.
    await withRandom(0.5, async () => {
      for (let i = 0; i < 50; i++) assert.equal((await route(slug, list, { from: '203.0.113.7' })).ok, true);
    });
    assert.deepEqual(b.componentRows('writeLimits'), []);
    // The one in ten that's counted stands for ten.
    await withRandom(0, async () => {
      const perSource = READ_LIMITS.source.max / READ_SAMPLE;
      for (let i = 0; i < perSource; i++) assert.equal((await route(slug, list, { from: '203.0.113.7' })).ok, true, `read ${i}`);
      const refused = await route(slug, list, { from: '203.0.113.7' });
      assert.equal(refused.status, 429);
      assert.match(refused.error!, /Too many requests to this page right now. Try again in 10 minutes/);
      assert.equal((await route(slug, { op: 'tables' }, { from: '203.0.113.7' })).status, 429, 'tables too');
      // Others, the owner through the page, and the owner's Data view still read.
      assert.equal((await route(slug, list, { from: '198.51.100.2' })).ok, true);
      assert.equal((await route(slug, list, { token, from: '203.0.113.7' })).ok, true);
      assert.equal((await call(b.ctx, sync.artifactData, { key: OWNER, slug, req: list })).ok, true);
    });
    // A page that doesn't exist counts against nothing.
    await withRandom(0, async () => {
      for (let i = 0; i < 20; i++) assert.equal((await route('f'.repeat(32), list, { from: '192.0.2.9' })).status, 404);
    });
    assert.equal(b.componentRows('writeLimits').filter((r) => !String(r.key).startsWith('read:')).length, 0);
    assert.ok(b.componentRows('writeLimits').every((r) => r.slug === undefined || r.slug === slug));

    // The page's own limit, however many sources share it.
    const fill = async (s: string, source: string, n: number) => { for (let i = 0; i < n; i++) await call(b.ctx, sync.countArtifactRead, { slug: s, source, counted: 'visitor' }); };
    for (let k = 0; k < READ_LIMITS.page.max / READ_LIMITS.source.max; k++) await fill(slug, `filler-${k}`, READ_LIMITS.source.max / READ_SAMPLE);
    assert.equal((await route(slug, list, { from: '192.0.2.50' })).status, 429, 'the page is full');
    assert.equal((await route(slug, list, { token })).ok, true, 'the owner keeps reading');

    // Ten minutes on, the page reads again.
    advance(10 * 60_000);
    assert.equal((await route(slug, list, { from: '203.0.113.7' })).ok, true);

    // And the deployment's limit, across pages.
    const others: string[] = [];
    for (let i = 0; i < READ_LIMITS.everyone.max / READ_LIMITS.page.max; i++) {
      const other = slugFromUrl((await call(b.ctx, sync.manageArtifact, { key: OWNER, source: String(i + 3).repeat(64), change: { action: 'sync', title: 'Vote', html: decl({ votes: { access: 'public-read' } }), visibility: 'public' } })).url)!;
      others.push(other);
      for (let k = 0; k < READ_LIMITS.page.max / READ_LIMITS.source.max; k++) await fill(other, `filler-${k}`, READ_LIMITS.source.max / READ_SAMPLE);
    }
    assert.equal((await route(slug, list, { from: '192.0.2.77' })).status, 429, 'the deployment is full');

    // The owner's reads through a page have a limit of their own too.
    for (let i = 0; i < READ_LIMITS.owner.max / READ_SAMPLE; i++) await call(b.ctx, sync.countArtifactRead, { slug: others[0]!, counted: 'owner' });
    const ownerOther = await ownerToken(b, others[0]!);
    assert.equal((await route(others[0]!, list, { token: ownerOther })).status, 429);
    assert.equal((await call(b.ctx, sync.artifactData, { key: OWNER, slug: others[0]!, req: list })).ok, true, 'the Data view still reads');
  });
});

test('reads of a page without tables still count; a page that isn\'t there leaves nothing behind', async () => {
  const b = await setup();
  const { slug } = await publish(b, '<p>no tables</p>', 'public');
  const route = viaRoute(b);
  await withRandom(0, async () => {
    for (let i = 0; i < READ_LIMITS.source.max / READ_SAMPLE; i++) assert.equal((await route(slug, { op: 'list', table: 'x' }, { from: '203.0.113.7' })).status, 404);
    assert.equal((await route(slug, { op: 'list', table: 'x' }, { from: '203.0.113.7' })).status, 429);
    const before = b.componentRows('writeLimits').length;
    assert.equal((await route('e'.repeat(32), { op: 'list', table: 'x' }, { from: '198.51.100.2' })).status, 404);
    assert.equal(b.componentRows('writeLimits').length, before);
  });
});

test('one source can\'t use up the deployment\'s reads across many pages', async () => {
  const b = await setup();
  const route = viaRoute(b);
  const slugs: string[] = [];
  for (let i = 0; i < 3; i++) slugs.push(slugFromUrl((await call(b.ctx, sync.manageArtifact, { key: OWNER, source: String(i + 3).repeat(64), change: { action: 'sync', title: 'Vote', html: decl({ votes: { access: 'public-read' } }), visibility: 'public' } })).url)!);
  let taken = 0;
  await withRandom(0, async () => {
    for (const slug of slugs) for (let i = 0; i < READ_LIMITS.source.max / READ_SAMPLE; i++) if ((await route(slug, { op: 'list', table: 'votes' }, { from: '203.0.113.7' })).ok) taken++;
    assert.equal(taken, READ_LIMITS.sourceAnywhere.max / READ_SAMPLE);
    assert.equal((await route(slugs[2]!, { op: 'list', table: 'votes' }, { from: '198.51.100.2' })).ok, true, 'others still read');
  });
});

test('the owner\'s writes through a page count even when they change nothing', async () => {
  const b = await setup();
  const { slug } = await publish(b, decl({ notes: {} }), 'public');
  const route = viaRoute(b);
  const token = await ownerToken(b, slug);
  let taken = 0;
  for (let i = 0; i < OWNER_WRITE_LIMITS[0].max / 2; i++) if ((await route(slug, { op: 'remove', table: 'notes', id: 'gone' }, { token })).ok) taken++;
  // Writes to a table that isn't there count as well.
  for (let i = 0; i < OWNER_WRITE_LIMITS[0].max / 2; i++) assert.equal((await route(slug, { op: 'remove', table: 'nope', id: 'gone' }, { token })).status, 404);
  assert.equal(taken, OWNER_WRITE_LIMITS[0].max / 2);
  assert.equal((await route(slug, { op: 'remove', table: 'notes', id: 'gone' }, { token })).status, 429);
  assert.equal((await route(slug, { op: 'remove', table: 'nope', id: 'gone' }, { token })).status, 429);
});

test('normal paging through a page\'s rows stays well inside the read limits', async () => {
  const b = await setup();
  const { slug } = await publish(b, decl({ votes: { access: 'public-read-write', maxRows: 1000 } }), 'public');
  const route = viaRoute(b);
  await withClock(async (advance) => {
    for (let i = 0; i < 1000; i++, advance(1)) await call(b.ctx, sync.artifactData, { key: OWNER, slug, req: { op: 'add', table: 'votes', data: { i } } });
  });
  await withRandom(0, async () => {
    // A visitor opening the page ten times, reading every row each time.
    for (let visit = 0; visit < 10; visit++) {
      assert.equal((await route(slug, { op: 'tables' }, { from: '203.0.113.7' })).ok, true);
      let cursor: string | undefined;
      let rows = 0;
      do {
        const page = await route(slug, { op: 'list', table: 'votes', order: 'asc', limit: 200, ...(cursor ? { cursor } : {}) }, { from: '203.0.113.7' });
        assert.equal(page.ok, true, page.error ?? '');
        rows += page.result.rows.length;
        cursor = page.result.cursor;
      } while (cursor);
      assert.equal(rows, 1000);
    }
  });
});

test('the owner\'s writes through a page have a budget of their own; the app\'s Data view has none', async () => {
  const b = await setup();
  const { slug } = await publish(b, decl({ notes: { maxRows: 10 }, rsvps: { access: 'public-write' } }), 'public');
  const route = viaRoute(b);
  const token = await ownerToken(b, slug);
  const id = (await route(slug, { op: 'add', table: 'notes', data: { n: 0 } }, { token })).result.row.id as string;
  await withClock(async (advance) => {
    let taken = 1;
    for (let i = 1; i <= OWNER_WRITE_LIMITS[0].max; i++) if ((await route(slug, { op: 'update', table: 'notes', id, patch: { n: i } }, { token })).ok) taken++;
    assert.equal(taken, OWNER_WRITE_LIMITS[0].max);
    const refused = await route(slug, { op: 'update', table: 'notes', id, patch: { n: -1 } }, { token });
    assert.equal(refused.status, 429);
    assert.match(refused.error!, /Too many changes to this page right now. Try again in 10 minutes/);
    assert.equal((await route(slug, { op: 'remove', table: 'notes', id: 'gone' }, { token })).status, 429, 'writes that change nothing are refused too');
    // Visitors' allowance is apart from it, and the app's Data view never counts.
    assert.equal((await route(slug, { op: 'add', table: 'rsvps', data: {} }, { from: '203.0.113.7' })).ok, true);
    assert.equal((await call(b.ctx, sync.artifactData, { key: OWNER, slug, req: { op: 'update', table: 'notes', id, patch: { n: -2 } } })).ok, true);
    advance(10 * 60_000);
    assert.equal((await route(slug, { op: 'update', table: 'notes', id, patch: { n: -3 } }, { token })).ok, true);
    // And a day's worth, however the windows fall.
    taken += 1;
    for (; taken < OWNER_WRITE_LIMITS[1].max; advance(10 * 60_000)) {
      for (let i = 0; i < OWNER_WRITE_LIMITS[0].max && taken < OWNER_WRITE_LIMITS[1].max; i++) if ((await route(slug, { op: 'update', table: 'notes', id, patch: { n: i } }, { token })).ok) taken++;
    }
    advance(10 * 60_000);
    const day = await route(slug, { op: 'update', table: 'notes', id, patch: { n: -4 } }, { token });
    assert.equal(day.status, 429);
    assert.match(day.error!, /Try again in \d+ hours/);
  });
});
