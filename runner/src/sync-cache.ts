// What the mirror already has, kept on disk between runner starts.
//
// Each start used to write every thread row and sidebar row again, and read
// them all back to prune and to find message heads: about 9 MB of Convex
// database I/O for Mike's 710 threads, and following main means 12 to 15
// starts a day, so over half of everything the deployment used
// (docs/convex-backend.md, "Usage and the free plan"). With this a start
// compares against what it sent last time and writes only what changed.
//
// Hashes, not the rows: nothing here is a thread's words. It's safe to lose:
// no file, or an old one, is a full write as before. A row written but not
// noted yet is at worst written twice. MAX_AGE_MS is the backstop for the
// mirror having drifted some way nobody thought of, as a full write puts
// anything right; a deployment that's been wiped says so sooner (heartbeat's
// firstSeen).
import crypto from 'node:crypto';
import fs from 'node:fs';

export const SYNC_CACHE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

// Recursive shape of fields hashed into a cached row digest so a newer release
// adding a field (top-level or nested) can project an archived row back to the
// schema it was last sent under and skip rewriting unchanged den rows.
//   1                 scalar or opaque value (kept as-is)
//   { [k]: Shape }    object: include only listed keys (recursively projected)
//   [Shape]           array: project each element by Shape[0]
export type FieldShape = 1 | readonly [FieldShape] | { readonly [key: string]: FieldShape };

// Compile-time recursive check that a FieldShape declares every top-level and
// nested key of T (including keys across union object members like PendingApproval).
type UnionKeys<U> = U extends unknown ? keyof U : never;
type ValueOf<U, K extends PropertyKey> = U extends unknown ? (K extends keyof U ? U[K] : never) : never;
type MergeUnion<U> = { [K in UnionKeys<U>]-?: ValueOf<U, K> };
export type DeepShape<T> = [NonNullable<T>] extends [never]
  ? 1
  : [NonNullable<T>] extends [readonly (infer U)[]]
    ? NonNullable<U> extends Record<string, unknown>
      ? readonly [DeepShape<U>]
      : 1
    : [NonNullable<T>] extends [Record<string, unknown>]
      ? { readonly [K in keyof MergeUnion<NonNullable<T>>]-?: DeepShape<MergeUnion<NonNullable<T>>[K]> }
      : 1;

export type SyncCacheFile = {
  v: 1;
  url: string;
  runnerId: string;
  apiVersion?: number;
  at: number; // when the last full write finished
  threads: Record<string, string>;
  threadSchemas?: Record<string, FieldShape>;
  heads: Record<string, number>;
  // Thread removals not confirmed yet: nothing else would retry them.
  removed?: string[];
  projects?: Record<string, [string, string, string?]>;
  accounts?: Record<string, string>;
  index?: { at: number; rows: Record<string, string>; schemas?: Record<string, FieldShape>; removed?: string[]; archived?: boolean };
  // Full sync: where each thread's tool output had got to (sync.ts catchUpBodies).
  bodies?: Record<string, number>;
};

export function digest(s: string): string {
  return crypto.createHash('sha1').update(s).digest('base64').slice(0, 16);
}

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? 'null' : stableStringify(v))).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of Object.keys(obj).sort()) {
    const v = obj[key];
    if (v === undefined) continue;
    parts.push(`${JSON.stringify(key)}:${stableStringify(v)}`);
  }
  return `{${parts.join(',')}}`;
}

export function projectByShape(value: unknown, shape: FieldShape): unknown {
  if (value === undefined || value === null || shape === 1) return value;
  if (Array.isArray(shape)) {
    if (!Array.isArray(value)) return value;
    return value.map((item) => projectByShape(item, shape[0]));
  }
  if (typeof value !== 'object' || Array.isArray(value)) return value;
  const map = shape as { readonly [key: string]: FieldShape };
  const src = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(map).sort()) {
    if (src[key] !== undefined) out[key] = projectByShape(src[key], map[key]!);
  }
  return out;
}

export function schemaId(shape: FieldShape): string {
  return digest(stableStringify(shape)).slice(0, 8);
}

export type ParsedDigest = { kind: 'legacy'; hash: string } | { kind: 'active' | 'archived'; sid: string; hash: string };

export function parseDigest(entry: string | undefined): ParsedDigest | undefined {
  if (!entry) return undefined;
  if (!entry.includes(':')) return { kind: 'legacy', hash: entry };
  const parts = entry.split(':');
  if (parts.length !== 3 || !parts[1] || !parts[2]) return undefined;
  if (parts[0] === 'a') return { kind: 'archived', sid: parts[1], hash: parts[2] };
  if (parts[0] === 's') return { kind: 'active', sid: parts[1], hash: parts[2] };
  return undefined;
}

export function formatDigest(archived: boolean, sid: string, hash: string): string {
  return `${archived ? 'a' : 's'}:${sid}:${hash}`;
}

export function keepUsedSchemas(sent: Iterable<string>, schemas: ReadonlyMap<string, FieldShape>): Record<string, FieldShape> | undefined {
  const out: Record<string, FieldShape> = {};
  for (const entry of sent) {
    const p = parseDigest(entry);
    if (!p || p.kind === 'legacy' || out[p.sid]) continue;
    const shape = schemas.get(p.sid);
    if (shape) out[p.sid] = shape;
  }
  return Object.keys(out).length ? out : undefined;
}

export function loadSyncCache(file: string, want: { url: string; runnerId: string; now: number }): SyncCacheFile | undefined {
  try {
    const c = JSON.parse(fs.readFileSync(file, 'utf8')) as SyncCacheFile;
    if (c.v !== 1 || c.url !== want.url || c.runnerId !== want.runnerId) return undefined;
    if (typeof c.at !== 'number' || !(want.now - c.at < SYNC_CACHE_MAX_AGE_MS) || c.at > want.now) return undefined;
    if (!c.threads || !c.heads) return undefined;
    return c;
  } catch {
    return undefined;
  }
}

export function dropSyncCache(file: string): void {
  fs.rmSync(file, { force: true });
}

// Through a temp file, so a crash mid-write can't leave half a file.
export function saveSyncCache(file: string, c: SyncCacheFile): void {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(c));
  fs.renameSync(tmp, file);
}
