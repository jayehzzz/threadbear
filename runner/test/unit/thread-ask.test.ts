// Asking for a thread (src/thread-ask.ts; docs/protocol/threads.md, "Asking
// for a thread"): which threads the model is shown, the line each gets, how
// its answer is read, and what ask.warm and ask.threads answer. The model
// is a function here; the CLI started ahead is in models-pool.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ARCHIVED_ALIKE,
  ARCHIVED_RECENT,
  ASK_SYSTEM,
  ASK_TEXT_MAX,
  askCandidates,
  askLine,
  askMethods,
  askPrompt,
  askScore,
  askWords,
  lastActive,
  parseAskAnswer,
  ThreadAsk,
} from '../../src/thread-ask.ts';
import type { AskRecord, AskState, AskThread } from '../../src/thread-ask.ts';
import type { ModelFailure, ModelResult } from '../../src/models/index.ts';
import { RpcError } from '../../src/protocol.ts';

// Three in the afternoon where the tests run, so "days ago" is the same in
// every time zone.
const NOW = new Date(2026, 11, 10, 15, 0, 0).getTime();
const DAY = 86_400_000;
const ago = (days: number) => new Date(NOW - days * DAY).toISOString();

let n = 0;
function thread(state: AskState, o: Partial<AskRecord> & { days?: number } = {}): AskThread {
  const { days, ...rec } = o;
  n++;
  return { state, rec: { id: `${String(n).padStart(8, '0')}-aaaa-4bbb-8ccc-000000000000`, title: `Thread ${n}`, cwd: '/work/app', lastActivityAt: ago(days ?? 0), preview: '', ...rec } };
}
const notPrivate = () => false;
const ids = (list: readonly AskThread[]) => list.map((t) => t.rec.id);

test('ask: words are lowercased, with common ones and those under 3 letters left out', () => {
  assert.deepEqual(askWords('The thread uploading the footage from filming today, to SF'), ['uploading', 'footage', 'filming', 'today']);
  assert.deepEqual(askWords('café in 東京都'), ['café', '東京都']);
});

test('ask: any typed word counts, more in the title or search words than in the brief or last reply, and a longer form of a word matches', () => {
  const words = askWords('the thread uploading the footage from filming today');
  assert.equal(askScore(words, { title: 'Upload SF office takes to Bruce', preview: '' }), 3, '"uploading" is "upload"');
  assert.equal(askScore(words, { title: 'Upload SF office takes to Bruce', keywords: 'footage video', preview: 'Filming is done' }), 7);
  assert.equal(askScore(words, { title: 'Fix the login page', brief: { text: 'The footage is on the NAS', at: '' }, preview: '' }), 1);
  assert.equal(askScore(words, { title: 'Fix the login page', preview: 'nothing alike' }), 0);
  assert.equal(askScore(askWords('log'), { title: 'Logging', preview: '' }), 0, 'a 3-letter word matches only itself');
  assert.equal(askScore([], { title: 'Upload', preview: '' }), 0);
});

test('ask: every thread that is not archived is a candidate, latest first, and none in a private folder or that was in one', () => {
  const running = thread('running', { days: 2 });
  const open = thread('open', { days: 0 });
  const asleep = thread('hibernating', { days: 40 });
  const secret = thread('open', { cwd: '/clients/acme/site' });
  const wasSecret = thread('open', { wasPrivate: true });
  const movedOut = thread('open', { moved: { fromCwd: '/clients/acme' } });
  const sample = thread('open', { sample: true });
  const isPrivate = (cwd: string) => cwd.startsWith('/clients/acme');
  assert.deepEqual(ids(askCandidates([running, secret, asleep, wasSecret, open, movedOut, sample], 'anything', isPrivate)), ids([open, running, asleep]));
});

