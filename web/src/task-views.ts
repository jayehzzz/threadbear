// The Tasks page's saved views (docs/protocol/task-workspace.md, "Saved
// views (desktop)"): a name and a filter, matched with no model. The Mac's
// desktop/core/src/task_views.rs is the reference, and every case in
// shared/cases/task-views.json runs through this copy and the iPhone's.
//
// The filter joins its entries with "and" (`{ all }`) or "or" (`{ any }`; a
// non-empty `any` wins over `all` beside it), and an entry is a clause or a
// group of clauses joined either way. What this version can't read is kept
// as it came, so saving a list loses nothing, and is ignored when matching:
// an entry that is neither a clause nor a group, a clause with a field or op
// it doesn't know, a group with no clause it knows, and a group inside a
// group. A value it doesn't know matches nothing. No React here, so the
// tests run it bare.
import { countFromMonday, DAY_MS, dayNumber, findPlainDay } from './days.ts';
import { isToDo, type ProjectTask, type Shown } from './project-tasks.ts';
import { GROUPS, SORTS, type TaskGroup, type TaskSort, type View } from './task-view.ts';

const FIELDS = ['status', 'list', 'priority', 'due', 'project', 'tag', 'kind', 'owner', 'addedBy', 'threads', 'title', 'added', 'changed'] as const;
export type ViewField = (typeof FIELDS)[number];
// The ops only `due` takes, each with days that stay put ("YYYY-MM-DD"):
// one, or for `between` the first and the last.
export const DATE_OPS = ['on', 'before', 'after', 'onOrBefore', 'onOrAfter', 'between'] as const;
export type DateOp = (typeof DATE_OPS)[number];
export const isDateOp = (op: unknown): op is DateOp => (DATE_OPS as readonly unknown[]).includes(op);
export type ViewClause = { field: ViewField; op: 'is' | 'isNot' | DateOp; values: string[] };

// The filter's entries are kept as they came: a clause, a group
// (`{ any: ViewClause[] }` or `{ all: ViewClause[] }`) or something newer.
// `all` is always a list here; `any`, when it's a non-empty list, is the
// filter instead (readFilter).
export type TaskView = {
  id: string;
  name: string;
  prompt?: string;
  // 'pressing': the retired Pressing view (open, and urgent, overdue or due
  // today), kept for a list the Mac hasn't moved onto badges yet; `filter`
  // is unused. Any other value matches nothing.
  builtin?: string;
  // The Tasks badge colour this view counts for (task-view-edit.ts setBadge):
  // 'red', 'amber' or 'blue'; anything else is kept and shows no badge.
  badge?: unknown;
  // Its open tasks show in the Inbox (inbox-tasks.ts) while it's `true`.
  inbox?: unknown;
  filter: { all: unknown[]; any?: unknown; [key: string]: unknown };
  sort?: TaskSort;
  group?: TaskGroup;
  [key: string]: unknown;
};

// When matching happens: now, and the offset from UTC that turns a time into
// a local day, as the Mac's Clock.
export type ViewClock = { nowMs: number; offsetMinutes: number };

const PRESSING = 'pressing';

export const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isOptionalText = (v: unknown) => v === undefined || v === null || typeof v === 'string';

// One view, or undefined when it can't be read (as the Mac's serde would
// refuse it). A sort or grouping it doesn't know is left out; anything else
// it doesn't know stays.
function readTaskView(raw: unknown): TaskView | undefined {
  if (!isObject(raw) || typeof raw.id !== 'string' || typeof raw.name !== 'string') return undefined;
  if (!isOptionalText(raw.prompt) || !isOptionalText(raw.builtin)) return undefined;
  const filter = raw.filter === undefined ? {} : raw.filter;
  // A non-empty `any` is the filter whatever `all` holds.
  const anyLine = isObject(filter) && Array.isArray(filter.any) && filter.any.length > 0;
  if (!isObject(filter) || (!anyLine && filter.all !== undefined && !Array.isArray(filter.all))) return undefined;
  const all: unknown[] = Array.isArray(filter.all) ? filter.all : [];
  const view = { ...raw, id: raw.id, name: raw.name, filter: { ...filter, all } } as TaskView;
  for (const key of ['prompt', 'builtin'] as const) if (view[key] === null) delete view[key];
  if (!SORTS.some((s) => s.sort === raw.sort)) delete view.sort;
  if (!GROUPS.some((g) => g.group === raw.group)) delete view.group;
  return view;
}

