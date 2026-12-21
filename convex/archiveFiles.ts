// The archive's text files' place in the file lifecycle (archive.ts has the
// functions runners call; docs/archive-search-plan.md stage 2): what
// sync.ts (a thread cleared, pruneFiles, a key revoked, a runner purged)
// and moves.ts (a thread moved) do with them, kept here so neither imports
// archive.ts, which imports sync.ts.
//
// Every archive byte is counted in archiveUsage from the moment it's stored
// until the file is deleted, for every key, the owner's too, at its real
// size but never less than MIN_TEXT_CHARGE a file (so rows can't pile up
// without bytes counted); never in runnerStorage, the pictures' allowance.
import type { Doc } from './_generated/dataModel';
import type { MutationCtx, QueryCtx } from './_generated/server';

const MIB = 1024 * 1024;
// What the archive's text may take in the whole deployment, `L`, unless the
// owner sets another (archive:setLimits, `tb archive limits`). Past it new
// text waits (the runner pauses it) until stage 6 makes room; text Convex
// held before, sent again, goes on up to RESEND_BYTES past it, and drops
// never wait. Under Free's 1 GB (1,000,000,000 bytes) of file storage for
// everything: L + RESEND_BYTES + pictures for the owner's runner and one
// more (sync.ts STORED_BYTES_PER_RUNNER, 150 MiB each) + a move's room
// (sync.ts MOVE_ROOM_BYTES, 120 MiB) = 450 + 64 + 300 + 120 = 934 MiB,
// 979,369,984 bytes, leaving about 20 MB for the rest.
export const DEFAULT_TEXT_LIMIT = 450 * MIB;
// What the owner may set it to: not so little that a few threads fill it,
// and not past what a deployment sensibly holds (Convex bills by the GB).
export const MIN_TEXT_LIMIT = 64 * MIB;
export const MAX_TEXT_LIMIT = 1024 * 1024 * MIB;
// How far past the limit (and the files cap, and a runner key's
// allowance) text sent again may go, so a redo (a secret learned, a tool
// withheld, a rewind, newer rules) isn't held back by the limit: it
// replaces what it dropped, so this is only the overlap of a drop and its
// re-send, and repeated re-sends can't climb past it. One margin for the
// whole deployment, not each runner's: past it re-sends wait too.
export const RESEND_BYTES = 64 * MIB;
// What text and the index together may take (stage 3, piece B's index
// tickets): 1.1 L, so the index has room past a full archive of text.
export const indexCeiling = (limit: number) => Math.floor(1.1 * limit);
export const RESEND_FILES = 2_000;
// What a runner key may store, once the owner allows it at all.
export const RUNNER_ARCHIVE_BYTES = 300 * 1024 * 1024;
// The least a file counts as: about what its row and its stored file's own
// overhead cost, so tiny files can't pile up uncounted, and under what a
// short turn's file is (a backfill's file is about 250 KB; a live thread
// holds its text until it's worth a file, archive-upload.ts HOLD_MS).
export const MIN_TEXT_CHARGE = 4 * 1024;
// The files themselves, counted on their own: the rows' bound. At the
// least charge the byte caps would allow 179,200 and 76,800 files, so for
// small files these bind first; at the usual size the bytes do.
export const ARCHIVE_CAP_FILES = 50_000;
// (The per-runner-key allowance below stays as it is whatever the limit: a
// second runner's share is the owner's to grant, not a fraction of `L`.)
export const RUNNER_ARCHIVE_FILES = 20_000;
// A ticket's life, and an upload never attached in this long is deleted.
// Ticket rows stay that long too, used or not, so deleting a file never
// gives back a place in the hourly count of upload URLs.
export const TEXT_TICKET_MS = 60 * 60_000;
export const TEXT_ORPHAN_MS = 24 * 60 * 60_000;
// Stretches of a thread the archive doesn't hold, a mark at most (merged past it).
const MAX_HOLES = 100;

