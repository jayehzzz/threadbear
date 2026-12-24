// tasks.parseView (docs/protocol/task-workspace.md, "Saved views (desktop)"):
// the owner says what a view of the Tasks page should show ("high priority
// with no due date"), and the model turns it into the view's filter once.
// The app filters by that from then on with no model. Opus, as the New task
// box's fields are filled (task-autofill.ts): starting the CLI is most of the
// wait either way, and it maps a misheard name onto the right project or tag
// where Haiku guesses. The answer is never trusted: every clause is checked
// against the contract's field table here, and anything off is dropped.
import type { Logger } from './log.ts';
import type { GenerateParams, ModelFailure, ModelResult } from './models/index.ts';
import { TASK_KINDS, TASK_PRIORITIES } from './project-task-limits.ts';
import { localDay, tagExamples, tagLines } from './task-autofill.ts';
import type { ProjectTask } from './project-tasks-store.ts';
import { VIEW_TEXT_MAX } from './task-view-limits.ts';
import { DATE_OPS, findDateRange, type DateOp } from './task-view-match.ts';

export { VIEW_TEXT_MAX };
const NAME_MAX = 40;
const CLAUSES_MAX = 12;
const GROUP_MAX = 6;
const VALUES_MAX = 20;
const VALUE_MAX = 200;
// Not in the contract: enough for the app's "Couldn't use: …" line.
const UNUSED_MAX = 8;
const UNUSED_ITEM_MAX = 120;
// The lists every task page has, besides the user's own.
const STANDARD_LISTS = ['Backlog', 'Up next', 'Ideas'];

const VIEW_SORTS = ['added', 'oldest', 'changed', 'priority', 'due'] as const;
const VIEW_GROUPS = ['none', 'status', 'project', 'priority'] as const;
const VIEW_OPS = ['is', 'isNot'] as const;
const RECENT = ['today', 'last7Days', 'last30Days'];

// The fields with a fixed set of values. list, project, tag and title are
// checked against what this runner has (readViewAnswer).
const FIXED_VALUES: Record<string, readonly string[]> = {
  status: ['todo', 'plainTodo', 'backlog', 'upNext', 'doing', 'waiting', 'done', 'dropped', 'needsYou'],
  priority: [...TASK_PRIORITIES, 'none'],
  due: ['overdue', 'today', 'tomorrow', 'thisWeek', 'next7Days', 'thisMonth', 'any', 'none'],
  kind: [...TASK_KINDS, 'none'],
  owner: ['you', 'agent', 'none'],
  addedBy: ['you', 'agent', 'librarian'],
  threads: ['any', 'none'],
  added: RECENT,
  changed: RECENT,
};

type ViewSort = (typeof VIEW_SORTS)[number];
type ViewGroup = (typeof VIEW_GROUPS)[number];
// A date op is only ever on due, with the days it takes (task-view-match.ts findDateRange).
type ViewClause = { field: string; op: (typeof VIEW_OPS)[number] | DateOp; values: string[] };
// How a filter or a group joins: "all" (and, every entry holds) or "any" (or, one is enough).
type Join = 'all' | 'any';
// A group of 2 to 6 clauses, joined its way: { any } holds when one does, { all } when every one does.
type ClauseGroup = { any: ViewClause[] } | { all: ViewClause[] };
// An entry of the filter: a clause, or a group.
type ViewEntry = ViewClause | ClauseGroup;
// { all } (and) is the filter as it was before or-joined ones; { any } (or)
// is written with no `all`, so an older reader shows everything rather than
// hiding tasks.
type ViewFilter = { all: ViewEntry[] } | { any: ViewEntry[] };
export type ParsedView = { name: string; filter: ViewFilter; sort?: ViewSort; group?: ViewGroup };
// changed: true on every answer to a request that carried `current`.
export type ParseViewResult = { view?: ParsedView; unused: string[]; reason?: string; changed?: true };

// What the model is told about this runner's tasks, and what its answer is
// checked against.
export type ViewContext = {
  projects: { id: string; title: string }[];
  lists: string[];
  tags: string[];
  tagExamples?: Record<string, string[]>;
};

