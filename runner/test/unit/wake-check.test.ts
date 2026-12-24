// A sleeping thread woken for its agent to check whether what it waits for
// has happened, because the librarian thinks another thread shows it has
// (Runner.wakeForTopic, wakeToCheck): quiet while it checks, as a check at
// a wait's latest time is (wake-latest.test.ts).
//
// 20 Nov 2026: the librarian read a thread about something else as showing
// that an email a thread waited on had come. The waiting thread woke,
// marked unread and with a push to Mike's phone, checked, found it hadn't,
// and was asleep again 26 seconds later.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { FakeAccounts, makeHarness, tick, withCodex } from '../helpers/fakes.ts';
import { CARRY_ON_NETWORK } from '../../src/runner.ts';
import type { GenerateParams, ModelResult } from '../../src/models/index.ts';
import type { Account, MailReply } from '../../src/protocol.ts';
import { SessionNotFoundError } from '../../src/adapters/types.ts';
import { emailBlock, type Email } from '../../src/mail-watch.ts';
import { neutraliseCopied } from '../../src/real-copy.ts';
import { checkSummary } from '../helpers/protocol-check.ts';

const DAY = 86_400_000;
const END_TURN = 'mcp__threadbear__end_turn';
const SAID = 'until the supplier sends the test results';
const TOPIC = 'the supplier has sent the test results';

const ok = (v: unknown): ModelResult<string> => ({ ok: true, value: JSON.stringify(v), model: 'opus' });

type H = ReturnType<typeof makeHarness>;

// A thread whose agent has hibernated it until something happens (a topic,
// with a latest time `latest` ms off if given), seen by Alex, and another
// thread for the librarian to have read.
async function setup(latest?: number, mode?: 'ask' | 'full') {
  let fail = false;
  const generate = async (p: GenerateParams): Promise<ModelResult<string>> => {
    if (p.feature !== 'wake-when') return { ok: false, reason: 'off', message: 'off' };
    if (fail) return { ok: false, reason: 'provider', message: 'down' };
    return ok({ why: 'x', topic: TOPIC, until: latest ? new Date(h.clock.now() + latest).toISOString() : null });
  };
  const h = makeHarness(undefined, {}, { models: { generate } });
  const { thread } = h.runner.create({ text: 'Order the parts', accountId: 'claude-3', ...(mode ? { permissionMode: mode } : {}) });
  h.adapter.last.init();
  h.adapter.last.result();
  h.runner.send(thread.id, 'wait for the supplier');
  await tick();
  h.adapter.last.init();
  await endTurn(h, { needs: 'nothing', snooze: SAID });
  const other = h.runner.create({ text: 'Lost parcel', accountId: 'claude-3', ...(mode ? { permissionMode: mode } : {}) }).thread;
  h.runner.markSeen(thread.id, h.runner.get(thread.id).lastSeq);
  assert.equal(h.runner.get(thread.id).needsYou, false);
  assert.ok(asleep(h, thread.id));
  return { h, id: thread.id, other: other.id, failModel: () => (fail = true) };
}

async function endTurn(h: H, input: Record<string, unknown>, said = 'Still waiting.') {
  const s = h.adapter.last;
  s.text(`m${Math.random()}`, said);
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: `e${Math.random()}`, name: END_TURN, kind: 'mcp', title: 'end_turn', input } });
  s.result('completed');
  await tick();
  await tick();
}

const notes = (h: H, id: string) => h.events(id).filter((e) => e.type === 'system.note').map((e) => String(e.text));
const turns = (h: H, id: string) => h.events(id).filter((e) => e.type === 'turn.started').length;
const asleep = (h: H, id: string) => h.runner.list(['snoozed']).some((t) => t.id === id);

test("a false alarm is silent: the librarian's check doesn't mark the thread as needing Alex, and it goes back to sleep unnoticed", async () => {
  const { h, id, other } = await setup();
  const before = turns(h, id);
  assert.equal(h.runner.wakeForTopic(id, other, { topic: TOPIC, happened: true }), true);
  await tick();
  assert.equal(turns(h, id), before + 1, 'a turn to check');
  assert.match(notes(h, id).filter((t) => t.startsWith('Woke up')).at(-1)!, /^Woke up.*: to check whether the supplier has sent the test results, from "Lost parcel"\.$/);
  assert.match(h.adapter.last.sent.at(-1)!.text, /^You hibernated this thread until: until the supplier sends the test results\n\nThreadbear woke it because another thread/);
  // Checking: no dot, no "Woke up" on its row, no notification or phone push.
  const checking = h.runner.get(id);
  assert.equal(checking.needsYou, false, 'not while it checks');
  assert.equal(checking.woke, undefined);
  h.adapter.last.init();
  await endTurn(h, { needs: 'nothing', snooze: SAID }, 'Not yet: that thread was about a parcel.');
  assert.ok(asleep(h, id));
  assert.equal(h.runner.get(id).needsYou, false, 'nor once it is asleep again');
  assert.equal(h.runner.threads.get(id)!.rec.wakeNews, undefined);
});

test('it has happened: a check that carries on and ends in the inbox is unread, however it ends', async () => {
  // Done, with nothing needed.
  const a = await setup();
  a.h.runner.wakeForTopic(a.id, a.other, { topic: TOPIC, happened: true });
  await tick();
  a.h.adapter.last.init();
  await endTurn(a.h, { needs: 'nothing' }, 'The results are in. I have ordered the parts.');
  assert.equal(asleep(a.h, a.id), false);
  const done = a.h.runner.get(a.id);
  assert.equal(done.needsYou, true);
  assert.ok(done.woke, 'its row says it woke');
  // Asking him something.
  const b = await setup();
  b.h.runner.wakeForTopic(b.id, b.other, { topic: TOPIC, happened: true });
  await tick();
  b.h.adapter.last.init();
  await endTurn(b.h, { needs: 'you', asks: [{ question: 'Order the parts?', options: [{ label: 'Order' }, { label: 'Wait' }] }] }, 'The results are in.');
  assert.equal(b.h.runner.get(b.id).needsYou, true);
  // The same for a check at a wait's latest time.
  const c = await setup(DAY);
  c.h.clock.advance(DAY);
  await tick();
  assert.equal(c.h.runner.get(c.id).needsYou, false, 'not while it checks');
  c.h.adapter.last.init();
  await endTurn(c.h, { needs: 'nothing' }, 'The results came this morning. Parts ordered.');
  assert.equal(c.h.runner.get(c.id).needsYou, true);
});

test('a check that never reaches the agent leaves the thread awake, unread and saying why, and the next message tells its agent', async () => {
  const { h, id, other } = await setup();
  const cwd = h.runner.get(id).cwd;
  fs.renameSync(cwd, `${cwd}-away`);
  h.runner.wakeForTopic(id, other, { topic: TOPIC, happened: true });
  await tick();
  await tick();
  assert.equal(h.events(id).filter((e) => e.type === 'turn.completed').at(-1).outcome, 'failed');
  assert.equal(asleep(h, id), false);
  assert.equal(h.runner.get(id).needsYou, true);
  assert.ok(h.runner.get(id).woke, 'its row says it woke');
  assert.ok(notes(h, id).some((t) => /^Woke up.*: to check whether the supplier has sent the test results/.test(t)));
  fs.renameSync(`${cwd}-away`, cwd);
  h.runner.send(id, 'Any reason why this woke up?');
  await tick();
  const sent = h.adapter.last.sent.at(-1)!.text;
  assert.match(sent, /^Note from Threadbear: this thread woke by itself on .+\. You had hibernated it until: until the supplier sends the test results \(the supplier has sent the test results\)\. Another thread looked to show that has happened, which is a guess from reading one thread\. It sent you a message to check for yourself\./);
  assert.match(sent, /do that check now as well\.\n\nAny reason why this woke up\?$/);
});

