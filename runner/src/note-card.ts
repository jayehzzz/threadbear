// What a note row's pill shows on the phones and the website: its kind (icon
// and colour), the bold headline, the quieter words after it, and the facts
// its box lists (docs/protocol/moves.md, "Messages"). The desktop reads the
// same back from the note's sentence (desktop/core/src/reducer/note_view.rs,
// note_view); this is that, case for case, so the apps that only get the row
// draw what the Mac draws. Keep the two in step:
// shared/cases/note-cards.json runs every case through both.
//
// The Rust counts some lengths in bytes (a cut's last space, a session note's
// detail), and so does this, so a sentence with accents cuts the same.

type NoteCardKind = 'hibernate' | 'wake' | 'archive' | 'inbox' | 'schedule' | 'login' | 'folder' | 'outside' | 'saved' | 'model' | 'other';
const NOTE_CARD_KINDS: readonly NoteCardKind[] = ['hibernate', 'wake', 'archive', 'inbox', 'schedule', 'login', 'folder', 'outside', 'saved', 'model', 'other'];

export type NoteCard = {
  kind: NoteCardKind;
  // The amber pill.
  warning?: true;
  headline: string;
  // Already cut to DETAIL_CHARS and "…".
  detail?: string;
  facts?: { label: string; value: string }[];
  // What the box says, when it isn't the note's whole text: the sentence
  // alone, its other lines being the pill and the facts (API 165).
  full?: string;
};

// The Rust's NoteKind: those the apps don't draw a kind of their own for
// (worktree, patch, review, session, network) go as `other`, with the
// same words. `model` went as `other` before API 165 too.
type Kind = NoteCardKind | 'worktree' | 'patch' | 'review' | 'session' | 'network';
type Fact = { label: string; value: string };
type View = { kind: Kind; warning: boolean; headline: string; detail?: string; facts: Fact[]; full?: string };

// The longest detail a pill shows before cutting it with "…".
const DETAIL_CHARS = 56;
// A first clause longer than this isn't a headline.
const HEADLINE_CHARS = 36;

const bytes = (s: string) => Buffer.byteLength(s, 'utf8');
const chars = (s: string) => [...s].length;

// Rust's trim_start_matches / trim_end_matches with a string: every repeat.
function dropStart(s: string, p: string): string {
  while (p && s.startsWith(p)) s = s.slice(p.length);
  return s;
}
function dropEnd(s: string, p: string): string {
  while (p && s.endsWith(p)) s = s.slice(0, -p.length);
  return s;
}
// And with a set of characters.
function dropEndOf(s: string, set: string): string {
  let end = s.length;
  while (end > 0 && set.includes(s[end - 1]!)) end--;
  return s.slice(0, end);
}
function dropStartOf(s: string, set: string): string {
  let start = 0;
  while (start < s.length && set.includes(s[start]!)) start++;
  return s.slice(start);
}
const noDots = (s: string) => dropEnd(s, '.');

// Rust's split_once: around the first `sep`.
function splitOnce(s: string, sep: string): [string, string] | undefined {
  const at = s.indexOf(sep);
  return at < 0 ? undefined : [s.slice(0, at), s.slice(at + sep.length)];
}

function fact(label: string, value: string): Fact {
  return { label, value: noDots(value.trim()).trim() };
}

function clipNote(text: string, max: number): string {
  const t = noDots(text.trim()).trim();
  if (chars(t) <= max) return t;
  let cut = [...t].slice(0, max).join('');
  // Back to the last whole word, if there's one not too far back (the Rust
  // compares the space's byte offset with half the characters).
  const space = cut.lastIndexOf(' ');
  if (space >= 0 && bytes(cut.slice(0, space)) > Math.floor(max / 2)) cut = cut.slice(0, space);
  return `${dropEndOf(cut, ',;: ')}…`;
}

function firstLine(text: string): string {
  return (text.split('\n').find((l) => l.trim() !== '') ?? text).trim();
}

