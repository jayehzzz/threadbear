// Property tests for hosted pages' own tables (src/artifact-tables.ts): the
// declaration a page carries, read out of random HTML; when stored tables may
// be dropped on a page's word; row data and its keys; patches; who may do what.
//
// Bug family "a page misread drops its stored tables, or a row smuggles a key":
//   53e58b9d6  Hosted pages: tables of their own (API 121)
//   91066b929  Hosted page tables: second cross-lab round's fixes
//   1f8d34580  Hosted page tables: never drop stored tables on a misread page
//   c8d83392b  Hosted page tables: drop stored tables only on one plain declaration
//
// PROP_RUNS=5000 for a deep pass; a failure prints PROP_REPLAY to rerun it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ARTIFACT_FIELD_TYPES,
  ARTIFACT_TABLE_ACCESS,
  MAX_JSON_DEPTH,
  MAX_ROW_JSON_BYTES,
  applyRowPatch,
  canPerformTableOp,
  commentEnd,
  mayDropTables,
  parseArtifactTables,
  validateRowData,
  validateTableSpecs,
  type ArtifactFieldSpec,
  type ArtifactFieldType,
  type ArtifactTableAccess,
  type ArtifactTableSpec,
} from '../../src/artifact-tables.ts';
import { array, bool, chain, check, constant, elementOf, frequency, int, map, nastyString, oneOf, record, stringOf, tuple, type Gen } from '../helpers/prop.ts';

// ---- valid declarations ----

const LETTERS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
const NAME_REST = LETTERS + '0123456789_-';
const charOf = (chars: string) => map(int(0, chars.length - 1), (i) => chars[i]!);
const FORBIDDEN = new Set(['__proto__', 'constructor', 'prototype']);

const tableName: Gen<string> = frequency<string>(
  [6, map(tuple(charOf(LETTERS), stringOf(charOf(NAME_REST), { max: 10 })), ([a, b]) => a + b)],
  [1, elementOf('a', 'A', 'rsvps', 'RSVPs', 'a-b', 'a_b', 'ab', 'x'.repeat(48), 'toString', 'hasOwnProperty', 'valueOf')],
);
const fieldName: Gen<string> = frequency<string>(
  [6, map(tuple(charOf(LETTERS + '_'), stringOf(charOf(NAME_REST), { max: 10 })), ([a, b]) => a + b)],
  [1, elementOf('_', '_id', 'name', 'Name', 'toString', '__defineGetter__', 'y'.repeat(48))],
);

type FieldDecl = { name: string; type: ArtifactFieldType; required?: boolean; short: boolean };
type TableDecl = { name: string; access?: ArtifactTableAccess; maxRows?: number; fields?: FieldDecl[] };

const fieldDecl: Gen<FieldDecl> = record({
  name: fieldName,
  type: elementOf(...ARTIFACT_FIELD_TYPES),
  required: elementOf<boolean | undefined>(undefined, true, false),
  short: bool,
});

const uniqueBy = <T>(items: T[], key: (t: T) => string) => {
  const seen = new Set<string>();
  return items.filter((t) => !seen.has(key(t)) && !!seen.add(key(t)));
};

const tableDecl: Gen<TableDecl> = map(
  record({
    name: tableName,
    access: elementOf<ArtifactTableAccess | undefined>(undefined, ...ARTIFACT_TABLE_ACCESS),
    maxRows: oneOf<number | undefined>(constant(undefined), int(1, 1000), elementOf(1, 1000)),
    fields: oneOf<FieldDecl[] | undefined>(constant(undefined), array(fieldDecl, { max: 8 })),
  }),
  (t) => {
    const out: TableDecl = { name: t.name };
    if (t.access !== undefined) out.access = t.access;
    if (t.maxRows !== undefined) out.maxRows = t.maxRows;
    if (t.fields !== undefined) out.fields = uniqueBy(t.fields.filter((f) => !FORBIDDEN.has(f.name)), (f) => f.name);
    return out;
  },
);

const tableDecls: Gen<TableDecl[]> = map(array(tableDecl, { max: 16 }), (ts) => uniqueBy(ts.filter((t) => !FORBIDDEN.has(t.name)), (t) => t.name));

