import { Given, Then, When } from '@cucumber/cucumber';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { okValue } from '../support/driver.ts';
import type { ThreadbearWorld } from '../support/world.ts';

type Label = { label: string; x: number; y: number };

// Only visible rows have labels. Wheel over a row, since the filters and
// the thread panels on either side scroll independently. A calendar can
// have several empty weeks before the first task. Keep wheeling at the
// same spot in the grid after the Next month arrow scrolls out of view.
async function scrollTaskList(world: ThreadbearWorld, target?: string) {
  let calendarPoint: Label | undefined;
  await world.until(target ?? 'the top of Tasks', async () => {
    const labels = JSON.parse(await world.app.do({ cmd: 'labels' })) as Label[];
    if (target && labels.some(item => item.label === target)) return true;
    calendarPoint ??= labels.find(item => item.label === 'Next month');
    const row = labels.find(item => item.label.startsWith('Open task ')) ?? calendarPoint;
    if (!row) return false;
    await world.app.do({ cmd: 'point', x: row.x, y: row.y, scrollY: target ? -4 : 100 });
    return !target;
  });
}

When('I scroll down in Tasks to {string}', async function (this: ThreadbearWorld, target: string) {
  await scrollTaskList(this, target);
});

When('I scroll back to the top of Tasks', async function (this: ThreadbearWorld) {
  await scrollTaskList(this);
});

When('I click Save task in the New task dialog', async function (this: ThreadbearWorld) {
  // The dialog slides in independently of the panels. Click just once,
  // after two successive frames agree where the button is.
  const tip = 'Save without starting a thread';
  let previous: string | undefined;
  await this.until('Save task to stop moving', async () => {
    const labels = JSON.parse(await this.app.do({ cmd: 'labels' })) as Label[];
    const save = labels.find(item => item.label === tip);
    const point = save && `${save.x},${save.y}`;
    const settled = point !== undefined && point === previous;
    previous = point;
    return settled;
  });
  await this.app.do({ cmd: 'click', tip });
});

Then(/^New task has even gaps around Save and (no|all six) shortcut badges$/, async function (this: ThreadbearWorld, count: string) {
  const expected = count === 'no' ? '' : '⌘⇧B ⌘⇧P ⌘⇧O ⌘⇧L ⌘⇧D ⌘⇧K';
  const { above, below, keys } = JSON.parse(await this.app.do({ cmd: 'task-capture-layout' })) as {
    above: number; below: number; keys: string[];
  };
  if (!(above > 0 && below > 0 && Math.abs(above - below) <= 1)) {
    throw new Error(`Save has ${above} points above it and ${below} below it`);
  }
  if (keys.join(' ') !== expected) throw new Error(`Expected keys "${expected}", saw "${keys.join(' ')}"`);
});

// The task list can extend below the fold. Count the whole list for
// membership assertions, but still wait for a visible control before clicks.
async function waitForTaskControls(world: ThreadbearWorld, count: number, name: string, all: boolean) {
  await world.until(`${count} task controls named "${name}"`, async () => {
    const labels = JSON.parse(await world.app.do({ cmd: 'labels', all })) as Label[];
    return labels.filter((item) => item.label === name).length === count;
  });
}

Then('the thread has {int} task control(s) named {string}', async function (this: ThreadbearWorld, count: number, name: string) {
  await waitForTaskControls(this, count, name, false);
});

Then('the whole list has {int} task control(s) named {string}', async function (this: ThreadbearWorld, count: number, name: string) {
  await waitForTaskControls(this, count, name, true);
});

Then('the New task dialog has closed', async function (this: ThreadbearWorld) {
  // render_chips keeps this label even while the Save button says Saving….
  await waitForTaskControls(this, 0, 'Choose projects for this task', true);
});

Then('the activity bar has no Tasks button', async function (this: ThreadbearWorld) {
  await this.until('the activity bar without Tasks', (d) => {
    const activity = d.rails?.activity ?? [];
    return activity.length > 0 && !activity.some((button) => button.title === 'Tasks');
  });
});

Then('the task {string} is {word} with {int} linked thread(s)', async function (this: ThreadbearWorld, title: string, state: string, count: number) {
  await this.until(`"${title}" saved as ${state} with ${count} threads`, async () => {
    const response = await this.app.do({ cmd: 'mock', method: 'taskByTitle', params: { title } });
    const { task } = JSON.parse(okValue(response)) as { task?: { state: string; threadIds: string[] } };
    return task?.state === state && task.threadIds.length === count;
  });
});

