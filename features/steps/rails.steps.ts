// The activity bar and the right rail.
import { Then, When } from '@cucumber/cucumber';
import assert from 'node:assert/strict';
import { okValue } from '../support/driver.ts';
import type { ThreadbearWorld } from '../support/world.ts';

const shortcut: Record<string, string> = { Threads: '⌘1', Scheduled: '⌘2', Projects: '⌘3', Librarian: '⌘4', Recipes: '⌘5', 'Live pages': '⌘6' };

When('I click {string} in the activity bar', async function (this: ThreadbearWorld, title: string) {
  // Scheduled, Projects and Librarian are only there once the runner has
  // said it has them, which can come after the threads.
  await this.until(`${title} in the activity bar`, (d) => d.rails?.activity.some((b) => b.title === title));
  // The button's tooltip names it with its key, as in the Swift app.
  await this.app.do({ cmd: 'click', tip: shortcut[title] ? `${title} (${shortcut[title]})` : title });
});

When('I click {string} in the right rail', async function (this: ThreadbearWorld, title: string) {
  // A button with a key (Highlights) names it in its tooltip, as the dump says.
  const button = await this.until(`a ${title} button in the right rail`, (d) => d.rails?.right.find((b) => b.title === title));
  await this.app.do({ cmd: 'click', tip: button.tip ?? title });
});

Then('the sidebar shows the {string} view', async function (this: ThreadbearWorld, mode: string) {
  await this.until(`the sidebar's ${mode} view`, (d) => d.sidebar.mode === mode);
});

Then("the activity bar's {string} button is lit", async function (this: ThreadbearWorld, title: string) {
  await this.until(`${title} lit in the activity bar`, (d) => d.rails?.activity.find((b) => b.title === title)?.active === true);
});

Then("the activity bar's {string} button shows how many threads are in the Inbox", async function (this: ThreadbearWorld, title: string) {
  const d = await this.app.dump();
  const inbox = d.sidebar.sections.find((s) => s.name === 'Inbox')?.threads.length ?? 0;
  const button = d.rails?.activity.find((b) => b.title === title);
  assert.equal(button?.badge, inbox, `${title} says ${button?.badge}, the Inbox has ${inbox}`);
});

Then('the activity bar has a {string} button', async function (this: ThreadbearWorld, title: string) {
  await this.until(`a ${title} button in the activity bar`, (d) => d.rails?.activity.some((b) => b.title === title));
});

// Its tooltip starts with its name, then its key, then what needs doing.
When('I click the Settings gear', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'click', tipPrefix: 'Settings' });
});

// The accent dot is something only Mike can do; the grey one something
// that sorts itself out (ActivityButton's `dot` and `quietDot`).
// A real right-click on it, through the window's hit testing.
When('I right-click {string} in the activity bar', async function (this: ThreadbearWorld, title: string) {
  await this.until(`${title} in the activity bar`, (d) => d.rails?.activity.some((b) => b.title === title));
  // A button with a key is labelled with it, as its tooltip is.
  const label = shortcut[title] ? `${title} (${shortcut[title]})` : title;
  const [x, y] = okValue(await this.app.do({ cmd: 'label-point', label })).split(/\s+/).map(Number);
  await this.app.do({ cmd: 'click-at', x, y, right: true });
});

// The count's colour: grey, amber or red (Tasks' badge, task_badge.rs).
Then("the activity bar's {string} button's count is {word}", async function (this: ThreadbearWorld, title: string, tone: string) {
  await this.until(`${title}'s count ${tone}`, (d) => (d.rails?.activity.find((b) => b.title === title) as { tone?: string } | undefined)?.tone === tone);
});

Then("the activity bar's {string} button has the accent dot", async function (this: ThreadbearWorld, title: string) {
  await this.until(`the accent dot on ${title}`, (d) => d.rails?.activity.find((b) => b.title === title)?.dot === true);
});

Then("the activity bar's {string} button has no accent dot", async function (this: ThreadbearWorld, title: string) {
  await this.until(`no accent dot on ${title}`, (d) => d.rails?.activity.find((b) => b.title === title)?.dot === false);
});

Then("the activity bar's {string} button has the grey dot", async function (this: ThreadbearWorld, title: string) {
  await this.until(`the grey dot on ${title}`, (d) => {
    const b = d.rails?.activity.find((x) => x.title === title);
    return b?.dot === false && b.quietDot === true;
  });
});

Then("the activity bar's {string} button has no dot", async function (this: ThreadbearWorld, title: string) {
  await this.until(`no dot on ${title}`, (d) => {
    const b = d.rails?.activity.find((x) => x.title === title);
    return b?.dot === false && b.quietDot === false;
  });
});

// The Updates icon itself: a ring turning round it while the next version
// is on its way, filled green once it's ready, plain otherwise.
Then("the Updates icon shows {string}", async function (this: ThreadbearWorld, look: string) {
  const want = ({ 'a turning ring': 'coming', 'green': 'ready', 'nothing': 'none' } as Record<string, string>)[look];
  assert.ok(want, `the Updates icon shows a turning ring, green or nothing, not ${look}`);
  await this.until(`the Updates icon showing ${look}`, (d) => d.rails?.activity.find((b) => b.title === 'Updates')?.nextVersion === want);
});

Then("the activity bar's buttons have their names under them", async function (this: ThreadbearWorld) {
  await this.until('names under the activity bar\'s icons', (d) => d.rails?.names === true);
});

Then("the activity bar's buttons are bare icons", async function (this: ThreadbearWorld) {
  await this.until('the activity bar\'s names gone', (d) => d.rails?.names === false);
});

Then('the right rail has a {string} button', async function (this: ThreadbearWorld, title: string) {
  await this.until(`a ${title} button in the right rail`, (d) => d.rails?.right.some((b) => b.title === title));
});

Then('the {string} button in the right rail is lit', async function (this: ThreadbearWorld, title: string) {
  await this.until(`${title} lit in the right rail`, (d) => d.rails?.right.find((b) => b.title === title)?.active === true);
});

Then('the {string} button in the right rail has a dot', async function (this: ThreadbearWorld, title: string) {
  await this.until(`a dot on ${title}`, (d) => d.rails?.right.find((b) => b.title === title)?.dot === true);
});

Then('the {string} button in the right rail has no dot', async function (this: ThreadbearWorld, title: string) {
  await this.until(`no dot on ${title}`, (d) => d.rails?.right.find((b) => b.title === title)?.dot === false);
});