// The JSON a page writes, as the guide shows it: a field is a type string or
// { type, required }.
function declJson(tables: TableDecl[], indent: number): string {
  const obj: Record<string, unknown> = {};
  for (const t of tables) {
    const cfg: Record<string, unknown> = {};
    if (t.access !== undefined) cfg.access = t.access;
    if (t.maxRows !== undefined) cfg.maxRows = t.maxRows;
    if (t.fields) {
      const fields: Record<string, unknown> = {};
      for (const f of t.fields) fields[f.name] = f.short && f.required === undefined ? f.type : { type: f.type, ...(f.required !== undefined ? { required: f.required } : {}) };
      cfg.fields = fields;
    }
    obj[t.name] = cfg;
  }
  return JSON.stringify(obj, null, indent);
}

// The specs with the parser's defaults filled in.
const asSpecs = (tables: TableDecl[]): ArtifactTableSpec[] =>
  tables.map((t) => ({
    name: t.name,
    access: t.access ?? 'owner',
    maxRows: t.maxRows ?? 500,
    ...(t.fields ? { fields: t.fields.map((f): ArtifactFieldSpec => ({ name: f.name, type: f.type, ...(f.required ? { required: true } : {}) })) } : {}),
  }));

// The declaration's tag, in the ways a browser reads the same.
const openTag: Gen<string> = map(
  record({
    tag: elementOf('script', 'SCRIPT', 'Script'),
    idName: elementOf('id', 'ID'),
    idValue: elementOf('threadbear-tables', 'THREADBEAR-TABLES', ' threadbear-tables '),
    q: elementOf('"', "'", ''),
    typeValue: elementOf('application/json', 'APPLICATION/JSON'),
    typeFirst: bool,
    extra: elementOf('', ' data-x="a > b"', " nonce='n'", ' defer', ' class=x'),
    eqSpace: elementOf('=', ' = ', '=\n'),
    end: elementOf('>', ' >', '\n>', '/>'),
  }),
  (t) => {
    // An unquoted value can't hold a space.
    const idValue = t.q === '' ? t.idValue.trim() : t.idValue;
    const id = `${t.idName}${t.eqSpace}${t.q}${idValue}${t.q}`;
    const type = `type${t.eqSpace}${t.q}${t.typeValue}${t.q}`;
    // '/>' straight after an unquoted value would be read into it.
    const end = t.q === '' && t.end === '/>' ? ' />' : t.end;
    return `<${t.tag} ${t.typeFirst ? `${type} ${id}` : `${id} ${type}`}${t.extra}${end}`;
  },
);
const closeTag = elementOf('</script>', '</SCRIPT>', '</script >', '</script\n>', '</script foo="x">');

// Filler a page carries around it: every piece closed, none mentioning the
// declaration.
const fillerPiece: Gen<string> = frequency<string>(
  [5, stringOf(frequency([8, charOf('abc xyz')], [1, elementOf('&amp;', '>', '"', "'", '&#38;', 'İ', '🧵', '\n')]), { max: 12 })],
  [5, elementOf('<p>', '</p>', '<div class="a b">', '</div>', '<br/>', '<br>', "<img src='a.png' alt=\"x > y\">", '<a href=foo>link</a>', '<input value=don\'t>', '<!doctype html>', '<html lang="en">', '</html>', '<head>', '</head>', '<body>', '</body>')],
  [3, elementOf('<!-- note -->', '<!-- a <script> b -->', '<!---->', '<!-->', '<!--->', '<!-- x --!>', '<!x>', '<?xml version="1.0"?>', '</ 3>')],
  [3, elementOf('<style>p > a { color: red }</style>', '<script>if (a < b) x = "</p>";</script>', '<script type="module">import x from "./x.js";</script>', '<title>Tést İİ</title>', '<textarea>some <b>text</b></textarea>', '<noscript><p>enable js</p></noscript>', '<xmp><script></xmp>')],
  [2, elementOf('<svg viewBox="0 0 1 1"><circle r="1"/><title>t</title></svg>', '<svg><title/><style/></svg>', '<math><mi>x</mi></math>', '<template><p>x</p></template>', '<svg/>')],
);
const filler: Gen<string> = stringOf(fillerPiece, { max: 8 });

type Page = { tables: TableDecl[]; before: string; after: string; open: string; close: string; body: string };
const page: Gen<Page> = map(
  record({ tables: tableDecls, before: filler, after: filler, open: openTag, close: closeTag, indent: elementOf(0, 2) }),
  ({ tables, before, after, open, close, indent }) => ({ tables, before, after, open, close, body: declJson(tables, indent) }),
);
const declOf = (p: Page) => p.open + p.body + p.close;
const html = (p: Page, decl = declOf(p)) => p.before + decl + p.after;

