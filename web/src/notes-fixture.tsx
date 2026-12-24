// Threadbear's notes, the wait between turns and schedules' messages (one
// whose check found something, one without) on sample rows with no backend (web/notes-fixture.html), drawn by the real
// transcript (transcript-rows.tsx), for checking them beside the mockup
// (~/dev/me/misc/notes-mockups/l3-facts-row.html). ?dark=1 for the dark look,
// ?open=1 to start with every note open. The thread is asleep and archived,
// so the boxes show their buttons (a press only logs). Dev only.
import { StrictMode, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { TranscriptRows } from './transcript-rows';
import type { PageMessage } from './messages';
import type { Item } from './turns';
import './styles.css';

const params = new URLSearchParams(location.search);
if (params.get('dark') === '1') document.documentElement.dataset.theme = 'dark';

const today = (h: number, m: number) => {
  const d = new Date();
  d.setHours(h, m, 0, 0);
  return d.toISOString();
};

let seq = 0;
const row = (m: Omit<PageMessage, 'seq'>): PageMessage => ({ seq: ++seq, ...m });

const reply = row({
  role: 'assistant',
  at: today(9, 1),
  text: "**What happens next:** a check runs every 5 minutes and wakes this thread once the recording is ready. I'll then draft the three Ashby fields and show you the draft before anything goes into Ashby.",
});
const notes: PageMessage[] = [
  row({
    role: 'note',
    at: today(9, 2),
    text: 'Hibernating until the "Stanley interview recording ready" check fires, or 11:37 am at the latest.',
    noteCard: {
      kind: 'hibernate',
      headline: 'Hibernating',
      detail: 'until 11:37 am or the recording check',
      facts: [
        { label: 'Waiting on', value: 'Stanley interview recording ready (every 5 min)' },
        { label: 'At the latest', value: 'Fri 18 Dec, 11:37 am' },
        { label: 'Asked by', value: "this thread's agent" },
      ],
    },
  }),
  row({
    role: 'note',
    at: today(10, 2),
    text: "Didn't run the worktree's setup (npm ci): its patch or a script it runs changed since it was checked.",
    noteCard: {
      kind: 'folder',
      warning: true,
      headline: 'Setup not run',
      detail: 'npm ci',
      facts: [
        { label: 'Command', value: 'npm ci' },
        { label: 'From patch', value: 'worktree-setup' },
      ],
    },
  }),
  row({
    role: 'note',
    at: today(10, 14),
    text: 'Moved to claude-3: claude-1 hit its 5-hour limit, back at 6:10 pm.',
    noteCard: {
      kind: 'login',
      headline: 'Switched login',
      detail: 'now claude-3',
      facts: [
        { label: 'From', value: 'claude-1 (5-hour limit)' },
        { label: 'To', value: 'claude-3' },
        { label: 'claude-1 back', value: '6:10 pm' },
      ],
    },
  }),
  row({
    role: 'note',
    at: today(10, 20),
    text: "Out of Claude: now on Gemini Neon.\nYour Google login ran out of its Claude allowance (Google keeps it separate from Gemini's). The pool carried on with Gemini Neon on the same login.\nModel: Claude Opus 5.5 → Gemini Neon.\nClaude back: Thu 24 Dec, 2:36 pm.",
    noteCard: {
      kind: 'model',
      warning: true,
      headline: 'Out of Claude',
      detail: 'now on Gemini Neon',
      facts: [
        { label: 'From', value: 'Claude Opus 5.5' },
        { label: 'To', value: 'Gemini Neon' },
        { label: 'Claude back', value: 'Thu 24 Dec, 2:36 pm' },
      ],
      full: "Your Google login ran out of its Claude allowance (Google keeps it separate from Gemini's). The pool carried on with Gemini Neon on the same login.",
    },
  }),
  row({
    role: 'note',
    at: today(10, 22),
    text: "Out of Claude: back Thu 2:36 pm.\nYour Google login ran out of its Claude allowance (Google keeps it separate from Gemini's). It won't carry on by itself: send a message once it's back, or move it.\nModel: Claude Opus 5.5.\nClaude back: Thu 24 Dec, 2:36 pm.",
    noteCard: {
      kind: 'model',
      warning: true,
      headline: 'Out of Claude',
      detail: 'back Thu 2:36 pm',
      facts: [
        { label: 'Model', value: 'Claude Opus 5.5' },
        { label: 'Claude back', value: 'Thu 24 Dec, 2:36 pm' },
      ],
      full: "Your Google login ran out of its Claude allowance (Google keeps it separate from Gemini's). It won't carry on by itself: send a message once it's back, or move it.",
    },
  }),
];
const archive = row({
  role: 'note',
  at: today(10, 31),
  text: "Archived by Quiet inbox: it finished with nothing for you, and Opus judged you didn't need to see it.",
  noteCard: {
    kind: 'archive',
    headline: 'Archived by Quiet inbox',
    detail: 'nothing for you',
    facts: [
      { label: 'Judged by', value: 'Opus' },
      { label: 'Why', value: 'Only a status update on a background check.' },
    ],
  },
});
const fallback = row({ role: 'note', at: today(10, 40), text: 'Closed with this thread: #12 notes look, and the three follow-ups it named.' });
const plain = row({ role: 'note', at: today(10, 41), text: 'Compacted the conversation' });
const warning = row({ role: 'note', at: today(10, 42), text: "Couldn't resume the earlier session, so this turn started a fresh one with the thread's history." });
const started = row({ role: 'note', at: today(10, 43), text: 'Started a new thread from a follow-up: "Run the upload end-to-end test against the staging bucket".', noteCard: { kind: 'other', headline: 'Started a new thread', detail: 'Run the upload end-to-end test against the staging…' }, startedThreadId: 'th_new' });
// The message that woke a thread: from Slack with a link, and an email its
// agent hasn't read yet (a note, on Codex).
const slackReply = row({ role: 'user', origin: 'runner', at: today(10, 50), text: 'A Slack message came in.', reply: { id: 'r1', from: 'Priya Shah', app: 'Slack', text: 'Here are the test files.', at: today(10, 49), url: 'https://example.slack.com/archives/C1/p1' } });
const schedule = row({
  role: 'user',
  origin: 'schedule',
  at: today(11, 5),
  text: '[Scheduled: "Watch the Convex docs PR", Every 30 minutes]\nLook again.\n\nIts check found this:\n\n```\nPR #65178 changed: OPEN\t2\t2\t893d05f92c81ec8bd996c5aa\n```',
});

const brief = row({
  role: 'user',
  origin: 'schedule',
  at: today(11, 20),
  text: '[Scheduled: "Check librarian icon sweep", Once, Fri 18 Dec at 18:47]\nLook at the **librarian** icon sweep and say which icons changed:\n\n- the toolbar set\n- the `note` pills',
});

const emailReply = row({ role: 'note', at: today(10, 52), text: 'Sam wrote.', reply: { id: 'r2', from: 'Sam Okafor', subject: 'The fence', text: 'It comes to **$2,400** with the gate.\nWant me to book it in?', at: today(10, 51), url: 'https://mail.google.com/mail/u/0/#all/1' } });

const items: Item<PageMessage>[] = [
  { kind: 'message', m: reply },
  ...notes.map((m) => ({ kind: 'note' as const, m })),
  {
    kind: 'gap',
    gap: {
      seq: 100,
      from: today(10, 20),
      to: today(10, 26),
      wokeBy: [
        { kind: 'agent', description: 'Mine the repo' },
        { kind: 'agent', description: 'Read the review threads' },
        { kind: 'shell', description: 'npm test' },
      ],
    },
  },
  { kind: 'note', m: archive },
  { kind: 'gap', gap: { seq: 101, from: today(10, 32), to: today(10, 38), wokeBy: [{ kind: 'agent', description: 'Mine the repo' }] } },
  { kind: 'note', m: fallback },
  { kind: 'note', m: plain },
  { kind: 'note', m: warning },
  { kind: 'note', m: started },
  { kind: 'reply', m: slackReply },
  { kind: 'message', m: schedule },
  { kind: 'message', m: brief },
  { kind: 'reply', m: emailReply },
];
const messages = [reply, ...notes, archive, fallback, plain, warning, started, slackReply, schedule, brief, emailReply];

// Once, though StrictMode runs the effect twice.
let opened = false;

function Page() {
  useEffect(() => {
    if (params.get('open') !== '1' || opened) return;
    opened = true;
    for (const b of document.querySelectorAll<HTMLButtonElement>('.note-row button.note-pill[aria-expanded="false"]')) b.click();
  }, []);
  return (
    <div className="messages" style={{ height: '100vh' }}>
      <TranscriptRows
        items={items}
        messages={messages}
        pictures={[]}
        busy={false}
        threadPath={(id) => `/t/${id}`}
        noteActions={{ now: { asleep: true, archived: true, canSayShouldHaveShown: true }, busy: false, press: (id) => console.log('pressed', id) }}
      />
    </div>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Page />
  </StrictMode>,
);
