// node --test web/src/note-card.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clip, gapView, isOutOfNote, isSleepNote, lastSleepNoteSeq, noteButtons, noteTime, noteView, scheduleView, type NoteThreadNow } from './note-card.ts';

test('a note with a card draws what the runner read', () => {
  const v = noteView('Hibernating until the "Stanley interview recording ready" check fires, or 11:37 am at the latest.', {
    kind: 'hibernate',
    headline: 'Hibernating',
    detail: 'until 11:37 am or the recording check',
    facts: [
      { label: 'Waiting on', value: 'Stanley interview recording ready' },
      { label: 'Asked by', value: ' ' },
    ],
  });
  assert.equal(v.kind, 'hibernate');
  assert.equal(v.warning, false);
  assert.equal(v.headline, 'Hibernating');
  assert.deepEqual(v.facts, [{ label: 'Waiting on', value: 'Stanley interview recording ready' }], 'an empty fact drops');
  assert.ok(v.opens);

  const unknown = noteView('Something new.', { kind: 'teleport' as never, headline: 'Teleported' });
  assert.equal(unknown.kind, 'other', "a kind this page doesn't know draws as other");
  assert.equal(noteView('Setup not run.', { kind: 'folder', warning: true, headline: 'Setup not run' }).warning, true);
  assert.equal(noteView('Compacted the conversation', { kind: 'other', headline: 'Compacted the conversation' }).opens, false, 'nothing more to show');
});

// The Mac's cases (note_view.rs `unknown_sentences_still_get_a_pill`).
test('a note without a card still gets a pill', () => {
  const v = noteView('Closed with this thread: #12 notes look.');
  assert.deepEqual([v.kind, v.headline, v.detail], ['other', 'Closed with this thread', '#12 notes look']);
  assert.equal(v.full, 'Closed with this thread: #12 notes look.');

  const short = noteView('Compacted the conversation.');
  assert.deepEqual([short.headline, short.detail, short.opens], ['Compacted the conversation', undefined, false]);

  const long = noteView('Threadbear updated while this waited 12 minutes for an answer, so the request lapsed and the agent was told.');
  assert.ok(long.headline.endsWith('…'));
  assert.ok(Array.from(long.headline).length <= 57);
  assert.ok(long.opens, 'the box holds the whole sentence');

  const quoted = noteView('Hibernating until "a very long schedule name": wakes later on.');
  assert.ok(quoted.headline.endsWith('…'), 'a clause with a quote in it is no headline');

  assert.equal(noteView("Couldn't do the thing because of a long reason that goes on for a while longer.").warning, true);
  assert.equal(noteView('Didn’t run the hook.').warning, true, 'curly apostrophes too');
  assert.equal(noteView("Won't wake: it was archived.").warning, true);
  assert.equal(noteView('Woke up for the check.').warning, false);
});

test('the wait between turns is a wake pill', () => {
  const from = '2026-12-18T09:00:00.000Z';
  const to = '2026-12-18T09:06:00.000Z';
  const one = gapView({ seq: 1, from, to, wokeBy: [{ kind: 'agent', description: 'Mine the repo' }] });
  assert.deepEqual([one.kind, one.headline, one.detail, one.opens], ['later', '6 min later', 'Mine the repo finished', false]);

  const many = gapView({
    seq: 1,
    from,
    to,
    wokeBy: [
      { kind: 'agent', description: 'Mine the repo' },
      { kind: 'shell', description: 'npm test\n--watch' },
    ],
  });
  assert.equal(many.detail, 'Mine the repo finished', 'sub-agents are named over jobs');
  assert.deepEqual(many.facts, [
    { label: 'Sub-agent', value: 'Mine the repo' },
    { label: 'Background job', value: 'npm test' },
  ], 'each one, its first line');
  assert.ok(many.opens);

  const cut = gapView({ seq: 1, from, to, wokeBy: [], runnerWake: 'The review of your change came back with three findings to look at' });
  assert.ok(cut.detail?.endsWith('…'));
  assert.ok(cut.opens, 'a cause that was cut opens to its whole');
  assert.equal(cut.full, 'The review of your change came back with three findings to look at.');

  const bare = gapView({ seq: 1, from, to, wokeBy: [] });
  assert.deepEqual([bare.headline, bare.detail, bare.opens], ['6 min later', undefined, false]);
});

