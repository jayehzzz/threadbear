// The librarian's box on a task: what was asked and answered, the buttons an
// answer came with, and when the box closes by itself. The Mac's own rules
// (desktop/core/src/task_librarian.rs), move for move; task-librarian-view.tsx
// draws it. docs/protocol/task-workspace.md, "Asking the librarian about a task".

/** How long the box stays with nothing happening in it. */
const QUIET_MS = 60_000;
/** What the runner takes in one go (TASK_ASK_TEXT_MAX). */
export const ASK_TEXT_MAX = 1000;
// The earlier turns the runner reads, and how much of each answer
// (TASK_ASK_TURNS_MAX, TASK_ASK_SAID_MAX).
const TURNS_SENT = 6;
const SAID_SENT = 2000;

// What a button or an Undo sends back, as it came.
export type Changes = unknown[];
export type AskedTurn = { asked: string; said: string };
type Offer = { label: string; done: string; changes: Changes };
export type LibrarianReply = { say?: string; undo?: Changes; offers: Offer[]; reason?: string };

type Step =
  /** With the Mac. */
  | { kind: 'asking' }
  /** Answered with nothing to press. */
  | { kind: 'said' }
  /** Answered, its buttons waiting to be pressed. */
  | { kind: 'offering'; offers: Offer[] }
  /** That button's change is being made; the others wait. */
  | { kind: 'making'; offers: Offer[]; at: number }
  /** A change was made, and this puts it back. */
  | { kind: 'changed'; undo: Changes }
  /** Undo pressed. */
  | { kind: 'puttingBack'; undo: Changes };

export type Turn = { asked: string; said: string; problem?: string; step: Step };
/** The conversation. Only the newest turn can have anything to press. */
export type Talk = readonly Turn[];

export function isBusy(talk: Talk): boolean {
  const kind = talk.at(-1)?.step.kind;
  return kind === 'asking' || kind === 'making' || kind === 'puttingBack';
}

const withLast = (talk: Talk, turn: Turn): Talk => [...talk.slice(0, -1), turn];
const addLine = (said: string, line: string) => (said && line ? `${said}\n${line}` : said || line);

/** A question goes to the Mac, with the earlier turns as it takes them. Undefined when it's blank or another is still out. */
export function ask(talk: Talk, text: string): { talk: Talk; asked: string; turns: AskedTurn[] } | undefined {
  const asked = text.trim().slice(0, ASK_TEXT_MAX);
  if (!asked || isBusy(talk)) return undefined;
  const turns = talk.filter((t) => t.said).map((t) => ({ asked: t.asked, said: t.said.slice(0, SAID_SENT) })).slice(-TURNS_SENT);
  // The last one's buttons go: it was asked over them.
  const before = talk.map((t, i): Turn => (i === talk.length - 1 ? { ...t, step: { kind: 'said' } } : t));
  return { talk: [...before, { asked, said: '', step: { kind: 'asking' } }], asked, turns };
}

/** The answer to the question that's out. */
export function land(talk: Talk, reply: LibrarianReply): Talk {
  const turn = talk.at(-1);
  if (turn?.step.kind !== 'asking') return talk;
  const said = reply.say ?? '';
  const problem = reply.reason ?? (said ? undefined : 'The librarian had no answer. Try again.');
  const step: Step = reply.undo ? { kind: 'changed', undo: reply.undo } : reply.offers.length ? { kind: 'offering', offers: reply.offers } : { kind: 'said' };
  return withLast(talk, { asked: turn.asked, said, ...(problem ? { problem } : {}), step });
}

/** One of the buttons pressed: the changes to send. Undefined when it isn't there to press. */
export function press(talk: Talk, at: number): { talk: Talk; changes: Changes } | undefined {
  const turn = talk.at(-1);
  if (turn?.step.kind !== 'offering') return undefined;
  const { offers } = turn.step;
  const offer = offers[at];
  if (!offer) return undefined;
  return { talk: withLast(talk, { asked: turn.asked, said: turn.said, step: { kind: 'making', offers, at } }), changes: offer.changes };
}

