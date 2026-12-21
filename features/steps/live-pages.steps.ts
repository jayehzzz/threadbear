// The Live pages page, a project's panel and Open Anything's group
// (features/live-pages.feature). The dump's `sidebar.livePages` has the list
// as it's drawn (its rows), the page in the main panel and what
// the main panel makes of it, and the project's panel.
import { Then, When } from '@cucumber/cucumber';
import assert from 'node:assert/strict';
import { okValue } from '../support/driver.ts';
import type { ThreadbearWorld } from '../support/world.ts';

type Row = { id: string; title: string; status: string; symbol: string; time: string; tip: string; oneOff: boolean; opens: number };
type Picked = { id: string; title: string; kind: 'page' | 'web' | 'gone'; path?: string; url?: string; hosted?: boolean; previewKind?: string; previewText?: string; buttons?: string[] };
type LivePages = {
  on: boolean; loaded: boolean; count: number; hideOneOffs: boolean; filterTip: string; query: string; rows: Row[]; note: string | null;
  overview: string[] | null; picked: Picked | null; panel: { available: boolean; showing: boolean; rows: Row[] }; busy: string[];
};
const pages = (d: unknown): LivePages | undefined => (d as { sidebar?: { livePages?: LivePages } }).sidebar?.livePages;
const rows = (d: unknown): Row[] => pages(d)?.rows ?? [];
const row = (d: unknown, title: string): Row | undefined => rows(d).find((r) => r.title === title);
type FilePanel = { kind: 'file' | 'folder'; path: string; showing: boolean; perThread: boolean };
const filePanels = (d: unknown): FilePanel[] => (d as { filePanels?: FilePanel[] }).filePanels ?? [];

When('I open the Live pages page', async function (this: ThreadbearWorld) {
  await this.until('the Live pages list from the runner', (d) => pages(d)?.on === true);
  await this.app.do({ cmd: 'mode', mode: 'livepages' });
  await this.until('the Live pages page', (d) => d.sidebar.mode === 'livepages' && Boolean(pages(d)?.loaded));
});

// As ⌘6 or its menu item would: nothing while the runner keeps no list.
When('I ask for the Live pages page', async function (this: ThreadbearWorld) {
  await this.until('the runner said whether it keeps the list', (d) => Boolean(pages(d)?.loaded));
  await this.app.do({ cmd: 'mode', mode: 'livepages' });
});

Then('the Live pages overview shows {string}', async function (this: ThreadbearWorld, want: string) {
  await this.until(`the overview with ${want}`, (d) => pages(d)?.picked === null && pages(d)?.overview?.join(', ') === want);
});

Then('the Live pages list in order reads {string}', async function (this: ThreadbearWorld, want: string) {
  await this.until(`the list ${want}`, (d) => rows(d).map((r) => r.title).join(', ') === want);
});

Then('the Live pages list shows {string} as {string}', async function (this: ThreadbearWorld, title: string, status: string) {
  await this.until(`"${title}" saying "${status}"`, (d) => row(d, title)?.status === status);
});

Then("the Live pages list doesn't show {string}", async function (this: ThreadbearWorld, title: string) {
  await this.until(`no "${title}" on the list`, (d) => Boolean(pages(d)?.loaded) && !row(d, title));
});

Then('the Live pages list says {string}', async function (this: ThreadbearWorld, note: string) {
  await this.until(`the list saying "${note}"`, (d) => pages(d)?.note === note && rows(d).length === 0);
});

Then('the tooltip of the page {string} names the thread {string}', async function (this: ThreadbearWorld, title: string, thread: string) {
  await this.until(`"${title}"'s tooltip naming "${thread}"`, (d) => Boolean(row(d, title)?.tip.includes(thread)));
});

Then('the Live pages filter is {word}', async function (this: ThreadbearWorld, state: string) {
  await this.until(`the filter ${state}`, (d) => pages(d)?.hideOneOffs === (state === 'on'));
});

// By its tooltip, which says what a click does now.
When('I click the Live pages filter', async function (this: ThreadbearWorld) {
  const d = await this.app.dump();
  const tip = pages(d)?.filterTip;
  assert.ok(tip, 'no Live pages filter');
  const was = pages(d)!.hideOneOffs;
  await this.app.do({ cmd: 'click', title: tip });
  await this.until('the filter switched', (x) => pages(x)?.hideOneOffs === !was);
});

When('I search the Live pages list for {string}', async function (this: ThreadbearWorld, text: string) {
  await this.app.do({ cmd: 'live-pages', search: text });
  await this.until(`the search reading "${text}"`, (d) => pages(d)?.query === text);
});

When('I pick the live page {string}', async function (this: ThreadbearWorld, title: string) {
  await this.until(`"${title}" on the list`, (d) => row(d, title));
  await this.app.do({ cmd: 'click', title: `Show ${title}` });
  await this.until(`"${title}" picked`, (d) => pages(d)?.picked?.title === title);
});