test('a message queued ahead of the check goes first and is told the check comes next; the thread is unread while the check waits', async () => {
  const { h, id, other } = await setup();
  const st = h.runner.threads.get(id)!;
  st.rec.queue.push({ turnId: 'queued-1', text: 'A reminder left waiting', images: [], origin: 'schedule' });
  h.runner.wakeForTopic(id, other, { topic: TOPIC, happened: true });
  await tick();
  assert.match(h.adapter.last.sent.at(-1)!.text, /^Note from Threadbear: this thread woke by itself on [\s\S]*comes after this one, so leave the check to it\.\n\nA reminder left waiting$/);
  assert.equal(st.rec.forceUnread, true);
  h.adapter.last.init();
  await endTurn(h, { needs: 'nothing' }, 'Noted.');
  await tick();
  assert.match(h.adapter.last.sent.at(-1)!.text, /^You hibernated this thread until: /);
  // Dropped from the queue instead, as a restart drops it: Alex's next message says to check.
  const lost = await setup();
  const st2 = lost.h.runner.threads.get(lost.id)!;
  st2.rec.queue.push({ turnId: 'queued-1', text: 'A reminder left waiting', images: [], origin: 'schedule' });
  lost.h.runner.wakeForTopic(lost.id, lost.other, { topic: TOPIC, happened: true });
  await tick();
  lost.h.adapter.last.init();
  st2.rec.queue = [];
  await endTurn(lost.h, { needs: 'nothing' }, 'Noted.');
  assert.equal(lost.h.runner.get(lost.id).needsYou, true, 'still marked: its check never ran');
  lost.h.runner.send(lost.id, 'Any reason why this woke up?');
  await tick();
  assert.match(lost.h.adapter.last.sent.at(-1)!.text, /do that check now as well\.\n\nAny reason why this woke up\?$/);
});

test('a check whose snooze does not take leaves the thread marked for Alex', async () => {
  const { h, id, other, failModel } = await setup();
  h.runner.wakeForTopic(id, other, { topic: TOPIC, happened: true });
  await tick();
  h.adapter.last.init();
  failModel();
  await endTurn(h, { needs: 'nothing', snooze: SAID });
  assert.equal(asleep(h, id), false);
  assert.match(notes(h, id).at(-1)!, /^Not hibernated, as the agent was asked to: /);
  assert.equal(h.runner.get(id).needsYou, true);
});

test('given more access while it slept: the check is still held for Alex, with no turn', async () => {
  const { h, id, other } = await setup(undefined, 'ask');
  h.runner.update({ threadId: id, permissionMode: 'full' });
  const before = turns(h, id);
  h.runner.wakeForTopic(id, other, { topic: TOPIC, happened: true });
  await tick();
  assert.equal(turns(h, id), before, 'no turn');
  assert.equal(asleep(h, id), false);
  assert.equal(h.runner.get(id).needsYou, true);
  assert.match(notes(h, id).at(-1)!, /wasn't passed to this thread's agent/);
});

test("Alex's own topic still wakes the thread for him: unread, with no turn", async () => {
  const generate = async (p: GenerateParams): Promise<ModelResult<string>> => (p.feature === 'wake-when' ? ok({ why: 'x', topic: 'woodworking', until: null }) : { ok: false, reason: 'off', message: 'off' });
  const h = makeHarness(undefined, {}, { models: { generate } });
  const { thread } = h.runner.create({ text: 'Plan the drawers', accountId: 'claude-3' });
  h.adapter.last.init();
  h.adapter.last.result();
  await h.runner.hibernateWhen({ threadId: thread.id, said: 'next time I talk about woodworking' });
  h.runner.markSeen(thread.id, h.runner.get(thread.id).lastSeq);
  const other = h.runner.create({ text: 'Router table jig', accountId: 'claude-3' }).thread;
  const before = turns(h, thread.id);
  assert.equal(h.runner.wakeForTopic(thread.id, other.id), true);
  await tick();
  assert.equal(turns(h, thread.id), before);
  const t = h.runner.get(thread.id);
  assert.equal(t.needsYou, true);
  assert.ok(t.woke);
});

// From Codex's review of the fix (23 Nov 2026).
test('Stop as the check finishes, with nothing needed and no snooze: still marked, as nothing else says it is awake', async () => {
  const { h, id, other } = await setup();
  h.runner.wakeForTopic(id, other, { topic: TOPIC, happened: true });
  await tick();
  const s = h.adapter.last;
  s.init();
  s.text('m-stop', 'The results are in.');
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e-stop', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'nothing' } } });
  h.runner.interrupt(id);
  s.result('completed');
  await tick();
  assert.equal(asleep(h, id), false);
  assert.equal(h.runner.get(id).needsYou, true);
});

// (A turn that loses the network reads as unread by itself while it waits,
// as any thread's does: that is not the check's doing, and not changed here.)
test('a check cut off by a lost network gets no mark of its own while the runner is to carry it on, nor if the carry-on goes back to sleep', async () => {
  const { h, id, other } = await setup();
  h.runner.wakeForTopic(id, other, { topic: TOPIC, happened: true });
  await tick();
  h.adapter.last.init();
  h.adapter.last.result('failed', undefined, 'network', { errorKind: 'network' });
  await tick();
  assert.notEqual(h.runner.threads.get(id)!.rec.forceUnread, true);
  h.runner.send(id, CARRY_ON_NETWORK, [], { origin: 'runner', queue: true });
  await tick();
  assert.match(h.adapter.last.sent.at(-1)!.text, /do that check now as well\./);
  h.adapter.last.init();
  await endTurn(h, { needs: 'nothing', snooze: SAID }, 'Not yet.');
  assert.ok(asleep(h, id));
  assert.notEqual(h.runner.threads.get(id)!.rec.forceUnread, true);
  assert.equal(h.runner.threads.get(id)!.rec.wakeNews, undefined);
});

test('a helper thread whose check finishes with nothing left archives itself without being marked for Alex', async () => {
  const generate = async (p: GenerateParams): Promise<ModelResult<string>> => (p.feature === 'wake-when' ? ok({ why: 'x', topic: TOPIC, until: null }) : { ok: false, reason: 'off', message: 'off' });
  const h = makeHarness(undefined, {}, { models: { generate } });
  const parent = h.runner.create({ text: 'Plan the order', accountId: 'claude-3' }).thread.id;
  const child = h.runner.create({ text: 'Wait for the supplier', accountId: 'claude-3', startedBy: { kind: 'thread', label: 'Agent', threadId: parent } }).thread.id;
  const session = () => h.adapter.sessions.filter((x) => x.opts.threadId === child).at(-1)!;
  session().init();
  session().out({ kind: 'event', event: { type: 'tool.call', itemId: 'e1', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'nothing', snooze: SAID } } });
  session().text('m1', 'Waiting.');
  session().result('completed');
  await tick();
  await tick();
  assert.ok(asleep(h, child));
  const marks: boolean[] = [];
  h.runner.onNotification((n) => {
    if (n.method === 'thread.updated' && n.params.thread.id === child) marks.push(n.params.thread.needsYou);
  });
  h.runner.wakeForTopic(child, parent, { topic: TOPIC, happened: true });
  await tick();
  session().init();
  session().out({ kind: 'event', event: { type: 'tool.call', itemId: 'e2', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'nothing' } } });
  session().text('m2', 'The results are in; told the thread that started me.');
  session().result('completed');
  const end = Date.now() + 10_000;
  while (!h.runner.get(child).archivedAt && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
  assert.ok(h.runner.get(child).archivedAt, 'archived itself');
  h.runner.flush();
  assert.deepEqual(marks.filter(Boolean), [], 'never shown as needing Alex');
});

// From Gemini's review of the fix (23 Nov 2026).
test('a mark left from before it slept does not make the next false alarm loud', async () => {
  const { h, id, other } = await setup();
  // An earlier wake Alex never opened left it unread as it went back to sleep.
  h.runner.threads.get(id)!.rec.forceUnread = true;
  h.runner.wakeForTopic(id, other, { topic: TOPIC, happened: true });
  await tick();
  const checking = h.runner.get(id);
  assert.equal(checking.needsYou, false);
  assert.equal(checking.woke, undefined);
  h.adapter.last.init();
  await endTurn(h, { needs: 'nothing', snooze: SAID }, 'Not yet.');
  assert.ok(asleep(h, id));
  assert.equal(h.runner.get(id).needsYou, false);
});

