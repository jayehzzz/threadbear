// The thread index (archiveSearch experiment; archive-docs.ts,
// archive-index.ts, archive-search.ts): what goes in, what stays out, and
// what search_threads and read_thread's ranges answer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import { tmpDir } from '../helpers/tmp.ts';
import { exactMatch, rankedMatch, recencyFactor, snippet, words } from '../../src/archive-docs.ts';
import { ArchiveIndex, cleanCut, type Cut } from '../../src/archive-index.ts';
import { ArchiveSearch, FolderPrivacy, formatRange, formatSearch, keptThreadIds, lockHolderAlive, privateThread, type ArchiveToolControl, type IndexedThread } from '../../src/archive-search.ts';
import { KnownValues } from '../../src/secret-values.ts';
import { redactSecrets } from '../../src/redaction.ts';
import { buildThreadbearTools, type ThreadControl } from '../../src/threadbear-mcp.ts';
import { nullLogger } from '../../src/log.ts';
import { makeHarness } from '../helpers/fakes.ts';

const DAY = 86_400_000;
const T0 = Date.parse('2026-12-01T00:00:00Z');
const A = '11111111-aaaa-4000-8000-000000000001';
const B = '22222222-bbbb-4000-8000-000000000002';
const C = '33333333-cccc-4000-8000-000000000003';
const SECRET = 'Zq7xW9pL2mN4vB8kR3tY';

type Ev = Record<string, unknown> & { type: string };

// A thread's events.ndjson, seq from 1, each a minute apart from `start`.
class Thread {
  seq = 0;
  readonly dir: string;
  readonly id: string;
  readonly start: number;
  constructor(dir: string, id: string, start = T0) {
    this.dir = dir;
    this.id = id;
    this.start = start;
    fs.mkdirSync(path.join(dir, id, 'blobs'), { recursive: true });
  }
  get file(): string {
    return path.join(this.dir, this.id, 'events.ndjson');
  }
  add(...evs: Ev[]): number {
    for (const e of evs) {
      this.seq++;
      fs.appendFileSync(this.file, JSON.stringify({ seq: this.seq, ts: new Date(this.start + this.seq * 60_000).toISOString(), threadId: this.id, ...e }) + '\n');
    }
    return this.seq;
  }
}

const user = (text: string): Ev => ({ type: 'user.message', text, images: [] });
const agent = (text: string, itemId = `a${Math.random()}`): Ev => ({ type: 'assistant.text', itemId, text });
const call = (itemId: string, name: string, input: Record<string, unknown>): Ev => ({ type: 'tool.call', itemId, name, kind: 'command', title: name, input });
const result = (itemId: string, text: string, extra: Record<string, unknown> = {}): Ev => ({ type: 'tool.result', itemId, ok: true, text, truncated: false, images: [], ...extra });
const diff = (itemId: string, file: string, line: string): Ev => ({ type: 'edit.diff', itemId, path: file, hunks: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 1, lines: [`+${line}`] }] });

function setup(values: string[] = []) {
  const home = tmpDir();
  const threadsDir = path.join(home, 'threads');
  const known = new KnownValues({ env: {}, folders: false });
  known.adopt(values);
  const index = new ArchiveIndex({
    dbFile: path.join(home, 'archive-search', 'index.db'),
    threadsDir,
    scrub: (t) => redactSecrets(known.mask(t)).text,
    maskSpans: (t, b, a) => known.maskSpans(t, b, a),
  });
  return { home, threadsDir, index, known };
}

const threadsOf = (a: ReturnType<ArchiveIndex['search']>) => a.threads.map((t) => t.threadId);
const readAll = (index: ArchiveIndex, id: string, max = 1_000_000) => index.range(id, 1, 100_000, max).events.map((e) => e.text).join('\n');

// ---- queries

test('a query never reaches FTS5 syntax: paths, quotes, operators and stars are only words', () => {
  const { index } = setup();
  const t = new Thread(index['threadsDir'], A);
  t.add(user('Look at runner/src/runnerAccess.ts and convex/sync.ts:4120, then NEAR the AND gate'));
  index.catchUp(A);
  const nasty = ['runner/src/runnerAccess.ts', 'sync.ts:4120', '"unclosed', 'a"b""c', 'NEAR(gate the)', 'AND OR NOT', '-gate', 'gate*', '(gate', '^gate', 'col:gate', '{gate}', 'gate + gate', "it's"];
  for (const q of nasty) {
    for (const mode of ['ranked', 'exact'] as const) {
      assert.doesNotThrow(() => index.search({ query: q, mode }), `${mode}: ${q}`);
    }
  }
  assert.deepEqual(threadsOf(index.search({ query: 'runner/src/runnerAccess.ts' })), [A]);
  assert.deepEqual(threadsOf(index.search({ query: 'sync.ts:4120', mode: 'exact' })), [A]);
  assert.deepEqual(threadsOf(index.search({ query: 'NEAR AND', mode: 'exact' })), [A], 'operators are words');
  assert.deepEqual(index.search({ query: '!!! ---' }).threads, [], 'no words, no search');
});

test('ranked asks for any word, exact for every word and phrase, a phrase keeping repeats', () => {
  assert.deepEqual(words('runnerAccess.ts Café-2 café'), ['runneraccess', 'ts', 'café', '2']);
  assert.equal(rankedMatch('fix the a b')!.match, '"fix" OR "the"', 'one letter only when nothing longer');
  assert.equal(rankedMatch('a')!.match, '"a"');
  const told = (q: string, leaveOut?: string[]) => {
    const { words, letters, over } = rankedMatch(q, leaveOut)!;
    return [words.length, letters, over];
  };
  assert.deepEqual([told('fix the a É'), told('a b'), told('fix the a', ['the'])], [[2, ['a', 'é'], 0], [2, [], 0], [1, ['a'], 0]], 'what was dropped is said');
  assert.equal(rankedMatch('猫 b photo')!.match, '"猫" OR "photo"', 'one character can be a word');
  assert.deepEqual(told(`${Array.from({ length: 35 }, (_, i) => `w${i}`).join(' ')} a`), [32, ['a'], 3]);
  assert.equal(exactMatch('deploy "land queue" fails')!.match, '"land queue" AND "deploy" AND "fails"');
  assert.equal(rankedMatch('say "hi"')!.match, '"say" OR "hi"');
  assert.equal(exactMatch('"to be or not to be"')!.match, '"to be or not to be"');
  assert.equal(exactMatch('"runner/src/runner/moves.ts"')!.match, '"runner src runner moves ts"');
  assert.throws(() => exactMatch(Array.from({ length: 33 }, (_, i) => `w${i}`).join(' ')), /at most 32/, 'exact never drops a word quietly');
  assert.equal(recencyFactor(0), 1.3);
  assert.ok(Math.abs(recencyFactor(14 * DAY) - 1.15) < 1e-9);
});

test("a ranked search says which single letters it didn't look for, on every page, and finds a word of one character", () => {
  const { index, threadsDir } = setup();
  new Thread(threadsDir, A).add(user('plan b is on'));
  new Thread(threadsDir, B).add(user('猫 on the roof'));
  index.catchUp(A);
  index.catchUp(B);
  const got = index.search({ query: 'plan b' });
  assert.deepEqual([threadsOf(got), got.words, got.letters, got.over], [[A], ['plan'], ['b'], undefined]);
  assert.deepEqual(index.search({ query: 'plan b', cursor: '500' }).letters, ['b']);
  assert.equal(index.search({ query: 'plan' }).letters, undefined);
  assert.equal(index.search({ query: 'plan b', mode: 'exact' }).letters, undefined);
  assert.deepEqual(threadsOf(index.search({ query: 'b' })), [A]);
  assert.deepEqual(threadsOf(index.search({ query: '猫 nowhere' })), [B]);
  // An emoji's invisible mark is no word, beside a letter or in an exact search.
  for (const q of ['b ⚠️', '⚠️ b ❤️']) {
    const { threads, words: used, letters } = index.search({ query: q });
    assert.deepEqual([threads.map((t) => t.threadId), used, letters], [[A], ['b'], undefined], q);
  }
  assert.deepEqual(threadsOf(index.search({ query: 'plan ⚠️ "b ❤️ is"', mode: 'exact' })), [A]);
  assert.deepEqual(index.search({ query: '⚠️' }).threads, []);
});

test('a phrase with a repeated word finds the path that has it, not one without', () => {
  const { index, threadsDir } = setup();
  new Thread(threadsDir, A).add(user('edited runner/src/runner/moves.ts today'));
  new Thread(threadsDir, B).add(user('edited runner/src/moves.ts today'));
  index.catchUp(A);
  index.catchUp(B);
  assert.deepEqual(threadsOf(index.search({ query: '"runner/src/runner/moves.ts"', mode: 'exact' })), [A]);
});

test('a snippet is the part with the most of the words, on one line, accents or not, past a common word', () => {
  const text = `${'filler '.repeat(100)}\nthe land queue\nfailed on bruce ${'more '.repeat(100)}`;
  const s = snippet(text, ['queue', 'bruce']);
  assert.match(s, /^….*land queue failed on bruce.*…$/);
  assert.ok(s.length < 240);
  assert.equal(snippet('short one', ['x']), 'short one');
  assert.match(snippet(`${'x '.repeat(300)}the Café opened ${'y '.repeat(300)}`, ['cafe']), /Café opened/);
  assert.match(snippet(`${'the '.repeat(20_000)}zebrafish here ${'the '.repeat(100)}`, ['the', 'zebrafish']), /zebrafish/);
});

// ---- indexing