test('ask: of the archived, the 50 latest are candidates, then the 100 others sharing most words with the text', () => {
  const recent = Array.from({ length: ARCHIVED_RECENT }, (_, i) => thread('archived', { days: i + 1 }));
  // Older than all of those: listed only for the words they share.
  const footage = thread('archived', { days: 200, title: 'Upload SF office takes to Bruce', keywords: 'footage filming' });
  const weaker = thread('archived', { days: 100, title: 'Camera settings', preview: 'the footage looked dark' });
  const unrelated = thread('archived', { days: 90, title: 'Fix the login page' });
  const secret = thread('archived', { days: 95, title: 'Footage for the client', cwd: '/private/x' });
  const live = thread('open', { days: 300 });
  const picked = askCandidates([unrelated, weaker, ...recent, footage, secret, live], 'the thread uploading the footage from filming', (cwd) => cwd.startsWith('/private'));
  assert.deepEqual(ids(picked), ids([live, ...recent, footage, weaker]), 'live ones, the latest archived, then by words shared');

  // No more than 100 by their words, the ones sharing most kept, latest first among equals.
  const many = Array.from({ length: ARCHIVED_ALIKE + 20 }, (_, i) => thread('archived', { days: 60 + i, title: `Footage batch ${i}` }));
  const capped = askCandidates([...recent, ...many, footage], 'footage filming', notPrivate);
  assert.equal(capped.length, ARCHIVED_RECENT + ARCHIVED_ALIKE);
  assert.equal(capped[ARCHIVED_RECENT]!.rec.id, footage.rec.id, 'two words shared beats one');
  assert.deepEqual(ids(capped.slice(ARCHIVED_RECENT + 1)), ids(many.slice(0, ARCHIVED_ALIKE - 1)));

  // With nothing typed that's a word, only the latest archived are there.
  assert.equal(askCandidates([...recent, footage], 'the of it', notPrivate).length, ARCHIVED_RECENT);
});

test('ask: two threads whose ids start the same are one candidate, as the answer could not tell them apart', () => {
  const a = thread('open', { id: 'abcd1234-0000-4000-8000-000000000001', days: 0 });
  const b = thread('open', { id: 'abcd1234-0000-4000-8000-000000000002', days: 1 });
  assert.deepEqual(ids(askCandidates([b, a], 'x', notPrivate)), [a.rec.id]);
});

test('ask: last active reads as today, yesterday, then days, weeks, months and years ago', () => {
  assert.equal(lastActive(new Date(NOW - 3_600_000).toISOString(), NOW), 'today');
  assert.equal(lastActive(new Date(2026, 11, 9, 23, 30).toISOString(), NOW), 'yesterday', 'by the calendar, not 24 hours');
  assert.equal(lastActive(ago(3), NOW), '3d ago');
  assert.equal(lastActive(ago(13), NOW), '13d ago');
  assert.equal(lastActive(ago(14), NOW), '2w ago');
  assert.equal(lastActive(ago(45), NOW), '6w ago');
  assert.equal(lastActive(ago(90), NOW), '3mo ago');
  assert.equal(lastActive(ago(800), NOW), '2y ago');
  assert.equal(lastActive('', NOW), 'unknown');
  assert.equal(lastActive(new Date(NOW + 3 * DAY).toISOString(), NOW), 'today', 'a clock that is ahead');
});

test("ask: a candidate's line is id | state | last active | title | brief | search words, each on one line and clipped", () => {
  const t = thread('hibernating', {
    id: '0e746b89-7e9a-4729-bd44-1de5e58c0d9d',
    days: 3,
    title: 'Upload SF office takes\nto Bruce | part 2',
    brief: { text: `Copying the takes.\nHalf done. ${'x'.repeat(300)}`, at: '' },
    keywords: `footage filming ${'word '.repeat(60)}`,
  });
  const line = askLine(t, NOW);
  assert.ok(!line.includes('\n'));
  const cells = line.split(' | ');
  assert.equal(cells.length, 6, 'a | in a title is not a column');
  assert.deepEqual(cells.slice(0, 4), ['0e746b89', 'hibernating', '3d ago', 'Upload SF office takes to Bruce / part 2']);
  assert.ok(cells[4]!.startsWith('Copying the takes. Half done. xxx') && cells[4]!.endsWith('…'));
  assert.equal(cells[4]!.length, 160);
  assert.ok(cells[5]!.startsWith('footage filming word') && cells[5]!.length <= 120);
  assert.equal(askLine(thread('open', { id: 'ffffffff-0000-4000-8000-000000000000', title: 'Bare' }), NOW), 'ffffffff | open | today | Bare | - | -');
});

