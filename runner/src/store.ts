import type { HighlightState } from './highlights.ts';
import type { CiRunsState } from './ci-runs.ts';
import fs from 'node:fs';
import path from 'node:path';
import type { CloudStartStep, WaitingForRoom, MailReply, Ask, AskAnswer, NeedsWho, DesignReview, ReplyButton, ReviewDraft, EffortLevel, MessageOrigin, PanelRequest, PermissionMode, ThreadShare, PersistedEvent, Provider, ArchivedBy, ArchiveVerdict, Subagent, ThreadProject, ThreadSchedule, ThreadStartedBy, ThreadStatus, OutsideMark, ImageRef, LooseEnd, ContextUsage, LabReviewLedger, ReviewFinding } from './protocol.ts';
import { isPermissionMode } from './protocol.ts';
import { atomicWriteFileSync, sleepSync } from './fsutil.ts';
import { paths } from './config.ts';
import type { WorktreeRecord } from './worktrees.ts';
import { personOf, type LateChecks, type WakeWhen } from './wake-when.ts';
import { emailsOf, type Email } from './mail-watch.ts';
import { askRuleOf, type RuleAsk } from './rule-cards.ts';
import type { ThreadMoving } from './moves.ts';
import type { SiblingNote } from './cross-thread.ts';
import type { CouncilRecord } from './council.ts';

// Review by another lab's ledger as the runner keeps it: what goes on the
// card (LabReviewLedger), plus where it is. delivered: the latest round's
// findings went to the agent; answered: the round whose answers the
// agent's turn gave (and the card showed).
// baseLines, fixLines: a fix-size cap's counts, gone since 7 Dec 2026; kept
// in the type so ledgerCard still strips them from older records.
// cause: the reviewer's word on whether the change caused a finding or it
// was there before. The runner's own: the card and the backend don't get it.
export type LedgerFinding = ReviewFinding & { cause?: 'change' | 'before' };
export type LabLedger = Omit<LabReviewLedger, 'findings'> & { findings: LedgerFinding[]; delivered?: number; answered?: number; baseLines?: number; fixLines?: number; basePanel?: true };
// A reviewer's verdict: its findings, none when nothing holds up.
export type ReviewVerdict = { findings: Pick<LedgerFinding, 'severity' | 'claim' | 'where' | 'case' | 'cause'>[] };

// `notOwner`: sent with a key or by an agent, not written by Mike
// (runner/messages.ts fromMike), kept so it still isn't his once queued.
export type CloudStart = { newId: string; step: CloudStartStep; message?: string; repo?: string; at?: string };
export type QueuedSend = { persistentOnce?: true; fastOnce?: 'claude' | 'codex'; beforeMessage?: true; retryAfterInterrupt?: true; preserveSchedule?: boolean; scheduledSince?: number; waitForRoom?: 'reset' | 'message'; turnId: string; text: string; images: ImageRef[]; videos?: ImageRef[]; origin?: MessageOrigin; wakeReason?: string; reply?: MailReply; scheduleId?: string; reviewId?: string; reviewResponse?: ReviewDraft; answers?: AskAnswer[]; editOf?: number; ceiling?: PermissionMode; seq?: number; outside?: string; byOwner?: true; notOwner?: true };

// What thread.json holds: the public summary fields plus a few internal ones.
// A report held for a thread from one it started (runner/nested.ts).
// `ceiling`: the most access the starter may have when it's passed on
// (runner/ceiling.ts).
// `outside`: written while its sender read an email (runner/outside.ts).
type HeldReport = { from: string; text: string; at: string; ceiling?: PermissionMode; outside?: string };
// An email kept for a thread's next turn (runner/mail.ts).
// `wake`: it woke a Codex thread (KeptWait.id).
export type HeldMail = { text: string; at: string; wake?: string };
// The wait in words an email or message ended, for "Not it, keep waiting"
// to put back (runner/mail.ts, keepWaiting). `id`: the message to its agent
// about it, or on a Codex thread the HeldMail kept for its next one.
// `until` is absent for a wait with no latest time.
// `begun`: that message's turn has started, so a limit or a lost network since
// is about it. `read`: the agent had read it. `more`: others matched to the
// same wait while this one had it awake, only here (ThreadRecord.mailAgain).
export type KeptWait = { id: string; from: string; app?: string; begun?: true; read?: true; more?: Email[]; wait: { said: string; topic?: string; person?: string; by?: 'agent'; until?: string; ceiling?: PermissionMode } };
// "Not it, keep waiting", until the turn it stops is over (runner/mail.ts,
// endPutBack), so a runner that stops first leaves it to the next (recover).
// `said`: the wait it was put back to; `note`: the line for the thread;
// `id`, `from`, `app`, `read`: the message it was about (KeptWait).
export type PutBack = { id: string; from: string; app?: string; said: string; note: string; read?: true };
type PressNote = { id: string; line: string; told?: { seq: number; inFlight?: boolean } };

// A thread's press notes as read from disk, where another runner may have
// written them (a moved thread's thread.json is the old runner's word):
// only well-formed ones, and no more than Runner.notePress keeps (20 told,
// one per button untold). `presses: {}` from a moved thread stopped the
// runner at every start, as recover went through it (security review, 11
// Nov 2026, finding 96).
const MAX_PRESSES = 20 + 200;
const MAX_PRESS_LINE = 2000;
function cleanPresses(raw: unknown): PressNote[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: PressNote[] = [];
  for (const p of raw.slice(-MAX_PRESSES)) {
    if (!p || typeof p !== 'object') continue;
    const { id, line, told } = p as Record<string, unknown>;
    if (typeof id !== 'string' || typeof line !== 'string') continue;
    const note: PressNote = { id: id.slice(0, 200), line: line.slice(0, MAX_PRESS_LINE) };
    if (told && typeof told === 'object') {
      const { seq, inFlight } = told as Record<string, unknown>;
      if (typeof seq === 'number' && Number.isFinite(seq)) note.told = { seq, ...(inFlight === true ? { inFlight: true } : {}) };
    }
    out.push(note);
  }
  return out.length ? out : undefined;
}

