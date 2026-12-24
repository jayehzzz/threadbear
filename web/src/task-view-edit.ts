// Making and changing saved task views on the website, as the Mac's chips
// and dialog do (desktop/core/src/task_views.rs, desktop/gpui/src/
// task_views.rs): the field and value lists, the moves a chip makes, and the
// list's own moves (rename, duplicate, delete, a view made, a Tasks badge
// colour given).
//
// Every move works on the list as it came from userPrefs.taskViews, raw: a
// view, a clause or a field this version can't read is saved back exactly
// as it was, and only what changed is written (docs/protocol/task-workspace.md,
// "Saved views (desktop)"). No React here, so the tests run it bare:
// node --test web/src/task-view-edit.test.ts
import { describeDays, getToday } from './days.ts';
import { STATUS_GROUPS, STATUS_LABELS, statusOfList, type ProjectTask, type Status } from './project-tasks.ts';
import { GROUPS, SORTS } from './task-view.ts';
import { BADGE_COLORS, DATE_OPS, isDateOp, isObject, otherJoin, readClause, readDays, readFilter, readGroupOf, type BadgeColor, type DateOp, type Join, type ViewClause, type ViewField } from './task-views.ts';

export const VIEWS_MAX = 50;
export const CLAUSES_MAX = 12;
// Clauses in one group.
const GROUP_MIN = 2;
export const GROUP_MAX = 6;
export const VALUES_MAX = 20;
const NAME_CHARS_MAX = 40;
const VALUE_CHARS_MAX = 200;
export const PROMPT_CHARS_MAX = 500;

type Raw = Record<string, unknown>;

// Where a condition is: its entry in the filter, and its place in that
// entry's group when it's in one.
export type At = { entry: number; choice?: number };

// What a chip is about: a field, or Needs you, which isn't a status but is
// written as the status clause `[needsYou]`, as it was when it was one.
export type ChipField = ViewField | 'needsYou';

const just = (values: string[], word: string) => values.length === 1 && values[0].toLowerCase() === word;

export const getChipField = (c: ViewClause): ChipField => (c.field === 'status' && just(c.values, 'needsyou') ? 'needsYou' : c.field);

// What a condition can be added for by hand, in the ＋ menu's order.
// `title` text comes only from a sentence.
export const PICKABLE: ChipField[] = ['status', 'needsYou', 'priority', 'due', 'project', 'tag', 'list', 'kind', 'owner', 'addedBy', 'threads', 'added', 'changed'];

const FIELD_LABELS: Record<ChipField, string> = {
  status: 'Status',
  needsYou: 'Needs you',
  list: 'List',
  priority: 'Priority',
  due: 'Due date',
  project: 'Project',
  tag: 'Tag',
  kind: 'Type',
  owner: 'Owner',
  addedBy: 'Added by',
  threads: 'Threads',
  title: 'Title',
  added: 'Added',
  changed: 'Changed',
};

export const getFieldLabel = (field: ChipField) => FIELD_LABELS[field];

// Status's menu: the statuses under their groups, each as the clause writes
// it (To do itself is `plainTodo`, `todo` being its whole group), and how a
// chip names a whole group.
type StatusChoice = { status: Status; value: string };
export const STATUS_MENU: { title: string; whole: string; choices: StatusChoice[] }[] = STATUS_GROUPS.map(({ title, statuses }) => ({
  title,
  whole: statuses.some((s) => STATUS_LABELS[s] === title) ? `${title} (all)` : title,
  choices: statuses.map((status) => ({ status, value: status === 'todo' ? 'plainTodo' : status })),
}));
const listStatusValues = (group: { choices: StatusChoice[] }) => group.choices.map((c) => c.value);
const TODO_VALUES = listStatusValues(STATUS_MENU[0]);

// The values a clause ticks in its menu: `todo` is the three it covers.
export const listTicked = (field: ChipField, values: string[]): string[] => (field === 'status' ? [...new Set(values.flatMap((v) => (v === 'todo' ? TODO_VALUES : [v])))] : values);

// Ticked values as a clause writes them: all of To do as `todo`, which an
// app from before Backlog and Up next were statuses reads too.
function writeTicked(field: ChipField, ticked: string[]): string[] {
  if (field !== 'status' || !TODO_VALUES.every((v) => ticked.includes(v))) return ticked;
  const first = ticked.find((v) => TODO_VALUES.includes(v));
  return ticked.flatMap((v) => (v === first ? ['todo'] : TODO_VALUES.includes(v) ? [] : [v]));
}

// A clause's values once `picked` (one, or a whole status group) is ticked,
// or unticked when all of it was.
export function flipValues(field: ChipField, values: string[], picked: string[]): string[] {
  const now = listTicked(field, values);
  const on = picked.every((v) => now.includes(v));
  return writeTicked(field, on ? now.filter((v) => !picked.includes(v)) : [...now, ...picked.filter((v) => !now.includes(v))]);
}