export type ViewParseDeps = {
  generate?: (p: GenerateParams) => Promise<ModelResult<string>>;
  log: Logger;
  // Now: the model is told the local date, to work out the days people name.
  now(): number;
  // Read at each call: the live projects outside private folders, the list
  // names and tags in use, and a few titles for each tag (task-autofill.ts
  // tagExamples), private folders' left out.
  context(): ViewContext;
};

// What the model is told, from this runner's projects and tasks: a project
// in a private folder (isPrivate), and its tasks' titles, left out. The
// Mac's tasks.parseView and the website's parseView command (sync.ts) both
// read through here.
export function viewContext(projects: readonly { id: string; title: string }[], tasks: readonly ProjectTask[], isPrivate: (projectId: string) => boolean): ViewContext {
  return {
    projects: projects.filter((p) => !isPrivate(p.id)).map((p) => ({ id: p.id, title: p.title })),
    lists: listViewLists(tasks.map((t) => t.list)),
    tags: [...new Set(tasks.flatMap((t) => t.tags ?? []))].slice(0, 60),
    tagExamples: tagExamples(tasks, (t) => [t.projectId, ...(t.projectIds ?? [])].some(isPrivate)),
  };
}

const RULES = [
  'You turn what a person said into a saved view of their to-do list: a filter, and a name for it in a sidebar.',
  'They spoke it, so it can ramble, run on or mishear words: "hi priority no do date" means high priority with no due date. Read for what they meant.',
  '',
  'Reply with one JSON object and nothing else:',
  '{"name": "...", "filter": {"all": [{"field": "...", "op": "is", "values": ["..."]}]}, "sort": null, "group": null, "unused": []}',
  '',
  'The filter joins its entries one way: {"all": [...]} shows a task when every entry holds, {"any": [...]} when at least one does. Use "all" unless what they said is mostly "or".',
  'An entry is a clause, or a group of 2 to 6 clauses joined the other way: in "all", a group {"any": [clause, clause, ...]} holds when at least one of its clauses does; in "any", a group {"all": [clause, clause, ...]} holds when every one does. No group inside a group.',
  'A clause with op "is" holds when the task matches any of its values, one with "isNot" when it matches none of them.',
  'Fields, and the only values each takes:',
  '- status: upNext, plainTodo (to do, but not up next or backlog), backlog, todo (all three of those), doing (being worked on), waiting (waiting on something else), done, dropped. Also needsYou, a yes or no beside the status: it is the person\'s turn ("needs me", "waiting on me", "my turn").',
  '- list: a list name below, or none (on no list). Backlog and Up next are statuses, not lists.',
  '- priority: urgent, high, medium, low, none (no priority set).',
  '- due: overdue, today, tomorrow, thisWeek (Monday to Sunday of this week), next7Days (today and the six days after), thisMonth, any (has a due date), none (no due date).',
  '  due also takes days, with ops of its own in place of "is": {"field": "due", "op": "before", "values": ["YYYY-MM-DD"]}. on, before, after, onOrBefore and onOrAfter take exactly one day (before and after leave the day itself out); between takes exactly two, the first and the last, both counted: {"field": "due", "op": "between", "values": ["YYYY-MM-DD", "YYYY-MM-DD"]}. Work the days out from today\'s date below. A day never goes with "is" or "isNot", and no other field takes one.',
  '- project: a project id below, or none (in no project).',
  '- tag: a tag below, or none (no tags).',
  '- kind: feature, bug, chore, none.',
  '- owner: you (theirs to do), agent (an agent\'s to do), none.',
  '- addedBy: you, agent, librarian (the app\'s helper that tidies tasks).',
  '- threads: any (an agent thread is linked to it), none.',
  '- title: a word or phrase the title contains.',
  '- added, changed: today, last7Days, last30Days (when it was added, or last changed).',
  '',
  'How to read it:',
  '- Negation is op "isNot" or the value none, never left out: "no due date" is due is [none]; "no tags" is tag is [none]; "not in the backlog" is status isNot [backlog]; "not bugs" is kind isNot [bug].',
  '- Having one is isNot [none]: "has a priority" is priority isNot [none]; "in a project" is project isNot [none]; "tagged" (any tag) is tag isNot [none]. For due and threads it is is [any]: "has a due date" is due is [any]; "has a thread" is threads is [any].',
  '- Time since: "that I haven\'t touched in a month", "stale for a month" is changed isNot [last30Days]; "not changed this week" is changed isNot [last7Days]; "added in the last week" is added is [last7Days]. For added and changed, "this week" is last7Days and "this month" is last30Days.',
  '- "or" between values of one field is one clause with both: "overdue or due today" is due is [overdue, today].',
  '- "or" between conditions on different fields makes one group; everything else is joined by "and" at the top. "urgent tasks, so things due today or overdue or with the urgent priority flag" is all: [{"any": [due is [overdue, today], priority is [urgent]]}], nothing unused ("urgent tasks" names what the rest spells out). "overdue or urgent, but only weekend ones" is all: [{"any": [due is [overdue], priority is [urgent]]}, tag is [weekend]].',
  '- Mostly "or", a choice between whole conditions or "and"s of them: the filter is "any", and each "and" is a group {"all": [...]}. "tagged weekday, or urgent and up next" is any: [tag is [weekday], {"all": [priority is [urgent], status is [upNext]]}]. "urgent bugs or anything overdue" is any: [{"all": [priority is [urgent], kind is [bug]]}, due is [overdue]].',
  '- Only what this can\'t say goes in unused (groups never nest, so an "or" inside an "and" inside an "or" can\'t be said: keep the reading that covers most of it).',
  '- A priority level they name is that level alone: "high priority" is priority is [high], "urgent" is [urgent], "low priority" is [low]. Importance said without a level ("important", "the ones I care about most", "what matters") is priority is [urgent, high]. "high or above", "at least high" is [urgent, high].',
  '- When it is due, in this order. First the due words, for anything that moves on with today: "overdue", "due today", "due this week", "due soon" (next7Days), "this month".',
  '- Then a date op, for a day or a named stretch of the calendar they say: "before Christmas" is before 25 December; "after March" is after 31 March; "by the 10th", "no later than the 10th" is onOrBefore the 10th; "from the 5th" is onOrAfter the 5th; "due on the 5th" is on; "in January" is between 1 and 31 January; "between the 3rd and the 9th" is between those two. With no year or month said, it is the next one to come, today included, or for a stretch the one under way ("in December", said in December, is this one). There is no "not" for these, so turn it round: "not due before the 5th" is onOrAfter the 5th.',
  '- A stretch counted from today that no due word is ("in the next two weeks", "next week", "next month", "next quarter") goes in unused, never as days (they would be wrong tomorrow) and never as the nearest word.',
  '- Only due takes days: "added before 1 December", "changed since the 5th" goes in unused.',
  '- "or" with a date op in it is always a group, one clause each, even when both are due: "overdue or due in January" is all: [{"any": [due is [overdue], due between 1 and 31 January]}].',
  '- Projects, tags and lists: match by meaning and by sound, as names get misheard ("thread bare" is Threadbear). A project is its id, never its name. A tag fits when they name it or plainly mean the kind of task it is used for, judged by the tasks shown with it. Bugs, features and chores are kind.',
  '- A name or subject that is no project, tag or list here: a title clause only when it is a specific word to look for in titles; otherwise it goes in unused. Never make up a tag, list or project.',
  '- Finished work has no date of its own: "done this week", "finished today" is when it was last changed (changed is [last7Days], [today]), never due.',
  '- Status only when they ask about it. The app hides finished tasks by itself, so never add a clause to hide done or dropped ones: "open", "unfinished" and "to do" add nothing. "done", "finished", "completed" is status is [done]. "in progress", "under way", "started" is status is [doing, waiting]; "being worked on right now" is [doing].',
  '- "needs me", "waiting on me", "needs my answer" is status is [needsYou], and "doesn\'t need me" is status isNot [needsYou]; with a status it is a clause of its own, as values of one clause are an "or"; "mine", "assigned to me", "for me to do" is owner is [you].',
  '- "agents added", "from agents" is addedBy is [agent]; "I added", "my own" is addedBy is [you].',
  '',
  'sort: only when they ask for an order ("sorted by", "newest first", "by due date"): added (newest first), oldest (oldest first), changed (last changed first), priority (most important first) or due (soonest first). Else null.',
  'group: only when they ask to group or split by something ("grouped by project", "split by status"): status, project or priority. Else null.',
  'name: what to call the view in a sidebar: 2 to 4 words, sentence case (a capital for the first word and names only), no quotes, no full stop, never the words "tasks" or "view". Examples: "Urgent, no due date", "Weekend this week", "Stale from agents".',
  'unused: each part of what they said that no clause covers, in their own words and short ("sorted by size", "from Sam"). Put it here rather than guessing a clause or dropping it. Filler ("show me", "everything", "all the", "stuff", "things") is not a part. [] when every part is covered.',
  `At most ${CLAUSES_MAX} entries (a group counts as one), ${VALUES_MAX} values in a clause.`,
];

