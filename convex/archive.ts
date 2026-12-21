// The archive's text (API 151, its limits and re-sends 152; docs/archive-search-plan.md stages 2 and 3, and
// docs/protocol/keys.md, "Archive text"): each runner uploads its threads' scrubbed
// events as files (runner/src/archive-format.ts), with a row a file here and
// a mark of how far each thread is uploaded. Only runners with the
// archiveSearch experiment on call any of it; with none, its tables stay
// empty and the reads other paths make of them (a thread cleared or moved,
// a file's check) find nothing.
//
// Uploads go through their own route (convex/http.ts /archive/upload) for
// every key, the owner's too, so each is recorded (archiveUploads), counted
// at its real size (at least MIN_TEXT_CHARGE) against the archive's own
// allowance and the deployment's cap (archiveFiles.ts), and deleted if
// nothing names it within a day. A
// box key calls none of it (runnerAccess.ts BOX_CALLS), and a runner key
// uploads only once the owner allows it (allowTextUploads).
//
// The files are never handed out by link: nothing here returns one.
import { ConvexError, v } from 'convex/values';
import { internalMutation, mutation, query, type MutationCtx, type QueryCtx } from './_generated/server';
import { internal } from './_generated/api';
import type { Doc } from './_generated/dataModel';
import { actAs, checkRunnerId, forbidden, hasAllowance, isSeq, runnerAuth, sha256 } from './lib';
import { closedId, MAX_RUNNER_UPLOAD_BYTES, ownThread } from './sync';
import { isThreadId, type Caller } from './runnerAccess';
import { newClaim, UPLOAD_CLAIM_MS } from './uploads';
import { archiveRoom, archiveTotal, archiveUsageRow, countArchive, DEFAULT_TEXT_LIMIT, indexCeiling, nextCounter, numFor, numOf, discardTextUpload, dropTextFile, holesThrough, isResendOf, MAX_TEXT_LIMIT, MIN_TEXT_LIMIT, RUNNER_ARCHIVE_BYTES, TEXT_TICKET_MS, textCharge, textLimit, withHole } from './archiveFiles';
import { ARCHIVE_FORMAT, MAX_PARTS } from '../runner/src/archive-format';

// A runner's upload URLs an hour (a file is about a megabyte of text, so
// this is far past a busy hour, and a backfill's pace). Every ticket counts
// for its day, whatever became of its file (archiveFiles.ts).
const TEXT_UPLOADS_PER_HOUR = 600;
// Files in one stretch (one event's text can be bigger than one file: the
// runner's packFiles makes at most MAX_PARTS, archive-format.ts), and events.
const MAX_EVENTS = 100_000;
const MARKS_PAGE = 500;
// Files a dropText takes out a call (a stretch's parts all together, so a few more at most).
const DROP_ROWS = 200;

// What an answer says of a mark beyond throughSeq and rules: its `high`
// (152), and its `holes`, `rev` and the thread's `num` (stage 3), only
// when the mark is the caller's. `rev` and `holes` ([] for none) are always
// there for the caller's own mark, so a runner tells "my mark" from "not
// mine" by `rev` alone (ArchiveIndex.confirm goes by that). Mid-move it's still the other runner's:
// none of that is the caller's to go by (its `high` would make the
// caller take the other's stretch for a re-send).
type MarkExtra = { high?: number; holes?: Doc<'archiveMarks'>['holes']; rev?: number; num?: number };
async function markOut(ctx: QueryCtx | MutationCtx, mark: Doc<'archiveMarks'> | null, runnerId: string): Promise<MarkExtra> {
  if (!mark || mark.runnerId !== runnerId) return {};
  const num = await numOf(ctx, mark.threadId);
  return { ...(mark.high !== undefined ? { high: mark.high } : {}), holes: mark.holes ?? [], rev: mark.rev ?? 0, ...(num !== undefined ? { num } : {}) };
}
const holesOut = v.array(v.object({ from: v.number(), to: v.number(), mixed: v.optional(v.boolean()) }));
const markExtra = { high: v.optional(v.number()), holes: v.optional(holesOut), rev: v.optional(v.number()), num: v.optional(v.number()) };

const later = (message: string) => new ConvexError({ kind: 'retryLater', message });

