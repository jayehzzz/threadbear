import { Then, When } from '@cucumber/cucumber';
import { okValue } from '../support/driver.ts';
import type { ThreadbearWorld } from '../support/world.ts';

When('I scroll to the task in the latest reply', async function (this: ThreadbearWorld) {
  const reply = await this.until('the reply naming the task', (d) => d.transcript.rows.findLast((r) => r.kind === 'assistant' && r.text.includes('#6')));
  await this.app.do({ cmd: 'scroll', row: reply.id, offset: 0 });
  await this.until('the task pill in view', async () => {
    const labels = JSON.parse(await this.app.do({ cmd: 'labels' })) as Label[];
    return labels.some((item) => item.label.startsWith('Open #6 '));
  });
});

// The first reply's task pill and the latest reply's, together on a short
// window: from the first reply down, rather than the transcript's foot.
When('I scroll to the first reply', async function (this: ThreadbearWorld) {
  const first = await this.until('the first reply', (d) => d.transcript.rows.find((r) => r.kind === 'assistant'));
  await this.app.do({ cmd: 'scroll', row: first.id, offset: 0 });
});

When('I drag the task pill {string} into the composer', async function (this: ThreadbearWorld, label: string) {
  await this.app.do({ cmd: 'file-drag', label, onto: 'box' });
});

type Label = { label: string };

When('I comment {string} then {string} on a new line in the task drawer, posting with Return', async function (this: ThreadbearWorld, first: string, second: string) {
  await this.until('the comment box at the bottom of the task', async () => {
    await this.app.do({ cmd: 'project', scrollTaskToEnd: true });
    // Activity can arrive while the drawer slides in and push the box
    // below the fold again. Only retry a click the driver refused.
    try {
      await this.app.do({ cmd: 'click', tip: 'Write a task comment' });
      return true;
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('click: no control with the tip "Write a task comment"')) return false;
      throw error;
    }
  });
  await this.app.do({ cmd: 'type', here: true, text: first });
  await this.app.do({ cmd: 'return', shift: true });
  await this.app.do({ cmd: 'type', here: true, text: second });
  await this.app.do({ cmd: 'return' });
});

Then('the comparison task has one comment from me saying {string} then {string} on a new line', async function (this: ThreadbearWorld, first: string, second: string) {
  const text = `${first}\n${second}`;
  await this.until('one saved comment', async () => {
    const response = await this.app.do({ cmd: 'mock', method: 'taskActivity', params: { taskId: 't_demo0006' } });
    const { items } = JSON.parse(okValue(response)) as { items: { kind: string; by: string; body: string }[] };
    return items.filter((i) => i.kind === 'comment' && i.by === 'you' && i.body === text).length === 1;
  });
});

// Counted whether or not each is scrolled into view: the timeline runs past
// the fold on a short screen (GitHub's Mac runner), and commenting scrolls
// the drawer to its end.
Then('the task drawer has {int} timeline entries linking to their thread', async function (this: ThreadbearWorld, count: number) {
  await this.until(`${count} timeline entries with "View the source thread"`, async () => {
    const labels = JSON.parse(await this.app.do({ cmd: 'labels', all: true })) as Label[];
    return labels.filter((item) => item.label === 'View the source thread').length === count;
  });
});