// Added after RULES when the request carries the open view (`current`).
const CHANGE_RULES = [
  'This time they are changing a view they already have. You are given that view as JSON and what they said. Reply with the whole view after the change, in the same JSON shape, with "sort" and "group" as the view has them unless they change those.',
  'Anything they didn\'t ask about stays exactly as it was: the same entries, values and order.',
  '- "also X", "and X too", "or X" adds a choice: another value when X is the same field and op as a clause already there; in an "all" filter, else a group {"any": [...]} joining the matching clause with the new one; in an "any" filter, else another entry. Now due is [overdue, today]; "also anything urgent" makes all: [{"any": [due is [overdue, today], priority is [urgent]]}]. Now due is [overdue]; "also due today" makes due is [overdue, today].',
  '- A due clause with a date op keeps just its own days, so "also X" never adds values to it, nor a day to due is [...]: it makes the group (in an "any" filter, another entry). Now due is [overdue]; "also anything due in January" makes all: [{"any": [due is [overdue], due between 1 and 31 January]}]. Another day for the one it has ("make it the 10th") changes its value.',
  '- "only X", "not X", "but no X" adds a clause that must also hold: "not in the backlog" adds status isNot [backlog]; "only ones with no due date" adds due is [none]. In an "any" filter of plain clauses that makes all: [{"any": [the clauses]}, X]; with groups, X goes into each group and each plain clause becomes a group {"all": [clause, X]}.',
  '- "make it any of these", "match any", "or instead of and" switch "all" to "any"; "match all of these", "and instead of or" switch back. A group that then joins the same way as the filter is spread into it, its clauses becoming entries. Now all: [tag is [weekday], priority is [urgent]]; "make it any of them" makes any: [tag is [weekday], priority is [urgent]].',
  '- "drop X", "without the X part", "forget X" takes out that clause or that value, or that clause from its group. Now due is [overdue, today]; "drop today" makes due is [overdue].',
  '- "sort by X", "group by X" set sort or group and leave the filter alone. "don\'t group it" is group "none"; "no particular order" is sort null.',
  '- The name stays exactly as it is unless they ask to rename it ("call it X", "rename to X").',
  '- Only when they plainly start over ("start again: X", "instead just show X") may the filter be replaced.',
  '- If nothing they said can be applied, reply with the view exactly as it was and every part in unused.',
];