test('a declaration written in random filler reads back as the specs it declares, and may drop tables', async () => {
  await check('declaration round trip', page, (p) => {
    const h = html(p);
    assert.deepEqual(parseArtifactTables(h), validateTableSpecs(asSpecs(p.tables)), h);
    assert.equal(mayDropTables(h), true, h);
  }, { runs: 300 });
});

test('a page with no mention of the declaration has no tables and may drop them', async () => {
  await check('no declaration', filler, (h) => {
    assert.deepEqual(parseArtifactTables(h), { ok: true, tables: [] });
    assert.equal(mayDropTables(h), true);
  }, { runs: 300 });
});

// Ways a page can hold the declaration where it isn't one, or say it twice,
// or disguise it. None may read as "no tables, drop the stored ones".
const ENTITY_FOR: Record<string, string[]> = {
  t: ['&#116;', '&#x74;', '&#X74', '&#0000116;'],
  '-': ['&#45;', '&#x2d;', '&#x2D'],
  b: ['&#98;', '&#x62;'],
  s: ['&#115;'],
};
const hide: Gen<(p: Page) => string> = frequency<(p: Page) => string>(
  [3, map(elementOf('<!-- %s -->', '<!--%s', '<textarea>%s</textarea>', '<noscript>%s</noscript>', '<title>%s</title>', '<style>%s</style>', '<xmp>%s</xmp>', '<iframe>%s</iframe>', '<noembed>%s</noembed>', '<noframes>%s</noframes>', '<svg>%s</svg>', '<math>%s</math>', '<svg>%s', '<script>%s', '<script type="text/plain">%s</script>'), (w) => (p: Page) => html(p, w.replace('%s', declOf(p))))],
  [2, map(tuple(elementOf(...Object.keys(ENTITY_FOR)), int(0, 3)), ([ch, k]) => (p: Page) => {
    const encoded = 'threadbear-tables'.replace(ch, ENTITY_FOR[ch]![k % ENTITY_FOR[ch]!.length]!);
    return html(p, declOf(p).replace(/threadbear-tables/i, encoded));
  })],
  [2, map(elementOf('<p>threadbear-tables</p>', '<!-- threadbear-tables -->', '<p>Threadbear tables</p>', '<a title="threadbear-tables">x</a>', '<p>&#116;hreadbear-tables</p>', '<script>var id = "threadbear-tables";</script>', '<!-- <script id="threadbear-tables" type="application/json">{}</script> -->'), (extra) => (p: Page) => (p.tables.length % 2 ? html(p) + extra : extra + html(p)))],
  [1, constant((p: Page) => html(p) + declOf(p))],
);

test('a hidden, disguised or second mention of the declaration never reads as "no tables" with leave to drop them', async () => {
  // A bogus comment ('<?', '<!x') runs to the next '>', so it hides only a
  // declaration's own tag, never a wrapper's: it goes innermost or not at all.
  const bogus = elementOf('', '', '<? ', '<!x ', '</ ');
  await check('never drop on a misread', tuple(page, bogus, array(hide, { min: 1, max: 3 })), ([p, b, hides]) => {
    // Each hide wraps what the one before made of the declaration; the
    // filler stays outside them all, as a comment in it would end a comment
    // wrapped round it and show the declaration to a browser too.
    let d = b + declOf(p);
    for (const f of hides) d = f({ ...p, before: '', after: '', open: '', close: '', body: d });
    const h = p.before + d + p.after;
    const parsed = parseArtifactTables(h);
    const drops = parsed.ok && parsed.tables.length === 0 && mayDropTables(h);
    assert.equal(drops, false, h);
  }, { runs: 300 });
});

