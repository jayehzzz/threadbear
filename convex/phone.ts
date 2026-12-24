// The phone's API (ios/, thread f5247e5b). Every function takes the phone
// token and throws ConvexError({ kind: "auth" }) for a bad or expired one.
// Queries read the mirror; mutations only ever add a row to `commands`,
// which the owning runner applies (docs/convex-backend.md, section 5) and
// marks done or failed. Nothing here touches a runner directly.
import { ConvexError, v, type Infer } from 'convex/values';
import { action, internalMutation, internalQuery, mutation, query, type MutationCtx, type QueryCtx } from './_generated/server';
import { components, internal } from './_generated/api';
import { AUTH_SECRET, P256DH, endpointProblem } from './webPushEndpoint';
import type { Doc, Id } from './_generated/dataModel';
import { command as commandMachine, queued } from './machines';
import { mailReply, messageButton, noteCard, projectTask, taskActivityItem, taskActivityPage, runnerDefaults, taskBadgeValidator, taskBadgesValidator, agentFinishedValidator, threadFields, usagePool, userPrefsPatch, userPrefsSnapshot, views } from './schema';
import { checkPhoneToken, hasLiveKey, pageLimit, readRunnerOrder, readStarredModels, readUserPrefs, runnerStatsRows, saveRunnerOrder, saveStarredModels, saveUserPrefs, sha256, watchRunnersFor } from './lib';
import { API_VERSION } from './version';
import { carryOnArg } from './relay';
import { pushOff } from './pushHealth';
import { imagesFrom, phoneImage, replyImagesFrom, siteUrl } from './share';
import { commandStorageIds, countTasks, listTaskActivity, recordPhoneActivity, deleteIfUnused, endCommandFiles, eventBodyAnswer, finishedArgs, keptTaskUsage, MAX_FILES_PER_COMMAND, readEventBody, storedTask, takeBounded, taskRow, TASK_READ_BYTES, taskUsage } from './sync';
import { webLinksOnly, docBytes, holdReviewNumbers, holdThreadTimes, isReadableTime } from './runnerAccess';
import { HEADS_MARK } from './projectHeads';
import { describeTaskChanges, listTaskChanges } from '../runner/src/task-changes';
import { badProjectTask, findAskTaskProblem, findTaskChangesProblem, MAX_TASK_BYTES_PER_RUNNER, MAX_TASKS_PER_RUNNER, TASK_AUTO_FIELDS, TASK_DOC_MAX, TASK_NUMBER_MAX, TASK_TEXT_MAX, TASK_TITLE_MAX, taskBytes } from '../runner/src/project-task-limits';
import { findParseViewProblem } from '../runner/src/task-view-limits';
import { notesOf } from './projectNotes';
import { UPLOAD_CLAIM_MS, newClaim } from './uploads';
import {
  artifactAccessRequestItem,
  artifactAccessResolveAction,
  artifactAccessResolveResult,
  listPendingArtifactAccessRequests,
  resolveArtifactAccessRequest as settleArtifactAccessRequest,
} from './artifacts';

// A runner not heard from for this long is offline, and a command with no
// runnerId goes to the main one still online (mainRunner).
const ONLINE_MS = 3 * 60_000;
const DEN_LIMIT = 100;
const MAX_COMMAND_IMAGES = 6;
// A phone video compressed over 10 MB splits into at most this many chunks
// (up to 120 MB at 10 MB a chunk, matching MAX_MOVE_CHUNKS), and one command
// carries at most 24 video chunks in all across its videos (API 114).
export const MAX_VIDEO_CHUNKS = 12;
export const MAX_VIDEO_CHUNKS_PER_COMMAND = 24;
const phoneVideo = v.object({ chunks: v.array(v.id('_storage')), name: v.optional(v.string()) });
// What may wait for one runner (queue): a runner asleep for a night gets a
// few dozen; past these a phone's next one is refused until it takes some.
// Bytes too, as one command can be most of a megabyte, and the runner reads
// them all in one query (sync:pendingCommands).
const WAITING_PER_RUNNER = 200;
const WAITING_BYTES_PER_RUNNER = 8 * 1024 * 1024;
// phone:waiting reads at most this many of a thread's pending sends, and as many taken.
const WAITING_LIMIT = 50;

const row = v.object({ ...threadFields, view: v.union(...views.map((x) => v.literal(x))) });
const message = v.object({ seq: v.number(), role: v.union(v.literal('user'), v.literal('assistant')), text: v.string(), origin: v.optional(v.string()), at: v.string() });
const pageMessage = v.object({ seq: v.number(), role: v.union(v.literal('user'), v.literal('assistant'), v.literal('tool'), v.literal('note')), text: v.string(), origin: v.optional(v.string()), toolKind: v.optional(v.string()), summary: v.optional(v.boolean()), plan: v.optional(v.boolean()), planDecision: v.optional(v.union(v.literal('go'), v.literal('revise'))), turn: v.optional(v.string()), wokeBy: v.optional(v.array(v.object({ kind: v.string(), description: v.string() }))), buttons: v.optional(v.array(messageButton)), answers: v.optional(v.array(v.object({ action: v.string(), answer: v.string() }))), wakeReason: v.optional(v.string()), noteCard: v.optional(noteCard), startedThreadId: v.optional(v.string()), reply: v.optional(mailReply), at: v.string() });
// phone:thread's newest text messages for an old phone, and how far back it
// looks past tool rows for them.
const MESSAGES_SHOWN = 20;
// How much text phone:thread reads of the rows an old phone paged in: a
// page of 50 full-size messages, with room to spare.
const PAGED_BYTES = 4 * 1024 * 1024;
const THREAD_SCAN = 400;
// phone:messages page sizes.
const PAGE_DEFAULT = 50;
// The website (30 rows) and iPhone from 1.0.5 (80 rows) keep their live page
// small and read older rows with beforeSeq in chunks of 200. The live form (no
// beforeSeq) is capped at 200 (PAGE_MAX_LIVE) so iPhone builds before 1.0.5,
// which grew limit as they scrolled back, stop there rather than rereading
// thousands of rows on every new message. Older rows read with beforeSeq stay
// at their chunk size (200, PAGE_MAX_CHUNK).
const PAGE_MAX_LIVE = 200;
const PAGE_MAX_CHUNK = 200;
// Without tools: true, how many tool rows a page may look past for its text
// messages. Most rows are one-line tool rows, so a page stops at this many
// read whatever it found, and says there's more.
const TOOL_ROWS_SKIPPED = 4000;
// And at most this many login notes (role "note"), which no page shows.
const NOTE_ROWS_SKIPPED = 500;
const PAGE_BYTES = 8 * 1024 * 1024;

function strip<T extends { _id: unknown; _creationTime: unknown }>(doc: T): Omit<T, '_id' | '_creationTime'> {
  const { _id, _creationTime, ...rest } = doc;
  return rest;
}

// A thread row as the phone sees it: only the fields `row` lists. The
// mirror keeps fields of its own on the row (pushedAt and pushHeldAt from
// push.ts, and whatever comes next), and returning one fails the query's
// validator, which broke every phone's inbox twice: once for pushedAt on
// 27 Oct, once for pushHeldAt on 29 Oct (a push held back while Mike was
// at the Mac). So the row is picked by the validator's own keys, not
// stripped of the ones known today.
const PHONE_THREAD_KEYS = new Set([...Object.keys(threadFields), 'view']);
type PhoneThread = Infer<typeof row>;
// Which runner a project id is, for apps that look a project up by its id
// alone: the iPhone and Android apps from before API 82 (and any still in
// people's hands), and an open page from before. Ids are each runner's own
// random ones and two runners never share one honestly, so when two do, one
// is copying the other's to dress its threads as that project: the main
// Mac's (its runner row says its heartbeats come with the main key, which
// issuing a runner a key clears, so revoking a key never makes its runner
// the main Mac) is the id's, else the first written. A thread's project is
// shown only when the id is its own runner's, and the list has only the
// id's runner's project, so no order of writes, row from before, or moved
// thread puts another Mac's thread under it (Daybreak 141, cross-lab
// review, 17 Nov 2026). Asked once per id in a query, on small rows
// (projectHeads) once they exist; past OWNER_LOOKUPS ids in one query (a
// runner's threads naming thousands of made-up ids, to take a list past
// Convex's index reads) a ref is dropped, not looked up.
type ProjectOwners = (id: string) => Promise<string | undefined | null>;
const OWNER_LOOKUPS = 1000;

function projectOwners(ctx: QueryCtx): ProjectOwners {
  const seen = new Map<string, Promise<string | undefined | null>>();
  let heads: Promise<boolean> | undefined;
  const owner = async (id: string) => {
    heads ??= ctx.db
      .query('backendMarks')
      .withIndex('by_name', (q) => q.eq('name', HEADS_MARK))
      .first()
      .then((m) => m !== null);
    // One row per runner with the id: as many as there are runners.
    const rows = await ((await heads) ? ctx.db.query('projectHeads').withIndex('by_project_id', (q) => q.eq('id', id)) : ctx.db.query('projects').withIndex('by_project_id', (q) => q.eq('id', id))).collect();
    if (rows.length <= 1) return rows[0]?.runnerId;
    const main = [];
    for (const r of rows) {
      const runner = await ctx.db.query('runners').withIndex('by_runnerId', (q) => q.eq('runnerId', r.runnerId)).unique();
      // The main Mac as mainOwnerRunner reads it.
      if (runner?.byOwner && !(await hasLiveKey(ctx, r.runnerId))) main.push(r);
    }
    return (main.length ? main : rows).sort((a, b) => a._creationTime - b._creationTime)[0]!.runnerId;
  };
  return (id) => {
    let hit = seen.get(id);
    if (!hit) seen.set(id, (hit = seen.size >= OWNER_LOOKUPS ? Promise.resolve(null) : owner(id)));
    return hit;
  };
}

// A thread's projects, only those whose id is its own runner's (projectOwners).
async function ownProjectRefs(out: Record<string, unknown>, runnerId: string, owners: ProjectOwners): Promise<void> {
  const refs = out.projects as { id: string }[] | undefined;
  if (!refs?.length) return;
  const kept = [];
  for (const r of refs) {
    // undefined: no runner has the id, so no app finds a project for it.
    // null: past the lookups a query makes, so it isn't shown.
    const who = await owners(r.id);
    if (who === undefined || who === runnerId) kept.push(r);
  }
  if (kept.length !== refs.length) {
    if (kept.length) out.projects = kept;
    else delete out.projects;
  }
}

async function stripThread(doc: Doc<'threads'>, owners: ProjectOwners): Promise<PhoneThread> {
  const out: Record<string, unknown> = {};
  for (const [k, value] of Object.entries(doc)) if (PHONE_THREAD_KEYS.has(k) && value !== undefined) out[k] = value;
  // Out of its list for a runner key's cap (sync.ts upsertThreads): shown where it belongs.
  if (doc.view === 'overflow') out.view = doc.wantView ?? 'inbox';
  // Times a phone can read, whoever wrote them and whenever.
  holdThreadTimes(out, isReadableTime);
  // Counts a phone turns into an Int, however old the row (Daybreak 109).
  holdReviewNumbers(out);
  await ownProjectRefs(out, doc.runnerId, owners);
  // Web links only, for a row written before upsertThreads dropped the rest
  // (API 82, Daybreak 139), so an older app or an open old page gets none.
  return webLinksOnly(out) as PhoneThread;
}

// apiVersion is the backend's (version.ts), so the app can say "update
// Threadbear on your Mac" when it's talking to a backend older than it needs.
// pushOff: this backend can't send notifications (pushHealth.ts), so the
// phone's Settings says so. An older phone ignores it.
// site: where the website is (CONVEX_SITE_URL), for a shared thread's link,
// <site>/s/<slug>. A self-hosted backend serves it at an address of its own,
// which the phone can't work out from the deployment's; a phone that gets
// none (an older backend) uses a cloud deployment's .convex.site twin.
export const me = query({
  args: { token: v.string() },
  returns: v.object({ name: v.string(), expiresAt: v.string(), apiVersion: v.number(), pushOff: v.optional(v.boolean()), site: v.optional(v.string()) }),
  handler: async (ctx, { token }) => {
    const t = await checkPhoneToken(ctx, token);
    const site = siteUrl();
    return { name: t.name, expiresAt: new Date(t.expiresAt).toISOString(), apiVersion: API_VERSION, ...(pushOff(process.env) ? { pushOff: true } : {}), ...(site ? { site } : {}) };
  },
});

export const runners = query({
  args: { token: v.string() },
  // release to pressure since API 45, for the website's runner page. An older
  // phone ignores them. In Mike's order since API 56 (orderedRunners), with
  // `placed` on the ones he's put in it and `main` on the main Mac: only
  // those are ever a new thread's automatic choice. usagePools and defaults
  // since API 107, for the mobile model picker. parseView (API 159): it reads
  // the website's saved view sentences (phone:parseView); only with
  // taskWorkspace, and absent on a runner from before. agentFinished (API
  // 161): the open tasks an agent says it finished, only with taskWorkspace.
  // taskBadges (API 164): the saved views' badges, only with taskWorkspace;
  // [] says none counts anything, so an app shows no pill, not taskBadge.
  // prStates (API 175): it says what a PR's title and state are (phone:prStates).
  // askTask (API 177): it answers a task's Ask librarian box (phone:askTask),
  // only with taskWorkspace.
  // box (API 166): a virtual runner's box, which runs one thread and starts
  // none, so the apps leave "Start it in a new thread" out of its menus.
  returns: v.array(v.object({ runnerId: v.string(), name: v.string(), box: v.optional(v.boolean()), taskWorkspace: v.optional(v.boolean()), parseView: v.optional(v.boolean()), prStates: v.optional(v.boolean()), askTask: v.optional(v.boolean()), taskBadge: v.optional(taskBadgeValidator), taskBadges: v.optional(taskBadgesValidator), agentFinished: v.optional(agentFinishedValidator), version: v.string(), lastSeenAt: v.string(), draining: v.boolean(), release: v.optional(v.string()), startedAt: v.optional(v.string()), threadCount: v.optional(v.number()), pressure: v.optional(v.string()), placed: v.optional(v.boolean()), main: v.optional(v.boolean()), usagePools: v.optional(v.array(usagePool)), defaults: v.optional(runnerDefaults) })),
  handler: async (ctx, { token }) => {
    await checkPhoneToken(ctx, token);
    const saved = await readRunnerOrder(ctx);
    const runners = await orderedRunners(ctx);
    // `main`: the owner-key Mac a new thread waits for when none of the
    // placed ones is online, so the phone never falls back to just "the
    // first listed", which with no main Mac known is a runner key's.
    const main = await mainOwnerRunner(ctx, runners, false);
    return runners.map((r) => ({ runnerId: r.runnerId, name: r.name, ...(r.box ? { box: true } : {}), ...(r.taskWorkspace ? { taskWorkspace: true } : {}), ...(r.taskWorkspace && r.parseView ? { parseView: true } : {}), ...(r.prStates ? { prStates: true } : {}), ...(r.taskWorkspace && r.askTask ? { askTask: true } : {}), ...(r.taskWorkspace && r.taskBadge ? { taskBadge: r.taskBadge } : {}), ...(r.taskWorkspace && r.taskBadges ? { taskBadges: r.taskBadges } : {}), ...(r.taskWorkspace && r.agentFinished?.length ? { agentFinished: r.agentFinished } : {}), version: r.version, lastSeenAt: new Date(r.lastSeenAt).toISOString(), draining: r.draining, ...(r.release ? { release: r.release } : {}), startedAt: r.startedAt, threadCount: r.threadCount, ...(r.pressure ? { pressure: r.pressure } : {}), ...(saved.includes(r.runnerId) ? { placed: true } : {}), ...(r.runnerId === main ? { main: true } : {}), ...(r.usagePools ? { usagePools: r.usagePools } : {}), ...(r.defaults ? { defaults: r.defaults } : {}) }));
  },
});

// Mike's order for his runners (API 57), from the phone's Settings. The
// phone sends every runner it lists; ids it doesn't know of yet are kept as
// sent, and a runner left out goes after the ones in it.
export const setRunnerOrder = mutation({
  args: { token: v.string(), runnerIds: v.array(v.string()) },
  returns: v.null(),
  handler: async (ctx, { token, runnerIds }) => {
    await checkPhoneToken(ctx, token);
    await saveRunnerOrder(ctx, runnerIds);
    return null;
  },
});

// Models starred in the model picker ("<provider>:<id>", API 116), shared with
// the Mac app. Null until first saved so clients with local stars can seed once.
export const starredModels = query({
  args: { token: v.string() },
  returns: v.union(v.object({ models: v.array(v.string()), rev: v.number() }), v.null()),
  handler: async (ctx, { token }) => {
    await checkPhoneToken(ctx, token);
    return readStarredModels(ctx);
  },
});

export const setStarredModels = mutation({
  args: { token: v.string(), models: v.array(v.string()), onlyIfUnset: v.optional(v.boolean()) },
  returns: v.object({ models: v.array(v.string()), rev: v.number() }),
  handler: async (ctx, { token, models, onlyIfUnset }) => {
    await checkPhoneToken(ctx, token);
    return saveStarredModels(ctx, models, onlyIfUnset);
  },
});

