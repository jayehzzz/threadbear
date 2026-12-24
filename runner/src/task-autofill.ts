// Fills in a task saved from the New task box (tasks.create's autoFields,
// docs/protocol/projects.md, "Tasks"). The box saves at once with whatever
// Mike picked and everything he typed; the fields he left on automatic
// (a better title for long text, the list, priority, projects, tags, due
// date and kind) are filled here by Opus, in the background,
// taking as long as it takes. It only sets what the words give a reason
// for, and a field changed meanwhile, by Mike or an agent, stays. With
// runner.json's `tasks.alwaysDue`, a personal (unfiled) task always gets a
// due date, but not an idea (alwaysDueOn, weekendDue).
import type { Logger } from './log.ts';
import type { GenerateParams, ModelResult } from './models/index.ts';
import type { AutoField, ProjectTask, TaskEdit } from './project-tasks-store.ts';
import { TASK_KINDS, TASK_PRIORITIES, TASK_TITLE_MAX } from './project-task-limits.ts';
import { cleanTitle } from './runner/messages.ts';
import { listMemberships } from './task-activity.ts';

// The lists a task can be put on by the model: Up next and Ideas only when
// the words say so; Backlog is where it already is.
const AUTO_LISTS = ['Backlog', 'Up next', 'Ideas'] as const;
const TAGS_MAX = 3;
const TAG_MAX = 24;
const PROJECTS_MAX = 3;

const TITLE_RULES = [
  'title: 3 to 8 words saying what is to be done, starting with the verb when it is something to do.',
  '  Write it as a person would say it, keeping small words like "the". Keep names, numbers and specific things exactly as written.',
  '  Sentence case: a capital for the first word and for names only. No quotes, no full stop, no dashes, no emoji. Never mention tasks, titles or the person.',
];

const RULES: Record<Exclude<AutoField, 'title'>, string[]> = {
  list: [`list: "Up next" only when they say it's the next thing to do, "Ideas" when it's an idea or something to think about rather than to do, else null.`],
  priority: [`priority: one of ${TASK_PRIORITIES.join(', ')}, only when the words say how urgent or important it is ("urgent", "asap", "today", "when I get a chance"), else null.`],
  projects: ['projects: ids from the projects list below that the text is clearly about, by name or by subject, else []. Keep the current one unless the text clearly points elsewhere.'],
  // Haiku, told only "reuse a tag when one fits" (and "never guess"),
  // left "weekend" off a garage chore beside weekend errands; told this,
  // it put the person's own when-tags on 5 of 6 (18 Dec 2026, before this
  // moved to Opus).
  tags: [
    `tags: up to ${TAGS_MAX} short lowercase words, existing tags first.`,
    '  An existing tag below is shown with tasks that have it. Include it when this task is the same kind of task as those (the same part of the person\'s life, place, people or time of the week), even when the topic is different. Judging by those tasks is not guessing.',
    '  Then, if there is room, topic words for what it is about, reusing existing tags when one fits. Else [].',
  ],
  // A hedged time still counts: "probably next week" left it empty once,
  // while the same words without the hedge filled it.
  due: ['due: a date as YYYY-MM-DD when the words name a day, deadline or time to do it, even a hedged one ("today", "by Friday", "next week", "probably next week", "sometime in January"), worked out from today\'s date below, else null.'],
  kind: [`kind: one of ${TASK_KINDS.join(', ')} for work on something being built (a bug to fix, a feature to add, a chore to tidy), else null. Everyday errands are null.`],
};

// For a personal task with tasks.alwaysDue on (Mike, 19 Dec 2026: every open
// personal task gets a date, except parked ideas).
const ALWAYS_DUE = [
  'due: always a date as YYYY-MM-DD, worked out from today\'s date below. The day the words name, even a hedged one ("today", "by Friday", "next week"); else the soonest sensible day: today or tomorrow for a quick message, call or reply, the coming weekend for chores, errands and jobs at home.',
  '  null only when it is an idea or something to think about rather than to do.',
];

export type TaskFillDeps = {
  generate?: (p: GenerateParams) => Promise<ModelResult<string>>;
  find(id: string): ProjectTask | undefined;
  update(id: string, e: TaskEdit): ProjectTask;
  markAutoFilled(id: string, fields: AutoField[]): void;
  log: Logger;
  now(): number;
  // The live projects the model may put it in, and the tags already used.
  projects(): { id: string; title: string }[];
  tags(): string[];
  // A few titles of tasks with each tag, so the model learns what the
  // person's own tags mean ("weekend" is for chores at home) rather than
  // reading the word alone.
  tagExamples?(): Record<string, string[]>;
  // The folder the task's project works in, for the private-folder check.
  cwd?(task: ProjectTask): string | undefined;
  // runner.json's tasks.alwaysDue: a personal task always gets a due date.
  alwaysDue?(): boolean;
};

// The local date and its weekday, as the model is told today's.
export function localDay(ms: number | Date): { iso: string; weekday: string } {
  const d = new Date(ms);
  const iso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return { iso, weekday: d.toLocaleDateString('en-GB', { weekday: 'long' }) };
}