// A field's fixed values, in menu order; undefined for those taken from the
// tasks (list, project, tag) and for title text.
function findFixedValues(field: ChipField): string[] | undefined {
  switch (field) {
    case 'status':
      return STATUS_MENU.flatMap(listStatusValues);
    case 'needsYou':
      return [];
    case 'priority':
      return ['urgent', 'high', 'medium', 'low', 'none'];
    case 'due':
      return ['overdue', 'today', 'tomorrow', 'thisWeek', 'next7Days', 'thisMonth', 'any', 'none'];
    case 'kind':
      return ['feature', 'bug', 'chore', 'none'];
    case 'owner':
      return ['you', 'agent', 'none'];
    case 'addedBy':
      return ['you', 'agent', 'librarian'];
    case 'threads':
      return ['any', 'none'];
    case 'added':
    case 'changed':
      return ['today', 'last7Days', 'last30Days'];
    case 'list':
    case 'project':
    case 'tag':
    case 'title':
      return undefined;
  }
}

const VALUE_WORDS: Partial<Record<ChipField, Record<string, string>>> = {
  status: { ...Object.fromEntries(STATUS_MENU.flatMap((g) => g.choices.map((c) => [c.value, STATUS_LABELS[c.status]]))), needsYou: 'Needs you' },
  priority: { urgent: 'Urgent', high: 'High', medium: 'Medium', low: 'Low' },
  due: { overdue: 'Overdue', today: 'Today', tomorrow: 'Tomorrow', thisWeek: 'This week', next7Days: 'Next 7 days', thisMonth: 'This month', any: 'Any date', none: 'No date' },
  kind: { feature: 'Feature', bug: 'Bug', chore: 'Chore' },
  owner: { you: 'You', agent: 'An agent' },
  addedBy: { you: 'You', agent: 'An agent', librarian: 'The librarian' },
  threads: { any: 'Linked', none: 'None linked' },
  added: { today: 'Today', last7Days: 'Last 7 days', last30Days: 'Last 30 days' },
  changed: { today: 'Today', last7Days: 'Last 7 days', last30Days: 'Last 30 days' },
  list: { none: 'No list' },
  project: { none: 'No project' },
  tag: { none: 'No tag' },
};

// A value as a chip shows it. A project's is its name when `projects` has it.
export function describeValue(field: ChipField, value: string, projects?: Map<string, string>): string {
  if (field === 'title') return `“${value}”`;
  if (field === 'project' && value !== 'none') return projects?.get(value) ?? value;
  return VALUE_WORDS[field]?.[value] ?? (value === 'none' ? 'None' : value);
}

// A clause's values as a chip lists them, a whole status group named once.
export function describeValues(field: ChipField, values: string[], projects?: Map<string, string>): string {
  const ticked = listTicked(field, values);
  const whole = field === 'status' ? STATUS_MENU.filter((g) => listStatusValues(g).every((v) => ticked.includes(v))) : [];
  return [...new Set(ticked.map((v) => whole.find((g) => listStatusValues(g).includes(v))?.whole ?? describeValue(field, v, projects)))].join(', ');
}

// The ops a chip's op menu offers (docs/protocol/task-workspace.md, "Saved
// views (desktop)"). The empty ops aren't on the wire: they are `is [none]`
// and `isNot [none]` (`due` and `threads` write Is not empty as `is [any]`).
export type MenuOp = ViewClause['op'] | 'empty' | 'notEmpty';

const EMPTY_OPS: MenuOp[] = ['empty', 'notEmpty'];
const hasEmptyOps = (field: ChipField) => ['priority', 'kind', 'owner', 'list', 'due', 'tag', 'project', 'threads'].includes(field);
const isEmptyOp = (op: MenuOp) => op === 'empty' || op === 'notEmpty';
// Whether a chip with this op has values to tick: not Is empty, nor Needs
// you, whose ops are its Yes and No.
export const takesValues = (field: ChipField, op: MenuOp) => field !== 'needsYou' && !isEmptyOp(op);

// The op menu's parts, a line between each: `due` has its date ops between
// the two pairs, the rest have one part.
export function listOpParts(field: ChipField): MenuOp[][] {
  if (field === 'threads') return [EMPTY_OPS];
  if (field === 'due') return [['is', 'isNot'], [...DATE_OPS], EMPTY_OPS];
  return [hasEmptyOps(field) ? ['is', 'isNot', ...EMPTY_OPS] : ['is', 'isNot']];
}

export const listOps = (field: ChipField): MenuOp[] => listOpParts(field).flat();

const DATE_OP_LABELS: Record<DateOp, string> = {
  on: 'Is on',
  before: 'Is before',
  after: 'Is after',
  onOrBefore: 'Is on or before',
  onOrAfter: 'Is on or after',
  between: 'Is between',
};