// Cross-device user preferences (API 118): recent slash commands, last-used
// picker picks, accent colour, dictation custom words.
export const userPrefs = query({
  args: { token: v.string() },
  returns: v.union(userPrefsSnapshot, v.null()),
  handler: async (ctx, { token }) => {
    await checkPhoneToken(ctx, token);
    return readUserPrefs(ctx);
  },
});

export const setUserPrefs = mutation({
  args: { token: v.string(), patch: userPrefsPatch, onlyIfUnset: v.optional(v.boolean()) },
  returns: userPrefsSnapshot,
  handler: async (ctx, { token, patch, onlyIfUnset }) => {
    await checkPhoneToken(ctx, token);
    return saveUserPrefs(ctx, patch, onlyIfUnset);
  },
});

// Every runner, in Mike's order: the ones he's placed as he placed them, then
// the rest with the main Mac first (isMain) and the others as they first
// heartbeated. Never by anything a runner says of itself, like its thread
// count, so a runner key can't push itself up the list.
async function orderedRunners(ctx: QueryCtx): Promise<Doc<'runners'>[]> {
  const all: Doc<'runners'>[] = [];
  for await (const r of ctx.db.query('runners')) all.push(r);
  const saved = await readRunnerOrder(ctx);
  const main = await mainOwnerRunner(ctx, all, false);
  const rank = (r: Doc<'runners'>) => {
    const i = saved.indexOf(r.runnerId);
    return i >= 0 ? i : saved.length + (r.runnerId === main ? 0 : 1);
  };
  // Array sort is stable, so ties keep the table's creation order.
  return all.sort((a, b) => rank(a) - rank(b));
}

// Newest activity first. The den is capped at DEN_LIMIT.
export const threads = query({
  args: { token: v.string(), view: v.union(...views.map((x) => v.literal(x))) },
  returns: v.array(row),
  handler: async (ctx, { token, view }) => {
    await checkPhoneToken(ctx, token);
    const q = ctx.db
      .query('threads')
      .withIndex('by_view_activity', (x) => x.eq('view', view))
      .order('desc');
    const rows = view === 'den' ? await q.take(DEN_LIMIT) : await q.collect();
    const owners = projectOwners(ctx);
    return Promise.all(rows.map((t) => stripThread(t, owners)));
  },
});

// A list once, and the time to follow it from with threadsSince (API 43). The
// list re-read whole for every row written was most of the I/O of an open
// phone or browser: about 39 KB a time, hundreds of times an hour.
export const threadsAt = query({
  args: { token: v.string(), view: v.union(...views.map((x) => v.literal(x))) },
  returns: v.object({ rows: v.array(row), at: v.number() }),
  handler: async (ctx, { token, view }) => {
    await checkPhoneToken(ctx, token);
    const q = ctx.db.query('threads').withIndex('by_view_activity', (x) => x.eq('view', view)).order('desc');
    const rows = view === 'den' ? await q.take(DEN_LIMIT) : await q.collect();
    const owners = projectOwners(ctx);
    return { rows: await Promise.all(rows.map((t) => stripThread(t, owners))), at: Date.now() };
  },
});

const SINCE_CAP = 200;
// threadGone rows last a day (pruneOld, which runs every 6 hours), so asking
// from further back than this could miss one: load the list again instead.
const SINCE_OLDEST_MS = 12 * 60 * 60_000;

// Rows written at or after `since`, in any view, and threads gone or out of
// the lists since then. A client merges them into what it has and asks again
// from the newest it heard (less CHANGES_MARGIN_MS in its own code), so each
// run reads only what changed. `more`: too many to send, load the list again.
export const threadsSince = query({
  args: { token: v.string(), since: v.number() },
  returns: v.object({ rows: v.array(v.object({ ...row.fields, updatedMs: v.number() })), gone: v.array(v.string()), more: v.optional(v.boolean()) }),
  handler: async (ctx, { token, since }) => {
    await checkPhoneToken(ctx, token);
    const owners = projectOwners(ctx);
    if (since < Date.now() - SINCE_OLDEST_MS) return { rows: [], gone: [], more: true };
    const docs = await ctx.db.query('threads').withIndex('by_updated', (x) => x.gte('updatedMs', since)).take(SINCE_CAP + 1);
    const goneRows = await ctx.db.query('threadGone').withIndex('by_at', (x) => x.gte('at', since)).take(SINCE_CAP + 1);
    if (docs.length > SINCE_CAP || goneRows.length > SINCE_CAP) return { rows: [], gone: [], more: true };
    const rows = [];
    // An id that's back since it went has a row, which is what's true now.
    const here = new Set(docs.map((d) => d.threadId));
    const gone = goneRows.filter((g) => !here.has(g.threadId)).map((g) => g.threadId);
    for (const d of docs) {
      // Out of its list for a runner key's cap: threads doesn't show it either.
      if (d.view === 'overflow') gone.push(d.threadId);
      else rows.push({ ...(await stripThread(d, owners)), updatedMs: d.updatedMs ?? since });
    }
    return { rows, gone };
  },
});

// Threads with these words (API 16): the phone has only the newest
// DEN_LIMIT of the den, and searches those itself, so this finds the older
// ones. Convex's full-text search matches whole words, the last one as a
// prefix, so "sett" finds "settings". Titles first, then the librarian's
// search words (API 74), then the last reply.
// `everywhere` (API 74, a newer phone, which puts each in its own section):
// threads in any list, and a word said in any message of a thread, after
// those, so "dentist" finds the thread where the agent searched the email
// for one. Without it, archived threads as before.
const SEARCH_LIMIT = 30;
// Messages read for `everywhere`: a long thread can fill this alone, so more
// than SEARCH_LIMIT, while each is a whole row of up to 12 KB.
const SEARCH_MESSAGES = 60;
export const search = query({
  args: { token: v.string(), text: v.string(), everywhere: v.optional(v.boolean()) },
  returns: v.array(row),
  handler: async (ctx, { token, text, everywhere }) => {
    await checkPhoneToken(ctx, token);
    const owners = projectOwners(ctx);
    const words = text.trim();
    if (!words) return [];
    const byField = (index: 'search_title' | 'search_keywords' | 'search_preview', field: 'title' | 'keywords' | 'preview') =>
      ctx.db
        .query('threads')
        .withSearchIndex(index, (q) => (everywhere ? q.search(field, words) : q.search(field, words).eq('view', 'den')))
        .take(SEARCH_LIMIT);
    const found = [...(await byField('search_title', 'title')), ...(await byField('search_keywords', 'keywords')), ...(await byField('search_preview', 'preview'))];
    const seen = new Set<string>();
    const out = [];
    for (const t of found) {
      if (seen.has(t.threadId) || out.length >= SEARCH_LIMIT) continue;
      seen.add(t.threadId);
      out.push(await stripThread(t, owners));
    }
    if (everywhere && out.length < SEARCH_LIMIT) {
      const said = await ctx.db
        .query('messages')
        .withSearchIndex('search_text', (q) => q.search('text', words))
        .take(SEARCH_MESSAGES);
      for (const m of said) {
        // Not a login's note (API 78): the phone doesn't show those, so a
        // thread found by one would have nothing in it to match.
        if (m.role === 'note') continue;
        if (seen.has(m.threadId) || out.length >= SEARCH_LIMIT) continue;
        seen.add(m.threadId);
        const t = await ctx.db
          .query('threads')
          .withIndex('by_threadId', (q) => q.eq('threadId', m.threadId))
          .first();
        if (t) out.push(await stripThread(t, owners));
      }
    }
    return out;
  },
});

// How many threads are hibernating and archived (API 16), for the phone's
// folded headings: it loads those lists only while their section is open,
// so a count here is all it needs the rest of the time. Not capped like
// the den list, so it says the same number as the Mac.
export const counts = query({
  args: { token: v.string() },
  returns: v.object({ hibernating: v.number(), den: v.number() }),
  handler: async (ctx, { token }) => {
    await checkPhoneToken(ctx, token);
    // API 30: a row per runner, kept by the thread writes, rather than
    // reading every hibernating and den thread on every re-run. Counted the
    // old way only until a runner has one.
    const rows = await ctx.db.query('viewCounts').collect();
    if (rows.length) return rows.reduce((a, r) => ({ hibernating: a.hibernating + r.hibernating, den: a.den + r.den }), { hibernating: 0, den: 0 });
    const count = async (view: 'hibernating' | 'den') => {
      let n = 0;
      for await (const _ of ctx.db.query('threads').withIndex('by_view_activity', (x) => x.eq('view', view))) n++;
      return n;
    };
    return { hibernating: await count('hibernating'), den: await count('den') };
  },
});

// The thread's row and, as API 1 had it, its newest MESSAGES_SHOWN text
// messages plus any an old phone paged in. Tool rows are never in it: an app
// built before API 2 can't decode them. Newer clients use phone:messages.
export const thread = query({
  args: { token: v.string(), threadId: v.string() },
  returns: v.object({ thread: row, messages: v.array(message) }),
  handler: async (ctx, { token, threadId }) => {
    await checkPhoneToken(ctx, token);
    const t = await findThread(ctx, threadId);
    const bySeq = new Map<number, { seq: number; role: 'user' | 'assistant'; text: string; origin?: string; at: string }>();
    const add = (m: Doc<'messages'>) => {
      // Nor a login's note (API 78), which only another runner reads.
      if (m.role === 'tool' || m.role === 'note') return;
      bySeq.set(m.seq, { seq: m.seq, role: m.role, text: m.text, ...(m.origin ? { origin: m.origin } : {}), at: m.at });
    };
    // Tool rows sit between the text ones, so this reads back far enough to
    // find the newest text messages without reading the whole thread.
    let text = 0;
    let read = 0;
    for await (const m of ctx.db.query('messages').withIndex('by_thread_seq', (q) => q.eq('threadId', threadId)).order('desc')) {
      if (++read > THREAD_SCAN) break;
      if (m.role === 'tool' || m.role === 'note') continue;
      add(m);
      if (++text >= MESSAGES_SHOWN) break;
    }
    // What an old phone paged in, up to PAGED_BYTES: a runner key can mark
    // its own rows paged, and enough plan rows (80 KB each, API 72) would
    // take the read past Convex's limit and the thread wouldn't open
    // (Codex review, 11 Nov).
    let pagedBytes = 0;
    for await (const m of ctx.db.query('messages').withIndex('by_thread_pagedAt', (q) => q.eq('threadId', threadId).gt('pagedAt', 0))) {
      pagedBytes += m.text.length * 3;
      if (pagedBytes > PAGED_BYTES) break;
      add(m);
    }
    const messages = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
    return { thread: await stripThread(t, projectOwners(ctx)), messages };
  },
});

// Private file copies explicitly shared in a thread. Never exposed by
// share:view, which is also callable by the public link's readers.
export const sharedPreviews = query({
  args: { token: v.string(), threadId: v.string() },
  returns: v.array(v.object({ id: v.string(), name: v.string(), mediaType: v.string(), url: v.string() })),
  handler: async (ctx, { token, threadId }) => {
    await checkPhoneToken(ctx, token);
    await findThread(ctx, threadId);
    if (await ctx.db.query('threadClears').withIndex('by_threadId', (q) => q.eq('threadId', threadId)).first()) return [];
    const rows = await ctx.db.query('sharedPreviews')
      .withIndex('by_thread_seq', (q) => q.eq('threadId', threadId)).take(20);
    const previews = await Promise.all(rows.map(async ({ _id, name, mediaType, storageId }) => {
      const url = await ctx.storage.getUrl(storageId);
      return url ? { id: _id, name, mediaType, url } : null;
    }));
    return previews.filter((preview) => preview !== null);
  },
});

// Just the thread's row (API 37), for a client that reads messages with
// phone:messages. phone:thread re-reads up to THREAD_SCAN messages each time
// one arrives (about 28 KB), which such a client throws away.
export const threadRow = query({
  args: { token: v.string(), threadId: v.string() },
  returns: row,
  handler: async (ctx, { token, threadId }) => {
    await checkPhoneToken(ctx, token);
    return await stripThread(await findThread(ctx, threadId), projectOwners(ctx));
  },
});

// One tool's output, input and diffs, when someone opens it (API 52), from a runner
// with full sync on: never a live query, and never on a shared page. Null: it's kept
// on the runner. Old phones never ask.
export const eventBody = query({
  args: { token: v.string(), threadId: v.string(), seq: v.number() },
  returns: eventBodyAnswer,
  handler: async (ctx, { token, threadId, seq }) => {
    await checkPhoneToken(ctx, token);
    return readEventBody(ctx, threadId, seq);
  },
});

// Asks the thread's runner to upload one picture a tool handed back, for a day
// (API 52). It checks the picture is that tool's, in that thread's media folder.
export const requestPicture = mutation({
  args: { token: v.string(), threadId: v.string(), seq: v.number(), index: v.number() },
  returns: v.id('commands'),
  handler: async (ctx, { token, threadId, seq, index }) => {
    const me = await checkPhoneToken(ctx, token);
    if (!Number.isSafeInteger(seq) || !Number.isSafeInteger(index) || seq < 0 || index < 0 || index > 100) throw new ConvexError({ kind: 'invalid', message: 'no such picture' });
    const t = await ctx.db.query('threads').withIndex('by_threadId', (q) => q.eq('threadId', threadId)).unique();
    if (!t) throw new ConvexError({ kind: 'notFound', message: 'no such thread' });
    return queue(ctx, me.id, t.runnerId, 'picture', threadId, { seq, index });
  },
});

// That picture, once it's up.
export const heldPicture = query({
  args: { token: v.string(), threadId: v.string(), seq: v.number(), index: v.number() },
  returns: v.union(v.null(), v.object({ url: v.string(), mediaType: v.string(), width: v.optional(v.number()), height: v.optional(v.number()) })),
  handler: async (ctx, { token, threadId, seq, index }) => {
    await checkPhoneToken(ctx, token);
    const img = await ctx.db.query('heldPictures').withIndex('by_thread_seq', (q) => q.eq('threadId', threadId).eq('seq', seq).eq('index', index)).first();
    const url = img ? await ctx.storage.getUrl(img.storageId) : null;
    if (!img || !url) return null;
    return { url, mediaType: img.mediaType, ...(img.width ? { width: img.width } : {}), ...(img.height ? { height: img.height } : {}) };
  },
});

// A page of a thread's messages, newest first in the reading but returned
// oldest first: the newest `limit` with no beforeSeq (live, so new messages
// arrive by themselves), or the `limit` before beforeSeq. Tool rows (one line
// each) only with tools: true. hasMore says whether there are older ones.
// Since API 2; reads Convex alone, so it works while the Mac is asleep.
export const messages = query({
  // noImages (API 37): for a client watching phone:images instead, so a new
  // message doesn't read every picture row again.
  // notes (API 79): also the lines a thread writes when its login runs out
  // (role "note"), for an app that draws them. One built before can't read
  // the role, so it's only for the asking.
  args: { token: v.string(), threadId: v.string(), beforeSeq: v.optional(v.number()), limit: v.optional(v.number()), tools: v.optional(v.boolean()), noImages: v.optional(v.boolean()), notes: v.optional(v.boolean()) },
  // images: from the page's first row on (share.ts), a shared thread's
  // uploaded pictures (API 8), so Mike's page shows what the shared one
  // does, and any thread's reply and pinned pictures (API 24).
  returns: v.object({ messages: v.array(pageMessage), hasMore: v.boolean(), images: v.optional(v.array(phoneImage)) }),
  handler: async (ctx, { token, threadId, beforeSeq, limit, tools, noImages, notes: withNotes }) => {
    await checkPhoneToken(ctx, token);
    const want = pageLimit(limit, PAGE_DEFAULT, beforeSeq === undefined ? PAGE_MAX_LIVE : PAGE_MAX_CHUNK);
    const out: { seq: number; role: 'user' | 'assistant' | 'tool' | 'note'; text: string; origin?: string; toolKind?: string; summary?: boolean; turn?: string; buttons?: Doc<'messages'>['buttons']; answers?: Doc<'messages'>['answers']; wakeReason?: string; noteCard?: Doc<'messages'>['noteCard']; startedThreadId?: string; reply?: Doc<'messages'>['reply']; at: string }[] = [];
    const q = ctx.db
      .query('messages')
      .withIndex('by_thread_seq', (x) => (beforeSeq === undefined ? x.eq('threadId', threadId) : x.eq('threadId', threadId).lt('seq', beforeSeq)))
      .order('desc');
    // Read as far as the page needs and no further, and never more than one row
    // past the page and the tool rows it may look past, whatever was asked.
    const most = want + 1 + (tools ? 0 : TOOL_ROWS_SKIPPED);
    let read = 0;
    let bytes = 0;
    let hasMore = false;
    let notes = 0;
    for await (const m of q) {
      // A login's note (API 78) goes only to an app that asks for them
      // (`notes`, API 79): one built before can't read the role. For the
      // rest it's looked past without counting as one of the page's rows:
      // counted, a page asked for under a few notes came back empty saying
      // there was more, with no row to page from (Codex's review, 13 Nov).
      if (m.role === 'note' && !withNotes) {
        if (++notes > NOTE_ROWS_SKIPPED || (bytes += docBytes(m)) > PAGE_BYTES) {
          hasMore = true;
          break;
        }
        continue;
      }
      // And bytes: a page of big rows stops short, saying there's more, rather than going past what a query may read.
      if (++read > most || (bytes += docBytes(m)) > PAGE_BYTES) {
        hasMore = true;
        break;
      }
      if (m.role === 'tool' && !tools) continue;
      if (out.length >= want) {
        hasMore = true;
        break;
      }
      out.push({ seq: m.seq, role: m.role, text: m.text, ...(m.origin ? { origin: m.origin } : {}), ...(m.toolKind ? { toolKind: m.toolKind } : {}), ...(m.summary ? { summary: true } : {}), ...(m.plan ? { plan: true } : {}), ...(m.plan && m.planDecision ? { planDecision: m.planDecision } : {}), ...(m.turn ? { turn: m.turn } : {}), ...(m.wokeBy ? { wokeBy: m.wokeBy } : {}), ...(m.buttons?.length ? { buttons: m.buttons } : {}), ...(m.answers?.length ? { answers: m.answers } : {}), ...(m.origin === 'runner' && m.wakeReason ? { wakeReason: m.wakeReason } : {}), ...(m.role === 'note' && m.noteCard ? { noteCard: m.noteCard } : {}), ...(m.role === 'note' && m.startedThreadId ? { startedThreadId: m.startedThreadId } : {}), ...((m.role === 'note' || (m.role === 'user' && m.origin === 'runner')) && m.reply ? { reply: m.reply } : {}), at: m.at });
    }
    out.reverse();
    const from = hasMore || beforeSeq !== undefined ? out[0]?.seq ?? 0 : 0;
    // The page's pictures only: an older page's stop where the next page starts.
    const images = tools && !noImages && out.length ? [...(await imagesFrom(ctx, threadId, from, beforeSeq)), ...(await replyImagesFrom(ctx, threadId, from, beforeSeq))] : [];
    return { messages: out, hasMore, ...(images.length ? { images } : {}) };
  },
});

