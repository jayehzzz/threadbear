// The Updates panel (features/updates.feature). Its lines are what it draws:
// "# App", "# Runner", "# From Mike" and "# CLIs" for its headings, a CLI as
// "<what it has> (<its update setting>) [<its buttons>]", and what's under a
// line indented by two spaces.
import { Then, When } from '@cucumber/cucumber';
import assert from 'node:assert/strict';
import { okValue, type Dump } from '../support/driver.ts';
import type { ThreadbearWorld } from '../support/world.ts';

When('the runner starts building main at {string} for {string}', async function (this: ThreadbearWorld, commit: string, subject: string) {
  await this.app.do({ cmd: 'mock', method: 'updates', params: { state: 'building', commit, subject } });
});

// Main's build waiting for its check hosts (protocol hostWait), today from
// 9:12 am to 3:12 pm where the app runs.
When('the runner is waiting for cloud and tinker-desk to check main at {string}', async function (this: ThreadbearWorld, commit: string) {
  const today = (h: number, m: number) => { const d = new Date(); d.setHours(h, m, 0, 0); return d.toISOString(); };
  await this.app.do({ cmd: 'mock', method: 'updates', params: { state: 'idle', commit, hostWait: { since: today(9, 12), until: today(15, 12), hosts: ['cloud', 'tinker-desk'] } } });
});

When('Mike has a release of 10 Nov with 3 new changes', async function (this: ThreadbearWorld) {
  const release = {
    tag: 'release/2026-11-10',
    commit: '0123456789abcdef0123456789abcdef01234567',
    changes: 3,
    subjects: ['Runners panel in the GPUI app', 'Updates panel', 'Connectors panel'],
    notes: [{ tag: 'release/2026-11-10', lines: ['Runners in the app'] }],
  };
  await this.app.do({ cmd: 'mock', method: 'updates', params: { state: 'idle', upstream: { state: 'available', release } } });
});

// Two releases on the page (16 Nov's one card, 14 Nov's two, one a clip)
// and 15 Nov with no entry yet, so its notes show.
When('Mike has releases of 14 to 16 Nov with cards on the What\'s new page', async function (this: ThreadbearWorld) {
  const site = 'https://threadbear.mikecann.app';
  // The panel shows local dates. Keep each fixture on its named day wherever it runs.
  const localNoon = (day: number) => new Date(2026, 10, day, 12).toISOString();
  const card = (kind: string, title: string, file: string, clip = false) => ({ kind, title, text: `What ${title} does.`, picture: `${site}/media/changelog/${file}`, ...(clip ? { clip: true } : {}) });
  const release = {
    tag: 'release/2026-11-16',
    date: localNoon(16),
    commit: '0123456789abcdef0123456789abcdef01234567',
    changes: 41,
    subjects: ['Pairing: a one-use code'],
    important: [
      { commit: '1', why: 'Pairing used a reusable token' },
      { commit: '2', why: 'A swapped file could launch an app' },
      { commit: '3', why: 'Pairing used a reusable token' },
    ],
    notes: [
      { tag: 'release/2026-11-16', date: localNoon(16), lines: ['Code review picks its reviewers'] },
      { tag: 'release/2026-11-15', date: localNoon(15), lines: ["A note for a day the page hasn't got yet"] },
      { tag: 'release/2026-11-14', date: localNoon(14), lines: ['Open Anything'] },
    ],
    changelog: {
      page: `${site}/changelog`,
      releases: [
        { tag: 'release/2026-11-16', link: `${site}/changelog#2026-11-16`, highlights: [card('changed', 'Pick who reviews code', '2026-11-16/code-reviewers.webp')], added: 1, changed: 3, fixed: 6 },
        { tag: 'release/2026-11-14', link: `${site}/changelog#2026-11-14`, highlights: [card('added', 'The new app, for everyone', '2026-11-14/new-app-offer.webp'), card('added', 'Open Anything', '2026-11-14/open-anything.webp', true)], added: 3, changed: 16, fixed: 8 },
      ],
    },
  };
  await this.app.do({ cmd: 'mock', method: 'updates', params: { state: 'idle', upstream: { state: 'available', release } } });
});