// The model's instructions, with today's date (localDay) and this runner's
// projects, lists and tags.
// changing: the request carries the open view, so the change rules follow.
export function buildViewSystem(ctx: ViewContext, today: { iso: string; weekday: string }, changing = false): string {
  const projects = ctx.projects.length ? ['Projects (id: name):', ...ctx.projects.map((p) => `${p.id}: ${p.title}`)] : ['Projects: none.'];
  const tags = ctx.tags.length ? tagLines(ctx.tags, ctx.tagExamples ?? {}) : ['Tags: none.'];
  return [...RULES, ...(changing ? ['', ...CHANGE_RULES] : []), '', `Today is ${today.weekday} ${today.iso}.`, ...projects, `Lists: ${ctx.lists.join(', ')}`, ...tags].join('\n');
}

// The JSON object in a reply, fenced or not.
function parseObject(reply: string): Record<string, unknown> | undefined {
  const start = reply.indexOf('{');
  const end = reply.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;
  try {
    const v: unknown = JSON.parse(reply.slice(start, end + 1));
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

// A value as this runner knows it, or undefined when the field doesn't take it.
function readValue(field: string, raw: string, ctx: ViewContext, projectIds: ReadonlySet<string>): string | undefined {
  const v = raw.trim();
  if (!v || [...v].length > VALUE_MAX) return undefined;
  const fixed = FIXED_VALUES[field];
  if (fixed) return fixed.includes(v) ? v : undefined;
  switch (field) {
    case 'project':
      return v === 'none' || projectIds.has(v) ? v : undefined;
    case 'list':
      if (v.toLowerCase() === 'none') return 'none';
      return ctx.lists.find((l) => l.toLowerCase() === v.toLowerCase());
    case 'tag': {
      const tag = v.replace(/^#/, '').toLowerCase();
      if (tag === 'none') return 'none';
      return ctx.tags.find((t) => t.toLowerCase() === tag);
    }
    case 'title':
      return v;
    default:
      return undefined;
  }
}

function readClause(raw: unknown, ctx: ViewContext, projectIds: ReadonlySet<string>): ViewClause | undefined {
  if (!isRecord(raw)) return undefined;
  const { field, op, values } = raw;
  if (typeof field !== 'string' || !(field in FIXED_VALUES || ['project', 'list', 'tag', 'title'].includes(field))) return undefined;
  // A date op's days as they came: between may be one day twice, so nothing is deduplicated.
  if (findDateRange(field, op, values)) return { field, op: op as DateOp, values: [...(values as string[])] };
  if (typeof op !== 'string' || !(VIEW_OPS as readonly string[]).includes(op)) return undefined;
  if (!Array.isArray(values)) return undefined;
  const kept = [...new Set(values.filter((v): v is string => typeof v === 'string').map((v) => readValue(field, v, ctx, projectIds)).filter((v): v is string => v !== undefined))].slice(0, VALUES_MAX);
  return kept.length ? { field, op: op as (typeof VIEW_OPS)[number], values: kept } : undefined;
}

// A few words for the left bar: no quotes, no full stop, cut at a word.
function readName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  let name = raw.replace(/\s+/g, ' ').trim().replace(/^["'“‘]+|["'”’]+$/g, '').replace(/[.。]+$/, '').trim();
  // Counted in characters, as the saved list's limit is, so an emoji is never cut in half.
  const chars = [...name];
  if (chars.length > NAME_MAX) {
    const cut = chars.slice(0, NAME_MAX + 1).join('');
    const space = cut.lastIndexOf(' ');
    name = (space > 0 ? cut.slice(0, space) : chars.slice(0, NAME_MAX).join('')).replace(/[,;:\s]+$/, '');
  }
  return name || undefined;
}

// The sentence itself, as a name, when the model gave none it could use.
function nameFromText(text: string): string {
  const name = readName(text) ?? 'New view';
  return name.charAt(0).toUpperCase() + name.slice(1);
}

function readUnused(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const words = item.replace(/\s+/g, ' ').trim().slice(0, UNUSED_ITEM_MAX);
    if (words && !out.includes(words)) out.push(words);
    if (out.length >= UNUSED_MAX) break;
  }
  return out;
}

// The days of date ops that can't be read (29 February in a year with none),
// for `unused`: such a condition is dropped, and saying nothing would leave
// a view showing more than was asked for.
function listBadDays(entries: readonly unknown[]): string[] {
  const clauses = entries.filter(isRecord).flatMap((e) => ('field' in e ? [e] : readJoin(e).entries.filter(isRecord)));
  return clauses
    .filter((c) => c.field === 'due' && (DATE_OPS as readonly unknown[]).includes(c.op) && !findDateRange(c.field, c.op, c.values))
    .map((c) => (Array.isArray(c.values) ? c.values.filter((v) => typeof v === 'string' && v.trim()).join(' to ') : '') || 'the due date');
}

// A filter's or a group's entries and how they join: a non-empty `any`
// list whatever `all` holds (an older writer can leave "all": [] beside it),
// else `all`, missing or not a list being none.
function readJoin(raw: Record<string, unknown>): { join: Join; entries: unknown[] } {
  if (Array.isArray(raw.any) && raw.any.length) return { join: 'any', entries: raw.any };
  return { join: 'all', entries: Array.isArray(raw.all) ? raw.all : [] };
}

const entriesOf = (f: ViewFilter): ViewEntry[] => ('any' in f ? f.any : f.all);
const clausesOf = (e: ViewEntry): ViewClause[] => ('field' in e ? [e] : 'any' in e ? e.any : e.all);
const joinOf = (e: ViewFilter | ClauseGroup): Join => ('any' in e ? 'any' : 'all');

// A group: its clauses that hold up, capped, joined its way. One left is
// that clause, none is nothing; a group inside it doesn't hold up.
function readEntry(raw: unknown, ctx: ViewContext, projectIds: ReadonlySet<string>): ViewEntry | undefined {
  if (!isRecord(raw) || !('any' in raw || 'all' in raw) || 'field' in raw) return readClause(raw, ctx, projectIds);
  const { join, entries } = readJoin(raw);
  const clauses = entries.map((c) => readClause(c, ctx, projectIds)).filter((c): c is ViewClause => c !== undefined).slice(0, GROUP_MAX);
  if (clauses.length < 2) return clauses[0];
  return join === 'any' ? { any: clauses } : { all: clauses };
}

// between is written earliest first; its days are YYYY-MM-DD, so they sort as text.
const orderDays = (c: ViewClause): ViewClause => (c.op === 'between' ? { ...c, values: [...c.values].sort() } : c);
function orderEntry(e: ViewEntry): ViewEntry {
  if ('field' in e) return orderDays(e);
  return 'any' in e ? { any: e.any.map(orderDays) } : { all: e.all.map(orderDays) };
}

// A filter as written: between's days in order, a group joining the same way
// as the filter spread into it, 12 entries, and an "or" of one entry or none
// written as "and" (it is the same, and an older reader then shows it right).
function joinEntries(entries: readonly ViewEntry[], join: Join): ViewFilter {
  const ordered = entries.map(orderEntry);
  const spread = ordered.flatMap((e) => ('field' in e || joinOf(e) !== join ? [e] : clausesOf(e)));
  // Spreading never pushes conditions past the 12: a same-way group left as
  // it is matches the same, so keep the groups rather than cut any off.
  const out = (spread.length > CLAUSES_MAX && ordered.length <= CLAUSES_MAX ? ordered : spread).slice(0, CLAUSES_MAX);
  if (join === 'all') return { all: out };
  return out.length > 1 ? { any: out } : joinEntries(out, 'all');
}

const sameValues = (a: string[], b: unknown) => Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i]);
const sameClause = (a: ViewClause, b: unknown) => isRecord(b) && a.field === b.field && a.op === b.op && sameValues(a.values, b.values);

// tasks.parseView's `current`: the open view as the app holds it. Read with
// the same reader and limits as a view the model writes, but nothing may be
// dropped or changed by it: anything off is an error, never a guess. A
// project, list or tag it names is taken as it is, as one the runner no
// longer has in use may still be on a saved view. A string is the error.
export function readCurrentView(raw: unknown): ParsedView | string {
  if (!isRecord(raw)) return 'current must be a view: { name, filter, sort?, group? }.';
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!name || [...name].length > NAME_MAX) return `current.name must be 1 to ${NAME_MAX} characters.`;
  const filter = isRecord(raw.filter) ? raw.filter : undefined;
  // A non-empty `any` is the filter, with nothing but an empty `all` beside it.
  const or = Array.isArray(filter?.any) && filter.any.length > 0;
  const key = or ? 'any' : 'all';
  // An empty "or" is an empty filter, as an empty "and" is.
  const all = !or && filter?.all === undefined && Array.isArray(filter?.any) ? [] : filter?.[key];
  if (or && filter?.all !== undefined && !(Array.isArray(filter.all) && !filter.all.length)) return 'current.filter must have `all` or `any`, not both.';
  if (!Array.isArray(all) || all.length > CLAUSES_MAX) return `current.filter.${key} must be a list of up to ${CLAUSES_MAX} entries.`;
  // A group's clauses, as it came.
  const groupList = (e: unknown): unknown[] | undefined => (isRecord(e) && !('field' in e) ? (Array.isArray(e.any) ? e.any : Array.isArray(e.all) ? e.all : undefined) : undefined);
  // The project, list and tag values it names, as known ones.
  const clauses = all.flatMap((e: unknown) => groupList(e) ?? [e]).filter(isRecord);
  const named = (field: string) => clauses.filter((c) => c.field === field).flatMap((c) => (Array.isArray(c.values) ? c.values : [])).filter((v): v is string => typeof v === 'string');
  const ctx: ViewContext = { projects: [], lists: named('list'), tags: named('tag') };
  const projectIds = new Set(named('project'));
  const entries: ViewEntry[] = [];
  for (const [i, e] of all.entries()) {
    // Read back the same, or it was off: a bad field, op or value, a
    // repeated value, over 20 values, or a group not of 2 to 6 clauses.
    const read = readEntry(e, ctx, projectIds);
    const list = groupList(e);
    const holds = read && ('field' in read
      ? sameClause(read, e)
      : isRecord(e) && !('any' in e && 'all' in e) && list !== undefined && list.length === clausesOf(read).length && clausesOf(read).every((c, j) => sameClause(c, list[j])));
    if (!read || !holds) return `current.filter.${key}[${i}] is not a clause or group a view can hold.`;
    entries.push(read);
  }
  if (raw.sort != null && !(VIEW_SORTS as readonly unknown[]).includes(raw.sort)) return `current.sort must be one of ${VIEW_SORTS.join(', ')}.`;
  if (raw.group != null && !(VIEW_GROUPS as readonly unknown[]).includes(raw.group)) return `current.group must be one of ${VIEW_GROUPS.join(', ')}.`;
  return { name, filter: or ? { any: entries } : { all: entries }, ...(raw.sort != null ? { sort: raw.sort as ViewSort } : {}), ...(raw.group != null ? { group: raw.group as ViewGroup } : {}) };
}

