import assert from 'node:assert/strict';
import { Given, Then, When } from '@cucumber/cucumber';
import { okValue } from '../support/driver.ts';
import type { Dump } from '../support/driver.ts';
import type { ThreadbearWorld } from '../support/world.ts';

const section = (d: Dump, name: string) => d.sidebar.sections.find((s) => s.name === name);

Then('the {string} section isn\'t folded', async function (this: ThreadbearWorld, name: string) {
  await this.until(`${name} open`, (d) => section(d, name)?.collapsed === false);
});

Then('the {string} heading says {string}', async function (this: ThreadbearWorld, name: string, count: string) {
  await this.until(`${name} heading saying ${count}`, (d) => String(section(d, name)?.count ?? '') === count);
});

Then('the {string} heading says nothing', async function (this: ThreadbearWorld, name: string) {
  await this.until(`${name} heading with no count`, (d) => section(d, name) && (section(d, name)?.count ?? null) === null);
});

Then('the Inbox heading matches the Threads badge', async function (this: ThreadbearWorld) {
  await this.until('the Inbox total beside its title and on Threads', (d) => {
    const inbox = section(d, 'Inbox');
    const badge = d.rails?.activity.find((button) => button.title === 'Threads')?.badge;
    return inbox && inbox.count === inbox.threads.length && inbox.count === badge;
  });
});

// As a person would: the heading's button, whose tooltip says what it'll do.
When('I click the {string} heading', async function (this: ThreadbearWorld, name: string) {
  const d = await this.app.dump();
  await this.app.do({ cmd: 'click', tip: `${section(d, name)?.collapsed ? 'Show' : 'Hide'} ${name}` });
});

// A real right-click on the heading, found by its tooltip.
When('I right-click the {string} heading', async function (this: ThreadbearWorld, name: string) {
  const d = await this.app.dump();
  const label = `${section(d, name)?.collapsed ? 'Show' : 'Hide'} ${name}`;
  const [x, y] = okValue(await this.app.do({ cmd: 'label-point', label, prefix: true })).split(/\s+/).map(Number);
  await this.app.do({ cmd: 'click-at', x, y, right: true });
});

When('I right-click the sidebar\'s background', async function (this: ThreadbearWorld) {
  const [x, y] = okValue(await this.app.do({ cmd: 'sidebar-background-point' })).split(/\s+/).map(Number);
  await this.app.do({ cmd: 'click-at', x, y, right: true });
});

Then(/^the sidebar has (no|an?) "([^"]+)" section$/, async function (this: ThreadbearWorld, has: string, name: string) {
  await this.until(`${has} ${name} section`, (d) => !section(d, name) === (has === 'no'));
});

Then('the Threads badge still counts the Inbox', async function (this: ThreadbearWorld) {
  await this.until('a count on Threads', (d) => Number(d.rails?.activity.find((b) => b.title === 'Threads')?.badge) > 0);
});

// The rows over the Inbox's threads, top to bottom: "One | Two".
Then('the Inbox lists the tasks {string}', async function (this: ThreadbearWorld, titles: string) {
  await this.until(`the Inbox's tasks ${titles}`, (d) => section(d, 'Inbox')?.tasks?.map((t) => t.title).join(' | ') === titles);
});

Then('the Inbox lists no tasks', async function (this: ThreadbearWorld) {
  await this.until('no tasks in the Inbox', (d) => section(d, 'Inbox')?.tasks?.length === 0);
});

Then('the Inbox heading and the Threads badge count its threads and tasks', async function (this: ThreadbearWorld) {
  await this.until('threads and tasks counted together', (d) => {
    const inbox = section(d, 'Inbox');
    const badge = d.rails?.activity.find((button) => button.title === 'Threads')?.badge;
    const total = (inbox?.threads.length ?? 0) + (inbox?.tasks?.length ?? 0);
    return !!inbox?.tasks?.length && inbox.count === total && badge === total;
  });
});

When('I show Archived from the Go menu', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'mode', mode: 'archive' });
});

Given('there are {int} more archived threads', async function (this: ThreadbearWorld, count: number) {
  await this.app.do({ cmd: 'mock', method: 'fillArchived', params: { count } });
  await this.until(`${count} more archived threads`, (d) => (section(d, 'Archived')?.threads.length ?? 0) >= count);
});

Then('the Archived section draws {int} of its {int} threads', async function (this: ThreadbearWorld, shown: number, total: number) {
  await this.until(`${shown} of ${total} archived rows`, (d) => section(d, 'Archived')?.shown === shown && section(d, 'Archived')?.threads.length === total);
});

When('I ask for more of the Archived section', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'archive-more' });
});

Given('the Inbox is sorted by what needs me first', async function (this: ThreadbearWorld) {
  await this.until('the default sort', (d) => d.sidebar.sort === 'needsYou');
});

When('I sort the Inbox oldest first', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'sort', order: 'oldest' });
});

Then('the Inbox is sorted oldest first', async function (this: ThreadbearWorld) {
  await this.until('the oldest-first sort', (d) => d.sidebar.sort === 'oldest');
});

When('I sort the Inbox by priority', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'sort', order: 'priority' });
});