// Random soup: pieces that open things and never close them, and pieces
// that say threadbear-tables in some form. With no such piece, nothing is
// declared; with one, it's never "no tables, drop them".
type Soup = { pieces: string[]; mentions: boolean };
const mentionPiece: Gen<string> = elementOf(
  '<script id="threadbear-tables" type="application/json">{"a":{}}</script>',
  '<script id=threadbear-tables type=application/json>{"b":{"access":"public-read"}}</script>',
  '<script id="threadbear-tables" type="application/json">{"c":{}}',
  '<script id="threadbear-tables">{"d":{}}</script>',
  '<script id="threadbear&#45;tables" type="application/json">{"e":{}}</script>',
  'threadbear-tables',
  '&#116;hreadbear-tables',
  'THREADBEAR TABLES',
);
const breakerPiece: Gen<string> = elementOf('<!--', '-->', '--!>', '<script>', '</script>', '<svg>', '</svg>', '<math>', '<textarea>', '</textarea>', '<style>', '"', "'", '<!', '<?', '</', '<', '>', '/>', '=', '<p title="', '<title>', '</title>', '<noscript>', '&', '&#', ';');
const soup: Gen<Soup> = map(array(frequency<[string, boolean]>([4, map(breakerPiece, (s) => [s, false])], [3, map(fillerPiece, (s) => [s, false])], [1, map(mentionPiece, (s) => [s, true])]), { max: 20 }), (xs) => ({
  pieces: xs.map(([s]) => s),
  mentions: xs.some(([, m]) => m),
}));

test('random tag soup: never throws, nothing declared without a mention, never "drop" with one', async () => {
  await check('tag soup', soup, ({ pieces, mentions }) => {
    const h = pieces.join('');
    const parsed = parseArtifactTables(h);
    const drop = mayDropTables(h);
    if (!mentions) {
      assert.deepEqual(parsed, { ok: true, tables: [] }, h);
      assert.equal(drop, true, h);
    } else {
      // Every mention piece declares at least one table, so an empty read is a misread.
      assert.equal(parsed.ok && parsed.tables.length === 0 && drop, false, h);
    }
  }, { runs: 400 });
});

test('commentEnd is null or a place after the < and no further than the end', async () => {
  const text: Gen<string> = stringOf(frequency([3, breakerPiece], [2, charOf('ab-!>< ')], [1, nastyString(4)]), { max: 16 });
  await check('commentEnd range', chain(text, (h) => tuple(constant(h), int(0, h.length))), ([h, i]) => {
    for (const at of [i, ...[...h].map((_, k) => k).filter((k) => h[k] === '<')]) {
      const end = commentEnd(h, at);
      if (end !== null) assert.ok(end > at && end <= h.length, `commentEnd(${JSON.stringify(h)}, ${at}) = ${end}`);
    }
  }, { runs: 400 });
});

// ---- specs ----

const anySpec: Gen<ArtifactTableSpec> = map(
  record({
    name: frequency<string>([4, tableName], [1, nastyString(10)], [1, elementOf('__proto__', 'constructor', 'prototype', '', '1a', 'a'.repeat(49))]),
    access: frequency<string>([5, elementOf(...ARTIFACT_TABLE_ACCESS)], [1, elementOf('everyone', 'OWNER', '')]),
    maxRows: frequency<number>([5, int(1, 1000)], [1, elementOf(0, 1001, 1.5, -1, Number.NaN)]),
    fields: oneOf<ArtifactFieldSpec[] | undefined>(
      constant(undefined),
      array(
        record({
          name: frequency<string>([5, fieldName], [1, elementOf('__proto__', 'constructor', '', '9x')]),
          type: frequency<string>([5, elementOf(...ARTIFACT_FIELD_TYPES)], [1, elementOf('date', 'String')]),
          required: elementOf<boolean | undefined>(undefined, true, false),
        }) as Gen<ArtifactFieldSpec>,
        { max: 6 },
      ),
    ),
  }) as Gen<ArtifactTableSpec>,
  (s) => (s.fields === undefined ? { name: s.name, access: s.access, maxRows: s.maxRows } : s),
);

test('validateTableSpecs: a second pass changes nothing, and what it passes keeps to the rules', async () => {
  await check('validate idempotent', array(anySpec, { max: 18 }), (specs) => {
    const first = validateTableSpecs(specs);
    if (!first.ok) return;
    assert.deepEqual(validateTableSpecs(first.tables), first);
    const names = first.tables.map((t) => t.name);
    assert.equal(new Set(names).size, names.length);
    assert.ok(names.length <= 16);
    for (const t of first.tables) {
      assert.match(t.name, /^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/);
      assert.ok(!FORBIDDEN.has(t.name));
      assert.ok(Number.isInteger(t.maxRows) && t.maxRows >= 1 && t.maxRows <= 1000);
      for (const f of t.fields ?? []) {
        assert.ok(!FORBIDDEN.has(f.name));
        assert.ok((ARTIFACT_FIELD_TYPES as readonly string[]).includes(f.type));
        assert.ok(f.required === undefined || f.required === true);
      }
    }
  }, { runs: 300 });
});