test("a pill's time", () => {
  const now = new Date(2026, 11, 18, 14, 0);
  const at = (d: Date) => d.toISOString();
  assert.equal(noteTime(at(new Date(2026, 11, 18, 9, 2)), now, true), '9:02 am');
  assert.equal(noteTime(at(new Date(2026, 11, 18, 0, 5)), now, true), '12:05 am');
  assert.equal(noteTime(at(new Date(2026, 11, 18, 13, 30)), now, false), '13:30');
  assert.equal(noteTime(at(new Date(2026, 11, 17, 21, 15)), now, true), 'Thu 9:15 pm');
  assert.equal(noteTime(at(new Date(2026, 11, 2, 9, 0)), now, true), '2 Dec');
  assert.equal(noteTime(at(new Date(2025, 11, 2, 9, 0)), now, true), '2 Dec 2025');
  assert.equal(noteTime('not a time', now), undefined);
  assert.equal(noteTime(undefined, now), undefined);
});

test('titles and details clip on a word', () => {
  assert.equal(clip('Short.', 36), 'Short');
  assert.equal(clip('Watch the docs PR for the Convex components launch', 36), 'Watch the docs PR for the Convex…');
});

// Option A of the icon set (Mike, 19 Dec 2026): a lifted hold gets its own kind,
// and so its own icon, though the runner sends it as 'outside'.
test('a lifted hold is its own kind', () => {
  assert.equal(noteView("You've written here, so its agent is back.", { kind: 'outside', headline: 'Hold lifted' }).kind, 'lifted');
  assert.equal(noteView('An email started this, so it is read-only.', { kind: 'outside', headline: 'Held after an email' }).kind, 'outside');
});

// Option A of review 8e97aa7f (Mike, 19 Dec 2026), the Mac's
// note_view.rs `a_schedules_message_says_what_it_is`.
test("a schedule's message says what it is", () => {
  const v = scheduleView('Check librarian icon sweep', 'Once, Fri 18 Dec at 18:47', undefined, 'Look at the sweep.');
  assert.equal(v.kind, 'message');
  assert.equal(v.headline, 'Scheduled message');
  assert.equal(v.detail, 'Check librarian icon sweep');
  assert.ok(v.opens);
  assert.deepEqual(v.facts, [
    { label: 'Schedule', value: 'Check librarian icon sweep' },
    { label: 'Runs', value: 'Once, Fri 18 Dec at 18:47' },
  ]);

  const found = scheduleView('Email doorbell', ' ', '2 new replies from Seth', '');
  assert.equal(found.detail, '2 new replies from Seth', 'what its check found says more than the name, run to run');
  assert.deepEqual(found.facts, [{ label: 'Schedule', value: 'Email doorbell' }], 'no Runs when the header has no time');
  assert.ok(found.opens, 'its box holds the message even with nothing more to say');

  const untitled = scheduleView(' ', '', undefined, 'Hi.');
  assert.equal(untitled.detail, 'Untitled');
  assert.deepEqual(untitled.facts, [{ label: 'Schedule', value: 'Untitled' }]);
  assert.ok(scheduleView('T', '', 'x'.repeat(80), '').detail!.endsWith('…'), 'a long find is cut on the pill');

  // As the Mac's schedule_view: what the check found keeps its full stop
  // (the parity run's "The live runner now has the doorbell."), and a
  // message with no "[Scheduled: ...]" line says its own first words, not
  // "Untitled" (the parity run's "Latest check-in", 20 Dec 2026).
  assert.equal(scheduleView('Email doorbell', '', 'The live runner now has the doorbell.', '').detail, 'The live runner now has the doorbell.');
  assert.equal(scheduleView('', '', undefined, 'Latest check-in', 'Latest check-in').detail, 'Latest check-in');
  assert.equal(scheduleView('Named', '', undefined, 'Hi.', 'Hi.').detail, 'Named', 'a name still beats the words');

  // The runner never sends this kind, so a card saying it draws as "other".
  assert.equal(noteView('Hi.', { kind: 'message' as never, headline: 'Scheduled message' }).kind, 'other');
});

