// What a thread is waiting on: one state per thread, worked out here and sent
// on its summary (`waitState`), so every app draws the same section, badge and
// card instead of each working it out from a dozen fields
// (docs/protocol/needs-you.md, "Wait state"). Before this the rule was written
// by hand in the runner, the Mac, the iPhone, Android and the website, and
// each new thing a thread could wait on (a job, other threads, landing, an
// app restart) reached only the Mac (the 22 Nov weekly step back).
//
// The states and the moves between them are listed once, below. A thread's
// state is derived from its record, never stored, so a move the table
// doesn't allow isn't refused: the runner logs it (at info, as summaries
// are made a batch at a time and a quick turn can skip a step).

// How the words of a thread's own work outside its CLI start (`waitingForWork`):
// the working line sync writes, and the relay reads back.
export const WAITING_FOR = 'Waiting for ';

export type WaitState =
  | 'working'
  | 'job'
  | 'onThreads'
  | 'landing'
  | 'appRestart'
  | 'sending'
  | 'card'
  | 'review'
  | 'needsYou'
  | 'limit'
  | 'done'
  | 'scheduled'
  | 'hibernating'
  | 'archived';

export type Section = 'inbox' | 'running' | 'hibernating' | 'archived';

type StateInfo = { section: Section; description: string };

export const WAIT_STATES: Record<WaitState, StateInfo> = {
  working: { section: 'running', description: 'A turn is running or starting, or a message from the user waits in the runner\'s queue to start one.' },
  job: { section: 'running', description: 'No turn, but a background job (a shell job, sub-agent or workflow) is still going, or work it started outside its CLI that a schedule it booked watches (Schedule.waitingFor), and the last turn asks nothing of the user that it is not still waiting on.' },
  onThreads: { section: 'running', description: "Its own agent put it away to hear back from other threads (end_turn's waitFor) that haven't finished yet." },
  landing: { section: 'running', description: "Its own agent put it away until something it watches for (a landing, CI going green) while its commits aren't on main yet." },
  appRestart: { section: 'running', description: "Its own agent put it away until the user's app restarts onto what it landed (wait_for_app_restart)." },
  sending: { section: 'running', description: "An app's own guess while a message the user sent is on its way and the runner hasn't started the turn. The runner never sends it." },
  card: { section: 'inbox', description: 'Its turn is stuck on a card only the user can answer (a permission, a question, ask_secret). It runs out, so it goes first in every order.' },
  review: { section: 'inbox', description: 'The turn is over and a design review (show_options) waits on his pick.' },
  needsYou: { section: 'inbox', description: "No turn or job is going, and the last turn asked the user for something he hasn't done yet, or ended without saying and he hasn't read it, or it's marked unread." },
  limit: { section: 'inbox', description: "Its login ran out of usage; it carries on by itself when the limit resets." },
  done: { section: 'inbox', description: 'Finished with nothing for the user (said nothing, or read). Follow-ups and open loose ends keep it here.' },
  scheduled: { section: 'hibernating', description: 'Idle with nothing for the user, and a schedule will message it.' },
  hibernating: { section: 'hibernating', description: 'Put away until a time, the runner restarting, a release, or something in words, by the user or by its agent, and not waiting on its own work.' },
  archived: { section: 'archived', description: 'Archived, by the user or the quiet inbox. Any message brings it back.' },
};

// Where each move comes from, as the runner or an app sees it happen.
type Move = { from: WaitState[] | '*'; to: WaitState; on: string };

const IDLE: WaitState[] = ['needsYou', 'done', 'limit', 'scheduled', 'hibernating', 'review', 'job', 'onThreads', 'landing', 'appRestart'];
const PUT_AWAY: WaitState[] = ['onThreads', 'landing', 'appRestart', 'hibernating'];

