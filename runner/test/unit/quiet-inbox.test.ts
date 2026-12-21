// Helper threads with nothing for Alex keep out of his inbox
// (runner/quiet-inbox.ts; docs/protocol/threads.md, "A quiet inbox").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { makeHarness, tmpDir } from '../helpers/fakes.ts';
import { PATIENCE_MS } from '../helpers/patience.ts';
import { SHELL } from '../helpers/platform.ts';

const END_TURN = 'mcp__threadbear__end_turn';

async function until(check: () => boolean, what: string): Promise<void> {
  const end = Date.now() + PATIENCE_MS;
  while (!check()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

// Long enough for a check that was going to act to have acted.
const settle = () => new Promise((r) => setTimeout(r, 150));

function setup(experiments: Record<string, boolean> = {}) {
  const home = tmpDir();
  fs.writeFileSync(path.join(home, 'runner.json'), JSON.stringify({ experiments }));
  return makeHarness(home);
}

type H = ReturnType<typeof setup>;

function finish(h: H, id: string, input: Record<string, unknown> = { needs: 'nothing' }) {
  const s = h.adapter.sessions.filter((x) => x.opts.threadId === id).at(-1)!;
  s.init();
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: `e${Math.random()}`, name: END_TURN, kind: 'mcp', title: 'end_turn', input } });
  s.text(`m${Math.random()}`, 'Done.');
  s.result('completed');
}

// Leaves a file the thread changed uncommitted in a repo of its own: a
// loose end only git shows. (Until 13 Nov 2026 these tests used a line the
// agent wrote itself, end_turn's `open`, which is gone.)
function leaveUncommitted(h: H, id: string) {
  const repo = h.runner.get(id).cwd;
  execFileSync(SHELL[0], [SHELL[1], 'git init -q -b main && echo one > notes.md && git add -A && git -c user.name=t -c user.email=t@t commit -qm init && echo two > notes.md'], { cwd: repo });
  const s = h.adapter.sessions.filter((x) => x.opts.threadId === id).at(-1)!;
  s.init();
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: `w${Math.random()}`, name: 'Edit', kind: 'edit', title: 'Edit notes.md', input: { file_path: path.join(repo, 'notes.md') } } });
}

const mine = (h: H, text = 'Plan the port') => h.runner.create({ text, accountId: 'claude-main' }).thread.id;
const helper = (h: H, parent: string, text = 'Fix the panel reload') =>
  h.runner.create({ text, accountId: 'claude-main', startedBy: { kind: 'thread', label: 'Agent', threadId: parent } }).thread.id;
const notes = (h: H, id: string) => h.events(id).filter((e) => e.type === 'system.note').map((e) => String(e.text));

test('a thread another thread started archives itself when it finishes with nothing left', async () => {
  const h = setup();
  const parent = mine(h);
  const child = helper(h, parent);
  finish(h, child, { needs: 'nothing', byline: 'landed and pushed, nothing to do' });
  await until(() => Boolean(h.runner.get(child).archivedAt), 'the helper archived');
  const t = h.runner.get(child);
  assert.equal(t.archivedBy, 'threadbear');
  assert.ok(notes(h, child).some((n) => /^Archived: another thread started this one/.test(n)), 'says why it went');
  // How it came out is still on its row, for the list in its starter's Highlights.
  assert.equal(t.startedBy?.why, 'landed and pushed, nothing to do');
  // The thread that started it is Alex's own: it stays where it was.
  finish(h, parent);
  await settle();
  assert.equal(h.runner.get(parent).archivedAt, undefined);
});

