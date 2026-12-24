// A thread as the Mac and the iPhone show it once its turns are over: the
// message that started a turn, one "Worked for 2m 13s" line holding the
// work, then the reply. A port of the iPhone's Turns.fold
// (ios/ThreadbearKit/Sources/ThreadbearKit/Turns.swift); keep the two
// picking the same reply. Tests: node --test web/src/turns.test.ts
import type { MessageButton } from './reply-buttons';
import type { NoteCard } from './note-card';
import { wokenBy, type MailReply } from './woken-by.ts';

export type TurnMessage = {
  seq: number;
  // "note": the line a thread writes when its login runs out and it moves
  // to another or waits for room (backend API 79, asked for with `notes`).
  role: 'user' | 'assistant' | 'tool' | 'note';
  text: string;
  origin?: string;
  toolKind?: string;
  summary?: boolean;
  // A Plan first plan in full (API 72).
  plan?: boolean;
  // Go ahead or Send back, once the plan's card is answered (API 76).
  planDecision?: 'go' | 'revise';
  turn?: string;
  // On the first row of a turn the agent started by itself: the sub-agents
  // and jobs whose finishing woke it (API 33).
  wokeBy?: WokeTask[];
  // Why the runner sent its own message (origin "runner"), a few words:
  // "Codex answered" (API 98).
  wakeReason?: string;
  // The reply buttons its text links (API 59, reply-buttons.ts).
  buttons?: MessageButton[];
  // The asks answered by this user message (API 89).
  answers?: { action: string; answer: string }[];
  // A note's pill and box, read by the runner (note-card.ts). Older rows
  // and other runners' notes have only the sentence.
  noteCard?: NoteCard;
  // The thread a note's follow-up was started in (API 167): its pill opens it.
  startedThreadId?: string;
  // The email or message that woke the thread, on the runner's own message
  // or note about it (API 174): drawn as its sender's (woken-by.ts).
  reply?: MailReply;
  at: string;
};

type WokeTask = { kind: string; description: string };

// The wait before a turn the agent started by itself, or the runner's own
// message did with its reason: "6 min later · Mine the repo finished",
// "Moments later · Codex answered". The iPhone's TurnGap
// (ios/ThreadbearKit/Sources/ThreadbearKit/TurnGap.swift), from the Mac's.
export type TurnGap = { seq: number; from: string; to: string; wokeBy: WokeTask[]; runnerWake?: string };

export type Item<M extends TurnMessage = TurnMessage> =
  | { kind: 'message'; m: M }
  | { kind: 'tools'; items: M[] }
  | { kind: 'worked'; items: Item<M>[]; ms?: number; key: number }
  // The divider before a turn the agent woke up for (gapLabel).
  | { kind: 'gap'; gap: TurnGap }
  // A login's note: a quiet line of its own, never folded into the work.
  | { kind: 'note'; m: M }
  // The email or message that woke the thread, in place of the runner's
  // message or note that brought it.
  | { kind: 'reply'; m: M };

export function isNote(m: TurnMessage): boolean {
  return m.role === 'note';
}

// Whether a row is drawn as the message that woke the thread. Only the
// runner says who that was, never a message anyone sent.
function bringsReply(m: TurnMessage): boolean {
  return (m.role === 'note' || (m.role === 'user' && m.origin === 'runner')) && wokenBy(m.reply) !== undefined;
}

// How the note a follow-up started in a new thread leaves begins
// (runner/src/runner/new-threads.ts).
const STARTED = 'Started a new thread from a follow-up: "';

