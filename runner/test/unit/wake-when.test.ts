import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeHarness, tick } from '../helpers/fakes.ts';
import { checkSummary } from '../helpers/protocol-check.ts';
import { RpcError } from '../../src/protocol.ts';
import { NO_WAKE_TIME } from '../../src/runner.ts';
import { waitStateOf } from '../../src/wait-state.ts';
import { wakeNote } from '../../src/wake-note.ts';
import { awayFor, hibernateNote, localWhen, parseWakeTime, personOf, privateWait, readWakeAnswer, wakePrompt } from '../../src/wake-when.ts';
import type { GenerateParams, ModelResult } from '../../src/models/index.ts';

const DAY = 86_400_000;
const NOW = Date.parse('2026-10-29T06:00:00Z');

test('awayFor: rounded minutes, hours and days', () => {
  const MIN = 60_000;
  assert.deepEqual([10_000, MIN, 45 * MIN, 59 * MIN, 60 * MIN, 100 * MIN, 23 * 60 * MIN, 30 * 60 * MIN, 40 * 60 * MIN, 12 * 1440 * MIN].map(awayFor),
    ['a minute', 'a minute', '45 minutes', '59 minutes', 'an hour', '2 hours', '23 hours', 'a day', '2 days', '12 days']);
});

test('readWakeAnswer: a time, a topic, both, and what it refuses', () => {
  assert.deepEqual(readWakeAnswer('{"until":"2026-10-31T09:00:00+08:00","topic":null,"why":"Saturday morning"}', NOW), { until: '2026-10-31T01:00:00.000Z', why: 'Saturday morning' });
  assert.deepEqual(readWakeAnswer('```json\n{"until":null,"topic":"woodworking.","why":"A topic"}\n```', NOW), { topic: 'woodworking', why: 'A topic' });
  assert.deepEqual(readWakeAnswer('{"until":"2026-11-28T09:00:00+08:00","topic":"the shed","why":"x"}', NOW), { until: '2026-11-28T01:00:00.000Z', topic: 'the shed', why: 'x' });
  assert.match((readWakeAnswer('not json', NOW) as { error: string }).error, /wasn't JSON/);
  assert.match((readWakeAnswer('{"until":"2026-10-01T00:00:00Z","why":""}', NOW) as { error: string }).error, /already passed/);
  assert.match((readWakeAnswer('{"until":"2031-01-01T00:00:00Z"}', NOW) as { error: string }).error, /two years/);
  assert.equal((readWakeAnswer('{"until":null,"topic":"","why":"No idea what that means"}', NOW) as { error: string }).error, 'No idea what that means');
});

test('the prompt gives the local time, the thread and his words; the note says when', () => {
  const p = wakePrompt({ said: ' at the weekend ', now: NOW, timeZone: 'Australia/Perth', title: 'Workbench drawers', brief: '- Cut list done' });
  assert.match(p, /^Now: Thursday,? 29 October 2026,? (at )?2:00 pm \(Australia\/Perth\)/);
  assert.match(p, /The thread: "Workbench drawers"/);
  assert.match(p, /- Cut list done/);
  assert.match(p, /The user wants it back: at the weekend$/);
  const sat = Date.parse('2026-10-31T01:00:00Z');
  assert.equal(localWhen(sat, 'Australia/Perth'), 'Saturday 31 October, 9 am');
  assert.equal(localWhen(sat + 30 * 60_000, 'Australia/Perth'), 'Saturday 31 October, 9:30 am');
  assert.equal(hibernateNote({ until: new Date(sat).toISOString(), why: '' }, 'at the weekend', 'Australia/Perth'), 'Hibernating until Saturday 31 October, 9 am. You said "at the weekend".');
  assert.equal(
    hibernateNote({ topic: 'woodworking', until: new Date(sat).toISOString(), why: '' }, 'next time I do woodworking, or Saturday', 'Australia/Perth'),
    'Hibernating until you next talk about woodworking, or Saturday 31 October, 9 am at the latest. You said "next time I do woodworking, or Saturday".',
  );
});

function setup(answer: (p: GenerateParams) => ModelResult<string> | Promise<ModelResult<string>>) {
  const asked: GenerateParams[] = [];
  // Titles ask the model too; only wake-when gets an answer.
  const generate = async (p: GenerateParams): Promise<ModelResult<string>> => {
    if (p.feature !== 'wake-when') return { ok: false, reason: 'off', message: 'off' };
    asked.push(p);
    return answer(p);
  };
  const h = makeHarness(undefined, {}, { models: { generate } });
  const { thread } = h.runner.create({ text: 'Plan the workbench drawers', accountId: 'claude-3' });
  const s = h.adapter.last;
  s.init();
  s.result();
  return { h, thread, asked, s };
}

const ok = (v: unknown): ModelResult<string> => ({ ok: true, value: JSON.stringify(v), model: 'opus' });

test('hibernateWhen: away at once, then until the time Opus gives, with a note', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const { h, thread, asked, s } = setup(async () => {
    await gate;
    return ok({ until: new Date(h.clock.now() + 2 * DAY).toISOString(), topic: null, why: 'After Christmas' });
  });
  const call = h.runner.hibernateWhen({ threadId: thread.id, said: 'after Christmas' });
  // Away before the model answers, saying it's being worked out.
  const away = h.runner.get(thread.id);
  assert.deepEqual(checkSummary(away), []);
  assert.equal(away.snoozedUntil, NO_WAKE_TIME);
  assert.deepEqual(away.wakeWhen, { said: 'after Christmas', pending: true });
  assert.deepEqual(h.runner.list().map((t) => t.id), []);
  assert.equal(s.ended, true);
  release();
  const res = await call;
  assert.equal(asked[0].strong, true);
  assert.equal(asked[0].feature, 'wake-when');
  assert.match(asked[0].prompt, /The thread: "Plan the workbench drawers"/);
  assert.match(asked[0].prompt, /How it started \(the user\): Plan the workbench drawers/);
  assert.equal(res.until, new Date(h.clock.now() + 2 * DAY).toISOString());
  assert.equal(res.thread.snoozedUntil, res.until);
  assert.deepEqual(res.thread.wakeWhen, { said: 'after Christmas' });
  assert.deepEqual(checkSummary(res.thread), []);
  assert.match(h.events(thread.id).at(-1).text, /^Hibernating until .+\. You said "after Christmas"\.$/);
  // Comes back as any snooze does, and forgets the words.
  h.clock.advance(2 * DAY);
  const back = h.runner.get(thread.id);
  assert.equal(back.snoozedUntil, undefined);
  assert.equal(back.wakeWhen, undefined);
  assert.equal(back.needsYou, true);
});