When('my copy has {int} old-app change(s) to bring over', async function (this: ThreadbearWorld, count: number) {
  const changes = [
    { commit: 'abc1234def567890abc1234def567890abc1234d', short: 'abc1234', subject: 'Orange dock badge', date: '2026-11-02T09:00:00+08:00', files: ['dock/Sources/Badge.swift'] },
    { commit: '0123456789abcdef0123456789abcdef01234567', short: '0123456', subject: 'Bigger sidebar font', date: '2026-10-20T10:00:00+08:00', files: ['app/Sources/Threadbear/Views/Sidebar.swift'] },
  ].slice(0, count);
  await this.app.do({ cmd: 'mock', method: 'updates', params: { state: 'idle', swiftChanges: { state: 'ready', checkout: '/Users/me/threadbear', changes } } });
});

When('the runner finds the port recorded on main', async function (this: ThreadbearWorld) {
  // The runner leaves out swiftChanges once its last entry clears.
  await this.app.do({ cmd: 'mock', method: 'updates', params: { state: 'idle' } });
});

Then('the open Updates panel no longer lists the old-app change {string}', async function (this: ThreadbearWorld, subject: string) {
  await this.until(`the open Updates panel without ${subject}`, (d) => d.updates?.shown === true
    && d.updates.lines.includes('# App')
    && !d.updates.lines.some((line) => line === '# Not in the new app yet' || line.startsWith(`  ${subject} (`)));
});

// The app's own update, made up (`updates` with `preview`, as both apps'
// screenshots use): staged is def5678 over abc1234.
When("the app's next version, def5678, is ready", async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'updates', preview: 'staged' });
});

When("the app's next version is building", async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'updates', preview: 'building' });
});

When("the app's next version is queued behind other work on its Mac", async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'updates', preview: 'queued' });
});

// Made up as the update is: the mock runner has no thread waiting on the
// app. Each step adds one to the scenario's list (kept on its world).
When('{string} is waiting on the app, its fix {string}', async function (this: ThreadbearWorld, title: string, place: string) {
  const t = await this.until(`a thread called "${title}"`, (d) => this.thread(d, title));
  const world = this as ThreadbearWorld & { waitingOnApp?: Record<string, string> };
  world.waitingOnApp = { ...world.waitingOnApp, [t.id]: place };
  await this.app.do({ cmd: 'updates', waiting: world.waitingOnApp });
});

When("the app has no update on its way", async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'updates', preview: 'none' });
});

When("the app's next version is waiting for a Mac to build it on", async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'updates', preview: 'waiting' });
});

// Made up with "cargo: command not found" as the line its log ends on.
When("the app's last build from main failed", async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'updates', preview: 'failed' });
});

When("the app's next version is waiting for main to settle", async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'updates', preview: 'settling' });
});

When('no Mac is trusted to build the app\'s next version', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'updates', preview: 'no-builder' });
});

// The app menu is the first one, whatever it's called. SwiftUI rebuilds its
// menus a moment after what they show changes, so this looks a few times.
Then('the app menu has {string}', async function (this: ThreadbearWorld, title: string) {
  let titles: string[] = [];
  for (let i = 0; i < 20; i += 1) {
    const out = JSON.parse(okValue(await this.app.do({ cmd: 'menus' }))) as { title: string; items: { title: string }[] }[];
    titles = out[0]?.items.map((m) => m.title) ?? [];
    if (titles.includes(title)) return;
    await new Promise((done) => setTimeout(done, 250));
  }
  assert.fail(`${title} isn't in the app menu: ${JSON.stringify(titles)}`);
});

