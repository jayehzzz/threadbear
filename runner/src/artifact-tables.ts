// Shared schema, declaration parser, row validator, and access policy for
// hosted artifact server-side tables (API 121). Pure TypeScript with no Convex
// runtime imports so Convex functions, the component, the runner, and unit
// tests share one exact implementation.

export const MAX_TABLES_PER_ARTIFACT = 16;
export const MAX_FIELDS_PER_TABLE = 32;
export const MAX_ROWS_CAP = 1000;
export const DEFAULT_MAX_ROWS = 500;
export const MAX_LIST_LIMIT = 200;
export const DEFAULT_LIST_LIMIT = 100;
// A row is at most 8 KiB as JSON and 16 KiB as Convex stores it (a number
// takes 9 bytes there, not 2), so a full list (200) stays far under Convex's
// 8 MiB return limit and a purge batch under a mutation's 16 MiB of reads.
export const MAX_ROW_JSON_BYTES = 8 * 1024;
export const MAX_ROW_STORED_BYTES = 16 * 1024;
export const MAX_KEYS_PER_OBJECT = 256;
const ROW_KEY_RE = /^[\x20-\x7E]{1,128}$/;
export const MAX_DECL_BYTES = 64 * 1024;
export const MAX_JSON_DEPTH = 8;

export const TABLE_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/;
export const FIELD_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_-]{0,47}$/;
export const ROW_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

export const ARTIFACT_TABLE_ACCESS = ['owner', 'public-read', 'public-write', 'public-read-write'] as const;
export type ArtifactTableAccess = (typeof ARTIFACT_TABLE_ACCESS)[number];

export const ARTIFACT_FIELD_TYPES = ['string', 'number', 'boolean', 'any'] as const;
export type ArtifactFieldType = (typeof ARTIFACT_FIELD_TYPES)[number];

export type ArtifactFieldSpec = {
  name: string;
  type: ArtifactFieldType;
  required?: boolean;
};

export type ArtifactTableSpec = {
  name: string;
  access: ArtifactTableAccess;
  maxRows: number;
  fields?: ArtifactFieldSpec[];
};

export type ArtifactDataOp = 'tables' | 'list' | 'add' | 'update' | 'remove';

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const TABLE_CONFIG_KEYS = new Set(['access', 'maxRows', 'fields']);
const FIELD_CONFIG_KEYS = new Set(['type', 'required']);
const ACCESS_SET = new Set<string>(ARTIFACT_TABLE_ACCESS);
const FIELD_TYPE_SET = new Set<string>(ARTIFACT_FIELD_TYPES);

const encoder = new TextEncoder();

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

export function validateTableSpecs(
  specs: readonly ArtifactTableSpec[],
): { ok: true; tables: ArtifactTableSpec[] } | { ok: false; error: string } {
  if (specs.length > MAX_TABLES_PER_ARTIFACT) {
    return { ok: false, error: `Declare at most ${MAX_TABLES_PER_ARTIFACT} tables per artifact.` };
  }
  const seenTables = new Set<string>();
  const normalized: ArtifactTableSpec[] = [];
  for (const spec of specs) {
    if (typeof spec.name !== 'string' || !TABLE_NAME_RE.test(spec.name) || FORBIDDEN_KEYS.has(spec.name)) {
      return { ok: false, error: `Invalid table name "${String(spec.name)}". Use 1-48 letters, digits, _ or -.` };
    }
    if (seenTables.has(spec.name)) {
      return { ok: false, error: `Duplicate table "${spec.name}".` };
    }
    seenTables.add(spec.name);
    if (!ACCESS_SET.has(spec.access)) {
      return { ok: false, error: `Table "${spec.name}" has invalid access "${String(spec.access)}".` };
    }
    if (!Number.isInteger(spec.maxRows) || spec.maxRows < 1 || spec.maxRows > MAX_ROWS_CAP) {
      return { ok: false, error: `Table "${spec.name}" maxRows must be an integer between 1 and ${MAX_ROWS_CAP}.` };
    }
    let normalizedFields: ArtifactFieldSpec[] | undefined;
    if (spec.fields !== undefined) {
      if (spec.fields.length > MAX_FIELDS_PER_TABLE) {
        return { ok: false, error: `Table "${spec.name}" may declare at most ${MAX_FIELDS_PER_TABLE} fields.` };
      }
      const seenFields = new Set<string>();
      normalizedFields = [];
      for (const field of spec.fields) {
        if (typeof field.name !== 'string' || !FIELD_NAME_RE.test(field.name) || FORBIDDEN_KEYS.has(field.name)) {
          return { ok: false, error: `Table "${spec.name}" has invalid field name "${String(field.name)}".` };
        }
        if (seenFields.has(field.name)) {
          return { ok: false, error: `Table "${spec.name}" declares field "${field.name}" more than once.` };
        }
        seenFields.add(field.name);
        if (!FIELD_TYPE_SET.has(field.type)) {
          return { ok: false, error: `Table "${spec.name}" field "${field.name}" has invalid type "${String(field.type)}".` };
        }
        normalizedFields.push({
          name: field.name,
          type: field.type,
          ...(field.required ? { required: true } : {}),
        });
      }
      normalizedFields.sort((a, b) => a.name.localeCompare(b.name));
    }
    normalized.push({
      name: spec.name,
      access: spec.access,
      maxRows: spec.maxRows,
      ...(normalizedFields !== undefined ? { fields: normalizedFields } : {}),
    });
  }
  normalized.sort((a, b) => a.name.localeCompare(b.name));
  return { ok: true, tables: normalized };
}