test('hibernateWhen: a model that fails or says nothing usable puts it back, unread as it was', async () => {
  const { h, thread } = setup(() => ok({ until: null, topic: null, why: "That isn't a time" }));
  await assert.rejects(h.runner.hibernateWhen({ threadId: thread.id, said: 'banana' }), (e: RpcError) => /Couldn't work out when to wake it: That isn't a time/.test(e.message));
  const t = h.runner.get(thread.id);
  assert.equal(t.snoozedUntil, undefined);
  assert.equal(t.wakeWhen, undefined);
  assert.deepEqual(h.runner.list().map((x) => x.id), [thread.id]);
  await assert.rejects(h.runner.hibernateWhen({ threadId: thread.id, said: '  ' }), (e: RpcError) => e.code === -32602);
  const off = setup(() => ({ ok: false, reason: 'no-room', message: 'Every login in Claude is out of room.' }));
  await assert.rejects(off.h.runner.hibernateWhen({ threadId: off.thread.id, said: 'after Christmas' }), /out of room/);
  assert.equal(off.h.runner.get(off.thread.id).snoozedUntil, undefined);
});

test('parseWakeTime: common time phrases are parsed locally, while topics and fuzzy phrases return undefined', () => {
  // Thursday 29 October 2026, 10:00 local time (timezone-independent).
  const thu10am = new Date(2026, 9, 29, 10, 0, 0, 0).getTime();
  const iso = (y: number, m: number, d: number, h: number, min = 0) => new Date(y, m, d, h, min, 0, 0).toISOString();
  const okUntil = (said: string, at = thu10am) => {
    const r = parseWakeTime(said, at);
    assert.ok(r && 'until' in r, `expected local time for "${said}", got ${JSON.stringify(r)}`);
    return r.until;
  };

  // Relative durations
  assert.equal(okUntil('30m'), new Date(thu10am + 30 * 60_000).toISOString());
  assert.equal(okUntil('2h'), new Date(thu10am + 2 * 3_600_000).toISOString());
  assert.equal(okUntil('in 2 hours'), new Date(thu10am + 2 * 3_600_000).toISOString());
  assert.equal(okUntil('in an hour'), new Date(thu10am + 3_600_000).toISOString());
  assert.equal(okUntil('in half an hour'), new Date(thu10am + 30 * 60_000).toISOString());
  assert.equal(okUntil('1h 30m'), new Date(thu10am + 90 * 60_000).toISOString());
  assert.equal(okUntil('1.5 hours'), new Date(thu10am + 90 * 60_000).toISOString());
  assert.equal(okUntil('in 2 weeks'), iso(2026, 10, 12, 10, 0));
  assert.equal(okUntil('in a couple of days'), iso(2026, 9, 31, 10, 0));
  assert.equal(okUntil('in a month'), iso(2026, 10, 29, 10, 0));

  // Relative days and clock times
  assert.equal(okUntil('tomorrow'), iso(2026, 9, 30, 9, 0));
  assert.equal(okUntil('until tomorrow'), iso(2026, 9, 30, 9, 0));
  assert.equal(okUntil('tomorrow morning'), iso(2026, 9, 30, 9, 0));
  assert.equal(okUntil('tomorrow afternoon'), iso(2026, 9, 30, 14, 0));
  assert.equal(okUntil('tomorrow at 2:30pm'), iso(2026, 9, 30, 14, 30));
  assert.equal(okUntil('day after tomorrow'), iso(2026, 9, 31, 9, 0));
  assert.equal(okUntil('tonight'), iso(2026, 9, 29, 19, 0));
  assert.equal(okUntil('tonight at 8pm'), iso(2026, 9, 29, 20, 0));
  assert.equal(okUntil('this afternoon'), iso(2026, 9, 29, 14, 0));
  assert.equal(okUntil('today 5pm'), iso(2026, 9, 29, 17, 0));
  assert.equal(okUntil('5pm'), iso(2026, 9, 29, 17, 0));
  assert.equal(okUntil('8am'), iso(2026, 9, 30, 8, 0), 'earlier clock time rolls to tomorrow');
  assert.equal(okUntil('14:30'), iso(2026, 9, 29, 14, 30));

  // Weekend, next week, next month
  assert.equal(okUntil('at the weekend'), iso(2026, 9, 31, 9, 0));
  assert.equal(okUntil('this weekend'), iso(2026, 9, 31, 9, 0));
  assert.equal(okUntil('next weekend'), iso(2026, 10, 7, 9, 0));
  assert.equal(okUntil('next week'), iso(2026, 10, 2, 9, 0));
  assert.equal(okUntil('next month'), iso(2026, 10, 1, 9, 0));

  // Weekdays
  assert.equal(okUntil('Friday'), iso(2026, 9, 30, 9, 0));
  assert.equal(okUntil('Friday 9am'), iso(2026, 9, 30, 9, 0));
  assert.equal(okUntil('Monday 10:30am'), iso(2026, 10, 2, 10, 30));
  assert.equal(okUntil('next Monday'), iso(2026, 10, 2, 9, 0));
  assert.equal(okUntil('next Friday'), iso(2026, 10, 6, 9, 0));
  assert.equal(okUntil('on Wednesday at 2pm'), iso(2026, 10, 4, 14, 0));
  assert.equal(okUntil('Thursday'), iso(2026, 10, 5, 9, 0), 'same weekday without time is next week');
  assert.equal(okUntil('Thursday 5pm'), iso(2026, 9, 29, 17, 0), 'same weekday with future time is today');

  // Calendar dates & ISO
  assert.equal(okUntil('15 Dec'), iso(2026, 11, 15, 9, 0));
  assert.equal(okUntil('Dec 15 at 2pm'), iso(2026, 11, 15, 14, 0));
  assert.equal(okUntil('2026-11-28'), iso(2026, 10, 28, 9, 0));
  assert.equal(okUntil('2026-11-28T09:00:00+08:00'), '2026-11-28T01:00:00.000Z');

  // Bounds and invalid dates
  assert.match((parseWakeTime('2020-01-01T00:00:00Z', thu10am) as { error: string }).error, /already passed/);
  assert.match((parseWakeTime('0m', thu10am) as { error: string }).error, /already passed/);
  assert.match((parseWakeTime('2031-01-01', thu10am) as { error: string }).error, /two years/);
  assert.match((parseWakeTime('2026-02-30', thu10am) as { error: string }).error, /doesn't exist/);

  // Topics, compound phrases and fuzzy expressions must fall through to the model
  for (const fuzzy of [
    'woodworking',
    'next time I talk about woodworking',
    'woodworking, or tomorrow',
    'next time I talk about woodworking, or in two days',
    'when the parts arrive',
    'until the GPUI app replaces the Swift app',
    'MACG-3843',
    'after PR 123',
    'after Christmas',
    'in a few weeks',
    'tomorrow if it stops raining',
    'Friday after the release',
    'later',
    'whenever',
    'banana',
  ]) {
    assert.equal(parseWakeTime(fuzzy, thu10am), undefined, `should defer "${fuzzy}" to model`);
  }
});

test('hibernateWhen: plain times hibernate locally with no model call, even when out of room or models are off', async () => {
  const off = setup(() => ({ ok: false, reason: 'no-room', message: 'Every login in Main is out of room.' }));
  const res = await off.h.runner.hibernateWhen({ threadId: off.thread.id, said: 'tomorrow morning' });
  assert.equal(off.asked.length, 0, 'model was never called');
  assert.ok(res.until);
  assert.equal(res.thread.snoozedUntil, res.until);
  assert.deepEqual(res.thread.wakeWhen, { said: 'tomorrow morning' });
  assert.deepEqual(checkSummary(res.thread), []);
  assert.match(off.h.events(off.thread.id).at(-1).text, /^Hibernating until .+\. You said "tomorrow morning"\.$/);

  // Even with no Models layer at all, plain times still work.
  const bare = makeHarness();
  const { thread } = bare.runner.create({ text: 'Fix it later', accountId: 'claude-3' });
  const r2 = await bare.runner.hibernateWhen({ threadId: thread.id, said: 'in 2 hours' });
  assert.equal(r2.until, new Date(bare.clock.now() + 2 * 3_600_000).toISOString());
  assert.equal(bare.runner.get(thread.id).snoozedUntil, r2.until);

  // Agent end_turn snooze with a natural time phrase also skips the model.
  const agent = setup(() => ({ ok: false, reason: 'no-room', message: 'Every login in Main is out of room.' }));
  turnWithSnooze(agent.h, agent.thread.id, { needs: 'nothing', snooze: 'in 2 hours' });
  await tick();
  assert.equal(agent.asked.length, 0);
  assert.equal(agent.h.runner.get(agent.thread.id).snoozedUntil, new Date(agent.h.clock.now() + 2 * 3_600_000).toISOString());
});

test('hibernateWhen: a private folder sends his words alone', async () => {
  const { h, thread, asked } = setup((p) => (p.cwd ? { ok: false, reason: 'private', message: 'private' } : ok({ until: null, topic: 'woodworking', why: 'topic' })));
  const res = await h.runner.hibernateWhen({ threadId: thread.id, said: 'next time I talk about woodworking' });
  assert.equal(asked.length, 2);
  assert.doesNotMatch(asked[1].prompt, /workbench/);
  assert.deepEqual(res.thread.wakeWhen, { said: 'next time I talk about woodworking', topic: 'woodworking' });
  assert.equal(res.thread.snoozedUntil, inAWeek(h));
});

test("a private folder: what its agent waits for goes to no model, and it's read here", async () => {
  const { h, thread, asked } = setup(() => ok({ until: null, topic: 'sent', why: 'x' }));
  // A worktree of a private repo, a thread moved out of one: main.ts's check
  // knows them, where the folder alone doesn't say.
  h.runner.threadPrivate = () => true;
  const limited = await h.runner.hibernateWhen({ threadId: thread.id, said: 'until Priya approves the merger, or in 3 days at the latest', by: 'agent' });
  assert.deepEqual(limited.thread.wakeWhen, { said: 'until Priya approves the merger, or in 3 days at the latest', topic: 'Priya approves the merger', agent: true });
  assert.equal(limited.thread.snoozedUntil, new Date(h.clock.now() + 3 * 86_400_000).toISOString());
  const open = await h.runner.hibernateWhen({ threadId: thread.id, said: 'until Priya or Tom approves the merger', by: 'agent' });
  assert.equal(open.thread.wakeWhen!.topic, 'Priya or Tom approves the merger');
  assert.equal(open.thread.snoozedUntil, inAWeek(h));
  // A limit on a new line is read, and one that has passed is a check soon.
  const broken = await h.runner.hibernateWhen({ threadId: thread.id, said: 'until Priya replies,\nor in 2 days', by: 'agent' });
  assert.deepEqual([broken.thread.wakeWhen!.topic, broken.thread.snoozedUntil], ['Priya replies', new Date(h.clock.now() + 2 * 86_400_000).toISOString()]);
  assert.equal(privateWait('until Priya replies, or 2020-01-01', h.clock.now()).until, new Date(h.clock.now() + 3_600_000).toISOString());
  assert.equal(asked.length, 0);
  assert.deepEqual(h.runner.waitingTopics(), []);
  assert.deepEqual(h.runner.mailThreads(), [], 'nor is it offered to the email watcher');
  // Marked private while it was being read: the same, not its words alone.
  const late = setup((p) => (p.cwd ? { ok: false, reason: 'private', message: 'private' } : ok({ until: null, topic: 'sent', why: 'x' })));
  const res = await late.h.runner.hibernateWhen({ threadId: late.thread.id, said: 'until Priya approves the merger', by: 'agent' });
  assert.equal(late.asked.length, 1);
  assert.equal(res.thread.wakeWhen!.topic, 'Priya approves the merger');
});

test('a topic waits for the librarian: waitingTopics lists it, wakeForTopic brings it back unread with where', async () => {
  const { h, thread } = setup(() => ok({ until: null, topic: 'woodworking', why: 'topic' }));
  await h.runner.hibernateWhen({ threadId: thread.id, said: 'next time I talk about woodworking' });
  assert.deepEqual(h.runner.waitingTopics(), [{ threadId: thread.id, title: 'Plan the workbench drawers', topic: 'woodworking' }]);
  // A month on it's still waiting.
  h.clock.advance(30 * DAY);
  assert.deepEqual(h.runner.list(['snoozed']).map((t) => t.id), [thread.id]);
  const other = h.runner.create({ text: 'Router table jig', accountId: 'claude-3' }).thread;
  assert.equal(h.runner.wakeForTopic(thread.id, thread.id), false);
  assert.equal(h.runner.wakeForTopic(thread.id, other.id), true);
  assert.equal(h.events(thread.id).at(-1).text, 'Woke up after 30 days: you talked about woodworking in "Router table jig".');
  const t = h.runner.get(thread.id);
  assert.equal(t.snoozedUntil, undefined);
  assert.equal(t.needsYou, true);
  assert.deepEqual(h.runner.waitingTopics(), []);
  assert.equal(h.runner.wakeForTopic(thread.id, other.id), false);
});

test('a plain snooze clears the words, and a restart mid-answer brings the thread back', async () => {
  const { h, thread } = setup(() => ok({ until: null, topic: 'woodworking', why: 'topic' }));
  await h.runner.hibernateWhen({ threadId: thread.id, said: 'woodworking' });
  h.runner.update({ threadId: thread.id, snoozedUntil: new Date(h.clock.now() + DAY).toISOString() });
  assert.equal(h.runner.get(thread.id).wakeWhen, undefined);
  // Pending when the runner stops: it comes back on the next start.
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const p = setup(async () => (await gate, ok({ until: null, topic: 'x', why: '' })));
  const call = p.h.runner.hibernateWhen({ threadId: p.thread.id, said: 'later' });
  await tick();
  p.h.runner.flush();
  const h2 = p.h.restart();
  const t = h2.runner.get(p.thread.id);
  assert.equal(t.snoozedUntil, undefined);
  assert.equal(t.wakeWhen, undefined);
  release();
  await call.catch(() => undefined);
});

// end_turn's snooze: a thread hibernates itself once its turn is over.
const END_TURN = 'mcp__threadbear__end_turn';
function turnWithSnooze(h: ReturnType<typeof makeHarness>, threadId: string, input: Record<string, unknown>, outcome: 'completed' | 'interrupted' = 'completed') {
  h.runner.send(threadId, 'hibernate this until the parts arrive');
  const s = h.adapter.last;
  s.text('m1', 'Hibernating.');
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e1', name: END_TURN, kind: 'mcp', title: 'end_turn', input } });
  // Not mid-turn: snoozing stops the CLI.
  assert.equal(h.runner.get(threadId).snoozedUntil, undefined);
  s.result(outcome);
}

test('end_turn snooze: a time hibernates the thread once the turn is over, with a note', () => {
  const { h, thread, asked } = setup(() => ok({}));
  turnWithSnooze(h, thread.id, { needs: 'nothing', snooze: '2026-11-05T17:00:00+08:00' });
  const t = h.runner.get(thread.id);
  assert.equal(t.snoozedUntil, '2026-11-05T09:00:00.000Z');
  assert.deepEqual(checkSummary(t), []);
  assert.match(h.events(thread.id).at(-1).text, /^Hibernating until .*5 November.*, as the agent was asked to\.$/);
  assert.equal(asked.length, 0, 'a time needs no model');
});

test('end_turn snooze: "restart" and relative times', () => {
  const { h, thread } = setup(() => ok({}));
  turnWithSnooze(h, thread.id, { needs: 'nothing', snooze: '2h' });
  assert.equal(h.runner.get(thread.id).snoozedUntil, new Date(h.clock.now() + 2 * 3_600_000).toISOString());
  const { h: h2, thread: t2 } = setup(() => ok({}));
  turnWithSnooze(h2, t2.id, { needs: 'nothing', snooze: 'restart' });
  assert.equal(h2.runner.get(t2.id).snoozedUntilRestart, true);
});

test('end_turn snooze: words are read as Hibernate in words reads them', async () => {
  const { h, thread, asked } = setup(() => ok({ until: null, topic: 'the parts arriving', why: 'when they come' }));
  turnWithSnooze(h, thread.id, { needs: 'nothing', snooze: 'when the parts arrive' });
  await tick();
  await tick();
  assert.equal(asked.length, 1);
  assert.match(asked[0].prompt, /when the parts arrive/);
  const t = h.runner.get(thread.id);
  assert.equal(t.snoozedUntil, NO_WAKE_TIME);
  assert.deepEqual(t.wakeWhen, { said: 'when the parts arrive', topic: 'the parts arriving', agent: true });
});

// 20 Nov 2026: "MACG-3843" in an agent's snooze words went to Date.parse,
// which read it as the year 3843, and the thread showed "snoozed until
// 3843-01-01" rather than waiting for the ticket.
test('end_turn snooze: words naming a ticket number are words, not a year', async () => {
  const { h, thread, asked } = setup(() => ok({ until: null, topic: 'MACG-3843 merged', why: 'an event' }));
  turnWithSnooze(h, thread.id, { needs: 'nothing', snooze: 'MACG-3843' });
  await tick();
  await tick();
  assert.equal(asked.length, 1);
  assert.equal(h.runner.get(thread.id).snoozedUntil, NO_WAKE_TIME);
});

// 13 Nov 2026: an agent hibernated "until the GPUI app replaces the Swift
// app", the model made that a topic, the librarian woke it when Mike talked
// about the plan in another thread, and it sat in the inbox with nothing done.
test('end_turn snooze in words: an agent waiting for something wakes with a turn to check, and can go back to sleep', async () => {
  const { h, thread, asked } = setup(() => ok({ until: null, topic: 'the GPUI app has replaced the Swift app', why: 'an event' }));
  turnWithSnooze(h, thread.id, { needs: 'nothing', snooze: 'until the GPUI app replaces the Swift app' });
  await tick();
  await tick();
  assert.match(asked[0].prompt, /The thread's agent is waiting: until the GPUI app replaces the Swift app/);
  assert.match(asked[0].system!, /thread's own agent asking/);
  const t = h.runner.get(thread.id);
  // `agent`: its own agent set it, so with commits not on main the sidebar
  // shows it as waiting to land, not hibernating (Mike's own has no flag).
  assert.deepEqual(t.wakeWhen, { said: 'until the GPUI app replaces the Swift app', topic: 'the GPUI app has replaced the Swift app', agent: true });
  assert.deepEqual(checkSummary(t), []);
  assert.match(h.events(thread.id).at(-1).text, /^Hibernating until the GPUI app has replaced the Swift app\. The agent said "until the GPUI app replaces the Swift app"\.$/);
  assert.deepEqual(h.runner.waitingTopics(), [{ threadId: thread.id, title: 'Plan the workbench drawers', topic: 'the GPUI app has replaced the Swift app', happened: true }]);
  const sessions = h.adapter.sessions.length;
  const other = h.runner.create({ text: 'GPUI Port Coordinator', accountId: 'claude-3' }).thread;
  assert.equal(h.runner.wakeForTopic(thread.id, other.id), true);
  await tick();
  assert.match(h.events(thread.id).filter((e) => e.type === 'system.note' && String(e.text).startsWith('Woke up')).at(-1).text, /^Woke up.*: to check whether the GPUI app has replaced the Swift app, from "GPUI Port Coordinator"\.$/);
  const sent = h.events(thread.id).filter((e) => e.type === 'user.message').at(-1);
  assert.match(String(sent.text), /You hibernated this thread until: until the GPUI app replaces the Swift app/);
  assert.match(String(sent.text), new RegExp(`another thread \\(${other.id.slice(0, 8)}\\)`));
  assert.match(String(sent.text), /snooze "until the GPUI app replaces the Swift app" to go back to sleep/);
  assert.ok(h.adapter.sessions.length > sessions, 'a turn started');
});

test('an agent that checks and goes back to sleep is not woken again by the same claim, only by more from that thread', async () => {
  const { h, thread } = setup(() => ok({ until: null, topic: 'the GPUI app has replaced the Swift app', why: 'an event' }));
  const said = 'until the GPUI app replaces the Swift app';
  turnWithSnooze(h, thread.id, { needs: 'nothing', snooze: said });
  await tick();
  await tick();
  const other = h.runner.create({ text: 'GPUI Port Coordinator', accountId: 'claude-3' }).thread;
  const shown = { topic: 'the GPUI app has replaced the Swift app', happened: true };
  // A look that judged another wait (Mike's kind, or other words) wakes nothing.
  assert.equal(h.runner.wakeForTopic(thread.id, other.id, { topic: 'woodworking', happened: true }), false);
  assert.equal(h.runner.wakeForTopic(thread.id, other.id, { ...shown, happened: false }), false);
  assert.equal(h.runner.wakeForTopic(thread.id, other.id, shown), true);
  await tick();
  // The agent checks, finds it hasn't, and snoozes again with the same words.
  const s = h.adapter.last;
  s.init();
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e2', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'nothing', snooze: said } } });
  s.text('m2', 'Not yet: the Swift app is still the one installed.');
  s.result('completed');
  await tick();
  await tick();
  assert.deepEqual(h.runner.list(['snoozed']).map((t) => t.id).includes(thread.id), true);
  // The same claim, with nothing new in that thread, doesn't wake it again.
  assert.equal(h.runner.wakeForTopic(thread.id, other.id, shown), false);
  // More from that thread is new evidence.
  h.runner.send(other.id, 'The GPUI app is now the one we ship.');
  await tick();
  assert.equal(h.runner.wakeForTopic(thread.id, other.id, shown), true);
});

test("Alex's own Wake when… still only brings the thread back, with no turn", async () => {
  const { h, thread } = setup(() => ok({ until: null, topic: 'woodworking', why: 'topic' }));
  await h.runner.hibernateWhen({ threadId: thread.id, said: 'next time I talk about woodworking' });
  assert.deepEqual(h.runner.waitingTopics(), [{ threadId: thread.id, title: 'Plan the workbench drawers', topic: 'woodworking' }]);
  const other = h.runner.create({ text: 'Router table jig', accountId: 'claude-3' }).thread;
  const before = h.events(thread.id).filter((e) => e.type === 'user.message').length;
  assert.equal(h.runner.wakeForTopic(thread.id, other.id), true);
  await tick();
  assert.equal(h.events(thread.id).filter((e) => e.type === 'user.message').length, before);
});

test('an agent woken from a thread with less access is told something happened, not which thread', async () => {
  const { h, thread } = setup(() => ok({ until: null, topic: 'the parts have arrived', why: 'an event' }));
  h.runner.update({ threadId: thread.id, permissionMode: 'full' });
  turnWithSnooze(h, thread.id, { needs: 'nothing', snooze: 'when the parts arrive' });
  await tick();
  await tick();
  const other = h.runner.create({ text: 'Parcel tracking', accountId: 'claude-3', permissionMode: 'ask' }).thread;
  assert.equal(h.runner.wakeForTopic(thread.id, other.id), true);
  await tick();
  const sent = String(h.events(thread.id).filter((e) => e.type === 'user.message').at(-1).text);
  assert.match(sent, /another thread looks to show it has/);
  assert.doesNotMatch(sent, new RegExp(other.id.slice(0, 8)));
});

test('end_turn snooze: words the model cannot read leave the thread in the inbox, saying why', async () => {
  const { h, thread } = setup(() => ({ ok: false, reason: 'provider', message: 'down' }));
  turnWithSnooze(h, thread.id, { needs: 'nothing', snooze: 'whenever' });
  await tick();
  await tick();
  assert.equal(h.runner.get(thread.id).snoozedUntil, undefined);
  assert.match(h.events(thread.id).at(-1).text, /^Not hibernated, as the agent was asked to: Couldn't work out when to wake it/);
});

test('end_turn snooze: not with needs "you", an interrupted turn, a past time, or archive as well', () => {
  const cases: [Record<string, unknown>, 'completed' | 'interrupted'][] = [
    [{ needs: 'you', asks: [{ question: 'Order the parts?' }], snooze: '1d' }, 'completed'],
    [{ needs: 'nothing', snooze: '1d' }, 'interrupted'],
    [{ needs: 'nothing', snooze: '2020-01-01T00:00:00Z' }, 'completed'],
  ];
  for (const [input, outcome] of cases) {
    const { h, thread } = setup(() => ok({}));
    turnWithSnooze(h, thread.id, input, outcome);
    assert.equal(h.runner.get(thread.id).snoozedUntil, undefined, JSON.stringify(input));
  }
  const { h, thread } = setup(() => ok({}));
  turnWithSnooze(h, thread.id, { needs: 'nothing', archive: true, snooze: '1d' });
  const t = h.runner.get(thread.id);
  assert.ok(t.archivedAt);
  assert.equal(t.snoozedUntil, undefined, 'archive wins');
});

// 22 Dec 2026: an agent's wait for someone's reply came back from the model
// as only a date, as it was told a reply can't be watched for. The email
// watcher does watch for them, so the note lost what the thread waited for,
// and its latest time gave its agent no turn. The model now says who a wait
// is for (`person`). Matching words for it got both of these lists wrong.
const NOT_PEOPLE: [said: string, topic: string][] = [
  ['until the fix for dropped messages lands on main', 'the fix for dropped messages is on main'],
  ['until scheduled messages is on main', 'scheduled messages is on main'],
  ['until the email watcher change for group messages ships', 'the email watcher change has shipped'],
  ['until the thread that sends emails has landed', 'the thread that sends emails has landed'],
  ['until the bug is confirmed fixed', 'the bug is confirmed fixed'],
  ['until the release is confirmed', 'the release is confirmed'],
  ['until the runner responds to pings again', 'the runner responds to pings again'],
  ['until the API responds again', 'the API responds again'],
  ['until thread abc has replied', 'thread abc has replied'],
  ['until the council answers', 'the council has answered'],
  ['until codex replies', 'codex has replied'],
];
const PEOPLE: [said: string, topic: string, person: string][] = [
  ['until Priya sends the test files', 'Priya has sent the test files', 'Priya to send the test files'],
  ['until Tom or Ana replies with a quote', 'Tom or Ana has replied with a quote', 'Tom or Ana to quote'],
  ['until Dana replies on Slack about the export bug, or Friday', 'Dana has replied on Slack about the export bug', 'Dana to reply about the export bug'],
  ['until Priya approves the draft', 'Priya has approved the draft', 'Priya to approve the draft'],
  ['when the plumber calls', 'the plumber has called', 'the plumber to call'],
  ['until Jo lets us know', 'Jo has let us know', 'Jo to let us know'],
];
const settle = async () => {
  await tick();
  await tick();
};
const inTwoDays = (h: ReturnType<typeof makeHarness>) => new Date(h.clock.now() + 2 * DAY).toISOString();
const inAWeek = (h: ReturnType<typeof makeHarness>) => new Date(h.clock.now() + 7 * DAY).toISOString();
// What a hibernating thread with commits not on main yet is waiting on.
const withUnlanded = (h: ReturnType<typeof makeHarness>, id: string) =>
  waitStateOf({ ...h.runner.get(id), looseEnds: { ends: [{ kind: 'unlanded' }] } }, { now: h.clock.now(), scheduled: false });

test('personOf: who a wait is for is one line, capped, and never an answer that names no one', () => {
  assert.equal(personOf(' Priya to send\n the  test files. '), 'Priya to send the test files');
  assert.equal(personOf('Waiting for Priya to reply'), 'Priya to reply');
  const long = personOf(`Priya to send ${'the test files and '.repeat(20)}`)!;
  assert.ok(long.length <= 120 && long.endsWith('…'), long);
  assert.equal(personOf(long), long, 'the same each time a record loads');
  for (const v of [undefined, null, true, 1, {}, ['Priya'], '', ' . ', 'null', 'None', 'true', 'nobody']) assert.equal(personOf(v), undefined, JSON.stringify(v));
});

test("hibernateWhen: what each answer about a person does to an agent's wait", async () => {
  for (const [said, topic, person] of PEOPLE) {
    for (const time of [true, false]) {
      const { h, thread } = setup(() => ok({ until: time ? inTwoDays(h) : null, topic, person, why: 'a person' }));
      turnWithSnooze(h, thread.id, { needs: 'nothing', snooze: said });
      await settle();
      const t = h.runner.get(thread.id);
      assert.deepEqual(t.wakeWhen, { said, topic, person, agent: true }, said);
      assert.deepEqual(checkSummary(t), []);
      // The time it gives, or a week: a watcher that's off never wakes it.
      assert.equal(t.snoozedUntil, time ? inTwoDays(h) : inAWeek(h), said);
      const note = h.events(thread.id).at(-1).text as string;
      assert.ok(note.startsWith(`Hibernating until ${topic}, or `) && note.endsWith(` at the latest. The agent said "${said}".`), note);
      assert.equal(withUnlanded(h, thread.id), 'hibernating', said);
      // Not the librarian's to hear, and not woken by it if asked.
      assert.deepEqual(h.runner.waitingTopics(), []);
      const other = h.runner.create({ text: 'Something else', accountId: 'claude-3' }).thread.id;
      assert.equal(h.runner.wakeForTopic(thread.id, other), false);
    }
  }
  // Not a person, whether the model says so, leaves it out or gives nonsense: as it always was.
  for (const person of [null, undefined, true, 'null']) {
    for (const [said, topic] of person === null ? NOT_PEOPLE : NOT_PEOPLE.slice(0, 2)) {
      const { h, thread } = setup(() => ok({ until: null, topic, person, why: 'an event' }));
      turnWithSnooze(h, thread.id, { needs: 'nothing', snooze: said });
      await settle();
      const t = h.runner.get(thread.id);
      assert.deepEqual(t.wakeWhen, { said, topic, agent: true }, said);
      assert.equal(t.snoozedUntil, NO_WAKE_TIME, said);
      assert.equal(h.events(thread.id).at(-1).text, `Hibernating until ${topic}. The agent said "${said}".`);
      assert.equal(withUnlanded(h, thread.id), 'landing', said);
    }
  }
});

test("hibernateWhen: what each answer about a person does to Alex's own words, and what it wakes with", async () => {
  for (const [said, topic, person] of PEOPLE) {
    for (const told of [topic, null]) {
      const { h, thread } = setup(() => ok({ until: null, topic: told, person, why: 'a person' }));
      const res = await h.runner.hibernateWhen({ threadId: thread.id, said });
      assert.deepEqual(res.thread.wakeWhen, { said, person }, said);
      assert.equal(res.topic, undefined, 'a topic of his is something he talks about');
      assert.equal(res.person, person);
      assert.equal(res.thread.snoozedUntil, inAWeek(h));
      assert.deepEqual(checkSummary(res.thread), []);
      assert.deepEqual(h.runner.waitingTopics(), []);
      const note = h.events(thread.id).at(-1).text as string;
      assert.ok(note.startsWith(`Hibernating until ${told ?? `you hear back, waiting for ${person}`}, or `) && note.endsWith(` at the latest. You said "${said}".`), note);
      // What the phone's row says, after "Until", and what the email watcher's sorter reads.
      assert.equal(wakeNote(res.thread), `you hear back, waiting for ${person}`);
      assert.equal(h.runner.mailThreads().find((m) => m.id === thread.id)?.waits, said);
      assert.equal(withUnlanded(h, thread.id), 'hibernating');
      // Its latest time: back in the inbox with no turn, saying who for, and
      // the agent hears the same with his next message.
      h.clock.advance(7 * DAY);
      await tick();
      const t = h.runner.get(thread.id);
      assert.deepEqual([t.snoozedUntil, t.status, Boolean(t.woke)], [undefined, 'idle', true]);
      assert.equal(h.events(thread.id).filter((e) => e.type === 'system.note').at(-1).text, `Woke up after 7 days: you were waiting for ${person}.`);
      h.runner.send(thread.id, 'Any news?');
      await tick();
      const sent = h.adapter.last.sent.at(-1)!.text;
      assert.ok(sent.includes(`The user had hibernated it waiting for ${person} (they said "${said}")`), sent);
    }
  }
  // Not a person: the librarian listens for it, with no limit it wasn't given.
  for (const [said, topic] of NOT_PEOPLE) {
    const { h, thread } = setup(() => ok({ until: null, topic, person: null, why: 'an event' }));
    const res = await h.runner.hibernateWhen({ threadId: thread.id, said });
    assert.deepEqual(res.thread.wakeWhen, { said, topic }, said);
    assert.equal(res.thread.snoozedUntil, NO_WAKE_TIME);
    assert.deepEqual(h.runner.waitingTopics().map((w) => w.topic), [topic]);
    assert.match(h.events(thread.id).at(-1).text, /^Hibernating until you next talk about /);
  }
});

test("an agent's wait on a person: its own words stand in for a missing topic, and its latest time gives it a turn", async () => {
  const said = 'until Tom replies with a quote.';
  const { h, thread, asked } = setup(() => ok({ until: inTwoDays(h), topic: null, person: 'Tom to quote', why: 'Two working days' }));
  turnWithSnooze(h, thread.id, { needs: 'nothing', snooze: said });
  await settle();
  assert.match(asked[0].system!, /"person": "who, to do what, or null"/);
  assert.deepEqual(h.runner.get(thread.id).wakeWhen, { said, topic: 'Tom replies with a quote', person: 'Tom to quote', agent: true });
  // What the email watcher's sorter reads beside each email.
  assert.equal(h.runner.mailThreads().find((m) => m.id === thread.id)?.waits, said);
  h.clock.advance(2 * DAY);
  await tick();
  const check = h.events(thread.id).filter((e) => e.type === 'user.message').at(-1).text as string;
  assert.ok(check.includes(`You hibernated this thread until: ${said}`), check);
  assert.match(check, /was the latest it would wait/);
});

test("hibernateWhen: an answer to an agent's words never settles Alex's own wait in the same words", async () => {
  const said = 'until Priya replies';
  const answers: ((r: ModelResult<string>) => void)[] = [];
  const { h, thread } = setup(() => new Promise((r) => answers.push(r)));
  turnWithSnooze(h, thread.id, { needs: 'nothing', snooze: said });
  await settle();
  // He puts it away himself while the agent's is worked out.
  const his = h.runner.hibernateWhen({ threadId: thread.id, said });
  await tick();
  assert.equal(answers.length, 2);
  answers[0](ok({ until: null, topic: 'Priya has replied', person: 'Priya to reply', why: 'x' }));
  await settle();
  assert.deepEqual(h.runner.get(thread.id).wakeWhen, { said, pending: true }, 'still his, still being worked out');
  answers[1](ok({ until: null, topic: 'Priya has replied', person: 'Priya to reply', why: 'x' }));
  assert.deepEqual((await his).thread.wakeWhen, { said, person: 'Priya to reply' });
});

test('a private folder: nothing is listened for, so its waits always have a latest time and say so', async () => {
  for (const by of ['agent', undefined] as const) {
    const { h, thread } = setup(() => ok({ until: null, topic: 'the shed has a roof', why: 'x' }));
    const said = 'when the shed has a roof';
    h.runner.models!.isPrivateFolder = () => true;
    const res = await h.runner.hibernateWhen({ threadId: thread.id, said, ...(by ? { by } : {}) });
    assert.equal(res.thread.snoozedUntil, inAWeek(h));
    assert.match(h.events(thread.id).at(-1).text, / at the latest\. .*Threadbear watches for nothing in a private folder, so it wakes then\.$/);
    // Its title and topic never go in the look at another thread.
    assert.deepEqual(h.runner.waitingTopics(), []);
    h.runner.models!.isPrivateFolder = () => false;
    assert.deepEqual(h.runner.waitingTopics().map((w) => w.topic), ['the shed has a roof']);
  }
});

test('a thread that came from a private folder stays unseen even before main.ts says how to tell', async () => {
  const { h, thread, asked } = setup(() => ok({ until: null, topic: 'sent', why: 'x' }));
  h.runner.threads.get(thread.id)!.rec.wasPrivate = true;
  await h.runner.hibernateWhen({ threadId: thread.id, said: 'until Priya replies', by: 'agent' });
  assert.equal(asked.length, 0);
  assert.deepEqual(h.runner.mailThreads(), []);
});

test('who a wait is for is kept from a record on disk or another runner only as a line of text', async () => {
  const { normaliseRecord } = await import('../../src/store.ts');
  for (const [person, kept] of [['Priya to\nreply', 'Priya to reply'], [true, undefined], ['  ', undefined], [{ a: 1 }, undefined]] as const) {
    const rec: Record<string, unknown> = { snoozedUntil: NO_WAKE_TIME, wakeWhen: { said: 'x', person } };
    normaliseRecord(rec);
    assert.deepEqual(rec.wakeWhen, { said: 'x', ...(kept ? { person: kept } : {}) }, JSON.stringify(person));
  }
});
