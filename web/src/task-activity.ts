// A task's activity read as sentences on a timeline, as the Mac's drawer
// (desktop/core/src/task_activity.rs): who did it (the model, for an agent),
// what they did with a verb, and a change and the comment the same turn left
// joined into one row. The runner writes a change as short parts joined by
// " · " (runner/src/task-activity.ts, listTaskChanges); this reads them back,
// so entries written before the model was recorded read the same way.
// shared/cases/task-activity-*.json are the cases every app runs.

export type Tone = `status:${'todo' | 'doing' | 'waiting' | 'done' | 'dropped'}` | `priority:${Priority}` | 'date' | 'plain';
type Priority = 'low' | 'medium' | 'high' | 'urgent';

// "moved this to" [Waiting] "from To do".
type Phrase = { verb: string; value?: string; tone?: Tone; rest?: string };

const STATES: Record<string, Tone> = {
  'To do': 'status:todo',
  'In progress': 'status:doing',
  Waiting: 'status:waiting',
  Done: 'status:done',
  Dropped: 'status:dropped',
};
const PRIORITIES: Priority[] = ['low', 'medium', 'high', 'urgent'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const capital = (w: string) => (w ? w[0]!.toUpperCase() + w.slice(1) : w);
const said = (verb: string): Phrase => ({ verb });
const valued = (verb: string, value: string, tone: Tone, was?: string): Phrase => ({ verb, value, tone, ...(was !== undefined ? { rest: `from ${was}` } : {}) });

// "2026-12-21" as "21 Dec"; anything else as it is.
function shortDate(date: string): string {
  const parts = date.split('-');
  const m = parts[1] ?? '';
  const d = parts.slice(2).join('-').slice(0, 2);
  const month = Number(m);
  if (parts.length < 3 || !/^\d+$/.test(m) || !/^\d+$/.test(d) || month < 1 || month > 12) return date;
  return `${Number(d)} ${MONTHS[month - 1]}`;
}

// A field change, "priority medium → high", in words.
function fieldChange(field: string, was: string, now: string): Phrase {
  const none = (v: string) => v === 'none';
  if (field === 'priority') {
    const a = PRIORITIES.indexOf(was as Priority);
    const b = PRIORITIES.indexOf(now as Priority);
    if (b < 0) return said('cleared the priority');
    const tone: Tone = `priority:${now as Priority}`;
    if (a < 0) return valued('set priority to', capital(now), tone);
    return valued(b > a ? 'raised priority to' : 'lowered priority to', capital(now), tone, capital(was));
  }
  if (field === 'due') {
    if (none(now)) return said('cleared the due date');
    if (none(was)) return valued('set the due date to', shortDate(now), 'date');
    return valued('moved the due date to', shortDate(now), 'date', shortDate(was));
  }
  if (field === 'list') {
    if (none(now)) return said(`took this off ${was}`);
    if (none(was)) return valued('put this in', now, 'plain');
    return valued('moved this to', now, 'plain', was);
  }
  if (none(now)) return said(`cleared the ${field}`);
  if (none(was)) return valued(`set the ${field} to`, now, 'plain');
  return valued(`changed the ${field} to`, now, 'plain', was);
}

// One part of a change's body in words. Anything it doesn't know keeps the
// runner's own wording.
function phrase(part: string): Phrase {
  if (part.startsWith('Created ')) return said('created this');
  const renamed = part.startsWith('Renamed “') ? part.slice('Renamed “'.length).split('” to “') : [];
  if (renamed.length >= 2) return said(`renamed this to “${renamed.slice(1).join('” to “').replace(/”+$/, '')}”`);
  const fixed: Record<string, string> = {
    'Linked thread': 'linked a thread',
    'Unlinked thread': 'unlinked a thread',
    'Changed description': 'edited the description',
    'Changed order': 'reordered this',
    'Changed parent': 'moved this under another task',
    // The librarian's, when told to in its box on the task.
    'Asked by you': 'as you asked',
  };
  if (fixed[part]) return said(fixed[part]);
  if (part.startsWith('Changed ')) return said(`changed the ${part.slice('Changed '.length)}`);
  const arrow = part.indexOf(' → ');
  if (part.startsWith('Owner ') && part.indexOf(' → ', 6) >= 0) {
    const at = part.indexOf(' → ', 6);
    const was = part.slice(6, at);
    const now = part.slice(at + 3);
    if (now === 'unassigned') return said('unassigned this');
    return valued('gave this to', now === 'agent' ? 'an agent' : now, 'plain', was);
  }
  if (arrow >= 0) {
    const was = part.slice(0, arrow);
    const now = part.slice(arrow + 3);
    if (STATES[was] && STATES[now]) return valued('moved this to', now, STATES[now]!, was);
    const space = was.indexOf(' ');
    if (space >= 0) {
      const field = was.slice(0, space);
      if (['priority', 'list', 'due', 'kind', 'type'].includes(field)) return fieldChange(field, was.slice(space + 1), now);
    }
  }
  return said(part ? part[0]!.toLowerCase() + part.slice(1) : part);
}

// A change's body as phrases, in the order the runner wrote them.
export function phrases(body: string): Phrase[] {
  return body
    .split(' · ')
    .map((p) => p.trim())
    .filter(Boolean)
    .map(phrase);
}

// "claude-opus-5-5" as "Opus 5.5", "gpt-6.2-sol" as "GPT-6.2-Sol", as the
// Mac's composer::model_title; an id it doesn't know as it is.
function modelTitle(model: string): string {
  const cap = (w: string) => (w ? w[0]!.toUpperCase() + w.slice(1).toLowerCase() : w);
  if (/^\p{L}+$/u.test(model)) return cap(model);
  if (model.toLowerCase().startsWith('gpt-')) return model.split('-').map((p, i) => (i === 0 ? p.toUpperCase() : cap(p))).join('-');
  const parts = model.split('-').filter(Boolean);
  if (parts[0] !== 'claude') return model;
  parts.shift();
  if (/^\d{8}$/.test(parts[parts.length - 1] ?? '')) parts.pop();
  const [family, ...version] = parts;
  if (!family || !version.length || !/^\p{L}+$/u.test(family) || !version.every((p) => /^\d+$/.test(p))) return model;
  return `${cap(family)} ${version.join('.')}`;
}

const PROVIDERS: Record<string, string> = { claude: 'Claude', codex: 'Codex', antigravity: 'Gemini', grok: 'Grok', opencode: 'OpenCode', cursor: 'Cursor' };

// Who made an entry: You, Librarian, the model for an agent that recorded
// one, its provider's name, or Agent for entries from before.
export function actor(by: string, provider?: string, model?: string): string {
  if (by === 'you') return 'You';
  if (by === 'librarian') return 'Librarian';
  if (model) return modelTitle(model);
  return PROVIDERS[provider ?? ''] ?? 'Agent';
}

type Entry = { kind: string; by: string; createdAt: string; threadId?: string };

// One row on the timeline: a change, a comment, or a change and the comment
// written with it (one tasks.update: the same time, author and thread),
// oldest first like the items.
export type Turn<T> = { change?: T; comment?: T };

export function turns<T extends Entry>(items: T[]): Turn<T>[] {
  const out: Turn<T>[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    if (item.kind === 'comment') {
      out.push({ comment: item });
      continue;
    }
    const next = items[i + 1];
    const joined = next && next.kind === 'comment' && next.by === item.by && next.createdAt === item.createdAt && (next.threadId ?? null) === (item.threadId ?? null);
    out.push(joined ? { change: item, comment: next } : { change: item });
    if (joined) i++;
  }
  return out;
}

// What a change that isn't a status move touched first, for its mark on the
// rail; undefined for a status move (drawn as its status mark).
export function changeMark(kind: string, body: string): 'plus' | 'flag' | 'calendar' | 'link' | 'tag' | 'pencil' | undefined {
  if (kind === 'created') return 'plus';
  const first = body.split(' · ')[0] ?? '';
  const [was, now] = first.split(' → ');
  if (was && now && STATES[was] && STATES[now]) return undefined;
  const word = first.split(' ')[0];
  if (word === 'priority') return 'flag';
  if (word === 'due') return 'calendar';
  if (word === 'Linked' || word === 'Unlinked') return 'link';
  if (first === 'Changed tags') return 'tag';
  return 'pencil';
}
