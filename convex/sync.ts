import { matchesScheduleAuthority, storedScheduleAuthority } from '../runner/src/schedule-authority';
import { keepBackupChoices } from './poolBackups';
import { boundedReviewResult } from './reviewResult';
// What the runner writes (runner/src/sync.ts). Every mutation carries the
// runner key (lib.ts). Rows are current state, so writing the same thing
// twice is harmless, and a runner that was offline writes each changed
// row once when it's back.
import { ConvexError, v, type GenericValidator, type Infer } from 'convex/values';
import { internalMutation, internalQuery, mutation, query, type MutationCtx, type QueryCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { cloudPlace, type CloudPlace } from './cloudControl';
import { internal } from './_generated/api';
import { mailReply, messageButton, NOTE_CARD_KINDS, noteCardSent, type NoteCardKind, projectTask, taskActivityItem, taskActivityPage, resetHint, runnerDefaults, screenKept, taskBadgeValidator, taskBadgesValidator, TASK_BADGES_MAX, TASK_BADGE_VIEW_MAX, agentFinishedValidator, AGENT_FINISHED_MAX, threadFields, updateFailedValidator, usagePool, usageResets, userPrefsPatch, userPrefsSnapshot, views } from './schema';
import { API_VERSION } from './version';
import { badProjectTask, MAX_TASK_BYTES_PER_RUNNER, MAX_TASKS_PER_CALL, MAX_TASKS_PER_RUNNER, TASK_DOC_MAX, taskBytes } from '../runner/src/project-task-limits';
import { endpointProblem } from './webPushEndpoint';
import { artifactAccessRequest, clear, cloudHost, command, machines } from './machines';
import { senderGone } from './commandSender';
import { CLEAR_RETRY_MS, clearStateFrom } from './clearStates';
import { steppingFor } from './stepping';
import { COMMAND_KEEP_MS as KEEP_MS, TAKEN_LEASE_MS as LEASE_MS } from './commandMachine';
import { actAs, checkRunnerId, withoutCredentials, forbidden, hasAllowance, hasLiveKey, ownerFenced, SHARE_REKEY_DONE, SHARE_REKEY_STALE_MS, SHARE_REKEY_STARTED, isSeq, pageLimit, PRESENCE_FRESH_MS, presentAt, readRunnerOrder, readStarredModels, readUserPrefs, runnerAuth, runnerStatsRows, saveRunnerOrder, saveStarredModels, saveUserPrefs, sha256, watchRunnersFor, boxOfRunner, MACHINE_ID } from './lib';
import { scrubDoc, scrubEveryString, SCRUB_RULES_VERSION, HELD_BACK } from './redaction';
import { dropHead, seedHeads, syncHead, syncHeads } from './projectHeads';
import { dropNotes, putNotes, syncNotes } from './projectNotes';
import { badRunnerStats, cutBytes, docBytes, fitUsage, holdReviewNumbers, holdThreadTimes, impossibleUsage, isIsoTime, LOGIN_EMAIL, LOGIN_PROVIDER, loginKey, isThreadId, mayClaim, NAME_CHARS, mayFinish, mayTake, mayTouch, mayUseStorage, mayWrite, nameSkeleton, webLinksOnly, normalName, ownThreadOnly, SCHEDULE_ID, utf8Bytes, wholeIn, type Caller, type UsageDoc } from './runnerAccess';
import { dropWake, seedWakes, syncWake } from './wakes';
import { badMemoryFile, batchBytes, bumpOfferCount, clearMemoryAccess, findMemoryAccess, MAX_BATCH_BYTES, MAX_MEMORY_BATCH, MAX_OFFERS_PER_RUNNER, memoryAfter, offerCount, OFFER_PAGE, putMemoryFiles } from './memorySync';
import { pushFailing, pushOff } from './pushHealth';
import { archiveSoon } from './boxHooks';
import { UPLOAD_CLAIM_MS, newClaim } from './uploads';
import { cleanReply, shownWords } from '../runner/src/mail-reply';
import { clearArchiveAllowed, discardTextUpload, dropNum, dropTextFile, expireIndexParts, pruneTextUploads, PURGE_SEGMENTS, purgeRetiredSegments, purgeSegment, PUT_MAX_PARTS } from './archiveFiles';
import { issueToken as makeToken, issuePairingCode as makePairingCode, listTokens as allTokens, revokeToken as revokeOne, tokenInfo, tokenKind, MAX_DAYS } from './tokens';
import {
  ACCESS_REQUEST_LIMITS,
  artifactAccessRequestItem,
  artifactAccessResolveAction,
  artifactAccessResolveResult,
  artifactChange,
  artifactDataRequest,
  artifactDataReadResponse,
  artifactDataResponse,
  artifactManageResult,
  artifactTableSpec,
  artifactVisibility,
  consumeViewTicket,
  consumeViewTicketAndMintDataToken,
  countArtifactRead as countArtifactDataRead,
  issueViewTicket,
  listPendingArtifactAccessRequests,
  manageArtifact as manageHostedArtifact,
  readArtifactAccessStatus,
  readArtifactDataHttp,
  readArtifactTables,
  readArtifactVisibility,
  openHostedPage,
  readOwnerPreview,
  requestArtifactAccess as createArtifactAccessRequest,
  resolveArtifactAccessRequest as settleArtifactAccessRequest,
  runArtifactData,
  runArtifactDataHttp,
  watchArtifactTables,
  artifactListItem,
  listArtifacts,
} from './artifacts';

export const manageArtifact = mutation({
  args: { key: v.string(), source: v.string(), change: artifactChange },
  returns: artifactManageResult,
  handler: async (ctx, { key, source, change }) => {
    const caller = await runnerAuth(ctx, key, 'manageArtifact');
    return manageHostedArtifact(ctx, source, change, {
      attachStorage: (storageId) => mustMayUseStorage(ctx, caller, storageId),
      freeStorage: (storageId) => freeStorage(ctx, caller, storageId),
    });
  },
});

export const artifactData = mutation({
  args: { key: v.string(), slug: v.string(), req: artifactDataRequest },
  returns: artifactDataResponse,
  handler: async (ctx, { key, slug, req }) => {
    await runnerAuth(ctx, key, 'artifactData');
    return runArtifactData(ctx, { slug, isOwner: true, req });
  },
});

// The owner's runner follows this while a page's Data view is open in the
// app (API 125), and tells the app to read the rows again when it changes.
export const artifactDataWatch = query({
  args: { key: v.string(), slug: v.string() },
  returns: v.array(v.object({ id: v.string(), rows: v.number(), version: v.number(), specAt: v.number() })),
  handler: async (ctx, { key, slug }) => {
    await runnerAuth(ctx, key, 'artifactDataWatch');
    return watchArtifactTables(ctx, slug);
  },
});

export const hostedArtifact = internalMutation({
  args: { slug: v.string(), ticket: v.optional(v.string()), owner: v.optional(v.boolean()) },
  returns: v.union(
    v.null(),
    v.object({ gate: artifactVisibility }),
    v.object({
      title: v.string(),
      html: v.optional(v.string()),
      dataToken: v.optional(v.string()),
      storageId: v.optional(v.id('_storage')),
      visibility: artifactVisibility,
      previewVersion: v.optional(v.number()),
      hasTables: v.optional(v.boolean()),
    }),
  ),
  handler: (ctx, { slug, ticket, owner }) => openHostedPage(ctx, slug, ticket, owner),
});

export const artifactTablesForViewer = internalQuery({
  args: { slug: v.string() },
  returns: v.array(artifactTableSpec),
  handler: (ctx, { slug }) => readArtifactTables(ctx, slug),
});

export const issueArtifactView = internalMutation({
  args: { token: v.string(), slug: v.string(), source: v.optional(v.string()) },
  returns: v.union(
    v.object({ ok: v.literal(true), ticket: v.string() }),
    v.object({ ok: v.literal(false), status: v.union(v.literal(401), v.literal(404)) }),
    v.object({ ok: v.literal(false), status: v.literal(429), retryAfterMs: v.number() }),
  ),
  handler: (ctx, { token, slug, source }) => issueViewTicket(ctx, token, slug, source),
});

export const consumeArtifactView = internalMutation({
  args: { ticket: v.string(), slug: v.string() },
  returns: v.boolean(),
  handler: (ctx, { ticket, slug }) => consumeViewTicket(ctx, ticket, slug),
});

export const consumeArtifactViewWithData = internalMutation({
  args: { ticket: v.string(), slug: v.string(), mintDataToken: v.boolean() },
  returns: v.object({ allowed: v.boolean(), dataToken: v.optional(v.string()) }),
  handler: (ctx, { ticket, slug, mintDataToken }) =>
    consumeViewTicketAndMintDataToken(ctx, ticket, slug, mintDataToken),
});

export const artifactDataHttpRead = internalQuery({
  args: { slug: v.string(), token: v.optional(v.string()), source: v.optional(v.string()), req: artifactDataRequest },
  returns: artifactDataReadResponse,
  handler: (ctx, { slug, token, source, req }) => readArtifactDataHttp(ctx, { slug, token, source, req }),
});

// One read in READ_SAMPLE through the data URL, counted for all of them.
export const countArtifactRead = internalMutation({
  args: { slug: v.string(), source: v.optional(v.string()), counted: v.union(v.literal('owner'), v.literal('visitor')) },
  returns: v.null(),
  handler: (ctx, args) => countArtifactDataRead(ctx, args),
});

export const artifactDataHttp = internalMutation({
  args: { slug: v.string(), token: v.optional(v.string()), source: v.optional(v.string()), req: artifactDataRequest },
  returns: artifactDataResponse,
  handler: (ctx, { slug, token, source, req }) => runArtifactDataHttp(ctx, { slug, token, source, req }),
});

export const requestArtifactAccess = internalMutation({
  args: { slug: v.string(), name: v.optional(v.string()), source: v.optional(v.string()) },
  returns: v.union(
    v.object({ ok: v.literal(true), status: v.literal(200), state: v.union(v.literal('public'), v.literal('pending')) }),
    v.object({ ok: v.literal(false), status: v.union(v.literal(404), v.literal(429)), error: v.string() }),
  ),
  handler: (ctx, args) => createArtifactAccessRequest(ctx, args),
});

export const artifactAccessStatus = internalQuery({
  args: { slug: v.string() },
  returns: v.object({ exists: v.boolean(), isPublic: v.boolean() }),
  handler: (ctx, { slug }) => readArtifactAccessStatus(ctx, slug),
});

export const artifactAccessRequests = query({
  args: { key: v.string() },
  returns: v.array(artifactAccessRequestItem),
  handler: async (ctx, { key }) => {
    await runnerAuth(ctx, key, 'artifactAccessRequests');
    return listPendingArtifactAccessRequests(ctx);
  },
});

// The owner's Live pages list (API 137): every hosted page's title, link,
// visibility and path hash, read by the owner's runner when it starts or
// the list is refreshed. Not the pages themselves.
export const artifactsList = query({
  args: { key: v.string() },
  returns: v.array(artifactListItem),
  handler: async (ctx, { key }) => {
    await runnerAuth(ctx, key, 'artifactsList');
    return listArtifacts(ctx);
  },
});

// Fetch one page on selection. File storage keeps large pages out of the query.
export const artifactPreview = query({
  args: { key: v.string(), slug: v.string() },
  returns: v.union(v.null(), v.object({ html: v.string() }), v.object({ download: v.string() })),
  handler: async (ctx, { key, slug }) => {
    await runnerAuth(ctx, key, 'artifactPreview');
    return readOwnerPreview(ctx, slug);
  },
});

export const artifactVisibilityOf = query({
  args: { key: v.string(), slug: v.string() },
  returns: v.union(artifactVisibility, v.null()),
  handler: async (ctx, { key, slug }) => {
    await runnerAuth(ctx, key, 'artifactVisibilityOf');
    return readArtifactVisibility(ctx, slug);
  },
});

export const resolveArtifactAccessRequest = mutation({
  args: { key: v.string(), id: v.string(), action: artifactAccessResolveAction, expectedUpdatedAt: v.optional(v.number()) },
  returns: artifactAccessResolveResult,
  handler: async (ctx, { key, id, action, expectedUpdatedAt }) => {
    await runnerAuth(ctx, key, 'resolveArtifactAccessRequest');
    return settleArtifactAccessRequest(ctx, { id, action, ...(expectedUpdatedAt !== undefined ? { expectedUpdatedAt } : {}) });
  },
});

// The second pass on anything a runner sends (docs/convex-backend.md, "Secret
// scrubbing"): a runner scrubs first, but one on an older release doesn't, and
// nothing that comes through here should depend on that. A string whose check
// fails is stored as HELD_BACK rather than as it came, and the log says so.
function clean<T>(value: T): T {
  return scrubDoc(value, undefined, (e) => console.error(`secret check failed, stored "${HELD_BACK}" instead:`, (e as Error)?.name));
}

// A call's answer is JSON text. Scrubbing the text whole can leave it unparseable
// (a rule's match crossing an escaped quote), so scrub what it says and write it
// again. Text that doesn't parse isn't kept: nothing could read it anyway.
function cleanResult(result: string): string | undefined {
  try {
    return JSON.stringify(scrubEveryString(JSON.parse(result), clean));
  } catch {
    return undefined;
  }
}

function withoutOriginCredentials(result: string): string | undefined {
  try {
    const o = JSON.parse(result) as unknown;
    if (o && typeof o === 'object' && typeof (o as { origin?: unknown }).origin === 'string') {
      const kept = withoutCredentials((o as { origin: string }).origin);
      if (kept) (o as { origin: string }).origin = kept;
      else delete (o as { origin?: string }).origin;
    }
    return JSON.stringify(o);
  } catch {
    return undefined;
  }
}

// What a command keeps once it's over, however it ended. Its words were stored as
// typed only so the runner could get them exactly, and nothing reads them after
// that. Dropped rather than scrubbed, as a value only the sender knew would get
// through any scrubbing here. Its photos stay named, for deleteIfUnused to count.
// The saved views' badges a heartbeat brings (API 164), as the runners row
// keeps them: a colour once (its first), a whole count of 1 to 1,000,000,
// the view's name cut to TASK_BADGE_VIEW_MAX characters, in red, amber, blue
// order. Anything else is dropped, never refusing the heartbeat. [] stays:
// it says the views hold no badge that counts anything.
const BADGE_ORDER = ['red', 'amber', 'blue'] as const;
export function keepTaskBadges(badges: { color: (typeof BADGE_ORDER)[number]; count: number; view: string }[]): typeof badges {
  const kept = BADGE_ORDER.flatMap((color) => {
    const b = badges.find((x) => x.color === color);
    return b && wholeIn(b.count, 1_000_000) && b.count >= 1 ? [{ color, count: b.count, view: [...b.view].slice(0, TASK_BADGE_VIEW_MAX).join('') }] : [];
  });
  return kept.slice(0, TASK_BADGES_MAX);
}

export function finishedArgs(args: Record<string, unknown> | undefined): Record<string, unknown> {
  // The main Mac needs to bind a successful confirmation to this exact
  // request and claim. The queue only lets this call carry those three ids.
  if (args?.method === 'requests.confirmStart') return { method: args.method, params: args.params };
  const out: Record<string, unknown> = {};
  if (Array.isArray(args?.images)) out.images = args.images;
  if (Array.isArray(args?.videos)) out.videos = args.videos;
  // Kept so phone:update can recognize a markSeen that already finished for an unchanged row.
  if (args?.markSeen === true) out.markSeen = true;
  return out;
}

/** Every stored file a command carries: its photos (`images`) and video chunks (`videos`). */
export function commandStorageIds(args: Record<string, unknown> | undefined): Id<'_storage'>[] {
  const out: Id<'_storage'>[] = [];
  if (Array.isArray(args?.images)) {
    for (const image of args.images as { storageId?: Id<'_storage'> }[]) {
      if (image?.storageId) out.push(image.storageId);
    }
  }
  if (Array.isArray(args?.videos)) {
    for (const video of args.videos as { chunks?: { storageId?: Id<'_storage'> }[] }[]) {
      if (!Array.isArray(video?.chunks)) continue;
      for (const chunk of video.chunks) {
        if (chunk?.storageId) out.push(chunk.storageId);
      }
    }
  }
  return out;
}

// A lapsed command's args (lapseCommands): its words go as a finished one's,
// but what its runner's late finish is checked by stays: a call's method (a
// moves.describe answer has its repo address cleaned) and whether an update
// changed the login or model (its answer is kept). Short, by the queues' own checks.
function lapsedArgs(args: Record<string, unknown> | undefined): Record<string, unknown> {
  const out = finishedArgs(args);
  if (typeof args?.method === 'string') out.method = args.method;
  if (args?.accountId !== undefined) out.accountId = args.accountId;
  if (args?.model !== undefined) out.model = args.model;
  if (args?.effort !== undefined) out.effort = args.effort;
  return out;
}

// Finished commands and paged messages older than this are pruned.
const KEEP_FINISHED_MS = 24 * 60 * 60_000;
// Rows pruneOld touches a run, well under Convex's per-mutation limits.
const PRUNE_BATCH = 1_000;
const PRUNE_MESSAGES = 5;
const PRUNE_COMMAND_BYTES = 4 * 1024 * 1024;
const TOMBSTONE_DAYS = 30;

const threadDoc = v.object({ ...threadFields, view: v.union(...views.map((x) => v.literal(x))) });

async function threadRow(ctx: QueryCtx | MutationCtx, threadId: string) {
  return ctx.db
    .query('threads')
    .withIndex('by_threadId', (q) => q.eq('threadId', threadId))
    .unique();
}

// Things keyed by a thread id (its messages and pictures) are its runner's
// (runnerAccess.ts mayTouch). "none": a runner key naming an id that isn't
// its runner's thread, there or not: its write is dropped and its read is
// empty, the same either way, so a key learns nothing about other runners'
// ids, and a runner that deleted the thread meanwhile doesn't retry for ever.
// The owner key gets "none" too for a thread whose runner has a live key of
// its own (ownerFenced), as actAs refuses it that runner.
export async function ownThread(ctx: QueryCtx | MutationCtx, caller: Caller, threadId: string): Promise<'yes' | 'none'> {
  const row = await threadRow(ctx, threadId);
  if (caller.owner) return (await ownerKeptOut(ctx, caller, threadId, row)) ? 'none' : 'yes';
  if (!row || !mayTouch(caller, row.runnerId, threadId)) return 'none';
  // On its way to the owner (threadClears): no longer its runner's to write.
  return (await ctx.db.query('threadClears').withIndex('by_threadId', (q) => q.eq('threadId', threadId)).first()) ? 'none' : 'yes';
}

// The owner key kept off a thread id's rows (messages, tool output,
// pictures, the thread itself) because they're a runner's with a live key
// of its own (lib.ts ownerFenced): the thread's row says whose it is, and
// an id with no row is fenced if any runner that had it (a tombstone, a
// sidebar row) has one, so a forged message can't wait under a thread id
// for its runner to bring the thread back (Daybreak 178).
// An id whose rows are going (threadClears: the owner taking the thread
// over, or its removal) isn't: nothing goes in under it meanwhile, and the
// owner's writes are answered as left out, to send again once it's clear.
async function ownerKeptOut(ctx: QueryCtx | MutationCtx, caller: Caller, threadId: string, row: Doc<'threads'> | null): Promise<boolean> {
  if (!caller.owner || (await closedId(ctx, threadId))) return false;
  if (row) return ownerFenced(ctx, caller, row.runnerId);
  const had = new Set<string>();
  for await (const t of ctx.db.query('threadTombstones').withIndex('by_threadId', (q) => q.eq('threadId', threadId))) had.add(t.runnerId);
  for await (const t of ctx.db.query('threadIndex').withIndex('by_threadId', (q) => q.eq('threadId', threadId))) had.add(t.runnerId);
  for (const id of had) if (await ownerFenced(ctx, caller, id)) return true;
  return false;
}

// Whether the caller may make a row under a thread id: its own row's, or one
// with no tombstone, sidebar row or leftovers of another runner's
// (runnerAccess.ts mayClaim).
async function claimable(ctx: QueryCtx | MutationCtx, caller: Caller, threadId: string): Promise<boolean> {
  if (caller.owner) return true;
  // Only an id of a thread id's shape (runnerAccess.ts isThreadId).
  if (!isThreadId(threadId)) return false;
  const row = await threadRow(ctx, threadId);
  if (row) return mayTouch(caller, row.runnerId, threadId);
  const claimedBy: string[] = [];
  for await (const t of ctx.db.query('threadTombstones').withIndex('by_threadId', (q) => q.eq('threadId', threadId))) claimedBy.push(t.runnerId);
  for await (const t of ctx.db.query('threadIndex').withIndex('by_threadId', (q) => q.eq('threadId', threadId))) claimedBy.push(t.runnerId);
  const leftovers =
    (await ctx.db.query('messages').withIndex('by_thread_seq', (q) => q.eq('threadId', threadId)).first()) !== null ||
    (await ctx.db.query('shareImages').withIndex('by_thread_seq', (q) => q.eq('threadId', threadId)).first()) !== null ||
    (await ctx.db.query('replyImages').withIndex('by_thread_seq', (q) => q.eq('threadId', threadId)).first()) !== null ||
    (await ctx.db.query('archiveText').withIndex('by_thread_seq', (q) => q.eq('threadId', threadId)).first()) !== null ||
    (await ctx.db.query('archiveMarks').withIndex('by_threadId', (q) => q.eq('threadId', threadId)).first()) !== null;
  return mayClaim(caller, { claimedBy, leftovers, threadId });
}

// ------------------------------------------------------------ share links
// A link's slug is one thread's for good: /s/<slug> must never start showing
// another thread, and a retired one never comes back. Retired is a deleted
// thread's, or one replaced by Share again with a new link: tombstones with
// `slug`. Retiring a link is how it's revoked, so for a runner or box key a
// retired slug stays retired, its own runner's and its own thread's included
// (Codex Security, 21 Nov 2026, finding 161):
//   'taken': another row has it, or another thread ever did (and this one
//     never): a write that would show it is refused; one that stops sharing
//     goes in, stopping the link the row has.
//   'retired': only this thread ever had it, and it was retired (Share again,
//     or the row went in a prune and the runner sends the thread again): the
//     row goes in without it (keeping the link it has, if any), so the
//     thread keeps mirroring and the retired link stays dead. Also a link
//     still live on this row that was retired before this check (brought
//     back then, from this thread or another): it goes. A write that stops
//     sharing stops it, whichever link it names. share.ts never serves a
//     retired slug either.
// The owner may use any; the other rows then lose it, and its tombstones go
// (the owner putting a link on a thread un-retires it).
async function slugState(ctx: QueryCtx | MutationCtx, caller: Caller, threadId: string, slug: string): Promise<'free' | 'retired' | 'taken'> {
  if (caller.owner) return 'free';
  let liveHere = false;
  for await (const t of ctx.db.query('threads').withIndex('by_share_slug', (q) => q.eq('share.slug', slug))) {
    if (t.threadId !== threadId) return 'taken';
    liveHere = true;
  }
  // Another thread's tombstone refuses it, unless this thread has (or had)
  // it too: brought over before this check, its own writes still go in.
  let here = liveHere;
  let retired = false;
  let elsewhere = false;
  for await (const t of ctx.db.query('threadTombstones').withIndex('by_slug', (q) => q.eq('slug', slug))) {
    retired = true;
    if (t.threadId === threadId) here = true;
    else elsewhere = true;
  }
  if (elsewhere && !here) return 'taken';
  return retired ? 'retired' : 'free';
}

// A share link's slug as a runner makes one (16 random bytes, base64url),
// with room: what a runner key may put on a row (upsertThreads).
const LINK_SLUG = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_TOMBSTONES_A_THREAD = 50;

async function retireSlug(ctx: MutationCtx, threadId: string, runnerId: string, slug: string): Promise<void> {
  for await (const t of ctx.db.query('threadTombstones').withIndex('by_slug', (q) => q.eq('slug', slug))) if (t.threadId === threadId && t.runnerId === runnerId) return;
  await ctx.db.insert('threadTombstones', { threadId, runnerId, slug, at: Date.now() });
}

// ------------------------------------------------------------ stored files
// Nothing in a storage id says who uploaded it, so a runner key's uploads go
// through convex/http.ts /runner/upload, which records them (storageOwners),
// and it attaches or deletes only files of its own; the phone's go through
// /phone/upload (phoneUploads), likewise. A file is deleted only once nothing
// names it: a picture row, a project icon, or a phone command still waiting
// to be taken or finished. Files the owner key uploaded have no record and
// are no runner key's.

// Whether anything still names the file. Existence, not a count: each table
// is one indexed read that stops at the first row, so many rows naming one
// file (or a few big ones) can't make a delete read more than a handful of
// documents, and a command is found through commandFiles rather than by
// reading every waiting command.
export const PICTURE_TABLES = ['shareImages', 'replyImages', 'projectIcons', 'heldPictures'] as const;
// A commandFiles row lasts only while its command waits or is taken (it goes
// in endCommandFiles), so one is enough, and no command is read.
export async function storageInUse(ctx: QueryCtx | MutationCtx, storageId: Id<'_storage'>): Promise<boolean> {
  // Keep archive text, index segments and shared previews while their rows reference them.
  for (const table of [...PICTURE_TABLES, 'commandFiles', 'artifacts', 'archiveText', 'archiveSegmentFiles', 'sharedPreviews'] as const) {
    if (await ctx.db.query(table).withIndex('by_storageId', (q) => q.eq('storageId', storageId)).first()) return true;
  }
  // A box's save of its thread (boxes.ts boxSaved).
  if (await ctx.db.query('boxes').withIndex('by_save', (q) => q.eq('save.storageId', storageId)).first()) return true;
  // Until limitsMigration has written commandFiles for commands made before
  // it, those are looked through the old way, up to a few MB: past that the
  // file counts as in use (it goes once they're over, by pruneFiles).
  // The allowance is the mutation's, however many files it checks.
  if (!(await markSet(ctx, LIMITS_DONE))) {
    const budget = clearBudget(ctx as MutationCtx);
    if ((budget.oldCommands ?? 0) > OLD_COMMANDS_READ) return true;
    for (const state of ['pending', 'taken'] as const) {
      for await (const c of ctx.db.query('commands').withIndex('by_state', (q) => q.eq('state', state))) {
        if (commandStorageIds(c.args).includes(storageId)) return true;
        if ((budget.oldCommands = (budget.oldCommands ?? 0) + docBytes(c)) > OLD_COMMANDS_READ) return true;
      }
    }
  }
  return false;
}
const OLD_COMMANDS_READ = 2 * 1024 * 1024;

// A command is over (finished, failed, cancelled, expired): its photos and
// video chunks are no longer on their way. Call before deleteIfUnused on them.
export const MAX_COMMAND_FILES = 6;
// The most files a review answer's mark cut-outs (phone.ts respondReview, API 106)
// may carry. Video chunks on a send/create go past this (up to 24 chunks + 6
// photos), so endCommandFiles drains every row for the command.
export const MAX_FILES_PER_COMMAND = 20;
const COMMAND_FILES_PAGE = 64;
export async function endCommandFiles(ctx: MutationCtx, commandId: Id<'commands'>): Promise<void> {
  for (;;) {
    const batch = await ctx.db.query('commandFiles').withIndex('by_commandId', (q) => q.eq('commandId', commandId)).take(COMMAND_FILES_PAGE);
    if (!batch.length) return;
    for (const f of batch) await ctx.db.delete(f._id);
  }
}

export async function uploadedBy(ctx: QueryCtx | MutationCtx, storageId: Id<'_storage'>): Promise<string | undefined> {
  return (await ctx.db.query('storageOwners').withIndex('by_storageId', (q) => q.eq('storageId', storageId)).first())?.runnerId;
}

// The owner key doesn't take a file a runner with a live key of its own
// uploaded (lib.ts ownerFenced): its own uploads have no record, so one
// with that runner's is that runner's upload on its way (Gemini's review of
// Daybreak 178).
async function mustMayUseStorage(ctx: MutationCtx, caller: Caller, storageId: Id<'_storage'>): Promise<void> {
  const uploader = await uploadedBy(ctx, storageId);
  if (!mayUseStorage(caller, uploader) || (await ownerFenced(ctx, caller, uploader))) throw forbidden("use a stored file its runner didn't upload");
  const row = await ctx.db.query('storageOwners').withIndex('by_storageId', (q) => q.eq('storageId', storageId)).first();
  // A move's chunk goes when the move ends: named as a picture, it would
  // go from under it (Gemini's review, R15).
  if (row?.moveId) throw forbidden("use a move's chunk as a stored file");
  if (row && !row.attachedAt) await ctx.db.patch(row._id, { attachedAt: Date.now() });
}

// Deletes a file nothing names any more. Call after the row naming it has
// gone (or was never written).
export async function deleteIfUnused(ctx: MutationCtx, storageId: Id<'_storage'>): Promise<void> {
  if (await storageInUse(ctx, storageId)) return;
  if (await ctx.db.system.get(storageId)) await ctx.storage.delete(storageId);
  for (const row of await ctx.db.query('storageOwners').withIndex('by_storageId', (q) => q.eq('storageId', storageId)).collect()) {
    await ctx.db.delete(row._id);
    const usage = await ctx.db.query('runnerStorage').withIndex('by_runnerId', (q) => q.eq('runnerId', row.runnerId)).unique();
    if (usage) await ctx.db.patch(usage._id, { bytes: Math.max(0, usage.bytes - (row.bytes ?? 0)) });
  }
}

// As deleteIfUnused, and for a runner key only a file it uploaded: nothing
// naming a file never makes it anyone's to delete.
// Nor, for the owner key, a file a runner with a live key of its own uploaded
// (lib.ts ownerFenced): naming it on a call for that runner's thread mustn't
// delete its upload still on its way (Gemini's review of Daybreak 178).
async function freeStorage(ctx: MutationCtx, caller: Caller, storageId: Id<'_storage'>): Promise<void> {
  const uploader = await uploadedBy(ctx, storageId);
  if (!mayUseStorage(caller, uploader) || (await ownerFenced(ctx, caller, uploader))) return;
  await deleteIfUnused(ctx, storageId);
}

// Everything stored under a thread id but its row: messages, pictures, tool
// output, and its runner's sidebar row. A thread removed, pruned, or taken
// over by the owner (upsertThreads): nothing one runner wrote survives
// under another. Its rows go as far as this mutation's share of reading
// goes (CLEAR_BYTES, across every thread it clears), as a thread can hold
// more than one mutation may read (a runner key's 48 MB of messages). The
// rest go in runs of their own (dropThreadRows), and until they have, the
// id is closed (threadClears): nobody writes under it (the owner's writes
// are skipped and sent again, a runner key's dropped), so what's left is
// only ever the old rows, and a thread made under it, or taken over, never
// shows them. False: a takeover has to wait for that.
async function clearThread(ctx: MutationCtx, threadId: string, runnerId: string | undefined, share: { slug: string } | undefined, mode: 'removed' | 'moving' = 'removed'): Promise<boolean> {
  const clearing = await clearingOf(ctx, threadId);
  // A takeover goes on waiting for its rows. A removal while they go (a
  // takeover's or an earlier removal's) leaves them to it, and the id opens
  // when they've gone, as there's no takeover left to finish. The clear's
  // machine (clearMachine.ts) holds which it is.
  // A row from before the machine (only while the deploy's stepping stone
  // runs its backfill) reads from its old fields.
  const state = clearing ? (clearing.clearState ?? clearStateFrom(clearing, Date.now())) : undefined;
  const going = state?.kind === 'clearing';
  // While the deploy's stepping stone has the machine off, its steps are
  // written as they were before it, with clearState kept in step (Codex's
  // review: one thread's clear would otherwise throw and roll back the
  // whole batch for that minute). A clear left mid-way gets its timer once
  // the machine is live (armClears).
  const off = steppingFor('clearState');
  if (going && mode === 'moving') return false;
  if (clearing && going) {
    if (state.kind === 'clearing' && state.moving) {
      if (off) await ctx.db.patch(clearing._id, { moving: undefined, clearState: { ...state, moving: false }, clearStateTimers: [] });
      else await clear.send(ctx, clearing._id, { type: 'REMOVED' });
    }
  } else if (clearing) {
    // Its rows are gone: the takeover's write (or a removal) finishes it.
    if (!off) await clear.send(ctx, clearing._id, { type: mode === 'moving' ? 'OWNER_WROTE' : 'REMOVED' });
    await ctx.db.delete(clearing._id);
  } else if (await clearRows(ctx, threadId, clearBudget(ctx))) {
    if (off) {
      await ctx.db.insert('threadClears', { threadId, runnerId: runnerId ?? '', ...(mode === 'moving' ? { moving: true } : {}), clearState: { kind: 'clearing', moving: mode === 'moving', retryAt: Date.now() + CLEAR_RETRY_MS }, clearStateTimers: [] });
    } else {
      const made = await clear.create(ctx, { threadId, runnerId: runnerId ?? '' } as never, { type: 'CLEAR', moving: mode === 'moving' });
      if (made.status !== 'done') throw new ConvexError({ kind: 'conflict', message: `the thread's rows couldn't be cleared: ${made.reasons.join(' ')}` });
    }
    await ctx.scheduler.runAfter(0, internal.sync.dropThreadRows, { threadId });
    if (mode === 'moving') return false;
  }
  if (!runnerId) return true;
  const had = await ctx.db.query('threadTombstones').withIndex('by_threadId', (q) => q.eq('threadId', threadId)).collect();
  if (!had.some((t) => t.runnerId === runnerId && !t.slug)) await ctx.db.insert('threadTombstones', { threadId, runnerId, at: Date.now() });
  if (share?.slug) await retireSlug(ctx, threadId, runnerId, share.slug);
  return true;
}

// Nothing may be written under the id: its rows are still going, or it's
// on its way to the owner (done, waiting for the takeover itself).
export async function closedId(ctx: QueryCtx | MutationCtx, threadId: string): Promise<boolean> {
  return (await clearingOf(ctx, threadId)) !== null;
}

// The id's rows still going (clearThread), if they are.
export async function clearingOf(ctx: QueryCtx | MutationCtx, threadId: string) {
  return ctx.db.query('threadClears').withIndex('by_threadId', (q) => q.eq('threadId', threadId)).first();
}

// What one mutation spends clearing threads' rows, shared by every
// clearThread in it (removeThreads and prune clear many). A file's check
// (storageInUse) is charged as what it may read: a row from each picture
// table, a few KB since the caps, up to a MiB each before limitsMigration.
const CLEAR_BYTES = 4 * 1024 * 1024;
const CLEAR_HARD = 10 * 1024 * 1024;
const CLEAR_CHECK_BYTES = 64 * 1024;
const OLD_ROWS_CHECK_BYTES = 5 * 1024 * 1024;
type Budget = { bytes: number; rows?: number; check?: number; oldCommands?: number };
// And rows: each delete is a read of its own to Convex, which allows 4,096
// a function, and a thread can hold many small rows (tool output's).
const CLEAR_ROWS = 1_000;
const clearBudgets = new WeakMap<object, Budget>();
function clearBudget(ctx: MutationCtx): Budget {
  let b = clearBudgets.get(ctx);
  if (!b) clearBudgets.set(ctx, (b = { bytes: 0 }));
  return b;
}
async function checkCost(ctx: MutationCtx, budget: Budget): Promise<number> {
  budget.check ??= (await markSet(ctx, LIMITS_DONE)) ? CLEAR_CHECK_BYTES : OLD_ROWS_CHECK_BYTES;
  return budget.check;
}

// What a row was charged as when it went in (appendMessages): without the
// fields Convex adds, so taking it out gives back exactly that.
export function storedBytes(row: Record<string, unknown>): number {
  const { _id, _creationTime, ...rest } = row;
  return docBytes(rest);
}

// Deletes a thread's rows, a table at a time, until the budget is spent
// (counting every row read, and a file's check for each picture). Nothing
// new goes in under the id meanwhile (threadClears), so every row read is
// deleted and each run starts again from the top. True: there's more.
// The archive's text first (stage 3, docs/archive-search-plan.md, piece
// B's guard 9): a search shows an index hit only while its text is here,
// so a deleted thread's text goes before the rest of it, not runs later.
// Its mark and number go last, once nothing of it is left.
const CLEAR_TABLES = ['archiveText', 'messages', 'shareImages', 'replyImages', 'heldPictures', 'eventBodies', 'sharedPreviews'] as const;
async function clearRows(ctx: MutationCtx, threadId: string, budget: Budget): Promise<boolean> {
  const messages = new Map<string, number>();
  const bodies = new Map<string, number>();
  let more = false;
  rows: for (const table of CLEAR_TABLES) {
    const q = ctx.db.query(table).withIndex('by_thread_seq', (x) => x.eq('threadId', threadId));
    // Spent: whether this table has anything left is one row read (charged),
    // up to CLEAR_HARD; past that, assume it has, for a run of its own to see.
    if (budget.bytes >= CLEAR_BYTES || (budget.rows ?? 0) >= CLEAR_ROWS) {
      const peek = budget.bytes < CLEAR_HARD ? await q.first() : true;
      if (peek && peek !== true) budget.bytes += docBytes(peek);
      if (peek) {
        more = true;
        break;
      }
      continue;
    }
    for await (const row of q as AsyncIterable<Record<string, any>>) {
      // Spent, with a row still here (read, so charged): the rest next run.
      const spent = budget.bytes >= CLEAR_BYTES || (budget.rows ?? 0) >= CLEAR_ROWS;
      budget.bytes += docBytes(row);
      budget.rows = (budget.rows ?? 0) + 1;
      if (spent || budget.bytes >= CLEAR_HARD) {
        more = true;
        break rows;
      }
      // An archive text row goes with its file (dropTextFile).
      if (table !== 'archiveText') await ctx.db.delete(row._id);
      if (table === 'messages') {
        if (row.runnerId) messages.set(row.runnerId, (messages.get(row.runnerId) ?? 0) + storedBytes(row));
      } else if (table === 'eventBodies') {
        if (row.runnerId) bodies.set(row.runnerId, (bodies.get(row.runnerId) ?? 0) + docBytes(strippedBody(row as Doc<'eventBodies'>)));
      } else if (table === 'archiveText') {
        // Its file and its bytes in the archive's allowance, never the pictures'.
        budget.bytes += await checkCost(ctx, budget);
        await dropTextFile(ctx, row as Doc<'archiveText'>);
      } else {
        budget.bytes += await checkCost(ctx, budget);
        await deleteIfUnused(ctx, row.storageId);
      }
    }
  }
  for (const [runnerId, bytes] of messages) await countMessageBytes(ctx, runnerId, -bytes);
  for (const [runnerId, bytes] of bodies) await countBodyBytes(ctx, runnerId, -bytes);
  // With every file of it gone, how far it was uploaded goes too, and its number.
  if (!more) {
    for (const m of await ctx.db.query('archiveMarks').withIndex('by_threadId', (q) => q.eq('threadId', threadId)).take(10)) await ctx.db.delete('archiveMarks', m._id);
    await dropNum(ctx, threadId);
  }
  return more;
}

// The rest of a thread clearThread couldn't finish, a run at a time. Once
// it's all gone the id opens again; for a takeover the row stays closed to
// its old runner (awaitingOwner) until the owner's next write of it goes
// through. A run that throws is started again by the clear's timer
// (clearMachine.ts STALLED), so the id can't stay closed for good. Built
// with the machines' catalog, as PROGRESS and DRAINED are the server's.
export const dropThreadRows = machines.internalMutation({
  args: { threadId: v.string() },
  returns: v.null(),
  handler: async (machineCtx, { threadId }) => {
    const ctx = machineCtx as unknown as MutationCtx;
    const clearing = await clearingOf(ctx, threadId);
    const state = clearing ? (clearing.clearState ?? clearStateFrom(clearing, Date.now())) : undefined;
    // Gone, or a second run of the same clear (a restart while one was queued) that finds it drained.
    if (!clearing || state?.kind !== 'clearing') return null;
    // The stepping stone (clearThread says why): as before the machine.
    if (steppingFor('clearState')) {
      if (await clearRows(ctx, threadId, { bytes: 0 })) await ctx.scheduler.runAfter(0, internal.sync.dropThreadRows, { threadId });
      else if (state.moving) await ctx.db.patch(clearing._id, { done: true, clearState: { kind: 'awaitingOwner' }, clearStateTimers: [] });
      else await ctx.db.delete(clearing._id);
      return null;
    }
    if (await clearRows(ctx, threadId, { bytes: 0 })) {
      await clear.send(machineCtx, clearing._id, { type: 'PROGRESS' });
      await ctx.scheduler.runAfter(0, internal.sync.dropThreadRows, { threadId });
      return null;
    }
    const r = await clear.send(machineCtx, clearing._id, { type: 'DRAINED' });
    if (r.status === 'done' && r.to === 'cleared') await clear.purge(machineCtx, clearing._id);
    return null;
  },
});

// Clears the backfill brought over (migrations.ts clearState) have no timer
// yet: each gets the one its state has, so a stalled one's runs start again.
// The cron, every few minutes; there are a handful at most.
const ARM_CLEARS = 'arm-clears-cursor';
export const armClears = machines.internalMutation({
  args: {},
  returns: v.null(),
  handler: async (machineCtx) => {
    const ctx = machineCtx as unknown as MutationCtx;
    // A page a run, from where the last left off (backendMarks), round and
    // round: armed ones that keep failing, however many, mustn't keep a
    // later one from its timer, nor a run from reading them all (Codex's
    // review).
    const mark = await ctx.db.query('backendMarks').withIndex('by_name', (q) => q.eq('name', ARM_CLEARS)).first();
    const page = await ctx.db
      .query('threadClears')
      .withIndex('by_clear_state', (q) => q.eq('clearState.kind', 'clearing'))
      .paginate({ numItems: 200, cursor: mark?.cursor ?? null });
    for (const c of page.page) if (!c.clearStateTimers.length) await clear.armTimers(machineCtx, c._id);
    const cursor = page.isDone ? undefined : page.continueCursor;
    if (mark) await ctx.db.patch(mark._id, { cursor });
    else if (cursor) await ctx.db.insert('backendMarks', { name: ARM_CLEARS, cursor });
    return null;
  },
});

// A thread's row and everything under it, with a tombstone so a runner key
// can't take the id or its link later (claimable, slugState). removeThreads
// and prune; a runner key only ever reaches its own (their callers check).
// `refillView` false: a box's removal, which brings no other thread under
// its runner id back into a list (it touches its own thread only).
async function dropThread(ctx: MutationCtx, threadId: string, row: Doc<'threads'> | null, refillView = true): Promise<void> {
  if (row) {
    await ctx.db.delete(row._id);
    await ctx.db.insert('threadGone', { threadId, at: Date.now() });
    await moveView(ctx, row.runnerId, row.view, undefined);
    if (refillView) await refill(ctx, row.runnerId, row.view);
  }
  // Its project links go with it (removeThreads, prune, purge).
  await linkThread(ctx, threadId, null);
  await clearThread(ctx, threadId, row?.runnerId, row?.share);
}

// ------------------------------------------------------------ caps
// What one runner key may write. The phone and the main Mac read some lists
// whole (the inbox and hibernating views, projects, schedules, the other
// runners' sidebars), so each runner key's share of each is budgeted in
// UTF-8 bytes, with at most MAX_RUNNER_KEYS live keys, so even all of them
// full stay well under Convex's 16 MiB a read: inbox or hibernating 200 x 8
// KB, projects 50 x 32 KB, sidebar rows 800 x 2 KB, schedules 100 x 8 KB
// (each 1.6 MB or less a key, 6.4 MB for four). The owner key isn't capped:
// the main runner is trusted with its own lists.
//
// What a runner's flush writes (threads, messages, sidebar rows, projects,
// accounts, its heartbeat, a run recorded on a schedule) is trimmed to fit,
// or skipped and said back (`skipped`), never refused, so one odd row can't
// stall the rest of a legitimate runner's mirror. Only what an agent asks for
// directly (a schedule) is refused when it's too big, so the agent hears why.
// With four runner keys all at their caps, the database holds at most about
// 4 x 75 MB of theirs (messages 48 MB, threads 3,000 x 8 KB, the rest under
// 5 MB) and file storage 4 x 150 MB: inside Convex's free plan (0.5 GB and
// 1 GB) with room for the main Mac's own (docs/protocol/keys.md, "Caps").
// Four since 17 Nov 2026: bruce, the Hetzner box and the Pixel held three,
// and a Windows laptop (its runner in WSL) needed a fourth. The whole-list
// reads above were already budgeted for four (6.4 MB).
export const MAX_RUNNER_KEYS = 4;
const INDEX_READ_PER_RUNNER = 2_000;
export const RUNNER_KEY_CAPS = {
  threadDoc: 8_192,
  recap: 1_000, // the librarian's 200 + 600, with room for multi-byte text
  threadText: 1_000, // title, preview, cwd, working line, each
  keywords: 400, // the runner's 200 characters (keywords.ts), with room for multi-byte text
  request: 400, // a threadIndex row's from a runner of API 96 or 97 (the Feed's, taken out 23 Nov 2026), 200 characters, likewise
  threadsInView: 300, // per view the phone reads whole (inbox, hibernating)
  // Projects a thread is in: each is a lookup when the phones read it
  // (phone.ts projectOwners), so 300 inbox threads stay under 4,096 index reads.
  threadProjects: 10,
  // A runner key's threads in all, every view (the M5 had 714 on 5 Nov,
  // Bruce 7): past it a new one waits (left out, sent again later).
  threads: 3_000,
  message: 10_000,
  messageDoc: 12_288,
  // A Plan first plan (`plan`, API 72) goes whole up to the runner's 24,000
  // characters (PLAN_CHARS), as it's read through before Go ahead: room for
  // that many three-byte characters, and the rest of the row.
  planMessage: 80_000,
  planDoc: 84_000,
  // A runner key's messages' bytes in all: past it its oldest anywhere give
  // way before a new one goes in. The M5's whole history, about 83,000
  // messages, is about 21 MB.
  messageBytes: 48 * 1024 * 1024,
  evictPerWrite: 200,
  // Tool output (eventBodies, API 52), per row and in all. Past the budget its
  // oldest go first, a few a write as they're whole rows to read.
  bodyDoc: 512 * 1024,
  bodyBytes: 32 * 1024 * 1024,
  bodyEvictPerWrite: 20,
  pushesPerMinute: 10,
  indexRow: 3_072, // with `recap` (1,000) next to the others' most
  indexRows: 800, // every row, tombstones too, archived ones too (API 54)
  // How many of its oldest rows a write past that looks through for an archived one to give way.
  indexEvictScan: 100,
  // The longest real prompt on 5 Nov was 2,286 bytes (M5 and Bruce): 5x that.
  scheduleDoc: 16_384,
  scheduleText: 12_000,
  schedules: 100,
  projectDoc: 32_768,
  projects: 50,
  accountDoc: 8_192,
  accounts: 20,
  runnerField: 300, // a heartbeat's icon, version, rpcUrl
  followProblem: 800, // a heartbeat's followProblem: a sentence or two
  updateFailed: 2400, // a heartbeat's updateFailed error: the build's last word
  note: 500, // a schedule run's note
} as const;
const CAP = RUNNER_KEY_CAPS;

function tooBig(what: string, max: number): ConvexError<{ kind: string; message: string }> {
  return new ConvexError({ kind: 'badArgs', message: `${what} is over ${max} bytes, more than a runner key may write` });
}
// For what an agent asks for directly: refused, so it hears why.
function capText(caller: Caller, what: string, value: string | undefined, max: number): void {
  if (!caller.owner && value !== undefined && utf8Bytes(value) > max) throw tooBig(what, max);
}
function capDoc(caller: Caller, what: string, doc: unknown, max: number): void {
  if (!caller.owner && docBytes(doc) > max) throw tooBig(what, max);
}
// What a picture row may say when a runner key writes it (addReplyImage,
// addShareImage, addHeldPicture): a type the runner sends (runner/src/media.ts
// sniffImage), whole numbers in range, short paths. Refused rather than cut: a
// row's path is how its runner knows what it sent, so a cut one would go again
// and again. Each row is then a few KB at most.
export const PICTURE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'video/mp4', 'video/quicktime']);
const PICTURE_PATH = 2_048;
const PICTURE_SIDE = 100_000;
const PICTURE_INDEX = 100;
// A reply's media also takes a live page (API 95, the livePages experiment):
// stored as plain bytes, run only in the apps' sealed views.
export const REPLY_TYPES = new Set([...PICTURE_TYPES, 'text/html']);
// A design review's shot for the phone (API 106; seq 0, src review:...) can
// be a sound as well (runner/src/phone-reviews.ts reviewStills).
export const REVIEW_MEDIA_TYPES = new Set([...REPLY_TYPES, 'audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/wav']);
const REVIEW_SRC = /^review:[a-zA-Z0-9-]{1,200}:[a-f0-9]{64}$/;
function checkPicture(caller: Caller, img: { seq: number; index?: number; path?: string; src?: string; mediaType: string; width?: number; height?: number }, types: Set<string> = PICTURE_TYPES): void {
  if (caller.owner) return;
  const whole = (n: number, lo: number, hi: number) => Number.isSafeInteger(n) && n >= lo && n <= hi;
  const bad = (what: string) => new ConvexError({ kind: 'badArgs', message: `a picture's ${what} isn't one a runner key may write` });
  if (!types.has(img.mediaType)) throw bad('type');
  if (!isSeq(img.seq)) throw bad('seq');
  if (img.index !== undefined && !whole(img.index, 0, PICTURE_INDEX)) throw bad('index');
  for (const side of [img.width, img.height]) if (side !== undefined && !whole(side, 1, PICTURE_SIDE)) throw bad('size');
  if (img.path !== undefined && utf8Bytes(img.path) > PICTURE_PATH) throw tooBig("a picture's path", PICTURE_PATH);
  if (img.src !== undefined && utf8Bytes(img.src) > PICTURE_PATH) throw tooBig("a picture's src", PICTURE_PATH);
}

// A runner key's upload goes on one row. Ownership alone would let one small
// file be named by any number of rows (a new seq each), which no upload cap
// sees. A retry of the same row is caught before this, by its own key.
async function mustBeUnnamed(ctx: MutationCtx, caller: Caller, storageId: Id<'_storage'>): Promise<void> {
  if (!caller.owner && (await storageInUse(ctx, storageId))) throw forbidden('put one stored file on two rows');
}

// What adding a picture answers. later: not now, its thread id's old rows are
// still going (clearThread); the runner keeps it and sends it again.
const pictureAnswer = v.union(v.null(), v.object({ later: v.literal(true) }));

function tooMany(what: string, max: number): ConvexError<{ kind: string; message: string }> {
  return new ConvexError({ kind: 'tooMany', message: `A runner key may keep at most ${max} ${what}` });
}

// A runner key's thread row cut to fit, or undefined: its text fields cut,
// then the done card's loose ends, the open card, follow-ups, links and
// projects dropped if it's still too big (the phone shows the thread without them).
function fitThread<T extends Record<string, any>>(t: T): T | undefined {
  const out: Record<string, any> = { ...t };
  // Never in the future: lists are by activity, and a far-off time would
  // push every other Mac's threads off them.
  if (typeof out.lastActivityMs === 'number') out.lastActivityMs = Math.min(out.lastActivityMs, Date.now());
  holdThreadTimes(out);
  for (const f of ['title', 'preview', 'cwd', 'working', 'asked']) if (typeof out[f] === 'string') out[f] = cutBytes(out[f], f === 'title' ? 300 : CAP.threadText);
  if (typeof out.recap === 'string') out.recap = cutBytes(out.recap, CAP.recap);
  if (Array.isArray(out.looseEnds)) out.looseEnds = out.looseEnds.slice(0, 10).map((e: any) => ({ ...e, text: cutBytes(String(e.text ?? ''), 300) }));
  // An older runner's offers (retired 18 Dec 2026) are left off: every
  // follow-up is a follow-up now.
  if (out.doneTasks) {
    const strip = out.doneTasks as { closes?: { title?: unknown }[] };
    // Every close, as archiving closes every ticked one: the row's size cap drops the strip whole instead.
    out.doneTasks = { closes: (strip.closes ?? []).map((c) => ({ ...c, title: cutBytes(String(c.title ?? ''), 300) })) };
  }
  if (out.review && Array.isArray(out.review.findings)) {
    const cut = (s: unknown, n: number) => (typeof s === 'string' ? cutBytes(s, n) : undefined);
    // Its counts held to small whole numbers (holdReviewNumbers, Daybreak 109).
    holdReviewNumbers(out);
    out.review = {
      ...out.review,
      reviewer: cutBytes(String(out.review.reviewer ?? ''), 100),
      findings: out.review.findings.slice(0, 20).map((f: any) => {
        const o: Record<string, unknown> = { ...f, claim: cutBytes(String(f.claim ?? ''), 300) };
        for (const [k, n] of [['where', 200], ['case', 300], ['note', 300]] as const) {
          if (o[k] === undefined) continue;
          o[k] = cut(o[k], n);
        }
        return o;
      }),
    };
  }
  if (typeof out.keywords === 'string') out.keywords = cutBytes(out.keywords, CAP.keywords);
  // Only something a Mac shows as a mode: anything else would be just room.
  if (typeof out.permissionMode === 'string') out.permissionMode = cutBytes(out.permissionMode, 16);
  // A state's name: anything longer is nothing an app draws.
  if (typeof out.waitState === 'string') out.waitState = cutBytes(out.waitState, 32);
  // The stage bar's words: a few short lines, never room for more.
  if (out.council && Array.isArray(out.council.models)) out.council = { ...out.council, stage: cutBytes(String(out.council.stage ?? ''), 16), models: out.council.models.slice(0, 6).map((m: Record<string, unknown>) => ({ ...m, name: cutBytes(String(m.name ?? ''), 40), status: cutBytes(String(m.status ?? ''), 120) })) };
  if (out.startedBy) out.startedBy = { ...out.startedBy, label: cutBytes(String(out.startedBy.label ?? ''), 100), ...(out.startedBy.why !== undefined ? { why: cutBytes(String(out.startedBy.why), 300) } : {}) };
  // The card waiting on Mike is cut, never dropped: the phone shows the
  // thread waiting, and its push goes, with shorter text.
  const card = out.pendingApproval;
  if (card) out.pendingApproval = fitApproval(card, 150);
  // What each answer does goes before the whole card: without it the Mac
  // draws the answers as buttons, which still work.
  if (docBytes(out) > CAP.threadDoc && Array.isArray(out.asks) && out.asks.some((a: any) => a?.optionNotes)) {
    out.asks = out.asks.map(({ optionNotes: _notes, ...a }: any) => a);
  }
  // A rule card's parts go next: its words say the same, as one sentence.
  const withRule: Record<string, unknown>[] = Array.isArray(out.asks) ? out.asks : [];
  if (docBytes(out) > CAP.threadDoc && withRule.some((a) => a?.rule)) {
    out.asks = withRule.map(({ rule: _rule, ...a }) => a);
  }
  // An older runner's reasons for its follow-ups (retired 23 Dec 2026) are left off.
  delete out.nextNotes;
  // Keep nextPick/nextSuggested coherent with next (runner-key hygiene).
  if (!Array.isArray(out.next) || out.next.length < 2 || out.nextPick !== 'one') {
    delete out.nextPick;
    delete out.nextSuggested;
  } else if (
    out.nextSuggested !== undefined &&
    (typeof out.nextSuggested !== 'number' || !Number.isInteger(out.nextSuggested) || out.nextSuggested < 0 || out.nextSuggested >= out.next.length)
  ) {
    delete out.nextSuggested;
  }
  // Another lab's review goes first, then the Tasks strip, then the done
  // card's loose ends: the Mac has them all, and the card still says Done
  // without them.
  for (const f of ['review', 'doneTasks', 'looseEnds', 'asks', 'next', 'links', 'projects']) {
    if (docBytes(out) <= CAP.threadDoc) break;
    delete out[f];
    if (f === 'next') {
      delete out.nextPick;
      delete out.nextSuggested;
      delete out.doneTasks;
    }
  }
  // Still too big: option descriptions go, then the card says to answer on the Mac.
  if (card && docBytes(out) > CAP.threadDoc) out.pendingApproval = fitApproval(card, 0);
  if (card && docBytes(out) > CAP.threadDoc) out.pendingApproval = onTheMac(card);
  return docBytes(out) <= CAP.threadDoc ? (out as T) : undefined;
}

// Never what an answer is matched on: a question's text, header and its
// options' labels stay exactly as they are (the runner matches the phone's
// answer by them). Only option descriptions, an approval's title and input
// line, and a secret card's wording are cut.
function fitApproval(p: Record<string, any>, descBytes: number): Record<string, any> {
  const c = (x: unknown, n: number) => cutBytes(String(x ?? ''), n);
  if (p.kind === 'question') return { ...p, questions: (p.questions ?? []).map((q: any) => ({ ...q, options: (q.options ?? []).map((o: any) => ({ label: o.label, ...(o.description !== undefined && descBytes > 0 ? { description: c(o.description, descBytes) } : {}) })) })) };
  if (p.kind === 'secret') return { ...p, label: c(p.label, 200), reason: c(p.reason, 500), ...(p.placeholder !== undefined ? { placeholder: c(p.placeholder, 100) } : {}) };
  return { ...p, title: c(p.title, 300), ...(p.inputSummary !== undefined ? { inputSummary: c(p.inputSummary, 300) } : {}), ...(p.reason !== undefined ? { reason: c(p.reason, 500) } : {}) };
}

// What the phone gets when even that doesn't fit: a card it can't answer
// from, saying where to. (Its push says the same.)
function onTheMac(p: Record<string, any>): Record<string, any> {
  return { approvalId: p.approvalId, kind: 'approval', name: String(p.name ?? p.kind ?? 'question').slice(0, 60), title: p.kind === 'question' ? 'A question is waiting. Answer it on the Mac.' : 'This is waiting for you. Answer it on the Mac.', options: [] };
}

// A row with the room of a plan (CAP.planDoc): one the agent wrote, marked plan.
function isPlanRow(m: Record<string, any>): boolean {
  return m.plan === true && m.role === 'assistant';
}

// A runner key's message cut to fit whole (CAP.messageDoc): its text, and
// every other field too.
// A message's turn: the first 8 characters of its turn's id (a UUID), as
// every runner writes it. The main Mac's too: anything else is dropped.
const TURN_ID = /^[A-Za-z0-9_-]{1,8}$/;
export function isTurnId(turn: unknown): boolean {
  return typeof turn === 'string' && TURN_ID.test(turn);
}

function withoutTurn<T extends { turn?: string }>(m: T): T {
  const { turn: _turn, ...rest } = m;
  return rest as T;
}

// A message's `answers` (API 89) only when its text starts with them, as the
// Mac writes an answer to a card (desktop/core/src/composer.rs answer_block):
// "question\nanswer", or "N. question\n   answer" when the card had several,
// each followed by a blank line or the end. Then they say nothing the text
// doesn't, however each was scrubbed: a secret the whole text's scrub caught
// that the halves' didn't makes them differ, and they're dropped (Codex's
// review, 18 Nov).
export function answersInText<A extends { action: string; answer: string }>(text: string, answers: A[] | undefined): A[] | undefined {
  if (!answers?.length) return undefined;
  let rest = text;
  for (const a of answers) {
    const dot = rest.indexOf('.');
    const n = dot > 0 && /^\d+$/.test(rest.slice(0, dot)) && rest[dot + 1] === ' ' ? Number(rest.slice(0, dot)) : undefined;
    const block = n === undefined ? `${a.action}\n${a.answer}` : `${n}. ${a.action}\n   ${a.answer.replaceAll('\n', '\n   ')}`;
    if (!rest.startsWith(block)) return undefined;
    rest = rest.slice(block.length);
    if (rest.startsWith('\n\n')) rest = rest.slice(2);
    else if (rest) return undefined;
  }
  return answers.map((a) => ({ action: a.action, answer: a.answer }) as A);
}

// Only the runner's own message says why it sent it, in a few words on
// one line as the Mac's divider draws it (turn_gap.rs label_line), from
// any key, the owner's too (Codex's review, 23 Nov).
function fitWakeReason(out: Record<string, unknown>): void {
  const reason = typeof out.wakeReason === 'string' ? out.wakeReason.trim() : '';
  if (out.role !== 'user' || out.origin !== 'runner' || !reason) {
    delete out.wakeReason;
    return;
  }
  const line = reason.split(/[\n\r\u000b\u000c\u0085\u2028\u2029]/)[0]!.trimEnd();
  out.wakeReason = cutBytes(line.length < reason.length ? `${line}…` : line, 200);
}

// A note's card (API 149) only on a note row, its kind one the apps draw
// (one this backend doesn't know is "other"), its words cut to what a pill
// and its box show: from any key, as the phones and the website draw it.
const NOTE_KINDS: ReadonlySet<string> = new Set(NOTE_CARD_KINDS);
const NOTE_FACTS = 8;
function fitNoteCard(out: Record<string, unknown>): void {
  if (out.noteCard === undefined) return;
  const c = out.noteCard as { kind?: unknown; warning?: unknown; headline?: unknown; detail?: unknown; facts?: unknown; full?: unknown } | null;
  const headline = typeof c?.headline === 'string' ? c.headline.trim() : '';
  if (out.role !== 'note' || !c || !headline) {
    delete out.noteCard;
    return;
  }
  const facts = (Array.isArray(c.facts) ? c.facts : [])
    .slice(0, NOTE_FACTS)
    .map((f: { label?: unknown; value?: unknown } | null) => ({ label: cutBytes(String(f?.label ?? ''), 60), value: cutBytes(String(f?.value ?? ''), 500) }))
    .filter((f) => f.label && f.value);
  out.noteCard = {
    kind: (typeof c.kind === 'string' && NOTE_KINDS.has(c.kind) ? c.kind : 'other') as NoteCardKind,
    ...(c.warning === true ? { warning: true } : {}),
    headline: cutBytes(headline, 200),
    ...(typeof c.detail === 'string' && c.detail.trim() ? { detail: cutBytes(c.detail, 300) } : {}),
    ...(facts.length ? { facts } : {}),
    ...(typeof c.full === 'string' ? { full: cutBytes(c.full, 1000) } : {}),
  };
}

// The thread a note's follow-up was started in (API 167) only on a note row,
// and only an id: the apps open it as a link.
function fitStartedThread(out: Record<string, unknown>): void {
  if (out.role !== 'note' || !isThreadId(out.startedThreadId)) delete out.startedThreadId;
}

// The most a wake's id is (a UUID).
const WAKE_ID_MAX = 64;
const REPLY_BYTES = { from: 200, app: 60, subject: 1500, text: 8000 } as const;
const cutReply = (text: string, part: keyof typeof REPLY_BYTES) => cutBytes(text, REPLY_BYTES[part]);

// The reply that woke a thread (API 173) only on the runner's own message or
// a note, cleaned as the runner cleans it (runner/src/mail-reply.ts): from
// any key, as another Mac draws it and opens its link.
function fitReply(out: Record<string, unknown>): void {
  if (out.reply === undefined) return;
  const raw = out.reply && typeof out.reply === 'object' ? (out.reply as Record<string, unknown>) : {};
  const reply = cleanReply(raw, cutReply);
  const id = isWakeId(raw.id) ? raw.id : undefined;
  if (!((out.role === 'user' && out.origin === 'runner') || out.role === 'note') || !id || !reply.from) delete out.reply;
  else out.reply = { id, ...reply };
}

function isWakeId(id: unknown): id is string {
  return typeof id === 'string' && id.length <= WAKE_ID_MAX && /^[\w-]+$/.test(id);
}

// Whose reply woke a thread and whom one waits for (API 173), the same.
function fitWaits<T extends { keepWaiting?: Doc<'threads'>['keepWaiting']; wakeWhen?: Doc<'threads'>['wakeWhen'] }>(t: T): T {
  if (t.keepWaiting === undefined && t.wakeWhen === undefined) return t;
  const out = { ...t };
  const k = t.keepWaiting;
  if (k) {
    const { from, app } = cleanReply(k, cutReply);
    if (isWakeId(k.id) && from) out.keepWaiting = { id: k.id, from, ...(app ? { app } : {}) };
    else delete out.keepWaiting;
  }
  const w = t.wakeWhen;
  if (w) {
    const part = (x: string | undefined, n: number) => (x ? cutBytes(shownWords(x), n) : '');
    const [said, topic, person] = [part(w.said, 1200), part(w.topic, 400), part(w.person, 500)];
    if (said && person) out.wakeWhen = { said, ...(topic ? { topic } : {}), person, ...(w.agent ? { agent: true } : {}), ...(w.watched ? { watched: true } : {}) };
    else delete out.wakeWhen;
  }
  return out;
}

function ownerMessage<T extends Record<string, unknown>>(m: T): T {
  if (m.wakeReason === undefined && m.noteCard === undefined && m.startedThreadId === undefined && m.reply === undefined) return m;
  const out: Record<string, unknown> = { ...m };
  fitWakeReason(out);
  fitNoteCard(out);
  fitStartedThread(out);
  fitReply(out);
  return out as T;
}

function fitMessage<T extends Record<string, any>>(m: T): T | undefined {
  // Only an agent's text can be a plan: a tool row's line never gets the room.
  const plan = isPlanRow(m);
  // Its time is an ISO time and its turn a turn id's first characters, as a
  // runner sends them (runner/src/sync.ts toMessageDoc): both go out whole,
  // unscrubbed, to anyone with a shared thread's link (share:view), so
  // anything else in them goes (Codex's review, 18 Nov 2026).
  const out: Record<string, any> = { ...m, text: cutBytes(String(m.text ?? ''), plan ? CAP.planMessage : CAP.message), at: isIsoTime(m.at) ? m.at : new Date().toISOString() };
  if (out.turn !== undefined && !isTurnId(out.turn)) delete out.turn;
  for (const f of ['origin', 'toolKind']) if (typeof out[f] === 'string') out[f] = cutBytes(out[f], 100);
  if (Array.isArray(out.wokeBy)) out.wokeBy = out.wokeBy.slice(0, 5).map((w: any) => ({ kind: cutBytes(String(w?.kind ?? ''), 40), description: cutBytes(String(w?.description ?? ''), 200) }));
  if (Array.isArray(out.buttons)) out.buttons = out.buttons.slice(0, MESSAGE_BUTTONS).map((b: any) => fitButton(b));
  fitWakeReason(out);
  fitNoteCard(out);
  fitStartedThread(out);
  fitReply(out);
  // Only a user's message answers asks; a card has at most a handful.
  const cap = plan ? CAP.planDoc : CAP.messageDoc;
  // They repeat the start of the text, so they're what goes when the row
  // wouldn't fit with them: the message is kept, drawn as plain text. So
  // does a note's card: its pill is then a plain one.
  if (out.answers && docBytes(out) > cap) delete out.answers;
  if (out.noteCard && docBytes(out) > cap) delete out.noteCard;
  if (out.reply && docBytes(out) > cap) delete out.reply;
  return docBytes(out) <= cap ? (out as T) : undefined;
}

// A message links at most this many buttons that the mirror keeps.
const MESSAGE_BUTTONS = 20;
function fitButton(b: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = { id: cutBytes(String(b.id ?? ''), 16), title: cutBytes(String(b.title ?? ''), 200), kind: b.kind === 'send' ? 'send' : 'start' };
  if (typeof b.target === 'string') out.target = cutBytes(b.target, 200);
  if (typeof b.pressedThreadId === 'string') out.pressedThreadId = cutBytes(b.pressedThreadId, 64);
  if (typeof b.failed === 'string') out.failed = cutBytes(b.failed, 300);
  return out;
}

// Whether a row's buttons already say what the runner sent.
function sameButtons(a: unknown[] | undefined, b: unknown[] | undefined): boolean {
  return JSON.stringify(a ?? []) === JSON.stringify(b ?? []);
}

function fitIndexRow<T extends Record<string, any>>(r: T): T | undefined {
  const out: Record<string, any> = { ...r };
  for (const f of ['title', 'preview', 'cwd', 'asked']) if (typeof out[f] === 'string') out[f] = cutBytes(out[f], 300);
  if (typeof out.request === 'string') out.request = cutBytes(out.request, CAP.request);
  if (typeof out.recap === 'string') out.recap = cutBytes(out.recap, CAP.recap);
  if (typeof out.keywords === 'string') out.keywords = cutBytes(out.keywords, CAP.keywords);
  // Only something a Mac shows as a mode: anything else would be just room.
  if (typeof out.permissionMode === 'string') out.permissionMode = cutBytes(out.permissionMode, 16);
  // A state's name: anything longer is nothing an app draws.
  if (typeof out.waitState === 'string') out.waitState = cutBytes(out.waitState, 32);
  if (out.turnStartedAt !== undefined && !isIsoTime(out.turnStartedAt)) delete out.turnStartedAt;
  if (out.startedBy) out.startedBy = { ...out.startedBy, label: cutBytes(String(out.startedBy.label ?? ''), 100), ...(out.startedBy.why !== undefined ? { why: cutBytes(String(out.startedBy.why), 300) } : {}), ...(out.startedBy.threadTitle !== undefined ? { threadTitle: cutBytes(String(out.startedBy.threadTitle), 200) } : {}) };
  return docBytes(out) <= CAP.indexRow ? (out as T) : undefined;
}

// A runner key's projects cut to fit, ones that still don't left out, and
// at most CAP.projects, open ones first.
function fitProjects<T extends Record<string, any>>(caller: Caller, projects: T[]): T[] {
  if (caller.owner) return projects;
  // One per id (the last given wins), so a list can't repeat its way past the count.
  const byId = new Map<string, T>();
  for (const p of projects) byId.set(String(p.id), p);
  const fit = [...byId.values()].map((p) => fitProject(p)).filter((p): p is T => p !== undefined);
  return [...fit.filter((p) => !p.archived), ...fit.filter((p) => p.archived)].slice(0, CAP.projects);
}

function fitProject<T extends Record<string, any>>(p: T): T | undefined {
  const out: Record<string, any> = { ...p };
  for (const f of ['notes', 'goals', 'state']) if (typeof out[f] === 'string') out[f] = cutBytes(out[f], 8_000);
  out.title = cutBytes(String(out.title ?? ''), 300);
  return docBytes(out) <= CAP.projectDoc ? (out as T) : undefined;
}

// A runner key's pushes: at most CAP.pushesPerMinute a minute, so flipping
// threads to "needs you" can't flood the phone.
export async function countMessageBytes(ctx: MutationCtx, runnerId: string, delta: number): Promise<void> {
  const usage = await ctx.db.query('runnerStorage').withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId)).unique();
  if (usage) await ctx.db.patch(usage._id, { messageBytes: Math.max(0, (usage.messageBytes ?? 0) + delta) });
  else if (delta > 0) await ctx.db.insert('runnerStorage', { runnerId, bytes: 0, messageBytes: delta });
}

async function pushAllowed(ctx: MutationCtx, runnerId: string, now: number): Promise<boolean> {
  const minute = Math.floor(now / 60_000);
  const usage = await ctx.db.query('runnerStorage').withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId)).unique();
  const pushes = usage?.pushMinute === minute ? (usage.pushes ?? 0) : 0;
  if (pushes >= CAP.pushesPerMinute) return false;
  if (usage) await ctx.db.patch(usage._id, { pushMinute: minute, pushes: pushes + 1 });
  else await ctx.db.insert('runnerStorage', { runnerId, bytes: 0, pushMinute: minute, pushes: 1 });
  return true;
}

// Every other runner's sidebar row for a thread, marked gone (watchers drop
// it, pruneOld deletes it a day later).
export async function buryIndexRows(ctx: MutationCtx, threadId: string, keepRunnerId: string): Promise<void> {
  for (const row of await ctx.db.query('threadIndex').withIndex('by_threadId', (q) => q.eq('threadId', threadId)).collect()) {
    if (row.runnerId !== keepRunnerId && !row.deleted) await ctx.db.patch(row._id, { deleted: true, updatedMs: Date.now() });
  }
}

// ------------------------------------------------------------ view counts (API 30)
type View = (typeof views)[number];

// Counts a runner's threads from scratch: its first count, and each prune.
async function recountViews(ctx: MutationCtx, runnerId: string): Promise<void> {
  const counts = { hibernating: 0, den: 0, inbox: 0, overflow: 0, total: 0 };
  for await (const t of ctx.db.query('threads').withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId))) {
    counts[t.view]++;
    counts.total++;
  }
  const row = await ctx.db.query('viewCounts').withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId)).unique();
  if (row) await ctx.db.patch(row._id, counts);
  else await ctx.db.insert('viewCounts', { runnerId, ...counts });
}

// A runner's counts, counted from scratch the first time (or for a row from
// before inbox, overflow and total were kept).
async function viewCountsOf(ctx: MutationCtx, runnerId: string) {
  let row = await ctx.db.query('viewCounts').withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId)).unique();
  if (!row || row.inbox === undefined || row.overflow === undefined || row.total === undefined) {
    await recountViews(ctx, runnerId);
    row = await ctx.db.query('viewCounts').withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId)).unique();
  }
  return row!;
}

// A thread written or deleted: called after the write, so a runner with no
// count yet is counted from what's there now, this write included.
export async function moveView(ctx: MutationCtx, runnerId: string, from: View | 'overflow' | undefined, to: View | 'overflow' | undefined): Promise<void> {
  if (from === to) return;
  const row = await ctx.db.query('viewCounts').withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId)).unique();
  if (!row || row.inbox === undefined || row.overflow === undefined || row.total === undefined) return recountViews(ctx, runnerId);
  const next = { hibernating: row.hibernating, den: row.den, inbox: row.inbox, overflow: row.overflow, total: row.total };
  if (from) next[from] = Math.max(0, next[from] - 1);
  else next.total++;
  if (to) next[to]++;
  else next.total = Math.max(0, next.total - 1);
  await ctx.db.patch(row._id, next);
}

// A list (inbox or hibernating) with room again: its most recent
// overflowed thread comes back to it, without waiting for its next write.
async function refill(ctx: MutationCtx, runnerId: string, view: View | 'overflow' | undefined): Promise<void> {
  if (view !== 'inbox' && view !== 'hibernating') return;
  const back = await ctx.db.query('threads').withIndex('by_runner_want', (q) => q.eq('runnerId', runnerId).eq('wantView', view)).order('desc').first();
  if (!back || back.view !== 'overflow') return;
  await ctx.db.patch(back._id, { view, wantView: undefined, updatedMs: Date.now() });
  await moveView(ctx, runnerId, 'overflow', view);
}

// ------------------------------------------------------------ project links (API 40)
// Brings a thread's projectThreads rows in line with its row: one per
// project it's in. No row (deleted) drops them all. A link never carries
// the thread's activity: keeping that current patched a link on every
// turn, about 35 MB a day of I/O (thread 9b6113da), so a project's threads
// come out by when they joined it and phone:projectThreads sorts the page.
async function linkThread(ctx: MutationCtx, threadId: string, t: { runnerId: string; projects?: { id: string }[] } | null): Promise<void> {
  const want = new Set((t?.projects ?? []).map((p) => p.id));
  for await (const row of ctx.db.query('projectThreads').withIndex('by_threadId', (q) => q.eq('threadId', threadId))) {
    if (!t || !want.has(row.projectId)) {
      await ctx.db.delete(row._id);
      continue;
    }
    want.delete(row.projectId);
    if (row.runnerId !== t.runnerId) await ctx.db.patch(row._id, { runnerId: t.runnerId });
  }
  for (const projectId of want) await ctx.db.insert('projectThreads', { runnerId: t!.runnerId, projectId, threadId });
}

// A project id is one runner's. Runners make their own random ones, so two
// never share one by chance (none did across Mike's 86 on 17 Nov 2026), and
// apps from before API 82 (the iPhone and Android ones already out there, an
// open old page) still find a thread's project by its id alone. So a runner
// key may neither make a project with an id another runner has, nor put its
// own thread under one: either would dress its thread as one of the main
// Mac's projects there (Daybreak 141, cross-lab review, 17 Nov 2026). The
// main key's own writes are trusted as they always were.
async function heldElsewhere(ctx: QueryCtx, runnerId: string, id: string): Promise<boolean> {
  for await (const p of ctx.db.query('projects').withIndex('by_project_id', (q) => q.eq('id', id))) if (p.runnerId !== runnerId) return true;
  return false;
}

async function ownProjectsOnly<P extends { id: string }>(ctx: QueryCtx, caller: { owner: boolean }, runnerId: string, projects: P[]): Promise<P[]> {
  if (caller.owner) return projects;
  const out: P[] = [];
  for (const p of projects) if (!(await heldElsewhere(ctx, runnerId, p.id))) out.push(p);
  return out;
}

// The project ids on a thread row, in a fixed order, so upsertThreads can
// tell whether its links need touching without reading them.
// JSON, not a join: ids are any string, and ["a b"] and ["a", "b"] mustn't
// look the same, or the second write skips its links (cross-lab review).
const projectKey = (t: { projects?: { id: string }[] } | null | undefined) => JSON.stringify((t?.projects ?? []).map((p) => p.id).sort());

// Links every thread a runner already had when this table arrived, a page
// at a time so no one transaction reads them all. heartbeat starts it once
// per runner (viewCounts.projectsLinked).
const LINK_PAGE = 100;
export const linkProjects = internalMutation({
  args: { runnerId: v.string(), cursor: v.union(v.string(), v.null()) },
  returns: v.null(),
  handler: async (ctx, { runnerId, cursor }) => {
    const page = await ctx.db
      .query('threads')
      .withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId))
      .paginate({ numItems: LINK_PAGE, cursor });
    for (const t of page.page) await linkThread(ctx, t.threadId, t);
    if (!page.isDone) await ctx.scheduler.runAfter(0, internal.sync.linkProjects, { runnerId, cursor: page.continueCursor });
    return null;
  },
});

// A push goes out when a thread starts needing Mike (needsYou goes from
// false to true), at most one per thread this often, so a status that
// flaps doesn't ring his phone over and over.
const PUSH_COOLDOWN_MS = 30_000;
const CLEAR_WITHIN_MS = 24 * 60 * 60_000;

export const upsertThreads = mutation({
  args: { key: v.string(), threads: v.array(threadDoc) },
  // skipped: a runner key's rows left out for being over a cap (CAP); the
  // runner logs them and carries on. closed: those of them whose id's old
  // rows are still going (clearThread), for a runner to try again soon.
  returns: v.object({ skipped: v.array(v.string()), closed: v.optional(v.array(v.string())) }),
  handler: async (ctx, { key, threads }) => {
    const caller = await runnerAuth(ctx, key, 'upsertThreads');
    threads = clean(threads);
    const closed: string[] = [];
    const now = Date.now();
    const skipped: string[] = [];
    const callerBox = caller.box ? await ctx.db.get('boxes', caller.box.id as Id<'boxes'>) : undefined;
    const boxesByRunner = new Map<string, Doc<'boxes'> | null>();
    const boxFor = async (runnerId: string) => {
      if (callerBox !== undefined) return callerBox;
      if (boxesByRunner.has(runnerId)) return boxesByRunner.get(runnerId)!;
      const row = await ctx.db.query('boxes').withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId)).first();
      boxesByRunner.set(runnerId, row);
      return row;
    };
    for (const given of threads) {
      checkRunnerId(given.runnerId);
      // Every runner's links are held to web pages, the main Mac's too (webLinksOnly).
      const sent = fitWaits(webLinksOnly(given));
      let t = caller.owner ? sent : fitThread(sent);
      if (!t) {
        skipped.push(given.threadId);
        continue;
      }
      const existing = await threadRow(ctx, t.threadId);
      // A runner key writes only its own threads, and never one that's
      // another runner's: the row says where the phone's commands for it go
      // and carries its secret card's key (docs/protocol/keys.md, "Runner keys").
      // A box key only its one thread (runnerAccess.ts ownThreadOnly).
      if (!mayWrite(caller, t.runnerId, existing?.runnerId, t.threadId)) throw forbidden(`write thread ${t.threadId}`);
      // A deleted box's thread stays archived/deleted (boxes.ts deleteThread):
      // a final save-time sync while archiving must never resurface it.
      const boxRow = await boxFor(t.runnerId);
      if (boxRow?.deletedAt !== undefined && boxRow.threadId === t.threadId) {
        skipped.push(t.threadId);
        continue;
      }
      // Only its own runner's projects (heldElsewhere), and only so many: each
      // is a lookup when the phones read the thread (phone.ts projectOwners).
      if (t.projects?.length && !caller.owner) {
        const projects = await ownProjectsOnly(ctx, caller, t.runnerId, t.projects.slice(0, CAP.threadProjects));
        if (projects.length !== t.projects.length) t = { ...t, projects: projects.length ? projects : undefined };
      }
      // Nor the main key as a runner that has a key of its own (lib.ts actAs).
      if (caller.owner && (await hasLiveKey(ctx, t.runnerId))) throw forbidden(`write threads as runner ${t.runnerId} with the main key, as that runner has a key of its own`);
      // A new row: not under an id another runner has had, or with
      // anything left under it (a pruned thread's messages).
      if (!existing && !(await claimable(ctx, caller, t.threadId))) throw forbidden(`write thread ${t.threadId}`);
      let slug = t.share?.slug;
      if (slug) {
        const threadId = t.threadId;
        let state = await slugState(ctx, caller, threadId, slug);
        // A runner key's new link is kept to a link's shape, and to so many
        // retired ones a thread: each change leaves a tombstone for good, and
        // a key looping on 7 KB slugs grew the table until the thread's own
        // purge couldn't read them (R15). Past that it keeps the link it has.
        if (state === 'free' && !caller.owner && existing?.share?.slug !== slug && (!LINK_SLUG.test(slug) || (await ctx.db.query('threadTombstones').withIndex('by_threadId', (q) => q.eq('threadId', threadId)).take(MAX_TOMBSTONES_A_THREAD)).length >= MAX_TOMBSTONES_A_THREAD)) state = 'retired';
        // A write that stops sharing always goes in (on the link the row
        // has): only one that would show a link is refused.
        if (state === 'taken' && t.share?.access === 'link') throw forbidden('use that share link');
        if (state !== 'free') {
          // The row keeps the link it has, if that one's still good (a late
          // write mustn't take down the current link); else none.
          // A write that stops sharing stops it on the kept link too.
          const { share: given, ...rest } = t;
          const good = existing?.runnerId === t.runnerId && existing.share?.slug && (await slugState(ctx, caller, t.threadId, existing.share.slug)) === 'free' ? existing.share : undefined;
          const kept = good && given && given.access !== 'link' ? { ...good, access: given.access } : good;
          t = kept ? { ...rest, share: kept } : rest;
          slug = kept?.slug;
        }
      }
      // The owner writing a thread another runner had (only the owner can):
      // it starts clean, so nothing that runner wrote under the id (its
      // messages, pictures, link, sidebar row) shows as the new one's.
      const transfer = existing !== null && existing.runnerId !== t.runnerId;
      // Don't let the owner's stale sync flush take back (or resurrect after
      // deletion on T) a thread whose latest switched move involving this
      // writer moved it away (Moves F2).
      if (transfer || (!existing && caller.owner)) {
        let latestForWriter: Doc<'threadMoves'> | undefined;
        for await (const m of ctx.db.query('threadMoves').withIndex('by_thread', (q) => q.eq('threadId', t.threadId))) {
          if (m.state !== 'claimed' && m.state !== 'done') continue;
          if (m.from !== t.runnerId && m.to !== t.runnerId) continue;
          if (!latestForWriter || m.createdAt > latestForWriter.createdAt) latestForWriter = m;
        }
        if (latestForWriter && latestForWriter.from === t.runnerId && latestForWriter.to !== t.runnerId) {
          skipped.push(t.threadId);
          continue;
        }
      }
      // Its old rows first: with more than this mutation may read, the
      // takeover waits (skipped, sent again) while they go in runs of their
      // own. Likewise any write under an id whose rows are still going.
      if (transfer ? !(await clearThread(ctx, t.threadId, existing.runnerId, existing.share, 'moving')) : await clearingOf(ctx, t.threadId)) {
        skipped.push(t.threadId);
        // Only the owner's: a runner key's thread on its way away isn't worth its trying again.
        if (caller.owner) closed.push(t.threadId);
        continue;
      }
      // A runner key's views are capped (CAP), the most recent in them: past
      // the cap, the view's oldest row moves out of the list (view
      // "overflow", wantView where it belongs), or this one does if it's
      // the oldest. Nothing under either is touched: messages, pictures and
      // share link stay, a read by id still shows the thread where it
      // belongs, and the next write of it brings it back if it's recent.
      // Counted from viewCounts and only the oldest row read: a view with
      // thousands of rows is never read whole here. A new thread past the
      // runner key's total (CAP.threads) waits: left out and said, so the
      // runner sends it again later; nothing is deleted to make room.
      let stored: { view: Doc<'threads'>['view']; wantView?: (typeof views)[number] } = { view: t.view };
      if (!caller.owner) {
        const vc = await viewCountsOf(ctx, t.runnerId);
        if (!existing && (vc.total ?? 0) >= CAP.threads) {
          skipped.push(t.threadId);
          continue;
        }
        // A box has its one thread, and moves no other row in or out of a list.
        if (!caller.box && (t.view === 'inbox' || t.view === 'hibernating') && (!existing || existing.view !== t.view) && (vc[t.view] ?? 0) >= CAP.threadsInView) {
          const oldest = await ctx.db.query('threads').withIndex('by_runner_view', (q) => q.eq('runnerId', t.runnerId).eq('view', t.view)).first();
          if (!oldest || (oldest.lastActivityMs ?? 0) >= (t.lastActivityMs ?? 0)) stored = { view: 'overflow', wantView: t.view };
          else {
            const was = oldest.view;
            await ctx.db.patch(oldest._id, { view: 'overflow', wantView: t.view, updatedMs: now });
            await moveView(ctx, oldest.runnerId, was, 'overflow');
          }
        }
      }
      // The owner making a thread, or taking one over: any other runner's
      // sidebar row for it goes, a fresh insert's included.
      if (caller.owner && (transfer || !existing)) await buryIndexRows(ctx, t.threadId, t.runnerId);
      if (!transfer && existing?.share?.slug && existing.share.slug !== slug) await retireSlug(ctx, t.threadId, existing.runnerId, existing.share.slug);
      // A link is one thread's: any other row with it (from before this
      // check) loses it to the owner's.
      if (slug && caller.owner) {
        for (const other of await ctx.db.query('threads').withIndex('by_share_slug', (q) => q.eq('share.slug', slug)).collect()) {
          if (other.threadId !== t.threadId) await ctx.db.patch(other._id, { share: undefined, updatedMs: now });
        }
        for (const gone of await ctx.db.query('threadTombstones').withIndex('by_slug', (q) => q.eq('slug', slug)).take(100)) await ctx.db.delete('threadTombstones', gone._id);
      }
      const before = transfer ? null : existing;
      const wantsPush = t.needsYou && before !== null && !before.needsYou && (before.pushedAt ?? 0) < now - PUSH_COOLDOWN_MS;
      // It stopped needing Mike after a push went out for it (seen on the
      // Mac, answered, archived): the phones take that notification down
      // (push:clear). Not for one pushed more than a day ago, which the
      // phone's own tidying on opening has long since dealt with. Only for
      // an alert push:notify really delivered (alertedAt, which the clear
      // uses up): a flip back within the push cooldown, past a runner's push
      // allowance, or with every phone holding its alert sends none, so a
      // runner toggling a thread could otherwise send a silent clear to
      // every phone each time, using up the backend's relay allowance with
      // nothing on any screen (Daybreak 169).
      const wantsClear = before?.needsYou === true && !t.needsYou && (before.alertedAt ?? 0) > now - CLEAR_WITHIN_MS;
      // A held push stays held only while the thread still needs Mike.
      const held = t.needsYou && before?.pushHeldAt && !wantsPush ? { pushHeldAt: before.pushHeldAt } : {};
      const row = { ...t, ...stored, updatedMs: now };
      // What it was, read before the write replaces the row.
      const was = existing ? { view: existing.view, runnerId: existing.runnerId } : undefined;
      // Charged to the runner's allowance before the write, so the row's
      // alert is used up only by a clear that's really sent.
      const doPush = wantsPush && (caller.owner || (await pushAllowed(ctx, t.runnerId, now)));
      const doClear = wantsClear && (caller.owner || (await pushAllowed(ctx, t.runnerId, now)));
      const cleared = !doClear && before?.alertedAt !== undefined ? { alertedAt: before.alertedAt } : {};
      if (existing) await ctx.db.replace(existing._id, { ...row, ...(wantsPush ? { pushedAt: now } : before?.pushedAt ? { pushedAt: before.pushedAt } : {}), ...held, ...cleared });
      else await ctx.db.insert('threads', row);
      if (transfer && was) {
        await moveView(ctx, was.runnerId, was.view, undefined);
        await moveView(ctx, t.runnerId, undefined, row.view);
      } else {
        await moveView(ctx, t.runnerId, was?.view, row.view);
        // It left a capped list: an overflowed one takes the room.
        if (was && was.view !== row.view && !caller.box) await refill(ctx, t.runnerId, was.view);
      }
      // Archived (the den): a thread's box on a virtual runner is deleted (boxHooks.ts).
      if (row.view === 'den' && was?.view !== 'den') await archiveSoon(ctx, t.threadId);
      // Most writes are a status flip in the same projects: only a new
      // thread, one taken over, or one whose projects changed reads its links.
      if (!existing || transfer || projectKey(existing) !== projectKey(row)) await linkThread(ctx, t.threadId, row);
      if (doPush) await ctx.scheduler.runAfter(0, internal.push.notify, { threadId: t.threadId });
      if (doClear) await ctx.scheduler.runAfter(0, internal.push.clear, { threadId: t.threadId });
    }
    return { skipped, ...(closed.length ? { closed } : {}) };
  },
});

// Whether Mike is at this runner's Mac, sent by the runner when it changes
// (API 3). Leaving sends the pushes that were held back while he was there,
// for threads that still need him.
export const setPresence = mutation({
  args: { key: v.string(), runnerId: v.string(), atMac: v.boolean() },
  returns: v.null(),
  handler: async (ctx, { key, runnerId, atMac }) => {
    const caller = await runnerAuth(ctx, key, 'setPresence');
    await actAs(ctx, caller, runnerId);
    const runner = await ctx.db
      .query('runners')
      .withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId))
      .unique();
    if (runner) await ctx.db.patch(runner._id, { atMac, atMacAt: Date.now() });
    if (atMac) return null;
    await sendHeldPushes(ctx, runnerId, Date.now());
    return null;
  },
});

// Sends a runner's held pushes, for threads that still need him, a batch
// at a time: each batch commits on its own and schedules the next. A
// secondary runner's key may keep 3,000 rows of up to 8 KB, and held them
// all (needsYou flipped ten a minute while it said Mike was there), which
// one collect read past a mutation's 16 MiB and failed every time, for
// every runner the cron was draining with it (Daybreak 119, 13 Nov 2026).
const HELD_BATCH = 16;

// Each drain is finite (Daybreak 148, 17 Nov 2026). It only takes rows held
// at or before `before`, when the drain began: push.notify holds a push
// again when Mike is back at the Mac (devices.holdPush stamps it with the
// time it ran, after the drain began), and a drain that took those too
// could be fed for ever by a secondary runner that keeps saying he's there
// and keeps its threads needing him. And it stops as soon as the runner
// counts as present again (said he's there and still checking in): what's
// left stays held for when he next leaves.
async function sendHeldPushes(ctx: MutationCtx, runnerId: string, before: number): Promise<void> {
  // Only rows with a held push: reading all of them grew with every
  // thread kept (docs/convex-backend.md, "Usage and the free plan").
  const held = await ctx.db
    .query('threads')
    .withIndex('by_runner_pushHeld', (q) => q.eq('runnerId', runnerId).gt('pushHeldAt', 0).lte('pushHeldAt', before))
    .take(HELD_BATCH + 1);
  for (const t of held.slice(0, HELD_BATCH)) {
    await ctx.db.patch(t._id, { pushHeldAt: undefined });
    if (t.needsYou) await ctx.scheduler.runAfter(0, internal.push.notify, { threadId: t.threadId, held: true });
  }
  if (held.length > HELD_BATCH) await ctx.scheduler.runAfter(0, internal.sync.drainHeldPushes, { runnerId, before });
}

// One runner's next batch (sendHeldPushes), in a transaction of its own.
// `before` is optional only for drains an older deployment scheduled: one
// of those takes its own start as the cut-off, which still ends.
export const drainHeldPushes = internalMutation({
  args: { runnerId: v.string(), before: v.optional(v.number()) },
  returns: v.null(),
  handler: async (ctx, { runnerId, before }) => {
    if (await presentAt(ctx, runnerId)) return null;
    await sendHeldPushes(ctx, runnerId, Math.min(before ?? Date.now(), Date.now()));
    return null;
  },
});

// A Mac whose lid closed while Mike was at it never says he left: its
// runner sleeps with it. Its held pushes waited for a setPresence that
// didn't come, so the phone never buzzed for a thread that needed him (13
// Nov 2026, the implicit state machines scan). A runner that's said he's
// there but stopped checking in counts as away (devices.ts threadForPush
// already reads it so for new pushes), and what it held goes now. Its
// atMac stays: when the Mac wakes and checks in, he's there again.
// A runner that said he left can still have one held: a push held again by
// a notify that read him there just before he went, after his leave's drain
// had finished (devices.holdPush, Codex's review of Daybreak 148). Those
// go here too, so nothing held while he's away outlasts the next tick.
// This only hands each such runner's drain to a mutation of its own
// (drainHeldPushes), so one runner's backlog can't fail or roll back
// another's (Daybreak 119).
export const sendStaleHeldPushes = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const now = Date.now();
    for (const r of await ctx.db.query('runners').collect()) {
      if (r.atMac && now - (r.lastSeenAt ?? 0) < PRESENCE_FRESH_MS) continue;
      const any = await ctx.db
        .query('threads')
        .withIndex('by_runner_pushHeld', (q) => q.eq('runnerId', r.runnerId).gt('pushHeldAt', 0))
        .first();
      if (any) await ctx.scheduler.runAfter(0, internal.sync.drainHeldPushes, { runnerId: r.runnerId, before: now });
    }
    return null;
  },
});

export const THREAD_REMOVALS_PER_CALL = 100;
export const INDEX_ROWS_PER_CALL = 100;
export const INDEX_KEEP_PER_CALL = 20_000;

function threadIdsForCall(ids: string[], max: number): string[] {
  if (ids.length > max || !ids.every(isThreadId)) throw new ConvexError({ kind: 'badArgs', message: `Send at most ${max} valid thread ids at a time` });
  return [...new Set(ids)];
}

export const removeThreads = mutation({
  // `runnerId` (API 92): the runner whose threads went. A row that's
  // another runner's is left alone, whatever the key: the main Mac's owner
  // key removed threads it had moved to another Mac, their rows there and
  // all (David Clark's fork, 16 Nov 2026).
  args: { key: v.string(), threadIds: v.array(v.string()), runnerId: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { key, threadIds, runnerId }) => {
    threadIds = threadIdsForCall(threadIds, THREAD_REMOVALS_PER_CALL);
    const caller = await runnerAuth(ctx, key, 'removeThreads');
    if (runnerId !== undefined) await actAs(ctx, caller, runnerId);
    for (const threadId of threadIds) {
      const row = await ctx.db
        .query('threads')
        .withIndex('by_threadId', (q) => q.eq('threadId', threadId))
        .unique();
      // A runner key leaves alone what isn't its own thread, there or not (ownThread).
      if (!caller.owner && !(row && mayTouch(caller, row.runnerId, threadId))) continue;
      if (runnerId !== undefined && row && row.runnerId !== runnerId) continue;
      // The owner key, in either form, leaves alone a thread (or what's left
      // under an id) of a runner with a live key of its own, as actAs would
      // refuse it that runner: the form without `runnerId`, which older
      // runners send, never checked it (Daybreak 178).
      if (await ownerKeptOut(ctx, caller, threadId, row)) continue;
      await archiveSoon(ctx, threadId);
      await dropThread(ctx, threadId, row, !caller.box);
    }
    return null;
  },
});

// ------------------------------------------------------------ reply pictures
// What an agent showed Mike, for the phone (API 24; schema.ts, replyImages):
// the runner asks what's up (replyImages), uploads each new file to an upload
// URL (iconUploadUrl) and records it (addReplyImage).

export const replyImages = query({
  args: { key: v.string(), threadId: v.string() },
  returns: v.array(v.object({ seq: v.number(), path: v.string() })),
  handler: async (ctx, { key, threadId }) => {
    const caller = await runnerAuth(ctx, key, 'replyImages');
    // Its id's old rows still going: none of them count as sent, so the runner sends its own.
    if ((await ownThread(ctx, caller, threadId)) === 'none' || (await closedId(ctx, threadId))) return [];
    const out = [];
    for await (const img of ctx.db.query('replyImages').withIndex('by_thread_seq', (q) => q.eq('threadId', threadId))) out.push({ seq: img.seq, path: img.path });
    return out;
  },
});

export const addReplyImage = mutation({
  args: {
    key: v.string(),
    threadId: v.string(),
    seq: v.number(),
    path: v.string(),
    src: v.optional(v.string()),
    pinned: v.optional(v.boolean()),
    storageId: v.id('_storage'),
    mediaType: v.string(),
    width: v.optional(v.number()),
    height: v.optional(v.number()),
  },
  returns: pictureAnswer,
  handler: async (ctx, { key, ...sent }) => {
    const caller = await runnerAuth(ctx, key, 'addReplyImage');
    checkPicture(caller, sent, sent.seq === 0 && sent.src !== undefined && REVIEW_SRC.test(sent.src) ? REVIEW_MEDIA_TYPES : REPLY_TYPES);
    const img = clean(sent);
    const mine = await ownThread(ctx, caller, img.threadId);
    // The owner key on a thread it's kept off (ownThread) marks nothing as attached (mustMayUseStorage).
    if (caller.owner && mine === 'none') return (await freeStorage(ctx, caller, img.storageId), null);
    await mustMayUseStorage(ctx, caller, img.storageId);
    // No row to put it on: the upload goes, unless something else has it.
    if (mine === 'none') return (await freeStorage(ctx, caller, img.storageId), null);
    // Its id's old rows still going (only the owner gets here): so does this
    // upload, and the runner keeps the picture to send again.
    if (await closedId(ctx, img.threadId)) return (await freeStorage(ctx, caller, img.storageId), { later: true as const });
    // Sent twice (a retry after a lost reply): keep the first, drop the copy.
    const same = await ctx.db
      .query('replyImages')
      .withIndex('by_thread_seq', (q) => q.eq('threadId', img.threadId).eq('seq', img.seq))
      .filter((q) => q.eq(q.field('path'), img.path))
      .first();
    if (same) await freeStorage(ctx, caller, img.storageId);
    else {
      await mustBeUnnamed(ctx, caller, img.storageId);
      await ctx.db.insert('replyImages', img);
    }
    return null;
  },
});

const previewKey = { key: v.string(), threadId: v.string(), path: v.string() };

async function previewRow(ctx: QueryCtx | MutationCtx, threadId: string, pathHash: string) {
  return ctx.db.query('sharedPreviews')
    .withIndex('by_thread_seq', (q) => q.eq('threadId', threadId).eq('pathHash', pathHash)).unique();
}

export const sharedPreview = query({
  args: previewKey,
  returns: v.union(v.null(), v.object({ url: v.string(), mediaType: v.string(), modifiedAt: v.string() })),
  handler: async (ctx, { key, threadId, path }) => {
    const caller = await runnerAuth(ctx, key, 'sharedPreview');
    const thread = await threadRow(ctx, threadId);
    if (!thread || !mayTouch(caller, thread.runnerId, threadId) || await closedId(ctx, threadId)) return null;
    if (!path || utf8Bytes(path) > PICTURE_PATH) return null;
    const row = await previewRow(ctx, threadId, await sha256(path));
    const url = row && await ctx.storage.getUrl(row.storageId);
    return url && row ? { url, mediaType: row.mediaType, modifiedAt: row.modifiedAt } : null;
  },
});

export const setSharedPreview = mutation({
  args: {
    ...previewKey,
    file: v.optional(v.object({
      storageId: v.id('_storage'), modifiedAt: v.string(), mediaType: v.string(),
    })),
  },
  returns: v.null(),
  handler: async (ctx, { key, threadId, path, file }) => {
    const caller = await runnerAuth(ctx, key, 'setSharedPreview');
    const owns = !file && caller.owner || await ownThread(ctx, caller, threadId) === 'yes';
    if (!await threadRow(ctx, threadId) || !owns || await closedId(ctx, threadId)) {
      throw forbidden('change previews for this thread');
    }
    if (!path || utf8Bytes(path) > PICTURE_PATH) throw tooBig('a preview path', PICTURE_PATH);
    const pathHash = await sha256(path);
    const previous = await previewRow(ctx, threadId, pathHash);
    const replacedStorageId = previous?.storageId;
    if (file) {
      const meta = await ctx.db.system.get('_storage', file.storageId);
      if (!meta || meta.size > MAX_RUNNER_UPLOAD_BYTES) throw tooBig('a shared preview', MAX_RUNNER_UPLOAD_BYTES);
      if (!['text/plain', 'image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(file.mediaType) || !isIsoTime(file.modifiedAt)) {
        throw forbidden('store invalid preview metadata');
      }
      await mustMayUseStorage(ctx, caller, file.storageId);
      if (replacedStorageId === file.storageId) return null;
      if (caller.owner && !(await ctx.db.query('relayUploads').withIndex('by_storageId', (q) => q.eq('storageId', file.storageId)).first())) {
        throw forbidden('use a file that was not uploaded for sharing');
      }
      if (await storageInUse(ctx, file.storageId)) throw forbidden('put one stored file on two rows');
      if (previous) await ctx.db.patch('sharedPreviews', previous._id, file);
      else {
        const rows = await ctx.db.query('sharedPreviews')
          .withIndex('by_thread_seq', (q) => q.eq('threadId', threadId)).take(20);
        if (rows.length === 20) throw tooMany('shared previews per thread', 20);
        const name = clean(path.split(/[\\/]/).pop() || 'File');
        await ctx.db.insert('sharedPreviews', { threadId, pathHash, name, ...file });
      }
    } else if (previous) {
      await ctx.db.delete('sharedPreviews', previous._id);
    }
    if (replacedStorageId) await deleteIfUnused(ctx, replacedStorageId);
    return null;
  },
});

// ------------------------------------------------------------ shared pictures
// A shared thread's pictures (API 8; docs/website.md, "Sharing"): the runner
// asks what's up (shareImages), uploads each new file to an upload URL
// (iconUploadUrl serves for these too) and records it (addShareImage).
// When the thread stops being shared it drops them all.

// The thread is the caller's (dropShareImages checks), so its pictures are too.
async function dropImages(ctx: MutationCtx, threadId: string): Promise<number> {
  let n = 0;
  for await (const img of ctx.db.query('shareImages').withIndex('by_thread_seq', (q) => q.eq('threadId', threadId))) {
    await ctx.db.delete(img._id);
    await deleteIfUnused(ctx, img.storageId);
    n++;
  }
  return n;
}

export const shareImages = query({
  args: { key: v.string(), threadId: v.string() },
  returns: v.array(v.object({ seq: v.number(), path: v.string() })),
  handler: async (ctx, { key, threadId }) => {
    const caller = await runnerAuth(ctx, key, 'shareImages');
    if ((await ownThread(ctx, caller, threadId)) === 'none' || (await closedId(ctx, threadId))) return [];
    const out = [];
    for await (const img of ctx.db.query('shareImages').withIndex('by_thread_seq', (q) => q.eq('threadId', threadId))) out.push({ seq: img.seq, path: img.path });
    return out;
  },
});

export const addShareImage = mutation({
  args: {
    key: v.string(),
    threadId: v.string(),
    seq: v.number(),
    path: v.string(),
    src: v.optional(v.string()),
    storageId: v.id('_storage'),
    mediaType: v.string(),
    width: v.optional(v.number()),
    height: v.optional(v.number()),
  },
  returns: pictureAnswer,
  handler: async (ctx, { key, ...sent }) => {
    const caller = await runnerAuth(ctx, key, 'addShareImage');
    checkPicture(caller, sent);
    const img = clean(sent);
    const mine = await ownThread(ctx, caller, img.threadId);
    // The owner key on a thread it's kept off (ownThread) marks nothing as attached (mustMayUseStorage).
    if (caller.owner && mine === 'none') return (await freeStorage(ctx, caller, img.storageId), null);
    await mustMayUseStorage(ctx, caller, img.storageId);
    if (mine === 'none') return (await freeStorage(ctx, caller, img.storageId), null);
    if (await closedId(ctx, img.threadId)) return (await freeStorage(ctx, caller, img.storageId), { later: true as const });
    // Sent twice (a retry after a lost reply): keep the first, drop the copy.
    const same = await ctx.db
      .query('shareImages')
      .withIndex('by_thread_seq', (q) => q.eq('threadId', img.threadId).eq('seq', img.seq))
      .filter((q) => q.eq(q.field('path'), img.path))
      .first();
    if (same) await freeStorage(ctx, caller, img.storageId);
    else {
      await mustBeUnnamed(ctx, caller, img.storageId);
      await ctx.db.insert('shareImages', img);
    }
    return null;
  },
});

export const dropShareImages = mutation({
  args: { key: v.string(), threadId: v.string() },
  returns: v.number(),
  handler: async (ctx, { key, threadId }) => {
    const caller = await runnerAuth(ctx, key, 'dropShareImages');
    if ((await ownThread(ctx, caller, threadId)) === 'none') return 0;
    return dropImages(ctx, threadId);
  },
});

// ------------------------------------------------------------ runner-wide lists in pages (API 128)
// A runner key may hold 3,000 thread rows of 8 KB (CAP.threads), more than
// one function may read (Convex's 16 MiB), so what goes over all of a
// runner's threads (threadsOf, messageHeads, sharedThreads, prune) goes a
// page at a time from API 128 (Daybreak 230): with `cursor` (null for the
// first page) a call reads at most a page of rows and LIST_PAGE_BYTES of
// them, plus one lookup a row, and answers { page, cursor, done }. Without
// it (a runner from before 128) the answer is the old whole list: the main
// key's as it always was (its runner is trusted with its own), a runner
// key's only while it fits LEGACY_LIST (its rows and lookups both counted),
// refused past it, so no call reads more than that. A page read again as a
// live query is held to where its first answer ended (Convex's query
// journal), which can be more than a page by then: a runner key's page with
// more rows than asked for, or lookups past PAGE_LOOKUP_BYTES, is refused
// rather than read on (Codex's review).
const listCursor = v.optional(v.union(v.string(), v.null()));
const LIST_PAGE_BYTES = 2 * 1024 * 1024;
const PAGE_LOOKUP_BYTES = 8 * 1024 * 1024;
const LEGACY_LIST = { rows: 2_000, bytes: 8 * 1024 * 1024 };
const pageOf = <T extends GenericValidator>(item: T) => v.object({ page: v.array(item), cursor: v.string(), done: v.boolean() });

// A runner's threads (by `index`) for one of those calls: a page, or for a
// call without a cursor every row, with `charge` counting the lookups each
// row makes against the call's budget.
async function runnerThreads(
  ctx: QueryCtx,
  caller: Caller,
  what: string,
  runnerId: string,
  rows: () => { paginate: (o: { numItems: number; cursor: string | null; maximumBytesRead: number }) => Promise<{ page: Doc<'threads'>[]; continueCursor: string; isDone: boolean }> } & AsyncIterable<Doc<'threads'>>,
  cursor: string | null | undefined,
  numItems: number,
  match: (row: Doc<'threads'>) => boolean = () => true,
): Promise<{ rows: Doc<'threads'>[]; cursor: string; done: boolean; charge: (doc: unknown) => void }> {
  const tooMuch = (more: string) => new ConvexError({ kind: 'badArgs', message: `${what} ${more} for one call of a runner key${cursor === undefined ? ': update this runner, which reads it in pages (API 128)' : ''}` });
  let bytes = 0;
  const budget = cursor === undefined ? LEGACY_LIST.bytes : PAGE_LOOKUP_BYTES;
  const charge = (doc: unknown) => {
    if (caller.owner) return;
    bytes += docBytes(doc);
    if (bytes > budget) throw tooMuch('is more than it may read');
  };
  // A box's key hears of its own thread only (ownThreadOnly), so only that
  // row is read, by its id, however many threads its virtual runner has.
  if (caller.box) {
    const threadId = caller.box.threadId;
    const own = (await ctx.db.query('threads').withIndex('by_threadId', (q) => q.eq('threadId', threadId)).take(10)).filter((row) => row.runnerId === runnerId && match(row));
    return { rows: own, cursor: '', done: true, charge };
  }
  if (cursor !== undefined) {
    const page = await rows().paginate({ numItems, cursor, maximumBytesRead: LIST_PAGE_BYTES });
    if (!caller.owner && page.page.length > numItems) throw tooMuch(`has more than ${numItems} rows a page`);
    return { rows: page.page, cursor: page.continueCursor, done: page.isDone, charge };
  }
  let n = 0;
  const out: Doc<'threads'>[] = [];
  for await (const row of rows()) {
    if (!caller.owner && ++n > LEGACY_LIST.rows) throw tooMuch(`has more than ${LEGACY_LIST.rows} rows`);
    charge(row);
    out.push(row);
  }
  return { rows: out, cursor: '', done: true, charge };
}

// After a runner has written everything it has: rows of its that it no
// longer knows (deleted while it was offline) go. A page of its rows a call
// (PRUNE_PAGE, LIST_PAGE_BYTES), and at most PRUNE_DROPS of them dropped,
// each a thread's worth of work (dropThread): past that the answer's
// cursor is the one it was given, so the next call reads the same stretch
// again, now without those. A runner from before API 128 (no cursor) gets
// one such call's worth, read as far as LEGACY_LIST, and the count. Its view counts are
// kept by each drop (moveView), so nothing reads its rows whole to count
// them again.
const PRUNE_PAGE = 200;
const PRUNE_DROPS = 25;
export const prune = mutation({
  args: { key: v.string(), runnerId: v.string(), keep: v.array(v.string()), cursor: listCursor },
  returns: v.union(v.number(), v.object({ removed: v.number(), cursor: v.union(v.string(), v.null()), done: v.boolean() })),
  handler: async (ctx, { key, runnerId, keep, cursor }) => {
    const caller = await runnerAuth(ctx, key, 'prune');
    await actAs(ctx, caller, runnerId);
    const keepSet = new Set(keep);
    const budget = clearBudget(ctx);
    let n = 0;
    let more = false;
    // As removeThreads: its messages and pictures go with it, and the id
    // gets a tombstone, so nothing private is left under it for another
    // runner's key to pick up with a row of its own.
    const drop = async (row: Doc<'threads'>) => {
      // As it is now: an earlier drop can have brought it back from
      // overflow into a list (refill), and the counts go by its view.
      const now = await ctx.db.get('threads', row._id);
      if (!now) return;
      await dropThread(ctx, now.threadId, now);
      n++;
    };
    // A runner from before API 128 (no cursor) asks once a start: its rows
    // are read on past the kept ones, as far as LEGACY_LIST, so one it
    // deleted after a long run of kept ones still goes (Codex's review).
    if (cursor === undefined) {
      let rows = 0;
      for await (const row of ctx.db.query('threads').withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId))) {
        budget.bytes += docBytes(row);
        if (++rows > LEGACY_LIST.rows || budget.bytes > LEGACY_LIST.bytes) break;
        if (keepSet.has(row.threadId)) continue;
        await drop(row);
        if (n >= PRUNE_DROPS) break;
      }
      return n;
    }
    const page = await ctx.db
      .query('threads')
      .withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId))
      .paginate({ numItems: PRUNE_PAGE, cursor, maximumBytesRead: LIST_PAGE_BYTES });
    // What the page read comes out of what its drops may read clearing rows
    // (clearBudget), so the call as a whole stays inside Convex's limit.
    for (const row of page.page) budget.bytes += docBytes(row);
    for (const row of page.page) {
      if (keepSet.has(row.threadId)) continue;
      if (n >= PRUNE_DROPS) {
        more = true;
        break;
      }
      await drop(row);
    }
    return more ? { removed: n, cursor, done: false } : { removed: n, cursor: page.continueCursor, done: page.isDone };
  },
});

// The ids of a runner's rows that are shared by link, so anyone with the slug
// can read them (share.ts). The runner checks them against its own threads on
// every start and every hour after (runner/src/sync.ts reconcileShares): one
// it has deleted goes, and one it has stopped sharing is written again. Only
// the shared rows are read, by index (API 60), a page at a time (API 128).
const SHARED_PAGE = 200;
export const sharedThreads = query({
  args: { key: v.string(), runnerId: v.string(), cursor: listCursor },
  returns: v.union(v.array(v.string()), pageOf(v.string())),
  handler: async (ctx, { key, runnerId, cursor }) => {
    const caller = await runnerAuth(ctx, key, 'sharedThreads');
    await actAs(ctx, caller, runnerId);
    const got = await runnerThreads(ctx, caller, 'Shared threads', runnerId, () => ctx.db.query('threads').withIndex('by_runner_share', (q) => q.eq('runnerId', runnerId).eq('share.access', 'link')), cursor, SHARED_PAGE, (row) => row.share?.access === 'link');
    // A box hears of its own thread only (ownThreadOnly), as with every list here.
    const page = got.rows.filter((row) => ownThreadOnly(caller, row.threadId)).map((row) => row.threadId);
    return cursor === undefined ? page : { page, cursor: got.cursor, done: got.done };
  },
});

/**
 * What a box's key heartbeat says of which machine holds the key
 * (boxes.keyMachineId, boxService.ts identify): the machine id it sends, if
 * none is known yet; or, with none sent, the machine resumed alone to find
 * out (boxes.unsure.resumed), once HEARD_AFTER_MS has passed since (so a
 * heartbeat sent before it isn't taken for its).
 */
const HEARD_AFTER_MS = 30_000;
async function heardFrom(ctx: MutationCtx, row: Doc<'boxes'>, machineId: string | undefined): Promise<Partial<Doc<'boxes'>>> {
  if (row.keyAttempt === undefined) return {};
  // A machine being deleted is never named the key holder's.
  const condemned = async (id: string) => (await ctx.db.query('boxCondemned').withIndex('by_machine', (q) => q.eq('providerBoxId', id)).first()) !== null;
  if (machineId !== undefined && (await condemned(machineId))) return {};
  if (machineId !== undefined && MACHINE_ID.test(machineId)) {
    if (row.keyMachineId === undefined) return { keyMachineId: machineId, unsure: undefined };
    return row.keyMachineId === machineId && row.unsure ? { unsure: undefined } : {};
  }
  const r = row.unsure?.resumed;
  if (r && r.machine === row.providerBoxId && !(await condemned(r.machine)) && row.providerAttempt === row.keyAttempt && Date.now() >= r.at + HEARD_AFTER_MS && (row.keyMachineId === undefined || row.keyMachineId === r.machine)) return { keyMachineId: r.machine, unsure: undefined };
  return {};
}

export const heartbeat = mutation({
  args: {
    key: v.string(),
    runner: v.object({
      runnerId: v.string(),
      name: v.string(),
      version: v.string(),
      release: v.optional(v.string()),
      startedAt: v.string(),
      draining: v.boolean(),
      threadCount: v.number(),
      usagePools: v.optional(v.array(usagePool)),
      defaults: v.optional(runnerDefaults),
      icon: v.optional(v.string()),
      rpcUrl: v.optional(v.string()),
      pressure: v.optional(v.union(v.literal('memory'), v.literal('disk'))),
      followProblem: v.optional(v.string()),
      updateFailed: v.optional(updateFailedValidator),
      // A box's: the provider's id for the machine it runs on (boxes.ts exchange's `machineId`).
      machineId: v.optional(v.string()),
      // An older runner's screen (the runner screens experiment, taken
      // out): taken so its heartbeat isn't refused, and dropped.
      screen: v.optional(screenKept),
      taskWorkspace: v.optional(v.boolean()),
      // API 148: the Tasks count for the phone and web (runner/src/task-badge.ts).
      taskBadge: v.optional(taskBadgeValidator),
      // API 164: the saved views' badges (runner/src/task-badge.ts taskBadges).
      taskBadges: v.optional(taskBadgesValidator),
      // API 159: it answers the website's parseView commands.
      parseView: v.optional(v.boolean()),
      // API 175: it answers the phones' and website's prStates commands.
      prStates: v.optional(v.boolean()),
      // API 177: it answers the phones' and website's askTask commands.
      askTask: v.optional(v.boolean()),
      // API 161: the tasks an agent says it finished (runner/src/project-tasks-store.ts agentFinished).
      agentFinished: v.optional(agentFinishedValidator),
    }),
    // A box stopped by its save (runner/src/box-save.ts SaveHold): this
    // heartbeat makes no work, so it doesn't mark the box as holding any.
    held: v.optional(v.boolean()),
  },
  // The backend's API version (version.ts), so the runner can tell when it's
  // talking to an older backend than it was built for. firstSeen (API 37):
  // this deployment had no row for this runner, so a runner that thinks it has
  // written everything (sync-cache.ts) knows to write it again.
  // ownerKeyRotating (owner key only): RUNNER_KEY_NEXT is still set, which
  // tb status says, as it should only last while tb runner rotate-owner runs.
  // pushFailing (owner key only): pushes from this backend haven't got
  // through lately, and why (pushHealth.ts), for tb status and the app.
  // pushOff: it can't send any (pushHealth.ts pushOff), for the same.
  returns: v.object({
    apiVersion: v.number(),
    firstSeen: v.optional(v.boolean()),
    ownerKeyRotating: v.optional(v.boolean()),
    pushOff: v.optional(v.boolean()),
    pushFailing: v.optional(v.object({ failure: v.string(), since: v.number(), failed: v.number(), via: v.union(v.literal('apple'), v.literal('relay')) })),
    // A box's key only: its box's state as this heartbeat found it, which a
    // box stopped by its save waits on (`awake`) before it runs again
    // (runner/src/box-save.ts SaveHold).
    box: v.optional(v.object({ state: v.string() })),
    cloudIdle: v.optional(v.object({ machineId: v.string(), seconds: v.number() })),
  }),
  handler: async (ctx, { key, runner, held }) => {
    const caller = await runnerAuth(ctx, key, 'heartbeat', { housekeeping: held === true });
    runner = clean(runner);
    if (runner.usagePools) runner.usagePools = runner.usagePools.slice(0, 50).map((p) => ({ id: cutBytes(p.id, 128), title: cutBytes(p.title, 200), accountIds: p.accountIds.slice(0, 50).map((id) => cutBytes(id, 128)), ...(p.backup ? { backup: Object.fromEntries(Object.entries(p.backup).filter(([id]) => p.accountIds.includes(id)).slice(0, 50).map(([id, value]) => [cutBytes(id, 128), value])) } : {}), ...(p.folderKept ? { folderKept: true } : {}) }));
    if (runner.defaults) {
      const cutMap = (m?: Record<string, string>) =>
        m ? Object.fromEntries(Object.entries(m).slice(0, 20).map(([k, val]) => [cutBytes(k, 64), cutBytes(val, 128)])) : undefined;
      const d = runner.defaults;
      runner.defaults = {
        ...(d.poolId ? { poolId: cutBytes(d.poolId, 128) } : {}),
        ...(d.accountId ? { accountId: cutBytes(d.accountId, 128) } : {}),
        ...(d.models ? { models: cutMap(d.models) } : {}),
        ...(d.efforts ? { efforts: cutMap(d.efforts) } : {}),
      };
    }
    // A runner key heartbeats as its own runner only: the row has the
    // rpcUrl other Macs' apps dial.
    await actAs(ctx, caller, runner.runnerId);
    // A runner key's heartbeat fields are cut to fit, never refused: a
    // refused heartbeat would leave that Mac showing offline.
    if (!caller.owner) for (const field of ['version', 'release', 'startedAt', 'icon', 'rpcUrl'] as const) if (typeof runner[field] === 'string') (runner as Record<string, unknown>)[field] = cutBytes(runner[field], CAP.runnerField);
    if (!caller.owner && runner.followProblem !== undefined) runner = { ...runner, followProblem: cutBytes(runner.followProblem, CAP.followProblem) };
    // Never kept: the replace below clears a row's old one too.
    if (runner.screen !== undefined) {
      const { screen: _screen, ...rest } = runner;
      runner = rest;
    }
    // A box doesn't follow main, so has no update to fail; a runner key's is
    // cut to fit like the rest. The main Mac checks it against its own repo
    // before acting on it (runner/src/fix-update.ts).
    if (caller.box) {
      const { updateFailed: _u, ...rest } = runner;
      runner = rest;
    } else if (!caller.owner && runner.updateFailed) {
      const u = runner.updateFailed;
      runner = { ...runner, updateFailed: { kind: u.kind, commit: cutBytes(u.commit, 64), subject: cutBytes(u.subject, CAP.runnerField), error: cutBytes(u.error, CAP.updateFailed), logFile: cutBytes(u.logFile, CAP.runnerField) } };
    }
    // The Mac app reads startedAt as a time and the count as a number, so
    // anything else is left out rather than passed on (an offset of
    // "+////" once crashed the app's date parser; Daybreak, 7 Nov 2026).
    // The app checks them too, for rows written before this.
    if (!caller.owner) runner = { ...runner, startedAt: isIsoTime(runner.startedAt) ? runner.startedAt : '', threadCount: wholeIn(runner.threadCount, 1_000_000) ? runner.threadCount : 0 };
    const name = caller.owner ? runner.name : await uniqueName(ctx, runner.runnerId, runner.name);
    const existing = await ctx.db
      .query('runners')
      .withIndex('by_runnerId', (q) => q.eq('runnerId', runner.runnerId))
      .unique();
    // A box's runner is marked as one (docs/virtual-runners.md), whatever
    // it sends, and its heartbeat renews the box's lease (boxMachine.ts).
    const boxRow = caller.box ? await ctx.db.get(caller.box.id as Id<'boxes'>) : null;
    // A box isn't on the tailnet, so no Mac app dials it: it gives no rpcUrl.
    const { machineId, ...sent } = runner;
    runner = sent;
    if (caller.box) {
      const { rpcUrl: _rpcUrl, taskWorkspace: _workspace, taskBadge: _badge, taskBadges: _badges, parseView: _parse, askTask: _ask, agentFinished: _finished, ...rest } = runner;
      runner = rest;
    }
    // The Tasks badge (API 148) only with Tasks on and a sane count: one
    // that isn't is dropped, never refused, so the heartbeat still lands.
    if (runner.taskBadge && (!runner.taskWorkspace || !Number.isInteger(runner.taskBadge.count) || runner.taskBadge.count < 1 || runner.taskBadge.count > 1_000_000)) {
      const { taskBadge: _dropped, ...rest } = runner;
      runner = rest;
    }
    // The saved views' badges (API 164): only with Tasks on, kept to what
    // keepTaskBadges allows.
    if (runner.taskBadges) {
      const { taskBadges, ...rest } = runner;
      runner = runner.taskWorkspace ? { ...rest, taskBadges: keepTaskBadges(taskBadges) } : rest;
    }
    // Reading views in words (API 159) is a Tasks page's: only with Tasks on.
    if (runner.parseView && !runner.taskWorkspace) {
      const { parseView: _dropped, ...rest } = runner;
      runner = rest;
    }
    // And answering a task's Ask librarian box (API 177).
    if (runner.askTask && !runner.taskWorkspace) {
      const { askTask: _dropped, ...rest } = runner;
      runner = rest;
    }
    // The same for "Agent finished" (API 161): kept only with Tasks on, and
    // cut to the first AGENT_FINISHED_MAX with sane ids, never refused.
    if (runner.agentFinished) {
      const { agentFinished, ...rest } = runner;
      const kept = runner.taskWorkspace ? agentFinished.filter((f) => f.taskId.length > 0 && f.taskId.length <= 64 && f.threadId.length > 0 && f.threadId.length <= 64).slice(0, AGENT_FINISHED_MAX) : [];
      runner = kept.length ? { ...rest, agentFinished: kept } : rest;
    }
    if (boxRow) {
      const heard = await heardFrom(ctx, boxRow, machineId);
      await ctx.db.patch(boxRow._id, { lastHeartbeatAt: Date.now(), unreachableSince: undefined, ...heard });
      // A trial's wake (boxService.ts bringBack) waits for this: it's woken again to finish.
      if (heard.keyMachineId !== undefined && boxRow.boxState.kind === 'waking') await ctx.scheduler.runAfter(0, internal.boxService.wakeBox, { boxId: boxRow._id });
    }
    const box = boxRow ? { box: { serviceId: boxRow.serviceId } } : existing?.box ? { box: existing.box } : {};
    const row = { ...runner, name, lastSeenAt: Date.now(), ...(caller.owner ? { byOwner: true } : {}), ...box };
    // A new cloud runner's first heartbeat: it's up (cloudHostMachine.ts).
    const booting = !caller.owner && caller.keyId ? await ctx.db.query('cloudHosts').first() : null;
    if (!caller.owner && booting?.hostState.kind === 'booting' && booting.keyId === caller.keyId) await cloudHost.send(ctx, booting._id, { type: 'READY' });
    const grant = await cloudPlace(ctx);
    const seconds = Number(process.env.CLOUD_RUNNER_IDLE_SECONDS);
    // The authenticated runner can still idle when Fly access expires.
    const cloudIdle = !caller.owner && !caller.box && grant?.runnerId === runner.runnerId && caller.keyId === grant.keyId
      ? { machineId: grant.machineId, seconds: Number.isInteger(seconds) && seconds >= 10 && seconds <= 7200 ? seconds : 300 }
      : undefined;
    if (grant && cloudIdle && grant.expiresAt > row.lastSeenAt) {
      const identity = { machineId: grant.machineId, keyId: grant.keyId };
      const boot = !existing?.lastSeenAt || existing.startedAt !== runner.startedAt;
      if (boot) await ctx.scheduler.runAfter(0, internal.cloudRunner.sample, identity);
      // Leave one later read for an unannounced crash or a slow exit.
      // Only a live runner schedules another, once per quarter hour.
      const interval = 15 * 60_000;
      if (boot || Math.floor(existing.lastSeenAt / interval) !== Math.floor(row.lastSeenAt / interval)) {
        await ctx.scheduler.runAfter(interval + 90_000, internal.cloudRunner.sample, identity);
      }
    }
    if (!!existing?.taskWorkspace !== !!runner.taskWorkspace) {
      const optIn = await ctx.db.query('taskWorkspaces').withIndex('by_runnerId', (q) => q.eq('runnerId', runner.runnerId)).unique();
      if (runner.taskWorkspace && !optIn) await ctx.db.insert('taskWorkspaces', { runnerId: runner.runnerId });
      if (!runner.taskWorkspace && optIn) await ctx.db.delete('taskWorkspaces', optIn._id);
    }
    // Presence is setPresence's to change, and whether it gets the main Mac's
    // memory the owner's (setRunnerMemoryAccess); a heartbeat keeps both.
    if (existing) await ctx.db.replace(existing._id, { ...row, wakesSeeded: true, ...(existing.atMac !== undefined ? { atMac: existing.atMac, atMacAt: existing.atMacAt } : {}), ...(existing.memoryAccess !== undefined ? { memoryAccess: existing.memoryAccess } : {}) });
    else await ctx.db.insert('runners', { ...row, wakesSeeded: true });
    // API 45: once per runner, its schedules from before scheduleWakes.
    if (!existing?.wakesSeeded) await seedWakes(ctx, runner.runnerId);
    // A runner from before view counts gets its count within a minute of
    // this backend, without waiting for a thread to change.
    const readCounts = () => ctx.db.query('viewCounts').withIndex('by_runnerId', (q) => q.eq('runnerId', runner.runnerId)).unique();
    let counted = await readCounts();
    if (!counted) {
      await recountViews(ctx, runner.runnerId);
      counted = await readCounts();
    }
    // API 40: link the threads it had before projectThreads, once. Marked
    // before it runs, so the next heartbeat doesn't start a second pass.
    if (counted && !counted.projectsLinked) {
      await ctx.db.patch(counted._id, { projectsLinked: true });
      await ctx.scheduler.runAfter(0, internal.sync.linkProjects, { runnerId: runner.runnerId, cursor: null });
    }
    // API 48: every project from before projectHeads, once.
    await seedHeads(ctx);
    // 7 Nov 2026: rows from before the backend's limits, once (limitsMigration).
    const limitsReady = await markSet(ctx, LIMITS_DONE);
    if (!limitsReady) await startLimitsMigration(ctx);
    // 16 Nov 2026: shared pictures' storage URLs from before /share/image
    // ended, once (shareRekey.ts).
    // Only once limitsMigration is done: before, a file's check can say in
    // use when it isn't, and a page of old rows can be too big to read whole.
    // A run that has got no further for SHARE_REKEY_STALE_MS (a failure ends
    // it) goes on from where it got to; it goes on until one gets to the end.
    if (limitsReady && !(await markSet(ctx, SHARE_REKEY_DONE))) {
      const started = await ctx.db.query('backendMarks').withIndex('by_name', (q) => q.eq('name', SHARE_REKEY_STARTED)).first();
      if (!started || (started.at ?? 0) < Date.now() - SHARE_REKEY_STALE_MS) {
        if (started) await ctx.db.patch(started._id, { at: Date.now() });
        else await ctx.db.insert('backendMarks', { name: SHARE_REKEY_STARTED, at: Date.now() });
        await ctx.scheduler.runAfter(0, internal.shareRekey.rekeyShareImages, { cursor: started?.cursor ?? null });
      }
    }
    // 8 Nov 2026: a runner key's message bytes counted again, once
    // (recountMessageBytes). Marked before it runs, like linkProjects.
    if (!caller.owner) {
      const usage = await ctx.db.query('runnerStorage').withIndex('by_runnerId', (q) => q.eq('runnerId', runner.runnerId)).unique();
      if (usage && !usage.messagesRecounted) {
        await ctx.db.patch(usage._id, { messagesRecounted: true });
        await ctx.scheduler.runAfter(0, internal.sync.recountMessageBytes, { runnerId: runner.runnerId, cursor: null, sum: 0 });
      }
    }
    const failing = caller.owner ? pushFailing(await ctx.db.query('pushHealth').first(), Date.now()) : null;
    return { apiVersion: API_VERSION, ...(cloudIdle ? { cloudIdle } : {}), ...(existing ? {} : { firstSeen: true }), ...(caller.owner && process.env.RUNNER_KEY_NEXT ? { ownerKeyRotating: true } : {}), ...(caller.owner && pushOff(process.env) ? { pushOff: true } : {}), ...(failing ? { pushFailing: failing } : {}), ...(boxRow ? { box: { state: boxRow.boxState.kind } } : {}) };
  },
});

// A runner key's runner can't go by another runner's name in the phone's
// and the app's lists (so Mike sends a thread to the wrong Mac). Its name is
// folded first (runnerAccess.ts normalName: printable ASCII, curly quotes
// made straight, at most 40 characters), never refused: one with nothing
// left goes by its runner id. One that looks like another runner's
// (nameSkeleton: case, "rn" for "m", 0 for O, 1 for l) gets its id after it,
// and the name it ends with is checked the same way.
async function uniqueName(ctx: MutationCtx, runnerId: string, raw: string): Promise<string> {
  const name = normalName(raw) || runnerId;
  const taken = new Set<string>();
  // A cloud runner that's been deleted keeps its row, for its threads, but not
  // its name: the next one is Cloud again. There's one at a time (cloudHost.ts).
  const cloud = (await ctx.db.query('cloudHosts').first())?.runnerId;
  const deleted = (id: string) => id !== cloud && /^cloud-[0-9a-f]{8}$/.test(id);
  // The heartbeat already reads its own row. Read only the other names.
  const before = ctx.db.query('runners').withIndex('by_runnerId', (q) => q.lt('runnerId', runnerId));
  const after = ctx.db.query('runners').withIndex('by_runnerId', (q) => q.gt('runnerId', runnerId));
  for await (const r of before) if (!deleted(r.runnerId)) taken.add(nameSkeleton(r.name));
  for await (const r of after) if (!deleted(r.runnerId)) taken.add(nameSkeleton(r.name));
  // The base is cut so the suffix always fits; a few tries, then the id alone
  // (unique among runners by itself), so this always ends.
  const base = (suffix: string) => `${name.slice(0, Math.max(1, NAME_CHARS - suffix.length)).trim()}${suffix}`;
  for (const suffix of ['', ` (${runnerId.slice(0, 6)})`, ` (${runnerId})`, ` (${runnerId}) 2`, ` (${runnerId}) 3`]) {
    const candidate = base(suffix);
    if (!taken.has(nameSkeleton(candidate))) return candidate;
  }
  return runnerId;
}

// ------------------------------------------------------------ runner figures (API 45)
// Until when someone has the website's Runners view open (phone:watchRunners).
// A runner subscribes, and reports only while this is in the future.
export const runnerWatch = query({
  args: { key: v.string() },
  returns: v.union(v.null(), v.object({ until: v.number() })),
  handler: async (ctx, { key }) => {
    await runnerAuth(ctx, key, 'runnerWatch');
    const row = await ctx.db.query('runnerWatch').first();
    return row ? { until: row.until } : null;
  },
});

// The Mac app's runner details are open (API 46): the same watch as the
// website's (phone:watchRunners), through the main Mac's runner. Owner only,
// as it wakes every runner.
export const watchRunnersFromMac = mutation({
  args: { key: v.string() },
  returns: v.null(),
  handler: async (ctx, { key }) => {
    await runnerAuth(ctx, key, 'watchRunnersFromMac');
    await watchRunnersFor(ctx);
    return null;
  },
});

// Every runner's latest figures for the Mac app's Runners panel (API 46), as
// phone:runnerStats gives them to the website. Owner only: they're every
// runner's.
export const runnerStatsList = query({
  args: { key: v.string() },
  returns: v.array(v.object({ runnerId: v.string(), at: v.string(), cpuPercent: v.number(), cores: v.number(), memUsed: v.number(), memTotal: v.number(), diskFree: v.number(), diskTotal: v.number(), load1: v.optional(v.number()), uptimeSec: v.number(), machine: v.optional(v.string()), os: v.optional(v.string()) })),
  handler: async (ctx, { key }) => {
    await runnerAuth(ctx, key, 'runnerStatsList');
    return runnerStatsRows(ctx);
  },
});

export const setRunnerStats = mutation({
  args: {
    key: v.string(),
    runnerId: v.string(),
    stats: v.object({
      cpuPercent: v.number(),
      cores: v.number(),
      memUsed: v.number(),
      memTotal: v.number(),
      diskFree: v.number(),
      diskTotal: v.number(),
      load1: v.optional(v.number()),
      uptimeSec: v.number(),
      machine: v.optional(v.string()),
      os: v.optional(v.string()),
    }),
  },
  returns: v.null(),
  handler: async (ctx, { key, runnerId, stats }) => {
    // A runner key reports for its own runner only, and its labels are cut to
    // fit, as its heartbeat's are.
    const caller = await runnerAuth(ctx, key, 'setRunnerStats');
    await actAs(ctx, caller, runnerId);
    const cleaned = clean(stats);
    // Another runner's figures reach the Mac app's Swift, where Int(1e20)
    // stopped it (Daybreak, 7 Nov 2026), so they're checked from any key.
    const bad = badRunnerStats(cleaned);
    if (bad) throw new ConvexError({ kind: 'badArgs', message: bad });
    const labels = caller.owner ? {} : { ...(cleaned.machine !== undefined ? { machine: cutBytes(cleaned.machine, 128) } : {}), ...(cleaned.os !== undefined ? { os: cutBytes(cleaned.os, 128) } : {}) };
    const row = { runnerId, at: Date.now(), ...cleaned, ...labels };
    const existing = await ctx.db.query('runnerStats').withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId)).unique();
    if (existing) await ctx.db.replace(existing._id, row);
    else await ctx.db.insert('runnerStats', row);
    return null;
  },
});

// A runner stopping for good (not handing over) says so, so the phone
// shows it offline at once rather than 3 minutes later.
export const bye = mutation({
  args: { key: v.string(), runnerId: v.string() },
  returns: v.null(),
  handler: async (ctx, { key, runnerId }) => {
    const caller = await runnerAuth(ctx, key, 'bye');
    await actAs(ctx, caller, runnerId);
    const existing = await ctx.db
      .query('runners')
      .withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId))
      .unique();
    const grant = await cloudPlace(ctx);
    if (existing?.lastSeenAt && !caller.owner && grant?.runnerId === runnerId && grant.keyId === caller.keyId && await canWake(ctx, grant)) {
      // The runner still has to exit before Fly reports the stop.
      await ctx.scheduler.runAfter(20_000, internal.cloudRunner.sample, { machineId: grant.machineId, keyId: grant.keyId });
    }
    if (existing) await ctx.db.patch(existing._id, { lastSeenAt: 0 });
    return null;
  },
});

// For the runner's own checks and tests: what's mirrored for a runner, a
// page at a time with `cursor` (API 128; runnerThreads above).
const THREADS_PAGE = 100;
const threadOfRunner = v.object({ ...threadFields, view: v.union(...views.map((x) => v.literal(x))), permissionMode: v.optional(v.string()) });
export const threadsOf = query({
  args: { key: v.string(), runnerId: v.string(), cursor: listCursor },
  returns: v.union(v.array(threadOfRunner), pageOf(threadOfRunner)),
  handler: async (ctx, { key, runnerId, cursor }) => {
    const caller = await runnerAuth(ctx, key, 'threadsOf');
    await actAs(ctx, caller, runnerId);
    const got = await runnerThreads(ctx, caller, 'Threads', runnerId, () => ctx.db.query('threads').withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId)), cursor, THREADS_PAGE);
    const out = [];
    for (const row of got.rows) {
      if (!ownThreadOnly(caller, row.threadId)) continue;
      const index = await ctx.db
        .query('threadIndex')
        .withIndex('by_runner_thread', (q) => q.eq('runnerId', runnerId).eq('threadId', row.threadId))
        .unique();
      if (index) got.charge(index);
      const { _id, _creationTime, pushedAt: _p, pushHeldAt: _h, alertedAt: _a, updatedMs: _u, wantView, ...rest } = row;
      out.push({
        ...rest,
        view: rest.view === 'overflow' ? (wantView ?? 'inbox') : rest.view,
        ...(index?.permissionMode ? { permissionMode: index.permissionMode } : {}),
      });
    }
    return cursor === undefined ? out : { page: out, cursor: got.cursor, done: got.done };
  },
});

export const runnersList = query({
  args: { key: v.string() },
  returns: v.array(
    v.object({
      runnerId: v.string(),
      name: v.string(),
      version: v.string(),
      release: v.optional(v.string()),
      startedAt: v.string(),
      draining: v.boolean(),
      threadCount: v.number(),
      lastSeenAt: v.number(),
      icon: v.optional(v.string()),
    }),
  ),
  handler: async (ctx, { key }) => {
    await runnerAuth(ctx, key, 'runnersList');
    const out = [];
    // Picked by name: the row keeps fields of its own (atMac and atMacAt,
    // from setPresence), and returning one fails the validator.
    for await (const r of ctx.db.query('runners')) {
      out.push({
        runnerId: r.runnerId,
        name: r.name,
        version: r.version,
        ...(r.release !== undefined ? { release: r.release } : {}),
        startedAt: r.startedAt,
        draining: r.draining,
        threadCount: r.threadCount,
        lastSeenAt: r.lastSeenAt,
        ...(r.icon !== undefined ? { icon: r.icon } : {}),
      });
    }
    return out;
  },
});

// ------------------------------------------------------------ tokens
// The Mac app's Settings › Phone & browser, through the runner (API 6;
// docs/protocol/moves.md "Devices"): issues the token a new phone or browser
// holds, lists them, revokes one. The plain token goes back in the reply
// that issued it and nowhere else.

export const issueToken = mutation({
  args: { key: v.string(), kind: tokenKind, name: v.string(), days: v.optional(v.number()) },
  returns: v.object({ id: v.string(), token: v.string(), expiresAt: v.string() }),
  handler: async (ctx, { key, kind, name, days }) => {
    await runnerAuth(ctx, key, 'issueToken');
    // A phone's or browser's token is only ever traded for a one-use code
    // (tokens:claim): a runner from before put a phone's in a
    // threadbear://pair link, which any app on the phone can claim (Daybreak
    // 127, API 80), and a browser's in the website's sign-in link, which
    // anything that sees the link could keep using for its whole life (API 81).
    if (kind === 'phone') throw new ConvexError({ kind: 'badArgs', message: "This runner is too old to pair a phone safely. Update Threadbear on this Mac, then show the code again." });
    if (kind === 'browser') throw new ConvexError({ kind: 'badArgs', message: "This runner is too old to sign a browser in safely. Update Threadbear on this Mac, then open the website signed in again." });
    const trimmed = clean(name.trim().slice(0, 80));
    if (!trimmed) throw new ConvexError({ kind: 'badArgs', message: 'name must not be blank' });
    if (days !== undefined && (!Number.isFinite(days) || days < 1 || days > MAX_DAYS)) throw new ConvexError({ kind: 'badArgs', message: `days must be 1 to ${MAX_DAYS}` });
    // Which main key made it, so an audit after a rotation can tell (tb runner audit).
    return makeToken(ctx, { kind, name: trimmed, days, issuedBy: 'owner', ownerKeyPrint: (await sha256(key)).slice(0, 8) });
  },
});

// A one-use code for the Mac's pairing QR (API 80, tokens.ts): the phone
// trades it for a token with tokens:claim. The token never goes in the QR.
export const issuePairingCode = mutation({
  // `kind` (API 81): a browser's sign-in code, for the website's link. A
  // phone's when left out, as runners from API 80 send it.
  args: { key: v.string(), name: v.string(), days: v.optional(v.number()), kind: v.optional(tokenKind) },
  returns: v.object({ id: v.string(), code: v.string(), expiresAt: v.string() }),
  handler: async (ctx, { key, name, days, kind }) => {
    await runnerAuth(ctx, key, 'issuePairingCode');
    const trimmed = clean(name.trim().slice(0, 80));
    if (!trimmed) throw new ConvexError({ kind: 'badArgs', message: 'name must not be blank' });
    if (days !== undefined && (!Number.isFinite(days) || days < 1 || days > MAX_DAYS)) throw new ConvexError({ kind: 'badArgs', message: `days must be 1 to ${MAX_DAYS}` });
    return makePairingCode(ctx, { kind: kind ?? 'phone', name: trimmed, days, issuedBy: 'owner', ownerKeyPrint: (await sha256(key)).slice(0, 8) });
  },
});

export const listTokens = query({
  args: { key: v.string() },
  returns: v.array(tokenInfo),
  handler: async (ctx, { key }) => {
    await runnerAuth(ctx, key, 'listTokens');
    return allTokens(ctx);
  },
});

export const revokeToken = mutation({
  args: { key: v.string(), id: v.string() },
  returns: v.boolean(),
  handler: async (ctx, { key, id }) => {
    await runnerAuth(ctx, key, 'revokeToken');
    return revokeOne(ctx, id);
  },
});

// ------------------------------------------------------------ messages

const messageDoc = v.object({
  threadId: v.string(),
  seq: v.number(),
  role: v.union(v.literal('user'), v.literal('assistant'), v.literal('tool'), v.literal('note')), // "note": API 78
  text: v.string(),
  origin: v.optional(v.string()),
  toolKind: v.optional(v.string()),
  summary: v.optional(v.boolean()), // API 14
  plan: v.optional(v.boolean()), // API 72
  planDecision: v.optional(v.union(v.literal('go'), v.literal('revise'))), // API 76
  turn: v.optional(v.string()), // API 26
  wokeBy: v.optional(v.array(v.object({ kind: v.string(), description: v.string() }))), // API 33
  buttons: v.optional(v.array(messageButton)), // API 59
  pictures: v.optional(v.number()), // API 87: how many pictures a user's message came with
  answers: v.optional(v.array(v.object({ action: v.string(), answer: v.string() }))), // API 89: the asks a user's message answered
  wakeReason: v.optional(v.string()), // API 98: why the runner sent its own message
  noteCard: v.optional(noteCardSent), // API 149: what a note's pill shows (fitNoteCard)
  startedThreadId: v.optional(v.string()), // API 167: the thread a note's follow-up was started in
  reply: v.optional(mailReply), // API 173: the email or message that woke the thread (fitReply)
  at: v.string(),
  pagedAt: v.optional(v.number()), // an old phone asked for it (loadEarlier): phone:thread shows it for a day
});

// A message as it's stored: a note's card fitted (fitNoteCard), its kind one
// the schema takes.
type FittedMessage = Omit<Infer<typeof messageDoc>, 'noteCard'> & { noteCard?: Doc<'messages'>['noteCard'] };

// Adds messages (text, and one line per tool call), keyed by seq so writing
// one twice is harmless. Every message is kept (until API 2 only the newest
// 20 were). A row sent again with pagedAt is an old phone's "Load earlier
// messages", so the mark goes on the row that's already there.
// skipped: a runner key's messages that wait for room ("<threadId>:<seq>"),
// which the runner doesn't count as sent and sends again.
export const appendMessages = mutation({
  args: { key: v.string(), messages: v.array(messageDoc) },
  returns: v.object({ skipped: v.array(v.string()), closed: v.optional(v.array(v.string())) }),
  handler: async (ctx, { key, messages }) => {
    const caller = await runnerAuth(ctx, key, 'appendMessages');
    // Answers only as the scrubbed text says them (answersInText), and only on his messages.
    messages = clean(messages).map((m) => {
      if (m.answers === undefined) return m;
      const { answers, ...rest } = m;
      const kept = m.role === 'user' ? answersInText(m.text, answers) : undefined;
      return kept ? { ...rest, answers: kept } : rest;
    });
    const checked = new Map<string, 'yes' | 'none'>();
    const skipped: string[] = [];
    const closed = new Set<string>();
    const insertedNow = new Set<string>();
    const budget = { evicted: 0, owners: new Map<string, string | null>() };
    for (const given of messages) {
      // A runner key's message for a thread with no row is dropped: it
      // would show in whatever thread is made under that id later.
      if (!checked.has(given.threadId)) checked.set(given.threadId, await ownThread(ctx, caller, given.threadId));
      if (checked.get(given.threadId) === 'none') continue;
      // Rows still going under the id (clearThread): the owner's wait, and
      // are sent again (closed tells the runner to, whatever came after them).
      if (caller.owner && (await closedId(ctx, given.threadId))) {
        skipped.push(`${given.threadId}:${given.seq}`);
        closed.add(given.threadId);
        continue;
      }
      // A seq that's no whole number in range is dropped (isSeq), from any key.
      if (!isSeq(given.seq)) continue;
      // Cut to fit whole rather than refused (CAP): the runner cuts text at 8,000 characters itself.
      // The main Mac's too keeps a turn only of a turn id's shape (isTurnId).
      // Its card's kind is one the apps know after either (fitNoteCard).
      const m = (caller.owner ? ownerMessage(given.turn === undefined || isTurnId(given.turn) ? given : withoutTurn(given)) : fitMessage(given)) as FittedMessage | undefined;
      if (!m) continue;
      let existing = await ctx.db
        .query('messages')
        .withIndex('by_thread_seq', (q) => q.eq('threadId', m.threadId).eq('seq', m.seq))
        .unique();
      // The thread is this runner key's (ownThread), so a row of it under
      // another runner's id is this one's again, if it has room for it
      // (as for a new one); else it waits (skipped, sent again).
      if (existing && !caller.owner && existing.runnerId !== caller.runnerId) {
        // One it didn't write that says something else (a forged row, Daybreak
        // 178; or another Mac's scrub of the same event) becomes its own words,
        // as the owner's own message at a seq is: in its own thread, its words
        // at that seq are the real ones. Room is made only among its rows
        // older than this one (it keeps its age), so taking an old row back
        // never pushes out newer history; with none, it waits.
        const differs = existing.text !== m.text || existing.role !== m.role;
        const replacement = differs ? { ...m, ...(existing.pagedAt ? { pagedAt: existing.pagedAt } : {}) } : undefined;
        const age: RowAge = { before: existing._creationTime };
        const taken = await takenBack(ctx, 'messages', existing, caller.runnerId, (size) => roomForMessage(ctx, caller.runnerId, size, insertedNow, budget, undefined, caller.box?.threadId, age), replacement);
        // Older than all it has, with no room: the old row goes as its
        // allowance's oldest would, and what was sent goes in as a new row
        // (a row planted early at its seq mustn't cost it its message).
        if (!taken && age.oldest) {
          await letGo(ctx, 'messages', existing);
          existing = null;
        } else if (!taken) {
          skipped.push(`${m.threadId}:${m.seq}`);
          continue;
        } else if (differs) continue;
        else existing = taken;
      }
      if (!existing) {
        // A runner key's messages stay within CAP.messageBytes: past it, its
        // oldest anywhere go first, before this one goes in (so a new
        // thread's are never the ones lost), at most CAP.evictPerWrite a
        // call; one there's still no room for waits (skipped, sent again).
        if (!caller.owner) {
          const doc = { ...m, runnerId: caller.runnerId };
          if (!(await roomForMessage(ctx, caller.runnerId, docBytes(doc), insertedNow, budget, undefined, caller.box?.threadId))) {
            skipped.push(`${m.threadId}:${m.seq}`);
            continue;
          }
          insertedNow.add(String(await ctx.db.insert('messages', doc)));
        } else await ctx.db.insert('messages', m);
      }
      // The owner's own message at a seq is the real one: one something else
      // put there first (the old shared key, at a seq the thread hadn't
      // reached) is written over when the runner sends it again.
      else if (caller.owner && (existing.text !== m.text || existing.role !== m.role)) await ctx.db.replace(existing._id, { ...m, ...(m.pagedAt ?? existing.pagedAt ? { pagedAt: m.pagedAt ?? existing.pagedAt } : {}) });
      else {
        // A row sent again for its buttons (API 59: one was pressed) changes
        // only them, so what woke the turn and an old phone's paged mark stay.
        // From before API 59 no row carries any, and an older runner never
        // sends one again, so nothing here clears them.
        const patch: Partial<Doc<'messages'>> = {};
        if (m.pagedAt && !existing.pagedAt) patch.pagedAt = m.pagedAt;
        const buttons = keepPresses(existing.buttons, m.buttons);
        if (!sameButtons(existing.buttons, buttons)) patch.buttons = buttons;
        // A plan's row sent again once it's resolved (API 76): only on a plan.
        if (m.planDecision && existing.plan && existing.planDecision !== m.planDecision) patch.planDecision = m.planDecision;
        if (!Object.keys(patch).length) continue;
        // A runner key's row growing (bigger buttons sent again) is counted
        // against its budget like a new one, and waits when there's no room;
        // one shrinking gives the bytes back (Daybreak, 8 Nov: rows sent
        // small, then again with 20 buttons each, stored past the budget
        // while the count stayed where the small ones left it).
        if (!caller.owner) {
          // Whole, as it would be stored, within a row's cap: its old text
          // with new buttons can be over it though each fit as sent.
          if (storedBytes({ ...existing, ...patch, runnerId: undefined }) > (isPlanRow(existing) ? CAP.planDoc : CAP.messageDoc)) {
            skipped.push(`${m.threadId}:${m.seq}`);
            continue;
          }
          const grow = storedBytes({ ...existing, ...patch }) - storedBytes(existing);
          if (grow > 0) {
            const room = await roomForMessage(ctx, caller.runnerId, grow, insertedNow, budget, existing._id, caller.box?.threadId);
            if (!room) {
              skipped.push(`${m.threadId}:${m.seq}`);
              continue;
            }
          } else if (grow < 0) await countMessageBytes(ctx, caller.runnerId, grow);
        }
        await ctx.db.patch(existing._id, patch);
      }
    }
    return { skipped, ...(closed.size ? { closed: [...closed] } : {}) };
  },
});

// A message or tool body under `runnerId` whose thread is now another
// runner's (a move's page that ran late, say): "given" when it has gone to
// that runner (counted against it) or to none if that's the owner's.
// "mine", and nothing changed, while the thread is still `runnerId`'s or
// has no row. When that runner has no room for it now (its allowance is
// never passed: Daybreak 181, 24 Nov 2026): "mine" still if it's older than
// anything that runner has, which its own room-making would take first, so
// it goes as it would there; else "held", and nothing changed: the move's
// rehome gives it over, making room as that runner's own writes do, and
// until then it isn't `runnerId`'s to delete either, so its write waits.
// Two full runners moving threads to each other can't each hold the other
// up for good: of the two rows each would wait on, the older goes (Codex's
// review, 24 Nov 2026).
// What a runner key's quota deletes is checked with this first, so its
// allowance never reaches past the threads it has now (Daybreak, 15 Nov 2026).
// `owners` keeps each thread's runner for the call, as evictions run
// through many rows of a few threads.
async function handedOn(ctx: MutationCtx, table: 'messages' | 'eventBodies', row: Doc<'messages'> | Doc<'eventBodies'>, runnerId: string, owners: Map<string, string | null>): Promise<'mine' | 'given' | 'held'> {
  if (!owners.has(row.threadId)) owners.set(row.threadId, (await threadRow(ctx, row.threadId))?.runnerId ?? null);
  const now = owners.get(row.threadId);
  if (!now || now === runnerId) return 'mine';
  const { _id, _creationTime, runnerId: _r, ...rest } = row;
  if (await hasAllowance(ctx, now)) {
    const size = docBytes({ ...rest, runnerId: now });
    const usage = await ctx.db.query('runnerStorage').withIndex('by_runnerId', (q) => q.eq('runnerId', now)).unique();
    const used = table === 'messages' ? (usage?.messageBytes ?? 0) : (usage?.bodyBytes ?? 0);
    if (used + size > (table === 'messages' ? CAP.messageBytes : CAP.bodyBytes)) {
      // That runner's oldest, as its room-making picks it (roomForMessage, roomForBody).
      // Against its oldest row of any thread, as a cycle of full runners
      // moving threads round (two, three or more) must always free one: the
      // oldest row any of them waits on goes. A row of a thread the
      // receiver is itself moving away can make the comparison early, so
      // an old mirrored row may go that waiting would have kept; a runner
      // holds its own transcript, so the mirror's oldest is what's cheapest
      // to lose (Gemini's and Codex's reviews, rounds three and four).
      if (table === 'messages') {
        const oldest = await ctx.db.query('messages').withIndex('by_runnerId', (q) => q.eq('runnerId', now)).first();
        return oldest && row._creationTime <= oldest._creationTime ? 'mine' : 'held';
      }
      const oldest = await ctx.db.query('eventBodies').withIndex('by_runner_at', (q) => q.eq('runnerId', now)).first();
      return oldest && (row as Doc<'eventBodies'>).at <= oldest.at ? 'mine' : 'held';
    }
    await ctx.db.patch(_id, { runnerId: now });
    await (table === 'messages' ? countMessageBytes : countBodyBytes)(ctx, now, size);
  } else await ctx.db.patch(_id, { runnerId: undefined });
  return 'given';
}

// A row of the caller's own thread left under another runner's id (a moved
// thread's, before its rehome reaches it): the caller's again, its bytes
// moved across, when the caller sends it again. Only if `room` finds room
// for it in the caller's allowance, which counts it (roomForMessage,
// roomForBody), as for any row of its own; null, and nothing changed, when
// there isn't, so sending a moved thread's history again can't take a
// runner past its caps (Daybreak 181's verify-fix, 24 Nov 2026).
// A row of a thread's that its runner's allowance lets go of (older than all
// it has, with no room), counted off whoever was charged for it.
export async function letGo(ctx: MutationCtx, table: 'messages' | 'eventBodies', row: Doc<'messages'> | Doc<'eventBodies'>): Promise<void> {
  if (row.runnerId !== undefined) await (table === 'messages' ? countMessageBytes : countBodyBytes)(ctx, row.runnerId, -storedBytes(row));
  await ctx.db.delete(table, row._id as Id<'messages'>);
}

// `replacement`: what the row becomes, when the caller's words differ from
// one it didn't write; room is found for it as it will be stored, before
// anything changes, so a row is never taken back with words not its own.
async function takenBack<T extends Doc<'messages'> | Doc<'eventBodies'>>(ctx: MutationCtx, table: 'messages' | 'eventBodies', row: T, runnerId: string, room: (size: number) => Promise<boolean>, replacement?: Record<string, unknown>): Promise<T | null> {
  if (row.runnerId === runnerId) return row;
  const { _id, _creationTime, runnerId: _r, ...rest } = row;
  const doc = replacement ? { ...replacement, runnerId } : { ...rest, runnerId };
  if (!(await room(docBytes(doc)))) return null;
  const count = table === 'messages' ? countMessageBytes : countBodyBytes;
  if (row.runnerId !== undefined) await count(ctx, row.runnerId, -storedBytes(row));
  if (replacement) await ctx.db.replace(table, _id as Id<'messages'>, doc as never);
  else await ctx.db.patch(table, _id as Id<'messages'>, { runnerId });
  return { ...row, ...doc, runnerId } as T;
}

// Room in a runner key's CAP.messageBytes for `size` more bytes: past it,
// its oldest messages anywhere go first, at most CAP.evictPerWrite a call
// (`budget` counts them), never one this call has put in (`insertedNow`,
// the newest, so reaching one means nothing older is left) nor the row
// being grown (`growing`, passed over). True, and the bytes counted, when
// there's room; false, and nothing counted, when there isn't (the caller
// skips the row, and the runner sends it again).
// `onlyThread`: a box's, which evicts its own thread's rows only; the oldest
// being another's means no room (it waits) rather than that one going.
// `age`: room for a row written at `age.before` (a moved or taken-back row
// keeps its _creationTime): only rows older than it give way, and when the
// oldest left is newer, there's no room and `age.oldest` says the row is
// itself what would go first (moves.ts rehomeRows drops it then).
export type RowAge = { before: number; oldest?: boolean };
export async function roomForMessage(ctx: MutationCtx, runnerId: string, size: number, insertedNow: Set<string>, budget: { evicted: number; owners: Map<string, string | null> }, growing?: Id<'messages'>, onlyThread?: string, age?: RowAge): Promise<boolean> {
  const usage = await ctx.db.query('runnerStorage').withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId)).unique();
  let used = usage?.messageBytes ?? 0;
  while (used + size > CAP.messageBytes && budget.evicted < CAP.evictPerWrite) {
    // The oldest but the row being grown, which can be the oldest: the next
    // one along goes instead (Codex's review, 8 Nov). At most one row is
    // passed over each time, so what's read stays as bounded as the deletes.
    let victim: Doc<'messages'> | undefined;
    for await (const m of ctx.db.query('messages').withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId))) {
      if (m._id === growing) continue;
      if (onlyThread !== undefined && m.threadId !== onlyThread) break;
      if (!insertedNow.has(String(m._id))) victim = m;
      break;
    }
    if (!victim && onlyThread !== undefined) break;
    // Under this runner's id but in a thread that's since gone to another:
    // that one's, not this one's to delete. It goes to the thread's runner,
    // and counts as one this call has seen to; while that one has no room
    // for it, there's none here either.
    const handed = victim ? await handedOn(ctx, 'messages', victim, runnerId, budget.owners) : 'mine';
    if (handed === 'held') break;
    if (victim && handed === 'given') {
      used = Math.max(0, used - storedBytes(victim));
      budget.evicted++;
      continue;
    }
    // One of its own threads' rows newer than the row being made room for
    // stays: that row is what goes first (age.oldest).
    if (victim && age && budget.owners.get(victim.threadId) === runnerId && victim._creationTime > age.before) {
      age.oldest = true;
      break;
    }
    if (!victim) {
      // Nothing older left: all there is is this call's rows and the one
      // being grown, so a count above theirs is bytes no row holds (a sum
      // gone stale, Codex's review, 8 Nov). It's put back to what they hold.
      let held = 0;
      for await (const m of ctx.db.query('messages').withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId))) held += storedBytes(m);
      used = Math.min(used, held);
      break;
    }
    await ctx.db.delete(victim._id);
    used = Math.max(0, used - storedBytes(victim));
    budget.evicted++;
  }
  if (used + size > CAP.messageBytes) {
    if (usage) await ctx.db.patch(usage._id, { messageBytes: used });
    return false;
  }
  if (usage) await ctx.db.patch(usage._id, { messageBytes: used + size });
  else await ctx.db.insert('runnerStorage', { runnerId, bytes: 0, messageBytes: size });
  return true;
}

// A runner key's message bytes counted again from its rows, a page at a
// time, once per runner (its heartbeat starts it, runnerStorage
// .messagesRecounted): rows grown by their buttons before that was counted
// (Daybreak, 8 Nov) left counts short. The count is only ever raised: a
// write while the pages are read can make the sum stale either way, and
// lowering a right count to a stale one would reopen the budget, while one
// a little high only evicts a little early.
const RECOUNT_PAGE = 200;
export const recountMessageBytes = internalMutation({
  args: { runnerId: v.string(), cursor: v.union(v.string(), v.null()), sum: v.number() },
  returns: v.null(),
  handler: async (ctx, { runnerId, cursor, sum }) => {
    const page = await ctx.db
      .query('messages')
      .withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId))
      .paginate({ numItems: RECOUNT_PAGE, cursor });
    const total = sum + page.page.reduce((n, m) => n + storedBytes(m), 0);
    if (!page.isDone) {
      await ctx.scheduler.runAfter(0, internal.sync.recountMessageBytes, { runnerId, cursor: page.continueCursor, sum: total });
      return null;
    }
    const usage = await ctx.db.query('runnerStorage').withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId)).unique();
    if (usage && total > (usage.messageBytes ?? 0)) await ctx.db.patch(usage._id, { messageBytes: total });
    return null;
  },
});

// A press is final: a slower, older send of the row (one queued before the
// press) mustn't turn a pressed button back into one that can be pressed
// (Codex's review, 7 Nov 2026).
function keepPresses<B extends { id: string; pressedThreadId?: string; failed?: string }>(old: B[] | undefined, next: B[] | undefined): B[] | undefined {
  if (!old?.length || !next) return next;
  return next.map((b) => {
    const was = old.find((o) => o.id === b.id);
    if (!was?.pressedThreadId || b.pressedThreadId) return b;
    const { failed: _failed, ...rest } = b;
    return { ...rest, pressedThreadId: was.pressedThreadId } as B;
  });
}

// The newest message seq per thread of a runner, so a runner starting up
// only sends what the mirror doesn't have. For a runner key, the newest of
// its own rows (its runnerId on them, by_thread_runner_seq): a row it
// didn't write (the owner key's, a forged one from an old copy of it,
// Daybreak 178) says nothing about what it has sent, so a forged head, in
// its history's range or past it, can't keep anything from going up. A
// thread with none of its own (all from before its key) has no head, and
// its start sends the whole history again, each row it sends taking back
// the one at its seq (appendMessages): once, as they're its own from then.
// A page at a time with `cursor` (API 128; runnerThreads above): a page's
// threads and the newest message of each, a runner key's up to 84 KB (a
// plan's), so MESSAGE_HEADS_PAGE of them stay a few MiB.
const MESSAGE_HEADS_PAGE = 64;
const messageHead = v.object({ threadId: v.string(), lastSeq: v.number() });
export const messageHeads = query({
  args: { key: v.string(), runnerId: v.string(), cursor: listCursor },
  returns: v.union(v.array(messageHead), pageOf(messageHead)),
  handler: async (ctx, { key, runnerId, cursor }) => {
    const caller = await runnerAuth(ctx, key, 'messageHeads');
    await actAs(ctx, caller, runnerId);
    const got = await runnerThreads(ctx, caller, 'Message heads', runnerId, () => ctx.db.query('threads').withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId)), cursor, MESSAGE_HEADS_PAGE);
    const out = [];
    for (const t of got.rows) {
      if (!ownThreadOnly(caller, t.threadId)) continue;
      const newest = caller.owner
        ? await ctx.db
            .query('messages')
            .withIndex('by_thread_seq', (q) => q.eq('threadId', t.threadId))
            .order('desc')
            .first()
        : await ctx.db
            .query('messages')
            .withIndex('by_thread_runner_seq', (q) => q.eq('threadId', t.threadId).eq('runnerId', caller.runnerId))
            .order('desc')
            .first();
      if (newest) {
        got.charge(newest);
        out.push({ threadId: t.threadId, lastSeq: newest.seq });
      }
    }
    return cursor === undefined ? out : { page: out, cursor: got.cursor, done: got.done };
  },
});

// ------------------------------------------------------------ lists
// Projects, schedules and accounts: the runner sends its whole list each
// time one changes, and the rows of that runner are replaced.

const projectDoc = v.object({
  id: v.string(),
  title: v.string(),
  folders: v.array(v.string()),
  goals: v.string(),
  state: v.string(),
  notes: v.string(),
  createdBy: v.string(),
  archived: v.boolean(),
  createdAt: v.string(),
  updatedAt: v.string(),
  threadCount: v.number(),
  lastActivityAt: v.optional(v.string()),
  icon: v.optional(v.object({ symbol: v.optional(v.string()), picture: v.optional(v.string()), by: v.string() })),
});

const scheduleDoc = v.object({
  id: v.string(),
  title: v.string(),
  text: v.string(),
  at: v.optional(v.string()),
  cron: v.optional(v.string()),
  timezone: v.optional(v.string()),
  whenText: v.string(),
  threadId: v.optional(v.string()),
  cwd: v.optional(v.string()),
  accountId: v.optional(v.string()),
  model: v.optional(v.string()),
  paused: v.boolean(),
  createdAt: v.string(),
  updatedAt: v.string(),
  nextRunAt: v.optional(v.string()),
  finishedAt: v.optional(v.string()),
  runs: v.number(),
  lastRun: v.optional(v.object({ at: v.string(), outcome: v.string(), threadId: v.optional(v.string()), note: v.optional(v.string()) })),
});

const accountDoc = v.object({
  id: v.string(),
  provider: v.string(),
  title: v.string(),
  note: v.optional(v.string()),
  email: v.optional(v.string()),
  plan: v.optional(v.string()),
  defaultModel: v.optional(v.string()),
  // API 20: what the phone's new thread pickers offer; model & description since API 107.
  models: v.optional(v.array(v.object({ id: v.string(), model: v.optional(v.string()), title: v.string(), description: v.optional(v.string()), effortLevels: v.optional(v.array(v.string())), defaultEffort: v.optional(v.string()) }))),
  defaultEffort: v.optional(v.string()),
  // API 91: a Claude login's sign-in, for the Mac's Runners panel.
  loginEndsAt: v.optional(v.string()),
  signedOut: v.optional(v.boolean()),
  planEnded: v.optional(v.boolean()), // since API 107
  yearToken: v.optional(v.object({ madeAt: v.optional(v.string()) })),
  // API 104: a Codex login's resets and the hint to use one.
  resetHint: v.optional(resetHint),
  usage: v.optional(
    v.object({
      windows: v.array(v.object({ kind: v.string(), title: v.string(), remainingPercent: v.number(), resetsAt: v.optional(v.string()), detail: v.optional(v.string()) })),
      readAt: v.string(),
      source: v.string(),
      stale: v.optional(v.boolean()),
      blocked: v.optional(v.boolean()),
      spendLimitUntil: v.optional(v.string()),
      notice: v.optional(v.string()),
      resets: v.optional(usageResets),
    }),
  ),
});

async function replaceRows(ctx: { db: any }, table: 'projects' | 'schedules' | 'accounts', runnerId: string, rows: Record<string, unknown>[]): Promise<void> {
  for await (const row of ctx.db.query(table).withIndex('by_runnerId', (q: any) => q.eq('runnerId', runnerId))) await ctx.db.delete(row._id);
  for (const row of rows) await ctx.db.insert(table, { ...row, runnerId });
}

export const setProjects = mutation({
  args: { key: v.string(), runnerId: v.string(), projects: v.array(projectDoc) },
  returns: v.null(),
  handler: async (ctx, { key, runnerId, projects: given }) => {
    const caller = await runnerAuth(ctx, key, 'setProjects');
    given = clean(given);
    await actAs(ctx, caller, runnerId);
    const projects = await ownProjectsOnly(ctx, caller, runnerId, fitProjects(caller, given));
    // Notes in projectNotes (API 50), the rows without them.
    await replaceRows(ctx, 'projects', runnerId, projects.map((p) => ({ ...p, notes: '' })));
    await syncNotes(ctx, runnerId, projects);
    await syncHeads(ctx, runnerId, projects.map((p) => ({ ...p, runnerId })));
    // A picture for a project that's gone, or that has no picture any more,
    // goes with it. One the runner hasn't replaced yet stays, so the phone
    // keeps showing the old picture rather than a letter meanwhile.
    const wanted = new Set(projects.filter((p) => p.icon?.picture).map((p) => p.id));
    for await (const row of ctx.db.query('projectIcons').withIndex('by_runner_project', (q) => q.eq('runnerId', runnerId))) {
      if (wanted.has(row.projectId)) continue;
      await ctx.db.delete(row._id);
      await freeStorage(ctx, caller, row.storageId);
    }
    return null;
  },
});

// API 30: only the projects that changed since the runner last wrote them,
// and the ones gone. A project's lastActivityAt moves with every turn in it,
// and setProjects rewrote every project (Mike's, with long notes, about
// 460 KB a time) for each. The runner still sends the whole list with
// setProjects once after it starts.
//
// API 50: a project's notes are left out when they haven't changed, and live
// in projectNotes, so the rest of a project changing doesn't rewrite them.
const projectChange = v.object({ ...projectDoc.fields, notes: v.optional(v.string()) });

export const upsertProjects = mutation({
  args: { key: v.string(), runnerId: v.string(), projects: v.array(projectChange), removed: v.array(v.string()) },
  returns: v.null(),
  handler: async (ctx, { key, runnerId, projects: given, removed }) => {
    const caller = await runnerAuth(ctx, key, 'upsertProjects');
    given = clean(given);
    await actAs(ctx, caller, runnerId);
    const one = (id: string) => ctx.db.query('projects').withIndex('by_runner_id', (q) => q.eq('runnerId', runnerId).eq('id', id)).unique();
    // As setProjects: a picture goes when its project does, or has none now.
    const dropIcon = async (projectId: string) => {
      const icon = await ctx.db.query('projectIcons').withIndex('by_runner_project', (q) => q.eq('runnerId', runnerId).eq('projectId', projectId)).unique();
      if (!icon) return;
      await ctx.db.delete(icon._id);
      await freeStorage(ctx, caller, icon.storageId);
    };
    let projects = await ownProjectsOnly(ctx, caller, runnerId, fitProjects(caller, given));
    if (!caller.owner) {
      // New ones past the cap are left out, as setProjects would.
      const ids = new Set((await ctx.db.query('projects').withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId)).take(CAP.projects + 1)).map((p) => p.id));
      for (const id of removed) ids.delete(id);
      projects = projects.filter((p) => {
        if (ids.has(p.id)) return true;
        if (ids.size >= CAP.projects) return false;
        ids.add(p.id);
        return true;
      });
    }
    for (const { notes, ...p } of projects) {
      const existing = await one(p.id);
      // Notes left out are as they were: in projectNotes, or still in an
      // older row, from which they move out now.
      if (notes !== undefined) await putNotes(ctx, runnerId, p.id, notes);
      else if (existing?.notes) await putNotes(ctx, runnerId, p.id, existing.notes);
      const doc = { ...p, notes: '', runnerId };
      if (existing) await ctx.db.replace(existing._id, doc);
      else await ctx.db.insert('projects', doc);
      await syncHead(ctx, { ...p, runnerId });
      if (!p.icon?.picture) await dropIcon(p.id);
    }
    for (const id of removed) {
      const existing = await one(id);
      if (existing) await ctx.db.delete(existing._id);
      await dropHead(ctx, runnerId, id);
      await dropNotes(ctx, runnerId, id);
      await dropIcon(id);
    }
    return null;
  },
});

// ------------------------------------------------------------ project icons
// The runner puts each project's picture in file storage (API 5): it asks
// for an upload URL, POSTs the bytes there, then records the storage id
// against the project. projectIcons says what it has already sent, so a
// restart doesn't send every picture again.

export const projectIcons = query({
  args: { key: v.string(), runnerId: v.string() },
  returns: v.array(v.object({ projectId: v.string(), picture: v.string() })),
  handler: async (ctx, { key, runnerId }) => {
    const caller = await runnerAuth(ctx, key, 'projectIcons');
    await actAs(ctx, caller, runnerId);
    const out = [];
    for await (const row of ctx.db.query('projectIcons').withIndex('by_runner_project', (q) => q.eq('runnerId', runnerId))) {
      out.push({ projectId: row.projectId, picture: row.picture });
    }
    return out;
  },
});

// A runner key gets a one-use URL on this deployment's own HTTP route
// (convex/http.ts /runner/upload), which stores the file and records it as
// that runner's (storageOwners), so the key can later attach it, and only
// it. At most UPLOADS_PER_HOUR an hour; one never attached goes after a day
// (pruneOld). The owner key gets Convex's own upload URL, as before.
const UPLOADS_PER_HOUR = 300;
const TICKET_MS = 60 * 60_000;

export const iconUploadUrl = mutation({
  args: { key: v.string() },
  returns: v.string(),
  handler: async (ctx, { key }) => {
    const caller = await runnerAuth(ctx, key, 'iconUploadUrl');
    if (caller.owner) return ctx.storage.generateUploadUrl();
    const now = Date.now();
    const recent = await ctx.db.query('uploadTickets').withIndex('by_runner_issued', (q) => q.eq('runnerId', caller.runnerId).gte('issuedAt', now - TICKET_MS)).collect();
    if (recent.length >= UPLOADS_PER_HOUR) throw new ConvexError({ kind: 'rateLimited', message: `This runner's key has had ${UPLOADS_PER_HOUR} upload URLs in the last hour; try again later.` });
    const site = process.env.CONVEX_SITE_URL;
    if (!site) throw new ConvexError({ kind: 'config', message: 'CONVEX_SITE_URL is not set' });
    const bytes = new Uint8Array(24);
    crypto.getRandomValues(bytes);
    const ticket = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    await ctx.db.insert('uploadTickets', { ticketHash: await sha256(ticket), runnerId: caller.runnerId, ...ticketKey(caller), issuedAt: now });
    return `${site.replace(/\/+$/, '')}/runner/upload?ticket=${ticket}`;
  },
});

// What a ticket records of the key that asked for it: a runner key's row,
// or a box and the hash of its key then.
export function ticketKey(caller: Caller): { keyId?: Id<'runnerKeys'>; boxId?: Id<'boxes'>; boxKeyHash?: string } {
  if (caller.owner) return {};
  if (caller.box) return { boxId: caller.box.id as Id<'boxes'>, boxKeyHash: caller.box.keyHash };
  return caller.keyId ? { keyId: caller.keyId as Id<'runnerKeys'> } : {};
}

// Whether the key that asked for a ticket still works: a runner key not
// revoked, or a box whose key is still that one (a new box's replaces it,
// and archiving or failing clears it, boxMachine.ts).
async function ticketKeyLive(ctx: QueryCtx | MutationCtx, row: Doc<'uploadTickets'>): Promise<boolean> {
  if (row.keyId) {
    const key = await ctx.db.get(row.keyId);
    return !!key && !key.revokedAt;
  }
  if (row.boxId && row.boxKeyHash) {
    const box = await ctx.db.get(row.boxId);
    return !!box && box.boxKeyHash === row.boxKeyHash;
  }
  return false;
}

// Unused, under an hour old, and its key still live: revoking or replacing
// a key ends the uploads it had started.
async function liveTicket(ctx: QueryCtx | MutationCtx, ticket: string) {
  if (!/^[0-9a-f]{48}$/.test(ticket)) return null;
  const hash = await sha256(ticket);
  const row = await ctx.db.query('uploadTickets').withIndex('by_hash', (q) => q.eq('ticketHash', hash)).first();
  if (!row || row.usedAt || row.issuedAt <= Date.now() - TICKET_MS) return null;
  return (await ticketKeyLive(ctx, row)) ? row : null;
}

// A file a runner key uploads: at most this big, and at most this much an
// hour, so a key can't fill the deployment's storage.
export const MAX_RUNNER_UPLOAD_BYTES = 10 * 1024 * 1024;
const UPLOAD_BYTES_PER_HOUR = 200 * 1024 * 1024;
const STORED_BYTES_PER_RUNNER = 150 * 1024 * 1024;
export const MIN_UPLOAD_CHARGE = 64 * 1024;

// Whether a runner may keep `bytes` more in file storage, within what any
// upload of its may keep (STORED_BYTES_PER_RUNNER): a moved thread's
// pictures going to it are held to this too (moves.ts rehomeFile).
export async function roomToStore(ctx: QueryCtx | MutationCtx, runnerId: string, bytes: number): Promise<boolean> {
  const usage = await ctx.db.query('runnerStorage').withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId)).unique();
  return (usage?.bytes ?? 0) + bytes <= STORED_BYTES_PER_RUNNER;
}

// A move's chunk may also take up to a whole move's worth on top of what
// the runner may keep, so a thread as big as a move can be still moves
// from a runner with pictures stored; only while the move holds them, as
// they go (and are given back) when it ends.
const MOVE_ROOM_BYTES = 12 * MAX_RUNNER_UPLOAD_BYTES; // MAX_MOVE_CHUNKS (moves.ts) chunks

// A move ticket is good only while its move takes chunks from its runner:
// one left over from a move that ended (failed, cancelled, packed) stores
// nothing.
async function moveTakesChunks(ctx: QueryCtx | MutationCtx, row: { moveId?: string; runnerId: string }): Promise<boolean> {
  if (!row.moveId) return true;
  const m = await ctx.db
    .query('threadMoves')
    .withIndex('by_moveId', (q) => q.eq('moveId', row.moveId!))
    .unique();
  return !!m && m.state === 'packing' && m.from === row.runnerId;
}

// Whether a runner has room for `bytes` more: a move's chunk within what it
// may keep plus a move's worth (MOVE_ROOM_BYTES), outside the hour's
// allowance, which the move's 24 tickets bound instead; any other upload
// within the hour's bytes and what it may keep. The hour's bytes come from
// the tickets, which outlive the files (deleting an upload doesn't give its
// bytes back).
async function roomForUpload(ctx: MutationCtx, row: Doc<'uploadTickets'>, bytes: number, now: number): Promise<boolean> {
  const usage = await ctx.db.query('runnerStorage').withIndex('by_runnerId', (q) => q.eq('runnerId', row.runnerId)).unique();
  if (row.moveId) return (usage?.bytes ?? 0) + bytes <= STORED_BYTES_PER_RUNNER + MOVE_ROOM_BYTES;
  let used = 0;
  for await (const t of ctx.db.query('uploadTickets').withIndex('by_runner_issued', (q) => q.eq('runnerId', row.runnerId).gt('issuedAt', now - 2 * TICKET_MS))) if (t._id !== row._id && !t.moveId && t.usedAt && t.usedAt > now - TICKET_MS) used += t.bytes ?? 0;
  return used + bytes <= UPLOAD_BYTES_PER_HOUR && (usage?.bytes ?? 0) + bytes <= STORED_BYTES_PER_RUNNER;
}

// /runner/upload's first step, before it reads the body (uploads.ts
// takeUpload): the ticket is spent here, counted as the smallest upload
// until the finish says what came, so of many requests with one ticket
// only the first reads anything. A move's ticket only while its move takes
// chunks. "later": already over an allowance, so nothing is read.
export const claimUpload = internalMutation({
  args: { ticket: v.string() },
  returns: v.union(v.object({ claim: v.string() }), v.literal(false), v.literal('later')),
  handler: async (ctx, { ticket }) => {
    const row = await liveTicket(ctx, ticket);
    if (!row || !(await moveTakesChunks(ctx, row))) return false;
    const now = Date.now();
    const claim = newClaim();
    await ctx.db.patch(row._id, { usedAt: now, bytes: MIN_UPLOAD_CHARGE, claim });
    if (!(await roomForUpload(ctx, row, MIN_UPLOAD_CHARGE, now))) {
      await ctx.db.patch(row._id, { claim: undefined });
      return 'later';
    }
    return { claim };
  },
});

// A ticket claimed with `claim` and not yet finished, its key still live.
async function claimedTicket(ctx: MutationCtx, ticket: string, claim: string) {
  if (!/^[0-9a-f]{48}$/.test(ticket) || !claim) return null;
  const hash = await sha256(ticket);
  const row = await ctx.db.query('uploadTickets').withIndex('by_hash', (q) => q.eq('ticketHash', hash)).first();
  if (!row || row.claim !== claim || !row.usedAt || row.usedAt <= Date.now() - UPLOAD_CLAIM_MS) return null;
  return (await ticketKeyLive(ctx, row)) ? row : null;
}

// /runner/upload's last step: the stored file is the claim's runner's.
// False (the route then deletes the file): not this request's claim, the
// key revoked or the move ended meanwhile, or no file (the body was too big
// or broke off). "later": over the hour's or the stored allowance, which
// time or deleting fixes, so the runner keeps the picture and tries again
// (429). Each file counts as at least MIN_UPLOAD_CHARGE, so how many a
// runner key keeps is bounded too (150 MB / 64 KB = 2,400), and with one
// row per file so are its picture rows, however small the files.
export const finishUpload = internalMutation({
  args: { ticket: v.string(), claim: v.string(), storageId: v.optional(v.id('_storage')), bytes: v.number() },
  returns: v.union(v.boolean(), v.literal('later')),
  handler: async (ctx, { ticket, claim, storageId, bytes }) => {
    const row = await claimedTicket(ctx, ticket, claim);
    if (!row) return false;
    const now = Date.now();
    if (!(bytes >= 0) || bytes > MAX_RUNNER_UPLOAD_BYTES) {
      await ctx.db.patch(row._id, { claim: undefined, bytes: MAX_RUNNER_UPLOAD_BYTES });
      return false;
    }
    bytes = Math.max(bytes, MIN_UPLOAD_CHARGE);
    await ctx.db.patch(row._id, { claim: undefined, bytes });
    if (!storageId) return false;
    // A move's chunk (moves.ts moveChunkUrl): only while its move takes
    // chunks, charged to the runner's stored bytes like any upload (with a
    // move's worth of room on top), and named with the move, so it goes and
    // is given back when the move ends however it ends (moves.ts
    // dropChunks), not only if movePacked listed it (security review, 10
    // Nov 2026: a runner could keep 24 uploads of 10 MB from a move it then
    // failed, uncharged and never cleaned up).
    if (row.moveId && !(await moveTakesChunks(ctx, row))) return false;
    if (!(await roomForUpload(ctx, row, bytes, now))) return 'later';
    const usage = await ctx.db.query('runnerStorage').withIndex('by_runnerId', (q) => q.eq('runnerId', row.runnerId)).unique();
    if (usage) await ctx.db.patch(usage._id, { bytes: usage.bytes + bytes });
    else await ctx.db.insert('runnerStorage', { runnerId: row.runnerId, bytes });
    await ctx.db.insert('storageOwners', { storageId, runnerId: row.runnerId, at: now, bytes, ...(row.moveId ? { attachedAt: now, moveId: row.moveId } : {}) });
    return true;
  },
});

export const setProjectIcon = mutation({
  args: { key: v.string(), runnerId: v.string(), projectId: v.string(), picture: v.string(), storageId: v.id('_storage'), mediaType: v.string() },
  returns: v.null(),
  handler: async (ctx, { key, runnerId, projectId, picture, storageId, mediaType }) => {
    const caller = await runnerAuth(ctx, key, 'setProjectIcon');
    await actAs(ctx, caller, runnerId);
    await mustMayUseStorage(ctx, caller, storageId);
    if (!caller.owner) {
      // Only on a project of its own, and the whole row small (CAP).
      if (!(await ctx.db.query('projects').withIndex('by_runner_id', (q) => q.eq('runnerId', runnerId).eq('id', projectId)).unique())) throw forbidden('set a picture on a project its runner has no row for');
      picture = cutBytes(picture, 200);
      mediaType = cutBytes(mediaType, 100);
    }
    mediaType = clean(mediaType);
    const now = Date.now();
    const existing = await ctx.db
      .query('projectIcons')
      .withIndex('by_runner_project', (q) => q.eq('runnerId', runnerId).eq('projectId', projectId))
      .unique();
    // One row per upload, as for pictures: the same icon again is this row's.
    if (existing?.storageId !== storageId) await mustBeUnnamed(ctx, caller, storageId);
    if (existing) {
      await ctx.db.patch(existing._id, { picture, storageId, mediaType, updatedAt: now });
      if (existing.storageId !== storageId) await freeStorage(ctx, caller, existing.storageId);
    } else {
      await ctx.db.insert('projectIcons', { runnerId, projectId, picture, storageId, mediaType, updatedAt: now });
    }
    return null;
  },
});

// The mirror of a runner's own schedules.json. Rows that are schedules in
// their own right (`owned`, API 9) are left alone, and a mirrored row is
// never written over one: a runner still on an older release, a draining
// one say, mustn't undo a move it hasn't heard of.
export const setSchedules = mutation({
  args: { key: v.string(), runnerId: v.string(), schedules: v.array(scheduleDoc) },
  returns: v.null(),
  handler: async (ctx, { key, runnerId, schedules }) => {
    const caller = await runnerAuth(ctx, key, 'setSchedules');
    schedules = clean(schedules);
    await actAs(ctx, caller, runnerId);
    const owned = new Set<string>();
    for await (const row of ctx.db.query('schedules')) {
      if (row.owned) owned.add(row.id);
      else if (row.runnerId === runnerId) {
        await ctx.db.delete(row._id);
        await mirrorGone(ctx, row.id);
      }
    }
    for (const row of schedules) {
      if (owned.has(row.id)) continue;
      await ctx.db.insert('schedules', { ...row, runnerId });
      await syncWake(ctx, { ...row, runnerId });
    }
    return null;
  },
});

// ------------------------------------------------------------ schedules (API 9)
// Schedules that live here (docs/protocol/projects.md, Schedules, "Runners"). Every
// runner subscribes to the whole list; a schedule's own runner is the only
// one that sends it, and takes each run with claimSchedule first so it's
// sent once even while a handover has two runner processes under one
// runnerId. The runner works out nextRunAt and whenText (it has the cron
// code and the zones); this only stores them.

const CLAIM_MS = 2 * 60_000;
// Room a runner key's schedule keeps for a run record with no note (at,
// outcome and threadId as scheduleRan cuts them): the run's time is how a
// retried scheduleRan knows it was counted (THREADBEAR-15).
const RUN_ROOM = 400;
const scheduleRoom = (s: { lastRun?: unknown }) => ({ ...s, lastRun: undefined });

const ownedScheduleDoc = v.object({
  ...scheduleDoc.fields,
  runnerId: v.string(),
  effort: v.optional(v.string()),
  permissionMode: v.optional(v.string()),
  createdBy: v.optional(v.string()),
  runRequestedAt: v.optional(v.string()),
  runRequestedAuthority: v.optional(v.string()),
  runRequestedBy: v.optional(v.union(v.literal('full'), v.literal('ask'), v.literal('auto'))),
  poolId: v.optional(v.string()),
  check: v.optional(v.string()),
  checkTimeoutSecs: v.optional(v.number()),
  provider: v.optional(v.string()),
  starThreads: v.optional(v.boolean()),
  modelFallback: v.optional(v.boolean()),
  waitingFor: v.optional(v.string()),
});

const lastRunDoc = v.object({ at: v.string(), outcome: v.string(), threadId: v.optional(v.string()), note: v.optional(v.string()) });

async function scheduleRow(ctx: { db: MutationCtx['db'] }, scheduleId: string) {
  const row = await ctx.db
    .query('schedules')
    .withIndex('by_scheduleId', (q) => q.eq('id', scheduleId))
    .filter((q) => q.eq(q.field('owned'), true))
    .first();
  return row ?? undefined;
}

// A runner's owned schedules (mirrored ones from before API 9 don't count).
async function ownedCount(ctx: { db: MutationCtx['db'] }, runnerId: string): Promise<number> {
  let n = 0;
  for await (const r of ctx.db.query('schedules').withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId))) if (r.owned) n++;
  return n;
}

// A mirrored row (from before API 9) has gone. An owned schedule can share
// its id, from another runner, and the wake is that one's then: dropping it
// would take the thread out of Hibernating on the website and the phone
// while phone:schedules still has it.
async function mirrorGone(ctx: { db: MutationCtx['db'] }, scheduleId: string): Promise<void> {
  const left = await scheduleRow(ctx, scheduleId);
  if (left) await syncWake(ctx, left);
  else await dropWake(ctx, scheduleId);
}

function visibleTo<T extends { runnerId: string }>(caller: Caller, row: T | undefined): T | undefined {
  return row && mayTouch(caller, row.runnerId) ? row : undefined;
}

// A schedule whose run the caller may record or let go of: its runner's
// alone, as only its runner claims one (claimSchedule, actAs). So the owner
// key doesn't reach one of a runner with a live key of its own (lib.ts
// ownerFenced): an old copy of it can't move that schedule's next time or
// write its runs (Daybreak 178). Putting a schedule on that runner, or
// asking it to run one (requestScheduleRun), stays the owner's.
async function runOf(ctx: MutationCtx, caller: Caller, scheduleId: string) {
  const row = visibleTo(caller, await scheduleRow(ctx, scheduleId));
  return row && !(await ownerFenced(ctx, caller, row.runnerId)) ? row : undefined;
}

// Whether any row with this schedule id, owned or an old mirrored one (from
// before API 9), is another runner's: a runner key may not take that id,
// or the other runner's adoption would find it taken and drop its own.
// And one with no row now that went from another runner lately (scheduleGone,
// a day): that runner may still have a run of it claimed or its check going,
// and the main Mac reads every runner's rows, so a row of this runner's under
// the gone id must not turn up there as the one it claimed (Daybreak, 6 Nov;
// the runner checks that too, Scheduler.stillClaimed).
async function scheduleIdTaken(ctx: { db: MutationCtx['db'] }, caller: Caller, scheduleId: string): Promise<boolean> {
  if (caller.owner) return false;
  let live = false;
  for await (const row of ctx.db.query('schedules').withIndex('by_scheduleId', (q) => q.eq('id', scheduleId))) {
    if (row.runnerId !== caller.runnerId) return true;
    live = true;
  }
  if (live) return false;
  for await (const gone of ctx.db.query('scheduleGone').withIndex('by_scheduleId', (q) => q.eq('id', scheduleId))) if (gone.runnerId !== caller.runnerId) return true;
  return false;
}

export const schedules = query({
  args: { key: v.string() },
  returns: v.array(ownedScheduleDoc),
  handler: async (ctx, { key }) => {
    const caller = await runnerAuth(ctx, key, 'schedules');
    const out = [];
    // A runner key's runner lists only its own: another's schedule is its
    // text, folder and permissions, which aren't this runner's to see. By
    // index, so it's all it reads too: reading the whole table cost about 170
    // KB a run and re-ran it for every other runner's claim (API 45).
    const rows = caller.owner ? ctx.db.query('schedules') : ctx.db.query('schedules').withIndex('by_runnerId', (q) => q.eq('runnerId', caller.runnerId));
    for await (const row of rows) {
      if (!row.owned) continue;
      const { _id, _creationTime, owned, claim, rearmedAt: _ra, postRearm: _pr, supersededRunAt: _sr, updatedMs: _u, ...rest } = row;
      out.push(rest);
    }
    return out;
  },
});

const SCHEDULES_SINCE_CAP = 200;
// scheduleGone rows last a day (pruneOld, every 6 hours), so asking from further
// back than this could miss one: read the whole table instead.
const SCHEDULES_SINCE_OLDEST_MS = 12 * 60 * 60_000;

// With no `since`, the whole table and the time to follow it from; with one,
// the rows written at or after it and the ids gone since (API 48). A runner
// asks again from just past the newest it heard, and a while later once
// more from before it, for a write that started first and landed second, so
// each run reads only what changed (runner/src/schedule-follow.ts). `more`:
// read it whole again.
// A runner key's runner reads and hears of only its own, by index.
export const schedulesSince = query({
  // `fresh`: anything different each time, so a whole read isn't served from
  // Convex's cache with the `at` of when it was first made.
  args: { key: v.string(), since: v.optional(v.number()), fresh: v.optional(v.number()) },
  returns: v.object({
    rows: v.array(v.object({ ...ownedScheduleDoc.fields, updatedMs: v.optional(v.number()) })),
    gone: v.array(v.string()),
    at: v.number(),
    more: v.optional(v.boolean()),
  }),
  handler: async (ctx, { key, since }) => {
    const caller = await runnerAuth(ctx, key, 'schedulesSince');
    const own = caller.owner ? undefined : caller.runnerId;
    const at = Date.now();
    const shown = (row: Doc<'schedules'>) => {
      const { _id, _creationTime, owned: _o, claim: _c, rearmedAt: _ra, postRearm: _pr, supersededRunAt: _sr, ...rest } = row;
      return rest;
    };
    if (since === undefined) {
      const all = own ? ctx.db.query('schedules').withIndex('by_runnerId', (q) => q.eq('runnerId', own)) : ctx.db.query('schedules');
      const rows = [];
      for await (const row of all) if (row.owned) rows.push(shown(row));
      return { rows, gone: [], at };
    }
    if (since < at - SCHEDULES_SINCE_OLDEST_MS) return { rows: [], gone: [], at, more: true };
    const docs = await (own
      ? ctx.db.query('schedules').withIndex('by_runner_updated', (q) => q.eq('runnerId', own).gte('updatedMs', since))
      : ctx.db.query('schedules').withIndex('by_updated', (q) => q.gte('updatedMs', since))
    ).take(SCHEDULES_SINCE_CAP + 1);
    const went = await (own
      ? ctx.db.query('scheduleGone').withIndex('by_runner_at', (q) => q.eq('runnerId', own).gte('at', since))
      : ctx.db.query('scheduleGone').withIndex('by_at', (q) => q.gte('at', since))
    ).take(SCHEDULES_SINCE_CAP + 1);
    if (docs.length > SCHEDULES_SINCE_CAP || went.length > SCHEDULES_SINCE_CAP) return { rows: [], gone: [], at, more: true };
    // An id that's back since it went has a row, which is what's true now.
    const here = new Set(docs.map((d) => d.id));
    return { rows: docs.filter((d) => d.owned).map(shown), gone: went.filter((g) => !here.has(g.id)).map((g) => g.id), at };
  },
});

// Makes or replaces one, as the runner that took schedules.create or
// schedules.update has it. A change to when it runs drops a claim on the
// old time.
export const saveSchedule = mutation({
  args: { key: v.string(), schedule: ownedScheduleDoc, expectedAuthority: v.optional(v.string()), mustExist: v.optional(v.boolean()), rearm: v.optional(v.boolean()) },
  returns: v.null(),
  handler: async (ctx, { key, schedule, expectedAuthority, mustExist, rearm }) => {
    const caller = await runnerAuth(ctx, key, 'saveSchedule');
    schedule = clean(schedule);
    delete schedule.runRequestedAt;
    delete schedule.runRequestedAuthority;
    delete schedule.runRequestedBy;
    const row = await scheduleRow(ctx, schedule.id);
    if (expectedAuthority !== undefined && (!row || !matchesScheduleAuthority(row, expectedAuthority))) throw new ConvexError({ kind: 'staleAuthority', message: 'The schedule changed. Read it again and retry.' });
    if (mustExist && !row) throw new ConvexError({ kind: 'notFound', message: 'The schedule was deleted.' });
    // A schedule is its runner sending that text with those permissions,
    // so a runner key puts one only on its own runner (schedules.create
    // with another runnerId needs the main Mac's key).
    checkRunnerId(schedule.runnerId);
    if (!caller.owner && !SCHEDULE_ID.test(schedule.id)) throw new ConvexError({ kind: 'badArgs', message: "A runner key's schedule ids are UUIDs, as its runner makes them." });
    if (!mayWrite(caller, schedule.runnerId, row?.runnerId) || (await scheduleIdTaken(ctx, caller, schedule.id))) throw forbidden(`save schedule ${schedule.id}`);
    capText(caller, "A schedule's text", schedule.text, CAP.scheduleText);
    capDoc(caller, 'A schedule', schedule, CAP.scheduleDoc);
    capDoc(caller, 'A schedule', scheduleRoom(schedule), CAP.scheduleDoc - RUN_ROOM);
    if (!row && !caller.owner && (await ownedCount(ctx, schedule.runnerId)) >= CAP.schedules) throw tooMany('schedules', CAP.schedules);
    if (!row) {
      await syncWake(ctx, schedule);
      await ctx.db.insert('schedules', { ...schedule, owned: true, updatedMs: Date.now() });
      return null;
    }
    // Keep server-owned run state so a lagging editor never rolls `lastRun`,
    // `runs`, `finishedAt`, or `nextRunAt` back to a slot that already ran
    // (Schedules A/B). Timing fields (`nextRunAt`, `finishedAt`) only come
    // from the save when the timing itself changed (or an explicit `rearm`),
    // and a finished one-off stays finished on pause/resume unless rearmed.
    const timingChanged = rearm === true || schedule.at !== row.at || schedule.cron !== row.cron || schedule.timezone !== row.timezone || schedule.paused !== row.paused;
    const merged: typeof schedule = { ...schedule, runs: row.runs };
    if (row.lastRun !== undefined) merged.lastRun = row.lastRun;
    else delete merged.lastRun;
    if (!timingChanged) {
      if (row.nextRunAt !== undefined) merged.nextRunAt = row.nextRunAt;
      else delete merged.nextRunAt;
      if (row.finishedAt !== undefined) merged.finishedAt = row.finishedAt;
      else delete merged.finishedAt;
    } else if (rearm !== true && schedule.at === row.at && schedule.cron === row.cron && row.finishedAt !== undefined) {
      merged.finishedAt = row.finishedAt;
      delete merged.nextRunAt;
    }
    // A legacy save cannot strip a pending request's authority while retaining it.
    if (row.runRequestedAt && row.runRequestedAuthority === await sha256(storedScheduleAuthority(merged))) {
      merged.runRequestedAt = row.runRequestedAt;
      merged.runRequestedAuthority = row.runRequestedAuthority;
      merged.runRequestedBy = row.runRequestedBy;
    } else {
      merged.runRequestedAt = undefined;
      merged.runRequestedAuthority = undefined;
      merged.runRequestedBy = undefined;
    }
    const claim = row.claim && row.nextRunAt === merged.nextRunAt ? { claim: row.claim } : {};
    // Clock-skew-safe rearm generation: track the `updatedAt` strings written
    // at or after the latest explicit `rearm: true` (capped at 20), plus any
    // superseded pre-rearm run marker.
    const postRearm =
      rearm === true
        ? [merged.updatedAt]
        : row.postRearm !== undefined
          ? [...row.postRearm.filter((u) => u !== merged.updatedAt).slice(-19), merged.updatedAt]
          : undefined;
    const rearmMeta = {
      ...(postRearm !== undefined ? { postRearm } : {}),
      ...(rearm !== true && row.supersededRunAt !== undefined ? { supersededRunAt: row.supersededRunAt } : {}),
    };
    await syncWake(ctx, merged);
    // Moved to another runner: the one it was on follows only its own rows.
    if (row.runnerId !== merged.runnerId) await ctx.db.insert('scheduleGone', { id: row.id, runnerId: row.runnerId, at: Date.now() });
    await ctx.db.replace(row._id, { ...merged, owned: true, ...claim, ...rearmMeta, updatedMs: Date.now() });
    return null;
  },
});

export const deleteSchedule = mutation({
  args: { key: v.string(), scheduleId: v.string(), expectedAuthority: v.optional(v.string()) },
  returns: v.boolean(),
  handler: async (ctx, { key, scheduleId, expectedAuthority }) => {
    const caller = await runnerAuth(ctx, key, 'deleteSchedule');
    // Another runner's schedule is as good as missing to a runner key: no
    // refusal to say it's there or whose it is.
    const row = visibleTo(caller, await scheduleRow(ctx, scheduleId));
    if (!row) return false;
    if (expectedAuthority !== undefined && !matchesScheduleAuthority(row, expectedAuthority)) throw new ConvexError({ kind: 'staleAuthority', message: 'The schedule changed. Read it again and retry.' });
    await ctx.db.delete(row._id);
    await dropWake(ctx, scheduleId);
    await ctx.db.insert('scheduleGone', { id: row.id, runnerId: row.runnerId, at: Date.now() });
    return true;
  },
});

// A runner's schedules.json, the first time it meets API 9: each one it
// has that isn't here yet comes in under its runnerId, and its mirrored
// rows go. Running it twice is harmless.
// For a runner key, all or nothing: if any of its schedules couldn't come
// up (an id that isn't a UUID or is another runner's, over the size or count
// caps), nothing changes and `held` says which and why, so the runner keeps
// running them from its own file rather than losing any (schedules.ts).
export const adoptSchedules = mutation({
  args: { key: v.string(), runnerId: v.string(), schedules: v.array(ownedScheduleDoc) },
  returns: v.object({ held: v.array(v.object({ id: v.string(), why: v.string() })) }),
  handler: async (ctx, { key, runnerId, schedules }) => {
    const caller = await runnerAuth(ctx, key, 'adoptSchedules');
    schedules = clean(schedules);
    for (const schedule of schedules) { delete schedule.runRequestedAt; delete schedule.runRequestedAuthority; delete schedule.runRequestedBy; }
    await actAs(ctx, caller, runnerId);
    const fresh: typeof schedules = [];
    const held: { id: string; why: string }[] = [];
    let count = caller.owner ? 0 : await ownedCount(ctx, runnerId);
    for (const s of schedules) {
      if (await scheduleRow(ctx, s.id)) continue;
      if (await scheduleIdTaken(ctx, caller, s.id)) {
        if (!caller.owner) held.push({ id: s.id.slice(0, 64), why: "its id is another runner's" });
        continue;
      }
      if (!caller.owner) {
        if (!SCHEDULE_ID.test(s.id)) held.push({ id: s.id.slice(0, 64), why: "its id isn't a UUID" });
        else if (utf8Bytes(s.text) > CAP.scheduleText || docBytes(s) > CAP.scheduleDoc || docBytes(scheduleRoom(s)) > CAP.scheduleDoc - RUN_ROOM) held.push({ id: s.id, why: `it's over ${CAP.scheduleText} bytes` });
        else if (count >= CAP.schedules) held.push({ id: s.id, why: `over ${CAP.schedules} schedules` });
        else count++;
      }
      fresh.push(s);
    }
    if (held.length) return { held };
    for await (const row of ctx.db.query('schedules').withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId))) {
      if (!row.owned) {
        await ctx.db.delete(row._id);
        await mirrorGone(ctx, row.id);
      }
    }
    for (const s of fresh) {
      await ctx.db.insert('schedules', { ...s, runnerId, owned: true, updatedMs: Date.now() });
      await syncWake(ctx, { ...s, runnerId });
    }
    return { held: [] };
  },
});

// Takes a run: "due" while the row is still due at that nextRunAt, or
// "request" for the schedules.run waiting at runRequestedAt. No when it's
// another runner's, paused (a due run), or someone else holds it.
export const claimSchedule = mutation({
  args: {
    key: v.string(),
    runnerId: v.string(),
    scheduleId: v.string(),
    holder: v.string(),
    kind: v.union(v.literal('due'), v.literal('request')),
    expect: v.string(),
    authorityGuard: v.optional(v.literal(1)),
  },
  returns: v.boolean(),
  handler: async (ctx, { key, runnerId, scheduleId, holder, kind, expect, authorityGuard }) => {
    const caller = await runnerAuth(ctx, key, 'claimSchedule');
    await actAs(ctx, caller, runnerId);
    const row = await scheduleRow(ctx, scheduleId);
    if (!row || row.runnerId !== runnerId) return false;
    const now = Date.now();
    if (row.claim && row.claim.until > now && row.claim.holder !== holder) return false;
    if (kind === 'due' && (row.paused || row.nextRunAt !== expect)) return false;
    if (kind === 'request' && (row.runRequestedAt !== expect || authorityGuard !== 1 || !row.runRequestedAuthority || row.runRequestedAuthority !== await sha256(storedScheduleAuthority(row)))) return false;
    // A holder is "<runnerId>:<pid>:<startedAt>"; a runner key's is cut (CAP).
    await ctx.db.patch(row._id, { claim: { holder: caller.owner ? holder : cutBytes(holder, 200), until: now + CLAIM_MS } });
    return true;
  },
});

// Lets go of a run that couldn't be sent yet (its runner is restarting),
// so the next try, or the next runner process, can take it.
export const releaseSchedule = mutation({
  args: { key: v.string(), scheduleId: v.string(), holder: v.string() },
  returns: v.null(),
  handler: async (ctx, { key, scheduleId, holder }) => {
    const caller = await runnerAuth(ctx, key, 'releaseSchedule');
    // Another runner's schedule is as good as missing to a runner key: no
    // refusal to say it's there or whose it is. A run is its runner's own.
    const row = await runOf(ctx, caller, scheduleId);
    if (row?.claim?.holder === holder) await ctx.db.patch(row._id, { claim: undefined });
    return null;
  },
});

// Records a run the holder sent (or skipped, or couldn't send). The next
// time goes in only if nobody changed the schedule meanwhile
// (`expectUpdatedAt`): a change already worked out its own.
export const scheduleRan = mutation({
  args: {
    key: v.string(),
    scheduleId: v.string(),
    holder: v.string(),
    lastRun: lastRunDoc,
    sent: v.boolean(),
    expectUpdatedAt: v.string(),
    nextRunAt: v.optional(v.string()),
    finishedAt: v.optional(v.string()),
    request: v.optional(v.string()),
    expectAt: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, { key, scheduleId, holder, lastRun, sent, expectUpdatedAt, nextRunAt, finishedAt, request, expectAt }) => {
    const caller = await runnerAuth(ctx, key, 'scheduleRan');
    lastRun = clean(lastRun);
    // Another runner's schedule is as good as missing to a runner key: no
    // refusal to say it's there or whose it is. A run is its runner's own.
    const row = await runOf(ctx, caller, scheduleId);
    if (!row) return null;
    // One it has already, or older (THREADBEAR-15): the runner tells a run
    // again until it hears back, so one whose answer got lost comes again,
    // and a runner process that has gone can have left one in flight. Counted
    // once, and an older one moves nothing: its next time is behind the one
    // recorded since. The same one can still put in its next time, when the
    // runner has caught up with an edit made meanwhile (expectUpdatedAt).
    const had = row.lastRun;
    const older = had !== undefined && lastRun.at < had.at;
    const seen = older || (had !== undefined && had.at === lastRun.at && had.outcome === lastRun.outcome && had.threadId === lastRun.threadId);
    // A runner key's run record is cut to fit: the row it's recorded on is
    // read whole with every other schedule (CAP).
    const run = caller.owner ? lastRun : { ...lastRun, at: cutBytes(lastRun.at, 64), outcome: cutBytes(lastRun.outcome, 64), ...(lastRun.threadId !== undefined ? { threadId: cutBytes(lastRun.threadId, 100) } : {}), ...(lastRun.note !== undefined ? { note: cutBytes(lastRun.note, CAP.note) } : {}) };
    const patch: Record<string, unknown> = seen ? { updatedMs: Date.now() } : { lastRun: run, runs: row.runs + (sent ? 1 : 0), updatedMs: Date.now() };
    if (request !== undefined && row.runRequestedAt === request) {
      patch.runRequestedAt = undefined;
      patch.runRequestedAuthority = undefined;
      patch.runRequestedBy = undefined;
    }
    // A run from before the latest explicit `rearm: true` (checked by set
    // membership in `postRearm`, never wall-clock comparison) — or a retry of
    // a run already marked superseded — must never advance/finish the rearmed
    // replacement (Schedules #14/#15).
    const fromBeforeRearm = row.postRearm !== undefined && !row.postRearm.includes(expectUpdatedAt);
    const superseded = fromBeforeRearm || (row.supersededRunAt !== undefined && row.supersededRunAt === lastRun.at);
    if (fromBeforeRearm && !older) patch.supersededRunAt = caller.owner ? lastRun.at : cutBytes(lastRun.at, 64);
    const timing = !superseded && row.updatedAt === expectUpdatedAt && !older;
    // A due or local Run Now one-off paused or renamed between send and record
    // still finishes if its `at` matches `expectAt` (API 127) and it was not
    // superseded by an explicit rearm, so resuming it later doesn't run it
    // twice while an explicit same-time rearm isn't cancelled.
    const oneOffFinished =
      !timing &&
      !older &&
      !superseded &&
      request === undefined &&
      expectAt !== undefined &&
      finishedAt !== undefined &&
      row.at !== undefined &&
      !row.cron &&
      row.finishedAt === undefined &&
      row.at === expectAt;
    // The holder's claim goes once the run is done with: its request taken
    // off, or its next time put in. A row edited meanwhile keeps the old
    // nextRunAt (the runner tells the run again with the new updatedAt), so
    // the claim stays, or another process of the runner (a handover) could
    // claim the slot that just ran and send it again (Codex's review).
    if (row.claim?.holder === holder && (timing || oneOffFinished || request !== undefined)) patch.claim = undefined;
    if (timing) {
      patch.nextRunAt = caller.owner || nextRunAt === undefined ? nextRunAt : cutBytes(nextRunAt, 64);
      patch.finishedAt = caller.owner || finishedAt === undefined ? finishedAt : cutBytes(finishedAt, 64);
    } else if (oneOffFinished) {
      patch.nextRunAt = undefined;
      patch.finishedAt = caller.owner ? finishedAt : cutBytes(finishedAt, 64);
    }
    // And the row as it will be, checked whole. Its note goes first: the
    // run's time is what tells a retry it's been counted.
    if (!caller.owner && !seen && docBytes({ ...row, ...patch }) > CAP.scheduleDoc) {
      const { note: _n, ...bare } = run;
      patch.lastRun = bare;
      if (docBytes({ ...row, ...patch }) > CAP.scheduleDoc) delete patch.lastRun;
    }
    if (timing || oneOffFinished) await syncWake(ctx, { ...row, nextRunAt: patch.nextRunAt as string | undefined, finishedAt: patch.finishedAt as string | undefined });
    await ctx.db.patch(row._id, patch);
    return null;
  },
});

// schedules.run on a runner that isn't the schedule's: its own runner sees
// runRequestedAt and runs it.
export const requestScheduleRun = mutation({
  args: { key: v.string(), scheduleId: v.string(), at: v.string(), authority: v.optional(v.string()), by: v.optional(v.union(v.literal('full'), v.literal('ask'), v.literal('auto'))) },
  returns: v.boolean(),
  handler: async (ctx, { key, scheduleId, at, authority, by }) => {
    const caller = await runnerAuth(ctx, key, 'requestScheduleRun');
    // Another runner's schedule is as good as missing to a runner key: no
    // refusal to say it's there or whose it is.
    const row = visibleTo(caller, await scheduleRow(ctx, scheduleId));
    if (!row) return false;
    if (!authority || !by || !matchesScheduleAuthority(row, authority)) throw new ConvexError({ kind: 'staleAuthority', message: 'This runner must be updated, or the schedule changed. Read it again and retry.' });
    await ctx.db.patch(row._id, { runRequestedAt: caller.owner ? at : cutBytes(at, 64), runRequestedAuthority: await sha256(storedScheduleAuthority(row)), runRequestedBy: by, updatedMs: Date.now() });
    return true;
  },
});

// ------------------------------------------------------------ pools (API 38)

const poolMemberDoc = v.object({ provider: v.string(), email: v.optional(v.string()), runnerId: v.optional(v.string()), accountId: v.optional(v.string()), backup: v.optional(v.boolean()) });
const sharedPoolDoc = v.object({ id: v.string(), title: v.string(), members: v.array(poolMemberDoc), folders: v.optional(v.array(v.string())), keepThreads: v.optional(v.boolean()), icon: v.optional(v.string()) });

// Every runner subscribes to this and works out its own pools from it.
export const pools = query({
  args: { key: v.string() },
  returns: v.array(sharedPoolDoc),
  handler: async (ctx, { key }) => {
    const caller = await runnerAuth(ctx, key, 'pools');
    const rows = await ctx.db.query('pools').collect();
    rows.sort((a, b) => a.order - b.order);
    // A member named by runner id alone (a login with no email known) only
    // counts on that runner, so a runner key has no use for another
    // runner's, and its id is the owner's to know (runnersList). One with an
    // email too (API 75: two logins on its runner share that email) goes to
    // every runner, without the id for another runner's key.
    const mine = (m: { runnerId?: string }) => caller.owner || m.runnerId === undefined || m.runnerId === caller.runnerId;
    const forCaller = (members: { provider: string; email?: string; runnerId?: string; accountId?: string; backup?: boolean }[]) =>
      members.flatMap((m) => (mine(m) ? [m] : m.email ? [{ provider: m.provider, email: m.email, ...(m.backup !== undefined ? { backup: m.backup } : {}) }] : []));
    return rows.map(({ id, title, members, folders, keepThreads, icon }) => ({ id, title, members: forCaller(members), ...(folders ? { folders } : {}), ...(keepThreads ? { keepThreads } : {}), ...(icon ? { icon } : {}) }));
  },
});

// Replaces the whole list, as the runner that took pools.save has it
// (it keeps what it can't see itself). Rows that didn't change aren't
// written, so the other runners' subscriptions don't wake for nothing.
export const savePools = mutation({
  args: { key: v.string(), runnerId: v.string(), pools: v.array(sharedPoolDoc) },
  returns: v.null(),
  handler: async (ctx, { key, runnerId, pools }) => {
    await runnerAuth(ctx, key, 'savePools');
    pools = clean(pools);
    await writePools(ctx, runnerId, pools);
    return null;
  },
});

// A runner's runner.json pools, the first time it meets API 38: they go in
// only if the table is empty, so the first runner to arrive sets the list
// and the rest follow it. True when these were taken.
export const adoptPools = mutation({
  args: { key: v.string(), runnerId: v.string(), pools: v.array(sharedPoolDoc) },
  returns: v.boolean(),
  handler: async (ctx, { key, runnerId, pools }) => {
    await runnerAuth(ctx, key, 'adoptPools');
    pools = clean(pools);
    if (pools.length === 0 || (await ctx.db.query('pools').first())) return false;
    await writePools(ctx, runnerId, pools);
    return true;
  },
});

async function writePools(ctx: { db: MutationCtx['db'] }, runnerId: string, pools: { id: string; title: string; members: { provider: string; email?: string; runnerId?: string; accountId?: string; backup?: boolean }[]; folders?: string[]; keepThreads?: boolean; icon?: string }[]): Promise<void> {
  const ids = new Set<string>();
  for (const p of pools) {
    if (!p.id.trim() || ids.has(p.id)) throw new ConvexError(`Pool ids must be unique and not empty: "${p.id}"`);
    ids.add(p.id);
  }
  const existing = await ctx.db.query('pools').collect();
  for (const row of existing) if (!ids.has(row.id)) await ctx.db.delete(row._id);
  const now = new Date().toISOString();
  for (const [order, p] of pools.entries()) {
    const row = existing.find((r) => r.id === p.id);
    // Left out by a runner from before 171, which didn't mean to turn it off.
    const keepThreads = Boolean(p.folders?.length && (p.keepThreads ?? row?.keepThreads));
    const doc = { id: p.id, title: p.title, members: keepBackupChoices(p.members, row?.members ?? []), ...(p.folders?.length ? { folders: p.folders } : {}), ...(keepThreads ? { keepThreads } : {}), ...(p.icon ? { icon: p.icon } : {}), order };
    if (!row) {
      await ctx.db.insert('pools', { ...doc, updatedAt: now, updatedBy: runnerId });
      continue;
    }
    const same = JSON.stringify({ title: row.title, members: row.members, folders: row.folders, keepThreads: row.keepThreads, icon: row.icon, order: row.order }) === JSON.stringify({ title: doc.title, members: doc.members, folders: doc.folders, keepThreads: doc.keepThreads, icon: doc.icon, order });
    if (!same) await ctx.db.replace(row._id, { ...doc, updatedAt: now, updatedBy: runnerId });
  }
}

// Every runner's latest usage reading of each login it knows the email of
// (API 39): the same subscription signed in on several machines is one
// limit, so each runner takes the newest reading from any of them.
//
// Who wrote a row decides what it's good for (API 53). A runner id that has
// never had a runner key is the owner key's: only that key can write its
// rows (runnerAccess.ts actAs), so they're the main Mac's word and go to
// anyone they concern, marked `byOwnerKey`. Any other runner's rows are its
// key's, which writes what it likes under its own id (any provider, email
// and reading), so they go to nobody: a reading from a tampered Mac's key,
// even of one window nothing else had read, could keep the main Mac's pools
// off a login or send them to a spent one (Gautam's 6 Nov convex scan, F1),
// and once the main Mac took it in, its own rows would pass it on as its
// word. The main Mac's own Token Stats and turns read its logins anyway.
// Which logins a runner key gets the main Mac's readings of is the owner's
// word too, never what that key's rows name (F3): `runnerLogins`, which
// only the owner key writes. It gets no runner id (runnersList is the
// owner's alone).
// ------------------------------------------------------------ shared memory
// memorySync.ts says what these are. The main Mac puts its files up, the
// runners it has switched on read them down, and a runner key's own saves
// come back as offers only the main Mac reads.

const memoryAccess = v.union(v.literal('on'), v.literal('off'), v.literal('unset'));

const memoryPut = v.object({ path: v.string(), hash: v.string(), text: v.optional(v.string()), gone: v.optional(v.boolean()) });

function checkMemoryBatch(files: { path: string; hash: string; text?: string; gone?: boolean }[], versions = false): void {
  if (files.length > MAX_MEMORY_BATCH) throw new ConvexError({ kind: 'badArgs', message: `at most ${MAX_MEMORY_BATCH} files at once` });
  if (batchBytes(files) > MAX_BATCH_BYTES) throw new ConvexError({ kind: 'badArgs', message: `at most ${MAX_BATCH_BYTES} bytes of text at once` });
  const seen = new Set<string>();
  for (const f of files) {
    const bad = badMemoryFile(f);
    if (bad) throw new ConvexError({ kind: 'badArgs', message: bad });
    // An offer is a version, so one path may come twice with different text.
    const k = versions ? `${f.path}\n${f.hash}` : f.path;
    if (seen.has(k)) throw new ConvexError({ kind: 'badArgs', message: `${f.path} twice` });
    seen.add(k);
  }
}

// The main Mac's files, changed or gone. Owner only: they brief every agent
// on every runner.
export const putMemory = mutation({
  args: { key: v.string(), files: v.array(memoryPut) },
  returns: v.number(),
  handler: async (ctx, { key, files }) => {
    await runnerAuth(ctx, key, 'putMemory');
    checkMemoryBatch(files);
    return await putMemoryFiles(ctx, files, Date.now());
  },
});

// The files changed after `after` (0 for all of them), a page at a time.
// `seq` is the newest there is, so a runner knows when it has caught up.
// Only for a runner the main Mac has switched on (API 144): any other runner
// key gets no rows and no seq, and `access` says whether it was switched off
// (it removes its copy) or never chosen (it leaves what it has). A runner
// from before reads that as nothing new.
export const memorySince = query({
  args: { key: v.string(), after: v.number() },
  returns: v.object({
    rows: v.array(v.object({ path: v.string(), hash: v.string(), text: v.string(), gone: v.optional(v.literal(true)), seq: v.number() })),
    more: v.boolean(),
    seq: v.number(),
    access: v.optional(memoryAccess),
  }),
  handler: async (ctx, { key, after }) => {
    const caller = await runnerAuth(ctx, key, 'memorySince');
    const access = caller.owner ? 'on' : await findMemoryAccess(ctx, caller.runnerId);
    if (access !== 'on') return { rows: [], more: false, seq: 0, access };
    return { ...(await memoryAfter(ctx, Number.isFinite(after) && after > 0 ? after : 0)), access };
  },
});

// What a runner key's agents saved there: new files, or its own edits to
// one the main Mac sent, one row per version (the same version again is
// nothing new). Kept apart from memoryFiles, for the main Mac to read as
// data. The owner key has no use for it: its files are memory.
export const offerMemory = mutation({
  args: { key: v.string(), runnerId: v.string(), files: v.array(v.object({ path: v.string(), hash: v.string(), text: v.string() })) },
  returns: v.null(),
  handler: async (ctx, { key, runnerId, files }) => {
    const caller = await runnerAuth(ctx, key, 'offerMemory');
    await actAs(ctx, caller, runnerId);
    if (caller.owner) throw new ConvexError({ kind: 'badArgs', message: "the main Mac's memory is put up with putMemory" });
    // A runner that reads no memory has nothing of it to send back, and one
    // nobody chose shouldn't fill the main Mac's offers folder (API 144).
    if ((await findMemoryAccess(ctx, runnerId)) !== 'on') throw forbidden('offer memory until the main Mac switches its memory on');
    checkMemoryBatch(files, true);
    const now = Date.now();
    let count = await offerCount(ctx, runnerId);
    let added = 0;
    for (const f of files) {
      const row = await ctx.db.query('memoryOffers').withIndex('by_runner_path_hash', (q) => q.eq('runnerId', runnerId).eq('path', f.path).eq('hash', f.hash)).first();
      if (row) continue;
      if (count >= MAX_OFFERS_PER_RUNNER) throw new ConvexError({ kind: 'full', message: `${MAX_OFFERS_PER_RUNNER} offers already waiting for the main Mac` });
      await ctx.db.insert('memoryOffers', { runnerId, path: f.path, hash: f.hash, text: f.text, at: now });
      count++;
      added++;
    }
    if (added) await bumpOfferCount(ctx, runnerId, added);
    return null;
  },
});

// The offers waiting, oldest first, for the main Mac.
export const memoryOffers = query({
  args: { key: v.string() },
  returns: v.array(v.object({ id: v.id('memoryOffers'), runnerId: v.string(), path: v.string(), hash: v.string(), text: v.string(), at: v.number() })),
  handler: async (ctx, { key }) => {
    await runnerAuth(ctx, key, 'memoryOffers');
    const rows = await ctx.db.query('memoryOffers').withIndex('by_at').order('asc').take(OFFER_PAGE);
    return rows.map((r) => ({ id: r._id, runnerId: r.runnerId, path: r.path, hash: r.hash, text: r.text, at: r.at }));
  },
});

// Offers the main Mac has saved. The hash must match, so a mix-up of ids
// can't drop an offer it never saw.
export const takeMemoryOffers = mutation({
  args: { key: v.string(), taken: v.array(v.object({ id: v.id('memoryOffers'), hash: v.string() })) },
  returns: v.null(),
  handler: async (ctx, { key, taken }) => {
    await runnerAuth(ctx, key, 'takeMemoryOffers');
    for (const t of taken.slice(0, OFFER_PAGE)) {
      const row = await ctx.db.get(t.id);
      if (row && row.hash === t.hash) {
        await ctx.db.delete(t.id);
        await bumpOfferCount(ctx, row.runnerId, -1);
      }
    }
    return null;
  },
});

// API 144: whether a runner gets the main Mac's memory. The main Mac's key
// only, and only for a runner with a live key of its own that has checked in
// (the state is on its runners row): one on the main key is the main Mac's
// own, and a box reads no memory at all (runnerAccess.ts BOX_CALLS).
export const setRunnerMemoryAccess = mutation({
  args: { key: v.string(), runnerId: v.string(), access: v.union(v.literal('on'), v.literal('off')) },
  returns: memoryAccess,
  handler: async (ctx, { key, runnerId, access }) => {
    await runnerAuth(ctx, key, 'setRunnerMemoryAccess');
    checkRunnerId(runnerId);
    if (!(await hasLiveKey(ctx, runnerId))) throw new ConvexError({ kind: 'badArgs', message: `Runner ${runnerId} has no key of its own (tb runner list shows them), so there's no memory switch for it.` });
    const row = await ctx.db.query('runners').withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId)).unique();
    if (!row) throw new ConvexError({ kind: 'badArgs', message: `Runner ${runnerId} hasn't connected yet: set this once it has.` });
    if (row.box) throw new ConvexError({ kind: 'badArgs', message: "A virtual runner's box takes no shared memory." });
    if (row.memoryAccess !== access) await ctx.db.patch('runners', row._id, { memoryAccess: access });
    return access;
  },
});

// Each runner the switch is for (a live key of its own, checked in, not a
// box) and what the main Mac has said about it.
export const listRunnerMemoryAccess = query({
  args: { key: v.string() },
  returns: v.array(v.object({ runnerId: v.string(), name: v.string(), access: memoryAccess })),
  handler: async (ctx, { key }) => {
    await runnerAuth(ctx, key, 'listRunnerMemoryAccess');
    const keyed = new Set<string>();
    for await (const k of ctx.db.query('runnerKeys')) if (!k.revokedAt) keyed.add(k.runnerId);
    const out = [];
    for await (const r of ctx.db.query('runners')) {
      if (r.box || !keyed.has(r.runnerId)) continue;
      out.push({ runnerId: r.runnerId, name: r.name, access: r.memoryAccess ?? ('unset' as const) });
    }
    return out;
  },
});

export const sharedUsage = query({
  args: { key: v.string(), runnerId: v.optional(v.string()) },
  returns: v.array(v.object({ runnerId: v.optional(v.string()), provider: v.string(), email: v.string(), usage: v.any(), byOwnerKey: v.optional(v.boolean()) })),
  handler: async (ctx, { key, runnerId }) => {
    const caller = await runnerAuth(ctx, key, 'sharedUsage');
    // Every runner id that has had a key of its own, live or revoked: its
    // rows are (or were) that key's. Key rows are never deleted, only revoked.
    const keyed = new Set<string>();
    for (const k of await ctx.db.query('runnerKeys').collect()) keyed.add(k.runnerId);
    const sharesOf = async (id: string) => new Set((await ctx.db.query('runnerLogins').withIndex('by_runnerId', (q) => q.eq('runnerId', id)).take(CAP.accounts)).map((l) => loginKey(l.provider, l.email)));
    const mine = caller.owner ? undefined : await sharesOf(caller.runnerId);
    // A runner key the owner hasn't said shares anything gets nothing, and
    // reads nothing more to find that out.
    if (mine && mine.size === 0) return [];
    // Only other runners' rows (API 45): a runner has no use for its own, and
    // reading them re-ran this for each of its own writes. Two ranges of the
    // index, so a write to the caller's rows isn't in what this read. A runner
    // sending no runnerId (from before 45) is told about everyone's, and leaves
    // out its own.
    const me = caller.owner ? runnerId : caller.runnerId;
    // From usageReadings, the readings alone, once this deployment has filled
    // it; accounts rows (with their model lists) only before then.
    const filled = await readingsFilled(ctx);
    const rows: { runnerId: string; provider: string; email?: string; usage?: UsageDoc }[] = filled
      ? me
        ? [
            ...(await ctx.db.query('usageReadings').withIndex('by_runner_account', (q) => q.lt('runnerId', me)).take(READINGS_MAX)),
            ...(await ctx.db.query('usageReadings').withIndex('by_runner_account', (q) => q.gt('runnerId', me)).take(READINGS_MAX)),
          ]
        : await ctx.db.query('usageReadings').take(READINGS_MAX)
      : me
        ? [
            ...(await ctx.db.query('accounts').withIndex('by_runnerId', (q) => q.lt('runnerId', me)).collect()),
            ...(await ctx.db.query('accounts').withIndex('by_runnerId', (q) => q.gt('runnerId', me)).collect()),
          ]
        : await ctx.db.query('accounts').collect();
    const now = Date.now();
    const out = [];
    for (const row of rows) {
      if (!row.email || !row.usage) continue;
      if (keyed.has(row.runnerId)) continue;
      if (mine && !mine.has(loginKey(row.provider, row.email))) continue;
      if (impossibleUsage(row.usage, now)) continue;
      out.push({ ...(caller.owner ? { runnerId: row.runnerId } : {}), provider: row.provider, email: row.email, usage: row.usage, byOwnerKey: true });
    }
    return out;
  },
});

// A runner key's accounts as they may be stored: each reading fitted
// (fitUsage), too big ones left out, at most CAP.accounts.
function fitAccount<T extends { usage?: UsageDoc; models?: { description?: string }[] }>(a: T, now: number): T | undefined {
  let out = a;
  if (docBytes(out) > CAP.accountDoc && out.models?.some((m) => m.description !== undefined)) {
    out = { ...out, models: out.models.map(({ description: _d, ...rest }) => rest) };
  }
  if (docBytes(out) > CAP.accountDoc) return undefined;
  if (!out.usage) return out;
  const usage = fitUsage(out.usage, now);
  if (usage) return { ...out, usage };
  const { usage: _gone, ...rest } = out;
  return rest as T;
}

export const setAccounts = mutation({
  args: { key: v.string(), runnerId: v.string(), accounts: v.array(accountDoc) },
  returns: v.null(),
  handler: async (ctx, { key, runnerId, accounts }) => {
    const caller = await runnerAuth(ctx, key, 'setAccounts');
    accounts = clean(accounts);
    await actAs(ctx, caller, runnerId);
    // A runner key's: fitted (fitAccount), ones too big left out, and at most CAP.accounts.
    const now = Date.now();
    const fitting = caller.owner ? accounts : accounts.flatMap((a) => fitAccount(a, now) ?? []).slice(0, CAP.accounts);
    await fillReadings(ctx);
    await replaceRows(ctx, 'accounts', runnerId, fitting);
    for await (const r of ctx.db.query('usageReadings').withIndex('by_runner_account', (q) => q.eq('runnerId', runnerId))) await ctx.db.delete('usageReadings', r._id);
    for (const a of fitting) await putReading(ctx, runnerId, a);
    return null;
  },
});

// usageReadings (schema.ts): each accounts row's reading alone, for
// sharedUsage. A deployment from before it gets them copied from accounts by
// the first setAccounts or upsertAccounts, which marks it done.
const READINGS_FILLED = 'usage-readings-filled';
// Every login of every runner, many times over.
const READINGS_MAX = 1000;
async function readingsFilled(ctx: QueryCtx | MutationCtx): Promise<boolean> {
  return (await ctx.db.query('backendMarks').withIndex('by_name', (q) => q.eq('name', READINGS_FILLED)).first())?.at !== undefined;
}
async function fillReadings(ctx: MutationCtx): Promise<void> {
  if (await readingsFilled(ctx)) return;
  for await (const a of ctx.db.query('accounts')) await putReading(ctx, a.runnerId, a);
  await ctx.db.insert('backendMarks', { name: READINGS_FILLED, at: Date.now() });
}
// An account's reading as its row now has it: written, left as it is, or
// taken out when the row has no email or reading (or is gone).
async function putReading(ctx: MutationCtx, runnerId: string, a: { id: string; provider: string; email?: string; usage?: UsageDoc }): Promise<void> {
  const existing = await ctx.db.query('usageReadings').withIndex('by_runner_account', (q) => q.eq('runnerId', runnerId).eq('accountId', a.id)).first();
  if (!a.email || !a.usage) {
    if (existing) await ctx.db.delete('usageReadings', existing._id);
    return;
  }
  const row = { runnerId, accountId: a.id, provider: a.provider, email: a.email, usage: a.usage };
  if (!existing) await ctx.db.insert('usageReadings', row);
  else if (existing.provider !== row.provider || existing.email !== row.email || JSON.stringify(existing.usage) !== JSON.stringify(row.usage)) await ctx.db.replace('usageReadings', existing._id, row);
}

// API 37: only the accounts that changed, and the ones gone. Usage moves one
// login at a time, and setAccounts read and rewrote every login's row for it
// (about 20 KB for Mike's ten). The first send after a start with nothing
// remembered is still setAccounts, the whole list.
export const upsertAccounts = mutation({
  args: { key: v.string(), runnerId: v.string(), accounts: v.array(accountDoc), removed: v.array(v.string()) },
  returns: v.null(),
  handler: async (ctx, { key, runnerId, accounts, removed }) => {
    const caller = await runnerAuth(ctx, key, 'upsertAccounts');
    accounts = clean(accounts);
    await actAs(ctx, caller, runnerId);
    const one = (id: string) => ctx.db.query('accounts').withIndex('by_runner_id', (q) => q.eq('runnerId', runnerId).eq('id', id)).unique();
    // A runner key's, as setAccounts: fitted, ones too big left out, at most CAP.accounts.
    // Only a new login needs a free slot. Usage updates can leave the other
    // logins and their model lists unread.
    let slotsLeft: number | undefined;
    const now = Date.now();
    await fillReadings(ctx);
    for (const given of accounts) {
      const a = caller.owner ? given : fitAccount(given, now);
      if (!a) continue;
      const existing = await one(a.id);
      if (existing) await ctx.db.replace(existing._id, { ...a, runnerId });
      else {
        if (!caller.owner) {
          if (slotsLeft === undefined) {
            const current = await ctx.db.query('accounts').withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId)).take(CAP.accounts + 1);
            slotsLeft = Math.max(0, CAP.accounts - current.length);
          }
          if (!slotsLeft) continue;
          slotsLeft--;
        }
        await ctx.db.insert('accounts', { ...a, runnerId });
      }
      await putReading(ctx, runnerId, a);
    }
    for (const id of removed) {
      const existing = await one(id);
      if (existing) await ctx.db.delete(existing._id);
      await putReading(ctx, runnerId, { id, provider: '' });
    }
    return null;
  },
});

// What lists call a runner: its heartbeat's name (kept unique for runner
// keys, uniqueName), or its id before it has one.
export async function runnerName(ctx: QueryCtx | MutationCtx, runnerId: string): Promise<string> {
  const name = (await ctx.db.query('runners').withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId)).unique())?.name;
  return (name && normalName(name)) || runnerId;
}

// ------------------------------------------------------------ commands
// What the phone asked for (phone.ts). The owning runner subscribes to
// pendingCommands, takes each one (once: takeCommand says no the second
// time), applies it through the same code the Mac app uses, and finishes
// it with the outcome.
//
// A command's lifecycle is its state machine, `command` (commandMachine.ts,
// drawn on the website's Machines page): pending, taken, then done or failed,
// with a lease that lapses a taken one nobody finishes. Each function here
// checks who's asking, then sends the machine an event; whatever the machine
// refuses changes nothing. `state`, the four strings clients read
// (phone:command, phone:waiting, relay:commandState), is written by the
// machine with each move.
export const COMMAND_KEEP_MS = KEEP_MS;
export const TAKEN_LEASE_MS = LEASE_MS;
const ATTEMPT = /^[A-Za-z0-9_-]{8,64}$/;

// A pending command its runner won't run, failed with a note for the phone.
// Its words go, and its photos and videos once nothing else names them, as
// a finished one's. False if the machine refused (it isn't pending now).
export async function failUntaken(ctx: MutationCtx, c: Doc<'commands'>, type: 'THREAD_ELSEWHERE' | 'SENDER_GONE', note: string): Promise<boolean> {
  if ((await command.send(ctx, c._id, { type })).status !== 'done') return false;
  await cleanUntaken(ctx, c, note);
  return true;
}

export async function cleanUntaken(ctx: MutationCtx, c: Doc<'commands'>, note: string): Promise<void> {
  await ctx.db.patch('commands', c._id, { args: finishedArgs(c.args), note });
  await endCommandFiles(ctx, c._id);
  for (const storageId of new Set(commandStorageIds(c.args))) await deleteIfUnused(ctx, storageId);
}

export async function canWake(ctx: QueryCtx, grant: CloudPlace): Promise<boolean> {
  if (grant.expiresAt <= Date.now()) return false;
  const id = ctx.db.normalizeId('runnerKeys', grant.keyId);
  const key = id ? await ctx.db.get('runnerKeys', id) : null;
  return key?.runnerId === grant.runnerId && key.revokedAt === undefined;
}

export const pendingCommands = query({
  args: { key: v.string(), runnerId: v.string() },
  returns: v.array(v.object({ commandId: v.id('commands'), kind: v.string(), threadId: v.optional(v.string()), args: v.any(), createdAt: v.number() })),
  handler: async (ctx, { key, runnerId }) => {
    const caller = await runnerAuth(ctx, key, 'pendingCommands');
    await actAs(ctx, caller, runnerId);
    const out = [];
    // "any" (a phone's new thread with no owner's runner online) waits for
    // the owner key: its text is whatever Mike said (runnerAccess.ts mayTake).
    for (const target of caller.owner ? [runnerId, 'any'] : [runnerId]) {
      for await (const c of ctx.db.query('commands').withIndex('by_runner_state', (q) => q.eq('runnerId', target).eq('state', 'pending'))) {
        // A box hears of its own thread's only (runnerAccess.ts mayTake).
        if (caller.box && !mayTake(caller, c)) continue;
        // One whose phone was signed out is never handed out: takeCommand
        // fails it if asked, and the revoke's sweep does (dropSenderCommands).
        if (await senderGone(ctx, c)) continue;
        out.push({ commandId: c._id, kind: c.kind, ...(c.threadId ? { threadId: c.threadId } : {}), args: c.args, createdAt: c.createdAt });
      }
    }
    return out.sort((a, b) => a.createdAt - b.createdAt);
  },
});

// Taking a command is its runner's: mayTake, and for the owner key not one
// for a runner with a live key of its own (lib.ts ownerFenced), which
// pendingCommands (actAs) never lists to it. "any" stays the owner's.
async function mayConsume(ctx: QueryCtx | MutationCtx, caller: Caller, c: { runnerId: string; threadId?: string }): Promise<boolean> {
  return mayTake(caller, c) && !(await ownerFenced(ctx, caller, c.runnerId));
}

export const takeCommand = mutation({
  // attempt (API 85): the runner's id for this take, the same each time it
  // asks again after an error. Without one (an older runner) a second ask
  // gets false, as before.
  // videos (API 114): set by runners that download and stitch `args.videos`.
  // An older runner without it is answered false on a video command so it
  // leaves the command pending instead of sending only the text and deleting
  // the video chunks on finish.
  args: { key: v.string(), commandId: v.id('commands'), attempt: v.optional(v.string()), videos: v.optional(v.boolean()) },
  returns: v.boolean(),
  handler: async (ctx, { key, commandId, attempt, videos }) => {
    const caller = await runnerAuth(ctx, key, 'takeCommand');
    if (attempt !== undefined && !ATTEMPT.test(attempt)) throw new ConvexError({ kind: 'badArgs', message: 'attempt must be 8 to 64 letters, digits, - or _' });
    const c = await ctx.db.get(commandId);
    if (!c) return false;
    const cantStitch = Array.isArray(c.args?.videos) && c.args.videos.length > 0 && videos !== true;
    // This same take, asked again: it committed, but its answer never reached
    // the runner (a dropped connection), which would otherwise drop the
    // command and leave it taken with nobody running it. The machine's
    // sameAttempt guard says yes, and nothing changes.
    if (c.state === 'taken' && attempt !== undefined) {
      if (cantStitch) return false;
      if (!(await mayConsume(ctx, caller, c))) throw forbidden("take that command: it isn't for its runner");
      return (await command.send(ctx, commandId, { type: 'TAKE', attempt })).status === 'done';
    }
    if (c.state !== 'pending') return false;
    if (!(await mayConsume(ctx, caller, c))) throw forbidden("take that command: it isn't for its runner");
    // In the same transaction as the take, so a revoke either comes first
    // and this fails it, or comes after a take that already had it.
    const gone = await senderGone(ctx, c);
    if (gone) {
      await failUntaken(ctx, c, 'SENDER_GONE', gone);
      return false;
    }
    // After that check, so an older runner asking still settles a dead sender's video.
    if (cantStitch) return false;
    // A thread's command is for the runner that has the thread now: one
    // queued before the thread moved to another runner (or went) isn't
    // applied by the runner that had it, which may keep a copy.
    if (c.threadId !== undefined && c.runnerId !== 'any') {
      const t = await ctx.db.query('threads').withIndex('by_threadId', (q) => q.eq('threadId', c.threadId!)).unique();
      // A thread's box takes the create that makes its thread before the
      // thread has a row (boxes.ts beginThread names it): that's its row's start.
      const boxStart = !t && c.kind === 'create' && caller.box?.threadId === c.threadId;
      if (!boxStart && (!t || t.runnerId !== c.runnerId)) {
        await failUntaken(ctx, c, 'THREAD_ELSEWHERE', t ? 'That thread is on another runner now.' : 'That thread has gone.');
        return false;
      }
    }
    return (await command.send(ctx, commandId, { type: 'TAKE', ...(attempt !== undefined ? { attempt } : {}) })).status === 'done';
  },
});

// What a revoked phone or browser token left waiting, failed (tokens.ts
// afterRevoke schedules this): nothing it asked for runs now, and its words
// and photos go at once rather than in two weeks. A batch at a time, in
// bytes too, as lapseCommands: a waiting message can be hundreds of KB.
// takeCommand checks the token itself, so a take racing this sweep never
// runs one either.
// And in files: each one let go is a handful of indexed reads (deleteIfUnused),
// and a command can carry 30 (6 photos and 24 video chunks).
const SENDER_BATCH = 100;
const SENDER_BYTES = 4 * 1024 * 1024;
const SENDER_FILES = 150;
export const dropSenderCommands = internalMutation({
  args: { tokenId: v.string() },
  returns: v.null(),
  handler: async (ctx, { tokenId }) => {
    let left = SENDER_BATCH;
    let read = 0;
    let files = 0;
    let more = false;
    for await (const c of ctx.db.query('commands').withIndex('by_issuer_state', (q) => q.eq('issuerTokenId', tokenId).eq('state', 'pending'))) {
      const its = new Set(commandStorageIds(c.args)).size;
      // Always at least one, so a single big row can't stop it for good.
      if (left <= 0 || (read > 0 && (read + docBytes(c) > SENDER_BYTES || files + its > SENDER_FILES))) {
        more = true;
        break;
      }
      read += docBytes(c);
      files += its;
      left--;
      // Only ever a token that's no good now: a live one's are its to run.
      const gone = await senderGone(ctx, c);
      if (!gone) return null;
      await failUntaken(ctx, c, 'SENDER_GONE', gone);
    }
    if (more) await ctx.scheduler.runAfter(0, internal.sync.dropSenderCommands, { tokenId });
    return null;
  },
});

// The same for tokens whose sign-in ran out in the last day, hourly: their
// commands are never handed out or taken (senderGone) but would otherwise
// wait, words and photos and all, for their two weeks. A day's window so a
// missed run or two still gets them, a page of tokens at a time so however
// many ran out together all get swept; a second sweep of one finds nothing.
// Their hosted pages' tickets and owner tokens go too (artifacts.ts
// dropSignInViews, Daybreak 247).
const EXPIRED_SENDER_WINDOW_MS = 24 * 60 * 60_000;
const EXPIRED_SENDER_TOKENS = 100;
export const dropExpiredSenders = internalMutation({
  args: { from: v.optional(v.number()), until: v.optional(v.number()), cursor: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, args) => {
    const until = args.until ?? Date.now();
    const from = args.from ?? until - EXPIRED_SENDER_WINDOW_MS;
    const page = await ctx.db
      .query('tokens')
      .withIndex('by_expiresAt', (q) => q.gte('expiresAt', from).lt('expiresAt', until))
      .paginate({ numItems: EXPIRED_SENDER_TOKENS, cursor: args.cursor ?? null, maximumBytesRead: 4 * 1024 * 1024 });
    for (const t of page.page) {
      await ctx.scheduler.runAfter(0, internal.sync.dropSenderCommands, { tokenId: t._id });
      await ctx.scheduler.runAfter(0, internal.artifacts.dropSignInViews, { tokenId: t._id });
    }
    if (!page.isDone) await ctx.scheduler.runAfter(0, internal.sync.dropExpiredSenders, { from, until, cursor: page.continueCursor });
    if (args.cursor === undefined && until < LEGACY_SWEEP_UNTIL) await ctx.scheduler.runAfter(0, internal.sync.dropLegacyCommands, {});
    return null;
  },
});

// A phone's commands from before issuerTokenId: their runner never takes
// them (senderGone fails them closed), and this lets them go sooner than
// their two weeks, by the same hourly cron. Only rows from before Mike's
// backend kept the token (deployed by 03:00 UTC on 7 Dec 2026), read
// through by_state_created: past their two weeks there are none, and the
// cron stops asking. A copy deployed later still fails its own closed at
// take time; they just wait out their two weeks. A page at a time, small,
// as each may carry 30 files to let go.
const LEGACY_BEFORE = Date.UTC(2026, 11, 7, 3);
const LEGACY_SWEEP_UNTIL = LEGACY_BEFORE + KEEP_MS + 24 * 60 * 60_000;
const LEGACY_PAGE = 5;
export const dropLegacyCommands = internalMutation({
  args: { cursor: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { cursor }) => {
    const page = await ctx.db
      .query('commands')
      .withIndex('by_state_created', (q) => q.eq('state', 'pending').lt('createdAt', LEGACY_BEFORE))
      .paginate({ numItems: LEGACY_PAGE, cursor: cursor ?? null });
    for (const c of page.page) {
      if (c.issuerTokenId !== undefined) continue;
      const gone = await senderGone(ctx, c);
      if (gone) await failUntaken(ctx, c, 'SENDER_GONE', gone);
    }
    if (!page.isDone) await ctx.scheduler.runAfter(0, internal.sync.dropLegacyCommands, { cursor: page.continueCursor });
    return null;
  },
});

// A call's answer is a folder list at most; a day of them stays small.
const RESULT_MAX_BYTES = 256 * 1024;
const NOTE_MAX = 4_000;

export const finishCommand = mutation({
  // result (API 44): a `call`'s answer as JSON text, kept only for one
  // (relay.ts), at most RESULT_MAX_BYTES. Text, so its size is what's stored.
  // held: a box finishing its `save` while the save holds it, which makes no
  // work (lib.ts runnerAuth housekeeping); only for a `save` command.
  args: { key: v.string(), commandId: v.id('commands'), ok: v.boolean(), note: v.optional(v.string()), resultThreadId: v.optional(v.string()), result: v.optional(v.string()), held: v.optional(v.boolean()) },
  returns: v.null(),
  handler: async (ctx, { key, commandId, ok, note, resultThreadId, result, held }) => {
    // Read before the gate, which marks a box's call as work: a finish that
    // changes nothing (its command already ended, or never taken: a repeat,
    // a retry racing the first) makes none, nor does a held box's save's.
    const c = await ctx.db.get(commandId);
    const ends = c !== null && (c.commandState.kind === 'taken' || c.commandState.kind === 'lapsed');
    const caller = await runnerAuth(ctx, key, 'finishCommand', { housekeeping: !ends || (held === true && c?.kind === 'save') });
    if (!c) return null;
    if (!mayFinish(caller, c) || (await ownerFenced(ctx, caller, c.runnerId))) throw forbidden("finish that command: it isn't for its runner");
    // Only a taken command finishes, or one whose lease ran out, which its
    // runner's answer still settles: the machine refuses the rest. One
    // already done or failed (finished before, cancelled, expired) stays as
    // it ended, and null is all a runner ever got back.
    if (c.commandState.kind !== 'taken' && c.commandState.kind !== 'lapsed') return null;
    // A call's answer, a slashCommands list (API 62), a design review (API 86)
    // a saved view read in words (API 159), PRs' states (API 175) or the
    // librarian's answer about a task (API 177).
    // And (API 77; effort from API 112) a login, model or effort change's:
    // what that runner applied, which may not be what was asked for.
    const settings = c.kind === 'update' && (c.args?.accountId !== undefined || c.args?.model !== undefined || c.args?.effort !== undefined);
    let kept = ok && (c.kind === 'call' || c.kind === 'slashCommands' || c.kind === 'designReviews' || c.kind === 'parseView' || c.kind === 'prStates' || c.kind === 'askTask' || settings) && result !== undefined && utf8Bytes(result) <= RESULT_MAX_BYTES ? cleanResult(result) : undefined;
    if (kept !== undefined && c.kind === 'designReviews') {
      try { if (!boundedReviewResult(JSON.parse(kept))) kept = undefined; }
      catch { kept = undefined; }
    }
    // A thread's description for the Move sheet carries its repo's address:
    // stored without whatever an older runner's scrubber left in its
    // userinfo (an ssh user that's a token), as moves:moveInfo stores it
    // (Daybreak 143, security review 17 Nov 2026).
    if (kept !== undefined && c.kind === 'call' && c.args?.method === 'moves.describe') kept = withoutOriginCredentials(kept);
    // The thread a create made is the command's runner's (it writes the row
    // before finishing): never another runner's id, which the main Mac would
    // then open as this runner's new thread.
    let made: string | undefined;
    // A press (API 59) names the thread its button started or messaged, also the runner's own.
    if (resultThreadId && (c.kind === 'create' || c.kind === 'press')) {
      const t = await ctx.db.query('threads').withIndex('by_threadId', (q) => q.eq('threadId', resultThreadId)).unique();
      // An "any" one the owner key made names a thread of a runner on the main key, never one with its own (lib.ts ownerFenced).
      if (t && ownThreadOnly(caller, t.threadId) && (c.runnerId === 'any' ? (caller.owner && !(await ownerFenced(ctx, caller, t.runnerId))) || t.runnerId === (caller as { runnerId?: string }).runnerId : t.runnerId === c.runnerId)) made = resultThreadId;
    }
    // A note is a line for the phone: cut, so a finished command stays small (pruneOld reads them).
    const said = note ? clean(cutBytes(note, caller.owner ? NOTE_MAX : CAP.note)) : undefined;
    // A lapsed command's own note ("never said how it went") goes with the lapse.
    if ((await command.send(ctx, commandId, { type: 'FINISH', ok })).status !== 'done') return null;
    await ctx.db.patch(commandId, { note: said, ...(made ? { resultThreadId: made } : {}), ...(kept !== undefined ? { result: kept } : {}) });
    // Its words, and a secret's sealed answer (docs/protocol/threads.md, "Secrets"), have
    // done their job: see finishedArgs.
    await ctx.db.patch(commandId, { args: finishedArgs(c.args) });
    // The runner has its copy of the phone's photos by now, and images are
    // meant to live on the Mac. A failed send keeps its photos on the phone,
    // which uploads them again.
    // Only once nothing else names it: the same photo can be in another
    // runner's command, or in a picture row (deleteIfUnused).
    await endCommandFiles(ctx, commandId);
    for (const storageId of new Set(commandStorageIds(c.args))) await deleteIfUnused(ctx, storageId);
    return null;
  },
});

// A taken command whose runner hasn't finished it in TAKEN_LEASE_MS: its
// runner stopped partway (a crash, a restart mid-apply) or has been away
// longer than it keeps trying to say how it went (FINISH_TRIES heartbeats).
// The machine's lease timer lapses it: shown as failed, never handed out
// again (it may have run), and a late finish still records the real outcome.
// This cron does the same for rows taken before the machine had timers.
// A batch at a time, in bytes too: a taken command still carries its words
// (a message can be hundreds of KB), and a mutation may read 16 MiB.
const LAPSE_BATCH = 100;
const LAPSE_BYTES = 4 * 1024 * 1024;
export const LAPSED_NOTE = 'Its runner never said how it went.';
export const lapseCommands = machines.internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const now = Date.now();
    let left = LAPSE_BATCH;
    let read = 0;
    let more = false;
    for await (const c of ctx.db.query('commands').withIndex('by_state_taken', (q) => q.eq('state', 'taken').lt('takenAt', now - TAKEN_LEASE_MS))) {
      // Always at least one, so a single huge row can't stop it for good.
      if (left <= 0 || (read > 0 && read + docBytes(c) > LAPSE_BYTES)) {
        more = true;
        break;
      }
      read += docBytes(c);
      left--;
      await command.send(ctx, c._id, { type: 'LAPSE' });
    }
    if (more) await ctx.scheduler.runAfter(0, internal.sync.lapseCommands, {});
    return null;
  },
});

// What goes with a command that ended by itself (the machine's expire and
// lapse effects schedule this): its words, as a finished one's, and its
// photos, which nothing will fetch now, with a note for the phone. A lapsed
// one keeps what its runner's late finish is checked by (lapsedArgs), and
// one already settled by that finish is left alone.
export const commandEnded = internalMutation({
  args: { commandId: v.id('commands'), why: v.union(v.literal('expired'), v.literal('lapsed')) },
  returns: v.null(),
  handler: async (ctx, { commandId, why }) => {
    const c = await ctx.db.get(commandId);
    if (!c) return null;
    if (why === 'lapsed' && c.commandState.kind !== 'lapsed') return null;
    const note = why === 'lapsed' ? LAPSED_NOTE : c.takenAt !== undefined ? 'Its runner never finished it.' : 'No runner took it in time.';
    await ctx.db.patch(commandId, { args: why === 'lapsed' ? lapsedArgs(c.args) : finishedArgs(c.args), note });
    await endCommandFiles(ctx, commandId);
    for (const storageId of new Set(commandStorageIds(c.args))) await deleteIfUnused(ctx, storageId);
    return null;
  },
});

// ------------------------------------------------------------ tool output
// Full sync (docs/archive/full-convex.md step 4; sync.full in the runner's runner.json).
// A runner with it off never calls these. See schema.ts eventBodies.
export const BODY_KEEP_MS = 30 * 24 * 60 * 60_000;
// Rows pruneBodies deletes a run. Deleting reads the whole row, so this and the
// cron's 15 minutes are what deleting costs: 9,600 rows a day at most, more than
// the most that comes up, and it goes round again sooner only if it falls behind.
// In bytes too: a mutation may read 16 MiB, and a row can be hundreds of KB.
const BODY_PRUNE_BATCH = 100;
const BODY_PRUNE_BYTES = 4 * 1024 * 1024;
const BODY_SCRUB_ROWS = 25;

const bodyDoc = v.object({
  threadId: v.string(),
  seq: v.number(),
  withheld: v.optional(v.boolean()),
  reason: v.optional(v.string()),
  text: v.optional(v.string()),
  ok: v.optional(v.boolean()),
  truncated: v.optional(v.boolean()),
  input: v.optional(v.string()),
  diffs: v.optional(v.string()),
  reasoning: v.optional(v.string()),
  images: v.optional(v.number()),
  cut: v.optional(v.boolean()),
  // A stand-in for a read of a job its runner lost track of (API 162; never stored).
  unknownJob: v.optional(v.boolean()),
});

// The second pass on a body. input and diffs are JSON text, and a match can leave
// JSON text unparseable, so what they say is scrubbed and they're written again.
// One that doesn't parse isn't kept: nothing could read it.
function cleanBody<T extends { text?: string; input?: string; diffs?: string; reasoning?: string; reason?: string; images?: number }>(b: T): T {
  const out = { ...b };
  // A count, for a page to draw that many buttons from.
  if (out.images !== undefined && !(Number.isInteger(out.images) && out.images >= 0 && out.images <= 100)) delete out.images;
  for (const k of ['text', 'reasoning', 'reason'] as const) if (out[k] !== undefined) out[k] = clean(out[k]);
  for (const k of ['input', 'diffs'] as const) {
    if (out[k] === undefined) continue;
    const kept = cleanResult(out[k]!);
    if (kept === undefined) delete out[k];
    else out[k] = kept;
  }
  return out;
}

const sameBody = (a: Record<string, unknown>, b: Record<string, unknown>) =>
  (['withheld', 'reason', 'text', 'ok', 'truncated', 'input', 'diffs', 'reasoning', 'images', 'cut'] as const).every((k) => a[k] === b[k]);

export async function countBodyBytes(ctx: MutationCtx, runnerId: string, delta: number): Promise<void> {
  const usage = await ctx.db.query('runnerStorage').withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId)).unique();
  if (usage) await ctx.db.patch(usage._id, { bodyBytes: Math.max(0, (usage.bodyBytes ?? 0) + delta) });
  else if (delta > 0) await ctx.db.insert('runnerStorage', { runnerId, bytes: 0, bodyBytes: delta });
}

function strippedBody(row: Doc<'eventBodies'>) {
  const { _id, _creationTime, ...rest } = row;
  return rest;
}

// Room in a runner's CAP.bodyBytes for a row of `size` bytes, in place of
// `existing` (the row it replaces) if any: past it, its oldest go first, at
// most CAP.bodyEvictPerWrite a call (`budget` counts them), never the row
// being replaced. True, and the bytes counted, when there's room; false
// when there isn't (some may have gone to make room even so).
// `onlyThread`: a box's, which evicts its own thread's rows only; another's
// being the oldest means no room. A move's rows going to a runner come
// through here as that runner's own writes do (moves.ts rehomeRows).
// `age`: as roomForMessage's, by a tool output's `at`.
export async function roomForBody(ctx: MutationCtx, runnerId: string, size: number, existing: Doc<'eventBodies'> | null, budget: { evicted: number; owners: Map<string, string | null> }, onlyThread?: string, age?: RowAge): Promise<boolean> {
  const usage = await ctx.db.query('runnerStorage').withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId)).unique();
  const had = existing ? docBytes(strippedBody(existing)) : 0;
  let used = Math.max(0, (usage?.bodyBytes ?? 0) - had);
  while (used + size > CAP.bodyBytes && budget.evicted < CAP.bodyEvictPerWrite) {
    const oldest = await ctx.db.query('eventBodies').withIndex('by_runner_at', (q) => q.eq('runnerId', runnerId)).first();
    // A box evicts its own thread's only: another's waits rather than go.
    if (!oldest || oldest._id === existing?._id || (onlyThread !== undefined && oldest.threadId !== onlyThread)) break;
    // In a thread that's since gone to another runner: that one's (handedOn),
    // and while that one has no room for it, there's none here either.
    const handed = await handedOn(ctx, 'eventBodies', oldest, runnerId, budget.owners);
    if (handed === 'held') break;
    // As roomForMessage: one of its own threads' newer than the row being made room for stays.
    if (handed === 'mine' && age && budget.owners.get(oldest.threadId) === runnerId && oldest.at > age.before) {
      age.oldest = true;
      break;
    }
    if (handed === 'mine') await ctx.db.delete(oldest._id);
    used = Math.max(0, used - docBytes(strippedBody(oldest)));
    budget.evicted++;
  }
  if (used + size > CAP.bodyBytes) {
    if (usage) await ctx.db.patch(usage._id, { bodyBytes: used + had });
    return false;
  }
  if (usage) await ctx.db.patch(usage._id, { bodyBytes: used + size });
  else await ctx.db.insert('runnerStorage', { runnerId, bytes: 0, bodyBytes: used + size });
  return true;
}

// skipped: a runner key's that wouldn't fit even after making room, or that's too
// big. The runner doesn't send them again: the tool shows as kept on that runner.
export const appendBodies = mutation({
  args: { key: v.string(), bodies: v.array(bodyDoc) },
  returns: v.object({ skipped: v.array(v.string()), closed: v.optional(v.array(v.string())) }),
  handler: async (ctx, { key, bodies }) => {
    const caller = await runnerAuth(ctx, key, 'appendBodies');
    const skipped: string[] = [];
    const closed = new Set<string>();
    const checked = new Map<string, 'yes' | 'none'>();
    const budget = { evicted: 0, owners: new Map<string, string | null>() };
    const now = Date.now();
    for (const given of bodies) {
      if (!checked.has(given.threadId)) checked.set(given.threadId, await ownThread(ctx, caller, given.threadId));
      if (checked.get(given.threadId) === 'none') continue;
      if (caller.owner && (await closedId(ctx, given.threadId))) {
        skipped.push(`${given.threadId}:${given.seq}`);
        closed.add(given.threadId);
        continue;
      }
      if (!isSeq(given.seq)) continue;
      const { unknownJob, ...body } = given;
      const b = cleanBody(body);
      let existing = await ctx.db
        .query('eventBodies')
        .withIndex('by_thread_seq', (q) => q.eq('threadId', b.threadId).eq('seq', b.seq))
        .first();
      // A full body with its answer stays over a stand-in its runner marks
      // `unknownJob` (API 162): a read of a job whose start that runner never
      // saw, as after a restart that reads again only from its head, so it
      // knows less than when the body went up. Every other stand-in replaces
      // it (a secret file's diff after an early send, a start a newer runner
      // judges unsafe, the static job-output rule), and a marked one replaces
      // an early body sent before the answer came.
      if (existing && !existing.withheld && existing.ok !== undefined && b.withheld && unknownJob === true) continue;
      // The thread is this runner key's (ownThread): a row of it under
      // another runner's id is this one's again, if it has room for it.
      if (existing && !caller.owner && existing.runnerId !== caller.runnerId) {
        // Its own words in place of one that differs, sized as they'll be
        // stored, in one step (as appendMessages does; Codex's round three).
        const replacement = sameBody(existing, b) ? undefined : { ...b, at: existing.at };
        if (replacement && docBytes({ ...replacement, runnerId: caller.runnerId }) > CAP.bodyDoc) {
          skipped.push(`${b.threadId}:${b.seq}`);
          continue;
        }
        const age: RowAge = { before: existing.at };
        const taken = await takenBack(ctx, 'eventBodies', existing, caller.runnerId, (size) => roomForBody(ctx, caller.runnerId, size, null, budget, caller.box?.threadId, age), replacement);
        // The old row goes as its allowance's oldest would; what was sent
        // goes in as a new row (a row planted early at its seq mustn't cost it).
        if (!taken && age.oldest) {
          await letGo(ctx, 'eventBodies', existing);
          existing = null;
        } else if (!taken) {
          skipped.push(`${b.threadId}:${b.seq}`);
          continue;
        } else if (replacement) continue;
        else existing = taken;
      }

      // Sent again after a restart or a lost reply: nothing to write.
      if (existing && sameBody(existing, b)) continue;
      if (caller.owner) {
        if (existing) await ctx.db.replace(existing._id, { ...b, at: existing.at });
        else await ctx.db.insert('eventBodies', { ...b, at: now });
        continue;
      }
      if (existing && existing.runnerId !== caller.runnerId) continue;
      const row = { ...b, runnerId: caller.runnerId, at: existing?.at ?? now };
      const size = docBytes(row);
      if (size > CAP.bodyDoc || !(await roomForBody(ctx, caller.runnerId, size, existing, budget, caller.box?.threadId))) {
        skipped.push(`${b.threadId}:${b.seq}`);
        continue;
      }
      if (existing) await ctx.db.replace(existing._id, row);
      else await ctx.db.insert('eventBodies', row);
    }
    return { skipped, ...(closed.size ? { closed: [...closed] } : {}) };
  },
});

// What opening a tool gets. Null: nothing came up for it (full sync off then, or a
// row from before), and the reader says it's kept on the runner.
export const eventBodyAnswer = v.union(
  v.null(),
  v.object({ state: v.literal('withheld'), reason: v.optional(v.string()) }),
  v.object({ state: v.literal('expired') }),
  v.object({
    state: v.literal('text'),
    text: v.string(),
    ok: v.optional(v.boolean()),
    truncated: v.optional(v.boolean()),
    input: v.optional(v.string()),
    diffs: v.optional(v.string()),
    reasoning: v.optional(v.string()),
    images: v.optional(v.number()),
    cut: v.optional(v.boolean()),
  }),
);

export async function readEventBody(ctx: QueryCtx, threadId: string, seq: number) {
  const row = await ctx.db.query('eventBodies').withIndex('by_thread_seq', (q) => q.eq('threadId', threadId).eq('seq', seq)).first();
  if (row) {
    if (row.withheld) return { state: 'withheld' as const, ...(row.reason ? { reason: row.reason } : {}) };
    const { text, ok, truncated, input, diffs, reasoning, images, cut } = row;
    return {
      state: 'text' as const,
      text: text ?? '',
      ...(ok !== undefined ? { ok } : {}),
      ...(truncated ? { truncated } : {}),
      ...(input !== undefined ? { input } : {}),
      ...(diffs !== undefined ? { diffs } : {}),
      ...(reasoning !== undefined ? { reasoning } : {}),
      ...(images ? { images } : {}),
      ...(cut ? { cut } : {}),
    };
  }
  // Gone, or never here? Its row says how old it is: one row, and a small one.
  const m = await ctx.db.query('messages').withIndex('by_thread_seq', (q) => q.eq('threadId', threadId).eq('seq', seq)).first();
  if (m && Date.parse(m.at) < Date.now() - BODY_KEEP_MS) return { state: 'expired' as const };
  return null;
}

// The Mac's relay opening a tool on another runner's thread (runner/src/relay.ts).
export const remoteBody = query({
  args: { key: v.string(), threadId: v.string(), seq: v.number() },
  returns: eventBodyAnswer,
  handler: async (ctx, { key, threadId, seq }) => {
    await runnerAuth(ctx, key, 'remoteBody');
    return readEventBody(ctx, threadId, seq);
  },
});

// Deletes as many as fit one mutation, counting what it read whether or not it's
// deleted. True: there may be more, and something went this time.
async function deleteBodies(ctx: MutationCtx, rows: AsyncIterable<Doc<'eventBodies'>>, keep?: (row: Doc<'eventBodies'>) => boolean): Promise<boolean> {
  const freed = new Map<string, number>();
  let n = 0;
  let deleted = 0;
  let size = 0;
  let more = false;
  for await (const row of rows) {
    const bytes = docBytes(strippedBody(row));
    n++;
    size += bytes;
    if (!keep?.(row)) {
      await ctx.db.delete(row._id);
      deleted++;
      if (row.runnerId) freed.set(row.runnerId, (freed.get(row.runnerId) ?? 0) + bytes);
    }
    if (n >= BODY_PRUNE_BATCH || size >= BODY_PRUNE_BYTES) {
      more = deleted > 0;
      break;
    }
  }
  for (const [runnerId, bytes] of freed) await countBodyBytes(ctx, runnerId, -bytes);
  return more;
}

// `before`: a thread's own rows as of when it went. Its id can come back, whose new
// rows aren't this one's to delete.
export const dropBodies = internalMutation({
  args: { threadId: v.string(), before: v.optional(v.number()) },
  returns: v.null(),
  handler: async (ctx, { threadId, before }) => {
    const until = before ?? Date.now();
    const rows = ctx.db.query('eventBodies').withIndex('by_thread_seq', (q) => q.eq('threadId', threadId));
    if (await deleteBodies(ctx, rows, (row) => row.at > until)) await ctx.scheduler.runAfter(0, internal.sync.dropBodies, { threadId, before: until });
    return null;
  },
});

export const pruneBodies = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    if (await deleteBodies(ctx, ctx.db.query('eventBodies').withIndex('by_at', (q) => q.lt('at', Date.now() - BODY_KEEP_MS)))) await ctx.scheduler.runAfter(60_000, internal.sync.pruneBodies, {});
    return null;
  },
});

// One tool picture a person tapped (a `picture` command), there for a day.
// From a runner key only in answer to that command, which it has taken and
// not finished (runner/src/sync.ts sendHeldPicture records it before it
// finishes the command), so how many there are is how many were asked for.
const PICTURE_COMMANDS_READ = 50;
export const addHeldPicture = mutation({
  args: {
    key: v.string(),
    threadId: v.string(),
    seq: v.number(),
    index: v.number(),
    storageId: v.id('_storage'),
    mediaType: v.string(),
    width: v.optional(v.number()),
    height: v.optional(v.number()),
  },
  returns: pictureAnswer,
  handler: async (ctx, { key, mediaType, ...sent }) => {
    const caller = await runnerAuth(ctx, key, 'addHeldPicture');
    checkPicture(caller, { ...sent, mediaType });
    const mine = await ownThread(ctx, caller, sent.threadId);
    if (caller.owner && mine === 'none') return (await freeStorage(ctx, caller, sent.storageId), null);
    await mustMayUseStorage(ctx, caller, sent.storageId);
    if (mine === 'none') return (await freeStorage(ctx, caller, sent.storageId), null);
    if (await closedId(ctx, sent.threadId)) return (await freeStorage(ctx, caller, sent.storageId), { later: true as const });
    if (!caller.owner) {
      const asked = await ctx.db.query('commands').withIndex('by_thread_state', (q) => q.eq('threadId', sent.threadId).eq('state', 'taken')).take(PICTURE_COMMANDS_READ);
      // Refused whole (nothing here is kept): its upload, never attached, goes after a day (pruneFiles).
      if (!asked.some((c) => c.kind === 'picture' && c.runnerId === caller.runnerId && c.args?.seq === sent.seq && c.args?.index === sent.index)) throw forbidden('hold a picture nobody asked for');
    }
    const same = await ctx.db
      .query('heldPictures')
      .withIndex('by_thread_seq', (q) => q.eq('threadId', sent.threadId).eq('seq', sent.seq).eq('index', sent.index))
      .first();
    if (same) await freeStorage(ctx, caller, sent.storageId);
    else {
      await mustBeUnnamed(ctx, caller, sent.storageId);
      await ctx.db.insert('heldPictures', { ...sent, mediaType: clean(mediaType), at: Date.now() });
    }
    return null;
  },
});

// Finished commands older than a day go, and paged marks older than a day
// come off (crons.ts). What deletes stored files is pruneFiles, on its own:
// a bad row there can't hold up the rest, nor this it.
export const pruneOld = machines.internalMutation({
  args: {},
  returns: v.null(),
  // Built with the machines' builder for command.purge; the rest of it writes
  // other tables, which that builder's db allows, through the usual types.
  handler: async (machineCtx) => {
    const ctx = machineCtx as unknown as MutationCtx;
    const cutoff = Date.now() - KEEP_FINISHED_MS;
    // At most PRUNE_BATCH rows a run, each kind in turn; with more left it
    // runs again straight away. One mutation that tried to clear a flood in
    // one go would go past Convex's limits, roll back, and do so every run.
    let left = PRUNE_BATCH;
    // By when they finished. A finished command is small (its words dropped, a
    // note cut, a call's answer at most RESULT_MAX_BYTES), and what's read is
    // counted too, so a run of big ones ends the batch rather than the mutation.
    let read = 0;
    for (const state of ['done', 'failed'] as const) {
      for await (const c of ctx.db.query('commands').withIndex('by_state_done', (q) => q.eq('state', state).lt('doneAt', cutoff))) {
        if (left <= 0 || read >= PRUNE_COMMAND_BYTES) {
          left = 0;
          break;
        }
        read += docBytes(c);
        // A finished command leaves through its machine (a lapsed one is
        // the one not final, as its runner's late answer could still come).
        await command.purge(machineCtx, c._id, { force: c.commandState.kind === 'lapsed' });
        // Any record of its photos or video chunks left from before endCommandFiles.
        if (commandStorageIds(c.args).length) await endCommandFiles(ctx, c._id);
        left--;
      }
    }
    // Rows an old phone paged in drop back out of its view after a day; the
    // rows themselves stay, since every message is kept now. Fewer at a
    // time: a message row can be up to a few hundred KB (the main key's
    // aren't capped), and what's read is what counts.
    for (const m of await ctx.db.query('messages').withIndex('by_pagedAt', (q) => q.gt('pagedAt', 0).lt('pagedAt', cutoff)).take(Math.max(0, Math.min(left, PRUNE_MESSAGES)))) {
      await ctx.db.patch(m._id, { pagedAt: undefined });
      left -= Math.ceil(PRUNE_BATCH / PRUNE_MESSAGES);
    }
    // What sync:schedulesSince told runners went, likewise.
    for (const t of await ctx.db.query('scheduleGone').withIndex('by_at', (q) => q.lt('at', cutoff)).take(Math.max(0, left))) {
      await ctx.db.delete(t._id);
      left--;
    }
    // What phone:threadsSince told clients went, once they've had a day to hear.
    for (const t of await ctx.db.query('threadGone').withIndex('by_at', (q) => q.lt('at', cutoff)).take(Math.max(0, left))) {
      await ctx.db.delete(t._id);
      left--;
    }
    // Thread tombstones after TOMBSTONE_DAYS: by then whatever was under the
    // id is long gone. A share link's stays, so a public link never comes back.
    for (const t of await ctx.db.query('threadTombstones').withIndex('by_slug_at', (q) => q.eq('slug', undefined).lt('at', Date.now() - TOMBSTONE_DAYS * 86_400_000)).take(Math.max(0, left))) {
      await ctx.db.delete(t._id);
      left--;
    }
    // Upload URLs a day old, and runner keys' uploads never attached to
    // anything in a day (iconUploadUrl): one still named somewhere (a row
    // the owner wrote) is marked attached instead.
    for (const t of await ctx.db.query('uploadTickets').withIndex('by_issued', (q) => q.lt('issuedAt', cutoff)).take(Math.max(0, left))) {
      await ctx.db.delete(t._id);
      left--;
    }
    for (const t of await ctx.db.query('artifactViews').withIndex('by_expiresAt', (q) => q.lt('expiresAt', Date.now())).take(Math.max(0, left))) {
      await ctx.db.delete(t._id);
      left--;
    }
    for (const t of await ctx.db.query('artifactDataTokens').withIndex('by_expiresAt', (q) => q.lt('expiresAt', Date.now())).take(Math.max(0, left))) {
      await ctx.db.delete('artifactDataTokens', t._id);
      left--;
    }
    const accessCutoff = Date.now() - ACCESS_REQUEST_LIMITS.keepResolvedMs;
    for (const kind of ['approved', 'ignored', 'expired'] as const) {
      for (const r of await ctx.db
        .query('artifactAccessRequests')
        .withIndex('by_state_requestedAt', (q) => q.eq('requestState.kind', kind).lt('requestedAt', accessCutoff))
        .take(Math.max(0, left))) {
        await artifactAccessRequest.purge(machineCtx, r._id);
        left--;
      }
    }
    // Thread index tombstones (API 29), once watchers have had a day to see them.
    for (const t of await ctx.db.query('threadIndex').withIndex('by_deleted_updated', (q) => q.eq('deleted', true).lt('updatedMs', cutoff)).take(Math.max(0, left))) {
      await ctx.db.delete(t._id);
      left--;
    }
    // Only when it did a full batch's work: there may be more.
    if (left <= 0) await ctx.scheduler.runAfter(0, internal.sync.pruneOld, {});
    return null;
  },
});

// Stored files' rows that run out (crons.ts), each kind a mutation's share at a
// time, counted by what it read rather than how many: tool pictures tapped
// over a day ago, runner keys' and phones' uploads never attached in a day,
// and commands no runner took or finished in COMMAND_KEEP_MS. Each
// deleteIfUnused reads a few rows of its own (storageInUse), charged as a
// share of the row it's for, so rows from before picture rows were capped
// (up to 1 MiB each) still go, a few a run, rather than stopping it for good.
// With more left it runs again straight away.
const FILE_PRUNE_ROWS = 200;
const FILE_PRUNE_BYTES = 6 * 1024 * 1024;
// What storageInUse reads for one file: a row from each picture table, a few
// KB each since the caps (and limitsMigration cut the ones from before).
const FILE_CHECK_BYTES = 64 * 1024;
export const pruneFiles = machines.internalMutation({
  args: {},
  returns: v.null(),
  // Built with the machines' builder for the command's EXPIRE, as pruneOld is.
  handler: async (machineCtx) => {
    const ctx = machineCtx as unknown as MutationCtx;
    // Not until rows from before the caps are cut down, or a check could read
    // far more than it's charged. Starts that if no heartbeat has (every Mac
    // asleep when this backend went up).
    if (!(await markSet(ctx, LIMITS_DONE))) {
      await startLimitsMigration(ctx);
      return null;
    }
    const now = Date.now();
    const cutoff = now - KEEP_FINISHED_MS;
    let rows = 0;
    let bytes = 0;
    const full = () => rows >= FILE_PRUNE_ROWS || bytes >= FILE_PRUNE_BYTES;
    const charge = (doc: unknown, checks: number) => {
      rows++;
      bytes += docBytes(doc) + checks * FILE_CHECK_BYTES;
    };
    for await (const img of ctx.db.query('heldPictures').withIndex('by_at', (q) => q.lt('at', cutoff))) {
      if (full()) break;
      charge(img, 1);
      await ctx.db.delete(img._id);
      await deleteIfUnused(ctx, img.storageId);
    }
    for await (const o of ctx.db.query('storageOwners').withIndex('by_unattached', (q) => q.eq('attachedAt', undefined).lt('at', cutoff))) {
      if (full()) break;
      charge(o, 1);
      if (await storageInUse(ctx, o.storageId)) await ctx.db.patch(o._id, { attachedAt: now });
      else await deleteIfUnused(ctx, o.storageId);
    }
    // The archive's uploads a day old, whichever key made them: one no row
    // names is deleted and its bytes given back (archiveFiles.ts).
    if (!full()) {
      const n = await pruneTextUploads(ctx, Math.max(1, FILE_PRUNE_ROWS - rows));
      rows += n;
      bytes += n * FILE_CHECK_BYTES;
    }
    // Index parts whose hour is up and still in no segment, should their own
    // scheduled call never have run (archiveFiles.ts expireIndexParts).
    if (!full()) {
      const n = await expireIndexParts(ctx, Math.max(1, FILE_PRUNE_ROWS - rows));
      rows += n;
      bytes += n * FILE_CHECK_BYTES;
    }
    // Retired index segments past their 30 s, should the purge each put
    // scheduled never have run (archiveFiles.ts purgeRetiredSegments): whole
    // segments only, as many as the rows left allow (each up to 9).
    let more = false;
    if (!full()) {
      const n = await purgeRetiredSegments(ctx, Math.min(PURGE_SEGMENTS, Math.max(1, Math.floor((FILE_PRUNE_ROWS - rows) / (PUT_MAX_PARTS + 1)))), now);
      rows += n.rows;
      bytes += n.rows * FILE_CHECK_BYTES;
      more = n.full;
    }
    // The phone's: a photo picked and never sent, or a ticket never used. One
    // still in a waiting command stays (deleteIfUnused) until that's over.
    for await (const u of ctx.db.query('phoneUploads').withIndex('by_issued', (q) => q.lt('issuedAt', cutoff))) {
      if (full()) break;
      charge(u, u.storageId ? 1 : 0);
      await ctx.db.delete(u._id);
      if (u.storageId) await deleteIfUnused(ctx, u.storageId);
    }
    // The main Mac's pictures for another runner (relay.ts): one that never
    // went out, or a ticket never used. One in a waiting command stays
    // (deleteIfUnused) until that's over.
    for await (const u of ctx.db.query('relayUploads').withIndex('by_issued', (q) => q.lt('issuedAt', cutoff))) {
      if (full()) break;
      charge(u, u.storageId ? 1 : 0);
      await ctx.db.delete(u._id);
      if (u.storageId) await deleteIfUnused(ctx, u.storageId);
    }
    // Waiting for weeks: its runner is gone, or never came back. Its timer
    // does this; the sweep is for rows from before the machine had timers.
    // Its words and photos go with it (commandEnded, scheduled by the machine).
    // A taken one has lapsed long before (lapseCommands).
    for await (const c of ctx.db.query('commands').withIndex('by_state_created', (q) => q.eq('state', 'pending').lt('createdAt', now - COMMAND_KEEP_MS))) {
      if (full()) break;
      charge(c, commandStorageIds(c.args).length);
      await command.send(machineCtx, c._id, { type: 'EXPIRE' });
    }
    // A full batch of retired segments may leave the budget short of full()
    // (segments of 1 to 3 parts): there may be more, so it goes again too.
    if (full() || more) await ctx.scheduler.runAfter(0, internal.sync.pruneFiles, {});
    return null;
  },
});

// Rows written before the backend's limits (7 Nov 2026), once, a page at a
// time: picture rows cut to their caps (a mediaType, path or src of up to a
// MiB each would make every later check read that much), registrations with
// no real APNs token deleted (they never reached a phone), and commandFiles
// rows for commands already on their way, so a delete elsewhere still sees
// them. pruneFiles waits for it. Started by the first heartbeat (any key).
const LIMITS_STARTED = 'limits-2026-11-07';
const LIMITS_DONE = 'limits-2026-11-07-done';
const MIGRATE_PAGE = 8;
const APNS_TOKEN = /^[0-9a-fA-F]{16,200}$/;
const FCM_TOKEN = /^[A-Za-z0-9_:-]{20,4096}$/;
const MAX_DEVICES_PER_TOKEN = 5;
async function markSet(ctx: QueryCtx | MutationCtx, name: string): Promise<boolean> {
  return (await ctx.db.query('backendMarks').withIndex('by_name', (q) => q.eq('name', name)).first()) !== null;
}
// LIMITS_STARTED's mark holds where the next run starts (`cursor`, as
// limitsAt writes it) and when a run last moved it (`at`). A run that throws
// schedules nothing, as Convex rolls it back, so a mark no run has moved for
// LIMITS_STALE_MS has the migration started again from there, by the next
// heartbeat or pruneFiles (every 6 hours): before that, one bad run left
// pruneFiles waiting and storageInUse on its slow path for good. A mark from
// before this (no `at`) is started again too, from the beginning: every
// step is safe to run twice.
const LIMITS_STALE_MS = 10 * 60_000;
const limitsAt = (step: number, cursor: string | null) => JSON.stringify({ step, cursor });
// Called by heartbeat and pruneFiles only while the completion mark is absent.
async function startLimitsMigration(ctx: MutationCtx): Promise<void> {
  const started = await ctx.db.query('backendMarks').withIndex('by_name', (q) => q.eq('name', LIMITS_STARTED)).first();
  if (started && (started.at ?? 0) > Date.now() - LIMITS_STALE_MS) return;
  // Anything but a position limitsAt wrote: from the beginning.
  let from: { step: number; cursor: string | null } = { step: 0, cursor: null };
  try {
    const at = started?.cursor ? (JSON.parse(started.cursor) as { step?: unknown; cursor?: unknown } | null) : null;
    if (at && Number.isInteger(at.step) && (at.step as number) >= 0 && (at.step as number) <= MIGRATE_STEPS.length && (at.cursor === null || typeof at.cursor === 'string')) from = { step: at.step as number, cursor: at.cursor as string | null };
  } catch {
    // Not JSON.
  }
  const mark = { at: Date.now(), cursor: limitsAt(from.step, from.cursor) };
  if (started) await ctx.db.patch('backendMarks', started._id, mark);
  else await ctx.db.insert('backendMarks', { name: LIMITS_STARTED, ...mark });
  await ctx.scheduler.runAfter(0, internal.sync.limitsMigration, from);
}
const MIGRATE_STEPS = ['heldPictures', 'shareImages', 'replyImages', 'projectIcons', 'devices', 'deviceCap', 'pending', 'taken'] as const;
export const limitsMigration = internalMutation({
  args: { step: v.number(), cursor: v.union(v.string(), v.null()) },
  returns: v.null(),
  handler: async (ctx, { step, cursor }) => {
    // A run the mark doesn't name belongs to a chain that was taken over
    // (started again while it was still going): it ends here, so only one goes on.
    const started = await ctx.db.query('backendMarks').withIndex('by_name', (q) => q.eq('name', LIMITS_STARTED)).first();
    if (started?.cursor !== undefined && started.cursor !== limitsAt(step, cursor)) return null;
    const what = MIGRATE_STEPS[step];
    if (!what) {
      if (!(await markSet(ctx, LIMITS_DONE))) await ctx.db.insert('backendMarks', { name: LIMITS_DONE });
      return null;
    }
    const q =
      what === 'pending' || what === 'taken'
        ? ctx.db.query('commands').withIndex('by_state', (x) => x.eq('state', what))
        : ctx.db.query(what === 'deviceCap' ? 'devices' : what);
    const page = await (q as any).paginate({ numItems: MIGRATE_PAGE, cursor });
    for (const row of page.page as Record<string, any>[]) {
      if (what === 'devices') {
        // Junk, or from before tokenId (they get no pushes: pushTargets.ts; devices:dropUnlinked).
        // An Android phone's token isn't hex (a Firebase token, or a UnifiedPush
        // endpoint for the F-Droid build), so each kind is checked as
        // phone:registerDevice checks it (this deleted every Android phone's
        // row before 19 Nov 2026).
        const tokenOk = row.platform === 'android' ? FCM_TOKEN.test(row.apnsToken) : row.platform === 'webpush' ? endpointProblem(row.apnsToken) === null : APNS_TOKEN.test(row.apnsToken);
        if (!row.tokenId || !tokenOk || (row.pushKey !== undefined && row.pushKey.length > 100) || utf8Bytes(row.tokenName) > 200) await ctx.db.delete(row._id);
      } else if (what === 'deviceCap') {
        // Past a token's newest MAX_DEVICES_PER_TOKEN (phone.ts registerDevice); small rows by now.
        const newest = row.tokenId ? await ctx.db.query('devices').withIndex('by_tokenId', (x) => x.eq('tokenId', row.tokenId)).order('desc').take(MAX_DEVICES_PER_TOKEN) : [];
        if (row.tokenId && !newest.some((d) => d._id === row._id)) await ctx.db.delete(row._id);
      } else if (what === 'pending' || what === 'taken') {
        for (const image of Array.isArray(row.args?.images) ? row.args.images.slice(0, MAX_COMMAND_FILES) : []) {
          // A command's args aren't checked (v.any()): an image that names no
          // stored file can't be in use, and inserting it would throw on every
          // run, so the migration could never finish.
          const storageId = typeof image?.storageId === 'string' ? ctx.db.system.normalizeId('_storage', image.storageId) : null;
          if (!storageId) continue;
          const had = await ctx.db.query('commandFiles').withIndex('by_commandId', (x) => x.eq('commandId', row._id)).take(MAX_COMMAND_FILES);
          if (!had.some((f) => f.storageId === storageId)) await ctx.db.insert('commandFiles', { storageId, commandId: row._id });
        }
      } else if (docBytes(row) > 8 * 1024) {
        const cut: Record<string, string> = {};
        for (const [field, max] of [['mediaType', 100], ['path', PICTURE_PATH], ['src', PICTURE_PATH], ['picture', 200]] as const) {
          if (typeof row[field] === 'string' && utf8Bytes(row[field]) > max) cut[field] = cutBytes(row[field], max);
        }
        if (Object.keys(cut).length) await ctx.db.patch(row._id, cut);
      }
    }
    const next = page.isDone ? { step: step + 1, cursor: null } : { step, cursor: page.continueCursor as string };
    const mark = { at: Date.now(), cursor: limitsAt(next.step, next.cursor) };
    if (started) await ctx.db.patch('backendMarks', started._id, mark);
    else await ctx.db.insert('backendMarks', { name: LIMITS_STARTED, ...mark });
    await ctx.scheduler.runAfter(0, internal.sync.limitsMigration, next);
    return null;
  },
});

// ------------------------------------------------------------ thread index (API 12)
// The Mac app's view of other runners' threads (docs/archive/step6-plan.md, part 2).
// A runner writes its own rows when what a sidebar shows changes; a Mac
// app's runner watches the other runners' rows and hands them to the app.

const indexDoc = v.object({
  threadId: v.string(),
  title: v.string(),
  cwd: v.string(),
  accountId: v.string(),
  poolId: v.optional(v.string()), // since API 101
  provider: v.string(),
  model: v.optional(v.string()),
  status: v.string(),
  needsYou: v.boolean(),
  unread: v.boolean(),
  preview: v.string(),
  createdAt: v.string(),
  lastActivityAt: v.string(),
  snoozedUntil: v.optional(v.string()),
  archivedAt: v.optional(v.string()),
  starredAt: v.optional(v.string()),
  coordinatorProjectId: v.optional(v.string()),
  startedBy: v.optional(v.object({ kind: v.string(), label: v.string(), icon: v.optional(v.string()), threadTitle: v.optional(v.string()), why: v.optional(v.string()) })),
  asked: v.optional(v.string()), // since API 32
  request: v.optional(v.string()), // since API 96; only older runners send it now (the Feed, taken out 23 Nov 2026)
  recap: v.optional(v.string()), // since API 70
  keywords: v.optional(v.string()), // since API 74
  permissionMode: v.optional(v.string()), // since API 88
  waitState: v.optional(v.string()), // since API 99
  turnStartedAt: v.optional(v.string()), // since API 170
});

// Rows made or changed, and threads gone. With `keep`, every row of the
// runner whose thread isn't in it goes too (the first write after start).
export const setThreadIndex = mutation({
  args: { key: v.string(), runnerId: v.string(), rows: v.array(indexDoc), removed: v.array(v.string()), keep: v.optional(v.array(v.string())) },
  returns: v.null(),
  handler: async (ctx, { key, runnerId, rows, removed, keep }) => {
    if (rows.length > INDEX_ROWS_PER_CALL || !rows.every((r) => isThreadId(r.threadId)) || new Set(rows.map((r) => r.threadId)).size !== rows.length) throw new ConvexError({ kind: 'badArgs', message: `Send at most ${INDEX_ROWS_PER_CALL} distinct index rows at a time` });
    removed = threadIdsForCall(removed, THREAD_REMOVALS_PER_CALL);
    if (keep) keep = threadIdsForCall(keep, INDEX_KEEP_PER_CALL);
    const caller = await runnerAuth(ctx, key, 'setThreadIndex');
    rows = clean(rows);
    await actAs(ctx, caller, runnerId);
    const boxRow = caller.box
      ? await ctx.db.get('boxes', caller.box.id as Id<'boxes'>)
      : await ctx.db.query('boxes').withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId)).first();
    // One runner's writes come one at a time, so its rows' updatedMs only
    // go up, which is what threadIndexSince relies on.
    const updatedMs = Date.now();
    // A runner key's rows are capped in number (CAP.indexRows), tombstones
    // included, keeping the most recent: a new one past the cap takes the
    // place of its oldest row, an archived one first. Archived threads are
    // listed too (API 54), so the main Mac's Archived list can reopen them;
    // rows too big even when cut are left out.
    let count = caller.owner ? 0 : (await ctx.db.query('threadIndex').withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId)).take(CAP.indexRows + 1)).length;
    for (const given of rows) {
      const row = caller.owner ? given : fitIndexRow(given);
      if (!row) continue;
      const existing = await ctx.db
        .query('threadIndex')
        .withIndex('by_runner_thread', (q) => q.eq('runnerId', runnerId).eq('threadId', row.threadId))
        .unique();
      // A deleted box's sidebar row stays tombstoned (boxes.ts deleteThread):
      // a late save-time sync while archiving must never undo the tombstone
      // or insert a live row for the deleted thread.
      if (boxRow?.deletedAt !== undefined && boxRow.threadId === row.threadId) {
        if (existing && !existing.deleted && ownThreadOnly(caller, row.threadId)) await ctx.db.patch('threadIndex', existing._id, { deleted: true, updatedMs });
        continue;
      }
      // One thread id is one runner's: a runner key's row for a thread
      // another runner has (or had) is left out, and one it wrote before the
      // thread became another's goes, so the Mac's sidebar never lists it
      // twice or under the wrong Mac. Checked on every write, not just the first.
      if (!(await claimable(ctx, caller, row.threadId))) {
        // Not a box's to bury: another thread's row is none of its business.
        if (existing && !existing.deleted && ownThreadOnly(caller, row.threadId)) await ctx.db.patch(existing._id, { deleted: true, updatedMs });
        continue;
      }
      if (existing) await ctx.db.replace(existing._id, { ...row, runnerId, updatedMs });
      else {
        // A box has one row (its thread's), so never another's to evict.
        if (!caller.owner && !caller.box && count >= CAP.indexRows) {
          // A tombstone gives way first, then the oldest archived row among
          // the oldest few, and a live one only when there's neither.
          const oldestFew = await ctx.db.query('threadIndex').withIndex('by_runner_updated', (q) => q.eq('runnerId', runnerId)).take(CAP.indexEvictScan);
          const oldest =
            (await ctx.db.query('threadIndex').withIndex('by_runner_deleted', (q) => q.eq('runnerId', runnerId).eq('deleted', true)).first()) ??
            oldestFew.find((r) => r.archivedAt) ??
            oldestFew[0];
          if (oldest) {
            await ctx.db.delete(oldest._id);
            count--;
          }
        }
        await ctx.db.insert('threadIndex', { ...row, runnerId, updatedMs });
        count++;
      }
    }
    // A gone thread's row stays a day as a tombstone, so a watcher reading
    // only what changed hears it went.
    const bury = async (row: Doc<'threadIndex'>) => {
      if (!row.deleted) await ctx.db.patch(row._id, { deleted: true, updatedMs });
    };
    for (const threadId of removed) {
      const row = await ctx.db
        .query('threadIndex')
        .withIndex('by_runner_thread', (q) => q.eq('runnerId', runnerId).eq('threadId', threadId))
        .unique();
      // A box buries only its own thread's row (ownThreadOnly).
      if (row && ownThreadOnly(caller, threadId)) await bury(row);
    }
    // The first write after a start says which threads it still has.
    if (keep) {
      const kept = new Set([...keep, ...rows.map((r) => r.threadId)]);
      for await (const row of ctx.db.query('threadIndex').withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId))) {
        if (!kept.has(row.threadId) && ownThreadOnly(caller, row.threadId)) await bury(row);
      }
    }
    return null;
  },
});

// box: a thread's box on a virtual runner, with its state (boxMachine.ts), so
// the runner counts it reachable while it sleeps or starts (decision 6), and
// `waiting` while a message wants it woken but its virtual runner has
// maxBoxes up (boxes.ts wakeFor).
const remoteRunner = v.object({ runnerId: v.string(), wakeUntil: v.optional(v.number()), name: v.string(), icon: v.optional(v.string()), lastSeenAt: v.number(), rpcUrl: v.optional(v.string()), followProblem: v.optional(v.string()), updateFailed: v.optional(updateFailedValidator), box: v.optional(v.object({ state: v.string(), waiting: v.optional(v.boolean()), unreachable: v.optional(v.boolean()), unsure: v.optional(v.boolean()), service: v.optional(v.string()), token: v.optional(v.union(v.literal('none'), v.literal('dead'))), login: v.optional(v.string()) })) });

async function otherRunners(ctx: QueryCtx, runnerId: string) {
  const grant = await cloudPlace(ctx);
  const runners = [];
  for await (const r of ctx.db.query('runners')) {
    if (r.runnerId === runnerId) continue;
    runners.push({
      runnerId: r.runnerId,
      name: r.name,
      lastSeenAt: r.lastSeenAt,
      ...(r.icon !== undefined ? { icon: r.icon } : {}),
      ...(r.rpcUrl !== undefined ? { rpcUrl: r.rpcUrl } : {}),
      ...(r.followProblem !== undefined ? { followProblem: r.followProblem } : {}),
      ...(r.updateFailed !== undefined ? { updateFailed: r.updateFailed } : {}),
      ...(r.box ? { box: await boxSummary(ctx, r) } : {}),
      ...(!r.box && grant?.runnerId === r.runnerId && await canWake(ctx, grant) ? { wakeUntil: grant.expiresAt } : {}),
    });
  }
  return runners;
}

// A box's state as the Mac's sidebar shows it. From API 94 its virtual
// runner (`service`), its Claude `login` (even when healthy, so the Mac
// resolves its login and models), and `token` when the login has no cloud
// token ('none') or a refused one ('dead'): the thread's token card.
async function boxSummary(ctx: QueryCtx, r: Doc<'runners'>): Promise<{ state: string; waiting?: boolean; unreachable?: boolean; unsure?: boolean; service?: string; token?: 'none' | 'dead'; login?: string }> {
  const row = await boxOfRunner(ctx, r);
  const token = row ? await ctx.db.query('cloudTokens').withIndex('by_login', (q) => q.eq('login', row.login)).unique() : null;
  const grant = row ? await ctx.db.query('boxTokenGrants').withIndex('by_box', (q) => q.eq('boxId', row._id)).unique() : null;
  const refused = grant?.keyHash === row?.boxKeyHash && grant?.grantState.kind === 'refused';
  const missing = !row ? undefined : !token ? ('none' as const) : token.tokenState.kind === 'dead' || refused ? ('dead' as const) : undefined;
  return {
    state: row?.boxState.kind ?? 'expired',
    ...(row?.wantsWakeAt !== undefined || row?.waitsForHours !== undefined || row?.boxState.kind === 'waitingForRoom' ? { waiting: true } : {}),
    ...(row?.unreachableSince !== undefined ? { unreachable: true } : {}),
    ...(row?.unsure?.surfaced ? { unsure: true } : {}),
    ...(row ? { service: row.serviceId as string, login: row.login } : {}),
    ...(missing ? { token: missing } : {}),
  };
}

// API 29: the other runners on their own, so a heartbeat re-runs only this
// small read, not the read of their threads.
export const otherRunnersList = query({
  args: { key: v.string(), runnerId: v.string() },
  returns: v.array(remoteRunner),
  handler: async (ctx, { key, runnerId }) => {
    await runnerAuth(ctx, key, 'otherRunnersList');
    return otherRunners(ctx, runnerId);
  },
});

// API 58: Mike's runner order (lib.ts readRunnerOrder), the same one the
// phone sets, for the Mac's Settings > Runners. The main Mac's key only: a
// runner key can neither see nor move it, so no Mac with one can put
// itself first for his new threads.
export const runnerOrder = query({
  args: { key: v.string() },
  returns: v.array(v.string()),
  handler: async (ctx, { key }) => {
    await runnerAuth(ctx, key, 'runnerOrder');
    return readRunnerOrder(ctx);
  },
});

export const setRunnerOrder = mutation({
  args: { key: v.string(), runnerIds: v.array(v.string()) },
  returns: v.null(),
  handler: async (ctx, { key, runnerIds }) => {
    await runnerAuth(ctx, key, 'setRunnerOrder');
    await saveRunnerOrder(ctx, runnerIds);
    return null;
  },
});

// API 116: models starred in the model picker (lib.ts readStarredModels),
// shared across Mac desktop and phones. Any runner may read; only the owner
// key (or a phone token via phone:setStarredModels) writes.
export const starredModels = query({
  args: { key: v.string() },
  returns: v.union(v.object({ models: v.array(v.string()), rev: v.number() }), v.null()),
  handler: async (ctx, { key }) => {
    await runnerAuth(ctx, key, 'starredModels');
    return readStarredModels(ctx);
  },
});

export const setStarredModels = mutation({
  args: { key: v.string(), models: v.array(v.string()), onlyIfUnset: v.optional(v.boolean()) },
  returns: v.object({ models: v.array(v.string()), rev: v.number() }),
  handler: async (ctx, { key, models, onlyIfUnset }) => {
    await runnerAuth(ctx, key, 'setStarredModels');
    return saveStarredModels(ctx, models, onlyIfUnset);
  },
});

// API 118: cross-device user preferences (recent slash commands, last-used
// new-thread picker choices, accent colour, dictation words). Any runner may
// read; only the owner key (or a phone token via phone:setUserPrefs) writes.
export const userPrefs = query({
  args: { key: v.string() },
  returns: v.union(userPrefsSnapshot, v.null()),
  handler: async (ctx, { key }) => {
    await runnerAuth(ctx, key, 'userPrefs');
    return readUserPrefs(ctx);
  },
});

export const setUserPrefs = mutation({
  args: { key: v.string(), patch: userPrefsPatch, onlyIfUnset: v.optional(v.boolean()) },
  returns: userPrefsSnapshot,
  handler: async (ctx, { key, patch, onlyIfUnset }) => {
    await runnerAuth(ctx, key, 'setUserPrefs');
    return saveUserPrefs(ctx, patch, onlyIfUnset);
  },
});

// API 29: the given runners' rows written at or after `since` (each
// runner's own clock of updatedMs), tombstones included; with no `since`,
// all of that runner's rows. A watching runner re-subscribes with the
// newest updatedMs it has seen, so each re-run reads only what changed
// rather than every row (docs/convex-backend.md, "Usage and the free plan").
// At-or-after rather than after, so a row written in the same millisecond
// as the last answer isn't missed; reading it again is harmless.
export const threadIndexSince = query({
  args: { key: v.string(), runners: v.array(v.object({ runnerId: v.string(), since: v.optional(v.number()) })) },
  returns: v.array(v.object({ ...indexDoc.fields, runnerId: v.string(), updatedMs: v.optional(v.number()), deleted: v.optional(v.boolean()) })),
  handler: async (ctx, { key, runners }) => {
    await runnerAuth(ctx, key, 'threadIndexSince');
    const out = [];
    for (const { runnerId, since } of runners) {
      const rows =
        since === undefined
          ? ctx.db.query('threadIndex').withIndex('by_runner_updated', (q) => q.eq('runnerId', runnerId))
          : ctx.db.query('threadIndex').withIndex('by_runner_updated', (q) => q.eq('runnerId', runnerId).gte('updatedMs', since));
      // Bounded per runner: a runner key keeps at most CAP.indexRows; the
      // main key's own runners are the main Mac's to keep in check.
      for (const t of await rows.take(INDEX_READ_PER_RUNNER)) {
        const { _id, _creationTime, ...rest } = t;
        out.push(rest);
      }
    }
    return out;
  },
});

export const otherRunnersThreads = query({
  args: { key: v.string(), runnerId: v.string() },
  returns: v.object({
    runners: v.array(remoteRunner),
    threads: v.array(v.object({ ...indexDoc.fields, runnerId: v.string() })),
  }),
  handler: async (ctx, { key, runnerId }) => {
    await runnerAuth(ctx, key, 'otherRunnersThreads');
    const runners = await otherRunners(ctx, runnerId);
    const threads = [];
    for (const r of runners) {
      for (const t of await ctx.db.query('threadIndex').withIndex('by_runnerId', (q) => q.eq('runnerId', r.runnerId)).take(INDEX_READ_PER_RUNNER)) {
        if (t.deleted) continue;
        const { _id, _creationTime, updatedMs: _u, deleted: _d, ...rest } = t;
        threads.push(rest);
      }
    }
    return { runners, threads };
  },
});

// ------------------------------------------------------------ runner keys (API 41)
// The main Mac's `tb runner add|list|revoke` (docs/protocol/keys.md, "Runner
// keys"): a key for one other runner, which authenticates as that runnerId
// alone. The plain key goes back in the reply that made it and nowhere
// else; only its hash is kept.

const runnerKeyInfo = v.object({ runnerId: v.string(), name: v.string(), createdAt: v.string(), revokedAt: v.optional(v.string()) });

// `ownerRunnerId` is the main Mac's own runner id, as it asks: a key for it
// would let another Mac write as the main one. Ids are checked as given,
// never trimmed (lib.ts checkRunnerId), so what the asker compared is what
// the key is for.
// Over a runner id that has a live key only with `replace`: the CLI asks for
// it after showing which runner that is, so a Mac claiming another's id
// can't quietly take its place.
async function makeRunnerKey(ctx: MutationCtx, runnerId: string, name: string, ownerRunnerId: string, replace: boolean): Promise<{ runnerId: string; key: string }> {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const key = 'tbr_' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  await putRunnerKey(ctx, runnerId, name, ownerRunnerId, replace, await sha256(key));
  return { runnerId, key };
}

/** Every place for a runner key is taken. */
export async function runnerKeysFull(ctx: QueryCtx): Promise<boolean> {
  let live = 0;
  for await (const k of ctx.db.query('runnerKeys')) if (!k.revokedAt) live++;
  return live >= MAX_RUNNER_KEYS;
}

/** A runner's key, by its hash: a cloud runner makes its own and sends only that (cloudHost.ts exchange). */
export async function putRunnerKey(ctx: MutationCtx, runnerId: string, name: string, ownerRunnerId: string, replace: boolean, keyHash: string): Promise<Id<'runnerKeys'>> {
  checkRunnerId(runnerId);
  if (runnerId === ownerRunnerId) throw new ConvexError({ kind: 'badArgs', message: "That's the main Mac's own runner id: a runner key is for another Mac." });
  if (!replace && (await hasLiveKey(ctx, runnerId))) throw new ConvexError({ kind: 'badArgs', message: `Runner ${runnerId} already has a live key. To replace it, ask again with replace.` });
  // Every id the main key names as its own is kept, so the audit can flag a
  // key made for one (with an earlier shared key). Not a refusal: an earlier
  // holder could have named any id, and Mike must still be able to key it.
  if (!(await ctx.db.query('ownerRunnerIds').withIndex('by_runnerId', (q) => q.eq('runnerId', ownerRunnerId)).first())) await ctx.db.insert('ownerRunnerIds', { runnerId: ownerRunnerId, at: Date.now() });
  let live = 0;
  for await (const k of ctx.db.query('runnerKeys')) if (!k.revokedAt && k.runnerId !== runnerId) live++;
  // Each runner key's share of the lists read whole is budgeted for at most this many (CAP).
  if (live >= MAX_RUNNER_KEYS) throw new ConvexError({ kind: 'tooMany', message: `At most ${MAX_RUNNER_KEYS} runner keys: revoke one first.` });
  const label = name.trim().slice(0, 80);
  if (!label) throw new ConvexError({ kind: 'badArgs', message: 'name must not be blank' });
  const now = Date.now();
  // One live key per runner: a new one is how a key is rotated.
  for await (const row of ctx.db.query('runnerKeys').withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId))) {
    if (!row.revokedAt) await ctx.db.patch(row._id, { revokedAt: now });
  }
  // A new key shares no logins until the owner says (tb runner logins), as
  // it may be a different Mac under the same id. It gets no memory either.
  await dropRunnerLogins(ctx, runnerId);
  await clearMemoryAccess(ctx, runnerId);
  // Nor may it upload archive text until the owner allows it again.
  await clearArchiveAllowed(ctx, runnerId);
  const id = await ctx.db.insert('runnerKeys', { runnerId, keyHash, name: label, createdAt: now });
  // It's no longer the main key's runner: off the phone's default at once,
  // not when it next heartbeats (phone.ts mainRunner).
  const row = await ctx.db.query('runners').withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId)).unique();
  if (row?.byOwner) await ctx.db.patch(row._id, { byOwner: undefined });
  return id;
}

export const addRunnerKey = mutation({
  args: { key: v.string(), runnerId: v.string(), name: v.string(), ownerRunnerId: v.string(), replace: v.optional(v.boolean()) },
  returns: v.object({ runnerId: v.string(), key: v.string() }),
  handler: async (ctx, { key, runnerId, name, ownerRunnerId, replace }) => {
    await runnerAuth(ctx, key, 'addRunnerKey');
    await notTheCloudRunner(ctx, runnerId);
    // runner-keys.ts posts straight to the backend, not through ConvexSync's
    // scrubbing wrapper, so this pass is the only one its name gets.
    return makeRunnerKey(ctx, runnerId, clean(name), ownerRunnerId, Boolean(replace));
  },
});

// `rotating`: RUNNER_KEY_NEXT is set, so two owner keys work. It should
// only be for the minutes `tb runner rotate-owner` takes.
export const listRunnerKeys = query({
  args: { key: v.string() },
  returns: v.object({ keys: v.array(runnerKeyInfo), rotating: v.boolean() }),
  handler: async (ctx, { key }) => {
    await runnerAuth(ctx, key, 'listRunnerKeys');
    const rows = await ctx.db.query('runnerKeys').collect();
    const keys = rows.map((r) => ({ runnerId: r.runnerId, name: r.name, createdAt: new Date(r.createdAt).toISOString(), ...(r.revokedAt ? { revokedAt: new Date(r.revokedAt).toISOString() } : {}) }));
    return { keys, rotating: Boolean(process.env.RUNNER_KEY_NEXT) };
  },
});

// How many live keys it revoked (0: that runner had none).
export const revokeRunnerKey = mutation({
  args: { key: v.string(), runnerId: v.string() },
  returns: v.number(),
  handler: async (ctx, { key, runnerId }) => {
    await runnerAuth(ctx, key, 'revokeRunnerKey');
    checkRunnerId(runnerId);
    await notTheCloudRunner(ctx, runnerId);
    return endRunnerKey(ctx, runnerId);
  },
});

// Without its key the owner's cloud runner couldn't ask whether it may sleep,
// so it would stay awake, and be paid for. Deleting it ends the key too.
async function notTheCloudRunner(ctx: MutationCtx, runnerId: string): Promise<void> {
  const row = await ctx.db.query('cloudHosts').first();
  if (row?.runnerId === runnerId && row.url === process.env.CONVEX_CLOUD_URL && ['creating', 'booting', 'ready'].includes(row.hostState.kind)) {
    throw new ConvexError({ kind: 'conflict', message: "That's your cloud runner. Delete it instead: its key stops working at once, and so does its machine." });
  }
}

/** A runner's keys stop working, and what it was given goes. How many were live. */
export async function endRunnerKey(ctx: MutationCtx, runnerId: string): Promise<number> {
  let n = 0;
  for await (const row of ctx.db.query('runnerKeys').withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId))) {
    if (row.revokedAt) continue;
    await ctx.db.patch(row._id, { revokedAt: Date.now() });
    n++;
  }
  // What it shared goes with it (dropRunnerLogins), its memory switch and its archive upload switch.
  await dropRunnerLogins(ctx, runnerId);
  await clearMemoryAccess(ctx, runnerId);
  await clearArchiveAllowed(ctx, runnerId);
  return n;
}

// ------------------------------------------------------------ shared logins (API 53)
// Which logins a runner key's runner shares with the main Mac, as the owner
// says (`tb runner logins`): sharedUsage goes by these alone.

const loginDoc = v.object({ provider: v.string(), email: v.string() });

async function dropRunnerLogins(ctx: { db: MutationCtx['db'] }, runnerId: string): Promise<void> {
  for (const l of await ctx.db.query('runnerLogins').withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId)).collect()) await ctx.db.delete(l._id);
}

// Replaces that runner's list; an empty one stops it sharing. Only for a
// runner with a live key of its own: one on the main key is the main Mac's
// word already. Revoking or replacing its key empties the list.
export const setRunnerLogins = mutation({
  args: { key: v.string(), runnerId: v.string(), logins: v.array(loginDoc) },
  returns: v.number(),
  handler: async (ctx, { key, runnerId, logins }) => {
    await runnerAuth(ctx, key, 'setRunnerLogins');
    checkRunnerId(runnerId);
    if (!(await hasLiveKey(ctx, runnerId))) throw new ConvexError({ kind: 'badArgs', message: `Runner ${runnerId} has no live key of its own (tb runner list shows them): a runner on the main key needs no list.` });
    const seen = new Set<string>();
    const rows: { provider: string; email: string }[] = [];
    for (const l of logins) {
      const provider = l.provider.trim().toLowerCase();
      const email = l.email.trim().toLowerCase();
      if (!LOGIN_PROVIDER.test(provider) || !LOGIN_EMAIL.test(email)) throw new ConvexError({ kind: 'badArgs', message: `Not a login: give each as provider:email, like claude:you@example.com.` });
      if (seen.has(loginKey(provider, email))) continue;
      seen.add(loginKey(provider, email));
      rows.push({ provider, email });
    }
    if (rows.length > CAP.accounts) throw tooMany('shared logins for one runner', CAP.accounts);
    await dropRunnerLogins(ctx, runnerId);
    const at = Date.now();
    for (const r of rows) await ctx.db.insert('runnerLogins', { runnerId, ...r, at });
    return rows.length;
  },
});

// Each runner with a key of its own: the logins it shares (the owner's
// list), and the ones its own accounts rows name, which are only what that
// runner says it has, for Mike to check before adding them.
export const runnerLogins = query({
  args: { key: v.string() },
  returns: v.array(v.object({ runnerId: v.string(), name: v.string(), live: v.boolean(), shared: v.array(loginDoc), claimed: v.array(loginDoc) })),
  handler: async (ctx, { key }) => {
    await runnerAuth(ctx, key, 'runnerLogins');
    // Named as its newest key is.
    const byRunner = new Map<string, { name: string; live: boolean }>();
    for (const k of (await ctx.db.query('runnerKeys').collect()).sort((a, b) => a.createdAt - b.createdAt)) byRunner.set(k.runnerId, { name: k.name, live: Boolean(byRunner.get(k.runnerId)?.live) || !k.revokedAt });
    const out = [];
    for (const [runnerId, { name, live }] of byRunner) {
      const shared = (await ctx.db.query('runnerLogins').withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId)).take(CAP.accounts)).map(({ provider, email }) => ({ provider, email }));
      const claimed: { provider: string; email: string }[] = [];
      for (const a of await ctx.db.query('accounts').withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId)).take(CAP.accounts)) {
        if (a.email && !claimed.some((c) => loginKey(c.provider, c.email) === loginKey(a.provider, a.email!))) claimed.push({ provider: cutBytes(a.provider, 40), email: cutBytes(a.email, 200) });
      }
      out.push({ runnerId, name, live, shared, claimed });
    }
    return out;
  },
});

// ------------------------------------------------------------ audit (tb runner audit)
// What a Mac that held the shared key before runner keys could have left
// behind, which rotating the key doesn't undo: phone tokens, runner keys,
// schedules (any runner, any text, folder and permissions), and messages past
// a thread's own last seq (the runner gives those: `heads`, from its own
// threads). Owner only. Listed for Mike to judge; auditRemove takes out what
// he picks.

const AUDIT_TEXT = 160;
// A page of one section at a time, so a flood of rows, or rows made huge
// with the old shared key (the main key's writes aren't capped), can't make
// the audit itself fail: credentials are read live ones only, straight from
// an index, and planted messages a few at a time.
// Pages are sized by how big a row can be: tokens and keys are small; a
// schedule or picture row the old shared key wrote could be huge
// (the main key's writes aren't capped), and a whole row is read either way.
const AUDIT_PAGE = 100;
const AUDIT_SCHEDULES = 10;
const AUDIT_MESSAGES = 5;
const AUDIT_PICTURES = 5;
const sections = ['tokens', 'runnerKeys', 'schedules', 'runnerSchedules', 'messages', 'replyImages', 'shareImages'] as const;

// What a row was when the audit showed it: auditRemove touches it only if it still is.
function versionOf(kind: string, row: Record<string, any>): string {
  if (kind === 'token') return `${row.expiresAt}:${row.revokedAt ?? ''}`;
  if (kind === 'key') return `${row.createdAt}:${row.revokedAt ?? ''}`;
  if (kind === 'schedule') return String(row.updatedAt);
  return String(row._creationTime);
}

export const audit = query({
  args: {
    key: v.string(),
    section: v.union(...sections.map((x) => v.literal(x))),
    cursor: v.optional(v.string()),
    heads: v.optional(v.array(v.object({ threadId: v.string(), lastSeq: v.number() }))),
    // This Mac's own runner id, so a runner key made for it is flagged.
    ownRunnerId: v.optional(v.string()),
  },
  returns: v.object({ ownerKeyPrint: v.string(), rows: v.array(v.any()), next: v.optional(v.string()) }),
  handler: async (ctx, { key, section, cursor, heads, ownRunnerId }) => {
    await runnerAuth(ctx, key, 'audit');
    const ownerKeyPrint = (await sha256(key)).slice(0, 8);
    const after = cursor && /^\d+(\.\d+)?$/.test(cursor) ? Number(cursor) : -1;
    const done = (rows: Record<string, unknown>[], last?: number, full?: boolean) => ({ ownerKeyPrint, rows, ...(full && last !== undefined ? { next: String(last) } : {}) });
    const t = (x: unknown, n = AUDIT_TEXT) => String(x ?? '').slice(0, n);
    if (section === 'tokens') {
      const page = await ctx.db.query('tokens').withIndex('by_revokedAt', (q) => q.eq('revokedAt', undefined).gt('_creationTime', after)).take(AUDIT_PAGE);
      const rows = page.filter((r) => r.expiresAt >= Date.now()).map((r) => ({ kind: 'token', id: r._id, version: versionOf('token', r), name: t(r.name, 60), ...(r.kind ? { tokenKind: r.kind } : {}), createdAt: new Date(r.createdAt).toISOString(), expiresAt: new Date(r.expiresAt).toISOString(), ...(r.issuedBy ? { issuedBy: r.issuedBy } : {}), ...(r.ownerKeyPrint ? { ownerKeyPrint: r.ownerKeyPrint } : {}) }));
      return done(rows, page[page.length - 1]?._creationTime, page.length === AUDIT_PAGE);
    }
    if (section === 'runnerKeys') {
      const page = await ctx.db.query('runnerKeys').withIndex('by_revokedAt', (q) => q.eq('revokedAt', undefined).gt('_creationTime', after)).take(AUDIT_PAGE);
      const rows = [];
      for (const r of page) {
        const mainMac = r.runnerId === ownRunnerId || (await ctx.db.query('ownerRunnerIds').withIndex('by_runnerId', (q) => q.eq('runnerId', r.runnerId)).first()) !== null;
        rows.push({ kind: 'key', id: r._id, version: versionOf('key', r), runnerId: r.runnerId, name: t(r.name, 60), createdAt: new Date(r.createdAt).toISOString(), mainMac });
      }
      return done(rows, page[page.length - 1]?._creationTime, page.length === AUDIT_PAGE);
    }
    if (section === 'schedules' || section === 'runnerSchedules') {
      // The main key's runners' schedules, and apart from them a runner
      // key's own (their churn mustn't change the list a --drop is checked against).
      const page = await ctx.db.query('schedules').withIndex('by_creation_time', (q) => q.gt('_creationTime', after)).take(AUDIT_SCHEDULES);
      const keyed = new Map<string, boolean>();
      const rows = [];
      for (const r of page) {
        if (!r.owned) continue;
        if (!keyed.has(r.runnerId)) keyed.set(r.runnerId, await hasLiveKey(ctx, r.runnerId));
        if (keyed.get(r.runnerId) !== (section === 'runnerSchedules')) continue;
        rows.push({ kind: 'schedule', id: r._id, version: versionOf('schedule', r), scheduleId: t(r.id, 64), runnerId: r.runnerId, title: t(r.title), text: t(r.text), ...(r.cwd ? { cwd: t(r.cwd) } : {}), ...(r.permissionMode ? { permissionMode: r.permissionMode } : {}), ...(r.createdBy ? { createdBy: t(r.createdBy, 40) } : {}), createdAt: t(r.createdAt, 40) });
      }
      return done(rows, page[page.length - 1]?._creationTime, page.length === AUDIT_SCHEDULES);
    }
    // Per thread, past its own last seq. The cursor is "<thread index>:<seq>".
    const list = heads ?? [];
    let [i, seq] = cursor && /^\d+:-?\d+$/.test(cursor) ? cursor.split(':').map(Number) as [number, number] : [0, -Infinity];
    for (; i < list.length; i++, seq = -Infinity) {
      const { threadId, lastSeq } = list[i]!;
      const from = Math.max(lastSeq, seq);
      const n = section === 'messages' ? AUDIT_MESSAGES : AUDIT_PICTURES;
      const page = await ctx.db.query(section).withIndex('by_thread_seq', (q) => q.eq('threadId', threadId).gt('seq', from)).take(n);
      if (!page.length) continue;
      const rows = page.map((r: any) => (section === 'messages' ? { kind: 'message', id: r._id, version: versionOf('message', r), threadId: t(threadId, 64), seq: r.seq, text: t(r.text, 100) } : { kind: 'picture', id: r._id, version: versionOf('picture', r), table: section, threadId: t(threadId, 64), seq: r.seq, path: t(r.path, 100) }));
      const last = page[page.length - 1]!.seq;
      return { ownerKeyPrint, rows, next: page.length === n ? `${i}:${last}` : `${i + 1}:-1` };
    }
    return { ownerKeyPrint, rows: [] };
  },
});

// Exactly the rows the audit listed, each only if it's still the version it
// showed: a key replaced or a schedule edited since isn't touched.
export const auditRemove = mutation({
  args: { key: v.string(), rows: v.array(v.object({ kind: v.string(), id: v.string(), version: v.string() })) },
  returns: v.number(),
  handler: async (ctx, { key, rows }) => {
    await runnerAuth(ctx, key, 'auditRemove');
    let n = 0;
    const tableOf: Record<string, string[]> = { token: ['tokens'], key: ['runnerKeys'], schedule: ['schedules'], message: ['messages'], picture: ['replyImages', 'shareImages'] };
    for (const r of rows) {
      for (const table of tableOf[r.kind] ?? []) {
        const id = ctx.db.normalizeId(table as 'tokens', r.id);
        const row = id ? ((await ctx.db.get(id)) as Record<string, any> | null) : null;
        if (!row || versionOf(r.kind, row) !== r.version) continue;
        if (r.kind === 'token') {
          if (await revokeOne(ctx, r.id)) n++;
        } else if (r.kind === 'key') {
          await notTheCloudRunner(ctx, row.runnerId);
          await ctx.db.patch(row._id, { revokedAt: Date.now() });
          await dropRunnerLogins(ctx, row.runnerId);
          // As revokeRunnerKey does: a key made for that id later starts from never chosen.
          await clearMemoryAccess(ctx, row.runnerId);
          await clearArchiveAllowed(ctx, row.runnerId);
          n++;
        } else {
          await ctx.db.delete(row._id);
          if (r.kind === 'picture') await deleteIfUnused(ctx, row.storageId);
          if (r.kind === 'schedule') {
            await ctx.db.insert('scheduleGone', { id: row.id, runnerId: row.runnerId, at: Date.now() });
            if (!(await scheduleRow(ctx, row.id))) await dropWake(ctx, row.id);
          }
          n++;
        }
      }
    }
    return n;
  },
});

// `tb runner revoke <runnerId> --purge`: everything a runner wrote, once its
// key is revoked (a live one would write it all again): threads with their
// messages and pictures, sidebar rows, schedules, projects
// with their pictures and tasks, accounts, its runner row. A batch a call, so a big
// runner takes a few; `done` says when there's nothing left.
const PURGE_BATCH = 50;
const PURGE_BYTES = 2 * 1024 * 1024;
export const purgeRunner = mutation({
  args: { key: v.string(), runnerId: v.string() },
  returns: v.object({ done: v.boolean() }),
  handler: async (ctx, { key, runnerId }) => {
    await runnerAuth(ctx, key, 'purgeRunner');
    checkRunnerId(runnerId);
    if (await hasLiveKey(ctx, runnerId)) throw new ConvexError({ kind: 'badArgs', message: `Revoke runner ${runnerId}'s key first (tb runner revoke ${runnerId}), or it writes everything again.` });
    // Only a runner that had a key of its own: one that never did is the
    // main key's (a Mac still on the main key comes straight back, and its
    // schedules here are the only copy).
    if (!(await ctx.db.query('runnerKeys').withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId)).first())) throw new ConvexError({ kind: 'badArgs', message: `Runner ${runnerId} never had a key of its own: not purging it.` });
    // Never the main Mac's own: its schedules there are the only copy.
    if (await ctx.db.query('ownerRunnerIds').withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId)).first()) throw new ConvexError({ kind: 'badArgs', message: `${runnerId} is a runner id the main key has named as its own: not purging it.` });
    return { done: await purgeRunnerRows(ctx, runnerId) };
  },
});

// A runner's rows, a batch a call: true once they're all gone, the
// `runners` row last. Its storage and memory-offer counts stay, as the rows
// they count may (a runner key made again for the id goes on from them). purgeRunner's, and an expired box's after its days
// (boxService.ts purgeExpiredBoxes). Its threads go a thread at a time.
export async function purgeRunnerRows(ctx: MutationCtx, runnerId: string): Promise<boolean> {
  // What a call reads, counted as it goes (rows from before the caps can be
  // a MiB each), so none goes past Convex's limits: the rest in the next.
  let rows = 0;
  let bytes = 0;
  const spent = () => rows >= PURGE_BATCH * 4 || bytes >= PURGE_BYTES;
  // A file's check (storageInUse) is charged as clearRows charges it: more
  // before limitsMigration, when the rows it reads can be big (checkCost).
  const check = await checkCost(ctx, clearBudget(ctx));
  const read = (doc: unknown, checks = 0) => {
    rows++;
    bytes += docBytes(doc) + checks * check;
  };
  // A thread at a time: its messages and pictures, then (in a call of its
  // own, as it has its own allowance, CLEAR_BYTES) dropThread for the rest.
  const t = await ctx.db.query('threads').withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId)).first();
  if (t) {
    const freed = new Map<string, number>();
    for await (const m of ctx.db.query('messages').withIndex('by_thread_seq', (q) => q.eq('threadId', t.threadId))) {
      read(m);
      await ctx.db.delete('messages', m._id);
      if (m.runnerId) freed.set(m.runnerId, (freed.get(m.runnerId) ?? 0) + storedBytes(m));
      if (spent()) break;
    }
    // Its runner's count of message bytes goes down with them, as clearRows' does.
    for (const [id, n] of freed) await countMessageBytes(ctx, id, -n);
    for (const table of ['replyImages', 'shareImages'] as const) {
      if (spent()) break;
      for await (const img of ctx.db.query(table).withIndex('by_thread_seq', (q) => q.eq('threadId', t.threadId))) {
        read(img, 1);
        await ctx.db.delete(table, img._id);
        await deleteIfUnused(ctx, img.storageId);
        if (spent()) break;
      }
    }
    if (rows === 0) await dropThread(ctx, t.threadId, t);
    return false;
  }
  for (const table of ['threadIndex', 'runnerRequests', 'schedules', 'projects', 'projectHeads', 'projectNotes', 'accounts', 'runnerLogins', 'taskWorkspaces'] as const) {
    if (spent()) return false;
    for await (const r of ctx.db.query(table).withIndex('by_runnerId', (q: any) => q.eq('runnerId', runnerId)) as AsyncIterable<Doc<typeof table>>) {
      read(r);
      await ctx.db.delete(r._id);
      // The owner's runner holds a copy of every schedule, this one's too.
      if (table === 'schedules') {
        await ctx.db.insert('scheduleGone', { id: (r as Doc<'schedules'>).id, runnerId, at: Date.now() });
        // An old mirror row can share its id with another runner's live schedule,
        // whose wake this is then, so it stays.
        if (!(await scheduleRow(ctx, (r as Doc<'schedules'>).id))) await dropWake(ctx, (r as Doc<'schedules'>).id);
      }
      if (spent()) return false;
    }
  }
  // Its archive text (convex/archive.ts): files left of threads already
  // gone, marks, upload tickets (their files too), then its counts, its
  // upload switch with them.
  for await (const r of ctx.db.query('archiveText').withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId))) {
    read(r, 1);
    await dropTextFile(ctx, r);
    if (spent()) return false;
  }
  for await (const r of ctx.db.query('archiveMarks').withIndex('by_runner_thread', (q) => q.eq('runnerId', runnerId))) {
    read(r, 1);
    await ctx.db.delete('archiveMarks', r._id);
    // The number is the thread's: kept for one now another runner's (a move
    // stuck before its text reached the mark), gone with one that isn't.
    const t = await threadRow(ctx, r.threadId);
    if (!t || t.runnerId === runnerId) await dropNum(ctx, r.threadId);
    if (spent()) return false;
  }
  // Its index segments, live or retired, each whole (files, rows, count):
  // before its uploads and its counts, so none is left orphaned.
  for await (const seg of ctx.db.query('archiveSegments').withIndex('by_runner_retire_t0', (q) => q.eq('runnerId', runnerId))) {
    read(seg, await purgeSegment(ctx, seg));
    if (spent()) return false;
  }
  for await (const u of ctx.db.query('archiveUploads').withIndex('by_runner_issued', (q) => q.eq('runnerId', runnerId))) {
    read(u, 1);
    await discardTextUpload(ctx, u);
    await ctx.db.delete('archiveUploads', u._id);
    if (spent()) return false;
  }
  // Its index put in flight, if any (archiveFiles.ts archiveStaging): its parts went with its uploads.
  const staging = await ctx.db.query('archiveStaging').withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId)).unique();
  if (staging) await ctx.db.delete('archiveStaging', staging._id);
  const archiveUsage = await ctx.db.query('archiveUsage').withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId)).unique();
  if (archiveUsage) await ctx.db.delete('archiveUsage', archiveUsage._id);
  for await (const r of ctx.db.query('usageReadings').withIndex('by_runner_account', (q) => q.eq('runnerId', runnerId))) {
    read(r);
    await ctx.db.delete('usageReadings', r._id);
    if (spent()) return false;
  }
  for await (const icon of ctx.db.query('projectIcons').withIndex('by_runner_project', (q) => q.eq('runnerId', runnerId))) {
    read(icon, 1);
    await ctx.db.delete('projectIcons', icon._id);
    await deleteIfUnused(ctx, icon.storageId);
    if (spent()) return false;
  }
  for await (const item of ctx.db.query('taskActivity').withIndex('by_runner_task', (q) => q.eq('runnerId', runnerId))) {
    read(item);
    await ctx.db.delete('taskActivity', item._id);
    if (spent()) return false;
  }
  // Its projects' tasks (API 122, Daybreak 231), and their counts once
  // they're all gone, so a key made again for the id counts afresh.
  let gone = 0;
  let goneBytes = 0;
  for await (const task of ctx.db.query('projectTasks').withIndex('by_runner_id', (q) => q.eq('runnerId', runnerId))) {
    read(task);
    await ctx.db.delete('projectTasks', task._id);
    gone++;
    goneBytes += taskBytes(storedTask(task));
    if (spent()) {
      await countTasks(ctx, runnerId, -gone, -goneBytes);
      return false;
    }
  }
  const storage = await ctx.db.query('runnerStorage').withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId)).unique();
  if (storage && (storage.taskRows !== undefined || storage.taskBytes !== undefined || storage.taskCountFull !== undefined || storage.taskActivityBytes !== undefined)) await ctx.db.patch('runnerStorage', storage._id, { taskRows: undefined, taskBytes: undefined, taskCountFull: undefined, taskActivityBytes: undefined });
  // One row each. Its figures too: runnerStats is read whole (lib.ts).
  for (const table of ['runnerStats', 'viewCounts', 'runners'] as const) {
    const row = await ctx.db.query(table).withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId)).first();
    if (row) await ctx.db.delete(table, row._id);
  }
  return true;
}

// ------------------------------------------------------------ rewriting what's stored
// Today's rules over rows stored before them: `appendMessages` never rewrites a
// row, and a runner doesn't send one again, so a new rule doesn't reach old
// rows by itself. runner/scripts/scrub-stored.mjs calls this a page at a time,
// by hand, dry run unless told otherwise. It says which rows and how many,
// never what was in them. Nothing changes for a runner: what it remembers
// sending is unaffected, so it re-sends nothing. The owner key's only.
const SCRUB_TABLES = ['messages', 'threads', 'threadIndex', 'projects', 'schedules', 'accounts', 'commands', 'replyImages', 'shareImages', 'pools', 'runners', 'tokens', 'runnerKeys', 'runnerStats', 'projectIcons', 'projectHeads', 'projectNotes', 'eventBodies', 'projectTasks', 'taskActivity'] as const;

function sameOr<T extends Record<string, any>>(doc: T, next: T): T {
  return Object.keys({ ...doc, ...next }).every((k) => doc[k] === next[k]) ? doc : next;
}

const SCRUB_PAGE_BYTES = 4 * 1024 * 1024;
export const scrubStoredBatch = mutation({
  args: {
    key: v.string(),
    table: v.union(...SCRUB_TABLES.map((t) => v.literal(t))),
    cursor: v.union(v.string(), v.null()),
    apply: v.boolean(),
    limit: v.optional(v.number()),
  },
  returns: v.object({ scanned: v.number(), changed: v.array(v.string()), cursor: v.string(), done: v.boolean(), rulesVersion: v.number() }),
  handler: async (ctx, { key, table, cursor, apply, limit }) => {
    await runnerAuth(ctx, key, 'scrubStoredBatch');
    // Fewer of these at a time, as a row can be hundreds of KB.
    const most = table === 'eventBodies' ? BODY_SCRUB_ROWS : 500;
    // And by bytes, as rows from before a table's caps can be big.
    const page = await (ctx.db.query(table) as any).paginate({ numItems: pageLimit(limit, Math.min(200, most), most), cursor, maximumBytesRead: SCRUB_PAGE_BYTES });
    const changed: string[] = [];
    for (const row of page.page as Record<string, any>[]) {
      // A command still on its way has to reach the runner as it was typed.
      if (table === 'commands' && (row.state === 'pending' || row.state === 'taken')) continue;
      const { _id, _creationTime, ...doc } = row;
      // Tool output's input and diffs are JSON text, to be scrubbed as JSON.
      let scrubbed: Record<string, any> = table === 'eventBodies' ? sameOr(doc, cleanBody(doc)) : clean(doc);
      // A message's answers stay only if its scrubbed text still says them,
      // checked even when nothing else changed (a new copy, so a dry run
      // changes nothing).
      if (table === 'messages' && scrubbed.answers) {
        const kept = answersInText(String(scrubbed.text ?? ''), scrubbed.answers);
        if (!kept) {
          const { answers: _gone, ...rest } = scrubbed;
          scrubbed = rest;
        }
      }
      if (scrubbed === doc) continue;
      changed.push(String(_id));
      if (!apply) continue;
      const next = { ...scrubbed };
      // So a Mac watching only what changed (threadIndexSince,
      // projectTasksSince) hears of it.
      if (table === 'threadIndex' || table === 'schedules') next.updatedMs = Date.now();
      if (table === 'projectTasks') next.changedMs = Date.now();
      await ctx.db.replace(_id as any, next as any);
      if (table === 'eventBodies' && row.runnerId) await countBodyBytes(ctx, row.runnerId, docBytes(next) - docBytes(doc));
      // A task's count of bytes (taskUsage) goes with what it holds now.
      if (table === 'projectTasks' && row.runnerId) {
        const { runnerId: _r, changedMs: _rc, ...before } = doc;
        const { runnerId: _n, changedMs: _nc, ...after } = next;
        await countTasks(ctx, row.runnerId, 0, taskBytes(after) - taskBytes(before));
      }
      // The list's copy of a title, or it keeps showing the old one.
      if (table === 'projects') await syncHead(ctx, next as any);
    }
    return { scanned: page.page.length, changed, cursor: page.continueCursor, done: page.isDone, rulesVersion: SCRUB_RULES_VERSION };
  },
});

// API 121: each project's tasks and open questions (docs/protocol/projects.md,
// "Tasks"). The runner that owns the projects follows them and writes them;
// a write with a `rev` that isn't one past the stored one is refused, so two
// writers can't lose each other's change.
//
// A runner key keeps at most MAX_TASKS_PER_RUNNER of them and
// MAX_TASK_BYTES_PER_RUNNER in all (Daybreak 231), counted in its
// runnerStorage row as they're written (taskUsage): a new one past either,
// or a change that grows one past the bytes, isn't written and comes back
// `full`. The main key's aren't capped (its runner is trusted with its own
// lists), but any count kept for a runner id is kept up whoever writes.
// So sync:projectTasks, which reads them whole, reads at most that.
// What a read of them reads at most: the bytes a runner key may keep, with
// room for each row's own fields (runnerId, _id) as Convex counts them.
// Under 8 MiB, so what sync:projectTasks and phone:projectTasks return
// whole fits what a function may return too (Gemini's review).
export const TASK_READ_BYTES = MAX_TASK_BYTES_PER_RUNNER + MAX_TASKS_PER_RUNNER * 512 + TASK_DOC_MAX;
// Rows of a query in order, up to `rows` of them and `bytes` read; `all`
// says whether that was every one. Read as they come rather than by page,
// so a live query (the runner's, the phones') isn't held to where its
// first page ended.
export async function takeBounded<T>(q: AsyncIterable<T>, rows: number, bytes: number, startBytes = 0): Promise<{ page: T[]; all: boolean; bytes: number }> {
  const page: T[] = [];
  let read = startBytes;
  for await (const row of q) {
    if (page.length >= rows) return { page, all: false, bytes: read };
    const size = docBytes(row);
    if (read + size > bytes && (page.length || startBytes > 0)) return { page, all: false, bytes: read };
    read += size;
    page.push(row);
  }
  return { page, all: true, bytes: read };
}
export type TaskUsage = { id: Id<'runnerStorage'> | null; rows: number; bytes: number; full: boolean };
export const storedTask = ({ _id, _creationTime, runnerId: _r, changedMs: _c, ...task }: Doc<'projectTasks'>) => task;
// A task as a row, stamped with when it was written (API 160), which is how
// sync:projectTasksSince finds it: every write to projectTasks goes through
// this, or the runner following its changes never hears of that one.
export const taskRow = (runnerId: string, task: ReturnType<typeof storedTask>) => ({ runnerId, ...task, changedMs: Date.now() });

// A runner's task counts, if they're kept (null if not yet).
export async function keptTaskUsage(ctx: QueryCtx, runnerId: string): Promise<TaskUsage | null> {
  const row = await ctx.db.query('runnerStorage').withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId)).unique();
  if (!row || row.taskRows === undefined || row.taskBytes === undefined) return null;
  return { id: row._id, rows: row.taskRows, bytes: row.taskBytes, full: row.taskCountFull === true };
}

// A runner's task counts, counted from its rows the first time. Rows from
// before the counts (or more than one call may read) count it as full, so
// nothing more goes in until they're purged.
export async function taskUsage(ctx: MutationCtx, runnerId: string): Promise<TaskUsage> {
  const kept = await keptTaskUsage(ctx, runnerId);
  if (kept) return kept;
  const page = await takeBounded(
    ctx.db.query('projectTasks').withIndex('by_runner_id', (q) => q.eq('runnerId', runnerId)),
    MAX_TASKS_PER_RUNNER,
    TASK_READ_BYTES,
  );
  const fits = page.all;
  const rows = fits ? page.page.length : MAX_TASKS_PER_RUNNER;
  const bytes = fits ? page.page.reduce((n, t) => n + taskBytes(storedTask(t)), 0) : MAX_TASK_BYTES_PER_RUNNER;
  const counts = { taskRows: rows, taskBytes: bytes, ...(fits ? {} : { taskCountFull: true }) };
  const row = await ctx.db.query('runnerStorage').withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId)).unique();
  if (row) await ctx.db.patch('runnerStorage', row._id, counts);
  const id = row?._id ?? (await ctx.db.insert('runnerStorage', { runnerId, bytes: 0, ...counts }));
  return { id, rows, bytes, full: !fits };
}

// A change to a runner's tasks, on its counts if they're kept.
export async function countTasks(ctx: MutationCtx, runnerId: string, rows: number, bytes: number): Promise<void> {
  if (!rows && !bytes) return;
  const kept = await keptTaskUsage(ctx, runnerId);
  if (kept?.id) await ctx.db.patch('runnerStorage', kept.id, { taskRows: Math.max(0, kept.rows + rows), taskBytes: Math.max(0, kept.bytes + bytes) });
}

export const projectTasks = query({
  args: { key: v.string(), runnerId: v.string() },
  returns: v.array(projectTask),
  handler: async (ctx, { key, runnerId }) => {
    const caller = await runnerAuth(ctx, key, 'projectTasks');
    await actAs(ctx, caller, runnerId);
    // Capped in rows and bytes: a runner with more than this (closed ones
    // count; the main key's alone can) sees the oldest only.
    const { page } = await takeBounded(
      ctx.db.query('projectTasks').withIndex('by_runner_id', (q) => q.eq('runnerId', runnerId)),
      MAX_TASKS_PER_RUNNER,
      TASK_READ_BYTES,
    );
    return page.map(storedTask);
  },
});

// API 160: what sync:projectTasks gives, but only what changed. Without
// `since`, every task, as projectTasks reads them; with it, the tasks
// written at or after that time (`changedMs`), oldest first. `newest` is
// the latest write time among those answered, for the runner to ask from
// next (just past it, and a while later once more from before it, as a write
// that started first can land second); `more`, that the answer stopped at its bounds: with `since`,
// there's more from `newest` on; without, not every task fit (only the main
// key's can be that many), so the runner stays on every task. A live query of this re-runs only for the tasks in its
// range, rather than reading the whole list again on every change, which
// read about 350 KB a change on Mike's runner (Dec 2026). Tasks are deleted
// only by their own runner (deleteProjectTasks), which knows; one that
// starts asks without `since` and so hears of anything else.
export const projectTasksSince = query({
  args: { key: v.string(), runnerId: v.string(), since: v.optional(v.number()) },
  returns: v.object({ tasks: v.array(projectTask), newest: v.optional(v.number()), more: v.optional(v.boolean()) }),
  handler: async (ctx, { key, runnerId, since }) => {
    const caller = await runnerAuth(ctx, key, 'projectTasksSince');
    await actAs(ctx, caller, runnerId);
    const rows =
      since === undefined
        ? ctx.db.query('projectTasks').withIndex('by_runner_id', (q) => q.eq('runnerId', runnerId))
        : ctx.db.query('projectTasks').withIndex('by_runner_changed', (q) => q.eq('runnerId', runnerId).gte('changedMs', since));
    const { page, all } = await takeBounded(rows, MAX_TASKS_PER_RUNNER, TASK_READ_BYTES);
    let newest: number | undefined;
    for (const t of page) if (t.changedMs !== undefined && (newest === undefined || t.changedMs > newest)) newest = t.changedMs;
    return { tasks: page.map(storedTask), ...(newest !== undefined ? { newest } : {}), ...(!all ? { more: true } : {}) };
  },
});

// Activity lives outside projectTasks so a single comment doesn't invalidate
// the list or overwrite a task being edited on another machine. The cursor
// uses the time written here, including its fractional part, so two changes
// made in the same millisecond don't straddle a page and disappear.
type TaskActivity = typeof taskActivityItem.type;
export async function listTaskActivity(ctx: QueryCtx, runnerId: string, taskId?: string, threadId?: string, before?: string) {
  if (!!taskId === !!threadId || (before !== undefined && !Number.isFinite(Number(before)))) throw new ConvexError({ kind: 'badArgs', message: 'Choose one task or thread.' });
  const end = before === undefined ? Number.MAX_VALUE : Number(before);
  const query = taskId
    ? ctx.db.query('taskActivity').withIndex('by_runner_task', (q) => q.eq('runnerId', runnerId).eq('taskId', taskId).lt('_creationTime', end))
    : ctx.db.query('taskActivity').withIndex('by_runner_thread', (q) => q.eq('runnerId', runnerId).eq('threadId', threadId).lt('_creationTime', end));
  const rows = await query.order('desc').take(201);
  const items = rows.slice(0, 200).reverse().map(({ _id, _creationTime, runnerId: _runnerId, ...item }) => item);
  return { items, ...(rows.length > 200 ? { before: String(rows[199]!._creationTime) } : {}) };
}

export const taskActivity = query({
  args: { key: v.string(), runnerId: v.string(), taskId: v.optional(v.string()), threadId: v.optional(v.string()), before: v.optional(v.string()) },
  returns: taskActivityPage,
  handler: async (ctx, { key, runnerId, taskId, threadId, before }) => {
    const caller = await runnerAuth(ctx, key, 'taskActivity');
    await actAs(ctx, caller, runnerId);
    return listTaskActivity(ctx, runnerId, taskId, threadId, before);
  },
});

function checkTaskActivity(taskId: string, items: TaskActivity[]) {
  if (items.length > 20) throw new ConvexError({ kind: 'badArgs', message: 'Send at most 20 changes per task.' });
  for (const item of items) {
    if (item.taskId !== taskId || !item.id || item.id.length > 200 || !isIsoTime(item.createdAt) || (item.threadId !== undefined && (!item.threadId || item.threadId.length > 200)) || (item.provider?.length ?? 0) > 40 || (item.model?.length ?? 0) > 100) {
      throw new ConvexError({ kind: 'badArgs', message: 'Invalid task activity.' });
    }
    if (!item.body.trim() || item.body.length > 2000) throw new ConvexError({ kind: 'badArgs', message: 'Write 1 to 2,000 characters.' });
  }
}

// A runner key has a separate 16 MiB allowance, including per-row overhead.
// Refuse the whole change if no room remains, before writing the task itself.
async function appendTaskActivity(ctx: MutationCtx, runnerId: string, items: TaskActivity[], owner: boolean) {
  if (!items.length) return true;
  const fresh = new Map<string, TaskActivity>();
  for (const item of items) {
    const found = await ctx.db.query('taskActivity').withIndex('by_runner_id_task', (q) => q.eq('runnerId', runnerId).eq('id', item.id).eq('taskId', item.taskId)).first();
    if (!found) fresh.set(item.id, { ...item, body: clean(item.body) });
  }
  if (!owner && fresh.size) {
    const storage = await ctx.db.query('runnerStorage').withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId)).unique();
    const taskActivityBytes = [...fresh.values()].reduce((sum, item) => sum + taskBytes(item) + 256, storage?.taskActivityBytes ?? 0);
    if (!storage || taskActivityBytes > 16 * 1024 * 1024) return false;
    await ctx.db.patch('runnerStorage', storage._id, { taskActivityBytes });
  }
  for (const item of fresh.values()) await ctx.db.insert('taskActivity', { runnerId, ...item });
  return true;
}

// API 146: the user deleted these tasks for good (tasks.delete), with their
// history. An id Convex hasn't got counts as gone, so a runner retrying after
// a lost answer ends the same way.
export const deleteProjectTasks = mutation({
  args: { key: v.string(), runnerId: v.string(), ids: v.array(v.string()) },
  returns: v.array(v.string()),
  handler: async (ctx, { key, runnerId, ids }) => {
    const caller = await runnerAuth(ctx, key, 'deleteProjectTasks');
    if (ids.length > MAX_TASKS_PER_CALL) throw new ConvexError({ kind: 'badArgs', message: `Send at most ${MAX_TASKS_PER_CALL} tasks at a time` });
    await actAs(ctx, caller, runnerId);
    let rows = 0;
    let bytes = 0;
    let activityBytes = 0;
    for (const id of ids) {
      const row = await ctx.db.query('projectTasks').withIndex('by_runner_id', (q) => q.eq('runnerId', runnerId).eq('id', id)).unique();
      if (row) {
        await ctx.db.delete('projectTasks', row._id);
        rows++;
        bytes += taskBytes(storedTask(row));
      }
      for await (const item of ctx.db.query('taskActivity').withIndex('by_runner_task', (q) => q.eq('runnerId', runnerId).eq('taskId', id))) {
        const { _id, _creationTime, runnerId: _r, ...kept } = item;
        activityBytes += taskBytes(kept) + 256;
        await ctx.db.delete('taskActivity', _id);
      }
    }
    await countTasks(ctx, runnerId, -rows, -bytes);
    if (activityBytes) {
      const storage = await ctx.db.query('runnerStorage').withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId)).unique();
      if (storage?.taskActivityBytes !== undefined) await ctx.db.patch('runnerStorage', storage._id, { taskActivityBytes: Math.max(0, storage.taskActivityBytes - activityBytes) });
    }
    return ids;
  },
});

export async function recordPhoneActivity(ctx: MutationCtx, runnerId: string, taskId: string, kind: TaskActivity['kind'], body: string, threadId?: string) {
  const item: TaskActivity = { id: crypto.randomUUID(), taskId, kind, body: clean(body.trim()), by: 'you', ...(threadId ? { threadId } : {}), createdAt: new Date().toISOString() };
  checkTaskActivity(taskId, [item]);
  await ctx.db.insert('taskActivity', { runnerId, ...item });
  return item;
}

export const putProjectTasks = mutation({
  args: { key: v.string(), runnerId: v.string(), tasks: v.array(v.object({ task: projectTask, baseRev: v.optional(v.number()), activity: v.optional(v.array(taskActivityItem)) })), adopt: v.optional(v.boolean()) },
  returns: v.array(v.object({ id: v.string(), rev: v.optional(v.number()), conflict: v.optional(projectTask), full: v.optional(v.boolean()) })),
  handler: async (ctx, { key, runnerId, tasks, adopt }) => {
    const caller = await runnerAuth(ctx, key, 'putProjectTasks');
    if (tasks.length > MAX_TASKS_PER_CALL) throw new ConvexError({ kind: 'badArgs', message: `Send at most ${MAX_TASKS_PER_CALL} tasks at a time` });
    await actAs(ctx, caller, runnerId);
    // Every task checked before any is written, or a bad one late in the
    // batch would leave the counts read for nothing.
    for (const { task, activity } of tasks) {
      if (activity) checkTaskActivity(task.id, activity);
      const problem = badProjectTask(task);
      if (problem) throw new ConvexError({ kind: 'badArgs', message: `Task ${task.id}: ${problem}` });
    }
    const usage = caller.owner ? await keptTaskUsage(ctx, runnerId) : await taskUsage(ctx, runnerId);
    let rows = usage?.rows ?? 0;
    let bytes = usage?.bytes ?? 0;
    const fits = (addRows: number, addBytes: number) => caller.owner || (addRows <= 0 && addBytes <= 0) || (!usage?.full && (addRows <= 0 || rows + addRows <= MAX_TASKS_PER_RUNNER) && (addBytes <= 0 || bytes + addBytes <= MAX_TASK_BYTES_PER_RUNNER));
    // What its lookups read: rows from before the field caps can be far
    // bigger than a task is now, so a write over many of them is refused
    // rather than read past what a call may.
    let read = 0;
    const out: { id: string; rev?: number; conflict?: typeof projectTask.type; full?: boolean }[] = [];
    for (const { task, baseRev, activity } of tasks) {
      const row = await ctx.db.query('projectTasks').withIndex('by_runner_id', (q) => q.eq('runnerId', runnerId).eq('id', task.id)).unique();
      if (row && !caller.owner && (read += docBytes(row)) > TASK_READ_BYTES) throw new ConvexError({ kind: 'badArgs', message: 'Those tasks are more than one call may read: send fewer at a time' });
      if (row) {
        const stored = storedTask(row);
        // Adopting (a runner's first sync of its own file) never overwrites,
        // and a write must start from the stored rev, so a change made
        // elsewhere meanwhile isn't lost: the caller gets it back instead.
        if (adopt || baseRev !== stored.rev) { out.push({ id: task.id, conflict: stored }); continue; }
        const next = { ...task, rev: stored.rev + 1 };
        const grew = taskBytes(next) - taskBytes(stored);
        if (!fits(0, grew) || (activity && !(await appendTaskActivity(ctx, runnerId, activity, caller.owner)))) { out.push({ id: task.id, full: true }); continue; }
        await ctx.db.replace('projectTasks', row._id, taskRow(runnerId, next));
        bytes += grew;
        out.push({ id: task.id, rev: next.rev });
      } else {
        const next = { ...task, rev: 1 };
        const size = taskBytes(next);
        if (!fits(1, size) || (activity && !(await appendTaskActivity(ctx, runnerId, activity, caller.owner)))) { out.push({ id: task.id, full: true }); continue; }
        await ctx.db.insert('projectTasks', taskRow(runnerId, next));
        rows++;
        bytes += size;
        out.push({ id: task.id, rev: 1 });
      }
    }
    if (usage?.id && (rows !== usage.rows || bytes !== usage.bytes)) await ctx.db.patch('runnerStorage', usage.id, { taskRows: rows, taskBytes: Math.max(0, bytes) });
    return out;
  },
});