test("a lost check that Alex's own message has done is not marked again once he has read it", async () => {
  const { h, id, other } = await setup();
  h.runner.wakeForTopic(id, other, { topic: TOPIC, happened: true });
  await tick();
  h.adapter.last.init();
  h.adapter.last.result('failed', undefined, 'API Error: overloaded');
  await tick();
  assert.equal(h.runner.get(id).needsYou, true);
  // He opens it and asks.
  h.runner.markSeen(id, h.runner.get(id).lastSeq);
  h.runner.send(id, 'Any reason why this woke up?');
  await tick();
  assert.match(h.adapter.last.sent.at(-1)!.text, /do that check now as well\./);
  h.adapter.last.init();
  await endTurn(h, { needs: 'nothing' }, 'Another thread looked to show the results had come. I checked: they have not.');
  assert.equal(h.runner.threads.get(id)!.rec.forceUnread, false, 'not marked again by the turn he asked for');
  assert.equal(h.runner.threads.get(id)!.rec.wakeNews, undefined);
});

// ---- Someone's reply wakes it, and "Not it, keep waiting" puts it back
// (runner/mail.ts, wakeForMail and keepWaiting; docs/protocol/hibernation.md,
// "The reply that woke it").

const FILES = 'until Priya sends the test files';
const WAIT = { said: FILES, topic: 'Priya has sent the test files', person: 'Priya to send the test files', agent: true };
const REPLY: Omit<MailReply, 'id'> = { from: 'Priya', app: 'Slack', text: 'Lunch on Thursday?', at: '2026-11-20T01:00:00.000Z', url: 'https://example.slack.com/archives/C1/p1' };
const MAIL = '---- Email ----\nFrom: Priya (Slack)\n\nLunch on Thursday?';

// A thread whose agent (or Alex, `mine`) has hibernated it until Priya sends
// the test files, two days at the latest.
async function waiting(o: { mine?: true; codex?: true; mode?: 'ask' | 'full'; latest?: number; accounts?: Account[] } = {}) {
  let asked = 0;
  const generate = async (p: GenerateParams): Promise<ModelResult<string>> => {
    if (p.feature !== 'wake-when') return { ok: false, reason: 'off', message: 'off' };
    asked++;
    return ok({ why: 'x', topic: WAIT.topic, person: WAIT.person, until: new Date(h.clock.now() + (o.latest ?? 2 * DAY)).toISOString() });
  };
  const h = makeHarness(undefined, {}, { models: { generate }, ...(o.codex || o.accounts ? { accounts: new FakeAccounts(o.accounts ?? withCodex()) } : {}) });
  const adapter = o.codex ? h.codex : h.adapter;
  const id = h.runner.create({ text: 'Test the import', accountId: o.codex ? 'codex-main' : 'claude-3', permissionMode: o.mode ?? 'auto' }).thread.id;
  adapter.last.init();
  adapter.last.result();
  await tick();
  await h.runner.hibernateWhen({ threadId: id, said: FILES, ...(o.mine ? {} : { by: 'agent' as const }) });
  h.runner.markSeen(id, h.runner.get(id).lastSeq);
  assert.ok(asleep(h, id));
  const slept = h.runner.get(id);
  return { h, id, adapter, slept, asked: () => asked };
}

// Whose message woke it, while its wait can be put back, without the wake's id.
const wokenBy = (h: H, id: string) => {
  const k = h.runner.get(id).keepWaiting;
  return k && { from: k.from, ...(k.app ? { app: k.app } : {}) };
};
// "Not it, keep waiting", on the message that woke it.
const notIt = (h: H, id: string) => h.runner.keepWaiting(id, h.runner.get(id).keepWaiting!.id);
const MOVED_ON = /That message isn't the one that woke this thread any more\./;

const lastMessage = (h: H, id: string) => h.events(id).filter((e) => e.type === 'user.message').at(-1);

test('a reply that wakes a thread goes on the message for the apps to draw, and its agent is told the same as before', async () => {
  const { h, id } = await waiting();
  assert.equal(h.runner.wakeForMail(id, MAIL, 'Slack', REPLY), true);
  await tick();
  const m = lastMessage(h, id);
  assert.equal(m.origin, 'runner');
  assert.equal(m.wakeReason, 'A Slack message it was waiting for came in');
  assert.deepEqual(m.reply, { id: m.turnId, ...REPLY });
  assert.match(h.adapter.last.sent.at(-1)!.text, /^You hibernated this thread until: until Priya sends the test files\n\n[\s\S]*Lunch on Thursday\?$/);
  assert.deepEqual(h.runner.get(id).keepWaiting, { id: m.turnId, from: 'Priya', app: 'Slack' });
  // An email names no app, and no message but the watcher's says it's a reply.
  const email = await waiting();
  email.h.runner.wakeForMail(email.id, MAIL, undefined, { from: 'Priya' });
  await tick();
  assert.deepEqual(wokenBy(email.h, email.id), { from: 'Priya' });
  email.h.runner.send(email.id, 'Go on', [], { reply: { id: 'x', ...REPLY } });
  await tick();
  assert.equal(lastMessage(email.h, email.id).reply, undefined);
});

test('Not it, keep waiting: the turn stops and the same wait is back, with no model call, during the turn and after it', async () => {
  for (const when of ['during', 'after', 'after a restart'] as const) {
    const first = await waiting();
    const { id, slept, asked } = first;
    let { h } = first;
    h.runner.wakeForMail(id, MAIL, 'Slack', REPLY);
    await tick();
    h.adapter.last.init();
    if (when !== 'during') {
      await endTurn(h, { needs: 'nothing' }, 'Priya asked about lunch.');
      assert.deepEqual(wokenBy(h, id), { from: 'Priya', app: 'Slack' }, `${when}: still there once the turn is over`);
    }
    if (when === 'after a restart') {
      h.runner.flush();
      const now = h.clock.now();
      h = h.restart();
      h.clock.advance(now - h.clock.now());
    }
    const before = turns(h, id);
    const { thread } = notIt(h, id);
    assert.deepEqual(thread.wakeWhen, WAIT, when);
    assert.equal(thread.snoozedUntil, slept.snoozedUntil, when);
    assert.equal(thread.keepWaiting, undefined, when);
    if (when === 'during') {
      assert.equal(h.adapter.last.interrupts, 1, 'the turn is stopped');
      h.adapter.last.result('interrupted');
      await tick();
    }
    assert.ok(asleep(h, id), when);
    assert.equal(h.runner.get(id).needsYou, false, `${when}: nothing left for Alex`);
    assert.equal(notes(h, id).at(-1), 'Back to waiting for Priya to send the test files.');
    assert.equal(turns(h, id), before, `${when}: no new turn`);
    assert.equal(asked(), 1, `${when}: only the first wait was read`);
    // It's the real wait again: the right message still wakes it.
    assert.equal(h.runner.wakeForMail(id, MAIL, 'Slack', { ...REPLY, text: 'Files attached.' }), true);
    await tick();
    assert.equal(turns(h, id), before + 1);
    assert.deepEqual(wokenBy(h, id), { from: 'Priya', app: 'Slack' });
  }
});

test("Not it, keep waiting: Alex's own wait comes back as his, and one whose latest time has passed gets a week and says so", async () => {
  const his = await waiting({ mine: true });
  his.h.runner.wakeForMail(his.id, MAIL, 'Slack', REPLY);
  await tick();
  assert.deepEqual(notIt(his.h, his.id).thread.wakeWhen, { said: FILES, person: WAIT.person });
  assert.equal(his.h.runner.threads.get(his.id)!.rec.wakeCeiling, undefined);
  const late = await waiting();
  late.h.runner.wakeForMail(late.id, MAIL, 'Slack', REPLY);
  await tick();
  late.h.adapter.last.init();
  await endTurn(late.h, { needs: 'nothing' });
  late.h.clock.advance(3 * DAY);
  const { thread } = notIt(late.h, late.id);
  assert.equal(thread.snoozedUntil, new Date(late.h.clock.now() + 7 * DAY).toISOString());
  assert.match(notes(late.h, late.id).at(-1)!, /^Back to waiting for Priya to send the test files\. Its latest time had passed, so it now wakes by .+ at the latest\.$/);
});

test("Not it, keep waiting: the agent's words come back held to the access it had as it wrote them", async () => {
  const { h, id } = await waiting({ mode: 'ask' });
  assert.equal(h.runner.threads.get(id)!.rec.wakeCeiling?.ceiling, 'ask');
  h.runner.wakeForMail(id, MAIL, 'Slack', REPLY);
  await tick();
  h.adapter.last.init();
  await endTurn(h, { needs: 'nothing' });
  // Something else has used the ceiling's place since, and it was raised.
  h.runner.threads.get(id)!.rec.wakeCeiling = { said: 'other words', ceiling: 'full' };
  h.runner.update({ threadId: id, permissionMode: 'full' });
  notIt(h, id);
  assert.deepEqual(h.runner.threads.get(id)!.rec.wakeCeiling, { said: FILES, ceiling: 'ask' });
});

