// The grey lines a thread's transcript gets when it's put away or brought
// back: hibernated, woken, archived, unarchived, or moved under Hibernating
// because a schedule will message it. Each says who did it, when, and why,
// so a thread found under Hibernating or Archived explains itself (Mike,
// 24 Nov 2026: the Omi thread sat under Hibernating with nothing in it to
// say a check-in booked for 9:45 pm had put it there).
//
// The app never folds these into a turn's work (RowContent::is_place_note
// in desktop/core, which knows them by how they start: keep it in step with
// PLACE_NOTE_STARTS below), and the phones get them as note rows (sync.ts,
// toMessageDoc), so a thread found under Hibernating or Archived on the
// phone explains itself too (Ville's fork, 23 Nov 2026).
//
// The moves an agent's own end_turn makes (snooze, waitFor, archive) and the
// ones Threadbear makes by itself (the quiet inbox, a wake) already write
// their own line with more detail; these cover the rest.
import type { ArchivedBy } from './protocol.ts';

// How a place note starts: the same list as RowContent::is_place_note.
const PLACE_NOTE_STARTS = ['Archived', 'Brought back', 'Back in the archive', 'Back in the inbox', 'Hibernated ', 'Hibernating until', 'Not hibernated', 'Woken ', 'Moved to Hibernating', 'Back to waiting ', 'Back to hibernating '];

export function isPlaceNote(text: string): boolean {
  return PLACE_NOTE_STARTS.some((s) => text.startsWith(s));
}

// "Tue 24 Nov, 3:32 pm": short, as these lines sit between messages.
export function shortWhen(t: number, timeZone: string): string {
  const d = new Date(t);
  const day = d.toLocaleDateString('en-GB', { timeZone, weekday: 'short', day: 'numeric', month: 'short' }).replace(',', '');
  const time = d.toLocaleTimeString('en-GB', { timeZone, hour: 'numeric', minute: '2-digit', hour12: true }).replace(/\s?([ap])\.?m\.?/i, ' $1m');
  return `${day}, ${time}`;
}

// Keep the reason and the pool's timestamp together, including on a
// scheduled thread that had to use a different login from the start.
export function poolLoginNote(to: string, why: string, now: number): string {
  const when = shortWhen(now, Intl.DateTimeFormat().resolvedOptions().timeZone);
  return `Moved to ${to}: ${why} Switched by the pool on ${when}.`;
}

// The one amber note a usage limit's switch leaves, where the turn that ran
// out stopped (Mike picked design A on 21 Dec 2026:
// ~/dev/me/misc/notes-mockups/quota-switch/A-one-pill.html). Before, Google's
// own "Third-party quota reached" was the reply and a grey "Model changed"
// pill said only "claude-opus-5-5 is unavailable on Gemini". Its lines:
//
//   Out of Claude: now on Gemini Neon.
//   Your Google login ran out of its Claude allowance (…). The pool carried on with Gemini Neon on the same login.
//   Model: Claude Opus 5.5 → Gemini Neon.
//   Claude back: Thu 24 Dec, 2:36 pm.
//
// "Login:" in place of "Model:" when the pool moved login. Every app reads
// them back by these words (note-card.ts outOf, note_view.rs out_of): the
// first line is the pill, the second the box's sentence, the rest its facts.
export type OutOfNote = {
  // What ran out: "Claude", "Fable", or "room" for a whole login.
  what: string;
  // What the thread is on now: the model on the same login, else the login.
  now: string;
  // Why, then what the pool did, in a sentence or two.
  said: string;
  change: { login: boolean; from: string; to: string };
  back?: { label: string; at: number };
};

export function outOfNote(n: OutOfNote, timeZone: string): string {
  const lines = [
    `Out of ${n.what}: now on ${n.now}.`,
    n.said,
    `${n.change.login ? 'Login' : 'Model'}: ${n.change.from} → ${n.change.to}.`,
  ];
  if (n.back) lines.push(`${n.back.label} back: ${shortWhen(n.back.at, timeZone)}.`);
  return lines.join('\n');
}