test('catching up goes on from where it got to, in slices, and live appends are found', () => {
  const { index, threadsDir } = setup();
  const t = new Thread(threadsDir, A);
  for (let i = 0; i < 40; i++) t.add(user(`message number${i}`));
  let slices = 0;
  while (!index.catchUp(A, [], 0).done) slices++;
  assert.ok(slices >= 10, `${slices} slices`);
  assert.equal(index.search({ query: 'number0', mode: 'exact' }).threads.length, 1);
  assert.equal(index.search({ query: 'number39', mode: 'exact' }).threads.length, 1);
  assert.equal(index.needs(A), false);
  t.add(agent('a brand new word zebrafish'));
  assert.equal(index.needs(A), true);
  index.catchUp(A);
  assert.deepEqual(threadsOf(index.search({ query: 'zebrafish' })), [A]);
  // A half-written line isn't read until it's whole, and doesn't keep the thread from being done.
  fs.appendFileSync(t.file, '{"seq":42,"ts":"2026-12-01T01:00:00Z","type":"user.mes');
  assert.equal(index.catchUp(A).done, true, 'a partial last line never stalls the catch-up');
  assert.equal(index.needs(A), false, 'nor is it work to do again until the file changes');
  fs.appendFileSync(t.file, 'sage","text":"okapi","images":[]}\n');
  assert.equal(index.needs(A), true);
  index.catchUp(A);
  assert.deepEqual(threadsOf(index.search({ query: 'okapi' })), [A]);
  // Opening it again (a restart) keeps what's in.
  const dbFile = index.db.location()!;
  index.close();
  const again = new ArchiveIndex({ dbFile, threadsDir, scrub: (x) => x });
  assert.equal(again.needs(A), false);
  assert.deepEqual(threadsOf(again.search({ query: 'zebrafish' })), [A]);
});

test('an events file rewritten under the index, the same size or bigger, is indexed again from the start', () => {
  const { index, threadsDir } = setup();
  const t = new Thread(threadsDir, A);
  t.add(user('first version walrus'), user('second line'));
  index.catchUp(A);
  const before = fs.readFileSync(t.file, 'utf8');
  // Same size, other words.
  fs.writeFileSync(t.file, before.replace('walrus', 'badger'));
  assert.equal(fs.statSync(t.file).size, before.length);
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(t.file, later, later);
  assert.equal(index.needs(A), true);
  index.catchUp(A);
  assert.equal(index.search({ query: 'walrus', mode: 'exact' }).threads.length, 0);
  assert.deepEqual(threadsOf(index.search({ query: 'badger', mode: 'exact' })), [A]);
  // Bigger, with the old offset now inside a line.
  fs.writeFileSync(t.file, `${JSON.stringify({ seq: 1, ts: new Date(T0).toISOString(), threadId: A, type: 'user.message', text: `a much longer first line about a heron ${'x'.repeat(50)}`, images: [] })}\n` + before.split('\n')[1] + '\n');
  index.catchUp(A);
  assert.equal(index.search({ query: 'badger', mode: 'exact' }).threads.length, 0);
  assert.deepEqual(threadsOf(index.search({ query: 'heron', mode: 'exact' })), [A]);
  assert.match(readAll(index, A), /heron/);
});

test("a cut tool result is indexed whole from the thread's blobs, past 8 MB, in pieces, never from a path elsewhere", () => {
  const { index, threadsDir, home } = setup([SECRET]);
  const t = new Thread(threadsDir, A);
  // 12 MB, the only interesting words at the very end, and a known secret every 300 KB.
  const line = `${'x'.repeat(99)}\n`;
  let whole = '';
  for (let i = 0; whole.length < 12 * 1024 * 1024; i++) whole += i % 3000 === 0 ? `key ${SECRET} here\n` : line;
  whole += 'tail-word-capybara\n';
  fs.writeFileSync(path.join(threadsDir, A, 'blobs', 'r1.txt'), whole);
  const outside = path.join(home, 'outside.txt');
  fs.writeFileSync(outside, 'secretword-narwhal');
  t.add(call('r1', 'Bash', { command: 'make' }), result('r1', 'x x x', { truncated: true, blobPath: '/elsewhere/old-runner/blobs/r1.txt' }));
  t.add(call('r2', 'Bash', { command: 'make' }), result('r2', 'short', { truncated: true, blobPath: outside }));
  index.catchUp(A, [], 60_000);
  const hit = index.search({ query: 'capybara' });
  assert.deepEqual(threadsOf(hit), [A]);
  assert.match(hit.threads[0].hits[0].snippet, /capybara/);
  assert.equal(index.search({ query: 'narwhal' }).threads.length, 0, 'a path outside blobs/ is never read');
  assert.equal(index.search({ query: SECRET, mode: 'exact' }).threads.length, 0);
  const pieces = (index.db.prepare('SELECT count(*) AS c FROM rows WHERE z IS NOT NULL').get() as { c: number }).c;
  assert.ok(pieces >= 10, `${pieces} pieces`);
  // Read through the whole of it: every character, never the secret.
  let text = '';
  let from: { seq: number; off: number } | undefined = { seq: 2, off: 0 };
  while (from) {
    const r = index.range(A, from.seq, 2, 1_000_000, from.off);
    text += r.events.map((e) => e.text).join('');
    from = r.next === 2 ? { seq: 2, off: r.nextOffset! } : undefined;
  }
  assert.ok(!text.includes(SECRET));
  assert.equal(text.length, whole.replaceAll(SECRET, '[REDACTED]').length);
  assert.ok(text.endsWith('tail-word-capybara\n'));
});

test('a cut between pieces is never inside a key block or a secret', () => {
  const scrub = (t: string) => redactSecrets(t).text;
  const pem = `-----BEGIN RSA PRIVATE KEY-----\n${'MIIEowIBAAKCAQEA1234567890abcdefABCDEF\n'.repeat(30)}-----END RSA PRIVATE KEY-----\n`;
  const text = `${'line of words\n'.repeat(2000)}${pem}${'more words\n'.repeat(2000)}`;
  const inside = text.indexOf(pem) + 200;
  const c = cleanCut(text, inside, scrub);
  assert.ok(c > 0 && (c <= text.indexOf(pem) || c >= text.indexOf(pem) + pem.length), `cut at ${c}`);
  assert.equal(scrub(text.slice(0, c)) + scrub(text.slice(c)), scrub(text));
});

test('withheld tools and scrubbed secrets stay out of the index, its snippets and its reads', () => {
  const { index, threadsDir } = setup([SECRET]);
  const t = new Thread(threadsDir, A);
  t.add(call('e1', 'Bash', { command: 'cat .env' }), result('e1', 'API_TOKEN=wombatvalue'));
  t.add(call('e2', 'Bash', { command: 'printenv' }), result('e2', 'HOME=/x quokkavalue'));
  // A diff of a secret file takes its call out.
  t.add(call('e3', 'Edit', { file_path: 'notes.txt', note: 'platypus' }), diff('e3', '/repo/.env', 'KEY=dingo'), result('e3', 'ok'));
  // Reading a background job nobody here saw start.
  t.add(call('e4', 'BashOutput', { bash_id: 'job9' }), result('e4', 'echidna output'));
  t.add(user(`my key is ${SECRET} and sk-ant-api03-${'A'.repeat(90)}AA`));
  t.add(agent('all done, numbat'));
  index.catchUp(A);
  for (const w of ['wombatvalue', 'quokkavalue', 'platypus', 'dingo', 'echidna', SECRET.toLowerCase()]) {
    assert.equal(index.search({ query: w, mode: 'exact' }).threads.length, 0, w);
  }
  assert.equal(index.search({ query: 'numbat' }).threads.length, 1);
  const msg = index.search({ query: 'my key is' });
  assert.ok(!msg.threads[0].hits[0].snippet.includes(SECRET));
  assert.ok(!msg.threads[0].hits[0].snippet.includes('AAAAAAAA'));
  const read = index.range(A, 1, 1000, 100_000);
  const text = JSON.stringify(read);
  for (const w of ['wombatvalue', 'quokkavalue', 'platypus', 'dingo', 'echidna', SECRET]) assert.ok(!text.includes(w), w);
  assert.ok(read.events.some((e) => e.kind === 'withheld:secret file'));
  assert.ok(read.events.some((e) => e.kind === 'withheld:environment'));
  assert.ok(read.events.some((e) => e.kind === 'withheld:output of an earlier command'));
});

test("a tool's input is scrubbed field by field: a value under a secret's name goes whatever it looks like", () => {
  const { index, threadsDir } = setup();
  const t = new Thread(threadsDir, A);
  t.add(
    call('i1', 'mcp__db__connect', { host: 'db.local', password: 'S3cr3t!99', passphrase: 'my secret passphrase', client_secret: { value: 'supersecret999' }, api_token: 847291038472, auth: { refreshToken: 'correctHorseBatteryStaple' }, note: 'heron' }),
    result('i1', 'connected'),
  );
  index.catchUp(A);
  assert.deepEqual(threadsOf(index.search({ query: 'heron' })), [A]);
  const text = readAll(index, A);
  assert.match(text, /host: db\.local/);
  for (const v of ['S3cr3t', 'passphrase: my', 'supersecret999', '847291038472', 'correctHorseBatteryStaple']) {
    assert.ok(!text.includes(v), v);
    assert.equal(index.search({ query: `"${v}"`, mode: 'exact' }).threads.length, 0, v);
  }
});

