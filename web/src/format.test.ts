// node --test web/src/format.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { linkWords, scheduleCard, sender } from './format.ts';

// The Mac and the phones draw a schedule's message as a card with a clock
// (desktop/gpui/src/rows.rs schedule_message_row, ScheduledHeader.swift):
// the schedule's name and when on top, or "Sent by a schedule" with no header.
test("a schedule's message is a card, named by its header or as sent by a schedule", () => {
  const msg = (text: string, origin?: string, role = 'user') => ({ role, origin, text });
  assert.deepEqual(scheduleCard(msg('Latest check-in', 'schedule')), { label: 'Sent by a schedule', body: 'Latest check-in' });
  assert.deepEqual(scheduleCard(msg('[Scheduled: "Nightly run", Every day at 2:00]\nGo.', 'schedule')), { label: 'Nightly run · Every day at 2:00', body: 'Go.' });
  assert.deepEqual(scheduleCard(msg('[Scheduled: "", once]\nGo.', 'schedule')), { label: 'Untitled · once', body: 'Go.' });
  assert.equal(scheduleCard(msg('Latest check-in')), undefined);
  assert.equal(scheduleCard(msg('Latest check-in', 'schedule', 'assistant')), undefined);
});

test('sender extracts agent thread title and id for Desktop-style left-aligned cards', () => {
  assert.deepEqual(sender({ role: 'user', text: '[Sent by the agent in the thread "X engagement" (a5be0d95)]\n\nVoice guide is ready.' }), {
    who: 'X engagement',
    body: 'Voice guide is ready.',
    kind: 'agent',
    threadTitle: 'X engagement',
    threadId: 'a5be0d95',
  });
  assert.deepEqual(sender({ role: 'user', text: '[Sent by the agent before moving to /tmp]\n\nCarry on.' }), {
    who: 'The agent’s note before moving',
    body: 'Carry on.',
    kind: 'move',
  });
});

test("a follow-up's links read as their words, not raw Markdown", () => {
  assert.equal(
    linkWords('Check [README images #59](https://github.com/o/r/pull/59) with [Fix \\[it\\]](thread:abc), then go'),
    'Check README images #59 with Fix [it], then go',
  );
  assert.equal(linkWords('no links [here] (or) here'), 'no links [here] (or) here');
  assert.equal(linkWords('[a b](x y) stays'), '[a b](x y) stays');
});