// A thread's pictures from a seq on (API 37), live, on their own: a picture can
// finish uploading after the row it belongs to has left a client's live tail,
// and this re-runs only when a picture row changes.
export const images = query({
  args: { token: v.string(), threadId: v.string(), from: v.number() },
  returns: v.array(phoneImage),
  handler: async (ctx, { token, threadId, from }) => {
    await checkPhoneToken(ctx, token);
    if (!Number.isFinite(from)) throw new ConvexError({ kind: 'invalid', message: 'from must be a number' });
    return [...(await imagesFrom(ctx, threadId, from)), ...(await replyImagesFrom(ctx, threadId, from))];
  },
});

export const command = query({
  args: { token: v.string(), commandId: v.id('commands') },
  // result (API 62): a slashCommands command's answer, the thread's list;
  // (API 86) a designReviews command's, as JSON text; (API 159) a parseView
  // command's, tasks.parseView's reply { view?, unused, reason?, changed? };
  // (API 175) a prStates command's, [{ url, state, title? }].
  returns: v.object({ state: v.union(v.literal('pending'), v.literal('taken'), v.literal('done'), v.literal('failed')), note: v.optional(v.string()), threadId: v.optional(v.string()), result: v.optional(v.any()) }),
  handler: async (ctx, { token, commandId }) => {
    await checkPhoneToken(ctx, token);
    const c = await ctx.db.get(commandId);
    if (!c) throw new ConvexError({ kind: 'notFound', message: 'no such command' });
    let result: unknown;
    // A design review (API 86) goes as the runner's JSON text, for the phone
    // to parse: its notes are keyed by option id, which can be any text, and
    // Convex refuses an object key that isn't plain ASCII or starts with "$".
    if (c.kind === 'designReviews' && c.result) result = c.result;
    else if ((c.kind === 'slashCommands' || c.kind === 'parseView' || c.kind === 'prStates' || c.kind === 'askTask') && c.result) {
      try {
        result = JSON.parse(c.result);
      } catch {
        result = undefined;
      }
    }
    return { state: c.state, ...(c.note ? { note: c.note } : {}), ...(c.resultThreadId ? { threadId: c.resultThreadId } : {}), ...(result !== undefined ? { result } : {}) };
  },
});

// A project as the phone shows it. `icon` (API 5) is the Mac's ProjectIcon
// with the picture as a URL into file storage (sync.ts, project icons)
// instead of a path on the Mac; absent from a runner before API 5.
const projectRow = v.object({
  runnerId: v.string(),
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
  icon: v.optional(v.object({ symbol: v.optional(v.string()), url: v.optional(v.string()), by: v.string() })),
});

// A project's picture as a URL, in place of the name the runner gave it.
async function iconOf(ctx: QueryCtx, p: { runnerId: string; id: string; icon?: { symbol?: string; picture?: string; by: string } }) {
  if (!p.icon) return {};
  let url: string | undefined;
  if (p.icon.picture) {
    const stored = await ctx.db
      .query('projectIcons')
      .withIndex('by_runner_project', (q) => q.eq('runnerId', p.runnerId).eq('projectId', p.id))
      .unique();
    url = (stored && (await ctx.storage.getUrl(stored.storageId))) ?? undefined;
  }
  return { icon: { ...(p.icon.symbol ? { symbol: p.icon.symbol } : {}), ...(url ? { url } : {}), by: p.icon.by } };
}

// The list, from projectHeads (API 48): goals, state, notes and folders come
// back empty, and phone:project has them. The iPhone follows this all the time
// and has only ever read the id, title, archived and icon, so apps already out
// there get the saving too; reading `projects` cost about 200 KB a run for
// Mike's 79, nearly all of it notes.
export const projects = query({
  args: { token: v.string(), archived: v.optional(v.boolean()) },
  returns: v.array(projectRow),
  handler: async (ctx, { token, archived }) => {
    await checkPhoneToken(ctx, token);
    const out = [];
    // `projects` only until the first heartbeat on this backend has copied them.
    const ready = await ctx.db.query('backendMarks').withIndex('by_name', (q) => q.eq('name', HEADS_MARK)).first();
    // An id two runners have: only its own runner's (projectOwners), counted
    // archived ones too, so hiding the main Mac's archived one doesn't leave
    // the other runner's looking like the only one.
    const count = new Map<string, number>();
    for await (const p of ready ? ctx.db.query('projectHeads') : ctx.db.query('projects')) {
      count.set(p.id, (count.get(p.id) ?? 0) + 1);
      if (p.archived && !archived) continue;
      const { runnerId, id, title, createdBy, createdAt, updatedAt, threadCount, lastActivityAt } = p;
      out.push({ runnerId, id, title, createdBy, archived: p.archived, createdAt, updatedAt, threadCount, ...(lastActivityAt !== undefined ? { lastActivityAt } : {}), folders: [], goals: '', state: '', notes: '', ...(await iconOf(ctx, p)) });
    }
    const owners = projectOwners(ctx);
    const kept = [];
    for (const p of out) if (count.get(p.id) === 1 || (await owners(p.id)) === p.runnerId) kept.push(p);
    return kept.sort((a, b) => (b.lastActivityAt ?? b.updatedAt).localeCompare(a.lastActivityAt ?? a.updatedAt));
  },
});

// Which projects' goals or state have these words, for the website's search box
// (API 48). The list doesn't carry those, so this reads the big rows, and only
// while someone has typed something. Ids only: the list has the rest.
export const projectSearch = query({
  args: { token: v.string(), text: v.string() },
  returns: v.array(v.object({ runnerId: v.string(), id: v.string() })),
  handler: async (ctx, { token, text }) => {
    await checkPhoneToken(ctx, token);
    const q = text.trim().toLowerCase();
    if (!q) return [];
    const out = [];
    for await (const p of ctx.db.query('projects')) {
      if ([p.goals, p.state].some((x) => x.toLowerCase().includes(q))) out.push({ runnerId: p.runnerId, id: p.id });
    }
    return out;
  },
});

// One project whole, for its page (API 48). Reads only that project's row, so
// it re-runs only when that project changes.
export const project = query({
  args: { token: v.string(), runnerId: v.string(), id: v.string() },
  returns: v.union(projectRow, v.null()),
  handler: async (ctx, { token, runnerId, id }) => {
    await checkPhoneToken(ctx, token);
    const p = await ctx.db.query('projects').withIndex('by_runner_id', (q) => q.eq('runnerId', runnerId).eq('id', id)).unique();
    if (!p) return null;
    const { icon: _icon, ...rest } = strip(p);
    return { ...rest, notes: await notesOf(ctx, p), ...(await iconOf(ctx, p)) };
  },
});

// A project's threads, archived ones too (API 40), through projectThreads,
// so it reads only this project's rows rather than every thread. It takes
// the ones that joined the project last, then puts those in order of
// activity (links don't carry it; schema.ts). The website asks for more by
// raising limit, as phone:messages.
const PROJECT_THREADS_MAX = 1000;
// A project is its runner's: (runnerId, projectId), never the bare id, which
// another runner could use for its own (Daybreak finding 141). A page from
// before API 82 asks without runnerId and gets nothing, not every runner's.
export const projectThreads = query({
  args: { token: v.string(), runnerId: v.optional(v.string()), projectId: v.string(), limit: v.optional(v.number()) },
  returns: v.array(row),
  handler: async (ctx, { token, runnerId, projectId, limit }) => {
    await checkPhoneToken(ctx, token);
    const owners = projectOwners(ctx);
    const n = pageLimit(limit, PAGE_DEFAULT, PROJECT_THREADS_MAX);
    if (runnerId === undefined) return [];
    const links = await ctx.db
      .query('projectThreads')
      .withIndex('by_runner_project', (q) => q.eq('runnerId', runnerId).eq('projectId', projectId))
      .order('desc')
      .take(n);
    const out = [];
    for (const l of links) {
      const t = await ctx.db
        .query('threads')
        .withIndex('by_threadId', (q) => q.eq('threadId', l.threadId))
        .unique();
      // Only while the thread is still that runner's: a thread moved to
      // another Mac isn't in its old Mac's project (moves.ts moveClaim).
      if (t && t.runnerId === runnerId) out.push(await stripThread(t, owners));
    }
    return out.sort((a, b) => b.lastActivityMs - a.lastActivityMs);
  },
});

// A project's tasks and open questions (API 124; docs/protocol/projects.md,
// "Tasks"), for the iPhone's project sheet and the website's project page:
// open ones, and closed ones from the last 30 days, as the Mac shows them.
const TASKS_CLOSED_SHOWN_MS = 30 * 24 * 3600_000;
const PROJECT_TASKS_MAX = 500;
async function hasTaskWorkspace(ctx: QueryCtx, runnerId: string) {
  return !!(await ctx.db.query('taskWorkspaces').withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId)).unique());
}

async function requireTaskWorkspace(ctx: QueryCtx, runnerId: string) {
  if (!(await hasTaskWorkspace(ctx, runnerId))) throw new ConvexError({ kind: 'badArgs', message: 'Tasks is off on that runner.' });
}

// Keep open work ahead of closed history under the same read budget as
// sync:projectTasks. Index order puts tasks without closedAt first.
async function listWorkspaceTasks(ctx: QueryCtx, runnerId: string) {
  const since = new Date(Date.now() - TASKS_CLOSED_SHOWN_MS).toISOString();
  const open = await takeBounded(ctx.db.query('projectTasks').withIndex('by_runner_closedAt', (q) => q.eq('runnerId', runnerId).eq('closedAt', undefined)), MAX_TASKS_PER_RUNNER, TASK_READ_BYTES);
  if (!open.all || open.page.length === MAX_TASKS_PER_RUNNER || open.bytes >= TASK_READ_BYTES) return open.page.map(storedTask);
  const recent = await takeBounded(ctx.db.query('projectTasks').withIndex('by_runner_closedAt', (q) => q.eq('runnerId', runnerId).gte('closedAt', since)).order('desc'), MAX_TASKS_PER_RUNNER - open.page.length, TASK_READ_BYTES, open.bytes);
  return [...open.page, ...recent.page].map(storedTask);
}

export const allTasks = query({
  args: { token: v.string(), runnerId: v.string() },
  returns: v.array(projectTask),
  handler: async (ctx, { token, runnerId }) => {
    await checkPhoneToken(ctx, token);
    return (await hasTaskWorkspace(ctx, runnerId)) ? listWorkspaceTasks(ctx, runnerId) : [];
  },
});

export const taskActivity = query({
  args: { token: v.string(), runnerId: v.string(), taskId: v.string(), before: v.optional(v.string()) },
  returns: taskActivityPage,
  handler: async (ctx, { token, runnerId, taskId, before }) => {
    await checkPhoneToken(ctx, token);
    if (!(await hasTaskWorkspace(ctx, runnerId))) return { items: [] };
    return listTaskActivity(ctx, runnerId, taskId, undefined, before);
  },
});

export const commentTask = mutation({
  args: { token: v.string(), runnerId: v.string(), taskId: v.string(), body: v.string() },
  returns: taskActivityItem,
  handler: async (ctx, { token, runnerId, taskId, body }) => {
    const me = await checkPhoneToken(ctx, token);
    await requireTaskWorkspace(ctx, runnerId);
    const limits = limitKeys('taskComment', me.id, TASK_ADD_LIMITS);
    await withinLimits(ctx, limits, 'Too many comments');
    const task = await ctx.db.query('projectTasks').withIndex('by_runner_id', (q) => q.eq('runnerId', runnerId).eq('id', taskId)).unique();
    if (!task) throw new ConvexError({ kind: 'notFound', message: 'That task is gone.' });
    const item = await recordPhoneActivity(ctx, runnerId, taskId, 'comment', body);
    await countLimits(ctx, limits);
    return item;
  },
});

export const projectTasks = query({
  args: { token: v.string(), runnerId: v.string(), projectId: v.string() },
  returns: v.array(projectTask),
  handler: async (ctx, { token, runnerId, projectId }) => {
    await checkPhoneToken(ctx, token);
    if (await hasTaskWorkspace(ctx, runnerId)) {
      const tasks = await listWorkspaceTasks(ctx, runnerId);
      return tasks.filter((t) => (t.projectIds ?? [t.projectId]).includes(projectId)).slice(0, PROJECT_TASKS_MAX).sort((a, b) => a.order - b.order || a.number - b.number);
    }
    // Read open tasks first (closedAt === undefined) so hundreds of older
    // closed tasks can never push open ones past PROJECT_TASKS_MAX, then fill
    // the remaining budget with tasks closed in the last 30 days, newest first.
    const open = await takeBounded(
      ctx.db
        .query('projectTasks')
        .withIndex('by_runner_project_closedAt', (q) => q.eq('runnerId', runnerId).eq('projectId', projectId).eq('closedAt', undefined)),
      PROJECT_TASKS_MAX,
      TASK_READ_BYTES,
    );
    const now = Date.now();
    const since = now - TASKS_CLOSED_SHOWN_MS;
    const remainingRows = PROJECT_TASKS_MAX - open.page.length;
    const closed =
      remainingRows > 0 && open.bytes < TASK_READ_BYTES
        ? (
            await takeBounded(
              ctx.db
                .query('projectTasks')
                .withIndex('by_runner_project_closedAt', (q) =>
                  q
                    .eq('runnerId', runnerId)
                    .eq('projectId', projectId)
                    .gte('closedAt', new Date(since - 24 * 3600_000).toISOString())
                    .lte('closedAt', new Date(now + 24 * 3600_000).toISOString()),
                )
                .order('desc'),
              remainingRows,
              TASK_READ_BYTES,
              open.bytes,
            )
          ).page.filter((t) => !t.closedAt || Date.parse(t.closedAt) >= since)
        : [];
    return [...open.page, ...closed]
      .map(storedTask)
      .sort((a, b) => a.order - b.order || a.number - b.number);
  },
});

// Ticks a task or question off, or opens it again (API 124). Written here
// rather than through the runner, so it lands while the Mac sleeps; the
// runner follows the table and takes the change (project-tasks-store.ts).
// `rev` is the one the phone showed: a task changed elsewhere since answers
// null, and the phone shows the newer one.
export const setTaskState = mutation({
  args: { token: v.string(), runnerId: v.string(), taskId: v.string(), rev: v.number(), state: v.union(v.literal('todo'), v.literal('done')) },
  returns: v.union(v.object({ rev: v.number() }), v.null()),
  handler: async (ctx, { token, runnerId, taskId, rev, state }) => {
    const me = await checkPhoneToken(ctx, token);
    const row = await ctx.db.query('projectTasks').withIndex('by_runner_id', (q) => q.eq('runnerId', runnerId).eq('id', taskId)).unique();
    if (!row) throw new ConvexError({ kind: 'notFound', message: 'That task is gone.' });
    if (row.rev !== rev) return null;
    if (row.state === state) return { rev };
    const now = new Date().toISOString();
    const { closedAt: _c, ...rest } = storedTask(row);
    const after = { ...rest, state, updatedAt: now, ...(state === 'done' ? { closedAt: now } : {}), rev: rev + 1 };
    // Its runner's count of task bytes (sync.ts taskUsage) keeps up.
    const grew = taskBytes(after) - taskBytes(storedTask(row));
    if (await hasTaskWorkspace(ctx, runnerId)) {
      const limits = limitKeys('taskState', me.id, SEND_LIMITS);
      await withinLimits(ctx, limits, 'Too many task changes');
      await recordPhoneActivity(ctx, runnerId, taskId, 'updated', state === 'done' ? 'Marked done' : 'Reopened');
      await countLimits(ctx, limits);
    }
    await ctx.db.replace('projectTasks', row._id, taskRow(runnerId, after));
    await countTasks(ctx, runnerId, 0, grew);
    return { rev: rev + 1 };
  },
});