test('a thread Alex asked for as its own stays, even though another thread started it', async () => {
  const h = setup();
  const parent = mine(h);
  // create_thread's nested: false. The reply is the thing he asked to read,
  // and no thread holds it (26 Nov 2026, the perpetual spinach lookup).
  const own = h.runner.create({
    text: 'Where can I get perpetual spinach?',
    accountId: 'claude-main',
    startedBy: { kind: 'thread', label: 'Agent', threadId: parent },
    detached: true,
  }).thread.id;
  finish(h, own);
  const control = helper(h, parent);
  finish(h, control);
  await until(() => Boolean(h.runner.get(control).archivedAt), 'the nested helper archived');
  await settle();
  assert.equal(h.runner.get(own).archivedAt, undefined, 'a detached thread stays');
});

// 13 Dec 2026: one the main Mac started here for a thread of its own stayed
// in the inbox here for good. Its starter isn't on this runner, so it's its
// own row (detached), but each reply it ends a turn with is passed back to
// that thread (far-reports.ts, `passedBack`), as a nested helper's result is.
test("a thread another Mac started here, whose replies go back to its starter there, archives itself when it finishes", async () => {
  const h = setup();
  const far = h.runner.create({
    text: '[Started by thread abc123 on Laptop. Each reply you end a turn with goes back to that thread, so put your report in your reply.]\n\nRotate keys',
    accountId: 'claude-main',
    fromThread: true,
    startedBy: { kind: 'thread', label: 'Agent', threadId: 'abc123', passedBack: true },
    detached: true,
  }).thread.id;
  finish(h, far);
  await until(() => Boolean(h.runner.get(far).archivedAt), 'the far helper archived');
  assert.equal(h.runner.get(far).archivedBy, 'threadbear');
  // Written in here, it's the user's and stays.
  const touched = h.runner.create({
    text: 'Rotate more keys',
    accountId: 'claude-main',
    fromThread: true,
    startedBy: { kind: 'thread', label: 'Agent', threadId: 'abc123', passedBack: true },
    detached: true,
  }).thread.id;
  finish(h, touched, { needs: 'you' });
  h.runner.send(touched, 'and the old ones too', []);
  finish(h, touched);
  await settle();
  assert.equal(h.runner.get(touched).archivedAt, undefined, 'one the user wrote in stays');
  // Moved to the runner its starter is on, nothing passes its replies back
  // any more (far-reports.ts stops), and it's detached, so its result
  // reaches its starter only if the user reads it: it stays (reviews).
  const starter = mine(h);
  const moved = h.runner.create({
    text: 'Check the logs',
    accountId: 'claude-main',
    fromThread: true,
    startedBy: { kind: 'thread', label: 'Agent', threadId: starter, passedBack: true },
    detached: true,
  }).thread.id;
  finish(h, moved);
  await settle();
  assert.equal(h.runner.get(moved).archivedAt, undefined, 'one whose starter is here stays');
});

test('only for threads another thread started', async () => {
  const h = setup();
  // Alex's own, a tool's and a schedule's stay: they're often what he wants to read.
  const own = mine(h);
  finish(h, own);
  const tool = h.runner.create({ text: 'Triage THREADBEAR-12', accountId: 'claude-main', startedBy: { kind: 'tool', label: 'Sentry' } }).thread.id;
  finish(h, tool);
  // The control: one that does go, to know the others have had time to.
  const b = helper(h, own);
  finish(h, b);
  await until(() => Boolean(h.runner.get(b).archivedAt), 'the control');
  await settle();
  assert.equal(h.runner.get(own).archivedAt, undefined, "Alex's own stays");
  assert.equal(h.runner.get(tool).archivedAt, undefined, "a tool's stays");
});