test("ask: the prompt gives today's date, the text and a line each, and the system prompt nothing that varies", () => {
  const a = thread('running', { title: 'Upload SF office takes to Bruce' });
  const prompt = askPrompt('the thread uploading the footage', [a], NOW);
  assert.match(prompt, /^Today is Thursday,? 10 December 2026\.\n/);
  assert.match(prompt, /\nThe user typed:\nthe thread uploading the footage\n/);
  assert.ok(prompt.endsWith(`\n${askLine(a, NOW)}`));
  assert.match(ASK_SYSTEM, /\{"hits":\[\{"id":"<id>","sure":true\}\]\}/);
  assert.match(ASK_SYSTEM, /\{"hits":\[\]\}/);
  assert.match(ASK_SYSTEM, /at most 3/);
  assert.ok(!/2026/.test(ASK_SYSTEM), 'fixed when the CLI starts, before the day or the words are known');
});

test("ask: the answer is read out of whatever is round it, with ids that aren't candidates or come twice left out, at most 3", () => {
  const a = thread('open', { id: 'aaaaaaaa-0000-4000-8000-000000000000', brief: { text: '\nCopying the takes to Bruce.\nHalf done, 40 GB to go.\nThen the edit.', at: '' } });
  const b = thread('archived', { id: 'bbbbbbbb-0000-4000-8000-000000000000' });
  const c = thread('open', { id: 'cccccccc-0000-4000-8000-000000000000', brief: { text: 'y'.repeat(400), at: '' } });
  const d = thread('open', { id: 'dddddddd-0000-4000-8000-000000000000' });
  const all = [a, b, c, d];
  assert.deepEqual(parseAskAnswer('{"hits":[{"id":"aaaaaaaa","sure":true}]}', all), [{ threadId: a.rec.id, sure: true, brief: 'Copying the takes to Bruce. Half done, 40 GB to go.' }]);
  assert.deepEqual(
    parseAskAnswer('Here you go:\n```json\n{"hits":[{"id":"BBBBBBBB","sure":"yes"},{"id":"zzzzzzzz","sure":true},{"id":"bbbbbbbb","sure":true},{"id":"aaaaaaaa-0000-4000-8000-000000000000"},"cccccccc",{"id":"dddddddd","sure":true},{"sure":true},7]}\n```', all)!.map((h) => [h.threadId.slice(0, 8), h.sure]),
    [['bbbbbbbb', false], ['aaaaaaaa', false], ['cccccccc', false]],
    'only true is sure; a full id and a bare one are read; the fourth is dropped',
  );
  const long = parseAskAnswer('{"hits":[{"id":"cccccccc","sure":false}]}', all)![0]!.brief!;
  assert.equal(long.length, 200);
  assert.ok(long.endsWith('…'));
  assert.deepEqual(parseAskAnswer('{"hits":[]}', all), []);
  assert.equal(parseAskAnswer('I could not find it.', all), undefined);
  assert.equal(parseAskAnswer('{"hits": "none"}', all), undefined);
  assert.equal(parseAskAnswer('{"hits":[', all), undefined);
});

type Gen = { feature: string; prompt: string; system: string; waiting: boolean; timeoutMs: number };

function setup(o: { threads?: AskThread[]; answer?: ModelResult<string>; warm?: { ok: true } | { ok: false; reason: ModelFailure; message: string }; isPrivate?: (cwd: string) => boolean } = {}) {
  const asked: Gen[] = [];
  const warmed: string[] = [];
  const ask = new ThreadAsk({
    threads: () => o.threads ?? [],
    now: () => NOW,
    models: {
      warm: (p) => {
        warmed.push(p.system);
        return o.warm ?? { ok: true };
      },
      generate: async (p) => {
        asked.push(p);
        return o.answer ?? { ok: true, value: '{"hits":[]}', model: 'm' };
      },
      isPrivateFolder: o.isPrivate ?? notPrivate,
    },
  });
  return { m: askMethods(ask), asked, warmed };
}