// Changes a task from the phone's Tasks screen (API 155): any of its state,
// list, priority, due date, projects, tags, title and details, from the `rev`
// the phone showed, written here as setTaskState is and made as the runner's
// tasks.update makes it (project-tasks-store.ts update), so the row the
// runner adopts is one it could have written: a null clears a field, a blank
// list or details is none, closing sets closedAt and reopening takes it off,
// dropping drops the open tasks under it, and its history says it in the
// runner's words (task-changes.ts), one entry a task. A field picked here
// leaves the row's `autoFill`, so the runner's model doesn't fill it over
// Mike's choice. Projects and tags need Tasks on, as on the Mac. Answers the
// new rev, the same rev when nothing changes (nothing written, nothing
// counted), or null when the task changed elsewhere since.
const taskPatch = v.object({
  state: v.optional(v.union(v.literal('todo'), v.literal('doing'), v.literal('waiting'), v.literal('done'), v.literal('dropped'))),
  list: v.optional(v.union(v.string(), v.null())),
  priority: v.optional(v.union(v.literal('urgent'), v.literal('high'), v.literal('medium'), v.literal('low'), v.null())),
  due: v.optional(v.union(v.string(), v.null())),
  projectIds: v.optional(v.array(v.string())),
  tags: v.optional(v.array(v.string())),
  title: v.optional(v.string()),
  details: v.optional(v.union(v.string(), v.null())),
});
type TaskPatch = Infer<typeof taskPatch>;
type StoredTask = ReturnType<typeof storedTask>;

export const updateTask = mutation({
  args: { token: v.string(), runnerId: v.string(), taskId: v.string(), rev: v.number(), patch: taskPatch },
  returns: v.union(v.object({ rev: v.number() }), v.null()),
  handler: async (ctx, { token, runnerId, taskId, rev, patch }) => {
    const me = await checkPhoneToken(ctx, token);
    const row = await ctx.db.query('projectTasks').withIndex('by_runner_id', (q) => q.eq('runnerId', runnerId).eq('id', taskId)).unique();
    if (!row) throw new ConvexError({ kind: 'notFound', message: 'That task is gone.' });
    if (row.rev !== rev) return null;
    const workspace = await hasTaskWorkspace(ctx, runnerId);
    if ((patch.projectIds !== undefined || patch.tags !== undefined) && !workspace) throw new ConvexError({ kind: 'badArgs', message: 'Tasks is off on that runner.' });
    const before = storedTask(row);
    const now = new Date().toISOString();
    const after = patchedTask(before, patch, now);
    const problem = badProjectTask(after);
    if (problem) throw new ConvexError({ kind: 'badArgs', message: problem });
    for (const id of patch.projectIds !== undefined ? (after.projectIds ?? []) : []) {
      const project = await ctx.db.query('projects').withIndex('by_runner_id', (q) => q.eq('runnerId', runnerId).eq('id', id)).unique();
      if (!project) throw new ConvexError({ kind: 'notFound', message: 'That project is gone.' });
    }
    if (sameTask(after, before)) return { rev };
    const changes: [Doc<'projectTasks'>, StoredTask][] = [[row, { ...after, updatedAt: now, rev: rev + 1 }]];
    if (after.state === 'dropped' && before.state !== 'dropped') {
      for (const kid of await listOpenDescendants(ctx, row)) changes.push([kid, { ...storedTask(kid), state: 'dropped', closedAt: now, updatedAt: now, rev: kid.rev + 1 }]);
    }
    for (const [, next] of changes.slice(1)) {
      const late = badProjectTask(next);
      if (late) throw new ConvexError({ kind: 'badArgs', message: `A task under it: ${late}` });
    }
    // History and its limits only with Tasks on, as setTaskState.
    const limits = workspace ? limitKeys('taskState', me.id, SEND_LIMITS) : [];
    if (workspace) await withinLimits(ctx, limits, 'Too many task changes');
    let grew = 0;
    for (const [was, next] of changes) {
      const said = listTaskChanges(next, storedTask(was));
      if (workspace && said.length) await recordPhoneActivity(ctx, runnerId, next.id, 'updated', describeTaskChanges(said));
      grew += taskBytes(next) - taskBytes(storedTask(was));
      await ctx.db.replace('projectTasks', was._id, taskRow(runnerId, next));
    }
    if (workspace) await countLimits(ctx, limits);
    // Its runner's count of task bytes (sync.ts taskUsage) keeps up.
    await countTasks(ctx, runnerId, 0, grew);
    return { rev: rev + 1 };
  },
});

// The task as tasks.update leaves it for the same fields (project-tasks-store.ts
// update, applyOptional, applyWorkspaceFields), without its new rev and time.
function patchedTask(task: StoredTask, patch: TaskPatch, now: string): StoredTask {
  const out: StoredTask = { ...task };
  const put = <K extends 'list' | 'priority' | 'due' | 'details'>(key: K, value: StoredTask[K] | undefined) => {
    if (value === undefined) delete out[key];
    else out[key] = value;
  };
  if (patch.title !== undefined) {
    const title = patch.title.replace(/\s+/g, ' ').trim().replace(/\.$/, '');
    if (!title) throw new ConvexError({ kind: 'badArgs', message: 'A task needs a title.' });
    if (title.length > TASK_TITLE_MAX) throw new ConvexError({ kind: 'badArgs', message: `Keep the title to ${TASK_TITLE_MAX} characters or fewer.` });
    out.title = title;
  }
  if (patch.details !== undefined) {
    if (patch.details !== null && patch.details.length > TASK_TEXT_MAX) throw new ConvexError({ kind: 'badArgs', message: `Keep the details to ${TASK_TEXT_MAX.toLocaleString('en')} characters or fewer.` });
    put('details', patch.details?.trim() ? patch.details : undefined);
  }
  if (patch.due !== undefined) {
    if (patch.due !== null && badDue(patch.due)) throw new ConvexError({ kind: 'badArgs', message: 'due must be a date as YYYY-MM-DD.' });
    put('due', patch.due ?? undefined);
  }
  if (patch.list !== undefined) put('list', patch.list?.replace(/\s+/g, ' ').trim() || undefined);
  if (patch.priority !== undefined) put('priority', patch.priority ?? undefined);
  if (patch.projectIds !== undefined) out.projectIds = [...new Set(patch.projectIds)];
  if (patch.tags !== undefined) out.tags = [...new Set(patch.tags.map((tag) => tag.trim()).filter(Boolean))];
  if (patch.state !== undefined && patch.state !== task.state) {
    out.state = patch.state;
    if (patch.state === 'done' || patch.state === 'dropped') out.closedAt = now;
    else delete out.closedAt;
  }
  // What's picked by hand is Mike's: the runner's model leaves it.
  const picked = new Set<string>([
    ...(patch.title !== undefined ? ['title'] : []),
    ...(patch.list !== undefined ? ['list'] : []),
    ...(patch.priority !== undefined ? ['priority'] : []),
    ...(patch.projectIds !== undefined ? ['projects'] : []),
    ...(patch.tags !== undefined ? ['tags'] : []),
    ...(patch.due !== undefined ? ['due'] : []),
  ]);
  if (task.autoFill) {
    const left = task.autoFill.filter((f) => !picked.has(f));
    if (left.length) out.autoFill = left;
    else delete out.autoFill;
  }
  return out;
}

// Whether two tasks (or two of their fields) hold the same, whatever order their keys are in.
function sameTask(a: unknown, b: unknown): boolean {
  const sorted = (x: unknown): unknown => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).filter(([, v]) => v !== undefined).sort(([k], [l]) => (k < l ? -1 : 1)).map(([k, v]) => [k, sorted(v)])) : Array.isArray(x) ? x.map(sorted) : x);
  return JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
}

// The open tasks anywhere under one, through closed ones too, as the runner
// finds them (project-tasks-store.ts descendants): a subtask is always in
// its parent's project, so that project's tasks, read as addTask reads them.
async function listOpenDescendants(ctx: QueryCtx, task: Doc<'projectTasks'>): Promise<Doc<'projectTasks'>[]> {
  const { page: rows } = await takeBounded(
    ctx.db.query('projectTasks').withIndex('by_runner_project_closedAt', (q) => q.eq('runnerId', task.runnerId).eq('projectId', task.projectId)),
    PROJECT_TASKS_MAX * 8,
    TASK_READ_BYTES,
  );
  const out: Doc<'projectTasks'>[] = [];
  const seen = new Set([task.id]);
  const walk = (parentId: string) => {
    for (const t of rows) {
      if (t.parentId !== parentId || seen.has(t.id)) continue;
      seen.add(t.id);
      if (t.state !== 'done' && t.state !== 'dropped') out.push(t);
      walk(t.id);
    }
  };
  walk(task.id);
  return out;
}

// Tasks added by hand from a phone or browser (Daybreak 247's follow-up): a
// stale or stolen sign-in could otherwise add rows without end, as a runner's
// cap (MAX_TASKS_PER_RUNNER) never refused Mike's own. Now each add counts,
// before anything is read or written, per sign-in (30 every ten minutes, 200
// a day) and deployment-wide (60 every ten minutes, 400 a day), in the same
// fixed-window counters hosted pages use (the artifactData component's
// writeLimits, pruned hourly); typing tasks in by hand stays far inside them.
// And a runner already at twice its cap in rows or bytes takes no more from
// anyone: over the cap but under that, Mike's still go in, as before. That's
// from its kept counts (runnerStorage, sync.ts countTasks), which every writer
// keeps up. A runner without them yet (the main key's never makes them) has
// them counted by a job of their own after its first add here (countTasksOf),
// not in this mutation, which reads the project's tasks already. Counts
// marked full started at the cap, so a runner past it before the counts
// still takes at most another cap's worth.
const TASK_MINUTE = 60_000;
export const TASK_ADD_LIMITS = {
  signIn: [{ max: 30, windowMs: 10 * TASK_MINUTE }, { max: 200, windowMs: 24 * 60 * TASK_MINUTE }],
  everyone: [{ max: 60, windowMs: 10 * TASK_MINUTE }, { max: 400, windowMs: 24 * 60 * TASK_MINUTE }],
} as const;
export const TASK_HARD_CAP = { rows: 2 * MAX_TASKS_PER_RUNNER, bytes: 2 * MAX_TASK_BYTES_PER_RUNNER };
const TOO_MANY_TASKS = { kind: 'full', message: 'That runner has far too many tasks stored already: add this one on that Mac instead.' } as const;

// Commands a phone or browser sends a runner (Daybreak 247's follow-up):
// every one queue() makes, whatever it asks for (a message, an answer, a
// button, a new thread, an archive), counts per sign-in (200 every ten
// minutes, 2,000 a day) and deployment-wide (600 and 6,000), so a stale or
// stolen sign-in can't fill `commands` (and the machines' history) however
// fast its runner takes them, or by sending and cancelling while it sleeps.
// A send later cancelled still counted. A markSeen covered by one already
// there makes nothing, so it doesn't count. Past a limit queue() throws
// before it reads or writes anything else.
export const SEND_LIMITS = {
  signIn: [{ max: 200, windowMs: 10 * TASK_MINUTE }, { max: 2000, windowMs: 24 * 60 * TASK_MINUTE }],
  everyone: [{ max: 600, windowMs: 10 * TASK_MINUTE }, { max: 6000, windowMs: 24 * 60 * TASK_MINUTE }],
} as const;
// Photo and video upload URLs have their own per-sign-in allowance
// (PHONE_UPLOADS, counted from phoneUploads); this is the deployment's.
export const UPLOAD_LIMITS_EVERYONE = [{ max: 180, windowMs: 60 * TASK_MINUTE }, { max: 900, windowMs: 24 * 60 * TASK_MINUTE }] as const;
// A sign-in's new push registrations (a new address, or one taken over from
// another pairing); refreshing its own is free. Each pushes out its oldest
// past MAX_DEVICES_PER_TOKEN, so this bounds the churn, not the rows.
export const DEVICE_LIMITS = {
  signIn: [{ max: 20, windowMs: 24 * 60 * TASK_MINUTE }],
  everyone: [{ max: 100, windowMs: 24 * 60 * TASK_MINUTE }],
} as const;

type WindowLimit = { readonly max: number; readonly windowMs: number };
type CountedLimit = { key: string; max: number; windowMs: number };
function limitKeys(name: string, tokenId: Id<'tokens'> | null, spec: { signIn?: readonly WindowLimit[]; everyone: readonly WindowLimit[] }): CountedLimit[] {
  return [
    ...(tokenId ? (spec.signIn ?? []).map((l) => ({ key: `${name}:signIn:${l.windowMs}:${tokenId}`, max: l.max, windowMs: l.windowMs })) : []),
    ...spec.everyone.map((l) => ({ key: `${name}:everyone:${l.windowMs}`, max: l.max, windowMs: l.windowMs })),
  ];
}
const taskAddLimits = (tokenId: Id<'tokens'>) => limitKeys('task', tokenId, TASK_ADD_LIMITS);

// Throws `rateLimited` ("<what> for now. Try again in N minutes.") past any of
// these limits; reads only their counters. countLimits counts one, once the
// thing has been done, in the same transaction.
async function withinLimits(ctx: MutationCtx, limits: CountedLimit[], what: string): Promise<void> {
  const room = await ctx.runMutation(components.artifactData.lib.checkWrite, { limits });
  if (!room.ok) throw new ConvexError({ kind: 'rateLimited', message: `${what} for now. Try again in ${waitText(room.retryAfterMs)}.` });
}
async function countLimits(ctx: MutationCtx, limits: CountedLimit[]): Promise<void> {
  await ctx.runMutation(components.artifactData.lib.countWrite, { limits });
}

function waitText(ms: number): string {
  const minutes = Math.max(1, Math.ceil(ms / TASK_MINUTE));
  const hours = Math.ceil(minutes / 60);
  return minutes === 1 ? 'a minute' : minutes < 60 ? `${minutes} minutes` : hours === 1 ? 'an hour' : `${hours} hours`;
}

// A runner's task counts, made once in a job of their own (createTask).
export const countTasksOf = internalMutation({
  args: { runnerId: v.string() },
  returns: v.null(),
  handler: async (ctx, { runnerId }) => {
    if (!(await keptTaskUsage(ctx, runnerId))) await taskUsage(ctx, runnerId);
    return null;
  },
});

// Adds a task or question to a project from the website or the phone (API 125),
// at the end of its list (or its parent's), as Mike's. Written here like
// setTaskState; the runner follows the table and takes it. A runner adding
// one at the same moment could give the same #number; each keeps its own id.
// Limited as TASK_ADD_LIMITS says; a refused one throws, so writes nothing.
// API 147: `details`, and `threadId`, the thread a Done card's follow-up was
// saved from. That thread marks the created activity only, not threadIds,
// as the desktop's Save as task leaves it (docs/protocol/projects.md).
// API 153: the New task box's `autoFields`, kept on the row as `autoFill` for
// the runner's model to fill in (as tasks.create's), and the fields picked
// by hand, `list`, `priority`, `due` and `kind`. Only on a capture, as tags.
export const createTask = mutation({
  args: {
    token: v.string(),
    runnerId: v.string(),
    projectId: v.string(),
    projectIds: v.optional(v.array(v.string())),
    tags: v.optional(v.array(v.string())),
    title: v.string(),
    type: v.optional(v.union(v.literal('task'), v.literal('question'))),
    parentId: v.optional(v.string()),
    details: v.optional(v.string()),
    threadId: v.optional(v.string()),
    autoFields: v.optional(v.array(v.string())),
    list: v.optional(v.string()),
    priority: v.optional(v.union(v.literal('urgent'), v.literal('high'), v.literal('medium'), v.literal('low'))),
    due: v.optional(v.string()),
    kind: v.optional(v.union(v.literal('feature'), v.literal('bug'), v.literal('chore'))),
  },
  returns: projectTask,
  handler: async (ctx, { token, ...task }) => {
    const me = await checkPhoneToken(ctx, token);
    return await addTask(ctx, taskAddLimits(me.id), task);
  },
});

// What a shortcut's task leaves to the runner's model, besides a title.
const CAPTURE_AUTO_FIELDS = ['list', 'priority', 'tags', 'due', 'kind'];