Then('the task {string} appears before {string} in Tasks', async function (this: ThreadbearWorld, first: string, second: string) {
  await this.until(`"${first}" above "${second}" in Tasks`, async () => {
    const labels = JSON.parse(await this.app.do({ cmd: 'labels', all: true })) as Label[];
    const index = (title: string) => labels.findIndex(item => item.label === `Open task ${title}`);
    return index(first) >= 0 && index(first) < index(second);
  });
});

Then('the task {string} was saved as {word} priority in project {string}', async function (this: ThreadbearWorld, title: string, priority: string, projectId: string) {
  await this.until(`"${title}" saved as ${priority} in ${projectId}`, async () => {
    const response = await this.app.do({ cmd: 'mock', method: 'taskByTitle', params: { title } });
    const { task } = JSON.parse(okValue(response)) as { task?: { priority?: string; projectIds?: string[]; projectId?: string } };
    const projects = task?.projectIds ?? (task?.projectId ? [task.projectId] : []);
    return task?.priority === priority && projects.includes(projectId);
  });
});

Then('the task {string} was saved to be titled in the background, with {string} as its details', async function (this: ThreadbearWorld, title: string, details: string) {
  await this.until(`"${title}" saved with its words as details`, async () => {
    const response = await this.app.do({ cmd: 'mock', method: 'taskByTitle', params: { title } });
    const { task } = JSON.parse(okValue(response)) as { task?: { details?: string; autoTitle?: boolean } };
    return task?.details === details && task.autoTitle === true;
  });
});

When('the small model fills in {string} as {word} priority, due {string}', async function (this: ThreadbearWorld, title: string, priority: string, due: string) {
  okValue(await this.app.do({ cmd: 'mock', method: 'taskAutoFilled', params: { title, fields: { priority, due } } }));
});

/** The Mac's local date `days` from today, as the wire writes a due day. */
function localDay(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

const DAYS_FROM_NOW: Record<string, number> = { yesterday: -1, today: 0, tomorrow: 1 };
function dayNamed(word: string): string {
  const days = DAYS_FROM_NOW[word];
  assert.ok(days !== undefined, `no day called "${word}"`);
  return localDay(days);
}

// A day in the calendar a Due chip opens (task_views/days.rs). Each day is
// named by its date, and one the month doesn't show is an arrow away.
When('I pick {string} in the calendar', async function (this: ThreadbearWorld, word: string) {
  const day = dayNamed(word);
  await this.until(`${day} in the calendar`, async () => {
    const labels = JSON.parse(await this.app.do({ cmd: 'labels' })) as Label[];
    if (labels.some((item) => item.label === day)) return true;
    const shown = labels.map((item) => item.label).filter((l) => /^\d{4}-\d\d-\d\d$/.test(l)).sort();
    const first = shown[0];
    if (first) await this.app.do({ cmd: 'click', tip: day < first ? '‹' : '›' });
    return false;
  });
  await this.app.do({ cmd: 'click', tip: day });
});

When('I press the control {string} and let go {int} ms later', async function (this: ThreadbearWorld, name: string, holdMs: number) {
  const labels = JSON.parse(await this.app.do({ cmd: 'labels' })) as Label[];
  const at = labels.find((item) => item.label === name);
  assert.ok(at, `no "${name}" on screen`);
  await this.app.do({ cmd: 'point', x: at.x, y: at.y, holdMs });
});

When('I press the control {string} and let go above it', async function (this: ThreadbearWorld, name: string) {
  const labels = JSON.parse(await this.app.do({ cmd: 'labels' })) as Label[];
  const at = labels.find((item) => item.label === name);
  assert.ok(at, `no "${name}" on screen`);
  await this.app.do({ cmd: 'point', x: at.x, y: at.y, toX: at.x, toY: at.y - 100 });
});

// A condition by its chip's ×, with <today> and the like as the chip says
// that day: "25 Dec", and the year when it isn't this one.
Then('the view has the condition {string}', async function (this: ThreadbearWorld, condition: string) {
  const said = condition.replace(/<(\w+)>/g, (_, word: string) => {
    const [year, month, day] = dayNamed(word).split('-').map(Number) as [number, number, number];
    const name = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][month - 1];
    return `${day} ${name}${year === new Date().getFullYear() ? '' : ` ${year}`}`;
  });
  await this.until(`the condition "${said}"`, async () => {
    const labels = JSON.parse(await this.app.do({ cmd: 'labels' })) as Label[];
    return labels.some((item) => item.label === `Remove ${said}`);
  });
});