// `cap` is the limit `L` (API 151's name for it, which older runners read),
// the default to one that may not upload (the owner's setting is the
// owner's to tell); `textTotal` and `limit` (152) say the same for the 65%
// stop, only to one that may upload, as `total` is, and `indexCeiling`
// (stage 3), what text and index together may take: 1.1 L.
// `bytes`/`files` are the runner's text; `indexBytes`/`indexFiles` its index.
const usageOut = v.object({ bytes: v.number(), files: v.number(), indexBytes: v.optional(v.number()), indexFiles: v.optional(v.number()), total: v.optional(v.number()), textTotal: v.optional(v.number()), limit: v.optional(v.number()), indexCeiling: v.optional(v.number()), cap: v.number(), allowance: v.number() });

// Whether the runner pays from an allowance of its own (a runner key's, or
// a runner the owner key acts for that has one), and whether it may.
async function chargedFor(ctx: QueryCtx | MutationCtx, caller: Caller, runnerId: string): Promise<boolean> {
  return !caller.owner || (await hasAllowance(ctx, runnerId));
}

// Its usage; the deployment's total only to one that may upload (it says how much everyone else stores).
async function usageOf(ctx: QueryCtx | MutationCtx, runnerId: string, charged: boolean) {
  const row = await archiveUsageRow(ctx, runnerId);
  const allowed = !charged || row?.allowed === true;
  const limit = await textLimit(ctx);
  const t = allowed ? await archiveTotal(ctx) : undefined;
  const index = row?.indexBytes || row?.indexFiles ? { indexBytes: row.indexBytes ?? 0, indexFiles: row.indexFiles ?? 0 } : {};
  return { bytes: row?.bytes ?? 0, files: row?.files ?? 0, ...index, ...(t ? { total: t.bytes, textTotal: t.textBytes, limit, indexCeiling: indexCeiling(limit) } : {}), cap: allowed ? limit : DEFAULT_TEXT_LIMIT, allowance: !charged ? limit : allowed ? RUNNER_ARCHIVE_BYTES : 0 };
}

// Whether a stretch of the thread up to `toSeq` is text Convex held before:
// by the thread's mark (archiveFiles.ts isResendOf), never the caller's word.
async function isResend(ctx: QueryCtx | MutationCtx, runnerId: string, threadId: string, toSeq: number): Promise<boolean> {
  if (!isThreadId(threadId) || !isSeq(toSeq)) return false;
  const mark = await ctx.db.query('archiveMarks').withIndex('by_threadId', (q) => q.eq('threadId', threadId)).first();
  return Boolean(mark && isResendOf(mark, runnerId, toSeq));
}

// A one-use URL on the archive's own route for one file. `resend` (152): a
// file of a stretch the thread's mark says Convex held before, which the
// limit holds back less (up to the re-send ceiling, archiveFiles.ts); not
// so by the mark, it's an ordinary ticket. `bytes` (152): the file's size,
// so one there's no room for is refused here, before its body is sent
// (the route counts what arrives, whatever this said).
export const textUploadUrl = mutation({
  args: { key: v.string(), runnerId: v.string(), resend: v.optional(v.object({ threadId: v.string(), toSeq: v.number() })), bytes: v.optional(v.number()) },
  returns: v.string(),
  handler: async (ctx, { key, runnerId, resend, bytes }) => {
    const caller = await runnerAuth(ctx, key, 'textUploadUrl');
    await actAs(ctx, caller, runnerId);
    if (bytes !== undefined && !(Number.isSafeInteger(bytes) && bytes >= 0 && bytes <= MAX_RUNNER_UPLOAD_BYTES)) throw new ConvexError({ kind: 'badArgs', message: `a file's size, at most ${MAX_RUNNER_UPLOAD_BYTES} bytes` });
    const charged = await chargedFor(ctx, caller, runnerId);
    if (charged && (await archiveUsageRow(ctx, runnerId))?.allowed !== true) throw forbidden('upload archive text until the main Mac allows it for this runner');
    const again = resend !== undefined && (await isResend(ctx, runnerId, resend.threadId, resend.toSeq));
    if (!(await archiveRoom(ctx, runnerId, textCharge(bytes ?? 0), charged, 1, again))) throw later("The archive's text is at its limit (or this runner's allowance); no new text uploads for now.");
    const now = Date.now();
    const recent = await ctx.db.query('archiveUploads').withIndex('by_runner_issued', (q) => q.eq('runnerId', runnerId).gte('issuedAt', now - TEXT_TICKET_MS)).take(TEXT_UPLOADS_PER_HOUR);
    if (recent.length >= TEXT_UPLOADS_PER_HOUR) throw new ConvexError({ kind: 'rateLimited', message: `This runner has had ${TEXT_UPLOADS_PER_HOUR} archive upload URLs in the last hour; try again later.` });
    const site = process.env.CONVEX_SITE_URL;
    if (!site) throw new ConvexError({ kind: 'config', message: 'CONVEX_SITE_URL is not set' });
    const random = new Uint8Array(24);
    crypto.getRandomValues(random);
    const ticket = Array.from(random, (b) => b.toString(16).padStart(2, '0')).join('');
    await ctx.db.insert('archiveUploads', { ticketHash: await sha256(ticket), runnerId, ...(!caller.owner && caller.keyId ? { keyId: caller.keyId as Doc<'archiveUploads'>['keyId'] } : {}), issuedAt: now, kind: 'text', ...(again ? { resend: { threadId: resend.threadId, toSeq: resend.toSeq } } : {}) });
    return `${site.replace(/\/+$/, '')}/archive/upload?ticket=${ticket}`;
  },
});