// A task one of Mike's own shortcuts adds (POST /tasks/add, taskCapture.ts),
// once its key has been checked: always unfiled, in Backlog, as Mike's. Its
// adds count against the key's own limits (`keyId`, from its hash, so a new
// key starts afresh), the same size as a sign-in's, and the deployment's,
// beside the phones'. A dictated title too long for one keeps all its words
// in the details, as the New task box does, under the start of them.
export const captureTask = internalMutation({
  args: { runnerId: v.string(), keyId: v.string(), title: v.string(), details: v.optional(v.string()) },
  returns: projectTask,
  handler: async (ctx, { runnerId, keyId, title, details }) => {
    const limits = [...TASK_ADD_LIMITS.signIn.map((l) => ({ key: `taskCapture:${l.windowMs}:${keyId}`, max: l.max, windowMs: l.windowMs })), ...limitKeys('task', null, TASK_ADD_LIMITS)];
    const fitted = fitTitle(title, details);
    // The runner's model fills the rest in, as for the New task box
    // (task-autofill.ts), but never a project: a shortcut's task stays
    // unfiled. A new title only for one cut short here, whose details then
    // hold all of it; a short one is Mike's own words.
    const autoFields = [...(fitted.title !== title ? ['title'] : []), ...CAPTURE_AUTO_FIELDS];
    return await addTask(ctx, limits, { runnerId, projectId: 'unfiled', projectIds: [], ...fitted, autoFields });
  },
});

export function fitTitle(title: string, details: string | undefined): { title: string; details?: string } {
  const words = title.replace(/\s+/g, ' ').trim();
  if (words.length <= TASK_TITLE_MAX) return { title, ...(details !== undefined ? { details } : {}) };
  const cut = words.slice(0, TASK_TITLE_MAX - 1);
  const space = cut.lastIndexOf(' ');
  const short = (space > TASK_TITLE_MAX / 2 ? cut.slice(0, space) : cut).replace(/[\s,.;:!?-]+$/, '') + '…';
  return { title: short, details: details?.trim() ? `${title.trim()}\n\n${details.trim()}` : title.trim() };
}

type NewTask = {
  runnerId: string;
  projectId: string;
  projectIds?: string[];
  tags?: string[];
  title: string;
  type?: 'task' | 'question';
  parentId?: string;
  details?: string;
  threadId?: string;
  autoFields?: string[];
  list?: string;
  priority?: 'urgent' | 'high' | 'medium' | 'low';
  due?: string;
  kind?: 'feature' | 'bug' | 'chore';
};

// A due date the phone picked: a real day, YYYY-MM-DD.
function badDue(due: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(due)) return true;
  const at = Date.parse(due + 'T00:00:00Z');
  return !Number.isFinite(at) || new Date(at).toISOString().slice(0, 10) !== due;
}

async function addTask(ctx: MutationCtx, limits: CountedLimit[], { runnerId, projectId, projectIds, tags, title, type, parentId: givenParent, details: givenDetails, threadId, autoFields, list: givenList, priority, due, kind }: NewTask): Promise<Infer<typeof projectTask>> {
  // An empty parent is none, and blank details are none.
  const parentId = givenParent || undefined;
  const details = givenDetails?.trim() || undefined;
  // A blank list is the default one.
  const list = givenList?.replace(/\s+/g, ' ').trim() || undefined;
  if (autoFields?.some((f) => !(TASK_AUTO_FIELDS as readonly string[]).includes(f))) throw new ConvexError({ kind: 'badArgs', message: `autoFields is a list of ${TASK_AUTO_FIELDS.join(', ')}.` });
  const autoFill = [...new Set(autoFields ?? [])];
  if (due !== undefined && badDue(due)) throw new ConvexError({ kind: 'badArgs', message: 'due must be a date as YYYY-MM-DD.' });
  const clean = title.replace(/\s+/g, ' ').trim().replace(/\.$/, '');
  if (!clean) throw new ConvexError({ kind: 'badArgs', message: 'A task needs a title.' });
  if (clean.length > TASK_TITLE_MAX) throw new ConvexError({ kind: 'badArgs', message: `Keep the title to ${TASK_TITLE_MAX} characters or fewer.` });
  if (details && details.length > TASK_TEXT_MAX) throw new ConvexError({ kind: 'badArgs', message: `Keep the details to ${TASK_TEXT_MAX.toLocaleString('en')} characters or fewer.` });
  if (threadId !== undefined) {
    const from = await ctx.db.query('threads').withIndex('by_threadId', (q) => q.eq('threadId', threadId)).unique();
    if (!from || from.runnerId !== runnerId) throw new ConvexError({ kind: 'notFound', message: 'That thread is gone.' });
  }
  await withinLimits(ctx, limits, 'Too many tasks added');
  const workspace = await hasTaskWorkspace(ctx, runnerId);
  const capture = projectIds !== undefined || tags !== undefined || projectId === 'unfiled';
  if (capture && !workspace) throw new ConvexError({ kind: 'badArgs', message: 'Tasks is off on that runner.' });
  if (!capture && (autoFill.length || list !== undefined || priority !== undefined || due !== undefined || kind !== undefined)) throw new ConvexError({ kind: 'badArgs', message: 'autoFields, list, priority, due and kind are for Tasks: send projectIds too.' });
  const ids = projectIds ?? (projectId === 'unfiled' ? [] : [projectId]);
  if (ids.length > 12 || (ids[0] ?? 'unfiled') !== projectId) throw new ConvexError({ kind: 'badArgs', message: 'Choose up to 12 projects, with the primary project first.' });
  for (const id of ids) {
    const project = await ctx.db.query('projects').withIndex('by_runner_id', (q) => q.eq('runnerId', runnerId).eq('id', id)).unique();
    if (!project) throw new ConvexError({ kind: 'notFound', message: 'That project is gone.' });
  }
  // What's refused is found with a row or two, before the project's tasks
  // are read: a refusal throws, so it counts against no limit.
  if (parentId) {
    const parent = await ctx.db.query('projectTasks').withIndex('by_runner_id', (q) => q.eq('runnerId', runnerId).eq('id', parentId)).first();
    if (!parent || parent.projectId !== projectId) throw new ConvexError({ kind: 'badArgs', message: 'That parent task is gone.' });
  }
  // Room for the largest task there could be, so nothing is refused once its project's tasks are read.
  const used = await keptTaskUsage(ctx, runnerId);
  if (used && (used.rows + 1 > TASK_HARD_CAP.rows || used.bytes + TASK_DOC_MAX > TASK_HARD_CAP.bytes)) throw new ConvexError(TOO_MANY_TASKS);
  const now = new Date().toISOString();
  const draft = {
    id: `t_${Math.random().toString(36).slice(2, 12).padEnd(10, '0')}`,
    number: 1,
    projectId,
    ...(capture ? { projectIds: ids, tags: (tags ?? []).map((tag) => tag.trim()), list: list ?? 'Backlog' } : {}),
    type: type ?? ('task' as const),
    title: clean,
    ...(details ? { details } : {}),
    ...(due !== undefined ? { due } : {}),
    ...(priority !== undefined ? { priority } : {}),
    ...(kind !== undefined ? { kind } : {}),
    ...(autoFill.length ? { autoFill } : {}),
    state: 'todo' as const,
    ...(parentId ? { parentId } : {}),
    threadIds: [],
    order: 1,
    by: 'you' as const,
    rev: 1,
    createdAt: now,
    updatedAt: now,
  };
  const problem = badProjectTask(draft);
  if (problem) throw new ConvexError({ kind: 'badArgs', message: problem });
  const { page: rows } = await takeBounded(
    ctx.db.query('projectTasks').withIndex('by_runner_project_closedAt', (q) => q.eq('runnerId', runnerId).eq('projectId', projectId)),
    PROJECT_TASKS_MAX * 8,
    TASK_READ_BYTES,
  );
  const siblings = rows.filter((t) => (t.parentId ?? null) === (parentId ?? null));
  // Numbered and placed after the rest, whatever odd numbers older rows
  // hold: a whole number in range and a finite order, so the task that
  // passed as a draft passes now (its size grows by a few digits at most).
  const highest = (xs: number[]) => xs.reduce((m, x) => (Number.isFinite(x) && x > m ? x : m), 0);
  const task = {
    ...draft,
    number: Math.min(TASK_NUMBER_MAX, Math.floor(highest(rows.map((t) => t.number))) + 1),
    order: highest(siblings.map((t) => t.order)) + 1,
  };
  const late = badProjectTask(task);
  if (late) throw new ConvexError({ kind: 'badArgs', message: late });
  if (!used) await ctx.scheduler.runAfter(0, internal.phone.countTasksOf, { runnerId });
  await countLimits(ctx, limits);
  await ctx.db.insert('projectTasks', taskRow(runnerId, task));
  if (workspace) await recordPhoneActivity(ctx, runnerId, task.id, 'created', 'Created ' + task.title, threadId);
  await countTasks(ctx, runnerId, 1, taskBytes(task));
  return task;
}

// Legacy Pocket stubs: Pocket was removed, but App Store iPhone 1.0.5/1.0.6
// and older Android clients still subscribe to phone:pocket and call
// phone:removePocketCard. Returning [] clears cached cards cleanly.
export const pocket = query({
  args: { token: v.string() },
  returns: v.array(v.object({ id: v.string(), title: v.string(), text: v.string(), place: v.optional(v.string()), icon: v.optional(v.string()), threadId: v.optional(v.string()), source: v.optional(v.string()), updatedAt: v.string() })),
  handler: async (ctx, { token }) => {
    await checkPhoneToken(ctx, token);
    return [];
  },
});

export const removePocketCard = mutation({
  args: { token: v.string(), id: v.string() },
  returns: v.null(),
  handler: async (ctx, { token }) => {
    await checkPhoneToken(ctx, token);
    return null;
  },
});

export const schedules = query({
  args: { token: v.string() },
  returns: v.array(v.any()),
  handler: async (ctx, { token }) => {
    await checkPhoneToken(ctx, token);
    const out = [];
    // `owned` and `claim` are the backend's own (API 9), not the phone's.
    for await (const s of ctx.db.query('schedules')) {
      const { owned, claim, updatedMs: _u, ...rest } = strip(s);
      out.push(rest);
    }
    return out;
  },
});

// What a sidebar needs of the schedules, all the time (API 45; schema.ts,
// scheduleWakes): a row per active one, without the claims and runs that make
// phone:schedules re-run.
export const wakes = query({
  args: { token: v.string() },
  returns: v.array(v.object({ scheduleId: v.string(), threadId: v.optional(v.string()), nextRunAt: v.optional(v.string()) })),
  handler: async (ctx, { token }) => {
    await checkPhoneToken(ctx, token);
    const out = [];
    // A wake saved before syncWake checked its time is held to the same check.
    for await (const w of ctx.db.query('scheduleWakes')) out.push({ scheduleId: w.scheduleId, ...(w.threadId ? { threadId: w.threadId } : {}), ...(isReadableTime(w.nextRunAt) ? { nextRunAt: w.nextRunAt } : {}) });
    return out;
  },
});

// Each runner's machine figures (API 45), last reported while someone was
// watching: see watchRunners.
export const runnerStats = query({
  args: { token: v.string() },
  returns: v.array(v.object({ runnerId: v.string(), at: v.string(), cpuPercent: v.number(), cores: v.number(), memUsed: v.number(), memTotal: v.number(), diskFree: v.number(), diskTotal: v.number(), load1: v.optional(v.number()), uptimeSec: v.number(), machine: v.optional(v.string()), os: v.optional(v.string()) })),
  handler: async (ctx, { token }) => {
    await checkPhoneToken(ctx, token);
    return runnerStatsRows(ctx);
  },
});

export const accounts = query({
  args: { token: v.string() },
  returns: v.array(v.any()),
  handler: async (ctx, { token }) => {
    await checkPhoneToken(ctx, token);
    const out = [];
    for await (const a of ctx.db.query('accounts')) out.push(strip(a));
    return out;
  },
});

// ------------------------------------------------------------ mutations

// The Runners view is open (API 45): runners report their figures until this
// lapses. The website calls it every 30 seconds while it's showing, so a closed
// tab stops them within RUNNER_WATCH_MS (lib.ts).
export const watchRunners = mutation({
  args: { token: v.string() },
  returns: v.null(),
  handler: async (ctx, { token }) => {
    await checkPhoneToken(ctx, token);
    await watchRunnersFor(ctx);
    return null;
  },
});

// Pause, resume or run a schedule (API 45), on the runner it belongs to.
export const schedule = mutation({
  args: { token: v.string(), scheduleId: v.string(), action: v.union(v.literal('pause'), v.literal('resume'), v.literal('run')) },
  returns: v.id('commands'),
  handler: async (ctx, { token, scheduleId, action }) => {
    const me = await checkPhoneToken(ctx, token);
    const s = await ctx.db.query('schedules').withIndex('by_scheduleId', (q) => q.eq('id', scheduleId)).unique();
    if (!s) throw new ConvexError({ kind: 'notFound', message: 'no such schedule' });
    return queue(ctx, me.id, s.runnerId, 'schedule', undefined, { scheduleId, action });
  },
});

// answers (API 14): the open card's asks the message answers, as the Mac
// app passes them to threads.send, so the transcript shows them as answers.
// images (API 18): photos put in file storage with imageUploadUrl.
// videos (API 114): compressed or chunked videos put in file storage with imageUploadUrl.
export const send = mutation({
  args: { token: v.string(), threadId: v.string(), text: v.string(), answers: v.optional(v.array(v.object({ action: v.string(), answer: v.string() }))), images: v.optional(v.array(v.id('_storage'))), videos: v.optional(v.array(phoneVideo)) },
  returns: v.id('commands'),
  handler: async (ctx, { token, threadId, text, answers, images, videos }) => {
    const me = await checkPhoneToken(ctx, token);
    // Before its photos and videos are looked up (queue() checks again, and counts).
    await withinLimits(ctx, limitKeys('send', me.id, SEND_LIMITS), 'Too many sent');
    const t = await findThread(ctx, threadId);
    const photoArgs = await commandImages(ctx, me.id, images);
    const videoArgs = await commandVideos(ctx, me.id, videos, images?.length ?? 0);
    return queue(ctx, me.id, t.runnerId, 'send', threadId, { text, ...(answers?.length ? { answers } : {}), ...photoArgs, ...videoArgs });
  },
});

// A thread's messages from the phone that its runner hasn't applied yet
// (API 57), oldest first: pending ones can still be cancelled, taken ones
// are on their way. The phone shows each as a dimmed message with its own
// Cancel, so several sent while the Mac is asleep don't look lost.
export const waiting = query({
  args: { token: v.string(), threadId: v.string() },
  returns: v.array(v.object({ commandId: v.id('commands'), state: v.union(v.literal('pending'), v.literal('taken')), text: v.string(), photos: v.number(), videos: v.optional(v.number()), createdAt: v.number() })),
  handler: async (ctx, { token, threadId }) => {
    await checkPhoneToken(ctx, token);
    const out = [];
    for (const state of ['pending', 'taken'] as const) {
      // Bounded: a phone can't usefully show more, and each row can carry a long message.
      for (const c of await ctx.db.query('commands').withIndex('by_thread_state', (q) => q.eq('threadId', threadId).eq('state', state)).take(WAITING_LIMIT)) {
        // The main Mac's own sends to another runner's thread (relay.ts) aren't the phone's to list or take back.
        if (c.kind !== 'send' || c.args?.from === 'mac') continue;
        const videos = Array.isArray(c.args?.videos) ? c.args.videos.length : 0;
        out.push({ commandId: c._id, state, text: typeof c.args?.text === 'string' ? c.args.text : '', photos: Array.isArray(c.args?.images) ? c.args.images.length : 0, ...(videos ? { videos } : {}), createdAt: c.createdAt });
      }
    }
    return out.sort((a, b) => a.createdAt - b.createdAt);
  },
});

// Takes back a message the runner hasn't taken yet (API 57). false once it
// has: sync:takeCommand and this both check `pending` in one transaction, so
// only one of them wins. The photos and videos go too, as nothing will fetch them now.
// Only the token that sent it may (issuerTokenId): every token sees a thread's
// waiting messages, and another's cancel would drop its words and photos. A
// A question for a task's librarian its runner never started goes the same
// way (API 177). A row from before issuerTokenId (7 Dec 2026) has no sender to match, so no
// token can take it back; nor does its runner take it (commandSender.ts senderGone).
export const cancel = mutation({
  args: { token: v.string(), commandId: v.id('commands') },
  returns: v.boolean(),
  handler: async (ctx, { token, commandId }) => {
    const me = await checkPhoneToken(ctx, token);
    const c = await ctx.db.get(commandId);
    if (!c || (c.kind !== 'send' && c.kind !== 'askTask') || c.args?.from === 'mac' || c.state !== 'pending') return false;
    if (c.issuerTokenId !== me.id) throw new ConvexError({ kind: 'forbidden', message: 'Only the device that sent this message can take it back.' });
    if ((await commandMachine.send(ctx, commandId, { type: 'CANCEL' })).status !== 'done') return false;
    await ctx.db.patch(commandId, { note: 'Cancelled', args: finishedArgs(c.args) });
    await endCommandFiles(ctx, commandId);
    for (const storageId of new Set(commandStorageIds(c.args))) await deleteIfUnused(ctx, storageId);
    return true;
  },
});

// A reply button's press (API 59, docs/protocol/events.md "Reply buttons"): queued
// for the thread's runner, which calls buttons.press. A button already
// pressed comes back as it is there, so a second tap starts nothing.
export const press = mutation({
  args: { token: v.string(), threadId: v.string(), buttonId: v.string() },
  returns: v.id('commands'),
  handler: async (ctx, { token, threadId, buttonId }) => {
    const me = await checkPhoneToken(ctx, token);
    if (!/^[a-z0-9]{8}$/.test(buttonId)) throw new ConvexError({ kind: 'invalid', message: 'no such button' });
    const t = await findThread(ctx, threadId);
    return queue(ctx, me.id, t.runnerId, 'press', threadId, { buttonId });
  },
});