// The date a personal task gets when the words name none and the model
// gave none (tasks.alwaysDue), in local time: Monday to Friday the coming
// Saturday, Saturday the Sunday, Sunday the next Saturday.
export function weekendDue(ms: number): string {
  const d = new Date(ms);
  const day = d.getDay();
  // Built from the parts, so a clock change in between doesn't move the day.
  return localDay(new Date(d.getFullYear(), d.getMonth(), d.getDate() + (day === 6 ? 1 : 6 - day))).iso;
}

// Whether a task gets a date whatever the words say: due on automatic and
// empty, unfiled (a personal one: a project's tasks keep the plain rule),
// and the setting on.
function alwaysDueOn(d: TaskFillDeps, task: ProjectTask, fields: readonly AutoField[]): boolean {
  return fields.includes('due') && !task.due && !listMemberships(task).length && d.alwaysDue?.() === true;
}

// One line per tag, with up to TAG_EXAMPLES titles of tasks that have it.
const TAG_EXAMPLES = 3;
export function tagLines(tags: string[], examples: Record<string, string[]>): string[] {
  if (!tags.length) return [];
  if (!tags.some((t) => examples[t]?.length)) return ['Existing tags: ' + tags.join(', ')];
  return [
    'Existing tags, with tasks that have them:',
    ...tags.map((t) => {
      const seen = (examples[t] ?? []).slice(0, TAG_EXAMPLES).map((title) => JSON.stringify(title.slice(0, 80)));
      return seen.length ? `- ${t}: ${seen.join('; ')}` : `- ${t}`;
    }),
  ];
}

function system(fields: AutoField[], today: { iso: string; weekday: string }, projects: { id: string; title: string }[], tags: string[], examples: Record<string, string[]> = {}, alwaysDue = false): string {
  const rules = fields.flatMap((f) => (f === 'title' ? TITLE_RULES : f === 'due' && alwaysDue ? ALWAYS_DUE : RULES[f]));
  return [
    'You fill in a task in a to-do list from what the person typed. The text was often dictated, so it can ramble or mishear words.',
    'Reply with one JSON object and nothing else, with only these keys:',
    ...rules,
    `Leave a field null (or [] for lists) unless the text gives a reason for it. Never guess${alwaysDue ? ', except for due, as its rule says' : ''}.`,
    '',
    `Today is ${today.weekday} ${today.iso}.`,
    ...(fields.includes('projects') ? ['Projects (id: name):', ...projects.map((p) => `${p.id}: ${p.title}`)] : []),
    ...(fields.includes('tags') ? tagLines(tags, examples) : []),
  ].join('\n');
}

