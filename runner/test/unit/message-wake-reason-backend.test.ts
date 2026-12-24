// A runner's own message says why it sent it (`wakeReason`, backend API 98),
// so the phones, the website and another Mac head the turn it starts with it
// ("Moments later · Codex answered") as the Mac does (nightly parity run,
// 23 Nov). Codex's review: the owner's key skipped the row cap, so the
// reason went in at any length. It's one short line from any key, and only
// on a runner's message. Played through the backend's own functions in the
// in-memory database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { call, load, memoryBackend, THREAD_BASICS } from '../helpers/convex-memory.ts';

const OWNER = 'owner-key';
const TOKEN = 'phone-token';
const DAY = 24 * 60 * 60_000;

const { sha256 } = load('lib') as { sha256: (s: string) => Promise<string> };
const sync = load('sync');
const phone = load('phone');
const relay = load('relay');

test("a runner's message keeps one short line of why, from the owner's key too; anyone else's has none", async () => {
  process.env.RUNNER_KEY = OWNER;
  delete process.env.RUNNER_KEY_NEXT;
  const b = memoryBackend();
  const now = Date.now();
  await b.ctx.db.insert('tokens', { hash: await sha256(TOKEN), name: 'iphone', kind: 'phone', expiresAt: now + 100 * DAY, createdAt: now });
  await b.ctx.db.insert('backendMarks', { name: 'limits-2026-11-07' });
  await b.ctx.db.insert('backendMarks', { name: 'limits-2026-11-07-done' });
  await call(b.ctx, sync.upsertThreads, { key: OWNER, threads: [{ threadId: 'A', runnerId: 'laptop000001', ...THREAD_BASICS, title: 'T', view: 'inbox', needsYou: false }] });
  const row = (seq: number, wakeReason: string, origin = 'runner') => ({ threadId: 'A', seq, role: 'user', text: 'For everyone: Codex answered.', origin, wakeReason, at: 'now' });
  await call(b.ctx, sync.appendMessages, {
    key: OWNER,
    messages: [row(1, 'Codex answered'), row(2, 'x'.repeat(1000)), row(3, 'Codex answered\nand more'), row(4, '   '), row(5, 'Codex answered', 'phone')],
  });
  const rows = (await call(b.ctx, phone.messages, { token: TOKEN, threadId: 'A' })).messages as { wakeReason?: string }[];
  assert.equal(rows[0]!.wakeReason, 'Codex answered');
  assert.ok(Buffer.byteLength(rows[1]!.wakeReason!) <= 200);
  assert.equal(rows[2]!.wakeReason, 'Codex answered…');
  assert.deepEqual([rows[3]!.wakeReason, rows[4]!.wakeReason], [undefined, undefined]);
});