// The saved list: a view that can't be read is left out, not the whole list.
export function readTaskViews(json: unknown): TaskView[] {
  if (!Array.isArray(json)) return [];
  return json.map(readTaskView).filter((v) => v !== undefined);
}

// A date op's days, earliest first; undefined when they aren't what it
// takes (one real day, `between` two, which may be the same).
export function readDays(op: DateOp, values: string[]): string[] | undefined {
  if (values.length !== (op === 'between' ? 2 : 1) || values.some((v) => findPlainDay(v) === undefined)) return undefined;
  return [...values].sort();
}

export function readClause(entry: unknown): ViewClause | undefined {
  if (!isObject(entry)) return undefined;
  const { field, op, values } = entry;
  if (!FIELDS.includes(field as ViewField)) return undefined;
  if (!Array.isArray(values) || !values.every((v) => typeof v === 'string')) return undefined;
  if (op === 'is' || op === 'isNot') return { field: field as ViewField, op, values: values as string[] };
  const days = field === 'due' && isDateOp(op) ? readDays(op, values as string[]) : undefined;
  return days && { field: 'due', op: op as DateOp, values: days };
}

// How a filter or a group joins: "and" (`all`) or "or" (`any`).
export type Join = 'all' | 'any';
export const otherJoin = (join: Join): Join => (join === 'all' ? 'any' : 'all');

// A filter's join and entries: a non-empty `any` list whatever `all` holds,
// else `all` (missing is empty).
export function readFilter(filter: unknown): { join: Join; entries: unknown[] } {
  const f = isObject(filter) ? filter : {};
  if (Array.isArray(f.any) && f.any.length) return { join: 'any', entries: f.any };
  return { join: 'all', entries: Array.isArray(f.all) ? f.all : [] };
}

// A group's join and members as saved, read as a filter is; undefined when
// the entry is a clause or has neither list.
export function readGroupOf(entry: unknown): { join: Join; members: unknown[] } | undefined {
  if (!isObject(entry) || readClause(entry)) return undefined;
  if (!Array.isArray(entry.any) && !Array.isArray(entry.all)) return undefined;
  const { join, entries } = readFilter(entry);
  return { join: Array.isArray(entry.any) && !Array.isArray(entry.all) ? 'any' : join, members: entries };
}

// A group's clauses, ignored ones left out; undefined when the entry isn't a
// group. A clause comes first, as on the Mac.
function readGroup(entry: unknown): ViewClause[] | undefined {
  return readGroupOf(entry)?.members.map(readClause).filter((c) => c !== undefined);
}

