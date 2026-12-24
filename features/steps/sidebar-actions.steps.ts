import { Given, Then, When } from '@cucumber/cucumber';
import assert from 'node:assert/strict';
import type { ThreadbearWorld } from '../support/world.ts';
import { okValue, sleep } from '../support/driver.ts';

/** A list of titles from a dump's text: "ok [...]" or "ok shown true [...]". */
function listIn(result: string): string[] {
  const at = result.indexOf('[');
  assert.ok(at >= 0, `no list in: ${result}`);
  return JSON.parse(result.slice(at)) as string[];
}

// Menu titles can have commas ("Tomorrow, 9 am"), so lists use " | ".
const wanted = (list: string) => list.split(' | ').map((s) => s.trim());

Then('the Hibernate dialog shows a month calendar and a separate time field', function () {
  return 'pending';
});

When('I choose an earlier time today and press Hibernate', function () {
  return 'pending';
});

Then('the Hibernate dialog says {string}', function (_words: string) {
  return 'pending';
});

Then('its chosen day and time remain available to edit', function () {
  return 'pending';
});

Given('the {string} section is unfolded', async function (this: ThreadbearWorld, key: string) {
  await this.app.do({ cmd: 'expand', section: key });
  await this.until(`${key} open`, (d) => d.sidebar.sections.find((s) => s.name.toLowerCase() === key)?.collapsed === false);
});

// A row below the fold isn't drawn (it's a lazy list, as in the Swift app),
// so this brings a lower section into view.
Given('the {string} section is folded away', async function (this: ThreadbearWorld, key: string) {
  await this.app.do({ cmd: 'collapse', section: key });
  await this.until(`${key} folded`, (d) => d.sidebar.sections.find((s) => s.name.toLowerCase() === key)?.collapsed === true);
});

// After the grey loading rows: another Mac's threads are in the dump before
// this runner's first list lands, and under a slow runner the hover's buttons
// were clicked while only the loading rows were drawn (24 Nov).
When('I hover the row {string}', async function (this: ThreadbearWorld, title: string) {
  const t = await this.until(`a thread called "${title}" drawn`, (d) => (d.sidebar.loading ? undefined : this.thread(d, title)));
  await this.app.do({ cmd: 'hover', id: t.id });
});

Then('the row {string} offers the buttons {string}', async function (this: ThreadbearWorld, title: string, buttons: string) {
  const expected = buttons.split(', ');
  await this.until(`"${title}" offering ${buttons}`, (d) => {
    const shown = this.thread(d, title)?.hoverButtons;
    // A tip can end with a keyboard shortcut ("Archive (⌘E)") on the Mac.
    return shown && shown.length === expected.length && expected.every((b, i) => shown[i].startsWith(b));
  });
});

// A control kept disabled until its last press lands (the librarian's Pause,
// a schedule's) already shows its next state, so a spec reached its next
// press while it was still disabled and the click did nothing (21 Nov, under
// a slow runner). `enabled` has the app refuse it then, and it's tried again.
When('I press the row button {string}', async function (this: ThreadbearWorld, tip: string) {
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      await this.app.do({ cmd: 'click', tipPrefix: tip, enabled: true });
      return;
    } catch (e) {
      if (!/ is disabled/.test(String(e)) || Date.now() > deadline) throw e;
      await sleep(100);
    }
  }
});

Then('no thread is open', async function (this: ThreadbearWorld) {
  await this.until('no selection', (d) => !d.selection);
});

When('I right-click the row {string}', async function (this: ThreadbearWorld, title: string) {
  await this.until(`a thread called "${title}"`, (d) => this.thread(d, title));
  this.menuTitles = listIn(await this.app.do({ cmd: 'realMenu', tipPrefix: `${title}\n`, right: true }, 20));
});

Then('the row\'s menu offers {string}', function (this: ThreadbearWorld, list: string) {
  // A submenu ends " >" where the app can say so.
  const shown = (this.menuTitles ?? []).map((t) => t.replace(/ >$/, ''));
  for (const expected of wanted(list)) assert.ok(shown.includes(expected), `${expected} not in: ${shown.join(' | ')}`);
});

Then('the row\'s menu doesn\'t offer {string}', function (this: ThreadbearWorld, list: string) {
  const shown = (this.menuTitles ?? []).map((t) => t.replace(/ >$/, ''));
  for (const unwanted of wanted(list)) assert.ok(!shown.includes(unwanted), `${unwanted} is in: ${shown.join(' | ')}`);
});

Given('a runner restart is waiting', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'mock', method: 'restartPending', params: {} });
  // The notice has to reach the app; a menu built before it wouldn't know.
  await new Promise((resolve) => setTimeout(resolve, 1200));
});

When('I open the Hibernate menu for {string}', async function (this: ThreadbearWorld, title: string) {
  const t = await this.until(`a thread called "${title}"`, (d) => this.thread(d, title));
  await this.app.do({ cmd: 'menu-popover', show: 'hibernate', id: t.id });
});

Then('the menu lists {string}', async function (this: ThreadbearWorld, list: string) {
  const shown = listIn(await this.app.do({ cmd: 'menu-popover' }));
  for (const expected of wanted(list)) assert.ok(shown.includes(expected), `${expected} not in: ${shown.join(' | ')}`);
});

