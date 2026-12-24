import { SHARED_PREVIEW_MAX } from './files.ts';
// The Convex mirror (docs/convex-backend.md, shape A): the runner stays the
// source of truth and copies the phone's view of each thread, the last few
// text messages, its projects, schedules and accounts, plus its own
// heartbeat, to the Convex project the phone reads; and it applies what
// the phone asks for (the `commands` table) through the same methods the
// Mac app uses. Written on change and coalesced, never per token; best
// effort, so nothing the Mac app does waits on it, and a runner with no
// internet carries on and writes each changed row once when it's back.
//
// Off unless runner.json has a `sync.url` and secrets/convex-key holds the
// key the deployment's RUNNER_KEY was set to (`npx convex env set`).
// THREADBEAR_SYNC=off turns it off whatever runner.json says, which
// check.sh sets so no test runner ever writes to the real project.
import { WAITING_FOR } from './wait-state.ts';
import { CommandIntake } from './command-intake.ts';
import { cloudDelay } from './cloud-idle.ts';
import { MEMORY_ACCESS_API_VERSION, MEMORY_API_VERSION, memoryAccessFrom, memoryAnyOn, VAULT_SYNC_API_VERSION, type MemoryBackend, type MemoryOffer, type MemoryRow } from './memory-sync.ts';
import { wellFormedJson } from './well-formed-json.ts';
import { moveInfoFrom, type MoveInfo, type MovePreview, type MoveRow, type MovesBackend } from './moves.ts';
import { START_CARD } from './cross-runner.ts';
import { asPushFailing, pushFailingText, type PushFailing } from './push-failing.ts';
import { wakeNote } from './wake-note.ts';
import type { PoolBackend } from './shared-pools.ts';
import type { DoneTasks } from './project-tasks-store.ts';
import { threadLive, type TaskBadgeCount, type ThreadLive } from './task-badge.ts';
import type { SharedPool } from './pools.ts';
import type { SharedReading } from './usage.ts';
import { isSealed, type Sealed } from './secrets.ts';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ConvexClient } from 'convex/browser';
import { UNREAD_DECLARATION, mayDropTables, parseArtifactTables, type ArtifactTableSpec } from './artifact-tables.ts';
import { phonePicture } from './project-icons.ts';
import { RunnerStats, type MachineStats } from './runner-stats.ts';
import { draftFromPhone, mergePhoneMarks, phoneReview, reviewStills } from './phone-reviews.ts';
import type { HostedPage } from './live-pages-store.ts';
import { imagesInEvent, PAGE_TYPE, pastedImagesInEvent, readReplyImage, readShareImage, readShareMedia, replyImagesInEvent, type ReplyImage, type ShareImage } from './share-images.ts';
import { extForMediaType, MAX_PHONE_VIDEO_BYTES, readVideoInfo, sniffImage, type PhoneVideoInput } from './media.ts';
import { makeFunctionReference } from 'convex/server';
import type { Clock, TimerHandle } from './clock.ts';
import type { Logger } from './log.ts';
import type { AddTextAnswer, DropAnswer, ArchiveTextBackend, TextThreadAnswer } from './archive-upload.ts';
import type { Live, PutAnswer, SegmentBackend } from './archive-put.ts';
import type { ArchiveLimits } from './archive-limits.ts';
import { agentsStillWorking, ARCHIVE_VERDICTS, ErrorCode, isEffortLevel, isPermissionMode, isProvider, remoteCreateModeOf, sentByAgent } from './protocol.ts';
import { askRuleOf, literal, unliteral, type AskViews } from './rule-cards.ts';
import type { Account, ArchiveVerdict, UnarchiveVerdict, ApprovalDecision, ApprovalOption, AskAnswer, CouncilProgress, DesignReview, EffortLevel, ReviewDraft, ImageRef, LabReviewLedger, MailReply, OpenAsk, PermissionMode, PersistedEvent, Pool, Project, Provider, Question, ReplyButton, Schedule, ThreadStartedBy, ThreadSummary } from './protocol.ts';
import { REMOTE_ALLOW_REFUSED, remoteAllowRefused, remoteCardShowsAll, summaryField } from './tools.ts';
import type { Notification } from './runner.ts';
import type { FromMac } from './runner/new-threads.ts';
import type { ScheduleBackend, StoredSchedule } from './schedules.ts';
import { followSchedules } from './schedule-follow.ts';
import { ThreadIndex, type RemoteThreads } from './thread-index.ts';
import { forbiddenText } from './backend-errors.ts';
export { forbiddenText };
import { digest, dropSyncCache, formatDigest, keepUsedSchemas, loadSyncCache, parseDigest, projectByShape, saveSyncCache, schemaId, stableStringify, SYNC_CACHE_MAX_AGE_MS, type DeepShape, type FieldShape } from './sync-cache.ts';
import { paths, readRunnerJson, writeRunnerJson } from './config.ts';
import { unplacedPictures } from './pictures.ts';
import { listFolderFor } from './files.ts';
import { Scrubber, type ScrubStatus } from './scrub.ts';
import { scrubEveryString } from './redaction.ts';
import { withholdReason } from './withhold.ts';
import { BodyCollector, prepareBody, type BodyDoc, type RawBody } from './full-sync.ts';
import type { ConvexUse, ConvexUseTally } from './convex-use.ts';
import { cutSafely } from './safe-cut.ts';
import { isPlaceNote } from './place-notes.ts';
import { siteOf } from './convex-admin.ts';
import { markReply, withNetworkCause } from './network-cause.ts';
import { credentialUrlProblem } from './secure-url.ts';
import type { FailedRunner, RemoteFailure, UpdateFailure } from './fix-update.ts';
import { atomicWriteFileSync } from './fsutil.ts';
import { noteCard, type NoteCard } from './note-card.ts';
import { findTaskViewsProblem, type TaskViewPref } from './task-view-limits.ts';
// How soon what the backend left out of a closed thread id goes again.
const CLOSED_RETRY_MS = 30_000;
// A `call` for files.list answers with at most this many entries (the backend keeps it a day).
const CALL_ENTRIES = 500;

// At most one write per thread this often while a turn runs: a running
// thread's preview and working line change many times a second.
export const SYNC_COALESCE_MS = 2000;
export const HEARTBEAT_MS = 60_000;
// How soon a command for a thread between two runners is looked at again.
export const ARRIVING_RETRY_MS = 5_000;
// How many heartbeats a finishCommand that failed is tried again with.
const FINISH_TRIES = 60;
// How often other runners' usage readings are read (followSharedUsage).
export const SHARED_USAGE_POLL_MS = 5 * 60_000;
// Threads per upsert mutation, and messages per append.
export const SYNC_BATCH = 50;

// push(...items) and unshift(...items) pass each item as an argument, and a
// whole history's worth (hundreds of thousands) overflows the stack
// (THREADBEAR-28, putting a failed flush's messages back). These don't.
// Where a start sends a thread's messages from: after the mirror's newest,
// unless that's past the thread's own last seq. No row this runner sent can
// be, so one there was written by something else (an old copy of the main
// key writing as this runner, Daybreak 178), and taken as the head it would
// keep everything after it from ever going up. Its whole history goes again
// instead: writing a message twice is harmless.
export function sendFrom(t: { lastSeq: number }, head: number | undefined): number {
  return head === undefined || head > t.lastSeq ? 0 : head;
}

export function appendAll<T>(target: T[], items: readonly T[]): void {
  for (const item of items) target.push(item);
}

export function prependAll<T>(target: T[], items: readonly T[]): void {
  if (!items.length) return;
  const rest = target.splice(0);
  appendAll(target, items);
  appendAll(target, rest);
}
const MESSAGE_BATCH = 100;
// A message longer than this is cut on the phone; the Mac has it all.
export const MESSAGE_CHARS = 8000;
// A login's note (role "note") is a sentence or two of the runner's.
const NOTE_CHARS = 500;
// A runner's wake reason (`wakeReason`) is a few words: its note's header.
const WAKE_REASON_CHARS = 200;
// A plan gets more room: it's read whole on the phone before Go ahead, and
// one cut at 8,000 would hide the steps at the end that it approves.
export const PLAN_CHARS = 24_000;
// Older messages per "Load earlier messages" on the phone.
export const PAGE_SIZE = 50;
// How many events are read back for a page or the first text message.
const PAGE_EVENTS = 2000;
// Events read at a time when backfilling a thread's history.
const BACKFILL_EVENTS = 5000;
// How often presence is checked. A push is decided with whatever the backend
// last heard, so this is how late "away" can be.
export const PRESENCE_MS = 15_000;
// A row whose only change is its preview line or unread dot waits this long
// after the row's last write. On Mike's M5 those were 73% of row changes (110
// and 42 of 208 in 20 minutes on 5 Nov; unread often flips straight back),
// and each write re-runs phone:threads for every open phone and browser
// (about 40 KB). The message itself still arrives at once, and anything that
// needs Mike changes more than these so goes straight away.
export const PREVIEW_HOLD_MS = 20_000;
// How often a project goes up only because its lastActivityAt moved. A turn
// moves it, and a project's row with long notes is tens of KB to read and write.
export const PROJECT_ACTIVITY_MS = 10 * 60_000;
// How often a login's row goes up with a reading copied from another runner.
// One reading used to ripple: each of three runners copied it to its own row,
// three writes and nine re-runs of every runner's sync:sharedUsage (about 70 MB
// a day). The runner that made the reading still writes it at once, which is
// what the others read; a copy on this row is only what a phone shows.
export const USAGE_COPY_MS = 10 * 60_000;
// How long a start with a saved record waits before comparing rows with it. A
// thread's patch links load a moment after the runner starts, so comparing at
// once sees every thread with links as changed (464 of Mike's 716, each start).
export const SETTLE_MS = 20_000;
// linkSent's "the mirror's link isn't known": never a slug.
const LINK_UNKNOWN = '?';
// How often a row whose thread's messages are held for it is tried again.
const ROW_RETRY_MS = 60_000;
// How often what's been sent is saved (sync-cache.ts), and on stopping.
const CACHE_SAVE_MS = 30_000;
const BACKOFF_MIN_MS = 5000;
const BACKOFF_MAX_MS = 5 * 60_000;
const POST_TIMEOUT_MS = 15_000;
// How long pictures wait after a runner key's upload allowance said "later".
const PICTURES_PAUSE_MS = 10 * 60_000;
const ALL: ('inbox' | 'snoozed' | 'archived')[] = ['inbox', 'snoozed', 'archived'];

type SyncConfig = {
  enabled: boolean;
  url?: string;
  site?: string;
  siteRefused?: string;
  // Why runner.json's (or THREADBEAR_SYNC_URL's) url wasn't used (config.ts):
  // the off reason in place of "no sync.url".
  urlRefused?: string;
  name?: string;
  runnerId?: string;
  icon?: string;
  pastedPictures?: boolean;
  // Full sync (docs/archive/full-convex.md step 4): tool output, input and diffs go up too.
  // Off unless it's asked for; off, nothing here writes eventBodies.
  // false hides the estimate's warning near Convex's Free limits (convex-use.ts).
  usageWarning?: boolean;
  full?: boolean;
};

// runner.status's `sync` (docs/protocol/moves.md, "Sync").
// The backend API version this runner was built for (convex/version.ts; a unit
// test keeps them equal). sync:heartbeat answers with the backend's, and a
// lower one means its backend hasn't been deployed since this runner was:
// said in runner.status, tb status and the log rather than stopping, since
// the runner only adds to what it sends while the number stays the same.
// API 134: a `send` command can say an agent sent it (`by: "agent"`, with
// its ceiling and outside source). relay.ts AGENT_SEND_API.
// API 135: a `create` command and a request for a thread on another runner
// can carry `outside`, so a thread a held-back one starts elsewhere starts
// held back as it would here.
// API 136: a `create` command can say an agent's thread asked for it (`by:
// "agent"`, `starter`). relay.ts AGENT_CREATE_API.
// API 137: sync:artifactsList, every hosted page for the Live pages list.
// API 138: a `create` can say its replies go back to its starter
// (`passedBack`), and a `send` can be a note from the main Mac's own tools
// (`by: "runner"`, `wakeReason`). relay.ts PASSED_BACK_API, RUNNER_SEND_API.
// API 139: a Claude login's spend-limit retry time travels with its usage.
// API 140: read one hosted page into the desktop viewer.
const ARTIFACT_PREVIEW_API_VERSION = 140;
const SPEND_LIMIT_API_VERSION = 139;
// API 141: task capture, membership and activity history.
// API 142: phone:create accepts a retry key for queued text threads.
// API 143: the other-runner lists can say when a personal cloud runner can be woken.
// API 144: the main Mac says which runners get its memory
// (memory-sync.ts MEMORY_ACCESS_API_VERSION, memory-access.ts).
// API 145: thread rows carry `doneTasks`, the done card's Tasks strip, and
// phone:update takes taskClosing (DONE_TASKS_API_VERSION; its trackOffer is
// refused since offers were retired, 18 Dec 2026).
// API 146: sync:deleteProjectTasks, a task deleted for good (tasks.delete).
// API 147: phone:createTask takes details and threadId (Save as task on the phone and web).
// API 148: the heartbeat's `taskBadge` (task-badge.ts), the Tasks count for the phone and web.
// API 149: a note row carries `noteCard`, what its pill shows (note-card.ts).
// API 150: an open card's asks carry `rule`, a rule card's change in parts.
// API 151: the archive's text files (convex/archive.ts, ARCHIVE_TEXT_API_VERSION).
// API 152: the archive's text limit, re-sends and kept marks (ARCHIVE_LIMITS_API_VERSION).
// API 153: phone:createTask's autoFields, kept on the row as `autoFill` for
// this runner's model to fill in (project-tasks-store.ts heard).
// API 154: thread numbers for the archive's index segments (archive:nums, ARCHIVE_NUMS_API_VERSION).
// API 155: phone:updateTask, a task changed from the phone's Tasks screen
// (project-tasks-store.ts heard takes the row as it comes).
// API 156: an unarchive can carry Quiet inbox's "Should've shown me" verdict,
// which the website's and the phones' note button sends (the `update`
// command below) and relay.ts sends on to another runner's thread
// (SHOULD_HAVE_SHOWN_API there).
// API 157: thread rows carry `council`, a running council's stage bar
// (COUNCIL_BAR_API_VERSION).
// API 158: userPrefs carries the Mac's saved task views (TASK_VIEWS_API_VERSION).
// API 159: the website's `parseView` command, and the heartbeat's `parseView`
// saying this runner answers it (PARSE_VIEW_API_VERSION).
// API 160: sync:projectTasksSince, only the tasks that changed (TASK_SINCE_API_VERSION).
// API 162: sync:appendBodies takes `unknownJob` on a withheld body (a read of a
// job its runner lost track of, whose full body the backend then keeps).
// API 163: thread rows carried `nextNotes`, why each follow-up is suggested,
// until 23 Dec 2026. Not sent any more.
// API 164: the heartbeat's `taskBadges`, a pill per saved view holding a
// badge colour (task-badge.ts taskBadges, TASK_BADGES_API_VERSION).
// API 165: a note card's `full` and the kind `model` (NOTE_CARD_FULL_API_VERSION).
// API 166: phone:carryOn, and a `create` with `carryOn` naming its source
// thread: a done-card follow-up started in a new thread (protocol.ts
// CARRY_ON_API_VERSION, threads.carryOn).
// API 167: a note row carries `startedThreadId`, the thread its follow-up was
// started in (STARTED_THREAD_API_VERSION).
// API 168: an owned schedule carries `waitingFor`
// (SCHEDULE_WAITING_FOR_API_VERSION).
// API 169: the archive's index segments go up: archive:liveSegments,
// archive:indexUploadUrl and the archive:putSegment action
// (ARCHIVE_SEGMENTS_API_VERSION).
// API 170: thread rows and threadIndex rows carry `turnStartedAt`, when the
// turn under way started (TURN_START_API_VERSION).
// API 171: a shared pool carries `keepThreads` (POOL_KEEPS_API_VERSION).
// API 172: the owner's cloud runner (CLOUD_HOST_API_VERSION).
// API 173: message and note rows carry `reply`, the email or message that woke
// the thread, and thread rows `keepWaiting` (KEEP_WAITING_API_VERSION).
// API 174: phone:messages returns a row's `reply` too.
// API 175: the phones' and website's `prStates` command, and the heartbeat's
// `prStates` saying this runner answers it (PR_STATES_API_VERSION).
// API 176: a thread started on the cloud runner from Runs on
// (CLOUD_HOST_API_VERSION, raised to it).
// API 177: a task's Ask librarian box on the phones and the website: the
// `askTask` command, and the heartbeat's `askTask` saying this runner answers
// it (ASK_TASK_API_VERSION).
// API 178 (this fork): private snapshots shared from desktop file previews.
export const BACKEND_API_VERSION = 178;
// An index segment's part (up to 8 MiB) is given the time it takes at a
// slow uplink (1 Mbit/s: a phone hotspot, hotel wifi), never less than any
// other POST: at 15 s a part needs 4.5 Mbit/s, so a slower link could never
// put a period of more than a small part.
const INDEX_PART_BITS_A_SECOND = 1_000_000;
export function indexPartTimeoutMs(bytes: number): number {
  return Math.max(POST_TIMEOUT_MS, Math.ceil((bytes * 8 * 1000) / INDEX_PART_BITS_A_SECOND));
}
// From this one a row can carry the reply that woke its thread, and the
// thread's whose reply it was while its wait can be put back, for another
// Mac (relay.ts). An older backend's validator would turn both down.
export const KEEP_WAITING_API_VERSION = 173;
// From this one the backend takes the archive's text files (archive:textUploadUrl,
// the /archive/upload route, archive:addText; archive-upload.ts). Older, nothing uploads.
const ARCHIVE_TEXT_API_VERSION = 151;
// API 152: the archive's limits (archive:setLimits, textLimits), its usage
// alone (textUsage), and a re-send's ticket and a file's size
// (textUploadUrl `resend`, `bytes`) and a drop that keeps the thread's
// mark (dropText `keep`). Sent only to a backend of 152 or later, which an
// older one would refuse as arguments it doesn't know.
const ARCHIVE_LIMITS_API_VERSION = 152;
// API 154: archive:nums, the numbers the index segments key threads by
// (archive-build.ts). Against an older backend no segment is built, and
// tb status says why; nothing else changes.
const ARCHIVE_NUMS_API_VERSION = 154;
// API 169: the index segments' put (archive-put.ts). Against an older
// backend none is called: `tb archive build --upload` says the backend is
// too old, and nothing else changes.
const ARCHIVE_SEGMENTS_API_VERSION = 169;
const TASK_BADGE_API_VERSION = 148;
// The heartbeat's taskBadges (docs/protocol/task-workspace.md, "The Tasks badge").
export const TASK_BADGES_API_VERSION = 164;
// The heartbeat's agentFinished (docs/protocol/task-workspace.md, "Closing on the done card").
const AGENT_FINISHED_API_VERSION = 161;
// From this one a note row (role "note") carries `noteCard`, so the phones
// and the website draw its pill as the Mac does; before it the validator
// refuses the field, and they draw a plain pill from the words.
export const NOTE_CARD_API_VERSION = 149;
// From this one a note card can carry `full` (the box's words when they
// aren't the whole note) and the kind `model`; before it the validator
// refuses `full`, and a kind it doesn't know is kept as "other".
export const NOTE_CARD_FULL_API_VERSION = 165;
// From this one a follow-up's note row can carry `startedThreadId`, so its
// pill opens that thread on the phones, the website and another Mac; before
// it the validator refuses the field, and the note is only words.
export const STARTED_THREAD_API_VERSION = 167;
const beforeFull = ({ full: _, ...card }: NoteCard): NoteCard => (card.kind === 'model' ? { ...card, kind: 'other' } : card);
export const TASK_WORKSPACE_API_VERSION = 141;
export const TASK_DELETE_API_VERSION = 146;
// From this one the runner follows only the tasks that changed
// (sync:projectTasksSince, project-tasks-store.ts connect) rather than the whole list.
export const TASK_SINCE_API_VERSION = 160;
export const ARTIFACT_LIST_API_VERSION = 137;
const HELD_CREATE_API_VERSION = 135;
// This fork's shared previews use a separate version from upstream's follow-up notes.
const SHARED_PREVIEWS_API_VERSION = 178;
// API 131: optional Linear-style metadata (`list`, `priority`, `kind`, `links`) on projectTasks.
export const PROJECT_TASK_METADATA_API_VERSION = 131;
// API 130: usagePools entries carry optional `folderKept: true` for pools tied
// to specific folders, so phones skip them as defaults and don't remember them.
export const POOL_FOLDER_KEPT_API_VERSION = 130;
// From this one sync:artifactAccessRequests and sync:resolveArtifactAccessRequest
// carry visitor access requests for private hosted HTML pages.
export const ARTIFACT_ACCESS_REQUESTS_API_VERSION = 129;
// From this one sync:threadsOf, messageHeads, sharedThreads and prune go a
// page at a time (`cursor`), as a runner key's whole lists can be more than
// one call may read (Daybreak 230).
export const LIST_PAGES_API_VERSION = 128;
// The most pages one of those reads before giving up: 3,000 threads (a
// runner key's most) at 64 a page is 47, and the main Mac's are its own.
const MAX_LIST_PAGES = 1_000;
const OLD_BACKEND = Symbol('a backend from before list pages');
const SCHEDULE_SAFE_SAVE_API_VERSION = 127;
const MOVE_LOOKUP_API_VERSION = 127;
// API 162: a body's `unknownJob` mark.
const JOB_MARK_API_VERSION = 162;
// From this one project tasks live in Convex (project-tasks-store.ts).
const PROJECT_TASKS_API_VERSION = 122;
// Schedule saves, deletes, run requests and claims compare execution
// authority in the backend transaction.
const SCHEDULE_AUTHORITY_API_VERSION = 120;
const PHONE_VIDEOS_API_VERSION = 114;
// From this one an approval card on the thread's row carries `reason`, what
// made it ask (Auto's safety check, a rule, a hook), so the phones and the
// website say why as the Mac does (Ville's fork, 16 Nov 2026). An older
// backend's validator would turn the row down, so it goes without.
export const APPROVAL_REASON_API_VERSION = 113;
const ARTIFACTS_API_VERSION = 109;
// A page's rows for its owner, in pages, with table row counts.
const ARTIFACT_DATA_API_VERSION = 123;
// sync:artifactDataWatch: an open Data view follows its page's rows.
const ARTIFACT_WATCH_API_VERSION = 125;
const INDEX_POOL_API_VERSION = 101;
export const NEXT_PICK_API_VERSION = 103;
// From this one an account can carry `resetHint` and `usage.resets` (with its
// readAt), and a `call` can be accounts.useReset.
export const RESET_HINT_API_VERSION = 104;
// logins.sealKey and logins.share calls (login-share.ts).
export const SHARE_LOGINS_API_VERSION = 105;
// Mobile model picker parity: runner defaults on heartbeat, thread poolId /
// modelInUse / effort / effortInUse, account model descriptions & planEnded,
// and phone:update settings changes.
export const MOBILE_PICKER_API_VERSION = 107;
// The main Mac must confirm Start it with the runner that holds the card.
export const LIVE_REQUEST_API_VERSION = 108;
// A logins call older than this is refused (the clocks' drift included).
const SHARE_STALE_MS = 5 * 60_000;
// From this one sync:removeThreads takes the runner's id and leaves a row
// that's another runner's alone (a thread moved away), whatever the key.
export const REMOVE_OWN_ROWS_API_VERSION = 92;
// From this one a message row can be a login's note (role "note"): a thread
// that moved to another login or is waiting for room says so on another Mac.
export const LOGIN_NOTES_API_VERSION = 78;
const HELD_NOTES = 200;
// From this one sync:sharedThreads lists a runner's rows shared by link, which
// it checks against its own threads on every start and every
// SHARE_RECONCILE_MS (reconcileShares).
const SHARED_THREADS_API_VERSION = 60;
// How often the shared rows are checked again while the runner keeps running:
// a stop or a delete the mirror missed doesn't wait for the next start.
const SHARE_RECONCILE_MS = 60 * 60_000;
// From this one a runner key's archived threads stay in the sidebar table, so
// those an older backend dropped go again, once (thread-index.ts resendArchived).
const ARCHIVED_INDEX_API_VERSION = 54;
// From this one the main Mac reads and steers other runners' threads through
// the backend (convex/relay.ts): commands can be `interrupt` or `call`, and a
// pending approval carries its event's seq (docs/protocol/runners.md, "Other
// runners' threads through the backend").
const RELAY_API_VERSION = 44;
// From this one a user's message row says how many pictures it came with
// (`pictures`), and the main Mac's relay reads them (relay:picturesAtSeqs),
// so another Mac shows them without guessing from the words.
export const MESSAGE_PICTURES_API_VERSION = 87;
// From this one a user's message row carries the asks it answered
// (`answers`), so the phone draws them as answers, as the Mac does.
const MESSAGE_ANSWERS_API_VERSION = 89;
// From this one a runner's own message row says why it sent it
// (`wakeReason`), so the phones, the website and another Mac head its note
// as this Mac does ("Sent by the runner: codex answered").
export const MESSAGE_WAKE_REASON_API_VERSION = 98;
// From this one an accounts row carries a Claude login's sign-in
// (loginEndsAt, signedOut, yearToken's madeAt), for the Mac's Settings > Runners,
// and a `call` can be accounts.yearToken.
export const LOGIN_STATE_API_VERSION = 90;
// From this one the Mac app's Settings > Runners can ask for every runner's machine
// figures (runners.stats): sync:watchRunnersFromMac and sync:runnerStatsList,
// on top of the website's runnerStats rows (API 45).
export const MAC_RUNNER_STATS_API_VERSION = 46;
// From this one an owned schedule can carry `poolId`, the pool that picks
// its threads' login. An older backend's validator would turn it down.
export const SCHEDULE_POOLS_API_VERSION = 36;
// From this one an owned schedule can carry `check`.
const SCHEDULE_CHECK_API_VERSION = 51;
// From this one it can carry `checkTimeoutSecs` too.
const SCHEDULE_CHECK_TIMEOUT_API_VERSION = 55;
// From this one it can carry `provider`, the kind of login in its pool.
export const SCHEDULE_PROVIDER_API_VERSION = 97;
// From this one it can carry `starThreads`: each new thread starts starred.
export const SCHEDULE_STAR_API_VERSION = 100;
export const SCHEDULE_MODEL_FALLBACK_API_VERSION = 115;
// From this one it can carry `waitingFor`, the thread's own work it watches.
export const SCHEDULE_WAITING_FOR_API_VERSION = 168;
// Pools shared between runners: the pools table (shared-pools.ts).
const SHARED_POOLS_API_VERSION = 38;
// From this one sync:pools gives other runners' keys a member that has an
// email and a runner id too, so a login sharing its email with another
// here can be saved by id (pools.ts memberOf, issue 18).
const POOL_PINS_API_VERSION = 75;
const POOL_BACKUPS_API_VERSION = 111;
// A shared pool can carry `keepThreads`.
const POOL_KEEPS_API_VERSION = 171;
// Other runners' usage readings of the same logins (sync:sharedUsage).
const SHARED_USAGE_API_VERSION = 39;
// From this one the backend scrubs secrets again before storing what a runner
// sends (convex/redaction.ts). A runner scrubs first either way.
// From this one the backend takes tool output (sync:appendBodies) and a `picture`
// command's upload. Older, a runner with sync.full on sends none of it.
export const BODIES_API_VERSION = 52;
// How much goes up in a mutation, and how much can wait for Convex in memory; past
// that the oldest are given up on, and those tools show as kept on the runner.
const BODY_BATCH_ROWS = 50;
const BODY_BATCH_BYTES = 512 * 1024;
const BODY_QUEUE_ROWS = 2000;
const BODY_QUEUE_BYTES = 64 * 1024 * 1024;
// What a start reads to catch up on tools that finished while it was away. A longer
// gap isn't worth reading: forward from there.
const BODY_CATCHUP_EVENTS = 20_000;
// Events looked through to find a tool's result for a tapped picture.
const PICTURE_SCAN_EVENTS = 2000;
export const SCRUB_API_VERSION = 47;
// From this one sync:sharedUsage takes this runner's id and doesn't read its
// rows, so it doesn't re-run for this runner's own writes.
export const SHARED_USAGE_OTHERS_API_VERSION = 48;
// From this one the scheduler follows only the schedules written since it last
// heard (sync:schedulesSince), rather than the whole table on every change.
const SCHEDULES_FOLLOW_API_VERSION = 48;
export function sharedUsageArgs<K>(key: K, runnerId: string | undefined, backend: number): { key: K; runnerId?: string } {
  // An older backend's validator would turn the extra argument down.
  return runnerId && backend >= SHARED_USAGE_OTHERS_API_VERSION ? { key, runnerId } : { key };
}
// From this one a thread's row carries its open card of asks and a finished
// turn's next steps, and a message row can be `summary` (end_turn's
// bullets), so the phone shows end-of-turn cards. An older backend's
// validators would turn the write down, so it gets them without.
const ASKS_API_VERSION = 14;
// From this one an ask on that card keeps its optionNotes (what each answer
// does), so the relay's card on a Mac draws them; an older backend's
// validator doesn't know the field, so it gets the asks without.
export const OPTION_NOTES_API_VERSION = 61;
// From this one an ask keeps its `rule` (a rule card's change in parts,
// rule-cards.ts), so another Mac draws the change in a block; an older
// backend's validator doesn't know the field, so it gets the asks without,
// and their words say the same.
export const ASK_RULE_API_VERSION = 150;
// From this backend version a project's picture goes up to file storage
// (sync:iconUploadUrl, sync:setProjectIcon); an older backend gets the
// project without it and the phone shows its symbol or first letter.
export const ICONS_API_VERSION = 5;
// From this one a thread's row carries `share` ("off" included) and a shared
// thread's pictures go to file storage (docs/website.md, "Sharing"). An
// older backend's validator would turn the whole write down, so it gets
// the row without it, and the link doesn't work until it's deployed.
export const SHARE_API_VERSION = 8;
// From this one schedules live in the backend (step 6; docs/protocol/projects.md,
// Schedules, "Runners"): the scheduler is attached once a heartbeat says
// so, and from then on writes them there itself, so they aren't mirrored.
export const SCHEDULES_API_VERSION = 9;
// From this one the heartbeat carries the runner's icon (machine.ts); an
// older backend's validator would turn the heartbeat down.
export const RUNNER_ICON_API_VERSION = 11;
// From this one there's the sidebar table (thread-index.ts).
const THREAD_INDEX_API_VERSION = 12;
// From this one a thread's row carries `woke` (back from hibernating, not
// opened yet), for the phone's "Woke up". An older backend's validator
// would turn the row down, so it goes without.
export const WOKE_API_VERSION = 13;
// From this one a thread's row carries what the phone's sections need to
// match the Mac's (app ThreadSections): `needs`, `pendingReviews` and
// `waitingForRoom`. An older backend's validator would turn the row down,
// so it goes without them.
export const SECTIONS_API_VERSION = 15;
// From this one a thread's row carries `waitingForNetwork`, so the phone's
// row says Waiting for connection rather than Failed.
export const NETWORK_WAIT_API_VERSION = 34;
// From this one a thread's row carries `council` (ThreadSummary.council), the
// stage bar's state while a council runs, for the phone and the website. An
// older backend's validator would turn the row down, so it goes without.
export const COUNCIL_BAR_API_VERSION = 157;
// From this one an account's row carries its models (each with its effort
// levels) and its own effort, for the phone's new thread pickers. An older
// backend's validator would turn the list down, so it goes without.
export const MODELS_API_VERSION = 20;

// From this one a thread's row carries `startedBy`, for the phone's byline.
// An older backend's validator would turn the row down, so it goes without.
export const STARTED_BY_API_VERSION = 22;

// From this one a threadIndex row carries `startedBy` too, for the Mac's
// byline on another runner's threads.
const INDEX_STARTED_BY_API_VERSION = 23;

// From this one the pictures in agents' replies and pinned pictures go to
// file storage for the phone, for every thread (sync:addReplyImage).
export const REPLY_IMAGES_API_VERSION = 24;
// From this one a message row says which turn it's from (`turn`), so the phone
// can tell a turn the CLI started itself, which no message marks, from the one
// before. An older backend's validator would turn the write down.
export const TURNS_API_VERSION = 26;
// From this one thread and threadIndex rows carry `starredAt` and phone:update
// takes `star`. An older backend's validator would turn the row down, so it
// goes without.
export const STARS_API_VERSION = 27;
// From this one a thread's row carries `links`, its patches' url actions, so
// the phone shows them as buttons that open there. An older backend's
// validator would turn the row down, so it goes without.
export const LINKS_API_VERSION = 28;
// The other runners' rows can be watched from where the last answer left off
// (sync:otherRunnersList and sync:threadIndexSince), rather than read whole
// on every change.
const INDEX_SINCE_API_VERSION = 29;
// sync:runnerOrder and sync:setRunnerOrder, for the Mac's Settings > Runners.
const RUNNER_ORDER_API_VERSION = 58;
// sync:starredModels and sync:setStarredModels, for model picker favourites shared across Mac and phones.
export const STARRED_MODELS_API_VERSION = 116;
// sync:userPrefs and sync:setUserPrefs, for cross-device user preferences (recentSlash, lastPicker, accent, dictationWords).
export const USER_PREFS_API_VERSION = 118;
// userPrefs.taskViews, the Mac's saved task views: an older backend's validator
// refuses the whole patch with it in, so it goes only to this one or later.
export const TASK_VIEWS_API_VERSION = 158;
// The heartbeat's `parseView`: this runner reads the website's saved view
// sentences (a `parseView` command). An older backend's validator refuses it.
export const PARSE_VIEW_API_VERSION = 159;
// A `parseView` command older than this isn't read: the website stopped
// waiting for it after a minute, so a model call would be for nobody.
export const PARSE_VIEW_STALE_MS = 2 * 60_000;
// The queue parseView commands wait in, apart from the other threadless ones (no thread id looks like it).
const PARSE_VIEW_LINE = ':parseView';
// The heartbeat's `prStates`: this runner says what a PR's title and state are
// for its pill on a phone or the website (a `prStates` command).
export const PR_STATES_API_VERSION = 175;
// Those apps wait 20 seconds; past this gh would be asked for nobody.
export const PR_STATES_STALE_MS = 60_000;
// gh can take seconds, so these wait in a line of their own too.
const PR_STATES_LINE = ':prStates';
// The heartbeat's `askTask`: this runner answers a task's Ask librarian box on
// the phones and the website (an `askTask` command, task-ask.ts).
export const ASK_TASK_API_VERSION = 177;
// Not started past this: the box takes one back after 45 seconds unstarted,
// and a change made after it said nothing was would be a surprise.
export const ASK_TASK_STALE_MS = 60_000;
const ASK_TASK_LINE = ':askTask';
export const MAX_STARRED_MODELS = 100;
const MAX_STARRED_MODEL_LEN = 200;

const USER_PREF_ACCENTS = ['system', 'fur', 'honey', 'berry', 'rose', 'plum', 'sky', 'moss', 'slate'] as const;
const USER_PREF_ACCENT_SET = new Set<string>(USER_PREF_ACCENTS);
const USER_PREF_FIELDS = ['recentSlash', 'lastPicker', 'accent', 'dictationWords', 'taskViews'] as const;

type LastPickerPrefs = {
  poolId?: string;
  poolProviders?: Record<string, string>;
  models?: Record<string, string>;
  efforts?: Record<string, string>;
};

export type UserPrefsPatch = {
  recentSlash?: string[];
  lastPicker?: LastPickerPrefs;
  accent?: string;
  dictationWords?: string[];
  taskViews?: TaskViewPref[];
};

export type UserPrefsSnapshot = UserPrefsPatch & {
  revs: Record<string, number>;
};

function validPrefStr(v: unknown, maxLen: number): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= maxLen && !/[\u0000-\u001f\u007f]/.test(v);
}

function parsePrefMap(raw: unknown, maxKey: number, maxVal: number, label: string): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${label} must be an object`);
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > 50) throw new Error(`${label} must have at most 50 entries`);
  const out: Record<string, string> = {};
  for (const [k, val] of entries) {
    if (!validPrefStr(k, maxKey) || !validPrefStr(val, maxVal)) throw new Error(`invalid entry in ${label}`);
    out[k] = val;
  }
  return out;
}

/** userPrefs.get's answer and userPrefs.updated's params (docs/protocol/connection.md). */
export type UserPrefsEnvelope<P extends UserPrefsSnapshot | null = UserPrefsSnapshot | null> = { prefs: P; synced: boolean; fields: string[]; pending: boolean };

function withoutTaskViews(patch: UserPrefsPatch): UserPrefsPatch {
  const rest = { ...patch };
  delete rest.taskViews;
  return rest;
}

export function validateUserPrefsPatch(raw: unknown): UserPrefsPatch {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('patch must be an object');
  const obj = raw as Record<string, unknown>;
  const out: UserPrefsPatch = {};
  if (obj.recentSlash !== undefined) {
    if (!Array.isArray(obj.recentSlash) || obj.recentSlash.length > 30 || !obj.recentSlash.every((c) => validPrefStr(c, 100))) {
      throw new Error('recentSlash must be at most 30 commands of up to 100 characters');
    }
    out.recentSlash = [...new Set(obj.recentSlash)];
  }
  if (obj.lastPicker !== undefined) {
    if (!obj.lastPicker || typeof obj.lastPicker !== 'object' || Array.isArray(obj.lastPicker)) {
      throw new Error('lastPicker must be an object');
    }
    const lp = obj.lastPicker as Record<string, unknown>;
    const cleaned: LastPickerPrefs = {};
    if (lp.poolId !== undefined) {
      if (!validPrefStr(lp.poolId, 100)) throw new Error('lastPicker.poolId is invalid');
      cleaned.poolId = lp.poolId;
    }
    if (lp.poolProviders !== undefined) cleaned.poolProviders = parsePrefMap(lp.poolProviders, 100, 50, 'lastPicker.poolProviders');
    if (lp.models !== undefined) cleaned.models = parsePrefMap(lp.models, 50, 200, 'lastPicker.models');
    if (lp.efforts !== undefined) cleaned.efforts = parsePrefMap(lp.efforts, 50, 30, 'lastPicker.efforts');
    out.lastPicker = cleaned;
  }
  if (obj.accent !== undefined) {
    if (typeof obj.accent !== 'string' || !USER_PREF_ACCENT_SET.has(obj.accent)) {
      throw new Error(`accent must be one of ${USER_PREF_ACCENTS.join(', ')}`);
    }
    out.accent = obj.accent;
  }
  if (obj.dictationWords !== undefined) {
    if (!Array.isArray(obj.dictationWords) || obj.dictationWords.length > 200) {
      throw new Error('dictationWords must be at most 200 words');
    }
    const seen = new Set<string>();
    const words: string[] = [];
    for (const item of obj.dictationWords) {
      if (typeof item !== 'string') throw new Error('dictationWords entries must be strings');
      const w = item.trim();
      if (!validPrefStr(w, 80)) throw new Error('dictationWords entries must be 1 to 80 printable characters');
      const lower = w.toLowerCase();
      if (!seen.has(lower)) {
        seen.add(lower);
        words.push(w);
      }
    }
    out.dictationWords = words;
  }
  if (obj.taskViews !== undefined) {
    const problem = findTaskViewsProblem(obj.taskViews);
    if (problem) throw new Error(problem);
    out.taskViews = obj.taskViews as TaskViewPref[];
  }
  return out;
}

export function validStarredModelKey(key: unknown): key is string {
  if (typeof key !== 'string' || !key || key.length > MAX_STARRED_MODEL_LEN) return false;
  if (/[\u0000-\u001f\u007f]/.test(key)) return false;
  const sep = key.indexOf(':');
  return sep > 0 && sep < key.length - 1;
}
// Virtual runners from the Mac (docs/virtual-runners.md, slice 5): boxes:runnerServices to watch, startThread with cwd, cloud tokens' states.
const VIRTUAL_RUNNERS_API_VERSION = 94;
const CLOUD_HOST_API_VERSION = 176;
// Moving a thread to another runner (convex/moves.ts).
const MOVES_API_VERSION = 64;
// sync:takeCommand takes `attempt`, and relay:decideRequest `claim`, so a take
// or a claim whose answer was lost can ask again.
export const COMMAND_ATTEMPT_API_VERSION = 85;
// Only the projects that changed go up (sync:upsertProjects), after the
// whole list once per start.
export const PROJECTS_DIFF_API_VERSION = 30;
// From this one a project's notes go up only when they change (the backend
// keeps them in a row of their own), so a state update doesn't rewrite them.
export const NOTES_APART_API_VERSION = 50;
// Since this API: sync:upsertAccounts, one account's usage moving rewrites
// that account rather than all of them; a heartbeat says firstSeen.
const ACCOUNTS_DIFF_API_VERSION = 37;
// From this one a thread's row carries `asked`, what Mike last said to it,
// for the phone's row. An older backend's validator would turn the row
// down, so it goes without.
export const ASKED_API_VERSION = 31;
// From this one a thread's row carries `wakeNote` (wake-note.ts), what a
// hibernating thread waits for. An older backend's validator would turn the
// row down, so it goes without.
export const WAKE_NOTE_API_VERSION = 49;
// From this one a threadIndex row carries `asked` too, for the Mac's
// "You: ..." under another runner's threads.
const INDEX_ASKED_API_VERSION = 32;
// From this one the first message row of a turn the CLI started itself, as
// background work finished, carries `wokeBy`, what finished, for the
// phone's "6 min later · Mine the repo finished" divider. An older
// backend's validator would turn the row down, so it goes without.
export const WOKE_BY_API_VERSION = 33;
// From this one a message row whose text links button:<id> carries those
// buttons' state (docs/protocol/events.md, "Reply buttons"), sent again when one is
// pressed, and the phone can queue a `press` command. An older backend's
// validator would turn the row down, so it goes without.
export const BUTTONS_API_VERSION = 59;
// From this one a message row can be `plan`: a Plan first plan
// (plan.proposed) in full, for the phone's plan card and sheet. An older
// backend's validator would turn the row down, so it goes as a plain reply.
export const PLAN_API_VERSION = 72;
// From this one a thread row's pendingApproval can be a secret (docs/protocol/threads.md,
// "Secrets"), answered with phone:secret. An older backend's validator would
// turn the whole row down, so it goes without the card.
export const SECRETS_API_VERSION = 35;
// From this one a runner reports its machine's figures while someone's watching
// (runner-stats.ts), and its heartbeat carries `pressure`; an older backend's
// validator would turn the heartbeat down.
const RUNNER_STATS_API_VERSION = 45;
// From this one a heartbeat can carry `followProblem` (follow-origin.ts); an
// older backend's validator would turn the heartbeat down.
const FOLLOW_PROBLEM_API_VERSION = 67;
// From this one a heartbeat can carry `updateFailed`, a following machine's
// failed update for the main Mac to fix (fix-update.ts), and the main key
// reads it with the other runners' rows. An older backend's validator would
// turn the heartbeat down, so there the machine hands the fix over itself.
export const UPDATE_FAILED_API_VERSION = 91;
// A failed update counts while its runner was heard from this recently.
const FAILED_ONLINE_MS = 3 * 60_000;

function failedLine(f: RemoteFailure): string {
  const commit = typeof f.commit === 'string' && /^[0-9a-f]{40}$/.test(f.commit) ? ` at ${f.commit.slice(0, 9)}` : '';
  return `couldn't update to main${commit}`;
}
// The done card's loose ends (docs/protocol/threads.md, "Loose ends") on a thread
// row, for the phone's done card. An older backend's validator would turn
// the row down, so it goes without.
export const LOOSE_ENDS_API_VERSION = 73;
// The done card's Tasks strip on a thread row (`doneTasks`;
// docs/protocol/task-workspace.md, "On the phone and the website").
const DONE_TASKS_API_VERSION = 145;
// What another Mac's relay needs to draw a thread's cards as its own Mac
// does: another lab's review ledger from the last turn and the turn the
// done card's fields are from (`review` and `cardTurn` on a thread row), and
// what became of a plan (`planDecision` on its message row). An older
// backend's validator would turn the rows down, so they go without.
export const RELAY_CARDS_API_VERSION = 76;
// How far back a plan's resolution looks for its plan when planSeqs doesn't
// have it (planEvent): a plan waits while Mike's away, and background work
// goes on writing events meanwhile.
const PLAN_LOOKBACK = 20_000;
// From this one a thread's row and its threadIndex row carry `keywords`, the
// librarian's search words (keywords.ts), and phone:search matches them and
// every message's text. An older backend's validator would turn the row
// down, so it goes without.
export const KEYWORDS_API_VERSION = 74;
// From this one a threadIndex row carries the thread's `permissionMode`, so
// another Mac's composer shows its real access (it showed Full access for
// every other runner's thread, 18 Nov 2026). An older backend's validator
// would turn the row down, so it goes without.
const INDEX_MODE_API_VERSION = 88;
// From this one addReplyImage takes a live page (text/html,
// docs/live-pages-design) and the phone's pictures say their type. An older backend
// would turn the row down.
export const LIVE_PAGES_API_VERSION = 95;
// From this one addReplyImage takes a design review's sound (audio types,
// with a review: src), so a review's videos and sounds go up for the phone.
const REVIEW_MEDIA_API_VERSION = 106;
// From this one a thread's row and its threadIndex row carry `waitState`
// (docs/protocol/needs-you.md, "Wait state"), and a thread waiting on its own
// work is in view "inbox" though hibernating, as it's drawn under Running.
// An older backend's validator would turn the row down, so it goes without.
const WAIT_STATE_API_VERSION = 99;
// From this one both rows can carry `turnStartedAt`, for a working row's timer.
export const TURN_START_API_VERSION = 170;
// How far back a start looks for pictures, as new ones go up as they come.
// Reading a whole log for each thread is too much to do for all of them on
// every start, and it's the threads in use that Mike opens on the phone.
export const REPLY_IMAGES_LOOKBACK_MS = 14 * 24 * 60 * 60 * 1000;
// Logs read per flush, so a start with many threads doesn't hold the runner up.
export const REPLY_IMAGES_SCANS_PER_FLUSH = 3;

export type ArtifactAccessRequest = {
  id: string;
  slug: string;
  title: string;
  pushId?: string;
  count?: number;
  requesterName?: string;
  requestedAt: number;
  artifactUpdatedAt?: number;
};

export type SyncStatus = {
  state: 'off' | 'ok' | 'error';
  reason?: string; // why it's off
  url?: string;
  site?: string; // the website: sync.site, else the .convex.site twin of url
  runnerId?: string;
  name?: string;
  threads?: number; // rows written since start
  messages?: number; // likewise
  lastSyncAt?: string;
  lastError?: string;
  pending?: number; // changes waiting to be written
  retryAt?: string;
  // Full sync, when it's on: tools' output sent since start, the bytes that took,
  // and what stayed on the runner. withheld: its command or file can hold secrets.
  // unsent: given up on (too big, over a key's budget, or the check failed).
  full?: { bodies: number; bytes: number; withheld: number; unsent: number; pending: number; backendTooOld?: boolean };
  // Roughly how much of a Free plan this runner uses (convex-use.ts), with a
  // warning near its limits unless runner.json's sync.usageWarning is false.
  use?: ConvexUse;
  // The phone's commands: whether the runner is listening for them, how
  // many it has applied since start, and the last one that failed.
  commands?: { state: 'off' | 'on' | 'error'; applied: number; failed: number; lastError?: string };
  // The backend's API version from the last heartbeat (0 for a backend from
  // before there was one), and the one this runner expects.
  backend?: { apiVersion: number; expected: number };
  // The backend says RUNNER_KEY_NEXT is still set (the owner key only hears
  // it): a rotation (tb runner rotate-owner) waiting for --finish.
  ownerKeyRotating?: boolean;
  // The backend can't send phone notifications at all (convex/pushHealth.ts
  // pushOff): a self-hosted backend, where the push relay doesn't reach.
  pushOff?: boolean;
  // Schedules a runner key couldn't put in the backend, so all of them stay
  // in this runner's schedules.json (schedules.ts heldLocal; the log says which).
  schedulesHeld?: number;
  // The backend turned this runner's key down ("bad runner key"): a main
  // key rotated out from under it, or a runner key revoked. lastError says
  // what to do.
  keyRejected?: boolean;
  // The backend's pushes to phones haven't got through lately (owner key
  // only; convex/pushHealth.ts): the latest "<status> <reason>", since
  // when, how many, and whether they went to Apple or the push relay.
  pushFailing?: PushFailing;
  // What this runner does about secrets (src/scrub.ts), and whether its
  // backend checks again.
  scrub?: ScrubStatus & { backendChecks?: boolean };
};

// The approval or question a thread is waiting on, as the phone sees it.
export type PendingApproval =
  // seq: the event's (API 44), for the main Mac's transcript of this thread.
  | { approvalId: string; kind: 'approval'; seq?: number; name: string; title: string; options: ApprovalOption[]; inputSummary?: string; planSeq?: number; reason?: string }
  | { approvalId: string; kind: 'question'; seq?: number; questions: Question[] }
  // docs/protocol/threads.md, "Secrets": key is the runner's public key, which the
  // phone seals its answer to.
  | { approvalId: string; kind: 'secret'; seq?: number; label: string; reason: string; placeholder?: string; key: string };

// The phone's view of a thread: convex/schema.ts's threadFields plus view.
export type ThreadDoc = {
  threadId: string;
  runnerId: string;
  title: string;
  cwd: string;
  accountId: string;
  poolId?: string;
  provider: string;
  model?: string;
  modelInUse?: string;
  effort?: string;
  effortInUse?: string;
  status: string;
  needsYou: boolean;
  unread: boolean;
  preview: string;
  createdAt: string;
  lastActivityAt: string;
  lastActivityMs: number;
  snoozedUntil?: string;
  snoozedUntilRestart?: boolean;
  wakeNote?: string;
  woke?: { at: string; since?: string };
  startedBy?: { kind: string; label: string; icon?: string; why?: string };
  asked?: string;
  keywords?: string;
  archivedAt?: string;
  starredAt?: string;
  costUsd?: number;
  projects?: { id: string; title: string }[];
  working?: string;
  pendingApproval?: PendingApproval;
  earliestSeq?: number;
  share?: { access: 'off' | 'link'; slug: string };
  asks?: PhoneAsk[];
  asksSeq?: number;
  next?: string[];
  nextPick?: 'one';
  nextSuggested?: number;
  looseEnds?: { kind: string; text: string; threadId?: string; at?: string }[];
  doneTasks?: DoneTasks;
  review?: LabReviewLedger;
  cardTurn?: string;
  needs?: 'you' | 'nothing';
  pendingReviews?: number;
  waitingForRoom?: { until: string; accountId?: string };
  waitingForNetwork?: { since: string };
  council?: CouncilProgress;
  keepWaiting?: { id: string; from: string; app?: string };
  // Whom a hibernating thread waits for, for another Mac's waiting card (API 173).
  wakeWhen?: PersonWait;
  waitState?: string;
  turnStartedAt?: string;
  links?: { title: string; url: string; icon?: string }[];
  view: 'inbox' | 'hibernating' | 'den';
};

// An open ask as the phone sees it (convex/schema.ts): no `where`, which the
// paragraph already says, and only links the phone can open (web pages,
// thread: and review:), as a file on the Mac can't be opened from there.
export type PhoneAsk = { action: string; why?: string; reply?: string; options?: string[]; optionNotes?: string[]; rule?: { title: string; remove?: string[]; add?: string[] }; suggested?: number; links?: { title: string; url: string }[]; ticked?: boolean };

// A text message, or one line for a tool call (role "tool", since backend
// API 2): what the phone and the website show of a thread.
type WokeByDoc = { kind: string; description: string };
export type MessageDoc = { threadId: string; seq: number; role: 'user' | 'assistant' | 'tool' | 'note'; text: string; origin?: string; toolKind?: string; summary?: true; plan?: true; planDecision?: 'go' | 'revise'; turn?: string; wokeBy?: WokeByDoc[]; buttons?: MessageButton[]; pictures?: number; answers?: AskAnswer[]; wakeReason?: string; noteCard?: NoteCard; startedThreadId?: string; reply?: MailReply; at: string; pagedAt?: number };
// A reply button as a message row carries it (API 59): enough to draw it
// and say where it goes, never its brief or message, which stay on the Mac.
// target: the new thread's folder name, or the title of the thread it messages.
type MessageButton = { id: string; title: string; kind: 'start' | 'send'; target?: string; pressedThreadId?: string; failed?: string };

// The button ids an assistant message links, as [title](button:<id>).
function linkedButtonIds(text: string): string[] {
  const ids = new Set<string>();
  for (const m of text.matchAll(/\]\(button:([a-z0-9]{8})\)/g)) ids.add(m[1]!);
  return [...ids];
}

function messageButton(b: ReplyButton): MessageButton {
  const target = b.start ? path.basename(b.start.cwd) : b.send?.threadTitle;
  return {
    id: b.id,
    title: b.title,
    kind: b.start ? 'start' : 'send',
    ...(target ? { target } : {}),
    ...(b.pressed ? { pressedThreadId: b.pressed.threadId } : {}),
    ...(b.failed && !b.pressed ? { failed: b.failed.error } : {}),
  };
}

// What woke each turn the CLI started itself (turn.started's wokeBy), held
// until that turn's first message row takes it. Rows are what the phone
// has; turn.started isn't one. A turn that ends with no row lets it go.
export class WokeRows {
  private pending = new Map<string, WokeByDoc[]>();

  see(e: PersistedEvent): void {
    if (e.type === 'turn.started' && e.wokeBy?.length) {
      // A few short lines: a shell's description can be its whole command.
      this.pending.set(e.turnId, e.wokeBy.slice(0, 5).map((t) => ({ kind: t.kind, description: cutSafely(t.description, 200) })));
    } else if (e.type === 'turn.completed') {
      this.pending.delete(e.turnId);
    }
  }

  take(m: MessageDoc, e: PersistedEvent): MessageDoc {
    const by = e.turnId ? this.pending.get(e.turnId) : undefined;
    if (!by) return m;
    this.pending.delete(e.turnId!);
    return { ...m, wokeBy: by };
  }
}

// One call to the deployment's HTTP API; tests pass a fake.
// One runner's figures, as sync:runnerStatsList gives them (runner-stats.ts).
export type RunnerStatsRow = {
  runnerId: string;
  at: string;
  cpuPercent: number;
  cores: number;
  memUsed: number;
  memTotal: number;
  diskFree: number;
  diskTotal: number;
  load1?: number;
  uptimeSec: number;
  machine?: string;
  os?: string;
};
const STATS_WATCH_EVERY_MS = 20_000;
// Rows remembered for the buttons they link, and how far back a press looks
// for one it doesn't remember (a thread keeps its last 200 buttons).
const BUTTON_ROWS = 500;
const BUTTON_SCAN_EVENTS = 5000;

export type Post = (kind: 'mutation' | 'query', fn: string, args: Record<string, unknown>) => Promise<unknown>;

// A live query on the deployment (the commands the phone has queued):
// `onUpdate` is called with each new result, `onError` when the
// subscription fails. Returns the unsubscribe. Tests pass a fake.
export type Subscribe = (fn: string, args: Record<string, unknown>, onUpdate: (value: unknown) => void, onError: (error: Error) => void) => () => void;
// `reconnect`: drop the websocket and make a new one with every live
// subscription on it (a clock jump, clock-jump.ts). Absent in fakes.
export type Subscriber = { subscribe: Subscribe; close(): Promise<void> | void; reconnect?(): void };
// Puts a picture's bytes at the upload URL the backend gave (file storage)
// and returns its storage id. Tests pass a fake.
// `timeoutMs`: the whole POST's limit (POST_TIMEOUT_MS when none).
export type Upload = (url: string, bytes: Uint8Array, mediaType: string, timeoutMs?: number) => Promise<string>;
export type Download = (url: string) => Promise<Uint8Array>;
const MAX_PHONE_IMAGE_BYTES = 25 * 1024 * 1024;

// A phone or browser that holds a phone token (docs/protocol/moves.md "Devices"),
// as the backend lists them (convex/tokens.ts tokenInfo).
export const DEVICE_KINDS = ['phone', 'browser'] as const;
export type DeviceKind = (typeof DEVICE_KINDS)[number];
export type Device = { id: string; kind: DeviceKind; name: string; createdAt: string; expiresAt: string; expired: boolean };

// A command the phone queued (convex/schema.ts `commands`).
export type Command = { commandId: string; kind: string; threadId?: string; args: Record<string, unknown>; createdAt: number };

type Host = {
  onNotification(fn: (n: Notification) => void): () => void;
  list(include: ('inbox' | 'snoozed' | 'archived')[]): ThreadSummary[];
  // Optional fast paths avoiding full summaries of thousands of archived threads.
  ids?: () => string[];
  listShared?: () => ThreadSummary[];
  peek?: (threadId: string) => ThreadSummary;
  get(threadId: string): ThreadSummary;
  events(threadId: string, opts: { afterSeq?: number; beforeSeq?: number; limit?: number }): { events: PersistedEvent[] };
  // The seq ranges edits cut out of a thread (docs/protocol/threads.md, "Editing a
  // message"), never sent up. Absent in small tests.
  cuts?: (threadId: string) => { from: number; to: number }[];
  // The lists mirrored beside the threads; absent in small tests.
  listProjects?: () => Project[];
  listSchedules?: () => Schedule[];
  listAccounts?: () => Account[];
  listPools?: () => { pools: Pool[] };
  defaults?: () => { poolId?: string; accountId?: string; models?: Record<string, string>; efforts?: Record<string, string> };
  // The thread's reply buttons (buttons.list); absent in small tests, and
  // then no row carries any.
  buttons?: (threadId: string) => ReplyButton[];
  // Whether its folder is private: then its row doesn't say whom it waits for.
  threadIsPrivate?: (threadId: string) => boolean;
};

// What the phone's commands are applied through: the runner's own
// methods, so a phone message or approval is the same as one from the
// Mac app (docs/protocol/moves.md, "Sync").
// A thread's commands may go on to a draining runner (handover.ts's
// phoneCommands), so they can answer later; apply() waits for each.
export type CommandHost = {
  // origin: absent for a message Mike sent from the main Mac (a command `from: "mac"`).
  // notOwner, ceiling, outside: an agent on the main Mac sent it (a `send`
  // command with `by: "agent"`), as rpc-gate.ts marks one sent on this runner.
  send(threadId: string, text: string, images: ImageRef[], opts: { origin?: 'phone' | 'runner'; wakeReason?: string; answers?: AskAnswer[]; askViews?: AskViews; videos?: PhoneVideoInput[]; notOwner?: true; ceiling?: PermissionMode; outside?: string }): unknown;
  confirmRequestStart?(threadId: string, approvalId: string, claim: string, release: boolean): unknown;
  respondApproval(p: { threadId: string; approvalId: string; decision: ApprovalDecision; message?: string; answers?: Record<string, string>; remote?: boolean }): unknown;
  answerSecret(p: { threadId: string; approvalId: string; secret?: string; decline?: boolean }): unknown;
  update(p: {
    threadId: string;
    title?: string;
    snoozedUntil?: string | null;
    archived?: boolean;
    // With archived: false, only 'shouldHaveShown' (runner.ts, threads.update).
    verdict?: ArchiveVerdict | UnarchiveVerdict;
    starred?: boolean;
    // A login, pool, model or effort change from the main Mac (API 77) or phone (API 107).
    accountId?: string;
    poolId?: string | null;
    provider?: Provider;
    model?: string | null;
    effort?: EffortLevel | null;
    carryOn?: boolean;
    byAgent?: boolean;
  }): unknown;
  // Hibernate in Mike's words (threads.hibernateWhen): a `snooze: { said }` update from the main Mac.
  hibernateWhen?(p: { threadId: string; said: string }): unknown;
  // "Not it, keep waiting" (threads.keepWaiting): a `keepWaiting` update from another Mac (API 173).
  keepWaiting?(threadId: string, id: string): unknown;
  // Seen up to the last event it has.
  markSeen(threadId: string): unknown;
  create(p: { text: string; images?: ImageRef[]; videos?: PhoneVideoInput[]; cwd?: string; accountId?: string; poolId?: string; provider?: Provider; model?: string; effort?: EffortLevel; permissionMode?: PermissionMode; origin?: 'phone'; fromThread?: true; startedBy?: ThreadStartedBy; detached?: boolean; outside?: string; id?: string; fromMac?: FromMac }): { thread: ThreadSummary } | Promise<{ thread: ThreadSummary }>;
  // The Done card's "Start it in a new thread" (threads.carryOn): a `create` with `carryOn` (API 166).
  startFollowUp?(p: { threadId: string; index: number; text: string; origin?: 'phone' }): Promise<{ thread: ThreadSummary }>;
  // Stops the thread's turn (a command from the main Mac, API 44).
  interrupt?(threadId: string, opts?: { byMike?: boolean }): unknown;
  share(threadId: string, p: { access: 'off' | 'link'; newLink?: boolean }): unknown;
  // The website's Pause, Resume and Run now (API 45). Absent in small tests.
  schedule?: (p: { scheduleId: string; action: 'pause' | 'resume' | 'run' }) => unknown;
  // A reply button's press from the phone or website (API 59), buttons.press.
  pressButton?: (threadId: string, buttonId: string) => unknown;
  // The phone's slash command palette (API 62): threads.commands.
  threadCommands?: (threadId: string) => unknown;
  // The website's saved view sentences (API 159): tasks.parseView's params
  // and answer (project-tasks-store.ts answerParseView). Never on a box.
  parseView?: (p: Record<string, unknown>) => Promise<unknown>;
  // A task's Ask librarian box on the phones and the website (API 177):
  // tasks.ask's params and answer, and tasks.apply's for its buttons and Undo
  // (project-tasks-store.ts). Never on a box.
  askTask?: (p: Record<string, unknown>) => Promise<unknown>;
  applyTaskChanges?: (p: Record<string, unknown>) => { undo: unknown };
  // The title and state of PRs a thread links to, for the phones and website
  // (API 175): github.prStates' answer. Never on a box.
  prStates?: (urls: string[]) => Promise<{ states: Record<string, string>; titles: Record<string, string> }>;
  // The Mac's Move sheet (`moves.describe` and `moves.preview` calls).
  moveDescribe?: (threadId: string) => Promise<MoveInfo>;
  movePreview?: (p: { info: MoveInfo; cwd?: string; accountId?: string }) => Promise<MovePreview>;
  // The Mac's Settings > Runners: Year-long token… for a login here (an
  // `accounts.yearToken` call, year-token-maker.ts). Never on a box.
  yearToken?: (accountId: string, p: { code?: string; check?: boolean; cancel?: boolean }) => Promise<unknown>;
  // `accounts.useReset` from the main Mac (rpc.ts useResetElsewhere).
  useReset?: (accountId: string) => Promise<unknown>;
  // The Mac's Settings > Runners' Use this Mac's Claude logins (login-share.ts):
  // this runner's public sealing key, and the main Mac's logins sealed to it,
  // with when the backend queued them (an older one than the newest applied
  // is refused). Never on a box.
  loginsSealKey?: () => string;
  loginsShare?: (logins: { email: unknown; box: unknown }[], sentAt: number) => Promise<unknown>;
  // On the owner's cloud runner only (docs/protocol/cloud-start.md): a repo
  // and login ready for a thread the main Mac starts there, GitHub's sign-in
  // for a repo that needs one, and each of its messages taken once.
  cloud?: {
    prepare(p: { repo?: { origin: string; subfolder: string; baseBranch: string }; logins: { provider: string; email: string }[] }): Promise<unknown>;
    gitHub(action: 'start' | 'check' | 'cancel'): Promise<unknown>;
    take(id: string, messageId: string, make: () => Promise<unknown> | unknown, add: () => Promise<unknown> | unknown): Promise<void>;
    thread(id: string, refuse: boolean): Promise<{ had: boolean; refused?: true }>;
    send(threadId: string, text: string, images: ImageRef[], m: FromMac): void;
  };
  // The phone's Reviews sheet (API 86).
  listReviews?: (threadId: string) => unknown;
  getReview?: (threadId: string, reviewId: string) => unknown;
  respondReview?: (threadId: string, reviewId: string, revision: number, draft: ReviewDraft) => unknown;
  // Box mode only (src/box-save.ts): the backend's `save` command, the
  // thread packed, sealed and uploaded, then boxSaved. Absent elsewhere,
  // where a `save` is refused.
  save?: (threadId: string) => Promise<unknown>;
};

export type SyncDeps = {
  cloudMachineId?: string;
  config: SyncConfig;
  key?: string;
  // Whether Mike is at this Mac (presence.ts), checked every PRESENCE_MS and
  // sent to the backend when it changes, so his phone only buzzes while he's
  // away. Left out, presence isn't sent.
  presence?: () => boolean | Promise<boolean>;
  // Whether the Mac app is connected, so the other runners' threads are
  // watched only while something shows them (thread-index.ts).
  appConnected?: () => boolean;
  // Whether the virtualRunners experiment is on (experiments.ts): the virtual
  // runners are watched for the app's Runs on only then (RemoteThreads.services).
  virtualRunners?: () => boolean;
  // Where the sync keeps what it has sent once and for all (the full history
  // backfill), per deployment. Tests leave it out and get a backfill each start.
  statePath?: string;
  // Where it keeps what the mirror already has between starts (sync-cache.ts).
  // Tests leave it out and get a full write each start.
  cachePath?: string;
  runner: Host;
  commands?: CommandHost;
  // The runner's key pair for secrets the phone answers (secrets.ts).
  // Absent in small tests: then a secret card isn't mirrored.
  secretBox?: { publicKey(): string; open(sealed: Sealed, approvalId: string): string };
  version: string;
  release?: string;
  startedAt: string;
  clock: Clock;
  log: Logger;
  post?: Post;
  subscriber?: Subscriber;
  upload?: Upload;
  download?: Download;
  // The scheduler (schedules.ts), given the backend's schedules table once
  // a heartbeat says it has one; while inBackend(), schedules.updated isn't
  // mirrored. Absent in small tests.
  schedules?: { attach(backend: ScheduleBackend): void | Promise<void>; inBackend(): boolean; heldLocal?(): { id: string; why: string }[] };
  // Follows the shared pools once the backend has them (API 38).
  pools?: { attach(backend: PoolBackend): void };
  // Shares the main Mac's memory with the others (API 84, memory-sync.ts).
  memory?: { attach(backend: MemoryBackend): void };
  // Takes the other runners' readings of the same logins (API 39).
  sharedUsage?: { setShared(rows: SharedReading[]): void };
  // This machine's figures (runner-stats.ts). Absent in tests, which report none.
  sample?: () => Promise<MachineStats>;
  taskWorkspace?: () => boolean;
  // The Tasks badge's count and tone, or nothing pressing (task-badge.ts).
  taskBadge?: () => { count: number; tone: 'amber' | 'red' } | undefined;
  // Each badge colour's pill from the synced saved views (task-badge.ts
  // taskBadges); `views` undefined while this runner hasn't heard the list.
  taskBadges?: (views: readonly unknown[] | undefined) => TaskBadgeCount[] | undefined;
  // The done card's Tasks strip (project-tasks-store.ts doneTasks), and what
  // a tick on it from the phone or the website does there: the same as the
  // Mac's (docs/protocol/task-workspace.md, "On the phone and the website").
  doneTasks?: {
    shown(threadId: string): DoneTasks | undefined;
    threads(): Set<string>;
    // Tasks switched on: a change sends every open done card again.
    on?(): boolean;
    setClosing(threadId: string, taskId: string, on: boolean): void;
    // The user says it isn't finished (backend API 161, settle).
    settle?(threadId: string, taskId: string): void;
    // The open tasks an agent says it finished (heartbeat agentFinished).
    agentFinished?(): { taskId: string; threadId: string }[];
  };
  // Called when a sync flush fails because of a transport/network error, so
  // the runner knows connectivity was disrupted.
  onNetworkError?: () => void;
  // What this machine has to say about following GitHub's main, for the
  // heartbeat (update.ts, status().followProblem).
  followProblem?: () => string | undefined;
  // This following machine's failed update, for the main Mac to fix
  // (fix-update.ts reported()).
  updateFailed?: () => UpdateFailure | undefined;
  // For the sidebar table (thread-index.ts): telling the app about other
  // runners' threads, and the data dir their tokens are copied into.
  publish?: (n: Notification) => void;
  // Counts what goes up, for the estimate of Convex use (convex-use.ts).
  use?: ConvexUseTally;
  home?: string;
  // When the backend turns this runner's key down: a notice for the app,
  // the key on disk now (readSyncKey, so a new one from tb runner add is
  // seen), and asking for a restart onto it. Absent in small tests.
  notice?: (level: 'warning' | 'error', message: string) => void;
  readKey?: () => string | undefined;
  restart?: (reason: string) => void;
  // What takes secrets out of everything sent (src/scrub.ts). Left out, the
  // shape rules alone: there's always a scrubber on the way up.
  scrubber?: Scrubber;
  // A thread finishing its turn on the release that handed over to this one
  // (handover.ts, peers.owns): not here yet, but not gone either, so its row
  // isn't taken out of the mirror for being missing; and all of those, for a
  // full write's prune. Absent in small tests.
  elsewhere?: (threadId: string) => boolean;
  elsewhereIds?: () => string[];
  // One of those on its way here from a runner that's done with it: a
  // command for it waits (takeAndRun).
  arrivingSoon?: (threadId: string) => boolean;
  // That thread as the draining runner has it, for its folder: a card it
  // puts up is checked against it (remoteCardShowsAll).
  elsewhereThread?: (threadId: string) => ThreadSummary | undefined;
  // A thread moved from here to another runner (moves.ts gone): its row is
  // that runner's now, so it's only ever forgotten here, never removed.
  movedAway?: (threadId: string) => boolean;
  // Box mode (src/box-mode.ts): the key is a box key, the heartbeat names
  // the provider's machine, and a key the backend turns down means a newer
  // box has the thread, so `superseded` is called once and nothing more is
  // tried (docs/protocol/boxes.md, "Box mode").
  // `taken`: a command of this kind was taken; `heard`: a heartbeat sent at
  // `sentAt` (performance.now()) found the box in this state. A box stopped
  // by its save runs again only on one of those (box-save.ts SaveHold).
  // `held`: a save holds the box (box-save.ts), so its heartbeats and its
  // save's finish say `held` and don't mark it as working (convex/lib.ts).
  // `saving`: a save under way or its outcome unknown, when a finish of any
  // other command waits (it would mark the box as working before the save).
  box?: { machineId?: string; superseded: () => void; taken?: (kind: string) => void; heard?: (state: string, sentAt: number) => void; held?: () => boolean; saving?: () => boolean };
};

// How long a row whose thread isn't here (and that wasn't deleted here) waits
// before it's taken out of the mirror: a thread between two releases (a
// draining one whose connection dropped is let go of before its threads are
// taken in) isn't here for a few seconds, and removing its row takes its
// messages with it.
export const MISSING_GRACE_MS = 2 * 60_000;

// What tb status and the app say while the backend turns this runner's
// key down (keyRejected). Every minute's heartbeat is still tried, so it
// clears by itself if the old key comes back.
const KEY_REJECTED =
  "The Convex backend turned down this runner's key (bad runner key), so nothing here reaches the phone or the other runners. The main key was probably rotated (tb runner rotate-owner) while this runner still had a copy, or its runner key was revoked. On the main Mac, give it its own: tb runner add <name> --ssh <this host> --id <this runner's id> --replace. It restarts onto the new key by itself.";

// "bad runner key" (convex/lib.ts runnerAuth): kind auth, in the error's
// data from a post, or as JSON in a subscription's message.
export function keyRejected(e: unknown): boolean {
  const kind = (e as { data?: { kind?: unknown } } | null)?.data?.kind;
  if (kind === 'auth') return true;
  return /"kind"\s*:\s*"auth"/.test(String((e as Error | null)?.message ?? e ?? ''));
}

// POST /api/mutation or /api/query on a Convex deployment, the plain HTTP
// API, so a write needs no client and a fake is one function.
//
// Every body has the runner key in it, so: only to an https URL, or plain
// http to this Mac (config.ts already turns sync off for any other, this
// is for any caller that didn't go through it), and never a redirect, as
// fetch sends a 307's or 308's body on to wherever it points. Convex's
// /api/mutation and /api/query answer without one.
export function convexPoster(url: string, fetchFn: typeof fetch = fetch): Post {
  const base = url.replace(/\/+$/, '');
  const problem = credentialUrlProblem(base);
  return async (kind, fn, args) => {
    if (problem) throw new Error(`The sync URL ${problem}.`);
    const res = await fetchFn(`${base}/api/${kind}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // No half emoji (a cut through one in a message or a tool line):
      // the phone and the website read these back strictly too (well-formed-json.ts).
      body: wellFormedJson(JSON.stringify({ path: fn, args, format: 'json' })),
      redirect: 'error',
      signal: AbortSignal.timeout(POST_TIMEOUT_MS),
    }).catch((e: unknown) => { throw withNetworkCause(e); });
    // A gateway's 5xx, or a good answer cut short, may come after the write
    // was made. Not a 4xx, which turned it down, or Convex's own 560, which
    // rolled it back.
    const mayBeMade = res.ok || (res.status >= 500 && res.status !== 560);
    const body = (await res.json().catch((e: unknown) => {
      // A write may already have committed. Keep the read failure useful
      // without copying JSON parser snippets from the private response.
      throw withNetworkCause(markReply(new Error(`Couldn't read the Convex reply (HTTP ${res.status})`, { cause: e }), mayBeMade));
    })) as { status?: string; value?: unknown; errorMessage?: string; errorData?: unknown } | undefined;
    if (!res.ok || !body || body.status !== 'success') {
      // A ConvexError's data (`{ kind, message }`), as the Convex client
      // keeps it, so forbiddenText can tell a runner key's refusal. Its
      // message is the error's own: a ConvexError's errorMessage over HTTP
      // is only "[Request ID: …] Server Error", and the backend's refusals
      // (tooMany, badArgs) are written for whoever ran the tb command to
      // read. Anything else keeps errorMessage, request id and all.
      const said = (body?.errorData as { message?: unknown } | null | undefined)?.message;
      const message = typeof said === 'string' && said.trim() ? said : (body?.errorMessage ?? `HTTP ${res.status}`);
      const failed = Object.assign(new Error(message), body?.errorData !== undefined ? { data: body.errorData } : {});
      // Convex's own "error" rolled the write back; a gateway's may say it too, on its 5xx.
      throw markReply(failed, mayBeMade && !(res.ok && body?.status === 'error'));
    }
    return body.value;
  };
}

// A refusal that trying again won't change (convex/sync.ts caps and
// ownership checks), as opposed to an outage.
export function refusedForGood(e: unknown): boolean {
  const kind = (e as { data?: { kind?: unknown } } | null)?.data?.kind;
  if (kind === 'badArgs' || kind === 'tooMany' || kind === 'forbidden') return true;
  return /"kind"\s*:\s*"(badArgs|tooMany|forbidden)"/.test(String((e as Error | null)?.message ?? ''));
}

// A refusal for now (a runner key's upload allowance, or too many upload
// URLs this hour): the item waits and goes again later.
export function retryLater(e: unknown): boolean {
  const kind = (e as { data?: { kind?: unknown } } | null)?.data?.kind;
  if (kind === 'retryLater' || kind === 'rateLimited') return true;
  return /"kind"\s*:\s*"(retryLater|rateLimited)"/.test(String((e as Error | null)?.message ?? ''));
}

// File storage's upload URL takes a plain POST of the bytes and answers
// `{ storageId }`. The URL is the backend's, a one-use ticket with no key
// in it, but the bytes are a thread's pictures: the same rule as the
// poster's, https or this Mac, and no redirects.
export function convexUploader(fetchFn: typeof fetch = fetch): Upload {
  return async (url, bytes, mediaType, timeoutMs = POST_TIMEOUT_MS) => {
    const problem = credentialUrlProblem(url);
    if (problem) throw new Error(`The upload URL ${problem}.`);
    const res = await fetchFn(url, { method: 'POST', headers: { 'Content-Type': mediaType }, body: bytes, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    const body = (await res.json().catch(() => undefined)) as { storageId?: unknown } | undefined;
    // The upload route refusing (403: a used or dead ticket, or over the
    // allowance; 413: too big) won't change on a retry: said as a refusal
    // for good, so that picture is left out rather than the flush retried.
    if (res.status === 403 || res.status === 413) throw Object.assign(new Error(`upload refused: HTTP ${res.status}`), { data: { kind: 'tooMany', message: `upload refused: HTTP ${res.status}` } });
    // 429: over an allowance for now (convex/http.ts): kept, and tried again later.
    if (res.status === 429) throw Object.assign(new Error('upload over the allowance for now'), { data: { kind: 'retryLater', message: 'upload over the allowance for now' } });
    if (!res.ok || typeof body?.storageId !== 'string') throw new Error(`icon upload failed: HTTP ${res.status}`);
    return body.storageId;
  };
}

// A photo the phone sent, from file storage. Capped so a bad upload can't
// fill the disk: the phone sends JPEGs of a few MB at most.
function convexDownloader(fetchFn: typeof fetch = fetch): Download {
  return async (url) => {
    const res = await fetchFn(url, { signal: AbortSignal.timeout(POST_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength > MAX_PHONE_IMAGE_BYTES) throw new Error('too big');
    return bytes;
  };
}

const VIDEO_CHUNK_TIMEOUT_MS = 2 * 60_000;
const MAX_PHONE_VIDEOS = 6;
const MAX_PHONE_VIDEO_CHUNKS = 12;

function phoneVideoDownloader(fetchFn: typeof fetch = fetch): Download {
  return async (url) => {
    const problem = credentialUrlProblem(url);
    if (problem) throw new Error(`The video chunk URL ${problem}.`);
    const res = await fetchFn(url, { redirect: 'error', signal: AbortSignal.timeout(VIDEO_CHUNK_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength > MAX_PHONE_IMAGE_BYTES) throw new Error('too big');
    return bytes;
  };
}

// A moving thread's chunk, from file storage: at most a runner key's
// upload, as a chunk is one (src/move-pack.ts).
const MOVE_CHUNK_MAX = 10 * 1024 * 1024;
async function* moveStream(url: string, fetchFn: typeof fetch = fetch): AsyncGenerator<Uint8Array> {
  const problem = credentialUrlProblem(url);
  if (problem) throw new Error(`The chunk's URL ${problem}.`);
  const res = await fetchFn(url, { redirect: 'error', signal: AbortSignal.timeout(60_000) });
  if (!res.ok || !res.body) throw new Error(`Couldn't download the moved thread: HTTP ${res.status}`);
  const reader = res.body.getReader();
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > MOVE_CHUNK_MAX) throw new Error('A chunk of the moved thread is too big.');
      yield value;
    }
  } finally { await reader.cancel().catch(() => undefined); }
}

async function moveDownload(url: string, fetchFn: typeof fetch = fetch): Promise<Buffer> {
  const problem = credentialUrlProblem(url);
  if (problem) throw new Error(`The chunk's URL ${problem}.`);
  const res = await fetchFn(url, { redirect: 'error', signal: AbortSignal.timeout(5 * 60_000) });
  if (!res.ok) throw new Error(`Couldn't download the moved thread: HTTP ${res.status}`);
  const parts: Buffer[] = [];
  let total = 0;
  if (!res.body) throw new Error('The moved chunk has no body.');
  const reader = res.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > MOVE_CHUNK_MAX) throw new Error("A chunk of the moved thread is bigger than one can be.");
      parts.push(Buffer.from(value));
    }
  } finally { await reader.cancel().catch(() => undefined); }
  const bytes = Buffer.concat(parts);
  return bytes;
}

// The Convex client's WebSocket subscription, for the phone's commands:
// it reconnects by itself and re-runs the query whenever a row changes.
// `reconnect` doesn't wait for it: after a pause (clock-jump.ts) the old
// socket can take a minute to notice it's dead, so a new client takes every
// live subscription over at once and the old one is closed. `make` is for tests.
export type MinimalConvexClient = {
  onUpdate(fn: unknown, args: Record<string, unknown>, onUpdate: (v: unknown) => void, onError: (e: Error) => void): () => void;
  close(): Promise<void>;
};
export function convexSubscriber(url: string, make: () => MinimalConvexClient = () => new ConvexClient(url, { unsavedChangesWarning: false }) as unknown as MinimalConvexClient): Subscriber {
  let client: MinimalConvexClient | undefined;
  type Live = { fn: string; args: Record<string, unknown>; onUpdate: (v: unknown) => void; onError: (e: Error) => void; off: () => void };
  const live = new Set<Live>();
  const on = (c: MinimalConvexClient, s: Omit<Live, 'off'>) => c.onUpdate(makeFunctionReference<'query'>(s.fn), s.args, s.onUpdate, s.onError);
  return {
    subscribe: (fn, args, onUpdate, onError) => {
      client ??= make();
      const s: Live = { fn, args, onUpdate, onError, off: () => {} };
      s.off = on(client, s);
      live.add(s);
      return () => {
        if (!live.delete(s)) return;
        s.off();
      };
    },
    reconnect: () => {
      const old = client;
      if (!old) return;
      client = make();
      for (const s of live) s.off = on(client, s);
      void old.close().catch(() => undefined);
    },
    close: async () => {
      const c = client;
      client = undefined;
      live.clear();
      await c?.close();
    },
  };
}

// The id this runner writes under, made once and kept in runner.json so
// it survives restarts and releases (a data dir is one runner).
export function ensureRunnerId(home: string): string {
  const json = readRunnerJson(home);
  if (json.sync?.runnerId) return json.sync.runnerId;
  const id = crypto.randomBytes(6).toString('hex');
  writeRunnerJson(home, { ...json, sync: { ...json.sync, runnerId: id } });
  return id;
}

export function readSyncKey(home: string): string | undefined {
  try {
    const key = fs.readFileSync(path.join(paths.secrets(home), 'convex-key'), 'utf8').trim();
    return key || undefined;
  } catch {
    return undefined;
  }
}

// "M5" from "M5.local" or "m5.localdomain", unless runner.json names the
// runner.
export function defaultRunnerName(hostname = os.hostname()): string {
  return hostname.replace(/\.(local|localdomain|lan|home)$/i, '') || 'runner';
}

// Which of the phone's lists a thread's in. A starred one that's hibernating
// stays in the inbox list: the phone has Starred at the top of its inbox, and
// doesn't load Hibernating at all while that's folded.
function threadView(t: Pick<ThreadSummary, 'archivedAt' | 'snoozedUntil' | 'starredAt'> & { waitState?: string }, now: number): ThreadDoc['view'] {
  if (t.archivedAt) return 'den';
  if (t.starredAt) return 'inbox';
  // Waiting on its own work: drawn under Running, so it's with the inbox's rows.
  if (t.waitState === 'onThreads' || t.waitState === 'landing' || t.waitState === 'appRestart') return 'inbox';
  if (t.waitState === 'hibernating') return 'hibernating';
  return t.snoozedUntil && Date.parse(t.snoozedUntil) > now ? 'hibernating' : 'inbox';
}

// `scrub`: the sync's scrubber, for what's made here from longer text and cut
// (the wake note), which is scrubbed whole before it's cut.
// A thread row whose approval card offers Allow off the Mac, with that
// option taken away when scrubbing would change the card's line: what the
// phone shows then isn't all of what Allow allows.
export function holdAllowIfScrubbed(doc: ThreadDoc, scrub: (text: string) => string, runnerName?: string): ThreadDoc {
  const p = doc.pendingApproval;
  if (!p || p.kind !== 'approval' || p.inputSummary === undefined || !p.options.some((o) => o === 'allow' || o === 'allowAlways')) return doc;
  if (scrub(p.inputSummary) === p.inputSummary) return doc;
  return { ...doc, pendingApproval: { ...p, title: `${p.title}. ${remoteAllowRefused(runnerName)}`, options: p.options.filter((o) => o !== 'allow' && o !== 'allowAlways') } };
}

// The phone's needsYou: the thread needs Mike and he hasn't put it away. One
// he archived or hibernated isn't waiting on him, by his own say: no push
// for it, a held one isn't sent when he leaves, and one already on his
// phone comes down (convex/sync.ts upsertThreads, needsYou going false). A
// hibernated thread's wake writes the row again, so it pushes then if it
// still needs him (docs/protocol/needs-you.md, "Put away"; review, 23 Nov
// 2026). The Mac's own summary keeps needsYou as it was: its lists sort
// put-away threads by archivedAt and snoozedUntil themselves.
function phoneNeedsYou(t: Pick<ThreadSummary, 'needsYou' | 'archivedAt' | 'snoozedUntil'>, now: number): boolean {
  return t.needsYou && !t.archivedAt && !(t.snoozedUntil && Date.parse(t.snoozedUntil) > now);
}

// Whom a hibernating thread waits for, as its row says it: the words, not one
// still being read, nor a wait on a topic or a time (`wakeNote` says those).
type PersonWait = { said: string; topic?: string; person: string; agent?: true; watched?: true };
function personWait(t: Pick<ThreadSummary, 'wakeWhen' | 'snoozedUntil' | 'archivedAt'>): PersonWait | undefined {
  const w = t.wakeWhen;
  if (!w?.person || w.pending || !t.snoozedUntil || t.archivedAt) return undefined;
  return { said: w.said, ...(w.topic ? { topic: w.topic } : {}), person: w.person, ...(w.agent ? { agent: true as const } : {}), ...(w.watched ? { watched: true as const } : {}) };
}

export function toThreadDoc(t: ThreadSummary, runnerId: string, now: number, pending?: PendingApproval, earliestSeq?: number, next?: string[], scrub?: (text: string) => string, review?: LabReviewLedger, cardTurn?: string, nextPick?: 'one', nextSuggested?: number, doneTasks?: DoneTasks): ThreadDoc {
  const doc: ThreadDoc = {
    threadId: t.id,
    runnerId,
    title: t.title,
    cwd: t.cwd,
    accountId: t.accountId,
    provider: t.provider,
    status: t.status,
    needsYou: phoneNeedsYou(t, now),
    unread: t.lastSeq > t.lastSeenSeq,
    preview: t.preview,
    createdAt: t.createdAt,
    lastActivityAt: t.lastActivityAt,
    lastActivityMs: Date.parse(t.lastActivityAt) || 0,
    view: threadView(t, now),
  };
  if (t.poolId) doc.poolId = t.poolId;
  if (t.model) doc.model = t.model;
  if (t.modelInUse) doc.modelInUse = t.modelInUse;
  if (t.effort) doc.effort = t.effort;
  if (t.effortInUse) doc.effortInUse = t.effortInUse;
  if (t.snoozedUntil) doc.snoozedUntil = t.snoozedUntil;
  if (t.snoozedUntilRestart) doc.snoozedUntilRestart = true;
  // What it waits for, when it's more than a time (wake-note.ts): the row says it.
  const note = wakeNote(t, scrub);
  if (note) doc.wakeNote = note;
  if (t.woke) doc.woke = { ...t.woke };
  // Not the thread it came from: the phone's row has no tooltip to name it.
  if (t.startedBy) doc.startedBy = { kind: t.startedBy.kind, label: t.startedBy.label, ...(t.startedBy.icon ? { icon: t.startedBy.icon } : {}), ...(t.startedBy.why ? { why: t.startedBy.why } : {}) };
  if (t.asked) doc.asked = t.asked;
  if (t.keywords) doc.keywords = t.keywords;
  if (t.archivedAt) doc.archivedAt = t.archivedAt;
  if (t.starredAt) doc.starredAt = t.starredAt;
  // To the cent: a running thread's cost moves every turn and the phone
  // doesn't need a write for the fourth decimal.
  if (t.costUsd !== undefined) doc.costUsd = Math.round(t.costUsd * 100) / 100;
  if (t.projects?.length) doc.projects = t.projects.map((p) => ({ id: p.id, title: p.title }));
  // Or its own work outside the CLI: the phone and website draw these words
  // on its row, as they do a job's.
  // Past one with no words yet.
  const job = t.background?.find((b) => !b.finished && b.description.trim())?.description;
  const ownWork = !job && t.waitState === 'job' ? t.waitingForWork : undefined;
  const working = job ?? (ownWork ? `${WAITING_FOR}${ownWork.what}` : undefined);
  if (working) doc.working = working;
  if (pending) doc.pendingApproval = pending;
  if (earliestSeq !== undefined) doc.earliestSeq = earliestSeq;
  // "off" goes up too, so Mike's own page for the link can offer Share again.
  if (t.share) doc.share = { access: t.share.access, slug: t.share.slug };
  if (t.asks?.length && t.asksSeq !== undefined) {
    // A rule card's words scrubbed as the rule they hold (ruleAskSent), here
    // while the ask still says it's one: an older backend's row loses `rule`.
    doc.asks = t.asks.map((a) => toPhoneAsk(scrub ? ruleAskSent(a, scrub) : a));
    doc.asksSeq = t.asksSeq;
  }
  if (next?.length) {
    doc.next = next;
    if (nextPick === 'one' && next.length > 1) {
      doc.nextPick = 'one';
      if (typeof nextSuggested === 'number' && Number.isInteger(nextSuggested) && nextSuggested >= 0 && nextSuggested < next.length) {
        doc.nextSuggested = nextSuggested;
      }
    }
  }
  // The done card's loose ends (docs/protocol/threads.md, "Loose ends"), for the
  // phone's done card. The runner only has them for the card standing now
  // (runner/loose-ends.ts); the same test as lastEnd keeps an older
  // check off a thread that's moved on.
  if (t.looseEnds && t.status === 'idle' && t.needs === 'nothing' && !t.archivedAt) {
    // Not the check on the work it's waiting for, while `working` says that: its
    // next run isn't when the thread is back (the Mac's card_ends leaves it out too).
    doc.looseEnds = t.looseEnds.ends.filter((e) => !(ownWork && e.work)).map((e) => ({ kind: e.kind, text: e.text, ...(e.threadId ? { threadId: e.threadId } : {}), ...(e.at ? { at: e.at } : {}) }));
  }
  // The done card's Tasks strip, on the same card as the loose ends.
  if (doneTasks && t.status === 'idle' && t.needs === 'nothing' && !t.archivedAt) doc.doneTasks = { closes: doneTasks.closes.map((c) => ({ ...c })) };
  // Another lab's review of the last turn, for another Mac (the relay draws
  // it on that turn's end, as this runner's own Mac does), scrubbed as a
  // reply is: a finding can quote the code it's about.
  // Which turn those are from, for another Mac's relay to put them on that
  // turn's end and no other (its rows can lag the row).
  if (cardTurn && (doc.looseEnds || review)) doc.cardTurn = cardTurn;
  // Field by field, as the backend's validator lists them: a field the
  // ledger gains later would otherwise have every backend turn the whole
  // row down.
  if (review) {
    const s = scrub ?? ((x: string) => x);
    doc.review = {
      reviewer: s(review.reviewer),
      independent: review.independent,
      rounds: review.rounds,
      threadId: review.threadId,
      passed: review.passed,
      ...(review.unstructured ? { unstructured: true as const } : {}),
      ...(review.unchecked ? { unchecked: true as const } : {}),
      findings: review.findings.map((f) => ({
        id: f.id,
        round: f.round,
        severity: f.severity,
        claim: s(f.claim),
        ...(f.where !== undefined ? { where: s(f.where) } : {}),
        ...(f.case !== undefined ? { case: s(f.case) } : {}),
        ...(f.outcome !== undefined ? { outcome: f.outcome } : {}),
        ...(f.note !== undefined ? { note: s(f.note) } : {}),
      })),
    };
  }
  // The phone files a thread whose turn said "you" in the inbox whatever's
  // running, and its working line can't tell a sub-agent from a shell job. So
  // it isn't told until the agents are done, which goes for phones already
  // out there too. The asks still go up: the card shows if he opens the thread.
  if (t.needs && !(t.needs === 'you' && agentsStillWorking(t.background, t.asksAfterJobs))) doc.needs = t.needs;
  if (t.pendingReviews) doc.pendingReviews = t.pendingReviews;
  if (t.waitingForRoom) doc.waitingForRoom = { until: t.waitingForRoom.until, ...(t.waitingForRoom.accountId ? { accountId: t.waitingForRoom.accountId } : {}) };
  if (t.waitingForNetwork) doc.waitingForNetwork = { since: t.waitingForNetwork.since };
  if (t.council && !t.archivedAt) doc.council = { ...t.council, models: t.council.models.map((m) => ({ ...m })) };
  if (t.keepWaiting) doc.keepWaiting = { id: t.keepWaiting.id, from: t.keepWaiting.from, ...(t.keepWaiting.app ? { app: t.keepWaiting.app } : {}) };
  const wait = personWait(t);
  if (wait) doc.wakeWhen = wait;
  // Not for an archived one: archivedAt says it, and the den's hundreds of
  // rows needn't be written again for it.
  if (t.waitState && !t.archivedAt) doc.waitState = t.waitState;
  if (t.turnStartedAt && !t.archivedAt) doc.turnStartedAt = t.turnStartedAt;
  // The patches' link buttons (url actions, already past their `when`), so
  // the phone can open them itself. Command and prompt chips stay on the Mac.
  // Only the SF Symbol goes: a picture icon is a file on the Mac.
  // Not for an archived one: archived threads don't load patches until opened,
  // and skipping them stops startup from stripping and re-adding links.
  const links = t.archivedAt ? [] : (t.actions ?? []).filter((a) => a.kind === 'url' && a.url && /^https?:\/\//i.test(a.url));
  if (links.length) doc.links = links.map((a) => ({ title: a.title, url: a.url!, ...(a.icon ? { icon: a.icon } : {}) }));
  return doc;
}

// Every top-level and nested field of ThreadDoc, enforced by TypeScript so
// adding a field anywhere in ThreadDoc requires declaring its shape here too.
export const THREAD_DOC_SHAPE = {
  threadId: 1,
  runnerId: 1,
  title: 1,
  cwd: 1,
  accountId: 1,
  poolId: 1,
  provider: 1,
  model: 1,
  modelInUse: 1,
  effort: 1,
  effortInUse: 1,
  status: 1,
  needsYou: 1,
  unread: 1,
  preview: 1,
  createdAt: 1,
  lastActivityAt: 1,
  lastActivityMs: 1,
  snoozedUntil: 1,
  snoozedUntilRestart: 1,
  wakeNote: 1,
  woke: { at: 1, since: 1 },
  startedBy: { kind: 1, label: 1, icon: 1, why: 1 },
  asked: 1,
  keywords: 1,
  archivedAt: 1,
  starredAt: 1,
  costUsd: 1,
  projects: [{ id: 1, title: 1 }],
  working: 1,
  pendingApproval: {
    approvalId: 1,
    kind: 1,
    seq: 1,
    name: 1,
    title: 1,
    options: 1,
    inputSummary: 1,
    planSeq: 1,
    reason: 1,
    questions: [{ question: 1, header: 1, multiSelect: 1, options: [{ label: 1, description: 1 }] }],
    label: 1,
    placeholder: 1,
    key: 1,
  },
  earliestSeq: 1,
  share: { access: 1, slug: 1 },
  asks: [{ action: 1, why: 1, reply: 1, options: 1, optionNotes: 1, rule: { title: 1, remove: 1, add: 1 }, suggested: 1, links: [{ title: 1, url: 1 }], ticked: 1 }],
  asksSeq: 1,
  next: 1,
  nextPick: 1,
  nextSuggested: 1,
  looseEnds: [{ kind: 1, text: 1, threadId: 1, at: 1 }],
  doneTasks: { closes: [{ taskId: 1, number: 1, title: 1, on: 1 }] },
  review: {
    reviewer: 1,
    independent: 1,
    rounds: 1,
    threadId: 1,
    panel: [{ reviewer: 1, threadId: 1, independent: 1 }],
    passed: 1,
    unstructured: 1,
    unchecked: 1,
    findings: [{ id: 1, round: 1, severity: 1, claim: 1, where: 1, case: 1, outcome: 1, note: 1, by: 1 }],
  },
  cardTurn: 1,
  needs: 1,
  pendingReviews: 1,
  waitingForRoom: { until: 1, accountId: 1 },
  waitingForNetwork: { since: 1 },
  council: { stage: 1, startedAt: 1, round: 1, finishing: 1, canFinish: 1, models: [{ name: 1, status: 1, active: 1, out: 1 }] },
  keepWaiting: { id: 1, from: 1, app: 1 },
  wakeWhen: { said: 1, topic: 1, person: 1, agent: 1, watched: 1 },
  waitState: 1,
  turnStartedAt: 1,
  links: [{ title: 1, url: 1, icon: 1 }],
  view: 1,
} as const satisfies DeepShape<ThreadDoc>;

const threadSchemaMemo = new Map<string, { sid: string; shape: FieldShape }>();

// The field shape forBackend emits at API version v. Archived rows omit
// earliestSeq (immutable once set, avoiding opening thousands of archived event
// logs on startup) and links (already omitted by toThreadDoc).
function threadSchemaFor(v: number, archived: boolean): { sid: string; shape: FieldShape } {
  const key = `${v}:${archived ? 1 : 0}`;
  const cached = threadSchemaMemo.get(key);
  if (cached) return cached;
  const out: Record<string, FieldShape> = { ...THREAD_DOC_SHAPE };
  if (archived) {
    delete out.earliestSeq;
    delete out.links;
    delete out.doneTasks;
  }
  if (v < DONE_TASKS_API_VERSION) delete out.doneTasks;
  if (v < MOBILE_PICKER_API_VERSION) {
    delete out.poolId;
    delete out.modelInUse;
    delete out.effort;
    delete out.effortInUse;
  }
  if (v < SECTIONS_API_VERSION) {
    delete out.needs;
    delete out.pendingReviews;
    delete out.waitingForRoom;
  }
  if (v < SHARE_API_VERSION) delete out.share;
  if (v < NETWORK_WAIT_API_VERSION) delete out.waitingForNetwork;
  if (v < COUNCIL_BAR_API_VERSION) delete out.council;
  if (v < KEEP_WAITING_API_VERSION) {
    delete out.keepWaiting;
    delete out.wakeWhen;
  }
  if (v < WOKE_API_VERSION) delete out.woke;
  if (v < STARTED_BY_API_VERSION) delete out.startedBy;
  if (v < LINKS_API_VERSION) delete out.links;
  if (v < ASKED_API_VERSION) delete out.asked;
  if (v < KEYWORDS_API_VERSION) delete out.keywords;
  if (v < WAKE_NOTE_API_VERSION) delete out.wakeNote;
  if (v < WAIT_STATE_API_VERSION) delete out.waitState;
  if (v < TURN_START_API_VERSION) delete out.turnStartedAt;
  if (v < NEXT_PICK_API_VERSION) {
    delete out.nextPick;
    delete out.nextSuggested;
  }
  if (v < STARS_API_VERSION) delete out.starredAt;
  if (v < LOOSE_ENDS_API_VERSION) delete out.looseEnds;
  if (v < RELAY_CARDS_API_VERSION) {
    delete out.review;
    delete out.cardTurn;
  }
  if (v < ASKS_API_VERSION) {
    delete out.asks;
    delete out.asksSeq;
    delete out.next;
    delete out.nextPick;
    delete out.nextSuggested;
  } else if (v < OPTION_NOTES_API_VERSION) {
    const { optionNotes: _notes, rule: _rule, ...ask } = THREAD_DOC_SHAPE.asks[0];
    out.asks = [ask];
  } else if (v < ASK_RULE_API_VERSION) {
    const { rule: _rule, ...ask } = THREAD_DOC_SHAPE.asks[0];
    out.asks = [ask];
  }
  const pa: Record<string, FieldShape> = { ...THREAD_DOC_SHAPE.pendingApproval };
  if (v < RELAY_API_VERSION) delete pa.seq;
  if (v < PLAN_API_VERSION) delete pa.planSeq;
  if (v < APPROVAL_REASON_API_VERSION) delete pa.reason;
  out.pendingApproval = pa;
  const entry = { sid: schemaId(out), shape: out as FieldShape };
  threadSchemaMemo.set(key, entry);
  return entry;
}

// Schema-keyed digest for a thread row. Active rows ("s:<sid>:<hash>") hash
// the full row directly so any new or nested field always reaches open threads
// on the phone and web. Archived rows ("a:<sid>:<hash>") project onto the
// schema stored when last sent, so adding any new field (top-level or nested)
// never rewrites unchanged archived rows while real edits to any field already
// on the row still write immediately.
export function rowDigest(row: ThreadDoc, v = BACKEND_API_VERSION): { entry: string; sid: string; shape: FieldShape } {
  const archived = Boolean(row.archivedAt);
  const { sid, shape } = threadSchemaFor(v, archived);
  const hash = digest(stableStringify(archived ? projectByShape(row, shape) : row));
  return { entry: formatDigest(archived, sid, hash), sid, shape };
}

// A row's digest without what's held back (PREVIEW_HOLD_MS).
function steadyDigest(row: ThreadDoc): string {
  const { preview: _preview, unread: _unread, ...rest } = row;
  return digest(JSON.stringify(rest));
}

const THREAD_LINK = /^thread:[\w-]+$/i;
const REVIEW_LINK = /^review:[a-zA-Z0-9-]{1,200}$/;

export function toPhoneAsk(a: OpenAsk): PhoneAsk {
  const out: PhoneAsk = { action: a.action };
  if (a.why) out.why = a.why;
  if (a.reply) out.reply = a.reply;
  if (a.options?.length) {
    out.options = a.options;
    // One per option, or none: the app drops a list that doesn't line up.
    if (a.optionNotes?.length === a.options.length && a.optionNotes.some(Boolean)) out.optionNotes = a.optionNotes;
    if (a.suggested !== undefined) out.suggested = a.suggested;
  }
  // A rule card's change in parts, as the runner made it (rule-cards.ts).
  const rule = a.rule === undefined ? undefined : askRuleOf(a.rule);
  if (rule) out.rule = rule;
  // Web pages, thread:<id> (another thread, which the phone and the web open
  // in place) and review:<id> (this thread's show_options review, which the
  // phone opens in its Reviews sheet); a file only opens on the Mac.
  const links = a.links?.filter((l) => /^https?:\/\//i.test(l.url) || THREAD_LINK.test(l.url) || REVIEW_LINK.test(l.url));
  if (links?.length) out.links = links.map((l) => ({ title: l.title, url: l.url }));
  if (a.ticked) out.ticked = true;
  return out;
}

/**
 * A rule card's ask as the backend gets it. Its words hold the rule with
 * Markdown's characters escaped (rule-cards.ts literal), which can split a
 * value the scrubbing would know (`ghp\_...`), so they're scrubbed as the
 * plain text they stand for and escaped again when that changes them.
 */
export function ruleAskSent<A extends { action: string; rule?: unknown }>(a: A, scrub: (text: string) => string): A {
  if (!a.rule) return a;
  const action = throughEscapes(a.action, scrub);
  return action === a.action ? a : { ...a, action };
}

// Words that may hold Markdown's characters escaped, scrubbed as what they
// read as: as they are when that hides nothing, else the scrubbed reading,
// escaped again.
function throughEscapes(text: string, scrub: (text: string) => string): string {
  const plain = unliteral(text);
  if (plain === text) return text;
  const safe = scrub(plain);
  return safe === plain ? text : literal(safe);
}

// A phone send's `answers`, kept only when well formed.
// A create's `cloud`, as convex/relay.ts keeps it, checked again here. One it
// can't read is refused rather than run with less said about it.
const isUuid = (x: unknown): x is string => typeof x === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(x);
function cloudMessage(a: Record<string, unknown>): { id: string; message: FromMac } | undefined {
  const c = (a.cloud && typeof a.cloud === 'object' ? a.cloud : {}) as Record<string, unknown>;
  if (a.from !== 'mac' || !isUuid(c.id) || typeof c.messageId !== 'string' || !c.messageId || (c.ceiling !== undefined && !isPermissionMode(c.ceiling))) return undefined;
  return {
    id: c.id,
    message: {
      messageId: c.messageId,
      ...(c.notOwner === true ? { notOwner: true } : {}),
      ...(typeof c.outside === 'string' && c.outside ? { outside: c.outside.slice(0, 40) } : {}),
      ...(c.ceiling !== undefined ? { ceiling: c.ceiling } : {}),
      ...(c.origin === 'runner' || c.origin === 'schedule' ? { origin: c.origin } : {}),
      ...(typeof c.note === 'string' && c.note ? { note: c.note } : {}),
    },
  };
}

// A send or create's words, which can be empty when it carries photos or videos.
function commandText(a: Record<string, unknown>): string {
  const text = typeof a.text === 'string' ? a.text : '';
  const hasMedia = (Array.isArray(a.images) && a.images.length > 0) || (Array.isArray(a.videos) && a.videos.length > 0);
  if (!text.trim() && !hasMedia) throw new Error('nothing to send');
  return text;
}

function phoneAnswers(raw: unknown): AskAnswer[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out = raw.filter((x): x is AskAnswer => !!x && typeof x.action === 'string' && typeof x.answer === 'string').map((x) => ({ action: x.action, answer: x.answer }));
  return out.length ? out : undefined;
}

// The row as a backend of version v takes it: without the fields its
// validator doesn't know yet.
export function forBackend(d: ThreadDoc, v: number, now: number): ThreadDoc {
  const asks = d.asks !== undefined || d.asksSeq !== undefined || d.next !== undefined;
  const sections = d.needs !== undefined || d.pendingReviews !== undefined || d.waitingForRoom !== undefined;
  const mobilePicker = d.poolId !== undefined || d.modelInUse !== undefined || d.effort !== undefined || d.effortInUse !== undefined;
  if ((v >= MOBILE_PICKER_API_VERSION || !mobilePicker) && (v >= NEXT_PICK_API_VERSION || (!d.nextPick && d.nextSuggested === undefined)) && (v >= SHARE_API_VERSION || !d.share) && (v >= WOKE_API_VERSION || !d.woke) && (v >= ASKS_API_VERSION || !asks) && (v >= OPTION_NOTES_API_VERSION || !d.asks?.some((a) => a.optionNotes)) && (v >= ASK_RULE_API_VERSION || !d.asks?.some((a) => a.rule)) && (v >= LOOSE_ENDS_API_VERSION || !d.looseEnds) && (v >= DONE_TASKS_API_VERSION || !d.doneTasks) && (v >= RELAY_CARDS_API_VERSION || (!d.review && !d.cardTurn)) && (v >= SECTIONS_API_VERSION || !sections) && (v >= STARTED_BY_API_VERSION || !d.startedBy) && (v >= STARS_API_VERSION || !d.starredAt) && (v >= LINKS_API_VERSION || !d.links) && (v >= ASKED_API_VERSION || !d.asked) && (v >= KEYWORDS_API_VERSION || !d.keywords) && (v >= WAKE_NOTE_API_VERSION || !d.wakeNote) && (v >= NETWORK_WAIT_API_VERSION || !d.waitingForNetwork) && (v >= COUNCIL_BAR_API_VERSION || !d.council) && (v >= KEEP_WAITING_API_VERSION || (!d.keepWaiting && !d.wakeWhen)) && (v >= WAIT_STATE_API_VERSION || !d.waitState) && (v >= TURN_START_API_VERSION || !d.turnStartedAt) && (v >= SECRETS_API_VERSION || d.pendingApproval?.kind !== 'secret') && (v >= RELAY_API_VERSION || d.pendingApproval?.seq === undefined) && (v >= PLAN_API_VERSION || d.pendingApproval?.kind !== 'approval' || d.pendingApproval.planSeq === undefined) && (v >= APPROVAL_REASON_API_VERSION || d.pendingApproval?.kind !== 'approval' || d.pendingApproval.reason === undefined)) return d;
  const out = { ...d };
  if (v < MOBILE_PICKER_API_VERSION) {
    delete out.poolId;
    delete out.modelInUse;
    delete out.effort;
    delete out.effortInUse;
  }
  if (v < SECTIONS_API_VERSION) {
    delete out.needs;
    delete out.pendingReviews;
    delete out.waitingForRoom;
  }
  if (v < SHARE_API_VERSION) delete out.share;
  if (v < NETWORK_WAIT_API_VERSION) delete out.waitingForNetwork;
  if (v < COUNCIL_BAR_API_VERSION) delete out.council;
  if (v < KEEP_WAITING_API_VERSION) {
    delete out.keepWaiting;
    delete out.wakeWhen;
  }
  if (v < SECRETS_API_VERSION && out.pendingApproval?.kind === 'secret') delete out.pendingApproval;
  if (v < RELAY_API_VERSION && out.pendingApproval?.seq !== undefined) {
    const { seq: _seq, ...rest } = out.pendingApproval;
    out.pendingApproval = rest as PendingApproval;
  }
  if (v < PLAN_API_VERSION && out.pendingApproval?.kind === 'approval' && out.pendingApproval.planSeq !== undefined) {
    const { planSeq: _planSeq, ...rest } = out.pendingApproval;
    out.pendingApproval = rest as PendingApproval;
  }
  if (v < APPROVAL_REASON_API_VERSION && out.pendingApproval?.kind === 'approval' && out.pendingApproval.reason !== undefined) {
    const { reason: _reason, ...rest } = out.pendingApproval;
    out.pendingApproval = rest as PendingApproval;
  }
  if (v < WOKE_API_VERSION) delete out.woke;
  if (v < STARTED_BY_API_VERSION) delete out.startedBy;
  if (v < LINKS_API_VERSION) delete out.links;
  if (v < ASKED_API_VERSION) delete out.asked;
  if (v < KEYWORDS_API_VERSION) delete out.keywords;
  if (v < WAKE_NOTE_API_VERSION) delete out.wakeNote;
  if (v < TURN_START_API_VERSION) delete out.turnStartedAt;
  if (v < WAIT_STATE_API_VERSION && out.waitState) {
    delete out.waitState;
    out.view = threadView(out, now);
  }
  if (v < NEXT_PICK_API_VERSION) {
    delete out.nextPick;
    delete out.nextSuggested;
  }
  if (v < STARS_API_VERSION && out.starredAt) {
    // That backend's phones have no Starred section to show it in.
    delete out.starredAt;
    out.view = threadView(out, now);
  }
  if (v < DONE_TASKS_API_VERSION) delete out.doneTasks;
  if (v < LOOSE_ENDS_API_VERSION) delete out.looseEnds;
  if (v < RELAY_CARDS_API_VERSION) {
    delete out.review;
    delete out.cardTurn;
  }
  if (v < OPTION_NOTES_API_VERSION && out.asks?.some((a) => a.optionNotes)) {
    out.asks = out.asks.map(({ optionNotes: _notes, ...a }) => a);
  }
  if (v < ASK_RULE_API_VERSION && out.asks?.some((a) => a.rule)) {
    out.asks = out.asks.map(({ rule: _rule, ...a }) => a);
  }
  if (v < ASKS_API_VERSION) {
    delete out.asks;
    delete out.asksSeq;
    delete out.next;
    delete out.nextPick;
    delete out.nextSuggested;
  }
  return out;
}

// A body's size in memory and on the way, near enough.
function rawChars(b: RawBody): number {
  return (b.text?.length ?? 0) + (b.reasoning?.length ?? 0) + (b.input ? JSON.stringify(b.input).length : 0) + (b.diffs ? JSON.stringify(b.diffs).length : 0);
}

// The reply that woke a thread, its words scrubbed as the message's are.
function scrubbedReply(r: MailReply, scrub: (text: string) => string): MailReply {
  return { ...r, from: scrub(r.from), ...(r.subject ? { subject: scrub(r.subject) } : {}), ...(r.text ? { text: scrub(r.text) } : {}), ...(r.url ? { url: scrub(r.url) } : {}) };
}

// Only events meant for the other apps become message rows.
// Scrubbed before it's cut, the one place a value could be split in two and
// each half missed; everything is scrubbed again on the way up (this.post).
export function toMessageDoc(threadId: string, e: PersistedEvent, scrub: (text: string) => string = (t) => t): MessageDoc | undefined {
  // The start of the id tells a thread's turns apart, in a row sent for every
  // message.
  const turn = e.turnId ? { turn: e.turnId.slice(0, 8) } : {};
  if (e.type === 'tool.call') return { threadId, seq: e.seq, role: 'tool', text: toolLine(e, scrub), toolKind: e.kind, ...turn, at: e.ts };
  // A missing login is safe to explain on the phone. Never mirror a raw CLI
  // error, even if the provider uses the same words.
  if (e.type === 'error' && e.loginNotice) {
    const text = scrub(e.loginNotice).trim().slice(0, NOTE_CHARS);
    return text ? { threadId, seq: e.seq, role: 'note', text, noteCard: noteCard(text), ...turn, at: e.ts } : undefined;
  }
  // A login's note (the thread moved to another login, or waits for room),
  // or an early Stop saving a message: without it a thread on the Pixel that changed login
  // showed the limit's words on the Mac and then just carried on (13 Nov).
  // The runner's own words, a line or two: a move to another provider
  // also says which model takes over.
  if (e.type === 'system.note') {
    // A move to or from Hibernating or the archive too (place-notes.ts), a
    // recreated box thread's loss warning (boxLost), and a gone folder's move
    // to the default one (folder), and careful mode's start and end after an
    // email (outside, runner/outside.ts), so the phone and other Macs show it.
    // And that an ask was ticked off the card as handled in another thread
    // (elsewhere, cross-thread.ts): the card changes there too, so why does.
    // And that a follow-up was started in a new thread (threads.carryOn).
    // And that it woke with nothing after it to say so (woke, hibernation.ts).
    // And that a Codex thread's reply came in (reply, runner/mail.ts).
    const text = e.login || e.folder || e.savedMessage || e.boxLost || e.outside || e.elsewhere || e.startedThreadId || e.woke || e.reply || isPlaceNote(e.text) ? scrub(e.text).trim().slice(0, NOTE_CHARS) : '';
    return text ? { threadId, seq: e.seq, role: 'note', text, noteCard: noteCard(text), ...(e.startedThreadId ? { startedThreadId: e.startedThreadId } : {}), ...(e.reply ? { reply: scrubbedReply(e.reply, scrub) } : {}), ...turn, at: e.ts } : undefined;
  }
  if (e.type === 'plan.proposed') {
    // The plan in full (up to PLAN_CHARS), scrubbed as a reply is, so the
    // phone can read what its Go ahead approves.
    const clean = scrub(e.text);
    const text = clean.length > PLAN_CHARS ? clean.slice(0, PLAN_CHARS) + '\n\n[cut: the rest is on the Mac]' : clean;
    return text.trim() ? { threadId, seq: e.seq, role: 'assistant', text, plan: true, ...turn, at: e.ts } : undefined;
  }
  if (e.type !== 'user.message' && e.type !== 'assistant.text') return undefined;
  // The asks a message answered lead its text in their own words, a rule
  // card's with Markdown's characters escaped (rule-cards.ts literal),
  // which would hide a value from the scrubbing: each goes as what it reads
  // as (throughEscapes), in the text and in `answers`.
  const answered = e.type === 'user.message' ? (e.answers ?? []).map((a) => ({ ...a, sent: throughEscapes(a.action, scrub) })) : [];
  const clean = scrub(answered.reduce((text, a) => (a.sent === a.action ? text : text.split(a.action).join(a.sent)), e.text));
  const cut = clean.length > MESSAGE_CHARS ? clean.slice(0, MESSAGE_CHARS) + '\n\n[cut: the rest is on the Mac]' : clean;
  // Mike's own pictures stay on the Mac, so the phone and website get a line saying
  // there were some; a photo sent with no words would be an empty bubble.
  // One a [Picture N] marker places shows as a chip there instead, so the
  // line counts only the rest (docs/protocol/threads.md, "Pictures in a message").
  const pictures = e.type === 'user.message' ? unplacedPictures(e.text, e.images?.length ?? 0) : 0;
  const note = pictures === 1 ? '[1 picture]' : pictures ? `[${pictures} pictures]` : '';
  const text = note ? (cut ? `${cut}\n\n${note}` : note) : cut;
  const doc: MessageDoc = { threadId, seq: e.seq, role: e.type === 'user.message' ? 'user' : 'assistant', text, ...turn, at: e.ts };
  if (e.type === 'user.message' && e.origin) doc.origin = e.origin;
  // How many it came with, so another Mac's relay never counts them from
  // the words: a typed "[Picture 2]" isn't one, and the cut above can take
  // the only marker (Codex's review, 18 Nov).
  if (e.type === 'user.message' && e.images?.length) doc.pictures = e.images.length;
  // The asks it answered, scrubbed as its words are, so the phone draws
  // them as the Mac does (it finds them at the start of the text).
  if (e.type === 'user.message' && e.answers?.length) {
    const answers = answersInText(text, answered.map((a) => ({ action: scrub(a.sent), answer: scrub(a.answer) })));
    if (answers) doc.answers = answers;
  }
  // Why the runner sent its own message (a few words, "Codex answered"),
  // scrubbed as its words are: the note's header on every surface.
  if (e.type === 'user.message' && e.origin === 'runner' && e.wakeReason) {
    // One line, as the Mac's divider draws it (turn_gap.rs label_line).
    const clean = scrub(e.wakeReason).trim();
    const line = clean.split(/[\n\r\u000b\u000c\u0085\u2028\u2029]/)[0]!.trimEnd();
    const why = (line.length < clean.length ? `${line}…` : line).slice(0, WAKE_REASON_CHARS);
    if (why) doc.wakeReason = why;
  }
  if (e.type === 'user.message' && e.origin === 'runner' && e.reply) doc.reply = scrubbedReply(e.reply, scrub);
  if (e.type === 'assistant.text' && e.summary) doc.summary = true;
  return doc;
}

// A message's `answers` (API 89) only when its text starts with them, as the
// Mac writes an answer to a card (desktop/core/src/composer.rs answer_block):
// "question\nanswer", or "N. question\n   answer" when the card had several,
// each followed by a blank line or the end. Then they say nothing the text
// doesn't, however each was scrubbed: a secret the whole text's scrub caught
// that the halves' didn't makes them differ, and they're dropped (Codex's
// review, 18 Nov).
// The same check as convex/sync.ts answersInText, so a runner never sends
// answers its own scrub would have hidden in the text.
function answersInText<A extends { action: string; answer: string }>(text: string, answers: A[] | undefined): A[] | undefined {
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

// A tool call in one line, for the phone and the website (the output stays
// on the Mac): the agent's own description of a command when it gave one
// ("Run the full check suite"), what was read, edited or searched, else the
// call's title. Never the whole input.
export function toolLine(e: { name: string; kind: string; title: string; input: Record<string, unknown> }, scrub: (text: string) => string = (t) => t): string {
  const oneLine = (text: string) => shortLine(scrub(text));
  const str = (k: string) => (typeof e.input[k] === 'string' && (e.input[k] as string).trim() ? oneLine(e.input[k] as string) : undefined);
  const file = str('file_path') ?? str('path') ?? str('notebook_path');
  const short = (p: string) => p.replace(/^\/Users\/[^/]+/, '~');
  switch (e.kind) {
    case 'command':
      return str('description') ?? `Ran ${oneLine(e.title || str('command') || e.name)}`;
    case 'read':
      return file ? `Read ${short(file)}` : oneLine(e.title || e.name);
    case 'edit':
      return file ? `Edited ${short(file)}` : oneLine(e.title || e.name);
    case 'write':
      return file ? `Wrote ${short(file)}` : oneLine(e.title || e.name);
    case 'search':
      return str('pattern') ? `Searched for ${str('pattern')}` : oneLine(e.title || e.name);
    case 'web':
      return str('url') ? `Fetched ${str('url')}` : str('query') ? `Searched the web for ${str('query')}` : oneLine(e.title || e.name);
    case 'task':
      return str('description') ?? oneLine(e.title || e.name);
    default:
      return oneLine(e.title || e.name);
  }
}

// One line of a tool's input for the approval card: the command, the
// path, or the first short string in it. Never the whole input.
export function inputSummary(input: Record<string, unknown>, scrub: (text: string) => string = (t) => t): string | undefined {
  const v = summaryField(input);
  return v === undefined ? undefined : shortLine(scrub(v));
}

function shortLine(s: string): string {
  const line = s.trim().split('\n')[0]!.trim();
  return line.length > 200 ? line.slice(0, 199) + '…' : line;
}

function toProjectDoc(p: Project) {
  return {
    id: p.id,
    title: p.title,
    folders: p.folders,
    goals: p.goals,
    state: p.state,
    notes: p.notes,
    createdBy: p.createdBy,
    archived: Boolean(p.archived),
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
    threadCount: p.threadCount,
    ...(p.lastActivityAt ? { lastActivityAt: p.lastActivityAt } : {}),
    ...(p.icon ? { icon: { ...(p.icon.symbol ? { symbol: p.icon.symbol } : {}), ...(p.icon.image ? { picture: pictureName(p.icon.image.path) } : {}), by: p.icon.by } } : {}),
  };
}

// What a project's picture is called in the mirror: the runner's copy's
// file name without its extension (`<projectId>-<hash>`), so a changed
// picture is a new name and the same one is never sent twice.
export function pictureName(iconPath: string): string {
  const base = path.basename(iconPath);
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(0, dot) : base;
}

function toScheduleDoc(s: Schedule) {
  const out: Record<string, unknown> = {
    id: s.id,
    title: s.title,
    text: s.text,
    whenText: s.whenText,
    paused: s.paused,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    runs: s.runs,
  };
  for (const k of ['at', 'cron', 'timezone', 'threadId', 'cwd', 'accountId', 'model', 'nextRunAt', 'finishedAt'] as const) if (s[k] !== undefined) out[k] = s[k];
  if (s.lastRun) {
    out.lastRun = { at: s.lastRun.at, outcome: s.lastRun.outcome, ...(s.lastRun.threadId ? { threadId: s.lastRun.threadId } : {}), ...(s.lastRun.note ? { note: s.lastRun.note } : {}) };
  }
  return out;
}

// A schedule as sync:saveSchedule and sync:adoptSchedules take it: the
// validator's fields only.
export function toOwnedScheduleDoc(s: StoredSchedule, apiVersion = BACKEND_API_VERSION) {
  const out: Record<string, unknown> = {
    id: s.id,
    runnerId: s.runnerId,
    title: s.title,
    text: s.text,
    whenText: s.whenText,
    paused: s.paused,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    runs: s.runs,
  };
  for (const k of ['at', 'cron', 'timezone', 'threadId', 'cwd', 'accountId', 'model', 'effort', 'permissionMode', 'createdBy', 'nextRunAt', 'finishedAt', 'runRequestedAt'] as const) {
    if (s[k] !== undefined) out[k] = s[k];
  }
  if (apiVersion >= SCHEDULE_AUTHORITY_API_VERSION) {
    if (s.runRequestedAuthority !== undefined) out.runRequestedAuthority = s.runRequestedAuthority;
    if (s.runRequestedBy !== undefined) out.runRequestedBy = s.runRequestedBy;
  }
  // An older backend's validator would turn the whole schedule down.
  if (s.poolId !== undefined && apiVersion >= SCHEDULE_POOLS_API_VERSION) out.poolId = s.poolId;
  if (s.check !== undefined && apiVersion >= SCHEDULE_CHECK_API_VERSION) out.check = s.check;
  if (s.checkTimeoutSecs !== undefined && apiVersion >= SCHEDULE_CHECK_TIMEOUT_API_VERSION) out.checkTimeoutSecs = s.checkTimeoutSecs;
  if (s.provider !== undefined && apiVersion >= SCHEDULE_PROVIDER_API_VERSION) out.provider = s.provider;
  if (s.starThreads && apiVersion >= SCHEDULE_STAR_API_VERSION) out.starThreads = true;
  if (s.modelFallback !== undefined && apiVersion >= SCHEDULE_MODEL_FALLBACK_API_VERSION) out.modelFallback = s.modelFallback;
  if (s.waitingFor !== undefined && apiVersion >= SCHEDULE_WAITING_FOR_API_VERSION) out.waitingFor = s.waitingFor;
  if (s.lastRun) {
    out.lastRun = { at: s.lastRun.at, outcome: s.lastRun.outcome, ...(s.lastRun.threadId ? { threadId: s.lastRun.threadId } : {}), ...(s.lastRun.note ? { note: s.lastRun.note } : {}) };
  }
  return out;
}

export function toAccountDoc(a: Account, apiVersion = 0) {
  const out: Record<string, unknown> = { id: a.id, provider: a.provider, title: a.title };
  for (const k of ['note', 'email', 'plan', 'defaultModel'] as const) if (a[k] !== undefined) out[k] = a[k];
  if (apiVersion >= MODELS_API_VERSION) {
    const rich = apiVersion >= MOBILE_PICKER_API_VERSION;
    if (a.models) {
      out.models = a.models.map((m) => ({
        id: m.id,
        ...(rich && m.model ? { model: m.model } : {}),
        title: m.title,
        ...(rich && m.description ? { description: m.description.slice(0, 200) } : {}),
        ...(m.effortLevels ? { effortLevels: m.effortLevels } : {}),
        ...(m.defaultEffort ? { defaultEffort: m.defaultEffort } : {}),
      }));
    }
    if (a.defaultEffort) out.defaultEffort = a.defaultEffort;
  }
  if (apiVersion >= LOGIN_STATE_API_VERSION) {
    if (a.loginEndsAt) out.loginEndsAt = a.loginEndsAt;
    if (a.signedOut) out.signedOut = true;
    if (apiVersion >= MOBILE_PICKER_API_VERSION && a.planEnded) out.planEnded = true;
    // When it was made, never the token (accounts.ts never puts it on an Account).
    if (a.yearToken) out.yearToken = a.yearToken.madeAt ? { madeAt: a.yearToken.madeAt } : {};
  }
  if (a.usage) {
    const u = a.usage;
    out.usage = {
      windows: u.windows.map((w) => ({ kind: w.kind, title: w.title, remainingPercent: w.remainingPercent, ...(w.resetsAt ? { resetsAt: w.resetsAt } : {}), ...(w.detail ? { detail: w.detail } : {}) })),
      readAt: u.readAt,
      source: u.source,
      ...(u.stale ? { stale: true } : {}),
      ...(u.blocked ? { blocked: true } : {}),
      ...(u.spendLimitUntil && apiVersion >= SPEND_LIMIT_API_VERSION ? { spendLimitUntil: u.spendLimitUntil } : {}),
      ...(u.notice ? { notice: u.notice } : {}),
      ...(u.resets && apiVersion >= RESET_HINT_API_VERSION ? { resets: { available: u.resets.available, ...(u.resets.nextExpiresAt ? { nextExpiresAt: u.resets.nextExpiresAt } : {}), ...(u.resets.readAt ? { readAt: u.resets.readAt } : {}) } } : {}),
    };
  }
  // An older backend's validator would turn the whole row down.
  if (a.resetHint && apiVersion >= RESET_HINT_API_VERSION) out.resetHint = { why: a.resetHint.why, available: a.resetHint.available, ...(a.resetHint.nextExpiresAt ? { nextExpiresAt: a.resetHint.nextExpiresAt } : {}) };
  return out;
}

type ListName = 'projects' | 'schedules' | 'accounts';

// A request for a thread on another runner (convex/relay.ts fileRequest).
// `outside`: the thread asking is held back by outside content (its source,
// runner/outside.ts), so the thread it asks for starts held back too. Set
// by its runner, never by its agent.
export type RunnerRequestInput = { text: string; title?: string; cwd?: string; model?: string; effort?: string; permissionMode?: string; why?: string; outside?: string };
export type RunnerRequestRow = RunnerRequestInput & {
  docId: string;
  requestId: string;
  runnerId: string;
  runnerName: string;
  threadId: string;
  target: string;
  createdAt: number;
  state: 'pending' | 'claimed' | 'allowed' | 'denied' | 'closed';
  result?: { runnerId: string; runnerName: string; threadId: string };
  decidedAt?: number;
  claim?: string;
};

export class ConvexSync {
  private deps: SyncDeps;
  private post: Post;
  private upload: Upload;
  private subscriber?: Subscriber;
  private runnerId: string;
  private name: string;
  private off?: string; // why it isn't running
  private running = false;
  private unsub?: () => void;
  private dirty = new Map<string, ThreadDoc>();
  private removed = new Set<string>();
  private sent = new Map<string, string>(); // threadId -> digest of the doc last written
  private threadSchemas = new Map<string, FieldShape>(); // schemaId -> shape for cached digests
  // Rows whose only change is the preview or unread, until PREVIEW_HOLD_MS after the
  // row's last write; lastWrite says when that was and what the rest was.
  private held = new Map<string, { doc: ThreadDoc; due: number }>();
  private lastWrite = new Map<string, { at: number; steady: string }>();
  private heldTimer?: TimerHandle;
  // The newest message seq written per thread, so a start needn't ask.
  private heads = new Map<string, number>();
  private catchUpDue = false;
  // Threads the release before kept to finish (a handover), with the head
  // the file says the mirror had. That release's sync stopped when the
  // handover began, and this one hears the thread only from when it
  // connects, so what came in between went up nowhere; and the thread's
  // live messages move its head past that gap. Once it's here, everything
  // after this head goes up (catchUpArrived); twice is harmless.
  private arrivedFrom = new Map<string, number>();
  // Removals on their way (flush took them from `removed`), for saving, and
  // ones from the file, which a thread turning up here after all cancels.
  private removing = new Set<string>();
  private removedFromFile = new Set<string>();
  private fullAt = 0;
  private cacheTimer?: TimerHandle;
  private cacheChanged = false;
  private backendHeard = false;
  private startupHeartbeatRetryMs = 1000;
  private settling = false;
  private settleTimer?: TimerHandle;
  // Rows on their way, by digest: a row marked meanwhile is compared with what
  // it's about to be, not what it was. Otherwise X, then back to what `sent`
  // has while X is on its way, looks like nothing to do and leaves X there.
  // Each says which write it's for, and a write takes out only its own: a
  // flush that failed after letting go of the row writer (rowTurn) used to
  // clear them all, a share link writeRowNow had on its way among them, and
  // Stop sharing straight after looked like nothing new, so the link stayed
  // public (Daybreak, 6 Nov).
  private writing = new Map<string, { digest: string; by: symbol }>();
  private seeded = false;
  // The mirror's shared rows are checked against this runner's threads
  // (reconcileShares) on every start, cached or not, and every
  // SHARE_RECONCILE_MS: a stop or a delete it never got (written while sync
  // was off, or lost to a crash between the write landing and it being
  // remembered) leaves a link anyone with the slug can still read.
  private sharesDue = true;
  private sharesCheckedAt = -Infinity;
  // Rows whose thread isn't here, since when (dropRow), until MISSING_GRACE_MS says it's gone.
  private missing = new Map<string, number>();
  private missingTimer?: TimerHandle;
  private messages: MessageDoc[] = [];
  // Login notes a backend from before API 78 (or one not heard from yet)
  // couldn't take, newest HELD_NOTES, sent once it can. In memory only: the
  // backend is deployed before the runner, so this is the moment before a
  // start's first heartbeat, and a note lost to a restart in a longer gap
  // than that is one line saying a login changed.
  private heldNotes: MessageDoc[] = [];
  private woke = new WokeRows();
  // "<threadId> <buttonId>" -> the row that links it, as last sent, so a press
  // sends that row again with the new state (onButton). Newest kept.
  private buttonRows = new Map<string, MessageDoc>();
  private pending = new Map<string, PendingApproval>(); // threadId -> what it waits on
  // The row has room for one card, the newest. Subagents' can be open
  // together and for a long time, so the rest wait here for it to close.
  private cardsBehind = new Map<string, PendingApproval[]>();
  // Cards answered since this runner started (closeCard), newest last.
  private closedCards = new Set<string>();
  // Threads whose card changed since their row was last marked: the next
  // mark goes through even while settling, as a card is what Mike acts on
  // and a draining thread isn't looked at again when the settle ends.
  private cardChanged = new Set<string>();
  // Threads whose row last went up with a Tasks strip: a change to the tasks
  // can take it away, which the task store no longer knows about.
  private withDoneTasks = new Set<string>();
  private doneTasksOn: boolean | undefined;
  // start({ hold }) till release(): see release.
  private holding = false;
  private earliest = new Map<string, number | null>(); // threadId -> seq of its first text message (null: none yet)
  private nexts = new Map<string, { lastSeq: number; next?: string[]; nextPick?: 'one'; nextSuggested?: number; review?: LabReviewLedger; turn?: string }>(); // threadId -> its last turn's next steps, review and turn, as of lastSeq
  private lists: { projects?: Project[]; schedules?: Schedule[]; accounts?: Account[] } = {};
  private dirtyLists = new Set<ListName>();
  // Each project as the backend has it, id -> digest of its doc without
  // lastActivityAt or notes, that lastActivityAt, and a digest of its notes,
  // once the whole list has gone up (API 30). Undefined until then. An entry
  // cached before notes had their own digest has two, so its notes go once.
  private projectsSent?: Map<string, [string, string, string?]>;
  private projectActivityAt = -Infinity;
  private projectsTimer?: TimerHandle;
  // Each account as the backend has it, id -> digest without usage.readAt.
  private accountsSent?: Map<string, string>;
  private accountCopiedAt = new Map<string, number>();
  // Logins with a copied reading waiting. Its own reading after that goes even
  // if it matches what's up: otherwise the row's old time says the copy's newer.
  private accountCopyHeld = new Set<string>();
  private accountsTimer?: TimerHandle;
  // Project pictures (ICONS_API_VERSION): what the mirror has, projectId ->
  // picture name, read from it once; and whether the list has changed since
  // the pictures were last looked at.
  private pictures?: Map<string, string>;
  private picturesDue = true;
  // Shared threads' pictures (SHARE_API_VERSION): which threads are shared
  // as last marked; ones just shared, whose whole history is looked through;
  // ones no longer shared, whose pictures the mirror drops; pictures waiting
  // to go up; and what's up already, per thread, as "seq path".
  private sharedNow = new Map<string, boolean>();
  // The link each thread's row had in the mirror as last written there, by
  // slug ('?' when a write that may have landed left it unknown; none when
  // the row isn't shared). A thread whose row is behind (shared there by a
  // link it isn't shared by here any more) has its messages held back until
  // the row catches up: share:view reads the mirror's row, and a message
  // going first was readable through a link Mike had already stopped
  // (Daybreak, 8 Nov: a Stop sharing in the 20 s settle after a start).
  private linkSent = new Map<string, string>();
  // Ones whose messages were held back like that: their whole history goes
  // again once the row is up (histories()).
  private heldForRow = new Set<string>();
  private historiesDue = false;
  // Their rows tried again every ROW_RETRY_MS while held: one the backend
  // left out isn't written again till the thread next changes.
  private rowRetryTimer?: TimerHandle;
  private imagesDue = new Set<string>();
  private imagesDrop = new Set<string>();
  private pendingImages: (ShareImage & { threadId: string })[] = [];
  private imagesUp = new Map<string, Set<string>>();
  // Reply pictures (REPLY_IMAGES_API_VERSION), for the phone: threads whose
  // log has been looked through since this runner started, ones waiting to
  // be, pictures waiting to go up, and what's up already per thread as
  // "seq path", read from the mirror the first time a thread needs it.
  private replyScanned = new Set<string>();
  private replyDue = new Set<string>();
  // read and within: a design review's still (API 86), whose path is its
  // opaque src and whose file is read from inside its review's folder.
  private pendingReplyImages: (ReplyImage & { threadId: string; read?: string; within?: string; media?: true })[] = [];
  private replyUp = new Map<string, Set<string>>();
  private flushTimer?: TimerHandle;
  private heartbeatTimer?: TimerHandle;
  private stats?: RunnerStats;
  private presenceTimer?: TimerHandle;
  private sentAtMac?: boolean;
  private backendApiVersion?: number;
  private lastFlushAt = -Infinity;
  private flushing = false;
  // Flushes started and failed, for flushAll.
  private flushRuns = 0;
  private flushFails = 0;
  // Threads rows are written one writer at a time (rowTurn): a flush's
  // batches, taken before a change, landing after writeRowNow had written
  // it, or two writeRowNows crossing, left the older row in Convex: a
  // stopped share's link public again.
  private rowQueue: Promise<void> = Promise.resolve();
  private full = true; // the first write after start covers everything, then prunes and backfills
  private backoffMs = 0;
  private retryAt?: number;
  private lastError?: string;
  private lastLogged?: string;
  private lastSyncAt?: number;
  private written = 0;
  private messagesWritten = 0;
  // Commands: explicit per-command intake state machine (command-intake.ts)
  // replacing inFlight / untaken / attempts / unfinished / finishing.
  private unsubCommands?: () => void;
  private intake = new CommandIntake<Command>();
  private cloudIdleMs?: number;
  private arrivingTimer?: TimerHandle;
  private commandGeneration = 0;
  // Each thread's command being applied, so the next one for that thread
  // waits for it: every update of the pending list starts its own run of
  // takeCommands, and a text sent after a photo reached the agent first
  // while the photo downloaded (13 Nov 2026, the implicit state machines
  // scan). Other threads' commands don't wait.
  private applying = new Map<string, Promise<unknown>>();
  private applied = 0;
  private failed = 0;
  private commandError?: string;
  private commandsState: 'off' | 'on' | 'error' = 'off';
  private index?: ThreadIndex;
  private unsubStarredModels?: () => void;
  private starredModelsVal?: string[] | null;
  private starredModelsRev = 0;
  private starredModelsHeard = false;
  private starredSeedState: 'idle' | 'seeding' | 'done' = 'idle';
  private starredSeedTimer?: TimerHandle;
  private unsubUserPrefs?: () => void;
  private userPrefsVal?: UserPrefsSnapshot | null;
  private userPrefsHeard = false;
  private userPrefsSeedState: 'idle' | 'seeding' | 'done' = 'idle';
  private userPrefsSeedTimer?: TimerHandle;
  private unsubAccessRequests?: () => void;
  private accessRequestsVal: ArtifactAccessRequest[] = [];
  private heartbeatRefused?: string;
  private keyRejected = false;
  private restartAsked = false;
  // Box mode: the backend turned the box key down, so a newer box has the
  // thread. Said once; nothing is sent after it.
  private superseded = false;
  private picturesPausedUntil?: number;
  private ownerKeyRotating = false;
  private pushOff = false;
  private pushFailing: PushFailing | undefined;
  private schedulesRefused = false;
  private scrubber: Scrubber;
  // Tool calls on a file of secrets that haven't finished.
  private secretCalls = new Map<string, string>();
  // A plan's seq by "<threadId> <itemId>", for the ExitPlanMode card that
  // waits on it (its planSeq): the card goes up before the plan's row.
  private planSeqs = new Map<string, number>();
  // Full sync: following events into bodies, and those waiting to go up.
  private bodyCollector = new BodyCollector();
  private bodies: RawBody[] = [];
  private bodyStats = { bodies: 0, bytes: 0, withheld: 0, unsent: 0 };
  private bodyQueueChars = 0;

  constructor(deps: SyncDeps) {
    this.deps = deps;
    this.runnerId = deps.config.runnerId ?? 'runner';
    this.doneTasksOn = deps.doneTasks?.on?.();
    this.name = deps.config.name ?? defaultRunnerName();
    const { enabled, url } = deps.config;
    if (!enabled) this.off = 'sync.enabled is false';
    else if (!url) this.off = deps.config.urlRefused ?? 'no sync.url in runner.json';
    else if (!deps.key) this.off = 'no secrets/convex-key';
    this.scrubber = deps.scrubber ?? new Scrubber({ env: {}, folders: false });
    // The one way up: every mutation, the sidebar table's and the scheduler's
    // included, goes through here, so no field can be forgotten. Digests of what
    // was sent are of the row before this, so a rule or a value changing never
    // makes a row look new, and a start doesn't write everything again.
    const post = deps.post ?? (url ? convexPoster(url) : async () => undefined);
    // Every mutation's size, for tb status's estimate of Convex use against
    // the Free plan (convex-use.ts): a runner can't read its team's usage.
    // Counted once it's taken: a failed try and its retry aren't twice the use.
    const send: typeof post = async (kind, fn, args) => {
      if (this.superseded) throw new Error('this box has been superseded: a newer box has the thread');
      let out: unknown;
      try {
        out = await post(kind, fn, args);
      } catch (e) {
        if (this.deps.box && keyRejected(e)) this.boxSuperseded();
        throw e;
      }
      if (kind === 'mutation' && deps.use) deps.use.record(Buffer.byteLength(JSON.stringify(args)), fn === 'sync:appendBodies');
      return out;
    };
    this.post = async (kind, fn, args) => {
      if (kind !== 'mutation') return send(kind, fn, args);
      // A command for another runner, like one from the phone: that runner has
      // to get the words as typed, or an agent is handed "[REDACTED]" where the
      // user gave it a password. finishCommand scrubs the stored copy when it's done.
      if (fn === 'relay:queueCommand') return send(kind, fn, args);
      // Still reading .env files after this long: text waits and the flush tries
      // again, rather than go up missing values that would have been masked.
      // A heartbeat has no thread's words in it, and says the runner's alive.
      if (fn !== 'sync:heartbeat' && !(await this.scrubber.known.settled())) throw new Error('still reading what to take out of text before sending it');
      // Tool output: scrubbed and cut in one go, a body at a time. A check that
      // fails holds that body back whole, and input and diffs stay JSON.
      if (fn === 'sync:appendBodies') {
        const { bodies, ...rest } = args as { bodies: RawBody[] };
        // A backend before 162 refuses a body with the job mark.
        const marks = (this.backendApiVersion ?? 0) >= JOB_MARK_API_VERSION;
        return send(kind, fn, { ...rest, bodies: bodies.map((b) => this.safeBody(b)).map(({ unknownJob, ...doc }) => (marks && unknownJob ? { ...doc, unknownJob } : doc)) });
      }
      // A call's answer is JSON text: scrub what it says, not the text, which a
      // match could leave unparseable. The backend does the same.
      if (fn === 'sync:finishCommand' && typeof args.result === 'string') {
        const { result, ...rest } = args;
        let safe: string | undefined;
        try {
          safe = JSON.stringify(scrubEveryString(JSON.parse(result as string), this.scrubber.safeText));
        } catch {
          safe = undefined;
        }
        return send(kind, fn, { ...this.scrubber.doc(rest), ...(safe !== undefined ? { result: safe } : {}) });
      }
      // A card whose line was whole when it was made can lose words to a
      // value found since (a .env read late): then it can't be allowed
      // from there any more (Codex review, 9 Nov 2026).
      if (fn === 'sync:upsertThreads' && Array.isArray(args.threads)) {
        args = {
          ...args,
          threads: (args.threads as ThreadDoc[]).map((t) => {
            const held = holdAllowIfScrubbed(t, this.scrubber.safeText, this.name);
            // And the card an answer from there is checked against, so an
            // allow sent anyway is refused (the respond command, below).
            const card = held.pendingApproval;
            if (held !== t && card) this.replaceCard(t.threadId, card);
            return held;
          }),
        };
      }
      const clean = this.scrubber.doc(args);
      // The last scrub can know a secret toMessageDoc's didn't (a .env read
      // since): a message's answers go only as that text still says them
      // (Codex's review, 18 Nov), and a note's card is read again from its
      // text as it is now, as a piece of a secret cut off in a fact or a
      // clipped detail is one the scrub can miss.
      if (fn === 'sync:appendMessages' && Array.isArray(clean.messages)) {
        clean.messages = (clean.messages as MessageDoc[]).map((m) => {
          if (m.noteCard) {
            // Its box words, and the kind `model`, only where they went (a
            // backend of API 165); an older one got `other`.
            const { full, ...card } = noteCard(m.text);
            if (m.noteCard.kind === 'other') card.kind = 'other';
            m = { ...m, noteCard: m.noteCard.full !== undefined && full !== undefined ? { ...card, full } : card };
          }
          if (!m.answers) return m;
          const { answers, ...rest } = m;
          const kept = answersInText(m.text, answers);
          return kept ? { ...rest, answers: kept } : rest;
        });
      }
      return send(kind, fn, clean);
    };
    this.upload = deps.upload ?? convexUploader();
    if (!this.off) this.subscriber = deps.subscriber ?? (url ? convexSubscriber(url) : undefined);
    if (!this.off && deps.home) {
      const subscriber = this.subscriber;
      this.index = new ThreadIndex({
        post: (kind, fn, args) => this.post(kind, fn, args),
        subscribe: subscriber ? (fn, args, onUpdate, onError) => subscriber.subscribe(fn, args, onUpdate, onError) : undefined,
        key: deps.key,
        runnerId: this.runnerId,
        home: deps.home,
        host: deps.runner,
        publish: deps.publish,
        clock: deps.clock,
        log: deps.log,
        takesStartedBy: () => (this.backendApiVersion ?? 0) >= INDEX_STARTED_BY_API_VERSION,
        takesStars: () => (this.backendApiVersion ?? 0) >= STARS_API_VERSION,
        takesAsked: () => (this.backendApiVersion ?? 0) >= INDEX_ASKED_API_VERSION,
        takesKeywords: () => (this.backendApiVersion ?? 0) >= KEYWORDS_API_VERSION,
        takesMode: () => (this.backendApiVersion ?? 0) >= INDEX_MODE_API_VERSION,
        takesWaitState: () => (this.backendApiVersion ?? 0) >= WAIT_STATE_API_VERSION,
        takesPool: () => (this.backendApiVersion ?? 0) >= INDEX_POOL_API_VERSION,
        takesTurnStart: () => (this.backendApiVersion ?? 0) >= TURN_START_API_VERSION,
        takesSince: () => (this.backendApiVersion ?? 0) >= INDEX_SINCE_API_VERSION,
        takesOrder: () => (this.backendApiVersion ?? 0) >= RUNNER_ORDER_API_VERSION,
        takesServices: () => this.virtualRunnersReady(),
        seed: () => {
          const file = deps.cachePath;
          const url = deps.config.url;
          // Not after forgetSent: the file says what this deployment doesn't have.
          if (!file || !url || !this.seeded) return undefined;
          const at = loadSyncCache(file, { url, runnerId: this.runnerId, now: deps.clock.now() })?.index;
          return at && deps.clock.now() - at.at < SYNC_CACHE_MAX_AGE_MS ? at : undefined;
        },
        onSent: () => this.noteSent(),
        ...(deps.elsewhere ? { elsewhere: deps.elsewhere } : {}),
        ...(deps.appConnected ? { appConnected: deps.appConnected } : {}),
      });
    }
  }

  start(opts: { hold?: boolean } = {}): void {
    if (this.off || !this.deps.config.full) this.forgetBodiesNote();
    if (this.off || this.running) return;
    this.running = true;
    this.holding = opts.hold === true;
    this.projectsSent = undefined;
    this.accountsSent = undefined;
    this.full = true;
    this.sharesDue = true;
    this.seedFromCache();
    this.unsub = this.deps.runner.onNotification((n) => this.onNotification(n));
    // A thread ever shared has its row written now, settling or not, and its
    // messages wait for it: what the mirror has of its link isn't known
    // until then (a crash between a write landing and the file saying so, a
    // stop while sync was off), and the file only holds a digest.
    this.linkSent.clear();
    this.heldForRow.clear();
    if (this.seeded) {
      const shared = this.deps.runner.listShared ? this.deps.runner.listShared() : this.deps.runner.list(ALL).filter((t) => Boolean(t.share));
      for (const t of shared) {
        this.linkSent.set(t.id, LINK_UNKNOWN);
        this.sent.delete(t.id);
        this.lastWrite.delete(t.id);
      }
      this.settling = true;
      this.settleTimer = this.deps.clock.setTimeout(() => this.settled(), SETTLE_MS);
      // Warm active threads' patches now so their links are ready before SETTLE_MS.
      this.deps.runner.list(['inbox', 'snoozed']);
      for (const t of shared) this.mark(t, true);
    } else {
      const all = this.deps.runner.list(ALL);
      for (const t of all) {
        if (!t.share) continue;
        this.linkSent.set(t.id, LINK_UNKNOWN);
        this.sent.delete(t.id);
        this.lastWrite.delete(t.id);
      }
      for (const t of all) this.mark(t);
    }
    this.lists = {
      projects: this.deps.runner.listProjects?.(),
      schedules: this.deps.schedules?.inBackend() ? undefined : this.deps.runner.listSchedules?.(),
      accounts: this.deps.runner.listAccounts?.(),
    };
    for (const name of ['projects', 'schedules', 'accounts'] as const) if (this.lists[name]) this.dirtyLists.add(name);
    this.scheduleFlush();
    this.heartbeat();
    void this.checkPresence();
    this.listenForCommands();
    this.deps.log.info('convex sync on', { url: this.deps.config.url, runnerId: this.runnerId, name: this.name, commands: Boolean(this.deps.commands) });
  }

  // A successful heartbeat must name this Fly machine. A take which hasn't
  // answered yet, an unfinished receipt, and a pending retry all count as work.
  cloudQuiet(): { generation: number; delay: number } | null {
    if (!this.running || !this.cloudIdleMs || this.commandsState !== 'on' || this.intake.size || this.applying.size) return null;
    return { generation: this.commandGeneration, delay: this.cloudIdleMs };
  }

  async prepareCloudSleep(): Promise<boolean> {
    await this.flushAll(15_000);
    const pending = await this.post('query', 'sync:pendingCommands', { key: this.deps.key, runnerId: this.runnerId });
    return Array.isArray(pending) && pending.length === 0;
  }

  // A draining runner stops without a word: the new release writes
  // everything again under the same runnerId. A runner stopping for good
  // says bye, so the phone shows it offline now.
  async stop(opts: { bye?: boolean } = {}): Promise<void> {
    if (!this.running) return;
    this.running = false;
    this.deps.use?.save();
    this.unsub?.();
    this.unsubCommands?.();
    this.unsubCommands = undefined;
    this.unsubStarredModels?.();
    this.unsubStarredModels = undefined;
    this.starredSeedTimer?.cancel();
    this.starredSeedTimer = undefined;
    this.starredModelsVal = undefined;
    this.starredModelsRev = 0;
    this.starredModelsHeard = false;
    this.starredSeedState = 'idle';
    this.unsubUserPrefs?.();
    this.unsubUserPrefs = undefined;
    this.unsubAccessRequests?.();
    this.unsubAccessRequests = undefined;
    if (this.accessRequestsVal.length) {
      this.accessRequestsVal = [];
      this.deps.publish?.({ method: 'artifacts.accessRequests', params: { requests: [] } });
    }
    this.userPrefsSeedTimer?.cancel();
    this.userPrefsSeedTimer = undefined;
    this.userPrefsVal = undefined;
    this.userPrefsHeard = false;
    this.userPrefsSeedState = 'idle';
    this.commandsState = 'off';
    this.index?.stop();
    this.flushTimer?.cancel();
    this.heartbeatTimer?.cancel();
    this.badgeTimer?.cancel();
    this.badgeTimer = undefined;
    this.arrivingTimer?.cancel();
    this.arrivingTimer = undefined;
    this.sharedUsageTimer?.cancel();
    this.sharedUsageTimer = undefined;
    this.presenceTimer?.cancel();
    this.settleTimer?.cancel();
    this.settling = false;
    this.rowRetryTimer?.cancel();
    this.rowRetryTimer = undefined;
    this.missingTimer?.cancel();
    this.missingTimer = undefined;
    this.heldTimer?.cancel();
    this.projectsTimer?.cancel();
    this.accountsTimer?.cancel();
    this.accountsTimer = undefined;
    this.cacheTimer?.cancel();
    this.saveCache();
    this.heldTimer = undefined;
    this.projectsTimer = undefined;
    this.cacheTimer = undefined;
    this.presenceTimer = undefined;
    this.flushTimer = undefined;
    this.heartbeatTimer = undefined;
    this.stats?.stop();
    await this.subscriber?.close();
    if (opts.bye) await this.post('mutation', 'sync:bye', { key: this.deps.key, runnerId: this.runnerId }).catch(() => {});
  }

  // Backends from before version.ts answer the heartbeat with null: version 0.
  private sawBackend(r: unknown): void {
    const v = typeof (r as { apiVersion?: unknown } | null)?.apiVersion === 'number' ? (r as { apiVersion: number }).apiVersion : 0;
    // This deployment has never heard of this runner, though the file says
    // it's all up: a wiped or restored deployment. Everything goes again.
    if ((r as { firstSeen?: unknown } | null)?.firstSeen === true && this.seeded) this.forgetSent();
    // Once a start has heard, as a version read from the cache hasn't been checked.
    if (v === this.backendApiVersion && this.backendHeard) return;
    this.backendHeard = true;
    this.backendApiVersion = v;
    if (v < BACKEND_API_VERSION) {
      this.deps.log.warn('the convex backend is older than this runner', { backend: v, expected: BACKEND_API_VERSION, url: this.deps.config.url });
    }
    if (v >= INDEX_STARTED_BY_API_VERSION) this.index?.refresh();
    if (v >= LOGIN_NOTES_API_VERSION && this.heldNotes.length) {
      // Not one whose thread has gone since, or whose place in it an edit
      // cut away: the owner's key would put a row back for it.
      const live = new Set(this.allIds());
      const kept = this.heldNotes.splice(0).filter((m) => live.has(m.threadId) && !(this.deps.runner.cuts?.(m.threadId) ?? []).some((c) => m.seq >= c.from && m.seq <= c.to));
      this.messages.push(...kept);
      if (kept.length && this.running) this.scheduleFlush();
    }
    // Only a runner key's were dropped; the owner's always stayed.
    if (v >= ARCHIVED_INDEX_API_VERSION && this.deps.key?.startsWith('tbr_')) this.index?.resendArchived();
    // Shared threads held back their share from an older backend (or
    // before the first heartbeat said which): they go again now.
    if (v >= SHARE_API_VERSION && this.running) {
      // A done thread may have next steps (lastEnd), which a row written
      // before the heartbeat left out too.
      const card = (t: ThreadSummary) => Boolean(t.asks?.length) || (t.needs === 'nothing' && t.status === 'idle' && !t.archivedAt);
      // Likewise needs, reviews and waiting for room, for the phone's sections.
      const sections = (t: ThreadSummary) => Boolean(t.needs || t.pendingReviews || t.waitingForRoom);
      for (const t of this.deps.runner.list(ALL)) if (t.share || (t.woke && v >= WOKE_API_VERSION) || (t.startedBy && v >= STARTED_BY_API_VERSION) || (t.starredAt && v >= STARS_API_VERSION) || (v >= LINKS_API_VERSION && !t.archivedAt && t.actions?.some((a) => a.kind === 'url')) || (v >= ASKS_API_VERSION && card(t)) || (v >= SECTIONS_API_VERSION && sections(t)) || (v >= ASKED_API_VERSION && t.asked && !t.archivedAt) || (v >= KEYWORDS_API_VERSION && t.keywords) || (v >= NETWORK_WAIT_API_VERSION && t.waitingForNetwork) || (v >= COUNCIL_BAR_API_VERSION && t.council && !t.archivedAt) || (v >= KEEP_WAITING_API_VERSION && (t.keepWaiting || personWait(t))) || (v >= WAKE_NOTE_API_VERSION && wakeNote(t)) || (v >= WAIT_STATE_API_VERSION && t.waitState && !t.archivedAt) || (v >= TURN_START_API_VERSION && t.turnStartedAt && !t.archivedAt) || (v >= MOBILE_PICKER_API_VERSION && !t.archivedAt && (t.poolId || t.modelInUse || t.effort || t.effortInUse))) this.mark(t);
      this.scheduleFlush();
    }
    // The pictures wait for the first heartbeat to say the backend takes them.
    if (v >= ICONS_API_VERSION && this.picturesDue) this.scheduleFlush();
    // Accounts went without their models before the heartbeat said this one takes them.
    if (v >= MODELS_API_VERSION && this.lists.accounts && this.running) {
      this.dirtyLists.add('accounts');
      this.scheduleFlush();
    }
    if (v >= STARRED_MODELS_API_VERSION && this.running) this.watchStarredModels();
    if (v >= USER_PREFS_API_VERSION && this.running) this.watchUserPrefs();
    // No answer is coming: the Mac stops waiting for a synced views list.
    if (v < USER_PREFS_API_VERSION && !this.userPrefsHeard) this.deps.publish?.({ method: 'userPrefs.updated', params: this.userPrefsEnvelope(null, false) });
    if (v >= ARTIFACT_ACCESS_REQUESTS_API_VERSION && this.running) this.watchArtifactAccessRequests();
  }

  status(): SyncStatus {
    if (this.off) return { state: 'off', reason: this.off };
    const s: SyncStatus = {
      state: this.lastError && this.retryAt !== undefined ? 'error' : 'ok',
      url: this.deps.config.url,
      ...(this.site() ? { site: this.site() } : {}),
      runnerId: this.runnerId,
      name: this.name,
      threads: this.written,
      messages: this.messagesWritten,
      pending: this.dirty.size + this.held.size + this.removed.size + this.messages.length + this.dirtyLists.size,
      commands: { state: this.commandsState, applied: this.applied, failed: this.failed, ...(this.commandError ? { lastError: this.commandError } : {}) },
    };
    if (this.lastSyncAt !== undefined) s.lastSyncAt = new Date(this.lastSyncAt).toISOString();
    if (this.lastError) s.lastError = this.lastError;
    if (this.retryAt !== undefined) s.retryAt = new Date(this.retryAt).toISOString();
    if (this.backendApiVersion !== undefined) s.backend = { apiVersion: this.backendApiVersion, expected: BACKEND_API_VERSION };
    if (this.ownerKeyRotating) s.ownerKeyRotating = true;
    if (this.pushOff) s.pushOff = true;
    if (this.pushFailing) s.pushFailing = this.pushFailing;
    if (this.keyRejected) {
      s.state = 'error';
      s.lastError = KEY_REJECTED;
      s.keyRejected = true;
    }
    const held = this.deps.schedules?.heldLocal?.().length ?? 0;
    if (held) s.schedulesHeld = held;
    if (this.deps.config.full) {
      s.full = { ...this.bodyStats, pending: this.bodies.length, ...((this.backendApiVersion ?? 0) < BODIES_API_VERSION && this.backendApiVersion !== undefined ? { backendTooOld: true } : {}) };
    }
    if (this.deps.use) {
      const use = this.deps.use.use(this.deps.config.full === true);
      // Free's limits are Convex cloud's; a self-hosted backend has none.
      if (this.deps.config.usageWarning === false || !isConvexCloud(this.deps.config.url)) delete use.warning;
      s.use = use;
    }
    s.scrub = { ...this.scrubber.status(), ...(this.backendApiVersion !== undefined ? { backendChecks: this.backendApiVersion >= SCRUB_API_VERSION } : {}) };
    return s;
  }

  // ---- Devices (docs/protocol/moves.md "Devices"): the phone tokens the Mac app
  // issues, lists and revokes through this runner. Each is one call to the
  // backend, outside the mirror's queue; nothing is kept here. The token
  // in issueToken's reply goes back to the caller and nowhere else: never
  // logged, never written.

  /** Why nothing can pair, or undefined while sync is on. */
  offReason(): string | undefined {
    return this.off;
  }

  private rewriteArtifactUrl(url: string | null): string | null {
    const site = this.site();
    if (!url || !site) return url;
    try {
      const parsed = new URL(url);
      return new URL(parsed.pathname + parsed.search + parsed.hash, site).href;
    } catch {
      return url;
    }
  }

  private artifactSlugFromUrl(url: string | null): string | null {
    if (!url) return null;
    try {
      const m = /^\/a\/([a-f0-9]{32})$/.exec(new URL(url).pathname);
      return m?.[1] ?? null;
    } catch {
      return null;
    }
  }

  private expectedArtifactMatches(expected: string | null | undefined, currentUrl: string | null): boolean {
    if (expected === undefined) return true;
    if (expected === null) return currentUrl === null;
    const want = this.artifactSlugFromUrl(expected);
    return want !== null && want === this.artifactSlugFromUrl(currentUrl);
  }

  async manageArtifact(source: string, change: Record<string, unknown>): Promise<unknown> {
    const key = this.deps.key;
    if (this.off || !key || !this.ownerKey() || (this.backendHeard && (this.backendApiVersion ?? 0) < ARTIFACTS_API_VERSION)) return { available: false };
    // Before the first heartbeat, ask the deployment directly. A preview
    // restored at launch can find its link without waiting for sync to wake.
    const result = (await this.backend('mutation', 'sync:manageArtifact', { key, source, change })) as {
      url: string | null;
      visibility?: 'private' | 'public' | null;
      digest?: string | null;
      changed: boolean;
      error?: string;
    };
    if (result.error) throw new Error(result.error);
    return {
      available: true,
      ...result,
      url: this.rewriteArtifactUrl(result.url),
      visibility: result.visibility ?? (result.url ? 'public' : null),
    };
  }

  // Every hosted page, for the Live pages list (API 137): undefined when
  // there is nothing to ask (sync off, not the owner's key, an older
  // backend), and the list is then the runner's own record alone.
  async artifactsList(): Promise<HostedPage[] | undefined> {
    const key = this.deps.key;
    if (this.off || !key || !this.ownerKey()) return undefined;
    if (!this.backendHeard || (this.backendApiVersion ?? 0) < ARTIFACT_LIST_API_VERSION) return undefined;
    const rows = (await this.backend('query', 'sync:artifactsList', { key })) as HostedPage[];
    return rows.map((row) => ({ ...row, url: this.rewriteArtifactUrl(row.url) ?? row.url }));
  }

  // The app names the page. Only the owner's backend supplies a download address.
  async fetchArtifactPreview(url: string): Promise<{ html: string }> {
    const key = this.deps.key;
    const slug = this.artifactSlugFromUrl(url);
    if (!slug) throw new Error('Choose a live page link.');
    if (this.off || !key || !this.ownerKey()) throw new Error('Connect Threadbear to its backend to open this page.');
    if (this.backendHeard && (this.backendApiVersion ?? 0) < ARTIFACT_PREVIEW_API_VERSION) {
      throw new Error('Update the Threadbear backend to open this page here.');
    }
    const page = await this.backend('query', 'sync:artifactPreview', { key, slug }) as { html: string } | { download: string } | null;
    if (!page) throw new Error('This page is no longer on the web.');
    if ('html' in page) return page;
    const bytes = await (this.deps.download ?? convexDownloader())(page.download);
    if (bytes.byteLength > 10 * 1024 * 1024) throw new Error('Live pages can be up to 10 MB.');
    return { html: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
  }

  // A hosted page's own tables, for its owner's Data view in the app
  // (API 123): the page is found by its file, as manageArtifact finds it.
  async artifactData(source: string, req: Record<string, unknown>, expected?: string): Promise<unknown> {
    const key = this.deps.key;
    if (this.off || !key || !this.ownerKey()) throw new Error('Connect Threadbear to its backend to see a page\'s data.');
    if (this.backendHeard && (this.backendApiVersion ?? 0) < ARTIFACT_DATA_API_VERSION) {
      throw new Error('Update the Threadbear backend to see a page\'s data.');
    }
    const status = (await this.backend('mutation', 'sync:manageArtifact', { key, source, change: { action: 'status' } })) as { url: string | null; hasTables?: boolean };
    const slug = status.url ? /\/a\/([a-f0-9]{32})$/.exec(new URL(status.url).pathname)?.[1] : undefined;
    if (!slug || !status.hasTables) throw new Error('This page has no saved data.');
    // The app names the web copy its rows came from: one put up in its place
    // since (removed and published again) is another page's data.
    const expectedSlug = expected ? /\/a\/([a-f0-9]{32})$/.exec(new URL(expected).pathname)?.[1] : undefined;
    // Listing the tables is how the app learns the current copy, so it
    // answers for whatever copy is there now, and says which.
    if (req.op !== 'tables' && expected !== undefined && expectedSlug !== slug) throw new Error('The web copy changed. Refresh to see its data.');
    const res = (await this.backend('mutation', 'sync:artifactData', { key, slug, req })) as { ok: boolean; result?: Record<string, unknown>; error?: string };
    if (!res.ok) throw new Error(res.error ?? 'Could not read this page\'s data.');
    return req.op === 'tables' ? { ...res.result, url: this.rewriteArtifactUrl(status.url) } : res.result;
  }

  // The web copy an open Data view follows, while the backend can be
  // watched (API 125) and the page has tables; otherwise none, and the app
  // keeps its Refresh.
  async artifactWatchSlug(source: string): Promise<string | undefined> {
    const key = this.deps.key;
    if (this.off || !this.running || !key || !this.ownerKey() || !this.subscriber) return undefined;
    if ((this.backendApiVersion ?? 0) < ARTIFACT_WATCH_API_VERSION) return undefined;
    const status = (await this.backend('mutation', 'sync:manageArtifact', { key, source, change: { action: 'status' } })) as { url: string | null; hasTables?: boolean };
    if (!status.url || !status.hasTables) return undefined;
    return /\/a\/([a-f0-9]{32})$/.exec(new URL(status.url).pathname)?.[1];
  }

  subscribeArtifactData(slug: string, onUpdate: (value: unknown) => void, onError: (error: Error) => void): (() => void) | undefined {
    const key = this.deps.key;
    if (this.off || !this.running || !this.subscriber || !key) return undefined;
    return this.subscriber.subscribe('sync:artifactDataWatch', { key, slug }, onUpdate, onError);
  }

  async syncArtifact(
    source: string,
    opts: { title: string; bytes: Buffer; digest: string; visibility?: 'private' | 'public'; expected?: string | null },
  ): Promise<unknown> {
    const key = this.deps.key;
    if (this.off || !key || !this.ownerKey() || (this.backendHeard && (this.backendApiVersion ?? 0) < ARTIFACTS_API_VERSION)) {
      return { available: false };
    }
    // Check current state first: proves whether the backend speaks API 110
    // (returns `visibility`) before uploading any bytes, skips re-uploading
    // unchanged digests, and anchors `expected` so a delayed sync never
    // recreates a web copy that was removed meanwhile.
    const current = (await this.backend('mutation', 'sync:manageArtifact', {
      key,
      source,
      change: { action: 'status' },
    })) as {
      url: string | null;
      visibility?: 'private' | 'public' | null;
      digest?: string | null;
      hasTables?: boolean;
      tables?: ArtifactTableSpec[];
      changed: boolean;
      error?: string;
    };
    if (current.error) throw new Error(current.error);

    // A backend that knows tables (API 121, so its status says hasTables)
    // gets the page's declaration with every upload, empty included, so
    // taking the block out of the file drops its tables.
    let tables: ArtifactTableSpec[] | undefined;
    let tablesAmbiguous = false;
    if ('hasTables' in current) {
      const html = opts.bytes.toString('utf8');
      const parsed = parseArtifactTables(html);
      if (!parsed.ok) throw new Error(parsed.error);
      const kept = new Set(parsed.tables.map((t) => t.name));
      const drops = current.tables ? current.tables.some((t) => !kept.has(t.name)) : Boolean(current.hasTables) && kept.size === 0;
      tablesAmbiguous = !mayDropTables(html);
      if (drops && tablesAmbiguous) throw new Error(UNREAD_DECLARATION);
      tables = parsed.tables;
    }
    // Same bytes, but the backend's tables don't match the file's (a file
    // published before API 121, or by an older runner): upload again. Both
    // sides are normalized (sorted tables and fields) by validateTableSpecs.
    const tablesMissing = tables !== undefined && JSON.stringify(tables) !== JSON.stringify(current.tables ?? []);

    const supportsStorage = 'visibility' in current;
    if (!supportsStorage) {
      // Never auto-upload as public on an older API 109 backend that lacks
      // private visibility. Only explicit public publish <= 64 KiB falls back.
      if (opts.visibility !== 'public') return { available: false };
      if (opts.bytes.length > 64 * 1024) {
        throw new Error('Update the Threadbear backend to publish HTML files over 64 KiB.');
      }
      const html = opts.bytes.toString('utf8');
      const result = (await this.backend('mutation', 'sync:manageArtifact', {
        key,
        source,
        change: { action: 'publish', expected: opts.expected ?? null, title: opts.title, html },
      })) as { url: string | null; changed: boolean };
      return {
        available: true,
        url: this.rewriteArtifactUrl(result.url),
        visibility: result.url ? 'public' : null,
        digest: opts.digest,
        changed: result.changed,
      };
    }

    if (!this.expectedArtifactMatches(opts.expected, current.url)) {
      return {
        available: true,
        url: this.rewriteArtifactUrl(current.url),
        visibility: current.visibility ?? null,
        digest: current.digest ?? null,
        hasTables: Boolean(current.hasTables),
        changed: false,
      };
    }

    const expected = opts.expected !== undefined ? opts.expected : current.url;

    if (current.url && current.digest === opts.digest && !tablesMissing) {
      if (opts.visibility && (current.visibility ?? 'public') !== opts.visibility) {
        const updated = (await this.backend('mutation', 'sync:manageArtifact', {
          key,
          source,
          change: { action: 'setVisibility', visibility: opts.visibility, expected },
        })) as { url: string | null; visibility?: 'private' | 'public' | null; digest?: string | null; changed: boolean; error?: string };
        if (updated.error) throw new Error(updated.error);
        return {
          available: true,
          url: this.rewriteArtifactUrl(updated.url),
          visibility: updated.visibility ?? null,
          digest: updated.digest ?? opts.digest,
          hasTables: Boolean(current.hasTables),
          changed: updated.changed,
        };
      }
      return {
        available: true,
        url: this.rewriteArtifactUrl(current.url),
        visibility: current.visibility ?? 'public',
        digest: current.digest ?? opts.digest,
        hasTables: Boolean(current.hasTables),
        changed: false,
      };
    }

    const uploadUrl = (await this.backend('mutation', 'sync:iconUploadUrl', { key })) as string;
    const storageId = await this.upload(uploadUrl, opts.bytes, 'application/octet-stream');
    const result = (await this.backend('mutation', 'sync:manageArtifact', {
      key,
      source,
      change: {
        action: 'sync',
        title: opts.title,
        storageId,
        digest: opts.digest,
        expected,
        ...(opts.visibility ? { visibility: opts.visibility } : {}),
        ...(tables !== undefined ? { tables } : {}),
        // The backend checks again against what's stored as it saves: another
        // sync may have added tables since the status above.
        ...(tablesAmbiguous ? { tablesAmbiguous } : {}),
      },
    })) as { url: string | null; visibility?: 'private' | 'public' | null; digest?: string | null; hasTables?: boolean; changed: boolean; error?: string };
    if (result.error) throw new Error(result.error);
    return {
      hasTables: Boolean(result.hasTables),
      available: true,
      url: this.rewriteArtifactUrl(result.url),
      visibility: result.visibility ?? (result.url ? 'private' : null),
      digest: result.digest ?? opts.digest,
      changed: result.changed,
    };
  }

  /**
   * This runner's id and the public key a phone seals secrets to, for the
   * pairing link (devices.ts): the phone trusts only runner keys that came
   * from a Mac this way, never ones the mirror names (docs/protocol/threads.md,
   * "Trusting the key"). Empty without a key.
   */
  pairingKeys(): { runnerId: string; key: string }[] {
    const box = this.deps.secretBox;
    if (!box) return [];
    try {
      return [{ runnerId: this.runnerId, key: box.publicKey() }];
    } catch (err) {
      this.deps.log.warn('no key for secrets from the phone', { error: String(err) });
      return [];
    }
  }

  /** The deployment's URL (`sync.url`), while sync is on. */
  url(): string | undefined {
    return this.off ? undefined : this.deps.config.url;
  }

  /** The website's address, while sync is on (src/convex-admin.ts, siteOf). */
  site(): string | undefined {
    return this.off || this.deps.config.siteRefused ? undefined : siteOf(this.deps.config.url, this.deps.config.site);
  }

  async issueToken(args: { kind: DeviceKind; name: string; days?: number }): Promise<{ id: string; token: string; expiresAt: string }> {
    this.mustBeOn();
    const r = (await this.backend('mutation', 'sync:issueToken', { key: this.deps.key, ...args })) as { id?: unknown; token?: unknown; expiresAt?: unknown } | null;
    if (!r || typeof r.id !== 'string' || typeof r.token !== 'string' || typeof r.expiresAt !== 'string') throw new Error('The backend gave no token back.');
    return { id: r.id, token: r.token, expiresAt: r.expiresAt };
  }

  /**
   * A one-use pairing code for the phone's QR code (API 80, convex/tokens.ts):
   * the phone trades it for its token. A backend without it fails here,
   * said as "older than this runner", and no token is ever put in a QR code
   * instead (Daybreak 127).
   */
  async issuePairingCode(args: { name: string; days?: number; kind?: DeviceKind }): Promise<{ id: string; code: string; expiresAt: string }> {
    this.mustBeOn();
    const r = (await this.backend('mutation', 'sync:issuePairingCode', { key: this.deps.key, ...args })) as { id?: unknown; code?: unknown; expiresAt?: unknown } | null;
    if (!r || typeof r.id !== 'string' || typeof r.code !== 'string' || typeof r.expiresAt !== 'string') throw new Error('The backend gave no pairing code back.');
    return { id: r.id, code: r.code, expiresAt: r.expiresAt };
  }

  /** runners.setOrder: Mike's runner order, the one the phone sets too (API 58). */
  async setRunnerOrder(runnerIds: string[]): Promise<void> {
    this.mustBeOn();
    if ((this.backendApiVersion ?? 0) < RUNNER_ORDER_API_VERSION) throw new Error('The backend is too old for a runner order: it needs deploying.');
    await this.backend('mutation', 'sync:setRunnerOrder', { key: this.deps.key, runnerIds });
  }

  /** starredModels.get: the latest synced model-picker favourites (API 116). */
  starredModelsState(): { models: string[] | null; rev?: number; synced: boolean } {
    return {
      models: this.starredModelsHeard ? (this.starredModelsVal ?? null) : null,
      ...(this.starredModelsRev > 0 ? { rev: this.starredModelsRev } : {}),
      synced: this.starredModelsHeard,
    };
  }

  private parseStarredPayload(value: unknown): { models: string[]; rev: number } | null {
    if (value === null || value === undefined) return null;
    if (Array.isArray(value)) {
      return { models: value.filter((x): x is string => typeof x === 'string'), rev: 1 };
    }
    if (typeof value === 'object') {
      const obj = value as { models?: unknown; rev?: unknown };
      if (Array.isArray(obj.models)) {
        const rev = typeof obj.rev === 'number' && Number.isFinite(obj.rev) && obj.rev > 0 ? obj.rev : 1;
        return { models: obj.models.filter((x): x is string => typeof x === 'string'), rev };
      }
    }
    return null;
  }

  private acceptStarredModels(models: string[], rev: number): boolean {
    if (rev < this.starredModelsRev) return false;
    const changed = !this.starredModelsHeard || rev > this.starredModelsRev || JSON.stringify(this.starredModelsVal) !== JSON.stringify(models);
    this.starredModelsVal = models;
    this.starredModelsRev = rev;
    this.starredModelsHeard = true;
    this.starredSeedState = 'done';
    this.starredSeedTimer?.cancel();
    this.starredSeedTimer = undefined;
    if (changed) this.deps.publish?.({ method: 'starredModels.updated', params: { models, rev, synced: true } });
    return true;
  }

  /** starredModels.set: saves model-picker favourites to Convex when sync is on and owned (API 116). */
  async setStarredModels(models: string[], opts: { onlyIfUnset?: boolean } = {}): Promise<{ models: string[]; rev?: number; synced: boolean }> {
    const deduped = [...new Set(models)];
    if (this.off || !this.ownerKey() || (this.backendApiVersion ?? 0) < STARRED_MODELS_API_VERSION) {
      return { models: deduped, synced: false };
    }
    const r = await this.backend('mutation', 'sync:setStarredModels', {
      key: this.deps.key,
      models: deduped,
      ...(opts.onlyIfUnset ? { onlyIfUnset: true } : {}),
    });
    const parsed = this.parseStarredPayload(r) ?? { models: deduped, rev: Math.max(1, this.starredModelsRev) };
    // Never let a delayed save reply overwrite a newer live subscription snapshot.
    if (parsed.rev < this.starredModelsRev && Array.isArray(this.starredModelsVal)) {
      return { models: this.starredModelsVal, rev: this.starredModelsRev, synced: true };
    }
    this.acceptStarredModels(parsed.models, parsed.rev);
    return { models: parsed.models, rev: parsed.rev, synced: true };
  }

  // One-time seed for existing Mac favourites in gpui-prefs.json when the
  // backend has no starredModels row yet (so phones see them without waiting
  // for the Mac desktop app to reopen). Retries on transient errors until it commits.
  private readLocalStarredModels(): string[] {
    if (!this.deps.home) return [];
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(this.deps.home, 'gpui-prefs.json'), 'utf8')) as { starredModels?: unknown };
      if (!Array.isArray(raw?.starredModels)) return [];
      return [...new Set(raw.starredModels.filter(validStarredModelKey))].slice(0, MAX_STARRED_MODELS);
    } catch {
      return [];
    }
  }

  private trySeedStarredModels(): void {
    if (!this.running || !this.ownerKey() || this.starredSeedState !== 'idle' || this.starredModelsVal !== null) return;
    const local = this.readLocalStarredModels();
    if (!local.length) return;
    this.starredSeedState = 'seeding';
    this.starredSeedTimer?.cancel();
    this.starredSeedTimer = undefined;
    void this.setStarredModels(local, { onlyIfUnset: true }).then(
      () => {
        if (this.starredSeedState === 'seeding') this.starredSeedState = 'done';
      },
      (error) => {
        this.deps.log.warn('seeding starred models failed', { error: String(error) });
        if (!this.running || this.starredModelsVal !== null) return;
        this.starredSeedState = 'idle';
        this.starredSeedTimer = this.deps.clock.setTimeout(() => {
          this.starredSeedTimer = undefined;
          this.trySeedStarredModels();
        }, 15_000);
      },
    );
  }

  private watchStarredModels(): void {
    if (this.unsubStarredModels || !this.running || !this.subscriber || this.deps.box) return;
    if ((this.backendApiVersion ?? 0) < STARRED_MODELS_API_VERSION) return;
    this.unsubStarredModels = this.subscriber.subscribe(
      'sync:starredModels',
      { key: this.deps.key },
      (value) => {
        const parsed = this.parseStarredPayload(value);
        if (parsed) {
          this.acceptStarredModels(parsed.models, parsed.rev);
          return;
        }
        // Ignore a null snapshot if we already accepted a committed revision.
        if (this.starredModelsRev > 0) return;
        const wasHeard = this.starredModelsHeard;
        const prev = this.starredModelsVal;
        this.starredModelsVal = null;
        this.starredModelsHeard = true;
        this.trySeedStarredModels();
        if (!wasHeard || prev !== null) {
          this.deps.publish?.({ method: 'starredModels.updated', params: { models: null, synced: true } });
        }
      },
      (error) => {
        this.deps.log.warn('the starred models subscription failed', { error: String(error) });
      },
    );
  }

  /** userPrefs.get: the latest synced cross-device preferences (API 118). */
  userPrefsState(): UserPrefsEnvelope {
    return this.userPrefsEnvelope(this.userPrefsHeard ? (this.userPrefsVal ?? null) : null, this.userPrefsHeard);
  }

  // What userPrefs.get, userPrefs.set and userPrefs.updated answer with:
  // the fields this runner carries to its backend, and whether that's still
  // to be heard (docs/protocol/connection.md), so the Mac knows to wait for a
  // synced saved views list before it makes the starters.
  private userPrefsEnvelope<P extends UserPrefsSnapshot | null>(prefs: P, synced: boolean): UserPrefsEnvelope<P> {
    const can = !this.off && !this.deps.box && Boolean(this.subscriber);
    const v = this.backendApiVersion ?? 0;
    const tooOld = this.backendHeard && v < USER_PREFS_API_VERSION;
    const fields: string[] = can && this.backendHeard && !tooOld ? USER_PREF_FIELDS.filter((f) => f !== 'taskViews' || v >= TASK_VIEWS_API_VERSION) : [];
    return { prefs, synced, fields, pending: can && !tooOld && !this.userPrefsHeard };
  }

  private parseUserPrefsPayload(value: unknown): UserPrefsSnapshot | null {
    if (value === null || value === undefined || typeof value !== 'object' || Array.isArray(value)) return null;
    const obj = value as Record<string, unknown>;
    const revs: Record<string, number> = {};
    if (obj.revs && typeof obj.revs === 'object' && !Array.isArray(obj.revs)) {
      for (const [k, v] of Object.entries(obj.revs as Record<string, unknown>)) {
        if (typeof v === 'number' && Number.isFinite(v) && v > 0) revs[k] = v;
      }
    }
    const out: UserPrefsSnapshot = { revs };
    if (Array.isArray(obj.recentSlash)) {
      out.recentSlash = obj.recentSlash.filter((x): x is string => typeof x === 'string');
      if (!(out.revs.recentSlash! > 0)) out.revs.recentSlash = 1;
    }
    if (obj.lastPicker && typeof obj.lastPicker === 'object' && !Array.isArray(obj.lastPicker)) {
      const lp = obj.lastPicker as Record<string, unknown>;
      const parsed: LastPickerPrefs = {};
      if (typeof lp.poolId === 'string' && lp.poolId) parsed.poolId = lp.poolId;
      for (const mapKey of ['poolProviders', 'models', 'efforts'] as const) {
        const m = lp[mapKey];
        if (m && typeof m === 'object' && !Array.isArray(m)) {
          const clean: Record<string, string> = {};
          for (const [k, v] of Object.entries(m as Record<string, unknown>)) {
            if (typeof v === 'string' && k && v) clean[k] = v;
          }
          parsed[mapKey] = clean;
        }
      }
      out.lastPicker = parsed;
      if (!(out.revs.lastPicker! > 0)) out.revs.lastPicker = 1;
    }
    if (typeof obj.accent === 'string' && USER_PREF_ACCENT_SET.has(obj.accent)) {
      out.accent = obj.accent;
      if (!(out.revs.accent! > 0)) out.revs.accent = 1;
    }
    if (Array.isArray(obj.dictationWords)) {
      out.dictationWords = obj.dictationWords.filter((x): x is string => typeof x === 'string');
      if (!(out.revs.dictationWords! > 0)) out.revs.dictationWords = 1;
    }
    // Each view as it came: what's in one is the Mac's to read.
    if (Array.isArray(obj.taskViews)) {
      out.taskViews = obj.taskViews.filter((x): x is TaskViewPref => Boolean(x) && typeof x === 'object' && !Array.isArray(x));
      if (!(out.revs.taskViews! > 0)) out.revs.taskViews = 1;
    }
    return out;
  }

  private mergeUserPrefs(incoming: UserPrefsSnapshot): UserPrefsSnapshot {
    const cur = this.userPrefsVal ?? { revs: {} as Record<string, number> };
    const next: UserPrefsSnapshot = { ...cur, revs: { ...cur.revs } };
    let changed = !this.userPrefsHeard || this.userPrefsVal === null || this.userPrefsVal === undefined;
    for (const field of USER_PREF_FIELDS) {
      const incRev = incoming.revs[field] ?? 0;
      const curRev = next.revs[field] ?? 0;
      if (incoming[field] !== undefined && incRev >= curRev) {
        if (incRev > curRev || JSON.stringify(next[field]) !== JSON.stringify(incoming[field])) {
          (next as Record<string, unknown>)[field] = incoming[field];
          next.revs[field] = incRev;
          changed = true;
        }
      }
    }
    const viewsMoved = !this.userPrefsHeard || JSON.stringify(cur.taskViews) !== JSON.stringify(next.taskViews);
    this.userPrefsVal = next;
    this.userPrefsHeard = true;
    if (changed) this.deps.publish?.({ method: 'userPrefs.updated', params: this.userPrefsEnvelope(next, true) });
    // The badges count the saved views: a new list can move them.
    if (viewsMoved) this.taskBadgeChanged();
    return next;
  }

  /** userPrefs.set: patches cross-device preferences in Convex when sync is on and owned (API 118). */
  async setUserPrefs(patch: UserPrefsPatch, opts: { onlyIfUnset?: boolean } = {}): Promise<UserPrefsEnvelope<UserPrefsSnapshot>> {
    const cleaned = validateUserPrefsPatch(patch);
    // An older backend refuses the whole patch with taskViews in: the rest goes.
    const sent = (this.backendApiVersion ?? 0) < TASK_VIEWS_API_VERSION ? withoutTaskViews(cleaned) : cleaned;
    if (this.off || !this.ownerKey() || (this.backendApiVersion ?? 0) < USER_PREFS_API_VERSION || !Object.keys(sent).length) {
      return this.userPrefsEnvelope({ ...cleaned, revs: {} }, false);
    }
    const r = await this.backend('mutation', 'sync:setUserPrefs', {
      key: this.deps.key,
      patch: sent,
      ...(opts.onlyIfUnset ? { onlyIfUnset: true } : {}),
    });
    const parsed = this.parseUserPrefsPayload(r);
    if (!parsed) {
      return this.userPrefsEnvelope(this.userPrefsVal ?? { ...sent, revs: {} }, true);
    }
    const merged = this.mergeUserPrefs(parsed);
    return this.userPrefsEnvelope(merged, true);
  }

  private readLocalUserPrefsSeed(current: UserPrefsSnapshot | null): UserPrefsPatch {
    if (!this.deps.home) return {};
    const revs = current?.revs ?? {};
    const seed: UserPrefsPatch = {};
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(this.deps.home, 'gpui-prefs.json'), 'utf8')) as Record<string, unknown>;
      if (!(revs.recentSlash! > 0) && Array.isArray(raw.recentSlash)) {
        const list = [...new Set(raw.recentSlash.filter((x): x is string => validPrefStr(x, 100)))].slice(0, 30);
        if (list.length) seed.recentSlash = list;
      }
      if (!(revs.lastPicker! > 0)) {
        const lp: LastPickerPrefs = {};
        if (validPrefStr(raw.lastPool, 100) && !this.deps.runner.listPools?.().pools.find((p) => p.id === raw.lastPool)?.folders?.length) {
          lp.poolId = raw.lastPool;
        }
        const cleanMap = (v: unknown, maxK: number, maxV: number) => {
          if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
          const out: Record<string, string> = {};
          for (const [k, val] of Object.entries(v as Record<string, unknown>).slice(0, 50)) {
            if (validPrefStr(k, maxK) && validPrefStr(val, maxV)) out[k] = val;
          }
          return Object.keys(out).length ? out : undefined;
        };
        const pp = cleanMap(raw.lastPoolProviders, 100, 50);
        if (pp) lp.poolProviders = pp;
        const ms = cleanMap(raw.lastModels, 50, 200);
        if (ms) lp.models = ms;
        const es = cleanMap(raw.lastEfforts, 50, 30);
        if (es) lp.efforts = es;
        if (lp.poolId || lp.poolProviders || lp.models || lp.efforts) seed.lastPicker = lp;
      }
    } catch {
      // gpui-prefs.json may not exist yet.
    }
    const wantsViews = !(revs.taskViews! > 0) && (this.backendApiVersion ?? 0) >= TASK_VIEWS_API_VERSION;
    if (!(revs.accent! > 0) || wantsViews) {
      try {
        const settings = JSON.parse(fs.readFileSync(path.join(this.deps.home, 'desktop-settings.json'), 'utf8')) as { accent?: unknown; taskViews?: unknown; taskViewStarters?: unknown };
        if (!(revs.accent! > 0) && typeof settings.accent === 'string' && USER_PREF_ACCENT_SET.has(settings.accent)) {
          seed.accent = settings.accent;
        }
        // The Mac's saved views as it left them, once it has made the
        // starters (taskViewStarters): a list from before that is the app's
        // to send, starters and all, or they'd never come. A list over the
        // limits stays on the Mac.
        if (wantsViews && settings.taskViewStarters === true && Array.isArray(settings.taskViews)) {
          const problem = findTaskViewsProblem(settings.taskViews);
          if (problem) this.deps.log.warn('the saved task views stay on this Mac', { problem });
          else seed.taskViews = settings.taskViews as TaskViewPref[];
        }
      } catch {
        // desktop-settings.json may not exist yet.
      }
    }
    return seed;
  }

  private trySeedUserPrefs(): void {
    if (!this.running || !this.ownerKey() || this.userPrefsSeedState !== 'idle') return;
    const seed = this.readLocalUserPrefsSeed(this.userPrefsVal ?? null);
    if (!Object.keys(seed).length) return;
    this.userPrefsSeedState = 'seeding';
    this.userPrefsSeedTimer?.cancel();
    this.userPrefsSeedTimer = undefined;
    void this.setUserPrefs(seed, { onlyIfUnset: true }).then(
      () => {
        if (this.userPrefsSeedState === 'seeding') this.userPrefsSeedState = 'done';
      },
      (error) => {
        this.deps.log.warn('seeding user prefs failed', { error: String(error) });
        if (!this.running) return;
        this.userPrefsSeedState = 'idle';
        this.userPrefsSeedTimer = this.deps.clock.setTimeout(() => {
          this.userPrefsSeedTimer = undefined;
          this.trySeedUserPrefs();
        }, 15_000);
      },
    );
  }

  private watchUserPrefs(): void {
    if (this.unsubUserPrefs || !this.running || !this.subscriber || this.deps.box) return;
    if ((this.backendApiVersion ?? 0) < USER_PREFS_API_VERSION) return;
    this.unsubUserPrefs = this.subscriber.subscribe(
      'sync:userPrefs',
      { key: this.deps.key },
      (value) => {
        const parsed = this.parseUserPrefsPayload(value);
        if (parsed) {
          this.mergeUserPrefs(parsed);
          this.trySeedUserPrefs();
          return;
        }
        // Ignore null if we already merged committed revisions.
        if (this.userPrefsVal && Object.keys(this.userPrefsVal.revs).length > 0) return;
        const wasHeard = this.userPrefsHeard;
        const prev = this.userPrefsVal;
        this.userPrefsVal = null;
        this.userPrefsHeard = true;
        this.trySeedUserPrefs();
        if (!wasHeard || prev !== null) {
          this.deps.publish?.({ method: 'userPrefs.updated', params: this.userPrefsEnvelope(null, true) });
        }
      },
      (error) => {
        this.deps.log.warn('the user prefs subscription failed', { error: String(error) });
      },
    );
  }

  private parseAccessRequests(value: unknown): ArtifactAccessRequest[] {
    if (!Array.isArray(value)) return [];
    const out: ArtifactAccessRequest[] = [];
    for (const item of value) {
      if (!item || typeof item !== 'object') continue;
      const r = item as Record<string, unknown>;
      if (typeof r.id !== 'string' || typeof r.slug !== 'string' || typeof r.title !== 'string' || typeof r.requestedAt !== 'number') continue;
      out.push({
        id: r.id,
        slug: r.slug,
        title: r.title,
        ...(typeof r.pushId === 'string' && r.pushId ? { pushId: r.pushId } : {}),
        ...(typeof r.count === 'number' && Number.isInteger(r.count) && r.count > 0 ? { count: r.count } : {}),
        ...(typeof r.requesterName === 'string' && r.requesterName ? { requesterName: r.requesterName } : {}),
        requestedAt: r.requestedAt,
        ...(typeof r.artifactUpdatedAt === 'number' ? { artifactUpdatedAt: r.artifactUpdatedAt } : {}),
      });
    }
    return out;
  }

  private watchArtifactAccessRequests(): void {
    if (this.unsubAccessRequests || !this.running || !this.subscriber || !this.ownerKey() || this.deps.box) return;
    if ((this.backendApiVersion ?? 0) < ARTIFACT_ACCESS_REQUESTS_API_VERSION) return;
    this.unsubAccessRequests = this.subscriber.subscribe(
      'sync:artifactAccessRequests',
      { key: this.deps.key },
      (value) => {
        const prevSlugs = new Set(this.accessRequestsVal.map((r) => r.slug));
        const next = this.parseAccessRequests(value);
        const nextSlugs = new Set(next.map((r) => r.slug));
        this.accessRequestsVal = next;
        this.deps.publish?.({ method: 'artifacts.accessRequests', params: { requests: next } });
        // If a pending page vanished (e.g. approved from iPhone or web), check
        // whether it is now public so open Mac previews update their badge.
        for (const slug of prevSlugs) {
          if (nextSlugs.has(slug)) continue;
          void this.backend('query', 'sync:artifactVisibilityOf', { key: this.deps.key, slug })
            .then((vis) => {
              if (vis === 'public') {
                this.deps.publish?.({ method: 'artifacts.visibilityChanged', params: { slug, visibility: 'public' } });
              }
            })
            .catch(() => {});
        }
      },
      (error) => {
        this.deps.log.warn('the artifact access requests subscription failed', { error: String(error) });
      },
    );
  }

  artifactAccessRequests(): ArtifactAccessRequest[] {
    return this.accessRequestsVal;
  }

  async resolveArtifactAccessRequest(
    id: string,
    action: 'makePublic' | 'ignore',
    expectedUpdatedAt?: number,
  ): Promise<{ ok: boolean; slug?: string; visibility?: 'private' | 'public'; changed: boolean; error?: string }> {
    this.mustBeOn();
    if (!this.ownerKey()) throw new Error('Only the owner Mac can answer page access requests.');
    if ((this.backendApiVersion ?? 0) < ARTIFACT_ACCESS_REQUESTS_API_VERSION) {
      throw new Error('Update the Threadbear backend before answering page access requests.');
    }
    const res = (await this.backend('mutation', 'sync:resolveArtifactAccessRequest', {
      key: this.deps.key,
      id,
      action,
      ...(expectedUpdatedAt !== undefined ? { expectedUpdatedAt } : {}),
    })) as { ok?: boolean; slug?: string; visibility?: 'private' | 'public'; changed?: boolean; error?: string };
    const out = {
      ok: Boolean(res?.ok),
      ...(typeof res?.slug === 'string' ? { slug: res.slug } : {}),
      ...(res?.visibility === 'public' || res?.visibility === 'private' ? { visibility: res.visibility } : {}),
      changed: Boolean(res?.changed),
      ...(typeof res?.error === 'string' ? { error: res.error } : {}),
    };
    if (out.ok) {
      // Only remove by slug once the page is actually public; on ignore, remove
      // only this id so a newer request arriving concurrently is never hidden.
      this.accessRequestsVal =
        out.slug && out.visibility === 'public'
          ? this.accessRequestsVal.filter((r) => r.slug !== out.slug)
          : this.accessRequestsVal.filter((r) => r.id !== id);
      this.deps.publish?.({ method: 'artifacts.accessRequests', params: { requests: this.accessRequestsVal } });
      if (out.slug && out.visibility === 'public') {
        this.deps.publish?.({ method: 'artifacts.visibilityChanged', params: { slug: out.slug, visibility: 'public' } });
      }
    }
    return out;
  }

  async listTokens(): Promise<Device[]> {
    this.mustBeOn();
    const r = await this.backend('query', 'sync:listTokens', { key: this.deps.key });
    return Array.isArray(r) ? (r as Device[]) : [];
  }

  /** False when the backend has no token with that id. */
  async revokeToken(id: string): Promise<boolean> {
    this.mustBeOn();
    return (await this.backend('mutation', 'sync:revokeToken', { key: this.deps.key, id })) === true;
  }

  // Asking another runner (docs/protocol/runners.md, "Asking another runner";
  // elsewhere.ts). The owner key reads any request and answers it; a runner
  // key files and reads back its own.
  // A second runner, on a runner key of its own (tbr_): not the main Mac.
  secondRunner(): boolean {
    return Boolean(this.deps.key?.startsWith('tbr_'));
  }

  /**
   * The archive's text in Convex (convex/archive.ts; archive-upload.ts), when
   * sync is running and the backend takes it: 'tooOld' when it's heard and
   * doesn't. Never a box's (a box's key may not call it either).
   */
  archiveText(): ArchiveTextBackend | 'tooOld' | undefined {
    const key = this.deps.key;
    if (this.off || !this.running || !key || this.deps.box || this.backendApiVersion === undefined) return undefined;
    if (this.backendApiVersion < ARCHIVE_TEXT_API_VERSION) return 'tooOld';
    const runnerId = this.runnerId;
    const post = (kind: 'mutation' | 'query', fn: string, args: Record<string, unknown>) => this.post(kind, fn, { key, runnerId, ...args });
    const v152 = this.backendApiVersion >= ARCHIVE_LIMITS_API_VERSION;
    return {
      uploadUrl: async (resend, bytes) => (await post('mutation', 'archive:textUploadUrl', v152 ? { ...(resend ? { resend } : {}), ...(bytes !== undefined ? { bytes } : {}) } : {})) as string,
      upload: (url, bytes) => this.upload(url, bytes, 'application/octet-stream'),
      addText: async (a) => (await post('mutation', 'archive:addText', a)) as AddTextAnswer,
      dropText: async (threadId, fromSeq, keep) => (await post('mutation', 'archive:dropText', { threadId, fromSeq, ...(keep && v152 ? { keep } : {}) })) as DropAnswer,
      marks: async (cursor) => (await post('query', 'archive:textMarks', cursor ? { cursor } : {})) as Awaited<ReturnType<ArchiveTextBackend['marks']>>,
      ...(v152 ? { usage: async () => (await post('query', 'archive:textUsage', {})) as Awaited<ReturnType<NonNullable<ArchiveTextBackend['usage']>>> } : {}),
      thread: async (threadId) => (await post('query', 'archive:textThread', { threadId })) as TextThreadAnswer,
      discard: async (storageIds) => {
        await post('mutation', 'archive:discardText', { storageIds });
      },
      runnerId,
      ...(this.backendApiVersion >= ARCHIVE_NUMS_API_VERSION ? { nums: async (threadIds: string[]) => (await post('mutation', 'archive:nums', { threadIds })) as { threadId: string; num: number }[] } : {}),
      // Only the owner key's: Convex takes index segments from no other yet (stage 4).
      ...(this.backendApiVersion >= ARCHIVE_SEGMENTS_API_VERSION && !this.ownerKey() ? { segmentsOwnerOnly: true as const } : {}),
      ...(this.backendApiVersion >= ARCHIVE_SEGMENTS_API_VERSION && this.ownerKey()
        ? {
            segments: {
              liveSegments: async () => (await post('query', 'archive:liveSegments', {})) as Live,
              indexUploadUrl: async (a) => (await post('mutation', 'archive:indexUploadUrl', a)) as string,
              upload: (url, bytes) => this.upload(url, bytes, 'application/octet-stream', indexPartTimeoutMs(bytes.length)),
              // An action: as a query goes, never scrubbed (it holds no text).
              putSegment: async (a) => (await (this.post as (k: string, f: string, x: Record<string, unknown>) => Promise<unknown>)('action', 'archive:putSegment', { key, runnerId, ...a })) as PutAnswer,
            } satisfies SegmentBackend,
          }
        : {}),
    };
  }

  /**
   * The archive's limits (API 152; `tb archive limits`): read, or with
   * `text` set (bytes, or null for the default). Only the owner key may;
   * a backend older than 152 has none to read or set.
   */
  async archiveLimits(text?: number | null): Promise<ArchiveLimits> {
    const key = this.deps.key;
    if (this.off || !key || this.deps.box) throw new Error('sync is off here, so there is no archive in Convex to set limits on');
    if (!this.ownerKey()) throw new Error("only the main Mac (the owner key) can see or set the archive's limits");
    if (this.backendApiVersion === undefined) throw new Error('not connected to the Convex backend yet; try again in a moment');
    if (this.backendApiVersion < ARCHIVE_LIMITS_API_VERSION) throw new Error(`the Convex backend (API ${this.backendApiVersion}) has no archive limits yet; it gets them with the next backend deploy`);
    if (text === undefined) return (await this.post('query', 'archive:textLimits', { key })) as ArchiveLimits;
    return (await this.post('mutation', 'archive:setLimits', { key, text })) as ArchiveLimits;
  }

  // A runner key (tbr_) or a box key (tbb_) isn't the owner's: such a runner
  // asks the main Mac (create_thread on another runner files a request).
  ownerKey(): boolean {
    return Boolean(this.deps.key) && !this.deps.key!.startsWith('tbr_') && !this.deps.key!.startsWith('tbb_');
  }

  /** The settings changed (an experiment switched): the sidebar's watch takes in what it now may (thread-index.ts refresh). */
  refreshIndex(): void {
    this.index?.refresh();
  }

  // Virtual runners from the Mac (virtual-runners.ts): the experiment on, the
  // main Mac's key, and a backend that has them.
  virtualRunnersReady(): boolean {
    return !this.off && this.ownerKey() && (this.deps.virtualRunners?.() ?? false) && (this.backendApiVersion ?? 0) >= VIRTUAL_RUNNERS_API_VERSION;
  }

  /** Setting up the owner's cloud runner (cloud-runner.ts): the main Mac's key, and a backend that can make one. */
  cloudHostReady(): boolean {
    return !this.off && this.ownerKey() && (this.backendApiVersion ?? 0) >= CLOUD_HOST_API_VERSION;
  }

  /** A call on this runner's own key, its args as given (boxes:startThread, setCloudToken: a token must reach it whole). */
  async ownerCall(kind: 'action' | 'query' | 'mutation', fn: string, args: Record<string, unknown>): Promise<unknown> {
    this.mustBeOn();
    return this.backend(kind, fn, { key: this.deps.key, ...args });
  }

  // The backend's side of moving threads (src/moves.ts), once it has it.
  movesBackend(): MovesBackend | undefined {
    if (!this.running || !this.subscriber || (this.backendApiVersion ?? 0) < MOVES_API_VERSION) return undefined;
    const key = this.deps.key;
    const subscriber = this.subscriber;
    return {
      watch: (onMoves, onError) => subscriber.subscribe('moves:moves', { key, runnerId: this.runnerId }, (value) => onMoves(Array.isArray(value) ? (value as MoveRow[]) : []), onError),
      call: (fn, args) => this.post(fn === 'moveChunks' ? 'query' : 'mutation', `moves:${fn}`, { key, ...args }),
      move:
        (this.backendApiVersion ?? 0) >= MOVE_LOOKUP_API_VERSION
          ? (moveId, threadId) => this.post('query', 'moves:move', { key, moveId, threadId }) as Promise<{ move: MoveRow | null; owner?: string }>
          : undefined,
      upload: (url, bytes) => this.upload(url, bytes, 'application/octet-stream'),
      download: (url) => moveDownload(url),
      stream: (url) => moveStream(url),
    };
  }

  // Starting and cancelling a move: the main Mac's runner only.
  async startMove(p: { threadId: string; to: string; cwd?: string; accountId?: string; expect?: string }): Promise<string> {
    const r = (await this.backend('mutation', 'moves:startMove', { key: this.deps.key, ...p })) as { moveId: string };
    return r.moveId;
  }

  async cancelMove(moveId: string): Promise<void> {
    await this.backend('mutation', 'moves:cancelMove', { key: this.deps.key, moveId });
  }

  async fileRequest(p: { requestId: string; threadId: string; target: string; request: RunnerRequestInput }): Promise<void> {
    this.mustBeOn();
    // A backend from before would refuse the field anyway; this says why.
    if (p.request.outside && (this.relaySource()?.apiVersion ?? 0) < HELD_CREATE_API_VERSION) throw new Error('Asking for a thread on another runner from a thread outside content holds back works once your Convex backend is updated, which happens with the next runner update.');
    await this.backend('mutation', 'relay:fileRequest', { key: this.deps.key, ...p });
  }

  async runnerRequest(requestId: string): Promise<RunnerRequestRow | null> {
    this.mustBeOn();
    return ((await this.backend('query', 'relay:runnerRequest', { key: this.deps.key, requestId })) as RunnerRequestRow | null) ?? null;
  }

  async decideRequest(p: { requestId: string; docId: string; state: 'claimed' | 'allowed' | 'pending' | 'denied'; result?: { runnerId: string; runnerName: string; threadId: string }; claim?: string; confirmation?: string }): Promise<void> {
    this.mustBeOn();
    // Not before a heartbeat this start has said which backend this is: a
    // claim without its id (a cached version, out of date) is the one a lost
    // answer leaves "being started" for good (Codex's review). Said before
    // anything is claimed, so Start it works a moment later.
    if (p.state === 'claimed' && !this.backendHeard) throw new Error("Threadbear's backend hasn't answered this runner since it started. Try again in a moment.");
    // An older backend refuses an arg it doesn't know.
    const { claim, ...rest } = p;
    await this.backend('mutation', 'relay:decideRequest', { key: this.deps.key, ...rest, ...(claim !== undefined && this.backendHeard && (this.backendApiVersion ?? 0) >= COMMAND_ATTEMPT_API_VERSION ? { claim } : {}) });
  }

  async closeRequest(requestId: string, afterConfirmation?: true): Promise<void> {
    this.mustBeOn();
    await this.backend('mutation', 'relay:closeRequest', { key: this.deps.key, requestId, ...(afterConfirmation ? { afterConfirmation } : {}) });
  }

  private mustBeOn(): void {
    if (this.off) throw new Error(`Your threads aren't mirrored to Convex (${this.off}), so there's nothing for a phone or browser to read. Run ./threadbear setup.`);
  }

  // A backend from before API 5 has none of the token functions: the
  // Convex HTTP API says it can't find them. Said in words the Settings
  // window can show, rather than the API's line about `npx convex dev`.
  private async backend(kind: 'mutation' | 'query' | 'action', fn: string, args: Record<string, unknown>): Promise<unknown> {
    try {
      // An action (ownerCall's) goes as a query does, never scrubbed: convexPoster takes any kind.
      return await (this.post as (k: string, f: string, a: Record<string, unknown>) => Promise<unknown>)(kind, fn, args);
    } catch (e) {
      const message = (e as Error)?.message ?? String(e);
      // An argument it doesn't know yet (a browser's sign-in code before API
      // 81 sends `kind`): the same, rather than Convex's validator message.
      if (/could not find (public )?function/i.test(message) || /ArgumentValidationError|extra field/i.test(message)) {
        throw new Error('The Convex backend is older than this runner. It deploys with the runner\'s next update; try again in a few minutes.');
      }
      // A runner key asking for something only the main Mac's key can do
      // (pairing a phone, a schedule on another runner): the backend's own words.
      const refused = forbiddenText(e);
      if (refused) throw new Error(refused);
      throw e;
    }
  }

  // One write of rows. Refused for good (a runner key's caps or a row not its
  // own: kind badArgs, tooMany or forbidden), it's tried row by row and the
  // rows still refused are left out with a log line, so one can't stall the
  // whole mirror; anything else (an outage) throws, for the flush's retry.
  // Rows the backend left out itself (`skipped`) are said the same way.
  // ---- Full sync: tool output (docs/archive/full-convex.md step 4). Nothing here runs with
  // sync.full off.

  private queueBodies(found: RawBody[]): void {
    if (!found.length) return;
    this.bodies.push(...found);
    for (const b of found) this.bodyQueueChars += rawChars(b);
    // Convex away for a long time: memory isn't for ever, and each is on the runner.
    while (this.bodies.length > BODY_QUEUE_ROWS || this.bodyQueueChars > BODY_QUEUE_BYTES) {
      this.bodyQueueChars -= rawChars(this.bodies.shift()!);
      this.bodyStats.unsent++;
    }
    this.cacheChanged = true;
    this.scheduleFlush();
  }

  private safeBody(raw: RawBody): BodyDoc {
    try {
      return prepareBody(raw, this.scrubber.strict);
    } catch {
      // The check itself failed: nothing of it goes, as it can't be known to be safe.
      return { threadId: raw.threadId, seq: raw.seq, withheld: true, reason: 'the secret check failed' };
    }
  }

  // After a failed write this is called again with what's still here, so a body
  // comes off the queue only once the backend has it. Up to one mutation's worth a
  // go, in order, and always behind what the mirror itself has to write.
  private async sendBodies(v: number): Promise<void> {
    if (!this.bodies.length) return;
    if (v < BODIES_API_VERSION) {
      this.bodyStats.unsent += this.bodies.length;
      this.bodies = [];
      this.bodyQueueChars = 0;
      return;
    }
    while (this.bodies.length) {
      const batch: RawBody[] = [];
      let size = 0;
      for (const b of this.bodies) {
        const len = rawChars(b);
        if (batch.length && (batch.length >= BODY_BATCH_ROWS || size + len > BODY_BATCH_BYTES)) break;
        batch.push(b);
        size += len;
      }
      const left = await this.writeRows('sync:appendBodies', 'bodies', batch, (b) => `${b.threadId}:${b.seq}`, { key: this.deps.key });
      // By which ones, not how many: the queue can have moved under the write.
      const sent = new Set(batch);
      this.bodies = this.bodies.filter((b) => !sent.has(b));
      this.bodyQueueChars = this.bodies.reduce((n, b) => n + rawChars(b), 0);
      for (const b of batch) {
        // Left out as its thread id is closed: goes again with the retry.
        if (left.has(`${b.threadId}:${b.seq}`) && this.closedIds.has(b.threadId)) this.closedBodies.push(b);
        else if (left.has(`${b.threadId}:${b.seq}`)) this.bodyStats.unsent++;
        else if (b.withheld) this.bodyStats.withheld++;
        else this.bodyStats.bodies++;
      }
      // What came up, near enough: what's sent has been scrubbed and cut since.
      this.bodyStats.bytes += batch.reduce((n, b) => n + rawChars(b), 0);
      this.noteSent();
    }
  }

  // Where each thread's tools have got to, for a start to catch up from: nothing
  // past this has to be read again, and a body still queued isn't past it.
  private bodyHeads(): Record<string, number> {
    const heads: Record<string, number> = {};
    for (const id of this.bodyCollector.threadIds()) {
      const h = this.bodyCollector.head(id);
      if (h !== undefined) heads[id] = h;
    }
    for (const b of [...this.bodies, ...this.closedBodies]) {
      const from = (b.from ?? b.seq) - 1;
      if (heads[b.threadId] !== undefined && heads[b.threadId]! > from) heads[b.threadId] = from;
    }
    return heads;
  }

  // A start, from what the last run noted. Only threads that moved while it was
  // away are read, from where it had got to; a thread with no note starts from now,
  // as full sync goes forward only. A body sent twice writes nothing.
  private catchUpBodies(saved: Record<string, number> | undefined): void {
    let budget = BODY_CATCHUP_EVENTS;
    for (const [id, head] of Object.entries(saved ?? {})) {
      // Not here: a thread the release before still has, whose note stands for when
      // it comes across (fillBodies), or one that's gone, which costs one number.
      this.bodyCollector.resume(id, head);
      let lastSeq: number;
      try {
        lastSeq = this.getThread(id).lastSeq;
      } catch {
        continue;
      }
      budget -= this.readBodies(id, head, lastSeq + 1, budget);
    }
  }

  // Turned off, or the mirror is: the note goes now, not at some later write, so
  // turning it back on can't send what happened in between.
  private forgetBodiesNote(): void {
    const file = this.deps.cachePath;
    if (!file) return;
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { bodies?: unknown };
      if (raw.bodies === undefined) return;
      delete raw.bodies;
      atomicWriteFileSync(file, JSON.stringify(raw));
    } catch {
      // No file, or not one it can read, which is no note either.
    }
  }

  // Reads events (after, before) into bodies, at most `budget`. Past that, or if
  // they can't be read, it goes on from `before`: forward only.
  private readBodies(id: string, after: number, before: number, budget: number): number {
    let read = 0;
    let at = after;
    try {
      while (at < before - 1 && read < budget) {
        const { events } = this.deps.runner.events(id, { afterSeq: at, limit: Math.min(BACKFILL_EVENTS, budget - read) });
        const next = events.at(-1)?.seq ?? at;
        if (next <= at) break;
        read += events.length;
        for (const e of events) if (e.seq > at && e.seq < before) this.queueBodies(this.bodyCollector.see(id, e));
        at = next;
      }
    } catch {
      // Still on the release before, say. Those tools show as kept on the runner.
    }
    // Gave up short: what it was waiting for may be past here, so it can't hold the
    // head back, or every start reads the same events again.
    if (at < before - 1) this.bodyCollector.abandon(id);
    this.bodyCollector.resume(id, before - 1);
    return read;
  }

  // Seqs are contiguous, so a jump means events this runner never saw: a thread that
  // came across from the release before.
  private fillBodies(id: string, last: number, seq: number): void {
    this.readBodies(id, last, seq, BODY_CATCHUP_EVENTS);
  }

  // A `picture` command: one picture a tool handed back, uploaded because someone
  // tapped it, for a day. Only the picture that tool's result names, only from this
  // thread's media folder, and never a tool the withhold list holds back.
  private async sendHeldPicture(threadId: string, seq: number, index: number): Promise<void> {
    if (!this.deps.config.full) throw new Error('Full sync is off on this runner.');
    if ((this.backendApiVersion ?? 0) < BODIES_API_VERSION) throw new Error('The backend is too old for that.');
    if (!Number.isSafeInteger(seq) || !Number.isSafeInteger(index) || seq < 1 || index < 0) throw new Error('No such picture.');
    const { events } = this.deps.runner.events(threadId, { afterSeq: seq - 1, limit: PICTURE_SCAN_EVENTS });
    const call = events.find((e) => e.seq === seq);
    if (call?.type !== 'tool.call') throw new Error('No such tool.');
    if (withholdReason(call)) throw new Error('This one stays on the runner.');
    const result = events.find((e) => e.type === 'tool.result' && e.itemId === call.itemId);
    const image = result?.type === 'tool.result' ? result.images?.[index] : undefined;
    if (!image) throw new Error('No such picture.');
    const read = readShareImage(image.path, this.deps.home ? paths.media(this.deps.home, threadId) : undefined);
    if ('skip' in read) throw new Error(`That picture isn't available: ${read.skip}.`);
    const url = (await this.post('mutation', 'sync:iconUploadUrl', { key: this.deps.key })) as string;
    const storageId = await this.upload(url, read.bytes, read.mediaType);
    const { mediaType, width, height } = read;
    const r = await this.post('mutation', 'sync:addHeldPicture', { key: this.deps.key, threadId, seq, index, storageId, mediaType, ...(width ? { width } : {}), ...(height ? { height } : {}) });
    if ((r as { later?: unknown } | null)?.later === true) throw new Error('That thread is being moved: try again in a moment.');
  }

  private async writeRows<T>(fn: string, field: string, rows: T[], idOf: (row: T) => string, extra: Record<string, unknown>): Promise<Set<string>> {
    const left = new Set<string>();
    const once = async (some: T[]) => {
      for (const id of this.noteSkipped(fn, await this.post('mutation', fn, { ...extra, [field]: some }))) left.add(id);
    };
    try {
      await once(rows);
      return left;
    } catch (e) {
      if (!refusedForGood(e)) throw e;
      if (rows.length === 1) {
        this.leftOut(fn, idOf(rows[0]!), e);
        left.add(idOf(rows[0]!));
        return left;
      }
    }
    for (const row of rows) {
      try {
        await once([row]);
      } catch (e) {
        if (!refusedForGood(e)) throw e;
        this.leftOut(fn, idOf(row), e);
        left.add(idOf(row));
      }
    }
    return left;
  }

  // One picture's upload and record. Refused for good (the upload route's
  // 403 or 413, a runner key's hourly or stored allowance, a picture it may
  // not attach), it's left out with a log line and the rest go on: false.
  // For now ("later": an allowance), it stays queued and pictures pause
  // until PICTURES_PAUSE_MS has passed; the rest of the flush goes on.
  // An added picture's answer, for picture() above: later means it wasn't
  // kept, as its thread id's old rows are still going, so it stays queued.
  private pictureKept(r: unknown): void {
    if ((r as { later?: unknown } | null)?.later === true) throw Object.assign(new Error('its thread is still being cleared'), { data: { kind: 'retryLater' } });
  }

  private async picture(fn: string, what: string, send: () => Promise<void>): Promise<'sent' | 'dropped' | 'later'> {
    try {
      await send();
      return 'sent';
    } catch (e) {
      if (retryLater(e)) {
        if (!this.picturesPausedUntil) this.deps.log.info('pictures wait: over this runner key\'s upload allowance for now', { fn, row: what });
        this.picturesPausedUntil = this.deps.clock.now() + PICTURES_PAUSE_MS;
        this.deps.clock.setTimeout(() => this.scheduleFlush(), PICTURES_PAUSE_MS + 1_000);
        return 'later';
      }
      if (!refusedForGood(e)) throw e;
      this.leftOut(fn, what, e);
      return 'dropped';
    }
  }

  private picturesPaused(): boolean {
    if (this.picturesPausedUntil && this.deps.clock.now() < this.picturesPausedUntil) return true;
    this.picturesPausedUntil = undefined;
    return false;
  }

  // Thread ids the backend said are closed this flush: a removed or moving
  // thread's old rows are still going (convex/sync.ts clearThread), so what
  // it left out of them goes again shortly, whatever went after it.
  // What waits for the retry, held out of the ordinary flushes, which come
  // every couple of seconds while anything's waiting: rows by id (as the
  // thread is then, if it's still here), tool output (still holding back
  // bodyHeads), and threads whose history goes again.
  private closedIds = new Set<string>();
  private closedRows = new Set<string>();
  private closedBodies: RawBody[] = [];
  private closedHistories = new Set<string>();
  private closedTimerSet = false;
  private closedRetryDue = false;

  private retryClosedLater(): void {
    if (this.closedTimerSet) return;
    this.closedTimerSet = true;
    this.deps.clock.setTimeout(() => {
      this.closedTimerSet = false;
      if (!this.running) return;
      for (const id of this.closedRows) {
        try {
          this.mark(this.getThread(id), true);
        } catch {
          // Deleted meanwhile: nothing to write, and its removal is on its way.
        }
      }
      this.closedRows.clear();
      // Only a thread that's still here: writing one that's gone would bring its tool output back.
      const here = (b: RawBody) => {
        try {
          return Boolean(this.getThread(b.threadId));
        } catch {
          return false;
        }
      };
      this.bodies.push(...this.closedBodies.filter(here));
      this.closedBodies = [];
      this.bodyQueueChars = this.bodies.reduce((n, b) => n + rawChars(b), 0);
      this.closedHistories.clear();
      this.closedRetryDue = true;
      this.scheduleFlush();
    }, CLOSED_RETRY_MS);
  }

  private noteSkipped(fn: string, r: unknown): string[] {
    const closed = (r as { closed?: unknown } | null)?.closed;
    if (Array.isArray(closed)) {
      for (const id of closed) if (typeof id === 'string') this.closedIds.add(id);
      if (closed.length) this.retryClosedLater();
    }
    const skipped = (r as { skipped?: unknown } | null)?.skipped;
    if (!Array.isArray(skipped) || !skipped.length) return [];
    this.deps.log.warn('the backend left rows out, over what this runner\'s key may write', { fn, rows: skipped.slice(0, 20), count: skipped.length });
    return skipped.filter((x): x is string => typeof x === 'string');
  }

  private leftOut(fn: string, row: string, e: unknown): void {
    this.deps.log.warn('a row the backend refused for good was left out', { fn, row, error: String((e as { data?: { message?: unknown } })?.data?.message ?? (e as Error)?.message ?? e) });
  }

  // Writes whatever is waiting now, however recent the last write; tests
  // and a stop that wants the last state out use it.
  /**
   * Box mode's save (box-save.ts): everything changed so far up, for sure,
   * before boxSaved, so no mirror write comes after the save and marks the
   * box as working again. Waits for a flush already going, runs one of its
   * own to the end, and throws if it failed or left anything to send.
   */
  async flushAll(timeoutMs = 60_000): Promise<void> {
    if (!this.running) throw new Error("The sync isn't running, so the thread's changes can't go up before its save.");
    const end = Date.now() + timeoutMs;
    for (;;) {
      // Stopped meanwhile (its key refused, a handover): flush() then
      // returns at once without a run, and waiting for one spun for good.
      if (!this.running) throw new Error("The sync stopped, so the thread's changes didn't all go up before its save.");
      while (this.flushing) {
        if (Date.now() > end) throw new Error("The sync was still busy, so the thread's changes didn't all go up before its save.");
        await new Promise((r) => setTimeout(r, 20));
      }
      const runs = this.flushRuns;
      const fails = this.flushFails;
      await this.flushNow();
      // Another flush got in first: wait for it, then run one of our own.
      if (this.flushRuns === runs) continue;
      if (this.flushFails !== fails) throw new Error(`The thread's changes didn't all go up before its save: ${this.lastError ?? 'the sync failed'}.`);
      const pending = this.dirty.size + this.removed.size + this.messages.length + this.dirtyLists.size + this.held.size;
      if (pending) throw new Error(`The thread's changes didn't all go up before its save (${pending} still to send).`);
      // And the sidebar index's own writer (thread-index.ts), which another
      // Mac reads the thread's row from.
      if (this.index) await this.index.flushAll(Math.max(1, end - Date.now()));
      // And commands' finishes still to send from before the save (those it
      // held back wait for its outcome).
      // First any send already going (a first try, or a heartbeat's retry),
      // then each still waiting, one at a time per command (finishCommand),
      // so the barrier never races another send of the same finish.
      await Promise.all(this.intake.activeFinishPromises());
      for (const { commandId, args } of this.intake.nonDeferredRetryFinishes()) {
        await this.finishCommand(commandId, args, { retry: true });
        if (this.intake.hasUnfinished(commandId)) throw new Error("A command's finish didn't go up before the thread's save.");
      }
      return;
    }
  }

  async flushNow(): Promise<void> {
    this.flushTimer?.cancel();
    this.flushTimer = undefined;
    this.lastFlushAt = -Infinity;
    this.retryAt = undefined;
    if (this.settling) this.settled();
    this.releaseHeld(true);
    await this.flush();
  }

  // ------------------------------------------------------------ changes

  private onNotification(n: Notification): void {
    switch (n.method) {
      case 'thread.updated':
        this.mark(n.params.thread);
        this.scheduleFlush();
        this.threadLiveMoved(n.params.thread.id, n.params.thread.waitState);
        break;
      case 'settings.updated': {
        // Tasks switched on or off: every open done card gains or loses its strip.
        const on = this.deps.doneTasks?.on?.();
        if (on === this.doneTasksOn) break;
        this.doneTasksOn = on;
        for (const t of this.deps.runner.list(['inbox', 'snoozed'])) {
          if (t.status === 'idle' && t.needs === 'nothing' && !t.archivedAt) this.mark(t);
        }
        for (const id of this.withDoneTasks) {
          try {
            this.mark(this.getThread(id));
          } catch {
            this.withDoneTasks.delete(id);
          }
        }
        this.scheduleFlush();
        break;
      }
      case 'tasks.updated': {
        // An offer added, a close ticked or settled: the done cards that show them.
        const ids = new Set([...(this.deps.doneTasks?.threads() ?? []), ...this.withDoneTasks]);
        if (!ids.size) break;
        for (const id of ids) {
          let t: ThreadSummary;
          try {
            t = this.getThread(id);
          } catch {
            this.withDoneTasks.delete(id);
            continue;
          }
          // An archived row shows no strip: only one that still has it changes.
          if (!t.archivedAt || this.withDoneTasks.has(id)) this.mark(t);
        }
        this.scheduleFlush();
        break;
      }
      case 'thread.deleted': {
        const id = n.params.threadId;
        // A move's own delete, after its switch: the row is the other
        // runner's, and removeThreads with the owner key would take it.
        if (this.deps.movedAway?.(id)) {
          this.forgetMoved(id);
          break;
        }
        this.forgetThread(id);
        this.removed.add(id);
        this.scheduleFlush();
        break;
      }
      case 'thread.event':
        this.onEvent(n.params.threadId, n.params.event as PersistedEvent);
        break;
      case 'projects.updated':
        this.lists.projects = n.params.projects;
        this.dirtyLists.add('projects');
        this.picturesDue = true;
        this.scheduleFlush();
        break;
      case 'schedules.updated':
        // Ones that live in the backend are written there by the scheduler.
        if (this.deps.schedules?.inBackend() || this.schedulesRefused) break;
        this.lists.schedules = n.params.schedules;
        this.dirtyLists.add('schedules');
        this.scheduleFlush();
        break;
      case 'accounts.updated':
        this.lists.accounts = n.params.accounts;
        this.dirtyLists.add('accounts');
        this.scheduleFlush();
        break;
      default:
        break;
    }
  }

  // Text messages go up as they're persisted; an approval or question
  // the thread is waiting on goes on its row until it's resolved.
  private onEvent(threadId: string, e: PersistedEvent): void {
    if (typeof (e as { seq?: unknown }).seq !== 'number') return; // a delta
    // A shared thread's new pictures follow, unless its whole history is
    // about to be looked through anyway.
    if (this.sharedNow.get(threadId) && !this.imagesDue.has(threadId)) {
      const found = imagesInEvent(e);
      if (found.length) {
        this.pendingImages.push(...found.map((i) => ({ ...i, threadId })));
        this.scheduleFlush();
      }
    }
    // Only to a backend that takes them: an older one would leave them
    // queued, and a start looks through recent threads once it's new enough.
    if ((this.backendApiVersion ?? 0) >= REPLY_IMAGES_API_VERSION) {
      const found = [...replyImagesInEvent(e, this.cwdOf(threadId), undefined, this.livePages()), ...(this.deps.config.pastedPictures === false ? [] : pastedImagesInEvent(e))];
      if (found.length) {
        this.pendingReplyImages.push(...found.map((i) => ({ ...i, threadId })));
        this.scheduleFlush();
      }
    }
    this.woke.see(e);
    if (this.deps.config.full) {
      const last = this.bodyCollector.lastSeen(threadId);
      if (last !== undefined && e.seq > last + 1) this.fillBodies(threadId, last, e.seq);
      this.queueBodies(this.bodyCollector.see(threadId, e));
    }
    // A thread that's just touched a file of secrets may quote what's in it.
    // Looked at once it's done: a write hasn't happened yet when it's asked for.
    // Any reason, as `printenv > .env` is an environment command first.
    if (e.type === 'tool.call' && withholdReason(e)) {
      const file = typeof e.input.file_path === 'string' ? e.input.file_path : undefined;
      const dir = file && path.isAbsolute(file) ? path.dirname(file) : this.cwdOf(threadId);
      this.scrubber.known.lookSoon(dir);
      if (dir) this.secretCalls.set(`${threadId} ${e.itemId}`, dir);
    } else if (e.type === 'tool.result' && this.secretCalls.size) {
      const key = `${threadId} ${e.itemId}`;
      const dir = this.secretCalls.get(key);
      if (dir) {
        this.secretCalls.delete(key);
        this.scrubber.known.lookSoon(dir);
      }
    }
    if (e.type === 'button.updated') {
      this.onButton(threadId, e.button);
      return;
    }
    if (e.type === 'plan.proposed') {
      this.planSeqs.set(`${threadId} ${e.itemId}`, e.seq);
      // Only the newest few are ever waited on.
      if (this.planSeqs.size > 100) this.planSeqs.delete(this.planSeqs.keys().next().value!);
    }
    // What became of a plan, on its row (sent again, which the backend takes
    // as a change to that row), so another Mac's relay draws its card as
    // resolved rather than guessing from what came after (Codex's review,
    // 12 Nov: a guess read a denied plan as gone ahead).
    if (e.type === 'plan.resolved') {
      const plan = this.planEvent(threadId, e.itemId, e.seq);
      const row = plan && toMessageDoc(threadId, plan, this.scrubber.safeText);
      if (row) {
        this.messages.push({ ...row, planDecision: e.decision });
        this.scheduleFlush();
      }
      return;
    }
    const m = toMessageDoc(threadId, e, this.scrubber.safeText);
    if (m) {
      this.messages.push(this.woke.take(m, e));
      this.scheduleFlush();
      return;
    }
    if (!this.noteCard(threadId, e)) return;
    try {
      this.mark(this.getThread(threadId));
      this.scheduleFlush();
    } catch {
      // Still on the release that handed over: its thread.updated comes
      // after this event and marks the row then (cardChanged), as what it
      // last said may be from before (idle, which would forget the card).
      // Or gone between the event and now, when its row goes with it.
    }
  }

  // A card the thread now waits on, or one that's been answered, onto what
  // its row shows. False for an event that's neither.
  private noteCard(threadId: string, e: PersistedEvent, cwd = this.threadCwd(threadId)): boolean {
    if (e.type === 'approval.requested' && e.name === START_CARD) {
      // A request for a thread on another runner (cross-runner.ts) is
      // answered only on the main Mac, whose runner starts it: the phone's
      // card has no buttons and says so, as one too big for the row does.
      this.addCard(threadId, { approvalId: e.approvalId, kind: 'approval', seq: e.seq, name: e.name, title: `${e.title} Answer it on the Mac.`, options: [] });
    } else if (e.type === 'approval.requested') {
      // One whose line can't show all it allows offers only Deny there,
      // and says why; the runner refuses an allow from there anyway
      // (Runner.respondApproval). An older phone draws the options it's given.
      const summary = inputSummary(e.input, this.scrubber.safeText);
      // Scrubbing can take out what a call does (`token="touch x"; eval
      // "$token"`), so what the line is made from must go up as it is (Codex review).
      const raw = summaryField(e.input);
      const shownAsIs = raw === undefined || this.scrubber.safeText(raw) === raw;
      const whole = shownAsIs && remoteCardShowsAll(e.name, e.input, cwd, e.title);
      const planSeq = e.name === 'ExitPlanMode' && e.itemId ? this.planSeqs.get(`${threadId} ${e.itemId}`) : undefined;
      const reasonLine = e.reason ? cutSafely(this.scrubber.safeText(e.reason).trim(), 500) : '';
      this.addCard(threadId, {
        approvalId: e.approvalId, kind: 'approval', seq: e.seq, name: e.name,
        title: whole ? e.title : `${e.title}. ${remoteAllowRefused(this.name)}`,
        options: whole ? e.options : e.options.filter((o) => o !== 'allow' && o !== 'allowAlways'),
        ...(summary ? { inputSummary: summary } : {}),
        ...(planSeq !== undefined ? { planSeq } : {}),
        // What made it ask, scrubbed as its input line is (API 113).
        ...(reasonLine ? { reason: reasonLine } : {}),
      });
    } else if (e.type === 'question.requested') {
      this.addCard(threadId, { approvalId: e.approvalId, kind: 'question', seq: e.seq, questions: e.questions });
    } else if (e.type === 'secret.requested') {
      // forBackend drops it for a backend older than SECRETS_API_VERSION.
      const box = this.deps.secretBox;
      if (!box) return false;
      let key: string;
      try {
        key = box.publicKey();
      } catch (err) {
        this.deps.log.warn('no key for secrets from the phone', { error: String(err) });
        return false;
      }
      this.addCard(threadId, { approvalId: e.approvalId, kind: 'secret', seq: e.seq, label: e.label, reason: e.reason, ...(e.placeholder ? { placeholder: e.placeholder } : {}), key });
    } else if (e.type === 'approval.resolved') {
      this.closeCard(threadId, e.approvalId);
    } else return false;
    this.cardChanged.add(threadId);
    return true;
  }

  // The cards still open on a draining runner's threads after a handover
  // (handover.ts, Peers.openCards), read while this sync listened but held
  // its writes (start's hold). Their requests came before this runner was
  // listening, so without this its first write of each row leaves the card
  // off: the thread sits in the inbox needing Mike, and the phone and the
  // main Mac have nothing to answer (13 Nov, a cloud runner's request to
  // start a thread on the main Mac). A card already here from the live
  // events, or answered since, is left as it is. Every thread read is
  // marked, with what the draining runner says of it now, so a row still
  // showing a card answered before the handover loses it.
  seedCards(found: { thread: ThreadSummary; events: PersistedEvent[] }[]): void {
    if (!this.running) return;
    for (const { thread, events } of found) {
      // One a draining runner answered in a shape not known here is skipped,
      // not the rest with it (Daybreak 122).
      if (!Array.isArray(events)) continue;
      let added = false;
      for (const e of [...events].sort((a, b) => a.seq - b.seq)) {
        if (e.type === 'approval.resolved' || !('approvalId' in e)) continue;
        const shown = [this.pending.get(thread.id), ...(this.cardsBehind.get(thread.id) ?? [])].some((c) => c?.approvalId === e.approvalId);
        // Its folder from the draining runner: the thread isn't here yet, and
        // without one a command's own folder reads as somewhere else, so the
        // card went up Deny-only (Dell XPS, 21 Nov 2026).
        if (!shown && !this.closedCards.has(e.approvalId)) added = this.noteCard(thread.id, e, thread.cwd) || added;
      }
      // Older than one that came live meanwhile: behind it, as if they'd
      // all come live (the newest on the row, the rest in order behind).
      if (added) {
        const all = [...(this.cardsBehind.get(thread.id) ?? []), this.pending.get(thread.id)].filter((c): c is PendingApproval => c !== undefined).sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
        this.pending.set(thread.id, all.pop()!);
        if (all.length) this.cardsBehind.set(thread.id, all);
        else this.cardsBehind.delete(thread.id);
      }
      this.cardChanged.add(thread.id);
      this.mark(thread);
    }
    this.scheduleFlush();
  }

  // While a handover's cards are read (main.ts): listening, but nothing
  // written, so no row goes up without its card first.
  release(): void {
    if (!this.holding || !this.running) return;
    this.holding = false;
    this.scheduleFlush();
  }

  private addCard(threadId: string, card: PendingApproval): void {
    const shown = this.pending.get(threadId);
    if (shown) this.cardsBehind.set(threadId, [...(this.cardsBehind.get(threadId) ?? []), shown]);
    this.pending.set(threadId, card);
  }

  // The thread's card with this one's approvalId, shown or waiting behind
  // another, now as `card` says.
  private replaceCard(threadId: string, card: PendingApproval): void {
    if (this.pending.get(threadId)?.approvalId === card.approvalId) this.pending.set(threadId, card);
    const behind = this.cardsBehind.get(threadId);
    if (behind?.some((c) => c.approvalId === card.approvalId)) this.cardsBehind.set(threadId, behind.map((c) => (c.approvalId === card.approvalId ? card : c)));
  }

  private closeCard(threadId: string, approvalId: string): void {
    // For seedCards: one answered while a handover read the draining
    // runner's log mustn't come back open. A few hundred at most.
    this.closedCards.add(approvalId);
    if (this.closedCards.size > 500) this.closedCards.delete(this.closedCards.values().next().value!);
    const behind = (this.cardsBehind.get(threadId) ?? []).filter((c) => c.approvalId !== approvalId);
    if (this.pending.get(threadId)?.approvalId === approvalId) {
      const next = behind.pop();
      if (next) this.pending.set(threadId, next);
      else this.pending.delete(threadId);
    }
    if (behind.length) this.cardsBehind.set(threadId, behind);
    else this.cardsBehind.delete(threadId);
  }

  /**
   * A thread moved to another runner: no longer this runner's to write or
   * remove. Forgotten as sent, so no later start takes it for one deleted
   * here and removes its row, which the owner key would do whichever runner
   * has it (David Clark's fork, 16 Nov 2026: two moved threads' rows gone
   * from raven).
   */
  private forgetMoved(threadId: string): void {
    this.forgetThread(threadId);
    this.missing.delete(threadId);
    this.removed.delete(threadId);
    this.removedFromFile.delete(threadId);
    // Nor anything still queued for it: with the owner key, a message or a
    // picture drop would land on the other runner's thread.
    this.messages = this.messages.filter((m) => m.threadId !== threadId);
    this.imagesDue.delete(threadId);
    this.imagesDrop.delete(threadId);
    this.pendingImages = this.pendingImages.filter((i) => i.threadId !== threadId);
  }

  // Everything this runner keeps about a thread's row and what's queued for
  // it, for one that's gone from here (deleted, or moved away).
  private forgetThread(id: string): void {
    this.withDoneTasks.delete(id);
    this.dirty.delete(id);
    this.sent.delete(id);
    this.held.delete(id);
    this.lastWrite.delete(id);
    this.heads.delete(id);
    this.arrivedFrom.delete(id);
    this.noteSent();
    this.forgetCards(id);
    this.earliest.delete(id);
    this.nexts.delete(id);
    for (const k of [...this.buttonRows.keys()]) if (k.startsWith(`${id} `)) this.buttonRows.delete(k);
    this.replyDue.delete(id);
    this.replyUp.delete(id);
    this.pendingReplyImages = this.pendingReplyImages.filter((i) => i.threadId !== id);
    this.bodyCollector.forget(id);
    this.bodies = this.bodies.filter((b) => b.threadId !== id);
    this.closedBodies = this.closedBodies.filter((b) => b.threadId !== id);
    this.bodyQueueChars = this.bodies.reduce((n, b) => n + rawChars(b), 0);
  }

  private forgetCards(threadId: string): void {
    this.pending.delete(threadId);
    this.cardsBehind.delete(threadId);
  }

  // Only a change the phone would see makes a write.
  // The thread's folder, for whether a card's line shows all of it.
  // Or, during a handover, the draining runner's.
  private threadCwd(threadId: string): string | undefined {
    try {
      return this.getThread(threadId).cwd;
    } catch {
      return this.deps.elsewhereThread?.(threadId)?.cwd;
    }
  }

  private mark(t: ThreadSummary, now_ = false): void {
    if (this.cardChanged.delete(t.id)) now_ = true;
    this.missing.delete(t.id);
    if (this.removedFromFile.delete(t.id)) {
      this.removed.delete(t.id);
      this.removing.delete(t.id);
    }
    // settled() looks at every thread, as they are by then. Not a new one: its
    // row has to go up before it needs Mike, or no push ever fires for it (a
    // push is needsYou going from false to true on a row that's there).
    // Nor one ever shared: a stop or a new link mustn't wait behind the
    // settle while the thread's new messages go up (linkSent).
    if (this.settling && !now_ && this.sent.has(t.id) && !t.share && !this.linkSent.has(t.id)) return;
    // Its folder's .env files are what a thread's words are likely to quote.
    if (!t.archivedAt) this.scrubber.known.noteFolder(t.cwd);
    // A thread that isn't waiting any more lost its approval some other
    // way (the turn ended, the runner restarted); the row mustn't keep it.
    if (t.status === 'idle' || t.status === 'error' || t.status === 'stopped') this.forgetCards(t.id);
    this.noteShared(t);
    const end = this.lastEnd(t);
    const now = this.deps.clock.now();
    const v = this.backendApiVersion ?? 0;
    const have = this.writing.get(t.id)?.digest ?? this.sent.get(t.id);
    const parsed = parseDigest(have);
    // An already-synced archived thread's schema omits earliestSeq, so skip
    // opening its event log unless the projected row actually changed.
    const archivedCached = Boolean(t.archivedAt && parsed?.kind === 'archived' && this.threadSchemas.has(parsed.sid));
    const build = (earliestSeq: number | undefined) =>
      toThreadDoc(
        t,
        this.runnerId,
        now,
        this.pending.get(t.id),
        earliestSeq,
        t.needs === 'nothing' ? end?.next : undefined,
        this.scrubber.safeText,
        end?.review,
        end?.turn,
        t.needs === 'nothing' ? end?.nextPick : undefined,
        t.needs === 'nothing' ? end?.nextSuggested : undefined,
        t.needs === 'nothing' && !t.archivedAt ? this.deps.doneTasks?.shown(t.id) : undefined,
      );
    let doc = build(archivedCached ? undefined : this.earliestSeq(t));
    if (doc.wakeWhen && this.deps.runner.threadIsPrivate?.(t.id)) delete doc.wakeWhen;
    if (doc.doneTasks) this.withDoneTasks.add(t.id);
    else this.withDoneTasks.delete(t.id);
    // Against the row as this backend took it: `sent` holds that, without
    // the fields an older one doesn't know, which would otherwise make every
    // summary of a thread with one look new.
    let row = forBackend(doc, v, now);
    const curr = rowDigest(row, v);
    if (have === curr.entry) {
      this.dirty.delete(t.id);
      this.held.delete(t.id);
      return;
    }
    // Archived row cached under an older release's schema: project the current
    // row onto that schema so a release adding fields doesn't rewrite the den,
    // while real edits to any field the cached schema held still write.
    if (row.archivedAt && parsed?.kind === 'archived') {
      const oldShape = this.threadSchemas.get(parsed.sid);
      if (oldShape && digest(stableStringify(projectByShape(row, oldShape))) === parsed.hash) {
        this.dirty.delete(t.id);
        this.held.delete(t.id);
        return;
      }
    }
    // Upgrade a legacy (unprefixed) digest of an unchanged row in place rather
    // than rewriting every row once when schema-keyed digests land.
    if (!this.writing.has(t.id) && parsed?.kind === 'legacy' && parsed.hash === digest(JSON.stringify(row))) {
      this.threadSchemas.set(curr.sid, curr.shape);
      this.sent.set(t.id, curr.entry);
      this.noteSent();
      this.dirty.delete(t.id);
      this.held.delete(t.id);
      return;
    }
    if (archivedCached) {
      doc = build(this.earliestSeq(t));
      row = forBackend(doc, v, now);
    }
    // An archived thread isn't saying anything new, but a row about to go up
    // for the first time can still quote what its folder holds.
    if (t.archivedAt) this.scrubber.known.noteFolder(t.cwd, true);
    const last = this.lastWrite.get(t.id);
    if (!this.dirty.has(t.id) && last && now - last.at < PREVIEW_HOLD_MS && last.steady === steadyDigest(row)) {
      this.held.set(t.id, { doc, due: last.at + PREVIEW_HOLD_MS });
      this.armHeld();
      return;
    }
    this.held.delete(t.id);
    this.dirty.set(t.id, doc);
  }

  private settled(): void {
    this.settleTimer?.cancel();
    this.settleTimer = undefined;
    this.settling = false;
    // A row the file says the mirror has, for a thread that isn't here (or
    // finishing on the release before): deleted while this runner wasn't
    // listening, as with sync turned off. A start from the file skips the
    // prune a full write does, so it goes now (Daybreak, 6 Nov: a shared
    // thread deleted with sync off stayed public).
    const here = new Set(this.allIds());
    for (const id of [...this.sent.keys()]) {
      if (here.has(id)) continue;
      if (this.deps.movedAway?.(id)) this.forgetMoved(id);
      else if (!this.deps.elsewhere?.(id)) this.dropRow(id);
    }
    for (const t of this.deps.runner.list(ALL)) this.mark(t);
    this.scheduleFlush();
  }

  // Takes a row out of the mirror that no thread here has, once it has been
  // missing for MISSING_GRACE_MS and still is: then removed with the next
  // flush (and kept in the file till it is), unless the thread turns up after
  // all (mark), when it's written again in full, history and all.
  private dropRow(threadId: string): void {
    if (!this.missing.has(threadId)) this.missing.set(threadId, this.deps.clock.now());
    this.armMissing();
  }

  private armMissing(): void {
    if (this.missingTimer || !this.missing.size || !this.running) return;
    const due = Math.min(...this.missing.values()) + MISSING_GRACE_MS;
    this.missingTimer = this.deps.clock.setTimeout(() => {
      this.missingTimer = undefined;
      this.confirmMissing();
      this.armMissing();
    }, Math.max(0, due - this.deps.clock.now()));
  }

  private confirmMissing(): void {
    const now = this.deps.clock.now();
    const here = new Set(this.allIds());
    for (const [id, since] of [...this.missing]) {
      if (here.has(id) || this.deps.elsewhere?.(id)) {
        this.missing.delete(id);
        continue;
      }
      if (this.deps.movedAway?.(id)) {
        this.forgetMoved(id);
        continue;
      }
      if (now - since < MISSING_GRACE_MS) continue;
      this.missing.delete(id);
      this.removed.add(id);
      this.removedFromFile.add(id);
      this.sent.delete(id);
      this.heads.delete(id);
      this.lastWrite.delete(id);
      this.noteSent();
    }
    this.scheduleFlush();
  }

  // A list over all of this runner's rows: a page at a time from
  // LIST_PAGES_API_VERSION, whole before it. A backend answering a page
  // with the whole list (a plain array) is taken as having said it all.
  // Asked for in pages unless the backend is known to be older, and the old
  // way after all when a backend turns down `cursor` (the first flush can go
  // before the heartbeat says which backend it is, Gemini's review).
  private pagesFirst(): boolean {
    return this.backendApiVersion === undefined || this.backendApiVersion >= LIST_PAGES_API_VERSION;
  }

  private async paged(kind: 'query' | 'mutation', fn: string, args: Record<string, unknown>, cursor: string | null): Promise<unknown> {
    try {
      return await this.post(kind, fn, { ...args, cursor });
    } catch (e) {
      if (cursor === null && /ArgumentValidationError|cursor/i.test(String(e))) return OLD_BACKEND;
      throw e;
    }
  }

  private async listPages(fn: string, args: Record<string, unknown>): Promise<unknown[] | null> {
    if (!this.pagesFirst()) return (await this.post('query', fn, args)) as unknown[] | null;
    const out: unknown[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < MAX_LIST_PAGES; i++) {
      const got = await this.paged('query', fn, args, cursor);
      if (got === OLD_BACKEND) return (await this.post('query', fn, args)) as unknown[] | null;
      const res = got as { page?: unknown; cursor?: unknown; done?: unknown } | unknown[] | null;
      if (Array.isArray(res)) return [...out, ...res];
      if (!res || !Array.isArray(res.page)) return out.length ? out : (res as null);
      out.push(...res.page);
      if (res.done !== false || typeof res.cursor !== 'string') return out;
      cursor = res.cursor;
    }
    throw new Error(`${fn}: more than ${MAX_LIST_PAGES} pages`);
  }

  // Its rows the mirror has that it no longer knows go, a page at a time
  // from LIST_PAGES_API_VERSION (each call drops a bounded few and says
  // where to go on from), in one call before it.
  private async prune(key: string | undefined, keep: string[]): Promise<void> {
    const args = { key, runnerId: this.runnerId, keep };
    if (!this.pagesFirst()) {
      await this.post('mutation', 'sync:prune', args);
      return;
    }
    let cursor: string | null = null;
    for (let i = 0; i < MAX_LIST_PAGES; i++) {
      const got = await this.paged('mutation', 'sync:prune', args, cursor);
      if (got === OLD_BACKEND) {
        await this.post('mutation', 'sync:prune', args);
        return;
      }
      const res = got as { cursor?: unknown; done?: unknown } | number | null;
      if (!res || typeof res !== 'object' || res.done !== false || (res.cursor !== null && typeof res.cursor !== 'string')) return;
      cursor = res.cursor as string | null;
    }
    throw new Error(`sync:prune: more than ${MAX_LIST_PAGES} pages`);
  }

  // The mirror's rows shared by link, against this runner's threads: one that
  // isn't here goes, and one here that isn't shared is written again, so
  // anyone with its slug stops being able to read it whatever went wrong
  // with the write that stopped it.
  private async reconcileShares(key: string | undefined): Promise<void> {
    const ids = await this.listPages('sync:sharedThreads', { key, runnerId: this.runnerId });
    this.sharesDue = false;
    this.sharesCheckedAt = this.deps.clock.now();
    for (const id of Array.isArray(ids) ? ids : []) {
      if (typeof id !== 'string' || this.deps.elsewhere?.(id)) continue;
      let t: ThreadSummary | undefined;
      try {
        t = this.getThread(id);
      } catch {
        t = undefined;
      }
      if (!t) {
        this.dropRow(id);
        continue;
      }
      if (t.share?.access === 'link') continue;
      this.sent.delete(id);
      this.lastWrite.delete(id);
      this.mark(t, true);
    }
  }

  // A row carrying a link is on its way: from now the mirror may have that
  // link (or the one it had), whatever the answer says later, so a stop
  // straight after holds the thread's messages back even before it's
  // answered (Codex's review, 8 Nov: a page asked for meanwhile went).
  private linkOnItsWay(row: ThreadDoc): void {
    if (row.share?.access !== 'link') return;
    const was = this.linkSent.get(row.threadId);
    if (was === undefined) this.linkSent.set(row.threadId, row.share.slug);
    else if (was !== row.share.slug) this.linkSent.set(row.threadId, LINK_UNKNOWN);
  }

  // A write of this row may have landed: if it carried a link, or the row
  // had one, which link the mirror has isn't known till the next write.
  private linkUnsure(threadId: string, row?: { share?: { access: string } }): void {
    if (row?.share?.access === 'link' || this.linkSent.has(threadId)) this.linkSent.set(threadId, LINK_UNKNOWN);
  }

  // The mirror's row shared by a link this thread isn't shared by here (or
  // may be): its messages wait. One that isn't here any more waits too, for
  // its row's removal.
  private rowBehind(threadId: string): boolean {
    const was = this.linkSent.get(threadId);
    if (was === undefined) return false;
    let t: ThreadSummary;
    try {
      t = this.getThread(threadId);
    } catch {
      return true;
    }
    return !(t.share?.access === 'link' && t.share.slug === was);
  }

  private sharesCheckDue(): boolean {
    return this.sharesDue && !this.settling && (this.backendApiVersion ?? 0) >= SHARED_THREADS_API_VERSION;
  }

  private recordSent(row: ThreadDoc, v = this.backendApiVersion ?? 0): void {
    // Written, so the mirror's row has this link (or none): replace() takes
    // out a share the row leaves out.
    if (row.share?.access === 'link') this.linkSent.set(row.threadId, row.share.slug);
    else this.linkSent.delete(row.threadId);
    if (this.heldForRow.has(row.threadId) && !this.rowBehind(row.threadId)) {
      this.heldForRow.delete(row.threadId);
      this.historiesDue = true;
    }
    const curr = rowDigest(row, v);
    this.threadSchemas.set(curr.sid, curr.shape);
    this.sent.set(row.threadId, curr.entry);
    this.lastWrite.set(row.threadId, { at: this.deps.clock.now(), steady: steadyDigest(row) });
    this.noteSent();
  }

  private armHeld(): void {
    if (this.heldTimer || !this.held.size || !this.running) return;
    const due = Math.min(...[...this.held.values()].map((h) => h.due));
    this.heldTimer = this.deps.clock.setTimeout(() => {
      this.heldTimer = undefined;
      this.releaseHeld();
      this.scheduleFlush();
      this.armHeld();
    }, Math.max(0, due - this.deps.clock.now()));
  }

  private releaseHeld(all = false): void {
    const now = this.deps.clock.now();
    for (const [id, h] of this.held) {
      if (!all && h.due > now) continue;
      this.dirty.set(id, h.doc);
      this.held.delete(id);
    }
  }

  // ---- What the mirror already has, between starts (sync-cache.ts).

  private allIds(): string[] {
    return this.deps.runner.ids ? this.deps.runner.ids() : this.deps.runner.list(ALL).map((t) => t.id);
  }

  // Reads a thread summary without forcing folder patch reads on untouched
  // archived threads (so flush error recovery and share checks never warm
  // patches across thousands of archived threads).
  private getThread(id: string): ThreadSummary {
    return this.deps.runner.peek ? this.deps.runner.peek(id) : this.deps.runner.get(id);
  }

  private seedFromCache(): void {
    this.seeded = false;
    const file = this.deps.cachePath;
    const url = this.deps.config.url;
    if (!file || !url) return;
    const c = loadSyncCache(file, { url, runnerId: this.runnerId, now: this.deps.clock.now() });
    if (!c) return;
    this.sent = new Map(Object.entries(c.threads));
    this.threadSchemas = new Map(Object.entries(c.threadSchemas ?? {}));
    this.heads = new Map(Object.entries(c.heads));
    // One that's here after all (handed back) isn't gone.
    const here = new Set(this.allIds());
    // Peers connect before the sync starts (main.ts), so the kept ones are
    // known by now.
    this.arrivedFrom.clear();
    for (const [id, seq] of this.heads) if (!here.has(id) && this.deps.elsewhere?.(id)) this.arrivedFrom.set(id, seq);
    for (const id of c.removed ?? []) {
      if (here.has(id)) continue;
      this.removed.add(id);
      this.removedFromFile.add(id);
    }
    if (c.projects) this.projectsSent = new Map(Object.entries(c.projects));
    if (c.accounts) this.accountsSent = new Map(Object.entries(c.accounts));
    if (c.apiVersion !== undefined) this.backendApiVersion = c.apiVersion;
    if (this.deps.config.full) this.catchUpBodies(c.bodies);
    this.fullAt = c.at;
    this.full = false;
    this.catchUpDue = true;
    this.seeded = true;
    this.deps.log.info('convex sync: comparing with what was sent last time', { threads: this.sent.size, index: Object.keys(c.index?.rows ?? {}).length });
  }

  private forgetSent(): void {
    this.deps.log.warn('this deployment has not seen this runner before: writing everything again', { url: this.deps.config.url });
    this.seeded = false;
    this.settleTimer?.cancel();
    this.settleTimer = undefined;
    this.settling = false;
    // Now, not at the next save: a restart before the full write finishes
    // would find the file valid and firstSeen no longer true, and the
    // deployment would stay empty.
    try {
      if (this.deps.cachePath) dropSyncCache(this.deps.cachePath);
    } catch (e) {
      this.deps.log.warn('could not drop what the mirror had', { error: String(e) });
    }
    this.cacheChanged = false;
    this.sent.clear();
    this.threadSchemas.clear();
    this.heads.clear();
    this.arrivedFrom.clear();
    this.lastWrite.clear();
    this.projectsSent = undefined;
    this.accountsSent = undefined;
    this.full = true;
    this.catchUpDue = false;
    for (const t of this.deps.runner.list(ALL)) this.mark(t);
    for (const name of ['projects', 'accounts'] as const) if (this.lists[name]) this.dirtyLists.add(name);
    this.index?.forgetSent();
    this.scheduleFlush();
  }

  private noteSent(): void {
    if (!this.deps.cachePath || !this.running) return;
    this.cacheChanged = true;
    if (this.cacheTimer) return;
    this.cacheTimer = this.deps.clock.setTimeout(() => {
      this.cacheTimer = undefined;
      this.saveCache();
    }, CACHE_SAVE_MS);
  }

  // Only once a full write has finished: before that, what's been sent isn't
  // all of what the mirror should have.
  private saveCache(): void {
    const file = this.deps.cachePath;
    const url = this.deps.config.url;
    if (!file || !url || !this.cacheChanged || this.full) return;
    this.cacheChanged = false;
    try {
      const index = this.index?.snapshot();
      const threadSchemas = keepUsedSchemas(this.sent.values(), this.threadSchemas);
      saveSyncCache(file, {
        v: 1,
        url,
        runnerId: this.runnerId,
        ...(this.backendApiVersion !== undefined ? { apiVersion: this.backendApiVersion } : {}),
        at: this.fullAt,
        threads: Object.fromEntries(this.sent),
        ...(threadSchemas ? { threadSchemas } : {}),
        // A thread still to come across keeps the head from before the
        // handover's gap, or a restart before it came would lose the gap
        // (Codex's review): its live messages since go again with it.
        heads: Object.fromEntries([...this.heads].map(([id, seq]) => [id, Math.min(seq, this.arrivedFrom.get(id) ?? seq)])),
        ...(this.removed.size || this.removing.size ? { removed: [...new Set([...this.removed, ...this.removing])] } : {}),
        ...(this.projectsSent ? { projects: Object.fromEntries(this.projectsSent) } : {}),
        ...(this.accountsSent ? { accounts: Object.fromEntries(this.accountsSent) } : {}),
        ...(index ? { index } : {}),
        ...(this.deps.config.full ? { bodies: this.bodyHeads() } : {}),
      });
    } catch (e) {
      this.deps.log.warn('could not save what the mirror has', { error: String(e) });
    }
  }

  // A thread the phone made has its row written before its command
  // finishes: the phone opens the thread as soon as it has the id, and a
  // row still waiting for the next flush (SYNC_COALESCE_MS) reads to it as
  // a deleted thread. If this write fails, the next flush tries again.
  private async writeRowNow(threadId: string): Promise<void> {
    const me = Symbol('writeRowNow');
    let failed = false;
    let row: ThreadDoc | undefined;
    const done = await this.rowTurn();
    try {
      if (this.deps.movedAway?.(threadId)) return;
      this.mark(this.getThread(threadId), true);
      const doc = this.dirty.get(threadId);
      if (!doc) return;
      const v = this.backendApiVersion ?? 0;
      row = forBackend(doc, v, this.deps.clock.now());
      // As a flush's batch is: a change while it's on its way is weighed
      // against this row, not the one before, or one back to that (a share
      // stopped again at once) was dropped as nothing new.
      this.writing.set(threadId, { digest: rowDigest(row, v).entry, by: me });
      this.linkOnItsWay(row);
      const left = this.noteSkipped('sync:upsertThreads', await this.post('mutation', 'sync:upsertThreads', { key: this.deps.key, threads: [row] }));
      // Left out (over what a runner key may write, its id's rows still
      // going): not written, so not what the mirror has (linkSent stays as
      // it was, and the thread's messages keep waiting if it's behind).
      // Codex's review, 8 Nov: a Stop sharing left out let messages through.
      if (left.includes(threadId)) {
        this.sent.delete(threadId);
        this.lastWrite.delete(threadId);
        this.noteSent();
        return;
      }
      this.recordSent(row, v);
      if (this.dirty.get(threadId) === doc) this.dirty.delete(threadId);
      this.written++;
      if (this.historiesDue) this.scheduleFlush();
    } catch (e) {
      // It may have landed all the same (an answer lost on the way back), so
      // what the mirror has is no longer known: the next mark writes, even a
      // change back to what was sent before (Stop sharing after a link).
      this.sent.delete(threadId);
      this.lastWrite.delete(threadId);
      this.linkUnsure(threadId, row);
      failed = true;
      this.deps.log.debug('new thread row not written yet', { threadId, error: String(e) });
    } finally {
      this.doneWriting(threadId, me);
      done();
    }
    // A change marked while it was on its way was weighed against it and may
    // have been dropped as the same: the thread as it is now goes with the
    // next flush (Codex's review, 7 Nov: Stop sharing from the phone failing
    // while a progress update came in left the link up).
    if (failed) {
      try {
        this.mark(this.getThread(threadId), true);
      } catch {
        // Gone meanwhile: its removal is queued.
      }
      this.scheduleFlush();
    }
  }

  private doneWriting(threadId: string, by: symbol): void {
    if (this.writing.get(threadId)?.by === by) this.writing.delete(threadId);
  }

  /** Waits for the threads-row writer before this one; call what it returns when done (twice is fine). */
  private async rowTurn(): Promise<() => void> {
    const before = this.rowQueue;
    let done!: () => void;
    this.rowQueue = new Promise<void>((r) => (done = r));
    await before;
    return done;
  }

  // A thread just shared has its pictures looked for; one no longer shared
  // has them dropped. At start every shared thread is looked through (what's
  // up already is skipped), and one shared then stopped while the runner
  // was off has its pictures dropped.
  private noteShared(t: ThreadSummary): void {
    const shared = t.share?.access === 'link';
    const was = this.sharedNow.get(t.id);
    this.sharedNow.set(t.id, shared);
    if (shared && !was) {
      this.imagesDue.add(t.id);
      this.imagesDrop.delete(t.id);
    } else if (!shared && (was || (was === undefined && t.share))) {
      this.imagesDue.delete(t.id);
      this.imagesDrop.add(t.id);
      this.imagesUp.delete(t.id);
      this.pendingImages = this.pendingImages.filter((i) => i.threadId !== t.id);
    }
  }

  // A plan's plan.proposed, by its itemId: from planSeqs, or looked for in
  // the events before its resolution (planSeqs keeps only the newest, and
  // not across a restart), a page at a time, up to PLAN_LOOKBACK events.
  private planEvent(threadId: string, itemId: string, before: number): PersistedEvent | undefined {
    try {
      const seq = this.planSeqs.get(`${threadId} ${itemId}`);
      if (seq !== undefined) {
        const found = this.deps.runner.events(threadId, { afterSeq: seq - 1, limit: 1 }).events[0];
        if (found?.type === 'plan.proposed' && found.itemId === itemId) return found;
      }
      let until = before;
      for (let read = 0; read < PLAN_LOOKBACK && until > 1; ) {
        const { events } = this.deps.runner.events(threadId, { beforeSeq: until, limit: 500 });
        if (!events.length) break;
        const found = events.findLast((p) => p.type === 'plan.proposed' && p.itemId === itemId);
        if (found) return found;
        read += events.length;
        if (events[0]!.seq >= until) break;
        until = events[0]!.seq;
      }
    } catch {
      // Not found: the row stays as it was.
    }
    return undefined;
  }

  // What the last turn ended with, while it's the last word (the thread is
  // idle, not archived, nothing sent since): its suggested follow-ups
  // (end_turn's `next`, for the phone's done card, sent only on a turn that
  // needs nothing) and another lab's review ledger (for another Mac's relay).
  // Read from the end of its log once per lastSeq.
  private lastEnd(t: ThreadSummary): { next?: string[]; nextPick?: 'one'; nextSuggested?: number; review?: LabReviewLedger; turn?: string } | undefined {
    if (t.status !== 'idle' || t.archivedAt) return undefined;
    const known = this.nexts.get(t.id);
    if (known && known.lastSeq === t.lastSeq) return known;
    let next: string[] | undefined;
    let nextPick: 'one' | undefined;
    let nextSuggested: number | undefined;
    let review: LabReviewLedger | undefined;
    let turn: string | undefined;
    try {
      const { events } = this.deps.runner.events(t.id, { beforeSeq: t.lastSeq + 1, limit: 20 });
      for (let i = events.length - 1; i >= 0; i--) {
        const e = events[i]!;
        if (e.type === 'turn.completed') {
          if (e.next?.length) {
            next = e.next;
            if (e.nextPick === 'one' && e.next.length > 1) {
              nextPick = 'one';
              if (typeof e.nextSuggested === 'number' && Number.isInteger(e.nextSuggested) && e.nextSuggested >= 0 && e.nextSuggested < e.next.length) {
                nextSuggested = e.nextSuggested;
              }
            }
          }
          if (e.review) review = e.review;
          // As message rows name it (toMessageDoc).
          if (e.turnId) turn = e.turnId.slice(0, 8);
          break;
        }
        // A message after the turn means it's no longer the last word.
        if (e.type === 'user.message' || e.type === 'turn.started') break;
      }
    } catch {
      return undefined;
    }
    const end = { lastSeq: t.lastSeq, next, nextPick, nextSuggested, review, turn };
    this.nexts.set(t.id, end);
    return end;
  }

  // The seq of the thread's first text message, read once from the start
  // of its log (a thread with no text yet is asked again next time).
  private earliestSeq(t: ThreadSummary): number | undefined {
    const known = this.earliest.get(t.id);
    if (typeof known === 'number') return known;
    if (known === null && t.lastSeq === 0) return undefined;
    let seq: number | undefined;
    try {
      const { events } = this.deps.runner.events(t.id, { afterSeq: 0, limit: 50 });
      seq = events.find((e) => e.type === 'user.message' || e.type === 'assistant.text')?.seq;
    } catch {
      return undefined;
    }
    this.earliest.set(t.id, seq ?? null);
    return seq;
  }

  // The whole list once per start (and always, to an older backend), then
  // only what changed: a turn moves its project's lastActivityAt, and
  // rewriting every project for that was most of the projects' reads.
  private async sendProjects(list: Project[], v: number): Promise<void> {
    const key = this.deps.key;
    const docs = list.map(toProjectDoc);
    const entry = (d: (typeof docs)[number]): [string, string, string] => {
      const { lastActivityAt, notes, ...rest } = d;
      return [digest(JSON.stringify(rest)), lastActivityAt ?? '', digest(notes)];
    };
    if (v < PROJECTS_DIFF_API_VERSION || !this.projectsSent) {
      await this.post('mutation', 'sync:setProjects', { key, runnerId: this.runnerId, projects: docs });
      this.projectsSent = v >= PROJECTS_DIFF_API_VERSION ? new Map(docs.map((d) => [d.id, entry(d)])) : undefined;
      this.noteSent();
      return;
    }
    const sent = this.projectsSent;
    const now = this.deps.clock.now();
    // A real change goes now; one that's only lastActivityAt moving goes at
    // most every PROJECT_ACTIVITY_MS, all together.
    const activityDue = now - this.projectActivityAt >= PROJECT_ACTIVITY_MS;
    let activityWaits = false;
    const changed = docs.filter((d) => {
      const [was, wasAt, wasNotes] = sent.get(d.id) ?? [];
      const [is, isAt, isNotes] = entry(d);
      if (was !== is || wasNotes !== isNotes) return true;
      if (wasAt === isAt) return false;
      if (activityDue) return true;
      activityWaits = true;
      return false;
    });
    const ids = new Set(docs.map((d) => d.id));
    const removed = [...sent.keys()].filter((id) => !ids.has(id));
    if (changed.length || removed.length) {
      // Notes the backend already has stay behind: they're most of a
      // project's bytes, and it would rewrite them.
      const apart = v >= NOTES_APART_API_VERSION;
      const projects = changed.map((d) => {
        if (!apart || sent.get(d.id)?.[2] !== entry(d)[2]) return d;
        const { notes: _n, ...rest } = d;
        return rest;
      });
      await this.post('mutation', 'sync:upsertProjects', { key, runnerId: this.runnerId, projects, removed });
      for (const d of changed) sent.set(d.id, entry(d));
      for (const id of removed) sent.delete(id);
      if (activityDue) this.projectActivityAt = now;
      this.noteSent();
    }
    if (activityWaits && !this.projectsTimer) {
      this.projectsTimer = this.deps.clock.setTimeout(() => {
        this.projectsTimer = undefined;
        this.dirtyLists.add('projects');
        this.scheduleFlush();
      }, Math.max(0, this.projectActivityAt + PROJECT_ACTIVITY_MS - now));
    }
  }

  // As projects: the whole list when the backend can't take less, or when
  // this is the first this runner knows of what it has; else what changed.
  // A reading's time isn't a change: Token Stats reads every few minutes
  // whether or not a window has moved, and nothing shows it from the mirror.
  // Nor is which source it came from, on its own.
  private async sendAccounts(list: Account[], v: number): Promise<void> {
    const key = this.deps.key;
    const docs = list.map((a) => toAccountDoc(a, v));
    const entry = (d: (typeof docs)[number]) => {
      const u = d.usage as Record<string, unknown> | undefined;
      if (!u) return digest(JSON.stringify(d));
      const { readAt: _readAt, source: _source, ...usage } = u;
      // Codex stamps the reset count on every poll too. Keep both times
      // in the actual payload when a count, expiry or other value changes.
      if (usage.resets) {
        const { readAt: _resetReadAt, ...resets } = usage.resets as Record<string, unknown>;
        usage.resets = resets;
      }
      return digest(JSON.stringify({ ...d, usage }));
    };
    const sent = this.accountsSent;
    const now = this.deps.clock.now();
    let copyWaits = Infinity;
    const changed = sent
      ? docs.filter((d) => {
          const id = d.id as string;
          const u = d.usage as { source?: string; blocked?: boolean } | undefined;
          if (sent.get(id) === entry(d)) {
            const heldOwn = this.accountCopyHeld.has(id) && u?.source !== 'shared';
            this.accountCopyHeld.delete(id);
            return heldOwn;
          }
          // Blocked goes at once: that's what a phone's picker most needs to know.
          if (u?.source !== 'shared' || u.blocked) {
            this.accountCopyHeld.delete(id);
            return true;
          }
          const due = (this.accountCopiedAt.get(id) ?? -Infinity) + USAGE_COPY_MS;
          if (now >= due) {
            this.accountCopiedAt.set(id, now);
            this.accountCopyHeld.delete(id);
            return true;
          }
          this.accountCopyHeld.add(id);
          copyWaits = Math.min(copyWaits, due);
          return false;
        })
      : docs;
    if (copyWaits !== Infinity && !this.accountsTimer) {
      this.accountsTimer = this.deps.clock.setTimeout(() => {
        this.accountsTimer = undefined;
        this.dirtyLists.add('accounts');
        this.scheduleFlush();
      }, Math.max(0, copyWaits - now));
    }
    const ids = new Set(docs.map((d) => d.id as string));
    const removed = sent ? [...sent.keys()].filter((id) => !ids.has(id)) : [];
    if (sent && !changed.length && !removed.length) return;
    const went = new Set(changed.map((d) => d.id as string));
    if (sent && v >= ACCOUNTS_DIFF_API_VERSION) await this.post('mutation', 'sync:upsertAccounts', { key, runnerId: this.runnerId, accounts: changed, removed });
    else await this.post('mutation', 'sync:setAccounts', { key, runnerId: this.runnerId, accounts: docs });
    // A copy still waiting stays different from what's remembered, so it goes when due.
    this.accountsSent = new Map(docs.filter((d) => !sent || went.has(d.id as string) || sent.has(d.id as string)).map((d) => [d.id as string, !sent || went.has(d.id as string) ? entry(d) : (sent.get(d.id as string) ?? entry(d))]));
    this.noteSent();
  }

  private scheduleFlush(): void {
    if (!this.running || this.flushTimer || this.holding) return;
    // Project pictures waiting (picturesDue) count too: one an upload
    // allowance held back goes once its pause is over, idle or not.
    const picturesWaiting = this.picturesDue && (this.backendApiVersion ?? 0) >= ICONS_API_VERSION && !this.picturesPaused();
    if (!picturesWaiting && !this.closedRetryDue && !this.bodies.length && !this.dirty.size && !this.removed.size && !this.messages.length && !this.dirtyLists.size && !this.full && !this.catchUpDue && !this.imagesDue.size && !this.imagesDrop.size && !this.pendingImages.length && !this.replyDue.size && !this.pendingReplyImages.length && !this.historiesDue && !this.sharesCheckDue()) return;
    const now = this.deps.clock.now();
    let delay = Math.max(0, this.lastFlushAt + SYNC_COALESCE_MS - now);
    if (this.retryAt !== undefined) delay = Math.max(delay, this.retryAt - now);
    this.flushTimer = this.deps.clock.setTimeout(() => {
      this.flushTimer = undefined;
      void this.flush();
    }, delay);
  }

  private async flush(): Promise<void> {
    if (this.flushing || !this.running) return;
    this.flushing = true;
    this.flushRuns++;
    const me = Symbol('flush');
    // The rows of a batch on its way when it failed: they may have landed.
    let unsure: string[] = [];
    // Before taking the rows, so none is older than one writeRowNow wrote.
    const rowsDone = await this.rowTurn();
    this.lastFlushAt = this.deps.clock.now();
    this.closedRetryDue = false;
    this.closedIds.clear();
    const docs = [...this.dirty.values()];
    // Not while settling: a thread the file says went may yet come across.
    // Nor one that moved away since it was marked removed: its row is the
    // other runner's now.
    for (const id of [...this.removed]) if (this.deps.movedAway?.(id)) this.forgetMoved(id);
    this.removing = new Set(this.settling ? [] : this.removed);
    let messages = this.messages.splice(0);
    const lists = [...this.dirtyLists];
    this.dirty.clear();
    if (!this.settling) this.removed.clear();
    this.dirtyLists.clear();
    const key = this.deps.key;
    const removedNow = new Set<string>();
    try {
      // What was written is what's remembered as sent, so a row whose
      // share or woke was held back from an older backend goes again once
      // it's new enough (sawBackend).
      const v = this.backendApiVersion ?? 0;
      for (let i = 0; i < docs.length; i += SYNC_BATCH) {
        // Not a thread that moved away since the flush began, as an earlier
        // batch was going up: its row is the other runner's now, and the
        // owner key's write would take it back (Codex's review, 19 Nov).
        const batch = docs.slice(i, i + SYNC_BATCH).filter((d) => !this.deps.movedAway?.(d.threadId)).map((d) => forBackend(d, v, this.deps.clock.now()));
        if (!batch.length) continue;
        for (const d of batch) {
          this.writing.set(d.threadId, { digest: rowDigest(d, v).entry, by: me });
          this.linkOnItsWay(d);
        }
        unsure = batch.map((d) => d.threadId);
        const left = await this.writeRows('sync:upsertThreads', 'threads', batch, (d) => d.threadId, { key });
        unsure = [];
        // A row left out isn't remembered as sent (nor in the cache kept
        // across starts), so its next change, or the next start, tries it again.
        for (const d of batch) {
          this.doneWriting(d.threadId, me);
          if (!left.has(d.threadId)) this.recordSent(d, v);
          else {
            this.sent.delete(d.threadId);
            this.lastWrite.delete(d.threadId);
            // Its id's old rows still going: tried again shortly, not only on its next change.
            if (this.closedIds.has(d.threadId)) this.closedRows.add(d.threadId);
            this.noteSent();
          }
        }
        this.written += batch.length;
      }
      rowsDone();
      if (this.removing.size) {
        const removed = [...this.removing];
        const ownRows = (this.backendApiVersion ?? 0) >= REMOVE_OWN_ROWS_API_VERSION;
        for (let i = 0; i < removed.length; i += 100) await this.post('mutation', 'sync:removeThreads', { key, threadIds: removed.slice(i, i + 100), ...(ownRows ? { runnerId: this.runnerId } : {}) });
        for (const id of removed) {
          removedNow.add(id);
          this.removing.delete(id);
          this.removedFromFile.delete(id);
          // Its messages went with it: one that turns up again gets its whole history.
          this.filledThreads().delete(id);
          this.linkSent.delete(id);
          this.heldForRow.delete(id);
        }
        this.noteSent();
      }
      for (const name of lists) {
        const list = this.lists[name];
        if (!list) continue;
        // A box sends no logins, projects or schedules: its key can't
        // (BOX_CALLS), and a refusal here would hold back its thread's
        // messages behind it, for ever. The service set its login.
        if (this.deps.box) continue;
        if (name === 'schedules' && this.deps.schedules?.inBackend()) continue;
        if (name === 'projects') {
          await this.sendProjects(list as Project[], v);
          continue;
        }
        if (name === 'accounts') {
          await this.sendAccounts(list as Account[], v);
          continue;
        }
        const rows = (list as Schedule[]).map(toScheduleDoc);
        try {
          await this.post('mutation', `sync:set${name[0]!.toUpperCase()}${name.slice(1)}`, { key, runnerId: this.runnerId, [name]: rows });
        } catch (e) {
          // setSchedules (mirroring a pre-API 9 schedules.json) is the main
          // key's only: a runner key's runner stops mirroring them, quietly,
          // rather than retrying the whole write for ever. Its scheduler
          // puts them in the backend itself once a heartbeat says it can.
          if (name !== 'schedules' || !forbiddenText(e)) throw e;
          this.deps.log.info('not mirroring schedules.json: this runner has a runner key, and its scheduler keeps them in the backend', { error: forbiddenText(e) });
          this.lists.schedules = undefined;
          this.schedulesRefused = true;
        }
      }
      // Projects' pictures: a box has no projects, and its key can't read them (BOX_CALLS).
      if (this.picturesDue && !this.deps.box && (this.backendApiVersion ?? 0) >= ICONS_API_VERSION) await this.sendPictures();
      if (this.full) {
        // And those finishing on the release before: their rows aren't stale.
        const keep = [...new Set([...this.allIds(), ...(this.deps.elsewhereIds?.() ?? [])])];
        // Not a box: its key can't prune (BOX_CALLS), and it has one thread,
        // which the backend keeps to that thread anyway (ownThreadOnly).
        if (!this.deps.box) await this.prune(key, keep);
        prependAll(messages, await this.catchUp());
        this.full = false;
        this.fullAt = this.deps.clock.now();
        this.noteSent();
      } else if (this.catchUpDue) {
        prependAll(messages, this.catchUpFromHeads());
        this.catchUpDue = false;
      }
      const arrived = this.arrivedFrom.size ? this.catchUpArrived() : { docs: [], ids: [] };
      prependAll(messages, arrived.docs);
      // What it finds is written with the next flush (scheduleFlush, below).
      if (this.sharesCheckDue()) await this.reconcileShares(key);
      this.historiesDue = false;
      const { docs: history, threadIds: filling } = this.histories();
      // A new thread's first messages are both live and its history: once
      // each. A plan's row sent again with its decision in the same flush as
      // the row itself gives the one kept its decision (Codex's review, 12
      // Nov: kept first, the decision was lost and the plan waited for ever).
      const seen = new Map<string, MessageDoc>();
      messages = [...history, ...messages].filter((m) => {
        const k = `${m.threadId}:${m.seq}`;
        const kept = seen.get(k);
        if (kept) {
          if (m.planDecision) kept.planDecision = m.planDecision;
          return false;
        }
        seen.set(k, m);
        return true;
      });
      const notFilled = await this.appendMessages(messages);
      // Their gap is up: until now a failed write (and a restart before the
      // retry) still needed the head from before it (Codex's review).
      for (const id of arrived.ids) if (!notFilled.has(id)) this.arrivedFrom.delete(id);
      this.markFilled(filling.filter((id) => !notFilled.has(id)));
      // A message left out of a closed id: its whole history goes again once
      // it opens (histories()), as messages after it may have gone up, and
      // catching up from the newest would never fill the gap.
      this.markUnfilled([...notFilled].filter((id) => this.closedIds.has(id)));
      if (v >= SHARE_API_VERSION) await this.sendShareImages();
      if (v >= REPLY_IMAGES_API_VERSION) await this.sendReplyImages();
      await this.sendBodies(v);
      this.lastSyncAt = this.deps.clock.now();
      this.backoffMs = 0;
      this.retryAt = undefined;
      if (this.lastError) {
        this.deps.log.info('convex sync is back', { url: this.deps.config.url });
        this.lastError = undefined;
        this.lastLogged = undefined;
      }
    } catch (e) {
      // Put back what didn't get written, unless a newer version arrived
      // meanwhile, and try again later; one log line per distinct error.
      // Not written after all: what's due is the thread as it is now, which may
      // have moved on from what failed, or back to what the mirror has. A thread
      // not here any more keeps its row as it was, for the retry.
      // Only this flush's: another writer's may be on its way (above).
      for (const d of docs) this.doneWriting(d.threadId, me);
      // A batch whose write failed may have landed all the same, so what the
      // mirror has of those is no longer known: each is written again as it
      // is now, even if that's back to what was sent before.
      for (const id of unsure) {
        this.sent.delete(id);
        this.lastWrite.delete(id);
        this.linkUnsure(id, docs.find((d) => d.threadId === id));
      }
      for (const d of docs) {
        try {
          this.mark(this.getThread(d.threadId), true);
        } catch {
          // Not one this flush took off the backend, or the retry would put it back.
          if (!removedNow.has(d.threadId) && !this.dirty.has(d.threadId)) {
            const vNow = this.backendApiVersion ?? 0;
            const r = forBackend(d, vNow, this.deps.clock.now());
            if (this.sent.get(d.threadId) !== rowDigest(r, vNow).entry) this.dirty.set(d.threadId, d);
          }
        }
      }
      for (const id of this.removing) this.removed.add(id);
      this.removing.clear();
      for (const name of lists) this.dirtyLists.add(name);
      const queued = new Set(this.messages.map((x) => `${x.threadId}:${x.seq}`));
      prependAll(this.messages, messages.filter((m) => !queued.has(`${m.threadId}:${m.seq}`)));
      this.flushFails++;
      this.backoffMs = this.backoffMs ? Math.min(this.backoffMs * 2, BACKOFF_MAX_MS) : BACKOFF_MIN_MS;
      this.retryAt = this.deps.clock.now() + this.backoffMs;
      this.lastError = String((e as Error)?.message ?? e);
      if (/\b(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENETDOWN|EADDRNOTAVAIL|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET)\b/i.test(this.lastError)) {
        this.deps.onNetworkError?.();
      }
      if (this.lastError !== this.lastLogged) {
        this.lastLogged = this.lastError;
        this.deps.log.warn('convex sync failed; will retry', { error: this.lastError, pending: this.dirty.size + this.removed.size + this.messages.length, retryInMs: this.backoffMs });
      }
    } finally {
      this.flushing = false;
      rowsDone();
    }
    this.scheduleFlush();
  }

  // Each project's picture to file storage, once per picture: the mirror
  // says what it has (sync:projectIcons, read once), and only a project
  // whose picture is new or changed is uploaded. A picture that can't be
  // read or drawn is skipped with a warning (the phone shows the symbol or
  // a letter) and tried again when the projects next change; a failed
  // upload throws, so the flush retries with the others.
  private async sendPictures(): Promise<void> {
    const key = this.deps.key;
    if (!this.pictures) {
      const rows = (await this.post('query', 'sync:projectIcons', { key, runnerId: this.runnerId })) as { projectId: string; picture: string }[] | null;
      this.pictures = new Map((rows ?? []).map((r) => [r.projectId, r.picture]));
    }
    const projects = this.lists.projects ?? [];
    for (const p of projects) {
      const image = p.icon?.image;
      if (!image) {
        this.pictures.delete(p.id); // setProjects has dropped it from the mirror
        continue;
      }
      const picture = pictureName(image.path);
      if (this.pictures.get(p.id) === picture) continue;
      let file: { bytes: Uint8Array; mediaType: string } | undefined;
      try {
        file = await phonePicture(image.path, image.mediaType);
      } catch (e) {
        this.deps.log.warn('project picture not sent', { projectId: p.id, path: image.path, error: String((e as Error)?.message ?? e) });
        continue;
      }
      if (this.picturesPaused()) return; // picturesDue stays: they go when the pause is over
      const sent = await this.picture('sync:setProjectIcon', `project ${p.id}`, async () => {
        const url = (await this.post('mutation', 'sync:iconUploadUrl', { key })) as string;
        const storageId = await this.upload(url, file.bytes, file.mediaType);
        await this.post('mutation', 'sync:setProjectIcon', { key, runnerId: this.runnerId, projectId: p.id, picture, storageId, mediaType: file.mediaType });
      });
      if (sent === 'later') return;
      this.pictures.set(p.id, picture);
      if (sent === 'dropped') continue;
      this.deps.log.info('project picture sent', { projectId: p.id, picture, bytes: file.bytes.byteLength });
    }
    const keep = new Set(projects.map((p) => p.id));
    for (const id of [...this.pictures.keys()]) if (!keep.has(id)) this.pictures.delete(id);
    this.picturesDue = false;
  }

  // Shared threads' pictures: drops for threads no longer shared, a look
  // through the whole history of each one just shared, then the uploads.
  // Each step is forgotten only once done, so a failure is picked up by
  // the flush's retry. A file that's gone or too big is skipped with a line
  // in the log; the page shows that picture's alt text, or nothing.
  private async sendShareImages(): Promise<void> {
    const key = this.deps.key;
    for (const threadId of [...this.imagesDrop]) {
      // Forgotten meanwhile (moved away while an earlier drop went): its
      // pictures are the other runner's now.
      if (!this.imagesDrop.has(threadId)) continue;
      await this.post('mutation', 'sync:dropShareImages', { key, threadId });
      this.imagesDrop.delete(threadId);
    }
    for (const threadId of [...this.imagesDue]) {
      let t: ThreadSummary;
      try {
        t = this.getThread(threadId);
      } catch {
        // Not here (yet): during a handover the draining runner's updates
        // come through for threads it still has. Forget it was seen, so
        // its update on coming across starts the look through again.
        this.imagesDue.delete(threadId);
        this.sharedNow.delete(threadId);
        continue;
      }
      const rows = (await this.post('query', 'sync:shareImages', { key, threadId })) as { seq: number; path: string }[] | null;
      this.imagesUp.set(threadId, new Set((rows ?? []).map((r) => `${r.seq} ${r.path}`)));
      this.pendingImages.push(...this.imagesOf(t).map((i) => ({ ...i, threadId })));
      this.imagesDue.delete(threadId);
    }
    while (this.pendingImages.length) {
      const img = this.pendingImages[0]!;
      const up = this.imagesUp.get(img.threadId) ?? new Set<string>();
      this.imagesUp.set(img.threadId, up);
      const id = `${img.seq} ${this.scrubber.safeText(img.path)}`;
      if (!up.has(id) && this.sharedNow.get(img.threadId)) {
        // Only real pictures from the thread's own places, typed by their
        // bytes: the page is public, and a path is only what the agent wrote.
        // Only from the thread's media folder: a path in Markdown is only
        // what the agent wrote (docs/protocol/runners.md, "Sharing").
        const file = readShareImage(img.path, this.deps.home ? paths.media(this.deps.home, img.threadId) : undefined);
        if ('skip' in file) {
          this.deps.log.warn('shared picture not sent', { threadId: img.threadId, path: img.path, why: file.skip });
        } else {
          if (this.picturesPaused()) return;
          const sent = await this.picture('sync:addShareImage', `${img.threadId} ${img.path}`, async () => {
            const url = (await this.post('mutation', 'sync:iconUploadUrl', { key })) as string;
            const { mediaType } = file;
            const storageId = await this.upload(url, file.bytes, mediaType);
            const { threadId, seq, path: file_, src } = img;
            const width = file.width ?? img.width;
            const height = file.height ?? img.height;
            this.pictureKept(await this.post('mutation', 'sync:addShareImage', { key, threadId, seq, path: file_, ...(src ? { src } : {}), storageId, mediaType, ...(width ? { width } : {}), ...(height ? { height } : {}) }));
          });
          // Still queued (this one stays first), for after the pause.
          if (sent === 'later') return;
        }
        up.add(id);
      }
      // By identity, not the first: a thread that moved away while this one
      // went up has had its own taken out of the queue (forgetMoved).
      const at = this.pendingImages.indexOf(img);
      if (at >= 0) this.pendingImages.splice(at, 1);
    }
  }

  // A draining runner's thread that isn't here yet has its folder there: a
  // relative pin, or a file of secrets it touched, needs it now.
  private cwdOf(threadId: string): string | undefined {
    return this.threadCwd(threadId);
  }

  // Threads in use that haven't been looked through since this runner
  // started. New pictures go up as they come; this catches ones from before
  // the backend took them and any lost in a restart. On every heartbeat, as
  // a handover brings threads across one at a time.
  private lookForReplyImages(): void {
    if ((this.backendApiVersion ?? 0) < REPLY_IMAGES_API_VERSION || !this.running) return;
    const since = this.deps.clock.now() - REPLY_IMAGES_LOOKBACK_MS;
    for (const t of this.deps.runner.list(ALL)) {
      if (this.replyScanned.has(t.id) || t.archivedAt || Date.parse(t.lastActivityAt) < since) continue;
      this.replyScanned.add(t.id);
      this.replyDue.add(t.id);
    }
    this.scheduleFlush();
  }

  // A few logs' worth of looking, then the uploads. Each picture goes once
  // per message. One that's gone, too big or not a picture is skipped with a
  // line in the log, and the phone says it's on the Mac; a failed upload
  // throws, so the flush retries from that picture.
  private async sendReplyImages(): Promise<void> {
    const key = this.deps.key;
    for (const threadId of [...this.replyDue].slice(0, REPLY_IMAGES_SCANS_PER_FLUSH)) {
      let found: ReplyImage[] = [];
      try {
        found = this.replyImagesOf(this.getThread(threadId));
      } catch {
        this.replyScanned.delete(threadId); // not here yet: a later heartbeat tries again
      }
      this.pendingReplyImages.push(...found.map((i) => ({ ...i, threadId })));
      this.replyDue.delete(threadId);
    }
    while (this.pendingReplyImages.length) {
      const { threadId, seq, path: file, src, pinned, read: readFrom, within, media } = this.pendingReplyImages[0]!;
      let up = this.replyUp.get(threadId);
      if (!up) {
        const rows = (await this.post('query', 'sync:replyImages', { key, threadId })) as { seq: number; path: string }[] | null;
        up = new Set((rows ?? []).map((r) => `${r.seq} ${r.path}`));
        this.replyUp.set(threadId, up);
      }
      const id = `${seq} ${this.scrubber.safeText(file)}`;
      if (!up.has(id)) {
        const read = readFrom && within ? (media ? readShareMedia : readShareImage)(readFrom, within) : readReplyImage(file);
        if ('skip' in read) {
          this.deps.log.debug('reply picture not sent', { threadId, path: file, why: read.skip });
        } else {
          if (this.picturesPaused()) return;
          const sent = await this.picture('sync:addReplyImage', `${threadId} ${file}`, async () => {
            const url = (await this.post('mutation', 'sync:iconUploadUrl', { key })) as string;
            // A page is stored as plain bytes: served as HTML, its URL would run it on the backend's origin.
            const storageId = await this.upload(url, read.bytes, read.mediaType === PAGE_TYPE ? 'application/octet-stream' : read.mediaType);
            const { mediaType, width, height } = read;
            this.pictureKept(await this.post('mutation', 'sync:addReplyImage', { key, threadId, seq, path: file, ...(src ? { src } : {}), ...(pinned ? { pinned } : {}), storageId, mediaType, ...(width ? { width } : {}), ...(height ? { height } : {}) }));
          });
          if (sent === 'later') return;
        }
        up.add(id);
      }
      this.pendingReplyImages.shift();
    }
  }

  // Live pages go up only to a backend that takes them.
  private livePages(): boolean {
    return (this.backendApiVersion ?? 0) >= LIVE_PAGES_API_VERSION;
  }

  private replyImagesOf(t: ThreadSummary): ReplyImage[] {
    const out: ReplyImage[] = [];
    const pages = this.livePages();
    let after = 0;
    while (t.lastSeq > after) {
      const { events } = this.deps.runner.events(t.id, { afterSeq: after, limit: BACKFILL_EVENTS });
      const next = events.at(-1)?.seq ?? after;
      if (next <= after) break;
      for (const e of events) if (e.seq > after) out.push(...replyImagesInEvent(e, t.cwd, undefined, pages));
      after = next;
    }
    return out;
  }

  // Every picture in a thread's history, read from its log a page at a time.
  private imagesOf(t: ThreadSummary): ShareImage[] {
    const out: ShareImage[] = [];
    let after = 0;
    while (t.lastSeq > after) {
      let events: PersistedEvent[];
      try {
        events = this.deps.runner.events(t.id, { afterSeq: after, limit: BACKFILL_EVENTS }).events;
      } catch {
        break;
      }
      const next = events.at(-1)?.seq ?? after;
      if (next <= after) break;
      for (const e of events) if (e.seq > after) out.push(...imagesInEvent(e));
      after = next;
    }
    return out;
  }

  // An assistant row with the buttons its text links, in the order it links
  // them. An id the thread has no button for is left off: the apps draw that
  // link as its title.
  private withButtons(m: MessageDoc): MessageDoc {
    if (m.role !== 'assistant' || !this.deps.runner.buttons || !m.text.includes('](button:')) return m;
    const ids = linkedButtonIds(m.text);
    if (!ids.length) return m;
    let all: ReplyButton[];
    try {
      all = this.deps.runner.buttons(m.threadId);
    } catch {
      return m;
    }
    // Only ones that start or send: a Run from a card's command (taken out
    // 14 Nov 2026) can still be in an older thread's list, and does nothing.
    const buttons = ids.map((id) => all.find((b) => b.id === id)).filter((b): b is ReplyButton => Boolean(b?.start || b?.send)).map(messageButton);
    const { buttons: _old, wokeBy: _w, pagedAt: _p, ...plain } = m;
    for (const b of buttons) this.rememberButtonRow(`${m.threadId} ${b.id}`, plain);
    return buttons.length ? { ...m, buttons } : m;
  }

  private rememberButtonRow(k: string, m: MessageDoc): void {
    this.buttonRows.delete(k);
    this.buttonRows.set(k, m);
    while (this.buttonRows.size > BUTTON_ROWS) this.buttonRows.delete(this.buttonRows.keys().next().value!);
  }

  // A button pressed (or failed): the row that links it goes up again with
  // its new state. Made, it has nothing to change, as the reply that links it
  // comes after. A row from before this start is looked for in the thread's
  // recent events, as a daily brief's buttons are pressed hours later.
  private onButton(threadId: string, b: ReplyButton): void {
    if (!b.pressed && !b.failed) return;
    if ((this.backendApiVersion ?? 0) < BUTTONS_API_VERSION) return;
    const k = `${threadId} ${b.id}`;
    let row = this.buttonRows.get(k);
    if (!row) {
      row = this.findButtonRow(threadId, b.id);
      if (!row) return;
    }
    this.messages.push(row);
    this.scheduleFlush();
  }

  private findButtonRow(threadId: string, buttonId: string): MessageDoc | undefined {
    const link = `](button:${buttonId})`;
    let before: number | undefined;
    let read = 0;
    const cuts = this.deps.runner.cuts?.(threadId) ?? [];
    while (read < BUTTON_SCAN_EVENTS) {
      let events: PersistedEvent[];
      try {
        events = this.deps.runner.events(threadId, { ...(before !== undefined ? { beforeSeq: before } : {}), limit: 500 }).events;
      } catch {
        return undefined;
      }
      if (!events.length) return undefined;
      for (let i = events.length - 1; i >= 0; i--) {
        const e = events[i]!;
        if (e.type !== 'assistant.text' || !e.text.includes(link) || cuts.some((c) => e.seq >= c.from && e.seq <= c.to)) continue;
        return toMessageDoc(threadId, e, this.scrubber.safeText);
      }
      read += events.length;
      const first = events[0]!.seq;
      if (before !== undefined && first >= before) return undefined;
      before = first;
      if (first <= 1) return undefined;
    }
    return undefined;
  }

  // The threads with a message left out, so their history isn't counted as up.
  private async appendMessages(all: MessageDoc[]): Promise<Set<string>> {
    const notFilled = new Set<string>();
    // None for a thread whose row is still shared by a link it isn't any
    // more (rowBehind), whichever way they came (a flush, a phone's page of
    // earlier ones): its whole history goes once the row is up.
    const behind = new Set<string>();
    all = all.filter((m) => {
      if (behind.has(m.threadId) || this.rowBehind(m.threadId)) {
        behind.add(m.threadId);
        return false;
      }
      return true;
    });
    if (behind.size) {
      this.holdForRow([...behind]);
      for (const id of behind) notFilled.add(id);
    }
    // A backend from before API 2 can't take tool rows; it's deployed before
    // the runner, so this only matters when that deploy was skipped.
    const v = this.backendApiVersion;
    let messages = v !== undefined && v < 2 ? all.filter((m) => m.role !== 'tool') : all;
    // Nor a login's note before API 78: the validator refuses the role, and
    // the whole batch with it.
    // Kept for when it does (sawBackend): the rows after it go up meanwhile
    // and take the thread's head past it, so nothing else would send it
    // again (Codex's review, 13 Nov).
    if (v === undefined || v < LOGIN_NOTES_API_VERSION) {
      const notes = messages.filter((m) => m.role === 'note');
      if (notes.length) {
        this.heldNotes.push(...notes);
        if (this.heldNotes.length > HELD_NOTES) this.heldNotes.splice(0, this.heldNotes.length - HELD_NOTES);
        messages = messages.filter((m) => m.role !== 'note');
      }
    }
    // Before API 14 the validator has no `summary`; the bullets go as text.
    if (v === undefined || v < ASKS_API_VERSION) messages = messages.map((m) => (m.summary ? (({ summary, ...rest }) => rest)(m) : m));
    if (v === undefined || v < TURNS_API_VERSION) messages = messages.map((m) => (m.turn ? (({ turn, ...rest }) => rest)(m) : m));
    if (v === undefined || v < WOKE_BY_API_VERSION) messages = messages.map((m) => (m.wokeBy ? (({ wokeBy, ...rest }) => rest)(m) : m));
    // Before API 72 a plan goes as an ordinary reply, still readable whole.
    if (v === undefined || v < PLAN_API_VERSION) messages = messages.map((m) => (m.plan ? (({ plan, ...rest }) => rest)(m) : m));
    // Before API 76 a plan's row says nothing of what became of it.
    if (v === undefined || v < RELAY_CARDS_API_VERSION) messages = messages.map((m) => (m.planDecision ? (({ planDecision, ...rest }) => rest)(m) : m));
    // Before API 87 the validator has no `pictures`; the count line still says them.
    if (v === undefined || v < MESSAGE_PICTURES_API_VERSION) messages = messages.map((m) => (m.pictures ? (({ pictures, ...rest }) => rest)(m) : m));
    // Before API 89 the validator has no `answers`; the text still says them.
    if (v === undefined || v < MESSAGE_ANSWERS_API_VERSION) messages = messages.map((m) => (m.answers ? (({ answers, ...rest }) => rest)(m) : m));
    // Before API 98 the validator has no `wakeReason`; the note just has no header.
    if (v === undefined || v < MESSAGE_WAKE_REASON_API_VERSION) messages = messages.map((m) => (m.wakeReason ? (({ wakeReason, ...rest }) => rest)(m) : m));
    // Before API 148 the validator has no `noteCard`; the apps draw a plain pill.
    if (v === undefined || v < NOTE_CARD_API_VERSION) messages = messages.map((m) => (m.noteCard ? (({ noteCard, ...rest }) => rest)(m) : m));
    // Before API 165 it has no `full` (the apps' box shows the whole note)
    // and no kind `model`.
    else if (v < NOTE_CARD_FULL_API_VERSION) messages = messages.map((m) => (m.noteCard ? { ...m, noteCard: beforeFull(m.noteCard) } : m));
    // Before API 167 the validator has no `startedThreadId`; the note doesn't link.
    if (v === undefined || v < STARTED_THREAD_API_VERSION) messages = messages.map((m) => (m.startedThreadId ? (({ startedThreadId, ...rest }) => rest)(m) : m));
    // Before API 173 it has no `reply`; the message's words still say it.
    if (v === undefined || v < KEEP_WAITING_API_VERSION) messages = messages.map((m) => (m.reply ? (({ reply, ...rest }) => rest)(m) : m));
    // The buttons' state as it is now, not when the row was made: a press
    // while the row waited would otherwise go up stale.
    if (v !== undefined && v >= BUTTONS_API_VERSION) messages = messages.map((m) => this.withButtons(m));
    for (let i = 0; i < messages.length; i += MESSAGE_BATCH) {
      const batch = messages.slice(i, i + MESSAGE_BATCH);
      const left = await this.writeRows('sync:appendMessages', 'messages', batch, (m) => `${m.threadId}:${m.seq}`, { key: this.deps.key });
      this.messagesWritten += batch.length - left.size;
      // A message left out isn't sent: its thread's head stops before it, so
      // the next start sends it (and what follows) again.
      const stop = new Map<string, number>();
      for (const id of left) {
        const at = id.lastIndexOf(':');
        const threadId = id.slice(0, at);
        const seq = Number(id.slice(at + 1));
        stop.set(threadId, Math.min(stop.get(threadId) ?? Infinity, seq));
        notFilled.add(threadId);
      }
      for (const m of batch) if (m.seq < (stop.get(m.threadId) ?? Infinity) && m.seq > (this.heads.get(m.threadId) ?? 0)) this.heads.set(m.threadId, m.seq);
      this.noteSent();
    }
    return notFilled;
  }

  // At start, what's newer than the mirror's newest message, for threads
  // whose whole history is already up (the others are histories()' job).
  private async catchUp(): Promise<MessageDoc[]> {
    const filled = this.filledThreads();
    if (!filled.size) return [];
    const heads = (await this.listPages('sync:messageHeads', { key: this.deps.key, runnerId: this.runnerId })) as { threadId: string; lastSeq: number }[] | null;
    const have = new Map((heads ?? []).map((h) => [h.threadId, h.lastSeq]));
    const listed = this.deps.runner.list(ALL);
    const lastSeqs = new Map(listed.map((t) => [t.id, t.lastSeq]));
    for (const [id, seq] of have) {
      // Past its own log (sendFrom): not this runner's, so no head of it.
      if (seq > (lastSeqs.get(id) ?? Infinity)) continue;
      if (seq > (this.heads.get(id) ?? 0)) this.heads.set(id, seq);
    }
    const out: MessageDoc[] = [];
    for (const t of listed) {
      if (filled.has(t.id)) appendAll(out, this.messagesAfter(t, sendFrom(t, have.get(t.id))));
    }
    return out;
  }

  // The same, from what the last start noted (sync-cache.ts), so a start
  // doesn't read a row and a message per thread to find it out.
  private catchUpFromHeads(): MessageDoc[] {
    const filled = this.filledThreads();
    const out: MessageDoc[] = [];
    for (const t of this.deps.runner.list(ALL)) {
      if (!filled.has(t.id)) continue;
      const from = sendFrom(t, this.heads.get(t.id));
      // One noted past its own log goes, so the next start doesn't trust it either.
      if (from === 0) this.heads.delete(t.id);
      appendAll(out, this.messagesAfter(t, from));
    }
    return out;
  }

  // The kept threads (arrivedFrom) that have come across since: what's
  // after the head the release before left, and which threads that's for
  // (forgotten by flush once it's written). One still on that release
  // waits; one gone from both (deleted there) is forgotten.
  private catchUpArrived(): { docs: MessageDoc[]; ids: string[] } {
    const filled = this.filledThreads();
    const docs: MessageDoc[] = [];
    const ids: string[] = [];
    for (const [id, from] of [...this.arrivedFrom]) {
      if (this.deps.elsewhere?.(id)) continue;
      let t: ThreadSummary;
      try {
        t = this.getThread(id);
      } catch {
        this.arrivedFrom.delete(id);
        continue;
      }
      // One whose whole history isn't up yet is histories()' job.
      if (!filled.has(id)) {
        this.arrivedFrom.delete(id);
        continue;
      }
      // A log that can't be read whole now is tried again with the next
      // flush: what part of it came back mustn't retire the head (Codex's
      // review).
      const got = this.messagesAfter(t, from, true);
      if (!got) continue;
      appendAll(docs, got);
      ids.push(id);
    }
    return { docs, ids };
  }

  // Each thread's whole history goes up once per deployment (text and tool
  // rows; until backend API 2 only the newest 20 text messages did), and
  // statePath records which threads are done. Checked on every flush rather
  // than only at start: a restart hands threads over from the old runner one
  // at a time, and one that wasn't here yet at start (or whose log couldn't
  // be read) is caught on a later flush. Writing a message twice is harmless.
  private histories(): { docs: MessageDoc[]; threadIds: string[] } {
    const filled = this.filledThreads();
    const docs: MessageDoc[] = [];
    const threadIds: string[] = [];
    let targets: ThreadSummary[];
    if (this.deps.runner.ids) {
      const ids = this.deps.runner.ids().filter((id) => !filled.has(id) && !this.closedHistories.has(id) && !this.heldForRow.has(id));
      if (!ids.length) return { docs, threadIds };
      targets = ids
        .map((id) => this.getThread(id))
        .sort((a, b) => (a.lastActivityAt < b.lastActivityAt ? 1 : a.lastActivityAt > b.lastActivityAt ? -1 : 0));
    } else {
      targets = this.deps.runner.list(ALL).filter((t) => !filled.has(t.id) && !this.closedHistories.has(t.id) && !this.heldForRow.has(t.id));
    }
    for (const t of targets) {
      const got = this.messagesAfter(t, 0, true);
      if (!got) continue;
      appendAll(docs, got);
      threadIds.push(t.id);
    }
    return { docs, threadIds };
  }

  // A thread's messages after a seq, read from its log a page at a time.
  // With strict, undefined when the log can't be read (so it isn't counted
  // as done); otherwise what could be read.
  private messagesAfter(t: ThreadSummary, after: number, strict: true): MessageDoc[] | undefined;
  private messagesAfter(t: ThreadSummary, after: number): MessageDoc[];
  private messagesAfter(t: ThreadSummary, after: number, strict = false): MessageDoc[] | undefined {
    // An archived thread's folder isn't watched, but its history still goes up.
    if (t.lastSeq > after) this.scrubber.known.noteFolder(t.cwd, true);
    const out: MessageDoc[] = [];
    const woke = new WokeRows();
    // Where each plan's row is in out, by itemId, for its plan.resolved.
    const plans = new Map<string, number>();
    while (t.lastSeq > after) {
      let events: PersistedEvent[];
      try {
        events = this.deps.runner.events(t.id, { afterSeq: after, limit: BACKFILL_EVENTS }).events;
      } catch {
        return strict ? undefined : out;
      }
      // Stops if a page doesn't move forward, so a log that disagrees with
      // the summary's lastSeq can't loop forever.
      const next = events.at(-1)?.seq ?? after;
      if (next <= after) break;
      const cuts = this.deps.runner.cuts?.(t.id) ?? [];
      for (const e of events) {
        if (e.seq <= after || cuts.some((c) => e.seq >= c.from && e.seq <= c.to)) continue;
        woke.see(e);
        // What became of a plan goes on its row (onEvent says why): the row
        // here if it's in this read, else that row sent again.
        if (e.type === 'plan.resolved') {
          const at = plans.get(e.itemId);
          if (at !== undefined) out[at] = { ...out[at]!, planDecision: e.decision };
          else {
            const plan = this.planEvent(t.id, e.itemId, e.seq);
            const row = plan && toMessageDoc(t.id, plan, this.scrubber.safeText);
            if (row) out.push({ ...row, planDecision: e.decision });
          }
          continue;
        }
        const m = toMessageDoc(t.id, e, this.scrubber.safeText);
        if (m && e.type === 'plan.proposed') plans.set(e.itemId, out.length);
        if (m) out.push(woke.take(m, e));
      }
      after = next;
    }
    return out;
  }

  // Which threads' whole history is up on this deployment, from statePath
  // ({ histories: { [url]: threadId[] } }); kept in memory once read.
  private filled?: Set<string>;

  private filledThreads(): Set<string> {
    if (this.filled) return this.filled;
    let ids: string[] = [];
    if (this.deps.statePath) {
      try {
        const state = JSON.parse(fs.readFileSync(this.deps.statePath, 'utf8')) as { histories?: Record<string, string[]> };
        ids = state.histories?.[this.deps.config.url ?? ''] ?? [];
      } catch {
        // none yet
      }
    }
    this.filled = new Set(ids);
    return this.filled;
  }

  // After the append that carried them went through.
  private markFilled(threadIds: string[]): void {
    if (!threadIds.length) return;
    const filled = this.filledThreads();
    for (const id of threadIds) filled.add(id);
    this.saveFilled();
  }

  // Messages held back for a row still on its way (rowBehind): the thread's
  // whole history goes again once it's up, rather than keeping them here.
  private holdForRow(threadIds: string[]): void {
    if (!threadIds.length) return;
    const filled = this.filledThreads();
    let had = false;
    for (const id of threadIds) {
      this.heldForRow.add(id);
      if (filled.delete(id)) had = true;
    }
    if (had) this.saveFilled();
    this.deps.log.info('convex sync: messages wait for their thread\'s share link to be written', { threads: threadIds.length });
    this.armRowRetry();
  }

  private armRowRetry(): void {
    if (this.rowRetryTimer || !this.heldForRow.size || !this.running) return;
    this.rowRetryTimer = this.deps.clock.setTimeout(() => {
      this.rowRetryTimer = undefined;
      for (const id of this.heldForRow) {
        let t: ThreadSummary;
        try {
          t = this.getThread(id);
        } catch {
          continue; // its removal is queued
        }
        this.sent.delete(id);
        this.lastWrite.delete(id);
        this.mark(t, true);
      }
      this.scheduleFlush();
      this.armRowRetry();
    }, ROW_RETRY_MS);
  }

  private markUnfilled(threadIds: string[]): void {
    const filled = this.filledThreads();
    const had = threadIds.filter((id) => filled.delete(id));
    for (const id of threadIds) this.closedHistories.add(id);
    // The timer the closed answer set may have fired already, in a long flush.
    if (threadIds.length) this.retryClosedLater();
    if (had.length) this.saveFilled();
  }

  private saveFilled(): void {
    const filled = this.filledThreads();
    if (!this.deps.statePath) return;
    try {
      let state: { histories?: Record<string, string[]> } = {};
      try {
        state = JSON.parse(fs.readFileSync(this.deps.statePath, 'utf8'));
      } catch {
        // first write
      }
      // Only threads that still exist, so the file doesn't grow for ever.
      const live = new Set(this.allIds());
      const histories = { ...(state.histories ?? {}), [this.deps.config.url ?? '']: [...filled].filter((id) => live.has(id)) };
      atomicWriteFileSync(this.deps.statePath, JSON.stringify({ histories }, null, 2) + '\n');
    } catch (e) {
      this.deps.log.warn('could not record which histories are up', { error: String(e) });
    }
  }

  // Sends presence when it changes (and once at start); a failed send is
  // tried again on the next check.
  private async checkPresence(): Promise<void> {
    if (!this.running || !this.deps.presence) return;
    let atMac: boolean;
    try {
      atMac = await this.deps.presence();
    } catch {
      atMac = false;
    }
    // Stopped while the check ran (ioreg can take seconds on a busy Mac).
    if (!this.running) return;
    if (atMac !== this.sentAtMac) {
      void this.post('mutation', 'sync:setPresence', { key: this.deps.key, runnerId: this.runnerId, atMac }).then(
        () => {
          this.sentAtMac = atMac;
        },
        (e) => this.deps.log.debug('convex presence failed', { error: String(e) }),
      );
    }
    this.presenceTimer = this.deps.clock.setTimeout(() => void this.checkPresence(), PRESENCE_MS);
  }

  // The Tasks badge and "Agent finished" list last sent, and a heartbeat
  // brought forward when a task change moves either, so the phone follows in
  // seconds, not a minute (docs/protocol/task-workspace.md, "The Tasks badge").
  private sentBadge = '';
  private badgeTimer?: TimerHandle;

  taskBadgeChanged(): void {
    if (!this.running || this.badgeTimer || (this.backendApiVersion ?? 0) < TASK_BADGE_API_VERSION) return;
    this.badgeTimer = this.deps.clock.setTimeout(() => {
      this.badgeTimer = undefined;
      if (!this.running || this.taskNewsNow() === this.sentBadge) return;
      this.heartbeatTimer?.cancel();
      this.heartbeat();
    }, 2000);
  }

  private badgeNow(): { count: number; tone: 'amber' | 'red' } | undefined {
    return (this.backendApiVersion ?? 0) >= TASK_BADGE_API_VERSION && this.deps.taskWorkspace?.() ? this.deps.taskBadge?.() : undefined;
  }

  // The saved views' badges (API 164), from the synced list once heard.
  private badgesNow(): TaskBadgeCount[] | undefined {
    if ((this.backendApiVersion ?? 0) < TASK_BADGES_API_VERSION || !this.deps.taskWorkspace?.()) return undefined;
    return this.deps.taskBadges?.(this.userPrefsHeard ? this.userPrefsVal?.taskViews : undefined);
  }

  // What each thread was last doing as a task's status sees it: a move
  // (to needing the user, or running) can move a badge that counts by status.
  private lastLive = new Map<string, ThreadLive | undefined>();

  private threadLiveMoved(threadId: string, state: ThreadSummary['waitState']): void {
    if ((this.backendApiVersion ?? 0) < TASK_BADGES_API_VERSION || !this.deps.taskBadges) return;
    const live = threadLive(state);
    if (this.lastLive.has(threadId) && this.lastLive.get(threadId) === live) return;
    this.lastLive.set(threadId, live);
    this.taskBadgeChanged();
  }

  private agentFinishedNow(): { taskId: string; threadId: string }[] {
    return (this.backendApiVersion ?? 0) >= AGENT_FINISHED_API_VERSION && this.deps.taskWorkspace?.() ? (this.deps.doneTasks?.agentFinished?.() ?? []) : [];
  }

  // What the heartbeat says about tasks, to tell when it has moved.
  private taskNewsNow(badge = this.badgeNow(), finished = this.agentFinishedNow(), badges = this.badgesNow()): string {
    return JSON.stringify([badge ?? null, finished, badges ?? null]);
  }

  private heartbeat(): void {
    if (!this.running) return;
    this.scrubber.known.refreshIfDue();
    // Git's errors and commit subjects, so through the scrubber like the rest.
    const problem = (this.backendApiVersion ?? 0) >= FOLLOW_PROBLEM_API_VERSION ? this.deps.followProblem?.() : undefined;
    const followProblem = problem ? { followProblem: this.scrubber.safeText(problem) } : {};
    const failure = this.reportsUpdates() ? this.deps.updateFailed?.() : undefined;
    const updateFailed = failure
      ? {
          updateFailed: {
            kind: failure.kind,
            commit: failure.commit,
            subject: this.scrubber.safeText(failure.subject).slice(0, 300),
            error: this.scrubber.safeText(failure.error).slice(0, 2000),
            logFile: this.scrubber.safeText(failure.logFile).slice(0, 300),
          },
        }
      : {};
    const runner = {
      runnerId: this.runnerId,
      name: this.name,
      version: this.deps.version,
      ...(this.deps.release ? { release: this.deps.release } : {}),
      startedAt: this.deps.startedAt,
      draining: false,
      threadCount: this.allIds().length,
      ...((this.backendApiVersion ?? 0) >= INDEX_POOL_API_VERSION && this.deps.runner.listPools
        ? {
            usagePools: this.deps.runner.listPools().pools.map(({ id, title, accountIds, backup, folders }) => ({
              id,
              title,
              accountIds,
              ...((this.backendApiVersion ?? 0) >= POOL_BACKUPS_API_VERSION && backup ? { backup } : {}),
              ...((this.backendApiVersion ?? 0) >= POOL_FOLDER_KEPT_API_VERSION && folders?.length ? { folderKept: true } : {}),
            })),
          }
        : {}),
      ...((this.backendApiVersion ?? 0) >= MOBILE_PICKER_API_VERSION && this.deps.runner.defaults
        ? (() => {
            const d = this.deps.runner.defaults!();
            const has = d.poolId || d.accountId || (d.models && Object.keys(d.models).length) || (d.efforts && Object.keys(d.efforts).length);
            return has ? { defaults: d } : {};
          })()
        : {}),
      ...(this.deps.config.icon && (this.backendApiVersion ?? 0) >= RUNNER_ICON_API_VERSION ? { icon: this.deps.config.icon } : {}),
      ...(this.stats?.pressure && (this.backendApiVersion ?? 0) >= RUNNER_STATS_API_VERSION ? { pressure: this.stats.pressure } : {}),
      ...((this.backendApiVersion ?? 0) >= TASK_WORKSPACE_API_VERSION && this.deps.taskWorkspace?.() ? {taskWorkspace:true} : {}),
      // The website offers saved views in words only to a runner that says so.
      ...((this.backendApiVersion ?? 0) >= PARSE_VIEW_API_VERSION && this.deps.taskWorkspace?.() && this.deps.commands?.parseView ? { parseView: true } : {}),
      ...((this.backendApiVersion ?? 0) >= PR_STATES_API_VERSION && this.deps.commands?.prStates ? { prStates: true } : {}),
      ...((this.backendApiVersion ?? 0) >= ASK_TASK_API_VERSION && this.deps.taskWorkspace?.() && this.deps.commands?.askTask ? { askTask: true } : {}),
      ...(() => {
        const badge = this.badgeNow();
        const finished = this.agentFinishedNow();
        const badges = this.badgesNow();
        this.sentBadge = this.taskNewsNow(badge, finished, badges);
        return { ...(badge ? { taskBadge: badge } : {}), ...(finished.length ? { agentFinished: finished } : {}), ...(badges ? { taskBadges: badges } : {}) };
      })(),
      ...followProblem,
      ...updateFailed,
      // A box's machine (boxes.ts exchange's machineId): a box's backend is
      // always new enough, and only a box sends it.
      ...(this.deps.box?.machineId ? { machineId: this.deps.box.machineId } : {}),
    };
    const sentAt = performance.now();
    void this.post('mutation', 'sync:heartbeat', { key: this.deps.key, runner, ...(this.deps.box?.held?.() ? { held: true } : {}) }).then(
      (r) => {
        const boxState = (r as { box?: { state?: unknown } } | null)?.box?.state;
        if (typeof boxState === 'string') this.deps.box?.heard?.(boxState, sentAt);
        if (!this.backendHeard && this.startupHeartbeatRetryMs > 1000) this.deps.log.info('convex startup heartbeat recovered');
        this.sawBackend(r);
        this.cloudIdleMs = cloudDelay(this.deps.cloudMachineId, (r as { cloudIdle?: unknown } | null)?.cloudIdle);
        // A start whose first flush went before a heartbeat said the
        // backend can list the shared rows checks them now.
        if (this.sharesCheckDue()) this.scheduleFlush();
        this.keyRejected = false;
        this.ownerKeyRotating = (r as { ownerKeyRotating?: unknown } | null)?.ownerKeyRotating === true;
        this.pushOff = (r as { pushOff?: unknown } | null)?.pushOff === true;
        this.notePushFailing(asPushFailing((r as { pushFailing?: unknown } | null)?.pushFailing));
        this.lookForReplyImages();
        this.retryCommands();
        if ((this.backendApiVersion ?? 0) >= SCHEDULES_API_VERSION && this.running) void this.deps.schedules?.attach(this.scheduleBackend());
        if ((this.backendApiVersion ?? 0) >= SHARED_POOLS_API_VERSION && this.running) this.deps.pools?.attach(this.poolBackend());
        if ((this.backendApiVersion ?? 0) >= MEMORY_API_VERSION && this.running) this.deps.memory?.attach(this.memoryBackend());
        if ((this.backendApiVersion ?? 0) >= SHARED_USAGE_API_VERSION && this.running) this.followSharedUsage();
        if ((this.backendApiVersion ?? 0) >= THREAD_INDEX_API_VERSION && this.running) this.index?.start();
        if ((this.backendApiVersion ?? 0) >= RUNNER_STATS_API_VERSION && this.running) this.startStats();
      },
      (e) => {
        // A box's key turned down: superseded, said once already (boxSuperseded).
        if (this.superseded) return;
        // A key that isn't this runner's (runner.json's sync.runnerId isn't
        // the one `tb runner add` made it for) fails every heartbeat: said
        // once, loudly, as nothing else here would show it.
        if (keyRejected(e)) this.onKeyRejected();
        const refused = forbiddenText(e);
        // Forbidden too: a runner moved onto its own key while the main key
        // still works has its main-key heartbeat refused that way.
        if (refused || this.keyRejected) this.restartIfNewKey();
        if (refused && refused !== this.heartbeatRefused) this.deps.log.warn('convex heartbeat refused: this runner key is for another runner', { error: refused, runnerId: this.runnerId });
        else if (!refused && !this.keyRejected) this.deps.log.debug('convex heartbeat failed', { error: String(e) });
        this.heartbeatRefused = refused;
        // The version from the file may be why: a heartbeat with a field an
        // older backend's validator refuses can never learn better. Going
        // back to assuming nothing is what a start without the file does.
        // Only that: while a network blip lasted, this would leave `turn` and
        // the like off message rows, and they're never written again.
        if (!this.backendHeard && /validat/i.test(String(e))) this.backendApiVersion = undefined;
        // Schedules and the other runners' index wait for this handshake.
        // A single failed request at startup used to leave them unavailable
        // for a whole minute, even after the connection had recovered.
        if (this.running && !this.backendHeard && !this.keyRejected && !refused && !refusedForGood(e) && !retryLater(e)) {
          if (this.startupHeartbeatRetryMs === 1000) this.deps.log.info('convex startup heartbeat failed; retrying', { error: String(e) });
          this.heartbeatTimer?.cancel();
          this.heartbeatTimer = this.deps.clock.setTimeout(() => this.heartbeat(), this.startupHeartbeatRetryMs);
          this.startupHeartbeatRetryMs = Math.min(this.startupHeartbeatRetryMs * 2, HEARTBEAT_MS);
        }
      },
    );
    if (this.deps.clock.now() - this.sharesCheckedAt >= SHARE_RECONCILE_MS && !this.sharesDue) {
      this.sharesDue = true;
      this.scheduleFlush();
    }
    this.heartbeatTimer = this.deps.clock.setTimeout(() => this.heartbeat(), HEARTBEAT_MS);
  }

  // Box mode: the box key was turned down, which only happens once a newer
  // box for the thread has traded its boot token (or the box was lost,
  // failed or archived). This box must stop at once, not try again: the
  // runner stops its CLI and exits (main.ts), so the provider's machine
  // stops and the service cleans it up.
  private boxSuperseded(): void {
    if (this.superseded) return;
    this.superseded = true;
    this.deps.log.warn("convex turned down this box's key (its thread was archived, or a newer box has it), so this one stops", { runnerId: this.runnerId });
    this.heartbeatTimer?.cancel();
    this.deps.box?.superseded();
  }

  /**
   * After a pause the process didn't see (clock-jump.ts): a new websocket
   * at once, every live subscription on it, and a heartbeat now rather
   * than at the next minute.
   */
  reconnectNow(reason: string): void {
    if (!this.running || this.superseded) return;
    this.deps.log.info('convex reconnecting', { reason });
    this.subscriber?.reconnect?.();
    this.heartbeatTimer?.cancel();
    this.heartbeat();
  }

  // The backend turned the key down. Said once (an error in the log, which
  // reaches Sentry from a real install, and a notice for the app), not a
  // warning a minute. Then, as for a forbidden heartbeat: if
  // secrets/convex-key now holds another key (tb runner add wrote one over
  // ssh), restart onto it, as the key is read at start and nobody may be
  // at that Mac to restart it.
  private onKeyRejected(): void {
    if (!this.keyRejected) {
      this.keyRejected = true;
      this.deps.log.error('convex turned down this runner\'s key', { runnerId: this.runnerId });
      this.deps.notice?.('error', KEY_REJECTED);
    }
  }

  // Said once per failing run (a new `since`), as a warning in the log and
  // a notice for the app, not every minute's heartbeat; and once when it
  // clears.
  private notePushFailing(p: PushFailing | undefined): void {
    const was = this.pushFailing;
    this.pushFailing = p;
    if (p && p.since !== was?.since) {
      this.deps.log.warn('phone notifications are failing', { failure: p.failure, failed: p.failed, via: p.via });
      this.deps.notice?.('warning', pushFailingText(p));
    } else if (!p && was) this.deps.log.info('phone notifications are getting through again');
  }

  private restartIfNewKey(): void {
    let now: string | undefined;
    try {
      now = this.deps.readKey?.();
    } catch {
      return;
    }
    if (now && now !== this.deps.key && !this.restartAsked) {
      this.restartAsked = true;
      this.deps.log.info('restarting onto the new key in secrets/convex-key', { runnerId: this.runnerId });
      this.deps.restart?.('new convex key');
    }
  }

  /** Other runners' threads as last heard, for relay.ts. */
  remoteNow(): RemoteThreads {
    return this.index?.current() ?? { runners: [], threads: [] };
  }

  /**
   * What project-tasks-store.ts follows and writes project tasks with: any
   * runner key, for this runner's own projects. Undefined with sync off,
   * before the backend says its version, or before PROJECT_TASKS_API_VERSION.
   */
  tasksSource(): { post: Post; subscribe: Subscribe; key: string; runnerId: string; apiVersion: number } | undefined {
    const subscriber = this.subscriber;
    if (this.off || !this.deps.key || !subscriber || this.deps.box || (this.backendApiVersion ?? 0) < PROJECT_TASKS_API_VERSION) return undefined;
    return {
      post: (kind, fn, args) => this.post(kind, fn, args),
      subscribe: (fn, args, onUpdate, onError) => subscriber.subscribe(fn, args, onUpdate, onError),
      key: this.deps.key,
      runnerId: this.runnerId,
      apiVersion: this.backendApiVersion ?? 0,
    };
  }

  /**
   * What relay.ts reads and queues with: this runner's link to the backend,
   * with the owner key only (a runner key can't read other runners' threads).
   * Undefined with sync off or before the backend is at RELAY_API_VERSION.
   */
  async sharedPreview(p: { threadId: string; path: string; action: string; data?: unknown }, local: boolean): Promise<unknown> {
    const src = this.relaySource();
    if (!src || src.apiVersion < SHARED_PREVIEWS_API_VERSION) {
      if (p.action === 'read') return null;
      throw new Error('Shared previews need sync and an updated Threadbear backend.');
    }
    const args = { key: src.key, threadId: p.threadId, path: p.path };
    if (p.action === 'read') {
      const file = await src.post('query', 'sync:sharedPreview', args) as { url: string; mediaType: string; modifiedAt: string } | null;
      if (!file) return null;
      const bytes = await src.download(file.url);
      if (bytes.byteLength > SHARED_PREVIEW_MAX) throw new Error('This shared preview is too large.');
      return { path: p.path, size: bytes.byteLength, modifiedAt: file.modifiedAt,
        mediaType: file.mediaType, data: Buffer.from(bytes).toString('base64'), truncated: false };
    }
    if (p.action === 'remove') {
      await src.post('mutation', 'sync:setSharedPreview', args);
      return {};
    }
    if (!local) throw new Error('Share the preview from the runner hosting this thread.');
    if (typeof p.data !== 'string' || p.data.length > Math.ceil(SHARED_PREVIEW_MAX / 3) * 4) {
      throw new Error('Shared previews can be up to 10 MB.');
    }
    const bytes = Buffer.from(p.data, 'base64');
    if (bytes.length > SHARED_PREVIEW_MAX || bytes.toString('base64') !== p.data) {
      throw new Error('The shared preview is invalid or too large.');
    }
    // Both upload routes track unclaimed files so a dropped connection
    // between upload and attachment doesn't leave a loose copy behind.
    const ticket = this.ownerKey() ? 'relay:pictureUploadUrl' : 'sync:iconUploadUrl';
    const uploadUrl = await src.post('mutation', ticket, { key: src.key }) as string;
    const imageType = sniffImage(bytes)?.mediaType;
    const mediaType = imageType && ['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(imageType)
      ? imageType : 'text/plain';
    const storageId = await src.upload(uploadUrl, bytes, 'application/octet-stream');
    await src.post('mutation', 'sync:setSharedPreview', { ...args, file: {
      storageId, modifiedAt: new Date().toISOString(), mediaType,
    } });
    return {};
  }

  relaySource(): { post: Post; subscribe?: Subscribe; key: string; apiVersion: number; upload: Upload; download: Download } | undefined {
    if (this.off || !this.deps.key || (this.backendApiVersion ?? 0) < RELAY_API_VERSION) return undefined;
    const subscriber = this.subscriber;
    return {
      post: (kind, fn, args) => this.post(kind, fn, args),
      ...(subscriber ? { subscribe: (fn: string, args: Record<string, unknown>, onUpdate: (v: unknown) => void, onError: (e: Error) => void) => subscriber.subscribe(fn, args, onUpdate, onError) } : {}),
      key: this.deps.key,
      apiVersion: this.backendApiVersion ?? 0,
      upload: (url: string, bytes: Uint8Array, mediaType: string) => this.upload(url, bytes, mediaType),
      // Pictures pasted into another runner's messages, for the app
      // (relay.ts readFile): from file storage, https or this Mac only, at
      // most MAX_PHONE_IMAGE_BYTES, held in memory and never written here.
      download: (url: string) => {
        const problem = credentialUrlProblem(url);
        if (problem) return Promise.reject(new Error(`The picture's URL ${problem}.`));
        return (this.deps.download ?? convexDownloader())(url);
      },
    };
  }

  private startStats(): void {
    const { sample, key } = this.deps;
    const subscriber = this.subscriber;
    if (!sample || !subscriber) return;
    this.stats ??= new RunnerStats({
      sample,
      key,
      runnerId: this.runnerId,
      post: (fn, args) => this.post('mutation', fn, args),
      subscribe: (fn, args, onUpdate, onError) => subscriber.subscribe(fn, args, onUpdate, onError),
      clock: this.deps.clock,
      log: this.deps.log,
    });
    this.stats.start();
  }

  // ------------------------------------------------------------ runner figures

  private statsWatchSentAt = 0;
  private statsForbidden = false;

  /**
   * runners.stats: each runner's latest CPU, memory and disk, for the Mac
   * app's Settings > Runners while a runner's details are open. Asking marks the
   * figures wanted, as the website's Runners view does (runner-stats.ts), so
   * every runner reports every few seconds until nobody asks for a while.
   * Empty with sync off, on an older backend, or on a runner key, which
   * can't see other runners.
   */
  async runnerStats(): Promise<RunnerStatsRow[]> {
    if (!this.running || this.statsForbidden || (this.backendApiVersion ?? 0) < MAC_RUNNER_STATS_API_VERSION) return [];
    const key = this.deps.key;
    const now = this.deps.clock.now();
    // The watch lasts 45 s in the backend; once every 20 s keeps it going
    // through a slow answer without a write on every ask.
    if (now - this.statsWatchSentAt >= STATS_WATCH_EVERY_MS) {
      this.statsWatchSentAt = now;
      void this.post('mutation', 'sync:watchRunnersFromMac', { key }).catch((e) => {
        this.statsWatchSentAt = 0;
        this.deps.log.debug('runner watch failed', { error: String(e) });
      });
    }
    try {
      const rows = await this.post('query', 'sync:runnerStatsList', { key });
      return Array.isArray(rows) ? (rows as RunnerStatsRow[]) : [];
    } catch (e) {
      if (forbiddenText(e)) {
        this.statsForbidden = true;
        return [];
      }
      throw e;
    }
  }

  /** Whether remoteThreads has heard from the backend (ThreadIndex.heard); true with sync off, as there's nothing to wait for. */
  remoteHeard(): boolean {
    if (!this.running) return true;
    if (!this.backendHeard) return false;
    if ((this.backendApiVersion ?? 0) < THREAD_INDEX_API_VERSION) return true;
    return this.index?.heard() ?? false;
  }

  /** Runners online now that say they aren't following GitHub's main properly, or couldn't update to it. */
  behindRunners(): { name: string; problem: string }[] {
    const failed = new Map(this.failedSeen.map((r) => [r.id, r.failure]));
    const out = (this.index?.current().runners ?? []).flatMap((r) => {
      const problem = [r.followProblem, failed.has(r.id) ? failedLine(failed.get(r.id)!) : undefined].filter(Boolean).join('; ');
      failed.delete(r.id);
      return r.online && problem ? [{ name: r.name, problem }] : [];
    });
    // Without an app connected the index isn't watched, but the reads below go on.
    for (const r of this.failedSeen) if (failed.has(r.id)) out.push({ name: r.name, problem: failedLine(r.failure) });
    return out;
  }

  // The last readFailedRunners() answer.
  private failedSeen: FailedRunner[] = [];

  /**
   * On the main Mac's key: the runners heard from in the last 3 minutes
   * whose update to main failed (fix-update.ts), and those heard from that
   * aren't failing. Read on a timer of its own
   * rather than from the index, which is watched only while an app is
   * connected. Undefined when it can't be read (another key, an older
   * backend, the read failing).
   */
  async readFailedRunners(): Promise<{ failed: FailedRunner[]; through: string[] } | undefined> {
    if (!this.ownerKey() || (this.backendApiVersion ?? 0) < UPDATE_FAILED_API_VERSION) return undefined;
    try {
      const rows = (await this.post('query', 'sync:otherRunnersList', { key: this.deps.key, runnerId: this.runnerId })) as { runnerId?: unknown; name?: unknown; lastSeenAt?: unknown; updateFailed?: RemoteFailure }[] | null;
      const now = this.deps.clock.now();
      const online = (rows ?? []).filter((r) => typeof r.runnerId === 'string' && typeof r.name === 'string' && typeof r.lastSeenAt === 'number' && now - r.lastSeenAt < FAILED_ONLINE_MS);
      this.failedSeen = online.flatMap((r) => (r.updateFailed && typeof r.updateFailed === 'object' ? [{ id: r.runnerId as string, name: r.name as string, failure: r.updateFailed }] : []));
      // Heard from and not failing: got through. One not heard from is
      // neither, so a short outage doesn't count as getting through.
      return { failed: this.failedSeen, through: online.filter((r) => !r.updateFailed).map((r) => r.runnerId as string) };
    } catch (e) {
      this.deps.log.debug('could not read the other runners for failed updates', { error: String(e) });
      return undefined;
    }
  }

  // A following machine on a runner key, with a backend that takes
  // updateFailed: it reports a failed update rather than handing it over.
  reportsUpdates(): boolean {
    return !this.ownerKey() && Boolean(this.deps.key) && (this.backendApiVersion ?? 0) >= UPDATE_FAILED_API_VERSION;
  }

  /** remoteThreads.list: other runners' threads, empty with sync off. */
  remoteThreads(): RemoteThreads {
    const list = this.index?.list() ?? { runners: [], threads: [] };
    return { ...list, ready: this.remoteHeard() };
  }

  // ------------------------------------------------------------ schedules

  private schedulesTable?: ScheduleBackend;

  // The backend's schedules table for the scheduler (SCHEDULES_API_VERSION).
  // `holder` names this runner process, so a claim taken by the release
  // that's draining isn't this one's.
  scheduleBackend(): ScheduleBackend {
    if (this.schedulesTable) return this.schedulesTable;
    const key = this.deps.key;
    const runnerId = this.runnerId;
    const holder = `${runnerId}:${process.pid}:${this.deps.startedAt}`;
    const call = (kind: 'mutation' | 'query', fn: string, args: Record<string, unknown>) => this.backend(kind, fn, { key, ...args });
    this.schedulesTable = {
      subscribe: (onRows, onError) => {
        if (!this.subscriber) {
          onError(new Error('sync is off'));
          return () => {};
        }
        const subscriber = this.subscriber;
        if ((this.backendApiVersion ?? 0) >= SCHEDULES_FOLLOW_API_VERSION) {
          return followSchedules<StoredSchedule>((fn, args, onUpdate, fail) => subscriber.subscribe(fn, args, onUpdate, fail), key, onRows, onError);
        }
        return subscriber.subscribe('sync:schedules', { key }, (v) => onRows(Array.isArray(v) ? (v as StoredSchedule[]) : []), onError);
      },
      save: async (sc, expectedAuthority, opts) => {
        if (expectedAuthority !== undefined && (this.backendApiVersion ?? 0) < SCHEDULE_AUTHORITY_API_VERSION) throw new Error('The backend needs an update before restricted schedule edits are safe.');
        if (sc.modelFallback !== undefined && (this.backendApiVersion ?? 0) < SCHEDULE_MODEL_FALLBACK_API_VERSION) {
          throw new Error('The backend needs an update before this schedule can set a model fallback policy.');
        }
        const safeSave = (this.backendApiVersion ?? 0) >= SCHEDULE_SAFE_SAVE_API_VERSION;
        await call('mutation', 'sync:saveSchedule', {
          schedule: toOwnedScheduleDoc(sc, this.backendApiVersion ?? 0),
          ...(expectedAuthority !== undefined ? { expectedAuthority } : {}),
          ...(opts?.mustExist && safeSave ? { mustExist: true } : {}),
          ...(opts?.rearm && safeSave ? { rearm: true } : {}),
        });
      },
      remove: async (scheduleId, expectedAuthority) => {
        if (expectedAuthority !== undefined && (this.backendApiVersion ?? 0) < SCHEDULE_AUTHORITY_API_VERSION) throw new Error('The backend needs an update before restricted schedule deletes are safe.');
        await call('mutation', 'sync:deleteSchedule', { scheduleId, ...(expectedAuthority !== undefined ? { expectedAuthority } : {}) });
      },
      adopt: async (rows) => {
        if ((this.backendApiVersion ?? 0) < SCHEDULE_MODEL_FALLBACK_API_VERSION) {
          const held = rows.filter((row) => row.modelFallback !== undefined).map((row) => ({
            id: row.id,
            why: 'The backend needs an update before this schedule can set a model fallback policy.',
          }));
          if (held.length) return { held };
        }
        return (await call('mutation', 'sync:adoptSchedules', { runnerId, schedules: rows.map((r) => toOwnedScheduleDoc(r, this.backendApiVersion ?? 0)) })) as { held?: { id: string; why: string }[] } | null ?? undefined;
      },
      claim: async (scheduleId, kind, expect) => (await call('mutation', 'sync:claimSchedule', { runnerId, scheduleId, holder, kind, expect, ...((this.backendApiVersion ?? 0) >= SCHEDULE_AUTHORITY_API_VERSION ? { authorityGuard: 1 } : {}) })) === true,
      release: async (scheduleId) => {
        await call('mutation', 'sync:releaseSchedule', { scheduleId, holder });
      },
      ran: async (p) => {
        const { expectAt, ...rest } = p;
        await call('mutation', 'sync:scheduleRan', {
          holder,
          ...rest,
          ...(expectAt !== undefined && (this.backendApiVersion ?? 0) >= SCHEDULE_SAFE_SAVE_API_VERSION ? { expectAt } : {}),
        });
      },
      requestRun: async (scheduleId, at, authority, by) => {
        if ((this.backendApiVersion ?? 0) < SCHEDULE_AUTHORITY_API_VERSION) throw new Error('The backend needs an update before remote schedule runs are safe.');
        return (await call('mutation', 'sync:requestScheduleRun', { scheduleId, at, authority, by })) === true;
      },
      runners: async () => {
        // Only the main key may list runners (docs/protocol/keys.md, "Runner keys"), so
        // a runner key's asking only ever failed, 11 times in 25 minutes of prod
        // logs, and the callers treat this the same as being refused.
        if (this.deps.key?.startsWith('tbr_')) return [];
        const rows = await call('query', 'sync:runnersList', {});
        return Array.isArray(rows)
          ? (rows as { runnerId: string; name: string; lastSeenAt: number; icon?: string; version?: string; release?: string; startedAt?: string; draining?: boolean }[]).map((r) => ({
              id: r.runnerId,
              name: r.name,
              lastSeenAt: r.lastSeenAt,
              ...(r.icon ? { icon: r.icon } : {}),
              ...(r.version ? { version: r.version } : {}),
              ...(r.release ? { release: r.release } : {}),
              ...(r.startedAt ? { startedAt: r.startedAt } : {}),
              ...(r.draining ? { draining: true } : {}),
            }))
          : [];
      },
    };
    return this.schedulesTable;
  }

  // ------------------------------------------------------------ shared usage

  private sharedUsageTimer?: TimerHandle;
  private sharedUsageAsked?: string;

  // Every runner's readings, less this runner's own, to the usage store,
  // read every SHARED_USAGE_POLL_MS. Each reading's readAt keeps a copy of
  // a copy from winning over the reading it came from. Polled rather than
  // subscribed (6 Nov): a subscription re-ran on every login write from
  // every other runner, 78 runs in 20 minutes with four runners and the
  // biggest read cost left; a poll costs the same whatever they write. A
  // reading from another machine is at most a poll old, and a runner always
  // has its own at once.
  private followSharedUsage(): void {
    if (!this.deps.sharedUsage) return;
    // A heartbeat calls this each time: started once, and again only when
    // the backend has come to take the runner's id since.
    const args = sharedUsageArgs(this.deps.key, this.runnerId, this.backendApiVersion ?? 0);
    const asked = JSON.stringify(args);
    if (this.sharedUsageTimer && this.sharedUsageAsked === asked) return;
    this.sharedUsageTimer?.cancel();
    this.sharedUsageAsked = asked;
    const mine = this.runnerId;
    const poll = async (): Promise<void> => {
      if (!this.running || this.sharedUsageAsked !== asked) return;
      try {
        const v = await this.backend('query', 'sync:sharedUsage', args);
        this.deps.sharedUsage?.setShared((Array.isArray(v) ? (v as SharedReading[]) : []).filter((r) => r.runnerId !== mine));
      } catch (e) {
        this.deps.log.debug('shared usage read failed', { error: String(e) });
      }
      if (this.running && this.sharedUsageAsked === asked) this.sharedUsageTimer = this.deps.clock.setTimeout(() => void poll(), SHARED_USAGE_POLL_MS);
    };
    this.sharedUsageTimer = this.deps.clock.setTimeout(() => void poll(), 0);
  }

  // ------------------------------------------------------------ pools

  private poolsTable?: PoolBackend;

  // The backend's shared pools (SHARED_POOLS_API_VERSION) for shared-pools.ts.
  poolBackend(): PoolBackend {
    if (this.poolsTable) return this.poolsTable;
    const key = this.deps.key;
    const runnerId = this.runnerId;
    const sync = this;
    // From 171 it's said either way for a pool with folders: one left out is
    // an older runner's save, which the backend keeps as it was.
    const compatible = (pools: SharedPool[]) => {
      const version = sync.backendApiVersion ?? 0;
      return pools.map(({ keepThreads, ...p }) => ({
        ...p,
        members: version >= POOL_BACKUPS_API_VERSION ? p.members : p.members.map(({ backup: _backup, ...m }) => m),
        ...(version >= POOL_KEEPS_API_VERSION && p.folders?.length ? { keepThreads: keepThreads === true } : {}),
      }));
    };
    this.poolsTable = {
      get backups() {
        return (sync.backendApiVersion ?? 0) >= POOL_BACKUPS_API_VERSION;
      },
      get pins() {
        return (sync.backendApiVersion ?? 0) >= POOL_PINS_API_VERSION;
      },
      get keeps() {
        return (sync.backendApiVersion ?? 0) >= POOL_KEEPS_API_VERSION;
      },
      subscribe: (onRows, onError) => {
        if (!this.subscriber) {
          onError(new Error('sync is off'));
          return () => {};
        }
        return this.subscriber.subscribe('sync:pools', { key }, (v) => onRows(Array.isArray(v) ? (v as SharedPool[]) : []), onError);
      },
      save: async (pools) => {
        await this.backend('mutation', 'sync:savePools', { key, runnerId, pools: compatible(pools) });
      },
      // adoptPools is the main key's (docs/protocol/keys.md, "Runner keys"): on a
      // runner key it's "not taken", and this runner follows the main Mac's.
      adopt: async (pools) => {
        try {
          return (await this.backend('mutation', 'sync:adoptPools', { key, runnerId, pools: compatible(pools) })) === true;
        } catch (e) {
          if (/runner's key can't/.test(String((e as Error)?.message))) return false;
          throw e;
        }
      },
    };
    return this.poolsTable;
  }

  // ------------------------------------------------------------ shared memory

  // The backend's side of memory-sync.ts. Which half a runner plays is its
  // key's: the owner key puts files up and reads offers, a runner key reads
  // files down and offers its own.
  memoryBackend(): MemoryBackend {
    const key = this.deps.key;
    const runnerId = this.runnerId;
    return {
      owner: this.ownerKey(),
      vaultSync: (this.backendApiVersion ?? 0) >= VAULT_SYNC_API_VERSION,
      hasSwitch: () => (this.backendApiVersion === undefined ? undefined : this.backendApiVersion >= MEMORY_ACCESS_API_VERSION),
      anyOn: () => memoryAnyOn(this.backendApiVersion, runnerId, () => this.backend('query', 'sync:listRunnerMemoryAccess', { key })),
      put: async (files) => Number(await this.backend('mutation', 'sync:putMemory', { key, files })) || 0,
      since: async (after) => {
        const r = (await this.backend('query', 'sync:memorySince', { key, after })) as { rows?: MemoryRow[]; more?: boolean; seq?: number; access?: unknown } | null;
        const access = memoryAccessFrom(r?.access);
        return { rows: Array.isArray(r?.rows) ? r!.rows : [], more: r?.more === true, seq: typeof r?.seq === 'number' ? r.seq : 0, ...(access ? { access } : {}) };
      },
      offer: async (files) => {
        await this.backend('mutation', 'sync:offerMemory', { key, runnerId, files });
      },
      offers: async () => {
        const r = await this.backend('query', 'sync:memoryOffers', { key });
        return Array.isArray(r) ? (r as MemoryOffer[]) : [];
      },
      take: async (taken) => {
        await this.backend('mutation', 'sync:takeMemoryOffers', { key, taken });
      },
    };
  }

  // ------------------------------------------------------------ commands

  private listenForCommands(): void {
    if (!this.deps.commands || !this.subscriber) return;
    try {
      this.unsubCommands = this.subscriber.subscribe(
        'sync:pendingCommands',
        { key: this.deps.key, runnerId: this.runnerId },
        (value) => {
          this.commandsState = 'on';
          void this.takeCommands(Array.isArray(value) ? (value as Command[]) : []);
        },
        (error) => {
          if (this.deps.box && keyRejected(error)) this.boxSuperseded();
          this.commandsState = 'error';
          this.commandError = String(error?.message ?? error);
          this.deps.log.warn('convex command subscription failed', { error: this.commandError });
        },
      );
      this.commandsState = 'on';
    } catch (e) {
      this.commandsState = 'error';
      this.commandError = String((e as Error)?.message ?? e);
      this.deps.log.warn('could not subscribe to convex commands', { error: this.commandError });
    }
  }

  // Each pending command once: takeCommand says no if another runner (or
  // an earlier update of the same list) already has it.
  private async takeCommands(commands: Command[]): Promise<void> {
    const runs: Promise<void>[] = [];
    const ordered = [...commands].sort((a, b) => a.createdAt - b.createdAt);
    for (const c of ordered) {
      if (!this.running || !this.intake.enter(c)) continue;
      this.commandGeneration++;
      // Its place in its thread's line is kept from here, before the take:
      // a slow answer to an earlier command's take let a later one for the
      // same thread go first (Codex's review). Other threads' don't wait.
      // A view's sentence waits on the model, so it has a line of its own
      // rather than holding up a new thread from the phone.
      runs.push(
        this.inOrder(c.threadId ?? (c.kind === 'parseView' ? PARSE_VIEW_LINE : c.kind === 'prStates' ? PR_STATES_LINE : c.kind === 'askTask' ? ASK_TASK_LINE : ''), () =>
          this.takeAndRun(c).finally(() => this.intake.abandonInProgress(c.commandId)),
        ),
      );
    }
    await Promise.all(runs);
  }

  private async takeAndRun(c: Command): Promise<void> {
    if (!this.running) {
      this.intake.abandonInProgress(c.commandId);
      return;
    }
    // An earlier command for this thread whose take failed goes again with
    // the next heartbeat: this one waits to go after it (Codex's review).
    if (c.threadId && this.intake.hasEarlierRetryTake(c.threadId, c.commandId, c.createdAt)) {
      this.intake.deferTake(c.commandId);
      return;
    }
    // Its thread is between two runners: left untaken till it's here.
    if (c.threadId && this.deps.arrivingSoon?.(c.threadId)) {
      this.intake.deferTake(c.commandId);
      this.arrivingTimer ??= this.deps.clock.setTimeout(() => {
        this.arrivingTimer = undefined;
        if (this.running) this.retryTakes();
      }, ARRIVING_RETRY_MS);
      return;
    }
    // Not before a heartbeat this start has said which backend it is: a
    // version from the cache may be out of date either way, and a take
    // without an attempt is the one a lost answer drops (Codex's review).
    // The heartbeat's answer brings it round (retryCommands).
    if (!this.backendHeard) {
      this.intake.deferTake(c.commandId);
      return;
    }
    let taken: unknown;
    const withAttempt = (this.backendApiVersion ?? 0) >= COMMAND_ATTEMPT_API_VERSION;
    const withVideos = (this.backendApiVersion ?? 0) >= PHONE_VIDEOS_API_VERSION && Array.isArray(c.args?.videos) && c.args.videos.length > 0;
    const attempt = withAttempt ? this.intake.ensureAttempt(c.commandId, () => crypto.randomUUID()) : undefined;
    try {
      taken = await this.post('mutation', 'sync:takeCommand', {
        key: this.deps.key,
        commandId: c.commandId,
        ...(withAttempt && attempt ? { attempt } : {}),
        ...(withVideos ? { videos: true } : {}),
      });
    } catch (e) {
      // Still pending, or taken by this very ask with its answer lost: the
      // next heartbeat asks again with the same attempt.
      this.intake.takeFailed(c.commandId, refusedForGood(e));
      this.deps.log.debug('phone command not taken', { commandId: c.commandId, error: String(e) });
      return;
    }
    this.intake.takeResolved(c.commandId, taken === true);
    if (taken === true) {
      this.deps.box?.taken?.(c.kind);
      await this.runTaken(c);
    }
  }

  private async runTaken(c: Command): Promise<void> {
    let resultThreadId: string | undefined;
    let result: unknown;
    let note: string | undefined;
    let ok = true;
    try {
      ({ threadId: resultThreadId, result } = (await this.apply(c)) ?? {});
      this.applied++;
    } catch (e) {
      ok = false;
      note = String((e as Error)?.message ?? e);
      this.failed++;
      this.commandError = note;
      // The phone can still show a thread for a moment after it's
      // deleted: its command failing then is a race, not a problem.
      if ((e as { code?: unknown })?.code === ErrorCode.threadNotFound) this.deps.log.info('phone command for a thread that has gone', { kind: c.kind, threadId: c.threadId });
      else this.deps.log.warn('phone command failed', { kind: c.kind, threadId: c.threadId, error: note });
    }
    // The row first, so the phone opens a thread it already has; one
    // that can't be written now goes with the next flush, and the
    // command is finished either way.
    if (resultThreadId) await this.writeRowNow(resultThreadId).catch((e) => this.deps.log.debug('could not write the row of a command thread yet', { threadId: resultThreadId, error: String(e) }));
    const held = c.kind === 'save' && this.deps.box?.held?.() ? { held: true } : {};
    const args = { key: this.deps.key, commandId: c.commandId, ok, ...(note ? { note } : {}), ...(resultThreadId ? { resultThreadId } : {}), ...(result !== undefined ? { result: JSON.stringify(result) } : {}), ...held };
    // A box's save under way: any other command's finish waits until its
    // outcome is known (retryCommands), so it can't mark the box as working
    // between the save's copy and boxSaved.
    if (c.kind !== 'save' && this.deps.box?.saving?.()) {
      this.intake.deferFinishForSave(c.commandId, args);
      return;
    }
    await this.finishCommand(c.commandId, args);
  }

  // A thread's commands run one after another, in the order they were
  // taken; ones for no thread (a new thread, a schedule) likewise among
  // themselves.
  private inOrder(id: string, work: () => Promise<void>): Promise<void> {
    const before = this.applying.get(id);
    const run = (before ? before.catch(() => undefined) : Promise.resolve()).then(work);
    this.applying.set(id, run);
    void run
      .catch(() => undefined)
      .finally(() => {
        if (this.applying.get(id) === run) this.applying.delete(id);
      });
    return run;
  }

  // One finish of a command at a time: a retry (a heartbeat's, or a save's
  // barrier) waits for one already going, and doesn't send again if it
  // went. `retry`: sent only while it's still waiting to go.
  private finishCommand(commandId: string, args: Record<string, unknown>, opts: { retry?: boolean } = {}): Promise<void> {
    return this.intake.runFinish(
      commandId,
      args,
      async () => {
        await this.post('mutation', 'sync:finishCommand', args);
      },
      {
        retry: opts.retry,
        maxTries: FINISH_TRIES,
        isPermanent: refusedForGood,
        onFailed: (e, tries, dropped) => {
          if (dropped) this.deps.log.warn('could not say how a phone command went', { commandId, tries, error: String(e) });
          else this.deps.log.debug('could not say how a phone command went yet', { commandId, tries, error: String(e) });
        },
      },
    );
  }

  // With each heartbeat that got through: the backend is answering again.
  private retryCommands(): void {
    const boxSaving = Boolean(this.deps.box?.saving?.());
    for (const { commandId, args } of this.intake.retryableFinishes(boxSaving)) {
      void this.finishCommand(commandId, args, { retry: true });
    }
    this.retryTakes();
  }

  private retryTakes(): void {
    if (!this.deps.commands) return;
    const again = this.intake.retryableTakes();
    if (again.length) void this.takeCommands(again);
  }

  // Fetches a command's photos and (API 114) videos into inbox/ for as long as
  // the send takes: the runner copies them into the thread's media folder as it
  // takes the message, and a draining runner does the same on this Mac.
  private async withPhoneImages<T>(raw: unknown, send: (images: ImageRef[]) => T | Promise<T>): Promise<T> {
    return this.withPhoneMedia(raw, undefined, (images) => send(images));
  }

  private async withPhoneMedia<T>(rawImages: unknown, rawVideos: unknown, send: (images: ImageRef[], videos: PhoneVideoInput[]) => T | Promise<T>): Promise<T> {
    const wanted = Array.isArray(rawImages) ? (rawImages as { url?: unknown }[]) : [];
    const wantedVideos = Array.isArray(rawVideos) ? (rawVideos as { chunks?: unknown; name?: unknown }[]) : [];
    if (!wanted.length && !wantedVideos.length) return send([], []);
    if (wantedVideos.length > MAX_PHONE_VIDEOS) throw new Error(`at most ${MAX_PHONE_VIDEOS} videos`);
    const dir = paths.inbox(this.deps.home ?? os.tmpdir());
    const download = this.deps.download ?? convexDownloader();
    const downloadVideoChunk = this.deps.download ?? phoneVideoDownloader();
    const images: ImageRef[] = [];
    const videos: PhoneVideoInput[] = [];
    const tempFiles: string[] = [];
    try {
      fs.mkdirSync(dir, { recursive: true });
      for (const { url } of wanted) {
        if (typeof url !== 'string') throw new Error('a photo has no address');
        const bytes = Buffer.from(await download(url));
        const info = sniffImage(bytes);
        if (!info) throw new Error('that photo is not an image');
        const file = path.join(dir, `phone-${crypto.randomUUID()}.${extForMediaType(info.mediaType)}`);
        fs.writeFileSync(file, bytes);
        tempFiles.push(file);
        images.push({ path: file, mediaType: info.mediaType });
      }
      for (const entry of wantedVideos) {
        const chunks = Array.isArray(entry?.chunks) ? (entry.chunks as { url?: unknown }[]) : [];
        if (!chunks.length || chunks.length > MAX_PHONE_VIDEO_CHUNKS) throw new Error('invalid video chunks');
        const partFile = path.join(dir, `phone-video-${crypto.randomUUID()}.part`);
        tempFiles.push(partFile);
        const fd = fs.openSync(partFile, 'wx', 0o600);
        let total = 0;
        try {
          for (const { url } of chunks) {
            if (typeof url !== 'string') throw new Error('a video chunk has no address');
            const chunk = Buffer.from(await downloadVideoChunk(url));
            total += chunk.length;
            if (total > MAX_PHONE_VIDEO_BYTES) throw new Error('that video is too big');
            let offset = 0;
            while (offset < chunk.length) {
              offset += fs.writeSync(fd, chunk, offset, chunk.length - offset);
            }
          }
        } finally {
          fs.closeSync(fd);
        }
        if (total === 0) throw new Error('that video is empty');
        const info = readVideoInfo(partFile);
        if (!info) throw new Error('that file is not a video');
        const ext = info.mediaType === 'video/quicktime' ? 'mov' : 'mp4';
        const videoFile = partFile.replace(/\.part$/, `.${ext}`);
        fs.renameSync(partFile, videoFile);
        tempFiles.push(videoFile);
        const name = typeof entry?.name === 'string' && entry.name.trim() ? entry.name.trim() : undefined;
        videos.push({ path: videoFile, ...(name ? { name } : {}) });
      }
      return await send(images, videos);
    } finally {
      for (const file of tempFiles) fs.rmSync(file, { force: true });
    }
  }

  // The phone saw a question as it was scrubbed, so its answer may name the
  // question, or pick an option, in scrubbed words. The CLI wants the real ones.
  private realAnswers(threadId: string, approvalId: unknown, answers: Record<string, string>): Record<string, string> {
    // The card it answers, which a newer one may have pushed off the row.
    const pending = [this.pending.get(threadId), ...(this.cardsBehind.get(threadId) ?? [])].find((c) => c?.approvalId === approvalId);
    if (pending?.kind !== 'question') return answers;
    const out = { ...answers };
    for (const q of pending.questions) {
      const seen = this.scrubber.safeText(q.question);
      if (seen !== q.question && out[seen] !== undefined && out[q.question] === undefined) {
        out[q.question] = out[seen]!;
        delete out[seen];
      }
      // Several picks arrive joined with ", ", and a label can hold a comma.
      const picked = out[q.question];
      if (picked === undefined) continue;
      let answer = picked;
      for (const o of q.options ?? []) {
        const seenLabel = this.scrubber.safeText(o.label);
        if (seenLabel !== o.label) answer = answer.split(seenLabel).join(o.label);
      }
      out[q.question] = answer;
    }
    return out;
  }

  // The phone, the website and another Mac saw the open card's asks as they
  // went up, scrubbed (toThreadDoc through scrubber.doc), so an answer may
  // name its ask in scrubbed words. Each goes back to the ask's real words,
  // which the runner matches answers by: a rule card's Add did nothing when
  // they differed (Neon's review, 1 Dec 2026). How they were seen goes too
  // (rule-cards.ts AskViews): an ask the scrubbing changed wasn't shown
  // whole there, so its rule can't be added from there, and an answer that
  // could mean several asks that read the same there settles none (Codex's
  // second review).
  private realAskAnswers(threadId: string, answers: AskAnswer[]): { answers: AskAnswer[]; views: AskViews } {
    const views: AskViews = {};
    let asks: OpenAsk[] | undefined;
    try {
      asks = this.deps.runner.get(threadId).asks;
    } catch {
      return { answers, views };
    }
    if (!asks?.length) return { answers, views };
    const safe = this.scrubber.safeText;
    // An ask's words as they went up, and whether those or any part of the
    // rule it shows lost something on the way: then it wasn't seen whole.
    const sent = (k: OpenAsk) => safe(ruleAskSent(k, safe).action);
    const hidden = (k: OpenAsk) => sent(k) !== k.action || [k.rule?.title, ...(k.rule?.remove ?? []), ...(k.rule?.add ?? [])].some((x) => typeof x === 'string' && safe(x) !== x);
    const out = answers.map((a) => {
      const direct = asks.find((k) => k.action === a.action);
      const seen = direct ? [direct] : asks.filter((k) => sent(k) === a.action);
      if (seen.length > 1) {
        (views.unclear ??= []).push(...seen.map((k) => k.action));
        return a;
      }
      const ask = seen[0];
      if (!ask) return a;
      if (hidden(ask)) (views.partial ??= []).push(ask.action);
      return { ...a, action: ask.action };
    });
    return { answers: out, views };
  }

  // Applies one command through the runner; returns the new thread's id
  // for a create. Throws with a readable message for the phone.
  private async apply(c: Command): Promise<{ threadId?: string; result?: unknown } | undefined> {
    const host = this.deps.commands!;
    const a = c.args ?? {};
    // Sent from the main Mac through the backend (convex/relay.ts): Mike at a
    // Mac, not the phone, so his message isn't marked as the phone's.
    const origin = a.from === 'mac' ? {} : { origin: 'phone' as const };
    const threadId = c.threadId;
    const needThread = (): string => {
      if (!threadId) throw new Error('no thread');
      return threadId;
    };
    switch (c.kind) {
      case 'send': {
        const text = commandText(a);
        // An agent on the main Mac sent it (its send_message, through the
        // relay, API 134), not Mike: never his latest message, his answers
        // to a card or the phone's, and no further than its sender's
        // ceiling reaches (9 Dec 2026: these were dropped on the way, and
        // it arrived as his own words at this thread's full reach).
        const agent = a.by === 'agent';
        // A note from the main Mac's own tools (its origin "runner", API
        // 138): this runner's note, with why it woke the thread, not Mike's
        // words (13 Dec 2026: it arrived as his).
        // Only ever the main Mac's (the phone's never says so).
        const tools = a.by === 'runner' && a.from === 'mac';
        // A ceiling this runner can't read (a newer main Mac's) is refused,
        // not sent at full reach.
        if ((agent || tools) && a.ceiling !== undefined && !isPermissionMode(a.ceiling)) throw new Error("This runner can't read how far that message may reach. It works once this runner has updated.");
        const reach = { ...(isPermissionMode(a.ceiling) ? { ceiling: a.ceiling } : {}), ...(typeof a.outside === 'string' && a.outside ? { outside: a.outside.slice(0, 40) } : {}) };
        const answers = agent || tools ? undefined : phoneAnswers(a.answers);
        const real = answers ? this.realAskAnswers(needThread(), answers) : undefined;
        await this.withPhoneMedia(a.images, a.videos, (images, videos) =>
          host.send(needThread(), text, images, {
            ...(agent ? { notOwner: true as const, ...reach } : tools ? { origin: 'runner' as const, ...(typeof a.wakeReason === 'string' && a.wakeReason ? { wakeReason: a.wakeReason.slice(0, 200) } : {}), ...reach } : origin),
            ...(real ? { answers: real.answers, ...(real.views.partial?.length || real.views.unclear?.length ? { askViews: real.views } : {}) } : {}),
            ...(videos.length ? { videos } : {}),
          }),
        );
        return undefined;
      }
      case 'respond': {
        if (a.secret === true) {
          // docs/protocol/threads.md, "Secrets": opened here, so the value never
          // touched the backend in the clear.
          const approvalId = String(a.approvalId);
          if (a.decision === 'deny') {
            await host.answerSecret({ threadId: needThread(), approvalId, decline: true });
            return undefined;
          }
          const box = this.deps.secretBox;
          if (!box || !isSealed(a.sealed)) throw new Error("The phone's answer couldn't be opened. Answer it on the Mac.");
          await host.answerSecret({ threadId: needThread(), approvalId, secret: box.open(a.sealed, approvalId) });
          return undefined;
        }
        const decision = a.decision as ApprovalDecision;
        if (!['allow', 'allowAlways', 'deny', 'answered'].includes(decision)) throw new Error(`bad decision ${String(a.decision)}`);
        // Only what the card that went up offered, whoever sends it. A
        // request for a thread elsewhere (START_CARD) goes up with no options
        // and is answered by the main Mac's runner, which checks it itself.
        // The card it names, shown or waiting behind another (Codex review,
        // 9 Nov 2026: one behind was never checked).
        const card = [this.pending.get(needThread()), ...(this.cardsBehind.get(needThread()) ?? [])].find((c) => c?.approvalId === String(a.approvalId));
        if (card?.kind === 'approval' && card.name !== START_CARD && !card.options.includes(decision as ApprovalOption)) {
          throw new Error(REMOTE_ALLOW_REFUSED);
        }
        await host.respondApproval({
          threadId: needThread(),
          approvalId: String(a.approvalId),
          decision,
          remote: true,
          ...(typeof a.message === 'string' ? { message: a.message } : {}),
          ...(a.answers && typeof a.answers === 'object' ? { answers: this.realAnswers(needThread(), a.approvalId, a.answers as Record<string, string>) } : {}),
        });
        return undefined;
      }
      case 'update': {
        const id = needThread();
        if (a.snooze && typeof a.snooze === 'object') {
          const s = a.snooze as { until?: string; untilRestart?: boolean; said?: string };
          if (typeof s.said === 'string') {
            if (!host.hibernateWhen) throw new Error("This runner can't hibernate a thread in words from another Mac.");
            await host.hibernateWhen({ threadId: id, said: s.said });
          } else await host.update({ threadId: id, snoozedUntil: s.untilRestart ? 'restart' : s.until ?? null, ...(a.by === 'agent' ? { byAgent: true } : {}) });
        } else if (typeof a.keepWaiting === 'string') {
          if (!host.keepWaiting) throw new Error("This runner can't put a thread back to waiting from another Mac.");
          await host.keepWaiting(id, a.keepWaiting);
        } else if (a.wake) await host.update({ threadId: id, snoozedUntil: null, ...(a.by === 'agent' ? { byAgent: true } : {}) });
        else if (a.archive) {
          // A verdict still rides along if sent (backend API 42), though no app sends one now.
          const verdict = ARCHIVE_VERDICTS.includes(a.verdict as ArchiveVerdict) ? { verdict: a.verdict as ArchiveVerdict } : {};
          // `by: "agent"`: an agent on the main Mac archived it (relay.ts).
          await host.update({ threadId: id, archived: true, ...verdict, ...(a.by === 'agent' ? { archivedBy: 'agent' as const } : {}), ...noteWhy(a.why) });
        }
        else if (typeof a.trackOffer === 'string') {
          // A "Track: " row ticked on an older phone or website build: task
          // offers are gone (18 Dec 2026), a follow-up is saved as a task on the Mac.
          throw new Error('Adding a task from the Done card is on the Mac now: Save as task on the follow-up.');
        } else if (a.taskClosing && typeof a.taskClosing === 'object') {
          const c = a.taskClosing as { taskId?: unknown; on?: unknown; settle?: unknown };
          if (typeof c.taskId !== 'string' || typeof c.on !== 'boolean') throw new Error('taskClosing is { taskId, on }.');
          if (!this.deps.doneTasks) throw new Error('Tasks is off on this Mac.');
          // The phone's or the website's "it isn't finished" (API 161).
          if (c.settle === true && !c.on) {
            if (!this.deps.doneTasks.settle) throw new Error('Update Threadbear on this Mac to do that.');
            this.deps.doneTasks.settle(id, c.taskId);
          } else this.deps.doneTasks.setClosing(id, c.taskId, c.on);
          return { threadId: id };
        }
        // An agent's (update_thread on the main Mac) says so, and which thread.
        // Quiet inbox's "Should've shown me" from a note's button on the
        // website or a phone (backend API 156) rides along as the Mac's does.
        else if (a.unarchive) {
          const wrong = a.verdict === 'shouldHaveShown' ? { verdict: 'shouldHaveShown' as const } : {};
          await host.update({ threadId: id, archived: false, ...wrong, ...(a.by === 'agent' ? { byAgent: true } : {}), ...noteWhy(a.why) });
        }
        else if (a.markSeen) await host.markSeen(id);
        else if (typeof a.star === 'boolean') await host.update({ threadId: id, starred: a.star });
        else if (typeof a.title === 'string') await host.update({ threadId: id, title: a.title });
        else if (typeof a.accountId === 'string' || a.poolId !== undefined || a.model !== undefined || a.effort !== undefined) {
          // carryOn (limit box's Continue now on) and agent-initiated moves
          // stay main-Mac only (convex/relay.ts). Model, effort, pool and login
          // changes themselves work from both the main Mac (API 77) and the
          // phone (API 107).
          if ((a.carryOn === true || a.by === 'agent') && a.from !== 'mac') {
            throw new Error('Only the main Mac carries on or moves a login for an agent.');
          }
          const byAgent = a.by === 'agent';
          const poolId = a.poolId === null || typeof a.poolId === 'string' ? a.poolId : undefined;
          const provider = poolId && isProvider(a.provider) ? a.provider : undefined;
          const model = a.model === null || typeof a.model === 'string' ? a.model : undefined;
          const effort = a.effort === null ? null : isEffortLevel(a.effort) ? a.effort : undefined;
          const done = (await host.update({
            threadId: id,
            ...(typeof a.accountId === 'string' ? { accountId: a.accountId } : {}),
            ...(poolId !== undefined ? { poolId } : {}),
            ...(provider ? { provider } : {}),
            ...(model !== undefined ? { model } : {}),
            ...(effort !== undefined ? { effort } : {}),
            ...(a.carryOn === true && typeof a.accountId === 'string' ? { carryOn: true } : {}),
            ...(byAgent ? { byAgent: true } : {}),
          })) as { thread?: { accountId?: unknown; poolId?: unknown; model?: unknown; effort?: unknown } } | undefined;
          // What it became, which the Mac shows: this runner may have put
          // its own default in place of a model its login can't run.
          const t = done?.thread;
          return {
            result: {
              ...(typeof t?.accountId === 'string' ? { accountId: t.accountId } : {}),
              ...(typeof t?.poolId === 'string' ? { poolId: t.poolId } : {}),
              model: typeof t?.model === 'string' ? t.model : null,
              ...(typeof t?.effort === 'string' ? { effort: t.effort } : {}),
            },
          };
        } else throw new Error('nothing to change');
        return undefined;
      }
      case 'create': {
        // A done-card follow-up started in a new thread (backend API 166;
        // docs/protocol/runners.md, "New threads there"): through the same
        // threads.carryOn as the Mac app's, which checks the row is still
        // on the source's card and picks everything else from that thread.
        // The row's text rides in `carryOn`, the top-level one empty, so a
        // runner from before refuses it rather than starting a plain thread.
        if (a.carryOn !== undefined) {
          const co = (a.carryOn && typeof a.carryOn === 'object' ? a.carryOn : {}) as { threadId?: unknown; index?: unknown; text?: unknown };
          if (typeof co.threadId !== 'string' || typeof co.index !== 'number' || typeof co.text !== 'string') throw new Error("That follow-up couldn't be read, so no thread was started.");
          // Named on the command too, so it came to the runner that has it
          // (the backend checks that only for a command naming a thread).
          if (threadId !== co.threadId) throw new Error("That follow-up names another thread than the one it was sent for, so no thread was started.");
          // Only Mike's apps start one: never an agent's create.
          if (a.by === 'agent') throw new Error("An agent can't start a follow-up in a new thread.");
          if (!host.startFollowUp) throw new Error("This runner can't start a follow-up in a new thread.");
          const { thread } = await host.startFollowUp({ threadId: co.threadId, index: co.index, text: co.text, ...origin });
          return { threadId: thread.id };
        }
        const text = commandText(a);
        // Before anything is made: a mode it can't read refuses the
        // command rather than starting on full access.
        const mode = remoteCreateModeOf(a);
        // The main Mac's thread that asked for it (API 135; only its runner
        // can say so: the phone's create has no `by`).
        const starter = a.by === 'agent' && typeof a.starter === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(a.starter) ? a.starter : undefined;
        // From the main Mac's queue, for the thread it chose that id for: made
        // with its first message, and given each one after (cloud-starts.ts).
        const mac = a.cloud === undefined ? undefined : cloudMessage(a);
        if (a.cloud !== undefined && (!mac || !host.cloud)) throw new Error("This runner can't take a thread from another Mac's queue, so it wasn't started.");
        // An agent's with nobody named would start as the user's own.
        if (a.by === 'agent' && !starter) throw new Error("This new thread is an agent's, but doesn't say which thread asked for it, so it wasn't started.");
        const { thread } = await this.withPhoneMedia(a.images, a.videos, async (images, videos) => { const make = () => host.create({
          text,
          ...(mac ? { id: mac.id, fromMac: mac.message } : {}),
          ...(images.length ? { images } : {}),
          ...(videos.length ? { videos } : {}),
          ...(typeof a.cwd === 'string' ? { cwd: a.cwd } : {}),
          ...(typeof a.accountId === 'string' ? { accountId: a.accountId } : {}),
          ...(typeof a.poolId === 'string' ? { poolId: a.poolId } : {}),
          ...(typeof a.poolId === 'string' && isProvider(a.provider) ? { provider: a.provider } : {}),
          ...(typeof a.model === 'string' ? { model: a.model } : {}),
          ...(isEffortLevel(a.effort) ? { effort: a.effort } : {}),
          ...(mode ? { permissionMode: mode } : {}),
          // Asked for by a thread on the main Mac (its runner puts the line
          // first: cross-runner.ts startedHeader and askedHeader, rpc.ts): that thread's
          // words, held to the new thread's own mode (new-threads.ts,
          // startCeiling; Codex's review of Daybreak finding 224).
          ...(sentByAgent(text) || /^\[(?:Started|Asked for) by thread [A-Za-z0-9_-]+ on /.test(text) || a.by === 'agent' ? { fromThread: true as const } : {}),
          // And that thread started it, not Mike: without a starter it read
          // as his own (live memory writes, "Started by: the user" to the
          // card reviewer, a first turn that was his; 10 Dec 2026). A
          // starter this runner doesn't have counts as remote to the memory
          // vault. Said by the command, never read from the brief: Mike
          // pasting such a first line is still Mike. A row of its own
          // (detached), as nothing here says its result reaches its starter:
          // it isn't put away as a finished helper (quiet-inbox.ts).
          // Unless the main Mac passes its replies back (`passedBack`, API
          // 138, far-reports.ts): then it's put away once finished, as a
          // nested helper is (13 Dec 2026).
          ...(starter ? { startedBy: { kind: 'thread' as const, label: 'Agent', threadId: starter, ...(a.passedBack === true ? { passedBack: true as const } : {}) }, detached: true } : {}),
          // The thread that asked is held back by outside content (API 135):
          // this one starts held back too, as one it started on its own
          // runner would (runner/outside.ts). Only ever holding back.
          ...(typeof a.outside === 'string' && a.outside ? { outside: a.outside.slice(0, 40) } : {}),
          ...origin,
        });
          if (!mac) return make();
          await host.cloud!.take(mac.id, mac.message.messageId, make, () => host.cloud!.send(mac.id, text, images, mac.message));
          return { thread: { id: mac.id } };
        });
        return { threadId: thread.id };
      }
      case 'interrupt': {
        if (!host.interrupt) throw new Error("This runner can't stop a turn from another Mac.");
        await host.interrupt(needThread(), { byMike: a.by !== 'agent' });
        return undefined;
      }
      case 'call': {
        // Only what relay.ts CALLS allows, checked again here: the backend
        // isn't trusted to have checked, and nothing here may answer with
        // file contents or tool output (step 4 brings those, scrubbed).
        const params = a.params && typeof a.params === 'object' ? (a.params as Record<string, unknown>) : {};
        // The Mac's Move sheet (threads.movePreview): this runner's thread
        // described, or, as the target, where it would go. Both only plan.
        if (a.method === 'requests.confirmStart') {
          if (a.from !== 'mac' || typeof params.approvalId !== 'string' || typeof params.claim !== 'string' || !host.confirmRequestStart) {
            throw new Error("This runner can't confirm a request to start a thread.");
          }
          const release = params.release === true;
          // An old queued click can no longer lead to a claim. Leave the
          // live card alone if the main Mac has already waited for its reply.
          if (!release && this.deps.clock.now() - c.createdAt >= 30_000) return { result: false };
          return { result: (await host.confirmRequestStart(needThread(), params.approvalId, params.claim, release)) === true };
        }
        if (a.method === 'moves.describe') {
          if (!host.moveDescribe) throw new Error("This runner can't move threads.");
          return { result: await host.moveDescribe(needThread()) };
        }
        if (a.method === 'moves.preview') {
          if (!host.movePreview) throw new Error("This runner can't move threads.");
          const info = moveInfoFrom(params.info);
          if (!info) throw new Error("The move preview didn't say what thread it's for.");
          return { result: await host.movePreview({ info, ...(typeof params.cwd === 'string' && params.cwd ? { cwd: params.cwd } : {}), ...(typeof params.accountId === 'string' && params.accountId ? { accountId: params.accountId } : {}) }) };
        }
        // Year-long token… from the main Mac's Settings > Runners: only its own
        // (a phone's command never says from: "mac"), and the answer is a
        // state and the claude.ai page, never the token.
        // Use this Mac's Claude logins, from the main Mac's Settings > Runners
        // (login-share.ts): only a command the owner key queued (from:
        // "mac"), never a phone's or another runner's. The answers carry
        // a public key and how each login went, never a token.
        if (a.method === 'logins.sealKey' || a.method === 'logins.share') {
          if (a.from !== 'mac') throw new Error("Only the main Mac shares its logins with this runner.");
          // One left waiting in the backend while this runner was away is
          // stale: the main Mac sends what's true now when it sees it's back,
          // and an old one could put back logins switched off since.
          if (this.deps.clock.now() - c.createdAt > SHARE_STALE_MS) throw new Error('That was sent a while ago; the main Mac sends it again.');
          if (a.method === 'logins.sealKey') {
            if (!host.loginsSealKey) throw new Error("This runner can't take another Mac's logins.");
            return { result: { key: host.loginsSealKey() } };
          }
          if (!host.loginsShare) throw new Error("This runner can't take another Mac's logins.");
          if (!Array.isArray(params.logins)) throw new Error('Which logins?');
          return { result: await host.loginsShare(params.logins as { email: unknown; box: unknown }[], c.createdAt) };
        }
        // A thread the main Mac starts on this cloud runner. Never a phone's.
        if (a.method === 'cloud.prepare' || a.method === 'cloud.thread' || a.method === 'github.signIn') {
          if (a.from !== 'mac' || !host.cloud) throw new Error("This runner can't get ready for a thread from another Mac.");
          if (a.method === 'cloud.prepare') return { result: await host.cloud.prepare(params as Parameters<typeof host.cloud.prepare>[0]) };
          if (a.method === 'cloud.thread') {
            if (!isUuid(params.id)) throw new Error('Which thread?');
            return { result: await host.cloud.thread(params.id, params.refuse === true) };
          }
          if (params.action !== 'start' && params.action !== 'check' && params.action !== 'cancel') throw new Error('Start, check or cancel?');
          return { result: await host.cloud.gitHub(params.action) };
        }
        if (a.method === 'accounts.yearToken') {
          if (!host.yearToken) throw new Error("This runner can't make tokens from another Mac.");
          if (a.from !== 'mac') throw new Error('Only the main Mac makes a token for a login here.');
          if (typeof params.accountId !== 'string' || !params.accountId) throw new Error('Which login?');
          if (params.code !== undefined && typeof params.code !== 'string') throw new Error('code must be a string');
          return {
            result: await host.yearToken(params.accountId, {
              ...(typeof params.code === 'string' ? { code: params.code } : {}),
              ...(params.check === true ? { check: true } : {}),
              ...(params.cancel === true ? { cancel: true } : {}),
            }),
          };
        }
        // Use a reset from the main Mac, on one of this runner's logins its
        // own runner has no twin of (rpc.ts useResetElsewhere). Mike's click
        // there; never a phone's.
        if (a.method === 'accounts.useReset') {
          if (!host.useReset) throw new Error("This runner can't use a reset from another Mac.");
          if (a.from !== 'mac') throw new Error('Only the main Mac uses a reset for a login here.');
          if (typeof params.accountId !== 'string' || !params.accountId) throw new Error('Which login?');
          return { result: await host.useReset(params.accountId) };
        }
        if (a.method !== 'files.list') throw new Error(`${String(a.method)} can't be asked of this runner`);
        const list = listFolderFor({ path: params.path });
        return { result: { ...list, entries: list.entries.slice(0, CALL_ENTRIES), truncated: list.truncated || list.entries.length > CALL_ENTRIES } };
      }
      case 'picture':
        await this.sendHeldPicture(needThread(), Number(a.seq), Number(a.index));
        return undefined;
      case 'share': {
        // The website's Stop sharing, Share again and New link (API 8).
        if (a.access !== 'off' && a.access !== 'link') throw new Error('access is "off" or "link"');
        await host.share(needThread(), { access: a.access, ...(a.newLink === true ? { newLink: true } : {}) });
        // Its row now, not with the next batch: the Mac that asked through
        // the relay reads the link from it as soon as this is done.
        await this.writeRowNow(needThread());
        return undefined;
      }
      case 'page': {
        // An API 1 phone's "Load earlier messages": up to PAGE_SIZE text
        // messages before beforeSeq, marked as paged so its phone:thread
        // shows them for a day (the rows are all there already since API 2).
        const id = needThread();
        const before = Number(a.beforeSeq);
        if (!Number.isFinite(before) || before <= 1) throw new Error('nothing earlier');
        const { events } = this.deps.runner.events(id, { beforeSeq: before, limit: PAGE_EVENTS });
        const now = this.deps.clock.now();
        // Text only: it's for a phone from before API 2, which never shows tool rows.
        const cuts = this.deps.runner.cuts?.(id) ?? [];
        const page = events
          .filter((e) => !cuts.some((c) => e.seq >= c.from && e.seq <= c.to))
          .map((e) => toMessageDoc(id, e, this.scrubber.safeText))
          .filter((m): m is MessageDoc => Boolean(m) && m!.role !== 'tool' && m!.role !== 'note')
          .slice(-PAGE_SIZE)
          .map((m) => ({ ...m, pagedAt: now }));
        await this.appendMessages(page);
        return undefined;
      }
      case 'press': {
        // A reply button (API 59). Pressing twice is harmless: a pressed
        // button comes back as it is (buttons.ts pressButton).
        if (!host.pressButton) throw new Error("This runner can't press a button from the phone.");
        if (typeof a.buttonId !== 'string' || !/^[a-z0-9]{8}$/.test(a.buttonId)) throw new Error('no button');
        const r = (await host.pressButton(needThread(), a.buttonId)) as { button?: ReplyButton } | undefined;
        // The thread it started or messaged, so the phone can open it once
        // the press is done (its row goes up first, as a create's does).
        const pressed = r?.button?.pressed?.threadId;
        return pressed ? { threadId: pressed } : undefined;
      }
      case 'designReviews': {
        // The phone's Reviews sheet (API 86): with no id the thread's pending
        // reviews, with one that review (or the one an id's start names, as
        // a review: link may give) for the phone, with no paths in it.
        if (!host.listReviews || !host.getReview) throw new Error("Update the thread's runner to read reviews on the phone.");
        const id = needThread();
        if (a.reviewId === undefined) {
          const { reviews } = (await host.listReviews(id)) as { reviews: DesignReview[] };
          return { result: { reviews: reviews.slice(0, 100).map((r) => ({ id: r.id, title: r.title })), truncated: reviews.length > 100 } };
        }
        if (typeof a.reviewId !== 'string' || !/^[a-zA-Z0-9-]{1,200}$/.test(a.reviewId)) throw new Error('Invalid review id.');
        let review: DesignReview;
        try {
          review = ((await host.getReview(id, a.reviewId)) as { review: DesignReview }).review;
        } catch {
          throw new Error('That review link is missing or names more than one review. Open Reviews to choose one.');
        }
        // Its stills go up now, and only now: a review nobody opens on the
        // phone keeps its pictures on the Mac. Seq 0 keeps them out of the
        // thread's own pictures (phone:images reads by seq), and each row is
        // named by its src, which carries the review's id.
        // A shot's video or sound (API 106) goes the same way, and only to a
        // backend that takes sounds among its pictures.
        const found = await reviewStills(review, this.deps.home ? paths.media(this.deps.home, id) : undefined);
        const playOk = (this.backendApiVersion ?? 0) >= REVIEW_MEDIA_API_VERSION;
        const stills = playOk ? found.stills : found.stills.filter((s) => !s.media);
        const result = { review: phoneReview(review, found.noPreview, playOk ? found.media : new Set()) };
        if (Buffer.byteLength(JSON.stringify(result)) > 250 * 1024) throw new Error('This review is too large for the phone. Open it on the Mac.');
        if (stills.length) {
          // path is the opaque src too, so no path on this Mac goes up.
          this.pendingReplyImages.push(...stills.map((s) => ({ threadId: id, seq: 0, path: s.src, src: s.src, read: s.read, within: s.within, ...(s.media ? { media: true as const } : {}) })));
          this.scheduleFlush();
        }
        return { result };
      }
      case 'respondReview': {
        const respond = host.respondReview;
        if (!respond) throw new Error("Update the thread's runner to answer reviews on the phone.");
        if (typeof a.reviewId !== 'string' || !Number.isSafeInteger(a.revision) || Number(a.revision) < 0) throw new Error('Invalid review or revision.');
        // Marks' cut-outs (API 106) come as the command's photos, as a
        // send's do, and are kept by reviews.respond before they go.
        const reviewId = a.reviewId;
        // Its marks join the ones saved on the Mac (mergePhoneMarks).
        await this.withPhoneImages(a.images, async (images) => {
          let draft = draftFromPhone(a.draft, images);
          if (draft.marks?.length) {
            if (!host.getReview) throw new Error("Update the thread's runner to mark reviews on the phone.");
            const { review } = (await host.getReview(needThread(), reviewId)) as { review: DesignReview };
            draft = mergePhoneMarks(review, draft);
          }
          return respond(needThread(), reviewId, Number(a.revision), draft);
        });
        return undefined;
      }
      case 'slashCommands': {
        // The phone's palette (API 62): the thread's list, as the Mac
        // app's threads.commands has it, sent back as the command's result.
        if (!host.threadCommands) throw new Error("This runner can't list a thread's commands for the phone.");
        const r = (await host.threadCommands(needThread())) as { commands?: unknown[] } | undefined;
        return { result: r?.commands ?? [] };
      }
      case 'parseView': {
        // The website's saved view in words (API 159; docs/protocol/task-workspace.md,
        // "Saved views on the website"): tasks.parseView's answer, as it is, for no thread.
        if (!host.parseView) throw new Error("This runner can't read views for the website.");
        if (!this.deps.taskWorkspace?.()) throw new Error("Tasks isn't on for this runner, so it can't read views.");
        if (this.deps.clock.now() - c.createdAt > PARSE_VIEW_STALE_MS) throw new Error('That was asked a while ago, so it was not read. Try again.');
        // A bad sentence or view fails it with tasks.parseView's own words.
        return { result: await host.parseView({ text: a.text, current: a.current }) };
      }
      case 'prStates': {
        // What a PR's pill on a phone or the website says of it (API 175): a
        // list, as an address can't be an object key everywhere it goes.
        if (!host.prStates) throw new Error("This runner can't look up pull requests for the phone.");
        if (this.deps.clock.now() - c.createdAt > PR_STATES_STALE_MS) throw new Error('That was asked a while ago, so it was not looked up.');
        const urls = Array.isArray(a.urls) ? a.urls.filter((u): u is string => typeof u === 'string').slice(0, 40) : [];
        const { states, titles } = await host.prStates(urls);
        return { result: urls.flatMap((url) => (states[url] ? [{ url, state: states[url], ...(titles[url] ? { title: titles[url] } : {}) }] : [])) };
      }
      case 'askTask': {
        // A task's Ask librarian box on a phone or the website (API 177;
        // docs/protocol/task-workspace.md, "Asking from the phone and the
        // website"): a question, or a button's or Undo's changes, for no thread.
        if (!host.askTask || !host.applyTaskChanges) throw new Error("This runner can't ask the librarian for the phone.");
        if (!this.deps.taskWorkspace?.()) throw new Error("Tasks isn't on for this runner, so it can't ask about one.");
        if (this.deps.clock.now() - c.createdAt > ASK_TASK_STALE_MS) throw new Error('That was asked a while ago, so nothing was changed. Try again.');
        // What it changed reaches the apps as the tasks do, so not here too.
        if (a.changes !== undefined) return { result: { undo: host.applyTaskChanges({ changes: a.changes, undo: a.undo }).undo } };
        return { result: await host.askTask({ taskId: a.taskId, text: a.text, turns: a.turns }) };
      }
      case 'save': {
        // A box's thread, saved out of the box before it sleeps or is
        // archived (docs/protocol/boxes.md, "Box mode"). Only the backend sends it.
        if (!host.save) throw new Error("This runner isn't a box, so it has nothing to save.");
        return { result: await host.save(needThread()) };
      }
      case 'schedule': {
        if (!host.schedule) throw new Error('this runner can\'t change schedules');
        if (typeof a.scheduleId !== 'string' || !a.scheduleId) throw new Error('no schedule');
        if (a.action !== 'pause' && a.action !== 'resume' && a.action !== 'run') throw new Error('action is "pause", "resume" or "run"');
        await host.schedule({ scheduleId: a.scheduleId, action: a.action });
        return undefined;
      }
      default:
        throw new Error(`unknown command ${c.kind}`);
    }
  }
}

// A deployment on Convex cloud, whose plans have the Free limits convex-use.ts warns about.
// A command's `why` for the note an archive or unarchive leaves (convex/relay.ts keeps it).
function noteWhy(why: unknown): { why?: string } {
  return typeof why === 'string' && why.trim() ? { why: why.trim().slice(0, 300) } : {};
}

export function isConvexCloud(url: string | undefined): boolean {
  try {
    return url !== undefined && /\.convex\.cloud$/.test(new URL(url).hostname);
  } catch {
    return false;
  }
}