// The ticket's row while it may still be used: its key not revoked since.
async function ticketRow(ctx: MutationCtx, ticket: string) {
  if (!/^[0-9a-f]{48}$/.test(ticket)) return null;
  const hash = await sha256(ticket);
  const row = await ctx.db.query('archiveUploads').withIndex('by_hash', (q) => q.eq('ticketHash', hash)).first();
  if (!row) return null;
  if (row.keyId) {
    const k = await ctx.db.get('runnerKeys', row.keyId);
    if (!k || k.revokedAt) return null;
  }
  return row;
}

// Whether the ticket's runner pays from an allowance of its own (a runner key's).
async function ticketCharged(ctx: MutationCtx, row: Doc<'archiveUploads'>): Promise<boolean> {
  return Boolean(row.keyId) || (await hasAllowance(ctx, row.runnerId));
}

// A re-send's ticket whose thread's mark still says so (a drop and its
// re-send are minutes apart; by the time the file arrives the stretch may
// have gone up already, and then it's new text).
async function ticketResend(ctx: MutationCtx, row: Doc<'archiveUploads'>): Promise<boolean> {
  return row.resend !== undefined && (await isResend(ctx, row.runnerId, row.resend.threadId, row.resend.toSeq));
}

// /archive/upload's first step (uploads.ts takeUpload): the ticket spent
// before a byte is read. "later": already at the cap or the allowance.
export const claimTextUpload = internalMutation({
  args: { ticket: v.string() },
  returns: v.union(v.object({ claim: v.string() }), v.literal(false), v.literal('later')),
  handler: async (ctx, { ticket }) => {
    const row = await ticketRow(ctx, ticket);
    const now = Date.now();
    if (!row || row.usedAt || row.issuedAt <= now - TEXT_TICKET_MS) return false;
    const claim = newClaim();
    await ctx.db.patch('archiveUploads', row._id, { usedAt: now, claim });
    if (!(await archiveRoom(ctx, row.runnerId, textCharge(0), await ticketCharged(ctx, row), 1, await ticketResend(ctx, row)))) {
      await ctx.db.patch('archiveUploads', row._id, { claim: undefined });
      return 'later';
    }
    return { claim };
  },
});

// /archive/upload's last step: the file is the ticket's runner's, counted
// at the size that arrived (at least MIN_TEXT_CHARGE). False (the route
// deletes it): not this request's claim, the key revoked meanwhile, empty,
// too big or no file. "later": it would pass the cap or the allowance
// (429), and the runner tries again.
export const finishTextUpload = internalMutation({
  args: { ticket: v.string(), claim: v.string(), storageId: v.optional(v.id('_storage')), bytes: v.number() },
  returns: v.union(v.boolean(), v.literal('later')),
  handler: async (ctx, { ticket, claim, storageId, bytes }) => {
    const row = await ticketRow(ctx, ticket);
    if (!row || !claim || row.claim !== claim || !row.usedAt || row.usedAt <= Date.now() - UPLOAD_CLAIM_MS) return false;
    await ctx.db.patch('archiveUploads', row._id, { claim: undefined });
    if (!storageId || !(bytes > 0) || bytes > MAX_RUNNER_UPLOAD_BYTES) return false;
    const resend = await ticketResend(ctx, row);
    if (!(await archiveRoom(ctx, row.runnerId, textCharge(bytes), await ticketCharged(ctx, row), 1, resend))) return 'later';
    await ctx.db.patch('archiveUploads', row._id, { storageId, bytes });
    await countArchive(ctx, row.runnerId, row.kind ?? 'text', textCharge(bytes), 1);
    // Past the limit only to be named at once: never parked there a day.
    if (resend) await ctx.scheduler.runAfter(TEXT_TICKET_MS, internal.archive.expireResend, { id: row._id });
    return true;
  },
});