// Which of a done card's rows were started in a new thread, and which
// thread each is in, from the notes since the card. The Mac's
// started_note_row: the runner cuts a long row short with "...", and words
// that could be either of two rows name neither.
export function startedRows(next: readonly string[], messages: readonly TurnMessage[], card: number | undefined): Map<number, string> {
  const out = new Map<number, string>();
  for (const m of messages) {
    if (m.role !== 'note' || !m.startedThreadId || card === undefined || m.seq <= card) continue;
    if (!m.text.startsWith(STARTED) || !m.text.endsWith('".')) continue;
    const quoted = m.text.slice(STARTED.length, -2);
    // One ending in "..." may have been cut, or be a row's own words.
    const could = quoted.endsWith('...') && quoted.length > 3 ? next.flatMap((n, i) => (n.startsWith(quoted.slice(0, -3)) ? [i] : [])) : [next.indexOf(quoted)];
    const row = could.length === 1 ? could[0]! : -1;
    if (row >= 0) out.set(row, m.startedThreadId);
  }
  return out;
}

// Which message a Done card belongs to, for what's ticked, asked about or
// saved on it: the last that isn't a note. A note lands after the card
// without making a new one (Start it in a new thread's "started" note, a
// schedule's), so it mustn't clear the card's ticks. As the iPhone's
// Turns.doneCardSeq.
export function doneCardSeq(messages: readonly Pick<TurnMessage, 'seq' | 'role'>[]): number | undefined {
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i]!.role !== 'note') return messages[i]!.seq;
  return undefined;
}

// Whether a runner's message is a code-review delivery (structured,
// unstructured, or a review/panel put away before finishing), matching
// desktop/core's ReviewNote::is_review_message.
function isReviewMessage(m: TurnMessage): boolean {
  if (m.role !== 'user' || m.origin !== 'runner') return false;
  const text = m.text.trim();
  if (
    text.startsWith('A review panel checked the change you just made') ||
    text.startsWith('The review of your change (thread ') ||
    text.startsWith("The review panel's threads (")
  ) {
    return true;
  }
  const marker = ' reviewed the change you just made';
  const at = text.indexOf(marker);
  if (at <= 0 || at > 60 || text.slice(0, at).includes('\n')) return false;
  let rest = text.slice(at + marker.length);
  if (rest.startsWith(' (review round ')) {
    const close = rest.indexOf(')');
    if (close > 0) rest = rest.slice(close + 1);
  }
  return rest.startsWith(' (thread ');
}

function isReviewHibernateNote(m: TurnMessage): boolean {
  return m.role === 'note' && m.text.startsWith('Hibernating until "Review: ');
}

// Tool calls between two messages go together as one run.
function group<M extends TurnMessage>(messages: M[]): Item<M>[] {
  const out: Item<M>[] = [];
  for (const m of messages) {
    // Drawn as its sender's, where it came in (fold).
    if (bringsReply(m)) continue;
    const last = out.at(-1);
    if (m.role === 'note') {
      out.push({ kind: 'note', m });
    } else if (m.role === 'tool') {
      if (last?.kind === 'tools') last.items.push(m);
      else out.push({ kind: 'tools', items: [m] });
    } else out.push({ kind: 'message', m });
  }
  return out;
}

// A turn starts at a message from Mike, the phone, a schedule or another
// agent; one the runner sent (a restart, a resume) joins the turn before it.
export function startsTurn(m: TurnMessage): boolean {
  return m.role === 'user' && m.origin !== 'runner';
}

// Review-hibernation notes that have already been followed by a review
// delivery in the same finished stretch fold into `Worked for …` instead of
// staying out at top level (while one still waiting stays visible).
function foldedReviewNoteSeqs(messages: TurnMessage[], busy: boolean): Set<number> {
  const out = new Set<number>();
  const stretches: TurnMessage[][] = [[]];
  for (const m of messages) {
    if (startsTurn(m) && stretches.at(-1)!.length) stretches.push([]);
    stretches.at(-1)!.push(m);
  }
  stretches.forEach((stretch, idx) => {
    if (busy && idx === stretches.length - 1) return;
    for (let j = 0; j < stretch.length; j++) {
      const m = stretch[j]!;
      if (!isReviewHibernateNote(m)) continue;
      for (let k = j + 1; k < stretch.length; k++) {
        const next = stretch[k]!;
        if (isReviewMessage(next)) {
          out.add(m.seq);
          break;
        }
        if (isNote(next)) break;
      }
    }
  });
  return out;
}

