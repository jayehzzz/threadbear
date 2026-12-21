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
import { tagLines } from './task-autofill.ts';

export const VIEW_TEXT_MAX = 500;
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
  status: ['todo', 'doing', 'needsYou', 'waiting', 'done', 'dropped'],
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
type ViewClause = { field: string; op: (typeof VIEW_OPS)[number]; values: string[] };
// An entry of `all`: a clause, or a group that holds when one of its 2 to 6 clauses does.
type ViewEntry = ViewClause | { any: ViewClause[] };
type ParsedView = { name: string; filter: { all: ViewEntry[] }; sort?: ViewSort; group?: ViewGroup };
export type ParseViewResult = { view?: ParsedView; unused: string[]; reason?: string };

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
  // Read at each call: the live projects outside private folders, the list
  // names and tags in use, and a few titles for each tag (task-autofill.ts
  // tagExamples), private folders' left out.
  context(): ViewContext;
};

const RULES = [
  'You turn what a person said into a saved view of their to-do list: a filter, and a name for it in a sidebar.',
  'They spoke it, so it can ramble, run on or mishear words: "hi priority no do date" means high priority with no due date. Read for what they meant.',
  '',
  'Reply with one JSON object and nothing else:',
  '{"name": "...", "filter": {"all": [{"field": "...", "op": "is", "values": ["..."]}]}, "sort": null, "group": null, "unused": []}',
  '',
  'A task shows when every entry of "all" holds. An entry is a clause, or a group {"any": [clause, clause, ...]} of 2 to 6 clauses that holds when at least one of them does. No group inside a group.',
  'A clause with op "is" holds when the task matches any of its values, one with "isNot" when it matches none of them.',
  'Fields, and the only values each takes:',
  '- status: todo, doing (an agent is working on it), needsYou (waiting on the person: "needs me", "waiting on me", "my turn"), waiting (waiting on something else), done, dropped.',
  '- list: a list name below, or none (on no list).',
  '- priority: urgent, high, medium, low, none (no priority set).',
  '- due: overdue, today, tomorrow, thisWeek (Monday to Sunday of this week), next7Days (today and the six days after), thisMonth, any (has a due date), none (no due date).',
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
  '- Negation is op "isNot" or the value none, never left out: "no due date" is due is [none]; "no tags" is tag is [none]; "not in the backlog" is list isNot [Backlog]; "not bugs" is kind isNot [bug].',
  '- Time since: "that I haven\'t touched in a month", "stale for a month" is changed isNot [last30Days]; "not changed this week" is changed isNot [last7Days]; "added in the last week" is added is [last7Days]. For added and changed, "this week" is last7Days and "this month" is last30Days.',
  '- "or" between values of one field is one clause with both: "overdue or due today" is due is [overdue, today].',
  '- "or" between conditions on different fields makes one group; everything else is joined by "and" at the top. "urgent tasks, so things due today or overdue or with the urgent priority flag" is all: [{"any": [due is [overdue, today], priority is [urgent]]}], nothing unused ("urgent tasks" names what the rest spells out). "overdue or urgent, but only weekend ones" is all: [{"any": [due is [overdue], priority is [urgent]]}, tag is [weekend]].',
  '- Only what this can\'t say goes in unused (an "or" of whole "and"s, like "urgent bugs or anything overdue": keep the reading that covers most of it).',
  '- A priority level they name is that level alone: "high priority" is priority is [high], "urgent" is [urgent], "low priority" is [low]. Importance said without a level ("important", "the ones I care about most", "what matters") is priority is [urgent, high]. "high or above", "at least high" is [urgent, high].',
  '- Dates are only ever the words above, never a date. A time none of them can say ("next quarter", "after March") goes in unused.',
  '- Projects, tags and lists: match by meaning and by sound, as names get misheard ("thread bare" is Threadbear). A project is its id, never its name. A tag fits when they name it or plainly mean the kind of task it is used for, judged by the tasks shown with it. Bugs, features and chores are kind.',
  '- A name or subject that is no project, tag or list here: a title clause only when it is a specific word to look for in titles; otherwise it goes in unused. Never make up a tag, list or project.',
  '- Finished work has no date of its own: "done this week", "finished today" is when it was last changed (changed is [last7Days], [today]), never due.',
  '- Status only when they ask about it. The app hides finished tasks by itself, so never add a clause to hide done or dropped ones: "open", "unfinished" and "to do" add nothing. "done", "finished", "completed" is status is [done].',
  '- "needs me", "waiting on me", "needs my answer" is status is [needsYou]; "mine", "assigned to me", "for me to do" is owner is [you].',
  '- "agents added", "from agents" is addedBy is [agent]; "I added", "my own" is addedBy is [you].',
  '',
  'sort: only when they ask for an order ("sorted by", "newest first", "by due date"): added (newest first), oldest (oldest first), changed (last changed first), priority (most important first) or due (soonest first). Else null.',
  'group: only when they ask to group or split by something ("grouped by project", "split by status"): status, project or priority. Else null.',
  'name: what to call the view in a sidebar: 2 to 4 words, sentence case (a capital for the first word and names only), no quotes, no full stop, never the words "tasks" or "view". Examples: "Urgent, no due date", "Weekend this week", "Stale from agents".',
  'unused: each part of what they said that no clause covers, in their own words and short ("sorted by size", "from Sam"). Put it here rather than guessing a clause or dropping it. Filler ("show me", "everything", "all the", "stuff", "things") is not a part. [] when every part is covered.',
  `At most ${CLAUSES_MAX} clauses, ${VALUES_MAX} values each.`,
];