test('Not it, keep waiting ends when Alex writes, anything else reaches the agent, or it is put away again', async () => {
  const gone: [string, (h: H, id: string) => unknown][] = [
    ['Alex writes', (h, id) => h.runner.send(id, 'What did she say?')],
    ['a schedule runs', (h, id) => h.runner.send(id, '[Scheduled: "Check", once]\n\nCheck.', [], { origin: 'schedule', queue: true })],
    ['another thread writes', (h, id) => h.runner.send(id, '[Sent by the agent in the thread "Files" (a5be0d95)]\n\nDone.')],
    ['its CLI opens a turn', (h) => h.adapter.last.out({ kind: 'cliTurn' })],
    ['its agent hibernates it', (h, id) => h.runner.hibernateWhen({ threadId: id, said: 'until Tom replies', by: 'agent' })],
    ['Alex hibernates it', (h, id) => h.runner.update({ threadId: id, snoozedUntil: new Date(h.clock.now() + DAY).toISOString() })],
    ['it is archived', (h, id) => h.runner.update({ threadId: id, archived: true })],
  ];
  for (const [why, act] of gone) {
    const { h, id } = await waiting();
    h.runner.wakeForMail(id, MAIL, 'Slack', REPLY);
    await tick();
    h.adapter.last.init();
    await endTurn(h, { needs: 'nothing' });
    const wake = h.runner.get(id).keepWaiting!.id;
    await act(h, id);
    await tick();
    assert.equal(h.runner.get(id).keepWaiting, undefined, why);
    assert.equal(h.runner.threads.get(id)!.rec.keepWait, undefined, why);
    assert.throws(() => h.runner.keepWaiting(id, wake), MOVED_ON, why);
  }
  // Into the turn the reply started, another thread's words end it too.
  const { h, id } = await waiting();
  h.runner.wakeForMail(id, MAIL, 'Slack', REPLY);
  await tick();
  h.adapter.last.init();
  h.runner.send(id, '[Sent by the agent in the thread "Files" (a5be0d95)]\n\nDone.');
  await tick();
  assert.equal(h.runner.get(id).keepWaiting, undefined);
});

test('Not it, keep waiting lasts through the runner carrying the same turn on', async () => {
  const { h, id } = await waiting();
  h.runner.wakeForMail(id, MAIL, 'Slack', REPLY);
  await tick();
  h.adapter.last.init();
  h.adapter.last.result('failed', undefined, 'network', { errorKind: 'network' });
  await tick();
  h.runner.send(id, CARRY_ON_NETWORK, [], { origin: 'runner', queue: true });
  await tick();
  assert.deepEqual(wokenBy(h, id), { from: 'Priya', app: 'Slack' });
  notIt(h, id);
  h.adapter.last.result('interrupted');
  await tick();
  assert.ok(asleep(h, id));
});

test('Not it, keep waiting wins over what the stopped turn had asked for', async () => {
  const { h, id } = await waiting();
  h.runner.wakeForMail(id, MAIL, 'Slack', REPLY);
  await tick();
  const s = h.adapter.last;
  s.init();
  s.text('m-done', 'All done, archiving.');
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e-done', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'nothing', archive: true } } });
  notIt(h, id);
  // It finished as it was being stopped.
  s.result('completed');
  await tick();
  await tick();
  assert.equal(h.runner.get(id).archivedAt, undefined);
  assert.deepEqual(h.runner.get(id).wakeWhen, WAIT);
});

test('Not it, keep waiting: however the stopped turn ends, it counts as having said nothing', async () => {
  const card = (input: Record<string, unknown>) => (h: H) => {
    const s = h.adapter.last;
    s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e1', name: END_TURN, kind: 'mcp', title: 'end_turn', input } });
    s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: true, text: 'Turn ended.', truncated: false, images: [] } });
  };
  const nothing = card({ needs: 'nothing', byline: 'landed, all done' });
  const asks = card({ needs: 'you', byline: 'needs a decision', asks: [{ question: 'Send Priya the old files?', options: [{ label: 'Yes', does: 'Sends them' }] }] });
  const ends: [string, (h: H) => unknown, (h: H, id: string) => unknown][] = [
    ['it had finished, with nothing more to do', nothing, (h) => h.adapter.last.result('completed')],
    ['it had finished, asking for something', asks, (h) => h.adapter.last.result('completed')],
    ['the CLI says it was interrupted', asks, (h) => h.adapter.last.result('interrupted')],
    ['the CLI says it failed', nothing, (h) => h.adapter.last.result('failed', undefined, 'API Error: overloaded')],
    ['at its login\'s limit', nothing, (h) => h.adapter.last.result('failed', undefined, "You've hit your session limit", { errorKind: 'usageLimit' })],
    ['the CLI never says', nothing, (h) => h.clock.advance(11_000)],
    ['the CLI goes', nothing, (h) => h.adapter.last.kill()],
    ['the runner makes way for a new one', nothing, (h, id) => h.runner.stopThreadForHandover(h.runner.mustGet(id))],
  ];
  for (const [why, before, end] of ends) {
    const { h, id, slept } = await waiting();
    const st = h.runner.threads.get(id)!;
    const starter = h.runner.create({ text: 'Release it', accountId: 'claude-3' }).thread.id;
    st.rec.startedBy = { kind: 'thread', label: 'Agent', threadId: starter, why: 'to test the import' };
    h.runner.wakeForMail(id, MAIL, 'Slack', REPLY);
    await tick();
    h.adapter.last.init();
    h.adapter.last.text('m1', 'Priya replied, so I started.');
    before(h);
    notIt(h, id);
    assert.ok(!notes(h, id).at(-1)?.startsWith('Back to'), `${why}: not said while the turn is still going`);
    // What it was still writing lands before the line that says it's back.
    h.adapter.last.text('m2', 'Half a thought');
    await end(h, id);
    await tick();
    await tick();
    const t = h.runner.get(id);
    assert.deepEqual([t.wakeWhen, t.snoozedUntil, t.archivedAt], [WAIT, slept.snoozedUntil, undefined], why);
    assert.deepEqual([t.needs, t.asks, t.needsYou, t.status, st.rec.finished, st.rec.needs, st.rt.turn], [undefined, undefined, false, 'idle', undefined, undefined, undefined], why);
    assert.equal(t.startedBy?.why, 'to test the import', why);
    const events = h.events(id);
    const done = events.filter((e) => e.type === 'turn.completed').at(-1);
    assert.deepEqual([done.outcome, done.needs, done.asks, done.error, done.errorKind], ['interrupted', undefined, undefined, undefined, undefined], why);
    assert.ok(!events.some((e) => e.type === 'error'), why);
    assert.deepEqual([events.at(-1).type, events.at(-1).text], ['system.note', 'Back to waiting for Priya to send the test files.'], why);
    assert.ok(events.at(-1).seq > events.findLast((e) => e.type === 'assistant.text').seq, why);
    assert.equal(turns(h, starter), 1, `${why}: its starter isn't told a thing`);
    // What a job or a timer brings later doesn't end the wait either.
    h.clock.advance(5 * 60_000);
    await tick();
    assert.ok(asleep(h, id), why);
  }
});

test("Not it, keep waiting isn't the user's Stop: a review the thread waits on isn't paused by it", async () => {
  const { h, id } = await waiting();
  h.runner.wakeForMail(id, MAIL, 'Slack', REPLY);
  await tick();
  h.adapter.last.init();
  const st = h.runner.threads.get(id)!;
  notIt(h, id);
  h.runner.hasPendingReview = () => true;
  h.adapter.last.result('interrupted');
  await tick();
  assert.equal(st.rt.reviewPausedByStop, undefined);
});

