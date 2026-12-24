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
import type { Doc, Id } from './_generated/dataModel';
import type { MutationCtx, QueryCtx } from './_generated/server';
import { INDEX_SHARE } from '../runner/src/archive-limits';
import { SEG_MAX_BYTES, SEG_MAX_PARTS } from '../runner/src/archive-segment';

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
// An index part not in a segment this long after it's stored is deleted
// (stage 3): a put that crashed, or a runner that slept through it, holds
// its bytes an hour, not the day an unnamed text file may.
export const INDEX_PART_MS = 60 * 60_000;
// The live segments one index ticket may say its put replaces.
export const MAX_REPLACES = 64;
// What one put may stage (stage 3, piece B): its tickets in flight and
// its parts stored, at most this many files and bytes. A put is one segment
// (S4), so these are the segment's caps too, the plan's SEG_MAX, and the
// swap's overlap (old and new both stored until the old go 30 s after the
// put) is at most the shared margin (RESEND_BYTES, which it equals). One
// definition with the runner's (archive-segment.ts SEG_MAX_*).
export const PUT_MAX_BYTES = SEG_MAX_BYTES;
export const PUT_MAX_PARTS = SEG_MAX_PARTS;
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

export type Staging = Doc<'archiveStaging'>;
type StagingFields = Pick<Staging, 'put' | 'replaces' | 'tickets' | 'parts'>;

/** The runner's staging record: the one put it has in flight, if any. */
export async function stagingOf(ctx: QueryCtx | MutationCtx, runnerId: string): Promise<Staging | null> {
  return ctx.db.query('archiveStaging').withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId)).unique();
}

/** A staging record's tickets still able to be used at `now`: a dead one (`until` passed) counts for nothing from that moment. */
export const liveTickets = (s: Pick<Staging, 'tickets'> | null | undefined, now: number) => (s?.tickets ?? []).filter((t) => t.until > now);

/**
 * The runner's staging record when it binds `put`'s name: it holds that put
 * and a ticket still usable or a part stored. One of lapsed tickets alone
 * binds nothing (indexUploadUrl writes it afresh, putSegment reads it as
 * no record), so a name a runner tries again after its tickets lapsed starts
 * clean, whatever it replaces.
 */
export const bindingStaging = (s: Staging | null, put: string, now: number): Staging | null => (s?.put === put && (liveTickets(s, now).length > 0 || s.parts.length > 0) ? s : null);

/** Writes the runner's staging record as `next` (its dead tickets pruned), or deletes it when nothing is left in it. */
export async function writeStaging(ctx: MutationCtx, runnerId: string, row: Staging | null, next: StagingFields): Promise<void> {
  const fields = { ...next, tickets: liveTickets(next, Date.now()) };
  if (!fields.tickets.length && !fields.parts.length) {
    if (row) await ctx.db.delete('archiveStaging', row._id);
  } else if (row) await ctx.db.replace('archiveStaging', row._id, { runnerId, ...fields });
  else await ctx.db.insert('archiveStaging', { runnerId, ...fields });
}

// Retired segments leavingBytes counts at most (a put retires MAX_REPLACES at
// most): any past it count as still there, so there's less room, never more.
const MAX_LEAVING = 4 * MAX_REPLACES;

export type IndexRoom = 'ok' | 'later' | 'full' | 'gone' | 'tooMany';

/** Bytes of retired segments still stored: gone within 30 s, so no room is kept from a new one for them. */
export async function leavingBytes(ctx: QueryCtx | MutationCtx): Promise<number> {
  let bytes = 0;
  for (const s of await ctx.db.query('archiveSegments').withIndex('by_retireAt', (q) => q.gt('retireAt', 0)).take(MAX_LEAVING)) bytes += s.bytes;
  return bytes;
}

