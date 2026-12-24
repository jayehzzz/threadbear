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
import { ConvexError, v, type Infer } from 'convex/values';
import { action, internalMutation, internalQuery, mutation, query, type ActionCtx, type MutationCtx, type QueryCtx } from './_generated/server';
import { components, internal } from './_generated/api';
import type { Doc, Id } from './_generated/dataModel';
import { actAs, actionAuth, checkRunnerId, forbidden, hasAllowance, isSeq, runnerAuth, sha256 } from './lib';
import { closedId, MAX_RUNNER_UPLOAD_BYTES, ownThread } from './sync';
import { isThreadId, type Caller } from './runnerAccess';
import { newClaim, UPLOAD_CLAIM_MS } from './uploads';
import { archiveRoom, archiveTotal, archiveUsageRow, attachIndexParts, bindingStaging, PURGE_SEGMENTS, purgeRetiredSegments, countArchive, DEFAULT_TEXT_LIMIT, dropStaging, expireIndexPart, INDEX_PART_MS, indexRoom, leavingBytes, liveTickets, MAX_REPLACES, PUT_MAX_BYTES, PUT_MAX_PARTS, type Staging, stagingOf, writeStaging, nextCounter, numFor, numOf, discardTextUpload, dropTextFile, holesThrough, isResendOf, MAX_TEXT_LIMIT, MIN_TEXT_LIMIT, RUNNER_ARCHIVE_BYTES, TEXT_TICKET_MS, textCharge, textLimit, withHole } from './archiveFiles';
import { ARCHIVE_FORMAT, MAX_PARTS } from '../runner/src/archive-format';
import { PART_BYTES, readFront, SLOT_BYTES } from '../runner/src/archive-segment';

// A runner's upload URLs an hour (a file is about a megabyte of text, so
// this is far past a busy hour, and a backfill's pace). Every ticket counts
// for its day, whatever became of its file (archiveFiles.ts). Counted in a
// fixed hour by the artifactData component's counter (writeLimits, as
// phone.ts's limits are), one small row, not by reading back the hour's
// tickets: a backfill asks for hundreds, and each ask read them all.
const TEXT_UPLOADS_PER_HOUR = 600;
const textUploadLimits = (runnerId: string) => [{ key: `archiveText:${TEXT_TICKET_MS}:${runnerId}`, max: TEXT_UPLOADS_PER_HOUR, windowMs: TEXT_TICKET_MS }];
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
// owner's to tell); `textTotal` and `limit` (152) say the same for the backfill's
// stop, only to one that may upload, as `total` is.
// `bytes`/`files` are the runner's text; `indexBytes`/`indexFiles` its index.
// `leaving` (textUsage only): what of `total` is on its way out, retired
// segments and this runner's staged parts, which its next put drops.
const usageOut = v.object({ bytes: v.number(), files: v.number(), indexBytes: v.optional(v.number()), indexFiles: v.optional(v.number()), total: v.optional(v.number()), textTotal: v.optional(v.number()), limit: v.optional(v.number()), leaving: v.optional(v.number()), cap: v.number(), allowance: v.number() });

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
  return { bytes: row?.bytes ?? 0, files: row?.files ?? 0, ...index, ...(t ? { total: t.bytes, textTotal: t.textBytes, limit } : {}), cap: allowed ? limit : DEFAULT_TEXT_LIMIT, allowance: !charged ? limit : allowed ? RUNNER_ARCHIVE_BYTES : 0 };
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
    return newTicket(ctx, caller, runnerId, await ticketGate(ctx, runnerId), { kind: 'text', ...(again ? { resend: { threadId: resend.threadId, toSeq: resend.toSeq } } : {}) });
  },
});

type Gate = { site: string; limits: ReturnType<typeof textUploadLimits> };

// Whether the runner may have one more upload URL now: 600 an hour, text
// and index together (one counter row, counted as the ticket is made). A
// refusal throws, so it's asked before a ticket function writes anything.
async function ticketGate(ctx: MutationCtx, runnerId: string): Promise<Gate> {
  const limits = textUploadLimits(runnerId);
  if (!(await ctx.runMutation(components.artifactData.lib.checkWrite, { limits })).ok) throw new ConvexError({ kind: 'rateLimited', message: `This runner has had ${TEXT_UPLOADS_PER_HOUR} archive upload URLs in the last hour; try again later.` });
  const site = process.env.CONVEX_SITE_URL;
  if (!site) throw new ConvexError({ kind: 'config', message: 'CONVEX_SITE_URL is not set' });
  return { site, limits };
}