// A pinned thread that ran out and won't carry on by itself: no move, so
// the pill says when it's back ("Out of Claude: back Thu 2:36 pm.") and the
// facts name only where it is ("Model: Claude Opus 5.5.").
export type StoppedOutOfNote = {
  what: string;
  said: string;
  on: { login: boolean; name: string };
  // `short`: the pill's time ("Thu 2:36 pm", usage.ts resetTime).
  back?: { label: string; at: number; short: string };
};

export function stoppedOutOfNote(n: StoppedOutOfNote, timeZone: string): string {
  const lines = [
    `Out of ${n.what}: ${n.back ? `back ${n.back.short}` : 'stopped'}.`,
    n.said,
    `${n.on.login ? 'Login' : 'Model'}: ${n.on.name}.`,
  ];
  if (n.back) lines.push(`${n.back.label} back: ${shortWhen(n.back.at, timeZone)}.`);
  return lines.join('\n');
}

type Who = 'mike' | 'agent' | 'threadbear';

function byWho(who: Who): string {
  return who === 'mike' ? 'by you' : who === 'agent' ? 'by an agent' : 'by Threadbear';
}

// `until`: an ISO time, 'restart' or 'release'.
// `orInboxEmpty`: or until the Inbox empties, if that comes first (inbox-empty.ts).
export function hibernatedNote(o: { who: Who; until: string; now: number; timeZone: string; orInboxEmpty?: boolean }): string {
  const till = o.until === 'restart' ? 'until the runner next starts'
    : o.until === 'release' ? 'until the runner starts on a new release'
      : `until ${shortWhen(Date.parse(o.until), o.timeZone)}${o.orInboxEmpty ? ' or your Inbox empties' : ''}`;
  return `Hibernated ${byWho(o.who)} on ${shortWhen(o.now, o.timeZone)}, ${till}.`;
}

export function wokenNote(o: { who: Who; now: number; timeZone: string }): string {
  return `Woken ${byWho(o.who)} on ${shortWhen(o.now, o.timeZone)}.`;
}

export function archivedNote(o: { by: ArchivedBy; now: number; timeZone: string; why?: string }): string {
  return `Archived ${byWho(o.by)} on ${shortWhen(o.now, o.timeZone)}${o.why ? `: ${o.why}` : ''}.`;
}

export function unarchivedNote(o: { who: Who; now: number; timeZone: string; why?: string }): string {
  return `Brought back from the archive ${byWho(o.who)} on ${shortWhen(o.now, o.timeZone)}${o.why ? `: ${o.why}` : ''}.`;
}

// Quiet inbox's own (Settings.quietInbox, runner/inbox-guess.ts):
// named, so Mike knows what moved it, with the model's reason. Hovering a
// line naming Quiet inbox says what it is (the app's QUIET_INBOX_TIP).
// `model`: who judged, Opus or Codex answering for it (inbox-guess.ts, decides).
// `settled`: it had asked him something, dealt with elsewhere since (clearedCard).
export function quietArchivedNote(o: { why: string; now: number; timeZone: string; model?: string; settled?: boolean }): string {
  return `Archived by Quiet inbox on ${shortWhen(o.now, o.timeZone)}: ${o.settled ? 'what it asked you was settled elsewhere' : 'it finished with nothing for you'}, and ${o.model ?? 'Opus'} judged you didn't need to see it. ${o.why}`;
}

// Idle with nothing for Mike and a schedule booked: the sidebar puts it
// under Hibernating (wait-state.ts, scheduled) without any snooze.
export function scheduledNote(o: { title?: string; next?: number; now: number; timeZone: string }): string {
  const what = o.title?.trim() ? ` for "${o.title.trim()}"` : '';
  const when = o.next ? ` on ${shortWhen(o.next, o.timeZone)}` : '';
  return `Moved to Hibernating on ${shortWhen(o.now, o.timeZone)}: nothing needs you, and a schedule brings it back${when}${what}.`;
}

// Its schedule was paused, finished or deleted while it sat under
// Hibernating for it.
export function unscheduledNote(o: { now: number; timeZone: string }): string {
  return `Back in the inbox on ${shortWhen(o.now, o.timeZone)}: no schedule is booked for it any more.`;
}