// Two views the same to the app: no group is the same as group none, and a
// filter the same once written as an answer is (joinEntries).
function sameView(a: ParsedView, b: ParsedView): boolean {
  const key = (v: ParsedView) => JSON.stringify([v.name, joinEntries(entriesOf(v.filter), joinOf(v.filter)), v.sort ?? null, v.group && v.group !== 'none' ? v.group : null]);
  return key(a) === key(b);
}

// The values `current` names, added to what the model's answer is checked
// against, so a part of the view nobody asked about isn't dropped.
function widenContext(ctx: ViewContext, current: ParsedView): ViewContext {
  const values = (field: string) => entriesOf(current.filter).flatMap(clausesOf).filter((c) => c.field === field).flatMap((c) => c.values).filter((v) => v !== 'none');
  const projects = [...ctx.projects, ...values('project').filter((id) => !ctx.projects.some((p) => p.id === id)).map((id) => ({ id, title: id }))];
  const lists = [...ctx.lists, ...values('list').filter((l) => !ctx.lists.some((o) => o.toLowerCase() === l.toLowerCase()))];
  const tags = [...ctx.tags, ...values('tag').filter((t) => !ctx.tags.some((o) => o.toLowerCase() === t.toLowerCase()))];
  return { ...ctx, projects: [...new Map(projects.map((p) => [p.id, p])).values()], lists: [...new Set(lists)], tags: [...new Set(tags)] };
}