export const WAIT_MOVES: Move[] = [
  { from: [...IDLE, 'card'], to: 'sending', on: 'The user sends a message (an app guesses this until the runner says otherwise)' },
  { from: [...IDLE, 'sending', 'card'], to: 'working', on: 'a turn starts: a message, a schedule firing, a job finishing, a wake, the limit resetting' },
  { from: ['working'], to: 'card', on: 'the turn asks a permission or question, or ask_secret' },
  { from: ['card'], to: 'working', on: 'the user answers the card' },
  { from: ['working', 'card'], to: 'needsYou', on: 'the turn ends asking the user for something, or ends without saying' },
  { from: ['working', 'card'], to: 'done', on: 'the turn ends with needs "nothing", or fails or is stopped' },
  { from: ['working'], to: 'review', on: 'the turn ends with a design review waiting' },
  { from: ['working', 'card'], to: 'job', on: 'the turn ends (or is stopped at its card) with a background job still going' },
  { from: ['done', 'scheduled', 'needsYou', 'review'], to: 'job', on: 'the user reads it or answers its review while a background job works' },
  { from: ['done', 'scheduled', 'hibernating', 'archived'], to: 'job', on: "a schedule says it watches the thread's own work, or its snooze or the archive ends with one booked" },
  { from: ['job'], to: 'scheduled', on: "its schedule no longer says it watches the thread's own work" },
  { from: ['working', 'job'], to: 'limit', on: 'the turn hits its login\'s usage limit' },
  { from: ['working', 'job', 'done', 'scheduled'], to: 'onThreads', on: 'end_turn waits for other threads, or a lab review starts' },
  { from: ['working', 'job'], to: 'landing', on: 'end_turn hibernates until something it watches for, with commits not on main' },
  { from: ['working', 'job'], to: 'appRestart', on: 'end_turn waits for the app to restart onto what it landed' },
  { from: ['working', 'job', 'card', 'needsYou', 'done', 'review', 'limit', 'scheduled'], to: 'hibernating', on: 'the user or its agent hibernates it' },
  { from: ['working', 'job', 'done'], to: 'scheduled', on: 'a schedule is booked to message it' },
  { from: ['job'], to: 'needsYou', on: 'the job ends and its card asks the user for something' },
  { from: ['job'], to: 'done', on: 'the job ends with nothing for the user' },
  { from: ['needsYou'], to: 'done', on: 'the user reads it, or ticks every ask' },
  { from: ['done'], to: 'needsYou', on: 'the user marks it unread' },
  { from: ['review'], to: 'needsYou', on: 'the review is answered' },
  { from: ['review'], to: 'done', on: 'the review is answered or dismissed' },
  { from: ['scheduled'], to: 'done', on: 'the schedule is paused, finished or deleted' },
  { from: ['scheduled'], to: 'needsYou', on: 'the schedule goes before the user has seen its agent\'s snooze end (quietWake)' },
  { from: ['landing'], to: 'hibernating', on: 'its commits reach main and it stays asleep until its wake' },
  { from: PUT_AWAY, to: 'needsYou', on: 'it wakes by itself (marked unread) or the snooze ends' },
  { from: ['hibernating'], to: 'scheduled', on: 'its agent\'s snooze ends with a schedule booked and nothing for the user' },
  { from: ['needsYou'], to: 'scheduled', on: 'the user reads it with a schedule booked, or the schedules load after a start' },
  { from: PUT_AWAY, to: 'done', on: 'the user wakes it and it has nothing for him' },
  { from: ['onThreads', 'appRestart', 'hibernating'], to: 'card', on: 'a card stays open while it hibernates and then wakes' },
  // The quiet inbox archives too (runner/src/runner/quiet-inbox.ts): a
  // helper's finished thread, and with Settings.quietInbox one of yours a
  // strong model guessed you didn't need to see.
  { from: '*', to: 'archived', on: 'the user archives it, or the quiet inbox does' },
  { from: ['archived'], to: 'needsYou', on: 'the user unarchives it' },
  { from: ['archived'], to: 'done', on: 'the user unarchives it' },
  { from: ['archived'], to: 'working', on: 'a message unarchives it' },
  { from: ['archived'], to: 'hibernating', on: 'unarchived while still hibernating' },
  { from: ['archived'], to: 'scheduled', on: 'unarchived with a schedule booked' },
];

export function allowed(from: WaitState, to: WaitState): boolean {
  if (from === to) return true;
  return WAIT_MOVES.some((m) => m.to === to && (m.from === '*' || m.from.includes(from)));
}

// What the state is worked out from: the summary's own fields, and whether a
// schedule will message the thread by itself.
export type WaitInputs = {
  status: string;
  needsYou: boolean;
  needs?: 'you' | 'nothing';
  asks?: { ticked?: boolean }[];
  asksAfterJobs?: true;
  pendingReviews?: number;
  background?: { kind: string }[];
  snoozedUntil?: string;
  snoozedUntilRestart?: boolean;
  wakeWhen?: { topic?: string; person?: string; agent?: true };
  waitingOn?: { done?: true }[];
  awaitingAppRestart?: true;
  awaitingRuns?: true;
  waitingForWork?: { what: string };
  looseEnds?: { ends: { kind: string }[] };
  waitingForRoom?: unknown;
  archivedAt?: string;
};