// The model's instructions, with this runner's projects, lists and tags.
export function buildViewSystem(ctx: ViewContext): string {
  const projects = ctx.projects.length ? ['Projects (id: name):', ...ctx.projects.map((p) => `${p.id}: ${p.title}`)] : ['Projects: none.'];
  const tags = ctx.tags.length ? tagLines(ctx.tags, ctx.tagExamples ?? {}) : ['Tags: none.'];
  return [...RULES, '', ...projects, `Lists: ${ctx.lists.join(', ')}`, ...tags].join('\n');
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
  if (!v || v.length > VALUE_MAX) return undefined;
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
  if (typeof op !== 'string' || !(VIEW_OPS as readonly string[]).includes(op)) return undefined;
  if (!Array.isArray(values)) return undefined;
  const kept = [...new Set(values.filter((v): v is string => typeof v === 'string').map((v) => readValue(field, v, ctx, projectIds)).filter((v): v is string => v !== undefined))].slice(0, VALUES_MAX);
  return kept.length ? { field, op: op as ViewClause['op'], values: kept } : undefined;
}

// A few words for the left bar: no quotes, no full stop, cut at a word.
function readName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  let name = raw.replace(/\s+/g, ' ').trim().replace(/^["'“‘]+|["'”’]+$/g, '').replace(/[.。]+$/, '').trim();
  if (name.length > NAME_MAX) {
    const cut = name.slice(0, NAME_MAX + 1);
    const space = cut.lastIndexOf(' ');
    name = (space > 0 ? cut.slice(0, space) : cut.slice(0, NAME_MAX)).replace(/[,;:\s]+$/, '');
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

// A group: its clauses that hold up, capped. One left is that clause, none
// is nothing.
function readEntry(raw: unknown, ctx: ViewContext, projectIds: ReadonlySet<string>): ViewEntry | undefined {
  if (!isRecord(raw) || !('any' in raw) || 'field' in raw) return readClause(raw, ctx, projectIds);
  const any = (Array.isArray(raw.any) ? raw.any : []).map((c) => readClause(c, ctx, projectIds)).filter((c): c is ViewClause => c !== undefined).slice(0, GROUP_MAX);
  return any.length > 1 ? { any } : any[0];
}

// The model's answer, checked field by field against the contract: only
// what holds up is kept.
export function readViewAnswer(got: Record<string, unknown>, text: string, ctx: ViewContext): ParseViewResult {
  const projectIds = new Set(ctx.projects.map((p) => p.id));
  const filter = isRecord(got.filter) ? got.filter : {};
  // A whole filter given as {"any": [...]} is that one group.
  const entries = Array.isArray(filter.all) && filter.all.length ? filter.all : Array.isArray(filter.any) ? [{ any: filter.any }] : [];
  const clauses = entries.map((c) => readEntry(c, ctx, projectIds)).filter((c): c is ViewEntry => c !== undefined).slice(0, CLAUSES_MAX);
  const sort = (VIEW_SORTS as readonly unknown[]).includes(got.sort) ? (got.sort as ViewSort) : undefined;
  const group = (VIEW_GROUPS as readonly unknown[]).includes(got.group) ? (got.group as ViewGroup) : undefined;
  const unused = readUnused(got.unused);
  if (!clauses.length && !sort && (!group || group === 'none')) return { unused, reason: "Nothing in that could be made into a filter." };
  const view: ParsedView = { name: readName(got.name) ?? nameFromText(text), filter: { all: clauses }, ...(sort ? { sort } : {}), ...(group ? { group } : {}) };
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
export async function parseView(d: ViewParseDeps, text: string): Promise<ParseViewResult> {
  if (!d.generate) return { unused: [], reason: FAILURES.off };
  const ctx = d.context();
  let res: ModelResult<string>;
  try {
    // waiting: the user is looking at the box until it answers.
    res = await d.generate({ feature: 'task-views', strong: true, waiting: true, system: buildViewSystem(ctx), prompt: `They said: ${text.slice(0, VIEW_TEXT_MAX)}`, maxTokens: 600 });
  } catch (err) {
    d.log.warn('task view not read', { reason: 'threw', error: String(err) });
    return { unused: [], reason: FAILURES.provider };
  }
  if (!res.ok) {
    d.log.info('task view not read', { reason: res.reason });
    return { unused: [], reason: FAILURES[res.reason] ?? FAILURES.provider };
  }
  const got = parseObject(res.value);
  if (!got) {
    d.log.info('task view not read', { reason: 'unreadable' });
    return { unused: [], reason: "The model's answer couldn't be read." };
  }
  const out = readViewAnswer(got, text, ctx);
  // What it answered beside what was kept, so a dropped clause shows.
  d.log.info('task view read', { answered: got.filter ?? null, kept: out.view?.filter.all.length ?? 0, sort: out.view?.sort, group: out.view?.group, unused: out.unused.length });
  return out;
}

// The list names a view can name: the standard ones and any in use.
export function listViewLists(inUse: readonly (string | undefined)[]): string[] {
  const out = [...STANDARD_LISTS];
  for (const l of inUse) if (l && !out.some((o) => o.toLowerCase() === l.toLowerCase())) out.push(l);
  return out;
}