// The model's answer, checked field by field against the contract: only
// what holds up is kept. With `current` it is the whole view after the
// change: the name stays unless a new one is given, an empty filter is a
// view (every condition taken out), and the same view back is not read.
export function readViewAnswer(got: Record<string, unknown>, text: string, ctx: ViewContext, current?: ParsedView): ParseViewResult {
  const projectIds = new Set(ctx.projects.map((p) => p.id));
  const { join, entries } = readJoin(isRecord(got.filter) ? got.filter : {});
  const filter = joinEntries(entries.map((c) => readEntry(c, ctx, projectIds)).filter((c): c is ViewEntry => c !== undefined), join);
  const clauses = entriesOf(filter);
  const sort = (VIEW_SORTS as readonly unknown[]).includes(got.sort) ? (got.sort as ViewSort) : undefined;
  const group = (VIEW_GROUPS as readonly unknown[]).includes(got.group) ? (got.group as ViewGroup) : undefined;
  const unused = readUnused([...listBadDays(entries), ...(Array.isArray(got.unused) ? got.unused : [])]);
  if (current) {
    if (!isRecord(got.filter) || (entries.length && !clauses.length)) return { unused, reason: "Nothing in that could be made into a filter.", changed: true };
    const said = typeof got.name === 'string' ? got.name.trim() : '';
    const view: ParsedView = { name: said === current.name ? current.name : (readName(got.name) ?? current.name), filter, ...(sort ? { sort } : {}), ...(group ? { group } : {}) };
    if (sameView(view, current)) return { unused, reason: "That didn't change anything in this view.", changed: true };
    return { view, unused, changed: true };
  }
  if (!clauses.length && !sort && (!group || group === 'none')) return { unused, reason: "Nothing in that could be made into a filter." };
  const view: ParsedView = { name: readName(got.name) ?? nameFromText(text), filter, ...(sort ? { sort } : {}), ...(group ? { group } : {}) };
  return { view, unused };
}