// What a thread.json read from disk may hold where the runner goes through
// a list or a field of an object, put in the shape the runner expects: a
// list that isn't one goes (or is empty, for the two every record has), as
// do its entries that aren't the kind it holds, and an object that isn't
// one goes. Another runner may have written it (a move), and recover,
// summary and the start loop walk these for every thread: `presses: {}`,
// then `queue: {}`, stopped the runner at every start (security review and
// Muse's review of the fix, 11 Nov 2026, finding 96). True if it changed.
const OBJECT_LISTS = ['heldReports', 'heldMail', 'waitingOn', 'pendingReview', 'reviews', 'buttons', 'subagents', 'projects', 'rewinds', 'queue', 'messageRecoveries'];
const STRING_LISTS = ['fromMac', 'reviewDeliveries', 'allowRules', 'pendingApprovals', 'projectsLeft', 'projectsTold', 'vaultTold', 'vaultViews', 'ruleNews'];
const NUMBER_LISTS = ['interruptedMessages', 'withheldSeqs'];
const OBJECTS = ['cloudStart', 'wakeCeiling', 'interruptedCeilings', 'needs', 'looseEnds', 'stoppedWork', 'stoppedMidTurn', 'highlights', 'worktree', 'handoff', 'moved', 'startedBy', 'labReview', 'labReviewOwed', 'labReviewSource', 'reviewVerdict', 'finished', 'lateChecks', 'wakeNews', 'ruleAsks'];
const NESTED: [string, string, 'object' | 'string' | 'number'][] = [
  ['needs', 'asks', 'object'],
  ['needs', 'ticked', 'number'],
  ['needs', 'resolved', 'number'],
  ['needs', 'open', 'string'],
  ['needs', 'next', 'string'],
  ['looseEnds', 'ends', 'object'],
  ['stoppedWork', 'what', 'string'],
  ['highlights', 'items', 'object'],
  ['highlights', 'edited', 'string'],
  ['highlights', 'removed', 'string'],
  ['labReview', 'findings', 'object'],
  ['labReview', 'panel', 'object'],
  ['reviewVerdict', 'findings', 'object'],
  ['labReviewSource', 'reviewers', 'object'],
  ['labReviewSource', 'tried', 'string'],
  ['ruleAsks', 'items', 'object'],
];
// The longest a wake's line for the agent is (wake-when.ts, lateNews: the
// agent's words, 300 at most, a topic of 80 and a few sentences).
const WAKE_NEWS_MAX = 2000;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v : undefined);
function putBackOf(raw: unknown): PutBack | undefined {
  if (!isObject(raw)) return undefined;
  const [id, from, said, note, app] = [text(raw.id), text(raw.from), text(raw.said), text(raw.note), text(raw.app)];
  if (!id || !from || !said || !note) return undefined;
  return { id, from, ...(app ? { app } : {}), said, note, ...(raw.read === true ? { read: true as const } : {}) };
}
// A kept wait as read from disk: only the shape the runner writes.
function keptWaitOf(raw: unknown): KeptWait | undefined {
  if (!isObject(raw) || !isObject(raw.wait)) return undefined;
  const { id, from } = raw;
  const { said, topic, by, until, ceiling } = raw.wait;
  if (!text(id) || !text(from) || !text(said)) return undefined;
  const person = personOf(raw.wait.person);
  const more = emailsOf(Array.isArray(raw.more) ? raw.more : []);
  return {
    id: id as string,
    from: from as string,
    ...(text(raw.app) ? { app: raw.app as string } : {}),
    ...(raw.begun === true ? { begun: true as const } : {}),
    ...(raw.read === true ? { read: true as const } : {}),
    ...(more.length ? { more } : {}),
    wait: {
      said: said as string,
      ...(text(topic) ? { topic: topic as string } : {}),
      ...(person ? { person } : {}),
      ...(by === 'agent' ? { by } : {}),
      ...(typeof until === 'string' && Number.isFinite(Date.parse(until)) ? { until } : {}),
      ...(isPermissionMode(ceiling) ? { ceiling } : {}),
    },
  };
}
function listOf(v: unknown, kind: 'object' | 'string' | 'number'): unknown[] | undefined {
  if (!Array.isArray(v)) return undefined;
  return v.filter((x) => (kind === 'object' ? isObject(x) : typeof x === kind));
}
// A project coordinator's hidden helper thread, from before coordinators
// were removed (16 Dec 2026). It was never in any list, so the runner leaves
// its folder on disk and doesn't load it, rather than show it as a thread.
export function retiredHelper(rec: ThreadRecord): boolean {
  return typeof (rec as { coordinatorHelperFor?: unknown }).coordinatorHelperFor === 'string';
}