// Elements whose contents a browser reads as text, so a `<script` inside one
// (or inside a comment) is no tag at all.
const RAW_TEXT = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript']);
// A tag name runs to whitespace, / or > (so <style.css> is no <style>).
const TAG_NAME_RE = /[a-zA-Z][^\t\n\f\r />]*/y;
const FOREIGN = new Set(['svg', 'math']);

// ASCII-only lowercasing: String#toLowerCase can change a string's length
// ("İ" becomes two code units), which would shift every index after it.
const asciiLower = (value: string) => value.replace(/[A-Z]/g, (c) => c.toLowerCase());
const isSpace = (ch: string | undefined) => ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';

// A start tag's attributes and where it ends, read as the HTML tokenizer
// does: a quote only opens a value straight after `=`.
function readTag(html: string, from: number): { attrs: Map<string, string>; end: number } {
  const attrs = new Map<string, string>();
  let i = from;
  const n = html.length;
  while (i < n) {
    while (i < n && (isSpace(html[i]) || html[i] === '/')) i++;
    if (i >= n || html[i] === '>') break;
    const nameStart = i;
    while (i < n && !isSpace(html[i]) && html[i] !== '/' && html[i] !== '>' && html[i] !== '=') i++;
    const name = asciiLower(html.slice(nameStart, i));
    while (i < n && isSpace(html[i])) i++;
    let value = '';
    if (html[i] === '=') {
      i++;
      while (i < n && isSpace(html[i])) i++;
      const quote = html[i];
      if (quote === '"' || quote === "'") {
        const close = html.indexOf(quote, i + 1);
        value = html.slice(i + 1, close === -1 ? n : close);
        i = close === -1 ? n : close + 1;
      } else {
        const valueStart = i;
        while (i < n && !isSpace(html[i]) && html[i] !== '>') i++;
        value = html.slice(valueStart, i);
      }
    }
    if (name && !attrs.has(name)) attrs.set(name, value);
  }
  return { attrs, end: i };
}

// Numeric character references decoded and named ones dropped: enough to
// tell whether an id with references in it is trying to say threadbear-tables.
function roughlyDecoded(value: string): string {
  const char = (code: number) => (code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '');
  return value
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex: string) => char(parseInt(hex.replace(/^0+/, '').slice(0, 7) || '0', 16)))
    .replace(/&#([0-9]+);?/g, (_, dec: string) => char(Number(dec.replace(/^0+/, '').slice(0, 8) || '0')))
    .replace(/&[a-z0-9]+;?/gi, '');
}