// The rule, in order: the first that holds is the state. It is the Mac's
// `section_of` (desktop/core/src/inbox.rs) as of 23 Nov, moved here.
// `queued`: a message from the user or another thread (not a schedule's or
// the runner's) waits in the runner's queue and will start a turn by itself
// (Runner.queueStarts). The thread is starting, so it's under Running, not
// back in the Inbox with the last turn's "needs you" while a busy Mac takes
// its time (Mike, 1 Dec 2026). Out of usage it stays `limit`.
// `agentSnooze`: its agent put it away, not the user.
export function waitStateOf(t: WaitInputs, opts: { now: number; scheduled: boolean; queued?: boolean; agentSnooze?: boolean }): WaitState {
  if (t.archivedAt) return 'archived';
  const snoozed = Boolean(t.snoozedUntilRestart) || (t.snoozedUntil !== undefined && Date.parse(t.snoozedUntil) > opts.now);
  if (snoozed) {
    if (t.waitingOn?.some((w) => !w.done)) return 'onThreads';
    if (t.awaitingAppRestart) return 'appRestart';
    if (t.awaitingRuns || waitingToLand(t)) return 'landing';
    // Agents often snooze beside the check they booked; the user's own
    // Hibernate still puts it away.
    if (t.waitingForWork && opts.agentSnooze) return 'job';
    return 'hibernating';
  }
  const turn = t.status === 'running' || t.status === 'starting';
  const busy = turn || t.status === 'waiting';
  const background = Boolean(t.background?.length);
  if (t.status === 'waiting') return 'card';
  if (opts.queued && !t.waitingForRoom) return 'working';
  if ((t.pendingReviews ?? 0) > 0 && !busy && !background) return 'review';
  // An unread reply waits for the turn and its jobs to end: a busy thread is
  // under Running even then, and back in the Inbox once it's done (Mike, 27
  // Nov 2026, after a review round's turn sat in the Inbox as "Working").
  if (waitingOnMike(t, busy) || (t.needsYou && !busy && !background)) return 'needsYou';
  if (turn) return 'working';
  if (background) return 'job';
  if (t.status === 'idle' && t.needs !== 'you' && !t.waitingForRoom && opts.scheduled) return t.waitingForWork ? 'job' : 'scheduled';
  if (t.waitingForRoom) return 'limit';
  return 'done';
}

// The last turn asked Mike for something and he hasn't done it all. Sub-agents
// still at work hold it back, as what they find can change the ask. A shell
// job holds it back only when the agent said the asks wait for it
// (asksAfterJobs), as one is often watching for Mike to do it, or is
// something he needs while he answers (needs-you.md).
function waitingOnMike(t: WaitInputs, busy: boolean): boolean {
  if (t.needs !== 'you' || busy || t.background?.some((b) => b.kind === 'agent' || b.kind === 'other' || (t.asksAfterJobs && b.kind === 'shell'))) return false;
  const asks = t.asks ?? [];
  return asks.length === 0 || asks.some((a) => a.ticked !== true);
}

// Hibernating until something its own agent watches for, while its commits
// aren't on main yet. One Mike hibernated himself isn't, nor one waiting on
// a person.
function waitingToLand(t: WaitInputs): boolean {
  const w = t.wakeWhen;
  return Boolean(w?.agent && w.topic && !w.person && t.looseEnds?.ends.some((e) => e.kind === 'unlanded'));
}

// The section a thread is drawn under: Starred above the rest for a starred
// thread that isn't archived.
export function sectionOf(state: WaitState, starred: boolean): Section | 'starred' {
  if (state !== 'archived' && starred) return 'starred';
  return WAIT_STATES[state].section;
}

// How much a thread wants Mike, lowest first, for the Inbox's Needs you
// order: 0 stuck on him (a card, a review), 1 asking him after a failed or
// stopped turn, 2 asking him (read or not: Mike, 23 Nov) or out of usage, 3
// done after a failed or stopped turn, 4 done or not in the Inbox. `status`
// is the summary's turn status.
export function urgencyOf(state: WaitState, status: string): number {
  const broken = status === 'error' || status === 'stopped';
  switch (state) {
    case 'card':
    case 'review':
      return 0;
    case 'needsYou':
      return broken ? 1 : 2;
    case 'limit':
      return 2;
    case 'done':
      return broken ? 3 : 4;
    default:
      return 4;
  }
}

// Whether it counts in the badge and the Needs you filter: it wants Mike, and
// it's in view (not archived, and not put away unless it's starred, which
// is drawn as awake). Out of usage counts: Mike may want to switch logins (23 Nov).
export function countsForMike(state: WaitState, status: string): boolean {
  return urgencyOf(state, status) <= 2;
}