export function normaliseRecord(rec: Record<string, unknown>, trackChanged = true): boolean {
  const before = trackChanged ? JSON.stringify(rec) : undefined;
  if (!rec.model || (rec.explicitModel !== 'pickerId' && rec.explicitModel !== 'modelId' && rec.explicitModel !== 'unresolved')) delete rec.explicitModel;
  if (typeof rec.modelFallback !== 'boolean' || !rec.poolId) delete rec.modelFallback;
  if (rec.codexSessionMode !== 'regular' && rec.codexSessionMode !== 'web') delete rec.codexSessionMode;
  if (typeof rec.clearedAtSeq !== 'number' || !Number.isSafeInteger(rec.clearedAtSeq) || rec.clearedAtSeq < 0) delete rec.clearedAtSeq;
  for (const k of OBJECTS) if (rec[k] !== undefined && !isObject(rec[k])) delete rec[k];
  for (const [k, kind] of [...OBJECT_LISTS.map((k) => [k, 'object'] as const), ...STRING_LISTS.map((k) => [k, 'string'] as const), ...NUMBER_LISTS.map((k) => [k, 'number'] as const)]) {
    if (rec[k] === undefined) continue;
    const list = listOf(rec[k], kind);
    if (list) rec[k] = list;
    else delete rec[k];
  }
  rec.queue ??= [];
  rec.pendingApprovals ??= [];
  for (const [o, k, kind] of NESTED) {
    const obj = rec[o];
    if (!isObject(obj) || obj[k] === undefined) continue;
    const list = listOf(obj[k], kind);
    if (list) obj[k] = list;
    else delete obj[k];
  }
  if (isObject(rec.needs)) {
    const next = Array.isArray(rec.needs.next) ? rec.needs.next : undefined;
    // Rows started in a new thread: only well-formed ones, for rows the card has.
    if (rec.needs.carried !== undefined) {
      const kept = Array.isArray(rec.needs.carried) && next ? rec.needs.carried.filter((c: unknown) => isObject(c) && Number.isInteger(c.index) && typeof c.text === 'string' && next[c.index as number] === c.text && typeof c.threadId === 'string' && c.threadId) : [];
      if (kept.length) rec.needs.carried = kept;
      else delete rec.needs.carried;
    }
    if (!next || next.length < 2 || rec.needs.nextPick !== 'one') {
      delete rec.needs.nextPick;
      delete rec.needs.nextSuggested;
    } else if (
      rec.needs.nextSuggested !== undefined &&
      (typeof rec.needs.nextSuggested !== 'number' || !Number.isInteger(rec.needs.nextSuggested) || rec.needs.nextSuggested < 0 || rec.needs.nextSuggested >= next.length)
    ) {
      delete rec.needs.nextSuggested;
    }
  }
  // An ask's rule parts are drawn and sent on as text: one that isn't goes
  // (its card's click is then refused, as it isn't what the proposal says).
  if (isObject(rec.needs) && Array.isArray(rec.needs.asks)) {
    for (const a of rec.needs.asks) {
      if (!isObject(a) || a.rule === undefined) continue;
      const rule = askRuleOf(a.rule);
      if (rule) a.rule = rule;
      else delete a.rule;
    }
  }
  // looseEnds is drawn from its ends; one without them is no check. The
  // Highlights need both their lists, so without either they start again.
  if (isObject(rec.looseEnds) && !Array.isArray(rec.looseEnds.ends)) delete rec.looseEnds;
  // Rule asks are read by their card's seq, each by its index, proposal and words.
  if (isObject(rec.ruleAsks)) {
    // Each is signed and checked against the signed proposal before Add does anything (rule-cards.ts).
    const items = Array.isArray(rec.ruleAsks.items) ? rec.ruleAsks.items.filter((h: Record<string, unknown>) => Number.isInteger(h.index) && typeof h.id === 'string' && typeof h.question === 'string' && typeof h.rel === 'string' && typeof h.where === 'string' && Array.isArray(h.lines) && h.lines.every((l) => typeof l === 'string') && (h.replaces === undefined || (Array.isArray(h.replaces) && h.replaces.every((l) => typeof l === 'string'))) && (h.show === undefined || askRuleOf(h.show) !== undefined) && (h.more === undefined || Number.isInteger(h.more)) && (h.project === undefined || (isObject(h.project) && typeof h.project.id === 'string' && typeof h.project.title === 'string' && (h.project.folder === undefined || typeof h.project.folder === 'string'))) && (h.sig === undefined || typeof h.sig === 'string')) : [];
    if (typeof rec.ruleAsks.seq !== 'number' || !items.length) delete rec.ruleAsks;
    else rec.ruleAsks.items = items;
  }
  // Who a wait in words is for is drawn, and goes in the notes it wakes with.
  const inWords = rec.wakeWhen;
  if (isObject(inWords) && inWords.person !== undefined) {
    const person = personOf(inWords.person);
    if (person) inWords.person = person;
    else delete inWords.person;
  }
  if (rec.keepWait !== undefined) {
    const kept = keptWaitOf(rec.keepWait);
    if (kept) rec.keepWait = kept;
    else delete rec.keepWait;
  }
  if (rec.putBack !== undefined) {
    const back = putBackOf(rec.putBack);
    if (back) rec.putBack = back;
    else delete rec.putBack;
  }
  if (rec.mailAgain !== undefined) {
    const emails = emailsOf(Array.isArray(rec.mailAgain) ? rec.mailAgain : []);
    if (emails.length) rec.mailAgain = emails;
    else delete rec.mailAgain;
  }
  // A lab review's ledger is read as its rounds and findings.
  if (isObject(rec.labReview) && !(typeof rec.labReview.rounds === 'number' && Array.isArray(rec.labReview.findings))) delete rec.labReview;
  if (rec.reviewHeldForMike !== undefined && rec.reviewHeldForMike !== true) delete rec.reviewHeldForMike;
  if (isObject(rec.highlights) && !(Array.isArray(rec.highlights.items) && Array.isArray(rec.highlights.edited))) delete rec.highlights;
  // A wait is on a thread, by its id (both sleep waitingOn and in-flight pendingReview).
  for (const field of ['waitingOn', 'pendingReview'] as const) {
    if (!Array.isArray(rec[field])) continue;
    const waits = rec[field].filter((w) => typeof w.threadId === 'string' && typeof (w.title ?? '') === 'string' && (w.done === undefined || (isObject(w.done) && typeof (w.done.reply ?? '') === 'string' && typeof (w.done.why ?? '') === 'string')));
    // A `by` that isn't one is dropped, and the wait counts as from the least (hibernation.ts, mayHear).
    // One saved by a thread in the old sandbox (`confined: true`) counts as the least too.
    for (const w of waits) {
      if (w.by !== undefined && !(isObject(w.by) && ['ask', 'plan', 'auto', 'full'].includes(w.by.mode) && (w.by as { confined?: unknown }).confined !== true)) delete w.by;
      if (w.seq !== undefined && !(Number.isInteger(w.seq) && w.seq >= 0)) delete w.seq;
      if (field === 'pendingReview') w.review = true;
    }
    if (field === 'pendingReview' && !waits.length) delete rec.pendingReview;
    else rec[field] = waits;
  }
  // What it said last, which a wait on it carries.
  if (isObject(rec.finished) && rec.finished.reply !== undefined && typeof rec.finished.reply !== 'string') delete rec.finished.reply;
  if (isObject(rec.finished) && rec.finished.outside !== undefined && typeof rec.finished.outside !== 'string') delete rec.finished.outside;
  if (isObject(rec.reviewVerdict) && !Array.isArray(rec.reviewVerdict.findings)) delete rec.reviewVerdict;
  if (!isObject(rec.reviewReminder) || typeof rec.reviewReminder.reply !== 'string' ||
    typeof rec.reviewReminder.cwd !== 'string' || (rec.reviewReminder.outside !== undefined && typeof rec.reviewReminder.outside !== 'string')) delete rec.reviewReminder;
  const source = rec.labReviewSource;
  if (isObject(source) && (typeof source.turnId !== 'string' || !Number.isInteger(source.seq) ||
    [source.ask, source.reply, source.cwd, source.outside].some(x => x !== undefined && typeof x !== 'string') ||
    (source.backup !== undefined && (!isObject(source.backup) || typeof source.backup.from !== 'string' || typeof source.backup.to !== 'string')))) delete rec.labReviewSource;
  if (rec.presses !== undefined) {
    const presses = cleanPresses(rec.presses);
    if (presses) rec.presses = presses;
    else delete rec.presses;
  }
  // Why it last woke by itself, as a line for its agent (Runner.takeWakeNews).
  // Another runner may have written it (a move): only the shape, and the
  // length, the runner writes.
  if (isObject(rec.wakeNews)) {
    const n = rec.wakeNews;
    const told = n.told;
    const ok = typeof n.text === 'string' && n.text.length <= WAKE_NEWS_MAX && (n.check === undefined || typeof n.check === 'string') && (n.at === undefined || typeof n.at === 'string') &&
      (told === undefined || (isObject(told) && Number.isFinite(told.seq) && (told.inFlight === undefined || told.inFlight === true) && (told.deferred === undefined || told.deferred === true)));
    if (!ok) delete rec.wakeNews;
  }
  // A link tally another runner wrote (a move): counts only, never too many
  // (MAX_THREAD_LINKS and MAX_LINK_KEY in cross-thread.ts).
  if (rec.links !== undefined) {
    const ok = isObject(rec.links) && Object.keys(rec.links).length <= 40 && Object.entries(rec.links).every(([k, v]) => k.length <= 200 && Number.isFinite(v));
    if (!ok) delete rec.links;
  }
  if (rec.title !== undefined && typeof rec.title !== 'string') rec.title = String(rec.title);
  // A mark that isn't the shape the runner writes still marks it: the
  // thread is held to less until Mike writes, never let off by a bad file.
  if (rec.outside !== undefined && !(isObject(rec.outside) && typeof rec.outside.source === 'string' && rec.outside.source.trim() && typeof rec.outside.since === 'string')) rec.outside = { source: 'outside', since: '' };
  if (rec.outsideAt !== undefined && typeof rec.outsideAt !== 'string') rec.outsideAt = '';
  return before !== undefined && JSON.stringify(rec) !== before;
}

// A follow-up on the card that was started in a new thread
// (threads.carryOn), so a repeat gives back that thread. Cleared with the card.
type CarriedRow = { index: number; text: string; threadId: string };

