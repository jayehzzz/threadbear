// The quilt of earned squares (features/quilt.feature). The dump's `quilt`
// has whether it's on, how many are earned and new, the note, and what's
// open: its page, the square being celebrated and whether it's sewn on yet.
import { Given, Then, When } from '@cucumber/cucumber';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { okValue } from '../support/driver.ts';
import type { ThreadbearWorld } from '../support/world.ts';

type Open = { page: 'celebration' | 'hanging' | 'share'; celebrating: string | null; drawn: boolean; sewn: boolean; pointedAt: string | null; shareFrame: boolean; saved: string | null };
type Quilt = { on: boolean; loaded: boolean; earned: number | null; new: number | null; note: string | null; open: Open | null };
const quilt = (d: unknown): Quilt | undefined => (d as { quilt?: Quilt }).quilt;
const hasButton = (d: { rails?: { activity: { title: string }[] } | null }): boolean => Boolean(d.rails?.activity.some((b) => b.title === 'Quilt'));

async function answered(world: ThreadbearWorld): Promise<void> {
  await world.until("the runner's answer about the quilt", (d) => quilt(d)?.loaded === true);
}

// The installed app has its moments by itself; a script's app only when asked.
When("it's a good moment for the quilt", async function (this: ThreadbearWorld) {
  await answered(this);
  await this.app.do({ cmd: 'quilt', moments: true, active: true });
});

When("it's a good moment for the quilt but I'm away", async function (this: ThreadbearWorld) {
  await answered(this);
  await this.app.do({ cmd: 'quilt', moments: true, active: false });
  await new Promise((resolve) => setTimeout(resolve, 1500));
});

Given("I've seen all of my quilt", async function (this: ThreadbearWorld) {
  await answered(this);
  await this.app.do({ cmd: 'mock', method: 'quilt', params: { on: true, celebrated: true } });
  await this.until('nothing new on the quilt', (d) => quilt(d)?.new === 0);
});

When('I earn {string}', async function (this: ThreadbearWorld, id: string) {
  await this.app.do({ cmd: 'mock', method: 'quiltEarn', params: { id } });
});

Then('the quilt is celebrating {string}', async function (this: ThreadbearWorld, how: string) {
  const id = `threadbear.threads-${how.replace(/\D/g, '')}`;
  await this.until(`the ${how} square being sewn on`, (d) => {
    const open = quilt(d)?.open;
    return open?.page === 'celebration' && open.celebrating === id && open.drawn;
  });
});

Then('the new square is sewn on', async function (this: ThreadbearWorld) {
  await this.until('the square sewn on', (d) => quilt(d)?.open?.sewn === true && quilt(d)?.new === 0);
});

Then('the new square is sewn on, with {int} still to be shown', async function (this: ThreadbearWorld, left: number) {
  await this.until('the square sewn on', (d) => quilt(d)?.open?.sewn === true && quilt(d)?.new === left);
});

Then('the new square is sewn on within a second', async function (this: ThreadbearWorld) {
  await this.until('the square sewn on', (d) => quilt(d)?.open?.sewn === true, 1_000);
});

// The page's own corner, away from the quilt and its words.
When('I click beside the quilt', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'click-at', x: 12, y: 300 });
});

When('I press Escape on the quilt', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'menu-key', key: 'escape' });
});

Then("the activity bar has no Quilt button once the quilt's closed", async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'click', title: 'Close the quilt' });
  await this.until('no quilt open and no button', (d) => !quilt(d)?.open && !hasButton(d));
});

Then('the activity bar has no Quilt button', async function (this: ThreadbearWorld) {
  await answered(this);
  await this.until('no Quilt button', (d) => !hasButton(d));
});

Then('no quilt is open', async function (this: ThreadbearWorld) {
  // Longer than it takes to come up by itself.
  await new Promise((resolve) => setTimeout(resolve, 1000));
  assert.equal(quilt(await this.app.dump())?.open ?? null, null);
});

Then("the quilt's note says {string}", async function (this: ThreadbearWorld, name: string) {
  await this.until(`the note "${name}"`, (d) => quilt(d)?.note === name);
});

When("I click the quilt's note", async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'click', title: 'See your quilt' });
});

Then('my quilt shows {int} of 16', async function (this: ThreadbearWorld, earned: number) {
  await this.until(`${earned} squares on my quilt`, (d) => quilt(d)?.open?.page === 'hanging' && Boolean(quilt(d)?.open?.drawn) && quilt(d)?.earned === earned);
});

When('I open the quilt from Open Anything', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'menu-key', key: 'k', modifiers: ['cmd'] });
  await this.until('the Open Anything box up', (d) => Boolean(d.anything));
  await this.app.do({ cmd: 'anything', text: 'quilt' });
  await this.until('the quilt picked in the box', (d) => d.anything?.picked === 'Quilt and achievements');
  await this.app.do({ cmd: 'return' });
  await this.until('the quilt open', (d) => quilt(d)?.open?.page === 'hanging');
});

Then('Open Anything has no quilt', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'menu-key', key: 'k', modifiers: ['cmd'] });
  await this.until('the box, with no quilt in it', (d) => Boolean(d.anything?.groups.length)
    && !d.anything?.groups.some((g) => g.items.some((i) => i.startsWith('Quilt and achievements'))));
});

When('I point at {string} on my quilt', async function (this: ThreadbearWorld, id: string) {
  await this.app.do({ cmd: 'quilt', pointAt: id });
});

Then("the quilt's words are {string}", async function (this: ThreadbearWorld, name: string) {
  await this.until(`the words for ${name}`, (d) => quilt(d)?.open?.pointedAt === name);
});

When('I share my quilt', async function (this: ThreadbearWorld) {
  await this.until('my quilt drawn', (d) => Boolean(quilt(d)?.open?.drawn));
  await this.app.do({ cmd: 'click', title: 'Share your quilt' });
});

Then('the share animation is playing', async function (this: ThreadbearWorld) {
  await this.until('a frame of the share animation', (d) => quilt(d)?.open?.page === 'share' && Boolean(quilt(d)?.open?.shareFrame));
});

// Words go on the clipboard first: Windows has one for every scenario, and an
// earlier one's picture was taken for this one's (23 Dec, run 51238004117).
When("I copy the quilt's picture", async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'clipboard', set: 'no picture yet' });
  await this.app.do({ cmd: 'click', title: 'Copy the finished picture' });
});

Then('a picture is on the clipboard', async function (this: ThreadbearWorld) {
  let bytes = 0;
  for (const until = Date.now() + 15_000; Date.now() < until && !bytes;) {
    bytes = Number(okValue(await this.app.do({ cmd: 'clipboard', type: 'image' })));
    if (!bytes) await new Promise((resolve) => setTimeout(resolve, 200));
  }
  assert.ok(bytes > 50_000, `the clipboard's picture is ${bytes} bytes`);
});

When("I save the quilt's video", async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'click', title: 'Save the video in Downloads' });
});

// The app's Downloads is this computer's own, so the video goes once it's checked.
Then('the saved video is an MP4', { timeout: 120_000 }, async function (this: ThreadbearWorld) {
  await this.until('the video saved', (d) => Boolean(quilt(d)?.open?.saved), 90_000);
  const file = quilt(await this.app.dump())?.open?.saved ?? '';
  const video = fs.readFileSync(file);
  fs.rmSync(file);
  assert.match(file, /threadbear-5000-threads(-\d+)?\.mp4$/);
  assert.equal(video.toString('latin1', 4, 8), 'ftyp');
  assert.ok(video.length > 500_000, `the video is ${video.length} bytes`);
});
