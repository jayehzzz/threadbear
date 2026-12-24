// One thread, read three ways, to check they agree (scenarios.test.ts):
//
//   here    this runner's own events and summary, as the Mac app reads them
//   relay   another runner's thread from the Mac, through Convex (relay.ts)
//   phone   the iPhone app and the website, through Convex (convex/phone.ts)
//
// A real Runner with a fake CLI plays the thread. Its real ConvexSync writes
// it through the backend's real functions into the in-memory Convex
// (convex-memory.ts, which checks validators and the schema as a deployment
// does), and the relay and the phone read it back through theirs. So a field
// that one copy along the way drops (the schema, the phone's ask, the relay's
// rebuild of a card) shows as the routes disagreeing, not as a bug on Alex's
// backend. Nothing here touches the network or a model, so it's as quick and
// steady as a unit test.
import fs from 'node:fs';
import path from 'node:path';
import { FakeAccounts, makeHarness, tick, tmpDir, withCodex } from './fakes.ts';
import { call, load, memoryBackend } from './convex-memory.ts';
import { OPUS } from '../../src/models/index.ts';
import type { AdapterOutput } from '../../src/adapters/types.ts';
import { ConvexSync } from '../../src/sync.ts';
import { Relay } from '../../src/relay.ts';
import { nullLogger } from '../../src/log.ts';
import { isPlaceNote } from '../../src/place-notes.ts';
import type { Ask, ImageRef, LabReviewLedger, LooseEnd, MailReply } from '../../src/protocol.ts';
import type { Post, Upload } from '../../src/sync.ts';

const OWNER = 'owner-key';
const TOKEN = 'phone-token';
const RUNNER = 'mini0000001';
const END_TURN = 'mcp__threadbear__end_turn';

// What a person sees of a thread, on any of the three: its card and its messages.
export type View = {
  unread: boolean;
  needs?: string;
  asks: Ask[];
  next: string[];
  // Why each follow-up is suggested, the line under its row.
  nextPick?: string;
  nextSuggested?: number;
  // The done card's loose ends, as their words.
  looseEnds: string[];
  // Review by another lab's ledger on the last turn's card.
  review?: unknown;
  // Plan first plans drawn as plan cards, "<first line> (waiting|go|revise)".
  plans: string[];
  messages: { role: 'user' | 'assistant'; text: string; pictures: number; origin?: string }[];
  // The lines saying the thread's login ran out and what it did about it
  // ("Moved to ...", "... Carrying on at ..."), which the Mac keeps on show.
  notes: string[];
  // Whether the last turn failed (the Mac's failed card, the website's
  // "The last turn failed"): a signed-out login on bruce read as an empty
  // reply on this Mac (canary, 13 Nov).
  failed: boolean;
  // What it's waiting on (docs/protocol/needs-you.md, "Wait state"): the
  // section, badge and order every app draws it with.
  waitState?: string;
  // A running council's stage bar (ThreadSummary.council): its stage and
  // each model's line, as every app draws them.
  council?: { stage: string; models: string[]; canFinish: boolean };
  // Each reply that woke it (`reply` on a message or a note), and whose the
  // last was while its wait can be put back (ThreadSummary.keepWaiting).
  replies: MailReply[];
  keepWaiting?: { id: string; from: string; app?: string };
  // Whom it's hibernating for (ThreadSummary.wakeWhen).
  person?: string;
};

const councilOf = (c: { stage: string; models: { status: string }[]; canFinish?: boolean } | undefined) => (c ? { stage: c.stage, models: c.models.map((m) => m.status), canFinish: c.canFinish === true } : undefined);