// A re-send's file still not named an hour after it arrived: deleted and given back.
export const expireResend = internalMutation({
  args: { id: v.id('archiveUploads') },
  returns: v.null(),
  handler: async (ctx, { id }) => {
    const u = await ctx.db.get('archiveUploads', id);
    if (u) await discardTextUpload(ctx, u);
    return null;
  },
});

const fileArg = v.object({ storageId: v.id('_storage'), sha256: v.string() });
const addAnswer = v.union(
  v.object({ ok: v.literal(true), throughSeq: v.number(), ...markExtra, usage: usageOut }),
  v.object({ closed: v.literal(true) }),
  v.object({ stale: v.literal(true), throughSeq: v.number(), ...markExtra }),
  v.object({ refused: v.string() }),
  v.object({ notAllowed: v.literal(true) }),
  v.object({ over: v.literal(true) }),
);

/**
 * One stretch of a thread, fromSeq..toSeq, in `files` (in order; none when
 * nothing in it is kept): each must be an upload of this runner's through
 * /archive/upload not yet named. The thread must be the runner's, and the
 * stretch must start just past its mark, or past it with `gap` (a stretch
 * another runner had, before a move), which the mark records as a hole.
 * The same stretch again (an answer lost) is answered ok and its new files
 * deleted. Every answer but a throw deletes whatever it doesn't keep: a
 * stretch it can't take is `refused`, not an error, so its files go too.
 */