export type ThreadRecord = {
  id: string;
  title: string;
  cwd: string;
  accountId: string;
  // The pool that picks the login (pools.ts). Absent: pinned to accountId,
  // never moved; every thread from before pools.
  poolId?: string;
  // The pool its folder keeps its threads on (Pool.keepThreads), as last
  // seen: it stays kept there after moving to another folder.
  keptPoolId?: string;
  // Every login in the pool is out of room: the thread carries on by
  // itself at `until` (an ISO time). Kept here so the wait survives a
  // restart; start() re-arms its timer.
  waitingForRoom?: WaitingForRoom;
  // Mike turned off carrying on by itself once its login has room again
  // (the limit box by the composer). Absent: on, the default.
  carryOnAtReset?: false;
  // The turn that stopped at its login's limit, until the next turn
  // starts, so turning carryOnAtReset back on knows it's still stuck there.
  limitHitTurn?: string;
  // When that limit explicitly named Claude's 5-hour window, kept alongside
  // limitHitTurn so rebuilding a pinned thread's wait (setCarryOnAtReset,
  // endWait) still waits on the 5-hour reset rather than a tighter weekly one.
  limitHitKind?: 'five_hour';
  // A turn failed because the API couldn't be reached (errorKind network):
  // the thread carries on by itself once a probe reaches it again
  // (Runner.onNetworkLost). `since` is when the line first went, `tries`
  // the carry-ons sent since. Kept here so the wait survives a restart.
  waitingForNetwork?: { since: string; tries: number };
  // Box mode: a turn was refused with the box's cloud token (errorKind auth):
  // the thread waits, turns held, until the backend has a newer token for
  // its login (Runner.holdForToken, box-token.ts). Kept across restarts.
  // `refusedSetAt`: which token was refused (box.json's tokenSetAt then);
  // `reported`: the backend has heard (boxes:tokenRefused), so a restart
  // before it did says it again, with that version, never a newer one's.
  waitingForToken?: { since: string; turnId: string; refusedSetAt?: number; reported?: boolean };
  // It's to start on the owner's cloud runner, and waits here until it has
  // (cloud-starts.ts): `newId` is the thread there, so asked again it's the
  // same one, and `at` the cloud runner that has been asked for it.
  cloudStart?: CloudStart;
  // On the cloud runner, the messages the main Mac started this thread with,
  // by the ids they had there: each is taken once (cloud-arrivals.ts).
  fromMac?: string[];
  // The runner's own carry-on after that, so if it can't get through
  // either the thread waits again, counting on from the same outage.
  netCarryOn?: { turnId: string; since: string; tries: number };
  // The turn a restart (or a crash, or the Mac restarting) cut off, until
  // the runner that comes next carries it on (Runner.carryOnStopped).
  stoppedMidTurn?: { turnId: string; at: string };
  // That carry-on's turn id: if it's cut off too, it isn't carried on again.
  restartCarryOn?: string;
  // Background work a handover or a restart stopped, until the runner that
  // comes next tells the thread (Runner.tellStoppedWork). Kept here because
  // the stop and the telling happen in different runners.
  stoppedWork?: { what: string[]; at: string };
  // Times it has been woken for that since anyone last wrote to it.
  stoppedWorkWakes?: number;
  provider: Provider;
  model?: string;
  // The requested model survived validation. Defaults and older records
  // that didn't save its origin keep the usual pool spillover.
  explicitModel?: 'pickerId' | 'modelId' | 'unresolved';
  // Schedule opt-in (true: defer first prompt if pool is dry) or opt-out
  // (false: wait for the exact model instead of falling back within the pool).
  modelFallback?: boolean;
  // The most access it may have when its first message reaches its agent:
  // what the thread or schedule that started it had (new-threads.ts,
  // startCeiling). The name is from when only a schedule's had one.
  scheduleStartCeiling?: PermissionMode;
  // The lowest ceiling of the messages in turns since its last completed
  // one: words its agent may not have read (a turn that failed on a limit,
  // the network or a restart before the model got to them). The runner's
  // own carry-ons hold to it (runner/ceiling.ts, carryOnCeiling). Cleared
  // when a turn completes.
  carryCeiling?: PermissionMode;
  effort?: EffortLevel;
  modelInUse?: string; // full id the CLI ran the last turn on
  effortInUse?: EffortLevel; // the level the CLI reported for the last turn
  permissionMode: PermissionMode;
  // It ran in the sandboxed-threads experiment, taken out 16 Nov 2026. Never
  // set now: one that has it won't start (Runner.retiredSandbox), as its
  // owner expected it to stay shut in a container.
  confined?: true;
  // "Plan first": the mode approving the plan goes back to, and the plan
  // waiting for Mike (its plan.proposed itemId).
  modeBeforePlan?: PermissionMode;
  // The least access it has been raised from (threads.update), if ever: its
  // earlier words are still that thread's (librarian.ts look).
  lowestMode?: PermissionMode;
  openPlan?: string;
  status: ThreadStatus;
  createdAt: string;
  updatedAt: string;
  lastActivityAt: string;
  // When the thread last moved to its folder (cwd), if since it was made:
  // a slot lent out after this was lent from under it (lentFolder).
  cwdAt?: string;
  snoozedUntil?: string;
  snoozedUntilRestart?: boolean; // snoozedUntil is UNTIL_RESTART; start() wakes it
  untilRelease?: string; // with snoozedUntilRestart: only a start on another release wakes it
  wakeWhen?: WakeWhen; // hibernated in Mike's words (wake-when.ts)
  // An agent's wait for something to happen (WakeWhen.by) that woke it to
  // check: which threads it woke from, at what seq. Kept through the wake so
  // a snooze again with the same words isn't woken again by the same claim
  // until that thread says more (Codex's review, 13 Nov 2026).
  wakeChecked?: { said: string; from: Record<string, number> };
  // An agent's wait for something to happen whose latest time passed with
  // nothing seen (wake-when.ts, "The latest time passing"): the turns it has
  // been given to check, in a row since Mike last wrote to the thread. Not
  // tied to its words, so saying them another way each time can't start the
  // count again.
  lateChecks?: LateChecks;
  // A wake at a wait's latest time, as a line its agent gets with the
  // thread's next message (Runner.takeWakeNews), so it can say why the
  // thread came back. `told`: the message it went with, as a press's
  // (PressNote): kept if that turn completed, told again otherwise, or if
  // Mike goes back to before it or the thread moves to a fresh session.
  // `check`: the wake sent a message to check (its id), which says it all
  // itself, so the line goes only with another message and is dropped once
  // the check's turn completes. Gone once the thread next sleeps.
  // `at`: when it woke. A line a completed turn heard is kept only
  // LATE_NEWS_KEPT_MS from then.
  // `told.deferred`: what it was told was that the check comes next.
  // `ceiling`: its text repeats its agent's snooze words (runner/ceiling.ts).
  wakeNews?: { text: string; at?: string; told?: { seq: number; inFlight?: true; deferred?: true }; check?: string; ceiling?: PermissionMode };
  // Hibernating until these threads finish (end_turn's waitFor,
  // runner/hibernation.ts): each counts once it has finished (with no new
  // work since), been archived or been deleted.
  // `until`: waits for something in particular, which the librarian
  // judges from its looks at that thread (met), not for any finish.
  // `seq`: with `until`, that thread's last seq when the wait was asked for:
  // only what it says after that counts (hibernation.ts, waitMet). None on
  // a wait from before 3 Dec 2026, where all of it counts, as it did then.
  // `review`: the thread is a review of this one's change (runner/lab-review.ts).
  // A null verdict records a missing one. Only old waits omit the field.
  // `by`: the waiting thread's access when it said to wait (hibernation.ts,
  // mayHear): what it asked to hear isn't passed on once it has more.
  // `council`: one of its council's threads (runner/council.ts), whose
  // finish wakes nobody: the council ends the wait itself.
  waitingOn?: { threadId: string; title: string; until?: string; seq?: number; review?: true; council?: true; by?: { mode: PermissionMode }; done?: { at: string; how: 'finished' | 'met' | 'archived' | 'deleted'; reply?: string; why?: string; verdict?: ReviewVerdict | null; edited?: string[]; outside?: string } }[];
  // Hibernating until Mike's app restarts onto what its turn landed
  // (wait_for_app_restart), not for him: sent as awaitingAppRestart, so the
  // app keeps it under Running. Cleared with the rest of a wait.
  hibernatedForApp?: true;
  // Hibernating until GitHub workflow runs finish (end_turn's waitForRuns,
  // runner/ci-runs.ts, waitRuns): the keys of the ciRuns watches it waits
  // on. Sent as awaitingRuns. Cleared with the rest of a wait.
  waitingOnRuns?: string[];
  // GitHub Actions runs this thread set off (ci-runs.ts).
  ciRuns?: CiRunsState;
  // Its last finished turn (nothing needed, nothing left running) and that
  // turn's reply, for threads waiting on it, including on a runner it
  // moves to (runner/hibernation.ts, reconcileWaits). Cleared by any new
  // work (a message, a turn its CLI opens), so no clock is compared.
  finished?: { at: string; reply?: string; outside?: string; retryReview?: true };
  // Review by another lab (runner/lab-review.ts): reviewOf is set on a
  // review thread (the thread whose change it checks), which never gets a
  // review of its own; labReviews counts the reviews since Mike last wrote.
  reviewOf?: string;
  labReviews?: number;
  // A council (council.ts, runner/council.ts): `council` is the latest one
  // this thread asked for with /council, running or over, and `councilOf`
  // is set on a seat's or the chair's thread (the thread that asked).
  council?: CouncilRecord;
  councilOf?: string;
  // Councils its agent started on its own (ask_council) since the user's
  // last message: the runner refuses past the limit (runner/council.ts).
  councilOwn?: number;
  // The ledger of the review under way (lab-review.ts, LabLedger): its
  // findings and the agent's answers, until Mike next writes.
  labReview?: LabLedger;
  // On a review thread: the verdict its end_turn gave (findings), for the
  // thread it reviewed.
  reviewVerdict?: ReviewVerdict;
  // First reply before asking once more for a verdict. Empty still counts.
  reviewReminder?: { reply: string; cwd: string; outside?: string };
  // On a review thread: Mike stepped in (stopped it) or an authority/control-
  // ceiling check held it for him, so automatic review cleanup must never
  // archive it behind his back.
  reviewHeldForMike?: true;
  // In-flight automatic lab review waits (single reviewer or panel). Kept
  // outside place.ts's SLEEP_FIELDS so waking the thread (an FYI message from
  // another thread, a schedule, or a wake) never orphans the reviewer thread(s)
  // or loses collected panel verdicts. Cleared when delivered, or abandoned
  // when Mike writes, or when the thread is archived or deleted.
  pendingReview?: ThreadRecord['waitingOn'];
  // A review a draining, restarting or stopping runner couldn't start (it
  // makes no threads), for the runner that adopts or loads this one to start.
  // `seq`: where that turn's events end, which its diff is read back from.
  labReviewOwed?: { turnId: string; seq?: number; reply?: string; outside?: string };
  // The turn the review under way checks, as labReviewOwed keeps one: a
  // reviewer whose login turns out to be out of usage hands the same round
  // to the next one with room, and its brief is built again from this
  // (lab-review.ts, replaceReviewer). `ask`: Mike's message it answered,
  // as the brief gave it; `cwd`: its folder then (moved since, it isn't
  // handed on); `reviewers`: who the round is on now; `tried`:
  // logins already tried this round. One backup for a missing verdict
  // across the panel. Only the original turn can supply earlier feedback.
  labReviewSource?: { turnId: string; seq: number; cwd?: string; outside?: string; reply?: string; ask?: string; reviewers?: { threadId: string; accountId: string; provider: Provider }[]; tried?: string[]; backup?: { from: string; to: string; seq?: number } };
  snoozedByAgent?: true; // its snooze until a time was its agent's, not Mike's (place.ts)
  wakeOnEmptyInbox?: true; // Mike's "or if inbox empties": the Inbox emptying wakes it before its time (inbox-empty.ts)
  snoozedAt?: string; // when it was last put away, for how long it slept; may be stale once awake
  woke?: { at: string; since?: string }; // woke by itself and not looked at yet (since = snoozedAt)
  archivedAt?: string;
  // Who archived it, and Mike's verdict from the done card. Set afresh by
  // every archive and only read while archivedAt is set, so the paths that
  // bring a thread back needn't clear them.
  archivedBy?: ArchivedBy;
  archiveVerdict?: ArchiveVerdict;
  // A schedule's message brought it out of the archive (Runner.sendTo), and
  // who had archived it: a run that ends with nothing for Mike puts it back.
  unarchivedBySchedule?: { by?: ArchivedBy };
  // Someone took it back out of the archive by hand (Runner.update): a
  // helper thread that would archive itself when it finishes stays in the
  // inbox instead (runner/quiet-inbox.ts).
  keptOut?: boolean;
  // What the agent is to be told before its next message, held over from a
  // turn stopped after the thread moved into a fresh worktree but before
  // the CLI started (runner.ts deliver, runner/worktrees.ts
  // leaveRemovedWorktree): a resumed session keeps its old instructions.
  agentNotice?: string;
  // Started by another thread but not part of its work, so it doesn't
  // nest under it in the sidebar (docs/protocol/threads.md, "Nested threads").
  detached?: boolean;
  // Reports the threads it started sent it with send_message, kept until
  // none of them is working (runner/nested.ts).
  heldReports?: HeldReport[];
  // Messages shown in the transcript that its agent never got: held back
  // just before their turn sent them (runner/ceiling.ts, heldAtDispatch).
  withheldSeqs?: number[];
  // The ceiling of an agent's own words that wake it later (end_turn's
  // snooze in words, its `said`), as it said them (runner/ceiling.ts).
  wakeCeiling?: { said: string; ceiling: PermissionMode };
  // Emails about its work, kept for its agent's next turn (runner/mail.ts).
  heldMail?: HeldMail[];
  // Someone's message woke it from a wait in words, which can still be put
  // back (runner/mail.ts, keepWaiting).
  keepWait?: KeptWait;
  putBack?: PutBack;
  // Emails that were KeptWait.more, once the thread hibernates in words
  // again: for the watcher to sort once more, here till then (runner/mail.ts,
  // mailAgainMoved).
  mailAgain?: Email[];
  // Outside content started its agent's work without Mike since he last
  // wrote, and when outside content last reached it so
  // (docs/protocol/outside.md, "Outside content"; runner/outside.ts).
  outside?: OutsideMark;
  outsideAt?: string;
  starredAt?: string; // Mike starred it: the Starred section, oldest star first
  preview: string;
  lastSeq: number;
  lastSeenSeq: number;
  nativeSessionId?: string;
  contextTokens?: number;
  // When the CLI last reported a model call's usage: how long the prompt
  // cache has sat unused (runner/cold-compact.ts).
  lastModelAt?: string;
  contextWindow?: number; // the model's window, when the CLI reports it
  // Claude's last breakdown of the context (threads.contextUsage), for when
  // its CLI has gone: only for the native session it was asked of.
  contextUsage?: ContextUsage & { sessionId: string };
  costUsd?: number;
  reviews?: DesignReview[];
  reviewDeliveries?: string[]; // review IDs whose reply reached session.send
  buttons?: ReplyButton[]; // its reply buttons, oldest first (runner/buttons.ts)
  // Internal.
  // The version of the CLI that ran the thread's last session, so a new
  // session on another version can say so ("Codex 0.165.0 from this turn
  // on (was 0.164.0)") even after an idle release.
  cliVersion?: string;
  // Set when a same-account folder move on an adapter that moves folders
  // itself (Codex) is waiting for the next turn, which says so. The
  // session carries on; there's no handoff.
  moved?: { fromCwd: string };
  // Persisted while a cross-runner move is actively freezing this thread on S,
  // so a runner restart mid-move keeps it frozen until Convex settles the move
  // (Moves F3). Stripped when packed or adopted on T.
  moving?: ThreadMoving;
  sessionUsed?: boolean; // nativeSessionId has a transcript, so the next start resumes it
  codexSessionMode?: 'regular' | 'web'; // tool format of the saved Codex session
  clearedAtSeq?: number; // /clear excludes earlier events from future handoffs
  sessionCostTotal?: number; // the CLI's running total_cost_usd for this native session
  lastTurnCompletedSeq: number;
  forceUnread?: boolean; // set when a snooze ends
  quietWake?: true; // its agent's snooze ended with nothing for Mike: unread only while no schedule is booked (HibernationPart.wake)
  // What the last completed turn said it needs from Mike, with the seq of
  // its turn.completed and which of its asks he has ticked.
  // (A record from 11 to 13 Nov 2026 may also hold `open`, the agent's own
  // lines for the done card: nothing reads it now.)
  needs?: { seq: number; needs: NeedsWho; asks?: Ask[]; ticked?: number[]; resolved?: number[]; afterJobs?: string[]; next?: string[]; nextNotes?: string[]; nextPick?: 'one'; nextSuggested?: number; carried?: CarriedRow[] };
  // Set when the folder, account or Codex session mode changes, or the record had to be
  // rebuilt; the next turn starts a new native session with a note.
  // lost: the session to resume couldn't be found (never saved; only set
  // while the fresh session's first message is put together).
  handoff?: { fromCwd: string; fromAccountId: string; rebuilt?: boolean; lost?: boolean; codexMode?: 'switched' | 'incompatible' };
  copied?: true; // a copy of a real thread on a dev runner's --clone-real data: never runs (real-copy.ts)
  sample?: true; // one of the tour's sample threads (Runner.samples): made up, never sent to
  allowRules?: string[]; // "Always allow" rules, in the CLI's syntax (and a Claude shell rule's folder as `threadbear:cwd:`)
  queue: QueuedSend[];
  // User message seqs in the event log, saved by an early Stop for the next send.
  interruptedMessages?: number[];
  // The ceilings of those saved messages that had one below Full (by seq):
  // another thread's words, merged into Mike's next message only while the
  // thread is still within them (withInterruptedMessages).
  interruptedCeilings?: Record<string, PermissionMode>;
  // Which ordinary message carried saved rows, so an edit can undo delivery.
  messageRecoveries?: { seq: number; messages: number[] }[];
  pendingApprovals: string[];
  turnId?: string; // turn in progress when the record was saved
  titleSet?: boolean;
  titleByMike?: boolean; // named by Mike, so agents leave it alone (Runner.update)
  subagents?: SubagentRecord[]; // newest last, at most SUBAGENTS_KEPT
  // The projects the thread is in (projects.ts), oldest first; titles come
  // from the project list when the summary is made.
  projects?: ThreadProjectRecord[];
  // Projects Mike took the thread out of: the librarian never puts it back.
  projectsLeft?: string[];
  // The projects the native session has been told about (the brief, or a
  // line when it joined one), so it hears about each once.
  projectsTold?: string[];
  // The projects whose memory vault scope (CREW.md, MEMORY.md, NOTES.md)
  // the native session has been given, so
  // it gets each once (Runner.vaultNews); absent while the memoryVault
  // experiment was off when it started.
  vaultTold?: string[];
  // The memory vault snapshot folders (`memory-vault-views/<id>`) the native
  // session has been pointed at, oldest first: kept on disk while the thread
  // is active (Runner.vaultViewsInUse).
  vaultViews?: string[];
  // Where the event log was up to when a message last carried vault memory
  // (Runner.vaultNews), so a clear or a rewind past it sends it again.
  vaultNewsAt?: number;
  // That message's turn hasn't settled: one that doesn't complete (a crash
  // included) sends the whole brief again (Runner.settlePresses).
  vaultInFlight?: true;
  // The "Add this rule" asks on the card of `seq` (rule-cards.ts): which
  // ask stands for which rule proposal, for Mike's Add or Skip.
  ruleAsks?: { seq: number; items: RuleAsk[] };
  // What came of them, for its agent with the next message.
  ruleNews?: string[];
  // The access Mike switched the thread to since its agent last heard from
  // him, told with its next message (Runner.update): lifted to Full after an
  // email, its agent still thought the sandbox blocked it (10 Dec 2026).
  modeNews?: PermissionMode;
  // The hash of Mike's standing instructions the native session was last
  // told, so it hears each change once; 'cleared' or 'rewound' (instructions.ts).
  // Absent while it has never held any.
  instructionsTold?: string;
  // Its reply buttons Mike has pressed, for its agent to hear of before his
  // next message (Runner.takePressNews), so it doesn't send the same job
  // again itself. Each keeps its own line, as the button can go (MAX_BUTTONS,
  // a move); `told` once a message carried it, `inFlight` until that turn
  // completes, and `seq` so an edit back past that message tells it again.
  presses?: PressNote[];
  // Related recent threads handed to a fresh thread with its first message
  // (cross-thread.ts). `inFlight` until that
  // turn completes; `text`/`ceiling` kept only while inFlight for session retry.
  siblingsTold?: { seq: number; inFlight?: true; text?: string; ceiling?: PermissionMode };
  // Passive cross-thread updates queued by the librarian for this thread's
  // next message (cross-thread.ts).
  siblingNotes?: SiblingNote[];
  // GitHub PR/issue, Slack and Notion links in its messages, normalised
  // (linkKeys), with how much each mattered: 2 a user message, 1 an agent
  // reply. A fresh thread opening with one hears of this thread
  // (matchLinkSiblings in cross-thread.ts).
  links?: Record<string, number>;
  // Highest event seq of a direct user message from Mike, for anti-ping-pong
  // checks in cross-thread relays (cross-thread.ts).
  lastMikeSeq?: number;
  // Thread previously ran in a private folder (cross-thread.ts): stays set
  // after moving out so earlier private messages are never shared.
  wasPrivate?: true;
  // Highlights (highlights.ts): what's been found and pinned, and the
  // event it had read up to. Brought up to date when a client asks.
  highlights?: HighlightState;
  highlightsAt?: string; // a pin, a removal or a new brief
  brief?: { text: string; at: string }; // the librarian's line on where the thread is up to
  // The thread's own git worktree (worktrees.ts), once it's made.
  worktree?: WorktreeRecord;
  // The done card's loose ends (runner/loose-ends.ts), for the card at seq.
  looseEnds?: { seq: number; ends: LooseEnd[]; at: string };
  // Quiet inbox's guess for the done card `seq` (runner/inbox-guess.ts), kept
  // until the next done card so a wrongHide line can include it.
  inboxGuess?: { seq: number; guesses: Array<{ by: string; skip: boolean; why: string; strong?: true }> };
  // Archived by Quiet inbox (Settings.quietInbox) for the done card `seq`, with
  // the strong model's why (runner/inbox-guess.ts). Cleared by any move that
  // takes it out of the archive, or leaves it archived by someone else
  // (parkRecord).
  quietlyArchived?: { at: string; why: string; seq: number };
  // Made in a repo that asks for worktrees and not told otherwise: the
  // first turn makes one (and runs its setup) before the CLI starts.
  worktreePending?: boolean;
  // The schedule that started the thread, with its title then (the
  // schedule may be renamed or deleted later).
  schedule?: ThreadSchedule;
  // Who started it, when that wasn't Mike. Its why is the starter's, until
  // the thread's own end_turn says how it came out.
  startedBy?: ThreadStartedBy;
  // Mike's last message, one line (askedLine in runner.ts).
  asked?: string;
  // The librarian's search words: what someone might type to find it that
  // its title doesn't say ("dentist" for a wisdom tooth appointment).
  // "" once a look or the keyword sweep found none, so the sweep moves on.
  keywords?: string;
  // show_panel's request, until the app shows it or Mike sends a message.
  panelRequest?: PanelRequest;
  // The seq ranges edits of earlier messages cut out of the conversation
  // (docs/protocol/threads.md, "Editing a message"), oldest first. Everything that
  // reads the thread for the agent or the librarian leaves them out.
  rewinds?: { from: number; to: number }[];
  // Claude: the transcript entry the next start resumes at, after an edit
  // cut the conversation back. Used once.
  resumeAt?: string;
  // Sharing on the website (Runner.share): who else can read it.
  share?: ThreadShare;
};