test('ask.warm: starts the CLI for the ask, and says off with no model to ask', async () => {
  const s = setup();
  assert.deepEqual(await s.m['ask.warm']!({}), {});
  assert.deepEqual(s.warmed, [ASK_SYSTEM], 'for the very prompt ask.threads sends');

  assert.deepEqual(await setup({ warm: { ok: false, reason: 'no-pool', message: 'Small jobs are on no pool.' } }).m['ask.warm']!({}), { off: 'no_model' });
  assert.deepEqual(await setup({ warm: { ok: false, reason: 'off', message: 'Pool calls are off in this runner.' } }).m['ask.warm']!({}), { off: 'no_model' });
});

test('ask.threads: the model is asked on the waiting path with the candidates, and its hits come back as threads', async () => {
  const footage = thread('open', { id: '11111111-0000-4000-8000-000000000000', title: 'Upload SF office takes to Bruce', brief: { text: 'Copying, half done.', at: '' } });
  const other = thread('archived', { id: '22222222-0000-4000-8000-000000000000', title: 'Camera settings' });
  const secret = thread('open', { id: '33333333-0000-4000-8000-000000000000', title: 'Client footage', cwd: '/private/client' });
  const s = setup({
    threads: [footage, other, secret],
    isPrivate: (cwd) => cwd.startsWith('/private'),
    answer: { ok: true, value: '{"hits":[{"id":"11111111","sure":true},{"id":"33333333","sure":false},{"id":"22222222","sure":false}]}', model: 'm' },
  });
  const res = await s.m['ask.threads']!({ text: `  the thread uploading\nthe footage ${'z'.repeat(600)}` });
  assert.deepEqual(res, { hits: [{ threadId: footage.rec.id, sure: true, brief: 'Copying, half done.' }, { threadId: other.rec.id, sure: false }] });
  assert.equal(s.asked.length, 1);
  const call = s.asked[0]!;
  assert.equal(call.feature, 'ask');
  assert.equal(call.system, ASK_SYSTEM);
  assert.equal(call.waiting, true);
  assert.equal(call.timeoutMs, 20_000);
  assert.ok(call.prompt.includes('11111111 | open | today | Upload SF office takes to Bruce | Copying, half done. | -'));
  assert.ok(call.prompt.includes('22222222 | archived'));
  assert.ok(!call.prompt.includes('33333333') && !call.prompt.includes('Client footage'), 'a private folder never reaches the model, nor comes back as a hit');
  const typed = call.prompt.split('\n')[3]!;
  assert.equal(typed.length, ASK_TEXT_MAX, 'clipped to 500 characters');
  assert.ok(typed.startsWith('the thread uploading the footage zzz'));
});

test('ask.threads: nothing typed and no threads answer without a model call; text must be a string', async () => {
  const t = thread('open');
  const blank = setup({ threads: [t] });
  assert.deepEqual(await blank.m['ask.threads']!({ text: '  \n ' }), { hits: [] });
  const none = setup();
  assert.deepEqual(await none.m['ask.threads']!({ text: 'footage' }), { hits: [] });
  assert.equal(blank.asked.length + none.asked.length, 0);
  assert.throws(() => blank.m['ask.threads']!({}), (e: unknown) => e instanceof RpcError && e.code === -32602);
});

test('ask.threads: no model to ask is off, and a model that fails, times out or answers something else is an error in plain words', async () => {
  const t = thread('open');
  const fails = (reason: ModelFailure, message: string) => setup({ threads: [t], answer: { ok: false, reason, message } }).m['ask.threads']!({ text: 'footage' });
  assert.deepEqual(await fails('no-pool', 'Small jobs are on no pool.'), { hits: [], off: 'no_model' });
  assert.deepEqual(await fails('off', 'Pool calls are off in this runner.'), { hits: [], off: 'no_model' });
  await assert.rejects(async () => fails('timeout', 'Timed out after 20 s'), (e: unknown) => e instanceof RpcError && e.message === 'The model took more than 20 seconds to answer.');
  await assert.rejects(async () => fails('no-room', 'Every login in Claude is out of room.'), /Every login in Claude is out of room\./);
  await assert.rejects(async () => fails('provider', 'claude: overloaded'), /The model couldn't answer: claude: overloaded/);
  await assert.rejects(async () => setup({ threads: [t], answer: { ok: true, value: 'No idea, sorry.', model: 'm' } }).m['ask.threads']!({ text: 'footage' }), /The model's answer couldn't be read\./);
});