/**
 * Whether `runnerId` may store one more index part of `charge` for the put
 * `staging` holds (stage 3, piece B's guard 10): `staging` is the runner's
 * record as it will be (a new put's: empty), `replaces` its set (deduped and
 * sorted), `ticket` the upload being checked when it's one of the record's
 * (counted as `charge`, not at what it asked), `dropping` the record a new
 * put's first ticket will drop (its stored parts given back first). The rule:
 *
 *   A runner stages one put at a time, and its staging record is all of it:
 *   its tickets not yet stored (at the size each asked for, until each can
 *   no longer be used) and its parts stored and not yet in a segment, at
 *   most PUT_MAX_PARTS files and PUT_MAX_BYTES. Of that, as much as the live
 *   segments it replaces (bytes and files) needs no room: they go 30 s after
 *   the put. What's past them must fit, with everything else stored (the
 *   put's own stored parts taken out, as they're counted in it), under
 *   INDEX_SHARE of the limit (the end is kept for live text), leaving out
 *   segments retired and not purged yet (leavingBytes); and
 *   under the files cap and a charged runner's allowance, where a put that
 *   replaces something may use the margin (RESEND_FILES, RESEND_BYTES).
 *
 * So nothing but the one put in flight, no more of it than what it
 * replaces, and for 30 s what puts just replaced, ever takes the total past that
 * share. A replacement that doesn't grow is never refused for room, even with the total past a limit the
 * owner has lowered, while every segment it names is live. A charged runner
 * whose allowance the owner has taken back gets nothing, not even that.
 *
 * "gone": a segment it names isn't a live one of this runner's (the put
 * would be refused, so nothing of it is stored); "tooMany": its stored
 * parts and this one pass the put's caps (no runner of ours asks that);
 * "full": they would only with its tickets in flight, which will be stored
 * or die, so later. Checked at the ticket, the claim and the finish, each
 * counting the same.
 */
export async function indexRoom(ctx: QueryCtx | MutationCtx, runnerId: string, staging: Pick<Staging, 'tickets' | 'parts'>, charge: number, charged: boolean, replaces: readonly Id<'archiveSegments'>[], o: { ticket?: Id<'archiveUploads'>; dropping?: Pick<Staging, 'parts'> | null } = {}): Promise<IndexRoom> {
  const old = { bytes: 0, files: 0 };
  for (const id of replaces) {
    const seg = await ctx.db.get('archiveSegments', id);
    if (!seg || seg.runnerId !== runnerId || seg.retireAt !== undefined) return 'gone';
    old.bytes += seg.bytes;
    old.files += seg.parts;
  }
  const row = await archiveUsageRow(ctx, runnerId);
  if (charged && row?.allowed !== true) return 'later';
  // Taken out of the totals: what they count of this put's, and of the put it drops.
  const stored = { bytes: 0, files: 0 };
  for (const p of o.dropping?.parts ?? []) {
    stored.bytes += p.bytes;
    stored.files++;
  }
  const dropped = { ...stored };
  for (const p of staging.parts) {
    stored.bytes += p.bytes;
    stored.files++;
  }
  const own = { bytes: stored.bytes - dropped.bytes, files: stored.files - dropped.files };
  if (own.bytes + charge > PUT_MAX_BYTES || own.files + 1 > PUT_MAX_PARTS) return 'tooMany';
  const stage = { bytes: own.bytes + charge, files: own.files + 1 };
  for (const t of liveTickets(staging, Date.now())) {
    if (t.upload === o.ticket) continue;
    stage.bytes += textCharge(t.asked);
    stage.files++;
  }
  if (stage.bytes > PUT_MAX_BYTES || stage.files > PUT_MAX_PARTS) return 'full';
  const grow = { bytes: Math.max(0, stage.bytes - old.bytes), files: Math.max(0, stage.files - old.files) };
  if (!grow.bytes && !grow.files) return 'ok';
  const extra = replaces.length ? RESEND_BYTES : 0;
  const extraFiles = replaces.length ? RESEND_FILES : 0;
  const total = await archiveTotal(ctx);
  const bytes = total.bytes - stored.bytes - (await leavingBytes(ctx)) + grow.bytes;
  if (bytes > INDEX_SHARE * (await textLimit(ctx)) || total.files - stored.files + grow.files > ARCHIVE_CAP_FILES + extraFiles) return 'later';
  if (charged && (usageBytes(row) - stored.bytes + grow.bytes > RUNNER_ARCHIVE_BYTES + extra || usageFiles(row) - stored.files + grow.files > RUNNER_ARCHIVE_FILES + extraFiles)) return 'later';
  return 'ok';
}

/**
 * The put a runner's staging record holds, dropped for a new one (a
 * ticket for another put, after every check that can refuse it): its
 * parts stored are deleted and given back, at most PUT_MAX_PARTS. Its
 * tickets need nothing: a claim or finish of a ticket the record no longer
 * holds is refused, and the route deletes what it stored, uncounted.
 */
export async function dropStaging(ctx: MutationCtx, staging: Staging): Promise<void> {
  for (const p of staging.parts) {
    const u = await ctx.db.get('archiveUploads', p.upload);
    // discardTextUpload takes it out of the record too; the record goes next anyway.
    if (u) await discardTextUpload(ctx, u);
  }
}

