// The done card's Tasks strip and its follow-up rows with their ⋯ menus
// (follow-up-row.tsx) on sample rows with no backend
// (web/done-card-fixture.html), for checking their layout on a wide and a
// narrow window. It pretends the backend has Start it in a new thread (API
// 166): a start takes a moment and comes back with a thread. A tick shows as
// it would while on its way; a save takes a moment and comes back as #143.
// ?dark=1 for the dark look (?dark=0 light, else the system's), ?menu=0 to open the first row's menu,
// ?tick=0,2 and ?explain=1 for rows ticked and asked about, ?pick=1 for a
// pick-one card, ?started=0 for the first row started, ?dialog=1 to open
// Save as task on the first row, ?saved=1 for that row saved, and ?refuse=1
// for a save or a start to be refused. Dev only.
import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { idle, type CommandState } from './command';
import { doneTaskRows, type DoneTasks, type TaskTick } from './done-tasks';
import { DoneTasksStrip } from './done-tasks-view';
import { FollowUpRow } from './follow-up-row';
import { followUpMessage, giveBackRow, takeRow, type TakenRow } from './project-tasks';
import { SaveTaskDialog, savedLine, type Saved } from './save-task-dialog';
import './styles.css';

const next = [
  "Install the latest Threadbear iPhone build on my phone, it's on wifi now",
  "Make Threadbear's Android Done card show link titles, not [raw markdown links](https://github.com/mikecann/threadbear/pull/1)",
  'Write the popup pages for the next release and check every one on a narrow phone screen, then the wide one, and the tablet',
];
// Why each is suggested, the muted line under it: a long one, none, a short one.
const notes = [
  'The fix only shows on a real phone, and it has been on your desk since this morning, charged and on the same network',
  '',
  'So the release notes are ready before Friday',
];
const strip: DoneTasks = {
  closes: [
    { taskId: 't5', number: 5, title: 'Relay keys', on: true },
    { taskId: 't9', number: 9, title: 'Make uploads resume after a crash, from the last good chunk, on every platform', on: false },
  ],
};
const projects = [
  { id: 'p1', title: 'Threadbear' },
  { id: 'p2', title: 'Convex videos' },
];

const params = new URLSearchParams(location.search);
if (params.has('dark')) document.documentElement.dataset.theme = params.get('dark') === '1' ? 'dark' : 'light';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const indexes = (name: string) => new Set((params.get(name) ?? '').split(',').filter(Boolean).map(Number));
const words = (s: string) => s.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
const pickOne = params.get('pick') === '1';
const menu = params.get('menu');

// Start it in a new thread for one row, as phone:carryOn would go: on its
// way, then done with the new thread (or refused). As on the real card, the
// row comes off the ticks and asks as it's sent, and back if refused.
function useFakeCarryOn(i: number, take: () => TakenRow, giveBack: (t: TakenRow) => void) {
  const [state, setState] = useState<CommandState<unknown>>(idle);
  const [started, setStarted] = useState<string | undefined>(indexes('started').has(i) ? 'fake-thread' : undefined);
  const run = async () => {
    setStarted(undefined);
    const taken = take();
    setState({ kind: 'sending', attempt: 1, since: Date.now(), payload: undefined });
    await sleep(500);
    setState({ kind: 'waiting', attempt: 1, id: 'c1', since: Date.now(), taken: true, payload: undefined });
    await sleep(900);
    if (params.get('refuse') === '1') {
      setState({ kind: 'failed', attempt: 1, id: 'c1', error: 'Too many sent for now. Try again in a minute.', payload: undefined });
      giveBack(taken);
      return;
    }
    setState(idle);
    setStarted('fake-thread');
  };
  return { state, ...(started !== undefined ? { started } : {}), run: () => void run(), dismiss: () => setState(idle), open: () => alert('Would open the new thread') };
}

function Row({ i, row, take, giveBack }: { i: number; row: Omit<Parameters<typeof FollowUpRow>[0], 'carryOn'>; take: () => TakenRow; giveBack: (t: TakenRow) => void }) {
  const carryOn = useFakeCarryOn(i, take, giveBack);
  return <FollowUpRow {...row} carryOn={carryOn} />;
}

