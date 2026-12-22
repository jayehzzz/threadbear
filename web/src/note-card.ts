// What one of Threadbear's own notes shows as its pill on the line across the
// column and in the box it opens into: a kind (its icon and colour), a short
// headline, a few words after it, the whole sentence and the facts behind it.
// The Mac's copy is desktop/core/src/reducer/note_view.rs; Mike picked the
// look on 18 Dec 2026 (~/dev/me/misc/notes-mockups/l3-facts-row.html).
//
// The runner reads a note into a `noteCard` on its row. Older rows and notes
// relayed from other runners have only the sentence, so a note without one
// still gets a pill: its first clause, or its first words, and the whole
// sentence in the box. Tests: node --test web/src/note-card.test.ts
import { gapParts, type TurnGap } from './turns.ts';

const NOTE_KINDS = ['hibernate', 'wake', 'later', 'archive', 'inbox', 'schedule', 'login', 'folder', 'outside', 'lifted', 'saved', 'model', 'other'] as const;
// 'message' is a schedule's message to the thread (scheduleView), drawn here
// from the message itself: no note row carries it, so a card that says it
// draws as "other" like any kind this page doesn't know.
export type NoteKind = (typeof NOTE_KINDS)[number] | 'message';
type NoteFact = { label: string; value: string };

// As the backend sends it on a note row. A kind this page doesn't know yet
// draws as "other".
// `full` (API 165): what the box says when it isn't the whole note, maybe
// nothing (a usage limit's "Out of …" note's sentence alone).
export type NoteCard = { kind: (typeof NOTE_KINDS)[number]; warning?: boolean; headline: string; detail?: string; facts?: NoteFact[]; full?: string };

export type NoteView = {
  kind: NoteKind;
  warning: boolean;
  // The bold words on the pill: "Hibernating", "6 min later".
  headline: string;
  // The quieter words after it: "until 11:37 am", "Mine the repo finished".
  detail?: string;
  // The whole sentence, for the box.
  full: string;
  // What the sentence names, label over value in the box.
  facts: NoteFact[];
  // Whether opening it shows anything the pill doesn't.
  opens: boolean;
};

// The longest detail a pill shows before cutting it with "…".
const DETAIL_CHARS = 56;
// A first clause longer than this isn't a headline.
const HEADLINE_CHARS = 36;

const WARNINGS = ["Couldn't", "Didn't", 'Not ', "Can't", "Won't", 'Stopped this turn', "This thread's machine can't"];

export function noteView(text: string, card?: NoteCard): NoteView {
  const full = text.trim();
  const line = firstLine(full);
  const warns = WARNINGS.some((w) => line.replace(/’/g, "'").startsWith(w));
  const headline = card?.headline?.trim();
  if (card && headline) {
    const known = (NOTE_KINDS as readonly string[]).includes(card.kind) ? card.kind : 'other';
    // The runner sends a lifted hold as 'outside' too; it gets an open lock.
    const kind = known === 'outside' && headline === 'Hold lifted' ? 'lifted' : known;
    const detail = card.detail?.trim() ? clip(card.detail, DETAIL_CHARS) : undefined;
    const facts = (card.facts ?? []).map((f) => ({ label: f.label.trim(), value: f.value.trim() })).filter((f) => f.label && f.value);
    return finish({ kind, warning: !!card.warning || warns, headline, detail, full: typeof card.full === 'string' ? card.full.trim() : full, facts });
  }
  const plain = line.replace(/\.+$/, '').trim();
  const colon = line.indexOf(': ');
  if (colon >= 0) {
    const head = line.slice(0, colon);
    const rest = line.slice(colon + 2);
    if (Array.from(head).length <= HEADLINE_CHARS && !head.includes('"') && rest.trim()) {
      return finish({ kind: 'other', warning: warns, headline: head, detail: clip(rest, DETAIL_CHARS), full, facts: [] });
    }
  }
  if (Array.from(plain).length <= HEADLINE_CHARS) return finish({ kind: 'other', warning: warns, headline: plain || full, full, facts: [] });
  return finish({ kind: 'other', warning: warns, headline: clip(plain, DETAIL_CHARS), full, facts: [] });
}