/**
 * Attaches index parts to a segment (putSegment's commit, archive.ts), in
 * part order: the put's stored parts, which the commit has checked are all
 * of the runner's staging record's for `put`. Asserted again here, throwing
 * (so the commit writes nothing): each upload the runner's, an index part
 * of this put, stored, not attached, and one of the record's parts. Then
 * the segment's file rows, each at the part's charge (textCharge, as
 * archiveUsage counted it, so a purge counts down to zero), each upload
 * `attachedAt` with its hour cleared, any other stored part of the put
 * still in the record discarded, and the record deleted with any ticket
 * left in it: a late part of a put that's done is refused at its claim or
 * finish. From then on only the segment's purge deletes those files
 * (mayDiscard).
 */
export async function attachIndexParts(ctx: MutationCtx, runnerId: string, put: string, uploads: readonly Id<'archiveUploads'>[], segmentId: Id<'archiveSegments'>): Promise<void> {
  const staging = await stagingOf(ctx, runnerId);
  if (!staging || staging.put !== put) throw new Error(`attachIndexParts: the staging record doesn't hold put ${put}`);
  if (!uploads.length || new Set(uploads).size !== uploads.length) throw new Error('attachIndexParts: no parts, or a part twice');
  const rows: Doc<'archiveUploads'>[] = [];
  for (const id of uploads) {
    const u = await ctx.db.get('archiveUploads', id);
    if (!u || u.runnerId !== runnerId || u.kind !== 'index' || u.put !== put) throw new Error(`attachIndexParts: ${id} isn't an index part of put ${put} of ${runnerId}`);
    if (!u.storageId || u.attachedAt || !staging.parts.some((p) => p.upload === id)) throw new Error(`attachIndexParts: ${id} isn't a stored part in the staging record`);
    rows.push(u);
  }
  const now = Date.now();
  for (const [part, u] of rows.entries()) {
    await ctx.db.insert('archiveSegmentFiles', { segmentId, part, storageId: u.storageId!, bytes: textCharge(u.bytes ?? 0) });
    await ctx.db.patch('archiveUploads', u._id, { attachedAt: now, expireAt: undefined });
  }
  for (const p of staging.parts) {
    if (uploads.includes(p.upload)) continue;
    const u = await ctx.db.get('archiveUploads', p.upload);
    if (u) await discardTextUpload(ctx, u);
  }
  const left = await stagingOf(ctx, runnerId);
  if (left) await ctx.db.delete('archiveStaging', left._id);
}

/**
 * A segment gone whole: its files deleted first, then their rows, then the
 * segment row last. At most PUT_MAX_PARTS files, so one call always finishes
 * it: no segment is ever left with rows but no files, or files but no rows.
 * Not counted down: the rows read and what to take from the runner's index
 * usage (each part's charge, as it was counted), for the caller to count.
 */
async function dropSegment(ctx: MutationCtx, seg: Doc<'archiveSegments'>): Promise<{ rows: number; bytes: number; files: number }> {
  // A put writes at most PUT_MAX_PARTS: past it is a bug, refused before anything goes.
  const files = await ctx.db.query('archiveSegmentFiles').withIndex('by_segment', (q) => q.eq('segmentId', seg._id)).take(PUT_MAX_PARTS + 1);
  if (files.length > PUT_MAX_PARTS) throw new Error(`purgeSegment: segment ${seg._id} has more than ${PUT_MAX_PARTS} files`);
  for (const f of files) if (await ctx.db.system.get('_storage', f.storageId)) await ctx.storage.delete(f.storageId);
  for (const f of files) await ctx.db.delete('archiveSegmentFiles', f._id);
  await ctx.db.delete('archiveSegments', seg._id);
  return { rows: files.length + 1, bytes: files.reduce((n, f) => n + f.bytes, 0), files: files.length };
}

/**
 * A segment gone whole (dropSegment) and its runner's index usage counted
 * down with it: sync.ts purgeRunnerRows, which can stop between segments.
 * How many rows it read.
 */
export async function purgeSegment(ctx: MutationCtx, seg: Doc<'archiveSegments'>): Promise<number> {
  const d = await dropSegment(ctx, seg);
  await countArchive(ctx, seg.runnerId, 'index', -d.bytes, -d.files);
  return d.rows;
}

// Retired segments a purge takes at most a run. 16 at 8 parts each: 16
// segment reads, 16 file-row queries (128 rows), 128 _storage reads, 128
// storage deletes, 128 + 16 row deletes, and one usage read and patch per
// runner (usually one). Under pruneFiles's own sweep (200 rows, 22 such
// segments), so the two touch about as much as each other.
export const PURGE_SEGMENTS = 16;