// `who` from place-notes.ts byWho: "by you" is "you".
function whoOf(by: string): string {
  return dropStart(by.trim(), 'by ');
}

// "A, or B at the latest" is [A, B].
function splitLatest(rest: string): [string, string | undefined] {
  const at = rest.indexOf(', or ');
  if (at >= 0) {
    const head = rest.slice(0, at);
    const tail = rest.slice(at + ', or '.length);
    if (tail.endsWith(' at the latest')) return [head, tail.slice(0, -' at the latest'.length)];
    const end = tail.indexOf(' at the latest');
    if (end >= 0) return [head, tail.slice(0, end)];
  }
  return [rest, undefined];
}

// Between the first pair of straight or curly quotes after `after`.
function quotedAfter(text: string, after: string): string | undefined {
  const start = text.indexOf(after);
  if (start < 0) return undefined;
  const rest = text.slice(start + after.length);
  const open = rest.search(/["“]/);
  if (open < 0) return undefined;
  const body = rest.slice(open + 1);
  const close = Math.max(body.lastIndexOf('"'), body.lastIndexOf('”'));
  return close < 0 ? undefined : body.slice(0, close);
}

function view(kind: Kind, warning: boolean, headline: string, detail?: string, facts: Fact[] = []): View {
  return { kind, warning, headline, ...(detail !== undefined && detail.trim() !== '' ? { detail: clipNote(detail, DETAIL_CHARS) } : {}), facts: facts.filter((f) => f.value !== '') };
}

/** The card a note's sentence shows as (note_view in the desktop). */
export function noteCard(text: string): NoteCard {
  const t = text.trim();
  const v = hibernate(t) ?? wake(t) ?? archive(t) ?? inbox(t) ?? login(t) ?? folder(t) ?? worktree(t) ?? patch(t) ?? review(t) ?? model(t) ?? session(t) ?? network(t) ?? outside(t) ?? saved(t) ?? started(t) ?? other(t);
  const kind = (NOTE_CARD_KINDS as readonly string[]).includes(v.kind) ? (v.kind as NoteCardKind) : 'other';
  return { kind, ...(v.warning ? { warning: true as const } : {}), headline: v.headline, ...(v.detail !== undefined ? { detail: v.detail } : {}), ...(v.facts.length ? { facts: v.facts } : {}), ...(v.full !== undefined && v.full !== t ? { full: v.full } : {}) };
}

function hibernate(t: string): View | undefined {
  // "Moved to Hibernating on <when>: nothing needs you, and a schedule brings
  // it back[ on <next>][ for "<title>"]." (place-notes.ts scheduledNote).
  if (t.startsWith('Moved to Hibernating')) {
    const rest = t.slice('Moved to Hibernating'.length);
    const title = quotedAfter(rest, ' for ');
    const at = rest.indexOf('brings it back on ');
    const next = at < 0 ? undefined : noDots(rest.slice(at + 'brings it back on '.length).split(' for "')[0]!);
    const facts: Fact[] = [];
    if (title !== undefined) facts.push(fact('Schedule', title));
    if (next !== undefined) facts.push(fact('Next run', next));
    return view('schedule', false, 'Hibernating', title !== undefined ? `until “${title}” runs` : 'until a schedule brings it back', facts);
  }
  if (t.startsWith('Not hibernated')) {
    const rest = t.slice('Not hibernated'.length);
    const why = splitOnce(rest, ': ')?.[1] ?? dropStartOf(rest, ',');
    return view('hibernate', true, 'Not hibernated', why);
  }
  // "Hibernated <by who> on <when>, until <until>[ or your Inbox empties]."
  if (t.startsWith('Hibernated ')) {
    const [by, rest] = splitOnce(t.slice('Hibernated '.length), ' on ') ?? [t.slice('Hibernated '.length), ''];
    // <when> has a comma of its own ("Tue 24 Nov, 3:32 pm"), so the until is
    // what follows ", until " when there is one. The Rust splits at the first
    // ", " and gets "3:32 pm, until …" (the "differs" in note-cards.json).
    const marked = rest.indexOf(', until ');
    const until = noDots(marked >= 0 ? rest.slice(marked + 2) : (splitOnce(rest, ', ')?.[1] ?? ''));
    return view('hibernate', false, 'Hibernated', until, [fact('By', whoOf(by)), fact('Until', dropStart(until, 'until '))]);
  }
  if (!t.startsWith('Hibernating until ')) return undefined;
  const rest = t.slice('Hibernating until '.length);
  // The sentence, then maybe ` The agent said "…".` or ` You said "…".`
  let head: string;
  let said: string | undefined;
  let saidBy = '';
  const agentAt = rest.indexOf('. The agent said ');
  const youAt = rest.indexOf('. You said ');
  if (agentAt >= 0) {
    head = rest.slice(0, agentAt);
    said = quotedAfter(rest.slice(agentAt), 'said ');
    saidBy = 'The agent said';
  } else if (youAt >= 0) {
    head = rest.slice(0, youAt);
    said = quotedAfter(rest.slice(youAt), 'said ');
    saidBy = 'You said';
  } else head = noDots(rest);
  const asked = head.endsWith(', as the agent was asked to');
  if (asked) head = head.slice(0, -', as the agent was asked to'.length);
  const [whenWords, latest] = splitLatest(head);
  const until = noDots(whenWords);
  const facts = [fact('Until', until)];
  if (latest !== undefined) facts.push(fact('At the latest', latest));
  if (asked || saidBy === 'The agent said') facts.push(fact('Asked by', 'the agent'));
  else if (saidBy === 'You said') facts.push(fact('Asked by', 'you'));
  if (said !== undefined) facts.push(fact(saidBy, said));
  return view('hibernate', false, 'Hibernating', `until ${until}`, facts);
}

function wake(t: string): View | undefined {
  if (t.startsWith('Woken ')) {
    const rest = t.slice('Woken '.length);
    const [by, when] = splitOnce(rest, ' on ') ?? [rest, ''];
    return view('wake', false, 'Woken', noDots(by), [fact('When', when)]);
  }
  if (!t.startsWith('Woke up')) return undefined;
  const rest = noDots(t.slice('Woke up'.length));
  const split = splitOnce(rest, ': ');
  const why = split?.[1];
  let away = dropStartOf((split ? split[0] : rest).trim(), ',').trim();
  const restart = away.endsWith('as the runner restarted');
  if (restart) away = dropEndOf(away.slice(0, -'as the runner restarted'.length), ', ');
  away = dropStart(dropStart(dropStart(away, 'after hibernating for '), 'after '), 'from hibernating').trim();
  const detail = why !== undefined ? why : restart ? 'the runner restarted' : away ? `after ${away}` : undefined;
  const facts: Fact[] = [];
  if (away) facts.push(fact('Away for', away));
  if (why !== undefined) facts.push(fact('Why', why));
  return view('wake', false, 'Woke up', detail, facts);
}

function archive(t: string): View | undefined {
  if (t.startsWith('Archived by Quiet inbox')) {
    const rest = t.slice('Archived by Quiet inbox'.length);
    const judged = rest.includes('Codex judged') ? 'Codex' : 'Opus';
    const why = splitOnce(rest, 'see it.')?.[1].trim() ?? '';
    const when = dropStart(rest, ' on ').split(': ')[0]!;
    return view('archive', false, 'Archived by Quiet inbox', 'nothing for you', [fact('When', when.trim()), fact('Judged by', judged), fact('Why', why)]);
  }
  if (t.startsWith('Archived quietly:')) return view('archive', false, 'Archived by Quiet inbox', 'nothing for you');
  if (t.startsWith('Archived, ')) {
    const detail = noDots(t.slice('Archived, '.length)).replaceAll('as the agent was asked to once it had finished', 'as the agent was asked');
    return view('archive', false, 'Archived', detail);
  }
  if (t.startsWith('Archived: ')) return view('archive', false, 'Archived', t.slice('Archived: '.length));
  if (t.startsWith('Archived ')) {
    const rest = t.slice('Archived '.length);
    const [by, after] = splitOnce(rest, ' on ') ?? [rest, ''];
    const [when, why] = splitOnce(after, ': ') ?? [after, ''];
    return view('archive', false, 'Archived', noDots(by), [fact('When', when), fact('Why', why)]);
  }
  if (t.startsWith('Back in the archive: ')) return view('archive', false, 'Back in the archive', t.slice('Back in the archive: '.length));
  return undefined;
}

function inbox(t: string): View | undefined {
  const prefix = t.startsWith('Brought back from the archive ') ? 'Brought back from the archive ' : t.startsWith('Brought back ') ? 'Brought back ' : undefined;
  if (prefix) {
    const rest = t.slice(prefix.length);
    const [by, after] = splitOnce(rest, ' on ') ?? [rest, ''];
    const [when, why] = splitOnce(after, ': ') ?? [after, ''];
    return view('inbox', false, 'Brought back', dropEndOf(by, ':.'), [fact('When', when), fact('Why', why)]);
  }
  if (t.startsWith('Back in the inbox')) {
    const rest = t.slice('Back in the inbox'.length);
    const [when, why] = splitOnce(dropStart(rest, ' on '), ': ') ?? [rest, ''];
    return view('inbox', false, 'Back in the inbox', why, [fact('When', when)]);
  }
  if (t.startsWith('Kept in the inbox, not archived: ')) return view('inbox', false, 'Kept in the inbox', t.slice('Kept in the inbox, not archived: '.length));
  return undefined;
}

// A usage limit's note (place-notes.ts outOfNote, stoppedOutOfNote): "Out
// of Claude: now on Gemini Neon." (or a pinned thread's "back Thu 2:36
// pm"), the sentence, "Model: A → B." (or "Login: …", or just where it is,
// "Model: A.") and "Claude back: <when>.", each on a line of its own.
function outOf(t: string): View | undefined {
  if (!t.startsWith('Out of ')) return undefined;
  const [head, ...rest] = t.split('\n').map((l) => l.trim()).filter(Boolean);
  const pill = splitOnce(noDots(head!), ': ');
  if (!pill) return undefined;
  let login = false;
  let changed = false;
  const facts: Fact[] = [];
  const said: string[] = [];
  for (const line of rest) {
    const change = /^(Model|Login): /.exec(line);
    const arrow = change && splitOnce(line.slice(change[0].length), ' → ');
    const back = splitOnce(line, ' back: ');
    if (change) {
      changed = true;
      login = change[1] === 'Login';
      if (arrow) facts.push(fact('From', arrow[0]), fact('To', arrow[1]));
      else facts.push(fact(change[1]!, line.slice(change[0].length)));
    } else if (back && chars(back[0]) <= HEADLINE_CHARS) facts.push(fact(`${back[0]} back`, back[1]));
    else said.push(line);
  }
  // Only the runner's: it always names the model or login ("Out of disk
  // space: ..." from anything else isn't a usage limit).
  if (!changed) return undefined;
  const v = view(login ? 'login' : 'model', true, pill[0], pill[1], facts);
  return { ...v, full: said.join('\n') };
}

function login(t: string): View | undefined {
  if (t.startsWith('Out of ')) return outOf(t);
  if (t.startsWith('Login changed by ') || t.startsWith('Model changed by ')) {
    const [head, rest] = splitOnce(firstLine(t), ' by ')!;
    const by = splitOnce(rest, ' on ');
    const at = by && splitOnce(by[1], ': ');
    const change = at && splitOnce(at[1], ' → ');
    if (!by || !at || !change) return undefined;
    const source = by[0];
    const pool = source === 'the pool';
    let who: string;
    if (pool) who = 'Pool';
    else if (source === 'this thread’s agent') who = 'This thread’s agent';
    else if (source === 'an agent' || source.startsWith('an agent in thread ')) who = source.replace(/^an agent/, 'Agent');
    else return undefined;
    const switched = view(head === 'Login changed' ? 'login' : 'model', false, head, pool ? 'by the pool' : 'by an agent', [
      fact('From', change[0]), fact('To', change[1]), fact('Who', who), fact('When', at[0]),
    ]);
    // The box says only the lines after the first: the facts say the rest.
    return { ...switched, full: splitOnce(t, '\n')?.[1]?.trim() ?? '' };
  }
  // "Moved to <login>: <old> hit its 5-hour limit, back at 6:10 pm."
  // (pools.ts moveLogin). Not a folder move ("Moved to <path>. The session
  // carries on there.") or the default folder's.
  if (t.startsWith('Moved to ')) {
    const rest = t.slice('Moved to '.length);
    if (rest.startsWith('Hibernating') || rest.startsWith('the default folder')) return undefined;
    const split = splitOnce(rest, ': ');
    if (!split) return undefined;
    const [to, explanation] = split;
    const [why, switched] = splitOnce(explanation, ' Switched by the pool on ') ?? [explanation, undefined];
    if (to.includes('/') || t.includes('The session carries on there')) return undefined;
    const hit = why.indexOf(' hit ');
    const from = hit >= 0 ? why.slice(0, hit) : '';
    const reasonAll = hit >= 0 ? why.slice(hit + 1) : why;
    const [reason, back] = splitOnce(reasonAll, ', back at ') ?? [reasonAll, undefined];
    const facts: Fact[] = [];
    if (from) facts.push(fact('From', from));
    facts.push(fact('To', to), fact('Why', reason));
    if (back !== undefined) facts.push(fact(`${from || 'Old login'} back`, back));
    if (switched) facts.push(fact('Who', 'Pool'), fact('When', switched));
    return view('login', false, 'Switched login', `now ${to}`, facts);
  }
  const carrying = t.indexOf(' Carrying on at ');
  if (carrying >= 0) {
    const whenAll = noDots(t.slice(carrying + ' Carrying on at '.length));
    const split = splitOnce(whenAll, ' when ');
    const when = split ? split[0] : whenAll;
    const who = split ? dropEnd(split[1], ' is back') : '';
    return view('login', true, 'Waiting for room', `until ${when}`, [fact('Carries on at', when), fact('Waiting for', who)]);
  }
  if (t.startsWith("Won't carry on by itself")) return view('login', false, 'Not carrying on', 'send a message when you want it to');
  if (t.startsWith("Claude refused this box's token")) return view('login', true, 'Token refused', 'carries on once a new one is set');
  return undefined;
}

function folder(t: string): View | undefined {
  if (t.startsWith('Moved to the default folder, ')) {
    const rest = t.slice('Moved to the default folder, '.length);
    const [to, why] = splitOnce(rest, ': ') ?? [rest, ''];
    return view('folder', true, 'Moved folder', why, [fact('Now in', to)]);
  }
  const moved = t.startsWith('Moved to ') ? t.slice('Moved to '.length) : '';
  if (moved.endsWith('. The session carries on there.')) {
    const path = moved.slice(0, -'. The session carries on there.'.length);
    const parts = dropEnd(path, '/').split('/');
    return view('folder', false, 'Moved folder', `to ${parts[parts.length - 1]}`, [fact('Folder', path)]);
  }
  return undefined;
}

function worktree(t: string): View | undefined {
  if (t.startsWith('Working in a worktree of its own at ')) {
    const split = splitOnce(t.slice('Working in a worktree of its own at '.length), ', on the branch ');
    if (!split) return undefined;
    const [path, rest] = split;
    const branch = noDots(splitOnce(rest, '. ')?.[0] ?? rest);
    return view('worktree', false, 'Own worktree', branch, [fact('Folder', path), fact('Branch', branch)]);
  }
  if (t.startsWith("Didn't run the worktree's setup (")) {
    const rest = t.slice("Didn't run the worktree's setup (".length);
    const [cmd, why] = splitOnce(rest, '): ') ?? [dropEnd(rest, ')'), ''];
    return view('worktree', true, 'Setup not run', cmd, [fact('Command', cmd), fact('Why', why)]);
  }
  if (t.startsWith("The worktree's setup") || t.startsWith("Couldn't find the worktree's patch")) return view('worktree', true, "Setup didn't run", 'run it yourself if the thread needs it');
  for (const p of ["Couldn't make a worktree for this thread: ", "Couldn't make a fresh worktree for this thread: "]) {
    if (t.startsWith(p)) return view('worktree', true, 'No worktree', t.slice(p.length));
  }
  if (t.startsWith("This thread's worktree at ")) {
    const split = splitOnce(t.slice("This thread's worktree at ".length), ' and its branch ');
    if (split) {
      const [path, rest] = split;
      const branch = splitOnce(rest, ' stay')?.[0] ?? rest;
      return view('worktree', false, 'Worktree kept', branch, [fact('Folder', path), fact('Branch', branch)]);
    }
    return view('worktree', false, 'Worktree torn down');
  }
  return undefined;
}

function patch(t: string): View | undefined {
  if (t.startsWith('Patch ')) {
    const split = splitOnce(t.slice('Patch '.length), ' ');
    if (!split) return undefined;
    const [id, rest] = split;
    const gives = rest.startsWith('added: ') ? rest.slice('added: '.length) : rest.startsWith('loads again: ') ? rest.slice('loads again: '.length) : undefined;
    if (gives !== undefined) return view('patch', false, rest.startsWith('added') ? 'Patch added' : 'Patch loads again', id, [fact('Patch', id), fact('Gives', gives)]);
    if (rest.startsWith("couldn't load: ")) return view('patch', true, "Patch didn't load", id, [fact('Patch', id), fact('Error', rest.slice("couldn't load: ".length))]);
    if (rest.startsWith("isn't loaded: ")) return view('patch', true, 'Patch not loaded', id, [fact('Patch', id), fact('Why', rest.slice("isn't loaded: ".length))]);
  }
  if (t.startsWith("Didn't run the hook \"")) {
    const rest = t.slice("Didn't run the hook \"".length);
    return view('patch', true, 'Hook not run', splitOnce(rest, '"')?.[0] ?? rest);
  }
  if (t.startsWith("Skipped this folder's Claude Code hooks") || t.startsWith("This folder's Claude Code hooks")) return view('patch', true, 'Folder settings skipped', 'hooks, commands and environment');
  return undefined;
}

function review(t: string): View | undefined {
  if (t.startsWith('Not reviewed: ')) return view('review', true, 'Not reviewed', t.slice('Not reviewed: '.length));
  if (t.startsWith('Allowed by the reviewer: ')) return view('review', false, 'Allowed by the reviewer', t.slice('Allowed by the reviewer: '.length));
  if (t.startsWith('The reviewer left this one for you: ')) return view('review', true, 'Left for you', t.slice('The reviewer left this one for you: '.length));
  return undefined;
}

function model(t: string): View | undefined {
  if (t.startsWith('Fast is unavailable') || t.startsWith('Claude reported that Fast was unavailable')) return view('model', false, 'Fast unavailable', 'usual speed');
  if (t.startsWith('Persistent mode is unavailable')) return view('model', false, 'Persistent unavailable', 'usual effort');
  let at = t.indexOf(' takes over from your next message');
  if (at >= 0) return view('model', false, 'Switching model', t.slice(0, at));
  if (t.startsWith('Stopped here so ')) {
    const rest = t.slice('Stopped here so '.length);
    return view('model', false, 'Switching model', rest.split(' can take over')[0]!);
  }
  const notPicked = " couldn't be picked, so this turn uses ";
  at = t.indexOf(notPicked);
  if (at >= 0) return view('model', true, 'Model not picked', `using ${noDots(t.slice(at + notPicked.length))}`);
  const notSet = " effort couldn't be set, so this turn uses ";
  at = t.indexOf(notSet);
  if (at >= 0) return view('model', true, 'Effort not set', `using ${noDots(t.slice(at + notSet.length))}`);
  at = t.indexOf(' from this turn on (was ');
  if (at >= 0) return view('model', false, 'CLI updated', t.slice(0, at));
  return undefined;
}

const SESSION: [start: string, headline: string, warning: boolean][] = [
  ['Compacted the conversation', 'Compacted the conversation', false],
  ['Resumed session', 'Resumed session', false],
  ['Cleared the conversation', 'Cleared', false],
  ["Couldn't resume the earlier session", 'New session', true],
  ["Couldn't compact the conversation", 'Not compacted', true],
  ['Runner restarted', 'Runner restarted', false],
  ['Stopped background work', 'Stopped background work', false],
  ["This thread's earlier messages are gone", 'Earlier messages gone', true],
  ["Told this thread's agent about a change to your standing instructions", 'Instructions changed', false],
];

function session(t: string): View | undefined {
  for (const [start, headline, warning] of SESSION) {
    if (!t.startsWith(start)) continue;
    const rest = dropStartOf(t.slice(start.length), ':.,').trim();
    return view('session', warning, headline, rest !== '' && bytes(rest) < 80 ? rest : undefined);
  }
  if (t.startsWith('Started a new session in ')) {
    const rest = t.slice('Started a new session in '.length);
    const [path, account] = splitOnce(rest, ' on ') ?? [rest, ''];
    return view('session', false, 'New session', noDots(account), [fact('Folder', path), fact('Login', account)]);
  }
  return undefined;
}

function network(t: string): View | undefined {
  if (t.startsWith('Lost the connection to the API')) return view('network', true, 'Lost the connection', "carries on once it's back");
  if (t.startsWith("Still can't reach the API")) return view('network', true, "Can't reach the API", 'send a message to carry on');
  return undefined;
}

function outside(t: string): View | undefined {
  if (t.startsWith('An email started this, so') || t.startsWith('Something from outside started this, so')) {
    return view('outside', false, t.startsWith('An email') ? 'Held after an email' : 'Held after outside content', t.includes('read-only') ? 'read-only until you write' : 'asks before sending');
  }
  if (t.startsWith("You've written here, so its agent is back") || t.startsWith('You switched to Full access, so ') || t.startsWith('You turned off holding threads after an email')) return view('outside', false, 'Hold lifted');
  return undefined;
}

function saved(t: string): View | undefined {
  return t.startsWith('Your stopped message') ? view('saved', false, 'Message saved', 'for your next send') : undefined;
}

// "Started a new thread from a follow-up: "<row>"." (threads.carryOn): which
// follow-up leads the quieter words, so two on a phone can be told apart.
function started(t: string): View | undefined {
  const lead = 'Started a new thread from a follow-up: ';
  return t.startsWith(lead) ? view('other', false, 'Started a new thread', quotedAfter(t, lead)) : undefined;
}

const WARNING_STARTS = ["Couldn't", "Didn't", 'Not ', "Can't", "Won't", 'Stopped this turn', "This thread's machine can't"];

// A sentence nothing above knows: its first clause as the headline when
// that's short ("Closed with this thread: …"), or else its first words.
function other(t: string): View {
  const line = firstLine(t);
  const warning = WARNING_STARTS.some((s) => line.startsWith(s));
  const split = splitOnce(line, ': ');
  if (split && chars(split[0]) <= HEADLINE_CHARS && !split[0].includes('"')) return view('other', warning, split[0], split[1]);
  const plain = noDots(line);
  if (chars(plain) <= HEADLINE_CHARS) return view('other', warning, plain);
  return { kind: 'other', warning, headline: clipNote(plain, DETAIL_CHARS), facts: [] };
}