Then('the Inbox is sorted by priority', async function (this: ThreadbearWorld) {
  await this.until('the priority sort', (d) => d.sidebar.sort === 'priority');
});

// The sort button's menu through a real click on it ("Sort: Needs you
// first" is its tip), its lines as they read, "[x] " before a ticked one.
When('I open the Inbox\'s sort menu', async function (this: ThreadbearWorld) {
  const said = await this.app.do({ cmd: 'realMenu', tipPrefix: 'Sort: ', ticks: true });
  const at = said.indexOf('[');
  assert.ok(at >= 0, `no menu in: ${said}`);
  this.menuTitles = (JSON.parse(said.slice(at)) as string[]).filter((line) => line !== '---');
});

Then('the sort menu ticks {string} and nothing else', function (this: ThreadbearWorld, title: string) {
  const sortMenu = this.menuTitles ?? [];
  assert.deepEqual(sortMenu.filter((line) => line.startsWith('[x] ')), [`[x] ${title}`], `the menu read: ${sortMenu.join(' | ')}`);
  assert.deepEqual(sortMenu.slice(0, 1), ['Sort by'], `the menu read: ${sortMenu.join(' | ')}`);
  assert.equal(sortMenu.length, 4, `the menu read: ${sortMenu.join(' | ')}`);
});

When('I group the Inbox by folder', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'inbox-group', group: 'folder' });
});

Then('the Inbox has a {string} group', async function (this: ThreadbearWorld, title: string) {
  await this.until(`a ${title} group`, (d) => d.sidebar.group === 'folder' && (d.sidebar.groups ?? []).some((g) => g.title === title));
});

Then('every Inbox group is folded', async function (this: ThreadbearWorld) {
  await this.until('every group folded', (d) => (d.sidebar.groups ?? []).length > 0 && (d.sidebar.groups ?? []).every((g) => g.folded));
});

Then('every Inbox group is open', async function (this: ThreadbearWorld) {
  await this.until('every group open', (d) => (d.sidebar.groups ?? []).length > 0 && (d.sidebar.groups ?? []).every((g) => !g.folded));
});

Then('only the {string} group is open', async function (this: ThreadbearWorld, title: string) {
  await this.until(`only ${title} open`, (d) => (d.sidebar.groups ?? []).every((g) => g.folded === (g.title !== title)));
});

When('I click the {string} group', async function (this: ThreadbearWorld, title: string) {
  await this.app.do({ cmd: 'inbox-group', toggle: title });
});

When('I shift-click the {string} group', async function (this: ThreadbearWorld, title: string) {
  await this.app.do({ cmd: 'inbox-group', toggle: title, all: true });
});

When('I open the Inbox\'s group menu', async function (this: ThreadbearWorld) {
  const said = await this.app.do({ cmd: 'realMenu', tipPrefix: 'Group', ticks: true });
  const at = said.indexOf('[');
  assert.ok(at >= 0, `no menu in: ${said}`);
  this.menuTitles = (JSON.parse(said.slice(at)) as string[]).filter((line) => line !== '---');
});

Then('the group menu ticks {string} and nothing else', function (this: ThreadbearWorld, title: string) {
  const menu = this.menuTitles ?? [];
  assert.deepEqual(menu.slice(0, 1), ['Group by'], `the menu read: ${menu.join(' | ')}`);
  assert.deepEqual(menu.filter((line) => line.startsWith('[x] ')), [`[x] ${title}`], `the menu read: ${menu.join(' | ')}`);
});

Then('the {string} section comes before the {string} section', async function (this: ThreadbearWorld, first: string, second: string) {
  await this.until(`${first} before ${second}`, (d) => {
    const names = d.sidebar.sections.map((s) => s.name);
    const a = names.indexOf(first);
    const b = names.indexOf(second);
    return a >= 0 && b >= 0 && a < b;
  });
});

When('I start dragging the {string} heading to {string}', async function (this: ThreadbearWorld, from: string, to: string) {
  await this.app.do({ cmd: 'section-drag', from, to, drop: false });
});

When('I drop the dragged section heading', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'section-drag', finish: true });
});

When('I cancel the section heading drag', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'section-drag', cancel: true });
});

When('I scroll the sidebar to the bottom', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'sidebar-scroll', to: 'bottom' });
});

Then('the sidebar pins the {string} sticky header', async function (this: ThreadbearWorld, title: string) {
  await this.until(`sticky header ${title}`, (d) => d.sidebar.stickySection === title);
});

Then('the sidebar has no sticky header', async function (this: ThreadbearWorld) {
  await this.until('no sticky header', (d) => !d.sidebar.stickySection);
});

Then('the sidebar is scrolled back to the top', async function (this: ThreadbearWorld) {
  await this.until('sidebar at top', (d) => (d.sidebar.scrollTop ?? 0) <= 1);
});

When('I click the sticky header to fold {string}', async function (this: ThreadbearWorld, title: string) {
  await this.app.do({ cmd: 'click', tip: `Fold ${title} and return to top` });
});

When('I click the sticky header scroll-to-top button', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'click', tip: 'Scroll to top' });
});