// An op as its menu names it; a chip shows it lower case. Tags and projects,
// which a task can have several of, and title text say Contains.
export function getOpLabel(field: ChipField, op: MenuOp): string {
  if (field === 'needsYou') return op === 'is' ? 'Yes' : 'No';
  if (isDateOp(op)) return DATE_OP_LABELS[op];
  const contains = field === 'tag' || field === 'project' || field === 'title';
  if (op === 'is') return contains ? 'Contains' : 'Is';
  if (op === 'isNot') return contains ? 'Does not contain' : 'Is not';
  return op === 'empty' ? 'Is empty' : 'Is not empty';
}

// The op a clause shows: an empty one when its values are exactly that op's,
// else is or is not with its values (`is [high, none]` shows its values).
export function readOp(c: ViewClause): MenuOp {
  if (hasEmptyOps(c.field)) {
    const anyWord = c.field === 'due' || c.field === 'threads';
    if (just(c.values, 'none')) return c.op === 'is' ? 'empty' : 'notEmpty';
    if (anyWord && just(c.values, 'any')) return c.op === 'is' ? 'notEmpty' : c.field === 'threads' ? 'empty' : 'isNot';
  }
  return c.op;
}

// An empty op as it's written.
function writeEmptyOp(field: ChipField, op: 'empty' | 'notEmpty'): { op: 'is' | 'isNot'; values: string[] } {
  if (op === 'empty') return { op: 'is', values: ['none'] };
  return field === 'due' || field === 'threads' ? { op: 'is', values: ['any'] } : { op: 'isNot', values: ['none'] };
}

// A clause in words: "Tag contains weekend", "Needs you: Yes", "Due
// date is before 25 Dec" (with the year when it isn't `today`'s).
export function describeClause(c: ViewClause, projects?: Map<string, string>, today = getToday(Date.now())): string {
  if (getChipField(c) === 'needsYou') return `${getFieldLabel('needsYou')}: ${getOpLabel('needsYou', c.op)}`;
  const op = readOp(c);
  const said = `${getFieldLabel(c.field)} ${getOpLabel(c.field, op).toLowerCase()}`;
  return isEmptyOp(op) ? said : `${said} ${isDateOp(c.op) ? describeDays(c.values, today) : describeValues(c.field, c.values, projects)}`;
}

// The values a chip's menu offers: the field's own, or those the tasks use
// (projects in their order, the rest A to Z). `none` only where Is empty
// can't say it.
export function listFieldValues(field: ChipField, tasks: ProjectTask[], projects: Map<string, string>): string[] {
  if (field === 'threads') return [];
  const fixed = findFixedValues(field);
  // Is not empty is `any` for due, as Is empty is `none`.
  if (fixed) return hasEmptyOps(field) ? fixed.filter((v) => v !== 'none' && !(field === 'due' && v === 'any')) : fixed;
  const out: string[] = [];
  const push = (value: string | undefined) => {
    const v = value?.trim();
    if (v && !out.some((o) => o.toLowerCase() === v.toLowerCase())) out.push(v);
  };
  // Backlog and Up next are picked as a Status.
  if (field === 'list') tasks.forEach((t) => statusOfList(t.list) ?? push(t.list));
  if (field === 'tag') tasks.forEach((t) => t.tags?.forEach(push));
  if (field === 'project') {
    const used = new Set(tasks.flatMap((t) => t.projectIds ?? (t.projectId && t.projectId !== 'unfiled' ? [t.projectId] : [])));
    [...projects.keys()].filter((id) => used.has(id)).forEach(push);
  } else {
    out.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
  }
  return out;
}

const clip = (text: string, chars: number) => [...text].slice(0, chars).join('');

// A name for the list: trimmed and at most 40 characters; undefined when
// nothing's left.
function tidyName(name: string): string | undefined {
  const tidy = clip(name.trim(), NAME_CHARS_MAX).trim();
  return tidy || undefined;
}

const nameOf = (v: unknown) => (isObject(v) && typeof v.name === 'string' ? v.name : undefined);
const idOf = (v: unknown) => (isObject(v) && typeof v.id === 'string' ? v.id : undefined);

// `base`, or `base 2`, `base 3`… when a view already has that name.
export function makeUniqueName(base: string, list: unknown[]): string {
  const taken = new Set(list.map(nameOf).filter((n) => n !== undefined).map((n) => n.toLowerCase()));
  for (let n = 1; ; n += 1) {
    const name = n === 1 ? base : `${base} ${n}`;
    if (!taken.has(name.toLowerCase())) return name;
  }
}

