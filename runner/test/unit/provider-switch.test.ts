// Moving a thread to another login while a turn runs (as in T3 Code): the
// turn carries on where it started and says so, and the next message from
// Alex stops it and starts its own turn on the new login, with a handoff
// that has the work between messages, not only the chat.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { FakeAccounts, makeHarness, tick, withCodex } from '../helpers/fakes.ts';
import { combineHandoff, historyItems, selectHistory } from '../../src/handoff-history.ts';
import { placePictures } from '../../src/pictures.ts';
import type { ImageRef, PersistedEvent } from '../../src/protocol.ts';

function harness() {
  return makeHarness(undefined, {}, { accounts: new FakeAccounts(withCodex()) });
}

const notes = (h: { events(id: string): PersistedEvent[] }, id: string): string[] => h.events(id).filter((e) => e.type === 'system.note').map((e) => e.text);

// A Codex turn that has run a command and said something, still going.
function codexMidTurn(h: ReturnType<typeof harness>) {
  const { thread } = h.runner.create({ text: 'build the sign-in button', accountId: 'codex-main' });
  const c = h.codex.last;
  c.init('019a-1', 'gpt-6.1-sol');
  c.out({ kind: 'event', event: { type: 'tool.call', itemId: 't1', name: 'shell', kind: 'command', title: 'swift test --filter SignIn', input: {} } });
  c.out({ kind: 'event', event: { type: 'tool.result', itemId: 't1', ok: false, text: 'error: no such module Foo', truncated: false, images: [] } });
  c.text('m1', 'Working on the button');
  return { thread, c };
}

test('a switch mid-turn says the turn carries on, and the next message stops it and hands over', async () => {
  const h = harness();
  const { thread, c } = codexMidTurn(h);
  h.runner.update({ threadId: thread.id, accountId: 'claude-3', model: 'opus' });
  assert.equal(c.ended, false, 'the running turn is left alone');
  assert.ok(notes(h, thread.id).some((n) => /takes over from your next message, which stops this turn\.$/.test(n)), notes(h, thread.id).join(' | '));

  h.runner.send(thread.id, 'explain it simply');
  await tick();
  assert.equal(c.interrupts, 1, 'the Codex turn is stopped');
  assert.equal(c.sent.length, 1, 'the message never went to Codex');
  assert.ok(notes(h, thread.id).some((n) => /^Stopped here so .+ can take over\.$/.test(n)));

  c.result('interrupted');
  await tick();
  const cl = h.adapter.last;
  assert.equal(cl.opts.resume, false);
  const first = cl.sent[0].text;
  assert.match(first, /^\[Threadbear handoff\] This conversation moved from the .+ login to .+, so this is a fresh session\. The thread so far:/);
  assert.match(first, /User: build the sign-in button/);
  assert.match(first, /Tool: swift test --filter SignIn\n  failed: error: no such module Foo/);
  assert.match(first, /Assistant: Working on the button/);
  assert.match(first, /\[End of handoff\. The new message follows\.\]\n\nexplain it simply$/);
  // The message is in the transcript, on the new turn.
  const msgs = h.events(thread.id).filter((e) => e.type === 'user.message').map((e) => e.text);
  assert.deepEqual(msgs, ['build the sign-in button', 'explain it simply']);
});

test('a switch mid-turn with no message after lets the turn finish; the next one starts on the new login', async () => {
  const h = harness();
  const { thread, c } = codexMidTurn(h);
  h.runner.update({ threadId: thread.id, accountId: 'claude-3' });
  c.result();
  await tick();
  assert.equal(c.interrupts, 0);
  h.runner.send(thread.id, 'next');
  await tick();
  assert.match(h.adapter.last.sent[0].text, /^\[Threadbear handoff\][\s\S]*next$/);
});

test("a queued message (a schedule's) waits for the turn rather than stopping it", async () => {
  const h = harness();
  const { thread, c } = codexMidTurn(h);
  h.runner.update({ threadId: thread.id, accountId: 'claude-3' });
  h.runner.send(thread.id, 'scheduled check', [], { origin: 'schedule', queue: true });
  await tick();
  assert.equal(c.interrupts, 0);
});

test('a message mid-turn with no switch waiting still steers into the turn', async () => {
  const h = harness();
  const { thread, c } = codexMidTurn(h);
  h.runner.send(thread.id, 'also make it blue');
  await tick();
  assert.equal(c.interrupts, 0);
  assert.equal(c.sent.at(-1)!.text, 'also make it blue');
});

// ------------------------------------------------------------ the history