When('I choose {string} in the menu', async function (this: ThreadbearWorld, title: string) {
  await this.app.do({ cmd: 'menu-popover', click: title });
});

When('I confirm the suggested time in the calendar', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'return' });
});

When('I choose the time from the calendar directly in the menu', async function (this: ThreadbearWorld) {
  const titles = listIn(await this.app.do({ cmd: 'menu-popover' }));
  // The picker starts three hours ahead. At 3 pm sharp that's the existing evening preset.
  const custom = titles.find((t) => /^(Today|Tomorrow), /.test(t) && t !== 'Tomorrow, 9 am');
  const title = custom ?? 'This evening, 6 pm';
  const menus = okValue(await this.app.do({ cmd: 'menus' }));
  assert.ok(menus.includes(JSON.stringify(title)), `Missing ${title} from the menu bar`);
  await this.app.do({ cmd: 'menu-popover', click: title });
});

Then('{string} and {string} have the same wake time', async function (this: ThreadbearWorld, first: string, second: string) {
  const wakeTime = async (title: string) => {
    const result = await this.app.do({ cmd: 'mock', method: 'threadByTitle', params: { title } });
    return (JSON.parse(okValue(result)) as { thread: { snoozedUntil?: string } }).thread.snoozedUntil;
  };
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const a = await wakeTime(first);
    const b = await wakeTime(second);
    if (a && b) {
      assert.equal(a, b);
      return;
    }
    await sleep(120);
  }
  assert.fail('Both threads should have a wake time');
});

When('I choose the inbox button on {string} in the menu', async function (this: ThreadbearWorld, title: string) {
  await this.app.do({ cmd: 'menu-popover', click: title, trailing: true });
});

// The sidebar moves the row at once, before the snooze reaches the runner, so
// asked straight after, a slow runner (stress's `slow`, up to 400 ms late)
// hadn't had it yet (3 Dec): ask it again till it has, or 15 s.
Then('the runner was asked to wake {string} when the Inbox empties', async function (this: ThreadbearWorld, title: string) {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const out = await this.app.do({ cmd: 'mock', method: 'threadByTitle', params: { title } });
    const t = (JSON.parse(okValue(out)) as { thread: { wakeOnEmptyInbox?: boolean } }).thread;
    if (t.wakeOnEmptyInbox === true) return;
    if (Date.now() > deadline) assert.fail(`the mock runner's summary: ${JSON.stringify(t)}`);
    await sleep(120);
  }
});

When('I ask to wake the thread {string} {string}', async function (this: ThreadbearWorld, title: string, said: string) {
  const t = await this.until(`a thread called "${title}"`, (d) => this.thread(d, title));
  await this.app.do({ cmd: 'snooze', id: t.id, said });
});

// A schedule that messages the thread, as an agent's check-in leaves one
// (the mock's `checkIn`, an hour from now).
When('a check-in is booked on {string}', async function (this: ThreadbearWorld, title: string) {
  await this.app.do({ cmd: 'mock', method: 'checkIn', params: { title } });
});

// Its agent ended the turn waiting on another thread (end_turn's waitFor),
// or on the app restarting onto what it landed (the mock's `waitOn`).
When('{string} waits on {string}', async function (this: ThreadbearWorld, title: string, on: string) {
  await this.app.do({ cmd: 'mock', method: 'waitOn', params: { title, on } });
});

When('{string} waits for the app update', async function (this: ThreadbearWorld, title: string) {
  await this.app.do({ cmd: 'mock', method: 'waitOn', params: { title, app: true } });
});

When('{string} waits for its own work {string}', async function (this: ThreadbearWorld, title: string, work: string) {
  await this.app.do({ cmd: 'mock', method: 'waitOn', params: { title, work } });
});

// Under Hibernating for its schedule: when that runs, in the time's place
// ("3:05 pm" today, "Mon 9:00 am" otherwise; the clock's own style).
Then('the row {string} says when its schedule messages it', async function (this: ThreadbearWorld, title: string) {
  const pattern = /^([A-Z][a-z]{2} )?\d{1,2}[:.]\d{2}(\s?[ap]\.?m\.?)?$/i;
  await this.until(`"${title}" saying when its schedule runs`, (d) => pattern.test(this.thread(d, title)?.trailing ?? ''));
});

// The real right click, with the menu left up (`keep`) for what comes next.
When('I right-click the row {string} and leave its menu open', async function (this: ThreadbearWorld, title: string) {
  await this.until(`a thread called "${title}"`, (d) => this.thread(d, title));
  await this.app.do({ cmd: 'realMenu', tipPrefix: `${title}\n`, right: true, keep: true });
});

// A menu's Rename box (header.rs `rename_in_box`), seen as a dialog with the
// Rename button in it.
async function renameBoxUp(world: ThreadbearWorld, up: boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const dialogs = JSON.parse(await world.app.do({ cmd: 'dialogs' })) as string[];
    if (dialogs.some((d) => d.includes('Rename')) === up) return;
    if (Date.now() > deadline) assert.fail(`the rename box ${up ? "didn't open" : 'stayed open'}: ${JSON.stringify(dialogs)}`);
    await sleep(100);
  }
}

Then('the rename box is open', async function (this: ThreadbearWorld) {
  await renameBoxUp(this, true);
});

Then('the rename box is closed', async function (this: ThreadbearWorld) {
  await renameBoxUp(this, false);
});