// The Mac's note_buttons (desktop/gpui/src/rows/note.rs).
const asleep: NoteThreadNow = { asleep: true, archived: false, canSayShouldHaveShown: true };
const ids = (text: string, card: Parameters<typeof noteView>[1], seq: number, now: NoteThreadNow) => noteButtons(noteView(text, card), seq, now).map((b) => b.id);
const hibernated = ['Hibernated by you on Fri 18 Dec, 9:02 am, until 11:37 am.', { kind: 'hibernate', headline: 'Hibernated', detail: 'until 11:37 am', facts: [{ label: 'Asked by', value: 'you' }] }] as const;

test('Wake now: on a sleep or schedule note while the thread sleeps, and nothing later woke it or put it to sleep again', () => {
  assert.deepEqual(ids(...hibernated, 5, asleep), ['wake']);
  assert.deepEqual(ids(...hibernated, 5, { ...asleep, lastSleepSeq: 5 }), ['wake'], 'it is the last one');
  assert.deepEqual(ids(...hibernated, 5, { ...asleep, lastSleepSeq: 9 }), [], 'a later one has it');
  assert.deepEqual(ids(...hibernated, 5, { ...asleep, asleep: false }), [], 'awake already');
  const warn = noteView("Couldn't hibernate it: the time had passed.", { kind: 'hibernate', warning: true, headline: "Couldn't hibernate", facts: [{ label: 'Until', value: '9 am' }] });
  assert.deepEqual(noteButtons(warn, 5, asleep), [], 'not on a warning');
  const sched = noteButtons(noteView('Hibernating until "Check CI" runs at 9 am.', { kind: 'schedule', headline: 'Hibernating', detail: 'until Check CI runs', facts: [{ label: 'Schedule', value: 'Check CI' }] }), 5, asleep);
  assert.deepEqual(sched.map((b) => b.id), ['wake', 'schedules'], 'a schedule note also shows the schedules');
  assert.ok(sched[0]!.sends, 'Wake now sends a command');
  assert.ok(!sched[1]!.sends, 'Show schedules only opens a page');
});

test("Should've shown me: on Quiet inbox's archive note while the thread is archived and the backend takes the verdict", () => {
  const card = { kind: 'archive', headline: 'Archived by Quiet inbox', detail: 'nothing for you', facts: [{ label: 'Judged by', value: 'Opus' }] } as const;
  const text = "Archived by Quiet inbox on Fri 18 Dec, 10:31 am: it finished with nothing for you, and Opus judged you didn't need to see it.";
  const archived: NoteThreadNow = { asleep: false, archived: true, canSayShouldHaveShown: true };
  const b = noteButtons(noteView(text, card), 3, archived);
  assert.deepEqual(b.map((x) => [x.id, x.label]), [['shouldHaveShown', "Should've shown me"]]);
  assert.ok(b.every((x) => x.tip && !x.tip.includes('—') && !x.label.includes('—')), 'a tooltip each, no em dashes');
  assert.deepEqual(ids(text, card, 3, { ...archived, archived: false }), [], 'already back');
  assert.deepEqual(ids(text, card, 3, { ...archived, canSayShouldHaveShown: false }), [], 'a backend before API 156');
  assert.deepEqual(ids('Archived by you on Fri 18 Dec, 10:31 am: done.', { kind: 'archive', headline: 'Archived by you', detail: 'done', facts: [{ label: 'When', value: '10:31 am' }] }, 3, archived), [], 'not one Mike archived');
});