let seq = 0;
const ev = (body: Record<string, unknown>, turnId = 't'): PersistedEvent => ({ seq: ++seq, ts: '', threadId: 'x', turnId, ...body }) as unknown as PersistedEvent;

test('history keeps the first message, the latest exchange, and marks the gap', () => {
  const events = [ev({ type: 'user.message', text: 'first ask', images: [] })];
  for (let i = 0; i < 200; i++) events.push(ev({ type: 'assistant.text', itemId: `a${i}`, text: `filler ${i} `.repeat(20) }));
  events.push(ev({ type: 'user.message', text: 'latest ask', images: [] }));
  events.push(ev({ type: 'assistant.text', itemId: 'z', text: 'latest reply' }));
  events.push(ev({ type: 'user.message', text: 'the new message', images: [] }, 'now'));
  const { lines, omitted } = selectHistory(historyItems(events, 'now'), 4000);
  assert.equal(lines[0], 'User: first ask');
  assert.equal(lines[1], '[…]');
  assert.deepEqual(lines.slice(-2), ['User: latest ask', 'Assistant: latest reply']);
  assert.ok(omitted > 150);
  assert.ok(!lines.some((l) => l.includes('the new message')), "the turn's own message follows the note instead");
  assert.ok(lines.join('\n\n').length <= 4000);
});

test('history folds results into their tool calls and lists edited files once per edit', () => {
  const events = [
    ev({ type: 'tool.call', itemId: 'c', name: 'shell', kind: 'command', title: 'npm test', input: {} }),
    ev({ type: 'tool.result', itemId: 'c', ok: true, text: 'x'.repeat(1000), truncated: false, images: [] }),
    ev({ type: 'edit.diff', itemId: 'e', path: 'a.ts', hunks: [] }),
    ev({ type: 'edit.diff', itemId: 'e', path: 'a.ts', hunks: [] }),
    ev({ type: 'error', message: 'boom' }),
  ];
  const { lines } = selectHistory(historyItems(events));
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^Tool: npm test\n  → x{300}…$/);
  assert.equal(lines[1], 'Edited: a.ts');
  assert.equal(lines[2], 'Error: boom');
});

test('history includes attached pictures, renumbers with new-message pictures, and guards stray markers', () => {
  const img = (name: string): ImageRef => ({ path: `/media/${name}.png`, mediaType: 'image/png' });
  const events = [
    ev({ type: 'user.message', text: '[Picture 1] why did this leak?', images: [img('a')] }, 't1'),
    ev({ type: 'assistant.text', itemId: 'a1', text: 'In [Picture 1] the marker mentions [Picture 2].' }, 't1'),
    ev({ type: 'user.message', text: 'unplaced screenshot from phone', images: [img('b')] }, 't2'),
  ];
  const { lines, images } = selectHistory(historyItems(events), undefined, { trailingImages: 1 });
  assert.deepEqual(images.map((i) => i.path), ['/media/a.png', '/media/b.png']);
  assert.equal(lines[0], 'User: [Picture 1] why did this leak?');
  // [Picture 1] was already placed by User 1 so stays untouched; [Picture 2]
  // hadn't been placed yet so is neutralized to avoid stealing img('b').
  assert.equal(lines[1], 'Assistant: In [Picture 1] the marker mentions [Picture #2].');
  assert.equal(lines[2], 'User: [Picture 2] unplaced screenshot from phone');

  const combined = combineHandoff(
    `[Threadbear handoff]\n\n${lines.join('\n\n')}\n\n[End of handoff.]\n\n`,
    images,
    '[Picture 1] compare with this new shot',
    [img('c')],
  );
  assert.deepEqual(combined.images.map((i) => i.path), ['/media/a.png', '/media/b.png', '/media/c.png']);
  assert.match(combined.text, /\[Picture 3\] compare with this new shot$/);
  // placePictures places each picture directly after its owning message, never before the handoff.
  const placed = placePictures(combined.text, combined.images);
  assert.equal('text' in placed[0], true, 'no picture should float ahead of the handoff header');
  const order = placed.filter((p): p is { image: ImageRef } => 'image' in p).map((p) => p.image.path);
  assert.deepEqual(order, ['/media/a.png', '/media/b.png', '/media/c.png']);
});

