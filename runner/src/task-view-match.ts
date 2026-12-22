// Which tasks a saved view of the Tasks page shows (docs/protocol/task-workspace.md,
// "Saved views (desktop)"), for the badges the runner counts for the phones
// and the website (task-badge.ts taskBadges). The Mac's
// desktop/core/src/task_views.rs is the reference; this is the website's
// web/src/task-views.ts (matchesView) as it is, a copy since the runner and
// the website are separate packages, and every case in
// shared/cases/task-views.json runs through it too, so the copies can't drift.
//
// What this version can't read is ignored when matching: an entry that is
// neither a clause nor a group, a clause with a field or op it doesn't know,
// a clause or group inside a group, and a group with nothing it can read. A
// value it doesn't know matches nothing.
import type { ProjectTask } from './project-tasks-store.ts';

const FIELDS = ['status', 'list', 'priority', 'due', 'project', 'tag', 'kind', 'owner', 'addedBy', 'threads', 'title', 'added', 'changed'] as const;
type ViewField = (typeof FIELDS)[number];
type ViewClause = { field: ViewField; op: 'is' | 'isNot'; values: string[] };

// The status the list shows, worked out from the task's threads (task-badge.ts statusOf).
export type ShownStatus = 'needsYou' | 'doing' | 'waiting' | 'todo' | 'done' | 'dropped';

// How a filter or a group joins: "all" (and, every entry holds) or "any" (or, one is enough).
type Join = 'all' | 'any';

// A view as the matcher reads it: how its filter joins, and the entries as they came.
export type MatchView = { builtin?: string; filter: { join: Join; entries: unknown[] } };

// When matching happens: now, and the offset from UTC that turns a time into
// a local day, as the Mac's Clock.
export type ViewClock = { nowMs: number; offsetMinutes: number };

const DAY_MS = 86_400_000;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

// A filter's or a group's entries and how they join: a non-empty `any` list
// whatever `all` holds (an older writer can leave "all": [] beside it), else
// `all`. undefined when neither is a list.
function readJoin(raw: Record<string, unknown>): { join: Join; entries: unknown[] } | undefined {
  if (Array.isArray(raw.any) && raw.any.length) return { join: 'any', entries: raw.any };
  return Array.isArray(raw.all) ? { join: 'all', entries: raw.all } : undefined;
}

// A saved view's filter for matching, or undefined when the view can't be
// read (as the Mac's serde would refuse it).
export function readMatchView(raw: unknown): MatchView | undefined {
  if (!isObject(raw) || typeof raw.id !== 'string' || typeof raw.name !== 'string') return undefined;
  if (raw.builtin !== undefined && raw.builtin !== null && typeof raw.builtin !== 'string') return undefined;
  const filter = raw.filter === undefined ? {} : raw.filter;
  if (!isObject(filter)) return undefined;
  const read = readJoin(filter);
  if (read?.join !== 'any' && filter.all !== undefined && !Array.isArray(filter.all)) return undefined;
  return { ...(typeof raw.builtin === 'string' ? { builtin: raw.builtin } : {}), filter: read ?? { join: 'all', entries: [] } };
}

function readClause(entry: unknown): ViewClause | undefined {
  if (!isObject(entry)) return undefined;
  const { field, op, values } = entry;
  if (!FIELDS.includes(field as ViewField) || (op !== 'is' && op !== 'isNot')) return undefined;
  if (!Array.isArray(values) || !values.every((v) => typeof v === 'string')) return undefined;
  return { field: field as ViewField, op, values: values as string[] };
}

// A group's clauses, ignored ones (and groups inside it) left out, and how
// they join; undefined when the entry isn't a group. A clause comes first,
// as on the Mac.
function readGroup(entry: unknown): { join: Join; clauses: ViewClause[] } | undefined {
  if (!isObject(entry) || readClause(entry)) return undefined;
  const read = readJoin(entry);
  return read && { join: read.join, clauses: read.entries.map(readClause).filter((c) => c !== undefined) };
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

// Days since 1970-01-01, a month or day past its end rolling over.
function dayNumber(year: number, month: number, day: number): number {
  const at = new Date(0);
  at.setUTCFullYear(year, month - 1, day);
  return Math.floor(at.getTime() / DAY_MS);
}
const dayOfMs = (ms: number, clock: ViewClock) => Math.floor((ms + clock.offsetMinutes * 60_000) / DAY_MS);

// "YYYY-MM-DD" as a day number, undefined when it isn't a real day.
function findPlainDay(text: string): number | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!m) return undefined;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const day = dayNumber(y, mo, d);
  const at = new Date(day * DAY_MS);
  return at.getUTCFullYear() === y && at.getUTCMonth() === mo - 1 && at.getUTCDate() === d ? day : undefined;
}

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

// A protocol time in milliseconds, read as the Mac's parse_ms reads it: the
// first nineteen letters as UTC, up to three digits of a fraction, and any
// offset after that not looked at.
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

function matchesValue(field: ViewField, value: string, t: ProjectTask, status: ShownStatus, clock: ViewClock): boolean {
  const today = dayOfMs(clock.nowMs, clock);
  switch (field) {
    case 'status':
      return same(status, value);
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
      const monday = today - ((((today + 3) % 7) + 7) % 7);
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
      const by = (t.by as string | undefined) ?? 'you';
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

function holds(c: ViewClause, t: ProjectTask, status: ShownStatus, clock: ViewClock): boolean {
  const any = c.values.some((v) => matchesValue(c.field, v, t, status, clock));
  return c.op === 'is' ? any : !any;
}

// The retired Pressing view (`builtin: 'pressing'`), for a list from before
// the badges came from views: an open task that is urgent, overdue or due today.
function isPressing(t: ProjectTask, clock: ViewClock): boolean {
  if (t.state === 'done' || t.state === 'dropped') return false;
  if (t.priority === 'urgent') return true;
  const text = t.due?.trim();
  const day = text ? findDueDay(text, clock) : undefined;
  return day !== undefined && day <= dayOfMs(clock.nowMs, clock);
}

// Whether an entry holds, or undefined when it is ignored: a clause it
// can't read, and a group with no clause it can (its others joined its way).
function entryHolds(entry: unknown, t: ProjectTask, status: ShownStatus, clock: ViewClock): boolean | undefined {
  const clause = readClause(entry);
  if (clause) return holds(clause, t, status, clock);
  const group = readGroup(entry);
  if (!group?.clauses.length) return undefined;
  const one = (c: ViewClause) => holds(c, t, status, clock);
  return group.join === 'any' ? group.clauses.some(one) : group.clauses.every(one);
}

// Whether a task shows in a view: the entries it can read, joined the
// filter's way (every one, or one is enough). A filter with nothing it can
// read shows every task, whichever way it joins.
export function matchesView(view: MatchView, task: ProjectTask, status: ShownStatus, now: ViewClock): boolean {
  if (view.builtin !== undefined) return view.builtin === 'pressing' && isPressing(task, now);
  const known = view.filter.entries.map((e) => entryHolds(e, task, status, now)).filter((h) => h !== undefined);
  if (!known.length) return true;
  return view.filter.join === 'any' ? known.some(Boolean) : known.every(Boolean);
}

// This machine's clock for matching: now, and the local offset from UTC then.
export function getViewClock(nowMs: number): ViewClock {
  return { nowMs, offsetMinutes: -new Date(nowMs).getTimezoneOffset() || 0 };
}