export type Play = {
  /** The user reads the thread: unread settles, open questions remain. */
  read(): void;
  /** The agent writes text. */
  say(text: string): void;
  output(item: AdapterOutput): void;
  /** The agent proposes a standing rule (propose_rule), which the runner
   * puts on the card the turn ends with as an Add or Skip ask (rule-cards.ts). */
  // A rule proposed for the global rules; with `replaces`, in place of those lines.
  proposeRule(line: string, replaces?: string[]): void;
  finishWithText(): void;
  /** The agent calls end_turn with these args, and the turn ends. */
  endTurn(input: Record<string, unknown>, answerAll?: true): void;
  /** Alex sends a message, with pictures (paths of real files) if any. */
  send(text: string, images?: ImageRef[]): void;
  /** Alex sends from his phone, so every surface can mark where it came from. */
  sendFromPhone(text: string): void;
  /** A reminder left in a busy thread's queue by an older runner. */
  queuedReminder(text: string, scheduleId: string): void;
  /** A schedule runs and sends this (its `[Scheduled: "<title>", <when>]` line and words) to the idle thread. */
  fromSchedule(text: string, scheduleId: string): void;
  /** Alex presses Go ahead on the last plan (plans.approve). */
  approvePlan(): void;
  /** The agent puts a Plan first plan to Alex (plan.proposed). */
  proposePlan(text: string): void;
  /** Turns on the done card's loose ends, with a check-in booked for this thread (watching this work of its own). */
  looseEnds(checkIn: { title: string; at: string; waitingFor?: string }): void;
  /** The done card's check also finds this (an open PR it pushed, which needs git and GitHub to find for real). */
  openPr(end: LooseEnd): void;
  /** A review by another lab has given this ledger's findings to the
   * agent (runner/lab-review.ts), so the next end_turn answers them. */
  reviewed(ledger: LabReviewLedger): void;
  /** The turn fails with this error (a signed-out login, an overloaded API). */
  fail(error: string): void;
  /** Stop before the model received any tokens. */
  earlyStop(): void;
  /** The CLI stops by itself mid-turn with this error (an ACP stall stop),
   * naming the messages sent into the turn it never read. */
  stalled(error: string): void;
  /** The runner stops this turn while handing the thread to a new release. */
  stopForHandover(): Promise<void>;
  /** The thread's login ran out and the runner moved it to another (runner/pools.ts moveLogin). */
  loginMoved(): void;
  /** The login's provider says it ran out (a usage.banner, never the reply) and the pool moves the thread on with an Out-of note (runner/pools.ts moveLogin with what ran out). */
  ranOut(): void;
  /** The same on a pinned thread with Carry on by itself off: no move, the amber note says when it's back (runner/pools.ts stoppedAtLimit). */
  ranOutStopped(): void;
  agentChangedModel(): void;
  loseCodexLogin(): Promise<void>;
  /** The thread's folder was deleted, so it moves to the default folder (runner.ts leaveMissingFolder). */
  folderDeleted(): void;
  /** Alex starts the done card's follow-up at `index` in a new thread (threads.carryOn): this one keeps its card and gets a note naming it. */
  carryOn(index: number, text: string): Promise<void>;
  /** The email watcher passes the idle thread an email (runner/mail.ts passMail), which holds it back until Alex writes (runner/outside.ts). */
  emailPassed(email: string): void;
  /** The idle thread hibernates until `person` has done something, and this reply wakes it (runner/mail.ts wakeForMail). */
  replyWoke(person: string, reply: Omit<MailReply, 'id'>): void;
  /** Alex presses "Not it, keep waiting" (threads.keepWaiting). */
  keepWaiting(): void;
  /** The quiet inbox archives the finished thread, as Opus guessed it a skip (runner/inbox-guess.ts quietArchive, Settings.quietInbox). */
  quietlyArchived(why: string): void;
  /** Alex brings it back with "Should have shown me" (threads.update's unarchive verdict). */
  shouldHaveShown(): void;
  /** A council the thread asked for (/council, runner/council.ts) ends with this as its chair's pick, and the runner writes its answer into the idle thread. */
  councilAnswered(verdict: string): void;
  /** A council the thread asked for is measuring: Codex answered, Grok runs Evidence 1. */
  councilMeasuring(): void;
};