/**
 * Retired segments whose 30 s are up (`retireAt` ≤ `now`, the caller's
 * one reading of the clock), at most `max`, each gone whole (dropSegment),
 * then each runner's index usage counted down once for all of its (one
 * usage row written a runner a run, not one a segment). `full`: it took `max`, so there may be more. archive.ts
 * purgeRetired, scheduled by each put that retires, and sync.ts pruneFiles
 * behind it.
 */
export async function purgeRetiredSegments(ctx: MutationCtx, max: number, now: number): Promise<{ segments: number; rows: number; full: boolean }> {
  const due = await ctx.db.query('archiveSegments').withIndex('by_retireAt', (q) => q.gt('retireAt', 0).lte('retireAt', now)).take(max);
  let rows = 0;
  const down = new Map<string, { bytes: number; files: number }>();
  for (const seg of due) {
    const d = await dropSegment(ctx, seg);
    rows += d.rows;
    const r = down.get(seg.runnerId) ?? { bytes: 0, files: 0 };
    down.set(seg.runnerId, { bytes: r.bytes + d.bytes, files: r.files + d.files });
  }
  for (const [runnerId, d] of down) await countArchive(ctx, runnerId, 'index', -d.bytes, -d.files);
  return { segments: due.length, rows, full: due.length === max };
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
  await ctx.db.patch('archiveUploads', u._id, { storageId: undefined, bytes: undefined, attachedAt: undefined, claim: undefined, expireAt: undefined });
}

/** A text file's row gone (a thread cleared, a drop, a move with no room): its file and its bytes go too. */
export async function dropTextFile(ctx: MutationCtx, row: Doc<'archiveText'>): Promise<void> {
  await ctx.db.delete('archiveText', row._id);
  for (const u of await ctx.db.query('archiveUploads').withIndex('by_storageId', (q) => q.eq('storageId', row.storageId)).take(4)) await forgetFile(ctx, u);
  if (await ctx.db.system.get('_storage', row.storageId)) await ctx.storage.delete(row.storageId);
  await countArchive(ctx, row.runnerId, 'text', -textCharge(row.bytes), -1);
}

/**
 * Whether an upload's file may be deleted: the one place every path asks
 * (discardTextUpload, so a refusal, a drop, an expiry, discardText,
 * pruneTextUploads and a purge alike). Not once a row names it: a text
 * stretch (`attachedAt`) or a segment's file, read here whatever
 * `attachedAt` says.
 */
async function mayDiscard(ctx: MutationCtx, u: Doc<'archiveUploads'>): Promise<boolean> {
  if (!u.storageId || u.attachedAt) return false;
  if (u.kind !== 'index') return true;
  return (await ctx.db.query('archiveSegmentFiles').withIndex('by_storageId', (q) => q.eq('storageId', u.storageId!)).first()) === null;
}

/**
 * An upload no row will name (refused, a repeat, dropped, or never
 * attached): deleted and given back, its ticket kept; an index part out of
 * its runner's staging record too. Nothing, once a row names it (mayDiscard).
 */
export async function discardTextUpload(ctx: MutationCtx, u: Doc<'archiveUploads'>): Promise<void> {
  const { storageId, bytes, runnerId } = u;
  if (!(await mayDiscard(ctx, u))) return;
  await forgetFile(ctx, u);
  if (await ctx.db.system.get('_storage', storageId!)) await ctx.storage.delete(storageId!);
  await countArchive(ctx, runnerId, u.kind ?? 'text', -textCharge(bytes ?? 0), -1);
  if (u.kind === 'index') {
    const staging = await stagingOf(ctx, runnerId);
    if (staging?.parts.some((p) => p.upload === u._id)) await writeStaging(ctx, runnerId, staging, { ...staging, parts: staging.parts.filter((p) => p.upload !== u._id) });
  }
}

/**
 * A stored index part whose hour is up (`expireAt` ≤ `now`): deleted and
 * given back unless a row names it, and not looked at again either way.
 * `expireAt` means only that: an unattached part's time to go.
 */
export async function expireIndexPart(ctx: MutationCtx, u: Doc<'archiveUploads'>, now: number): Promise<void> {
  if (u.expireAt === undefined || u.expireAt > now) return;
  await ctx.db.patch('archiveUploads', u._id, { expireAt: undefined });
  await discardTextUpload(ctx, u);
}

/** Index parts whose hour is up (sync.ts pruneFiles, behind each one's own scheduled call). At most `max`; how many it did. */
export async function expireIndexParts(ctx: MutationCtx, max: number): Promise<number> {
  const now = Date.now();
  const due = await ctx.db.query('archiveUploads').withIndex('by_expireAt', (q) => q.gt('expireAt', 0).lte('expireAt', now)).take(max);
  for (const u of due) await expireIndexPart(ctx, u, now);
  return due.length;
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