// A fresh id, "v_" and base 36, not one already taken.
export function makeViewId(seed: number, list: unknown[]): string {
  const taken = new Set(list.map(idOf));
  for (let s = Math.max(0, Math.floor(seed)); ; s += 1) {
    const id = 'v_' + s.toString(36).padStart(6, '0').slice(0, 18);
    if (!taken.has(id)) return id;
  }
}

// The view's filter as saved: how its line joins and its entries.
const readLine = (view: Raw) => readFilter(view.filter);
const listEntries = (view: Raw) => readLine(view).entries;

// How many entries the line has, those this version can't read too: where
// the next one goes.
export const countEntries = (view: Raw) => listEntries(view).length;

// How the view's line joins: "and" (all) or "or" (any). A line of fewer
// than two entries is "and", whatever it was saved as.
export const getJoin = (view: Raw): Join => (readLine(view).entries.length < 2 ? 'all' : readLine(view).join);

// The view with these entries joined this way, the filter's other keys kept:
// "or" is `{ any }` with no `all` (an older reader then shows everything
// rather than hiding some), "and" is `{ all }` as it always was. A line of
// fewer than two entries is "and" (`{ any: [c] }` would show an older reader
// everything), with a lone and group spread into it.
function writeLine(view: Raw, join: Join, entries: unknown[]): Raw {
  const rest: Raw = { ...(isObject(view.filter) ? view.filter : {}) };
  if (join === 'any' && entries.length >= 2) {
    delete rest.all;
    return { ...view, filter: { ...rest, any: entries } };
  }
  if (Array.isArray(rest.any)) delete rest.any;
  const lone = entries.length === 1 && readGroupOf(entries[0])?.join === 'all' && !holdsGroup(entries[0]);
  return { ...view, filter: { ...rest, all: lone ? listMembers(entries[0]) : entries } };
}

const withEntries = (view: Raw, entries: unknown[]) => writeLine(view, getJoin(view), entries);

// A group's members as saved, and the group with others in their place (its
// other keys kept).
const listMembers = (entry: unknown) => readGroupOf(entry)?.members ?? [];
function withMembers(entry: unknown, members: unknown[]): Raw {
  const group = readGroupOf(entry);
  const next: Raw = { ...(entry as Raw) };
  if (group?.join === 'any') delete next.all;
  else if (Array.isArray(next.any)) delete next.any;
  next[group?.join ?? 'any'] = members;
  return next;
}

// Whether a group holds a group: one that's never spread or unwrapped onto
// the line, where it would start to match.
const holdsGroup = (entry: unknown) => listMembers(entry).some((m) => readGroupOf(m) !== undefined);

// A group of one clause is that clause (one this version can't read too:
// ignored either way), and an empty one is nothing. A group in a group
// stays where it is.
function tidyEntry(entry: unknown): unknown[] {
  const group = readGroupOf(entry);
  if (!group || group.members.length > 1) return [entry];
  return holdsGroup(entry) ? [entry] : group.members;
}

export type ChipEntry = { entry: number; join?: Join; chips: { at: At; clause: ViewClause }[] };

// The chips the line shows, an entry at a time: a clause, or a group's
// clauses (an outline with its own joiner between them, `join`). Entries it
// can't read show nothing.
export function listChipEntries(view: Raw): ChipEntry[] {
  return listEntries(view).flatMap((raw, entry) => {
    const clause = readClause(raw);
    if (clause) return [{ entry, chips: [{ at: { entry }, clause }] }];
    const group = readGroupOf(raw);
    if (!group) return [];
    const chips = group.members.flatMap((c, choice) => {
      const read = readClause(c);
      return read ? [{ at: { entry, choice }, clause: read }] : [];
    });
    return chips.length ? [{ entry, join: group.join, chips }] : [];
  });
}

// The condition at `at`, changed by `change`, its unknown keys kept.
function updateClause(view: Raw, at: At, change: (clause: Raw) => Raw): Raw {
  const all = [...listEntries(view)];
  const entry = all[at.entry];
  if (at.choice === undefined) {
    if (!readClause(entry)) return view;
    all[at.entry] = change(entry as Raw);
    return withEntries(view, all);
  }
  const members = [...listMembers(entry)];
  if (!readClause(members[at.choice])) return view;
  members[at.choice] = change(members[at.choice] as Raw);
  all[at.entry] = withMembers(entry, members);
  return withEntries(view, all);
}

function findClause(view: Raw, at: At): ViewClause | undefined {
  const entry = listEntries(view)[at.entry];
  return readClause(at.choice === undefined ? entry : listMembers(entry)[at.choice]);
}

// The values a clause of op `now` carries over to the one picked: is and is
// not swap keeping theirs, and a date op hands a one-day op its (first) day.
// Undefined when the new op needs values picked for it, as a clause can't be
// without: the chip holds the op until they are.
export function keepValues(now: MenuOp, values: string[], op: MenuOp): string[] | undefined {
  if (now === op) return values;
  if (isDateOp(now)) return isDateOp(op) && op !== 'between' ? values.slice(0, 1) : undefined;
  return isEmptyOp(now) || isDateOp(op) ? undefined : values;
}

