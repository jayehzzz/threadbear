// The Settings window (features/settings.feature).
import { Then, When } from '@cucumber/cucumber';
import type { ThreadbearWorld } from '../support/world.ts';

/** The Settings window while it's open, from either app's dump. */
type SettingsInfo = { tab: string; search?: string; searchResults?: string[]; accent?: string; accentCustom?: string | null; accentWarning?: boolean; backgroundDark?: string | null; backgroundLight?: string | null; backgroundWarning?: boolean; windowBackground?: string; compact?: boolean; keepAwake?: boolean | null; fullSync?: boolean | null; spareWeek?: boolean | null; quietInbox?: boolean | null; prAutoFix?: boolean | null; prAutoFixAlso?: string[] | null; prAutoFixNever?: string[] | null; outsideHold?: boolean | null; modelWeeks?: { switch: string; on: boolean } | null; smallJobPools?: string[] | null; privateFolders?: string[] | null; labReviewers?: string[] | null; labPanel?: string[] | null };
const shown = (d: unknown) => (d as { settingsWindow?: SettingsInfo | null }).settingsWindow;

When('I open Settings', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'settings' });
  await this.until('the Settings window', (d) => shown(d));
});

When('I open Settings on {string}', async function (this: ThreadbearWorld, tab: string) {
  await this.app.do({ cmd: 'settings', tab });
  await this.until(`Settings on ${tab}`, (d) => shown(d)?.tab === tab);
});

Then('Settings shows {string}', async function (this: ThreadbearWorld, tab: string) {
  await this.until(`Settings on ${tab}`, (d) => shown(d)?.tab === tab);
});

When('I search Settings for {string}', async function (this: ThreadbearWorld, query: string) {
  await this.app.do({ cmd: 'settings', search: query });
  await this.until(`Settings searching "${query}"`, (d) => shown(d)?.search === query);
});

Then('Settings search lists {string}', async function (this: ThreadbearWorld, title: string) {
  await this.until(`Settings search listing "${title}"`, (d) => Boolean(shown(d)?.searchResults?.includes(title)));
});

Then('Settings search is empty', async function (this: ThreadbearWorld) {
  await this.until('Settings search cleared', (d) => (shown(d)?.search ?? '') === '');
});

When('I press {string} in Settings', async function (this: ThreadbearWorld, tip: string) {
  // Tall enough for every section of General: a switch scrolled out of sight
  // can't be clicked, by a script any more than by a person (Sleep went below
  // the window's 620 points as Quitting, Notifications and Instructions came in).
  await this.app.do({ cmd: 'resize', settings: true, w: 880, h: 1600 });
  await this.app.do({ cmd: 'click', tipPrefix: tip, settings: true });
});

Then('Settings says the Mac is kept awake', async function (this: ThreadbearWorld) {
  await this.until('Keep the Mac awake on', (d) => shown(d)?.keepAwake === true);
});

Then("Settings says the Mac isn't kept awake", async function (this: ThreadbearWorld) {
  await this.until('Keep the Mac awake off', (d) => shown(d)?.keepAwake === false);
});

Then('Settings says full sync is off', async function (this: ThreadbearWorld) {
  await this.until('Full sync off', (d) => shown(d)?.fullSync === false);
});

Then('Settings says full sync is on', async function (this: ThreadbearWorld) {
  await this.until('Full sync on', (d) => shown(d)?.fullSync === true);
});

Then('Settings says Quiet inbox is off', async function (this: ThreadbearWorld) {
  await this.until('Quiet inbox off', (d) => shown(d)?.quietInbox === false);
});

Then('Settings says Quiet inbox is on', async function (this: ThreadbearWorld) {
  await this.until('Quiet inbox on', (d) => shown(d)?.quietInbox === true);
});

Then('Settings says pull requests a thread opens are fixed', async function (this: ThreadbearWorld) {
  await this.until('PR auto-fix on', (d) => shown(d)?.prAutoFix === true);
});

Then("Settings says pull requests a thread opens aren't fixed", async function (this: ThreadbearWorld) {
  await this.until('PR auto-fix off', (d) => shown(d)?.prAutoFix === false);
});

// The two repo boxes under the switch: typed and Return pressed.
When('I type {string} as the repos pull requests are {word} fixed in', async function (this: ThreadbearWorld, text: string, which: string) {
  await this.until('the repo boxes', (d) => Array.isArray(shown(d)?.prAutoFixAlso));
  await this.app.do({ cmd: 'settings', [which === 'never' ? 'prAutoFixNever' : 'prAutoFixAlso']: text });
});

Then('Settings says pull requests are {word} fixed in {string}', async function (this: ThreadbearWorld, which: string, repos: string) {
  await this.until(`pull requests ${which} fixed in "${repos}"`, (d) => (which === 'never' ? shown(d)?.prAutoFixNever : shown(d)?.prAutoFixAlso)?.join(' | ') === repos);
});