test('a helper that asks, suggests a follow-up, leaves something open or failed stays in the inbox', async () => {
  const h = setup();
  const parent = mine(h);
  const asks = helper(h, parent);
  finish(h, asks, { needs: 'you', asks: [{ question: 'Deploy it?' }] });
  const next = helper(h, parent);
  finish(h, next, { needs: 'nothing', next: ['Stop the Threadbear transcript jumping when a long reply arrives'] });
  const open = h.runner.create({ text: 'Fix the notes', accountId: 'claude-main', cwd: fs.realpathSync(tmpDir('tb-quiet-open-')), startedBy: { kind: 'thread', label: 'Agent', threadId: parent } }).thread.id;
  leaveUncommitted(h, open);
  finish(h, open);
  const booked = helper(h, parent);
  h.runner.schedulesFor = (t) => (t === booked ? [{ id: 's', title: 'Check the Android build', text: '', whenText: '', paused: false, createdAt: '', updatedAt: '', runs: 0, threadId: t, nextRunAt: '2026-11-13T01:30:00Z' }] : []);
  finish(h, booked);
  const failed = helper(h, parent);
  const fs1 = h.adapter.sessions.filter((x) => x.opts.threadId === failed).at(-1)!;
  fs1.init();
  fs1.result('failed');
  const stopped = helper(h, parent);
  const ss = h.adapter.sessions.filter((x) => x.opts.threadId === stopped).at(-1)!;
  ss.init();
  ss.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e1', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'nothing' } } });
  ss.result('interrupted');
  const control = helper(h, parent);
  finish(h, control);
  await until(() => Boolean(h.runner.get(control).archivedAt), 'the control');
  await settle();
  for (const [id, why] of [[asks, 'asks Alex'], [next, 'suggests a follow-up'], [open, 'left something open'], [booked, 'booked a check-in'], [failed, 'failed'], [stopped, 'was stopped']] as const) {
    assert.equal(h.runner.get(id).archivedAt, undefined, `one that ${why} stays`);
  }
  // The check-in's run then finds nothing more to do: now it goes.
  h.runner.schedulesFor = () => [];
  h.runner.send(booked, 'Check the Android build', [], { origin: 'schedule', scheduleId: 's' });
  finish(h, booked);
  await until(() => Boolean(h.runner.get(booked).archivedAt), 'archived after its check-in');
});

test("a helper Alex has written in, starred or brought back out is his, and stays", async () => {
  const h = setup();
  const parent = mine(h);
  const wrote = helper(h, parent);
  finish(h, wrote, { needs: 'you', asks: [{ question: 'Which one?' }] });
  h.runner.send(wrote, 'the second one');
  finish(h, wrote);
  const starred = helper(h, parent);
  h.runner.update({ threadId: starred, starred: true });
  finish(h, starred);
  // Archived by itself, then Alex unarchives it to keep an eye on it.
  const back = helper(h, parent);
  finish(h, back);
  await until(() => Boolean(h.runner.get(back).archivedAt), 'archived the first time');
  h.runner.update({ threadId: back, archived: false });
  h.runner.send(back, '[Sent by the agent in the thread "Plan the port" (abcd1234)]\n\nOne more fix please', [], {});
  finish(h, back);
  // One its starter writes to again, with nobody having touched it, goes again.
  const again = helper(h, parent);
  finish(h, again);
  await until(() => Boolean(h.runner.get(again).archivedAt), 'archived the first time');
  h.runner.send(again, '[Sent by the agent in the thread "Plan the port" (abcd1234)]\n\nOne more fix please', [], {});
  assert.equal(h.runner.get(again).archivedAt, undefined, 'out while it works');
  finish(h, again);
  await until(() => Boolean(h.runner.get(again).archivedAt), 'archived again');
  await settle();
  assert.equal(h.runner.get(wrote).archivedAt, undefined, 'he wrote in it');
  assert.equal(h.runner.get(starred).archivedAt, undefined, 'he starred it');
  assert.equal(h.runner.get(back).archivedAt, undefined, 'he brought it back out');
});

test('a message that arrives while the check runs keeps the helper out', async () => {
  const h = setup();
  const parent = mine(h);
  const child = helper(h, parent);
  finish(h, child);
  // Before the check (git, off the main thread) has come back.
  h.runner.send(child, 'actually, hold on');
  await settle();
  assert.equal(h.runner.get(child).archivedAt, undefined);
});