// An op with its values as they're written; undefined when it needs some and
// has none, or a date op's aren't its days.
function writeOp(field: ChipField, op: MenuOp, values: string[] | undefined): Pick<ViewClause, 'op' | 'values'> | undefined {
  if (op === 'empty' || op === 'notEmpty') return writeEmptyOp(field, op);
  if (!values) return undefined;
  if (!isDateOp(op)) return { op, values: writeTicked(field, values) };
  const days = readDays(op, values);
  return days && { op, values: days };
}

const clipValues = (values: string[] | undefined) => values?.map((v) => clip(v, VALUE_CHARS_MAX));

// Picking an op from a chip's op menu, with the values picked for it when it
// needs some (`picked`: keepValues has none for it) or a date op's days were
// changed. Missing any it needs, the clause stays as it was.
export function setOp(view: Raw, at: At, op: MenuOp, picked?: string[]): Raw {
  const clause = findClause(view, at);
  const now = clause && readOp(clause);
  if (!clause || !now || !listOps(clause.field).includes(op) || (now === op && !picked)) return view;
  const written = writeOp(clause.field, op, clipValues(picked) ?? keepValues(now, clause.values, op));
  if (!written || (written.op === clause.op && written.values.join('\n') === clause.values.join('\n'))) return view;
  return updateClause(view, at, (c) => ({ ...c, ...written }));
}

// Ticking a value in a chip's menu (or a status group's own line, all of its
// values), or unticking it. Unticking the last one takes the condition away.
export function toggleValue(view: Raw, at: At, ...picked: string[]): Raw {
  const clause = findClause(view, at);
  if (!clause || isDateOp(clause.op)) return view;
  const values = flipValues(clause.field, clause.values, picked);
  if (!values.length) return removeCondition(view, at);
  if (values.length > clause.values.length && values.length > VALUES_MAX) return view;
  return updateClause(view, at, (c) => ({ ...c, values: values.map((v) => clip(v, VALUE_CHARS_MAX)) }));
}

// A chip's ×. Taking one out of a group of two leaves the other as a plain
// condition.
export function removeCondition(view: Raw, at: At): Raw {
  const all = [...listEntries(view)];
  if (at.entry >= all.length) return view;
  if (at.choice === undefined) {
    all.splice(at.entry, 1);
    return withEntries(view, all);
  }
  const entry = all[at.entry];
  if (!readGroupOf(entry)) return view;
  const members = listMembers(entry).filter((_, i) => i !== at.choice);
  all.splice(at.entry, 1, ...tidyEntry(withMembers(entry, members)));
  return withEntries(view, all);
}

// A finished condition from a chip: its op, and its values unless the op is
// an empty one. Undefined when the field doesn't offer the op or the values
// aren't what it needs.
export function makeClause(field: ChipField, op: MenuOp, values?: string[]): Raw | undefined {
  if (field === 'needsYou') return op === 'is' || op === 'isNot' ? { field: 'status', op, values: ['needsYou'] } : undefined;
  const written = listOps(field).includes(op) ? writeOp(field, op, clipValues(values)) : undefined;
  return written && { field, ...written };
}

// Whether there's room for another entry on the line (＋), `waiting` of
// them not yet saved.
export const hasRoomForCondition = (view: Raw, waiting = 0) => listEntries(view).length + waiting < CLAUSES_MAX;

// The number of clauses in the group at `entry`; undefined when it isn't one.
export const countGroup = (view: Raw, entry: number) => (readGroupOf(listEntries(view)[entry]) ? listMembers(listEntries(view)[entry]).length : undefined);

// ＋: a finished condition at the end of the line, or of the group at
// `group` (its own ＋).
export function addCondition(view: Raw, clause: Raw, group?: number): Raw {
  if (group === undefined) return hasRoomForCondition(view) ? withEntries(view, [...listEntries(view), clause]) : view;
  const all = [...listEntries(view)];
  const size = countGroup(view, group);
  if (size === undefined || size >= GROUP_MAX) return view;
  all[group] = withMembers(all[group], [...listMembers(all[group]), clause]);
  return withEntries(view, all);
}

// ＋'s Group, once it holds two finished conditions: one entry joined the
// other way to the line.
export function addGroup(view: Raw, clauses: Raw[]): Raw {
  if (clauses.length < GROUP_MIN || clauses.length > GROUP_MAX || !hasRoomForCondition(view)) return view;
  return withEntries(view, [...listEntries(view), { [otherJoin(getJoin(view))]: clauses }]);
}