test('history caps pictures to newest first and marks omitted or unavailable ones safely', () => {
  const img = (name: string): ImageRef => ({ path: `/media/${name}.png`, mediaType: 'image/png' });
  const events = [
    ev({ type: 'user.message', text: '[Picture 1] old one [Picture 2] missing', images: [img('old'), img('gone')] }, 't1'),
    ev({ type: 'user.message', text: '[Picture 1] newer one', images: [img('new')] }, 't2'),
  ];
  const { lines, images } = selectHistory(historyItems(events), undefined, {
    maxImages: 1,
    trailingImages: 1,
    resolveImage: (ref) => (ref.path.endsWith('gone.png') ? undefined : ref),
  });
  assert.deepEqual(images.map((i) => i.path), ['/media/new.png']);
  assert.equal(lines[0], 'User: [Picture 1 omitted] old one [Picture 2 unavailable] missing');
  assert.equal(lines[1], 'User: [Picture 1] newer one');
});

test('history remaps assistant picture references to match their user message and neutralizes colliding body literals', () => {
  const img = (name: string): ImageRef => ({ path: `/media/${name}.png`, mediaType: 'image/png' });
  const events = [
    ev({ type: 'user.message', text: '[Picture 1] shot A', images: [img('a')] }, 't1'),
    ev({ type: 'assistant.text', itemId: 'a1', text: '[Picture 1] shows A.' }, 't1'),
    ev({ type: 'user.message', text: '[Picture 1] shot B', images: [img('b')] }, 't2'),
    ev({ type: 'assistant.text', itemId: 'a2', text: '[Picture 1] shows B.' }, 't2'),
  ];
  const { lines, images } = selectHistory(historyItems(events), undefined, { trailingImages: 1 });
  assert.deepEqual(images.map((i) => i.path), ['/media/a.png', '/media/b.png']);
  assert.equal(lines[1], 'Assistant: [Picture 1] shows A.');
  assert.equal(lines[2], 'User: [Picture 2] shot B');
  assert.equal(lines[3], 'Assistant: [Picture 2] shows B.', 'assistant ref to B follows B to [Picture 2]');

  // A literal "[Picture 3]" in the new message body must not steal the new
  // attachment when offset=2 shifts the new message's [Picture 1] to [Picture 3].
  const combined = combineHandoff(
    `[Threadbear handoff]\n\n${lines.join('\n\n')}\n\n[End of handoff.]\n\n`,
    images,
    'The docs literally say [Picture 3]. Here is shot C: [Picture 1]',
    [img('c')],
  );
  assert.match(combined.text, /The docs literally say \[Picture #3\]\. Here is shot C: \[Picture 3\]$/);
  const placed = placePictures(combined.text, combined.images);
  const idxOfC = placed.findIndex((p) => 'image' in p && p.image.path === '/media/c.png');
  const beforeC = idxOfC > 0 ? placed[idxOfC - 1] : undefined;
  assert.ok(beforeC && 'text' in beforeC && beforeC.text.endsWith('Here is shot C: [Picture 3]'));

  // An attachment-free follow-up body referencing [Picture 1] also follows the
  // latest user message's renumbering to [Picture 2].
  const selNoTrailing = selectHistory(historyItems(events));
  const followUp = combineHandoff(
    `[Threadbear handoff]\n\n${selNoTrailing.lines.join('\n\n')}\n\n[End of handoff.]\n\n`,
    selNoTrailing.images,
    'Explain the error in my last screenshot, [Picture 1].',
    [],
    { lastUser: selNoTrailing.lastUser, afterGap: selNoTrailing.afterGap },
  );
  assert.match(followUp.text, /Explain the error in my last screenshot, \[Picture 2\]\.$/);

  // Across a budget-omitted gap, an assistant's "[Picture 1]" referring to an
  // omitted later picture must not silently point back to pre-gap picture A.
  const gappedEvents = [
    ev({ type: 'user.message', text: '[Picture 1] first shot A', images: [img('a')] }, 'g1'),
    ...Array.from({ length: 40 }, (_, i) => ev({ type: 'assistant.text', itemId: `fill-${i}`, text: `filler ${i} `.repeat(30) }, 'g2')),
    ev({ type: 'user.message', text: '[Picture 1] omitted shot B ' + 'x'.repeat(1500), images: [img('b')] }, 'g3'),
    ev({ type: 'user.message', text: 'latest text-only question', images: [] }, 'g4'),
    ev({ type: 'assistant.text', itemId: 'g4-a', text: 'In [Picture 1], the error is on line 4.' }, 'g4'),
  ];
  const gapped = selectHistory(historyItems(gappedEvents), 400);
  assert.ok(gapped.lines.includes('[…]'));
  assert.ok(gapped.lines.some((l) => l.includes('In [Picture 1 omitted], the error is on line 4.')), gapped.lines.join('\n'));

  // Even when everything supplied fits the char budget, a read-window gap
  // between head (1..50) and tail (400..1000) resets picture context so a
  // recent "[Picture 1]" cannot silently point back to seq 1's picture A.
  const windowedEvents = [
    { seq: 1, ts: '', threadId: 'x', turnId: 'w1', type: 'user.message', text: '[Picture 1] first shot A', images: [img('a')] },
    { seq: 900, ts: '', threadId: 'x', turnId: 'w9', type: 'user.message', text: 'latest text-only follow-up', images: [] },
    { seq: 901, ts: '', threadId: 'x', turnId: 'w9', type: 'assistant.text', itemId: 'w9-a', text: 'In [Picture 1], the error is on line 4.' },
  ] as unknown as PersistedEvent[];
  const windowed = selectHistory(historyItems(windowedEvents), undefined, { windowGapAfterSeq: 50 });
  assert.ok(windowed.lines.includes('[…]'));
  assert.ok(windowed.lines.some((l) => l.includes('In [Picture 1 omitted], the error is on line 4.')), windowed.lines.join('\n'));
  const windowedFollowUp = combineHandoff(
    `[Threadbear handoff]\n\n${windowed.lines.join('\n\n')}\n\n[End of handoff.]\n\n`,
    windowed.images,
    'What about [Picture 1]?',
    [],
    { lastUser: windowed.lastUser, afterGap: windowed.afterGap },
  );
  assert.match(windowedFollowUp.text, /What about \[Picture 1 omitted\]\?$/);

  // Even when the tail produces no selected history items at all, a read-window
  // gap still prevents an attachment-free follow-up from pointing back to seq 1.
  const emptyTailEvents = [
    { seq: 1, ts: '', threadId: 'x', turnId: 'w1', type: 'user.message', text: '[Picture 1] first shot A', images: [img('a')] },
  ] as unknown as PersistedEvent[];
  const emptyTail = selectHistory(historyItems(emptyTailEvents), undefined, { windowGapAfterSeq: 50 });
  const emptyTailFollowUp = combineHandoff(
    `[Threadbear handoff]\n\n${emptyTail.lines.join('\n\n')}\n\n[End of handoff.]\n\n`,
    emptyTail.images,
    'What about [Picture 1]?',
    [],
    { lastUser: emptyTail.lastUser, afterGap: emptyTail.afterGap },
  );
  assert.match(emptyTailFollowUp.text, /What about \[Picture 1 omitted\]\?$/);
});

test('switching providers carries attached pictures from the thread media folder and rejects foreign paths', async () => {
  const h = harness();
  const { thread } = h.runner.create({ text: '[Picture 1] Any idea why this leaked?', accountId: 'claude-3' });
  const media = h.store.mediaDir(thread.id);
  fs.mkdirSync(media, { recursive: true });
  const pic1 = path.join(media, 'shot1.png');
  const pic2 = path.join(media, 'shot2.png');
  fs.writeFileSync(pic1, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  fs.writeFileSync(pic2, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  // Record pic1 on the first user.message (simulating an uploaded attachment)
  // and finish turn 1 interrupted, as when stopping a wrong-model turn.
  const log = h.store.log(thread.id);
  const ev1 = log.read(1, 1)[0];
  assert.equal(ev1.type, 'user.message');
  const evFile = path.join(h.store.threadDir(thread.id), 'events.ndjson');
  const raw = fs.readFileSync(evFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  raw[0].images = [{ path: pic1, mediaType: 'image/png' }, { path: '/etc/hosts', mediaType: 'image/png' }];
  fs.writeFileSync(evFile, raw.map((e) => JSON.stringify(e)).join('\n') + '\n');

  const cl = h.adapter.last;
  cl.init('ses-1', 'claude-opus');
  cl.result('interrupted');
  await tick();

  // Switch provider to Codex and send a follow-up (with a new picture of its own).
  h.runner.update({ threadId: thread.id, accountId: 'codex-main' });
  h.runner.send(thread.id, 'Oops, wrong model. Compare with [Picture 1].', [{ path: pic2, mediaType: 'image/png' }]);
  await tick();

  const cx = h.codex.last;
  assert.equal(cx.sent.length, 1);
  const sent = cx.sent[0];
  assert.deepEqual(sent.images.map((i) => path.basename(i.path)), ['shot1.png', 'shot2.png']);
  assert.match(sent.text, /User: \[Picture 1\] Any idea why this leaked\?/);
  assert.match(sent.text, /\[End of handoff\. The new message follows\.\]\n\nOops, wrong model\. Compare with \[Picture 2\]\.$/);
});