function Card() {
  const [pending, setPending] = useState<TaskTick>();
  const [ticked, setTicked] = useState(() => indexes('tick'));
  const [explained, setExplained] = useState(() => indexes('explain'));
  const [saving, setSaving] = useState<number | undefined>(params.get('dialog') === '1' ? 0 : undefined);
  const [saved, setSaved] = useState<Record<number, Saved>>(params.get('saved') === '1' ? { 0: { number: 143, project: 'Threadbear' } } : {});
  const closes = doneTaskRows(strip, pending);
  const rowsOf = (set: Set<number>) => [...set].sort((a, b) => a - b).map((i) => next[i]!);
  const message = followUpMessage(rowsOf(ticked), rowsOf(explained), '');
  // ?menu=N: that row brought into view in the card, then its ⋯ pressed.
  useEffect(() => {
    const row = menu === null ? undefined : document.querySelectorAll('.follow-up')[Number(menu)];
    if (!row) return;
    row.scrollIntoView({ block: 'nearest' });
    const t = setTimeout(() => row.querySelector('summary')?.click(), 200);
    return () => clearTimeout(t);
  }, []);
  return (
    <>
      <section className="card">
        <h2>
          Done
          <button className="btn plain" style={{ marginLeft: 'auto' }}>
            Archive
          </button>
        </h2>
        <DoneTasksStrip closes={closes} busy={false} onClose={(c) => setPending({ key: c.key, on: !c.on })} />
        <div className="choices">
          <div className="loose-label">{pickOne ? 'Or pick one' : 'Or carry on'}</div>
          {next.map((n, i) => (
            <Row
              key={n}
              i={i}
              take={() => {
                const r = takeRow({ set: ticked }, { set: explained }, undefined, i);
                setTicked(r.ticked.set);
                setExplained(r.explained.set);
                return r.taken;
              }}
              giveBack={(taken) => {
                setTicked((cur) => giveBackRow({ set: cur }, taken.ticked, taken, undefined, pickOne).set);
                setExplained((cur) => giveBackRow({ set: cur }, taken.explained, taken, undefined, false).set);
              }}
              row={{
                words: words(n),
                note: notes[i] || undefined,
                saved: saved[i] ? savedLine(saved[i]) : undefined,
                suggested: pickOne && i === 0,
                pickOne,
                on: ticked.has(i),
                explained: explained.has(i),
                disabled: false,
                onTick: () =>
                  setTicked((cur) => {
                    const set = new Set(pickOne ? [] : cur);
                    if (cur.has(i)) set.delete(i);
                    else set.add(i);
                    return set;
                  }),
                onExplain: () =>
                  setExplained((cur) => {
                    const set = new Set(cur);
                    if (!set.delete(i)) set.add(i);
                    return set;
                  }),
                onSave: () => setSaving(i),
              }}
            />
          ))}
        </div>
        {saving !== undefined ? (
          <SaveTaskDialog
            text={next[saving]!}
            why={notes[saving]}
            projects={projects}
            project="p1"
            save={async () => {
              await sleep(600);
              if (params.get('refuse') === '1') throw new Error('Too many tasks added for now. Try again in 5 minutes.');
              return 143;
            }}
            onClose={() => setSaving(undefined)}
            onSaved={(s) => {
              setSaved((cur) => ({ ...cur, [saving]: s }));
              setSaving(undefined);
            }}
          />
        ) : null}
      </section>
      <form className="composer" onSubmit={(e) => e.preventDefault()}>
        {/* What Send would send, for checking the message (followUpMessage). */}
        <textarea readOnly value={message} placeholder="Reply" rows={Math.max(1, Math.min(8, message.split('\n').length + 1))} />
      </form>
    </>
  );
}

// In the dock's box at the foot of the page, as a thread shows it, so a menu
// the card's clipping or the window's edge would cut off shows up here.
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <main className="thread">
      <div className="messages" />
      <div className="dock">
        <div className="box">
          <Card />
        </div>
      </div>
    </main>
  </StrictMode>,
);