export async function threeWays(play: (p: Play) => void | Promise<void>) {
  process.env.RUNNER_KEY = OWNER;
  delete process.env.RUNNER_KEY_NEXT;
  process.env.CONVEX_SITE_URL = 'https://site.example';
  const b = memoryBackend();
  const mods: Record<string, Record<string, any>> = { sync: load('sync'), relay: load('relay'), phone: load('phone') };
  const refused: string[] = [];
  // One function at a time, as a deployment runs them: each is a
  // transaction there, and here two interleaved at their awaits could both
  // find a row missing and both write it. The runner now syncs while the
  // thread plays (playInto), so its flushes can overlap.
  let last: Promise<unknown> = Promise.resolve();
  const post = (_kind: string, fn: string, args: Record<string, unknown>) => {
    const [m, name] = fn.split(':');
    const f = mods[m!]?.[name!];
    const run = last.then(async () => {
      if (!f) throw new Error(`routes: no backend function ${fn}`);
      try {
        return await call(b.ctx, f, args);
      } catch (e) {
        // The runner retries or skips what fails; the scenario says so.
        refused.push(`${fn}: ${String((e as Error)?.message ?? e)}`);
        throw e;
      }
    });
    last = run.catch(() => {});
    return run;
  };
  // File storage: what the runner uploads is kept, so the backend has a URL
  // for it (convex-memory.ts getUrl) and another Mac's runner can fetch it by that.
  const stored = new Map<string, Uint8Array>();
  const upload: Upload = async (_url, bytes) => {
    const id = b.file(`st${stored.size + 1}`);
    stored.set(id, bytes);
    return id;
  };
  const download = async (url: string) => {
    const bytes = stored.get(url.replace('https://files.example/', ''));
    if (!bytes) throw new Error(`routes: nothing stored at ${url}`);
    return bytes;
  };
  const { h, sync, ids } = await playInto(post as never, { key: OWNER, runnerId: RUNNER, name: 'mac-mini' }, [play], upload);
  const thread = { id: ids[0]! };

  const id = thread.id;
  const at = new Date(h.clock.now()).toISOString();
  const remote = () => ({ runners: [{ id: RUNNER, name: 'mac-mini', online: true, lastSeenAt: at }], threads: [{ runnerId: RUNNER, threadId: id, title: 't', cwd: '/x', accountId: 'a', provider: 'claude', status: 'idle', needsYou: false, unread: true, preview: '', createdAt: at, lastActivityAt: at, ...(h.runner.get(id).snoozedUntil ? { snoozedUntil: h.runner.get(id).snoozedUntil } : {}) }] });
  const relay = new Relay({
    source: () => ({ key: OWNER, post: post as never, apiVersion: 999, download }),
    remote,
    subscribed: () => false,
    publish: () => {},
    clock: h.clock,
    log: nullLogger,
  });
  const { sha256 } = load('lib') as { sha256: (s: string) => Promise<string> };
  await b.ctx.db.insert('tokens', { hash: await sha256(TOKEN), name: 'iphone', kind: 'phone', expiresAt: Date.now() + 1e9, createdAt: Date.now() });

  const here = (): View => {
    const t = h.runner.get(id);
    const events = h.runner.events(id, {}).events as Record<string, any>[];
    const end = events.filter((e) => e.type === 'turn.completed').at(-1);
    return { unread: t.lastSeq > t.lastSeenSeq, needs: t.needs, asks: (t.asks ?? []) as Ask[], next: lastNext(events), nextPick: end?.nextPick, nextSuggested: end?.nextSuggested, looseEnds: (t.looseEnds?.ends ?? []).filter((e) => !(e.work && t.waitState === 'job' && t.waitingForWork)).map((e) => e.text), review: end?.review, plans: plansOf(events), messages: messagesOf(events), notes: loginNotes(events), failed: lastFailed(events), waitState: t.waitState, council: councilOf(t.council), replies: repliesOf(events), keepWaiting: t.keepWaiting, person: t.wakeWhen?.person };
  };
  let relayEvents: Record<string, any>[] = [];
  const viaRelay = async (): Promise<View> => {
    // A turn's end is held back until that runner's row has said so for 4 s.
    await relay.call(id, 'threads.events', { threadId: id });
    h.clock.advance(5000);
    const { events } = (await relay.call(id, 'threads.events', { threadId: id })) as { events: Record<string, any>[] };
    relayEvents = events;
    const end = events.filter((e) => e.type === 'turn.completed').at(-1);
    // The loose ends as the app gets them: on the thread's row in the
    // sidebar's list, for the done card's own seq.
    const listed = relay.overlay(remote()).threads.find((t) => t.threadId === id) as { looseEnds?: { seq: number; ends: { text: string }[] }; council?: never; keepWaiting?: View['keepWaiting']; wakeWhen?: { person?: string } } | undefined;
    const ends = listed?.looseEnds && end && listed.looseEnds.seq === end.seq ? listed.looseEnds.ends.map((e) => e.text) : [];
    // The state as another Mac's sidebar has it: the thread's index row.
    const indexed = ((await b.ctx.db.query('threadIndex').collect()) as unknown as { threadId: string; waitState?: string; unread?: boolean }[]).find((r) => r.threadId === id);
    return { unread: indexed?.unread ?? false, needs: end?.needs, asks: (end?.asks ?? []) as Ask[], next: (end?.next ?? []) as string[], nextPick: end?.nextPick, nextSuggested: end?.nextSuggested, looseEnds: ends, review: end?.review, plans: plansOf(events), messages: messagesOf(events), notes: loginNotes(events), failed: lastFailed(events), waitState: indexed?.waitState, council: councilOf(listed?.council), replies: repliesOf(events), keepWaiting: listed?.keepWaiting, person: listed?.wakeWhen?.person };
  };
  const viaPhone = async (): Promise<View> => {
    const r = (await call(b.ctx, mods.phone.thread!, { token: TOKEN, threadId: id })) as { thread: Record<string, any>; messages: { role: 'user' | 'assistant'; text: string; origin?: string }[] };
    const page = await call(b.ctx, mods.phone.messages!, { token: TOKEN, threadId: id, notes: true }) as { messages: { role: string; text: string; plan?: boolean; planDecision?: string }[] };
    return { unread: r.thread.unread, needs: r.thread.needs, asks: (r.thread.asks ?? []) as Ask[], next: (r.thread.next ?? []) as string[], nextPick: r.thread.nextPick, nextSuggested: r.thread.nextSuggested, looseEnds: ((r.thread.looseEnds ?? []) as { text: string }[]).map((e) => e.text), review: r.thread.review, plans: page.messages.filter((m) => m.plan).map((m) => `${m.text.split('\n')[0]} (${m.planDecision ?? 'waiting'})`), messages: r.messages.map((m) => ({ role: m.role, text: m.text, pictures: 0, ...(m.origin ? { origin: m.origin } : {}) })), notes: page.messages.filter(m => m.role === 'note').map(m => m.text), failed: r.thread.status === 'error', waitState: r.thread.waitState, council: councilOf(r.thread.council), replies: repliesOf(page.messages), keepWaiting: r.thread.keepWaiting, person: r.thread.wakeWhen?.person };
  };
  const views = { here: here(), relay: await viaRelay(), phone: await viaPhone() };
  await sync.stop();
  return { views, refused, backend: b, threadId: id, runnerId: RUNNER, relay, relayEvents, runner: h.runner };
}