// In the side pane's own viewer (its dump's "web" preview), not a note.
Then('the main panel shows the live page {string} from {string}', async function (this: ThreadbearWorld, title: string, file: string) {
  await this.until(`"${title}" in the main panel's viewer`, (d) => {
    const picked = pages(d)?.picked;
    return picked?.title === title && picked.kind === 'page' && picked.hosted === true && picked.previewKind === 'web'
      && Boolean(picked.previewText?.replaceAll('\\', '/').endsWith(`/${file}`));
  });
});

Then('the page {string} has a lock in the list', async function (this: ThreadbearWorld, title: string) {
  await this.until(`private ${title}`, (d) => row(d, title)?.symbol === 'lock');
});

When('the runner moves the local RSVP file without refreshing the list', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'mock', method: 'moveLivePage', params: {} });
});

Then('the main panel has loaded the saved page {string}', async function (this: ThreadbearWorld, title: string) {
  await this.until(`loaded ${title} in the app`, (d) => {
    const picked = pages(d)?.picked;
    return picked?.title === title && picked.kind === 'web' && picked.hosted === true;
  });
});

Then('the main panel offers {string} for {string}', async function (this: ThreadbearWorld, buttons: string, title: string) {
  await this.until(`${buttons} for "${title}"`, (d) => pages(d)?.picked?.title === title && pages(d)?.picked?.buttons?.join(', ') === buttons);
});

When("I press the main panel's {string}", async function (this: ThreadbearWorld, tip: string) {
  await this.app.do({ cmd: 'click', title: tip });
});

Then('nothing on the Live pages page is waiting on the runner', async function (this: ThreadbearWorld) {
  await this.until('nothing busy', (d) => pages(d)?.busy.length === 0);
});

// Looking at a page here isn't opening it: its count stays where it was.
Then('the page {string} is still counted as opened {int} times', async function (this: ThreadbearWorld, title: string, opens: number) {
  // Long enough for a count the app shouldn't have sent to come back.
  await new Promise((done) => setTimeout(done, 600));
  const d = await this.app.dump();
  assert.equal(row(d, title)?.opens, opens, `"${title}" opened`);
});

Then('the page {string} is counted as opened {int} times', async function (this: ThreadbearWorld, title: string, opens: number) {
  await this.until(`"${title}" opened ${opens} times`, (d) => row(d, title)?.opens === opens);
});

Then('the menu of the page {string} offers {string}', async function (this: ThreadbearWorld, title: string, item: string) {
  const items = okValue(await this.app.do({ cmd: 'live-pages', menu: title })).split(' | ');
  assert.ok(items.includes(item), `no "${item}" in: ${items.join(' | ')}`);
});

Then("the menu of the page {string} doesn't offer {string}", async function (this: ThreadbearWorld, title: string, item: string) {
  const items = okValue(await this.app.do({ cmd: 'live-pages', menu: title })).split(' | ');
  assert.ok(!items.includes(item), `"${item}" in: ${items.join(' | ')}`);
});

When('I choose {string} from the menu of the page {string}', async function (this: ThreadbearWorld, item: string, title: string) {
  await this.app.do({ cmd: 'live-pages', menu: title, click: item });
});

Then('the page file {string} is open in a tab beside the thread', async function (this: ThreadbearWorld, file: string) {
  await this.until(`a tab for ${file}`, (d) => {
    const panel = filePanels(d).find((p) => p.kind === 'file' && p.path.replaceAll('\\', '/').endsWith(`/${file}`));
    return Boolean(panel?.showing && panel.perThread);
  });
});

Then('the runner keeps no Live pages list', async function (this: ThreadbearWorld) {
  await this.until('the runner keeping no Live pages list', (d) => pages(d)?.loaded === true && pages(d)?.on === false);
});

Then("the project's Live pages panel lists only {string}", async function (this: ThreadbearWorld, titles: string) {
  await this.until(`the panel listing ${titles}`, (d) => pages(d)?.panel.showing === true && pages(d)?.panel.rows.map((r) => r.title).join(', ') === titles);
});

When("I click the panel's page {string}", async function (this: ThreadbearWorld, title: string) {
  await this.app.do({ cmd: 'click', title: `Open ${title} beside the thread` });
});

Then('the box has no {string} group', async function (this: ThreadbearWorld, group: string) {
  // Once the box has what was typed, so a group still to come isn't missed.
  await new Promise((done) => setTimeout(done, 400));
  const d = await this.until('the Open Anything box up', (x) => x.anything);
  assert.ok(!d.groups.some((g) => g.title === group), `a ${group} group: ${JSON.stringify(d.groups)}`);
});