test("Open Usage on a login note, Show schedules on a schedule's message, nothing on the rest, and none on a note that has no box", () => {
  const login = ['Moved to claude-3: claude-1 hit its 5-hour limit.', { kind: 'login', headline: 'Switched login', detail: 'now claude-3', facts: [{ label: 'To', value: 'claude-3' }] }] as const;
  assert.deepEqual(ids(...login, 1, asleep), ['usage']);
  assert.deepEqual(ids('Compacted the conversation', { kind: 'login', headline: 'Compacted the conversation' }, 1, asleep), [], 'nothing to open');
  assert.deepEqual(ids('Moved to /x: the folder.', { kind: 'folder', headline: 'Moved folder', detail: '/x', facts: [{ label: 'To', value: '/x' }] }, 1, asleep), []);
  assert.deepEqual(noteButtons(scheduleView('Check CI', 'Every 30 minutes', undefined, 'Look again.'), 9, asleep).map((b) => b.id), ['schedules'], "a schedule's message shows the schedules, never Wake now");
  assert.deepEqual(noteButtons(gapView({ seq: 1, from: '2026-12-18T10:00:00Z', to: '2026-12-18T10:06:00Z', wokeBy: [{ kind: 'agent', description: 'A' }, { kind: 'shell', description: 'B' }] }), 1, asleep), []);
});

test("a usage limit's switch: amber, its sentence in the box, Open Usage", () => {
  const text = "Out of Claude: now on Gemini Neon.\nYour Google login ran out of its Claude allowance (Google keeps it separate from Gemini's). The pool carried on with Gemini Neon on the same login.\nModel: Claude Opus 5.5 → Gemini Neon.\nClaude back: Thu 24 Dec, 2:36 pm.";
  const said = "Your Google login ran out of its Claude allowance (Google keeps it separate from Gemini's). The pool carried on with Gemini Neon on the same login.";
  const card = {
    kind: 'model',
    warning: true,
    headline: 'Out of Claude',
    detail: 'now on Gemini Neon',
    facts: [
      { label: 'From', value: 'Claude Opus 5.5' },
      { label: 'To', value: 'Gemini Neon' },
      { label: 'Claude back', value: 'Thu 24 Dec, 2:36 pm' },
    ],
    full: said,
  } as const;
  const v = noteView(text, card);
  assert.equal(v.kind, 'model');
  assert.equal(v.warning, true);
  assert.equal(v.full, said, 'the box says the sentence, not the raw note');
  assert.ok(isOutOfNote(v));
  assert.deepEqual(ids(text, card, 1, asleep), ['usage']);
  assert.equal(noteView('Model changed by the pool.', { kind: 'model', headline: 'Model changed', full: '' }).full, '', 'an empty full keeps the box to its facts');
  assert.equal(isOutOfNote(noteView('Model changed by the pool.', { kind: 'model', headline: 'Model changed' })), false);
});

test('the last note that put the thread to sleep or woke it, read from its words as the Mac does', () => {
  assert.ok(isSleepNote('Hibernated by you on Fri, until 9 am.'));
  assert.ok(isSleepNote('Woken by an agent on Fri.'));
  assert.ok(isSleepNote('Moved to Hibernating: nothing to do.'));
  assert.ok(!isSleepNote('Archived by you on Fri.'));
  const rows = [
    { seq: 1, role: 'note', text: 'Hibernating until 9 am.' },
    { seq: 4, role: 'note', text: 'Woken by you on Fri.' },
    { seq: 6, role: 'assistant', text: 'Woke up and checked.' },
    { seq: 7, role: 'note', text: 'Archived by you on Fri.' },
  ];
  assert.equal(lastSleepNoteSeq(rows), 4, "a reply's words don't count");
  assert.equal(lastSleepNoteSeq([]), undefined);
});