Given('the task {string} is due on another day in the current calendar grid', async function (this: ThreadbearWorld, title: string) {
  // Yesterday can be outside the calendar grid when the first falls on Monday.
  const today = new Date();
  const due = localDay(today.getDate() === 1 && today.getDay() === 1 ? 1 : -1);
  okValue(await this.app.do({ cmd: 'mock', method: 'taskAutoFilled', params: { title, fields: { due } } }));
});

Then('the task {string} was saved due tomorrow', async function (this: ThreadbearWorld, title: string) {
  const want = localDay(1);
  await this.until(`"${title}" saved due ${want}`, async () => {
    const response = await this.app.do({ cmd: 'mock', method: 'taskByTitle', params: { title } });
    const { task } = JSON.parse(okValue(response)) as { task?: { due?: string | null } };
    return task?.due === want;
  });
});

Then('the task {string} was saved with no due date', async function (this: ThreadbearWorld, title: string) {
  await this.until(`"${title}" saved with no due date`, async () => {
    const response = await this.app.do({ cmd: 'mock', method: 'taskByTitle', params: { title } });
    const { task } = JSON.parse(okValue(response)) as { task?: { due?: string | null } };
    return task !== undefined && (task.due === undefined || task.due === null);
  });
});

Then('the task {string} was saved with {string} left on automatic', async function (this: ThreadbearWorld, title: string, fields: string) {
  await this.until(`"${title}" saved with ${fields} on automatic`, async () => {
    const response = await this.app.do({ cmd: 'mock', method: 'taskByTitle', params: { title } });
    const { task } = JSON.parse(okValue(response)) as { task?: { autoFields?: string[] } };
    return (task?.autoFields ?? []).join(' ') === fields;
  });
});

Then('the project {string} appears before {string} in the Tasks sidebar', async function (this: ThreadbearWorld, first: string, second: string) {
  await this.until('project order in Tasks', async () => {
    const labels = JSON.parse(await this.app.do({ cmd: 'labels' })) as Label[];
    const index = (name: string) => labels.findIndex(item => item.label === `Show ${name} in Tasks`);
    return index(first) >= 0 && index(first) < index(second);
  });
});

// The Tasks button's badges (task_badge.rs): each colour a view holds, with
// its count of open tasks; one drawn only when it's over 0.
type TasksBadge = { color: string; count: number; view: string };
function tasksBadge(d: { rails?: { activity: unknown[] } }, color: string): TasksBadge | undefined {
  const tasks = d.rails?.activity.find((b) => (b as { title?: string }).title === 'Tasks') as { badges?: TasksBadge[] } | undefined;
  return tasks?.badges?.find((b) => b.color === color);
}

Then("the activity bar's {string} button's {word} badge counts {int}", async function (this: ThreadbearWorld, title: string, color: string, count: number) {
  assert.equal(title, 'Tasks', 'only Tasks has coloured badges');
  await this.until(`Tasks' ${color} badge counting ${count}`, (d) => tasksBadge(d, color)?.count === count);
});

Then("the activity bar's {string} button has no {word} badge", async function (this: ThreadbearWorld, title: string, color: string) {
  assert.equal(title, 'Tasks', 'only Tasks has coloured badges');
  await this.until(`no ${color} badge on Tasks`, (d) => (tasksBadge(d, color)?.count ?? 0) === 0);
});

// A saved view's own right-click menu in the Tasks left bar (task_views.rs).
When('I right-click the view {string} in Tasks and choose {string}', async function (this: ThreadbearWorld, name: string, line: string) {
  const tip = `Show ${name} in Tasks`;
  await this.until(`the view "${name}" in Tasks`, async () => {
    const labels = JSON.parse(await this.app.do({ cmd: 'labels' })) as Label[];
    return labels.some((item) => item.label === tip);
  });
  await this.app.do({ cmd: 'realMenu', tipPrefix: tip, right: true, keep: true }, 20);
  await this.app.do({ cmd: 'menu-popover', click: line });
});

// Change icon's search (task_views/icon_picker.rs), which has the keyboard
// once it opens.
When('I type {string} in the icon search', async function (this: ThreadbearWorld, text: string) {
  await this.app.do({ cmd: 'type', here: true, text });
});

When('I press Return in the icon search', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'return' });
});