// A one-use URL on the archive's route, its ticket recorded and counted
// (the gate passed first), whatever becomes of its file. Its row's id too.
async function newTicket(ctx: MutationCtx, caller: Caller, runnerId: string, gate: Gate, fields: Pick<Doc<'archiveUploads'>, 'kind' | 'resend' | 'replaces' | 'put' | 'asked'>, issued?: (id: Id<'archiveUploads'>, at: number) => Promise<void>): Promise<string> {
  const now = Date.now();
  const random = new Uint8Array(24);
  crypto.getRandomValues(random);
  const ticket = Array.from(random, (b) => b.toString(16).padStart(2, '0')).join('');
  const id = await ctx.db.insert('archiveUploads', { ticketHash: await sha256(ticket), runnerId, ...(!caller.owner && caller.keyId ? { keyId: caller.keyId as Doc<'archiveUploads'>['keyId'] } : {}), issuedAt: now, ...fields });
  await issued?.(id, now);
  await ctx.runMutation(components.artifactData.lib.countWrite, { limits: gate.limits });
  return `${gate.site.replace(/\/+$/, '')}/archive/upload?ticket=${ticket}`;
}

const PUT_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * A one-use URL on the archive's route for one part of an index segment
 * (stage 3, piece B; its put is S4's), `bytes` long (at most PART_BYTES),
 * for put `put` (the runner's own name for one try at a put), which will
 * replace `replaces`, live segments of this runner's (none: a segment where
 * there's none); every part of a put names the same. The owner's alone
 * until stage 4. Every check that can refuse comes first, so a refusal
 * writes nothing; then, when the runner's staging record holds another
 * put, that put is dropped (a runner that crashed mid-put starts again at
 * once), and the ticket goes in the record. Refused for now (retryLater)
 * when there's no room by indexRoom's rule: a replacement that doesn't
 * grow always has room.
 */
export const indexUploadUrl = mutation({
  args: { key: v.string(), runnerId: v.string(), bytes: v.number(), replaces: v.array(v.id('archiveSegments')), put: v.string() },
  returns: v.string(),
  handler: async (ctx, { key, runnerId, bytes, replaces, put }) => {
    const caller = await runnerAuth(ctx, key, 'indexUploadUrl');
    await actAs(ctx, caller, runnerId);
    if (!(Number.isSafeInteger(bytes) && bytes > 0 && bytes <= PART_BYTES)) throw new ConvexError({ kind: 'badArgs', message: `an index part's size, 1 to ${PART_BYTES} bytes` });
    if (replaces.length > MAX_REPLACES) throw new ConvexError({ kind: 'badArgs', message: `at most ${MAX_REPLACES} segments replaced` });
    if (!PUT_ID.test(put)) throw new ConvexError({ kind: 'badArgs', message: "a put's name, 1 to 64 letters, digits, - and _" });
    const ids = [...new Set(replaces)].sort();
    const charged = await chargedFor(ctx, caller, runnerId);
    if (charged && (await archiveUsageRow(ctx, runnerId))?.allowed !== true) throw forbidden('upload archive index parts until the main Mac allows it for this runner');
    const gate = await ticketGate(ctx, runnerId);
    const staging = await stagingOf(ctx, runnerId);
    // A record whose tickets have all lapsed, with no part stored, binds
    // nothing: a new ticket rewrites it, whatever it names.
    const bound = bindingStaging(staging, put, Date.now());
    const same = bound !== null;
    if (bound && !sameIds(bound.replaces, ids)) throw new ConvexError({ kind: 'badArgs', message: 'every part of a put names the same segments it replaces' });
    // Room as the record will be: another put's dropped, so none of it counts.
    const room = await indexRoom(ctx, runnerId, bound ?? { tickets: [], parts: [] }, textCharge(bytes), charged, ids, { dropping: same ? null : staging });
    // The same answer for another runner's as for a retired one: nothing of another's is told.
    if (room === 'gone') throw new ConvexError({ kind: 'badArgs', message: "replaces names a segment that isn't a live one of this runner" });
    if (room === 'tooMany') throw new ConvexError({ kind: 'badArgs', message: `a put stages at most ${PUT_MAX_PARTS} parts and ${PUT_MAX_BYTES} bytes` });
    if (room === 'full') throw later('This put has as many parts in flight as it may stage; try again as they arrive or their tickets lapse.');
    if (room === 'later') throw later('No room for the archive index now; a replacement that does not grow always has room.');
    // Nothing below refuses: the drop, then the ticket in the record.
    if (staging && !same) await dropStaging(ctx, staging);
    return newTicket(ctx, caller, runnerId, gate, { kind: 'index', replaces: ids, put, asked: bytes }, async (upload, at) => {
      const cur = await stagingOf(ctx, runnerId);
      const kept = same ? cur : null;
      await writeStaging(ctx, runnerId, cur, { put, replaces: ids, tickets: [...(kept?.tickets ?? []), { upload, asked: bytes, until: at + TEXT_TICKET_MS }], parts: kept?.parts ?? [] });
    });
  },
});

const sameIds = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

// An index ticket's place in its runner's staging record, while it may
// still be used: none once another put's ticket dropped it, it lapsed, or
// it was refused (its claim and finish are refused then, uncounted).
async function stagedTicket(ctx: MutationCtx, row: Doc<'archiveUploads'>) {
  const staging = await stagingOf(ctx, row.runnerId);
  if (!staging || staging.put !== row.put) return null;
  const entry = liveTickets(staging, Date.now()).find((t) => t.upload === row._id);
  return entry ? { staging, entry } : null;
}

// The ticket out of its runner's staging record: refused, or stored as a part (`part`).
async function unstage(ctx: MutationCtx, row: Doc<'archiveUploads'>, staging: Staging, part?: number): Promise<void> {
  await writeStaging(ctx, row.runnerId, staging, {
    ...staging,
    tickets: staging.tickets.filter((t) => t.upload !== row._id),
    parts: part === undefined ? staging.parts : [...staging.parts, { upload: row._id, bytes: part }],
  });
}

// A part with no room: its put can't be finished, so all it staged goes now, not in an hour.
async function dropPut(ctx: MutationCtx, staging: Staging): Promise<void> {
  await dropStaging(ctx, staging);
  await writeStaging(ctx, staging.runnerId, await stagingOf(ctx, staging.runnerId), { ...staging, tickets: [], parts: [] });
}

// Whether the ticket's file fits: an index part by indexRoom (against its
// staging record), text by archiveRoom. False: never.
async function ticketRoom(ctx: MutationCtx, row: Doc<'archiveUploads'>, staging: Staging | null, charge: number, resend: () => Promise<boolean>): Promise<boolean | 'later'> {
  const charged = await ticketCharged(ctx, row);
  if (staging) {
    const room = await indexRoom(ctx, row.runnerId, staging, charge, charged, staging.replaces, { ticket: row._id });
    return room === 'ok' ? true : room === 'later' || room === 'full' ? 'later' : false;
  }
  return (await archiveRoom(ctx, row.runnerId, charge, charged, 1, await resend())) || 'later';
}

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
// An index part (`raw`) isn't looked at as a picture: its bytes are cut
// anywhere in a segment, so any may begin like one, and it's never served by URL.
export const claimTextUpload = internalMutation({
  args: { ticket: v.string() },
  returns: v.union(v.object({ claim: v.string(), raw: v.optional(v.literal(true)) }), v.literal(false), v.literal('later')),
  handler: async (ctx, { ticket }) => {
    const row = await ticketRow(ctx, ticket);
    const now = Date.now();
    if (!row || row.usedAt || row.issuedAt <= now - TEXT_TICKET_MS) return false;
    const index = row.kind === 'index';
    // An index ticket its runner's staging record no longer holds: refused, nothing written.
    const staged = index ? await stagedTicket(ctx, row) : null;
    if (index && !staged) return false;
    const claim = newClaim();
    await ctx.db.patch('archiveUploads', row._id, { usedAt: now, claim });
    const room = await ticketRoom(ctx, row, staged?.staging ?? null, textCharge(index ? (row.asked ?? 0) : 0), () => ticketResend(ctx, row));
    if (room !== true) {
      await ctx.db.patch('archiveUploads', row._id, { claim: undefined });
      if (staged) await dropPut(ctx, staged.staging);
      return room;
    }
    // Claimed: in flight now until the claim's own time is up.
    if (staged) await writeStaging(ctx, row.runnerId, staged.staging, { ...staged.staging, tickets: staged.staging.tickets.map((t) => (t.upload === row._id ? { ...t, until: now + UPLOAD_CLAIM_MS } : t)) });
    return { claim, ...(index ? { raw: true as const } : {}) };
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
    const index = row.kind === 'index';
    // An index part of a ticket its runner's staging record still holds
    // (not dropped by another put's, nor lapsed), no bigger than it asked.
    const staged = index ? await stagedTicket(ctx, row) : null;
    if (index && !staged) return false;
    if (!storageId || !(bytes > 0) || bytes > (index ? Math.min(PART_BYTES, row.asked ?? 0) : MAX_RUNNER_UPLOAD_BYTES)) {
      if (staged) await unstage(ctx, row, staged.staging);
      return false;
    }
    const resend = !index && (await ticketResend(ctx, row));
    const room = await ticketRoom(ctx, row, staged?.staging ?? null, textCharge(bytes), async () => resend);
    if (room !== true) {
      if (staged) await dropPut(ctx, staged.staging);
      return room;
    }
    const now = Date.now();
    await ctx.db.patch('archiveUploads', row._id, { storageId, bytes, ...(index ? { expireAt: now + INDEX_PART_MS } : {}) });
    if (staged) await unstage(ctx, row, staged.staging, textCharge(bytes));
    await countArchive(ctx, row.runnerId, row.kind ?? 'text', textCharge(bytes), 1);
    // Past the limit only to be named at once: never parked there a day.
    if (resend) await ctx.scheduler.runAfter(TEXT_TICKET_MS, internal.archive.expireResend, { id: row._id });
    // An index part not in a segment within the hour goes then (pruneFiles too, if this never runs).
    if (index) await ctx.scheduler.runAfter(INDEX_PART_MS, internal.archive.expireIndexUpload, { id: row._id });
    // The put's hour runs from its newest part: its other stored parts (at
    // most 7) wait as long, so a slow upload of many parts can still be put.
    // Their own scheduled expiry, now early, runs again at the new time.
    if (staged) {
      for (const p of staged.staging.parts) {
        const u = await ctx.db.get('archiveUploads', p.upload);
        if (u?.expireAt !== undefined && u.expireAt < now + INDEX_PART_MS) await ctx.db.patch('archiveUploads', u._id, { expireAt: now + INDEX_PART_MS });
      }
    }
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

// An index part's hour up: deleted and given back unless a segment names it
// (archiveFiles.ts expireIndexPart). Run a little before its time (the
// scheduler's clock and this one's apart), it runs again at that time
// rather than leave the part to the sweep.
export const expireIndexUpload = internalMutation({
  args: { id: v.id('archiveUploads') },
  returns: v.null(),
  handler: async (ctx, { id }) => {
    const u = await ctx.db.get('archiveUploads', id);
    const now = Date.now();
    if (u?.expireAt !== undefined && u.expireAt > now) await ctx.scheduler.runAfter(u.expireAt - now, internal.archive.expireIndexUpload, { id });
    else if (u) await expireIndexPart(ctx, u, now);
    return null;
  },
});

// Retired segments whose 30 s are up, purged whole (archiveFiles.ts
// purgeRetiredSegments), PURGE_SEGMENTS a run: a full run goes again at
// once. Scheduled by each put that retires, for `due`, the time it gave its
// segments; run a little before it (the scheduler's clock and this one's
// apart), it runs again at that time rather than leave them to the sweep,
// as expireIndexUpload does. A run leaves at most one job in its place, and
// a put's job only ever moves to its own `due`: ten puts in a row leave at
// most ten jobs, each gone once its time has passed and no batch is full.
// sync.ts pruneFiles behind it.
export const purgeRetired = internalMutation({
  args: { due: v.number() },
  returns: v.number(),
  handler: async (ctx, { due }) => {
    // One reading of the clock for both what's due and whether this run was early.
    const now = Date.now();
    const n = await purgeRetiredSegments(ctx, PURGE_SEGMENTS, now);
    if (n.full) await ctx.scheduler.runAfter(0, internal.archive.purgeRetired, { due });
    else if (due > now) await ctx.scheduler.runAfter(due - now, internal.archive.purgeRetired, { due });
    return n.segments;
  },
});

// ---- index segments: the live set and the put (stage 3, piece B's S4a;
// docs/archive-search-plan.md). Nothing calls these before the runner's
// build does (S6).

// A replaced segment stays readable this long after its put, for a search
// that read the live set just before; then it's purged (S4p).
export const RETIRE_MS = 30_000;
// The most live segments liveSegments answers with: about 12 periods a year
// and a few, so decades. Past it `more` says so, never a short list.
export const MAX_LIVE = 512;

// A runner's live segments whose t0 lies in [t0, t1) (t1 null: no end), in t0 order.
function liveIn(ctx: QueryCtx | MutationCtx, runnerId: string, t0: number, t1: number | null) {
  return ctx.db.query('archiveSegments').withIndex('by_runner_retire_t0', (q) => {
    const from = q.eq('runnerId', runnerId).eq('retireAt', undefined).gte('t0', t0);
    return t1 === null ? from : from.lt('t0', t1);
  });
}

const segmentOut = v.object({ id: v.id('archiveSegments'), t0: v.number(), t1: v.union(v.number(), v.null()), builtRev: v.number(), buildSeq: v.number(), parts: v.number(), bytes: v.number(), at: v.number() });

/**
 * The runner's live segments (not retired), in t0 order, at most MAX_LIVE;
 * `more` when there are more (the runner builds nothing then). What a put's
 * `replaces` is planned from.
 */
export const liveSegments = query({
  args: { key: v.string(), runnerId: v.string() },
  returns: v.object({ segments: v.array(segmentOut), more: v.boolean() }),
  handler: async (ctx, { key, runnerId }) => {
    const caller = await runnerAuth(ctx, key, 'liveSegments');
    await actAs(ctx, caller, runnerId);
    const rows = await liveIn(ctx, runnerId, 0, null).take(MAX_LIVE + 1);
    return { segments: rows.slice(0, MAX_LIVE).map((s) => ({ id: s._id, t0: s.t0, t1: s.t1, builtRev: s.builtRev, buildSeq: s.buildSeq, parts: s.parts, bytes: s.bytes, at: s.at })), more: rows.length > MAX_LIVE };
  },
});

const spanArg = v.object({ t0: v.number(), t1: v.union(v.number(), v.null()) });
const segmentArg = v.object({ builtRev: v.number(), buildSeq: v.number(), parts: v.array(v.id('_storage')) });
const putArgs = { key: v.string(), runnerId: v.string(), put: v.string(), span: spanArg, replaces: v.array(v.id('archiveSegments')), segment: v.optional(segmentArg) };
const frontArg = v.object({ format: v.number(), tokenizer: v.string(), rules: v.number(), seed: v.number(), docs: v.number(), tokens: v.number(), slots: v.number(), postingsStart: v.number(), bytes: v.number() });
type PutArgs = { key: string; runnerId: string; put: string; span: { t0: number; t1: number | null }; replaces: Id<'archiveSegments'>[]; segment?: { builtRev: number; buildSeq: number; parts: Id<'_storage'>[] } };
type PutRefusal = 'stale' | 'gone' | 'front' | 'tooMany' | 'badArgs' | 'forbidden';
const refusedOut = v.object({ refused: v.union(v.literal('stale'), v.literal('gone'), v.literal('front'), v.literal('tooMany'), v.literal('badArgs'), v.literal('forbidden')), message: v.string() });
const checkedOut = v.union(
  refusedOut,
  v.object({ again: v.id('archiveSegments') }),
  // The parts' uploads in part order, part 0's file, and the sum of their sizes as stored.
  v.object({ uploads: v.array(v.id('archiveUploads')), part0: v.optional(v.id('_storage')), raw: v.number(), charge: v.number(), replaces: v.array(v.id('archiveSegments')) }),
);
type Checked = { refused: PutRefusal; message: string } | { again: Id<'archiveSegments'> } | { uploads: Id<'archiveUploads'>[]; part0?: Id<'_storage'>; raw: number; charge: number; replaces: Id<'archiveSegments'>[] };
const whole = (n: number) => Number.isSafeInteger(n) && n >= 0;
const refuse = (refused: PutRefusal, message: string) => ({ refused, message });

/**
 * Every check of a put that Convex can make (putSegment's step 2, run again
 * by its commit): the refusal, the segment again (an answer lost, the same
 * put already in), or what the commit will write. Sizes come from the
 * upload rows, never the call.
 */
async function checkPut(ctx: QueryCtx | MutationCtx, a: PutArgs): Promise<Checked> {
  const caller = await runnerAuth(ctx, a.key, 'putSegment');
  await actAs(ctx, caller, a.runnerId);
  const { runnerId, put, span, segment } = a;
  const ids = [...new Set(a.replaces)].sort();
  if (!PUT_ID.test(put)) return refuse('badArgs', "a put's name, 1 to 64 letters, digits, - and _");
  if (!whole(span.t0) || (span.t1 !== null && !(whole(span.t1) && span.t1 > span.t0))) return refuse('badArgs', 'a span is whole ms, t0 ≥ 0 and t1 after it (or null)');
  if (ids.length !== a.replaces.length || ids.length > MAX_REPLACES) return refuse('badArgs', `at most ${MAX_REPLACES} segments replaced, each once`);
  if (segment && !(whole(segment.builtRev) && whole(segment.buildSeq))) return refuse('badArgs', 'builtRev and buildSeq are whole numbers');
  if (segment && !(segment.parts.length >= 1 && segment.parts.length <= PUT_MAX_PARTS && new Set(segment.parts).size === segment.parts.length)) return refuse('badArgs', `a segment is 1 to ${PUT_MAX_PARTS} parts, each once`);
  // The same put already in (its answer lost): its segment, retired since
  // or not, when everything the call says is what it was put with. Part 0
  // in a segment of this put that differs in anything is no retry: refused.
  // (In another runner's or put's, it's no part of this put: `gone` below.)
  if (segment) {
    const file = await ctx.db.query('archiveSegmentFiles').withIndex('by_storageId', (q) => q.eq('storageId', segment.parts[0]!)).first();
    const seg = file && file.part === 0 ? await ctx.db.get('archiveSegments', file.segmentId) : null;
    if (seg && seg.runnerId === runnerId && seg.put === put) {
      const files = await ctx.db.query('archiveSegmentFiles').withIndex('by_segment', (q) => q.eq('segmentId', seg._id)).take(PUT_MAX_PARTS + 1);
      const same = sameIds(seg.replaces, ids) && seg.t0 === span.t0 && seg.t1 === span.t1 && seg.builtRev === segment.builtRev && seg.buildSeq === segment.buildSeq && seg.parts === segment.parts.length && files.length === segment.parts.length && files.every((f, i) => f.part === i && f.storageId === segment.parts[i]);
      if (!same) return refuse('badArgs', 'this put is already in, with other parts, span, build or replaces');
      return { again: seg._id };
    }
  }
  // The parts: all of the put's stored parts in the runner's staging record
  // (one that binds the name: a record of lapsed tickets alone binds nothing).
  const mine = bindingStaging(await stagingOf(ctx, runnerId), put, Date.now());
  if (mine && !sameIds(mine.replaces, ids)) return refuse('badArgs', 'a put replaces the segments its parts named');
  const stored = new Map<string, Doc<'archiveUploads'>>();
  for (const p of mine?.parts ?? []) {
    const u = await ctx.db.get('archiveUploads', p.upload);
    if (u?.storageId && !u.attachedAt) stored.set(u.storageId, u);
  }
  const uploads: Doc<'archiveUploads'>[] = [];
  for (const sid of segment?.parts ?? []) {
    const u = stored.get(sid);
    if (!u) return refuse('gone', 'a part is not one of this put’s stored parts (another’s, dropped, expired or attached)');
    uploads.push(u);
  }
  // A stored part not named: an upload whose answer was lost, then sent
  // again. Nothing here can tell which copy is the one to keep, so the put
  // goes and the runner starts afresh (keys.md). A put that only retires
  // stores nothing: parts under it are a runner breaking the contract, to be
  // stopped, not sent round a replan.
  if (uploads.length !== (mine?.parts.length ?? 0)) {
    if (!segment) return refuse('badArgs', 'a put with no segment stores no parts');
    return refuse('gone', 'a part this put stored is not named (an upload whose answer was lost?): put again under a new name');
  }
  let raw = 0;
  for (const [i, u] of uploads.entries()) {
    const bytes = u.bytes ?? 0;
    const last = i === uploads.length - 1;
    if (last ? !(bytes >= 1 && bytes <= PART_BYTES) : bytes !== PART_BYTES) return refuse('badArgs', `every part but the last is ${PART_BYTES} bytes, in order`);
    raw += bytes;
  }
  if (raw > PUT_MAX_BYTES) return refuse('badArgs', `a segment is at most ${PUT_MAX_BYTES} bytes`);
  // Part 0 holds the front whole: a shorter one is no segment's, whatever a read of it says.
  if (uploads.length && (uploads[0]!.bytes ?? 0) < SLOT_BYTES) return refuse('front', `part 0 is under ${SLOT_BYTES} bytes, too short to hold a segment's front`);
  // The compare-and-swap: replaces is exactly the live segments starting in the span.
  const live = await liveIn(ctx, runnerId, span.t0, span.t1).take(MAX_REPLACES + 1);
  if (live.length > MAX_REPLACES) return refuse('tooMany', `more than ${MAX_REPLACES} live segments start in the span`);
  if (!sameIds(live.map((s) => s._id).sort(), ids)) return refuse('stale', 'replaces is not the live segments starting in the span now');
  if ((await chargedFor(ctx, caller, runnerId)) && (await archiveUsageRow(ctx, runnerId))?.allowed !== true) return refuse('forbidden', 'put archive index segments until the main Mac allows it for this runner');
  if (segment) {
    const rev = await ctx.db.query('archiveCounters').withIndex('by_name', (q) => q.eq('name', 'rev')).unique();
    if (segment.builtRev > (rev?.value ?? 0)) return refuse('badArgs', 'builtRev is past the archive’s revision');
  }
  return { uploads: uploads.map((u) => u._id), ...(segment ? { part0: segment.parts[0]! } : {}), raw, charge: uploads.reduce((n, u) => n + textCharge(u.bytes ?? 0), 0), replaces: ids };
}

// A refused put's stored parts deleted and given back, and its record gone (nothing, once another put holds the record).
async function discardPut(ctx: MutationCtx, runnerId: string, put: string): Promise<void> {
  const staging = await stagingOf(ctx, runnerId);
  if (staging?.put !== put) return;
  await dropStaging(ctx, staging);
  const left = await stagingOf(ctx, runnerId);
  if (left) await ctx.db.delete('archiveStaging', left._id);
}

export const putCheck = internalQuery({ args: putArgs, returns: checkedOut, handler: (ctx, a) => checkPut(ctx, a) });

export const putDiscard = internalMutation({
  args: { runnerId: v.string(), put: v.string() },
  returns: v.null(),
  handler: async (ctx, { runnerId, put }) => {
    await discardPut(ctx, runnerId, put);
    return null;
  },
});

const putOut = v.union(v.object({ ok: v.literal(true), id: v.optional(v.id('archiveSegments')) }), refusedOut);

/**
 * The put's commit: every check again (the action is no transaction), then
 * the segment, its parts attached (archiveFiles.ts attachIndexParts: the
 * staging record goes with them), and what it replaces retired, RETIRE_MS
 * on. No room check: the parts were counted as they were stored, and a
 * retired segment stays counted until it's purged. A refusal discards the
 * put in the same mutation.
 */
export const putCommit = internalMutation({
  args: { ...putArgs, front: v.optional(frontArg), raw: v.number() },
  returns: putOut,
  handler: async (ctx, { front, raw, ...a }) => {
    const c = await checkPut(ctx, a);
    if ('again' in c) return { ok: true as const, id: c.again };
    const refused = 'refused' in c ? c : raw !== c.raw || Boolean(a.segment) !== Boolean(front) ? refuse('front', 'the parts changed since the front was read') : null;
    if (refused) {
      await discardPut(ctx, a.runnerId, a.put);
      return refused;
    }
    const ok = c as Exclude<Checked, { refused: PutRefusal } | { again: Id<'archiveSegments'> }>;
    const now = Date.now();
    let id: Id<'archiveSegments'> | undefined;
    if (a.segment && front) {
      id = await ctx.db.insert('archiveSegments', { runnerId: a.runnerId, put: a.put, replaces: ok.replaces, t0: a.span.t0, t1: a.span.t1, builtRev: a.segment.builtRev, buildSeq: a.segment.buildSeq, parts: ok.uploads.length, bytes: ok.charge, at: now, front });
      await attachIndexParts(ctx, a.runnerId, a.put, ok.uploads, id);
    }
    for (const r of ok.replaces) await ctx.db.patch('archiveSegments', r, { retireAt: now + RETIRE_MS });
    if (ok.replaces.length) await ctx.scheduler.runAfter(RETIRE_MS, internal.archive.purgeRetired, { due: now + RETIRE_MS });
    // A retire-only put's tickets (none should be): gone with it.
    const left = await stagingOf(ctx, a.runnerId);
    if (left?.put === a.put) await ctx.db.delete('archiveStaging', left._id);
    return { ok: true as const, ...(id ? { id } : {}) };
  },
});

// Part 0's front, or why not. One ranged read of its first SLOT_BYTES, its
// header read as a segment's (archive-segment.ts readFront) and held to what
// Convex knows.
// - `transient`: the read itself failed (the fetch threw, 5xx, 429, any
//   status but 200, 206, 404 and 410, or fewer than SLOT_BYTES came: the
//   check knows part 0 holds that many, so it's a bad transfer). Nothing is
//   known of the bytes: the same put may be tried again as it is.
// - `missing`: no file (no URL, 404 or 410). The check just saw it stored,
//   so something took it since: putSegment asks the check again.
// - Otherwise the bytes aren't a segment's, or aren't this put's.
type Front = { front: Infer<typeof frontArg> } | { why: string; transient?: true; missing?: true };
async function frontOf(ctx: ActionCtx, a: PutArgs, part0: Id<'_storage'>, raw: number): Promise<Front> {
  const url = await ctx.storage.getUrl(part0);
  if (!url) return { why: 'part 0 is gone', missing: true };
  let body: Uint8Array;
  try {
    const res = await fetch(url, { headers: { Range: `bytes=0-${SLOT_BYTES - 1}` } });
    try {
      if (res.status === 404 || res.status === 410) return { why: `part 0's read answered ${res.status}`, missing: true };
      if (res.status !== 206 && res.status !== 200) return { why: `part 0's read answered ${res.status}`, transient: true };
      // The first SLOT_BYTES, whatever the body (a 200 is the whole part; a
      // 206 a backend sends a little long is read the same).
      body = await firstBytes(res, SLOT_BYTES);
      if (body.length < SLOT_BYTES) return { why: `part 0's read gave ${body.length} bytes`, transient: true };
    } finally {
      // Never left open, whichever way it ends (cancelling a read one is a no-op).
      await res.body?.cancel().catch(() => undefined);
    }
  } catch (e) {
    return { why: `part 0's read failed: ${e instanceof Error ? e.message : String(e)}`, transient: true };
  }
  let h: ReturnType<typeof readFront>;
  try {
    h = readFront(body);
  } catch (e) {
    return { why: e instanceof Error ? e.message : String(e) };
  }
  const seg = a.segment!;
  if (h.runnerId !== a.runnerId) return { why: "the front is another runner's" };
  if (h.t0 !== a.span.t0 || h.t1 !== a.span.t1) return { why: "the front's period isn't the span" };
  if (h.builtRev !== seg.builtRev || h.buildSeq !== seg.buildSeq) return { why: "the front's builtRev or buildSeq isn't the put's" };
  if (h.bytes !== raw || Math.ceil(h.bytes / PART_BYTES) !== seg.parts.length) return { why: "the front's size isn't its parts'" };
  return { front: { format: h.format, tokenizer: h.tokenizer, rules: h.rules, seed: h.seed, docs: h.docs, tokens: h.tokens, slots: h.slots, postingsStart: h.postingsStart, bytes: h.bytes } };
}

// A response body's first `max` bytes (fewer if it ends first), the rest
// never read: the stream is cancelled. A runtime that gives no stream: the
// whole body, cut.
async function firstBytes(res: Response, max: number): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array(await res.arrayBuffer()).subarray(0, max);
  const out = new Uint8Array(max);
  let n = 0;
  const reader = res.body.getReader();
  try {
    while (n < max) {
      const { done, value } = await reader.read();
      if (done) break;
      const take = Math.min(value.length, max - n);
      out.set(value.subarray(0, take), n);
      n += take;
    }
  } finally {
    // Let go of the stream too, so the caller's res.body.cancel() works on it.
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  return out.subarray(0, n);
}

/**
 * One put of the runner's index (stage 3, piece B): at most one segment,
 * `segment`'s parts (all of put `put`'s stored parts, in order) covering
 * `span`, replacing `replaces`, which must be exactly the runner's live
 * segments whose t0 lies in the span (a compare-and-swap: otherwise
 * `stale`). With no `segment` it only retires. Checked (putCheck), part 0's
 * front read and held to the call, then committed (putCommit), which
 * checks everything again. `{ ok, id }`, the same again for a put already
 * in; or refused, the put's parts discarded: `stale`, `gone` (a part no
 * longer the put's), `front`, `tooMany` (over MAX_REPLACES live in the
 * span), `badArgs`. A charged runner not allowed is thrown `forbidden`, as
 * indexUploadUrl does. Thrown `retryLater` (or anything else thrown, a
 * timeout too): nothing of the put was discarded, so the same put is tried
 * again. Owner only until stage 4 (docs/protocol/keys.md says what each
 * answer asks of the runner).
 */
export const putSegment = action({
  args: putArgs,
  returns: v.union(v.object({ ok: v.literal(true), id: v.optional(v.id('archiveSegments')) }), v.object({ refused: v.union(v.literal('stale'), v.literal('gone'), v.literal('front'), v.literal('tooMany'), v.literal('badArgs')), message: v.string() })),
  handler: async (ctx, a): Promise<{ ok: true; id?: Id<'archiveSegments'> } | { refused: Exclude<PutRefusal, 'forbidden'>; message: string }> => {
    const { key } = a;
    await actionAuth(ctx, key, 'putSegment');
    const out = async (r: { refused: PutRefusal; message: string } | { ok: true; id?: Id<'archiveSegments'> }) => {
      if ('refused' in r && r.refused === 'forbidden') throw forbidden(r.message);
      return r as { ok: true; id?: Id<'archiveSegments'> } | { refused: Exclude<PutRefusal, 'forbidden'>; message: string };
    };
    const c: Checked = await ctx.runQuery(internal.archive.putCheck, a);
    if ('again' in c) return { ok: true as const, id: c.again };
    if ('refused' in c) {
      await ctx.runMutation(internal.archive.putDiscard, { runnerId: a.runnerId, put: a.put });
      return out(c);
    }
    let front: Infer<typeof frontArg> | undefined;
    if (c.part0) {
      const f = await frontOf(ctx, a, c.part0, c.raw);
      // A read that failed says nothing of the parts: kept as they are (their
      // hour still runs), for the same put to be tried again.
      if ('why' in f && f.transient) throw later(`Part 0's front couldn't be read (${f.why}); call putSegment again with the same put.`);
      // Its file gone since the check (expired, dropped by another put, or
      // the same put committed by another call): what the check says now,
      // and `gone` if it still sees nothing wrong. Never `front`.
      if ('why' in f && f.missing) {
        const now: Checked = await ctx.runQuery(internal.archive.putCheck, a);
        if ('again' in now) return { ok: true as const, id: now.again };
        await ctx.runMutation(internal.archive.putDiscard, { runnerId: a.runnerId, put: a.put });
        return out('refused' in now ? now : { refused: 'gone', message: `part 0 is gone (${f.why})` });
      }
      if ('why' in f) {
        await ctx.runMutation(internal.archive.putDiscard, { runnerId: a.runnerId, put: a.put });
        return { refused: 'front' as const, message: f.why };
      }
      front = f.front;
    }
    return out(await ctx.runMutation(internal.archive.putCommit, { ...a, raw: c.raw, ...(front ? { front } : {}) }));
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
      if (u && u.runnerId === runnerId) await discardTextUpload(ctx, u);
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
    const usage = await usageOf(ctx, runnerId, await chargedFor(ctx, caller, runnerId));
    if (usage.total === undefined) return usage;
    const staged = (await stagingOf(ctx, runnerId))?.parts ?? [];
    return { ...usage, leaving: (await leavingBytes(ctx)) + staged.reduce((n, p) => n + p.bytes, 0) };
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

const limitsOut = v.object({ text: v.number(), isDefault: v.boolean(), textTotal: v.number(), indexTotal: v.optional(v.number()), min: v.number(), max: v.number() });

async function limitsOf(ctx: QueryCtx | MutationCtx) {
  const row = await ctx.db.query('archiveSettings').first();
  const t = await archiveTotal(ctx);
  return { text: row?.textLimit ?? DEFAULT_TEXT_LIMIT, isDefault: !row, textTotal: t.textBytes, indexTotal: t.bytes - t.textBytes, min: MIN_TEXT_LIMIT, max: MAX_TEXT_LIMIT };
}

/** The archive's limits (API 152), and how much text and index it holds: the owner's to see (`tb archive limits`). */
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
