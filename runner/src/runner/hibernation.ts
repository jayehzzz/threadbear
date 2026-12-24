// Snoozing and hibernating: when a thread wakes, by time, by topic or by restart.
// Part of the Runner (runner.ts), split out on 4 Nov 2026 as a plain move so a
// fork's change to one area doesn't clash with another's. Each method's `this`
// is the Runner; runner.ts puts them on its prototype.
import type { Runner } from '../runner.ts';
import type { RunnerPart } from './part.ts';
import type { PermissionMode, ReviewFinding, ThreadSummary } from '../protocol.ts';
import { ErrorCode, RpcError, sentByAgent } from '../protocol.ts';
import { fromMike } from './messages.ts';
import { LATE_CHECKS_MAX, LATE_CHECK_LOST, SAID_MAX, WAKE_SYSTEM, awayFor, hibernateNote, lateCheckPrompt, lateChecksOf, lateNews, lateSleepMs, lateWait, lateWhy, localWhen, ownWords, parseWakeTime, privateWait, readWakeAnswer, topicCheckNews, UNHEARD_WAIT_MS, wakePrompt, type LateWait } from '../wake-when.ts';
import type { ThreadState } from '../runner.ts';
import { NO_WAKE_TIME } from './timings.ts';
import { parseWhen } from '../when.ts';
import { parkRecord, placeOf, wakesOnStart, type PlaceEvent } from '../place.ts';
import { waitForFromTool, type WaitFor } from '../needs.ts';
import { cutOut } from '../store.ts';
import { NEW_WATCH, inboxStep, type Sleeper } from '../inbox-empty.ts';
import { sectionOf } from '../wait-state.ts';
import crypto from 'node:crypto';
import { providerName } from '../providers.ts';
import { COUNCIL_ANSWER_CHARS } from '../council.ts';
import { LAB_REVIEW_REPLY_CHARS, addVerdict, addVerdicts, answerEach, findingLine, panelWake, reviewEdits } from './lab-review.ts';
import { cutSafely, safeEnd } from '../safe-cut.ts';
import { above, LEAST, raises, type Authority } from '../threadbear-mcp.ts';
import { ceilingMode } from './ceiling.ts';
import { heldMode, outsideOf } from './outside.ts';


const withCeiling = (ceiling: PermissionMode | undefined): { ceiling?: PermissionMode } => (ceiling ? { ceiling } : {});

// The less of two: the lower mode, or LEAST if either is.
export function leastAuthority(a: Authority | undefined, b: Authority): Authority {
  if (!a) return b;
  if (a === LEAST || b === LEAST) return LEAST;
  return { mode: raises(a.mode, b.mode) ? b.mode : a.mode };
}

// How long a thread waiting on others sleeps at most when end_turn gave no
// snooze, so one that never hears still comes back.
export const WAIT_FOR_DEFAULT_MS = 86_400_000;
// How much of each finished thread's reply the waiting one is handed.
const WAIT_FOR_REPLY_CHARS = 2000;