export const addText = mutation({
  args: { key: v.string(), runnerId: v.string(), threadId: v.string(), fromSeq: v.number(), toSeq: v.number(), rules: v.number(), format: v.number(), events: v.number(), files: v.array(fileArg), gap: v.optional(v.boolean()) },
  returns: addAnswer,
  handler: async (ctx, { key, ...a }) => {
    const caller = await runnerAuth(ctx, key, 'addText');
    await actAs(ctx, caller, a.runnerId);
    // Past this many it's no runner of ours: refused, and pruneTextUploads has its files in a day.
    if (a.files.length > 4 * MAX_PARTS) throw new ConvexError({ kind: 'badArgs', message: 'too many files for one stretch' });
    // Only this runner's own unnamed uploads are its to name, or to delete.
    const uploads: Doc<'archiveUploads'>[] = [];
    for (const f of a.files) {
      const u = await ctx.db.query('archiveUploads').withIndex('by_storageId', (q) => q.eq('storageId', f.storageId)).first();
      if (!u || u.runnerId !== a.runnerId || u.attachedAt || uploads.some((x) => x._id === u._id)) throw forbidden('name a file it didn\'t upload to the archive');
      // Only text uploads are a stretch's files (an index ticket's part never
      // is): refused before any exit below deletes it.
      if ((u.kind ?? 'text') !== 'text') throw forbidden("name an index upload as a stretch's text");
      uploads.push(u);
    }
    const discard = async () => {
      for (const u of uploads) await discardTextUpload(ctx, u);
    };
    if (!isThreadId(a.threadId) || !isSeq(a.fromSeq) || !isSeq(a.toSeq) || a.fromSeq > a.toSeq || !isSeq(a.rules) || !isSeq(a.events) || a.events > MAX_EVENTS || a.files.length > MAX_PARTS || a.files.some((f) => !/^[0-9a-f]{64}$/.test(f.sha256))) {
      await discard();
      return { refused: 'a stretch of archive text out of bounds' };
    }
    if (a.format !== ARCHIVE_FORMAT) {
      await discard();
      return { refused: `archive text format ${a.format} isn't known to this backend` };
    }
    const charged = await chargedFor(ctx, caller, a.runnerId);
    const usage = await archiveUsageRow(ctx, a.runnerId);
    if (charged && usage?.allowed !== true) {
      await discard();
      return { notAllowed: true as const };
    }
    // A thread that's there, and this runner's (the owner key too: no text
    // for an id with no thread); asked first, so whether some other thread
    // is closed is never told.
    const row = await ctx.db.query('threads').withIndex('by_threadId', (q) => q.eq('threadId', a.threadId)).unique();
    if (!row || (await ownThread(ctx, caller, a.threadId)) !== 'yes') {
      await discard();
      return { refused: "not this runner's thread" };
    }
    if (await closedId(ctx, a.threadId)) {
      await discard();
      return { closed: true as const };
    }
    const mark = await ctx.db.query('archiveMarks').withIndex('by_threadId', (q) => q.eq('threadId', a.threadId)).first();
    const expected = (mark?.throughSeq ?? -1) + 1;
    // The file that starts last at or before this stretch's end: one reaching into the stretch overlaps it.
    const before = await ctx.db
      .query('archiveText')
      .withIndex('by_thread_seq', (q) => q.eq('threadId', a.threadId).lte('fromSeq', a.toSeq))
      .order('desc')
      .first();
    if (mark && a.fromSeq < expected) {
      // An answer lost: the same files at the same place, or nothing where nothing is.
      const had = a.files.length ? await ctx.db.query('archiveText').withIndex('by_thread_seq', (q) => q.eq('threadId', a.threadId).eq('fromSeq', a.fromSeq)).take(MAX_PARTS + 1) : [];
      const same = a.files.length
        ? had.length === a.files.length && had.every((r, i) => r.toSeq === a.toSeq && r.sha256 === a.files[i]!.sha256)
        : mark.throughSeq >= a.toSeq && (!before || before.toSeq < a.fromSeq);
      await discard();
      if (same) return { ok: true as const, throughSeq: mark.throughSeq, ...(await markOut(ctx, mark, a.runnerId)), usage: await usageOf(ctx, a.runnerId, charged) };
      return { stale: true as const, throughSeq: mark.throughSeq, ...(await markOut(ctx, mark, a.runnerId)) };
    }
    // Past the mark only by saying so; never over a file still there (a drop not finished).
    if ((a.fromSeq > expected && !a.gap) || (before && before.toSeq >= a.fromSeq)) {
      await discard();
      return { stale: true as const, throughSeq: mark?.throughSeq ?? -1, ...(await markOut(ctx, mark, a.runnerId)) };
    }
    // Each file at its size as stored, never the runner's word, charged again for any difference.
    const sizes: number[] = [];
    for (const u of uploads) {
      const size = (await ctx.db.system.get('_storage', u.storageId!))?.size ?? u.bytes ?? 0;
      sizes.push(size);
      const diff = textCharge(size) - textCharge(u.bytes ?? 0);
      if (diff) await countArchive(ctx, a.runnerId, u.kind ?? 'text', diff, 0);
    }
    // The limit and the allowance again, now: an upload made long ago counts
    // as it is. Text Convex held before (by its mark, this runner's, up to
    // `high`) may go to the re-send ceiling; anything past `high` is new
    // text, whatever its tickets said.
    const resend = mark !== null && isResendOf(mark, a.runnerId, a.toSeq);
    if (uploads.length && !(await archiveRoom(ctx, a.runnerId, 0, charged, 0, resend))) {
      for (const [i, u] of uploads.entries()) await discardTextUpload(ctx, { ...u, bytes: sizes[i] });
      return { over: true as const };
    }
    const now = Date.now();
    // The deployment's next revision, on its rows and its mark (inv 1, 3):
    // the index learns from it what changed since it last looked. Every
    // stretch recorded takes one, files or none (the mark moved).
    const rev = await nextCounter(ctx, 'rev');
    const num = await numFor(ctx, a.threadId);
    for (const [part, u] of uploads.entries()) {
      await ctx.db.insert('archiveText', { threadId: a.threadId, runnerId: a.runnerId, uploadedBy: a.runnerId, rev, fromSeq: a.fromSeq, toSeq: a.toSeq, part, parts: uploads.length, storageId: u.storageId!, bytes: sizes[part]!, events: a.events, sha256: a.files[part]!.sha256, rules: a.rules, format: a.format, at: now });
      await ctx.db.patch('archiveUploads', u._id, { attachedAt: now, bytes: sizes[part]! });
    }
    const holes = a.fromSeq > expected ? withHole(mark?.holes, expected, a.fromSeq - 1) : mark?.holes;
    // Only files stored raise `high`: a stretch with nothing in it isn't
    // text Convex held. Another runner's `high` (mid-move, before the move
    // reaches the mark) is never carried over to this one.
    const prevHigh = mark?.runnerId === a.runnerId ? mark.high : undefined;
    const high = uploads.length ? Math.max(prevHigh ?? -1, a.toSeq) : prevHigh;
    if (mark) await ctx.db.patch('archiveMarks', mark._id, { runnerId: a.runnerId, throughSeq: a.toSeq, rules: a.rules, holes, high, rev, updatedAt: now });
    else await ctx.db.insert('archiveMarks', { threadId: a.threadId, runnerId: a.runnerId, throughSeq: a.toSeq, rules: a.rules, ...(holes ? { holes } : {}), ...(high !== undefined ? { high } : {}), rev, updatedAt: now });
    return { ok: true as const, throughSeq: a.toSeq, ...(high !== undefined ? { high } : {}), holes: holes ?? [], rev, num, usage: await usageOf(ctx, a.runnerId, charged) };
  },
});

