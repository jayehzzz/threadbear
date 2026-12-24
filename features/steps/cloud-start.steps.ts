import { Given, Then, When } from '@cucumber/cucumber';
import assert from 'node:assert/strict';
import { okValue } from '../support/driver.ts';
import type { ThreadbearWorld } from '../support/world.ts';

// Starting a thread on Cloud (@cloud-start turns on the mock's, world.ts).

type Card = { title: string; text: string; orgs: string[]; code: string | null; buttons: string[]; busy: string | null; error: string | null } | null;
const card = (d: unknown): Card => (d as { cloudCard?: Card }).cloudCard ?? null;
type Section = { state: string; facts: string[]; buttons: string[]; error: string | null } | null;
const section = (d: unknown): Section => (d as { settingsWindow?: { cloud?: Section } | null }).settingsWindow?.cloud ?? null;

const mock = (world: ThreadbearWorld, method: string, params: object = {}) => world.app.do({ cmd: 'mock', method, params });
const runsOn = async (world: ThreadbearWorld) => JSON.parse(await world.app.do({ cmd: 'composer-menu', menu: 'runner' })) as string[];
const calls = async (world: ThreadbearWorld) =>
  (JSON.parse(okValue(await mock(world, 'cloudCalls'))) as { calls: { method: string; params: Record<string, unknown> }[] }).calls;