async function waitForSavedIcon(world: ThreadbearWorld, name: string, icon: string | undefined) {
  const home = (await world.app.do({ cmd: 'data-dir' })).replace(/^.*?ok /, '').trim();
  await world.until(`"${name}" saved with ${icon ?? 'no icon'}`, async () => {
    const saved = JSON.parse(fs.readFileSync(path.join(home, 'desktop-settings.json'), 'utf8')) as { taskViews?: { name: string; icon?: string }[] };
    const view = saved.taskViews?.find((v) => v.name === name);
    return view !== undefined && view.icon === icon;
  });
}

Then('the view {string} was saved with the icon {string}', async function (this: ThreadbearWorld, name: string, icon: string) {
  await waitForSavedIcon(this, name, icon);
});

Then('the view {string} was saved with no icon', async function (this: ThreadbearWorld, name: string) {
  await waitForSavedIcon(this, name, undefined);
});

// An agent's subtask nobody has touched for two weeks sinks into its
// parent's quiet line on the Tasks page.
Given('nobody has touched the task {string} for {int} days', async function (this: ThreadbearWorld, title: string, daysAgo: number) {
  await this.app.do({ cmd: 'mock', method: 'taskTouched', params: { title, daysAgo } });
});

Given('the runner takes a second to save the tick', async function (this: ThreadbearWorld) {
  okValue(await this.app.do({ cmd: 'mock', method: 'slow', params: { closingMs: 1000 } }));
});

async function finishTurn(world: ThreadbearWorld, threadId: string | undefined, next: string[]) {
  await world.app.do({
    cmd: 'mock',
    method: 'stream',
    params: { threadId, text: 'The imports are tidy.', hz: 120, completed: { needs: 'nothing', next } },
  });
  await world.until('the done turn finished', (now) => now.selection?.status === 'idle' && now.transcript.rows.some((r) => r.kind === 'asks' && r.turn === 'turn_stream'), 20_000);
}

When('the agent there finishes with the follow-ups {string} and {string}', async function (this: ThreadbearWorld, first: string, second: string) {
  const d = await this.app.dump();
  await finishTurn(this, d.selection?.id, [first, second]);
});

// One of the user's tasks, which an agent doesn't close: it waits on the
// thread's done card for their tick (docs/protocol/task-workspace.md,
// "Closing on the done card").
When('the agent there finishes my task {string}', async function (this: ThreadbearWorld, title: string) {
  const d = await this.app.dump();
  okValue(await this.app.do({ cmd: 'mock', method: 'taskClosing', params: { title, threadId: d.selection?.id } }));
  await finishTurn(this, d.selection?.id, []);
});

// The thread a task's Start made, whose id only the runner knows, once its
// first turn is over.
async function threadOnTask(world: ThreadbearWorld, title: string): Promise<string> {
  let id: string | undefined;
  await world.until(`an idle thread on "${title}"`, async () => {
    const { task } = JSON.parse(okValue(await world.app.do({ cmd: 'mock', method: 'taskByTitle', params: { title } }))) as { task?: { threadIds: string[] } };
    id = task?.threadIds[0];
    if (!id) return false;
    const { events } = JSON.parse(okValue(await world.app.do({ cmd: 'mock', method: 'threadEvents', params: { threadId: id } }))) as { events: { type: string }[] };
    return events.at(-1)?.type === 'turn.completed';
  }, 30_000);
  assert.ok(id);
  return id;
}

When('the agent on the task {string} asks {string} offering {string}', async function (this: ThreadbearWorld, title: string, action: string, options: string) {
  const threadId = await threadOnTask(this, title);
  const asks = [{ action, options: options.split(' | '), suggested: 0 }];
  okValue(await this.app.do({ cmd: 'mock', method: 'stream', params: { threadId, text: 'One thing to settle first.', hz: 120, completed: { needs: 'you', asks } } }));
});

Then('the agent on the task {string} was told {string}', async function (this: ThreadbearWorld, title: string, answer: string) {
  const threadId = await threadOnTask(this, title);
  // The question's own turn can still be the last completed turn while
  // the reply is in flight. Wait for the answer itself before continuing.
  await this.until(`the agent on "${title}" to receive "${answer}"`, async () => {
    const response = await this.app.do({ cmd: 'mock', method: 'threadEvents', params: { threadId } });
    const { events } = JSON.parse(okValue(response)) as { events: { type: string; answers?: { answer: string }[] }[] };
    return events.findLast((event) => event.type === 'user.message')?.answers?.[0]?.answer === answer;
  });
});

