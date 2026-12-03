import { Then, When } from '@cucumber/cucumber';
import type { Dump } from '../support/driver.ts';
import { pane, section } from '../support/pane.ts';
import type { ThreadbearWorld } from '../support/world.ts';

// A project's own tasks (the projectTasks experiment). The dump's
// `project.tasks` is the open page's Tasks section as drawn: null with the
// experiment off, else its open count and each group, a folded one with no
// rows. Highlights' project brief lists them among its `questions`.
type TaskGroup = { heading: string; count: number; folded: boolean; rows: string[] };
type Tasks = { open: number; groups: TaskGroup[] };
type WithTasks = Dump & { project?: { title: string; tasks?: Tasks | null } | null };

const tasks = (d: Dump) => (d as WithTasks).project?.tasks;
const group = (d: Dump, heading: string) => tasks(d)?.groups.find((g) => g.heading === heading);

type Label = { label: string; x: number; y: number };

Then('the project\'s Tasks say {int} open', async function (this: ThreadbearWorld, open: number) {
  await this.until(`Tasks saying ${open} open`, (d) => tasks(d)?.open === open);
});

Then('the first Tasks group is {string}', async function (this: ThreadbearWorld, heading: string) {
  await this.until(`"${heading}" first in Tasks`, (d) => tasks(d)?.groups[0]?.heading === heading);
});

Then('the Tasks group {string} lists {string}', async function (this: ThreadbearWorld, heading: string, title: string) {
  await this.until(`"${title}" under "${heading}"`, (d) => group(d, heading)?.rows.includes(title));
});

Then('the Tasks group {string} is folded with {int}', async function (this: ThreadbearWorld, heading: string, count: number) {
  await this.until(`"${heading}" folded with ${count}`, (d) => {
    const g = group(d, heading);
    return Boolean(g && g.folded && g.count === count && g.rows.length === 0);
  });
});

Then('there\'s no Tasks group {string}', async function (this: ThreadbearWorld, heading: string) {
  await this.until(`no "${heading}" in Tasks`, (d) => Boolean(tasks(d) && !group(d, heading)));
});

Then('the project page has no Tasks', async function (this: ThreadbearWorld) {
  // The page has drawn (its title's in the dump) and says Tasks are off.
  await this.until('a page without Tasks', (d) => {
    const page = (d as WithTasks).project;
    return Boolean(page && page.tasks === null);
  });
});

// The circle is a control of its own, its tip saying what it does; it sits
// on the same line as its row, whose label is the task's title.
When('I tick the task {string}', async function (this: ThreadbearWorld, title: string) {
  await this.until(`"${title}" in Tasks`, (d) => tasks(d)?.groups.some((g) => g.rows.includes(title)));
  const deadline = Date.now() + 15_000;
  for (;;) {
    const labels = JSON.parse(await this.app.do({ cmd: 'labels' })) as Label[];
    const ticks = labels.filter((l) => l.label === 'Mark it done' || l.label === 'Mark it settled');
    const tick = labels
      .filter((l) => l.label === title)
      .map((row) => ticks.find((t) => Math.abs(t.y - row.y) <= 3 && t.x < row.x))
      .find(Boolean);
    if (tick) {
      await this.app.do({ cmd: 'click-at', x: tick.x, y: tick.y });
      return;
    }
    if (Date.now() > deadline) throw new Error(`Never saw the circle of the task "${title}"`);
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
});

When('I add the task {string}', async function (this: ThreadbearWorld, title: string) {
  await this.until('the Tasks section', (d) => tasks(d));
  await this.app.do({ cmd: 'click', tip: 'Add a task: type it and press Return' });
  await this.app.do({ cmd: 'type', here: true, text: title });
  await this.app.do({ cmd: 'return' });
});

Then('the project brief for {string} lists the question {string} first', async function (this: ThreadbearWorld, project: string, title: string) {
  await this.until(`"${title}" first in "${project}"'s brief`, (d) => {
    const first = section(d, project)?.questions?.[0];
    return Boolean(first && first.title === title && first.kind === 'project-task' && first.urgent);
  });
});

Then('the project brief for {string} lists the task {string}', async function (this: ThreadbearWorld, project: string, title: string) {
  await this.until(`"${title}" in "${project}"'s brief`, (d) =>
    section(d, project)?.questions?.some((q) => q.title === title && q.kind === 'project-task'));
});

Then('the project brief for {string} counts {int} open tasks', async function (this: ThreadbearWorld, project: string, open: number) {
  await this.until(`"${project}"'s brief counting ${open} open tasks`, (d) => section(d, project)?.projectTasksOpen === open);
});

Then('the project brief for {string} does not list {string}', async function (this: ThreadbearWorld, project: string, title: string) {
  await this.until(`"${title}" gone from "${project}"'s brief`, (d) => {
    const items = section(d, project)?.questions;
    return Boolean(items && !items.some((q) => q.title === title));
  });
});

When('I expand the project brief item {string}', async function (this: ThreadbearWorld, title: string) {
  await this.until(`"${title}" in project brief`, (d) =>
    (pane(d)?.sections ?? []).some((s) => s.questions?.some((q) => q.title === title)));
  await this.app.do({ cmd: 'click', title });
});

When('I resolve the expanded question with {string}', async function (this: ThreadbearWorld, answer: string) {
  await this.app.do({ cmd: 'click', tip: 'Optional resolution note; press Return to resolve' });
  await this.app.do({ cmd: 'type', here: true, text: answer });
  await this.app.do({ cmd: 'return' });
});