// Whether the entry at `at` (a plain chip, or its group) can take another choice.
export function hasRoomForChoice(view: Raw, at: At): boolean {
  const entry = listEntries(view)[at.entry];
  if (readClause(entry)) return true;
  const size = countGroup(view, at.entry);
  return size !== undefined && size < GROUP_MAX;
}

// How a chip's Or… (And… on an "or" line) joins: its group's way, or the
// other way to the line for a plain chip.
export function getChoiceJoin(view: Raw, at: At): Join {
  return readGroupOf(listEntries(view)[at.entry])?.join ?? otherJoin(getJoin(view));
}

// A chip's Or… (And… on an "or" line): another condition beside it, making
// a group joined the other way to the line or adding to its group.
export function addChoice(view: Raw, at: At, clause: Raw): Raw {
  if (!hasRoomForChoice(view, at)) return view;
  const all = [...listEntries(view)];
  const entry = all[at.entry];
  all[at.entry] = readClause(entry) ? { [otherJoin(getJoin(view))]: [entry, clause] } : withMembers(entry, [...listMembers(entry), clause]);
  return withEntries(view, all);
}

// The line's entries joined `join`: a group joining that way is spread into
// the line (its clauses become entries), as it holds the same; one joining
// the other way, or holding a group, stays.
function spreadFor(view: Raw, join: Join): unknown[] {
  return listEntries(view).flatMap((entry) => (readGroupOf(entry)?.join === join && !holdsGroup(entry) ? listMembers(entry) : [entry]));
}

// Whether the line can switch to `join`: not when spreading its groups would
// make more than 12 entries, `waiting` of them not yet saved (a Group being
// filled).
export const canSetJoin = (view: Raw, join: Join, waiting = 0) => getJoin(view) === join || spreadFor(view, join).length + waiting <= CLAUSES_MAX;

// The joiner's menu: the whole line joined "and" or "or".
export function setJoin(view: Raw, join: Join): Raw {
  if (getJoin(view) === join || !canSetJoin(view, join)) return view;
  return writeLine(view, join, spreadFor(view, join));
}

// Sorting or grouping from the page's top while the view is open.
export function setOrder(view: Raw, order: { sort?: string; group?: string }): Raw {
  return { ...view, ...order };
}

// The view's conditions in plain words, for the dialog that covers its
// chips: "Due date is Overdue, Today or Priority is Urgent and Tag contains
// weekend". The line's word between entries, a group's own inside it.
export function describeView(view: Raw, projects?: Map<string, string>): string {
  const word = (join: Join) => (join === 'any' ? ' or ' : ' and ');
  const said = listChipEntries(view).map((e) => e.chips.map(({ clause }) => describeClause(clause, projects)).join(word(e.join ?? 'any')));
  return said.length ? said.join(word(getJoin(view))) : 'All tasks';
}

const knownSort = (v: unknown) => (SORTS.some((s) => s.sort === v) ? (v as string) : undefined);
const knownGroup = (v: unknown) => (GROUPS.some((g) => g.group === v) ? (v as string) : undefined);

// The view as tasks.parseView is given it to change (`current`): its name,
// its filter without what this version can't read (`{ any }` for an "or"
// line), its sort and grouping.
export function getCurrent(view: Raw): Raw {
  // A between saved the other way round goes earliest first, as it's written.
  const known = (raw: unknown): unknown[] => {
    const clause = readClause(raw);
    return clause ? [clause.op === 'between' ? { ...(raw as Raw), values: clause.values } : raw] : [];
  };
  const entries = listEntries(view).flatMap((entry) => {
    const group = readGroupOf(entry);
    return group ? tidyEntry({ [group.join]: group.members.flatMap(known) }) : known(entry);
  });
  const sort = knownSort(view.sort);
  const group = knownGroup(view.group);
  const { filter } = writeLine({}, readLine(view).join, entries);
  return { name: nameOf(view) ?? '', filter, ...(sort ? { sort } : {}), ...(group ? { group } : {}) };
}

// A view the model wrote (tasks.parseView's `view`): its filter `{ all }`,
// or `{ any }` for an "or" line.
export type ParsedDraft = { name: string; filter: Raw; sort?: string; group?: string };

// The model's view as it's read: a name, a filter whose groups of one are
// their clause, and a sort and grouping only when known.
function readParsedDraft(raw: unknown): ParsedDraft | undefined {
  if (!isObject(raw)) return undefined;
  const filter = isObject(raw.filter) ? raw.filter : {};
  const { join, entries } = readFilter(filter);
  const tidy = writeLine({ filter }, join, entries.flatMap(tidyEntry)).filter as Raw;
  const sort = knownSort(raw.sort);
  const group = knownGroup(raw.group);
  return { name: typeof raw.name === 'string' ? raw.name : '', filter: tidy, ...(sort ? { sort } : {}), ...(group ? { group } : {}) };
}