export const hibernationPart = {
  // Hibernates a thread until when Mike said, in his own words
  // (wake-when.ts), as Opus reads them: a time, a topic for the librarian
  // to listen for, or both. The thread goes away at once, as a preset
  // does, and the time follows once the model answers; if it can't say,
  // the thread comes back and the call fails with why.
  // `by: 'agent'`: its own agent asked (snoozeAfterTurn), waiting for
  // something to happen (WakeWhen.by).
  async hibernateWhen(this: Runner, params: { threadId: string; said: string; by?: 'agent'; askedBy?: Authority }): Promise<{ thread: ThreadSummary; until?: string; topic?: string; person?: string; why: string }> {
    const st = this.mustGet(params.threadId);
    const said = params.said.trim();
    if (!said) throw new RpcError(ErrorCode.badParams, 'Say when it should wake.');
    if (said.length > SAID_MAX) throw new RpcError(ErrorCode.badParams, `That's more than ${SAID_MAX} characters.`);
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const by = params.by === 'agent' ? ('agent' as const) : undefined;
    // Plain time expressions ("tomorrow", "2h", "in 2 hours", "tonight",
    // "Friday 9am", "at the weekend", …) are worked out locally right away,
    // so they cost no tokens and still work when every login is out of room
    // or small-model calls are off. Only topics and fuzzy phrases go to the
    // model.
    const local = parseWakeTime(said, this.clock.now());
    if (local) {
      if ('error' in local) throw new RpcError(ErrorCode.other, `Couldn't work out when to wake it: ${local.error}`);
      this.update({ threadId: st.rec.id, snoozedUntil: local.until, noted: true }, {
        thenPark: [
          { kind: 'wordsAsked', said, ...(by ? { by } : {}) },
          { kind: 'wordsAnswered', said, until: local.until, ...(by ? { by } : {}) },
        ],
      });
      this.markDirty(st);
      this.emit(st, { type: 'system.note', text: hibernateNote(local, said, timeZone, by) });
      this.armSnoozeTimer();
      if (by) this.recheckStarter(st);
      this.log.info('hibernated in words (local)', { threadId: st.rec.id, until: local.until });
      return { thread: this.summary(st), ...local };
    }
    // A private folder's thread is never sent. Mike's own words alone are,
    // as he wrote them for this; its agent's come from the thread, so they
    // are read here (Codex's and Gemini's reviews, 22 Dec 2026).
    let hidden = this.isThreadPrivate(st.rec);
    const kept = hidden && by ? privateWait(said, this.clock.now()) : undefined;
    const models = this.models;
    if (!models && !kept) throw new RpcError(ErrorCode.other, 'Model calls are off in this runner.');
    const gist = this.threadGist(st.rec.id, { recent: 0 });
    // Its agent's own words wake it later (wakeForTopic): kept to the access
    // it had as it wrote them (runner/ceiling.ts).
    if (by) {
      st.rec.wakeCeiling = { said, ceiling: ceilingMode(leastAuthority(params.askedBy, this.authoritySaved(st.rec.id)).mode) };
      this.markDirty(st);
    }
    const input = { said, now: this.clock.now(), timeZone, title: st.rec.title, first: gist.first, brief: st.rec.brief?.text, ...(by ? { by } : {}) };
    this.update({ threadId: st.rec.id, snoozedUntil: NO_WAKE_TIME, noted: true }, { thenPark: [{ kind: 'wordsAsked', said, ...(by ? { by } : {}) }] });
    this.markDirty(st);
    const ask = (withThread: boolean) =>
      models!.generate({
        feature: 'wake-when',
        ...(withThread ? { cwd: st.rec.cwd } : {}),
        system: WAKE_SYSTEM,
        prompt: wakePrompt(withThread ? input : { said, now: input.now, timeZone, title: '(private)', ...(by ? { by } : {}) }),
        maxTokens: 300,
        strong: true,
      });
    let res = kept ? undefined : await ask(!hidden);
    // Marked private just now.
    if (res && !res.ok && res.reason === 'private') {
      hidden = true;
      res = by ? undefined : await ask(false);
    }
    // Woken, hibernated another way or deleted meanwhile: that wins, as does
    // Mike's own wait with the same words as its agent's.
    if (st.rt.deleted || st.rec.wakeWhen?.pending !== true || st.rec.wakeWhen.said !== said || st.rec.wakeWhen.by !== by) {
      throw new RpcError(ErrorCode.other, 'The thread was woken or put away again while this was worked out.');
    }
    const answer = !res ? (kept ?? privateWait(said, this.clock.now())) : res.ok ? readWakeAnswer(res.value, this.clock.now()) : { error: res.message || `No answer from the model (${res.reason}).` };
    if ('error' in answer) {
      this.park(st, { kind: 'wordsFailed', said });
      st.rec.updatedAt = this.isoNow();
      this.markDirty(st);
      this.armSnoozeTimer();
      if (this.bucket(st.rec) === 'inbox') this.kickQueue(st);
      if (by) this.recheckStarter(st);
      throw new RpcError(ErrorCode.other, `Couldn't work out when to wake it: ${answer.error}`);
    }
    // Waiting on a person (wake-when.ts): an agent's always says what for,
    // as only that gets it a check at its latest time.
    if (answer.person && by) answer.topic ??= ownWords(said);
    // Back to sleep after a check at its latest time (wakeAtTime). While
    // its checks are counted the wait has a latest time even if the model
    // gives none, so they end with Mike rather than a sleep with no end
    // (also for a check finished by a carry-on after a lost network or a
    // full login, which is another turn: Codex's second review). Straight
    // after the check it is at least twice as far off as the last sleep
    // was meant to be (wake-when.ts, "The latest time passing").
    const late = by && answer.topic ? lateChecksOf(st.rec) : undefined;
    if (late) {
      const least = this.clock.now() + lateSleepMs(late.waitedMs);
      if (!answer.until || (late.backOff && Date.parse(answer.until) < least)) answer.until = new Date(least).toISOString();
      if (late.backOff) {
        st.rec.lateChecks = { n: late.n, waitedMs: late.waitedMs, since: late.since };
        this.markDirty(st);
      }
    }
    // What may never be heard still wakes it some time.
    const unheard = hidden && Boolean(answer.topic || answer.person);
    if ((answer.person || unheard) && !answer.until) answer.until = new Date(this.clock.now() + UNHEARD_WAIT_MS).toISOString();
    // Mike's own topic is something he talks about, for the librarian to
    // hear: what a person does isn't one, and only the note says it.
    const { topic: what, ...rest } = answer;
    const settled = { ...rest, ...(what && (by || !answer.person) ? { topic: what } : {}) };
    // What it already checked counts only for the same words, from its agent.
    this.park(st, { kind: 'wordsAnswered', said, ...(settled.until ? { until: settled.until } : {}), ...(settled.topic ? { topic: settled.topic } : {}), ...(settled.person ? { person: settled.person } : {}), ...(by ? { by } : {}) });
    this.emit(st, { type: 'system.note', text: hibernateNote(answer, said, timeZone, by, unheard) });
    this.armSnoozeTimer();
    // Its starter's card counts it as working while it waits to land
    // (loose-ends.ts): its own loose ends may have come in first.
    if (by) this.recheckStarter(st);
    this.log.info('hibernated in words', { threadId: st.rec.id, until: settled.until, topic: settled.topic, person: Boolean(settled.person) });
    return { thread: this.summary(st), ...settled };
  },

  // Whether nothing of a thread may be shown to a model: its folder is
  // marked private, or it came from one. A sample isn't.
  isThreadPrivate(this: Runner, rec: ThreadState['rec']): boolean {
    if (!this.threadPrivate) return Boolean(rec.wasPrivate || this.models?.isPrivateFolder?.(rec.cwd));
    return this.threadPrivate(rec.sample ? { ...rec, sample: undefined } : rec);
  },

  // Threads hibernating until Mike next talks about something, or (`happened`)
  // until something their agent waits for has happened, for the librarian
  // to listen for. Not a wait on a person, which only the email watcher and
  // its latest time end, nor one in a private folder: these go in the look
  // at any other thread, titles and all.
  waitingTopics(this: Runner): { threadId: string; title: string; topic: string; happened?: true }[] {
    const now = this.clock.now();
    const out: { threadId: string; title: string; topic: string; happened?: true }[] = [];
    for (const { rec, rt } of this.threads.values()) {
      const topic = rec.wakeWhen?.topic;
      if (!topic || rec.wakeWhen?.person || rt.deleted || rec.archivedAt || !rec.snoozedUntil || Date.parse(rec.snoozedUntil) <= now) continue;
      if (this.isThreadPrivate(rec)) continue;
      out.push({ threadId: rec.id, title: rec.title, topic, ...(rec.wakeWhen?.by === 'agent' ? { happened: true as const } : {}) });
    }
    return out;
  },

  // The librarian heard Mike talk about a hibernating thread's topic in
  // another thread: it wakes, unread, saying where. One its agent put to
  // sleep until something happened gets a turn as well, to check it really
  // has (the librarian reads one thread, and can be wrong) and go back to
  // sleep if not, rather than sitting in the inbox with nothing done.
  wakeForTopic(this: Runner, threadId: string, inThreadId: string, shown?: { topic: string; happened: boolean }): boolean {
    const st = this.threads.get(threadId);
    const wakeWhen = st?.rec.wakeWhen;
    const topic = wakeWhen?.topic;
    if (!st || !wakeWhen || !topic || wakeWhen.person || st.rt.deleted || st.rec.archivedAt || threadId === inThreadId || this.bucket(st.rec) !== 'snoozed') return false;
    // Not the wait the librarian judged: set again while its model ran.
    if (shown && (shown.topic !== topic || shown.happened !== (wakeWhen.by === 'agent'))) return false;
    const where = this.threads.get(inThreadId)?.rec.title;
    if (wakeWhen.by !== 'agent') {
      this.wake(st, { why: `you talked about ${topic}${where ? ` in "${where}"` : ' in another thread'}`, alone: true });
      this.armSnoozeTimer();
      this.log.info('woke for a topic', { threadId, inThreadId, topic });
      return true;
    }
    // Already woken from this thread for these words, and it has said
    // nothing since: the agent checked that claim and went back to sleep.
    const seq = this.threads.get(inThreadId)?.rec.lastSeq ?? 0;
    const checked = st.rec.wakeChecked?.said === wakeWhen.said ? st.rec.wakeChecked : undefined;
    if (checked && (checked.from[inThreadId] ?? -1) >= seq) return false;
    this.park(st, { kind: 'checked', threadId: inThreadId, seq });
    // Which thread, only where send_message would let it say so without a
    // card: its id is the way in to its words (read_thread).
    const tell = this.mayTellOf(this.authorityNow(st.rec.id), inThreadId);
    const seen = tell ? `another thread (${inThreadId.slice(0, 8)}) looks to show it has` : 'another thread looks to show it has';
    const said = wakeWhen.said.replace(/\s+/g, ' ').trim();
    const news = topicCheckNews({ said, topic }, Intl.DateTimeFormat().resolvedOptions().timeZone, this.clock.now());
    // Not marked unread while it checks, as a check at its latest time
    // isn't (wakeToCheck): a guess that was wrong is nothing for Mike. On
    // 20 Nov 2026 one woke a thread for 26 seconds and pinged his phone.
    const how = this.wakeToCheck(st, {
      id: crypto.randomUUID(),
      why: `to check whether ${topic}${where ? `, from "${where}"` : ''}`,
      prompt: `You hibernated this thread until: ${said}\n\nThreadbear woke it because ${seen} (${topic}), but that's a guess from reading one thread. Check for yourself that it really has${tell ? ' (read_thread on that thread, and the work itself)' : ''}. If it has, carry on with what you meant to do. If it hasn't, call end_turn with needs "nothing" and snooze "${said.replace(/"/g, "'")}" to go back to sleep, and say in a line what's still missing.`,
      news,
      unsent: `${news} ${LATE_CHECK_LOST}`,
      ceiling: this.snoozeCeiling(st, wakeWhen) ?? 'ask',
      // It's sent to read a thread outside content holds back: held back too (runner/outside.ts).
      ...outsideOf(this.threads.get(inThreadId)?.rec ?? {}),
    });
    this.armSnoozeTimer();
    this.log.info('woke to check what it waited for', { threadId, inThreadId, topic, how });
    return true;
  },

  // Wakes a sleeping thread for its agent to check for itself whether what
  // it waits for has happened: at its wait's latest time (wakeAtTime), or
  // because the librarian thinks another thread shows it has (wakeForTopic).
  // The wake isn't marked unread: needing Mike notifies him and his phone,
  // and a check that goes back to sleep is nothing for him. How its turn
  // ends says whether he's needed (Runner.completeTurn, wakeCheck).
  // `news`: why it woke, for any other message until the check's turn
  // completes (Runner.takeWakeNews): the check can be lost on the way (a
  // folder that's gone, a restart while it was queued, Stop), and nothing
  // else tells the agent. Set before the send, which may start a message
  // it had queued first: that one is told the check comes after it.
  // `unsent`: the news if the check can't be sent at all. `ceiling`: of
  // its own snooze words, which come back with it (runner/ceiling.ts).
  // 'started': its turn is going. 'waiting': behind a queued message or a
  // move, or held for Mike as the thread has more access than when it
  // slept. 'unsent': the send threw. Either of those leaves it unread, as
  // any wake is, so a check that never runs isn't left unnoticed. Throws,
  // with the thread still asleep, if it can't be woken.
  wakeToCheck(this: Runner, st: ThreadState, c: { id: string; why: string; prompt: string; news: string; unsent: string; wakeReason?: string; ceiling?: PermissionMode; outside?: string }): 'started' | 'waiting' | 'unsent' {
    const { rec } = st;
    const had = rec.wakeNews;
    const unread = rec.forceUnread;
    const at = this.isoNow();
    rec.wakeNews = { text: c.news, at, check: c.id, ...withCeiling(c.ceiling) };
    // A mark left from before it slept (an earlier wake Mike never opened)
    // would make this one loud: nothing clears it as a thread goes to
    // sleep (Gemini's review, 23 Nov 2026).
    if (unread) rec.forceUnread = false;
    try {
      this.wake(st, { why: c.why }, true);
    } catch (e) {
      // Not woken (its log can't be written): still asleep.
      if (had) rec.wakeNews = had;
      else delete rec.wakeNews;
      if (unread) rec.forceUnread = unread;
      throw e;
    }
    let how: 'started' | 'waiting' | 'unsent' = 'waiting';
    try {
      this.sendTo(st, c.prompt, [], { origin: 'runner', queue: true, messageId: c.id, ...(c.wakeReason ? { wakeReason: c.wakeReason } : {}), ...withCeiling(c.ceiling), ...(c.outside ? { outside: c.outside } : {}) });
      // (Read afresh: sendTo may have started the turn.)
      const { rt } = st;
      if (rt.turn?.inputs?.has(c.id)) how = 'started';
    } catch (e) {
      // A full disk, say. The next message says why it woke.
      how = 'unsent';
      rec.wakeNews = { text: c.unsent, at, ...withCeiling(c.ceiling) };
      this.log.error('could not send a woken thread its check', { threadId: rec.id, error: String(e) });
    }
    if (how !== 'started') {
      rec.forceUnread = true;
      // The wake left what it had queued for the check's send to start.
      try {
        this.kickQueue(st);
      } catch (e) {
        this.log.error('could not start what a woken thread had queued', { threadId: rec.id, error: String(e) });
      }
    }
    this.markDirty(st);
    return how;
  },

  // end_turn's waitFor, once the turn is over: hibernates until every
  // named thread finishes a turn with nothing left (or is archived or
  // deleted), then wakes with what they said. A thread that never hears
  // wakes at the snooze time, or after a day. Before 5 Nov 2026 a thread
  // waiting on another's report could only end as done, in the inbox.
  // `askedBy`: its access when its agent asked to wait (end_turn), if it
  // has more now, as `by` is the less of the two.
  // `seqs`: where each thread waited on for something in particular was
  // when its agent asked (noteWaitSeqs); one not there begins now.
  waitOn(this: Runner, st: ThreadState, waits: WaitFor[], when: string | undefined, askedBy?: Authority, review?: true, seqs?: Map<string, number>): boolean {
    const { rec } = st;
    const list: { threadId: string; title: string; until?: string; seq?: number }[] = [];
    const skipped: string[] = [];
    const ids = waits.map((w) => w.id);
    for (const { id, until } of waits) {
      // One on another runner of this Mac's is waited on all the same, and
      // checked when either comes across.
      const found = this.waitTarget(id);
      if (!found || found.id === rec.id || found.archived) skipped.push(id);
      else if (!list.some((x) => x.threadId === found.id)) list.push({ threadId: found.id, title: found.title, ...(until ? { until, seq: seqs?.get(found.id) ?? found.lastSeq } : {}) });
    }
    if (!list.length) {
      this.emit(st, { type: 'system.note', text: `Not hibernated: none of the threads it was to wait on (${ids.join(', ')}) are here and still going.` });
      return false;
    }
    const now = this.clock.now();
    let until: string | undefined;
    if (when && !['restart', 'release'].includes(when.toLowerCase())) {
      try {
        until = parseWhen(when, now);
      } catch {
        until = undefined;
      }
    }
    if (!until || Date.parse(until) <= now) until = new Date(now + WAIT_FOR_DEFAULT_MS).toISOString();
    const by = leastAuthority(askedBy, this.authorityNow(rec.id));
    const entries = list.map((x) => ({ ...x, ...(review ? { review: true as const } : {}), ...(by !== LEAST ? { by } : {}) }));
    if (review) rec.pendingReview = entries.map((x) => ({ ...x }));
    // Apply snooze and waitOn together before update() builds a summary, so
    // waitState moves straight to onThreads without flashing through hibernating.
    const { parked } = this.update({ threadId: rec.id, snoozedUntil: until, noted: true }, { thenPark: [{ kind: 'waitOn', waits: entries.map((x) => ({ ...x })) }] });
    if (!parked) {
      if (review) delete rec.pendingReview;
      return false;
    }
    this.markDirty(st);
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const also = skipped.length ? ` (${skipped.join(', ')} isn't a thread here that's still going, so it isn't waited on.)` : '';
    this.emit(st, { type: 'system.note', text: `Hibernating until ${waitsLine(list)}, or ${localWhen(Date.parse(until), timeZone)} at the latest.${also}` });
    // One may have finished already (while this turn was ending, or before
    // it with nothing new since): it wakes now with that reply.
    this.reconcileWaits();
    this.askAboutWaits(st);
    return review ? Boolean(rec.pendingReview?.some((wait) => !wait.done)) : (rec.waitingOn?.some((wait) => !wait.done) ?? false);
  },

  // The thread a waitFor entry names, by id or unique prefix: here, or on
  // another runner of this Mac's (one that's draining, or the new one it
  // moved to while a turn ended), from its record in the threads folder,
  // never its event log, which that runner may be writing.
  waitTarget(this: Runner, id: string): { id: string; title: string; archived: boolean; lastSeq: number } | undefined {
    const hits = [...this.threads.values()].filter((t) => !t.rt.deleted && (t.rec.id === id || t.rec.id.startsWith(id)));
    if (hits.length === 1) return { id: hits[0].rec.id, title: hits[0].rec.title, archived: Boolean(hits[0].rec.archivedAt), lastSeq: hits[0].rec.lastSeq };
    if (hits.length) return undefined;
    const there = this.store.ids().filter((n) => n === id || n.startsWith(id));
    const rec = there.length === 1 && !this.threads.has(there[0]) ? this.store.load(there[0]) : undefined;
    return rec ? { id: rec.id, title: rec.title, archived: Boolean(rec.archivedAt), lastSeq: Number.isInteger(rec.lastSeq) && rec.lastSeq > 0 ? rec.lastSeq : 0 } : undefined;
  },

  // end_turn's call as it comes in: where each thread its waitFor waits on
  // for something in particular (`until`) is, for waitOn. Only what that
  // thread says after this counts towards the wait: what it said before is
  // what the agent saw when it chose to wait. On 3 Dec 2026 a look judged a
  // wait met from a reply written before it began, while that thread was
  // still mid-turn on the work. Kept by the call's own waitFor list, so it
  // goes with whichever call's arguments stand: a refused repeat puts the
  // earlier call's back, and one that only adds archive or snooze keeps its
  // list (reply-phase.ts).
  noteWaitSeqs(this: Runner, st: ThreadState, input: Record<string, unknown>): void {
    const turn = st.rt.turn;
    if (!turn || !Array.isArray(input.waitFor)) return;
    const seqs = new Map<string, number>();
    for (const w of waitForFromTool(input) ?? []) {
      const t = w.until ? this.waitTarget(w.id) : undefined;
      if (t) seqs.set(t.id, t.lastSeq);
    }
    if (seqs.size) (turn.waitSeqs ??= new WeakMap()).set(input.waitFor, seqs);
  },

  // A look at each thread here waited on for something in particular that
  // has said something since that wait began, as its looks so far may have
  // come before the wait was there to be judged: this thread's waits and
  // the ones on it as it begins waiting (waitOn) or comes across from a
  // draining runner (handovers.ts), and every thread's as the librarian
  // starts listening, since what a runner tells it before then goes
  // nowhere and its sweep passes over a thread it has looked at. With
  // nothing said since, there's nothing yet to judge.
  askAboutWaits(this: Runner, st?: ThreadState): void {
    const asked = new Set<string>();
    const ask = (targetId: string, seq: number | undefined) => {
      if (asked.has(targetId) || !this.threads.has(targetId) || !this.saidSince(targetId, seq)) return;
      asked.add(targetId);
      this.tellActivity({ kind: 'waited-on', threadId: targetId });
    };
    // Hibernating ones only, as waitedOnFor lists for the look.
    for (const t of st ? [st] : this.threads.values()) {
      if (t.rt.deleted || t.rec.archivedAt || this.bucket(t.rec) !== 'snoozed') continue;
      for (const x of t.rec.waitingOn ?? []) if (x.until && !x.done) ask(x.threadId, x.seq);
    }
    if (st) for (const x of this.waitedOnFor(st.rec.id)) ask(st.rec.id, x.seq);
  },

  // Whether a thread has said anything a wait on it goes by (Mike's
  // messages, its agent's words: projects-host.ts, saidAfter) since `seq`;
  // a wait from before seqs were kept counts all of it. A thread that can't
  // be read here has said nothing to go by.
  saidSince(this: Runner, threadId: string, seq: number | undefined): boolean {
    try {
      return seq === undefined || this.saidAfter(threadId, seq, { n: 1 }).length > 0;
    } catch {
      return false;
    }
  },

  // A review of this thread's change has started (runner/lab-review.ts):
  // it hibernates until the review finishes, as end_turn's waitFor would.
  // A panel's several reviews: until every one has.
  waitOnReview(this: Runner, st: ThreadState, reviewIds: string[]): void {
    this.waitOn(st, reviewIds.map((id) => ({ id })), undefined, undefined, true);
  },

  // Copies legacy waitingOn review entries (saved by an older release before
  // pendingReview existed) into pendingReview so waking the thread keeps them.
  promoteLegacyReview(this: Runner, st: ThreadState): void {
    const { rec } = st;
    if (rec.pendingReview?.length || rec.archivedAt || !rec.waitingOn?.length) return;
    const legacy = rec.waitingOn.filter((w) => w.review);
    if (!legacy.length) return;
    rec.pendingReview = legacy.map((w) => structuredClone(w));
    this.markDirty(st);
  },

  // Re-hibernates a thread after an intervening turn (e.g. an FYI message
  // from another thread) ends cleanly while its lab review is still running.
  reattachReviewWait(this: Runner, st: ThreadState): boolean {
    const waits = st.rec.pendingReview;
    if (!waits?.length || !waits.some((w) => !w.done) || st.rt.deleted || st.rec.archivedAt) return false;
    const until = new Date(this.clock.now() + WAIT_FOR_DEFAULT_MS).toISOString();
    const copy = waits.map((w) => structuredClone(w));
    const { parked } = this.update({ threadId: st.rec.id, snoozedUntil: until, noted: true }, { thenPark: [{ kind: 'waitOn', waits: copy }] });
    if (!parked) return false;
    this.markDirty(st);
    const pending = copy.filter((w) => !w.done);
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    this.emit(st, { type: 'system.note', text: `Hibernating until ${waitsLine(pending)}, or ${localWhen(Date.parse(until), timeZone)} at the latest.` });
    this.reconcileWaits();
    return Boolean(st.rec.pendingReview?.some((w) => !w.done));
  },

  // True when a Review: thread is still an untouched automatic review that
  // Threadbear owns and may auto-archive (never one Mike took over, stopped,
  // starred, kept out, or that was held for him by an authority check).
  reviewUntouched(this: Runner, reviewer: ThreadState): boolean {
    const { rec, rt } = reviewer;
    if (rt.deleted || rec.archivedAt || rec.starredAt || rec.keptOut || rec.reviewHeldForMike) return false;
    if (!rec.reviewOf || rec.startedBy?.kind !== 'thread' || rec.startedBy.label !== 'Review') return false;
    if (rec.interruptedMessages?.length) return false;
    // Same check as helperNobodyTouched: the first user.message is the review
    // brief itself (which create() sends without an origin, so turn.byMike is
    // true for turn 1); any later message from Mike means he took it over.
    const log = this.store.log(rec.id);
    const said = log.read(1, log.lastSeq).filter((e) => e.type === 'user.message');
    if (said.slice(1).some((m) => (!m.origin || m.origin === 'phone') && !m.notOwner && !sentByAgent(m.text))) return false;
    const laterQueued = said.length === 0 ? rec.queue.slice(1) : rec.queue;
    return !laterQueued.some((q) => fromMike(q.text, q));
  },

  // Drops an in-flight lab review (Mike wrote to the thread, or the thread was
  // archived or deleted) and archives its untouched reviewer thread(s) cleanly
  // so no Review: thread is ever stranded in the inbox, while respecting
  // control boundaries and any reviewer Mike took over or raised.
  abandonPendingReview(this: Runner, st: ThreadState, why: string, opts?: { controlCeiling?: PermissionMode; parentAccess?: PermissionMode }): void {
    const waits = this.reviewWaits(st.rec);
    st.rt.reviewPausedByStop = undefined;
    if (!waits.length) return;
    delete st.rec.pendingReview;
    // If archived while sleeping on the review, strip the sleep so unarchiving
    // later doesn't resurrect a stale review wait.
    if (st.rec.waitingOn?.some((w) => w.review)) this.park(st, { kind: 'unsnooze' });
    this.markDirty(st);
    const parentAccess = opts?.parentAccess ?? (this.threads.has(st.rec.id) ? this.accessOf(st.rec.id) : st.rec.permissionMode);
    for (const w of waits) {
      const reviewer = this.threads.get(w.threadId);
      if (!reviewer || !this.reviewUntouched(reviewer)) continue;
      const reviewerAccess = this.accessOf(w.threadId);
      if ((opts?.controlCeiling !== undefined && raises(reviewerAccess, opts.controlCeiling)) || raises(reviewerAccess, parentAccess)) {
        // Reviewer has more access than the caller's control ceiling or than
        // its parent (Mike raised it): leave it alone and hold it for Mike so
        // automatic orphan cleanup won't archive it when its turn ends either.
        reviewer.rec.reviewHeldForMike = true;
        this.markDirty(reviewer);
        continue;
      }
      this.update({ threadId: w.threadId, archived: true, archivedBy: 'threadbear', why });
    }
  },

  // A turn finished with nothing needed and nothing left running: kept with
  // its reply, then any thread waiting on it hears.
  markFinished(this: Runner, st: ThreadState, lastText: string | undefined, turnOutside?: string, completedReview = false): void {
    // A review's findings are the point, so more of them go across.
    // And a council seat's answer is the whole of what it was asked for.
    const max = st.rec.reviewOf ? LAB_REVIEW_REPLY_CHARS : st.rec.councilOf ? COUNCIL_ANSWER_CHARS : WAIT_FOR_REPLY_CHARS;
    let reply = lastText?.trim() ?? '';
    if (!reply) {
      try {
        reply = this.threadGist(st.rec.id, { recent: 1, chars: max }).recent.filter((x) => x.who === 'assistant').at(-1)?.text ?? '';
      } catch {
        reply = '';
      }
    }
    const first = st.rec.reviewReminder?.reply;
    if (this.awaitedReview(st.rec) && typeof first === 'string' && first && first !== reply) {
      reply = reply ? `${cutSafely(reply, max / 2)}\n\nBefore the reminder:\n${first}` : first;
    }
    if (reply.length > max) reply = reply.slice(0, safeEnd(reply, max)) + '…';
    const outside = st.rec.outside?.source ?? turnOutside;
    st.rec.finished = { at: this.isoNow(), ...(reply ? { reply } : {}), ...(outside ? { outside } : {}), ...(completedReview && !st.rec.reviewVerdict ? { retryReview: true } : {}) };
    this.markDirty(st);
    this.reconcileWaits();
  },

  waitedOnDeleted(this: Runner, threadId: string): void {
    const at = this.isoNow();
    for (const st of this.threads.values()) {
      for (const w of st.rec.waitingOn ?? []) {
        if (w.threadId === threadId && !w.done) {
          w.done = { at, how: 'deleted' };
          this.markDirty(st);
        }
      }
      for (const w of st.rec.pendingReview ?? []) {
        if (w.threadId === threadId && !w.done) {
          w.done = { at, how: 'deleted' };
          this.markDirty(st);
        }
      }
    }
    this.reconcileWaits();
  },

  // Marks each wait whose thread has finished (with no new work since) or
  // been archived, and wakes any thread whose waits are all done with their
  // replies. Run whenever that could have changed: a finish, an archive,
  // a delete, a new wait, a start and a thread coming across from a
  // draining runner. A thread not here (still on that runner) waits.
  reconcileWaits(this: Runner): void {
    if (this.holdWaits) return;
    // One thread at a time: a wait another runner wrote wrong (a moved
    // record's waitingOn) costs that thread, not the others or the start.
    for (const st of this.threads.values()) {
      try {
        this.reconcileWaitsOf(st);
      } catch (e) {
        this.recoveryFailed(st, e);
      }
    }
  },

  reconcileWaitsOf(this: Runner, st: ThreadState): void {
    if (st.rt.deleted) return;
    // A council it asked for, or sits on (runner/council.ts).
    if (st.rec.council || st.rec.councilOf) this.reconcileCouncil(st);
    this.promoteLegacyReview(st);
    if (st.rec.pendingReview?.length) this.reconcilePendingReview(st);
    const waits = st.rec.waitingOn;
    if (!waits || st.rec.archivedAt || this.bucket(st.rec) !== 'snoozed') return;
    // Review waits are reconciled and delivered through pendingReview above.
    if (waits.every((w) => w.review)) return;
    // A council's seats wake nobody as they finish: the council reads
    // their answers itself and ends the wait (reconcileCouncil, above).
    if (waits.some((w) => w.council)) return;
    for (const w of waits) {
      if (w.done) continue;
      const t = this.threads.get(w.threadId);
      if (!t || t.rt.deleted) continue;
      const fin = t.rec.finished;
      // One waiting for something in particular hears from the librarian
      // (waitMet), not from any finish.
      if (fin && !w.until) w.done = { at: fin.at, how: 'finished', ...(fin.reply ? { reply: fin.reply } : {}), ...(fin.outside ? { outside: fin.outside } : outsideOf(t.rec)) };
      else if (t.rec.archivedAt) w.done = { at: t.rec.archivedAt, how: 'archived' };
      else continue;
      w.title = t.rec.title;
      this.markDirty(st);
    }
    if (waits.every((x) => x.done)) return this.deliverWaits(st, waits);
  },

  // Collects finished/archived reviewer threads for an in-flight lab review
  // regardless of whether the parent is still snoozed, awake, or mid-turn.
  // Finished reviewers are archived right away (once their verdict & reply are
  // captured and allowed by authority); delivery to the parent waits only
  // while another turn is running or queued ahead of it so findings are never
  // enforced on an unrelated turn.
  reconcilePendingReview(this: Runner, st: ThreadState): boolean {
    if (this.holdWaits || st.rt.deleted) return false;
    const waits = st.rec.pendingReview;
    if (!waits?.length) return false;
    if (st.rec.archivedAt) {
      this.abandonPendingReview(st, 'the thread it was reviewing was archived');
      return false;
    }
    const me = this.authorityNow(st.rec.id);
    const putAway: string[] = [];
    for (const w of waits) {
      if (w.done) {
        // One finished under the release before verdicts were kept here.
        const t = w.done.how === 'finished' && w.done.verdict === undefined ? this.threads.get(w.threadId) : undefined;
        if (t) {
          w.done.verdict = t.rec.reviewVerdict && t.rec.finished?.at === w.done.at ? structuredClone(t.rec.reviewVerdict) : null;
          this.markDirty(st);
        }
        continue;
      }
      const t = this.threads.get(w.threadId);
      if (!t || t.rt.deleted) continue;
      const fin = t.rec.finished;
      // A review's verdict is kept with its reply, so a panel member deleted
      // while the others still work (or while the parent finishes a turn)
      // keeps its findings.
      if (fin) {
        // Only a completed turn is eligible. Reconcile on the new runner
        // if it took over while the review was still running.
        if (fin.retryReview && this.draining) continue;
        if (fin.retryReview && this.retryMissingVerdict(t, fin.reply, fin.outside)) continue;
        const edited = [...reviewEdits(this, t)];
        w.done = { at: fin.at, how: 'finished', ...(fin.reply ? { reply: fin.reply } : {}), verdict: t.rec.reviewVerdict ? structuredClone(t.rec.reviewVerdict) : null, ...(edited.length ? { edited } : {}), ...(fin.outside ? { outside: fin.outside } : outsideOf(t.rec)) };
      } else if (t.rec.archivedAt) {
        const first = t.rec.reviewReminder;
        w.done = first
          ? { at: t.rec.archivedAt, how: 'finished', reply: first.reply, verdict: null, ...(first.outside ? { outside: first.outside } : outsideOf(t.rec)) }
          : { at: t.rec.archivedAt, how: 'archived' };
      } else {
        continue;
      }
      w.title = t.rec.title;
      // Mirror onto any matching sleep entry so summaries stay accurate.
      const sleepWait = st.rec.waitingOn?.find((x) => x.threadId === w.threadId && x.review);
      if (sleepWait) {
        sleepWait.done = structuredClone(w.done);
        sleepWait.title = w.title;
      }
      this.markDirty(st);
      if (w.done.how === 'finished' && !t.rt.turn && this.mayHear(me, w) && this.reviewUntouched(t)) putAway.push(t.rec.id);
    }
    if (waits.every((x) => x.done)) {
      const busy = Boolean(st.rt.turn) || st.rec.queue.length > 0 || Boolean(st.rt.editing) || Boolean(st.rec.interruptedMessages?.length) || Boolean(st.rec.waitingForNetwork) || Boolean(st.rec.waitingForRoom) || st.rec.limitHitTurn !== undefined || Boolean(st.rt.reviewPausedByStop);
      if (busy) {
        for (const id of putAway) this.update({ threadId: id, archived: true, archivedBy: 'threadbear', why: 'its review went back to the thread that asked for it' });
        if (!st.rt.turn && !st.rt.editing && !st.rec.interruptedMessages?.length && this.bucket(st.rec) === 'snoozed' && st.rec.waitingOn?.every((w) => w.review)) {
          this.wake(st, { why: waits.length > 1 ? 'the review panel reviewed the change' : 'the review finished' });
          this.armSnoozeTimer();
        }
        return false;
      }
      delete st.rec.pendingReview;
      this.markDirty(st);
      this.deliverPendingReview(st, waits);
      return true;
    }
    // One of a review panel that's done while the rest still work is put away
    // now, as a single review is once it's back, rather than sitting in the
    // inbox (Gemini's review of the panel, 19 Nov 2026). Its wait is already
    // done, with its reply and verdict.
    for (const id of putAway) this.update({ threadId: id, archived: true, archivedBy: 'threadbear', why: 'its review went back to the thread that asked for it' });
    return false;
  },

  deliverPendingReview(this: Runner, st: ThreadState, waits: NonNullable<ThreadState['rec']['waitingOn']>): void {
    const me = this.authorityNow(st.rec.id);
    const held = waits.filter((x) => !this.mayHear(me, x));
    if (held.length) {
      for (const x of held) {
        const reviewer = this.threads.get(x.threadId);
        if (reviewer && !reviewer.rt.deleted && !reviewer.rec.reviewHeldForMike) {
          reviewer.rec.reviewHeldForMike = true;
          this.markDirty(reviewer);
        }
      }
      const names = held.map((x) => `"${x.title}"`).join(', ');
      const one = held.length === 1;
      if (placeOf(st.rec).kind === 'snoozed') {
        this.wake(st, { why: one ? `${names} finished` : 'the threads it was waiting on finished', alone: true });
        this.armSnoozeTimer();
      } else {
        st.rec.forceUnread = true;
        st.rec.updatedAt = this.isoNow();
        this.markDirty(st);
      }
      this.emit(st, { type: 'system.note', text: `${names} ${one ? 'has' : 'have'} less access than this thread, so what ${one ? 'it' : 'they'} said wasn't passed to this thread's agent without you. Read ${one ? 'it' : 'them'}, and send a message here to carry on.` });
      this.log.info('woke without passing on a reply from a thread with less access', { threadId: st.rec.id, held: held.map((x) => x.threadId) });
      return;
    }
    // A backup put away before it finished still owes the original
    // review's missing verdict. Keep the first reply available, without
    // giving it to a different reviewer or a thread with more access.
    const backup = st.rec.labReviewSource?.backup;
    if (backup && typeof backup.from === 'string') {
      const w = waits.find(x => x.threadId === backup.to);
      if (w?.done) {
        const first = this.threads.get(backup.from)?.rec;
        const original = first?.reviewOf === st.rec.id && first.lastTurnCompletedSeq === backup.seq;
        const feedback = original && !first.finished?.outside && !first.reviewReminder?.outside && !first.outside && this.mayTellOf(me, backup.from)
          ? first.finished?.reply ?? first.reviewReminder?.reply : undefined;
        const note = `The first reviewer gave no verdict (thread ${backup.from.slice(0, 8)}).`;
        const latest = w.done.how === 'finished' ? w.done.reply : 'The backup was put away before it finished.';
        const reply = [note, latest && cutSafely(latest, LAB_REVIEW_REPLY_CHARS / 2), feedback && `Earlier feedback:\n${feedback}`].filter(Boolean).join('\n\n');
        w.done = { ...w.done, how: 'finished', reply: cutSafely(reply, LAB_REVIEW_REPLY_CHARS), verdict: w.done.verdict ?? null };
      }
    }
    if (waits.length > 1) return this.deliverPanel(st, waits);
    return this.deliverReview(st, waits[0]);
  },

  // What a thread's agent can do now (threadbear-mcp.ts, Authority).
  authorityNow(this: Runner, threadId: string): Authority {
    const st = this.threads.get(threadId);
    if (!st || st.rec.confined) return LEAST;
    return { mode: this.accessOf(threadId) };
  },

  // Whether a thread with access `me` may be handed another thread's words
  // without a card: the other has no less access (its mode), as
  // send_message goes by. One not here counts as the least.
  mayTellOf(this: Runner, me: Authority, threadId: string): boolean {
    const them = this.authoritySaved(threadId);
    if (them === LEAST) return false;
    return !above(me, them);
  },

  // What a thread's agent is held to as a sender: its saved mode, as
  // send_message goes by (threadbear-mcp.ts, restricted), not the more a
  // running turn may still have after it was lowered (Codex's review of
  // Daybreak finding 111). One not here counts as the least.
  authoritySaved(this: Runner, threadId: string): Authority {
    const st = this.threads.get(threadId);
    if (!st || st.rec.confined) return LEAST;
    return { mode: heldMode(st.rec) };
  },

  // Whether what a waited-on thread said may go to the waiting thread's
  // agent as a message, as send_message would let it without a card: the
  // waited-on thread has no less access than the waiting one has now, or the
  // waiting one's agent asked for it itself (end_turn's waitFor) and hasn't
  // been raised since. A wait the agent never asked for (`by` missing) counts
  // only the first (Daybreak, 12 Nov 2026: an Ask helper's closing reply
  // started a turn in its Full-access starter).
  // The same rule as every other word held for later (runner/ceiling.ts).
  mayHear(this: Runner, me: Authority, w: NonNullable<ThreadState['rec']['waitingOn']>[number]): boolean {
    return this.mayPassOn(me, w.by === undefined ? undefined : w.by === LEAST ? undefined : w.by.mode, w.threadId);
  },

  deliverWaits(this: Runner, st: ThreadState, waits: NonNullable<ThreadState['rec']['waitingOn']>): void {
    // Every wait, whatever it carries: a title is the waited-on thread's
    // own words too (update_thread), and a review's findings the reviewer's
    // (Codex's review of the Daybreak fix, 12 Nov 2026).
    const me = this.authorityNow(st.rec.id);
    const held = waits.filter((x) => !this.mayHear(me, x));
    if (!held.length && waits.length > 1 && waits.every((x) => x.review)) return this.deliverPanel(st, waits);
    if (!held.length && waits.length === 1 && waits[0].review) return this.deliverReview(st, waits[0]);
    if (held.length) {
      // Woken for Mike instead, with no turn: he reads them and says what next.
      const names = held.map((x) => `"${x.title}"`).join(', ');
      const one = held.length === 1;
      this.wake(st, { why: wokeFor(held), alone: true });
      this.armSnoozeTimer();
      this.emit(st, { type: 'system.note', text: `${names} ${one ? 'has' : 'have'} less access than this thread, so what ${one ? 'it' : 'they'} said wasn't passed to this thread's agent without you. Read ${one ? 'it' : 'them'}, and send a message here to carry on.` });
      this.log.info('woke without passing on a reply from a thread with less access', { threadId: st.rec.id, held: held.map((x) => x.threadId) });
      return;
    }
    const parts = waits.map((x) => {
      const head = `"${x.title}" (thread ${x.threadId.slice(0, 8)})`;
      if (x.done?.how !== 'met') {
        const said = x.done?.how === 'deleted' ? 'was deleted' : x.done?.how === 'archived' ? 'was archived' : 'finished';
        return x.done?.reply ? `${head} ${said}. Its last reply:\n\n${x.done.reply}` : `${head} ${said}.`;
      }
      // The librarian's reading of what it said, maybe mid-turn: never
      // "finished" for a thread still at work (3 Dec 2026).
      const going = this.threads.get(x.threadId)?.rt.turn ? " It's still working: its turn hasn't ended." : '';
      const said = `${head} has done what you waited for (${x.until}): ${x.done.why || 'the librarian read it so'}.${going}`;
      return x.done.reply ? `${said} Its latest message${x.seq === undefined ? '' : ' since you began waiting'}:\n\n${x.done.reply}` : said;
    });
    const one = waits.length === 1;
    const why = wokeFor(waits);
    const head = waits.every((x) => x.done?.how === 'finished')
      ? `The thread${one ? '' : 's'} you hibernated to wait on ${one ? 'has' : 'have'} finished.`
      : `You hibernated to wait on ${one ? 'another thread' : 'other threads'}, and the wait is over.`;
    const check = waits.some((x) => x.done?.how === 'met')
      ? '\n\n"Has done what you waited for" is the librarian\'s reading of the thread\'s messages, not a check: look for yourself (read_thread, and the work itself) before you rely on it, and if it hasn\'t, end_turn with the same waitFor to wait again.'
      : '';
    const text = `${head}\n\n${parts.join('\n\n')}${check}\n\nCarry on from here. read_thread has the rest of ${one ? 'it' : 'them'}.`;
    // Reports held for it while they worked come with this wake rather than
    // as a second one (runner/nested.ts).
    const reports = this.takeHeld(st);
    this.wake(st, { why });
    this.armSnoozeTimer();
    // Checked against its access now: raised again while this waits in the
    // queue, it's held back as it leaves (runner/ceiling.ts).
    // Words from a thread reading an email hold this one back too (runner/outside.ts).
    const outside = this.waitsOutside(waits) ?? reports?.outside;
    this.sendTo(st, reports ? `${text}\n\n${reports.text}` : text, [], { origin: 'runner', queue: true, ceiling: ceilingMode(me.mode), ...(outside ? { outside } : {}) });
    this.log.info('woke after waiting on threads', { threadId: st.rec.id, on: waits.map((x) => x.threadId) });
  },

  // A review of this thread's change has finished (or gone): it wakes with
  // the findings and is asked to fix what holds up. The review thread is
  // archived, its job done; Mike can still open it from the link.
  deliverReview(this: Runner, st: ThreadState, w: NonNullable<ThreadState['rec']['waitingOn']>[number]): void {
    const id8 = w.threadId.slice(0, 8);
    const reviewer = this.threads.get(w.threadId);
    const who = reviewer ? providerName(reviewer.rec.provider) : 'The reviewer';
    let text: string;
    if (w.done?.how === 'finished' || w.done?.how === 'met') {
      const edited = Array.isArray(w.done.edited) ? w.done.edited : reviewer ? [...reviewEdits(this, reviewer)] : [];
      const findings = w.done.reply?.trim() || '(It gave no reply. read_thread has what it did.)';
      const edits = edited.length ? `\n\nIt was asked not to edit files but changed ${edited.join(', ')}. Look at those changes before going on, and keep or undo them.` : '';
      // Its verdict, numbered into the ledger (lab-review.ts): the agent
      // answers each by id in end_turn, and can't end the turn without.
      const ledger = st.rec.labReview;
      const added = ledger ? addVerdict(ledger, w.done.verdict ?? undefined) : [];
      if (ledger) this.markDirty(st);
      const round = ledger && ledger.rounds > 1 ? ` (review round ${ledger.rounds})` : '';
      if (ledger && !ledger.unstructured && !added.length) {
        text = `${who} reviewed the change you just made${round} (thread ${id8}) and found nothing that holds up.${edits}\n\nIts reply:\n\n${findings}\n\nSay so in a line in your reply and finish as you were.`;
      } else if (added.length) {
        text = `${who} reviewed the change you just made${round} (thread ${id8}). Its findings, numbered:\n\n${added.map(findingLine).join('\n')}\n\nIts reply, with the detail:\n\n${findings}${edits}\n\n` +
          answerEach(added[0].id);
      } else {
        text = `The review of your change (thread ${id8}) ended with no verdict from ${who}. Its reply:\n\n${findings}${edits}\n\n` +
          'Check any feedback against the code, fix what holds up and run the tests again. Say that the review was incomplete. Do not report a pass.';
      }
    } else {
      text = `The review of your change (thread ${id8}) ${w.done?.how === 'deleted' ? 'was deleted' : 'was archived'} before it finished, so it wasn't reviewed. Say so in a line in your reply and finish as you were.`;
    }
    if (placeOf(st.rec).kind === 'snoozed') {
      this.wake(st, { why: st.rec.labReview?.unstructured ? 'the review ended without a verdict' : `${who} reviewed the change` });
      this.armSnoozeTimer();
    }
    // Checked against its access now (deliverWaits): raised again while it
    // waits in the queue, it's held back as it leaves (runner/ceiling.ts).
    const outside = this.waitsOutside([w]);
    this.sendTo(st, text, [], { origin: 'runner', queue: true, ceiling: ceilingMode(this.authorityNow(st.rec.id).mode), ...(outside ? { outside } : {}) });
    this.log.info('woke after a lab review', { threadId: st.rec.id, reviewer: w.threadId });
    if (reviewer && !reviewer.rt.turn && this.reviewUntouched(reviewer)) {
      this.update({ threadId: w.threadId, archived: true, archivedBy: 'threadbear', why: 'its review went back to the thread that asked for it' });
    }
  },

  // A review panel has all come back (or gone): the thread wakes with every
  // reviewer's findings numbered together (lab-review.ts, addVerdicts), as
  // deliverReview does for one. Each review thread is put away.
  deliverPanel(this: Runner, st: ThreadState, waits: NonNullable<ThreadState['rec']['waitingOn']>): void {
    const ledger = st.rec.labReview;
    const parts = waits.map((w) => {
      const reviewer = this.threads.get(w.threadId);
      const by = ledger?.panel?.find((p) => p.threadId === w.threadId)?.reviewer ?? (reviewer ? providerName(reviewer.rec.provider) : 'A reviewer');
      const reviewed = w.done?.how === 'finished' || w.done?.how === 'met';
      return { w, reviewer, by, reviewed, verdict: reviewed ? w.done?.verdict ?? undefined : undefined };
    });
    const done = parts.filter((x) => x.reviewed);
    // None came back: the change wasn't reviewed, and the round isn't
    // delivered, as for a single review put away first.
    const leftOut: Omit<ReviewFinding, 'id' | 'round'>[] = [];
    const added = ledger && done.length ? addVerdicts(ledger, done.map((x) => ({ by: x.by, verdict: x.verdict })), leftOut) : [];
    // One that never reviewed means the panel didn't all look: no pass.
    if (ledger && done.length && done.length < parts.length) ledger.passed = false;
    if (ledger) this.markDirty(st);
    const text = panelWake(
      parts.map((x) => ({
        by: x.by,
        threadId: x.w.threadId,
        reviewed: x.reviewed,
        noVerdict: x.reviewed && !x.verdict,
        reply: x.w.done?.reply,
        // As it was when it finished, kept in case it's gone since.
        edited: !x.reviewed ? [] : Array.isArray(x.w.done?.edited) ? x.w.done.edited : x.reviewer ? [...reviewEdits(this, x.reviewer)] : [],
      })),
      added,
      ledger,
      leftOut,
    );
    if (placeOf(st.rec).kind === 'snoozed') {
      this.wake(st, { why: ledger?.unstructured ? 'the review ended without a verdict' : 'the review panel reviewed the change' });
      this.armSnoozeTimer();
    }
    // Checked against its access now (deliverWaits): raised again while it
    // waits in the queue, it's held back as it leaves (runner/ceiling.ts).
    const outside = this.waitsOutside(waits);
    this.sendTo(st, text, [], { origin: 'runner', queue: true, ceiling: ceilingMode(this.authorityNow(st.rec.id).mode), ...(outside ? { outside } : {}) });
    this.log.info('woke after a review panel', { threadId: st.rec.id, reviewers: waits.map((w) => w.threadId) });
    for (const { w, reviewer } of parts) {
      if (reviewer && !reviewer.rt.turn && this.reviewUntouched(reviewer)) {
        this.update({ threadId: w.threadId, archived: true, archivedBy: 'threadbear', why: 'its review went back to the thread that asked for it' });
      }
    }
  },

  // The waits on this thread for something in particular, for the
  // librarian's look at it, each with where it began (`seq`, if kept).
  waitedOnFor(this: Runner, threadId: string): { threadId: string; title: string; until: string; seq?: number }[] {
    const out: { threadId: string; title: string; until: string; seq?: number }[] = [];
    for (const { rec, rt } of this.threads.values()) {
      if (rt.deleted || rec.archivedAt || this.bucket(rec) !== 'snoozed') continue;
      for (const w of rec.waitingOn ?? []) if (w.threadId === threadId && w.until && !w.done) out.push({ threadId: rec.id, title: rec.title, until: w.until, ...(w.seq !== undefined ? { seq: w.seq } : {}) });
    }
    return out;
  },

  // The librarian read in a look at `targetId` that what `waiterId` waits
  // for there has happened: that wait is done, with the thread's latest
  // reply since it began, and the waiter wakes once all of its waits are.
  // Never with nothing said there since the wait began: what came before
  // isn't evidence (noteWaitSeqs), whatever a look makes of it.
  // `shown`: where the wait the look was shown began, so a wait set again
  // with the same words while the look ran isn't met by what it read, and
  // the seqs of the messages it read under that wait (`said`): once Mike
  // has cut any of them out, going back to an earlier message, or while
  // he's going back, what it read may no longer be what the thread says.
  // The edit asks for a fresh look as it ends (editing.ts), whether its
  // turn ever completes or not (Codex's and Gemini's reviews).
  waitMet(this: Runner, waiterId: string, targetId: string, why: string, until: string, shown?: { seq?: number; said?: number[] }): boolean {
    const st = this.threads.get(waiterId);
    // The same condition the look was shown, not one set since.
    const w = st?.rec.waitingOn?.find((x) => x.threadId === targetId && x.until === until && !x.done && (!shown || x.seq === shown.seq));
    if (!st || !w || st.rt.deleted || this.bucket(st.rec) !== 'snoozed') return false;
    if (!this.saidSince(targetId, w.seq)) {
      this.log.info('a wait was judged met with nothing said since it began; still waiting', { waiterId, targetId });
      return false;
    }
    const target = this.threads.get(targetId);
    if (target?.rt.editing || (shown?.said && target && shown.said.some((n) => cutOut(target.rec, n)))) {
      this.log.info('a wait was judged met on messages an edit is cutting or has cut; still waiting', { waiterId, targetId });
      return false;
    }
    let reply = '';
    try {
      reply = this.saidAfter(targetId, w.seq ?? 0, { n: 1, chars: WAIT_FOR_REPLY_CHARS, agent: true })[0]?.text ?? '';
    } catch {
      reply = '';
    }
    w.done ={ at: this.isoNow(), how: 'met', ...(reply ? { reply } : {}), ...(why ? { why: cutSafely(why, 200) } : {}), ...(target ? outsideOf(target.rec) : {}) };
    this.markDirty(st);
    this.log.info('a wait was met', { waiterId, targetId, why });
    this.reconcileWaits();
    return true;
  },

  // Whether a starting runner (or one taking a thread over from a draining
  // one) wakes it: hibernating until a restart, or until a new release when
  // this isn't the one it went to sleep on, or a wake-when whose answer was
  // lost with the old runner.
  wakesOnStart(this: Runner, rec: ThreadState['rec']): boolean {
    return wakesOnStart(placeOf(rec), this.release);
  },

  armSnoozeTimer(this: Runner): void {
    this.snoozeTimer?.cancel();
    this.snoozeTimer = undefined;
    if (this.stopping || this.draining) return;
    const now = this.clock.now();
    let next = Infinity;
    // A check turn starts a CLI: not while main.ts is still starting (its
    // tools aren't ready, holdWaits), nor on a runner that's handing its
    // threads over or waiting to restart (the turn belongs to the next
    // one). The thread sleeps on, its time passed, and is looked at again.
    const noTurns = this.holdWaits || Boolean(this.draining) || Boolean(this.refusing);
    for (const st of this.threads.values()) {
      if (!st.rec.snoozedUntil) continue;
      const t = Date.parse(st.rec.snoozedUntil);
      if (t > now) next = Math.min(next, t);
      else if (noTurns && this.checksAtLatest(st)) next = Math.min(next, now + 60_000);
      // Its agent's snooze, while main.ts is starting: not before the
      // schedules are in, as one booked keeps its wake quiet (wake). Looked
      // at again once it has started.
      else if (this.holdWaits && this.agentTimeSnooze(st)) next = Math.min(next, now + 60_000);
      else {
        // One thread that can't be woken (its log can't be written) doesn't
        // stop the others' wakes or the timer: it's tried again in an hour.
        try {
          this.wakeAtTime(st);
        } catch (e) {
          this.log.error("couldn't wake a thread at its time", { threadId: st.rec.id, error: String(e) });
          next = Math.min(next, now + 3_600_000);
        }
      }
    }
    if (next === Infinity) return;
    // Re-check at least hourly so long snoozes survive clock changes.
    this.snoozeTimer = this.clock.setTimeout(() => this.armSnoozeTimer(), Math.min(next - now, 3_600_000));
  },

  // "Or if inbox empties" (inbox-empty.ts): a look at the Inbox after every
  // save of summaries and every change to the other runners' rows, waking
  // the thread that's waited longest once it has stayed empty a while.
  checkInboxEmpty(this: Runner): void {
    if (this.stopping || this.draining) return;
    const now = this.clock.now();
    const sleepers: Sleeper[] = [];
    for (const { rec } of this.threads.values()) {
      if (!rec.wakeOnEmptyInbox || !rec.snoozedUntil || rec.archivedAt || Date.parse(rec.snoozedUntil) <= now) continue;
      sleepers.push({ id: rec.id, ...(rec.snoozedAt ? { snoozedAt: rec.snoozedAt } : {}) });
    }
    this.inboxTimer?.cancel();
    this.inboxTimer = undefined;
    // Nothing waiting for it: no counting.
    if (!sleepers.length) {
      this.inboxWatch = NEW_WATCH;
      return;
    }
    // Summaries waiting to be made (a wake, an archive): their wait states
    // are stale, and the flush that makes them looks again.
    if (this.dirty.size || this.summaryDirty.size) return;
    const before = this.inboxWatch;
    const step = inboxStep(before, { now, count: this.inboxCount(), sleepers });
    this.inboxWatch = step.watch;
    if (step.wake) {
      const st = this.threads.get(step.wake);
      if (!st) return;
      try {
        this.log.info('woke a thread as the inbox emptied', { threadId: st.rec.id });
        this.wake(st, { why: 'your Inbox emptied', alone: true });
      } catch (e) {
        // Its log couldn't be written, say: still armed, tried again in a minute.
        this.log.error("couldn't wake a thread as the inbox emptied", { threadId: st.rec.id, error: String(e) });
        this.inboxWatch = before;
        this.inboxTimer = this.clock.setTimeout(() => this.checkInboxEmpty(), 60_000);
      }
    } else if (step.recheckAt !== undefined) {
      this.inboxTimer = this.clock.setTimeout(() => this.checkInboxEmpty(), Math.max(0, step.recheckAt - now));
    }
  },

  // Whether threads.update hibernates it till a time or the Inbox emptying:
  // Mike's own, with a time.
  orInboxEmpty(this: Runner, p: { snoozedUntil?: string | null; wakeOnEmptyInbox?: boolean; byAgent?: boolean }): boolean {
    return p.wakeOnEmptyInbox === true && !p.byAgent && typeof p.snoozedUntil === 'string' && p.snoozedUntil !== 'restart' && p.snoozedUntil !== 'release' && !Number.isNaN(Date.parse(p.snoozedUntil));
  },

  // How many threads the Inbox has, every runner's, or undefined when that
  // can't be told yet: before the schedules are in (a thread a schedule will
  // message reads as done until then, summary's waitState), or before the
  // other runners' rows are.
  inboxCount(this: Runner): number | undefined {
    if (!this.schedulesFor) return undefined;
    const elsewhere = this.inboxElsewhere ? this.inboxElsewhere() : 0;
    if (elsewhere === undefined) return undefined;
    let n = elsewhere;
    for (const st of this.threads.values()) {
      const { rec } = st;
      if (rec.archivedAt || rec.starredAt) continue;
      const state = st.rt.waitState ?? this.summary(st).waitState;
      if (state && sectionOf(state, false) === 'inbox') n++;
    }
    return n;
  },

  // A sleeping thread's wait in words with a time as well (wake-when.ts,
  // lateWait). Only a sleep that is in words and nothing else: fields an
  // older runner left together (place.ts, odd) wake as a plain snooze.
  lateWaitOf(this: Runner, rec: ThreadState['rec']): LateWait | undefined {
    const place = placeOf(rec);
    const sleep = place.kind === 'inbox' ? undefined : place.sleep;
    return sleep?.for.kind === 'words' ? lateWait(rec) : undefined;
  },

  // Whether a thread whose time has come gets a turn to check for itself:
  // its own agent's wait for something to happen, with checks left. Not
  // one archived since (its sleep ends quietly), nor one already in a turn
  // (a message queued for it started first: it's awake).
  checksAtLatest(this: Runner, st: ThreadState): boolean {
    const { rec } = st;
    if (rec.archivedAt || st.rt.turn || this.lateWaitOf(rec)?.by !== 'agent') return false;
    return (lateChecksOf(rec)?.n ?? 0) < LATE_CHECKS_MAX;
  },

  // A sleep's time has come. A plain snooze wakes as it always has. A wait
  // in words with a time as well (wake-when.ts, "The latest time passing")
  // says the time ran out with nothing seen, in the thread and to its agent
  // with the next message. One its own agent set gets a turn to check for
  // itself instead of sitting in the inbox, LATE_CHECKS_MAX times in a row.
  wakeAtTime(this: Runner, st: ThreadState): void {
    const { rec } = st;
    const wait = this.lateWaitOf(rec);
    // Archived since it went to sleep: its sleep just ends, quietly (wake).
    if (!wait || rec.archivedAt || st.rt.turn) return this.wake(st, 'time');
    const now = this.clock.now();
    const at = this.isoNow();
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const before = lateChecksOf(rec);
    if (!this.checksAtLatest(st)) {
      // Mike's own, or its agent's with its checks used up: his to look at.
      const stopped = wait.by === 'agent' ? before : undefined;
      const had = rec.wakeNews;
      // Before the wake, which may start a message it had queued.
      rec.wakeNews = { text: lateNews(wait, timeZone, now, stopped ? { stopped } : undefined), at, ...withCeiling(this.snoozeCeiling(st, wait)) };
      try {
        this.wake(st, { why: lateWhy(wait, timeZone, stopped ? { stopped, now } : undefined), alone: true });
      } catch (e) {
        // Not woken (its log can't be written): still asleep, tried again.
        if (had) rec.wakeNews = had;
        else delete rec.wakeNews;
        throw e;
      }
      this.log.info('woke at the latest time of a wait in words', { threadId: rec.id, topic: wait.topic, checks: stopped?.n });
      return;
    }
    const slept = rec.snoozedAt && Date.parse(rec.snoozedAt) <= now ? rec.snoozedAt : undefined;
    // How long it meant to sleep, not how long the Mac was shut past it.
    const planned = slept ? Math.min(now, wait.latest) - Date.parse(slept) : 0;
    const check = (before?.n ?? 0) + 1;
    const had = rec.lateChecks;
    const putBack = () => {
      if (had) rec.lateChecks = had;
      else delete rec.lateChecks;
    };
    const id = crypto.randomUUID();
    // Counted, with the sleep after it to back off (hibernateWhen).
    rec.lateChecks = { n: check, waitedMs: planned > 0 ? planned : 86_400_000, since: before?.since ?? slept ?? at, backOff: id };
    let how: ReturnType<Runner['wakeToCheck']>;
    try {
      how = this.wakeToCheck(st, {
        id,
        why: lateWhy(wait, timeZone, 'checking'),
        prompt: lateCheckPrompt(wait, timeZone, check),
        news: lateNews(wait, timeZone, now, 'checking'),
        unsent: lateNews(wait, timeZone, now),
        wakeReason: 'The latest it would wait passed',
        ceiling: this.snoozeCeiling(st, wait),
      });
    } catch (e) {
      // Not woken: still asleep, not counted, tried again.
      putBack();
      throw e;
    }
    // A check that couldn't be sent isn't counted. The timer goes on.
    if (how === 'unsent') putBack();
    this.markDirty(st);
    this.log.info('woke to check at the latest time of its wait', { threadId: rec.id, topic: wait.topic, check, how });
  },

  // A thread coming back by itself (its time, a restart, a topic) says so
  // in its conversation, with how long it was away, and its row says
  // "Woke up" until Mike looks (`woke`): otherwise it just turns up in the
  // inbox with nothing to say why (30 Oct).
  // `check`: wakeToCheck's, for a turn to check: not marked unread (how the
  // turn ends says), and what it had queued starts with the check's send.
  // `alone`: no message to its agent follows, so this line is the last thing
  // in it. A wake by time or a restart always is. Those go to the phones and
  // other Macs too (`woke`, sync.ts): without it a thread back in the inbox
  // there still ended "Hibernating until 6:10 pm" (Mike, 22 Dec 2026). The
  // others have the message's own divider there, saying why.
  wake(this: Runner, st: ThreadState, cause: 'time' | 'restart' | { why: string; alone?: true }, check = false): void {
    const { rec } = st;
    // Read before the wake ends the sleep: its agent's own plain snooze.
    const agentSnooze = cause === 'time' && this.agentTimeSnooze(st);
    // Archived since it went to sleep: its hibernation just ends, quietly.
    // Waking it there gave it a "Woke up" and an unread mark in the
    // archive, and started any message it had queued while still archived
    // (13 Nov 2026, the implicit state machines scan). Brought back later,
    // it's in the inbox, as it would have been.
    if (rec.archivedAt) {
      this.park(st, { kind: 'wake' });
      st.rec.updatedAt = this.isoNow();
      this.markDirty(st);
      return;
    }
    const now = this.clock.now();
    const since = rec.snoozedAt && Date.parse(rec.snoozedAt) <= now ? rec.snoozedAt : undefined;
    // Under a minute (a wake-when cut short by a restart) isn't worth saying.
    const ms = since ? now - Date.parse(since) : 0;
    const away = ms >= 60_000 ? ` after ${awayFor(ms)}` : '';
    const text = typeof cause === 'object'
      ? `Woke up${away}: ${cause.why}.`
      : cause === 'restart'
        ? `Woke up${away}, as the runner restarted.`
        : away ? `Woke up after hibernating for ${awayFor(ms)}.` : 'Woke up from hibernating.';
    // Its agent's fallback snooze running out isn't news while a schedule
    // will bring it back: it's marked quietWake, not
    // unread, and the summary counts it as wanting Mike only while no such
    // schedule is booked, worked out afresh from the schedules each time
    // (so a start, a move or schedules arriving late can't strand it).
    // Marked unread, it sat in the inbox all night, then dropped out the
    // moment Mike opened it (25 Nov 2026: an agent's 6 h snooze ran out
    // next to its every-10-minutes release check). Mike's own snooze, a
    // waitFor or app wait timing out, and a thread with anything else for
    // him still come back unread.
    const quiet = agentSnooze && !check && this.quietWake(st);
    // Starting "Woke up" is what gives it the bear in the app (RowContent.isWakeNote).
    // One staying under Hibernating gets the line for that instead (sayScheduled).
    if (!(quiet && this.hibernatesForSchedule(rec.id))) this.emit(st, { type: 'system.note', text, ...((typeof cause === 'string' || cause.alone) && !rec.queue.length ? { woke: true as const } : {}) });
    // Already drawn under Hibernating for its schedule (its time passed
    // while a start held the wake), so no move will say it: said here.
    else if (st.rt.waitState === 'scheduled') queueMicrotask(() => this.sayScheduled(st, true));
    // Its "Woke up" mark, until Mike looks (place.ts, wake).
    this.park(st, { kind: 'wake' });
    if (quiet) st.rec.quietWake = true;
    else if (!check) st.rec.forceUnread = true;
    st.rec.updatedAt = this.isoNow();
    this.markDirty(st);
    if (!check) this.kickQueue(st);
  },

  // It sleeps until a time its agent set, and for nothing else.
  agentTimeSnooze(this: Runner, st: ThreadState): boolean {
    const place = placeOf(st.rec);
    return place.kind !== 'inbox' && place.sleep?.for.kind === 'time' && place.sleep.for.by === 'agent';
  },

  // Nothing in it would want Mike once its sleep ends: no ask, failed
  // turn, wait for room, queued message, unread reply, pending review or
  // unread mark of its own. An unread reply that said needs nothing is no
  // news either: a turn that ends with a snooze is seldom read before it
  // sleeps (Gemini's review).
  quietWake(this: Runner, st: ThreadState): boolean {
    const { rec } = st;
    return rec.status === 'idle' && rec.needs?.needs !== 'you' && !rec.waitingForRoom && !rec.queue.length && !rec.forceUnread && !st.rt.turn
      && (rec.lastTurnCompletedSeq <= rec.lastSeenSeq || this.saidNothing(rec)) && !rec.reviews?.some((r) => r.status === 'pending');
  },

  // Moves where a thread is parked (place.ts): the only way its record's
  // snooze, wait and archive fields change. A move that doesn't apply where
  // it is (a caller checked something else) leaves it, and is logged.
  park(this: Runner, st: ThreadState, e: PlaceEvent): boolean {
    const res = parkRecord(st.rec, e, this.clock.now());
    if (!res.ok) {
      this.log.warn('a thread move refused', { threadId: st.rec.id, event: e.kind, why: res.reason });
      return false;
    }
    // A new sleep: why it last woke by itself is old news (wakeAtTime).
    if (e.kind === 'snooze') delete st.rec.wakeNews;
    // A quiet wake (wake) lasts until Mike looks, a turn starts (startTurn)
    // or it's put away again: left on a thread hibernated or archived
    // since, it would bring it back unread when its schedule went. Not on
    // a message, which may sit queued or fail to start (the reviews, 25 Nov 2026).
    if (PUT_AWAY_MOVES.has(e.kind)) delete st.rec.quietWake;
    // Hibernated again or archived: no wait to go back to (mail.ts).
    if (e.kind === 'snooze') this.sleepAgain(st);
    else if (e.kind === 'archive') this.dropKeptWait(st);
    this.mailAgainMoved(st);
    // Put away with the runner's nudge for an unread shell still queued: it
    // would run, stale, whenever the thread next came back (the reviews,
    // 28 Nov 2026).
    if (this.bucket(st.rec) !== 'inbox') this.withdrawNudge(st);
    // Archived, it waited: Cloud is looked for again (cloud-starts.ts).
    if (st.rec.cloudStart && !st.rec.archivedAt) queueMicrotask(() => this.onCloudStart?.());
    return true;
  },
};

