// The runners' cards in Settings › Runners (features/runners.feature). Their
// lines are what they draw:
// the summary first, then a line a runner ("mac-mini: Online, up 1d, 51ae514",
// with " *" after the name where new threads start), and under each, indented,
// its figures while its details are open and the threads running on it.
import { Given, Then, When } from '@cucumber/cucumber';
import assert from 'node:assert/strict';
import { okValue, type Dump } from '../support/driver.ts';
import type { ThreadbearWorld } from '../support/world.ts';

/** The runner's own line and the indented ones under it. */
function under(d: Dump, name: string): string[] | undefined {
  const lines = d.runners?.lines ?? [];
  const at = lines.findIndex((l) => l.startsWith(`${name}: `) || l.startsWith(`${name} *: `));
  if (at < 0) return undefined;
  const rest = lines.slice(at + 1);
  const end = rest.findIndex((l) => !l.startsWith('  '));
  return rest.slice(0, end < 0 ? rest.length : end).map((l) => l.slice(2));
}

Then('Settings › Runners says {string}', async function (this: ThreadbearWorld, summary: string) {
  await this.until(`Settings › Runners saying "${summary}"`, (d) => d.runners?.lines[0] === summary);
});

Then('Settings › Runners shows {string} online on {string}', async function (this: ThreadbearWorld, name: string, build: string) {
  // How long it's been up moves on as the scenario runs: a number of
  // seconds, minutes, hours or days.
  const line = new RegExp(`^${name}( \\*)?: Online, up \\d+[smhd], ${build}$`);
  await this.until(`${name} online on ${build}`, (d) => d.runners?.lines.some((l) => line.test(l)));
});

When("I open mac-mini's details in Settings › Runners", async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'click', tipPrefix: "Show mac-mini's CPU, memory and disk", settings: true });
});

When("I open laptop's details in Settings › Runners", async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'click', tipPrefix: "Show laptop's CPU, memory and disk", settings: true });
});

When("I close mac-mini's details in Settings › Runners", async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'click', tipPrefix: "Hide mac-mini's details", settings: true });
});

// A press on one of a card's controls, by its tooltip, scrolled to if it's
// below the window's fold.
When('I press {string} in Settings › Runners', async function (this: ThreadbearWorld, tip: string) {
  await this.until('Settings on Runners', (d) => d.runners?.shown === true);
  await this.app.do({ cmd: 'click', tipPrefix: tip, settings: true });
});

// Asked for now, as the cards do every 10 s while their window can be seen,
// which a scripted window often can't be.
When('the runners send their figures', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'runners', stats: true });
});

Then('Settings › Runners shows {string} under {string}', async function (this: ThreadbearWorld, line: string, name: string) {
  await this.until(`"${line}" under ${name}`, (d) => under(d, name)?.includes(line));
});

Then('Settings › Runners no longer shows {string} under {string}', async function (this: ThreadbearWorld, line: string, name: string) {
  await this.until(`no "${line}" under ${name}`, (d) => {
    const lines = under(d, name);
    return lines !== undefined && !lines.includes(line);
  });
});

Then('Settings › Runners shows no figures under {string}', async function (this: ThreadbearWorld, name: string) {
  await this.until(`no figures under ${name}`, (d) => {
    const lines = under(d, name);
    return lines !== undefined && !lines.some((l) => l.startsWith('CPU ') || l.startsWith('Memory ') || l.startsWith('Disk '));
  });
});

Then('Settings › Runners lists {string} before {string}', async function (this: ThreadbearWorld, first: string, second: string) {
  const at = (d: Dump, name: string) => d.runners?.lines.findIndex((l) => l.startsWith(`${name}: `) || l.startsWith(`${name} *: `)) ?? -1;
  await this.until(`${first} before ${second}`, (d) => at(d, first) >= 0 && at(d, second) >= 0 && at(d, first) < at(d, second));
  // And it stays there once the runner has saved it.
  await new Promise((done) => setTimeout(done, 1500));
  const d = await this.app.dump();
  assert.ok(at(d, first) < at(d, second), `the order went back: ${d.runners?.lines.join(' | ')}`);
});

// Year-long token… for another runner's Claude login: the login's line ends
// with its button, whatever its sign-in says between.
Then('Settings › Runners offers a year-long token for {string} under {string}', async function (this: ThreadbearWorld, login: string, name: string) {
  await this.until(`a year-long token offered for ${login} under ${name}`, (d) => under(d, name)?.some((l) => l.startsWith(login) && l.endsWith('[Year-long token…]')));
});

When('I copy {string}', async function (this: ThreadbearWorld, words: string) {
  await this.app.do({ cmd: 'clipboard', set: words });
});

// A scripted app opens nothing for real: the gate keeps what it would have.
Then('the app opened the claude.ai page for that token', async function (this: ThreadbearWorld) {
  const opened = JSON.parse(okValue(await this.app.do({ cmd: 'opened' }))) as string[];
  assert.ok(opened.some((u) => u.startsWith('https://claude.com/cai/oauth/authorize?')), `opened: ${opened.join(' | ')}`);
});

// Use this Mac's Claude logins: the mock holds the send until let through,
// so the switch's in-progress state can be looked at.
Given('the runner holds shared logins', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'mock', method: 'holdShares', params: {} });
});

When('the runner lets the shared logins through', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'mock', method: 'releaseShares', params: {} });
});

// Get this Mac's memory: the mock holds the switch until let through, so its
// in-progress state can be looked at, and refuses the next one when told to.
Given('the runner holds the memory switch', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'mock', method: 'holdMemory', params: {} });
});

When('the runner lets the memory switch through', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'mock', method: 'releaseMemory', params: {} });
});

When('the runner refuses the next memory switch', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'mock', method: 'refuseMemory', params: {} });
});

// Its key revoked from somewhere else (`tb runner revoke`) while its card is
// open: this Mac's runner no longer lists a switch for it, and refuses one.
When("mac-mini's runner key is revoked elsewhere", async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'mock', method: 'revokeMemoryRunner', params: {} });
});