// Where a comment that starts at `lt` ends, as the HTML tokenizer has it, or
// null when no comment starts there: `<!-->` and `<!--->` are empty comments,
// a comment also ends at `--!>` (or the end of the file), and `<!x`, `<?x`
// and `</` not followed by a letter are bogus comments up to the next `>`.
export function commentEnd(html: string, lt: number): number | null {
  if (html.startsWith('<!--', lt)) {
    if (html.startsWith('>', lt + 4)) return lt + 5;
    if (html.startsWith('->', lt + 4)) return lt + 6;
    let dash = html.indexOf('--', lt + 4);
    while (dash !== -1 && !html.startsWith('-->', dash) && !html.startsWith('--!>', dash)) dash = html.indexOf('--', dash + 1);
    if (dash === -1) return html.length;
    return dash + (html[dash + 2] === '!' ? 4 : 3);
  }
  const next = html[lt + 1];
  const bogus = next === '!' || next === '?' || (next === '/' && !/[a-zA-Z]/.test(html[lt + 2] ?? ''));
  if (!bogus) return null;
  const close = html.indexOf('>', lt + 2);
  return close === -1 ? html.length : close + 1;
}

// Where `</name` closes a raw-text element, or -1.
function findClose(html: string, name: string, from: number): number {
  let at = from;
  for (;;) {
    at = html.indexOf('</', at);
    if (at === -1) return -1;
    const after = html[at + 2 + name.length];
    if (asciiLower(html.slice(at + 2, at + 2 + name.length)) === name && (after === undefined || isSpace(after) || after === '/' || after === '>')) return at;
    at += 2;
  }
}

// How many times a page says threadbear-tables, character references
// roughly decoded. The scanner reads HTML closely but isn't a browser's
// tokenizer, so a page can hide one declaration inside another element's
// text (cross-lab review, rounds 3 and 4).
const MENTION = /threadbear[\s\S]{0,16}?tables/gi;
function mentions(html: string): number {
  const raw = html.match(MENTION)?.length ?? 0;
  return html.includes('&') ? Math.max(raw, roughlyDecoded(html).match(MENTION)?.length ?? 0) : raw;
}

export const UNREAD_DECLARATION =
  'Threadbear could not be sure which tables this page declares, so its stored tables were kept. Use one plain <script id="threadbear-tables" type="application/json"> with no other mention of threadbear-tables in the page, or remove every mention to drop them all.';

// Whether stored tables may be dropped on this page's word: it says
// threadbear-tables nowhere, or only once, in the declaration that was read.
export function mayDropTables(html: string): boolean {
  const count = mentions(html);
  if (count === 0) return true;
  const found = findDeclaration(html);
  return count === 1 && found.ok && found.body !== null;
}

export function parseArtifactTables(
  html: string,
): { ok: true; tables: ArtifactTableSpec[] } | { ok: false; error: string } {
  const found = findDeclaration(html);
  if (!found.ok) return found;
  return parseDeclarationBody(found.body);
}

function findDeclaration(html: string): { ok: true; body: string | null } | { ok: false; error: string } {
  let foundBody: string | null = null;
  // Inside <svg> or <math> nothing is raw text (<title/> closes itself
  // there), and a script is SVG's, not a declaration.
  let foreign = 0;
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt === -1) break;
    const comment = commentEnd(html, lt);
    if (comment !== null) {
      i = comment;
      continue;
    }
    if (html[lt + 1] === '/') {
      // An end tag; its attributes, if any, mean nothing.
      TAG_NAME_RE.lastIndex = lt + 2;
      const closing = TAG_NAME_RE.exec(html);
      if (closing && FOREIGN.has(asciiLower(closing[0])) && foreign > 0) foreign--;
      i = readTag(html, lt + 2 + (closing?.[0].length ?? 0)).end + 1;
      continue;
    }
    TAG_NAME_RE.lastIndex = lt + 1;
    const nameMatch = TAG_NAME_RE.exec(html);
    if (!nameMatch) {
      i = lt + 1;
      continue;
    }
    const name = asciiLower(nameMatch[0]);
    const { attrs, end } = readTag(html, lt + 1 + nameMatch[0].length);
    if (end >= html.length) break;
    if (FOREIGN.has(name) && html[end - 1] !== '/') foreign++;
    if (foreign > 0 || !RAW_TEXT.has(name)) {
      i = end + 1;
      continue;
    }
    const close = findClose(html, name, end + 1);
    const body = html.slice(end + 1, close === -1 ? html.length : close);
    if (name === 'script') {
      const rawId = attrs.get('id') ?? '';
      // Browsers decode character references in attributes; this parser
      // doesn't, so a disguised id is refused rather than missed (missing it
      // would publish the page with no tables and delete their rows).
      if (rawId.includes('&') && /threadbear/i.test(roughlyDecoded(rawId))) {
        return { ok: false, error: 'Write the declaration\'s id plainly, as id="threadbear-tables".' };
      }
      if (asciiLower(rawId.trim()) === 'threadbear-tables') {
        if (asciiLower((attrs.get('type') ?? '').trim()) !== 'application/json') {
          return { ok: false, error: 'threadbear-tables script must have type="application/json".' };
        }
        if (close === -1) return { ok: false, error: 'Unclosed threadbear-tables script tag.' };
        if (foundBody !== null) return { ok: false, error: 'Declare threadbear-tables at most once.' };
        foundBody = body;
      }
    }
    if (close === -1) break;
    // The whole closing tag, quoted attribute values and all.
    i = readTag(html, close + 2 + name.length).end + 1;
  }

  return { ok: true, body: foundBody };
}