export type HibernationPart = RunnerPart<typeof hibernationPart>;

// The moves that put a thread away or take it out of the archive.
const PUT_AWAY_MOVES = new Set<PlaceEvent['kind']>(['snooze', 'unsnooze', 'wordsAsked', 'wordsAnswered', 'wordsFailed', 'waitOn', 'forApp', 'archive', 'unarchive', 'scheduleRunEnded']);

// What the "Woke up" note says woke a thread whose waits are all done.
function wokeFor(waits: NonNullable<ThreadState['rec']['waitingOn']>): string {
  if (waits.length > 1) return waits.every((x) => x.done?.how === 'finished') ? 'the threads it was waiting on finished' : 'its wait on other threads is over';
  const how = waits[0]?.done?.how;
  return `"${waits[0]?.title}" ${how === 'met' ? 'did what it was waited for' : how === 'archived' ? 'was archived' : how === 'deleted' ? 'was deleted' : 'finished'}`;
}

// "\"Convex I/O\" finishes", "\"Convex I/O\" reports the saving", joined.
function waitsLine(list: { title: string; until?: string }[]): string {
  const one = (x: { title: string; until?: string }) => `"${x.title}" ${x.until ? `does this: ${x.until}` : 'finishes'}`;
  if (list.every((x) => !x.until)) return `${list.map((x) => `"${x.title}"`).join(list.length === 2 ? ' and ' : ', ')} ${list.length === 1 ? 'finishes' : 'finish'}`;
  return list.map(one).join('; ');
}