// What a restart onto the staged version by itself waits for, as the GPUI
// app's once-a-second look sees it (`updates` with `restartCheck`). Whether
// the app's in front and how long the desktop's been idle are the machine's,
// so only what holds the restart off is checked.
type RestartCheck = { staged: boolean; loaded: boolean; hasDrafts: boolean; held: boolean; otherWindowInput: boolean };

async function restartWaits(world: ThreadbearWorld, what: string, wanted: (c: RestartCheck) => boolean) {
  let seen: RestartCheck | undefined;
  for (let i = 0; i < 100; i += 1) {
    seen = JSON.parse(await world.app.do({ cmd: 'updates', restartCheck: true })) as RestartCheck;
    if (wanted(seen)) return;
    await new Promise((done) => setTimeout(done, 100));
  }
  assert.fail(`a restart should wait for ${what}, but the app saw ${JSON.stringify(seen)}`);
}

Then('a restart onto it waits for nothing', async function (this: ThreadbearWorld) {
  await restartWaits(this, 'nothing', (c) => c.staged && c.loaded && !c.hasDrafts && !c.held && !c.otherWindowInput);
});

Then('a restart onto it waits for the words typed', async function (this: ThreadbearWorld) {
  await restartWaits(this, 'the words typed', (c) => c.hasDrafts);
});

Then('a restart onto it waits for the open menu', async function (this: ThreadbearWorld) {
  await restartWaits(this, 'the open menu', (c) => c.held && !c.hasDrafts);
});

// Quitting ends every shell, so a busy or typed-in one holds it off.
Then('a restart onto it waits for the Terminal', async function (this: ThreadbearWorld) {
  await restartWaits(this, 'the Terminal', (c) => c.held && !c.hasDrafts);
});

When('I type {string} in the Terminal without pressing Return', async function (this: ThreadbearWorld, text: string) {
  await this.until('a shell running', (d) => d.terminal?.shell === 'running');
  await this.app.do({ cmd: 'terminal', keys: text });
});

// What a restart the app made itself leaves for the next launch, and that
// launch putting it back (`updates` with `restore`), as a scripted app
// never restarts.
// The thread's id by its title, kept from the Inbox: the Scheduled list
// doesn't list it.
const restored = new Map<string, string>();

When('the app comes back from restarting onto its next version on the Scheduled list with {string} open', async function (this: ThreadbearWorld, title: string) {
  const thread = await this.until(`a thread called "${title}"`, (d) => this.thread(d, title));
  restored.set(title, thread.id);
  await this.app.do({ cmd: 'updates', restore: { mode: 'scheduled', selection: thread.id, front: false } });
});

// What a restart would save now, then put back as a new launch would
// (`fresh`: no thread's place remembered, none kept loaded), with the given
// thread open on the Inbox.
When('the app comes back from restarting onto its next version with {string} open', async function (this: ThreadbearWorld, title: string) {
  const thread = await this.until(`a thread called "${title}"`, (d) => this.thread(d, title));
  const state = JSON.parse(okValue(await this.app.do({ cmd: 'updates', restartState: true })));
  await this.app.do({ cmd: 'updates', restore: { ...state, mode: 'inbox', selection: thread.id, front: false }, fresh: true });
  await this.until(`"${title}" open`, (d) => d.selection?.id === thread.id);
});

When('the app restarts onto its next version with {string} open', function () {
  throw new Error('Manual: on the installed app, open the thread, then Restart to Update from the app menu, and watch the window stay put showing it');
});

Then('the window stays on screen showing {string} throughout', function () {
  throw new Error('Manual: the window never goes or flashes, and comes back on the same thread at the same place');
});

