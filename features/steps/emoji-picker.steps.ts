// The : emoji list over the message box (emoji-picker.feature): `dump` has it
// as `emojiPicker` while it's open.
import { Then, When } from '@cucumber/cucumber';
import type { Dump } from '../support/driver.ts';
import type { ThreadbearWorld } from '../support/world.ts';

const listed = (d: Dump) => d.emojiPicker?.emoji.map((e) => e.emoji) ?? [];

Then('the emoji list has {string}', async function (this: ThreadbearWorld, emoji: string) {
  await this.until(`the emoji list with ${emoji}`, (d) => listed(d).includes(emoji));
});

Then('the emoji list\'s pick is {string}', async function (this: ThreadbearWorld, emoji: string) {
  await this.until(`the emoji list's pick ${emoji}`, (d) => d.emojiPicker?.picked === emoji);
});

Then('the emoji list is closed', async function (this: ThreadbearWorld) {
  await this.until('the emoji list closed', (d) => !d.emojiPicker);
});

// Each row's tooltip names it (emoji_palette.rs).
When('I click {string} in the emoji list', async function (this: ThreadbearWorld, emoji: string) {
  await this.until(`the emoji list with ${emoji}`, (d) => listed(d).includes(emoji));
  await this.app.do({ cmd: 'click', tip: `Put ${emoji} in the message (Return)` });
});