// The slash commands a thread can run, for the phone's palette (API 62,
// docs/protocol/threads.md "Slash commands"): the thread's runner answers with its
// threads.commands list, which phone:command returns as `result`.
export const slashCommands = mutation({
  args: { token: v.string(), threadId: v.string() },
  returns: v.id('commands'),
  handler: async (ctx, { token, threadId }) => {
    const me = await checkPhoneToken(ctx, token);
    const t = await findThread(ctx, threadId);
    return queue(ctx, me.id, t.runnerId, 'slashCommands', threadId, {});
  },
});

// A saved view's sentence for the website's Tasks page, read by that
// runner's model (API 159; docs/protocol/task-workspace.md, "Saved views on the website"):
// a parseView command for no thread, which the runner answers with
// tasks.parseView's reply, and phone:command returns as `result`. `current`:
// the view to change. Only a runner whose heartbeat says it reads them
// (runners.parseView) is sent one, so none waits on a runner from before.
export const parseView = mutation({
  args: { token: v.string(), runnerId: v.string(), text: v.string(), current: v.optional(v.any()) },
  returns: v.id('commands'),
  handler: async (ctx, { token, runnerId, text, current }) => {
    const me = await checkPhoneToken(ctx, token);
    const problem = findParseViewProblem(text, current);
    if (problem) throw new ConvexError({ kind: 'badArgs', message: problem });
    const r = runnerId.length > 100 ? null : await ctx.db.query('runners').withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId)).first();
    if (!r || r.box) throw new ConvexError({ kind: 'notFound', message: 'no such runner' });
    if (!r.parseView || !r.taskWorkspace) throw new ConvexError({ kind: 'badArgs', message: "That Mac's Threadbear needs updating to read views in words." });
    return queue(ctx, me.id, runnerId, 'parseView', undefined, { text, ...(current != null ? { current } : {}) });
  },
});

// A task's Ask librarian box on the phones and the website (API 177;
// docs/protocol/task-workspace.md, "Asking from the phone and the website"):
// a question or an instruction, answered as `result` on phone:command with
// tasks.ask's reply. An askTask command for no thread, and only for a runner
// whose heartbeat says it answers them. It changes nothing by itself: the
// runner does, with tasks.ask's own rules.
export const askTask = mutation({
  args: { token: v.string(), runnerId: v.string(), taskId: v.string(), text: v.string(), turns: v.optional(v.array(v.object({ asked: v.string(), said: v.string() }))) },
  returns: v.id('commands'),
  handler: async (ctx, { token, runnerId, taskId, text, turns }) => {
    const me = await checkPhoneToken(ctx, token);
    const problem = findAskTaskProblem(taskId, text, turns ?? []);
    if (problem) throw new ConvexError({ kind: 'badArgs', message: problem });
    await askingRunner(ctx, runnerId);
    return queue(ctx, me.id, runnerId, 'askTask', undefined, { taskId, text, ...(turns?.length ? { turns } : {}) });
  },
});

// One of that box's buttons, or its Undo: the changes tasks.ask's reply gave
// it, made all or none, answered with `{ undo }`.
export const applyTaskChanges = mutation({
  args: { token: v.string(), runnerId: v.string(), changes: v.array(v.any()), undo: v.optional(v.boolean()) },
  returns: v.id('commands'),
  handler: async (ctx, { token, runnerId, changes, undo }) => {
    const me = await checkPhoneToken(ctx, token);
    const problem = findTaskChangesProblem(changes);
    if (problem) throw new ConvexError({ kind: 'badArgs', message: problem });
    await askingRunner(ctx, runnerId);
    return queue(ctx, me.id, runnerId, 'askTask', undefined, { changes, ...(undo ? { undo: true } : {}) });
  },
});

async function askingRunner(ctx: MutationCtx, runnerId: string): Promise<void> {
  const r = runnerId.length > 100 ? null : await ctx.db.query('runners').withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId)).first();
  if (!r || r.box) throw new ConvexError({ kind: 'notFound', message: 'no such runner' });
  if (!r.askTask || !r.taskWorkspace) throw new ConvexError({ kind: 'badArgs', message: "That Mac's Threadbear needs updating to ask the librarian from here." });
}

// The title and state of the pull requests a thread's replies link to, for
// their pills on the phones and the website (API 175,
// docs/convex-backend.md): a prStates command for no thread, so it holds up
// nothing sent to one, which the thread's runner answers from its own gh.
// phone:command returns that as `result`. Null, with nothing queued, when that
// runner can't say now: it's offline, from before, or a box, which reading a
// thread mustn't wake. The pill then shows only what its link says.
export const prStates = mutation({
  args: { token: v.string(), threadId: v.string(), urls: v.array(v.string()) },
  returns: v.union(v.id('commands'), v.null()),
  handler: async (ctx, { token, threadId, urls }) => {
    const me = await checkPhoneToken(ctx, token);
    if (!urls.length || urls.length > PR_STATES_MAX || !urls.every((u) => u.length <= 200 && PR_URL.test(u))) {
      throw new ConvexError({ kind: 'badArgs', message: `urls is 1 to ${PR_STATES_MAX} links to GitHub pull requests` });
    }
    const t = await findThread(ctx, threadId);
    const r = await ctx.db.query('runners').withIndex('by_runnerId', (q) => q.eq('runnerId', t.runnerId)).first();
    if (!r || r.box || !r.prStates || r.draining || Date.now() - r.lastSeenAt > ONLINE_MS) return null;
    return queue(ctx, me.id, t.runnerId, 'prStates', undefined, { urls: [...new Set(urls)] });
  },
});
// The most PRs one ask takes, and their address as the apps tidy it.
const PR_STATES_MAX = 40;
const PR_URL = /^https:\/\/github\.com\/[A-Za-z0-9_-]+\/[A-Za-z0-9._-]+\/pull\/[1-9][0-9]{0,9}$/;

// Design reviews (API 86; docs/protocol/events.md, "Reviews on the phone"). Each is
// a command the thread's runner answers from its own reviews.list, get and
// respond, so the Mac's revision checks and retry rules hold as they are.
// reviewImages follows a review's stills, which its runner puts up only once
// the phone has asked for that review (designReviews with its id). Its
// sources are opaque (review:<id>:<sha256>), never a path on the Mac.
export const reviewImages = query({
  args: { token: v.string(), threadId: v.string(), sources: v.array(v.string()) },
  returns: v.array(phoneImage),
  handler: async (ctx, { token, threadId, sources }) => {
    await checkPhoneToken(ctx, token);
    await findThread(ctx, threadId);
    // 80: a review's stills, and since API 106 its videos and sounds too.
    if (sources.length > 80 || sources.some((src) => !/^review:[a-zA-Z0-9-]{1,200}:[a-f0-9]{64}$/.test(src))) throw new ConvexError('Invalid review pictures.');
    const out = [];
    for (const src of new Set(sources)) {
      const img = await ctx.db.query('replyImages').withIndex('by_thread_src', (q) => q.eq('threadId', threadId).eq('src', src)).order('desc').first();
      if (!img) continue;
      const url = await ctx.storage.getUrl(img.storageId);
      if (url) out.push({ seq: img.seq, src, url, ...(img.width ? { width: img.width } : {}), ...(img.height ? { height: img.height } : {}) });
    }
    return out;
  },
});

export const designReviews = mutation({
  args: { token: v.string(), threadId: v.string(), reviewId: v.optional(v.string()) },
  returns: v.id('commands'),
  handler: async (ctx, { token, threadId, reviewId }) => {
    const me = await checkPhoneToken(ctx, token);
    if (reviewId !== undefined && !/^[a-zA-Z0-9-]{1,200}$/.test(reviewId)) throw new ConvexError('Invalid review id.');
    const t = await findThread(ctx, threadId);
    return queue(ctx, me.id, t.runnerId, 'designReviews', threadId, reviewId ? { reviewId } : {});
  },
});

// Notes are a list, not an object keyed by option id: an option's id can be
// any text, and Convex refuses an object key that isn't plain ASCII or
// starts with "$". No pictures: a draft's are paths on the Mac, and the
// runner keeps the ones saved there.
//
// marks (API 106): Mike's marks drawn on the phone, each with an optional
// cut-out (storageId) uploaded through imageUploadUrl. The cut-outs go as
// the command's `images`, checked as a send's photos are (commandImages),
// and each mark names its own by `image`, an index into them; the runner
// downloads them as it does a send's. The runner's reviews.respond checks the
// rest (an option and shot that exist, at most 20 marks, numbers unique).
const MAX_REVIEW_MARKS = MAX_FILES_PER_COMMAND;
// An option's shots, as the runner's reviews.ts maxReviewShots; a mark's
// number is any positive whole number, as there (numbers need only be unique).
const MAX_REVIEW_SHOTS = 8;
const reviewMark = v.object({
  n: v.number(),
  kind: v.union(v.literal('circle'), v.literal('highlight'), v.literal('pin')),
  optionId: v.string(),
  shot: v.number(),
  box: v.array(v.number()),
  storageId: v.optional(v.id('_storage')),
});
export const respondReview = mutation({
  args: {
    token: v.string(),
    threadId: v.string(),
    reviewId: v.string(),
    revision: v.number(),
    draft: v.object({
      pickedId: v.optional(v.string()),
      pickedIds: v.optional(v.array(v.string())),
      notes: v.array(v.object({ id: v.string(), text: v.string() })),
      reply: v.optional(v.string()),
      none: v.optional(v.boolean()),
      marks: v.optional(v.array(reviewMark)),
    }),
  },
  returns: v.id('commands'),
  handler: async (ctx, { token, threadId, reviewId, revision, draft: { marks, ...draft } }) => {
    const me = await checkPhoneToken(ctx, token);
    // Before its cut-outs are looked up (queue() checks again, and counts).
    await withinLimits(ctx, limitKeys('send', me.id, SEND_LIMITS), 'Too many sent');
    if (!/^[a-zA-Z0-9-]{1,200}$/.test(reviewId) || !Number.isSafeInteger(revision) || revision < 0) throw new ConvexError('Invalid review or revision.');
    if ((draft.pickedIds?.length ?? 0) > 12 || draft.notes.length > 12 || (draft.reply?.length ?? 0) > 8000 ||
        draft.notes.some((n) => n.text.length > 4000 || n.id.length > 200) || (draft.pickedId?.length ?? 0) > 200 ||
        (draft.pickedIds ?? []).some((id) => id.length > 200)) throw new ConvexError('The review answer is too long.');
    if (marks && (marks.length > MAX_REVIEW_MARKS || marks.some((m) =>
      !Number.isSafeInteger(m.n) || m.n < 1 || !Number.isSafeInteger(m.shot) || m.shot < 0 || m.shot >= MAX_REVIEW_SHOTS || m.optionId.length > 200 ||
      m.box.length !== 4 || m.box.some((x) => !Number.isFinite(x) || x < 0 || x > 1)))) throw new ConvexError('Invalid marks in the review answer.');
    const cutOuts = (marks ?? []).flatMap((m) => (m.storageId ? [m.storageId] : []));
    const images = await commandImages(ctx, me.id, cutOuts, MAX_REVIEW_MARKS);
    let next = 0;
    const sent = marks?.length ? { marks: marks.map(({ storageId, ...m }) => ({ ...m, ...(storageId ? { image: next++ } : {}) })) } : {};
    const t = await findThread(ctx, threadId);
    return queue(ctx, me.id, t.runnerId, 'respondReview', threadId, { reviewId, revision, draft: { ...draft, ...sent }, ...images });
  },
});

// Stop (API 69): ends the thread's running turn, as Stop on the Mac does.
// The `interrupt` command the main Mac sends another runner (relay.ts),
// which every runner from API 44 on applies.
export const interrupt = mutation({
  args: { token: v.string(), threadId: v.string() },
  returns: v.id('commands'),
  handler: async (ctx, { token, threadId }) => {
    const me = await checkPhoneToken(ctx, token);
    const t = await findThread(ctx, threadId);
    return queue(ctx, me.id, t.runnerId, 'interrupt', threadId, {});
  },
});

export const respond = mutation({
  args: { token: v.string(), threadId: v.string(), approvalId: v.string(), decision: v.union(v.literal('allow'), v.literal('allowAlways'), v.literal('deny')), message: v.optional(v.string()) },
  returns: v.id('commands'),
  handler: async (ctx, { token, threadId, approvalId, decision, message }) => {
    const me = await checkPhoneToken(ctx, token);
    const t = await findThread(ctx, threadId);
    return queue(ctx, me.id, t.runnerId, 'respond', threadId, { approvalId, decision, ...(message ? { message } : {}) });
  },
});

// A question's answers, one per question keyed by its text (what the
// runner's approvals.respond takes with decision "answered"); `message` is
// the chosen answers in one line for the transcript.
export const answer = mutation({
  args: { token: v.string(), threadId: v.string(), approvalId: v.string(), answers: v.record(v.string(), v.string()), message: v.optional(v.string()) },
  returns: v.id('commands'),
  handler: async (ctx, { token, threadId, approvalId, answers, message }) => {
    const me = await checkPhoneToken(ctx, token);
    const t = await findThread(ctx, threadId);
    return queue(ctx, me.id, t.runnerId, 'respond', threadId, { approvalId, decision: 'answered', answers, message: message ?? Object.values(answers).join('; ') });
  },
});

// An answer to a secret card (API 35, docs/protocol/threads.md "Secrets"): sealed
// on the phone to the runner's key, so only that runner can open it.
// finishCommand drops `sealed` once the runner has taken it.
export const secret = mutation({
  args: {
    token: v.string(),
    threadId: v.string(),
    approvalId: v.string(),
    sealed: v.optional(v.object({ epk: v.string(), nonce: v.string(), box: v.string() })),
    decline: v.optional(v.boolean()),
  },
  returns: v.id('commands'),
  handler: async (ctx, { token, threadId, approvalId, sealed, decline }) => {
    const me = await checkPhoneToken(ctx, token);
    if (!decline && !sealed) throw new Error('sealed or decline is required');
    const t = await findThread(ctx, threadId);
    return queue(ctx, me.id, t.runnerId, 'respond', threadId, decline ? { approvalId, decision: 'deny', secret: true } : { approvalId, decision: 'answered', secret: true, sealed });
  },
});

export const update = mutation({
  args: {
    token: v.string(),
    threadId: v.string(),
    change: v.union(
      v.object({ snooze: v.object({ until: v.optional(v.string()), untilRestart: v.optional(v.boolean()) }) }),
      v.object({ wake: v.literal(true) }),
      // verdict (API 43): how it went, from the done card's Archive menu.
      v.object({ archive: v.literal(true), verdict: v.optional(v.union(v.literal('worked'), v.literal('didntWork'), v.literal('notNeeded'))) }),
      // verdict (API 156): Quiet inbox's "Should've shown me", from a note's
      // button: bring it back and say Quiet inbox shouldn't have hidden it.
      v.object({ unarchive: v.literal(true), verdict: v.optional(v.literal('shouldHaveShown')) }),
      v.object({ markSeen: v.literal(true) }),
      v.object({ title: v.string() }),
      v.object({ star: v.boolean() }),
      // API 145: the done card's Tasks strip (docs/protocol/task-workspace.md).
      // trackOffer is from older apps only: runners since 18 Dec 2026 refuse it.
      v.object({ trackOffer: v.string() }),
      // settle (API 161): with on false, the user says a task an agent
      // finished isn't: the runner drops its note and changes nothing else.
      v.object({ taskClosing: v.object({ taskId: v.string(), on: v.boolean(), settle: v.optional(v.literal(true)) }) }),
      // API 107: model, effort, pool or login from the phone's composer picker.
      v.object({
        accountId: v.optional(v.string()),
        poolId: v.optional(v.union(v.string(), v.null())),
        provider: v.optional(v.string()),
        model: v.optional(v.union(v.string(), v.null())),
        effort: v.optional(v.union(v.string(), v.null())),
      }),
    ),
  },
  returns: v.id('commands'),
  handler: async (ctx, { token, threadId, change }) => {
    const me = await checkPhoneToken(ctx, token);
    if (
      !('snooze' in change || 'wake' in change || 'archive' in change || 'unarchive' in change || 'markSeen' in change || 'title' in change || 'star' in change || 'trackOffer' in change || 'taskClosing' in change) &&
      change.accountId === undefined &&
      change.poolId === undefined &&
      change.model === undefined &&
      change.effort === undefined
    ) {
      throw new ConvexError({ kind: 'badArgs', message: 'nothing to change' });
    }
    // Before a markSeen looks for one already there (queue() checks again, and counts).
    await withinLimits(ctx, limitKeys('send', me.id, SEND_LIMITS), 'Too many sent');
    const t = await findThread(ctx, threadId);
    if ('markSeen' in change) {
      const existing = await existingMarkSeen(ctx, t, me.id);
      if (existing) return existing;
    }
    return queue(ctx, me.id, t.runnerId, 'update', threadId, change);
  },
});

