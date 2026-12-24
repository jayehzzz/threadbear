// The archive's text limit in Convex (docs/archive-search-plan.md, stage 3;
// convex/archive.ts setLimits, API 152): the owner sets it with
// `tb archive limits`, and the upload (archive-upload.ts) keeps under it.
// Apart from archive-upload.ts so the tb command needs nothing more.

// What stops at which share of the limit. The search index comes to about as
// much as the text it's of, and text with no index can't be found from
// another computer, so the two get about half each and the end is kept for
// what's newest. Nothing past its share is taken out again.
// Text from before (the backfill), by the text alone: past it, only text
// Convex held before. Live threads go on up to the limit.
export const BACKFILL_SHARE = 0.45;
// New index segments, by text and index together: those of periods before
// this week (archive-schedule.ts roomLeft), and of today and the week, which
// Convex holds the index to (convex/archiveFiles.ts indexRoom).
export const OLDER_SHARE = 0.85;
export const INDEX_SHARE = 0.92;
export type Free = { recent: number; older: number };
/** The bytes of new index segments there's room for, by the archive's usage (one that doesn't say its limit: any). */
export function indexFree(u: { total?: number; limit?: number; leaving?: number } | undefined): Free {
  if (u?.total === undefined || u.limit === undefined) return { recent: Infinity, older: Infinity };
  // What's on its way out of Convex already (retired, or staged by a put given up) counts for nothing.
  const total = u.total - (u.leaving ?? 0);
  return { recent: INDEX_SHARE * u.limit - total, older: OLDER_SHARE * u.limit - total };
}

// A piece compressed bigger than this goes up as a note, and isn't in a
// segment (archive-index.ts pieceFate, for chunk and the build alike).
export const MAX_BLOCK = 9 * 1024 * 1024;
// What one event may put in Convex, compressed: past it the rest of it is
// a note, and in no segment either. With a stretch closing past
// archive-upload.ts's MAX_FILE bytes, a stretch is at most about three
// files, far under MAX_PARTS (archive-format.ts), which the backend takes.
export const MAX_EVENT = 16 * 1024 * 1024;

// The archive's limits as convex/archive.ts textLimits and setLimits answer, in
// bytes. `indexTotal`: the search index's; a backend from before S8 doesn't say.
export type ArchiveLimits = { text: number; isDefault: boolean; textTotal: number; indexTotal?: number; min: number; max: number };

/** A size the owner writes: bytes, or with K, M, G or T (powers of 1024, an optional B or iB). Undefined if it isn't one. */
export function parseSize(text: string): number | undefined {
  // A unit is K, M, G or T with an optional B or iB, or B alone: never iB alone.
  const m = /^\s*(\d+(?:\.\d+)?)\s*(?:([kmgt])(?:i?b)?|b)?\s*$/i.exec(text);
  if (!m) return undefined;
  const n = Number(m[1]) * 1024 ** ' kmgt'.indexOf((m[2] || ' ').toLowerCase());
  return Number.isFinite(n) ? Math.round(n) : undefined;
}

/** `tb archive limits`'s answer. */
export function formatArchiveLimits(l: ArchiveLimits): string {
  const size = (n: number) => (n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(n % 1024 ** 3 ? 2 : 0)} GiB` : `${(n / 1024 ** 2).toFixed(n % 1024 ** 2 ? 1 : 0)} MiB`);
  const total = l.textTotal + (l.indexTotal ?? 0);
  const pct = (n: number) => `${Math.round((n / l.text) * 100)}%`;
  return [
    `archive storage limit: ${size(l.text)}${l.isDefault ? ' (the default)' : ''}`,
    l.indexTotal === undefined ? `text in use: ${size(l.textTotal)} (${pct(l.textTotal)})` : `in use: ${size(total)} (${pct(total)}): ${size(l.textTotal)} of text, ${size(l.indexTotal)} of search index`,
    `the backfill stops with text at ${Math.round(BACKFILL_SHARE * 100)}% (${size(BACKFILL_SHARE * l.text)}). With the search index counted too: new index stops at ${Math.round(INDEX_SHARE * 100)}% (${Math.round(OLDER_SHARE * 100)}% for weeks before this one), new text pauses at the limit, text sent again goes on up to 64 MiB past it, drops never wait`,
    `set it with tb archive limits <size> (from ${size(l.min)} to ${size(l.max)}, e.g. 10G), or tb archive limits default`,
  ].join('\n');
}