// Whether an edit cut the event at `seq` out of the conversation.
// Taken out by an edit, or a message held back as its turn was about to
// send it (withheldSeqs, runner/ceiling.ts): never part of what an agent
// is told the thread said.
export function cutOut(rec: Pick<ThreadRecord, 'rewinds' | 'withheldSeqs'>, seq: number): boolean {
  return (rec.rewinds?.some((r) => seq >= r.from && seq <= r.to) ?? false) || (rec.withheldSeqs?.includes(seq) ?? false);
}

type ThreadProjectRecord = Omit<ThreadProject, 'title'>;

// A sub-agent as the summary shows it, plus where its transcript is: the
// thread can change folder, account or session after it ran.
export type SubagentRecord = Subagent & { sessionId?: string; cwd?: string; accountId?: string };

// How much of the end of an events.ndjson opening one reads (EventLog).
const TAIL_BYTES = 64 * 1024;
// Reused across synchronous openTail() calls so startup doesn't allocate 64 KB per thread.
const TAIL_BUF = Buffer.allocUnsafe(TAIL_BYTES);

// Append-only events.ndjson with a byte-offset index, so a page of a
// 4,000-event thread is one read of the bytes it needs. seq N is line N.
//
// Opening one reads only the end of the file: the last line's seq is the
// count, which is all a start needs for most threads. The index is built
// on the first read(). Reading every log in full at start (456 MB over
// 1,273 threads) took 1.5 to 2 s of each runner restart (12 Nov).
export class EventLog {
  readonly file: string;
  // Built on the first read(); appends keep it up to date once it is.
  private offsets: number[] | undefined;
  private base = 0;
  private count = 0;
  private size = 0;