// Every clause the view reads, those in groups too.
function listClauses(view: TaskView): ViewClause[] {
  return readFilter(view.filter).entries.flatMap((entry) => {
    const clause = readClause(entry);
    return clause ? [clause] : (readGroup(entry) ?? []);
  });
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

const dayOfMs = (ms: number, clock: ViewClock) => Math.floor((ms + clock.offsetMinutes * 60_000) / DAY_MS);

// The day a task is due where the clock is, as the Mac's due_day: a time
// with an offset (RFC 3339) is the local day it falls on, anything else the
// day its first ten letters say.
function findDueDay(due: string, clock: ViewClock): number | undefined {
  const m = /^(\d{4}-\d{2}-\d{2})[Tt ](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?([Zz]|([+-])(\d{2}):(\d{2}))$/.exec(due);
  if (m) {
    const day = findPlainDay(m[1]);
    const [h, mi, s] = [Number(m[2]), Number(m[3]), Number(m[4])];
    if (day !== undefined && h < 24 && mi < 60 && s <= 60 && (m[6] === undefined || (Number(m[7]) < 24 && Number(m[8]) < 60))) {
      const offset = m[6] === undefined ? 0 : (m[6] === '-' ? -1 : 1) * (Number(m[7]) * 60 + Number(m[8]));
      const fraction = /\.(\d{1,3})/.exec(due.slice(19))?.[1] ?? '';
      const ms = day * DAY_MS + ((h * 60 + mi - offset) * 60 + Math.min(s, 59)) * 1000 + Number(fraction.padEnd(3, '0'));
      return dayOfMs(ms, clock);
    }
  }
  return findPlainDay(due.slice(0, 10));
}

// A protocol time ("2026-12-16T01:00:00.123Z") in milliseconds, read as the
// Mac's parse_ms reads it: the first nineteen letters as UTC, up to three
// digits of a fraction, and any offset after that not looked at.
function findMs(iso: string | undefined): number | undefined {
  const m = iso === undefined ? null : /^(\d{4}).(\d{2}).(\d{2}).(\d{2}).(\d{2}).(\d{2})(?:\.(\d{0,3}))?/.exec(iso);
  if (!m) return undefined;
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number);
  return ((dayNumber(y, mo, d) * 24 + h) * 60 + mi) * 60_000 + s * 1000 + Number((m[7] ?? '').padEnd(3, '0'));
}

const addedMs = (t: ProjectTask) => findMs(t.createdAt) ?? findMs(t.updatedAt) ?? 0;
const changedMs = (t: ProjectTask) => findMs(t.updatedAt) ?? addedMs(t);

function memberships(t: ProjectTask): string[] {
  return t.projectIds ?? (t.projectId !== undefined && t.projectId !== 'unfiled' ? [t.projectId] : []);
}

// One value of the `status` field. `todo` is the whole To do group, as it was
// before Backlog and Up next were statuses, and `needsYou` no status at all.
function matchesStatus(value: string, { status, needsYou }: Shown): boolean {
  if (same(value, 'needsYou')) return needsYou;
  if (same(value, 'todo')) return isToDo(status);
  return same(value, 'plainTodo') ? status === 'todo' : same(value, status);
}

// Whether the task matches one value of a field.
function matchesValue(field: ViewField, value: string, t: ProjectTask, shown: Shown, clock: ViewClock): boolean {
  const today = dayOfMs(clock.nowMs, clock);
  switch (field) {
    case 'status':
      return matchesStatus(value, shown);
    case 'list': {
      const list = t.list?.trim();
      return list ? list.toLowerCase() === value.trim().toLowerCase() : same(value, 'none');
    }
    case 'priority':
      return same(value, t.priority ?? 'none');
    case 'due': {
      const text = t.due?.trim();
      if (!text) return same(value, 'none');
      const day = findDueDay(text, clock);
      if (day === undefined) return false;
      const monday = today - countFromMonday(today);
      const month = (n: number) => new Date(n * DAY_MS).toISOString().slice(0, 7);
      if (same(value, 'overdue')) return day < today;
      if (same(value, 'today')) return day === today;
      if (same(value, 'tomorrow')) return day === today + 1;
      if (same(value, 'thisWeek')) return day >= monday && day <= monday + 6;
      if (same(value, 'next7Days')) return day >= today && day <= today + 6;
      if (same(value, 'thisMonth')) return month(day) === month(today);
      return same(value, 'any');
    }
    case 'project':
      return same(value, 'none') ? !memberships(t).length : memberships(t).includes(value);
    case 'tag': {
      const tags = t.tags ?? [];
      if (same(value, 'none')) return !tags.length;
      const want = value.trim().toLowerCase();
      return tags.some((tag) => tag.trim().toLowerCase() === want);
    }
    case 'kind':
      return same(value, t.kind ?? 'none');
    case 'owner':
      if (!t.owner) return same(value, 'none');
      return (t.owner.kind === 'you' || t.owner.kind === 'agent') && same(value, t.owner.kind);
    case 'addedBy': {
      const by = t.by ?? 'you';
      return ['you', 'agent', 'librarian'].some((known) => same(value, known) && same(by, known));
    }
    case 'threads':
      if (same(value, 'any')) return t.threadIds.length > 0;
      return same(value, 'none') && !t.threadIds.length;
    case 'title':
      return t.title.toLowerCase().includes(value.toLowerCase());
    case 'added':
    case 'changed': {
      const ms = field === 'added' ? addedMs(t) : changedMs(t);
      const back = same(value, 'today') ? 0 : same(value, 'last7Days') ? 6 : same(value, 'last30Days') ? 29 : undefined;
      return ms > 0 && back !== undefined && dayOfMs(ms, clock) >= today - back;
    }
  }
}

// Whether the task's due day is where a date op's days put it: never with no
// due date, or one that can't be read.
function matchesDays(op: DateOp, days: string[], t: ProjectTask, clock: ViewClock): boolean {
  const text = t.due?.trim();
  const due = text ? findDueDay(text, clock) : undefined;
  if (due === undefined) return false;
  const [first, last = first] = days.map((day) => findPlainDay(day)!);
  switch (op) {
    case 'on':
      return due === first;
    case 'before':
      return due < first;
    case 'after':
      return due > first;
    case 'onOrBefore':
      return due <= first;
    case 'onOrAfter':
      return due >= first;
    case 'between':
      return due >= first && due <= last;
  }
}

function holds(c: ViewClause, t: ProjectTask, shown: Shown, clock: ViewClock): boolean {
  if (isDateOp(c.op)) return matchesDays(c.op, c.values, t, clock);
  const any = c.values.some((v) => matchesValue(c.field, v, t, shown, clock));
  return c.op === 'is' ? any : !any;
}

// What the Tasks badge counts (runner/src/task-badge.ts): an open task that
// is urgent, overdue or due today.
function isPressing(t: ProjectTask, clock: ViewClock): boolean {
  if (t.state === 'done' || t.state === 'dropped') return false;
  if (t.priority === 'urgent') return true;
  const text = t.due?.trim();
  const day = text ? findDueDay(text, clock) : undefined;
  return day !== undefined && day <= dayOfMs(clock.nowMs, clock);
}

// Results joined one way, those ignored (undefined) left out; undefined when
// every one is.
function join(how: Join, results: (boolean | undefined)[]): boolean | undefined {
  const known = results.filter((r) => r !== undefined);
  if (!known.length) return undefined;
  return how === 'all' ? known.every(Boolean) : known.some(Boolean);
}

// Whether a task shows in a view: the entries it can read joined the
// filter's way, a group's clauses joined the group's. An entry it can't read
// is ignored, and a filter with nothing it can read shows every task.
export function matchesView(view: TaskView, task: ProjectTask, shown: Shown, now: ViewClock): boolean {
  if (view.builtin !== undefined) return view.builtin === PRESSING && isPressing(task, now);
  const judge = (c: ViewClause | undefined) => (c ? holds(c, task, shown, now) : undefined);
  const filter = readFilter(view.filter);
  const results = filter.entries.map((entry) => {
    const clause = readClause(entry);
    if (clause) return judge(clause);
    const group = readGroupOf(entry);
    return group ? join(group.join, group.members.map((m) => judge(readClause(m)))) : undefined;
  });
  return join(filter.join, results) ?? true;
}

const asksFor = (view: TaskView, field: ViewField, words: string[]) =>
  listClauses(view).some((c) => c.field === field && c.op === 'is' && c.values.some((v) => words.some((w) => same(v, w))));

// Done and dropped tasks show in a view that asks for them by status.
export const showsClosed = (view: TaskView) => asksFor(view, 'status', ['done', 'dropped']);

// Tasks an agent or the librarian added show in a view that asks for them.
export const showsAgentAdded = (view: TaskView) => asksFor(view, 'addedBy', ['agent', 'librarian']);

// The browser's clock for matching: now, and the local offset from UTC then.
export function getViewClock(nowMs: number): ViewClock {
  return { nowMs, offsetMinutes: -new Date(nowMs).getTimezoneOffset() || 0 };
}

// The website's filter select (task-workspace.tsx): '' is All tasks, a
// project's id, 'unfiled' (No project), 'tag:<tag>', and a saved view by id.
// `views` is the synced list, undefined when there is none; with one, its
// views take the place of No project and the tags, as on the Mac.
const VIEW_CHOICE = 'view:';

export const getViewChoice = (view: TaskView) => VIEW_CHOICE + view.id;

export function findSavedView(filter: string, views: TaskView[] | undefined): TaskView | undefined {
  return filter.startsWith(VIEW_CHOICE) ? views?.find((v) => getViewChoice(v) === filter) : undefined;
}

// What a choice comes to with this list: a view that has gone, or an entry
// the list replaced, is All tasks.
export function resolveFilter(filter: string, views: TaskView[] | undefined): string {
  if (filter.startsWith(VIEW_CHOICE)) return findSavedView(filter, views) ? filter : '';
  if (views && (filter === 'unfiled' || filter.startsWith('tag:'))) return '';
  return filter;
}

// The list's sort, grouping and switches while a saved view is open: its own
// sort and grouping when it has them, and done, dropped or agents' tasks
// shown when it asks for them, whatever the switches say.
export function applySavedView(view: View, saved: TaskView | undefined): View {
  if (!saved) return view;
  return {
    sort: saved.sort ?? view.sort,
    group: saved.group ?? view.group,
    show: { ...view.show, closed: view.show.closed || showsClosed(saved), agentAdded: view.show.agentAdded || showsAgentAdded(saved) },
  };
}

// The Tasks badge colours (docs/protocol/task-workspace.md, "The Tasks
// badge"), in the order the pills stack down the Tasks button.
export const BADGE_COLORS = ['red', 'amber', 'blue'] as const;
export type BadgeColor = (typeof BADGE_COLORS)[number];
export type BadgePill = { color: BadgeColor; count: number; view: string };

// The pills a runner's `taskBadges` (phone:runners, API 164) draws: each
// colour once, with a count, red, amber then blue. A colour this version
// doesn't know is left out.
export function listBadgePills(badges: readonly { color: string; count: number; view: string }[]): BadgePill[] {
  return BADGE_COLORS.flatMap((color) => {
    const b = badges.find((x) => x.color === color);
    return b && b.count > 0 ? [{ color, count: b.count, view: b.view }] : [];
  });
}

// The pills still right after badges were given from this page: a colour
// changed here (`changed`, with the view it now counts, or none) keeps its
// pill only once the runner's count is of that view. The runner cuts a
// view's name to 40 characters (runner/src/task-badge.ts).
export function listSettledPills(pills: readonly BadgePill[], changed: ReadonlyMap<BadgeColor, string | undefined>): BadgePill[] {
  return pills.filter((p) => !changed.has(p.color) || [...(changed.get(p.color) ?? '')].slice(0, 40).join('') === p.view);
}

// The Tasks button's tooltip with pills: each count and its view.
export function describeBadgePills(pills: readonly BadgePill[]): string {
  const how = 'Right-click to change the badges';
  return pills.length ? `Tasks: ${pills.map((p) => `${p.count} in ${p.view}`).join(', ')}. ${how}` : `Tasks. ${how}`;
}
