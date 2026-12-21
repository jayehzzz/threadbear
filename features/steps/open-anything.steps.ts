import { Then, When } from '@cucumber/cucumber';
import type { ThreadbearWorld } from '../support/world.ts';

// ⌘K's box (desktop/gpui/src/open_anything.rs). The dump's `anything` has
// each group's entries as their lines read: the title, a panel's count, then
// " | " and what's on the right ("Inbox | ⌘1").

Then('the Open Anything box is up', async function (this: ThreadbearWorld) {
  await this.until('the Open Anything box up', (d) => !!d.anything);
});

Then('the Open Anything box is down', async function (this: ThreadbearWorld) {
  await this.until('the Open Anything box down', (d) => !d.anything);
});

When('I type {string} in the Open Anything box', async function (this: ThreadbearWorld, text: string) {
  await this.app.do({ cmd: 'anything', text });
});

When('I press Return in the Open Anything box', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'return' });
});

When('I press ⌘Return in the Open Anything box', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'menu-key', key: 'enter', modifiers: ['cmd'] });
});

Then('the box lists {string} under {string}', async function (this: ThreadbearWorld, line: string, group: string) {
  await this.until(`"${line}" under ${group}`, (d) => d.anything?.groups.find((g) => g.title === group)?.items.includes(line));
});

Then("the box's pick is {string}", async function (this: ThreadbearWorld, title: string) {
  await this.until(`${title} picked in the box`, (d) => d.anything?.picked === title);
});

Then("the box's first thread is {string}, archived", async function (this: ThreadbearWorld, title: string) {
  await this.until(`${title} first under Threads, archived`, (d) => d.anything?.groups.find((g) => g.title === 'Threads')?.items[0]?.startsWith(`${title} | archived · `));
});

Then('the box lists the thread {string}', async function (this: ThreadbearWorld, title: string) {
  await this.until(`"${title}" under Threads`, (d) => d.anything?.groups.find((g) => g.title === 'Threads')?.items.some((i) => i === title || i.startsWith(`${title} | `)));
});

// A thread something else started has that symbol where its icon goes (the
// sidebar's: a clock, a paw, the tool's own), and its row's tip says who.
Then('the box marks {string} with {string}, saying {string}', async function (this: ThreadbearWorld, title: string, symbol: string, words: string) {
  await this.until(`"${title}" marked ${symbol}, saying "${words}"`, (d) => d.anything?.startedBy?.some((s) => s.title === title && s.symbol === symbol && s.tip.endsWith(words)));
});

Then('the box has no mark on {string}', async function (this: ThreadbearWorld, title: string) {
  await this.until(`"${title}" listed without a mark`, (d) => {
    const a = d.anything;
    const listed = a?.groups.some((g) => g.items.some((i) => i === title || i.startsWith(`${title} | `)));
    return listed && !a?.startedBy?.some((s) => s.title === title);
  });
});

// Describing a thread to the librarian (the rules are
// desktop/core/src/ask_box.rs). Its group is the box's last, "Librarian":
// one row to ask with or saying it's looking, then the threads it found, or
// a line that can't be picked. The dump's `anything.librarian` has where
// it's up to and what it found; the mock's `asked` what the runner heard.

type Asked = { warms: number; texts: string[] };

async function asked(world: ThreadbearWorld): Promise<Asked> {
  const text = await world.app.do({ cmd: 'mock', method: 'asked', params: {} });
  return (typeof text === 'string' ? JSON.parse(text) : text) as Asked;
}

// Once the box's matches are for what's typed: before that there's nothing
// of the librarian's whatever the words are.
Then('the box shows nothing from the librarian', async function (this: ThreadbearWorld) {
  await this.until('the matches for these words, with nothing from the librarian', (d) => {
    const box = d.anything;
    return !!box && box.matched === box.query && !box.groups.some((g) => g.title === 'Librarian');
  });
});

// With the pause a sentence is asked after well over.
Then('the librarian was never asked which thread', async function (this: ThreadbearWorld) {
  await new Promise((resolve) => setTimeout(resolve, 1200));
  const heard = await asked(this);
  if (heard.texts.length) throw new Error(`the runner was asked ${JSON.stringify(heard.texts)}`);
  const d = await this.app.dump();
  if (d.anything?.groups.some((g) => g.title === 'Librarian')) throw new Error('the box has a Librarian group');
});

Then("the box's pick is one of its own", async function (this: ThreadbearWorld) {
  await this.until("a pick that isn't the librarian's", (d) => !!d.anything?.picked && d.anything.pickedFound === false);
});

Then("the box's pick is the librarian's {string}", async function (this: ThreadbearWorld, title: string) {
  await this.until(`the librarian's ${title} picked`, (d) => d.anything?.picked === title && d.anything.pickedFound === true, 10_000);
});

When("I press the down arrow until the box's pick is {string}", async function (this: ThreadbearWorld, title: string) {
  for (let presses = 0; presses < 20; presses += 1) {
    if ((await this.app.dump()).anything?.picked === title) return;
    await this.app.do({ cmd: 'arrow', dir: 'down' });
  }
  throw new Error(`the arrows never reached "${title}"; the pick is ${JSON.stringify((await this.app.dump()).anything?.picked)}`);
});

Then('the librarian is looking', async function (this: ThreadbearWorld) {
  await this.until('"Looking…" under Librarian', (d) => d.anything?.librarian?.state === 'looking' && d.anything.groups.find((g) => g.title === 'Librarian')?.items.includes('Looking…'));
});

// A thread the librarian found, as its line reads ("title | running"), or
// by its title alone.
Then('the librarian finds {string}', async function (this: ThreadbearWorld, line: string) {
  await this.until(`"${line}" under Librarian`, (d) => d.anything?.librarian?.found.some((f) => f.title === line || `${f.title} | ${f.detail}` === line), 10_000);
});

Then('the librarian finds {string} as a maybe', async function (this: ThreadbearWorld, title: string) {
  await this.until(`"${title}" under Librarian, not sure`, (d) => d.anything?.librarian?.found.some((f) => f.title === title && !f.sure), 10_000);
});

Then('the librarian finds {int} thread(s)', async function (this: ThreadbearWorld, count: number) {
  await this.until(`${count} threads from the librarian`, (d) => d.anything?.librarian?.state === 'found' && d.anything.librarian.found.length === count, 10_000);
});

Then('the librarian says {string} under {string}', async function (this: ThreadbearWorld, brief: string, title: string) {
  await this.until(`"${brief}" under "${title}"`, (d) => d.anything?.librarian?.found.some((f) => f.title === title && f.brief === brief), 10_000);
});

// The line that can't be picked: nothing like it, or why it couldn't answer.
Then('the librarian answers {string}', async function (this: ThreadbearWorld, note: string) {
  await this.until(`"${note}" under Librarian`, (d) => {
    const group = d.anything?.groups.find((g) => g.title === 'Librarian');
    return group?.note === note && group.items.length === 0;
  }, 10_000);
});

Then('the runner was warmed as the box opened and again after the answer', async function (this: ThreadbearWorld) {
  let heard = await asked(this);
  for (let tries = 0; tries < 50 && heard.warms < 2; tries += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    heard = await asked(this);
  }
  if (heard.warms < 2) throw new Error(`the runner was warmed ${heard.warms} times, not once as the box opened and again after the answer`);
});
