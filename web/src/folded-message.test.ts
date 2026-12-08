// node --test web/src/folded-message.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { foldedMessage } from './folded-message.ts';

// The Mac's cases (desktop/core/tests/row_text_tests.rs,
// testSchedulesAndOtherThreadsFoldToTheirGist).
test('schedules and other threads fold to their gist', () => {
  const scheduled = (text: string) => foldedMessage({ role: 'user', origin: 'schedule', text });
  const check = scheduled('[Scheduled: "Email doorbell", Every 5 minutes]\nThe live runner now runs it. Delete this schedule first.\n\nIts check found this:\n\n```\n\nThe live runner (5ce84b969) now has the doorbell.\nMore output\n```');
  assert.deepEqual(check, { kind: 'schedule', title: 'Email doorbell', gist: 'The live runner (5ce84b969) now has the doorbell.' });
  assert.equal(scheduled('[Scheduled: "T", Every hour]\nBrief.\n\nIts check found this: the news')?.gist, 'the news', "a check's words on its own line");
  assert.equal(scheduled('[Scheduled: "T", Every hour]\n**Check** the `doorbell` is live. Then report.')?.gist, 'Check the doorbell is live.');
  assert.deepEqual(scheduled('Latest check-in. More.'), { kind: 'schedule', title: '', gist: 'Latest check-in.' }, 'a schedule with no header line folds too');

  const user = (text: string, origin?: string) => foldedMessage({ role: 'user', origin, text });
  const agent = user('[Sent by the agent in the thread "Email inbox" (a5be0d95)]\n\nFrom thread a5be0d95, replying to your note. Thanks!\n\n1. One\n2. Two');
  assert.deepEqual(agent, { kind: 'agent', title: 'Email inbox', threadId: 'a5be0d95', gist: 'From thread a5be0d95, replying to your note.' });
  assert.equal(user('[Sent by the agent in the thread "T" (12345678)]\n\nNo full stop here')?.gist, 'No full stop here');
  const long = user(`[Sent by the agent in the thread "T" (12345678)]\n\n${'word '.repeat(100)}`);
  assert.equal(Array.from(long!.gist).length, 301, 'cut at 300 with an ellipsis');
  assert.ok(long!.gist.endsWith('…'));

  assert.equal(user('[Sent by the agent in the thread "T" (12345678)]\n\n**Doorbell is live**\n\nIt ran. More.')?.gist, 'Doorbell is live', "send_message's subject leads");
  assert.equal(user('[Sent by the agent before moving to /tmp]\n\nGo.'), undefined, "a move's note stays a card");
  assert.equal(user('Woke for mail', 'runner'), undefined);
  assert.equal(user("Mike's own words"), undefined);
  assert.equal(user('[Sent by the agent in the thread "T" (12345678)]\n\nHi.', 'phone'), undefined, 'typed on the phone');
  assert.equal(foldedMessage({ role: 'assistant', origin: 'schedule', text: '[Scheduled: "T", Every hour]\nHi.' }), undefined);
});