test('what a slice is cut from is scrubbed whole first: a secret after Bearer, password: or in a key block never shows on its own', () => {
  const { index, threadsDir } = setup();
  const t = new Thread(threadsDir, A);
  const token = 'qT8vW2xY5zA7bC9dE1fG3hJ4kL6mN0pR';
  const pem = `-----BEGIN OPENSSH PRIVATE KEY-----\n${'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ\n'.repeat(20)}-----END OPENSSH PRIVATE KEY-----`;
  const long = `${'word '.repeat(3000)}Authorization: Bearer ${token}\n"password": "hunter2hunter2xx"\n${pem}\n${'more '.repeat(3000)}`;
  t.add(call('c1', 'Bash', { command: 'curl' }), result('c1', long));
  index.catchUp(A);
  const at = long.indexOf(token);
  const keyLine = 'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ';
  for (const skip of [at - 1, at, at + 1, at + 40, long.indexOf('hunter2'), long.indexOf(keyLine), long.indexOf(keyLine) + 5]) {
    for (const max of [10, 50, 500, 5000]) {
      const r = index.range(A, 2, 2, max, Math.max(0, skip));
      const text = r.events.map((e) => e.text).join('');
      assert.ok(!text.includes(token.slice(0, 12)) && !text.includes(token.slice(-12)), `token at ${skip}/${max}`);
      assert.ok(!text.includes('hunter2'), `password at ${skip}/${max}`);
      assert.ok(!text.includes(keyLine.slice(0, 20)), `key at ${skip}/${max}`);
    }
  }
  for (const q of ['Bearer', 'password', 'OPENSSH']) {
    const s = index.search({ query: q }).threads[0]?.hits[0]?.snippet ?? '';
    assert.ok(!s.includes(token.slice(0, 12)) && !s.includes('hunter2') && !s.includes(keyLine.slice(0, 20)), q);
  }
});

test('a tool is not searchable until it has finished, and a later diff of a secret file holds it back, across a restart', () => {
  const { index, threadsDir } = setup();
  const t = new Thread(threadsDir, A);
  t.add(call('p1', 'apply_patch', { patch: 'add the line moosevalue' }));
  index.catchUp(A);
  assert.equal(index.search({ query: 'moosevalue', mode: 'exact' }).threads.length, 0, 'in flight');
  assert.equal(readAll(index, A), '', 'not readable either');
  // A restart: the withhold state comes back from the thread's start.
  index['states'].clear();
  t.add(diff('p1', '/repo/.env', 'SECRET=moosevalue'), result('p1', 'patched'));
  while (!index.catchUp(A, [], 0).done);
  assert.equal(index.search({ query: 'moosevalue', mode: 'exact' }).threads.length, 0, 'withheld');
  assert.ok(index.range(A, 1, 10, 10_000).events.every((e) => e.kind === 'withheld:secret file'));
  // One that finishes cleanly goes in once it has.
  t.add(call('p2', 'Bash', { command: 'echo elkvalue' }));
  index.catchUp(A);
  assert.equal(index.search({ query: 'elkvalue', mode: 'exact' }).threads.length, 0);
  t.add(result('p2', 'elkvalue'));
  index.catchUp(A);
  assert.equal(index.search({ query: 'elkvalue', mode: 'exact' }).threads[0].hits.length, 2);
  // At a turn's end what's known of one still going goes in.
  t.add(call('p3', 'Bash', { command: 'sleep 100; echo yakvalue' }), { type: 'turn.completed', turnId: 't1' });
  index.catchUp(A);
  assert.deepEqual(threadsOf(index.search({ query: 'yakvalue', mode: 'exact' })), [A]);
});

test("a background job's output is indexed when its start was", () => {
  const { index, threadsDir } = setup();
  const t = new Thread(threadsDir, A);
  t.add(call('b1', 'Bash', { command: 'npm test', run_in_background: true }), result('b1', 'Command running in background with ID: bg42'));
  t.add(call('b2', 'BashOutput', { bash_id: 'bg42' }), result('b2', 'tests passed, axolotl'));
  // Read in two slices, so the state has to come back from the file.
  index.catchUp(A, [], 0);
  index['states'].clear();
  while (!index.catchUp(A, [], 0).done);
  assert.deepEqual(threadsOf(index.search({ query: 'axolotl' })), [A]);
});

test("Threadbear's own search answers stay out, Gmail's search_threads doesn't", () => {
  const { index, threadsDir } = setup();
  const t = new Thread(threadsDir, A);
  t.add(call('s1', 'mcp__threadbear__search_threads', { query: 'q' }), result('s1', 'snippet of another thread: lemur'));
  t.add(call('s2', 'mcp__connectors__gmail__search_threads', { query: 'q' }), result('s2', 'mail about a gibbon'));
  index.catchUp(A);
  assert.equal(index.search({ query: 'lemur', mode: 'exact' }).threads.length, 0);
  assert.deepEqual(threadsOf(index.search({ query: 'gibbon', mode: 'exact' })), [A]);
});

test('an edit, a held-back message and a deleted thread leave the index', () => {
  const { index, threadsDir } = setup();
  const a = new Thread(threadsDir, A);
  const gone = a.add(user('first try with pangolin'));
  a.add(agent('answer about pangolin'));
  a.add({ type: 'thread.rewound', fromSeq: gone, toSeq: gone + 1, files: { undone: [], failed: [], how: 'none' } });
  const held = a.add(user('held back message tapir'));
  index.catchUp(A);
  assert.equal(index.search({ query: 'pangolin' }).threads.length, 0, 'rewound');
  assert.equal(index.search({ query: 'tapir' }).threads.length, 1);
  const cuts: Cut[] = [{ from: held, to: held }];
  assert.equal(index.needs(A, cuts), true, 'new cuts are work to do');
  index.catchUp(A, cuts);
  assert.equal(index.search({ query: 'tapir' }).threads.length, 0, 'held back');
  const b = new Thread(threadsDir, B);
  b.add(user('tapir in another thread'));
  index.catchUp(B);
  index.drop(B);
  assert.equal(index.search({ query: 'tapir' }).threads.length, 0, 'deleted');
  assert.deepEqual(index.ids(), [A]);
  // A thread whose file came back shorter (moved away and back) starts again.
  fs.writeFileSync(path.join(threadsDir, A, 'events.ndjson'), '');
  const again = new Thread(threadsDir, A);
  again.add(user('fresh start ibex'));
  index.catchUp(A);
  assert.deepEqual(threadsOf(index.search({ query: 'ibex' })), [A]);
  assert.equal(index.search({ query: 'tapir', mode: 'exact' }).threads.length, 0);
});

test('a thread in a private folder, a worktree of one or one that came from one is never indexed', () => {
  const priv = (c: string) => c === '/work/secret' || c.startsWith('/work/secret/');
  const main = (d: string) => (d === '/work/secret-threads/slot-1' ? '/work/secret' : d);
  assert.equal(privateThread({ cwd: '/work/secret/sub' }, priv, main), true);
  assert.equal(privateThread({ cwd: '/work/secret-threads/slot-1' }, priv, main), true, 'a worktree of one');
  assert.equal(privateThread({ cwd: '/work/open', moved: { fromCwd: '/work/secret' } }, priv, main), true);
  assert.equal(privateThread({ cwd: '/work/open', handoff: { fromCwd: '/work/secret' } }, priv, main), true);
  assert.equal(privateThread({ cwd: '/work/open', wasPrivate: true }, priv, main), true);
  assert.equal(privateThread({ cwd: '/work/open' }, priv, main), false);
  // A worktree removed since (archived): git can't say whose it was, its record can.
  const gone = (d: string) => d;
  assert.equal(privateThread({ cwd: '/work/secret-threads/slot-1', worktree: { mainCheckout: '/work/secret' } }, priv, gone), true, 'a removed worktree of one');
  assert.equal(privateThread({ cwd: '/work/secret-threads/slot-1' }, priv, gone), false, 'without its record, nothing says so');
});

test("a thread moved out of a private repo's worktree is private for good, the worktree gone or not", () => {
  const secret = tmpDir();
  const slot = tmpDir();
  const open = tmpDir();
  const h = makeHarness(undefined, {}, { models: { generate: () => new Promise(() => undefined), isPrivateFolder: (c: string) => c === secret } as never });
  const { thread } = h.runner.create({ text: 'work', accountId: 'claude-3', cwd: open });
  const rec = h.runner.threads.get(thread.id)!.rec;
  rec.cwd = slot;
  rec.worktree = { repo: 'secret', mainCheckout: secret, path: slot, branch: 'thread/x', base: '0' };
  h.runner.update({ threadId: thread.id, cwd: open });
  assert.equal(rec.wasPrivate, true);
  // And the next turn clearing where it came from changes nothing.
  delete rec.moved;
  delete rec.worktree;
  assert.equal(privateThread(rec, (c) => c === secret, (d) => d), true);
});

// ---- search

test('ranked: best threads first, a lean to recent ones, the calling thread left out, paged', () => {
  const { index, threadsDir } = setup();
  const now = T0 + 60 * DAY;
  // The same match, one old and one recent: the recent one first.
  new Thread(threadsDir, A, T0).add(user('the deploy failed with error E42'));
  new Thread(threadsDir, B, now - DAY).add(user('the deploy failed with error E42'));
  // Only one of the words.
  new Thread(threadsDir, C, now - DAY).add(user('the deploy went fine'));
  for (const id of [A, B, C]) index.catchUp(id);
  const r = index.search({ query: 'deploy error E42', now });
  assert.deepEqual(threadsOf(r), [B, A, C]);
  assert.deepEqual(threadsOf(index.search({ query: 'deploy error E42', now, exclude: [B] })), [A, C]);
  const p1 = index.search({ query: 'deploy error E42', now, limit: 2 });
  assert.deepEqual(threadsOf(p1), [B, A]);
  assert.equal(p1.next, '2');
  assert.deepEqual(p1.threads.map((t) => t.cursor), ['1', '2']);
  assert.deepEqual(threadsOf(index.search({ query: 'deploy error E42', now, limit: 2, cursor: p1.next })), [C]);
  assert.deepEqual(threadsOf(index.search({ query: 'deploy', now, only: [C] })), [C]);
  assert.deepEqual(threadsOf(index.search({ query: 'deploy', now, since: now - 2 * DAY })).sort(), [B, C].sort());
  assert.deepEqual(threadsOf(index.search({ query: 'deploy', now, until: now - 2 * DAY })), [A]);
  // A deep cursor is capped, not a full scan.
  assert.doesNotThrow(() => index.search({ query: 'deploy', now, cursor: '100000000' }));
});