/** The buttons turned down: nothing changes. */
export function leave(talk: Talk): Talk {
  const turn = talk.at(-1);
  if (turn?.step.kind !== 'offering') return talk;
  return withLast(talk, { asked: turn.asked, said: addLine(turn.said, 'Left as it was.'), step: { kind: 'said' } });
}

/** Undo pressed: the changes that put it back. */
export function undo(talk: Talk): { talk: Talk; changes: Changes } | undefined {
  const turn = talk.at(-1);
  if (turn?.step.kind !== 'changed') return undefined;
  return { talk: withLast(talk, { asked: turn.asked, said: turn.said, step: { kind: 'puttingBack', undo: turn.step.undo } }), changes: turn.step.undo };
}

/** What came of a press or an Undo: what puts it back, or why not. One that didn't work can be pressed again. */
export function settle(talk: Talk, result: { undo: Changes } | { problem: string }): Talk {
  const turn = talk.at(-1);
  if (!turn) return talk;
  const { asked, said, step } = turn;
  if (step.kind === 'making') {
    if ('problem' in result) return withLast(talk, { asked, said, problem: result.problem, step: { kind: 'offering', offers: step.offers } });
    return withLast(talk, { asked, said: addLine(said, step.offers[step.at]?.done ?? ''), step: { kind: 'changed', undo: result.undo } });
  }
  if (step.kind === 'puttingBack') {
    if ('problem' in result) return withLast(talk, { asked, said, problem: result.problem, step: { kind: 'changed', undo: step.undo } });
    return withLast(talk, { asked, said: addLine(said, 'Put back as it was.'), step: { kind: 'said' } });
  }
  return talk;
}

/**
 * Whether the box goes by itself now. Never while an answer is on its way,
 * something's half typed, a button waits to be pressed, the pointer's over it
 * or the page isn't in front, as each means it isn't finished with.
 */
export function closesItself(talk: Talk, s: { typed: boolean; over: boolean; inFront: boolean; quietMs: number }): boolean {
  const waiting = isBusy(talk) || talk.at(-1)?.step.kind === 'offering';
  return s.quietMs >= QUIET_MS && !waiting && !s.typed && !s.over && s.inFront;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const readText = (v: unknown) => (typeof v === 'string' ? v : undefined);

/** tasks.ask's reply off phone:command, keeping only what the box can use. */
export function readReply(v: unknown): LibrarianReply {
  if (!isObject(v)) return { offers: [] };
  const offers = (Array.isArray(v.offers) ? v.offers : []).flatMap((o: unknown) =>
    isObject(o) && typeof o.label === 'string' && Array.isArray(o.changes) ? [{ label: o.label, done: readText(o.done) ?? '', changes: o.changes as Changes }] : [],
  );
  const say = readText(v.say);
  const reason = readText(v.reason);
  return { ...(say ? { say } : {}), ...(Array.isArray(v.undo) ? { undo: v.undo as Changes } : {}), offers, ...(reason ? { reason } : {}) };
}

export type Piece = { words: string } | { taskId: string; title: string };

const TASK_LINK = /\[((?:\\.|[^\]\\])*)\]\(task:([^)\s]+)\)/g;

/** A line of an answer cut at the tasks it names, `[#31 Title](task:t_…)`, whose title's brackets are escaped. */
export function listPieces(line: string): Piece[] {
  const out: Piece[] = [];
  let from = 0;
  for (const m of line.matchAll(TASK_LINK)) {
    if (m.index > from) out.push({ words: line.slice(from, m.index) });
    out.push({ taskId: m[2]!, title: m[1]!.replace(/\\([[\]\\])/g, '$1') });
    from = m.index + m[0].length;
  }
  if (from < line.length) out.push({ words: line.slice(from) });
  return out;
}