// The JSON object in a reply, fenced or not.
function parse(reply: string): Record<string, unknown> | undefined {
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

const DAY = 24 * 60 * 60 * 1000;
function validDue(v: unknown, todayIso: string): string | undefined {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return undefined;
  const at = Date.parse(v + 'T00:00:00Z');
  const today = Date.parse(todayIso + 'T00:00:00Z');
  if (!Number.isFinite(at) || new Date(at).toISOString().slice(0, 10) !== v) return undefined;
  // Not in the past, and not past two years out.
  return at >= today && at - today <= 731 * DAY ? v : undefined;
}

function validTags(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const tags = [...new Set(v.filter((t): t is string => typeof t === 'string').map((t) => t.trim().toLowerCase().replace(/^#/, '')).filter((t) => t && t.length <= TAG_MAX && /^[\p{L}\p{N}][\p{L}\p{N} _-]*$/u.test(t)))].slice(0, TAGS_MAX);
  return tags.length ? tags : undefined;
}

// What it filled in, or undefined when it left the task as it was.
export async function fillTask(d: TaskFillDeps, task: ProjectTask, wanted: readonly AutoField[]): Promise<AutoField[] | undefined> {
  // A short line is its own title already.
  const fields = wanted.filter((f) => f !== 'title' || Boolean(task.details?.trim()));
  // A title that's being rewritten is a rough cut of the details; one that
  // isn't is the person's own words, read with the details.
  const text = (fields.includes('title') ? (task.details ?? task.title) : [task.title, task.details?.trim()].filter(Boolean).join('\n\n')).trim();
  if (!text || !fields.length) return undefined;
  const today = localDay(d.now());
  const alwaysDue = alwaysDueOn(d, task, fields);
  const projects = fields.includes('projects') ? d.projects() : [];
  const current = task.projectIds?.length ? `\nCurrent projects: ${task.projectIds.join(', ')}` : '';
  // Opus, not Haiku (18 Dec 2026): as quick here, since starting the CLI
  // is most of the wait, and it puts a task in the project it's about
  // where Haiku kept whatever project the box guessed.
  const ask = async (): Promise<Record<string, unknown> | undefined> => {
    if (!d.generate) return undefined;
    let res: ModelResult<string>;
    try {
      res = await d.generate({ feature: 'task-titles', strong: true, cwd: d.cwd?.(task), system: system(fields, today, projects, d.tags().slice(0, 60), fields.includes('tags') ? d.tagExamples?.() : undefined, alwaysDue), prompt: `Text: ${text.slice(0, 4000)}${fields.includes('projects') ? current : ''}`, maxTokens: 400 });
    } catch (e) {
      // Only reached with alwaysDue's fallback to give: otherwise main.ts logs it.
      if (!alwaysDue) throw e;
      d.log.info('task fields kept', { taskId: task.id, reason: String(e) });
      return undefined;
    }
    if (!res.ok) {
      d.log.info('task fields kept', { taskId: task.id, reason: res.reason });
      return undefined;
    }
    const got = parse(res.value);
    if (!got) d.log.info('task fields kept', { taskId: task.id, reason: 'unreadable' });
    return got;
  };
  const answered = await ask();
  // No answer: a task that always gets a date still gets the fallback one.
  if (!answered && !alwaysDue) return undefined;
  const got = answered ?? {};
  // What it answered for each field but the title (which shows on the
  // task anyway), so a field left empty can be told apart from one dropped.
  if (answered) d.log.info('task fields answered', { taskId: task.id, fields, answer: Object.fromEntries(fields.filter((f) => f !== 'title').map((f) => [f, got[f] ?? null])) });
  const now = d.find(task.id);
  if (!now) return undefined;
  // Each field only while it's still as it was saved: one changed meanwhile
  // is whoever changed it's.
  const same = (f: AutoField): boolean => {
    switch (f) {
      case 'title': return now.title === task.title;
      case 'list': return now.list === task.list;
      case 'priority': return now.priority === task.priority;
      case 'projects': return JSON.stringify(now.projectIds ?? []) === JSON.stringify(task.projectIds ?? []);
      case 'tags': return JSON.stringify(now.tags ?? []) === JSON.stringify(task.tags ?? []);
      case 'due': return now.due === task.due;
      case 'kind': return now.kind === task.kind;
    }
  };
  const edit: TaskEdit = {};
  const filled: AutoField[] = [];
  for (const f of fields) {
    if (!same(f)) continue;
    const v = got[f];
    if (f === 'title' && typeof v === 'string') {
      const title = cleanTitle(v).replace(/\.$/, '');
      if (title && title.length <= TASK_TITLE_MAX && title !== now.title) edit.title = title;
    } else if (f === 'list' && typeof v === 'string' && (AUTO_LISTS as readonly string[]).includes(v) && v !== (now.list ?? 'Backlog')) {
      edit.list = v;
      filled.push(f);
    } else if (f === 'priority' && typeof v === 'string' && (TASK_PRIORITIES as readonly string[]).includes(v)) {
      edit.priority = v as TaskEdit['priority'];
      filled.push(f);
    } else if (f === 'kind' && typeof v === 'string' && (TASK_KINDS as readonly string[]).includes(v)) {
      edit.kind = v as TaskEdit['kind'];
      filled.push(f);
    } else if (f === 'due') {
      const due = validDue(v, today.iso);
      if (due) {
        edit.due = due;
        filled.push(f);
      }
    } else if (f === 'tags') {
      const tags = validTags(v);
      if (tags) {
        edit.tags = tags;
        filled.push(f);
      }
    } else if (f === 'projects' && Array.isArray(v)) {
      const known = new Set(projects.map((p) => p.id));
      const ids = [...new Set(v.filter((id): id is string => typeof id === 'string' && known.has(id)))].slice(0, PROJECTS_MAX);
      if (ids.length && JSON.stringify(ids) !== JSON.stringify(now.projectIds ?? [])) {
        edit.projectIds = ids;
        filled.push(f);
      }
    }
  }
  // A personal task the model gave no date: the coming weekend, unless it's
  // an idea (on Ideas, or being put there), was filed in a project, or
  // closed meanwhile, or someone set a date (same, above).
  if (alwaysDue && edit.due === undefined && same('due') && (edit.list ?? now.list) !== 'Ideas' && !edit.projectIds && !listMemberships(now).length && now.state !== 'done' && now.state !== 'dropped') {
    edit.due = weekendDue(d.now());
    filled.push('due');
    d.log.info('task due by default', { taskId: task.id, due: edit.due });
  }
  if (edit.title === undefined && !filled.length) return undefined;
  d.update(task.id, { ...edit, rev: now.rev, by: 'librarian' });
  if (filled.length) d.markAutoFilled(task.id, filled);
  return edit.title !== undefined ? ['title', ...filled] : filled;
}

// The titles of the most recently changed tasks with each tag (finished
// ones too, so a tag whose tasks are all done still has examples), for
// the model's tag lines. A task in a private folder's project lends none.
export function tagExamples(tasks: readonly ProjectTask[], isPrivate: (t: ProjectTask) => boolean, per = TAG_EXAMPLES): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const tagged = tasks.filter((t) => t.tags?.length);
  for (const t of tagged.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))) {
    if (isPrivate(t)) continue;
    for (const tag of t.tags ?? []) {
      const list = (out[tag] ??= []);
      if (list.length < per) list.push(t.title);
    }
  }
  return out;
}