/** What a file of `bytes` counts as. */
export const textCharge = (bytes: number) => Math.max(MIN_TEXT_CHARGE, bytes);

export async function archiveUsageRow(ctx: QueryCtx | MutationCtx, runnerId: string) {
  return ctx.db.query('archiveUsage').withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId)).unique();
}

export type ArchiveKind = 'text' | 'index';

/**
 * Adds to (or takes from) a runner's archive bytes and files of one kind
 * (inv 7: the counters are what's stored, per runner and per kind). Every
 * file stored or deleted goes through here: archive.ts finishTextUpload and
 * addText, dropTextFile, discardTextUpload (so pruneTextUploads and
 * expireResend), and moves.ts rehomeText.
 */
export async function countArchive(ctx: MutationCtx, runnerId: string, kind: ArchiveKind, bytes: number, files: number): Promise<void> {
  const row = await archiveUsageRow(ctx, runnerId);
  if (kind === 'index') {
    if (row) await ctx.db.patch('archiveUsage', row._id, { indexBytes: Math.max(0, (row.indexBytes ?? 0) + bytes), indexFiles: Math.max(0, (row.indexFiles ?? 0) + files) });
    else if (bytes > 0 || files > 0) await ctx.db.insert('archiveUsage', { runnerId, bytes: 0, files: 0, indexBytes: Math.max(0, bytes), indexFiles: Math.max(0, files) });
    return;
  }
  if (row) await ctx.db.patch('archiveUsage', row._id, { bytes: Math.max(0, row.bytes + bytes), files: Math.max(0, row.files + files) });
  else if (bytes > 0 || files > 0) await ctx.db.insert('archiveUsage', { runnerId, bytes: Math.max(0, bytes), files: Math.max(0, files) });
}

/** A runner's archive bytes and files, both kinds. */
export const usageBytes = (row: Doc<'archiveUsage'> | null | undefined) => (row?.bytes ?? 0) + (row?.indexBytes ?? 0);
export const usageFiles = (row: Doc<'archiveUsage'> | null | undefined) => (row?.files ?? 0) + (row?.indexFiles ?? 0);

/** The deployment's archive bytes and files, both kinds, and its text bytes alone: a row a runner, a handful. */
export async function archiveTotal(ctx: QueryCtx | MutationCtx): Promise<{ bytes: number; files: number; textBytes: number }> {
  let bytes = 0;
  let files = 0;
  let textBytes = 0;
  for await (const row of ctx.db.query('archiveUsage')) {
    bytes += usageBytes(row);
    files += usageFiles(row);
    textBytes += row.bytes;
  }
  return { bytes, files, textBytes };
}

/**
 * The next value of a deployment-wide counter (`rev` or `num`), from 1.
 * One document each, so two mutations taking one at once conflict and
 * Convex runs one again: no value is ever given twice.
 */
export async function nextCounter(ctx: MutationCtx, name: 'rev' | 'num'): Promise<number> {
  const row = await ctx.db.query('archiveCounters').withIndex('by_name', (q) => q.eq('name', name)).unique();
  const value = (row?.value ?? 0) + 1;
  if (row) await ctx.db.patch('archiveCounters', row._id, { value });
  else await ctx.db.insert('archiveCounters', { name, value });
  return value;
}

/** The thread's number: its own if it has one, or the next, given now and never again. */
export async function numFor(ctx: MutationCtx, threadId: string): Promise<number> {
  const row = await ctx.db.query('archiveNums').withIndex('by_threadId', (q) => q.eq('threadId', threadId)).unique();
  if (row) return row.num;
  const num = await nextCounter(ctx, 'num');
  await ctx.db.insert('archiveNums', { threadId, num });
  return num;
}

