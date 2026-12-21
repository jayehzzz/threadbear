// node --test web/src/folded-message.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { foldedMessage } from './folded-message.ts';

// The Mac's cases (desktop/core/tests/row_text_tests.rs,
// testSchedulesAndOtherThreadsFoldToTheirGist).
test('schedules and other threads fold to their gist', () => {
  const scheduled = (text: string) => foldedMessage({ role: 'user', origin: 'schedule', text });
  const check = scheduled('[Scheduled: "Email doorbell", Every 5 minutes]\nThe live runner now runs it. Delete this schedule first.\n\nIts check found this:\n\n```\n\nThe live runner (5ce84b969) now has the doorbell.\nMore output\n```');
  assert.deepEqual(check, {
    kind: 'schedule',
    title: 'Email doorbell',
    when: 'Every 5 minutes',
    found: 'The live runner (5ce84b969) now has the doorbell.',
    body: 'The live runner now runs it. Delete this schedule first.\n\nIts check found this:\n\n```\n\nThe live runner (5ce84b969) now has the doorbell.\nMore output\n```',
    gist: 'The live runner (5ce84b969) now has the doorbell.',
  });
  const news = scheduled('[Scheduled: "T", Every hour]\nBrief.\n\nIts check found this: the news');
  assert.equal(news?.gist, 'the news', "a check's words on its own line");
  assert.equal(news?.kind === 'schedule' ? news.found : undefined, 'the news', 'and its pill says it');
  assert.equal(scheduled('[Scheduled: "T", Every hour]\n**Check** the `doorbell` is live. Then report.')?.gist, 'Check the doorbell is live.');
  assert.deepEqual(
    scheduled('Latest check-in. More.'),
    { kind: 'schedule', title: '', when: '', found: undefined, body: 'Latest check-in. More.', gist: 'Latest check-in.' },
    'a schedule with no header line folds too',
  );
  const noFind = scheduled('[Scheduled: "", Once, Fri 18 Dec at 18:47]\nBrief.\n\nIts check found this:\n\n```\n```');
  assert.ok(noFind?.kind === 'schedule');
  assert.deepEqual([noFind.title, noFind.when, noFind.found, noFind.gist], ['', 'Once, Fri 18 Dec at 18:47', undefined, 'Brief.'], 'an empty find leaves the name and the first sentence');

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

// Every app's copy runs the same cases (shared/cases/README.md).
test('the shared folded-gist cases', async () => {
  const { readFile } = await import('node:fs/promises');
  const file = JSON.parse(await readFile(new URL('../../shared/cases/folded-gist.json', import.meta.url), 'utf8')) as {
    cases: { name: string; input: { origin?: string; text: string }; expect: string; differs?: Record<string, string> }[];
  };
  assert.ok(file.cases.length > 0);
  for (const c of file.cases) {
    if (c.differs?.web) continue;
    assert.equal(foldedMessage({ role: 'user', ...c.input })?.gist, c.expect, c.name);
  }
});