test('Not it, keep waiting: an agent that had read the message is told to leave it alone, with whatever it gets next', async () => {
  const told = '[Threadbear] Before this, a Slack message from "Priya" woke this thread, and the user said it wasn\'t what it was waiting for. Don\'t act on that message, and check anything you had half done because of it.';
  const ways: [string, boolean, (h: H, id: string) => Promise<H | void>][] = [
    ['its turn is going', true, async (h, id) => {
      h.adapter.last.text('m1', 'Looking.');
      notIt(h, id);
      h.adapter.last.result('interrupted');
    }],
    ['its turn is over', true, async (h, id) => {
      await endTurn(h, { needs: 'nothing' });
      notIt(h, id);
    }],
    ['the runner restarted since', true, async (h, id) => {
      await endTurn(h, { needs: 'nothing' });
      h.runner.flush();
      const again = h.restart();
      notIt(again, id);
      return again;
    }],
    ['the runner crashed as it worked on it', true, async (h, id) => {
      h.adapter.last.text('m1', 'Looking.');
      h.runner.flush();
      const again = h.restart();
      notIt(again, id);
      return again;
    }],
    ['the CLI never read it', false, async (h, id) => {
      const wake = h.runner.get(id).keepWaiting!.id;
      notIt(h, id);
      h.adapter.last.result('interrupted', undefined, undefined, { unreceived: [wake], queuedTurns: 0 });
    }],
  ];
  for (const [why, read, back] of ways) {
    const first = await waiting();
    const { id } = first;
    let { h } = first;
    h.runner.wakeForMail(id, MAIL, 'Slack', REPLY);
    await tick();
    h.adapter.last.init();
    h = (await back(h, id)) ?? h;
    await tick();
    assert.ok(asleep(h, id), why);
    assert.ok(!notes(h, id).some((n) => /dropped by the CLI/.test(n)), why);
    // Another folder doesn't make it untrue.
    h.runner.update({ threadId: id, cwd: fs.mkdtempSync(`${h.home}/other-`) });
    await tick();
    h.runner.send(id, 'Any news?');
    await tick();
    const text = h.adapter.last.sent.at(-1)!.text;
    assert.equal(text.includes(told), read, `${why}: ${text}`);
    assert.ok(text.endsWith('Any news?'), why);
    h.adapter.last.init();
    h.adapter.last.result();
    await tick();
    h.runner.send(id, 'And now?');
    await tick();
    assert.ok(!h.adapter.last.sent.at(-1)!.text.includes(told), `${why}: once`);
  }
});

test('Not it, keep waiting while a cold thread compacts first: the message never went, so its agent is told nothing', async () => {
  const { h, id } = await waiting();
  h.runner.threads.get(id)!.rec.contextTokens = 450_000;
  h.clock.advance(5 * 60 * 60_000);
  h.runner.wakeForMail(id, MAIL, 'Slack', REPLY);
  await tick(8);
  const s = h.adapter.last;
  assert.match(s.sent.at(-1)!.text, /^\/compact /);
  s.init();
  notIt(h, id);
  s.result('interrupted', undefined, undefined, { usage: { inputTokens: 4000, outputTokens: 200 } });
  await tick(8);
  assert.ok(asleep(h, id));
  assert.equal(notes(h, id).at(-1), 'Back to waiting for Priya to send the test files.');
  assert.equal(h.runner.threads.get(id)!.rec.agentNotice, undefined);
});

