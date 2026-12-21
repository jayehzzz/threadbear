import assert from 'node:assert/strict';
import { Given, Then, When } from '@cucumber/cucumber';
import type { Dump } from '../support/driver.ts';
import type { ThreadbearWorld } from '../support/world.ts';

// Quiet inbox for your own threads (Settings.quietInbox): an archived row it
// hid, and its menu's Should Have Shown Me.
Given('the quiet inbox archived {string} and {string} today', async function (this: ThreadbearWorld, first: string, second: string) {
  await this.until('the threads listed', (d) => Boolean(this.thread(d, first) && this.thread(d, second)));
  await this.app.do({ cmd: 'mock', method: 'quietArchive', params: { titles: [first, second] } });
  const archived = (d: Dump, title: string) => Boolean(d.sidebar.sections.find((x) => x.name === 'Archived')?.threads.some((t) => t.title === title));
  await this.until('the threads archived', (d) => archived(d, first) && archived(d, second));
});

Given('the runner will refuse the next Should have shown me', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'mock', method: 'quietArchive', params: { refuse: true } });
});

// As the row's menu item does (`should-have-shown`, sidebar.rs).
When('I choose Should Have Shown Me for {string}', async function (this: ThreadbearWorld, title: string) {
  const t = await this.until(`a thread called "${title}"`, (d) => this.thread(d, title));
  await this.app.do({ cmd: 'should-have-shown', id: t.id });
});

Then('the runner was told I should have been shown {string}', async function (this: ThreadbearWorld, title: string) {
  let last: { threadId?: string } | null = null;
  for (let tries = 0; tries < 50 && !last; tries += 1) {
    const text = await this.app.do({ cmd: 'mock', method: 'lastWrongHide', params: {} });
    last = ((typeof text === 'string' ? JSON.parse(text) : text) as { params?: { threadId?: string } }).params ?? null;
    if (!last) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const d = await this.app.dump();
  assert.equal(last?.threadId, this.thread(d, title)?.id);
});

// A grey line of the runner's, on show rather than folded into the work.
Then('the transcript shows the line {string}', async function (this: ThreadbearWorld, words: string) {
  await this.until(`the line "${words}"`, (d) => d.transcript.rows.some((r) => r.kind === 'note' && r.text.startsWith(words) && !r.inGroup));
});

// A note's pill and the box it opens into (rows/note.rs).
const noteRow = (d: Dump, start: string) => d.transcript.rows.find((r) => r.kind === 'note' && !r.inGroup && r.text.startsWith(start));

Then('the note starting {string} shows the pill {string}', async function (this: ThreadbearWorld, start: string, pill: string) {
  await this.until(`the note "${start}" with the pill "${pill}"`, (d) => noteRow(d, start)?.note?.pill === pill);
});

When('I open the note starting {string}', async function (this: ThreadbearWorld, start: string) {
  const row = await this.until(`the note "${start}"`, (d) => noteRow(d, start));
  await this.app.do({ cmd: 'expand', row: row.id });
});

Then('the note starting {string} is open and lists {string}', async function (this: ThreadbearWorld, start: string, label: string) {
  await this.until(`the note "${start}" open, listing "${label}"`, (d) => {
    const row = noteRow(d, start);
    return Boolean(row?.expanded && row.note?.facts.some(([l]) => l === label) && (row.height ?? 0) > 60);
  });
});

// mock.scheduleWake: a PR watch's message waking a sleeping thread.
Given('a thread its PR watch woke, called {string}', async function (this: ThreadbearWorld, title: string) {
  const id = 'thread_schedule_wake';
  await this.app.do({ cmd: 'mock', method: 'thread', params: { id, title } });
  await this.app.do({ cmd: 'mock', method: 'scheduleWake', params: { threadId: id } });
  await this.until(`"${title}" in the sidebar`, (d) => this.thread(d, title));
});

Then('the folded schedule message shows the pill {string}', async function (this: ThreadbearWorld, pill: string) {
  const row = await this.until(`a folded schedule message with the pill "${pill}"`, (d) => d.transcript.rows.find((r) => r.kind === 'user' && r.note?.kind === 'Message' && r.note.pill === pill));
  assert.equal(row.expanded, false);
});

When('I open the folded schedule message', async function (this: ThreadbearWorld) {
  const row = await this.until('a schedule message', (d) => d.transcript.rows.find((r) => r.kind === 'user' && r.note?.kind === 'Message'));
  await this.app.do({ cmd: 'expand', row: row.id });
});

// Open, it's a note's box: the message, what it names, and a height past the pill's.
Then('the schedule message is open and lists {string}', async function (this: ThreadbearWorld, label: string) {
  await this.until(`the schedule message open, listing "${label}"`, (d) => {
    const row = d.transcript.rows.find((r) => r.kind === 'user' && r.note?.kind === 'Message');
    return Boolean(row?.expanded && row.note?.facts.some(([l]) => l === label) && (row.height ?? 0) > 60);
  });
});