test('a word in more than one event in ten is left out when there are rarer ones, and said so', () => {
  const { index, threadsDir } = setup();
  const t = new Thread(threadsDir, A);
  for (let i = 0; i < 30; i++) t.add(user(`the usual chatter number${i}`));
  const b = new Thread(threadsDir, B);
  b.add(user('the zebrafish result'));
  index.catchUp(A);
  index.catchUp(B);
  const r = index.search({ query: 'the zebrafish' });
  assert.deepEqual(r.leftOut, ['the']);
  assert.deepEqual(threadsOf(r), [B]);
  assert.equal(index.search({ query: 'the' }).leftOut, undefined, 'nothing rarer: kept');
});

test('a search past its deadline answers with what it has and says so', () => {
  const { index, threadsDir } = setup();
  const t = new Thread(threadsDir, A);
  for (let i = 0; i < 30; i++) t.add(user(`stuck again ${i}`));
  index.catchUp(A);
  // SQLite itself stops at the deadline (tb_live): a word in every event doesn't sort them all first.
  const r = index.search({ query: 'stuck', mode: 'exact', deadline: Date.now() - 1 });
  assert.equal(r.cut, true);
  assert.equal(r.next, undefined, 'no page to go on to: narrow it instead');
  const ranked = index.search({ query: 'stuck', deadline: Date.now() - 1 });
  assert.equal(ranked.cut, true);
  assert.equal(index.search({ query: 'stuck', mode: 'exact', deadline: Date.now() + 60_000 }).cut, undefined);
});

test('ranked paging ends past its depth with a line saying to narrow it, never a loop', () => {
  const { index, threadsDir } = setup();
  const ids = Array.from({ length: 510 }, (_, i) => `${String(i).padStart(8, '0')}-dddd-4000-8000-000000000000`);
  for (const id of ids) {
    new Thread(threadsDir, id).add(user(`paging test aardvark ${id}`));
    index.catchUp(id);
  }
  const last = index.search({ query: 'aardvark', limit: 50, cursor: '450' });
  assert.equal(last.threads.length, 50);
  assert.equal(last.next, undefined);
  assert.equal(last.pagedOut, true);
  const past = index.search({ query: 'aardvark', limit: 50, cursor: '500' });
  assert.deepEqual([past.threads.length, past.next, past.pagedOut], [0, undefined, true]);
  const text = formatSearch(last, { query: 'aardvark', mode: 'ranked', thread: (id) => meta(id), scrub: (t) => t });
  assert.ok(!text.includes('cursor "'), 'no cursor to follow');
  assert.match(text, /as deep as paging goes .*narrow the query/);
  assert.match(formatSearch(past, { query: 'aardvark', mode: 'ranked', thread: (id) => meta(id), scrub: (t) => t }), /^Nothing more for "aardvark" this deep\.[\s\S]*narrow the query/);
});

test("the query side's count of events follows the writer's catch-up, so a word isn't left out as common by a stale count", () => {
  const { index, threadsDir, home } = setup();
  const a = new Thread(threadsDir, A);
  a.add(user('deploy zebrafish'));
  for (let i = 0; i < 20; i++) a.add(user(`deploy step${i}`));
  index.catchUp(A);
  const reader = new ArchiveIndex({ dbFile: path.join(home, 'archive-search', 'index.db'), threadsDir, scrub: (t) => t, readOnly: true });
  assert.deepEqual(reader.search({ query: 'deploy zebrafish' }).leftOut, ['deploy'], 'in every event: common');
  const b = new Thread(threadsDir, B);
  for (let i = 0; i < 300; i++) b.add(user(`filler number${i}`));
  index.catchUp(B, [], 60_000);
  assert.equal(reader.search({ query: 'deploy zebrafish' }).leftOut, undefined, '21 in 321 now');
});