function finish(v: Omit<NoteView, 'opens'>): NoteView {
  const pill = v.detail ? `${v.headline} ${v.detail}` : v.headline;
  const sentence = v.full.replace(/\.+$/, '').trim();
  return { ...v, opens: v.facts.length > 0 || sentence !== pill };
}

// The amber note a usage limit's switch leaves ("Out of Claude · now on
// Gemini Neon"): the Mac's is_out_of_note.
export function isOutOfNote(view: Pick<NoteView, 'kind' | 'warning' | 'headline'>): boolean {
  return view.warning && (view.kind === 'model' || view.kind === 'login') && view.headline.startsWith('Out of ');
}

// A button in a note's opened box, bottom right, as the Mac's note_buttons
// (desktop/gpui/src/rows/note.rs) offers them. The first is tinted.
export type NoteButtonId = 'wake' | 'shouldHaveShown' | 'schedules' | 'usage';
// `sends`: it sends a command to the runner, so it waits while one is on its
// way; the others only open a page here.
export type NoteButton = { id: NoteButtonId; label: string; tip: string; sends?: true };

// The thread as it is now, which decides which buttons a note offers.
export type NoteThreadNow = {
  // Hibernating or snoozed.
  asleep: boolean;
  archived: boolean;
  // The seq of the last note that put it to sleep or woke it
  // (lastSleepNoteSeq): Wake now goes only on that one or later.
  lastSleepSeq?: number;
  // The backend takes Should've shown me's verdict (API 156).
  canSayShouldHaveShown: boolean;
};

// A note saying the thread went to sleep or woke, read from its sentence
// as the Mac does.
export function isSleepNote(text: string): boolean {
  const t = text.trim();
  return t.startsWith('Hibernat') || t.startsWith('Moved to Hibernating') || t.startsWith('Woke') || t.startsWith('Woken');
}

export function lastSleepNoteSeq(rows: readonly { seq: number; role: string; text: string }[]): number | undefined {
  let last: number | undefined;
  for (const r of rows) if (r.role === 'note' && isSleepNote(r.text) && (last === undefined || r.seq > last)) last = r.seq;
  return last;
}

// Which buttons a note's box offers, in the Mac's order: Wake now on a
// sleep or schedule note while the thread still sleeps and nothing later
// woke it or put it to sleep again; Show schedules on a schedule's note or
// message;
// Should've shown me on Quiet inbox's archive note while it's still
// archived; Open Usage on a login's note and a usage limit's. Only a box
// that opens has any. The Mac's Move to… on a usage limit's note opens its
// model picker, which this page hasn't got for a thread, so it's left out.
export function noteButtons(view: NoteView, seq: number, now: NoteThreadNow): NoteButton[] {
  if (!view.opens) return [];
  const out: NoteButton[] = [];
  const laterSleep = now.lastSleepSeq !== undefined && now.lastSleepSeq > seq;
  if ((view.kind === 'hibernate' || view.kind === 'schedule') && !view.warning && now.asleep && !laterSleep) {
    out.push({ id: 'wake', label: 'Wake now', tip: 'Bring this thread back to the inbox now', sends: true });
  }
  if (view.kind === 'schedule' || view.kind === 'message') out.push({ id: 'schedules', label: 'Show schedules', tip: 'Open the Scheduled list' });
  if (view.kind === 'archive' && view.headline.includes('Quiet inbox') && now.archived && now.canSayShouldHaveShown) {
    out.push({ id: 'shouldHaveShown', label: "Should've shown me", tip: 'Bring it back, and teach Quiet inbox to show threads like this', sends: true });
  }
  if (view.kind === 'login' || isOutOfNote(view)) out.push({ id: 'usage', label: 'Open Usage', tip: 'See how much room each login has left' });
  return out;
}