const FAILURES: Record<ModelFailure, string> = {
  'no-pool': 'No model is set up on this runner to read that.',
  off: 'No model is set up on this runner to read that.',
  private: "The model can't be asked about a private folder.",
  'no-room': 'The model has no room right now. Try again in a while.',
  timeout: 'The model took too long to answer.',
  provider: "The model couldn't be reached.",
};

// tasks.parseView's answer for a sentence already checked for length.
// current: the open view (readCurrentView), to change rather than make anew.
export async function parseView(d: ViewParseDeps, text: string, current?: ParsedView): Promise<ParseViewResult> {
  const fail = (reason: string): ParseViewResult => ({ unused: [], reason, ...(current ? { changed: true as const } : {}) });
  if (!d.generate) return fail(FAILURES.off);
  const ctx = current ? widenContext(d.context(), current) : d.context();
  const system = buildViewSystem(ctx, localDay(d.now()), Boolean(current));
  const said = `They said: ${text.slice(0, VIEW_TEXT_MAX)}`;
  let res: ModelResult<string>;
  try {
    // waiting: the user is looking at the box until it answers.
    res = current
      ? await d.generate({ feature: 'task-views', strong: true, waiting: true, system, prompt: `The view now:\n${JSON.stringify(current)}\n\n${said}`, maxTokens: 1000 })
      : await d.generate({ feature: 'task-views', strong: true, waiting: true, system, prompt: said, maxTokens: 600 });
  } catch (err) {
    d.log.warn('task view not read', { reason: 'threw', error: String(err) });
    return fail(FAILURES.provider);
  }
  if (!res.ok) {
    d.log.info('task view not read', { reason: res.reason });
    return fail(FAILURES[res.reason] ?? FAILURES.provider);
  }
  const got = parseObject(res.value);
  if (!got) {
    d.log.info('task view not read', { reason: 'unreadable' });
    return fail("The model's answer couldn't be read.");
  }
  const out = readViewAnswer(got, text, ctx, current);
  // What it answered beside what was kept, so a dropped clause shows.
  d.log.info('task view read', { answered: got.filter ?? null, kept: out.view ? entriesOf(out.view.filter).length : 0, sort: out.view?.sort, group: out.view?.group, unused: out.unused.length, ...(current ? { changing: true } : {}) });
  return out;
}

// The list names a view can name: the standard ones and any in use.
export function listViewLists(inUse: readonly (string | undefined)[]): string[] {
  const out = [...STANDARD_LISTS];
  for (const l of inUse) if (l && !out.some((o) => o.toLowerCase() === l.toLowerCase())) out.push(l);
  return out;
}