test("Not it, keep waiting: what the agent is told of it doesn't hold up a slash command", async () => {
  const { h, id } = await waiting();
  h.runner.wakeForMail(id, MAIL, 'Slack', REPLY);
  await tick();
  h.adapter.last.init();
  await endTurn(h, { needs: 'nothing' });
  notIt(h, id);
  await tick();
  h.runner.send(id, '/compact');
  await tick();
  assert.equal(h.adapter.last.sent.at(-1)!.text, '/compact');
  assert.ok(!notes(h, id).some((n) => /worktree has gone/.test(n)));
  assert.match(h.runner.threads.get(id)!.rec.agentNotice!, /wasn't what it was waiting for/, 'it waits for a message');
});

test('Not it, keep waiting: a message the user sends as the turn stops is answered, and says nothing of waiting', async () => {
  const { h, id } = await waiting();
  h.runner.wakeForMail(id, MAIL, 'Slack', REPLY);
  await tick();
  const s = h.adapter.last;
  s.init();
  s.text('m1', 'Looking.');
  notIt(h, id);
  h.runner.send(id, 'Actually, do reply to her');
  s.result('interrupted');
  await tick();
  await tick();
  assert.ok(!asleep(h, id));
  assert.match(h.adapter.last.sent.at(-1)!.text, /^\[Threadbear\] Before this, [\s\S]*Actually, do reply to her$/);
  assert.ok(!notes(h, id).some((n) => n.startsWith('Back to')));
});

test('a message already queued in the thread goes first when a reply wakes it, and the way back is never on show then', async () => {
  for (const codex of [undefined, true] as const) {
    const { h, id, adapter } = await waiting(codex ? { codex } : {});
    const st = h.runner.threads.get(id)!;
    st.rec.queue.push({ turnId: 'queued-1', text: 'Also check the logs', images: [], ceiling: 'full' });
    const shown: unknown[] = [];
    h.runner.onNotification((n) => {
      if (n.method === 'thread.updated' && n.params.thread.id === id && h.runner.threads.get(id)!.rt.turn) shown.push(n.params.thread.keepWaiting);
    });
    h.runner.wakeForMail(id, MAIL, 'Slack', REPLY);
    await tick();
    assert.equal(st.rt.turn?.turnId, 'queued-1');
    assert.equal(h.runner.get(id).keepWaiting, undefined);
    adapter.last.init();
    adapter.last.result();
    await tick();
    assert.ok(shown.length > 0 && shown.every((k) => k === undefined), JSON.stringify(shown));
  }
});

test('a reply held back because the thread was raised while it slept is on its note, where the way back is', async () => {
  const { h, id } = await waiting({ mode: 'ask' });
  h.runner.update({ threadId: id, permissionMode: 'full' });
  const before = turns(h, id);
  h.runner.wakeForMail(id, MAIL, 'Slack', REPLY);
  await tick();
  assert.equal(turns(h, id), before, 'not passed to its agent');
  const note = h.events(id).filter((e) => e.type === 'system.note').at(-1);
  assert.match(note.text, /wasn't passed to this thread's agent/);
  assert.deepEqual(note.reply, { id: h.runner.get(id).keepWaiting!.id, ...REPLY });
  notIt(h, id);
  assert.ok(asleep(h, id));
  assert.equal(h.runner.threads.get(id)!.rec.agentNotice, undefined, 'its agent never heard of it');
});

test('a reply queued for a thread that moves to Codex before it starts is on its note, and goes with the way back', async () => {
  const { h, id } = await waiting();
  const st = h.runner.threads.get(id)!;
  st.rt.holds = new Set(['handover']) as never;
  h.runner.wakeForMail(id, MAIL, 'Slack', REPLY);
  st.rec.provider = 'codex';
  st.rt.holds = undefined;
  h.runner.kickQueue(st);
  await tick();
  const note = h.events(id).filter((e) => e.type === 'system.note').at(-1);
  assert.match(note.text, /Codex runs tools like email without asking/);
  assert.deepEqual(note.reply, { id: h.runner.get(id).keepWaiting!.id, ...REPLY });
  assert.equal(st.rec.heldMail?.length, 1);
  notIt(h, id);
  assert.deepEqual([asleep(h, id), st.rec.heldMail], [true, undefined]);
});

test("a late press for an earlier message doesn't turn a later one away", async () => {
  const { h, id } = await waiting();
  const wakes: string[] = [];
  for (const text of ['Lunch on Thursday?', 'Files attached.']) {
    h.runner.wakeForMail(id, MAIL, 'Slack', { ...REPLY, text });
    await tick();
    h.adapter.last.init();
    wakes.push(h.runner.get(id).keepWaiting!.id);
    if (wakes.length === 1) {
      notIt(h, id);
      h.adapter.last.result('interrupted');
      await tick();
    }
  }
  assert.throws(() => h.runner.keepWaiting(id, wakes[0]!), MOVED_ON);
  assert.equal(h.runner.get(id).keepWaiting?.id, wakes[1]);
  assert.equal(h.adapter.last.interrupts, 0, 'nor stops its turn');
});

test('Not it, keep waiting before the turn has started drops the message rather than leaving it queued', async () => {
  const { h, id } = await waiting();
  const st = h.runner.threads.get(id)!;
  // Nothing starts while a move is under way, so its message only queues.
  st.rt.holds = new Set(['handover']) as never;
  h.runner.wakeForMail(id, MAIL, 'Slack', REPLY);
  assert.deepEqual(st.rec.queue.map((q) => q.origin), ['runner']);
  const before = turns(h, id);
  notIt(h, id);
  assert.deepEqual(st.rec.queue, []);
  st.rt.holds = undefined;
  assert.ok(asleep(h, id));
  h.runner.update({ threadId: id, snoozedUntil: null });
  await tick();
  assert.equal(turns(h, id), before, 'nothing left to run when it next wakes');
});

test('a Codex thread has the reply on its note, and Not it, keep waiting drops the copy kept for its next message', async () => {
  const { h, id, slept } = await waiting({ codex: true });
  const st = h.runner.threads.get(id)!;
  h.runner.holdMail(id, 'An earlier email about the work', 'Kept an email.');
  h.runner.wakeForMail(id, MAIL, 'Slack', REPLY);
  await tick();
  const note = h.events(id).filter((e) => e.type === 'system.note').at(-1);
  assert.match(note.text, /^A Slack message came in that looks like what this thread was waiting for\./);
  assert.deepEqual(note.reply, { ...REPLY, id: h.runner.get(id).keepWaiting!.id });
  assert.equal(turns(h, id), 1, 'no turn');
  assert.deepEqual(wokenBy(h, id), { from: 'Priya', app: 'Slack' });
  assert.equal(st.rec.heldMail?.length, 2);
  const { thread } = notIt(h, id);
  assert.deepEqual(thread.wakeWhen, WAIT);
  assert.equal(thread.snoozedUntil, slept.snoozedUntil);
  assert.equal(thread.needsYou, false);
  assert.deepEqual(st.rec.heldMail?.map((m) => m.text), ['An earlier email about the work']);
});

test('a plain timed snooze has no wait to go back to, though its message still shows the reply', async () => {
  const h = makeHarness();
  const { id } = h.runner.create({ text: 'Test the import', accountId: 'claude-3' }).thread;
  h.adapter.last.init();
  h.adapter.last.result();
  await tick();
  assert.throws(() => h.runner.keepWaiting(id, 'none'), MOVED_ON);
  h.runner.update({ threadId: id, snoozedUntil: new Date(h.clock.now() + DAY).toISOString() });
  h.runner.wakeForMail(id, MAIL, 'Slack', REPLY);
  await tick();
  const { reply } = lastMessage(h, id);
  assert.deepEqual(reply, { ...REPLY, id: reply.id });
  assert.equal(h.runner.get(id).keepWaiting, undefined);
  assert.throws(() => h.runner.keepWaiting(id, reply.id), MOVED_ON);
});

test('a sleeping thread says whether an email or message can wake it, and says so afresh when the watcher starts or stops', async () => {
  const { h, id } = await waiting();
  assert.equal(h.runner.get(id).wakeWhen?.watched, undefined);
  const seen: unknown[] = [];
  h.runner.onNotification((n) => {
    if (n.method === 'thread.updated' && n.params.thread.id === id) seen.push(n.params.thread.wakeWhen?.watched);
  });
  h.runner.noteMailWatching(true);
  h.runner.noteMailWatching(true);
  assert.deepEqual(h.runner.get(id).wakeWhen, { ...WAIT, watched: true });
  assert.deepEqual(checkSummary(h.runner.get(id)), []);
  assert.deepEqual(seen, [true], 'told once');
  h.runner.models!.isPrivateFolder = () => true;
  assert.equal(h.runner.get(id).wakeWhen?.watched, undefined, 'never one in a private folder');
  h.runner.models!.isPrivateFolder = () => false;
  h.runner.noteMailWatching(false);
  assert.equal(h.runner.get(id).wakeWhen?.watched, undefined);
  assert.deepEqual(seen, [true, undefined]);
});

// Another message for the same wait, matched while the first has the thread
// awake: kept beside it, and nowhere else (runner/mail.ts, KeptWait.more).
const SECOND: Email = { id: 's:2', source: 'Slack', from: 'Priya', text: 'Here are the test files.' };
const alsoMatched = (h: H, id: string, email = SECOND) => {
  assert.equal(h.runner.holdMail(id, emailBlock(email), 'Kept a message for this thread.', { waits: FILES, email }), true);
  assert.equal(h.runner.threads.get(id)!.rec.heldMail, undefined, 'in one place');
};
// The watcher, as what it's rung to look at: each wait, and the emails to sort
// against it. mail-watch.test.ts has the real one.
const toSort = (h: H) => h.runner.mailToSortAgain().map(({ thread, emails }) => [h.runner.get(thread.id).wakeWhen?.said, ...emails.map((e) => e.id)]);
function sorter(h: H) {
  const asked: unknown[] = [];
  h.runner.ringMail = () => asked.push(...toSort(h));
  return asked;
}

test('a message kept beside the one that woke a thread: sorted again if it hibernates in words, else with the very next message, and never folded into the first', async () => {
  const TOM = 'until Tom replies';
  const ways: [string, (h: H, id: string) => unknown, { sorted?: string; reads?: string; asleep?: true }][] = [
    ['put back', (h, id) => notIt(h, id), { sorted: FILES }],
    ['its agent goes back to the same wait', (h, id) => h.runner.hibernateWhen({ threadId: id, said: FILES, by: 'agent' }), { sorted: FILES }],
    ['its agent waits for something else', (h, id) => h.runner.hibernateWhen({ threadId: id, said: TOM, by: 'agent' }), { sorted: TOM }],
    ['Alex hibernates it in words', (h, id) => h.runner.hibernateWhen({ threadId: id, said: TOM }), { sorted: TOM }],
    ['Alex writes', (h, id) => h.runner.send(id, 'What did she say?'), { reads: 'What did she say?' }],
    ['a schedule runs', (h, id) => h.runner.send(id, '[Scheduled: "Check", once]\n\nCheck.', [], { origin: 'schedule', queue: true }), { reads: 'Check.' }],
    ['another thread writes', (h, id) => h.runner.send(id, '[Sent by the agent in the thread "Files" (a5be0d95)]\n\nDone.'), { reads: 'Done.' }],
    ['its CLI opens a turn', (h) => h.adapter.last.out({ kind: 'cliTurn' }), {}],
    // Kept for it to wake, as nothing sorts a plain time.
    ['a plain time', (h, id) => h.runner.update({ threadId: id, snoozedUntil: new Date(h.clock.now() + DAY).toISOString() }), { asleep: true }],
    ['it is archived', (h, id) => h.runner.update({ threadId: id, archived: true }), {}],
  ];
  for (const [why, act, then] of ways) {
    const { h, id } = await waiting();
    const asked = sorter(h);
    const { rec } = h.runner.threads.get(id)!;
    h.runner.wakeForMail(id, MAIL, 'Slack', REPLY);
    await tick();
    h.adapter.last.init();
    alsoMatched(h, id);
    await endTurn(h, { needs: 'nothing' });
    assert.deepEqual(asked, [], why);
    const before = turns(h, id);
    await act(h, id);
    await tick();
    const last = h.adapter.last.sent.at(-1)!.text;
    assert.deepEqual(asked, then.sorted ? [[then.sorted, 's:2']] : [], why);
    const waits = Boolean(then.sorted || then.asleep);
    assert.deepEqual([rec.keepWait, rec.mailAgain, rec.heldMail?.length ?? 0], [undefined, waits ? [SECOND] : undefined, waits || then.reads ? 0 : 1], why);
    assert.equal(last.includes('Here are the test files.'), Boolean(then.reads), `${why}: ${last}`);
    if (then.reads) assert.ok(last.endsWith(then.reads), why);
    else if (then.sorted || then.asleep) assert.deepEqual([asleep(h, id), turns(h, id)], [true, before], `${why}: nothing woken by going to sleep`);
  }
  // Matched while the first is still on its way to the CLI: not in its prompt.
  const { h, id } = await waiting();
  const asked = sorter(h);
  const { rt } = h.runner.threads.get(id)!;
  let ready = () => {};
  rt.preparing = new Promise<void>((done) => (ready = done));
  h.runner.wakeForMail(id, MAIL, 'Slack', REPLY);
  alsoMatched(h, id);
  rt.preparing = undefined;
  ready();
  await tick();
  assert.ok(h.adapter.last.sent.at(-1)!.text.includes('Lunch on Thursday?') && !h.adapter.last.sent.at(-1)!.text.includes('Here are the test files.'));
  h.adapter.last.init();
  notIt(h, id);
  assert.deepEqual(asked, [], 'not till its turn is over');
  h.adapter.last.result('interrupted');
  await tick();
  assert.deepEqual(asked, [[FILES, 's:2']]);
});

test('a message kept to be sorted again stays on a sleeping thread, through a restart too, and is held as it wakes any other way', async () => {
  const back = async () => {
    const { h, id } = await waiting();
    h.runner.wakeForMail(id, MAIL, 'Slack', REPLY);
    await tick();
    h.adapter.last.init();
    alsoMatched(h, id);
    notIt(h, id);
    assert.deepEqual(toSort(h), [], 'not till its turn is over');
    h.adapter.last.result('interrupted');
    await tick();
    assert.deepEqual(toSort(h), [[FILES, 's:2']]);
    return { h, id, rec: h.runner.threads.get(id)!.rec };
  };
  const going = await back();
  going.h.runner.flush();
  const next = going.h.restart();
  assert.deepEqual(toSort(next), [[FILES, 's:2']]);
  // Woken by a third before the watcher gets to it: beside that one, then.
  next.runner.wakeForMail(going.id, MAIL, 'Slack', { ...REPLY, text: 'Is Friday soon enough?' });
  await tick();
  const { rec } = next.runner.threads.get(going.id)!;
  assert.deepEqual([rec.keepWait?.more, rec.mailAgain, rec.heldMail, toSort(next)], [[SECOND], undefined, undefined, []]);
  // Nothing of it goes to the watcher from a folder marked private since, and
  // its latest time comes with it still unsorted.
  const priv = await back();
  priv.h.runner.threadPrivate = () => true;
  assert.deepEqual([toSort(priv.h), priv.rec.mailAgain], [[], [SECOND]]);
  priv.h.clock.advance(3 * DAY);
  await tick();
  assert.deepEqual([asleep(priv.h, priv.id), priv.rec.mailAgain], [false, undefined]);
  const told = priv.h.adapter.last.sent.filter((m) => m.text.includes('Here are the test files.')).length;
  assert.equal((priv.rec.heldMail?.length ?? 0) + told, 1, 'with that wake, or the next message');
});

test("Not it, keep waiting: a turn stopped so never starts a fresh session for its message, nor does the user's Stop", async () => {
  for (const [why, stop] of [
    ['put back', notIt],
    ['stopped', (h: H, id: string) => h.runner.interrupt(id)],
  ] as const) {
    for (const gone of [new SessionNotFoundError('gone'), new Error('Session ID abc is already in use')]) {
      const { h, id } = await waiting();
      // Its CLI has gone since, so this one resumes the session.
      const st = h.runner.threads.get(id)!;
      h.runner.releaseSession(st);
      h.adapter.last.sink.exited();
      await tick();
      h.runner.wakeForMail(id, MAIL, 'Slack', REPLY);
      await tick();
      const cli = h.adapter.last;
      const count = h.adapter.sessions.length;
      assert.equal(cli.opts.resume, true);
      if (gone instanceof SessionNotFoundError === false) st.rt.resumed = false;
      stop(h, id);
      cli.sink.exited(gone);
      await tick(8);
      assert.equal(h.adapter.sessions.length, count, `${why}: ${gone.message}`);
      assert.equal(st.rt.turn, undefined, why);
      assert.equal(asleep(h, id), why === 'put back', why);
      assert.ok(!notes(h, id).some((n) => /so this is a new one/.test(n)), why);
    }
  }
});

test("a message the user turned away isn't in what a later session is told of the thread", async () => {
  const filler = (h: H, id: string, n: number) => {
    const { defer } = h.runner;
    h.runner.defer = () => {};
    for (let i = 0; i < n; i++) h.runner.emit(h.runner.threads.get(id)!, { type: 'system.note', text: 'A note.' });
    h.runner.defer = defer;
    h.runner.flush();
  };
  const carriedOn = (h: H, id: string) => h.runner.emit(h.runner.threads.get(id)!, { type: 'user.message', text: CARRY_ON_NETWORK, images: [], origin: 'runner' });
  const ways: [string, (h: H, id: string) => unknown, boolean][] = [
    ['before its agent read it', (h, id) => (notIt(h, id), h.adapter.last.result('interrupted')), false],
    ['as its agent worked on it', (h, id) => (h.adapter.last.text('m1', 'Priya replied, so I started.'), notIt(h, id), h.adapter.last.result('interrupted')), false],
    ['after its turn', async (h, id) => (await endTurn(h, { needs: 'nothing' }), notIt(h, id)), false],
    // At the thread's start, with the press well past what's read of that.
    ['long after its turn, and long ago', async (h, id) => (await endTurn(h, { needs: 'nothing' }), filler(h, id, 560), notIt(h, id), filler(h, id, 700)), false],
    // As there, but the runner carried its turn on meanwhile, twice.
    ['carried on, and long ago', async (h, id) => (await endTurn(h, { needs: 'nothing' }), carriedOn(h, id), filler(h, id, 60), carriedOn(h, id), filler(h, id, 560), notIt(h, id), filler(h, id, 700)), false],
    // No note then, as it isn't back to waiting.
    ['woken by Alex before its turn is over', (h, id) => (notIt(h, id), h.runner.update({ threadId: id, snoozedUntil: null }), h.adapter.last.result('interrupted')), false],
    ['cut off by a crash', (h, id) => notIt(h, id), false],
    ['never turned away', (h) => endTurn(h, { needs: 'nothing' }), true],
  ];
  for (const [why, act, told] of ways) {
    const first = await waiting();
    const { id } = first;
    first.h.runner.wakeForMail(id, MAIL, 'Slack', REPLY);
    await tick();
    first.h.adapter.last.init();
    await act(first.h, id);
    await tick();
    first.h.runner.flush();
    const h = why === 'cut off by a crash' ? first.h.restart() : first.h;
    h.runner.update({ threadId: id, accountId: 'claude-main' });
    h.runner.send(id, 'What next?');
    await tick();
    const { text } = h.adapter.last.sent[0]!;
    assert.ok(text.includes('[Threadbear handoff]') && text.includes('Test the import') && text.endsWith('What next?'), `${why}: ${text}`);
    assert.equal(text.includes('Lunch on Thursday?'), told, `${why}: ${text}`);
  }
});

test('Not it, keep waiting while its message is still on its way to a running CLI: it is never sent', async () => {
  const { h, id } = await waiting();
  const { rec, rt } = h.runner.threads.get(id)!;
  h.runner.wakeForMail(id, MAIL, 'Slack', REPLY);
  await tick();
  const cli = h.adapter.last;
  cli.init();
  cli.result('failed', undefined, 'network', { errorKind: 'network' });
  await tick();
  // The runner carries that turn on, and the press comes as it's sent.
  let ready = () => {};
  rt.preparing = new Promise<void>((done) => (ready = done));
  h.runner.send(id, CARRY_ON_NETWORK, [], { origin: 'runner', queue: true });
  await tick();
  assert.ok(rt.session && rt.turn, 'its CLI is still there');
  const before = cli.sent.length;
  notIt(h, id);
  rt.preparing = undefined;
  ready();
  await tick();
  assert.equal(cli.sent.length, before);
  h.clock.advance(11_000);
  await tick();
  assert.deepEqual([asleep(h, id), rec.status, rt.turn, h.adapter.last.sent.length], [true, 'idle', undefined, before]);
});

test('Not it, keep waiting, and the runner stops before the turn has: the next one finishes it', async () => {
  for (const [how, next] of [
    ['a crash', async (h: H) => (h.runner.flush(), h.restart())],
    ['a restart', async (h: H) => (await h.runner.shutdown(), h.restart())],
  ] as const) {
    for (const read of [true, false]) {
      const first = await waiting();
      const { id, slept } = first;
      first.h.runner.wakeForMail(id, MAIL, 'Slack', REPLY);
      await tick();
      first.h.adapter.last.init();
      if (read) first.h.adapter.last.text('m1', 'Priya replied, so I started.');
      alsoMatched(first.h, id);
      notIt(first.h, id);
      const h = await next(first.h);
      const why = `${how}, ${read ? 'read' : 'not read'}`;
      const { rec } = h.runner.threads.get(id)!;
      assert.deepEqual([toSort(h), rec.putBack, rec.heldMail], [[[FILES, 's:2']], undefined, undefined], why);
      const t = h.runner.get(id);
      assert.deepEqual([asleep(h, id), t.wakeWhen?.said, t.snoozedUntil, t.status, t.needsYou, rec.stoppedMidTurn], [true, FILES, slept.snoozedUntil, 'idle', false, undefined], why);
      const events = h.store.log(id).read(1, rec.lastSeq);
      assert.equal(events.filter((e) => e.type === 'system.note' && e.text === 'Back to waiting for Priya to send the test files.').length, 1, why);
      const done = events.filter((e) => e.type === 'turn.completed').at(-1);
      assert.ok(done?.type === 'turn.completed' && done.outcome === 'interrupted' && done.error === undefined, why);
      assert.equal(/said it wasn't what it was waiting for/.test(rec.agentNotice ?? ''), read, why);
      // Nor does anything carry the stopped turn on.
      h.clock.advance(10 * 60_000);
      await tick();
      assert.deepEqual([h.adapter.sessions.length, asleep(h, id)], [0, true], why);
      // A runner after that has nothing left to do.
      h.runner.flush();
      const after = h.restart();
      assert.equal(after.store.log(id).read(1, after.runner.threads.get(id)!.rec.lastSeq).filter((e) => e.type === 'system.note' && e.text.startsWith('Back to')).length, 1, why);
    }
  }
});

test('Not it, keep waiting after its turn hit a limit or lost the network: nothing carries that turn on', async () => {
  const limited: Account[] = [{ id: 'claude-3', provider: 'claude', title: 'three@example.com', configDir: '/tmp/claude-3', usage: { windows: [{ kind: 'five_hour', title: '5-hour', remainingPercent: 50, resetsAt: new Date(Date.now() + 60 * 60_000).toISOString() }], readAt: new Date().toISOString(), source: 'live' } }];
  const LIMIT = "You've hit your 5-hour limit";
  const ways: [string, (h: H, id: string) => unknown, (rec: H['runner'] extends { threads: Map<string, infer S> } ? S : never) => unknown][] = [
    ['a usage limit', (h) => h.adapter.last.result('failed', undefined, LIMIT, { errorKind: 'usageLimit' }), (st) => st.rec.limitHitTurn !== undefined && st.rec.waitingForRoom],
    ['a lost network', (h) => h.adapter.last.result('failed', undefined, 'network', { errorKind: 'network' }), (st) => st.rec.waitingForNetwork],
    ['a carry-on in the queue', async (h, id) => {
      h.adapter.last.result('failed', undefined, 'network', { errorKind: 'network' });
      await tick();
      const { rt } = h.runner.threads.get(id)!;
      rt.holds = new Set(['handover']) as never;
      h.runner.send(id, CARRY_ON_NETWORK, [], { origin: 'runner', queue: true });
    }, (st) => st.rec.queue.length === 1],
    ['its carry-on cut off too', async (h, id) => {
      h.adapter.last.result('failed', undefined, 'network', { errorKind: 'network' });
      await tick();
      h.clock.advance(10 * 60_000);
      await tick();
      assert.equal(h.adapter.last.sent.at(-1)!.text, CARRY_ON_NETWORK, id);
      h.adapter.last.result('failed', undefined, 'network', { errorKind: 'network' });
    }, (st) => st.rec.waitingForNetwork],
  ];
  for (const [why, stop, stuck] of ways) {
    const { h, id } = await waiting({ accounts: limited });
    const st = h.runner.threads.get(id)!;
    h.runner.wakeForMail(id, MAIL, 'Slack', REPLY);
    await tick();
    h.adapter.last.init();
    await stop(h, id);
    await tick();
    assert.ok(stuck(st), `${why}: the runner means to carry it on`);
    notIt(h, id);
    st.rt.holds = undefined;
    const t = h.runner.get(id);
    assert.deepEqual([t.status, t.waitingForRoom, t.waitingForNetwork, st.rec.netCarryOn, st.rec.limitHitTurn, st.rec.limitHitKind, st.rec.queue], ['idle', undefined, undefined, undefined, undefined, undefined, []], why);
    // Back in the inbox, or on another login, there's nothing to carry on.
    const before = turns(h, id);
    h.runner.update({ threadId: id, snoozedUntil: null });
    h.runner.kickQueue(st);
    for (let i = 0; i < 4; i++) {
      h.clock.advance(60 * 60_000);
      await tick();
    }
    assert.equal(turns(h, id), before, why);
  }
  // A limit from before it slept isn't about the message that woke it.
  const { h, id } = await waiting({ accounts: limited });
  const st = h.runner.threads.get(id)!;
  st.rt.holds = new Set(['handover']) as never;
  st.rec.limitHitTurn = 'earlier';
  h.runner.wakeForMail(id, MAIL, 'Slack', REPLY);
  notIt(h, id);
  assert.equal(st.rec.limitHitTurn, 'earlier');
});

test('the wait kept for a reply stays on this Mac, in the shape it was written', async () => {
  const { normaliseRecord } = await import('../../src/store.ts');
  const { capMovedCeilings } = await import('../../src/runner/moves.ts');
  const keep = () => ({ id: 'm1', from: 'Priya', app: 'Slack', begun: true, read: true, more: [SECOND], wait: { said: FILES, person: WAIT.person, by: 'agent', until: '2026-11-22T00:00:00.000Z', ceiling: 'ask' } });
  const cleaned = (v: unknown, key = 'keepWait') => {
    const rec: Record<string, unknown> = { [key]: v };
    normaliseRecord(rec);
    return rec[key];
  };
  assert.deepEqual(cleaned(keep()), keep());
  for (const bad of [[], 'x', { ...keep(), from: 3 }, { ...keep(), id: undefined }, { ...keep(), wait: undefined }, { ...keep(), wait: { said: '' } }]) assert.equal(cleaned(bad), undefined, JSON.stringify(bad));
  assert.deepEqual(cleaned({ ...keep(), app: 4, begun: 1, read: 'yes', more: [3, { ...SECOND, id: 7 }, { id: 's:3', text: 'x' }], wait: { said: FILES, topic: 7, person: {}, by: 'x', until: 'soon', ceiling: 'root' } }), { id: 'm1', from: 'Priya', wait: { said: FILES } });
  const back = () => ({ id: 'm1', from: 'Priya', app: 'Slack', said: FILES, note: 'Back to waiting.', read: true });
  assert.deepEqual(cleaned(back(), 'putBack'), back());
  for (const bad of [[], 'x', { ...back(), said: 3 }, { ...back(), note: '' }, { ...back(), from: undefined }, { ...back(), id: 4 }]) assert.equal(cleaned(bad, 'putBack'), undefined, JSON.stringify(bad));
  assert.deepEqual([cleaned([SECOND, 4, {}], 'mailAgain'), cleaned([3], 'mailAgain'), cleaned('x', 'mailAgain')], [[SECOND], undefined, undefined]);
  // A moved thread's message isn't here to go back from, nor a copy's. The
  // ones beside it go with its next message.
  const third = { ...SECOND, id: 's:3', text: 'And the rest.' };
  const moved: Record<string, unknown> = { keepWait: keep(), putBack: back(), mailAgain: [third], heldMail: [{ text: 'An earlier one', at: '2026-11-20T00:00:00.000Z' }] };
  assert.equal(capMovedCeilings(moved), true);
  assert.deepEqual([moved.keepWait, moved.putBack, moved.mailAgain], [undefined, undefined, undefined]);
  assert.deepEqual((moved.heldMail as { text: string }[]).map((m) => m.text), ['An earlier one', emailBlock(SECOND), emailBlock(third)]);
  const { h, id } = await waiting();
  const rec = structuredClone(h.runner.threads.get(id)!.rec);
  Object.assign(rec, { keepWait: keep(), putBack: back(), mailAgain: [SECOND] });
  const copy = neutraliseCopied(rec, h.home);
  assert.deepEqual([copy.keepWait, copy.putBack, copy.mailAgain], [undefined, undefined, undefined]);
});