  constructor(file: string) {
    this.file = file;
    if (!this.openTail()) this.loadIndex();
  }

  // The count and size from the last whole line, cutting off half a line a
  // crash mid-append left. False when the tail can't say (a last line
  // longer than the bit read, or one that isn't an event), and the whole
  // file is read instead.
  private openTail(): boolean {
    let fd: number;
    try {
      fd = fs.openSync(this.file, 'r');
    } catch {
      this.offsets = [];
      this.count = 0;
      this.size = 0;
      return true;
    }
    try {
      const total = fs.fstatSync(fd).size;
      if (total === 0) {
        this.offsets = [];
        this.count = 0;
        this.size = 0;
        return true;
      }
      const len = Math.min(total, TAIL_BYTES);
      const at = total - len;
      const buf = TAIL_BUF.subarray(0, len);
      fs.readSync(fd, buf, 0, len, at);
      const lastNl = buf.lastIndexOf(0x0a);
      if (lastNl < 0) return false;
      const prevNl = lastNl === 0 ? -1 : buf.lastIndexOf(0x0a, lastNl - 1);
      // The last whole line starts after prevNl, or at the file's start.
      if (prevNl < 0 && at > 0) return false;
      const seq = (JSON.parse(buf.subarray(prevNl + 1, lastNl).toString('utf8')) as { seq?: unknown }).seq;
      if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 1) return false;
      const whole = at + lastNl + 1;
      // A crash mid-append left half a line. Drop it so seq stays gapless.
      if (whole < total) fs.truncateSync(this.file, whole);
      this.count = seq;
      this.size = whole;
      return true;
    } catch {
      return false;
    } finally {
      fs.closeSync(fd);
    }
  }

  private loadIndex(): void {
    let buf: Buffer;
    try {
      buf = fs.readFileSync(this.file);
    } catch {
      this.offsets = [];
      this.count = 0;
      this.size = 0;
      return;
    }
    const offsets: number[] = [];
    let start = 0;
    for (let i = 0; i < buf.length; i++) {
      if (buf[i] === 0x0a) {
        offsets.push(start);
        start = i + 1;
      }
    }
    if (start < buf.length) {
      // A crash mid-append left half a line. Drop it so seq stays gapless.
      fs.truncateSync(this.file, start);
    }
    this.offsets = offsets;
    if (offsets.length > 0) {
      const firstEnd = offsets.length > 1 ? offsets[1]! : start;
      let firstSeq: unknown;
      try {
        firstSeq = (JSON.parse(buf.subarray(0, firstEnd).toString('utf8')) as { seq?: unknown }).seq;
      } catch {
        firstSeq = undefined;
      }
      this.base = typeof firstSeq === 'number' && Number.isInteger(firstSeq) && firstSeq >= 1 ? firstSeq - 1 : 0;
      this.count = this.base + offsets.length;
    } else {
      this.count = this.base;
    }
    this.size = start;
  }

  private index(): number[] {
    if (!this.offsets) this.loadIndex();
    return this.offsets!;
  }

  get firstSeq(): number {
    this.index();
    return this.base + 1;
  }

  get lastSeq(): number {
    return this.count;
  }

  // Starts a fresh, empty log past seqs already mirrored on the backend
  // (a box thread recreated after its last box died before saving).
  seedSeq(afterSeq: number): void {
    if (this.count > 0 || this.size > 0 || !Number.isInteger(afterSeq) || afterSeq <= 0) return;
    this.base = afterSeq;
    this.count = afterSeq;
    this.offsets = [];
  }

  append(event: PersistedEvent): void {
    if (event.seq !== this.count + 1) {
      throw new Error(`event seq ${event.seq} out of order (last ${this.count})`);
    }
    const line = Buffer.from(JSON.stringify(event) + '\n', 'utf8');
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    try {
      fs.appendFileSync(this.file, line);
    } catch (e) {
      // A write that failed part way (disk full) would leave half a line
      // for the next append to run into; cut it off.
      try {
        if (fs.statSync(this.file).size > this.size) fs.truncateSync(this.file, this.size);
      } catch {
        // can't fix it now; the next open drops a half line
      }
      throw e;
    }
    this.offsets?.push(this.size);
    this.count++;
    this.size += line.length;
  }

  // Events with fromSeq <= seq <= toSeq.
  read(fromSeq: number, toSeq: number): PersistedEvent[] {
    // The index first: building it can correct the count, in a log whose
    // last seq isn't its line count (only a damaged one: append keeps them
    // equal, and all 1,273 of Mike's agreed on 12 Nov).
    const offsets = this.index();
    const from = Math.max(this.base + 1, fromSeq);
    const to = Math.min(this.count, toSeq);
    if (to < from) return [];
    const startIdx = from - this.base - 1;
    const endIdx = to - this.base;
    const startByte = offsets[startIdx];
    const endByte = endIdx < offsets.length ? offsets[endIdx] : this.size;
    const buf = Buffer.alloc(endByte - startByte);
    const fd = fs.openSync(this.file, 'r');
    try {
      fs.readSync(fd, buf, 0, buf.length, startByte);
    } finally {
      fs.closeSync(fd);
    }
    const out: PersistedEvent[] = [];
    for (const line of buf.toString('utf8').split('\n')) {
      if (!line) continue;
      try {
        out.push(JSON.parse(line) as PersistedEvent);
      } catch {
        // Skip a corrupt line rather than failing the whole page.
      }
    }
    return out;
  }
}