test('a finished thread with threads it started still going stays in the inbox, and never hibernates by itself', async () => {
  const h = setup();
  const parent = mine(h);
  const a = helper(h, parent, 'Text selection');
  finish(h, parent);
  // The control: a helper of its own that does go.
  finish(h, a);
  await until(() => Boolean(h.runner.get(a).archivedAt), 'the helper archived');
  await settle();
  const t = h.runner.get(parent);
  assert.equal(t.waitingOn, undefined, 'no wait made');
  assert.equal(t.snoozedUntil, undefined);
  assert.equal(t.archivedAt, undefined);
  assert.ok(!h.events(parent).some((e) => e.type === 'user.message' && /^Threadbear hibernated/.test(String(e.text))), 'no wake turn');
});

test('a helper with helpers of its own still going archives itself once they are done', async () => {
  const h = setup();
  const top = mine(h);
  const mid = helper(h, top, 'GPUI polish');
  const a = helper(h, mid, 'Fix the hover fade');
  const b = helper(h, mid, 'Fix the hover delay');
  const sessions = () => h.adapter.sessions.filter((x) => x.opts.threadId === mid).length;
  finish(h, mid);
  const before = sessions();
  await settle();
  assert.equal(h.runner.get(mid).archivedAt, undefined, 'not with its helpers still going');
  assert.equal(h.runner.get(mid).snoozedUntil, undefined, 'and not hibernating');
  finish(h, a);
  await until(() => Boolean(h.runner.get(a).archivedAt), 'the first helper archived');
  await settle();
  assert.equal(h.runner.get(mid).archivedAt, undefined, 'one still going');
  finish(h, b);
  await until(() => Boolean(h.runner.get(mid).archivedAt), 'archived once they were all done');
  assert.equal(sessions(), before, 'with no turn of its own');
});

test('a helper written to after it finished, while its helpers worked, is decided by that turn instead', async () => {
  const h = setup();
  const top = mine(h);
  const mid = helper(h, top, 'GPUI polish');
  const a = helper(h, mid, 'Fix the hover fade');
  finish(h, mid);
  await settle();
  // From its starter, so it's still nobody's but the agents'.
  h.runner.send(mid, '[Sent by the agent in the thread "Plan the port" (abcd1234)]\n\nOne more thing', [], {});
  finish(h, mid, { needs: 'you', asks: [{ question: 'Which one?' }] });
  finish(h, a);
  await until(() => Boolean(h.runner.get(a).archivedAt), 'the helper archived');
  await settle();
  assert.equal(h.runner.get(mid).archivedAt, undefined, 'its last turn asked Alex something');
});

test('works beside the done card\'s own check, which still fills the card', async () => {
  const h = setup();
  const own = mine(h);
  finish(h, own);
  await until(() => Boolean(h.runner.get(own).looseEnds), 'the card check');
  assert.deepEqual(h.runner.get(own).looseEnds?.ends, []);
  const child = helper(h, own);
  finish(h, child);
  await until(() => Boolean(h.runner.get(child).archivedAt), 'the helper archived');
});

test("a quiet archive that fails is logged and the thread stays, rather than an uncaught error that restarts the runner", async () => {
  const h = setup();
  const parent = mine(h);
  const child = helper(h, parent);
  const uncaught: unknown[] = [];
  const onUncaught = (e: unknown) => uncaught.push(e);
  process.on('unhandledRejection', onUncaught);
  const update = h.runner.update.bind(h.runner);
  h.runner.update = ((p: Parameters<typeof update>[0]) => {
    if (p.archived) throw new Error('disk full');
    return update(p);
  }) as typeof h.runner.update;
  try {
    finish(h, child);
    await until(() => h.runner.get(child).status === 'idle', 'the helper finished');
    await settle();
    await settle();
    assert.deepEqual(uncaught.map(String), []);
    assert.equal(h.runner.get(child).archivedAt, undefined);
  } finally {
    process.off('unhandledRejection', onUncaught);
  }
});