/**
 * Takes out the thread's text from `fromSeq` on (every file that reaches
 * it, whichever runner's it still is mid-move), so the runner can upload it
 * again: a rewind, a tool withheld after it went up, older scrub rules, a
 * secret learned since, or (from 0) a thread made private. Answers the
 * mark after it, and `more` while there's more to take out, in another
 * call. `refused`: the thread isn't the caller's. Never checked against
 * any limit. The mark's `high` takes in the caller's files dropped (the
 * text it held, so what goes up again is a re-send). With `keep` (152; a
 * runner that will upload it again) the mark stays when nothing's left,
 * at -1 with that `high`; without (a thread made private, or a runner
 * older than 152, which deletes its own copy), or with no `high`, it's
 * deleted, as in 151.
 */
export const dropText = mutation({
  args: { key: v.string(), runnerId: v.string(), threadId: v.string(), fromSeq: v.number(), keep: v.optional(v.boolean()) },
  returns: v.union(v.object({ throughSeq: v.number(), more: v.boolean(), ...markExtra }), v.object({ refused: v.string() })),
  handler: async (ctx, { key, runnerId, threadId, fromSeq, keep }) => {
    const caller = await runnerAuth(ctx, key, 'dropText');
    await actAs(ctx, caller, runnerId);
    if (!isSeq(fromSeq) || !isThreadId(threadId)) throw new ConvexError({ kind: 'badArgs', message: 'a thread id and a seq' });
    // By who has the thread now, not whose the mark is: mid-move, the
    // files and mark are still the other runner's until rehomeRows moves them.
    if ((await ownThread(ctx, caller, threadId)) !== 'yes') return { refused: "not this runner's thread" };
    let low = Infinity;
    let n = 0;
    let more = false;
    let last: number | undefined;
    let top = -1;
    for await (const row of ctx.db.query('archiveText').withIndex('by_thread_seq', (q) => q.eq('threadId', threadId)).order('desc')) {
      if (row.toSeq < fromSeq) break;
      // Never half a stretch: its parts go together.
      if (n >= DROP_ROWS && row.fromSeq !== last) {
        more = true;
        break;
      }
      if (row.runnerId === runnerId) top = Math.max(top, row.toSeq);
      await dropTextFile(ctx, row);
      low = Math.min(low, row.fromSeq);
      last = row.fromSeq;
      n++;
    }
    const mark = await ctx.db.query('archiveMarks').withIndex('by_threadId', (q) => q.eq('threadId', threadId)).first();
    if (!mark) return { throughSeq: -1, more };
    // Rows past it went first: what's left before `low` stays uploaded,
    // and once they've all gone, nothing from fromSeq on is.
    const through = Math.max(-1, Math.min(mark.throughSeq, low - 1, more ? Infinity : fromSeq - 1));
    const high = mark.runnerId === runnerId ? Math.max(mark.high ?? -1, top) : (mark.high ?? -1);
    if (through < 0 && (!keep || high < 0)) {
      await ctx.db.delete('archiveMarks', mark._id);
      return { throughSeq: -1, more };
    }
    // `rev` stays (inv 3: the drop is seen by what goes up again, which takes a new one).
    await ctx.db.patch('archiveMarks', mark._id, { throughSeq: through, holes: holesThrough(mark.holes, through), ...(high >= 0 ? { high } : {}), updatedAt: Date.now() });
    return { throughSeq: through, more, ...(await markOut(ctx, await ctx.db.get('archiveMarks', mark._id), runnerId)) };
  },
});