/** The thread's number, if it has one (a read never gives one). */
export async function numOf(ctx: QueryCtx | MutationCtx, threadId: string): Promise<number | undefined> {
  return (await ctx.db.query('archiveNums').withIndex('by_threadId', (q) => q.eq('threadId', threadId)).unique())?.num;
}

/** A thread's number goes with the last of its rows (sync.ts clearRows, purgeRunnerRows). */
export async function dropNum(ctx: MutationCtx, threadId: string): Promise<void> {
  const row = await ctx.db.query('archiveNums').withIndex('by_threadId', (q) => q.eq('threadId', threadId)).unique();
  if (row) await ctx.db.delete('archiveNums', row._id);
}

/** The archive's text limit `L` now: the owner's, or the default. */
export async function textLimit(ctx: QueryCtx | MutationCtx): Promise<number> {
  return (await ctx.db.query('archiveSettings').first())?.textLimit ?? DEFAULT_TEXT_LIMIT;
}

/**
 * Whether `runnerId` may store `bytes` more in `files` more files (with 0
 * and 0: whether what it has now is within them, after the fact): within
 * the deployment's limit, and for a runner on a key of its own (`charged`),
 * within its allowance, which is nothing until the owner allows it.
 * `resend`: text Convex held before, sent again (its mark's `high` said
 * so, never the caller's word), which may go RESEND_BYTES and
 * RESEND_FILES past both.
 */
export async function archiveRoom(ctx: QueryCtx | MutationCtx, runnerId: string, bytes: number, charged: boolean, files = 1, resend = false): Promise<boolean> {
  const total = await archiveTotal(ctx);
  const extra = resend ? RESEND_BYTES : 0;
  const extraFiles = resend ? RESEND_FILES : 0;
  if (total.bytes + bytes > (await textLimit(ctx)) + extra || total.files + files > ARCHIVE_CAP_FILES + extraFiles) return false;
  if (!charged) return true;
  const row = await archiveUsageRow(ctx, runnerId);
  return row?.allowed === true && usageBytes(row) + bytes <= RUNNER_ARCHIVE_BYTES + extra && usageFiles(row) + files <= RUNNER_ARCHIVE_FILES + extraFiles;
}

/**
 * Whether a stretch of the mark's thread ending at `toSeq`, from `runnerId`,
 * is text Convex held before, sent again: the mark is that runner's, the
 * stretch is past what it holds now and within what it held (`high`, only
 * ever raised by files stored). Never the caller's word.
 */
export const isResendOf = (mark: Pick<Doc<'archiveMarks'>, 'runnerId' | 'throughSeq' | 'high'>, runnerId: string, toSeq: number) => mark.runnerId === runnerId && toSeq > mark.throughSeq && toSeq <= (mark.high ?? -1);

// An upload's ticket row once its file is gone: kept (for the hourly count) until pruneTextUploads.
async function forgetFile(ctx: MutationCtx, u: Doc<'archiveUploads'>): Promise<void> {
  await ctx.db.patch('archiveUploads', u._id, { storageId: undefined, bytes: undefined, attachedAt: undefined, claim: undefined });
}

/** A text file's row gone (a thread cleared, a drop, a move with no room): its file and its bytes go too. */
export async function dropTextFile(ctx: MutationCtx, row: Doc<'archiveText'>): Promise<void> {
  await ctx.db.delete('archiveText', row._id);
  for (const u of await ctx.db.query('archiveUploads').withIndex('by_storageId', (q) => q.eq('storageId', row.storageId)).take(4)) await forgetFile(ctx, u);
  if (await ctx.db.system.get('_storage', row.storageId)) await ctx.storage.delete(row.storageId);
  await countArchive(ctx, row.runnerId, 'text', -textCharge(row.bytes), -1);
}