When('the agent on the task {string} finishes it', async function (this: ThreadbearWorld, title: string) {
  const threadId = await threadOnTask(this, title);
  okValue(await this.app.do({ cmd: 'mock', method: 'taskClosing', params: { title, threadId } }));
  okValue(await this.app.do({ cmd: 'mock', method: 'stream', params: { threadId, text: 'The new mailbox works.', hz: 120, completed: { needs: 'nothing' } } }));
});

// Another device saving the whole saved views list, as the user's synced
// preferences carry it (mock-runner/server.mjs, mock.userPrefs). Each one
// shows bugs or urgent tasks in an "or" group, and keeps a layout and a key
// this version doesn't know, as a newer app might write them.
When('another device saves the views {string}', async function (this: ThreadbearWorld, names: string) {
  const taskViews = names.split(',').map((name, i) => ({
    id: `v_synced${String(i).padStart(4, '0')}`,
    name: name.trim(),
    filter: { all: [{ any: [{ field: 'kind', op: 'is', values: ['bug'] }, { field: 'priority', op: 'is', values: ['urgent'] }] }] },
    layout: 'board',
    madeOn: 'phone',
  }));
  okValue(await this.app.do({ cmd: 'mock', method: 'userPrefs', params: { patch: { taskViews } } }));
});

// A task row's own right-click menu (task_row_menu.rs), through real events.
async function rightClickTask(world: ThreadbearWorld, title: string, keep: boolean): Promise<string[]> {
  await world.until(`"${title}" in Tasks`, async () => {
    const labels = JSON.parse(await world.app.do({ cmd: 'labels' })) as Label[];
    return labels.some((item) => item.label === `Open task ${title}`);
  });
  const answer = await world.app.do({ cmd: 'realMenu', tipPrefix: `Open task ${title}`, right: true, keep }, 20);
  return JSON.parse(answer.slice(answer.indexOf('['))) as string[];
}

When('I right-click the task {string} in Tasks', async function (this: ThreadbearWorld, title: string) {
  this.menuTitles = await rightClickTask(this, title, false);
});

When('I right-click the task {string} in Tasks and choose {string}', async function (this: ThreadbearWorld, title: string, line: string) {
  await rightClickTask(this, title, true);
  await this.app.do({ cmd: 'menu-popover', click: line });
});

Then('a dialog offers {string}', async function (this: ThreadbearWorld, list: string) {
  const wanted = list.split(' | ');
  let seen: string[] = [];
  const deadline = Date.now() + 5_000;
  for (;;) {
    seen = JSON.parse(okValue(await this.app.do({ cmd: 'dialogs' }))) as string[];
    if (seen.some((d) => wanted.every((w) => d.includes(w)))) return;
    if (Date.now() > deadline) throw new Error(`no dialog with ${list}: ${JSON.stringify(seen)}`);
    await new Promise((r) => setTimeout(r, 100));
  }
});

// The dialog slides in, and a press while it moves can miss the button (17 Dec:
// CI's Delete did nothing). So once a press has had a second to close it,
// press again, until no dialog offers the button.
When('I press {string} in the dialog', async function (this: ThreadbearWorld, title: string) {
  const offered = async () => (JSON.parse(okValue(await this.app.do({ cmd: 'dialogs' }))) as string[]).some((d) => d.split(', ').includes(title));
  for (let press = 0; press < 5; press++) {
    okValue(await this.app.do({ cmd: 'click', title }));
    for (const waitUntil = Date.now() + 1_000; Date.now() < waitUntil;) {
      await new Promise((r) => setTimeout(r, 100));
      if (!(await offered())) return;
    }
  }
  throw new Error(`pressing ${title} left the dialog up`);
});

Then('the runner has no task {string}', async function (this: ThreadbearWorld, title: string) {
  await this.until(`no task "${title}" on the runner`, async () => {
    const { task } = JSON.parse(okValue(await this.app.do({ cmd: 'mock', method: 'taskByTitle', params: { title } }))) as { task?: unknown };
    return task === undefined;
  });
});


// The view the app last sent tasks.parseView to change (`current`).
Then('the runner was asked to change the view {string}', async function (this: ThreadbearWorld, name: string) {
  const { request } = JSON.parse(okValue(await this.app.do({ cmd: 'mock', method: 'lastParseView', params: {} }))) as {
    request?: { current?: { name?: string } | null } | null;
  };
  if (request?.current?.name !== name) throw new Error(`the last parseView sent ${JSON.stringify(request)}`);
});

// Escape on the menu that's open: it closes with nothing picked.
When('I close the menu', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'escape' });
});