/**
 * Whether the runner may upload this thread's text, and its mark if it has
 * one (-1 for none): asked before anything of a thread with no mark goes,
 * so nothing is uploaded for one it won't take. `refused`: not the
 * runner's thread (or no such thread); `closed`: a closed id.
 */
export const textThread = query({
  args: { key: v.string(), runnerId: v.string(), threadId: v.string() },
  returns: v.union(v.object({ throughSeq: v.number(), rules: v.optional(v.number()), ...markExtra }), v.object({ refused: v.string() }), v.object({ closed: v.literal(true) })),
  handler: async (ctx, { key, runnerId, threadId }) => {
    const caller = await runnerAuth(ctx, key, 'textThread');
    await actAs(ctx, caller, runnerId);
    if (!isThreadId(threadId)) return { refused: 'not a thread id' };
    // Its own thread first: whether another's is closed is never told.
    const row = await ctx.db.query('threads').withIndex('by_threadId', (q) => q.eq('threadId', threadId)).unique();
    if (!row || (await ownThread(ctx, caller, threadId)) !== 'yes') return { refused: "not this runner's thread" };
    if (await closedId(ctx, threadId)) return { closed: true as const };
    const mark = await ctx.db.query('archiveMarks').withIndex('by_threadId', (q) => q.eq('threadId', threadId)).first();
    return { throughSeq: mark?.throughSeq ?? -1, ...(mark?.rules !== undefined ? { rules: mark.rules } : {}), ...(await markOut(ctx, mark, runnerId)) };
  },
});

/**
 * Uploads of the runner's own that no stretch names, deleted now and given
 * back (a stretch whose other files didn't all go up), rather than in a
 * day. One a stretch names, or another runner's, is left as it is.
 */
export const discardText = mutation({
  args: { key: v.string(), runnerId: v.string(), storageIds: v.array(v.id('_storage')) },
  returns: v.null(),
  handler: async (ctx, { key, runnerId, storageIds }) => {
    const caller = await runnerAuth(ctx, key, 'discardText');
    await actAs(ctx, caller, runnerId);
    if (storageIds.length > 4 * MAX_PARTS) throw new ConvexError({ kind: 'badArgs', message: 'too many files' });
    for (const storageId of storageIds) {
      const u = await ctx.db.query('archiveUploads').withIndex('by_storageId', (q) => q.eq('storageId', storageId)).first();
      if (u && u.runnerId === runnerId && !u.attachedAt) await discardTextUpload(ctx, u);
    }
    return null;
  },
});

/** This runner's marks, a page at a time, and its archive usage. */
export const textMarks = query({
  args: { key: v.string(), runnerId: v.string(), cursor: v.optional(v.string()) },
  returns: v.object({ marks: v.array(v.object({ threadId: v.string(), throughSeq: v.number(), rules: v.optional(v.number()), ...markExtra })), next: v.optional(v.string()), usage: usageOut }),
  handler: async (ctx, { key, runnerId, cursor }) => {
    const caller = await runnerAuth(ctx, key, 'textMarks');
    await actAs(ctx, caller, runnerId);
    const page = await ctx.db
      .query('archiveMarks')
      .withIndex('by_runner_thread', (q) => q.eq('runnerId', runnerId))
      .paginate({ numItems: MARKS_PAGE, cursor: cursor ?? null });
    return {
      marks: await Promise.all(page.page.map(async (m) => ({ threadId: m.threadId, throughSeq: m.throughSeq, ...(m.rules !== undefined ? { rules: m.rules } : {}), ...(await markOut(ctx, m, runnerId)) }))),
      ...(page.isDone ? {} : { next: page.continueCursor }),
      usage: await usageOf(ctx, runnerId, await chargedFor(ctx, caller, runnerId)),
    };
  },
});

// Thread ids a nums call may ask about.
const MAX_NUMS = 200;

/**
 * The numbers of the runner's threads (stage 3; the index names threads by
 * them): each given once, here or by addText, and never again. Only for a
 * thread with a mark of this runner's and not being cleared (a clear
 * deletes its number with its rows); others are left out, unanswered.
 */