/** An upload no row will name (refused, a repeat, or never attached): deleted and given back, its ticket kept. */
export async function discardTextUpload(ctx: MutationCtx, u: Doc<'archiveUploads'>): Promise<void> {
  const { storageId, bytes, attachedAt, runnerId } = u;
  if (!storageId || attachedAt) return;
  await forgetFile(ctx, u);
  if (await ctx.db.system.get('_storage', storageId)) await ctx.storage.delete(storageId);
  await countArchive(ctx, runnerId, u.kind ?? 'text', -textCharge(bytes ?? 0), -1);
}

/**
 * Upload tickets a day old (sync.ts pruneFiles): one whose file was never
 * attached is deleted with it, so a failed addText, a runner that slept
 * through one or a crash mid-upload leaves nothing behind, whichever key
 * uploaded it. An attached one's row only goes (its archiveText row names
 * the file). At most `max`; how many it did.
 */
export async function pruneTextUploads(ctx: MutationCtx, max: number): Promise<number> {
  const cutoff = Date.now() - TEXT_ORPHAN_MS;
  let n = 0;
  for (const u of await ctx.db.query('archiveUploads').withIndex('by_issued', (q) => q.lt('issuedAt', cutoff)).take(max)) {
    await discardTextUpload(ctx, u);
    await ctx.db.delete('archiveUploads', u._id);
    n++;
  }
  return n;
}

// What a reader may take from a mark's holes: every seq the archive doesn't
// hold up to throughSeq is in one (never a silent hole). A hole without
// `mixed` holds nothing stored; one with it (two joined past MAX_HOLES)
// may have some of its seqs stored after all, so a reader looks for files
// there and says what it can't find is missing.
export type Hole = { from: number; to: number; mixed?: boolean };

/** Holes as they are after adding from..to: in order, joined where they touch, at most MAX_HOLES (the closest two joined and said `mixed`, so one is never lost). */
export function withHole(holes: Hole[] | undefined, from: number, to: number): Hole[] {
  const all = [...(holes ?? []), { from, to }].sort((a, b) => a.from - b.from);
  const out: Hole[] = [];
  for (const h of all) {
    const last = out[out.length - 1];
    if (last && h.from <= last.to + 1) {
      last.to = Math.max(last.to, h.to);
      if (h.mixed) last.mixed = true;
    } else out.push({ ...h });
  }
  while (out.length > MAX_HOLES) {
    let best = 0;
    for (let i = 1; i < out.length - 1; i++) if (out[i + 1]!.from - out[i]!.to < out[best + 1]!.from - out[best]!.to) best = i;
    out.splice(best, 2, { from: out[best]!.from, to: out[best + 1]!.to, mixed: true });
  }
  return out;
}

/** Holes up to `through` only (what's past it was dropped and goes up again). */
export function holesThrough(holes: Hole[] | undefined, through: number): Hole[] | undefined {
  const out = (holes ?? []).filter((h) => h.from <= through).map((h) => ({ ...h, to: Math.min(h.to, through) }));
  return out.length ? out : undefined;
}

/**
 * A stretch of a thread the archive no longer has and nobody will upload
 * again (a move whose new runner had no room, a gap before a move-in note):
 * said in the thread's mark, so stage 3 can say the text there is missing
 * rather than have it seem there was none.
 */
export async function addHole(ctx: MutationCtx, threadId: string, from: number, to: number): Promise<void> {
  const mark = await ctx.db.query('archiveMarks').withIndex('by_threadId', (q) => q.eq('threadId', threadId)).first();
  if (!mark || from > mark.throughSeq) return;
  await ctx.db.patch('archiveMarks', mark._id, { holes: withHole(mark.holes, from, Math.min(to, mark.throughSeq)), updatedAt: Date.now() });
}

/** A key replaced or revoked: a later key for the runner id uploads nothing until the owner allows it again. */
export async function clearArchiveAllowed(ctx: MutationCtx, runnerId: string): Promise<void> {
  const row = await archiveUsageRow(ctx, runnerId);
  if (row?.allowed !== undefined) await ctx.db.patch('archiveUsage', row._id, { allowed: undefined });
}
