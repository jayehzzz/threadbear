// Quiet inbox for your own threads (runner/inbox-guess.ts; docs/protocol/threads.md,
// "Inbox guess"): when Settings.quietInbox is on, a strong model guesses
// whether you needed to read a finished thread's reply, and archives routine
// ones with a note saying why.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { FakeAccounts, FakeAdapter, makeHarness, testConfig, tmpDir } from '../helpers/fakes.ts';
import { Runner } from '../../src/runner.ts';
import { ThreadStore } from '../../src/store.ts';
import { FakeClock } from '../../src/clock.ts';
import { nullLogger } from '../../src/log.ts';
import { PATIENCE_MS } from '../helpers/patience.ts';
import { OPUS } from '../../src/models/index.ts';
import type { GenerateParams, ModelResult } from '../../src/models/index.ts';
import { GUESS_CATCH_UP_MS, INBOX_GUESS_FILE, pendingStepWhy, readGuess, replyHasVisuals } from '../../src/runner/inbox-guess.ts';
import { codeModeGeneratesVisual } from '../../src/visual-tool.ts';
import { AcpNormalizer } from '../../src/adapters/acp/normalize.ts';
import type { NormalizerContext } from '../../src/adapters/context.ts';
import { AGENT_MESSAGE_PREFIX } from '../../src/protocol.ts';

const END_TURN = 'mcp__threadbear__end_turn';

async function until(check: () => boolean, what: string): Promise<void> {
  const end = Date.now() + PATIENCE_MS;
  while (!check()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

// Long enough for a guess that was going to be made to have been.
const settle = () => new Promise((r) => setTimeout(r, 150));

type Answer = string | ModelResult<string>;

function setup(o: { quiet?: boolean; strong?: Answer | ((n: number) => Answer); hold?: Promise<void>; taskWaitWhy?: (threadId: string) => string | undefined; forgetTaskRowsWith?: (threadId: string) => void } = {}) {
  const home = tmpDir();
  fs.writeFileSync(path.join(home, 'runner.json'), JSON.stringify({ quietInbox: o.quiet !== false }));
  const asked: GenerateParams[] = [];
  const models = {
    generate: async (p: GenerateParams): Promise<ModelResult<string>> => {
      if (p.feature !== 'inboxGuess') return { ok: false, reason: 'off', message: 'not the guess' };
      asked.push(p);
      if (o.hold) await o.hold;
      const a = (typeof o.strong === 'function' ? o.strong(asked.length) : o.strong) ?? '{"guess":"skip","why":"It only did what he picked."}';
      return typeof a === 'string' ? { ok: true, value: a, model: OPUS } : a;
    },
  };
  const h = makeHarness(home, {}, { models, ...(o.taskWaitWhy ? { taskWaitWhy: o.taskWaitWhy } : {}), ...(o.forgetTaskRowsWith ? { forgetTaskRowsWith: o.forgetTaskRowsWith } : {}) });
  const lines = (): Array<Record<string, unknown>> => {
    const file = path.join(home, INBOX_GUESS_FILE);
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
  };
  return { ...h, asked, lines };
}

type H = ReturnType<typeof setup>;

function finish(h: H, id: string, input: Record<string, unknown> = { needs: 'nothing' }, reply = 'Landed on main, and the setting is gone.') {
  const s = h.adapter.sessions.filter((x) => x.opts.threadId === id).at(-1)!;
  s.init();
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: `e${Math.random()}`, name: END_TURN, kind: 'mcp', title: 'end_turn', input } });
  s.text(`m${Math.random()}`, reply);
  s.result('completed');
}

const mine = (h: H, text = 'Turn it on for everyone') => h.runner.create({ text, accountId: 'claude-main' }).thread.id;
const notes = (h: H, id: string) => h.events(id).filter((e) => e.type === 'system.note').map((e) => String(e.text));
const quietLines = (h: H) => h.lines().filter((l) => l.kind === 'quiet');

test("a finished thread asks only the strong model, and Opus's show keeps it in the inbox", async () => {
  const h = setup({ strong: '{"guess":"show","why":"It landed past failing tests, which he may want to know."}' });
  const id = mine(h);
  finish(h, id);
  await until(() => h.lines().length === 1, 'the guess written down');
  const [line] = h.lines();
  assert.equal(line.kind, 'guess');
  assert.equal(line.threadId, id);
  assert.equal(typeof line.seq, 'number');
  assert.deepEqual(line.guesses, [
    { by: OPUS, skip: false, why: 'It landed past failing tests, which he may want to know.', strong: true },
  ]);
  // Only the strong model is asked, shown what he asked and what came back as data.
  assert.equal(h.asked.length, 1);
  assert.equal(h.asked[0].strong, true);
  assert.match(h.asked[0].prompt, /Turn it on for everyone/);
  assert.match(h.asked[0].prompt, /Landed on main, and the setting is gone\./);
  assert.equal(h.asked[0].cwd, h.runner.get(id).cwd, 'so a private folder is left alone');
  await settle();
  assert.equal(h.runner.get(id).archivedAt, undefined);
  assert.deepEqual(quietLines(h), []);
  assert.deepEqual(notes(h, id), []);
});

test('a job that ended mid-turn and was read in it: guessed once the wake grace passes with no turn', async () => {
  const h = setup({ strong: '{"guess":"show","why":"Keep it visible."}' });
  const id = mine(h);
  const s = h.adapter.sessions.filter((x) => x.opts.threadId === id).at(-1)!;
  s.init();
  s.out({ kind: 'tasks', tasks: [{ id: 'b1', type: 'local_bash', kind: 'shell', description: 'tb land' }] });
  s.out({ kind: 'tasks', tasks: [] });
  s.out({ kind: 'event', event: { type: 'system.note', text: 'tb land', wake: true } });
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e1', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'nothing' } } });
  s.text('m1', 'Landed on main.');
  s.result('completed');
  await settle();
  assert.equal(h.lines().length, 0, 'not while a turn reading the result may still come');
  h.clock.advance(20_000);
  await until(() => h.lines().length === 1, 'the guess written down');
  assert.equal(h.lines()[0].seq, h.events(id).filter((e) => e.type === 'turn.completed').at(-1).seq);
  assert.match(h.asked[0].prompt, /Landed on main\./);
});

test('off by default: no model is asked and nothing is archived or written', async () => {
  const h = setup({ quiet: false });
  const id = mine(h);
  finish(h, id);
  await settle();
  assert.equal(h.asked.length, 0);
  assert.equal(h.runner.get(id).archivedAt, undefined);
  assert.deepEqual(h.lines(), []);
});

test('suggested follow-ups are shown to the model rather than auto-forced to show', async () => {
  const h = setup({ strong: '{"guess":"skip","why":"Just optional nice-to-haves after a routine receipt."}' });
  const id = mine(h);
  finish(h, id, { needs: 'nothing', next: ['Stop the Threadbear transcript jumping when a long reply arrives'] });
  await until(() => Boolean(h.runner.get(id).quietlyArchived), 'the thread archived after the model judged the follow-ups');
  assert.equal(h.asked.length, 1);
  assert.match(h.asked[0].prompt, /Suggested follow-ups the agent offered on the done card:/);
  assert.match(h.asked[0].prompt, /- Stop the Threadbear transcript jumping when a long reply arrives/);
  assert.equal(h.lines()[0].prompt, 7);
});

// His task an agent finished waits on the thread's done card for his tick
// (Mike, 20 Dec 2026; before that it closed when he archived the thread). The
// card's rows go only when he archives the thread himself.
test('a task of his finished in a thread keeps it in the inbox, and its rows go when he archives it, not when an agent does', async () => {
  const waiting = new Set<string>();
  const forgotFor: string[] = [];
  const h = setup({
    strong: '{"guess":"skip","why":"A routine receipt."}',
    taskWaitWhy: (id) => (waiting.has(id) ? 'A task of his is finished here, for him to tick off.' : undefined),
    forgetTaskRowsWith: (id) => {
      forgotFor.push(id);
      waiting.delete(id);
    },
  });
  const id = mine(h);
  waiting.add(id);
  finish(h, id, { needs: 'nothing' });
  await until(() => h.lines().length === 1, 'the rule guess written down');
  await settle();
  assert.deepEqual(h.lines()[0].guesses, [{ by: 'rule', skip: false, why: 'A task of his is finished here, for him to tick off.' }]);
  assert.equal(h.runner.get(id).archivedAt, undefined);
  h.runner.update({ threadId: id, archived: true, archivedBy: 'agent' });
  assert.deepEqual(forgotFor, [], 'an agent putting it away leaves the rows');
  h.runner.update({ threadId: id, archived: false });
  h.runner.update({ threadId: id, archived: true });
  assert.deepEqual(forgotFor, [id]);
  const notes = (await h.runner.events(id, { limit: 50 })).events.filter((e) => e.type === 'system.note').map((e) => (e as { text: string }).text);
  assert.ok(!notes.some((n) => n.startsWith('Closed with this thread')), notes.join(' | '));
});