function parseDeclarationBody(foundBody: string | null): { ok: true; tables: ArtifactTableSpec[] } | { ok: false; error: string } {
  if (foundBody === null) return { ok: true, tables: [] };
  if (encoder.encode(foundBody).byteLength > MAX_DECL_BYTES) {
    return { ok: false, error: 'threadbear-tables declaration exceeds 64 KiB.' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(foundBody);
  } catch {
    return { ok: false, error: 'threadbear-tables must contain valid JSON.' };
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, error: 'threadbear-tables must be a JSON object mapping table names to configs.' };
  }

  const specs: ArtifactTableSpec[] = [];
  for (const [name, rawConfig] of Object.entries(parsed)) {
    if (!isPlainObject(rawConfig)) {
      return { ok: false, error: `Table "${name}" config must be an object.` };
    }
    for (const key of Object.keys(rawConfig)) {
      if (!TABLE_CONFIG_KEYS.has(key)) {
        return { ok: false, error: `Table "${name}" has unknown option "${key}".` };
      }
    }
    const access = (rawConfig.access ?? 'owner') as ArtifactTableAccess;
    const maxRows = (rawConfig.maxRows ?? DEFAULT_MAX_ROWS) as number;
    let fields: ArtifactFieldSpec[] | undefined;
    if (rawConfig.fields !== undefined) {
      if (!isPlainObject(rawConfig.fields)) {
        return { ok: false, error: `Table "${name}" fields must be an object.` };
      }
      fields = [];
      for (const [fieldName, rawField] of Object.entries(rawConfig.fields)) {
        if (typeof rawField === 'string') {
          fields.push({ name: fieldName, type: rawField as ArtifactFieldType });
        } else if (isPlainObject(rawField)) {
          for (const key of Object.keys(rawField)) {
            if (!FIELD_CONFIG_KEYS.has(key)) {
              return { ok: false, error: `Table "${name}" field "${fieldName}" has unknown option "${key}".` };
            }
          }
          if (rawField.required !== undefined && typeof rawField.required !== 'boolean') {
            return { ok: false, error: `Table "${name}" field "${fieldName}" required must be a boolean.` };
          }
          fields.push({
            name: fieldName,
            type: rawField.type as ArtifactFieldType,
            ...(rawField.required ? { required: true } : {}),
          });
        } else {
          return { ok: false, error: `Table "${name}" field "${fieldName}" must be a type string or object.` };
        }
      }
    }
    specs.push({ name, access, maxRows, ...(fields !== undefined ? { fields } : {}) });
  }

  return validateTableSpecs(specs);
}

// Roughly what Convex counts for a value, on the high side.
function storedSize(value: unknown): number {
  if (typeof value === 'number') return 9;
  if (typeof value === 'string') return encoder.encode(value).byteLength + 2;
  if (Array.isArray(value)) return value.reduce((sum: number, item) => sum + storedSize(item) + 1, 2);
  if (value && typeof value === 'object') {
    return Object.entries(value).reduce((sum: number, [key, item]) => sum + key.length + 2 + storedSize(item), 2);
  }
  return 1;
}