// The wait between turns as a pill, the pair of Hibernating's moon: "6 min
// later", what woke it and when. It opens when more than one thing finished
// (each a fact) or the cause didn't fit.
export function gapView(gap: TurnGap): NoteView {
  const { time, cause } = gapParts(gap);
  const detail = cause ? clip(cause, DETAIL_CHARS) : undefined;
  const facts =
    gap.wokeBy.length > 1
      ? gap.wokeBy.map((t) => ({ label: t.kind === 'agent' ? 'Sub-agent' : 'Background job', value: firstLine(t.description) })).filter((f) => f.value)
      : [];
  const cut = !!cause && detail !== cause.replace(/\.+$/, '').trim();
  return { kind: 'later', warning: false, headline: time, detail, full: cause ? `${cause}.` : time, facts, opens: facts.length > 0 || cut };
}

// A schedule's message to the thread, as a pill like a note's but blue with
// an envelope, saying what it is: "Scheduled message", then the schedule's
// name, or what its check found when it found something. It opens into the
// same box as a note, the message in it as a reply's words (note-pill.tsx
// `NoteRow`'s body), then the schedule and when it runs. Mike picked this,
// option A of review 8e97aa7f, on 19 Dec 2026: closed, the old pill read
// like a change to the thread, and opened it was the old message card. The
// Mac's copy is note_view.rs `schedule_view`. `full` is the message's words,
// for the pill's tooltip; the box draws them as Markdown instead. gist: the
// message's first words, for one with no "[Scheduled: ...]" line to name it
// (the Mac draws those as a line of their gist). Unlike a note's, the pill's
// words keep their full stop, as the Mac's do.
export function scheduleView(title: string, when: string, found: string | undefined, full: string, gist?: string): NoteView {
  const name = title.trim() || 'Untitled';
  const words = found?.trim() || title.trim() || gist?.trim() || name;
  const detail = Array.from(words).length <= DETAIL_CHARS ? words : clip(words, DETAIL_CHARS);
  const facts = [{ label: 'Schedule', value: name }];
  if (when.trim()) facts.push({ label: 'Runs', value: when.trim() });
  return { kind: 'message', warning: false, headline: 'Scheduled message', detail, full, facts, opens: true };
}

// The time on a pill: "9:02 am" today, "Thu 9:02 am" this week, "12 Dec"
// before that, as the Mac's `note_time`.
export function noteTime(at: string | undefined, now = new Date(), hour12 = usesTwelveHourClock()): string | undefined {
  const ms = at ? Date.parse(at) : NaN;
  if (!Number.isFinite(ms)) return undefined;
  const when = new Date(ms);
  const days = Math.round((startOfDay(now) - startOfDay(when)) / 86_400_000);
  const clock = hour12
    ? `${when.getHours() % 12 || 12}:${pad(when.getMinutes())} ${when.getHours() < 12 ? 'am' : 'pm'}`
    : `${pad(when.getHours())}:${pad(when.getMinutes())}`;
  if (days === 0) return clock;
  if (days >= 1 && days < 7) return `${WEEKDAYS[when.getDay()]} ${clock}`;
  const date = `${when.getDate()} ${MONTHS[when.getMonth()]}`;
  return when.getFullYear() === now.getFullYear() ? date : `${date} ${when.getFullYear()}`;
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

function startOfDay(d: Date): number {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function usesTwelveHourClock(): boolean {
  const cycle = new Intl.DateTimeFormat(undefined, { hour: 'numeric' }).resolvedOptions().hourCycle;
  return cycle === 'h11' || cycle === 'h12';
}

function firstLine(text: string): string {
  return (
    text
      .split('\n')
      .map((l) => l.trim())
      .find(Boolean) ?? ''
  );
}

// Cut to `chars`, back to the last whole word when there's one not too far
// back, with "…".
export function clip(text: string, chars: number): string {
  const t = text.trim().replace(/\.+$/, '').trim();
  const all = Array.from(t);
  if (all.length <= chars) return t;
  let cut = all.slice(0, chars).join('');
  const space = cut.lastIndexOf(' ');
  if (space > chars / 2) cut = cut.slice(0, space);
  return `${cut.replace(/[,;: ]+$/, '')}…`;
}
