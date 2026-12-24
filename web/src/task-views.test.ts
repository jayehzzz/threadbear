import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { ProjectTask, Status } from './project-tasks.ts';
import { applySavedView, describeBadgePills, findSavedView, getViewChoice, getViewClock, listBadgePills, listSettledPills, matchesView, readTaskViews, resolveFilter, showsAgentAdded, showsClosed, type ViewClock } from './task-views.ts';
import { VIEW_DEFAULT } from './task-view.ts';

type Case = {
  name: string;
  view: unknown;
  task?: ProjectTask;
  status?: Status;
  needsYou?: boolean;
  now?: string;
  expect: boolean | { showsClosed: boolean; showsAgentAdded: boolean };
};

// "2026-12-16T12:00:00+08:00" as the moment and its offset.
function clockAt(now: string): ViewClock {
  const m = /([+-])(\d{2}):(\d{2})$/.exec(now);
  const offsetMinutes = m ? (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : 0;
  return { nowMs: Date.parse(now), offsetMinutes };
}

// The cases the Mac's task_views.rs is held to, and the iPhone's copy runs.
test('the shared saved view cases', () => {
  const file = new URL('../../shared/cases/task-views.json', import.meta.url);
  const { cases } = JSON.parse(readFileSync(file, 'utf8')) as { cases: Case[] };
  assert.ok(cases.length >= 200);
  assert.equal(cases.filter((c) => c.name.startsWith('date: ')).length, 58);
  for (const c of cases) {
    const [view] = readTaskViews([c.view]);
    assert.ok(view, `${c.name}: the view reads`);
    if (c.task) {
      assert.equal(matchesView(view, c.task, { status: c.status!, needsYou: c.needsYou === true }, clockAt(c.now!)), c.expect, c.name);
    } else {
      assert.deepEqual({ showsClosed: showsClosed(view), showsAgentAdded: showsAgentAdded(view) }, c.expect, c.name);
    }
  }
});

test('a list drops only the views it cannot read, and keeps what it does not know', () => {
  const views = readTaskViews([
    { id: 'v_aaaaaa', name: 'A', filter: { all: [] } },
    { name: 4 },
    { id: 'v_bbbbbb', name: 'B', prompt: 7 },
    { id: 'v_cccccc', name: 'C', filter: { all: 'x' } },
    {
      id: 'v_dddddd',
      name: 'D',
      prompt: null,
      color: 'red',
      layout: 'board',
      sort: 'random',
      group: 'status',
      filter: { all: [{ field: 'estimate', op: 'is', values: ['small'] }, { any: [{ field: 'priority', op: 'is', values: ['high'] }] }], mode: 'x' },
    },
    { id: 'v_eeeeee', name: 'E' },
    { id: 'v_ffffff', name: 'F', filter: { all: 'x', any: [{ field: 'tag', op: 'is', values: ['a'] }] } },
    { id: 'v_gggggg', name: 'G', filter: { all: null, any: [{ field: 'tag', op: 'is', values: ['a'] }] } },
    { id: 'v_hhhhhh', name: 'H', filter: { all: 'x', any: [] } },
  ]);
  assert.deepEqual(
    views.map((v) => v.id),
    ['v_aaaaaa', 'v_dddddd', 'v_eeeeee', 'v_ffffff', 'v_gggggg'],
    'a non-empty any is the filter whatever all holds',
  );
  const d = views[1];
  assert.equal(d.color, 'red');
  assert.equal(d.layout, 'board');
  assert.equal(d.group, 'status');
  assert.ok(!('sort' in d), 'an unknown sort is left out, as on the Mac');
  assert.ok(!('prompt' in d));
  assert.deepEqual(d.filter, {
    all: [{ field: 'estimate', op: 'is', values: ['small'] }, { any: [{ field: 'priority', op: 'is', values: ['high'] }] }],
    mode: 'x',
  });
  assert.deepEqual(views[2].filter, { all: [] });
  assert.deepEqual(readTaskViews({ views: [] }), []);
});

const SYNCED = readTaskViews([
  { id: 'v_pressing', name: 'Pressing', builtin: 'pressing', filter: { all: [] } },
  { id: 'v_done', name: 'Done lately', sort: 'changed', group: 'project', filter: { all: [{ field: 'status', op: 'is', values: ['done'] }] } },
  { id: 'v_agents', name: 'From agents', filter: { all: [{ any: [{ field: 'addedBy', op: 'is', values: ['agent'] }, { field: 'priority', op: 'is', values: ['urgent'] }] }] } },
]);

test('with a synced list, its views replace No project and the tags; a view that goes falls back to All tasks', () => {
  assert.equal(getViewChoice(SYNCED[1]), 'view:v_done');
  assert.equal(resolveFilter('view:v_done', SYNCED), 'view:v_done');
  assert.equal(findSavedView('view:v_done', SYNCED)?.name, 'Done lately');
  assert.equal(resolveFilter('view:v_gone', SYNCED), '', 'a view deleted on the Mac');
  assert.equal(findSavedView('view:v_gone', SYNCED), undefined);
  assert.equal(resolveFilter('unfiled', SYNCED), '');
  assert.equal(resolveFilter('tag:garden', SYNCED), '');
  assert.equal(resolveFilter('p_app', SYNCED), 'p_app', 'projects stay');
  assert.equal(resolveFilter('', SYNCED), '');
  assert.equal(resolveFilter('unfiled', []), '', 'an empty synced list still replaces them');
});

test('with no synced list the select is as before, and a remembered view is All tasks', () => {
  for (const f of ['', 'unfiled', 'tag:garden', 'p_app']) assert.equal(resolveFilter(f, undefined), f);
  assert.equal(resolveFilter('view:v_done', undefined), '');
  assert.equal(findSavedView('view:v_done', undefined), undefined);
  assert.equal(findSavedView('p_app', SYNCED), undefined);
});

test("a saved view's sort, grouping and asks for done or agents' tasks hold while it is open", () => {
  const mine = { sort: 'due' as const, group: 'status' as const, show: { closed: false, subtaskRows: true, agentAdded: false } };
  assert.equal(applySavedView(mine, undefined), mine);
  assert.deepEqual(applySavedView(mine, SYNCED[0]), mine, 'Pressing has none of its own');
  assert.deepEqual(applySavedView(mine, SYNCED[1]), { sort: 'changed', group: 'project', show: { closed: true, subtaskRows: true, agentAdded: false } });
  assert.deepEqual(applySavedView(mine, SYNCED[2]), { sort: 'due', group: 'status', show: { closed: false, subtaskRows: true, agentAdded: true } });
  assert.deepEqual(applySavedView({ ...VIEW_DEFAULT, show: { ...VIEW_DEFAULT.show, closed: true } }, SYNCED[2]).show.closed, true, 'a switch already on stays on');
});

test("the browser's clock matches by its local day", () => {
  const nowMs = Date.parse('2026-12-16T12:00:00Z');
  const clock = getViewClock(nowMs);
  assert.equal(clock.nowMs, nowMs);
  // `|| 0` because a machine on UTC gives -0 here, which strictEqual tells from 0.
  assert.equal(clock.offsetMinutes, -new Date(nowMs).getTimezoneOffset() || 0);
  const due = (d: string) => ({ id: 't', number: 1, type: 'task', title: 'x', state: 'todo', projectId: 'unfiled', threadIds: [], order: 1, rev: 1, due: d }) as ProjectTask;
  const today = readTaskViews([{ id: 'v_today', name: 'Today', filter: { all: [{ field: 'due', op: 'is', values: ['today'] }] } }])[0];
  const local = new Date(nowMs + clock.offsetMinutes * 60_000).toISOString().slice(0, 10);
  assert.equal(matchesView(today, due(local), { status: 'todo', needsYou: false }, clock), true);
});

// docs/protocol/task-workspace.md, "The Tasks badge": the Tasks button's pills.
test("a runner's taskBadges draw as pills red, amber, blue, each once, and the tooltip names each view", () => {
  const pills = listBadgePills([
    { color: 'blue', count: 5, view: 'Needs you' },
    { color: 'green', count: 3, view: 'New' },
    { color: 'red', count: 2, view: 'Overdue' },
    { color: 'amber', count: 0, view: 'Due Now' },
    { color: 'red', count: 9, view: 'Again' },
  ]);
  assert.deepEqual(pills, [
    { color: 'red', count: 2, view: 'Overdue' },
    { color: 'blue', count: 5, view: 'Needs you' },
  ]);
  assert.equal(describeBadgePills(pills), "Tasks: 2 in Overdue, 5 in Needs you. Right-click to change the badges");
  assert.deepEqual(listBadgePills([]), []);
  assert.equal(describeBadgePills([]), "Tasks. Right-click to change the badges");
  // Red moved here to a long-named view and blue taken off: neither old count
  // stays, and red's comes back once the runner counts the new view.
  const long = '🌱 Everything due before the end of the month, by project';
  const changed = new Map([['red', long], ['blue', undefined]] as const);
  assert.deepEqual(listSettledPills(pills, changed), []);
  const counted = listBadgePills([{ color: 'red', count: 4, view: [...long].slice(0, 40).join('') }, { color: 'amber', count: 1, view: 'Pressing' }]);
  assert.deepEqual(listSettledPills(counted, changed), counted);
  assert.deepEqual(listSettledPills(pills, new Map()), pills);
});