// A thread.json that can't be read as the runner starts (loadAll): reads in all, and the wait between them.
const READ_TRIES = 4;
const READ_WAIT_MS = 50;

export class ThreadStore {
  readonly home: string;
  private logs = new Map<string, EventLog>();
  // When set (by a draining runner), returns false once this runner has lost
  // ownership of its threads so no direct or queued save can overwrite a newer
  // thread.json on disk.
  writeGuard?: () => boolean;

  constructor(home: string) {
    this.home = home;
  }

  threadDir(id: string): string {
    return paths.thread(this.home, id);
  }

  mediaDir(id: string): string {
    return paths.media(this.home, id);
  }

  blobsDir(id: string): string {
    return paths.blobs(this.home, id);
  }

  // The ids of every thread folder on disk, this runner's or not.
  ids(): string[] {
    try {
      return fs.readdirSync(paths.threads(this.home)).filter((n) => !n.startsWith('.'));
    } catch {
      return [];
    }
  }

  // Every thread on disk. `broken` lists folders that have an event log but
  // no readable thread.json, so the runner can rebuild them rather than
  // have the thread vanish. `unread` lists those whose thread.json is there
  // and can't be read just now, tried again a few times (loadSure): never to
  // be rebuilt, as that saves over what's in it.
  loadAll(): { records: ThreadRecord[]; broken: string[]; unread: string[] } {
    const dir = paths.threads(this.home);
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return { records: [], broken: [], unread: [] };
    }
    const records: ThreadRecord[] = [];
    const broken: string[] = [];
    // All of them once, then only those that couldn't be read, so many at
    // once (too many files open, say) wait together and not one by one.
    let unread = names.filter((n) => !n.startsWith('.'));
    for (let i = 0; unread.length && i < READ_TRIES; i++) {
      if (i) sleepSync(READ_WAIT_MS);
      unread = unread.filter((name) => {
        try {
          const rec = this.loadSure(name);
          if (rec) records.push(rec);
          else if (fs.existsSync(path.join(dir, name, 'events.ndjson'))) broken.push(name);
          return false;
        } catch {
          return true;
        }
      });
    }
    return { records, broken, unread };
  }

  // One thread's record, or undefined when thread.json is missing or isn't
  // that thread's.
  load(id: string): ThreadRecord | undefined {
    try {
      return this.loadSure(id);
    } catch {
      return undefined;
    }
  }

  // As load, for whoever would write over one that's missing or corrupt:
  // throws when the file may well be there and whole (any error reading it
  // but there being none). Never waits: many threads may be read in a row.
  loadSure(id: string): ThreadRecord | undefined {
    let text: string;
    try {
      text = fs.readFileSync(path.join(paths.threads(this.home), id, 'thread.json'), 'utf8');
    } catch (e) {
      if (['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '')) return undefined;
      throw e;
    }
    let rec: ThreadRecord;
    try {
      rec = JSON.parse(text) as ThreadRecord;
    } catch {
      return undefined;
    }
    if (!rec || !rec.id || rec.id !== id) return undefined;
    rec.provider ??= 'claude'; // records from before Codex
    rec.queue ??= [];
    rec.pendingApprovals ??= [];
    rec.lastTurnCompletedSeq ??= 0;
    // A folder the runner can't use isn't a thread it can load: rebuilt.
    if (typeof rec.cwd !== 'string') return undefined;
    normaliseRecord(rec as unknown as Record<string, unknown>, false);
    return rec;
  }

  // Drops the cached event log, so the next log() reads the file again:
  // another runner (a draining one, docs/protocol/updates.md "Handovers") may have
  // written to it since.
  forget(id: string): void {
    this.logs.delete(id);
  }

  // Keeps an unreadable thread.json for a look later, out of the way.
  setAside(id: string): void {
    const file = path.join(this.threadDir(id), 'thread.json');
    try {
      if (fs.existsSync(file)) fs.renameSync(file, `${file}.unreadable-${Date.now()}`);
    } catch {
      // nothing to keep
    }
  }

  // A new thread's folder and record. One on disk already is never written
  // over: a box makes its thread under the id it's given (boxThreadLost),
  // and has none loaded when its record couldn't be read as it started.
  create(rec: ThreadRecord): void {
    let there = true;
    try {
      there = this.loadSure(rec.id) !== undefined;
    } catch {
      // there, and can't be read
    }
    if (there) throw new Error("This thread is on this computer already but couldn't be opened, so nothing was written over it. Restarting Threadbear's runner tries again.");
    // One that isn't a record any more is kept for a look later.
    this.setAside(rec.id);
    fs.mkdirSync(this.mediaDir(rec.id), { recursive: true });
    fs.mkdirSync(this.blobsDir(rec.id), { recursive: true });
    this.save(rec);
  }

  save(rec: ThreadRecord): void {
    if (this.writeGuard && !this.writeGuard()) return;
    atomicWriteFileSync(path.join(this.threadDir(rec.id), 'thread.json'), JSON.stringify(rec, null, 1) + '\n');
  }

  // save(), unless thread.json already holds exactly this. A handover lets
  // go of every idle thread at once (letGo), nearly all of them unchanged,
  // and an fsync each for ~1,250 threads held the new runner back 5.5 s
  // (12 Nov). Reading the file back is a few milliseconds for all of them.
  saveIfChanged(rec: ThreadRecord): boolean {
    if (this.writeGuard && !this.writeGuard()) return false;
    const file = path.join(this.threadDir(rec.id), 'thread.json');
    const text = JSON.stringify(rec, null, 1) + '\n';
    try {
      if (fs.readFileSync(file, 'utf8') === text) return false;
    } catch {
      // missing or unreadable: write it
    }
    atomicWriteFileSync(file, text);
    return true;
  }

  // Moves a thread's folder to trash/<id>-<time> so it's out of the list but
  // can still be put back by hand.
  trash(id: string, now: number): void {
    const dir = this.threadDir(id);
    if (!fs.existsSync(dir)) return;
    const bin = path.join(this.home, 'trash');
    fs.mkdirSync(bin, { recursive: true });
    fs.renameSync(dir, path.join(bin, `${id}-${now}`));
    this.logs.delete(id);
  }

  hasLog(id: string): boolean {
    return this.logs.has(id);
  }

  log(id: string): EventLog {
    let log = this.logs.get(id);
    if (!log) {
      log = new EventLog(path.join(this.threadDir(id), 'events.ndjson'));
      this.logs.set(id, log);
    }
    return log;
  }
}