test('a scheduled run of an archived thread that finished his task stays out of the archive, and one with nothing goes back', async () => {
  const waiting = new Set<string>();
  const h = setup({ quiet: false, taskWaitWhy: (id) => (waiting.has(id) ? 'A task of his is finished here, for him to tick off.' : undefined) });
  const watched = mine(h, 'Nightly check');
  finish(h, watched);
  h.runner.update({ threadId: watched, archived: true });
  h.runner.send(watched, 'Run scheduled check', [], { origin: 'schedule' });
  h.adapter.sessions.filter((x) => x.opts.threadId === watched).at(-1)!.init();
  finish(h, watched, { needs: 'nothing' }, 'All quiet.');
  await settle();
  assert.ok(h.runner.get(watched).archivedAt, 'a run with nothing for him goes back');
  h.runner.send(watched, 'Run scheduled check', [], { origin: 'schedule' });
  h.adapter.sessions.filter((x) => x.opts.threadId === watched).at(-1)!.init();
  waiting.add(watched);
  finish(h, watched, { needs: 'nothing' }, 'Fixed the timezone bug.');
  await settle();
  assert.equal(h.runner.get(watched).archivedAt, undefined, 'the task closing waits for him in the inbox');
  assert.equal(h.runner.threads.get(watched)!.rec.unarchivedBySchedule, undefined);
});

test('a follow-up that finishes the job once something happens keeps it in the inbox by rule', async () => {
  const h = setup({ strong: '{"guess":"skip","why":"Submitted as asked; the release can wait."}' });
  const id = mine(h);
  finish(h, id, { needs: 'nothing', next: ['Check whether Walkies 1.0.2 has been approved and release it to the App Store'] });
  await until(() => h.lines().length === 1, 'the rule guess written down');
  await settle();
  assert.deepEqual(h.lines()[0].guesses, [{ by: 'rule', skip: false, why: 'A follow-up finishes the job once something happens.' }]);
  assert.equal(h.asked.length, 0);
  assert.equal(h.runner.get(id).archivedAt, undefined);
});

// Thread e6fbec58, 2 Dec 2026: Mike asked a question, the agent answered and
// fixed it, another lab's review woke it, and its receipt for the finding was
// quietly archived with the answer he never saw.
const REVIEW_WAKE = 'Codex reviewed the change you just made (thread baaa4af4). Its finding: the Done label is too faint.';
const showThenSkip = (n: number) => (n === 1 ? '{"guess":"show","why":"It answers his question."}' : '{"guess":"skip","why":"A routine receipt for a review finding."}');

test('a review wake after an unread answer to his question stays in the inbox by rule', async () => {
  const h = setup({ strong: showThenSkip });
  const id = mine(h, "Hey, on the highlights panel, what's this orange thing supposed to be?");
  finish(h, id, { needs: 'nothing' }, "It's the unread marker; it was meant to be blue, so I fixed it.");
  await until(() => h.lines().length === 1, 'the first guess');
  h.runner.send(id, REVIEW_WAKE, [], { origin: 'runner' });
  finish(h, id, { needs: 'nothing' }, 'Fixed the contrast finding and landed it.');
  await until(() => h.lines().length === 2, 'the second guess');
  await settle();
  assert.equal(h.asked.length, 1, 'no model is asked for the review turn');
  assert.deepEqual(h.lines()[1].guesses, [{ by: 'rule', skip: false, why: 'An earlier reply to your message is still unread.' }]);
  assert.equal(h.runner.get(id).archivedAt, undefined);
  assert.deepEqual(quietLines(h), []);
});

test('a schedule or other agent waking it after an unread answer is kept too, but not a turn he started', async () => {
  const h = setup({ strong: showThenSkip });
  const id = mine(h, 'How many users signed up this week?');
  finish(h, id, { needs: 'nothing' }, '42.');
  await until(() => h.lines().length === 1, 'the first guess');
  h.runner.send(id, 'Run scheduled check', [], { origin: 'schedule' });
  finish(h, id, { needs: 'nothing' }, 'All checks passed.');
  await until(() => h.lines().length === 2, 'the scheduled turn guessed');
  assert.deepEqual(h.lines()[1].guesses, [{ by: 'rule', skip: false, why: 'An earlier reply to your message is still unread.' }]);
  // His own next message is what the next turn answers: judged as usual.
  h.runner.send(id, 'Thanks, now land it');
  finish(h, id, { needs: 'nothing' }, 'Landed.');
  await until(() => Boolean(h.runner.get(id).quietlyArchived), 'his own turn judged and archived');
  assert.equal(h.asked.length, 2);
  assert.doesNotMatch(h.asked[1].prompt, /earlier reply/);
});