// A thread's items, with each login's note where it happened: after what
// was on show before it and before the first reply after it. The notes are
// taken out first, so a turn folds and picks its reply as if they weren't
// there (nothing else here knows the role), as the Mac keeps them out of
// its line of work. `keepTurn`: a review turn that needs Mike or failed,
// whose reply stays visible rather than folding into `Worked for …`.
export function fold<M extends TurnMessage>(messages: M[], busy: boolean, keepTurn?: string): Item<M>[] {
  const foldedNotes = foldedReviewNoteSeqs(messages, busy);
  // The "Woke up" note just before the message that woke it goes, as on the
  // Mac: the message says it better.
  const said = new Set(messages.flatMap((m, i) => (isNote(m) && m.text.startsWith('Woke up') && messages[i + 1] && bringsReply(messages[i + 1]!) ? [m.seq] : [])));
  const notes = messages.filter((m) => bringsReply(m) || (isNote(m) && !foldedNotes.has(m.seq) && !said.has(m.seq)));
  const body = messages.filter((m) => !isNote(m) || foldedNotes.has(m.seq));
  if (!notes.length) return foldTurns(body, busy, keepTurn);
  const out = foldTurns(body, busy, keepTurn);
  for (const m of notes) {
    const after = out.findIndex((item) => (placedSeq(item) ?? -Infinity) > m.seq);
    const at = after < 0 ? out.length : after;
    if (bringsReply(m)) {
      // The message that started the work goes over it, with the notes from
      // before it, when the work is all from after.
      let k = at - 1;
      while (out[k]?.kind === 'note' || out[k]?.kind === 'reply') k -= 1;
      const above = out[k];
      if (above?.kind === 'worked' && startsAt(above) > m.seq) {
        out.splice(k, 1);
        out.splice(at - 1, 0, { kind: 'reply', m }, above);
        continue;
      }
    }
    out.splice(at, 0, { kind: bringsReply(m) ? 'reply' : 'note', m });
  }
  return out;
}

// The first row in a folded turn's work.
function startsAt(worked: Extract<Item, { kind: 'worked' }>): number {
  const first = worked.items[0];
  return (first && placedSeq(first)) ?? -Infinity;
}

// Where an item sits among the thread's rows, for placing a note. A turn's
// folded work has no place of its own: its line goes above the turn's
// replies whichever rows it holds, so a login that ran out before doing
// anything put the note above the limit's own words, by the work that came
// after (Codex's review, 13 Nov). The note goes by the messages instead.
function placedSeq(item: Item): number | undefined {
  if (item.kind === 'worked') return undefined;
  if (item.kind === 'gap') return item.gap.seq;
  if (item.kind === 'tools') return item.items[0]?.seq;
  return item.m.seq;
}

