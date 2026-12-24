// Tasks in the Inbox (web/src/inbox-tasks.ts), against the cases the desktop
// app and the iPhone run too.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { countShown, describeDue, findTasksRunner, listInboxTasks, type Finished } from './inbox-tasks.ts';
import { shownOf, type ProjectTask } from './project-tasks.ts';
import { readTaskViews } from './task-views.ts';

type Case = { name: string; views: unknown[]; tasks: ProjectTask[]; inbox?: string[]; finished?: Finished; expect: string[] };
const file = JSON.parse(fs.readFileSync(new URL('../../shared/cases/inbox-tasks.json', import.meta.url), 'utf8')) as { now: string; cases: Case[] };

test('the shared cases', () => {
  assert.ok(file.cases.length >= 18);
  const clock = { nowMs: Date.parse(file.now), offsetMinutes: 0 };
  for (const c of file.cases) {
    const got = listInboxTasks(readTaskViews(c.views), c.tasks, (t) => shownOf(t, () => undefined), c.finished ?? [], c.inbox ?? [], clock);
    assert.deepEqual(got.map((t) => t.id), c.expect, c.name);
  }
});

test('one more than fits is just shown', () => {
  assert.deepEqual(countShown(6, false), { shown: 6, more: 0 });
  assert.deepEqual(countShown(9, false), { shown: 5, more: 4 });
  assert.deepEqual(countShown(9, true), { shown: 9, more: 0 });
});

test('the main Mac’s tasks show, else the first with Tasks on', () => {
  const [off, first, main] = [{ id: 'off', main: true }, { id: 'first', taskWorkspace: true }, { id: 'main', taskWorkspace: true, main: true }];
  assert.equal(findTasksRunner([off, first, main]), main);
  assert.equal(findTasksRunner([off, first]), first);
  assert.equal(findTasksRunner([off]), undefined);
  assert.equal(findTasksRunner(undefined), undefined);
});

test('a due date in a row’s words', () => {
  const now = new Date(2026, 11, 23, 12).getTime();
  const say = (due?: string) => describeDue(due, now);
  assert.deepEqual(say('2026-12-20'), { text: '3 days late', tone: 'late' });
  assert.deepEqual(say('2026-12-22'), { text: 'Yesterday', tone: 'late' });
  assert.deepEqual(say('2026-12-23T18:00:00Z'), { text: 'Today', tone: 'today' });
  assert.deepEqual(say('2026-12-28'), { text: 'Mon 28', tone: '' });
  assert.deepEqual(say('2026-12-30'), { text: '30 Dec', tone: '' });
  assert.deepEqual(say('2027-01-04'), { text: '4 Jan 2027', tone: '' });
  assert.equal(say('soon'), undefined);
  assert.equal(say(), undefined);
});