// A pending, in-flight or already-done markSeen that still covers this thread:
// stops a phone re-sending markSeen (for example an older client on a thread
// whose needsYou stays true for a pending review) from flooding the runner's
// per-thread command queue and stalling later commands behind it.
async function existingMarkSeen(ctx: QueryCtx, t: Doc<'threads'>, issuer: Id<'tokens'>) {
  const isMarkSeen = (c: Doc<'commands'>) =>
    c.runnerId === t.runnerId && c.kind === 'update' && (c.args as { markSeen?: unknown } | undefined)?.markSeen === true;
  // Only this token's waiting one: another's fails if that phone is signed
  // out before its runner takes it (commandSender.ts senderGone), and this
  // one's ask would go with it. One per token still stops the flood.
  for await (const c of ctx.db.query('commands').withIndex('by_thread_state', (q) => q.eq('threadId', t.threadId).eq('state', 'pending'))) {
    if (isMarkSeen(c) && c.issuerTokenId === issuer) return c._id;
  }
  const updatedMs = t.updatedMs;
  if (typeof updatedMs !== 'number') return undefined;
  for await (const c of ctx.db.query('commands').withIndex('by_thread_state', (q) => q.eq('threadId', t.threadId).eq('state', 'taken'))) {
    if (isMarkSeen(c) && (c.takenAt ?? c.createdAt) >= updatedMs) return c._id;
  }
  if (!t.unread && !t.woke) {
    const recent = await ctx.db
      .query('commands')
      .withIndex('by_thread_state', (q) => q.eq('threadId', t.threadId).eq('state', 'done'))
      .order('desc')
      .take(10);
    for (const c of recent) {
      // Compare takenAt (recorded before the runner ran markSeen), never doneAt:
      // a late finish after forceUnread bumped updatedMs must not hide the new unread state.
      if (isMarkSeen(c) && (c.takenAt ?? c.createdAt) >= updatedMs) return c._id;
    }
  }
  return undefined;
}

// Pending visitor requests to view private hosted HTML pages (API 129).
export const artifactAccessRequests = query({
  args: { token: v.string() },
  returns: v.array(artifactAccessRequestItem),
  handler: async (ctx, { token }) => {
    await checkPhoneToken(ctx, token);
    return listPendingArtifactAccessRequests(ctx);
  },
});

export const resolveArtifactAccessRequest = mutation({
  args: { token: v.string(), id: v.string(), action: artifactAccessResolveAction, expectedUpdatedAt: v.optional(v.number()) },
  returns: artifactAccessResolveResult,
  handler: async (ctx, { token, id, action, expectedUpdatedAt }) => {
    await checkPhoneToken(ctx, token);
    return settleArtifactAccessRequest(ctx, { id, action, ...(expectedUpdatedAt !== undefined ? { expectedUpdatedAt } : {}) });
  },
});

// Shares the thread by link, stops sharing it, or gives it a new link
// (API 8; docs/website.md, "Sharing"), from the website. The runner
// applies it as the Mac app's share button does.
export const share = mutation({
  args: { token: v.string(), threadId: v.string(), access: v.union(v.literal('off'), v.literal('link')), newLink: v.optional(v.boolean()) },
  returns: v.id('commands'),
  handler: async (ctx, { token, threadId, access, newLink }) => {
    const me = await checkPhoneToken(ctx, token);
    const t = await findThread(ctx, threadId);
    return queue(ctx, me.id, t.runnerId, 'share', threadId, { access, ...(newLink ? { newLink: true } : {}) });
  },
});