// A change in words read: the filter the model wrote, with what this version
// couldn't read (and so never sent) put back after it; its sort and grouping
// when it gave them; its name when it gave one. Everything else on the view
// stays as it was.
export function takeChange(view: Raw, draft: ParsedDraft): Raw {
  const kept: unknown[] = [];
  const keptInGroups: unknown[] = [];
  for (const entry of listEntries(view)) {
    if (readClause(entry)) continue;
    if (!readGroupOf(entry)) {
      kept.push(entry);
      continue;
    }
    // Inside a group an unknown clause is ignored, as one on its own is:
    // back on its own it matches the same. A group in it stays in a group,
    // as on the line it would start to match.
    const members = listMembers(entry).filter((c) => !readClause(c));
    keptInGroups.push(...members.filter((c) => !readGroupOf(c)));
    const nested = members.filter((c) => readGroupOf(c));
    if (nested.length) kept.push(withMembers(entry, nested));
  }
  const line = readFilter(draft.filter);
  const filter = { ...(isObject(view.filter) ? view.filter : {}), ...draft.filter };
  const changed: Raw = writeLine({ ...view, filter }, line.join, [...line.entries, ...keptInGroups, ...kept]);
  delete changed.builtin;
  if (draft.sort) changed.sort = draft.sort;
  if (draft.group) changed.group = draft.group;
  const name = tidyName(draft.name);
  if (name) changed.name = name;
  return changed;
}

// A new view from a sentence read: the model's name (or "New view"), the
// sentence it came from, the model's filter, sort and grouping.
export function makeViewFromDraft(draft: ParsedDraft, said: string, id: string, list: unknown[]): Raw {
  return {
    id,
    name: tidyName(draft.name) ?? makeUniqueName('New view', list),
    prompt: clip(said, PROMPT_CHARS_MAX),
    filter: draft.filter,
    ...(draft.sort ? { sort: draft.sort } : {}),
    ...(draft.group ? { group: draft.group } : {}),
  };
}

// Pick filters by hand: an empty view called "New view" (or "New view 2").
export const makeEmptyView = (id: string, list: unknown[]): Raw => ({ id, name: makeUniqueName('New view', list), filter: { all: [] } });

// The list with the view `id` changed; the rest as they were.
export function updateView(list: unknown[], id: string, change: (view: Raw) => Raw): unknown[] {
  return list.map((v) => (isObject(v) && v.id === id ? change(v) : v));
}

// A rename; the list as it was when the name is empty or the same.
export function renameView(list: unknown[], id: string, name: string): unknown[] {
  const tidy = tidyName(name);
  const view = list.find((v) => idOf(v) === id);
  if (!tidy || !view || nameOf(view) === tidy) return list;
  return updateView(list, id, (v) => ({ ...v, name: tidy }));
}

export const deleteView = (list: unknown[], id: string) => list.filter((v) => idOf(v) !== id);

// A copy just after it, named "<name> copy", with a fresh id. A Tasks badge
// stays on the view it was on: one view holds each colour.
export function duplicateView(list: unknown[], id: string, copyId: string): unknown[] {
  const at = list.findIndex((v) => idOf(v) === id);
  if (at < 0 || list.length >= VIEWS_MAX) return list;
  const view = list[at] as Raw;
  const name = nameOf(view) ?? '';
  const copy: Raw = { ...view, id: copyId, name: tidyName(`${name} copy`) ?? name };
  delete copy.badge;
  delete copy.inbox;
  return [...list.slice(0, at + 1), copy, ...list.slice(at + 1)];
}

// The Tasks badge colours' names (docs/protocol/task-workspace.md, "The
// Tasks badge"), in the menu's order.
export const BADGE_LABELS: Record<BadgeColor, string> = { red: 'Red', amber: 'Amber', blue: 'Blue' };

// The colour a view holds; undefined for none, or one this version doesn't know.
export function getBadge(view: unknown): BadgeColor | undefined {
  const badge = isObject(view) ? view.badge : undefined;
  return BADGE_COLORS.find((c) => c === badge);
}

// The view holding a colour (the first, should two say so), by id and name.
export function findBadgeHolder(list: unknown[], color: BadgeColor): { id: string; name: string } | undefined {
  const view = list.find((v) => getBadge(v) === color && idOf(v) !== undefined);
  return view ? { id: idOf(view)!, name: nameOf(view) ?? '' } : undefined;
}

// The list with `color` on view `id` and off whichever view had it; no
// colour takes this view's off. A colour a newer app wrote on another view
// stays as it was. The list as it was when nothing changes.
export function setBadge(list: unknown[], id: string, color: BadgeColor | undefined): unknown[] {
  const target = list.find((v) => idOf(v) === id);
  if (!target || (getBadge(target) === color && !list.some((v) => idOf(v) !== id && color !== undefined && getBadge(v) === color))) return list;
  return list.map((v) => {
    if (!isObject(v)) return v;
    if (v.id === id) {
      const next: Raw = { ...v };
      if (color) next.badge = color;
      else delete next.badge;
      return next;
    }
    if (color && getBadge(v) === color) {
      const next: Raw = { ...v };
      delete next.badge;
      return next;
    }
    return v;
  });
}

