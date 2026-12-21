// A design review beside its thread (review-pane.feature, the reviewPane
// experiment): the pane's strip and bar are controls by their tooltips, the
// dump's `reviewPane` says what it shows, and the message box's chips are
// `composer.reviewPicks` and `composer.reviewAt`.
import assert from 'node:assert/strict';
import { Then, When } from '@cucumber/cucumber';
import type { Dump } from '../support/driver.ts';
import type { ThreadbearWorld } from '../support/world.ts';

type Pane = { review: string; status: string; option?: string | null; recommended?: string | null; shot: number; marks: boolean; picked: string[]; showing: boolean; page: boolean; error?: string | null };
const pane = (d: Dump) => (d as { reviewPane?: Pane | null }).reviewPane ?? null;
const box = (d: Dump) => d.composer as { reviewPicks?: string[]; reviewAt?: string };

// The bar's tooltips (review_window/pane.rs).
const MARKS_ON = "Hide the agent's marks. One still shows while you point at its note";
const MARKS_OFF = "Show the agent's marks on the pictures";

Then('the review is beside the thread on option {string}', async function (this: ThreadbearWorld, id: string) {
  await this.until(`the review beside the thread on ${id}, its page in sight`, (d) => pane(d)?.option === id && pane(d)?.showing === true, 20_000);
});

When('I show {string} in the review beside the thread', async function (this: ThreadbearWorld, name: string) {
  await this.until('the review beside the thread', (d) => pane(d) !== null);
  await this.app.do({ cmd: 'click', tip: `Show ${name}` });
});

When('I tick {string} in the review beside the thread', async function (this: ThreadbearWorld, name: string) {
  await this.until('the review beside the thread', (d) => pane(d) !== null);
  const before = JSON.stringify(pane(await this.app.dump())?.picked ?? []);
  // Its tick's tooltip says what the press does.
  const id = name.split(' ')[0]!;
  const ticked = JSON.parse(before).includes(id);
  await this.app.do({ cmd: 'click', tip: `${ticked ? 'Take back' : 'Pick'} ${name}` });
  await this.until(`the ticks changing from ${before}`, (d) => JSON.stringify(pane(d)?.picked ?? []) !== before);
});

Then('{string} can\'t be ticked in the review beside the thread', async function (this: ThreadbearWorld, name: string) {
  // The others' ticks are there, so the strip has been drawn.
  await this.until('the review beside the thread', (d) => pane(d) !== null);
  await this.app.do({ cmd: 'click', tip: 'Pick A · Auto account' });
  await this.until('A ticked', (d) => (pane(d)?.picked ?? []).includes('A'));
  await assert.rejects(this.app.do({ cmd: 'click', tip: `Pick ${name}` }), `${name} has a tick to press`);
});

Then('the message box says I\'m looking at {string}', async function (this: ThreadbearWorld, words: string) {
  let seen: string | undefined;
  try {
    await this.until(`the chip "${words}"`, (d) => (seen = box(d).reviewAt) === words, 20_000);
  } catch (error) {
    assert.fail(`${(error as Error).message.split('\n')[0]}; the chip said ${JSON.stringify(seen)}`);
  }
});

Then('the message box doesn\'t say what I\'m looking at', async function (this: ThreadbearWorld) {
  await this.until('no chip for what\'s on show', (d) => box(d).reviewAt === undefined);
});

Then('the message box holds the pick {string}', async function (this: ThreadbearWorld, pick: string) {
  await this.until(`the pick "${pick}" over the message box`, (d) => JSON.stringify(box(d).reviewPicks ?? []) === JSON.stringify([pick]));
});

Then('the message box holds both {string} and {string}', async function (this: ThreadbearWorld, first: string, second: string) {
  await this.until('both answers above the box', (d) => JSON.stringify(box(d).reviewPicks) === JSON.stringify([first, second]));
});

Then('the message box holds no picks', async function (this: ThreadbearWorld) {
  await this.until('no picks over the message box', (d) => (box(d).reviewPicks ?? []).length === 0);
});

Then('the agent\'s marks are showing in the review beside the thread', async function (this: ThreadbearWorld) {
  await this.until('the marks showing', (d) => pane(d)?.marks === true);
});

Then('the agent\'s marks are hidden in the review beside the thread', async function (this: ThreadbearWorld) {
  await this.until('the marks hidden', (d) => pane(d)?.marks === false);
});

When('I press the pen on the review\'s bar', async function (this: ThreadbearWorld) {
  const on = pane(await this.app.dump())?.marks;
  await this.app.do({ cmd: 'click', tip: on ? MARKS_ON : MARKS_OFF });
});

Then('{string} is marked recommended in the review beside the thread', async function (this: ThreadbearWorld, id: string) {
  await this.until(`${id} marked recommended on the strip`, (d) => pane(d)?.recommended === id);
});

Then('the review beside the thread is closed', async function (this: ThreadbearWorld) {
  await this.until('the review beside the thread closed', (d) => pane(d) === null);
});

const dockWidths = (d: Dump): { threads: number; side: number } | null => {
  const summary = (d as { dock?: string }).dock ?? '';
  const threads = summary.match(/threads(?:\s+\(no title\))?\s+(\d+)%/);
  const side = summary.match(/\|\s+[^|]+\s+(\d+)%\]$/);
  if (!threads || !side) return null;
  return { threads: Number(threads[1]), side: Number(side[1]) };
};

const savedWidths = new WeakMap<ThreadbearWorld, { threads: number; side: number }>();

When('I note the dock widths before opening the review', async function (this: ThreadbearWorld) {
  const before = await this.until('dock widths before opening the review', (d) => dockWidths(d) ?? undefined);
  savedWidths.set(this, before);
});

Then('the review beside the thread widened the sidebar and narrowed the threads list', async function (this: ThreadbearWorld) {
  const before = savedWidths.get(this);
  assert.ok(before, 'note the dock widths first');
  let last: { threads: number; side: number } | null = null;
  try {
    await this.until(
      `sidebar wider than ${before.side}% and threads narrower than ${before.threads}%`,
      (d) => {
        if (pane(d)?.showing !== true) return false;
        last = dockWidths(d);
        return last !== null && last.side > before.side && last.threads < before.threads;
      },
      20_000,
    );
  } catch (error) {
    assert.fail(`${(error as Error).message.split('\n')[0]}; before=${JSON.stringify(before)}, last=${JSON.stringify(last)}`);
  }
});

Then('the dock widths are back to how they were', async function (this: ThreadbearWorld) {
  const before = savedWidths.get(this);
  assert.ok(before, 'note the dock widths first');
  let last: { threads: number; side: number } | null = null;
  try {
    await this.until(`dock widths back to ${JSON.stringify(before)}`, (d) => {
      last = dockWidths(d);
      return last !== null && last.side === before.side && last.threads === before.threads;
    });
  } catch (error) {
    assert.fail(`${(error as Error).message.split('\n')[0]}; before=${JSON.stringify(before)}, last=${JSON.stringify(last)}`);
  }
});