// Without a subscriber of its own a ConvexSync opens a real Convex client for its url, and
// x.convex.cloud is a real host: it accepts the websocket, sends back a FatalError ("Couldn't
// parse deployment name x") and the client throws that into whichever test is running, which
// made this file flaky on GitHub's runners. The client is made when the thread index starts
// watching the other runners' threads. Writes go through `post`, so nothing here needs that watch.
const NO_SUBSCRIBER = { subscribe: () => () => undefined, close: () => undefined };

/**
 * Plays each of `plays` as a thread on one Runner with a fake CLI, and
 * writes them all through `post` with that runner's real ConvexSync: the
 * in-memory backend here, or a real one (scripts/parity-seed.ts). Returns
 * the threads' ids in order; the caller stops `sync`.
 */
// `extra`: more of the sync's deps (a test's own subscriber, commands), given the harness.
export async function playInto(post: Post, runner: { key: string; runnerId: string; name: string }, plays: ((p: Play) => void | Promise<void>)[], upload: Upload = async () => 'st', extra?: (h: ReturnType<typeof makeHarness>) => Record<string, unknown>) {
  const accounts = new FakeAccounts(withCodex());
  const h = makeHarness(tmpDir(), {}, { accounts });
  h.runner.ownName = runner.name;
  const sync = new ConvexSync({ config: { enabled: true, url: 'https://x.convex.cloud', name: runner.name, runnerId: runner.runnerId }, key: runner.key, home: h.cfg.home, runner: h.runner, version: '0.1.0+test', release: 'rel1', startedAt: '2026-10-27T00:00:00.000Z', clock: h.clock, log: nullLogger, post, upload, subscriber: NO_SUBSCRIBER, ...extra?.(h) } as never);
  const ids: string[] = [];
  // Proposals in global/RULES.md, as the vault would list them (proposeRule).
  const rules = new Map<string, { line: string; replaces?: string[] }>();
  // Running before the threads play, as on a real runner: a message's
  // pasted pictures go up only as it's sent, never from the log afterwards
  // (share-images.ts pastedImagesInEvent), and only once the backend has
  // said its version.
  sync.start();
  await sync.flushNow();
  for (const play of plays) {
    const { thread } = h.runner.create({ text: 'Start', accountId: 'claude-3' });
    ids.push(thread.id);
    const s = h.adapter.last;
    s.init();
    let n = 0;
    let lastPlan = '';
    await play({
      read: () => { h.runner.markSeen(thread.id, h.runner.get(thread.id).lastSeq); },
      proposeRule: (line, replaces) => {
        const id = `${String(rules.size + 1).padStart(12, '0')}-global__RULES.md.append`;
        rules.set(id, { line, ...(replaces ? { replaces } : {}) });
        h.runner.ruleProposals ??= {
          change: (pid) => {
            const rule = rules.get(pid);
            return rule ? { id: pid, targetPath: 'global/RULES.md', lines: [rule.line], ...(rule.replaces ? { replaces: rule.replaces } : {}), waiting: [rule.line], pending: true } : undefined;
          },
          settle: () => ({ ok: true }),
          read: () => undefined,
        };
        h.runner.noteRuleProposal(thread.id, { id });
      },
      output: (item) => s.out(item),
      say: (text) => s.text(`m${++n}`, text),
      proposePlan: (text) => {
        lastPlan = `p${++n}`;
        s.out({ kind: 'planProposed', itemId: lastPlan, text });
      },
      approvePlan: () => {
        h.runner.approvePlan({ threadId: thread.id, itemId: lastPlan });
        h.adapter.last.init();
      },
      finishWithText: () => s.result('completed', undefined, undefined, { plainTextDone: true }),
      endTurn: (input, answerAll) => {
        const id = `e${++n}`;
        s.out({ kind: 'event', event: { type: 'tool.call', itemId: id, name: END_TURN, kind: 'mcp', title: 'threadbear: end_turn', input } });
        s.out({ kind: 'event', event: { type: 'tool.result', itemId: id, ok: true, text: 'ok', truncated: false, images: [] } });
        const answered = [...(h.runner.mustGet(thread.id).rt.turn?.messages ?? [])];
        s.result('completed', undefined, undefined, answerAll ? { answered } : {});
      },
      fail: (error) => s.result('failed', undefined, error),
      earlyStop: () => {
        h.runner.interrupt(thread.id, { byMike: true });
        s.result('interrupted', 0, undefined, { usage: { inputTokens: 0, outputTokens: 0 }, queuedTurns: 0 });
      },
      stalled: (error) => {
        const unread = (h.runner.mustGet(thread.id).rt.turn?.messages ?? []).slice(1);
        h.adapter.last.sink.exited(new Error(error), unread);
      },
      stopForHandover: () => h.runner.stopThreadForHandover(h.runner.mustGet(thread.id)),
      loseCodexLogin: async () => {
        h.runner.update({ threadId: thread.id, accountId: 'codex-main' });
        const before = accounts.base;
        accounts.base = before.filter((a) => a.id !== 'codex-main');
        h.runner.rescanAccounts();
        h.runner.send(thread.id, 'Continue', [], { origin: 'phone' });
        await tick();
        accounts.base = before;
        h.runner.rescanAccounts();
      },
      agentChangedModel: () => {
        h.runner.update({ threadId: thread.id, model: 'sonnet', byAgent: true, agentThreadId: thread.id });
      },
      loginMoved: () => {
        const st = h.runner.threads.get(thread.id)!;
        h.runner.moveLogin(st, { id: 'claude-1', title: 'alex@example.org', provider: 'claude' } as never, 'alex@example.net hit its 5-hour limit, back at 11:30 am');
      },
      ranOut: () => {
        s.out({ kind: 'event', event: { type: 'usage.banner', itemId: `b${++n}`, text: '⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 77h19m34s.' } });
        const st = h.runner.threads.get(thread.id)!;
        h.runner.moveLogin(st, { id: 'claude-1', title: 'alex@example.org', provider: 'claude' } as never, 'alex@example.net hit its 5-hour limit', {
          what: 'room',
          said: 'alex@example.net hit its 5-hour limit.',
          back: { label: 'alex@example.net', at: Date.parse('2026-12-24T14:36:00Z') },
        });
      },
      ranOutStopped: () => {
        s.out({ kind: 'event', event: { type: 'usage.banner', itemId: `b${++n}`, text: '⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 77h19m34s.' } });
        const st = h.runner.threads.get(thread.id)!;
        h.runner.stoppedAtLimit(st, undefined, undefined, 'alex@example.net hit its 5-hour limit');
      },
      folderDeleted: () => {
        const st = h.runner.threads.get(thread.id)!;
        st.rec.cwd = path.join(tmpDir('tb-folder-deleted-'), 'gone');
        h.runner.leaveMissingFolder(st);
      },
      carryOn: async (index, text) => {
        await h.runner.startFollowUp({ threadId: thread.id, index, text });
      },
      emailPassed: (email) => {
        if (!h.runner.passMail(thread.id, email, {})) throw new Error('emailPassed: the runner would not pass it');
        h.adapter.last.init();
      },
      replyWoke: (person, reply) => {
        const said = `until ${person.replace(' to send', ' sends')}`;
        const until = new Date(h.clock.now() + 2 * 86_400_000).toISOString();
        // As its agent's snooze leaves it (Runner.hibernateWhen), with no model to read the words here.
        const { rec } = h.runner.threads.get(thread.id)!;
        rec.wakeCeiling = { said, ceiling: rec.permissionMode };
        h.runner.update({ threadId: thread.id, snoozedUntil: until, noted: true }, { thenPark: [{ kind: 'wordsAsked', said, by: 'agent' }, { kind: 'wordsAnswered', said, until, topic: person, person, by: 'agent' }] });
        if (!h.runner.wakeForMail(thread.id, `---- ${reply.app ?? 'Email'} ----\nFrom: ${reply.from}\n\n${reply.text ?? ''}`, reply.app, reply)) throw new Error('replyWoke: the runner would not wake it');
        h.adapter.last.init();
      },
      keepWaiting: () => {
        h.runner.keepWaiting(thread.id, h.runner.get(thread.id).keepWaiting!.id);
        // Its CLI says the turn it was in has stopped.
        h.adapter.last.result('interrupted');
      },
      send: (text, images = []) => {
        h.runner.send(thread.id, text, images, {});
        h.adapter.last.init();
      },
      sendFromPhone: (text) => {
        h.runner.send(thread.id, text, [], { origin: 'phone' });
        h.adapter.last.init();
      },
      quietlyArchived: (why) => {
        fs.writeFileSync(path.join(h.cfg.home, 'runner.json'), JSON.stringify({ quietInbox: true }));
        const st = h.runner.threads.get(thread.id)!;
        const seq = h.runner.looseEndsCard(st);
        if (seq === undefined) throw new Error('quietlyArchived: the thread has no done card');
        h.runner.quietArchive(st, seq, [{ by: OPUS, skip: true, why, strong: true }]);
      },
      shouldHaveShown: () => {
        h.runner.update({ threadId: thread.id, archived: false, verdict: 'shouldHaveShown' });
      },
      councilAnswered: (verdict) => {
        const st = h.runner.threads.get(thread.id)!;
        const at = new Date(h.clock.now()).toISOString();
        // The seats' and the chair's threads stand in as this one: the card's
        // buttons are offered only when every thread of the council had at
        // least this thread's access (one that isn't here counts as none).
        const seat = (letter: string, lab: string) => ({ letter, who: lab, lab, threadId: thread.id, state: 'answered' as const, answer: `## Design\nFrom ${lab}.` });
        st.rec.council = { id: 'c1', question: 'Where should the index live?', startedAt: at, endedAt: at, deadline: at, phase: 'answered', seats: [seat('A', 'Codex'), seat('B', 'Grok')], chair: { who: 'Claude', threadId: thread.id, state: 'answered', answer: verdict } };
        h.runner.deliverCouncil(st);
      },
      councilMeasuring: () => {
        const st = h.runner.threads.get(thread.id)!;
        const at = new Date(h.clock.now()).toISOString();
        const seat = (letter: string, lab: string) => ({ letter, who: lab, lab, threadId: thread.id, state: 'answered' as const, answer: `## Design\nFrom ${lab}.` });
        st.rec.council = {
          // Still measuring when the apps look: a deadline a day off, and a
          // measurement thread that isn't here, so the runner waits on it
          // rather than moving on to the attacks (it did, in the 21 Dec
          // parity run, with the deadline already passed and nothing running).
          id: 'c1', question: 'Where should the index live?', startedAt: at, deadline: new Date(h.clock.now() + 86_400_000).toISOString(), phase: 'measure', round: 1,
          seats: [seat('A', 'Codex'), seat('B', 'Grok')],
          evidence: [{ n: 1, round: 2, what: 'Time the phone index', passMark: 'Under 50 ms', by: 'A', runBy: 'B', state: 'measuring', threadId: 'measuring-elsewhere' }],
        };
        h.runner.markDirty(st);
        // The runner has its say, as the parity run's does: it must still be measuring.
        h.runner.reconcileCouncil(st);
      },
      queuedReminder: (text, scheduleId) => {
        h.runner.send(thread.id, text, [], { origin: 'schedule', scheduleId, queue: true });
      },
      fromSchedule: (text, scheduleId) => {
        h.runner.send(thread.id, text, [], { origin: 'schedule', scheduleId });
        h.adapter.last.init();
      },
      reviewed: (ledger) => {
        h.runner.threads.get(thread.id)!.rec.labReview = { ...ledger, delivered: ledger.rounds };
      },
      looseEnds: (checkIn) => {
        const mine = thread.id;
        const others = h.runner.schedulesFor;
        h.runner.schedulesFor = (t) => (t === mine ? [{ id: `s-${mine}`, title: checkIn.title, text: '', whenText: '', paused: false, createdAt: '', updatedAt: '', runs: 0, threadId: t, nextRunAt: checkIn.at, ...(checkIn.waitingFor ? { waitingFor: checkIn.waitingFor } : {}) }] : (others?.(t) ?? []));
      },
      openPr: (end) => {
        const mine = thread.id;
        const gather = h.runner.gatherLooseEnds;
        h.runner.gatherLooseEnds = async function (st) {
          const ends = await gather.call(this, st);
          return st.rec.id === mine ? [end, ...ends] : ends;
        };
      },
    });
  }
  // The loose ends check runs after the turn ends, off the turn's path.
  for (const id of ids) {
    const end = Date.now() + 2000;
    while (h.runner.threads.get(id)?.rec.needs?.needs === 'nothing' && !h.runner.get(id).looseEnds && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
  }
  await sync.flushNow();
  await sync.flushNow();
  // The sidebar's index (thread-index.ts), which another runner lists the
  // threads from, writes on a timer of its own; the fake clock only moves
  // when told.
  for (let i = 0; i < 5; i++) {
    h.clock.advance(1500);
    await new Promise((r) => setTimeout(r, 20));
  }
  return { h, sync, ids };
}

// The Plan first plans drawn as plan cards (plan.proposed), and whether
// each is still waiting, went ahead or was sent back (plan.resolved).
function plansOf(events: Record<string, any>[]): string[] {
  return events
    .filter((e) => e.type === 'plan.proposed')
    .map((p) => {
      const r = events.find((e) => e.type === 'plan.resolved' && e.itemId === p.itemId);
      return `${String(p.text).split('\n')[0]} (${r ? r.decision : 'waiting'})`;
    });
}

// The notes that go up to the backend (a login's, a saved message's, a
// follow-up started in a new thread, and a move to or from Hibernating or
// the archive), as their words.
function loginNotes(events: Record<string, any>[]): string[] {
  return events.filter((e) => e.type === 'system.note' && (e.login === true || e.folder === true || e.savedMessage === true || e.boxLost === true || e.outside === true || typeof e.startedThreadId === 'string' || e.reply !== undefined || isPlaceNote(String(e.text)))).map((e) => String(e.text));
}

function lastFailed(events: Record<string, any>[]): boolean {
  return events.filter((e) => e.type === 'turn.completed').at(-1)?.outcome === 'failed';
}

const repliesOf = (events: object[]) => (events as { reply?: MailReply }[]).flatMap((e) => (e.reply ? [e.reply] : []));

// The done card's follow-ups: the last turn's end.
function lastNext(events: Record<string, any>[]): string[] {
  return (events.filter((e) => e.type === 'turn.completed').at(-1)?.next ?? []) as string[];
}

// Alex's messages and the agent's text, in order; tool rows left out. A
// plan is the agent's words too: the Mac draws it as its plan card, the
// phone as its own (API 72), another Mac as a reply.
function messagesOf(events: Record<string, any>[]): View['messages'] {
  return events
    .filter((e) => e.type === 'user.message' || e.type === 'assistant.text' || e.type === 'plan.proposed')
    .map((e) => ({ role: e.type === 'user.message' ? ('user' as const) : ('assistant' as const), text: String(e.text ?? ''), pictures: Array.isArray(e.images) ? e.images.length : 0, ...(e.origin ? { origin: String(e.origin) } : {}) }));
}