// The menu is read from the app, not the dump, so it's asked for until it says so.
async function runsOnUntil(world: ThreadbearWorld, what: string, ok: (lines: string[]) => boolean) {
  let lines: string[] = [];
  for (const end = Date.now() + 10_000; Date.now() < end;) {
    lines = await runsOn(world);
    if (ok(lines)) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail(`${what}: ${lines.join(' | ')}`);
}

Then('Runs on lists {string}', async function (this: ThreadbearWorld, line: string) {
  await runsOnUntil(this, `no "${line}"`, (lines) => lines.includes(line));
});

Then('Runs on has no {string}', async function (this: ThreadbearWorld, name: string) {
  await runsOnUntil(this, `"${name}" is there`, (lines) => !lines.some((l) => l.includes(name)));
});

When('I make {string} the default in Runs on', async function (this: ThreadbearWorld, name: string) {
  await runsOnUntil(this, `no ${name}`, (lines) => lines.some((l) => l.includes(name)));
  await this.app.do({ cmd: 'composer-menu', menu: 'runner', setDefault: name });
});

When('I send {string} on Cloud', async function (this: ThreadbearWorld, text: string) {
  await this.app.do({ cmd: 'new' });
  await this.until('the new-thread page', (d) => !d.selection && d.composer.draft === 'new');
  await runsOnUntil(this, 'no Cloud', (lines) => lines.some((l) => l.includes('Cloud')));
  await this.app.do({ cmd: 'composer-menu', menu: 'runner', click: 'Cloud' });
  await this.app.do({ cmd: 'send', text });
  await this.until(`"${text}" open`, (d) => d.selection?.title === text && card(d) !== null, 20_000);
});

Given('Cloud is {string}', async function (this: ThreadbearWorld, state: string) {
  await mock(this, 'cloud', { runner: { state } });
});

Given('this Mac has no Claude logins for Cloud', async function (this: ThreadbearWorld) {
  await mock(this, 'cloud', { logins: [] });
});

When('Cloud failed with {string}', async function (this: ThreadbearWorld, error: string) {
  await mock(this, 'cloud', { runner: { state: 'failed', error } });
});

When("Fly won't delete Cloud", async function (this: ThreadbearWorld) {
  await mock(this, 'cloud', { runner: { state: 'removing', refused: true } });
});

When('Fly says who can pay', async function (this: ThreadbearWorld) {
  await mock(this, 'cloud', { fly: { step: 'choose' } });
  await this.until('who pays', (d) => card(d)?.title === 'Who pays for Cloud?');
});

When('the cloud experiment is turned off', async function (this: ThreadbearWorld) {
  await mock(this, 'cloud', { on: false });
});

When('the runner holds Cloud\'s answers', async function (this: ThreadbearWorld) {
  await mock(this, 'holdCloud');
});

When('the runner lets Cloud\'s answers through', async function (this: ThreadbearWorld) {
  await mock(this, 'releaseCloud');
});

When('the runner will refuse Cloud with {string}', async function (this: ThreadbearWorld, refuse: string) {
  await mock(this, 'cloud', { refuse });
});

When('the waiting threads are at {string}', async function (this: ThreadbearWorld, step: string) {
  await mock(this, 'cloudStart', { step, ...(step === 'failed' ? { message: 'Cloud has no login for sam@example.com.' } : {}) });
});

let before = '';
When('the waiting threads start on Cloud', async function (this: ThreadbearWorld) {
  before = (await this.app.dump()).selection?.id ?? '';
  await mock(this, 'cloudArrive');
});

Then('the cloud card says {string} with {string}', async function (this: ThreadbearWorld, title: string, buttons: string) {
  await this.until(`the cloud card saying ${title}`, (d) => card(d)?.title === title && card(d)?.buttons.join(', ') === buttons && card(d)?.busy === null);
});

Then('the cloud card mentions {string}', async function (this: ThreadbearWorld, words: string) {
  await this.until(`the cloud card mentioning ${words}`, (d) => card(d)?.text.includes(words) === true);
});

Then('the cloud card lists {string}', async function (this: ThreadbearWorld, orgs: string) {
  await this.until(`the cloud card's ${orgs}`, (d) => card(d)?.orgs.join(', ') === orgs);
});

Then('the cloud card is busy with {string}', async function (this: ThreadbearWorld, label: string) {
  await this.until(`the cloud card busy with ${label}`, (d) => card(d)?.busy === label);
});

Then("the cloud card's error is {string}", async function (this: ThreadbearWorld, error: string) {
  await this.until(`the error ${error}`, (d) => card(d)?.error === error && card(d)?.busy === null);
});

Then('the cloud card shows the code {string}', async function (this: ThreadbearWorld, code: string) {
  await this.until(`the code ${code}`, (d) => card(d)?.code === code);
});

Then("there's no cloud card", async function (this: ThreadbearWorld) {
  await this.until('no cloud card', (d) => card(d) === null);
});

When('I press {string} on the cloud card', async function (this: ThreadbearWorld, press: string) {
  await this.until(`${press} on the card`, (d) => card(d)?.buttons.includes(press) === true && card(d)?.busy === null);
  okValue(await this.app.do({ cmd: 'cloud-card', press }));
});

When('I choose {string} on the cloud card', async function (this: ThreadbearWorld, org: string) {
  okValue(await this.app.do({ cmd: 'cloud-card', org }));
});

Then('the browser is sent to {string}', async function (this: ThreadbearWorld, url: string) {
  const seen: string[] = [];
  for (const end = Date.now() + 10_000; Date.now() < end;) {
    seen.push(...(JSON.parse(okValue(await this.app.do({ cmd: 'opened' }))) as string[]));
    if (seen.includes(url)) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail(`opened ${seen.join(', ') || 'nothing'}`);
});

Then('the runner was asked for a thread on Cloud', async function (this: ThreadbearWorld) {
  await this.until('the thread held', (d) => card(d) !== null && !d.composer.creating);
});

Then('the thread is waiting with {string}', async function (this: ThreadbearWorld, text: string) {
  await this.until(`"${text}" in the thread`, (d) => JSON.stringify(d.transcript).includes(text));
});

Then('the runner was asked to make Cloud for {string} with this Mac\'s logins', async function (this: ThreadbearWorld, orgId: string) {
  const made = (await calls(this)).filter((c) => c.method === 'cloudRunner.create');
  assert.deepEqual(made.map((c) => c.params), [{ orgId, shareLogins: true }]);
});

Then('{string} has started here, its message there once', async function (this: ThreadbearWorld, text: string) {
  await this.until(`"${text}" running here`, (d) => {
    const rows = JSON.stringify(d.transcript).split(`"${text}"`).length - 1;
    return d.selection?.title === text && d.selection.status !== 'idle' && rows >= 1;
  });
  assert.equal((await calls(this)).filter((c) => c.method === 'threads.cloudStart' && c.params.action === 'here').length, 1);
});

Then('the open thread is the one on Cloud, and never went blank', async function (this: ThreadbearWorld) {
  await this.until('the thread on Cloud', (d) => {
    // The page or an empty pane between the two would be a flash of nothing.
    assert.ok(d.selection, 'the pane went blank');
    if (d.selection.id === before) return false;
    assert.equal(d.transcript.state, 'loaded', 'it opened before it was read');
    return true;
  });
});

Then("I'm still on the new-thread page", async function (this: ThreadbearWorld) {
  const d = await this.app.dump();
  assert.ok(!d.selection && d.composer.draft === 'new', `on ${d.selection?.title}`);
});

Then('{string} is in one panel of its own, on Cloud', async function (this: ThreadbearWorld, title: string) {
  await this.until(`"${title}" in its panel`, (d) => {
    const on = d.sidebar.sections.flatMap((s) => s.threads).filter((t) => t.title === title);
    const panels = d.threadPanels ?? [];
    return on.length === 1 && panels.length === 1 && panels[0]?.id === on[0]?.id && on[0]?.id !== undefined;
  });
});

Then('Settings says Cloud is {string} with {string}', async function (this: ThreadbearWorld, state: string, buttons: string) {
  await this.until(`Cloud ${state} in Settings`, (d) => section(d)?.state === state && section(d)?.buttons.join(', ') === buttons);
});

Then("Settings has Cloud's {string}", async function (this: ThreadbearWorld, facts: string) {
  await this.until(`Cloud's ${facts}`, (d) => section(d)?.facts.join(', ') === facts);
});

Then("Settings' Cloud mentions {string}", async function (this: ThreadbearWorld, words: string) {
  await this.until(`Cloud mentioning ${words}`, (d) => section(d)?.state.includes(words) === true);
});

Then('Settings has no Cloud', async function (this: ThreadbearWorld) {
  await this.until('no Cloud in Settings', (d) => section(d) === null);
});

// A dialog slides in, so a press that misses is made again.
When('I click {string} in Settings', async function (this: ThreadbearWorld, title: string) {
  for (const end = Date.now() + 10_000; ;) {
    const said = await this.app.do({ cmd: 'click', title, settings: true }).catch((e: Error) => `error ${e.message}`);
    if (!said.startsWith('error')) return;
    assert.ok(Date.now() < end, said);
    await new Promise((r) => setTimeout(r, 200));
  }
});