// ---- rows ----

// A data property, as JSON.parse makes it, so '__proto__' is an own key.
function obj(entries: [string, unknown][]): Record<string, unknown> {
  const o: Record<string, unknown> = {};
  for (const [k, v] of entries) Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });
  return o;
}

const BAD_KEYS = ['__proto__', 'constructor', 'prototype', '$x', '$', '', 'café', 'a\nb', '\t', 'k'.repeat(129), '🧵', '\u007f'];
const anyKey: Gen<string> = frequency<string>(
  [6, stringOf(charOf('abcXYZ019 _-.$!~'), { min: 1, max: 6 })],
  [2, elementOf('toString', 'valueOf', 'hasOwnProperty', '__defineSetter__', 'k'.repeat(128), ' ', '~')],
  [1, elementOf(...BAD_KEYS)],
  [1, nastyString(6)],
);

// Arbitrary JSON-ish values, keys good and bad, nested past the limit at times.
function jsonish(depth: number, key: Gen<string>): Gen<unknown> {
  const leaf: Gen<unknown> = frequency<unknown>(
    [3, nastyString(12)],
    [3, int(-1000, 1000)],
    [1, elementOf<unknown>(null, true, false, 0.5, -0, 1e300, Number.NaN, Number.POSITIVE_INFINITY, undefined)],
    [1, map(int(0, 9000), (n) => 'x'.repeat(n))],
  );
  if (depth <= 0) return leaf;
  const inner = jsonish(depth - 1, key);
  return frequency<unknown>(
    [4, leaf],
    [2, map(array(tuple(key, inner), { max: 5 }), obj)],
    [1, array(inner, { max: 5 })],
  );
}

function walkKeys(v: unknown, visit: (k: string) => void): void {
  if (Array.isArray(v)) v.forEach((x) => walkKeys(x, visit));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) (visit(k), walkKeys(x, visit));
}
function depthOf(v: unknown): number {
  if (Array.isArray(v)) return 1 + Math.max(0, ...v.map(depthOf));
  if (v && typeof v === 'object') return 1 + Math.max(0, ...Object.values(v).map(depthOf));
  return 0;
}

const rowValue: Gen<unknown> = frequency<unknown>([6, map(array(tuple(anyKey, jsonish(10, anyKey)), { max: 6 }), obj)], [1, jsonish(2, anyKey)]);

test('validateRowData never throws, and every key it lets through is printable ASCII, 1 to 128, no $, not forbidden', async () => {
  await check('row keys', rowValue, (v) => {
    const r = validateRowData(v);
    if (!r.ok) return;
    assert.equal(Object.getPrototypeOf(r.data), Object.prototype);
    walkKeys(r.data, (k) => {
      assert.match(k, /^[\x20-\x7e]{1,128}$/);
      assert.ok(!k.startsWith('$'), k);
      assert.ok(!FORBIDDEN.has(k), k);
    });
    // Plain JSON, small, and no deeper than the limit (the row itself is level 0).
    const json = JSON.stringify(r.data);
    assert.equal(JSON.stringify(JSON.parse(json)), json);
    assert.ok(new TextEncoder().encode(json).byteLength <= MAX_ROW_JSON_BYTES);
    assert.ok(depthOf(r.data) <= MAX_JSON_DEPTH + 1);
  }, { runs: 400 });
});

// A path down into a value, and a bad key planted at its end.
type Plant = { base: Record<string, unknown>; path: (string | number)[]; bad: string };
const goodKey = stringOf(charOf('abcdefxyz_-'), { min: 1, max: 5 });
const plant: Gen<Plant> = record({
  base: map(array(tuple(goodKey, jsonish(2, goodKey)), { max: 4 }), obj),
  path: array(oneOf<string | number>(goodKey, int(0, 2)), { max: 10 }),
  bad: elementOf(...BAD_KEYS),
});
function planted({ base, path, bad }: Plant): Record<string, unknown> {
  let leaf: unknown = obj([[bad, 1]]);
  for (let i = path.length - 1; i >= 0; i--) {
    const step = path[i]!;
    leaf = typeof step === 'number' ? [...Array.from({ length: step }, () => 0), leaf] : obj([[step, leaf]]);
  }
  // At the top, the planted branch goes beside the base's own keys.
  const top = leaf as Record<string, unknown>;
  const out = obj(Object.entries(base));
  for (const [k, v] of Object.entries(top)) Object.defineProperty(out, k, { value: v, enumerable: true, writable: true, configurable: true });
  return out;
}

