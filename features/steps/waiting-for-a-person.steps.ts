// A thread waiting for a person, and their message (rows/person_wait.rs):
// the mock's `personWait` and `personReplies`.
import { Given, Then, When } from '@cucumber/cucumber';
import assert from 'node:assert/strict';
import type { Dump } from '../support/driver.ts';
import type { ThreadbearWorld } from '../support/world.ts';

const card = (d: Dump) => d.transcript.rows.findLast((r) => r.waiting)?.waiting;
const reply = (d: Dump) => d.transcript.rows.findLast((r) => r.reply)?.reply;

Given('{string} waits for Priya to send the test files', async function (this: ThreadbearWorld, title: string) {
  await this.app.do({ cmd: 'mock', method: 'personWait', params: { title } });
  await this.until(`"${title}" waiting for Priya`, (d) => this.thread(d, title)?.place?.startsWith('Waiting for Priya'));
});

Given('nothing is watching for the reply {string} waits for', async function (this: ThreadbearWorld, title: string) {
  await this.app.do({ cmd: 'mock', method: 'personWait', params: { title, unwatched: true } });
});

Then('the thread ends in a card saying {string}', async function (this: ThreadbearWorld, words: string) {
  await this.until(`a card saying "${words}"`, (d) => card(d)?.title === words);
});

Then('the waiting card says it {string}', async function (this: ThreadbearWorld, start: string) {
  await this.until(`the waiting card's line starting "${start}"`, (d) => card(d)?.wakes.startsWith(start));
});

Then('the waiting card says {string}', async function (this: ThreadbearWorld, words: string) {
  await this.until(`"${words}" on the waiting card`, (d) => card(d)?.wakes.includes(words));
});

Then('the waiting card is gone', async function (this: ThreadbearWorld) {
  // Nor the room it took: the note it stood in for is a line again (35 px,
  // and 48 more under the last row, where the card took 164).
  const line = (d: Dump) => {
    const note = d.transcript.rows.findLast((r) => r.kind === 'note' && r.text?.startsWith('Hibernat'));
    return note?.height !== undefined && note.height < 100;
  };
  await this.until('no waiting card, nor a gap where it was', (d) => !card(d) && line(d));
});

Then("the thread doesn't say Done", async function (this: ThreadbearWorld) {
  const d = await this.until('the waiting card', (x) => card(x) && x);
  // A Done card with nothing left on it takes no room.
  const done = d.transcript.rows.filter((r) => r.kind === 'asks' && r.onScreen && (r.height ?? 0) > 4);
  assert.deepEqual(done.map((r) => r.text), []);
});

When('I press {string} on the waiting card', async function (this: ThreadbearWorld, button: string) {
  await this.until('the waiting card', card);
  await this.app.do({ cmd: 'click', tipPrefix: button });
});

When('Priya sends {string} on Slack to {string}', async function (this: ThreadbearWorld, text: string, title: string) {
  await this.app.do({ cmd: 'mock', method: 'personReplies', params: { title, text } });
});

Then("the thread shows Priya's Slack message {string}", async function (this: ThreadbearWorld, text: string) {
  await this.until(`Priya's message "${text}"`, (d) => {
    const by = reply(d);
    return by?.from === 'Priya' && by.app === 'Slack' && by.text === text;
  });
});

Then('her message opens with {string}', async function (this: ThreadbearWorld, words: string) {
  await this.until(`a link saying "${words}"`, (d) => reply(d)?.open === words);
});

Then('only her latest message can be sent back', async function (this: ThreadbearWorld) {
  await this.until('Not it, keep waiting on the last message alone', (d) => {
    const can = d.transcript.rows.filter((r) => r.reply).map((r) => r.reply?.keepWaiting);
    return can.length === 2 && !can[0] && can[1];
  });
});

When("I say it's not the one", async function (this: ThreadbearWorld) {
  await this.until('Not it, keep waiting', (d) => reply(d)?.keepWaiting);
  await this.app.do({ cmd: 'click', tipPrefix: 'Not it, keep waiting' });
});