function foldTurns<M extends TurnMessage>(messages: M[], busy: boolean, keepTurn?: string): Item<M>[] {
  const turns: M[][] = [[]];
  for (const m of messages) {
    if (startsTurn(m) && turns.at(-1)!.length) turns.push([]);
    turns.at(-1)!.push(m);
  }
  const out: Item<M>[] = [];
  turns.forEach((turn, i) => {
    if (!turn.length) return;
    const starter = startsTurn(turn[0]!) ? turn[0]! : undefined;
    const body = starter ? turn.slice(1) : turn;
    if (starter) out.push({ kind: 'message', m: starter });
    // The turn still going shows its work as it comes.
    if (busy && i === turns.length - 1) {
      out.push(...shownWhole(body));
      return;
    }
    // A plan stays out of the fold wherever it is in the turn, as on the
    // phone: it's what Go ahead approves, and a sent-back one is what Mike
    // asked to change. If the next stretch starts with Mike's answers to an
    // asks card, keep the last turn of this stretch visible too.
    const nextAnswered = Boolean(turns[i + 1]?.[0]?.answers?.length);
    const keepTurns = new Set<string>();
    if (keepTurn) keepTurns.add(keepTurn);
    if (nextAnswered) {
      const lastTurn = [...body].reverse().find((m) => m.turn !== undefined)?.turn;
      if (lastTurn) keepTurns.add(lastTurn);
    }
    const { shown: replyOnly, foldedReviewEnds } = pickReplies(body, keepTurns);
    const reply = replyOnly.length ? [...new Set([...replyOnly, ...body.flatMap((m, j) => (m.plan ? [j] : []))])] : [];
    if (!reply.length) {
      out.push(...shownWhole(body));
      return;
    }
    const keep = new Set(reply);
    const folded = body.filter((_, j) => !keep.has(j));
    // Nothing to fold (a quick answer, no tools): just the reply.
    const work = group(folded);
    if (work.length && folded.some((m) => m.role === 'tool' || m.role === 'assistant' || isReviewMessage(m))) {
      const end = Date.parse(body[Math.max(...reply, ...foldedReviewEnds)]!.at);
      const ms = starter ? end - Date.parse(starter.at) : undefined;
      out.push({ kind: 'worked', items: work, ms, key: placedSeq(work[0]!) ?? folded[0]!.seq });
    } else out.push(...work);
    // A wait between two of the replies gets its divider before the reply after it.
    const walls = dividers(body, new Set(reply));
    const placed = new Set<number>();
    for (const j of [...reply].sort((a, b) => a - b)) {
      const k = Math.max(-1, ...[...walls.keys()].filter((w) => w <= j));
      if (k >= 0 && !placed.has(k)) {
        placed.add(k);
        out.push({ kind: 'gap', gap: walls.get(k)! });
      }
      out.push({ kind: 'message', m: body[j]! });
    }
  });
  return out;
}

// A stretch shown as it is, every row, with a divider before each turn the
// agent woke up for.
function shownWhole<M extends TurnMessage>(body: M[]): Item<M>[] {
  const walls = dividers(body, new Set(body.keys()));
  const out: Item<M>[] = [];
  let start = 0;
  for (const k of [...walls.keys()].sort((a, b) => a - b)) {
    out.push(...group(body.slice(start, k)), { kind: 'gap', gap: walls.get(k)! });
    start = k;
  }
  return [...out, ...group(body.slice(start))];
}

// Why the runner sent this message of its own, when it says.
function runnerWake(m: TurnMessage): string | undefined {
  if (m.role !== 'user' || m.origin !== 'runner') return undefined;
  return m.wakeReason?.trim() || undefined;
}

// The wait before each turn in a stretch the agent started by itself (no
// message starts it), or the runner's own message did with its reason (API
// 98), by the index of its first row: from the row before to that one. Rows
// from before API 26 have no turn, so there are none.
function waits(body: TurnMessage[]): Map<number, TurnGap> {
  const out = new Map<number, TurnGap>();
  let i = 1;
  while (i < body.length) {
    const m = body[i]!;
    const why = runnerWake(m);
    if (m.turn === undefined || m.turn === body[i - 1]!.turn || (m.role === 'user' && !why)) {
      i++;
      continue;
    }
    let end = i + 1;
    while (end < body.length && body[end]!.turn === m.turn && body[end]!.role !== 'user') end++;
    const woke = body.slice(i, end).find((r) => r.wokeBy)?.wokeBy ?? [];
    out.set(i, { seq: m.seq, from: body[i - 1]!.at, to: m.at, wokeBy: woke, ...(why ? { runnerWake: why } : {}) });
    i = end;
  }
  return out;
}

// The waits that get a divider, as the Mac picks them: only one with
// something shown above and below it. Waits with nothing shown between
// them are one divider, from the first one's start to the last one's end.
function dividers(body: TurnMessage[], shown: Set<number>): Map<number, TurnGap> {
  const gaps = waits(body);
  const out = new Map<number, TurnGap>();
  let shownBefore = false;
  let waiting: [number, TurnGap] | undefined;
  for (let k = 0; k < body.length; k++) {
    const gap = gaps.get(k);
    if (gap && shownBefore) {
      const earlier = waiting?.[1];
      const runner = gap.runnerWake ?? earlier?.runnerWake;
      waiting = earlier ? [k, { seq: gap.seq, from: earlier.from, to: gap.to, wokeBy: [...earlier.wokeBy, ...gap.wokeBy], ...(runner ? { runnerWake: runner } : {}) }] : [k, gap];
    }
    if (!shown.has(k) || body[k]!.role === 'user') continue;
    if (waiting) out.set(waiting[0], waiting[1]);
    waiting = undefined;
    shownBefore = true;
  }
  return out;
}

