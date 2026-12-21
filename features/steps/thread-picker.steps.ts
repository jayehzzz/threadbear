// The # thread picker over the message box (thread-picker.feature): the
// GPUI app's `dump` has it as `threadPicker` while it's open.
import { Then, When } from '@cucumber/cucumber';
import type { Dump } from '../support/driver.ts';
import type { ThreadbearWorld } from '../support/world.ts';

const titles = (d: Dump) => d.threadPicker?.threads.map((t) => t.title) ?? [];

Then('the thread picker lists {string}', async function (this: ThreadbearWorld, title: string) {
  await this.until(`the thread picker listing "${title}"`, (d) => titles(d).includes(title));
});

Then('the thread picker doesn\'t list {string}', async function (this: ThreadbearWorld, title: string) {
  await this.until(`the thread picker open without "${title}"`, (d) => !!d.threadPicker && !titles(d).includes(title));
});

Then('the thread picker\'s threads are {string}', async function (this: ThreadbearWorld, list: string) {
  await this.until(`the thread picker listing ${list}`, (d) => titles(d).join(' | ') === list);
});

// The row Return would put in: the arrows' pick, or the first.
const pick = (d: Dump) => d.threadPicker?.threads.find((t) => t.id === d.threadPicker?.picked)?.title;

Then('the thread picker\'s pick is {string}', async function (this: ThreadbearWorld, title: string) {
  await this.until(`the thread picker's pick "${title}"`, (d) => pick(d) === title);
});

Then('the thread picker\'s pick isn\'t {string}', async function (this: ThreadbearWorld, title: string) {
  await this.until(`the thread picker's pick moved off "${title}"`, (d) => !!pick(d) && pick(d) !== title);
});

Then('the thread picker is closed', async function (this: ThreadbearWorld) {
  await this.until('the thread picker closed', (d) => !d.threadPicker);
});

// Each row's tooltip names it (thread_palette.rs).
When('I click {string} in the thread picker', async function (this: ThreadbearWorld, title: string) {
  await this.until(`the thread picker listing "${title}"`, (d) => titles(d).includes(title));
  await this.app.do({ cmd: 'click', tip: `Put a link to "${title}" in the message (Return)` });
});