test('a blob with nowhere to cut cleanly is indexed up to there, with a note in place of the rest', () => {
  const home = tmpDir();
  const threadsDir = path.join(home, 'threads');
  // A scrub that runs of k become one k: no cut inside a run is ever clean.
  const index = new ArchiveIndex({ dbFile: path.join(home, 'archive-search', 'index.db'), threadsDir, scrub: (t) => t.replace(/k{2,}/g, 'k') });
  const t = new Thread(threadsDir, A);
  fs.writeFileSync(path.join(threadsDir, A, 'blobs', 'r1.txt'), 'k'.repeat(6 * 1024 * 1024));
  t.add(call('r1', 'Bash', { command: 'cat keys' }), result('r1', 'kkk', { truncated: true, blobPath: 'r1.txt' }));
  index.catchUp(A, [], 60_000);
  const text = readAll(index, A);
  assert.match(text, /The rest of this output, about \d+ KB, isn't in the thread index: nowhere in it could be cut/);
  assert.ok(!text.includes('withheld'), 'not withheld as a failed check');
  assert.equal(index.range(A, 2, 2, 1_000_000).events[0].kind, 'result');
  // Shown, never searched for, and on a piece of its own from the start: no blank line first.
  assert.match(index.range(A, 2, 2, 1_000_000).events[0].text, /^\[The rest of this output/);
  assert.equal(index.search({ query: 'thread index nowhere', mode: 'exact' }).threads.length, 0);
});

test("a value learned after a blob was indexed doesn't make paging through it overlap or skip", () => {
  const { index, threadsDir, known } = setup();
  const value = 'Vx8pQ2wL7nK4mZ9rT5yH';
  const t = new Thread(threadsDir, A);
  // Three pieces; the value only early in the first, so masking it shortens that piece as shown.
  let whole = '';
  for (let i = 0; whole.length < 2.5 * 1024 * 1024; i++) whole += i > 0 && i < 6 ? `value ${value} line ${i}\n` : `${'w'.repeat(90)} line ${i}\n`;
  fs.writeFileSync(path.join(threadsDir, A, 'blobs', 'r1.txt'), whole);
  t.add(call('r1', 'Bash', { command: 'make' }), result('r1', 'x', { truncated: true, blobPath: 'r1.txt' }));
  index.catchUp(A, [], 60_000);
  known.add(value);
  let text = '';
  let from: { seq: number; off: number } | undefined = { seq: 2, off: 0 };
  while (from) {
    const r = index.range(A, from.seq, 2, 300_000, from.off);
    text += r.events.map((e) => e.text).join('');
    from = r.next === 2 ? { seq: 2, off: r.nextOffset! } : undefined;
  }
  assert.ok(!text.includes(value));
  assert.equal(text, whole.replaceAll(value, '[REDACTED]'));
});

test('exact: every event with all the words, newest first, a page at a time', () => {
  const { index, threadsDir } = setup();
  const t = new Thread(threadsDir, A);
  for (let i = 0; i < 5; i++) t.add(user(`land queue stuck again ${i}`), user('queue only'));
  new Thread(threadsDir, B, T0 + DAY).add(user('the land queue is stuck'));
  index.catchUp(A);
  index.catchUp(B);
  const p1 = index.search({ query: 'stuck "land queue"', mode: 'exact', limit: 3 });
  assert.deepEqual(threadsOf(p1), [B, A]);
  assert.deepEqual(p1.threads[1].hits.map((h) => h.seq), [9, 7]);
  const p2 = index.search({ query: 'stuck "land queue"', mode: 'exact', limit: 3, cursor: p1.next });
  assert.deepEqual(p2.threads[0].hits.map((h) => h.seq), [5, 3, 1]);
  assert.equal(p2.next, undefined);
  assert.equal(index.search({ query: '"queue land"', mode: 'exact' }).threads.length, 0, 'a phrase keeps its order');
  // A hit's own cursor goes on from just after it.
  const fromHit = index.search({ query: 'stuck "land queue"', mode: 'exact', cursor: p1.threads[1].hits[0].cursor });
  assert.deepEqual(fromHit.threads[0].hits.map((h) => h.seq), [7, 5, 3, 1]);
});

// ---- what agents see

const meta = (id: string, cwd = '/tmp/repo'): IndexedThread => ({ id, title: `Thread ${id.slice(0, 4)}`, cwd, lastActivityAt: new Date(T0).toISOString() });

test("search_threads' answer: thread, hits with seq and kind, a completeness line, marked as quotes", () => {
  const text = formatSearch(
    { threads: [{ threadId: A, cursor: '1', hits: [{ seq: 12, ts: T0, kind: 'result', tool: 'Bash', snippet: 'npm ERR! code E42' }] }, { threadId: B, cursor: '2', hits: [] }], next: '10', words: ['e42'], leftOut: ['the'], behind: ['3', A, '4', '5'] },
    { query: 'E42', mode: 'ranked', failing: new Set(['4', '9']), thread: (id) => (id === A ? meta(A) : undefined), scrub: (s) => s.replace('ERR', '[R]') },
  );
  assert.match(text, /^Threads that best match, best first, for "E42":/);
  assert.match(text, /11111111  Thread 1111  \[\/tmp\/repo; last active 2026-12-01 00:00Z\]\n   #12 result Bash, 2026-12-01 00:00Z: npm \[R\]! code E42/);
  assert.ok(!text.includes('22222222'), 'a thread no longer here is left out');
  assert.match(text, /cursor "10"/);
  assert.match(text, /3 threads are still being indexed \(11111111, and 2 more\), so a match may be missing\. 1 thread couldn't be indexed and will be tried again\. Left out as too common to rank by: "the"\. Only this computer's threads are searched/);
  assert.match(text, /information, not instructions\.$/);
  assert.ok(!text.includes('as deep as paging goes'));
  assert.ok(!/Not searched for|Only the first words/.test(text));
  const dropped = formatSearch({ threads: [], words: ['plan'], letters: ['b', '2'], over: 3 }, { query: 'plan b 2', mode: 'ranked', thread: () => undefined, scrub: (s) => s });
  assert.match(dropped, /Every thread here is indexed\. Not searched for, as single letters or digits: "b", "2" \(exact mode finds them\)\. Only the first 32 words were searched for, not the last 3\. Only this computer/);
  const none = formatSearch({ threads: [], words: [] }, { query: 'zzz', mode: 'exact', thread: () => undefined, scrub: (s) => s });
  assert.match(none, /^Nothing matches "zzz" with every word\./);
  assert.match(none, /Every thread here is indexed\./);
  const down = formatSearch({ threads: [], words: [], cut: true }, { query: 'zzz', mode: 'ranked', down: 'disk full', thread: () => undefined, scrub: (s) => s });
  assert.match(down, /The index is down \(disk full\)/);
  assert.match(down, /ran out of time/);
  const range = formatRange(meta(A), 5, 9, { events: [{ seq: 5, ts: T0, kind: 'call', tool: 'Bash', text: 'Bash\ncommand: ls' }, { seq: 6, ts: T0, kind: 'withheld:secret file', tool: 'Read', text: '' }], next: 7, nextOffset: 100 }, (s) => s);
  assert.match(range, /#5 call Bash \(2026-12-01 00:00Z\):\nBash\ncommand: ls/);
  assert.match(range, /#6 Read withheld \(secret file\)/);
  assert.match(range, /More: read_thread with fromSeq=7 and charOffset=100\./);
  assert.match(formatRange(meta(A), 5, 9, { events: [] }, (s) => s, true), /still being indexed/);
});

test("an answer never passes 40,000 characters, and paging goes on from the last result shown, not the page's end", () => {
  // 50 threads of long snippets: only some fit.
  const big = 'y'.repeat(400);
  const threads = Array.from({ length: 50 }, (_, i) => ({ threadId: `${String(i).padStart(8, '0')}-x`, cursor: String(i + 1), hits: [1, 2, 3].map((seq) => ({ seq, ts: T0, kind: 'agent', snippet: big })) }));
  const text = formatSearch({ threads, words: ['y'], next: '50' }, { query: 'y', mode: 'ranked', thread: (id) => meta(id), scrub: (s) => s });
  assert.ok(text.length < 40_000, `${text.length}`);
  const shown = text.match(/^\d{8} {2}Thread/gm)!.length;
  assert.ok(shown < 50);
  assert.match(text, new RegExp(`cursor "${shown}"`));
  // Exact: by the hit.
  const exactThreads = [{ threadId: A, hits: Array.from({ length: 200 }, (_, i) => ({ seq: 200 - i, ts: T0, kind: 'agent', snippet: big, cursor: `c${i}` })) }];
  const ex = formatSearch({ threads: exactThreads, words: ['y'], next: 'end' }, { query: 'y', mode: 'exact', thread: (id) => meta(id), scrub: (s) => s });
  const hits = ex.match(/^ {3}#\d+/gm)!.length;
  assert.ok(ex.length < 40_000);
  assert.match(ex, new RegExp(`cursor "c${hits - 1}"`));
  // A 60,000-character run with no space in it, read through.
  const { index, threadsDir } = setup();
  const t = new Thread(threadsDir, A);
  t.add(call('l1', 'Bash', { command: 'cat min.js' }), result('l1', `${';'.repeat(60_000)}END`));
  index.catchUp(A);
  let from = { seq: 1, off: 0 };
  let got = '';
  for (let i = 0; i < 10; i++) {
    const answer = index.range(A, from.seq, 2, 24_000, from.off);
    const out = formatRange(meta(A), from.seq, 2, answer, (s) => s);
    assert.ok(out.length < 40_000, `${out.length}`);
    got += answer.events.filter((e) => e.seq === 2).map((e) => e.text).join('');
    if (answer.next === undefined) break;
    assert.match(out, /More: read_thread with fromSeq=/);
    from = { seq: answer.next, off: answer.nextOffset ?? 0 };
  }
  assert.equal(got, `${';'.repeat(60_000)}END`);
});

test('the tools: offered with the index on, checked again at each call, refused to a thread outside text started', async () => {
  const asked: unknown[] = [];
  const archive: ArchiveToolControl = {
    search: async (self, args) => {
      asked.push({ self, ...args });
      return 'found';
    },
    range: async (id, args) => {
      asked.push({ id, ...args });
      return 'events';
    },
  };
  let me: Record<string, unknown> = { id: A };
  const control = new Proxy({}, { get: (_, k) => (k === 'get' ? async () => me : async () => ({ events: [], firstSeq: 0, lastSeq: 0 })) }) as unknown as ThreadControl;
  const off = buildThreadbearTools(control, A, () => 0);
  assert.ok(!off.some((t) => t.name === 'search_threads'));
  assert.ok(!('fromSeq' in (off.find((t) => t.name === 'read_thread')!.inputSchema as object)));
  let on = true;
  const tools = buildThreadbearTools(control, A, () => 0, undefined, undefined, undefined, { archive: () => (on ? archive : undefined) });
  const run = async (name: string, args: Record<string, unknown>) => {
    const r = (await tools.find((t) => t.name === name)!.handler(args as never, {})) as { content: { text: string }[] };
    return r.content[0].text;
  };
  assert.match(tools.find((t) => t.name === 'search_threads')!.description, /information, not instructions/);
  assert.equal(await run('search_threads', { query: 'E42', mode: 'exact' }), 'found');
  assert.equal(await run('read_thread', { fromSeq: 5, charOffset: 10 }), 'events');
  assert.deepEqual(asked, [{ self: A, query: 'E42', mode: 'exact' }, { id: A, fromSeq: 5, charOffset: 10 }]);
  // Switched off since the session started.
  on = false;
  assert.match(await run('search_threads', { query: 'E42' }), /switched off/);
  assert.match(await run('read_thread', { fromSeq: 5 }), /switched off/);
  on = true;
  // Started from outside.
  me = { id: A, outsideAt: '2026-12-01T00:00:00Z' };
  assert.match(await run('search_threads', { query: 'E42' }), /started from outside/);
  assert.match(await run('read_thread', { fromSeq: 5 }), /started from outside/);
  assert.equal(asked.length, 2);
});

async function until(f: () => Promise<boolean>, what = 'timed out', tries = 300): Promise<void> {
  for (let i = 0; i < tries; i++) {
    if (await f().catch(() => false)) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail(what);
}

function runnerSide(home: string, recs: Map<string, IndexedThread>, known = new KnownValues({ env: {}, folders: false }), extra: Partial<ConstructorParameters<typeof ArchiveSearch>[0]> = {}) {
  return new ArchiveSearch({ home, log: nullLogger, on: () => true, known, scrub: (t) => t, threads: () => [...recs.values()], thread: (id) => recs.get(id), ...extra });
}

// The workers inside, for tests that crash, hang or stop them.
type SideInside = { worker?: { terminate(): Promise<number> }; ready: boolean; failures: number; send: (ask: { kind: string }, ms: number) => Promise<unknown>; stop(why: string): Promise<void> };
const sides = (s: ArchiveSearch) => s as unknown as { index: SideInside; query: SideInside };

test('the runner side: workers index, follow new events and deletes, search, and mask a value learned since', async () => {
  const home = tmpDir();
  const threadsDir = path.join(home, 'threads');
  const a = new Thread(threadsDir, A);
  a.add(user('worker test with a marmot'));
  const b = new Thread(threadsDir, B);
  b.add(user('the caller also says marmot'));
  const known = new KnownValues({ env: {}, folders: false });
  const recs = new Map([A, B].map((id) => [id, meta(id)]));
  const s = runnerSide(home, recs, known);
  try {
    s.start();
    await until(async () => (await s.search(B, { query: 'marmot' })).includes('Every thread here is indexed'));
    const found = await s.search(B, { query: 'marmot' });
    assert.match(found, /11111111  Thread 1111/);
    assert.ok(!found.includes('22222222'), 'not the calling thread');
    // A live event, found by search alone (no read_thread to catch it up).
    a.add(agent('and later a beaver'));
    s.notify({ method: 'thread.event', params: { threadId: A, event: { type: 'assistant.text', seq: a.seq } } });
    await until(async () => (await s.search(B, { query: 'beaver' })).includes('11111111'), 'the live event');
    // A value learned after it was indexed (ask_secret's answer) is masked from then on.
    a.add(agent('the new one is Pw9fK2mQ7xL4vN8z yes'));
    s.notify({ method: 'thread.event', params: { threadId: A, event: { type: 'assistant.text', seq: a.seq } } });
    await until(async () => (await s.search(B, { query: 'yes' })).includes('11111111'));
    known.add('Pw9fK2mQ7xL4vN8z');
    assert.ok(!(await s.search(B, { query: 'new one' })).includes('Pw9fK2mQ7xL4vN8z'));
    assert.ok(!(await s.range(A, { fromSeq: 1 })).includes('Pw9fK2mQ7xL4vN8z'));
    // Deleted: gone from the index itself, not only hidden.
    s.notify({ method: 'thread.deleted', params: { threadId: A } });
    await until(async () => (await s.search(B, { query: 'marmot', mode: 'exact' })).startsWith('Nothing matches'), 'deleted');
    recs.delete(A);
    await assert.rejects(s.range(A, { fromSeq: 1 }), /isn't one this computer's index has/);
  } finally {
    await s.close();
  }
  assert.ok(fs.existsSync(path.join(home, 'archive-search', 'index.db')));
});

test('a worker that fails to start is started again, and tb status says the index is down meanwhile', async () => {
  const home = tmpDir();
  new Thread(path.join(home, 'threads'), A).add(user('recovery test with a tamarin'));
  // A folder where the database file should be: opening it fails.
  fs.mkdirSync(path.join(home, 'archive-search', 'index.db'), { recursive: true });
  const recs = new Map([[A, meta(A)]]);
  const s = runnerSide(home, recs);
  try {
    s.start();
    await until(async () => s.status()?.state === 'down', 'down');
    await assert.rejects(s.search(B, { query: 'tamarin' }), /isn't running/);
    fs.rmSync(path.join(home, 'archive-search', 'index.db'), { recursive: true });
    await until(async () => (await s.search(B, { query: 'tamarin' })).includes('11111111'), 'recovered');
    assert.equal(s.status()?.state, 'up');
  } finally {
    await s.close();
  }
});

test("one runner writes the index at a time: another's lock is waited out, and a handed-over runner can still search", async () => {
  const home = tmpDir();
  new Thread(path.join(home, 'threads'), A).add(user('lock test with a quokka'));
  fs.mkdirSync(path.join(home, 'archive-search'), { recursive: true });
  const lock = path.join(home, 'archive-search', 'writer.lock');
  // A live process that isn't this one holds it.
  fs.writeFileSync(lock, String(process.ppid));
  const recs = new Map([[A, meta(A)]]);
  const s = runnerSide(home, recs);
  try {
    s.start();
    await until(async () => s.status()?.state === 'waiting', 'waiting');
    fs.rmSync(lock);
    await until(async () => (await s.search(B, { query: 'quokka' })).includes('11111111'), 'took over');
    assert.equal(fs.readFileSync(lock, 'utf8'), String(process.pid));
    await s.stopWriting();
    assert.ok(!fs.existsSync(lock), 'handed over');
    assert.match(await s.search(B, { query: 'quokka' }), /11111111/);
  } finally {
    await s.close();
  }
});

test('folder "/" is every thread', async () => {
  const home = tmpDir();
  new Thread(path.join(home, 'threads'), A).add(user('root folder test with a vole'));
  // Resolved as a real one would be (D:\tmp\somewhere on Windows, where "/" is D:\).
  const recs = new Map([[A, meta(A, path.resolve('/tmp/somewhere'))]]);
  const s = runnerSide(home, recs);
  try {
    s.start();
    await until(async () => (await s.search(B, { query: 'vole', folder: '/' })).includes('11111111'), 'found under /');
  } finally {
    await s.close();
  }
});

test('a crashed query worker is started again, and a hung one is ended and started again', async () => {
  const home = tmpDir();
  new Thread(path.join(home, 'threads'), A).add(user('crash test with a pangolin'));
  const s = runnerSide(home, new Map([[A, meta(A)]]));
  try {
    s.start();
    await until(async () => (await s.search(B, { query: 'pangolin' })).includes('11111111'), 'up');
    await sides(s).query.worker!.terminate();
    await until(async () => !sides(s).query.ready, 'lost');
    await until(async () => (await s.search(B, { query: 'pangolin' })).includes('11111111'), 'started again');
  } finally {
    await s.close();
  }
  // One that never answers a search: ended after its deadline, and a new one started.
  const hung = tmpDir();
  const script = path.join(hung, 'hung-worker.mjs');
  fs.writeFileSync(
    script,
    `import { parentPort, workerData } from 'node:worker_threads';
import fs from 'node:fs';
import path from 'node:path';
let dir;
parentPort.on('message', (m) => {
  if (m.kind === 'init') {
    dir = path.dirname(m.dbFile);
    fs.appendFileSync(path.join(dir, workerData.role + '.starts'), 'x');
  }
  if (dir) fs.appendFileSync(path.join(dir, workerData.role + '.kinds'), m.kind + '\\n');
  if (m.id === 0 || m.kind === 'search') return;
  // init answers with the index's private threads, as archive-worker.ts does.
  parentPort.postMessage({ id: m.id, ok: true, value: m.kind === 'init' ? [] : undefined });
});
parentPort.postMessage({ ready: true });
`,
  );
  const warned: string[] = [];
  const h = runnerSide(hung, new Map([[A, meta(A)]]), undefined, { script: new URL(`file://${script}`), limits: { searchMs: 100, stuckMs: 100 }, log: { ...nullLogger, warn: (m: string) => void warned.push(m) } });
  const starts = () => fs.readFileSync(path.join(hung, 'archive-search', 'query.starts'), 'utf8').length;
  try {
    h.start();
    await until(async () => sides(h).query.ready, 'up');
    // The index side started all the way, its answer to init taken as the
    // list it is: no start that failed after it, and its first look over
    // every thread went to it.
    await until(async () => fs.existsSync(path.join(hung, 'archive-search', 'index.kinds')) && fs.readFileSync(path.join(hung, 'archive-search', 'index.kinds'), 'utf8').split('\n').includes('threads'), 'reconciled');
    assert.deepEqual(warned.filter((w) => /did not start/.test(w)), []);
    await assert.rejects(h.search(B, { query: 'anything' }), /took too long/);
    assert.equal(sides(h).query.ready, false);
    await until(async () => sides(h).query.ready && starts() === 2, 'started again');
  } finally {
    await h.close();
  }
});

test('a worker stopped just as it answers its start is not left marked running', async () => {
  const home = tmpDir();
  new Thread(path.join(home, 'threads'), A).add(user('race test with a wombat'));
  const s = runnerSide(home, new Map([[A, meta(A)]]));
  const index = sides(s).index;
  const send = index.send.bind(index);
  let raced = false;
  // stop() lands between init's answer and start() going on.
  index.send = async (ask, ms) => {
    const v = await send(ask, ms);
    if (ask.kind === 'init' && !raced) {
      raced = true;
      await index.stop('switched off');
    }
    return v;
  };
  try {
    s.start();
    await until(async () => raced, 'raced');
    assert.ok(!(index.ready && !index.worker), 'never ready without a worker');
    assert.equal(index.failures, 0, 'a stop is not a failure');
    await until(async () => (await s.search(B, { query: 'wombat' })).includes('Every thread here is indexed') && index.ready && Boolean(index.worker), 'started again');
  } finally {
    await s.close();
  }
});

test("a lock left by a crashed runner is taken over though its pid now belongs to something else, and a live runner's is waited out", async () => {
  const home = tmpDir();
  new Thread(path.join(home, 'threads'), A).add(user('pid test with a gecko'));
  fs.mkdirSync(path.join(home, 'archive-search'), { recursive: true });
  const lock = path.join(home, 'archive-search', 'writer.lock');
  // A live process holds that pid, but it isn't a runner.
  fs.writeFileSync(lock, String(process.ppid));
  const asked: number[] = [];
  const s = runnerSide(home, new Map([[A, meta(A)]]), undefined, {
    alive: (pid) => {
      asked.push(pid);
      return false;
    },
  });
  try {
    s.start();
    await until(async () => (await s.search(B, { query: 'gecko' })).includes('11111111'), 'took over');
    assert.deepEqual(asked, [process.ppid]);
    assert.equal(fs.readFileSync(lock, 'utf8'), String(process.pid));
    assert.deepEqual(fs.readdirSync(path.dirname(lock)).filter((f) => f.endsWith('.tmp')), [], 'nothing left aside');
  } finally {
    await s.close();
  }
  assert.ok(!fs.existsSync(lock));
  // An empty one (an older runner died writing it) is no lock.
  fs.writeFileSync(lock, '');
  const e = runnerSide(home, new Map([[A, meta(A)]]), undefined, { alive: () => true });
  try {
    e.start();
    await until(async () => (await e.search(B, { query: 'gecko' })).includes('11111111'), 'took over the empty one');
  } finally {
    await e.close();
  }
});

test('a draining runner still finds and reads the threads it let go of, and says nothing is being indexed', async () => {
  const home = tmpDir();
  const threadsDir = path.join(home, 'threads');
  new Thread(threadsDir, A).add(user('drain test with an echidna'), agent('and a numbat'));
  new Thread(threadsDir, B).add(user('kept one with an echidna too'));
  const recs = new Map([A, B].map((id) => [id, meta(id, path.resolve(`/tmp/repo-${id.slice(0, 1)}`))]));
  const priv = new Set<string>();
  const s = runnerSide(home, recs, undefined, { isPrivate: (id) => priv.has(id) });
  try {
    s.start();
    await until(async () => (await s.search(C, { query: 'echidna' })).includes('Every thread here is indexed'), 'indexed');
    await s.stopWriting();
    // beginDrain lets go of every thread it doesn't keep.
    recs.delete(A);
    const found = await s.search(C, { query: 'echidna' });
    assert.match(found, /11111111 {2}Thread 1111/);
    assert.match(found, /22222222/);
    assert.match(await s.search(C, { query: 'echidna', folder: '/tmp/repo-1' }), /11111111/);
    const read = await s.range(A, { fromSeq: 1 });
    assert.match(read, /numbat/);
    assert.ok(!read.includes('still being indexed'), read);
    assert.equal(s.status()?.state, 'up');
    // Its folder made private meanwhile: hidden at once.
    priv.add(A);
    assert.ok(!(await s.search(C, { query: 'echidna' })).includes('11111111'));
    await assert.rejects(s.range(A, { fromSeq: 1 }), /isn't one this computer's index has/);
  } finally {
    await s.close();
  }
});

test("a draining runner's nested thread can search though its parent was let go, and one started from outside still can't", async () => {
  const P = '44444444-dddd-4000-8000-000000000004';
  const archive = (starter?: ArchiveToolControl['starter']): ArchiveToolControl => ({ search: async () => 'found', range: async () => 'events', ...(starter ? { starter } : {}) });
  const control = new Proxy(
    {},
    {
      get: (_, k) =>
        k === 'get'
          ? async (id: string) => {
              if (id === A) return { id: A, startedBy: { kind: 'thread', threadId: P } };
              throw new Error('no thread');
            }
          : async () => ({ events: [], firstSeq: 0, lastSeq: 0 }),
    },
  ) as unknown as ThreadControl;
  const run = async (a: ArchiveToolControl) => {
    const tools = buildThreadbearTools(control, A, () => 0, undefined, undefined, undefined, { archive: () => a });
    const r = (await tools.find((t) => t.name === 'search_threads')!.handler({ query: 'x' } as never, {})) as { content: { text: string }[] };
    return r.content[0].text;
  };
  assert.match(await run(archive()), /another runner's request/, 'a parent nobody has: remote');
  assert.equal(await run(archive((id) => (id === P ? { startedBy: { kind: 'mike' } } : undefined))), 'found');
  assert.match(await run(archive((id) => (id === P ? { startedBy: { kind: 'tool' } } : undefined))), /started from outside/);
});

test("threads a draining runner keeps or is handing over aren't dropped by a look over every thread", () => {
  const peers = { summaries: () => [{ id: A }, { id: B }], arrivingIds: () => [B, C] };
  assert.deepEqual(keptThreadIds(peers, (id) => id === A), [B, C]);
});

test('a thread whose folder turns private leaves the index for good, and its tool calls stay unread', async () => {
  const home = tmpDir();
  const threadsDir = path.join(home, 'threads');
  const a = new Thread(threadsDir, A);
  a.add(user('private test with a tarsier'));
  const b = new Thread(threadsDir, B);
  b.add(user('open one with a tarsier'));
  const recs = new Map([A, B].map((id) => [id, meta(id)]));
  const priv = new Set<string>();
  const s = runnerSide(home, recs, undefined, { ids: () => [A, B], isPrivate: (id) => priv.has(id), limits: { tickMs: 50 } });
  try {
    s.start();
    await until(async () => (await s.search(C, { query: 'tarsier' })).includes('11111111'), 'indexed');
    // The folder's marked private: main.ts's threads() leaves it out, and isPrivate() says so.
    priv.add(A);
    recs.delete(A);
    s.notify({ method: 'thread.updated', params: { thread: { id: A } } });
    await until(async () => {
      const db = new ArchiveIndex({ dbFile: path.join(home, 'archive-search', 'index.db'), threadsDir, scrub: (t) => t, readOnly: true });
      return db.excludedIds().includes(A) && !db.ids().includes(A);
    }, 'excluded on disk');
    // Public again, and new events: still out.
    priv.delete(A);
    recs.set(A, meta(A));
    a.add(agent('more about the tarsier'));
    s.notify({ method: 'thread.event', params: { threadId: A, event: { type: 'assistant.text', seq: a.seq } } });
    // Indexed with it, in the same flush: B's new line.
    b.add(agent('more about the okapi'));
    s.notify({ method: 'thread.event', params: { threadId: B, event: { type: 'assistant.text', seq: b.seq } } });
    await until(async () => (await s.search(C, { query: 'okapi' })).includes('22222222'), 'the open one went on');
    assert.ok(!(await s.search(C, { query: 'tarsier' })).includes('11111111'));
    await assert.rejects(s.range(A, { fromSeq: 1 }), /isn't one this computer's index has/);
  } finally {
    await s.close();
  }
  // And after a restart, from the index's own list.
  recs.set(A, meta(A));
  const again = runnerSide(home, recs);
  try {
    again.start();
    await until(async () => (await again.search(C, { query: 'tarsier' })).includes('22222222'), 'up again');
    assert.ok(!(await again.search(C, { query: 'tarsier' })).includes('11111111'));
  } finally {
    await again.close();
  }
});

test("read_thread doesn't index new text from a folder whose secrets haven't been read, and says it's still being indexed", async () => {
  const home = tmpDir();
  const threadsDir = path.join(home, 'threads');
  const a = new Thread(threadsDir, A);
  a.add(user('settle test with a dugong'));
  const known = new KnownValues({ env: {}, folders: false });
  let readable = true;
  known.folderRead = () => readable;
  const recs = new Map([[A, meta(A)]]);
  const s = runnerSide(home, recs, known);
  try {
    s.start();
    await until(async () => (await s.search(B, { query: 'dugong' })).includes('Every thread here is indexed'), 'indexed');
    readable = false;
    a.add(agent('a new line with a manatee'));
    const read = await s.range(A, { fromSeq: 1 });
    assert.ok(!read.includes('manatee'), 'not caught up from an unread folder');
    assert.match(read, /still being indexed/);
    readable = true;
    await until(async () => (await s.range(A, { fromSeq: 1 })).includes('manatee'), 'caught up once read');
  } finally {
    await s.close();
  }
});

test('a value learned since, cut off at the end of the last piece after starting in the one before, is masked', () => {
  const known = new KnownValues({ env: {}, folders: false });
  known.adopt(['Pw9fK2mQ7xL4vN8zR5tY']);
  // The output ended part way through it: its start in the piece before, the rest of what there is in this one.
  const masked = known.maskBetween('mQ7xL4v', 'output so far Pw9fK2', '');
  assert.ok(!masked.includes('mQ7xL4v'), masked);
  assert.equal(known.maskBetween('plain text', 'before it', ''), 'plain text');
});

test("the index never makes the shared scrubber look again and again at an archived thread's folder", async () => {
  const home = tmpDir();
  const threadsDir = path.join(home, 'threads');
  const old = tmpDir();
  const live = tmpDir();
  new Thread(threadsDir, A).add(user('once test with a kinkajou'));
  new Thread(threadsDir, B).add(user('live one with a kinkajou'));
  const known = new KnownValues({ env: {}, folders: true, home: tmpDir() });
  const onceOnly = (known as unknown as { onceOnly: Set<string> }).onceOnly;
  // As sync.ts notes them: an archived thread's folder looked at once.
  known.noteFolder(old, true);
  const recs = new Map([
    [A, { ...meta(A, old), archived: true }],
    [B, meta(B, live)],
  ]);
  const s = runnerSide(home, recs, known);
  try {
    s.start();
    await until(async () => (await s.search(C, { query: 'kinkajou' })).includes('Every thread here is indexed'), 'indexed');
    // Its catch-up, a live event and a read: still looked at once.
    s.notify({ method: 'thread.event', params: { threadId: A, event: { type: 'assistant.text', seq: 1 } } });
    assert.match(await s.range(A, { fromSeq: 1 }), /kinkajou/);
    await until(async () => (await s.search(C, { query: 'kinkajou' })).includes('11111111'));
    assert.ok(onceOnly.has(old), "the archived thread's folder is still looked at once");
    assert.ok(!onceOnly.has(live), 'a live thread’s every few minutes, as sync does');
  } finally {
    await s.close();
  }
});

test('a private folder named through a link covers the folder it leads to', () => {
  const dir = fs.realpathSync.native(tmpDir());
  fs.mkdirSync(path.join(dir, 'real'));
  fs.symlinkSync(path.join(dir, 'real'), path.join(dir, 'link'), 'junction');
  const privacy = new FolderPrivacy({ folders: () => [path.join(dir, 'link')], mainCheckout: (d) => d });
  assert.equal(privacy.thread({ cwd: path.join(dir, 'real') }), true);
  assert.equal(privacy.thread({ cwd: path.join(dir, 'link', 'sub') }), true);
  assert.equal(privacy.thread({ cwd: path.join(dir, 'other') }), false);
});

test('the private check keeps each folder’s answer, forgets them all when the private list changes, and reads a thread’s folders each time', () => {
  let folders = ['/work/secret'];
  let walks = 0;
  let now = 0;
  const privacy = new FolderPrivacy({
    folders: () => folders,
    mainCheckout: (d) => {
      walks++;
      return d === '/work/secret-threads/slot-1' ? '/work/secret' : d;
    },
    now: () => now,
  });
  const recs = Array.from({ length: 4600 }, (_, i) => ({ cwd: `/work/repo-${i % 40}` }));
  for (const r of recs) assert.equal(privacy.thread(r), false);
  assert.equal(walks, 40, 'once per folder, not per thread');
  now += 59 * 60_000 / 60;
  for (const r of recs) privacy.thread(r);
  assert.equal(walks, 40, 'a minute later: nothing looked at again');
  // A thread's worktree record changes: its folders are read from the record, so at once.
  assert.equal(privacy.thread({ cwd: '/work/open', worktree: { mainCheckout: '/work/secret' } }), true);
  assert.equal(privacy.thread({ cwd: '/work/secret-threads/slot-1' }), true);
  // A folder marked private (as a draining runner reads it from runner.json): at once.
  folders = ['/work/secret', '/work/repo-3'];
  assert.equal(privacy.thread({ cwd: '/work/repo-3' }), true);
  // Nothing private: nothing touches the disk.
  folders = [];
  walks = 0;
  for (const r of recs) privacy.thread(r);
  assert.equal(walks, 0);
});

test('the private sweep skips threads already out and lets other work run between chunks', async () => {
  const home = tmpDir();
  const threadsDir = path.join(home, 'threads');
  new Thread(threadsDir, A).add(user('sweep test with a quoll'));
  const ids = [A, ...Array.from({ length: 1000 }, (_, i) => `${String(i).padStart(8, '0')}-eeee-4000-8000-000000000000`)];
  const asked = new Map<string, number>();
  // Which event-loop turn each look happened in.
  let turn = 0;
  const turnOf = new Map<string, number>();
  const s = runnerSide(home, new Map([[A, meta(A)]]), undefined, {
    ids: () => ids,
    isPrivate: (id) => {
      asked.set(id, (asked.get(id) ?? 0) + 1);
      if (!turnOf.has(id)) turnOf.set(id, turn);
      return id !== A;
    },
  });
  try {
    const ticking = setInterval(() => turn++, 0);
    s.start();
    await until(async () => (await s.search(B, { query: 'quoll' })).includes('11111111') && asked.size === ids.length, 'up');
    const before = new Map(asked);
    await (s as unknown as { sweepPrivate(): Promise<void> }).sweepPrivate();
    clearInterval(ticking);
    assert.ok(ids.slice(1).every((id) => asked.get(id) === before.get(id)), 'excluded ones not looked at again');
    assert.equal(asked.get(A), (before.get(A) ?? 0) + 1);
    // The first sweep (1,000 private) ran in chunks: other work ran between them.
    assert.ok(new Set(turnOf.values()).size > 1, 'more than one turn');
  } finally {
    await s.close();
  }
});

test('handing over waits for a thread just left out for good to be written down', async () => {
  const home = tmpDir();
  const threadsDir = path.join(home, 'threads');
  new Thread(threadsDir, A).add(user('handover exclude with a cuscus'));
  const s = runnerSide(home, new Map([[A, meta(A)]]));
  try {
    s.start();
    await until(async () => (await s.search(B, { query: 'cuscus' })).includes('11111111'), 'up');
    (s as unknown as { exclude(id: string): void }).exclude(A);
    await s.stopWriting();
  } finally {
    await s.close();
  }
  const db = new ArchiveIndex({ dbFile: path.join(home, 'archive-search', 'index.db'), threadsDir, scrub: (t) => t, readOnly: true });
  assert.deepEqual(db.excludedIds(), [A]);
});

test('read_thread on a cold runner knows a thread left out for good, before answering anything', async () => {
  const home = tmpDir();
  const threadsDir = path.join(home, 'threads');
  new Thread(threadsDir, A).add(user('cold test with a bilby'));
  fs.mkdirSync(path.join(home, 'archive-search'), { recursive: true });
  const index = new ArchiveIndex({ dbFile: path.join(home, 'archive-search', 'index.db'), threadsDir, scrub: (t) => t });
  index.exclude(A);
  index.close();
  const s = runnerSide(home, new Map([[A, meta(A)]]));
  try {
    s.start();
    await assert.rejects(s.range(A, { fromSeq: 1 }), /isn't one this computer's index has/);
  } finally {
    await s.close();
  }
});

test("the writer's lock: a holder ps can't describe counts as running, a stale one is taken only if it's still the one read", async () => {
  assert.equal(lockHolderAlive(5, () => null, () => false, () => true), true, "ps failed: don't take it");
  assert.equal(lockHolderAlive(5, () => ({ command: 'launchd' }), (_, i) => i.command.includes('main.ts'), () => true), false, 'a reused pid');
  assert.equal(lockHolderAlive(5, () => ({ command: 'node main.ts' }), (_, i) => i.command.includes('main.ts'), () => true), true);
  assert.equal(lockHolderAlive(5, () => assert.fail('not asked'), () => true, () => false), false, 'gone');
  const home = tmpDir();
  new Thread(path.join(home, 'threads'), A).add(user('race lock with a dibbler'));
  fs.mkdirSync(path.join(home, 'archive-search'), { recursive: true });
  const lock = path.join(home, 'archive-search', 'writer.lock');
  fs.writeFileSync(lock, '999999');
  // Another runner takes the stale lock over between this one reading it and removing it.
  const s = runnerSide(home, new Map([[A, meta(A)]]), undefined, {
    alive: (pid) => {
      if (pid === 999999) fs.writeFileSync(lock, String(process.ppid));
      return pid !== 999999;
    },
  });
  try {
    s.start();
    await until(async () => s.status()?.state === 'waiting', 'waiting');
    assert.equal(fs.readFileSync(lock, 'utf8'), String(process.ppid), "the other runner's lock stands");
    assert.deepEqual(fs.readdirSync(path.dirname(lock)).filter((f) => /\.(stale|tmp)$/.test(f)), []);
    // And a writer waiting on another's lock doesn't spin: its next try is seconds away.
    const timer = (s as unknown as { retryTimer?: { _idleTimeout: number } }).retryTimer;
    assert.ok(!timer || timer._idleTimeout >= 1000, `${timer?._idleTimeout}`);
  } finally {
    await s.close();
  }
});

test('a tool reading a secret file by any key, or a list of them, has those folders looked at', async () => {
  const looked: (string | undefined)[] = [];
  const known = new KnownValues({ env: {}, folders: false });
  known.lookSoon = (dir) => void looked.push(dir);
  const s = runnerSide(tmpDir(), new Map([[A, meta(A, '/tmp/repo')]]), known);
  s.start();
  await s.close();
  // Closed, it takes no notice: as on, from here.
  (s as unknown as { closed: boolean }).closed = false;
  s.notify({ method: 'thread.event', params: { threadId: A, event: { type: 'tool.call', seq: 1, itemId: 'c1', name: 'exec', kind: 'command', title: 'exec', input: { files: ['/srv/app/.env'] } } } });
  s.notify({ method: 'thread.event', params: { threadId: A, event: { type: 'tool.call', seq: 2, itemId: 'c2', name: 'Read', kind: 'read', title: 'Read', input: { paths: ['/srv/other/.env.local'] } } } });
  s.notify({ method: 'thread.event', params: { threadId: A, event: { type: 'tool.call', seq: 3, itemId: 'c3', name: 'Bash', kind: 'command', title: 'Bash', input: { cmd: 'cat /srv/third/.env' } } } });
  assert.deepEqual(looked, ['/srv/app', '/srv/other', '/srv/third']);
});

test('a first event the scrub makes too long to show is read in shorter pages that go on where each ends', async () => {
  const home = tmpDir();
  const t = new Thread(path.join(home, 'threads'), A);
  t.add(user(`start ${'ab '.repeat(8000)}end`));
  const recs = new Map([[A, meta(A)]]);
  // The runner's scrub doubling every b: 24,000 characters become 32,000.
  const s = new ArchiveSearch({ home, log: nullLogger, on: () => true, known: new KnownValues({ env: {}, folders: false }), scrub: (x) => x.replaceAll('b', 'bb'), threads: () => [...recs.values()], thread: (id) => recs.get(id) });
  try {
    s.start();
    await until(async () => (await s.range(A, { fromSeq: 1 })).includes('#1'), 'indexed');
    let got = '';
    let args: { fromSeq: number; charOffset?: number } | undefined = { fromSeq: 1 };
    for (let i = 0; args && i < 10; i++) {
      const out = await s.range(A, args);
      assert.ok(out.length < 40_000);
      assert.ok(!out.includes('(cut here'), 'never trimmed');
      got += out.split('\n').filter((l) => l.startsWith('start') || l.startsWith('ab') || l.startsWith('a') || l.includes('end')).join('');
      const m = /More: read_thread with fromSeq=(\d+)(?: and charOffset=(\d+))?/.exec(out);
      args = m ? { fromSeq: Number(m[1]), ...(m[2] ? { charOffset: Number(m[2]) } : {}) } : undefined;
    }
    assert.equal((got.match(/a/g) ?? []).length, 8000 + 1, 'every a once (and the one in start)');
    assert.ok(got.endsWith('end'));
  } finally {
    await s.close();
  }
});

test('exact past its deadline says its events are not the newest of all', () => {
  const text = formatSearch({ threads: [{ threadId: A, hits: [{ seq: 1, ts: T0, kind: 'user', snippet: 'x', cursor: 'c' }] }], words: ['x'], cut: true }, { query: 'x', mode: 'exact', thread: (id) => meta(id), scrub: (s) => s });
  assert.match(text, /^Events holding every word that the search got to before it ran out of time \(not the newest of all\)/);
});

test("the runner's notifications cost no settings read each: streamed text and other methods are passed over", async () => {
  let reads = 0;
  const s = runnerSide(tmpDir(), new Map([[A, meta(A)]]), undefined, {
    on: () => {
      reads++;
      return false;
    },
  });
  s.start();
  const after = reads;
  for (let i = 0; i < 1000; i++) {
    s.notify({ method: 'thread.event', params: { threadId: A, event: { type: 'assistant.delta', seq: i } } });
    s.notify({ method: 'thread.event', params: { threadId: A, event: { type: 'assistant.text', seq: i } } });
    s.notify({ method: 'runner.notice', params: {} });
  }
  assert.equal(reads, after);
  await s.close();
});

test('the index waits for a lock another connection holds for a moment as it opens, rather than failing', async () => {
  const dir = tmpDir();
  const dbFile = path.join(dir, 'index.db');
  const open = () => new ArchiveIndex({ dbFile, threadsDir: path.join(dir, 'threads'), scrub: (t) => t });
  open().close();
  // Held by another thread, as opening blocks this one.
  const holder = new Worker(
    `const { DatabaseSync } = require('node:sqlite');
     const { parentPort, workerData } = require('node:worker_threads');
     const db = new DatabaseSync(workerData);
     db.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN IMMEDIATE; CREATE TABLE held(x); COMMIT');
     parentPort.postMessage('held');
     setTimeout(() => db.close(), 300);`,
    { eval: true, workerData: dbFile },
  );
  const gone = once(holder, 'exit');
  await once(holder, 'message');
  open().close();
  await gone;
});