function sanitizeJsonValue(value: unknown, depth: number): { ok: true; value: unknown } | { ok: false; error: string } {
  if (depth > MAX_JSON_DEPTH) {
    return { ok: false, error: `Row data is nested deeper than ${MAX_JSON_DEPTH} levels.` };
  }
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return { ok: true, value };
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return { ok: false, error: 'Row data cannot contain NaN or Infinity.' };
    return { ok: true, value };
  }
  if (Array.isArray(value)) {
    if (value.length > MAX_ROW_JSON_BYTES) return { ok: false, error: 'Row data array is too long.' };
    const out: unknown[] = [];
    for (const item of value) {
      const checked = sanitizeJsonValue(item, depth + 1);
      if (!checked.ok) return checked;
      out.push(checked.value);
    }
    return { ok: true, value: out };
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(key) || !ROW_KEY_RE.test(key) || key.startsWith('$')) {
        return { ok: false, error: `Row data cannot use key "${key.slice(0, 40)}": use up to 128 plain ASCII characters, not starting with $.` };
      }
      if (Object.keys(out).length >= MAX_KEYS_PER_OBJECT) {
        return { ok: false, error: `Row data objects can have at most ${MAX_KEYS_PER_OBJECT} keys.` };
      }
      if (item === undefined) continue;
      const checked = sanitizeJsonValue(item, depth + 1);
      if (!checked.ok) return checked;
      out[key] = checked.value;
    }
    return { ok: true, value: out };
  }
  return { ok: false, error: 'Row data must be plain JSON values.' };
}

export function validateRowData(
  value: unknown,
  fields?: readonly ArtifactFieldSpec[],
): { ok: true; data: Record<string, unknown> } | { ok: false; error: string } {
  if (!isPlainObject(value)) {
    return { ok: false, error: 'Row data must be a JSON object.' };
  }
  const sanitized = sanitizeJsonValue(value, 0);
  if (!sanitized.ok) return sanitized;
  const obj = sanitized.value as Record<string, unknown>;

  if (fields) {
    const byName = new Map(fields.map((f) => [f.name, f]));
    for (const key of Object.keys(obj)) {
      if (!byName.has(key)) {
        return { ok: false, error: `Unknown field "${key}".` };
      }
    }
    for (const field of fields) {
      const hasVal = Object.prototype.hasOwnProperty.call(obj, field.name);
      const val = obj[field.name];
      if (!hasVal || val === undefined) {
        if (field.required) return { ok: false, error: `Field "${field.name}" is required.` };
        continue;
      }
      if (field.type === 'any') {
        if (field.required && val === null) return { ok: false, error: `Field "${field.name}" is required.` };
        continue;
      }
      if (typeof val !== field.type) {
        return { ok: false, error: `Field "${field.name}" must be a ${field.type}.` };
      }
    }
  }

  const bytes = encoder.encode(JSON.stringify(obj)).byteLength;
  if (bytes > MAX_ROW_JSON_BYTES || storedSize(obj) > MAX_ROW_STORED_BYTES) {
    return { ok: false, error: `Row data exceeds ${MAX_ROW_JSON_BYTES / 1024} KiB.` };
  }
  return { ok: true, data: obj };
}

// An update: each key in `patch` replaces the stored one, and null removes
// it (JSON has no undefined). When the table fixes its fields, ones it no
// longer declares are dropped, so a row written before a field was taken out
// can still be updated.
export function applyRowPatch(
  existing: unknown,
  patch: unknown,
  fields?: readonly ArtifactFieldSpec[],
): { ok: true; data: Record<string, unknown> } | { ok: false; error: string } {
  if (!isPlainObject(patch)) return { ok: false, error: 'Patch must be a JSON object.' };
  const base: Record<string, unknown> = isPlainObject(existing) ? { ...existing } : {};
  if (fields) {
    const known = new Set(fields.map((f) => f.name));
    for (const key of Object.keys(base)) if (!known.has(key)) delete base[key];
  }
  for (const [key, val] of Object.entries(patch)) {
    if (FORBIDDEN_KEYS.has(key)) return { ok: false, error: `Row data cannot use key "${key}".` };
    if (val === null || val === undefined) delete base[key];
    else base[key] = val;
  }
  return { ok: true, data: base };
}

export function canPerformTableOp(opts: {
  visibility: 'private' | 'public';
  access: ArtifactTableAccess;
  isOwner: boolean;
  op: Exclude<ArtifactDataOp, 'tables'>;
}): boolean {
  if (opts.isOwner) return true;
  if (opts.visibility !== 'public') return false;
  if (opts.access === 'owner') return false;
  if (opts.access === 'public-read') return opts.op === 'list';
  if (opts.access === 'public-write') return opts.op === 'add';
  return true;
}