Then('the sidebar shows the Scheduled list with {string} open', async function (this: ThreadbearWorld, title: string) {
  const id = restored.get(title);
  assert.ok(id, `"${title}" wasn't put back`);
  const where = (d: Dump) => ({ mode: (d.sidebar as { mode?: string }).mode, open: d.selection?.id });
  await this.until('the Scheduled list with the thread open', (d) => where(d).mode === 'scheduled' && where(d).open === id);
  // And still so a moment later: opening it mustn't go back to the Inbox.
  await new Promise((done) => setTimeout(done, 800));
  const later = where(await this.app.dump());
  assert.deepEqual(later, { mode: 'scheduled', open: id });
});

When('I right-click the Updates icon', async function (this: ThreadbearWorld) {
  const out = await this.app.do({ cmd: 'updates', rightClick: true });
  assert.match(out, /popover shown/);
});

// The popover's line, as both apps' `updates` say it: "popover: shown, <line>".
Then('the update popover says {string}', async function (this: ThreadbearWorld, line: string) {
  let lines: string[] = [];
  for (let i = 0; i < 20; i += 1) {
    lines = JSON.parse(okValue(await this.app.do({ cmd: 'updates' }))) as string[];
    if (lines.includes(`popover: shown, ${line}`)) return;
    await new Promise((done) => setTimeout(done, 200));
  }
  assert.fail(`the popover doesn't say "${line}": ${JSON.stringify(lines)}`);
});

When('I press {string} in the update popover', async function (this: ThreadbearWorld, tip: string) {
  await this.app.do({ cmd: 'click', tipPrefix: tip });
});

// The popover closed by what was pressed in it, and the line it would say now.
Then('the update popover has closed, saying {string}', async function (this: ThreadbearWorld, line: string) {
  let lines: string[] = [];
  for (let i = 0; i < 20; i += 1) {
    lines = JSON.parse(okValue(await this.app.do({ cmd: 'updates' }))) as string[];
    if (lines.includes(`popover: closed, ${line}`)) return;
    await new Promise((done) => setTimeout(done, 200));
  }
  assert.fail(`the popover isn't closed saying "${line}": ${JSON.stringify(lines)}`);
});

When('the web runtime needs a security update', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'mock', method: 'updates', params: { state: 'idle', webRuntimeProblem: "Web runtime: CEF is over two weeks behind stable. Chromium's sandbox is off." } });
});

When('the web runtime is behind but waiting on cef-rs', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'mock', method: 'updates', params: { state: 'idle', webRuntimeNote: "Web runtime: CEF is over two weeks behind stable. Waiting on cef-rs to support it. Chromium's sandbox is off." } });
});

Then('the Updates panel has no old app changes left', async function (this: ThreadbearWorld) {
  await this.until('no old app changes', (d) => d.updates?.shown && !d.updates.lines.includes('# Not in the new app yet'));
});

When('my running copy has two highlights from 14 Dec', async function (this: ThreadbearWorld) {
  const site = 'https://threadbear.mikecann.app';
  const card = (title: string, name: string) => ({ kind: 'changed', title, text: 'A public change.', picture: `${site}/media/changelog/2026-12-14/${name}.webp` });
  const tour = { offer: true, tag: 'release/2026-12-14', link: `${site}/changelog#2026-12-14`, highlights: [
    card('Persistent mode for Codex', 'persistent'), card('Your pool can switch models', 'pool'),
  ] };
  await this.app.do({ cmd: 'mock', method: 'updates', params: { state: 'idle', tour } });
});

Then('the release tour says {string}', async function (this: ThreadbearWorld, line: string) {
  await this.until(line, (d) => d.updates?.lines.includes(line));
});

When('I press {string} on the release tour', async function (this: ThreadbearWorld, tip: string) {
  await this.app.do({ cmd: 'click', tipPrefix: tip });
});

Then('the release invitation has gone', async function (this: ThreadbearWorld) {
  await this.until('the release available only for replay', (d) => d.updates?.lines.includes('What’s new · 14 Dec')
    && !d.updates.lines.some(line => line.includes('highlights from') || line.includes(' of 2 · ')));
});
