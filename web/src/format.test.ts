// node --test web/src/format.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scheduleCard } from './format.ts';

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