// "6 min later · Mine the repo finished", as the Mac says it.
export function gapLabel(gap: TurnGap): string {
  const { time, cause } = gapParts(gap);
  return cause ? `${time} · ${cause}` : time;
}

// The wait and what ended it, apart: "6 min later" and "Mine the repo finished".
export function gapParts(gap: TurnGap): { time: string; cause?: string } {
  // A time that won't parse is no time at all, as on the Mac, never "NaN days" (Gemini's review).
  const span = Date.parse(gap.to) - Date.parse(gap.from);
  const time = later(Number.isFinite(span) ? Math.max(0, span) / 1000 : 0);
  const cause = gap.runnerWake?.trim() || wakeCause(gap.wokeBy);
  return cause ? { time, cause } : { time };
}

function later(interval: number): string {
  const seconds = Math.round(interval);
  if (seconds < 60) return seconds < 2 ? 'Moments later' : `${seconds}s later`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min later`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours < 24) return rest === 0 ? `${hours} h later` : `${hours} h ${rest} min later`;
  const days = Math.floor(hours / 24);
  return days === 1 ? 'A day later' : `${days} days later`;
}

// Sub-agents are named over the shells they ran, as on the Mac.
function wakeCause(tasks: WokeTask[]): string | undefined {
  if (!tasks.length) return undefined;
  const agents = tasks.filter((t) => t.kind === 'agent');
  const shown = agents.length ? agents : tasks;
  const names = shown.map((t) => t.description.trim()).filter(Boolean);
  const noun = agents.length ? 'sub-agent' : 'background job';
  if (!names.length) return shown.length === 1 ? `A ${noun} finished` : `${shown.length} ${noun}s finished`;
  if (names.length === 1 && shown.length === 1) return `${names[0]} finished`;
  if (names.length === 2 && shown.length === 2) return `${names[0]} and ${names[1]} finished`;
  return `${names[0]} and ${shown.length - 1} more finished`;
}

// Which of a finished stretch's messages are its replies, as the Mac picks
// them: each turn has its own, so one the runner or the CLI started doesn't
// fold away the answer before it, unless a summary covers them. A summary
// from a wake-up doesn't. Quiet code-review rounds fold into `Worked for …`
// behind the reply they reviewed (Mike, 30 Nov 2026).
function pickReplies(body: TurnMessage[], keepTurns: ReadonlySet<string>): { shown: number[]; foldedReviewEnds: number[] } {
  const turns: [number, number][] = [];
  let start = 0;
  for (let i = 1; i < body.length; i++) {
    const newTurn = body[i]!.turn !== undefined && body[i]!.turn !== body[i - 1]!.turn;
    if (body[i]!.role === 'user' || newTurn) {
      turns.push([start, i]);
      start = i;
    }
  }
  if (body.length) turns.push([start, body.length]);
  const isFoldedReview = ([a, b]: [number, number]): boolean => {
    if (!isReviewMessage(body[a]!)) return false;
    const slice = body.slice(a, b);
    if (slice.some((m) => m.plan)) return false;
    if (keepTurns.size && slice.some((m) => m.turn !== undefined && keepTurns.has(m.turn))) return false;
    return true;
  };
  const run = (subset: [number, number][]): number[] => {
    let covers = -1;
    subset.forEach(([a, b], k) => {
      const wakeUp = a > 0 && body[a]!.role !== 'user';
      if (!wakeUp && body.slice(a, b).some((m) => m.role === 'assistant' && m.summary)) covers = k;
    });
    return subset.slice(Math.max(0, covers)).flatMap(([a, b]) => replyIndexes(body.slice(a, b)).map((j) => j + a));
  };
  const kept = turns.filter((t) => !isFoldedReview(t));
  const folded = turns.filter(isFoldedReview);
  if (folded.length) {
    const shown = run(kept);
    if (shown.length) {
      const foldedReviewEnds = folded.flatMap(([a, b]) => replyIndexes(body.slice(a, b)).map((j) => j + a));
      return { shown, foldedReviewEnds };
    }
  }
  return { shown: run(turns), foldedReviewEnds: [] };
}

// A finished turn's reply: the messages after its last step (and before
// the summary) when they say more than the summary's bullets; else the
// bullets; else the last thing the agent wrote.
function replyIndexes(body: TurnMessage[]): number[] {
  const summary = lastIndex(body, (m) => m.role === 'assistant' && !!m.summary);
  const lastStep = lastIndex(body, isStep);
  if (summary >= 0 && lastStep < summary) {
    const words: number[] = [];
    for (let j = lastStep + 1; j < summary; j++) if (body[j]!.role === 'assistant' && !body[j]!.summary) words.push(j);
    const tail: number[] = [];
    for (let j = summary + 1; j < body.length; j++) if (body[j]!.role === 'assistant' && !body[j]!.summary) tail.push(j);
    const length = words.reduce((n, j) => n + body[j]!.text.length, 0);
    const base = length > body[summary]!.text.length ? words : [summary];
    return [...base, ...tail];
  }
  const last = lastIndex(body, (m) => m.role === 'assistant');
  return last >= 0 ? [last] : [];
}

// A step of work: a tool call outside Threadbear's own tools and
// ToolSearch, or a message sent into the turn.
function isStep(m: TurnMessage): boolean {
  if (m.role === 'user') return true;
  if (m.role === 'assistant' || m.role === 'note') return false;
  return !(m.text.startsWith('threadbear: ') || m.text.startsWith('Find tools: '));
}

function lastIndex<T>(xs: T[], f: (x: T) => boolean): number {
  for (let i = xs.length - 1; i >= 0; i--) if (f(xs[i]!)) return i;
  return -1;
}

// "Worked for 2m 13s", as the Mac says it.
export function workedTitle(ms?: number): string {
  if (ms === undefined || ms < 1000) return 'Worked';
  return `Worked for ${duration(ms)}`;
}

export function duration(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return s % 60 === 0 ? `${s / 60}m` : `${Math.floor(s / 60)}m ${s % 60}s`;
  const m = Math.floor((s % 3600) / 60);
  return m === 0 ? `${Math.floor(s / 3600)}h` : `${Math.floor(s / 3600)}h ${m}m`;
}

// To the minute, for the shared page's byline: "18m", "1h 5m".
export function roughly(ms: number): string {
  const m = Math.round(ms / 60_000);
  if (m < 60) return `${Math.max(1, m)}m`;
  return m % 60 === 0 ? `${m / 60}h` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

// The turns of a thread, for the shared page's outline: each starts at a
// message that starts a turn, and runs to the next. Time worked is from
// that message to the last one before the next turn.
export type Turn<M extends TurnMessage = TurnMessage> = { starter?: M; messages: M[]; ms?: number };

export function splitTurns<M extends TurnMessage>(messages: M[]): Turn<M>[] {
  const out: Turn<M>[] = [];
  for (const m of messages) {
    if (startsTurn(m) || !out.length) out.push({ starter: startsTurn(m) ? m : undefined, messages: [] });
    out.at(-1)!.messages.push(m);
  }
  for (const t of out) {
    // To the last thing said, as fold times a turn to its reply, not to a
    // tool line after it (end_turn).
    const last = [...t.messages].reverse().find((m) => m.role !== 'tool' && m.role !== 'note');
    if (t.starter && last && last !== t.starter) t.ms = Date.parse(last.at) - Date.parse(t.starter.at);
  }
  return out;
}