// A new thread. With no runnerId, the first runner online in Mike's order
// takes it, else the main runner still online (or the first one back, as
// "any"): mainRunner.
export const create = mutation({
  args: { startKey: v.optional(v.string()), token: v.string(), text: v.string(), runnerId: v.optional(v.string()), cwd: v.optional(v.string()), accountId: v.optional(v.string()), poolId: v.optional(v.string()), provider: v.optional(v.string()), model: v.optional(v.string()), effort: v.optional(v.string()), images: v.optional(v.array(v.id('_storage'))), videos: v.optional(v.array(phoneVideo)) },
  returns: v.id('commands'),
  handler: async (ctx, { startKey, token, text, runnerId, cwd, accountId, poolId, provider, model, effort, images, videos }) => {
    const me = await checkPhoneToken(ctx, token);
    if (startKey !== undefined) {
      if (!/^\d{13}-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(startKey) || images?.length || videos?.length) {
        throw new ConvexError({ kind: 'badArgs', message: 'Invalid text start key.' });
      }
      const existing = await ctx.db.query('commands').withIndex('by_issuer_start', (q) =>
        q.eq('issuerTokenId', me.id).eq('startKey', startKey)).first();
      if (existing) return existing._id;
      // A finished command survives 24 hours. Never recreate one after it could have gone.
      const ageMs = Date.now() - Number(startKey.slice(0, 13));
      if (ageMs > 20 * 60 * 60_000 || ageMs < -5 * 60_000) {
        throw new ConvexError({ kind: 'badArgs', message: 'Could not confirm delivery. Check your inbox before trying again.' });
      }
    }
    await withinLimits(ctx, limitKeys('send', me.id, SEND_LIMITS), 'Too many sent');
    const target = runnerId ? await knownRunner(ctx, runnerId) : await mainRunner(ctx);
    const photoArgs = await commandImages(ctx, me.id, images);
    const videoArgs = await commandVideos(ctx, me.id, videos, images?.length ?? 0);
    return queue(ctx, me.id, target, 'create', undefined, { text, ...(cwd ? { cwd } : {}), ...(accountId ? { accountId } : {}), ...(poolId ? { poolId } : {}), ...(poolId && provider ? { provider } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...photoArgs, ...videoArgs }, startKey);
  },
});

// The done card's "Start it in a new thread" on one follow-up row (API 166;
// docs/protocol/runners.md, "New threads there"): a `create` on the thread's
// own runner, naming the thread, so it fails rather than runs once the thread
// has moved. That runner's threads.carryOn checks the row against its own
// card and picks the folder, login and the rest from the thread; here it's
// checked against the row the phone was shown, so a stale tap says so at once.
// The row's text rides in `carryOn` and the top-level text is empty, so a
// runner from before refuses it rather than starting a plain thread.
export const carryOn = mutation({
  args: { token: v.string(), threadId: v.string(), index: v.number(), text: v.string() },
  returns: v.id('commands'),
  handler: async (ctx, { token, threadId, index, text }) => {
    const me = await checkPhoneToken(ctx, token);
    await withinLimits(ctx, limitKeys('send', me.id, SEND_LIMITS), 'Too many sent');
    const carry = carryOnArg({ threadId, index, text });
    const t = await findThread(ctx, threadId);
    // A row with no follow-ups (none now, or left out of a row too big) has nothing to check against: refused.
    if (t.next?.[carry.index] !== carry.text) throw new ConvexError({ kind: 'badArgs', message: "That follow-up isn't on the card any more." });
    const runner = await ctx.db.query('runners').withIndex('by_runnerId', (q) => q.eq('runnerId', t.runnerId)).unique();
    // A box runs its one thread (boxes.ts): a new one is boxes:startThread's.
    if (runner?.box) throw new ConvexError({ kind: 'badArgs', message: "That thread runs on a virtual runner, which takes no new threads. Start one from the Mac." });
    return queue(ctx, me.id, t.runnerId, 'create', threadId, { text: '', carryOn: carry });
  },
});

// Where the phone POSTs a photo before sending it (API 18). It's only in
// Convex on its way to the runner: sync:finishCommand deletes it. Since 7 Nov
// 2026 that's this deployment's own /phone/upload (convex/http.ts) with a
// one-use ticket, not Convex's upload URL, so each photo is recorded as this
// token's (phoneUploads) and counted against its allowances, and one never
// sent goes after a day (sync:pruneFiles). The phone POSTs to whatever URL
// it's given and reads { storageId } back, as before.
export const PHONE_UPLOADS = {
  perHour: 60,
  perDay: 300,
  bytesPerDay: 300 * 1024 * 1024,
  maxBytes: 10 * 1024 * 1024,
  ticketMs: 60 * 60_000,
} as const;
const DAY_MS = 24 * 60 * 60_000;

// This token's uploads in the last day: how many, how many in the last hour,
// and their bytes. At most perDay + 1 rows read, each a few hundred bytes.
async function uploadsOf(ctx: QueryCtx, tokenId: Id<'tokens'>, now: number, except?: Id<'phoneUploads'>) {
  const rows = await ctx.db.query('phoneUploads').withIndex('by_token_issued', (q) => q.eq('tokenId', tokenId).gt('issuedAt', now - DAY_MS)).take(PHONE_UPLOADS.perDay + 1);
  let day = 0;
  let hour = 0;
  let bytes = 0;
  for (const r of rows) {
    if (r._id === except) continue;
    day++;
    if (r.issuedAt > now - PHONE_UPLOADS.ticketMs) hour++;
    bytes += r.bytes ?? 0;
  }
  return { day, hour, bytes };
}

export const imageUploadUrl = mutation({
  args: { token: v.string() },
  returns: v.string(),
  handler: async (ctx, { token }) => {
    const me = await checkPhoneToken(ctx, token);
    const limits = limitKeys('upload', null, { everyone: UPLOAD_LIMITS_EVERYONE });
    await withinLimits(ctx, limits, 'Too many photos');
    const now = Date.now();
    const used = await uploadsOf(ctx, me.id, now);
    if (used.hour >= PHONE_UPLOADS.perHour || used.day >= PHONE_UPLOADS.perDay || used.bytes >= PHONE_UPLOADS.bytesPerDay) {
      throw new ConvexError({ kind: 'rateLimited', message: 'Too many photos for now: try again later.' });
    }
    const site = process.env.CONVEX_SITE_URL;
    if (!site) throw new ConvexError({ kind: 'config', message: 'CONVEX_SITE_URL is not set' });
    const bytes = new Uint8Array(24);
    crypto.getRandomValues(bytes);
    const ticket = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    await ctx.db.insert('phoneUploads', { ticketHash: await sha256(ticket), tokenId: me.id, issuedAt: now });
    await countLimits(ctx, limits);
    return `${site.replace(/\/+$/, '')}/phone/upload?ticket=${ticket}`;
  },
});

// Unused, under an hour old, and its token still good: revoking a phone ends
// the uploads it had started.
async function livePhoneTicket(ctx: QueryCtx, ticket: string) {
  if (!/^[0-9a-f]{48}$/.test(ticket)) return null;
  const hash = await sha256(ticket);
  const row = await ctx.db.query('phoneUploads').withIndex('by_hash', (q) => q.eq('ticketHash', hash)).first();
  if (!row || row.usedAt || row.issuedAt <= Date.now() - PHONE_UPLOADS.ticketMs) return null;
  const t = await ctx.db.get(row.tokenId);
  return t && !t.revokedAt && t.expiresAt >= Date.now() ? row : null;
}

// /phone/upload's first step, before it reads the body (uploads.ts
// takeUpload): the ticket is spent here, so of many requests with one
// ticket only the first reads anything. "later": the day's bytes are
// already used up, so nothing is read.
export const claimPhoneUpload = internalMutation({
  args: { ticket: v.string() },
  returns: v.union(v.object({ claim: v.string() }), v.literal(false), v.literal('later')),
  handler: async (ctx, { ticket }) => {
    const row = await livePhoneTicket(ctx, ticket);
    if (!row) return false;
    const now = Date.now();
    if ((await uploadsOf(ctx, row.tokenId, now, row._id)).bytes >= PHONE_UPLOADS.bytesPerDay) {
      await ctx.db.patch(row._id, { usedAt: now, bytes: 0 });
      return 'later';
    }
    const claim = newClaim();
    await ctx.db.patch(row._id, { usedAt: now, bytes: 0, claim });
    return { claim };
  },
});

// /phone/upload's last step: the stored file is the claim's token's. False
// (the route then deletes the file): not this request's claim, the phone
// revoked meanwhile, or no file (too big, or it broke off), which still
// counts what came against the day. "later": over the day's bytes, which
// time fixes (429).
export const finishPhoneUpload = internalMutation({
  args: { ticket: v.string(), claim: v.string(), storageId: v.optional(v.id('_storage')), bytes: v.number() },
  returns: v.union(v.boolean(), v.literal('later')),
  handler: async (ctx, { ticket, claim, storageId, bytes }) => {
    if (!/^[0-9a-f]{48}$/.test(ticket) || !claim) return false;
    const hash = await sha256(ticket);
    const row = await ctx.db.query('phoneUploads').withIndex('by_hash', (q) => q.eq('ticketHash', hash)).first();
    const now = Date.now();
    if (!row || row.claim !== claim || !row.usedAt || row.usedAt <= now - UPLOAD_CLAIM_MS) return false;
    const t = await ctx.db.get(row.tokenId);
    if (!t || t.revokedAt || t.expiresAt < now) return false;
    await ctx.db.patch(row._id, { claim: undefined, bytes: Number.isFinite(bytes) && bytes >= 0 ? bytes : 0 });
    if (!storageId || !(bytes >= 0) || bytes > PHONE_UPLOADS.maxBytes) return false;
    if ((await uploadsOf(ctx, row.tokenId, now, row._id)).bytes + bytes > PHONE_UPLOADS.bytesPerDay) return 'later';
    await ctx.db.patch(row._id, { storageId });
    return true;
  },
});

// A photo this phone uploaded and then never sent (API 25): it uploads as
// soon as one's picked, so taking one back out, or giving up on the message,
// has to take its copy back too. Only its own (phoneUploads), and only once
// nothing else names it (deleteIfUnused): any other file, or one already in a
// waiting message, is left alone, quietly, as the phone has nothing to do
// about it. Its unsent ones go after a day anyway (sync:pruneFiles).
export const discardImage = mutation({
  args: { token: v.string(), storageId: v.id('_storage') },
  returns: v.null(),
  handler: async (ctx, { token, storageId }) => {
    const me = await checkPhoneToken(ctx, token);
    const upload = await ctx.db.query('phoneUploads').withIndex('by_storageId', (q) => q.eq('storageId', storageId)).first();
    if (upload?.tokenId === me.id) await deleteIfUnused(ctx, storageId);
    return null;
  },
});

// Legacy Quick Ask stub: Quick Ask was removed, but older phone clients keep
// the args validator so they receive a clean error rather than an arg crash.
export const quickAsk = mutation({
  args: {
    token: v.string(),
    question: v.string(),
    answer: v.string(),
    sources: v.optional(v.array(v.object({ title: v.string(), url: v.string() }))),
    askedAt: v.number(),
    runnerId: v.optional(v.string()),
  },
  returns: v.id('commands'),
  handler: async (ctx, { token }) => {
    await checkPhoneToken(ctx, token);
    throw new ConvexError({ kind: 'invalid', message: 'Quick Ask has been removed.' });
  },
});

// Where a phone's new thread goes when the phone doesn't say: the first
// runner online in the order Mike set on the phone (API 56; a phone from
// before it never says). With no order, or none of its runners online, the
// online runner heartbeating with the owner key (byOwner, docs/protocol/keys.md
// "Runner keys") with the most threads, which is the Mac Mike really works
// on, with his repos and printer. With none online it's "any", which only
// the owner key takes, so it waits for that Mac rather than going to one
// with a runner key: Mike's text is for his main Mac unless he picks
// another, by name or by putting it in his order.
// (Going by the latest heartbeat once sent half of them to Bruce; going by
// most threads alone let a runner key claim a million threads to get them.)
// A thread's box on a virtual runner (runners.box) is never one: it runs
// its one thread, reachable or not (lib.ts boxStateReachable), and a new
// thread on a virtual runner is boxes:startThread's.
async function mainRunner(ctx: QueryCtx): Promise<string> {
  const all: Doc<'runners'>[] = [];
  for await (const r of ctx.db.query('runners')) all.push(r);
  const online = (r: Doc<'runners'>) => !r.box && !r.draining && Date.now() - r.lastSeenAt <= ONLINE_MS;
  for (const id of await readRunnerOrder(ctx)) {
    const r = all.find((x) => x.runnerId === id);
    if (r && online(r)) return r.runnerId;
  }
  return (await mainOwnerRunner(ctx, all, true)) ?? 'any';
}

// The main Mac among these runners: heartbeating with the owner key, with
// no live key of its own (lib.ts hasLiveKey: whatever its last heartbeat
// said, a runner with a key isn't the main Mac), the most threads first.
// Only online ones when `onlineOnly`, as a new thread needs; the phone's
// list (orderedRunners) puts it first asleep too.
async function mainOwnerRunner(ctx: QueryCtx, runners: Doc<'runners'>[], onlineOnly: boolean): Promise<string | undefined> {
  let best: Doc<'runners'> | undefined;
  for (const r of runners) {
    if (!r.byOwner || r.box || (onlineOnly && (r.draining || Date.now() - r.lastSeenAt > ONLINE_MS)) || (await hasLiveKey(ctx, r.runnerId))) continue;
    if (!best || r.threadCount > best.threadCount || (r.threadCount === best.threadCount && r.lastSeenAt > best.lastSeenAt)) best = r;
  }
  return best?.runnerId;
}

// Older messages: the owning runner writes up to 50 text messages before
// `beforeSeq` as paged rows (phone:thread then returns them too; they go
// after a day). The row's `earliestSeq` says whether there are any.
export const loadEarlier = mutation({
  args: { token: v.string(), threadId: v.string(), beforeSeq: v.number() },
  returns: v.id('commands'),
  handler: async (ctx, { token, threadId, beforeSeq }) => {
    const me = await checkPhoneToken(ctx, token);
    const t = await findThread(ctx, threadId);
    return queue(ctx, me.id, t.runnerId, 'page', threadId, { beforeSeq });
  },
});

// An APNs device token as the phone sends it: hex (32 bytes today; Apple
// says it can grow, so up to 100).
const APNS_TOKEN = /^[0-9a-fA-F]{16,200}$/;
// A Firebase registration token, as an Android phone sends it (platform
// 'android'): letters, digits, "_", "-" and ":". About 160 characters today;
// Firebase promises no length, so there is room.
const FCM_TOKEN = /^[A-Za-z0-9_:-]{20,4096}$/;
export const MAX_DEVICES_PER_TOKEN = 5;

export const registerDevice = mutation({
  // pushKey (API 4): the phone's own key for what goes through the push
  // relay, base64 of 32 bytes. Kept from an earlier registration if left out.
  // platform (API 66): "android" when apnsToken is the phone's Firebase token,
  // not an Apple one (the field keeps its name; the table is indexed by it).
  // Left out, as every iPhone does, it is an Apple token.
  // platform "webpush" (API 93, the Android app's F-Droid build): apnsToken is
  // its UnifiedPush endpoint, a public https address (webPushEndpoint.ts),
  // and webPush has the subscription's p256dh and auth, base64url.
  args: { token: v.string(), apnsToken: v.string(), environment: v.union(v.literal('sandbox'), v.literal('production')), pushKey: v.optional(v.string()), platform: v.optional(v.union(v.literal('android'), v.literal('webpush'))), webPush: v.optional(v.object({ p256dh: v.string(), auth: v.string() })) },
  returns: v.null(),
  handler: async (ctx, { token, apnsToken: given, environment, pushKey, platform, webPush }) => {
    if (pushKey !== undefined && !/^[A-Za-z0-9+/]{43}=$/.test(pushKey)) throw new ConvexError({ kind: 'invalid', message: 'pushKey must be base64 of 32 bytes' });
    const apnsToken = pushAddress(given, platform);
    if (platform === 'webpush') {
      const problem = endpointProblem(given) ?? endpointProblem(apnsToken);
      if (problem) throw new ConvexError({ kind: 'invalid', message: `apnsToken must be a public https UnifiedPush endpoint (it's ${problem})` });
      if (!webPush || !P256DH.test(webPush.p256dh) || !AUTH_SECRET.test(webPush.auth)) throw new ConvexError({ kind: 'invalid', message: 'webPush needs p256dh (65 bytes) and auth (16 bytes), base64url' });
    } else if (webPush) {
      throw new ConvexError({ kind: 'invalid', message: 'webPush is only for platform "webpush"' });
    } else if (platform === 'android') {
      if (!FCM_TOKEN.test(apnsToken)) throw new ConvexError({ kind: 'invalid', message: 'apnsToken must be the phone\'s Firebase token' });
    } else if (!APNS_TOKEN.test(apnsToken)) throw new ConvexError({ kind: 'invalid', message: 'apnsToken must be the device token in hex' });
    const t = await checkPhoneToken(ctx, token);
    const found = await ctx.db
      .query('devices')
      .withIndex('by_apnsToken', (q) => q.eq('apnsToken', apnsToken))
      .unique();
    // A row whose token is revoked, expired or gone (or an old one with no
    // token) gets no pushes (pushTargets.ts) and nobody can use it: it counts
    // as no registration, and a new one starts afresh, keeping none of it.
    const owner = found?.tokenId && found.tokenId !== t.id ? await ctx.db.get('tokens', found.tokenId) : null;
    const existing = found && (found.tokenId === t.id || (owner && !owner.revokedAt && owner.expiresAt >= Date.now())) ? found : null;
    // A live token's registration moves to this one only with proof it's the
    // same install: the pushKey it registered with, made on the phone and
    // kept in its keychain, which no query returns. And only forward, to a
    // token paired after it, as re-pairing a phone does: an older pairing
    // (a late registration from before the re-pair) can't take it back.
    // Knowing the push address alone isn't enough: that let any token take a
    // phone's pushes over.
    if (existing && owner) {
      const me = await ctx.db.get('tokens', t.id);
      const proven = existing.pushKey !== undefined && pushKey !== undefined && sameSecret(pushKey, existing.pushKey);
      if (!proven || !me || me._creationTime <= owner._creationTime) throw new ConvexError({ kind: 'forbidden', message: 'this push address is registered to another pairing' });
    }
    const key = pushKey ?? existing?.pushKey;
    const row = { apnsToken, environment, tokenName: t.name, tokenId: t.id, updatedAt: Date.now(), ...(existing?.notify ? { notify: existing.notify } : {}), ...(key ? { pushKey: key } : {}), ...(platform ? { platform } : {}), ...(webPush ? { webPush } : {}) };
    // A phone token's oldest registrations give way to a new one (or one it
    // takes over from another token), so a token holds at most
    // MAX_DEVICES_PER_TOKEN rows: a phone reinstalled gets a new APNs token,
    // and its old row stops mattering. Without a cap one token could fill
    // the table that pushes and revoking read.
    const fresh = existing?.tokenId !== t.id;
    const limits = limitKeys('device', t.id, DEVICE_LIMITS);
    if (fresh) await withinLimits(ctx, limits, 'Too many push registrations');
    if (fresh) {
      const mine = await ctx.db.query('devices').withIndex('by_tokenId', (q) => q.eq('tokenId', t.id)).take(MAX_DEVICES_PER_TOKEN + 20);
      const over = mine.length - MAX_DEVICES_PER_TOKEN + 1;
      if (over > 0) for (const old of mine.slice(0, over)) await ctx.db.delete(old._id);
    }
    if (found) await ctx.db.replace(found._id, row);
    else await ctx.db.insert('devices', row);
    if (fresh) await countLimits(ctx, limits);
    return null;
  },
});

// The F-Droid build's UnifiedPush registration needs this deployment's VAPID
// public key first (API 93): an uncompressed P-256 point, base64url. Made
// the first time anyone asks (devices:putVapidKey keeps the first one saved),
// and the same from then on. An action, as only an action can make a key.
export const webPushKey = action({
  args: { token: v.string() },
  returns: v.object({ vapid: v.string() }),
  handler: async (ctx, { token }): Promise<{ vapid: string }> => {
    await ctx.runQuery(internal.phone.phoneTokenOk, { token });
    let key = await ctx.runQuery(internal.devices.vapidKey, {});
    if (!key) {
      const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
      const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
      if (!jwk.x || !jwk.y || !jwk.d) throw new Error('VAPID key export missing a part');
      key = await ctx.runMutation(internal.devices.putVapidKey, { x: jwk.x, y: jwk.y, d: jwk.d });
    }
    const point = new Uint8Array(65);
    point[0] = 4;
    point.set(fromB64url(key.x), 1);
    point.set(fromB64url(key.y), 33);
    return { vapid: toB64url(point) };
  },
});

// For phone actions: throws as any phone call does when the token's no good.
export const phoneTokenOk = internalQuery({
  args: { token: v.string() },
  returns: v.null(),
  handler: async (ctx, { token }) => {
    await checkPhoneToken(ctx, token);
    return null;
  },
});

function fromB64url(s: string): Uint8Array {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
const toB64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

// When this phone wants a push (API 3): "away" (the default) only while
// Mike isn't at the Mac, "always", or "off".
export const setNotifications = mutation({
  args: { token: v.string(), apnsToken: v.string(), notify: v.union(v.literal('away'), v.literal('always'), v.literal('off')) },
  returns: v.null(),
  handler: async (ctx, { token, apnsToken, notify }) => {
    const row = await myDevice(ctx, await checkPhoneToken(ctx, token), apnsToken);
    if (!row) throw new ConvexError({ kind: 'notFound', message: 'this phone has not registered for notifications' });
    await ctx.db.patch(row._id, { notify });
    return null;
  },
});

// The thread this phone has on screen, with the app in front: sent when it
// opens and every half minute while it stays open, so push.notify skips this
// phone for that thread (pushTargets.ts viewingThread). open: false when it
// leaves the thread or the app goes to the background; it clears only that
// thread's mark, so a late clear for the last thread can't undo the next
// one's. No API bump: a phone ignores a backend without it, and gets pushes
// as before.
export const setViewing = mutation({
  args: { token: v.string(), apnsToken: v.string(), threadId: v.string(), open: v.boolean() },
  returns: v.null(),
  handler: async (ctx, { token, apnsToken, threadId, open }) => {
    // A thread id, not a place to keep anything: push lookups read every device row.
    if (threadId.length > 200) throw new ConvexError({ kind: 'badArgs', message: 'That is not a thread id.' });
    const row = await myDevice(ctx, await checkPhoneToken(ctx, token), apnsToken);
    // Not registered for notifications (by this token): nothing to hold back.
    if (!row) return null;
    if (open) await ctx.db.patch('devices', row._id, { viewing: { threadId, at: Date.now() } });
    else if (row.viewing?.threadId === threadId) await ctx.db.patch('devices', row._id, { viewing: undefined });
    return null;
  },
});

// The device row for this push address, if this token registered it. Another
// token's (or an old row with no token) is as good as none: knowing a phone's
// push address mustn't let a token turn its notifications off or hold them back.
async function myDevice(ctx: QueryCtx, me: { id: Id<'tokens'> }, apnsToken: string) {
  const address = pushAddress(apnsToken);
  const row = await ctx.db
    .query('devices')
    .withIndex('by_apnsToken', (q) => q.eq('apnsToken', address))
    .unique();
  return row?.tokenId === me.id ? row : null;
}

// One spelling per push address, so another token can't register the same
// phone again under a second row (and its own notify setting) by writing it
// differently: Apple's hex in lower case, as the iPhone sends it and APNs
// doesn't mind; a UnifiedPush endpoint as the URL parser writes it, without
// a fragment. A Firebase token is case-sensitive and stays as it is.
function pushAddress(address: string, platform?: 'android' | 'webpush'): string {
  if (platform === 'android') return address;
  if (platform === 'webpush' || (platform === undefined && /^https:/i.test(address))) {
    try {
      const u = new URL(address);
      u.hash = '';
      return u.href;
    } catch {
      return address;
    }
  }
  return APNS_TOKEN.test(address) ? address.toLowerCase() : address;
}

// Compares two secrets in time that doesn't depend on where they differ.
function sameSecret(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function findThread(ctx: QueryCtx, threadId: string) {
  const t = await ctx.db
    .query('threads')
    .withIndex('by_threadId', (q) => q.eq('threadId', threadId))
    .unique();
  if (!t) throw new ConvexError({ kind: 'notFound', message: 'no such thread' });
  return t;
}

// A command's photos as the runner fetches them. The URL is worked out here
// rather than taken from the phone, so a command can't send a runner off to
// fetch an address of the phone's choosing. Each must be a photo this token
// uploaded (phoneUploads), so a command can't name a runner's picture or
// project icon, which finishing it would then try to delete.
async function commandImages(ctx: QueryCtx, tokenId: Id<'tokens'>, images: Id<'_storage'>[] | undefined, max = MAX_COMMAND_IMAGES) {
  if (!images?.length) return {};
  if (images.length > max) throw new ConvexError({ kind: 'invalid', message: `at most ${max} photos` });
  const out = [];
  // Each in its place, repeats too: the text's [Picture N] markers count them in order.
  for (const storageId of images) {
    const upload = await ctx.db.query('phoneUploads').withIndex('by_storageId', (q) => q.eq('storageId', storageId)).first();
    const url = upload?.tokenId === tokenId ? await ctx.storage.getUrl(storageId) : null;
    if (!url) throw new ConvexError({ kind: 'notFound', message: 'that photo has gone' });
    out.push({ storageId, url });
  }
  return { images: out };
}

// A command's videos (API 114): each is 1 to MAX_VIDEO_CHUNKS stored files
// uploaded by this phone token (phoneUploads). Total photos + videos stays
// within MAX_COMMAND_IMAGES, and total chunks across all videos stays within
// MAX_VIDEO_CHUNKS_PER_COMMAND.
function sanitizeVideoName(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const base = raw.split(/[/\\]/).pop() ?? '';
  const cleaned = base.replace(/[^a-zA-Z0-9._ -]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 100);
  return cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned : undefined;
}

async function commandVideos(ctx: QueryCtx, tokenId: Id<'tokens'>, videos: Infer<typeof phoneVideo>[] | undefined, imageCount: number) {
  if (!videos?.length) return {};
  if (imageCount + videos.length > MAX_COMMAND_IMAGES) throw new ConvexError({ kind: 'invalid', message: `at most ${MAX_COMMAND_IMAGES} photos and videos` });
  let totalChunks = 0;
  const out = [];
  for (const video of videos) {
    if (!video.chunks.length || video.chunks.length > MAX_VIDEO_CHUNKS) {
      throw new ConvexError({ kind: 'invalid', message: `each video must have 1 to ${MAX_VIDEO_CHUNKS} chunks` });
    }
    totalChunks += video.chunks.length;
    if (totalChunks > MAX_VIDEO_CHUNKS_PER_COMMAND) {
      throw new ConvexError({ kind: 'invalid', message: `at most ${MAX_VIDEO_CHUNKS_PER_COMMAND} video chunks per message` });
    }
    const chunks = [];
    for (const storageId of video.chunks) {
      const upload = await ctx.db.query('phoneUploads').withIndex('by_storageId', (q) => q.eq('storageId', storageId)).first();
      const url = upload?.tokenId === tokenId ? await ctx.storage.getUrl(storageId) : null;
      if (!url) throw new ConvexError({ kind: 'notFound', message: 'that video has gone' });
      chunks.push({ storageId, url });
    }
    const name = sanitizeVideoName(video.name);
    out.push({ chunks, ...(name ? { name } : {}) });
  }
  return { videos: out };
}

// A runner the phone named for a new thread: one that has heartbeated here
// (runners), or "any". Anything else would wait for ever, as nothing takes it.
// Not a thread's box on a virtual runner: that runs its one thread only.
async function knownRunner(ctx: QueryCtx, runnerId: string): Promise<string> {
  if (runnerId === 'any') return runnerId;
  const r = runnerId.length > 100 ? null : await ctx.db.query('runners').withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId)).first();
  if (!r) throw new ConvexError({ kind: 'notFound', message: 'no such runner' });
  if (r.box) throw new ConvexError({ kind: 'badArgs', message: "That runner is one thread's box on a virtual runner: it takes no new threads." });
  return runnerId;
}

// Refused once WAITING_PER_RUNNER commands, or WAITING_BYTES_PER_RUNNER of
// them, wait for the runner: reads stop there, so this costs no more than
// what the runner's own pendingCommands reads. One that waits too long goes
// (sync:pruneFiles, COMMAND_KEEP_MS). Its photos are recorded in commandFiles
// so a delete elsewhere sees they're still on their way (sync.ts storageInUse).
// `issuer`: the phone or browser token that asked, kept on the row as
// issuerTokenId so only that token can take it back (cancel), and so its
// runner runs it only while that token is still good (commandSender.ts senderGone).
// Each counts against SEND_LIMITS, checked before anything else here.
async function queue(ctx: MutationCtx, issuer: Id<'tokens'>, runnerId: string, kind: 'send' | 'respond' | 'update' | 'create' | 'page' | 'share' | 'schedule' | 'picture' | 'press' | 'slashCommands' | 'interrupt' | 'designReviews' | 'respondReview' | 'parseView' | 'prStates' | 'askTask', threadId: string | undefined, args: Record<string, unknown>, startKey?: string) {
  const limits = limitKeys('send', issuer, SEND_LIMITS);
  await withinLimits(ctx, limits, 'Too many sent');
  let n = 0;
  let bytes = docBytes(args);
  // And at most half of that from one sign-in, so a stale or stolen one can't
  // fill the queue against Mike's other devices while the runner sleeps.
  let mine = 0;
  let myBytes = bytes;
  for await (const c of ctx.db.query('commands').withIndex('by_runner_state', (q) => q.eq('runnerId', runnerId).eq('state', 'pending'))) {
    bytes += docBytes(c);
    if (c.issuerTokenId === issuer) {
      mine++;
      myBytes += docBytes(c);
    }
    if (++n >= WAITING_PER_RUNNER || bytes > WAITING_BYTES_PER_RUNNER || mine >= WAITING_PER_RUNNER / 2 || myBytes > WAITING_BYTES_PER_RUNNER / 2) {
      throw new ConvexError({ kind: 'tooMany', message: 'Too much is waiting for that runner: it takes it when it next comes online.' });
    }
  }
  const commandId = await queued(ctx, { runnerId, ...(threadId ? { threadId } : {}), kind, args, ...(startKey ? { startKey } : {}), issuerTokenId: issuer, createdAt: Date.now() });
  for (const storageId of new Set(commandStorageIds(args))) await ctx.db.insert('commandFiles', { storageId, commandId });
  await countLimits(ctx, limits);
  return commandId;
}