test('a bad key planted at any depth makes validateRowData refuse the row, never throw', async () => {
  await check('planted bad key', plant, (p) => {
    const row = planted(p);
    assert.equal(validateRowData(row).ok, false, JSON.stringify(row));
  }, { runs: 400 });
});

// ---- patches ----

const FIELDS: ArtifactFieldSpec[] = [
  { name: 'a', type: 'any' },
  { name: 'b', type: 'string' },
  { name: 'c', type: 'number' },
];
const patchKey: Gen<string> = frequency<string>([6, elementOf('a', 'b', 'c', 'd', 'e')], [1, elementOf('__proto__', 'constructor', 'prototype', 'toString')]);
const patchVal: Gen<unknown> = frequency<unknown>([2, constant(null)], [1, constant(undefined)], [4, oneOf<unknown>(nastyString(5), int(0, 9), bool, map(int(0, 9), (n) => ({ n })))]);
const storedRow: Gen<Record<string, unknown>> = map(array(tuple(elementOf('a', 'b', 'c', 'd', 'x'), oneOf<unknown>(nastyString(5), int(0, 9))), { max: 5 }), obj);

test('applyRowPatch matches the model: null clears, a value replaces, the rest stays, and no forbidden key goes through', async () => {
  await check('row patch', record({
    existing: storedRow,
    patch: frequency<unknown>([8, map(array(tuple(patchKey, patchVal), { max: 6 }), obj)], [1, elementOf<unknown>(null, [], 'x', 3, [['a', 1]])]),
    fields: oneOf<ArtifactFieldSpec[] | undefined>(constant(undefined), constant(FIELDS)),
  }), ({ existing, patch, fields }) => {
    const r = applyRowPatch(existing, patch, fields);
    const plain = !!patch && typeof patch === 'object' && !Array.isArray(patch);
    const keys = plain ? Object.keys(patch) : [];
    if (!plain || keys.some((k) => FORBIDDEN.has(k))) {
      assert.equal(r.ok, false);
      return;
    }
    assert.ok(r.ok);
    const data = r.data;
    assert.equal(Object.getPrototypeOf(data), Object.prototype);
    assert.ok(!Object.prototype.hasOwnProperty.call(data, '__proto__'));
    const p = patch as Record<string, unknown>;
    const known = fields ? new Set(fields.map((f) => f.name)) : undefined;
    const want: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(existing)) if (!known || known.has(k)) want[k] = v;
    for (const [k, v] of Object.entries(p)) {
      if (v === null || v === undefined) delete want[k];
      else want[k] = v;
    }
    assert.deepEqual(data, want);
    for (const [k, v] of Object.entries(p)) if (v === null) assert.ok(!Object.prototype.hasOwnProperty.call(data, k), k);
  }, { runs: 400 });
});

test('applyRowPatch never throws, whatever the stored row and patch', async () => {
  await check('row patch total', tuple(jsonish(3, anyKey), jsonish(3, anyKey)), ([existing, patch]) => {
    applyRowPatch(existing, patch, FIELDS);
    applyRowPatch(existing, patch);
  }, { runs: 300 });
});

// ---- who may do what ----

// The guide's table: you always can; anyone else only on a page shared with
// the link, and then owner: nothing, public-read: list, public-write: add,
// public-read-write: everything.
const ALLOWED: Record<ArtifactTableAccess, readonly string[]> = {
  owner: [],
  'public-read': ['list'],
  'public-write': ['add'],
  'public-read-write': ['list', 'add', 'update', 'remove'],
};

test('canPerformTableOp follows the guide: the owner always, others only on a public page and as the table allows', () => {
  for (const visibility of ['private', 'public'] as const)
    for (const access of ARTIFACT_TABLE_ACCESS)
      for (const isOwner of [false, true])
        for (const op of ['list', 'add', 'update', 'remove'] as const) {
          const want = isOwner || (visibility === 'public' && ALLOWED[access].includes(op));
          assert.equal(canPerformTableOp({ visibility, access, isOwner, op }), want, JSON.stringify({ visibility, access, isOwner, op }));
        }
});