test('once he has seen the earlier answer, the review turn is judged with it and can be archived', async () => {
  const h = setup({ strong: showThenSkip });
  const id = mine(h, "What's this orange thing supposed to be?");
  finish(h, id, { needs: 'nothing' }, "It's the unread marker.");
  await until(() => h.lines().length === 1, 'the first guess');
  h.runner.markSeen(id, h.runner.get(id).lastSeq);
  h.runner.send(id, REVIEW_WAKE, [], { origin: 'runner' });
  finish(h, id, { needs: 'nothing' }, 'Fixed the contrast finding and landed it.');
  await until(() => Boolean(h.runner.get(id).quietlyArchived), 'the review turn archived');
  assert.equal(h.asked.length, 2);
  assert.match(h.asked[1].prompt, /The agent's earlier reply to that message, which the user has already seen:\nBEGIN \w+\nIt's the unread marker\./);
  assert.match(h.asked[1].prompt, /The agent's reply in this later turn:/);
});

test('an unread answer he archived since does not hold a later turn started by another agent', async () => {
  const h = setup({ strong: showThenSkip });
  const id = mine(h, 'Turn the nightly check on');
  finish(h, id, { needs: 'nothing' }, 'Done, it runs at 2am.');
  await until(() => h.lines().length === 1, 'the first guess');
  h.runner.update({ threadId: id, archived: true });
  h.runner.send(id, `${AGENT_MESSAGE_PREFIX}"Another thread" (abcd1234)]\n\nThe nightly check failed once, can you look?`);
  finish(h, id, { needs: 'nothing' }, 'Looked: a flaky network call, retried fine.');
  await until(() => h.lines().filter((l) => l.kind === 'guess').length === 2, 'the agent-started turn guessed');
  assert.equal(h.asked.length, 2, 'the model judged it, not the rule');
  assert.doesNotMatch(h.asked[1].prompt, /earlier reply/);
});

test('a seen progress turn does not hide a later unread answer from a review turn after it', async () => {
  const h = setup({ strong: (n) => (n === 1 ? '{"guess":"show","why":"Progress."}' : n === 2 ? '{"guess":"show","why":"The answer."}' : '{"guess":"skip","why":"A receipt."}') });
  const id = mine(h, 'Why did the nightly build fail?');
  finish(h, id, { needs: 'nothing' }, 'Waiting for the diagnostic job.');
  await until(() => h.lines().length === 1, 'the first guess');
  h.runner.markSeen(id, h.runner.get(id).lastSeq);
  h.runner.send(id, 'A background shell finished.', [], { origin: 'runner' });
  finish(h, id, { needs: 'nothing' }, 'It failed on a full disk; I cleared the cache.');
  await until(() => h.lines().length === 2, 'the answer guessed');
  h.runner.send(id, REVIEW_WAKE, [], { origin: 'runner' });
  finish(h, id, { needs: 'nothing' }, 'Fixed the finding.');
  await until(() => h.lines().length === 3, 'the review turn guessed');
  assert.deepEqual(h.lines()[2].guesses, [{ by: 'rule', skip: false, why: 'An earlier reply to your message is still unread.' }]);
  assert.equal(h.runner.get(id).archivedAt, undefined);
});

test("a background task's note starting 'Archived' is not the thread being archived", async () => {
  const h = setup({ strong: showThenSkip });
  const id = mine(h, "What's this orange thing?");
  finish(h, id, { needs: 'nothing' }, "It's the unread marker.");
  await until(() => h.lines().length === 1, 'the first guess');
  h.runner.send(id, REVIEW_WAKE, [], { origin: 'runner' });
  const s = h.adapter.sessions.filter((x) => x.opts.threadId === id).at(-1)!;
  s.init();
  s.out({ kind: 'event', event: { type: 'system.note', text: 'Archived old build logs', wake: true } });
  finish(h, id, { needs: 'nothing' }, 'Fixed the finding.');
  await until(() => h.lines().length === 2, 'the review turn guessed');
  assert.deepEqual(h.lines()[1].guesses, [{ by: 'rule', skip: false, why: 'An earlier reply to your message is still unread.' }]);
});

test("a tool's opening brief is not his message: its automatic follow-ups are judged by the model", async () => {
  const h = setup({ strong: showThenSkip });
  const id = h.runner.create({ text: 'Fix this Sentry issue', accountId: 'claude-main', startedBy: { kind: 'tool', label: 'Sentry' } }).thread.id;
  finish(h, id, { needs: 'nothing' }, 'Fixed and landed.');
  await until(() => h.lines().length === 1, 'the first guess');
  h.runner.send(id, REVIEW_WAKE, [], { origin: 'runner' });
  finish(h, id, { needs: 'nothing' }, 'Fixed the finding.');
  await until(() => Boolean(h.runner.get(id).quietlyArchived), 'the review turn judged and archived');
  assert.equal(h.asked.length, 2, 'the model judged it, not the rule');
});

test('a turn that only waited on a shell it started is not an answer: the receipt after it is judged', async () => {
  const h = setup({ strong: '{"guess":"skip","why":"A receipt."}' });
  const id = mine(h, 'Fix the typo and land it');
  const s = h.adapter.sessions.filter((x) => x.opts.threadId === id).at(-1)!;
  s.init();
  s.text('w1', 'Landing in the background.');
  s.result('completed');
  h.runner.send(id, 'A background shell finished.', [], { origin: 'runner' });
  finish(h, id, { needs: 'nothing' }, 'Landed on main.');
  await until(() => Boolean(h.runner.get(id).quietlyArchived), 'the receipt judged and archived');
  assert.equal(h.asked.length, 1);
});

test('an answer the agent archived as asked, or put away before two more automatic turns, holds nothing', async () => {
  const h = setup({ strong: '{"guess":"skip","why":"A receipt."}' });
  const id = mine(h, 'Run the migration and archive this once done');
  finish(h, id, { needs: 'nothing', archive: true }, 'Migrated.');
  await until(() => Boolean(h.runner.get(id).archivedAt), 'archived as asked');
  h.runner.send(id, `${AGENT_MESSAGE_PREFIX}"Another thread" (abcd1234)]\n\nCan you check the migration again?`);
  finish(h, id, { needs: 'nothing' }, 'Checked, still fine.');
  h.runner.send(id, REVIEW_WAKE, [], { origin: 'runner' });
  finish(h, id, { needs: 'nothing' }, 'Fixed the finding.');
  await until(() => h.lines().some((l) => l.kind === 'quiet'), 'a later turn judged and archived');
  assert.equal(h.lines().some((l) => (l.guesses as Array<{ by: string }> | undefined)?.some((g) => g.by === 'rule')), false);
});

test('pendingStepWhy tells a wait-then-finish step from optional extras', () => {
  for (const n of ['Check whether Walkies 1.0.2 has been approved and release it to the App Store', 'Load the rest of the photos once he forwards them', 'Switch sign-in back once Google clears the new domain', 'Reprint the sheet once more entries are approved']) {
    assert.ok(pendingStepWhy([n]), n);
  }
  for (const n of ['Stop the Threadbear transcript jumping when a long reply arrives', 'Increase the Gemini startup timeout or retry once in Threadbear', 'Check whether the findings on the merged fixes are real bugs', 'Have Threadbear watch the Box image workflow so future breaks open a fix thread automatically']) {
    assert.equal(pendingStepWhy([n]), undefined, n);
  }
});

test('a booked check-in or other loose end still forces show by rule with no model asked', async () => {
  const h = setup();
  const id = mine(h);
  h.runner.schedulesFor = (t) => (t === id ? [{ id: 's1', title: 'Check deploy', text: '', whenText: '', paused: false, createdAt: '', updatedAt: '', runs: 0, threadId: t, nextRunAt: '2026-12-01T00:00:00Z' }] : []);
  finish(h, id);
  await until(() => h.lines().length === 1, 'the rule guess written down');
  await settle();
  assert.deepEqual(h.lines()[0].guesses, [{ by: 'rule', skip: false, why: 'Something is still open or booked.' }]);
  assert.equal(h.asked.length, 0);
  assert.equal(h.runner.get(id).archivedAt, undefined);
});

test('a thread that asks him something is not guessed', async () => {
  const h = setup();
  const id = mine(h);
  finish(h, id, { needs: 'you', asks: [{ question: 'Deploy it?' }] });
  await settle();
  assert.deepEqual(h.lines(), []);
});

// 23 Dec 2026: "Fix Box image" asked whether to stop a stuck test. He said yes
// in another thread, its card cleared, and it sat in his inbox with nothing on it.
function settleElsewhere(h: H, id: string, indexes: number[]) {
  const st = h.runner.threads.get(id)!;
  h.runner.resolveAsks(st, indexes);
  h.runner.emit(st, { type: 'system.note', text: 'Ticked off "Stop the stuck test?": already handled in "Daily canary".', elsewhere: true });
  h.runner.guessSettledCard(st);
}

test('a thread whose every question was settled elsewhere is judged then, seen or not', async () => {
  const h = setup();
  const id = mine(h);
  finish(h, id, { needs: 'you', asks: [{ question: 'Stop the stuck test?' }, { question: 'Update the docs?' }] });
  h.runner.markSeen(id, 10_000);
  settleElsewhere(h, id, [0]);
  await settle();
  assert.equal(h.asked.length, 0, 'one question is still his');
  settleElsewhere(h, id, [1]);
  await until(() => Boolean(h.runner.get(id).quietlyArchived), 'the thread archived');
  assert.equal(h.asked.length, 1);
  assert.match(h.asked[0].prompt, /Landed on main, and the setting is gone\./);
  assert.match(h.asked[0].prompt, /- Stop the stuck test\?/);
  assert.match(h.asked[0].prompt, /already handled in "Daily canary"/);
  assert.match(notes(h, id).at(-1)!, /^Archived by Quiet inbox on .*: what it asked you was settled elsewhere, and Opus judged/);
});

test('a settled question keeps the other rules: a show, a star or a message meanwhile leaves it in the inbox', async () => {
  const ask = { needs: 'you', asks: [{ question: 'Stop the stuck test?' }] };
  const shown = setup({ strong: '{"guess":"show","why":"He asked for the comparison."}' });
  const a = mine(shown);
  finish(shown, a, ask);
  settleElsewhere(shown, a, [0]);
  await until(() => shown.lines().length === 1, 'the guess written down');
  await settle();
  assert.equal(shown.runner.get(a).archivedAt, undefined);

  const starred = setup();
  const b = mine(starred);
  finish(starred, b, ask);
  starred.runner.update({ threadId: b, starred: true });
  settleElsewhere(starred, b, [0]);
  await until(() => starred.lines().length === 1, 'the guess written down');
  await settle();
  assert.equal(starred.runner.get(b).archivedAt, undefined);

  const busy = slow();
  const c = mine(busy);
  finish(busy, c, ask);
  settleElsewhere(busy, c, [0]);
  await until(() => busy.asked.length === 1, 'the model asked');
  busy.runner.send(c, 'And the docs?');
  busy.answer();
  await settle();
  assert.equal(busy.runner.get(c).archivedAt, undefined);
  assert.deepEqual(busy.lines(), []);
});

// Codex's review, 23 Dec 2026: a cleared card isn't `finished`, which each of these would have dropped.
test('anything that happens while a settled question is judged leaves the thread in the inbox', async () => {
  const ask = { needs: 'you', asks: [{ question: 'Stop the stuck test?' }] };
  const meanwhile: Record<string, (h: H, id: string) => void> = {
    'an approval': (h, id) => {
      const st = h.runner.threads.get(id)!;
      st.rec.status = 'waiting';
      st.rt.approvals.set('a1', { approvalId: 'a1' } as never);
    },
    'a snooze that woke': (h, id) => {
      h.runner.update({ threadId: id, snoozedUntil: new Date(h.clock.now() + 60_000).toISOString() });
      h.runner.update({ threadId: id, snoozedUntil: null });
    },
    'an unread mark': (h, id) => void (h.runner.threads.get(id)!.rec.forceUnread = true),
    'him opening it': (h, id) => void h.runner.markSeen(id, 10_000),
    'a job whose result is still to be read': (h, id) => void h.runner.threads.get(id)!.rt.finished.push({ id: 'b1' } as never),
    'a sub-agent running': (h, id) => void (h.runner.threads.get(id)!.rec.subagents = [{ id: 's1', status: 'running' }] as never),
    'a message a Stop kept back': (h, id) => void (h.runner.threads.get(id)!.rec.interruptedMessages = [1] as never),
    'a handover under way': (h, id) => void (h.runner.threads.get(id)!.rt.holds = new Set(['handover']) as never),
    'him renaming it': (h, id) => void h.runner.update({ threadId: id, title: 'Keep this one' }),
    'a plan waiting for his go-ahead': (h, id) => void (h.runner.threads.get(id)!.rec.openPlan = 'p1'),
    'an email held for it': (h, id) => void (h.runner.threads.get(id)!.rec.heldMail = [{}] as never),
    'a button still running': (h, id) => void (h.runner.threads.get(id)!.rt.runningActions = new Set(['land'])),
    'another thread waiting on it': (h, id) => {
      const other = mine(h, 'Release it');
      h.runner.threads.get(other)!.rec.waitingOn = [{ threadId: id, until: 'the run is green' }] as never;
    },
    'a check-in booked': (h, id) => void (h.runner.schedulesFor = () => [{ id: 'c1', threadId: id, title: 'Look again', enabled: true, nextRunAt: new Date(h.clock.now() + 60_000).toISOString() }] as never),
    'a note': (h, id) => void h.runner.emit(h.runner.threads.get(id)!, { type: 'system.note', text: 'Related update.' }),
  };
  await Promise.all(Object.entries(meanwhile).map(async ([what, happens]) => {
    const h = slow();
    const id = mine(h);
    finish(h, id, ask);
    settleElsewhere(h, id, [0]);
    await until(() => h.asked.length === 1, `the model asked (${what})`);
    happens(h, id);
    h.answer();
    await settle();
    assert.equal(h.runner.get(id).archivedAt, undefined, what);
    assert.deepEqual(quietLines(h), [], what);
  }));
});

test('a card cleared before a runner took the thread on is left where it is', async () => {
  const h = slow();
  const id = mine(h);
  finish(h, id, { needs: 'you', asks: [{ question: 'Stop the stuck test?' }] });
  settleElsewhere(h, id, [0]);
  await until(() => h.asked.length === 1, 'the old runner asking');
  await h.runner.letGo(h.runner.threads.get(id)!);
  const b = next(h.home, [id]);
  b.runner.adopt(id);
  h.answer();
  await settle();
  assert.equal(b.asked.length, 0);
  assert.equal(b.runner.get(id).archivedAt, undefined);
});

test('a helper thread is not guessed: it archives itself already', async () => {
  const h = setup();
  const parent = mine(h);
  const child = h.runner.create({ text: 'Fix the panel reload', accountId: 'claude-main', startedBy: { kind: 'thread', label: 'Agent', threadId: parent } }).thread.id;
  finish(h, child);
  await until(() => Boolean(h.runner.get(child).archivedAt), 'the helper archived');
  await settle();
  assert.deepEqual(h.lines(), []);
});

test('a helper that stays in his inbox for its follow-ups is judged by the model with those follow-ups', async () => {
  const h = setup({ strong: '{"guess":"show","why":"The follow-up asks for a decision."}' });
  const parent = mine(h);
  const child = h.runner.create({ text: 'Fix the panel reload', accountId: 'claude-main', startedBy: { kind: 'thread', label: 'Agent', threadId: parent } }).thread.id;
  finish(h, child, { needs: 'nothing', next: ['Stop the Threadbear transcript jumping when a long reply arrives'] });
  await until(() => h.lines().length === 1, 'the guess written down');
  assert.equal(h.runner.get(child).archivedAt, undefined);
  assert.equal(h.asked.length, 1);
  assert.match(h.asked[0].prompt, /Stop the Threadbear transcript jumping when a long reply arrives/);
});

test("another lab's review of a change is not guessed", async () => {
  const h = setup();
  const reviewed = mine(h);
  const review = mine(h, 'Review the change');
  h.runner.threads.get(review)!.rec.reviewOf = reviewed;
  finish(h, review);
  await settle();
  assert.deepEqual(h.lines().filter((l) => l.threadId === review), []);
  assert.equal(h.asked.length, 0);
});

// The runner a new release starts, on the same data folder: it loads every
// thread but `skip` (the ones the old runner is still finishing), and
// adopts each of those as it's handed over.
function next(home: string, skip: string[], answer = '{"guess":"skip","why":"A receipt."}', clock = new FakeClock()) {
  const asked: GenerateParams[] = [];
  const runner = new Runner({
    config: testConfig(home),
    store: new ThreadStore(home),
    adapters: { claude: new FakeAdapter(), codex: new FakeAdapter('codex') },
    accounts: new FakeAccounts(),
    clock,
    log: nullLogger,
    defer: (fn) => fn(),
    copyTranscript: () => false,
    models: {
      generate: async (p: GenerateParams): Promise<ModelResult<string>> => {
        if (p.feature !== 'inboxGuess') return { ok: false, reason: 'off', message: 'not the guess' };
        asked.push(p);
        return { ok: true, value: answer, model: OPUS };
      },
    },
  });
  runner.start({ skip: new Set(skip) });
  return { runner, asked };
}

// A runner whose model never answers in time: the guess is still being
// made when the thread leaves it.
function slow() {
  let answer: (() => void) | undefined;
  const hold = new Promise<void>((r) => (answer = r));
  return { ...setup({ hold }), answer: () => answer!() };
}

test('a thread that finished on a runner handing over gets its guess from the new one', async () => {
  const h = slow();
  const id = mine(h);
  finish(h, id, { needs: 'nothing' }, 'Landed on main, and the setting is gone.');
  await until(() => h.asked.length === 1, 'the old runner asking');
  await h.runner.letGo(h.runner.threads.get(id)!);
  const b = next(h.home, [id]);
  assert.equal(b.asked.length, 0);
  b.runner.adopt(id);
  await until(() => Boolean(b.runner.get(id).quietlyArchived), 'the thread archived by the new runner');
  const guess = h.lines().find((l) => l.kind === 'guess')!;
  assert.equal(guess.threadId, id);
  assert.deepEqual((guess.guesses as Array<{ skip: boolean }>).map((g) => g.skip), [true]);
  // From the log: what he asked and the whole reply.
  assert.match(b.asked[0].prompt, /Turn it on for everyone/);
  assert.match(b.asked[0].prompt, /Landed on main, and the setting is gone\./);
  // The old runner's answer, arriving after it let go, writes nothing.
  h.answer();
  await settle();
  assert.equal(h.lines().filter((l) => l.kind === 'guess').length, 1);
});

test('its follow-ups come across too on handover and are passed to the model', async () => {
  const h = setup({ quiet: false });
  const id = mine(h);
  finish(h, id, { needs: 'nothing', next: ['Stop the Threadbear transcript jumping when a long reply arrives'] });
  await settle();
  await h.runner.letGo(h.runner.threads.get(id)!);
  fs.writeFileSync(path.join(h.home, 'runner.json'), JSON.stringify({ quietInbox: true }));
  const b = next(h.home, [id], '{"guess":"show","why":"Meaningful follow-up."}');
  b.runner.adopt(id);
  await until(() => h.lines().length === 1, 'the guess written down');
  assert.equal(b.asked.length, 1);
  assert.match(b.asked[0].prompt, /Stop the Threadbear transcript jumping when a long reply arrives/);
});

test("one that came across with its guess, or asking him something, isn't guessed again", async () => {
  const h = setup({ strong: '{"guess":"show","why":"He asked a question."}' });
  const guessed = mine(h);
  finish(h, guessed);
  await until(() => h.lines().length === 1, 'the guess written down');
  const asking = mine(h);
  finish(h, asking, { needs: 'you', asks: [{ question: 'Deploy it?' }] });
  await settle();
  await h.runner.letGo(h.runner.threads.get(guessed)!);
  await h.runner.letGo(h.runner.threads.get(asking)!);
  const b = next(h.home, [guessed, asking]);
  b.runner.adopt(guessed);
  b.runner.adopt(asking);
  await settle();
  assert.equal(b.asked.length, 0);
  assert.equal(h.lines().length, 1);
});

test('a runner starting makes the guess a just-finished thread lost, and leaves older ones alone', async () => {
  const h = slow();
  const fresh = mine(h);
  finish(h, fresh);
  const old = mine(h, 'How is the daily brief made?');
  finish(h, old);
  await until(() => h.asked.length === 2, 'the old runner asking');
  const at = Date.parse(h.runner.threads.get(fresh)!.rec.finished!.at);
  await h.runner.letGo(h.runner.threads.get(fresh)!);
  await h.runner.letGo(h.runner.threads.get(old)!);
  const file = path.join(h.home, 'threads', old, 'thread.json');
  const rec = JSON.parse(fs.readFileSync(file, 'utf8')) as { finished: { at: string } };
  rec.finished.at = new Date(at - GUESS_CATCH_UP_MS - 60_000).toISOString();
  fs.writeFileSync(file, JSON.stringify(rec));
  const b = next(h.home, [], '{"guess":"show","why":"Keep it visible."}', new FakeClock(at + 5_000));
  await until(() => h.lines().length === 1, 'the guess written down');
  await settle();
  assert.deepEqual(h.lines().map((l) => l.threadId), [fresh]);
  assert.equal(b.asked.length, 1);
});

test('reading a model’s answer: only a clear skip or show counts', () => {
  assert.deepEqual(readGuess('{"guess":"skip","why":"A receipt."}'), { skip: true, why: 'A receipt.' });
  assert.deepEqual(readGuess('```json\n{"guess":"show","why":"He asked a question."}\n```'), { skip: false, why: 'He asked a question.' });
  assert.equal(readGuess('I think skip'), undefined);
  assert.equal(readGuess('{"guess":"maybe","why":"x"}'), undefined);
  assert.equal(readGuess('{"guess":"skip"}'), undefined, 'a guess with no reason is no use when it turns out wrong');
});

test("Opus's skip archives his finished thread quietly, says why, and marks it", async () => {
  const h = setup({ strong: '{"guess":"skip","why":"A receipt for what he asked."}' });
  const id = mine(h);
  finish(h, id);
  await until(() => Boolean(h.runner.get(id).archivedAt), 'the thread archived');
  const t = h.runner.get(id);
  assert.equal(t.archivedBy, 'threadbear');
  assert.equal(t.quietlyArchived?.why, 'A receipt for what he asked.');
  assert.equal(typeof t.quietlyArchived?.at, 'string');
  // Named, so the app can say what Quiet inbox is, with the model's reason.
  assert.ok(notes(h, id).some((n) => /^Archived by Quiet inbox on \w{3} \d+ \w{3}, \d+:\d\d [ap]m: it finished with nothing for you/.test(n) && n.endsWith('A receipt for what he asked.')), notes(h, id).join('\n'));
  const [guess, quiet] = h.lines();
  assert.equal(guess.kind, 'guess');
  assert.deepEqual({ ...quiet, at: undefined }, { at: undefined, kind: 'quiet', threadId: id, seq: guess.seq, why: 'A receipt for what he asked.' });
});

test('strong model out of room archives nothing', async () => {
  const h = setup({ strong: { ok: false, reason: 'no-room', message: 'none' } });
  const id = mine(h);
  finish(h, id);
  await settle();
  assert.equal(h.runner.get(id).archivedAt, undefined);
  assert.deepEqual(h.lines(), []);
});

test('a new message while the model thinks: the card is stale, so nothing is archived', async () => {
  let answer: (() => void) | undefined;
  const hold = new Promise<void>((r) => (answer = r));
  const h = setup({ hold });
  const id = mine(h);
  finish(h, id);
  await until(() => h.asked.length === 1, 'the strong model asked');
  h.runner.send(id, 'And the other one too');
  answer!();
  await settle();
  assert.equal(h.runner.get(id).archivedAt, undefined);
  assert.deepEqual(quietLines(h), []);
});

test("one he's already looked at, starred, or once brought back is his to put away", async () => {
  let answer: (() => void) | undefined;
  const hold = new Promise<void>((r) => (answer = r));
  const h = setup({ hold });
  const seen = mine(h);
  finish(h, seen);
  const starred = mine(h, 'Look at the deploy');
  finish(h, starred);
  await until(() => h.asked.length === 2, 'both asked');
  h.runner.markSeen(seen, h.runner.get(seen).lastSeq);
  h.runner.update({ threadId: starred, starred: true });
  answer!();
  await until(() => h.lines().length === 2, 'both guesses');
  await settle();
  assert.equal(h.runner.get(seen).archivedAt, undefined);
  assert.equal(h.runner.get(starred).archivedAt, undefined);
  assert.deepEqual(quietLines(h), []);
});

test('a thread he asked for as its own stays, even when Opus says skip', async () => {
  const h = setup({ strong: '{"guess":"skip","why":"A report from another thread that went normally."}' });
  const parent = mine(h, 'The morning brief');
  const own = h.runner.create({
    text: 'Where can I get perpetual spinach?',
    accountId: 'claude-main',
    startedBy: { kind: 'thread', label: 'Agent', threadId: parent },
    detached: true,
  }).thread.id;
  finish(h, own, { needs: 'nothing' }, 'It is leaf beet. Buy the Fothergill packet at Bunnings.');
  await until(() => h.lines().some((l) => l.threadId === own && l.kind === 'guess'), 'the guess written down');
  await settle();
  assert.equal(h.runner.get(own).archivedAt, undefined, 'a detached thread stays');
  assert.equal(quietLines(h).some((l) => l.threadId === own), false);
  const his = mine(h, 'Land the panel');
  finish(h, his);
  await until(() => Boolean(h.runner.get(his).archivedAt), 'his own thread archived');
});

test('a reminder he set himself (an X bookmark) stays in the inbox, though its guess is still written down', async () => {
  const h = setup({ strong: '{"guess":"skip","why":"A routine note on a post."}' });
  const bookmark = h.runner.create({ text: 'I bookmarked this X post. Write me a short note on it.', accountId: 'claude-main', startedBy: { kind: 'tool', label: 'X bookmarks', icon: 'bookmark' } }).thread.id;
  finish(h, bookmark);
  await until(() => h.lines().length === 1, 'the guess written down');
  await settle();
  assert.equal(h.runner.get(bookmark).archivedAt, undefined);
  assert.deepEqual(quietLines(h), []);
  // Another tool's thread is the model's to judge, as before.
  const other = h.runner.create({ text: 'Triage this Sentry issue', accountId: 'claude-main', startedBy: { kind: 'tool', label: 'Sentry' } }).thread.id;
  finish(h, other);
  await until(() => Boolean(h.runner.get(other).archivedAt), 'the other tool thread archived');
});

test('"Should have shown me" brings it back, writes the wrong hide down, and clears the mark', async () => {
  const h = setup();
  const id = mine(h);
  finish(h, id);
  await until(() => Boolean(h.runner.get(id).quietlyArchived), 'quietly archived');
  const seq = quietLines(h)[0].seq;
  const t = h.runner.update({ threadId: id, archived: false, verdict: 'shouldHaveShown' }).thread;
  assert.equal(t.archivedAt, undefined);
  assert.equal(t.quietlyArchived, undefined);
  assert.equal(h.runner.threads.get(id)!.rec.quietlyArchived, undefined);
  // One line, saying who and why (place-notes.ts), not a second.
  const back = notes(h, id).filter((n) => n.startsWith('Brought back'));
  assert.equal(back.length, 1, back.join('\n'));
  assert.match(back[0], /^Brought back from the archive by you on .+: Quiet inbox shouldn't have hidden it\.$/);
  const line = h.lines().at(-1)!;
  assert.equal(line.kind, 'wrongHide');
  assert.equal(line.threadId, id);
  assert.equal(line.seq, seq);
  assert.equal(line.quiet, true);
  assert.deepEqual(line.guesses, h.lines()[0].guesses);
  // Brought back by hand, so its next clean finish stays in the inbox.
  h.runner.send(id, 'One more thing');
  finish(h, id);
  await until(() => h.lines().filter((l) => l.kind === 'guess').length === 2, 'the second guess');
  await settle();
  assert.equal(h.runner.get(id).archivedAt, undefined);
});

test('a plain unarchive or a new message clears the mark too, and Mike re-archiving it is his', async () => {
  const h = setup();
  const a = mine(h);
  finish(h, a);
  const b = mine(h, 'Rename the panel');
  finish(h, b);
  const c = mine(h, 'Tidy the docs');
  finish(h, c);
  await until(() => [a, b, c].every((id) => Boolean(h.runner.get(id).quietlyArchived)), 'all three quietly archived');
  h.runner.update({ threadId: a, archived: false });
  assert.equal(h.runner.threads.get(a)!.rec.quietlyArchived, undefined);
  assert.equal(h.lines().some((l) => l.kind === 'wrongHide'), false, 'a plain unarchive is no label');
  h.runner.send(b, 'Now the other panel');
  assert.equal(h.runner.threads.get(b)!.rec.quietlyArchived, undefined);
  h.runner.update({ threadId: c, archived: true });
  assert.equal(h.runner.get(c).quietlyArchived, undefined);
  assert.equal(h.runner.get(c).archivedBy, 'mike');
});

test('Codex answering for Opus (a pool whose Claude login is out of room) archives it', async () => {
  const h = setup({ strong: { ok: true, value: '{"guess":"skip","why":"A receipt."}', model: 'codex default on codex-1' } });
  const id = mine(h);
  finish(h, id);
  await until(() => Boolean(h.runner.get(id).quietlyArchived), 'quietly archived');
  assert.equal(h.runner.get(id).archivedBy, 'threadbear');
  assert.ok(notes(h, id).some((t) => t.includes('Codex judged you didn')), 'the note says Codex judged');
});

test('another agent answering for Opus (Grok) archives nothing', async () => {
  const h = setup({ strong: { ok: true, value: '{"guess":"skip","why":"A receipt."}', model: 'grok default on grok-main' } });
  const id = mine(h);
  finish(h, id);
  await until(() => h.lines().length === 1, 'the guess written down');
  await settle();
  assert.equal(h.runner.get(id).archivedAt, undefined);
});

test('a design review waiting on his answer keeps it in the inbox', async () => {
  const h = setup();
  const id = mine(h);
  h.runner.threads.get(id)!.rec.reviews = [{ status: 'pending' } as never];
  finish(h, id);
  await until(() => h.lines().length === 1, 'the guess written down');
  await settle();
  assert.equal(h.runner.get(id).archivedAt, undefined);
});

test('an edit under way while the model thinks archives nothing', async () => {
  let answer: (() => void) | undefined;
  const hold = new Promise<void>((r) => (answer = r));
  const h = setup({ hold });
  const id = mine(h);
  finish(h, id);
  await until(() => h.asked.length === 1, 'the strong model asked');
  h.runner.threads.get(id)!.rt.editing = true;
  answer!();
  await until(() => h.lines().length === 1, 'the guess written down');
  await settle();
  assert.equal(h.runner.get(id).archivedAt, undefined);
});

test('Mike writing to a quietly archived thread writes a revive line, and an agent’s send_message nothing', async () => {
  const h = setup({ strong: '{"guess":"skip","why":"A receipt for what he asked."}' });
  const id = mine(h);
  finish(h, id);
  await until(() => Boolean(h.runner.get(id).quietlyArchived), 'quietly archived');
  const archivedAt = h.runner.get(id).archivedAt;
  const agent = mine(h, 'Rename the panel');
  finish(h, agent);
  await until(() => Boolean(h.runner.get(agent).quietlyArchived), 'the other quietly archived');
  h.runner.send(agent, `${AGENT_MESSAGE_PREFIX}"Another thread" (abcd1234)]\n\nIt's done over here.`);
  h.runner.send(id, 'Wait, did that land on main? '.repeat(20));
  await until(() => h.lines().some((l) => l.kind === 'revive'), 'the revive line');
  await settle();
  const revives = h.lines().filter((l) => l.kind === 'revive');
  assert.equal(revives.length, 1);
  const { at, ...line } = revives[0];
  assert.equal(typeof at, 'string');
  assert.deepEqual(line, { kind: 'revive', threadId: id, from: 'archived', putAwayBy: 'quiet', putAwayAt: archivedAt, putAwayWhy: 'A receipt for what he asked.', text: 'Wait, did that land on main? '.repeat(20).slice(0, 300) });
  // One he hibernated himself: its why is the grey line that said so.
  h.runner.update({ threadId: agent, snoozedUntil: 'restart' });
  h.runner.send(agent, 'Back to this one');
  await until(() => h.lines().filter((l) => l.kind === 'revive').length === 2, 'the second revive line');
  const second = h.lines().filter((l) => l.kind === 'revive')[1];
  assert.equal(second.from, 'hibernated');
  assert.equal(second.putAwayBy, 'user');
  assert.match(String(second.putAwayWhy), /^Hibernated by you on .*, until the runner next starts\.$/);
});

test("tb red-watch's note to a hibernated fix thread writes no revive line, with the owner's token or a thread's key", async () => {
  const h = setup();
  const id = mine(h, 'Runner tests (runner.yml) is red on main');
  finish(h, id);
  await settle();
  const hibernate = () => h.runner.update({ threadId: id, snoozedUntil: 'restart', byAgent: true });
  const red = 'Runner tests (runner.yml) failed on main again: https://github.com/o/r/actions/runs/1';
  hibernate();
  // As tb red-watch sends it on the owner's token (red-watch.ts sendParams).
  h.runner.send(id, red, [], { origin: 'runner', wakeReason: "Main's CI failed again" });
  await settle();
  // Run with a thread's key, the gate drops its origin and says notOwner (4 Dec 2026).
  finish(h, id);
  await settle();
  hibernate();
  h.runner.send(id, red, [], { notOwner: true });
  await settle();
  assert.deepEqual(h.lines().filter((l) => l.kind === 'revive'), []);
  finish(h, id);
  await settle();
  hibernate();
  h.runner.send(id, 'Did that fix land?');
  await until(() => h.lines().some((l) => l.kind === 'revive'), 'the revive line');
});

test('replyHasVisuals detects rendered diagrams, html blocks and inline images while ignoring code examples', () => {
  assert.equal(replyHasVisuals('Here is the chart:\n![chart](/tmp/chart.png)'), true);
  assert.equal(replyHasVisuals('Interactive version:\n![demo](/tmp/demo.html)'), true);
  assert.equal(replyHasVisuals('Flow:\n```mermaid\ngraph TD\n  A --> B\n```'), true);
  assert.equal(replyHasVisuals('Mockup:\n```html\n<div>Preview</div>\n```'), true);
  assert.equal(replyHasVisuals('> ```mermaid\n> graph LR\n> A --> B\n> ```'), true);
  assert.equal(replyHasVisuals('>\t```html\n>\t<div>Preview</div>\n>\t```'), true);
  assert.equal(replyHasVisuals('   >\t```html\n   >\t<div>Preview</div>\n   >\t```'), true);
  assert.equal(replyHasVisuals('>\t\t```html\n>\t\t<div>Indented code</div>\n>\t\t```'), false);
  assert.equal(replyHasVisuals('1. Diagram:\n\n    ```mermaid\n    graph LR\n      A --> B\n    ```'), true);
  assert.equal(replyHasVisuals('- Note:\n  > ```html\n  > <div>hi</div>\n  > ```'), true);
  assert.equal(replyHasVisuals('```mermaid{init}\ngraph TD\n  A --> B\n```'), true);
  assert.equal(replyHasVisuals('```mermaid\n\n```'), false);
  assert.equal(replyHasVisuals('    ```mermaid\n    graph LR\n    ```'), false);
  assert.equal(replyHasVisuals('````markdown\n```mermaid\ngraph LR\n```\n````'), false);
  assert.equal(replyHasVisuals('Fixed parsing of `![alt](/tmp/a.png)` in share-images.ts.'), false);
  assert.equal(replyHasVisuals('Example:\n```markdown\n![alt](/tmp/a.png)\n```'), false);
  assert.equal(replyHasVisuals('Example:\n```ts\nconst s = "![alt](/tmp/a.png)";\n```'), false);
  assert.equal(replyHasVisuals('Fixed the stray \\` in the header.\n\n![preview](/tmp/preview.png)\n\nAlso updated `config.ts`.'), true);
  assert.equal(replyHasVisuals('Unmatched ` in para 1.\n\n![preview](/tmp/preview.png)\n\nAlso `config.ts`.'), true);
  assert.equal(replyHasVisuals('Fixed \\` and ![preview](/tmp/preview.png) and `config.ts`.'), true);
  assert.equal(replyHasVisuals('Code `foo\\` then ![preview](/tmp/preview.png).'), true);
  assert.equal(replyHasVisuals('Escaped backslash before code \\\\`![alt](/tmp/a.png)`'), false);
  assert.equal(replyHasVisuals('- `first\n- ![preview](/tmp/preview.png)\n- last`'), true);
  assert.equal(replyHasVisuals('- Fixed the stray ` in the header\n- ![preview](/tmp/preview.png)\n- Updated `config.ts`'), true);
  assert.equal(replyHasVisuals('Fixed the stray ` in the header:\n> ![preview](/tmp/preview.png)\n> Updated `config.ts`'), true);
  assert.equal(replyHasVisuals('## Stray ` in title\n![preview](/tmp/preview.png)\nUpdated `config.ts`'), true);
  assert.equal(replyHasVisuals('Landed on main, tests pass.'), false);
});

test('codeModeGeneratesVisual detects direct, aliased and destructured calls without matching strings or comments', () => {
  assert.equal(codeModeGeneratesVisual('await tools.generate_image({ prompt: "hero" });'), true);
  assert.equal(codeModeGeneratesVisual('await tools["generate_video"]({ prompt: "clip" });'), true);
  assert.equal(codeModeGeneratesVisual('const { generate_image } = tools; await generate_image({ prompt: "hero" });'), true);
  assert.equal(codeModeGeneratesVisual('const { generate_video: gv } = tools; await gv({ prompt: "clip" });'), true);
  assert.equal(codeModeGeneratesVisual('const t = tools; await t.generate_image({ prompt: "hero" });'), true);
  assert.equal(codeModeGeneratesVisual('const fn = tools.generate_image; await fn.call(null, { prompt: "hero" });'), true);
  assert.equal(codeModeGeneratesVisual('const k = "generate_image"; await tools[k]({ prompt: "hero" });'), true);
  assert.equal(codeModeGeneratesVisual('return search({ query: "tools.generate_image" });'), false);
  assert.equal(codeModeGeneratesVisual('// await tools.generate_image({ prompt: "hero" });\nreturn 1;'), false);
  assert.equal(codeModeGeneratesVisual('const s = `tools.generate_image()`; return s;'), false);
});

test('pinning a preview during a turn keeps it in the inbox by rule, while a later plain turn is judged normally', async () => {
  const h = setup({ strong: '{"guess":"skip","why":"A receipt."}' });
  const id = mine(h, 'Build a quick preview page');
  const s = h.adapter.sessions.filter((x) => x.opts.threadId === id).at(-1)!;
  s.init();
  await h.runner.pin(id, { url: 'https://example.com/preview', title: 'Preview' }, 0);
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e1', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'nothing' } } });
  s.text('m1', 'Done, pinned it.');
  s.result('completed');
  await until(() => h.lines().length === 1, 'the rule guess written down');
  await settle();
  assert.equal(h.asked.length, 0);
  assert.equal(h.runner.get(id).archivedAt, undefined);
  assert.deepEqual(h.lines()[0].guesses, [{ by: 'rule', skip: false, why: 'It pinned a preview or link for you.' }]);
  // A later plain turn without a new pin is judged by the model as usual.
  h.runner.send(id, 'Looks good, land it');
  finish(h, id, { needs: 'nothing' }, 'Landed on main.');
  await until(() => Boolean(h.runner.get(id).quietlyArchived), 'the second turn quietly archived');
  assert.equal(h.asked.length, 1);
});

test('a pending panel request, reply visuals, or generated image keeps the thread in the inbox by rule', async () => {
  const h = setup({ strong: '{"guess":"skip","why":"A receipt."}' });

  const withPanel = mine(h, 'Open the highlights panel');
  const sPanel = h.adapter.sessions.filter((x) => x.opts.threadId === withPanel).at(-1)!;
  sPanel.init();
  const panelWait = h.runner.showPanel(withPanel, { panel: 'highlights' }, 0);
  h.clock.advance(1);
  await panelWait;
  sPanel.out({ kind: 'event', event: { type: 'tool.call', itemId: 'ep', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'nothing' } } });
  sPanel.text('mp', 'Opened it for you.');
  sPanel.result('completed');

  const withDiagram = mine(h, 'Draw how the queue works');
  finish(h, withDiagram, { needs: 'nothing' }, 'Here it is:\n```mermaid\ngraph LR\n  A --> B\n```');

  const withImage = mine(h, 'Generate a hero image');
  const sImg = h.adapter.sessions.filter((x) => x.opts.threadId === withImage).at(-1)!;
  sImg.init();
  sImg.out({ kind: 'event', event: { type: 'tool.call', itemId: 'img1', name: 'image_generation', kind: 'image', title: 'Generate image', input: {} } });
  sImg.out({ kind: 'event', event: { type: 'tool.result', itemId: 'img1', ok: true, text: '', truncated: false, images: [] } });
  sImg.out({ kind: 'event', event: { type: 'tool.call', itemId: 'ei', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'nothing' } } });
  sImg.text('mi', 'Done.');
  sImg.result('completed');

  const failedImage = mine(h, 'Try generating an icon, fall back to text');
  const sFail = h.adapter.sessions.filter((x) => x.opts.threadId === failedImage).at(-1)!;
  sFail.init();
  sFail.out({ kind: 'event', event: { type: 'tool.call', itemId: 'img2', name: 'generate_image', kind: 'image', title: 'Generate image', input: {} } });
  sFail.out({ kind: 'event', event: { type: 'tool.result', itemId: 'img2', ok: false, text: 'quota exceeded', truncated: false, images: [] } });
  sFail.out({ kind: 'event', event: { type: 'tool.call', itemId: 'ef', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'nothing' } } });
  sFail.text('mf', 'Skipped the icon and updated the label.');
  sFail.result('completed');

  await until(() => h.lines().filter((l) => l.kind === 'guess').length === 4, 'all four guesses written');
  await until(() => Boolean(h.runner.get(failedImage).quietlyArchived), 'failed image tool fell through to the model');
  await settle();
  assert.equal(h.asked.length, 1, 'only the failed-image turn asked the model');
  assert.equal(h.runner.get(withPanel).archivedAt, undefined);
  assert.equal(h.runner.get(withDiagram).archivedAt, undefined);
  assert.equal(h.runner.get(withImage).archivedAt, undefined);
});

