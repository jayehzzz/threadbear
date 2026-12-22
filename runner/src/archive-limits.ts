// The archive's text limit in Convex (docs/archive-search-plan.md, stage 3;
// convex/archive.ts setLimits, API 152): the owner sets it with
// `tb archive limits`, and the upload (archive-upload.ts) keeps under it.
// Apart from archive-upload.ts so the tb command needs nothing more.

// Past this share of the limit, threads from before (the backfill) send
// only text Convex held before; live threads go on up to the limit.
// Measured on text bytes.
export const BACKFILL_SHARE = 0.65;

// A piece compressed bigger than this goes up as a note, and isn't in a
// segment (archive-index.ts pieceFate, for chunk and the build alike).
export const MAX_BLOCK = 9 * 1024 * 1024;
// What one event may put in Convex, compressed: past it the rest of it is
// a note, and in no segment either. With a stretch closing past
// archive-upload.ts's MAX_FILE bytes, a stretch is at most about three
// files, far under MAX_PARTS (archive-format.ts), which the backend takes.
export const MAX_EVENT = 16 * 1024 * 1024;

// The archive's limits as convex/archive.ts textLimits and setLimits answer, in bytes.
export type ArchiveLimits = { text: number; isDefault: boolean; textTotal: number; min: number; max: number };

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
  const pct = Math.round((l.textTotal / l.text) * 100);
  return [
    `archive text limit: ${size(l.text)}${l.isDefault ? ' (the default)' : ''}`,
    `in use: ${size(l.textTotal)} (${pct}%); the backfill stops at ${Math.round(BACKFILL_SHARE * 100)}% (${size(BACKFILL_SHARE * l.text)}), new text pauses at the limit, text sent again goes on up to 64 MiB past it, drops never wait`,
    `set it with tb archive limits <size> (from ${size(l.min)} to ${size(l.max)}, e.g. 10G), or tb archive limits default`,
  ].join('\n');
}