Then('Settings says a thread is held after an email', async function (this: ThreadbearWorld) {
  await this.until('email hold on', (d) => shown(d)?.outsideHold === true);
});

Then("Settings says a thread isn't held after an email", async function (this: ThreadbearWorld) {
  await this.until('email hold off', (d) => shown(d)?.outsideHold === false);
});

Then('Settings lists the private folder {string}', async function (this: ThreadbearWorld, folder: string) {
  await this.until(`${folder} kept private`, (d) => shown(d)?.privateFolders?.includes(folder));
});

Then('Settings lists no private folders', async function (this: ThreadbearWorld) {
  await this.until('no private folders', (d) => shown(d)?.privateFolders?.length === 0);
});

Then('Settings offers the small jobs pool {string}', async function (this: ThreadbearWorld, pool: string) {
  await this.until(`Small jobs offers ${pool}`, (d) => shown(d)?.smallJobPools?.includes(pool));
});

// Who reviews code, by provider, in order (Settings > General > Code review).
Then('Settings lists the reviewers {string}', async function (this: ThreadbearWorld, list: string) {
  const want = list.split(',').map((p) => p.trim());
  await this.until(`reviewers ${list}`, (d) => JSON.stringify(shown(d)?.labReviewers) === JSON.stringify(want));
});

// Every change's Add Reviewer (by its tip, so not Big or risky changes' one), opened and picked from as a person does.
When('I pick {string} from Add Reviewer in Settings', async function (this: ThreadbearWorld, title: string) {
  await this.app.do({ cmd: 'resize', settings: true, w: 880, h: 1600 });
  await this.app.do({ cmd: 'click', tipPrefix: 'Add a reviewer on the model you pick, at the end of the list', settings: true });
  await this.app.do({ cmd: 'click', title, settings: true });
});

// Where the keyboard is in the Settings window: its list of sections, as it opens.
When('I press the {word} arrow in Settings', async function (this: ThreadbearWorld, dir: string) {
  await this.app.do({ cmd: 'arrow', dir, settings: true });
});

// Appearance's accent and spacing, this app's own (GPUI only).
Then('Settings says the accent is {string}', async function (this: ThreadbearWorld, accent: string) {
  await this.until(`the accent ${accent}`, (d) => shown(d)?.accent === accent);
});

Then('Settings says the spacing is compact', async function (this: ThreadbearWorld) {
  await this.until('Compact spacing', (d) => shown(d)?.compact === true);
});

When('I set the custom accent hex to {string}', async function (this: ThreadbearWorld, hex: string) {
  await this.app.do({ cmd: 'accent-hex', hex });
});

When('I set the custom background hex to {string}', async function (this: ThreadbearWorld, hex: string) {
  await this.app.do({ cmd: 'background-hex', hex });
});

Then('Settings says the custom accent is {string}', async function (this: ThreadbearWorld, hex: string) {
  await this.until(`custom accent ${hex}`, (d) => shown(d)?.accentCustom === hex);
});

Then('Settings says there is an accent contrast warning', async function (this: ThreadbearWorld) {
  await this.until('accent contrast warning', (d) => shown(d)?.accentWarning === true);
});

Then('Settings says there is no accent contrast warning', async function (this: ThreadbearWorld) {
  await this.until('no accent contrast warning', (d) => shown(d)?.accentWarning === false);
});

Then('Settings says the dark background is {string}', async function (this: ThreadbearWorld, hex: string) {
  await this.until(`dark background ${hex}`, (d) => shown(d)?.backgroundDark === hex);
});

Then('Settings says the light background is {string}', async function (this: ThreadbearWorld, hex: string) {
  await this.until(`light background ${hex}`, (d) => shown(d)?.backgroundLight === hex);
});

Then('Settings says the window background is {string}', async function (this: ThreadbearWorld, hex: string) {
  await this.until(`window background ${hex}`, (d) => shown(d)?.windowBackground === hex);
});

Then('Settings says there is a background contrast warning', async function (this: ThreadbearWorld) {
  await this.until('background contrast warning', (d) => shown(d)?.backgroundWarning === true);
});

Then('Settings says there is no background contrast warning', async function (this: ThreadbearWorld) {
  await this.until('no background contrast warning', (d) => shown(d)?.backgroundWarning === false);
});

// Settings > General > Usage (features/usage.feature).
Then('Settings says spare week nudges are {word}', async function (this: ThreadbearWorld, state: string) {
  await this.until(`spare week nudges ${state}`, (d) => shown(d)?.spareWeek === (state === 'on'));
});

Then("Settings' {string} switch is {word}", async function (this: ThreadbearWorld, words: string, state: string) {
  await this.until(`"${words}" ${state}`, (d) => shown(d)?.modelWeeks?.switch === words && shown(d)?.modelWeeks?.on === (state === 'on'));
});