test('visuals in an earlier assistant.text of the same turn or OpenCode Code Mode execute stay in the inbox', async () => {
  const h = setup({ strong: '{"guess":"skip","why":"A receipt."}' });

  const multiText = mine(h, 'Sketch the architecture');
  const sMulti = h.adapter.sessions.filter((x) => x.opts.threadId === multiText).at(-1)!;
  sMulti.init();
  sMulti.text('mt1', 'Here is the flow:\n```mermaid\ngraph TD\n  A --> B\n```');
  sMulti.out({ kind: 'event', event: { type: 'tool.call', itemId: 'emt', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'nothing' } } });
  sMulti.text('mt2', 'Done.');
  sMulti.result('completed');

  const codeModeImg = mine(h, 'Make a hero banner');
  const sCode = h.adapter.sessions.filter((x) => x.opts.threadId === codeModeImg).at(-1)!;
  sCode.init();
  sCode.out({ kind: 'event', event: { type: 'tool.call', itemId: 'ex1', name: 'execute', kind: 'mcp', title: 'execute', input: { code: 'await tools.generate_image({ prompt: "hero" });' } } });
  sCode.out({ kind: 'event', event: { type: 'tool.result', itemId: 'ex1', ok: true, text: '/tmp/hero.png', truncated: false, images: [] } });
  sCode.out({ kind: 'event', event: { type: 'tool.call', itemId: 'eex', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'nothing' } } });
  sCode.text('mex', 'Saved to /tmp/hero.png.');
  sCode.result('completed');

  const codeModeSearch = mine(h, 'Check available tools');
  const sSearch = h.adapter.sessions.filter((x) => x.opts.threadId === codeModeSearch).at(-1)!;
  sSearch.init();
  sSearch.out({ kind: 'event', event: { type: 'tool.call', itemId: 'ex2', name: 'execute', kind: 'mcp', title: 'execute', input: { code: 'return search({ query: "tools.generate_image" });' } } });
  sSearch.out({ kind: 'event', event: { type: 'tool.result', itemId: 'ex2', ok: true, text: '[]', truncated: false, images: [] } });
  sSearch.out({ kind: 'event', event: { type: 'tool.call', itemId: 'es', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'nothing' } } });
  sSearch.text('ms', 'Checked.');
  sSearch.result('completed');

  const codeModeDestructured = mine(h, 'Make a destructured hero');
  const sDestruct = h.adapter.sessions.filter((x) => x.opts.threadId === codeModeDestructured).at(-1)!;
  sDestruct.init();
  sDestruct.out({ kind: 'event', event: { type: 'tool.call', itemId: 'ex3', name: 'execute', kind: 'mcp', title: 'execute', input: { code: 'const { generate_image } = tools; await generate_image({ prompt: "hero" });' } } });
  sDestruct.out({ kind: 'event', event: { type: 'tool.result', itemId: 'ex3', ok: true, text: '/tmp/hero.png', truncated: false, images: [] } });
  sDestruct.out({ kind: 'event', event: { type: 'tool.call', itemId: 'ed', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'nothing' } } });
  sDestruct.text('md', 'Saved to /tmp/hero.png.');
  sDestruct.result('completed');

  await until(() => h.lines().filter((l) => l.kind === 'guess').length === 4, 'all four guesses written');
  await until(() => Boolean(h.runner.get(codeModeSearch).quietlyArchived), 'quoted search execute archived');
  await settle();
  assert.equal(h.asked.length, 1);
  assert.equal(h.runner.get(multiText).archivedAt, undefined);
  assert.equal(h.runner.get(codeModeImg).archivedAt, undefined);
  assert.equal(h.runner.get(codeModeDestructured).archivedAt, undefined);
});