// The reply itself (API 173, runner/mail.ts): another Mac draws it as a
// card, so from any key it's cut to size, only on the runner's message or a
// note, and with only a link that's safe to open.
test('the reply that woke a thread reaches another Mac cut to size, and only where the runner puts it', async () => {
  process.env.RUNNER_KEY = OWNER;
  delete process.env.RUNNER_KEY_NEXT;
  const b = memoryBackend();
  const LAPTOP_KEY = 'tbr_laptop';
  await b.ctx.db.insert('runnerKeys', { runnerId: 'laptop000001', keyHash: await sha256(LAPTOP_KEY), name: 'laptop', createdAt: 1 });
  await b.ctx.db.insert('runners', { runnerId: 'laptop000001', name: 'laptop', version: 'v', startedAt: 'x', draining: false, threadCount: 1, lastSeenAt: Date.now() });
  await b.ctx.db.insert('backendMarks', { name: 'limits-2026-11-07' });
  await b.ctx.db.insert('backendMarks', { name: 'limits-2026-11-07-done' });
  await call(b.ctx, sync.upsertThreads, { key: LAPTOP_KEY, threads: [{ threadId: 'A', runnerId: 'laptop000001', ...THREAD_BASICS, title: 'T', view: 'inbox', needsYou: false, keepWaiting: { id: 'm1', from: 'P'.repeat(1000), app: 'Slack' } }] });
  const reply = { id: 'm1', from: 'Priya', app: 'Slack', text: 'Here are the files.\nAnd a note.', at: '2026-11-20T01:00:00.000Z', url: 'https://example.slack.com/archives/C1/p1' };
  await call(b.ctx, sync.upsertThreads, { key: OWNER, threads: [{ threadId: 'B', runnerId: 'main00000001', ...THREAD_BASICS, title: 'T', view: 'inbox', needsYou: false }] });
  // The main Mac's own key and a runner's are cut by different functions.
  for (const [key, threadId] of [[LAPTOP_KEY, 'A'], [OWNER, 'B']] as const) {
    const row = (seq: number, r: unknown, over = {}) => ({ threadId, seq, role: 'user', text: 'Threadbear woke it.', origin: 'runner', reply: r, at: '2026-11-20T01:00:00.000Z', ...over });
    await call(b.ctx, sync.appendMessages, {
      key,
      messages: [
        row(1, reply),
        row(2, reply, { role: 'note', origin: undefined }),
        row(3, reply, { origin: 'phone' }),
        row(4, reply, { role: 'assistant', origin: undefined }),
        row(5, { id: 'm5', from: '  ', text: 'Hi' }),
        row(6, { id: 'm6', from: 'Priya', subject: 's'.repeat(5000), text: 't'.repeat(50_000), url: 'javascript:alert(1)' }),
        row(7, { id: 'm7', from: 'Priya', url: 'slack://channel?id=C1' }),
        // Marks that turn text back to front, and blank parts.
        row(8, { id: 'm8', from: 'Pri\u202eya\u0007', app: ' \u2066 ', subject: ' ', text: 'One\u202e\ntwo\u0000', url: 'https://priya:pw@example.com/' }),
        row(9, { id: 'not an id', from: 'Priya' }),
      ],
    });
    const rows = (await call(b.ctx, relay.remoteMessages, { key: OWNER, threadId, notes: true })).messages as { seq: number; reply?: { id: string; from: string; subject?: string; text?: string; url?: string } }[];
    assert.equal(rows.length, 9, `${threadId}: every message is kept`);
    const by = new Map(rows.map((r) => [r.seq, r.reply]));
    assert.deepEqual([by.get(1), by.get(2)], [reply, reply], threadId);
    assert.deepEqual([by.get(3), by.get(4), by.get(5)], [undefined, undefined, undefined], threadId);
    const long = by.get(6)!;
    assert.ok(Buffer.byteLength(long.subject!) <= 1500 && Buffer.byteLength(long.text!) <= 8000, threadId);
    assert.equal(long.url, undefined, threadId);
    assert.deepEqual(by.get(7), { id: 'm7', from: 'Priya', url: 'slack://channel?id=C1' }, threadId);
    assert.deepEqual(by.get(8), { id: 'm8', from: 'Priya', text: 'One\ntwo' }, threadId);
    assert.equal(by.get(9), undefined, threadId);
  }
  type Row = { keepWaiting?: { id: string; from: string; app?: string }; wakeWhen?: Record<string, unknown> };
  const thread = (id: string) => b.rows('threads').find((t) => t.threadId === id) as unknown as Row;
  assert.ok(Buffer.byteLength(thread('A').keepWaiting!.from) <= 200);
  assert.deepEqual([thread('A').keepWaiting!.id, thread('A').keepWaiting!.app], ['m1', 'Slack']);
  // The same from either key, and whom one waits for.
  for (const [key, threadId, runnerId] of [[LAPTOP_KEY, 'A', 'laptop000001'], [OWNER, 'B', 'main00000001']] as const) {
    const put = (over: object) => call(b.ctx, sync.upsertThreads, { key, threads: [{ threadId, runnerId, ...THREAD_BASICS, title: 'T', view: 'hibernating', needsYou: false, ...over }] });
    await put({ keepWaiting: { id: 'm1', from: 'Pri\u202eya', app: '\u0007' }, wakeWhen: { said: 'until Priya\u202e replies', topic: ' ', person: `Priya ${'x'.repeat(2000)}`, agent: true } });
    assert.deepEqual(thread(threadId).keepWaiting, { id: 'm1', from: 'Priya' }, threadId);
    const w = thread(threadId).wakeWhen!;
    assert.deepEqual([w.said, 'topic' in w, w.agent, Buffer.byteLength(String(w.person)) <= 500], ['until Priya replies', false, true, true], threadId);
    await put({ keepWaiting: { id: 'not an id', from: 'Priya' }, wakeWhen: { said: 'until Priya replies', person: ' ' } });
    assert.deepEqual([thread(threadId).keepWaiting, thread(threadId).wakeWhen], [undefined, undefined], threadId);
  }
  // "Not it, keep waiting" from another Mac: an update of its own, naming the message.
  const queue = (args: Record<string, unknown>) => call(b.ctx, relay.queueCommand, { key: OWNER, runnerId: 'laptop000001', threadId: 'A', kind: 'update', args });
  const id = await queue({ keepWaiting: 'm1' });
  assert.deepEqual(b.rows('commands').find((c) => c._id === id)!.args, { keepWaiting: 'm1', from: 'mac' });
  for (const bad of [true, '', 'not an id', 'x'.repeat(65)]) await assert.rejects(queue({ keepWaiting: bad }), String(bad));
  await assert.rejects(queue({ keepWaiting: 'm1', archive: true }));
});