export const nums = mutation({
  args: { key: v.string(), runnerId: v.string(), threadIds: v.array(v.string()) },
  returns: v.array(v.object({ threadId: v.string(), num: v.number() })),
  handler: async (ctx, { key, runnerId, threadIds }) => {
    const caller = await runnerAuth(ctx, key, 'nums');
    await actAs(ctx, caller, runnerId);
    if (threadIds.length > MAX_NUMS) throw new ConvexError({ kind: 'badArgs', message: `at most ${MAX_NUMS} thread ids` });
    const out: { threadId: string; num: number }[] = [];
    for (const threadId of new Set(threadIds)) {
      if (!isThreadId(threadId)) continue;
      const mark = await ctx.db.query('archiveMarks').withIndex('by_threadId', (q) => q.eq('threadId', threadId)).first();
      if (!mark || mark.runnerId !== runnerId || (await closedId(ctx, threadId))) continue;
      out.push({ threadId, num: await numFor(ctx, threadId) });
    }
    return out;
  },
});

/** This runner's archive usage alone (152): what the runner reads while it waits on the limit, not every mark. */
export const textUsage = query({
  args: { key: v.string(), runnerId: v.string() },
  returns: usageOut,
  handler: async (ctx, { key, runnerId }) => {
    const caller = await runnerAuth(ctx, key, 'textUsage');
    await actAs(ctx, caller, runnerId);
    return usageOf(ctx, runnerId, await chargedFor(ctx, caller, runnerId));
  },
});

/** The owner lets a runner on a key of its own upload archive text (up to RUNNER_ARCHIVE_BYTES), or stops it. */
export const allowTextUploads = mutation({
  args: { key: v.string(), runnerId: v.string(), allowed: v.boolean() },
  returns: v.null(),
  handler: async (ctx, { key, runnerId, allowed }) => {
    await runnerAuth(ctx, key, 'allowTextUploads');
    checkRunnerId(runnerId);
    const row = await archiveUsageRow(ctx, runnerId);
    if (row) await ctx.db.patch('archiveUsage', row._id, { allowed });
    else await ctx.db.insert('archiveUsage', { runnerId, bytes: 0, files: 0, allowed });
    return null;
  },
});

const limitsOut = v.object({ text: v.number(), isDefault: v.boolean(), textTotal: v.number(), min: v.number(), max: v.number() });

async function limitsOf(ctx: QueryCtx | MutationCtx) {
  const row = await ctx.db.query('archiveSettings').first();
  return { text: row?.textLimit ?? DEFAULT_TEXT_LIMIT, isDefault: !row, textTotal: (await archiveTotal(ctx)).textBytes, min: MIN_TEXT_LIMIT, max: MAX_TEXT_LIMIT };
}

/** The archive's limits (API 152), and how much text it holds: the owner's to see (`tb archive limits`). */
export const textLimits = query({
  args: { key: v.string() },
  returns: limitsOut,
  handler: async (ctx, { key }) => {
    await runnerAuth(ctx, key, 'textLimits');
    return limitsOf(ctx);
  },
});

/**
 * The owner sets the limit `L` on the archive's text, in bytes (API 152;
 * `tb archive limits 10G`), or with null puts back the default. Within
 * MIN_TEXT_LIMIT..MAX_TEXT_LIMIT. Lowering it under what's stored deletes
 * nothing and holds back no drop: new text waits until there's room.
 */
export const setLimits = mutation({
  args: { key: v.string(), text: v.union(v.number(), v.null()) },
  returns: limitsOut,
  handler: async (ctx, { key, text }) => {
    await runnerAuth(ctx, key, 'setLimits');
    const row = await ctx.db.query('archiveSettings').first();
    if (text === null) {
      if (row) await ctx.db.delete('archiveSettings', row._id);
      return limitsOf(ctx);
    }
    if (!Number.isSafeInteger(text) || text < MIN_TEXT_LIMIT || text > MAX_TEXT_LIMIT) throw new ConvexError({ kind: 'badArgs', message: `the archive's text limit is a whole number of bytes from ${MIN_TEXT_LIMIT} to ${MAX_TEXT_LIMIT}` });
    if (row) await ctx.db.patch('archiveSettings', row._id, { textLimit: text, updatedAt: Date.now() });
    else await ctx.db.insert('archiveSettings', { textLimit: text, updatedAt: Date.now() });
    return limitsOf(ctx);
  },
});