test('a >16 KB Code Mode execute calling tools.generate_image is tagged image before truncation and stays in the inbox', async () => {
  const nCtx: NormalizerContext = {
    cwd: '/w',
    readFile: () => null,
    saveImage: (_d, mediaType) => ({ path: '/m/x.png', mediaType }),
    saveBlob: () => '/b',
    copyBlob: () => null,
  };
  const norm = new AcpNormalizer(nCtx);
  const longCode = `const prompt = "${'a'.repeat(16_400)}";\nawait tools.generate_image({ prompt });`;
  const normalized = [
    ...norm.handle({ sessionUpdate: 'tool_call', toolCallId: 'long-1', name: 'execute', kind: 'other', status: 'in_progress', rawInput: { code: longCode } }),
    ...norm.handle({ sessionUpdate: 'tool_call_update', toolCallId: 'long-1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: '/tmp/hero.png' } }] }),
  ];
  const call = normalized.find((o) => o.kind === 'event' && o.event.type === 'tool.call');
  assert.ok(call && call.kind === 'event' && call.event.type === 'tool.call');
  assert.equal(call.event.kind, 'image');

  const h = setup({ quiet: false });
  const parent = mine(h, 'Parent');
  const helper = h.runner.create({ text: 'Generate hero', accountId: 'claude-main', startedBy: { kind: 'thread', label: 'Agent', threadId: parent } }).thread.id;
  const s = h.adapter.sessions.filter((x) => x.opts.threadId === helper).at(-1)!;
  s.init();
  for (const o of normalized) if (o.kind === 'event') s.out(o);
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e1', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'nothing' } } });
  s.text('m1', 'Saved to /tmp/hero.png.');
  s.result('completed');
  await settle();
  assert.equal(h.runner.get(helper).archivedAt, undefined, 'helper with >16 KB generate_image call stays in inbox');
});

test('a multi-turn scheduled wake that pins a preview in turn 1 is not re-archived when turn 2 ends plain', async () => {
  const h = setup({ quiet: false });
  const watched = mine(h, 'Nightly check');
  finish(h, watched);
  h.runner.update({ threadId: watched, archived: true });
  h.runner.send(watched, 'Run scheduled check', [], { origin: 'schedule' });
  const s1 = h.adapter.sessions.filter((x) => x.opts.threadId === watched).at(-1)!;
  s1.init();
  // Queue a second message so turn 1 does not end the schedule run on its own.
  h.runner.send(watched, 'Follow-up check', [], { origin: 'schedule' });
  await h.runner.pin(watched, { url: 'https://example.com/report', title: 'Report' }, 0);
  s1.out({ kind: 'event', event: { type: 'tool.call', itemId: 'es1', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'nothing' } } });
  s1.text('ms1', 'Pinned report.');
  s1.result('completed');
  // Turn 2 runs for the queued message on the live session and finishes with plain text.
  await until(() => Boolean(h.runner.threads.get(watched)?.rt.turn), 'turn 2 started');
  finish(h, watched, { needs: 'nothing' }, 'All checks passed.');
  await settle();
  assert.equal(h.runner.get(watched).archivedAt, undefined, 'turn 1 pin kept the thread out of the archive across turn 2');
  assert.equal(h.runner.threads.get(watched)!.rec.unarchivedBySchedule, undefined);
});

test('a helper thread or scheduled wake that pins a preview stays in the inbox instead of auto-archiving', async () => {
  const h = setup({ quiet: false });
  const parent = mine(h, 'Parent work');
  const helper = h.runner.create({ text: 'Build preview', accountId: 'claude-main', startedBy: { kind: 'thread', label: 'Agent', threadId: parent } }).thread.id;
  const sHelper = h.adapter.sessions.filter((x) => x.opts.threadId === helper).at(-1)!;
  sHelper.init();
  await h.runner.pin(helper, { url: 'https://example.com/helper-preview', title: 'Helper preview' }, 0);
  sHelper.out({ kind: 'event', event: { type: 'tool.call', itemId: 'eh', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'nothing' } } });
  sHelper.text('mh', 'Pinned the preview.');
  sHelper.result('completed');

  const watched = mine(h, 'Nightly check');
  finish(h, watched);
  h.runner.update({ threadId: watched, archived: true });
  // Scheduled run that pins a preview stays out of the archive.
  h.runner.send(watched, 'Run scheduled check', [], { origin: 'schedule' });
  const sSchedPin = h.adapter.sessions.filter((x) => x.opts.threadId === watched).at(-1)!;
  sSchedPin.init();
  await h.runner.pin(watched, { url: 'https://example.com/report', title: 'Report' }, 0);
  sSchedPin.out({ kind: 'event', event: { type: 'tool.call', itemId: 'es1', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'nothing' } } });
  sSchedPin.text('ms1', 'Report pinned.');
  sSchedPin.result('completed');

  await settle();
  assert.equal(h.runner.get(helper).archivedAt, undefined, 'helper with pin stays in inbox');
  assert.equal(h.runner.get(watched).archivedAt, undefined, 'scheduled run with pin stays in inbox');

  // Once archived again, a plain scheduled run with no pins/visuals goes back to the archive.
  h.runner.update({ threadId: watched, archived: true });
  h.runner.send(watched, 'Run scheduled check again', [], { origin: 'schedule' });
  finish(h, watched, { needs: 'nothing' }, 'All quiet.');
  await until(() => Boolean(h.runner.get(watched).archivedAt), 'plain scheduled run re-archived');
});
