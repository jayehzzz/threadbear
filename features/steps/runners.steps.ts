// The Runners panel (features/runners.feature). Its lines are what it draws:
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

Then('the Runners panel says {string}', async function (this: ThreadbearWorld, summary: string) {
  await this.until(`the Runners panel saying "${summary}"`, (d) => d.runners?.lines[0] === summary);
});

Then('the Runners panel shows {string} online on {string}', async function (this: ThreadbearWorld, name: string, build: string) {
  // How long it's been up moves on as the scenario runs: a number of
  // seconds, minutes, hours or days.
  const line = new RegExp(`^${name}( \\*)?: Online, up \\d+[smhd], ${build}$`);
  await this.until(`${name} online on ${build}`, (d) => d.runners?.lines.some((l) => line.test(l)));
});

When("I open mac-mini's details in the Runners panel", async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'click', tipPrefix: "Show mac-mini's CPU, memory and disk" });
});

When("I open laptop's details in the Runners panel", async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'click', tipPrefix: "Show laptop's CPU, memory and disk" });
});

When("I close mac-mini's details in the Runners panel", async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'click', tipPrefix: "Hide mac-mini's details" });
});

// Asked for now, as the panel does every 10 s while its window can be seen,
// which a scripted window often can't be.
When('the runners send their figures', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'runners', stats: true });
});

Then('the Runners panel shows {string} under {string}', async function (this: ThreadbearWorld, line: string, name: string) {
  await this.until(`"${line}" under ${name}`, (d) => under(d, name)?.includes(line));
});

Then('the Runners panel shows no figures under {string}', async function (this: ThreadbearWorld, name: string) {
  await this.until(`no figures under ${name}`, (d) => {
    const lines = under(d, name);
    return lines !== undefined && !lines.some((l) => l.startsWith('CPU ') || l.startsWith('Memory ') || l.startsWith('Disk '));
  });
});

When('I drag {string} onto {string} in the Runners panel', async function (this: ThreadbearWorld, name: string, onto: string) {
  await this.app.do({ cmd: 'runners', drag: name, onto });
});

Then('the Runners panel lists {string} before {string}', async function (this: ThreadbearWorld, first: string, second: string) {
  const at = (d: Dump, name: string) => d.runners?.lines.findIndex((l) => l.startsWith(`${name}: `) || l.startsWith(`${name} *: `)) ?? -1;
  await this.until(`${first} before ${second}`, (d) => at(d, first) >= 0 && at(d, second) >= 0 && at(d, first) < at(d, second));
  // And it stays there once the runner has saved it.
  await new Promise((done) => setTimeout(done, 1500));
  const d = await this.app.dump();
  assert.ok(at(d, first) < at(d, second), `the order went back: ${d.runners?.lines.join(' | ')}`);
});

// Year-long token… for another runner's Claude login: the login's line ends
// with its button, whatever its sign-in says between.
Then('the Runners panel offers a year-long token for {string} under {string}', async function (this: ThreadbearWorld, login: string, name: string) {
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

// A while for an address the runner is asked for first (screen.open).
Then('the app opened {string}', async function (this: ThreadbearWorld, url: string) {
  let opened: string[] = [];
  for (const until = Date.now() + 5000; ; await new Promise((done) => setTimeout(done, 100))) {
    opened = JSON.parse(okValue(await this.app.do({ cmd: 'opened' }))) as string[];
    if (opened.includes(url) || Date.now() > until) break;
  }
  assert.ok(opened.includes(url), `opened: ${opened.join(' | ')}`);
});

// Use this Mac's Claude logins: the mock holds the send until let through,
// so the switch's in-progress state can be looked at.
Given('the runner holds shared logins', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'mock', method: 'holdShares', params: {} });
});

When('the runner lets the shared logins through', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'mock', method: 'releaseShares', params: {} });
});

// Experiment runnerScreens: this Mac's screen up, as its next heartbeat would
// say (the mock's runners.list carries it from then on).
Given("laptop's screen is on", async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'mock', method: 'screen', params: { runnerId: 'runner_mock', state: 'on' } });
});