// The list with `color` off whichever view holds it. The list as it was when
// none does.
export function clearBadge(list: unknown[], color: BadgeColor): unknown[] {
  const holder = findBadgeHolder(list, color);
  return holder ? setBadge(list, holder.id, undefined) : list;
}

// The same lists, key order aside: a list that came back from the backend
// is the one this page saved.
export function isSameList(a: unknown, b: unknown): boolean {
  return stableJson(a) === stableJson(b);
}

function stableJson(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  const entries = Object.entries(v as Raw)
    .filter(([, val]) => val !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, val]) => `${JSON.stringify(k)}:${stableJson(val)}`).join(',')}}`;
}

// The page's list and its one level of Undo: the list and the pick as they
// were before the last change, shown while the page shows `shownOn`, the
// pick that change left. `note` is the amber line a change in words left,
// for the view it's on. Every move is one of the three below.
export type ViewsEdit = {
  list: unknown[];
  undo?: { list: unknown[]; pick: string; shownOn: string };
  note?: { on: string; text: string };
};

// A change made from the page: saved at once, what was there kept for Undo,
// `show` picked, and the last amber line gone (or this one's in its place).
export function applyChange(edit: ViewsEdit, list: unknown[], pickBefore: string, show: string, note?: string): ViewsEdit {
  return { list, undo: { list: edit.list, pick: pickBefore, shownOn: show }, ...(note ? { note: { on: show, text: note } } : {}) };
}

// Undo: the list and the pick as they were, with nothing more to undo.
export function applyUndo(edit: ViewsEdit): { edit: ViewsEdit; pick: string } | undefined {
  return edit.undo ? { edit: { list: edit.undo.list }, pick: edit.undo.pick } : undefined;
}

// A list from elsewhere (the Mac's, or this one's put back after a refused
// save) replaces this one: Undo would put back a list that's been replaced.
export const adoptList = (list: unknown[]): ViewsEdit => ({ list });

// tasks.parseView's answer, read leniently: a field that can't be read is
// left out rather than failing the whole.
export type ParseReply = { view?: ParsedDraft; unused: string[]; reason?: string; changed?: boolean };

export function readParseReply(raw: unknown): ParseReply {
  let value = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      value = undefined;
    }
  }
  if (!isObject(value)) return { unused: [] };
  const view = readParsedDraft(value.view);
  const unused = Array.isArray(value.unused) ? value.unused.filter((u): u is string => typeof u === 'string') : [];
  return {
    ...(view ? { view } : {}),
    unused,
    ...(typeof value.reason === 'string' ? { reason: value.reason } : {}),
    ...(typeof value.changed === 'boolean' ? { changed: value.changed } : {}),
  };
}

// What the dialog does with an answer: use the view (with what couldn't be
// used, for the amber line under the chips), or stay up saying why, with
// Pick filters by hand when it was a new view.
export type Judged = { kind: 'use'; draft: ParsedDraft; note?: string } | { kind: 'stay'; note: string; byHand: boolean };

export const NEEDS_UPDATE = 'Your Mac’s Threadbear needs updating to read that.';
export const NEEDS_MAC = 'Your Mac’s Threadbear needs to be online to read sentences.';

// Why the Mac refused a sentence, in words for the dialog. One from before
// the date ops refuses the whole view it's given to change when a clause has
// one ("current.filter.all[0] is not a clause..."): it needs updating.
export function explainRefusal(note: string, current?: Raw): string {
  const dated = current && listChipEntries(current).some((e) => e.chips.some(({ clause }) => isDateOp(clause.op)));
  return dated && /\bcurrent\.filter\b/.test(note) ? NEEDS_UPDATE : note;
}

export const NO_ANSWER = 'Your Mac didn’t answer. It may be asleep, offline or need updating.';

export function judgeReply(reply: ParseReply, changing: boolean): Judged {
  // A runner from before changes in words reads one as a new view.
  if (changing && reply.changed !== true) return { kind: 'stay', note: 'Your Mac’s Threadbear needs updating to change a view in words.', byHand: false };
  const unused = reply.unused.map((u) => u.trim()).filter(Boolean);
  if (!reply.view) return { kind: 'stay', note: reply.reason?.trim() || 'Couldn’t read that. Add conditions by hand.', byHand: !changing };
  return { kind: 'use', draft: reply.view, ...(unused.length ? { note: `Couldn’t use: ${unused.join(', ')}` } : {}) };
}
