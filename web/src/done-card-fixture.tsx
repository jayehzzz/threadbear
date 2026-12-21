// The done card's Tasks strip and its follow-ups' Save as task on sample rows
// with no backend (web/done-card-fixture.html), for checking their layout on a
// wide and a narrow window. A tick shows as it would while on its way; a save
// takes a moment and comes back as #143. ?dark=1 for the dark look, ?dialog=1
// to open Save as task on the first row, ?saved=1 for that row saved, and
// ?refuse=1 for the save to be refused. Dev only.
import { StrictMode, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { doneTaskRows, type DoneTasks, type TaskTick } from './done-tasks';
import { DoneTasksStrip } from './done-tasks-view';
import { SaveTaskButton, SaveTaskDialog, savedLine, type Saved } from './save-task-dialog';
import './styles.css';

const next = [
  "Install the latest Threadbear iPhone build on my phone, it's on wifi now",
  "Make Threadbear's Android Done card show link titles, not [raw markdown links](https://github.com/mikecann/threadbear/pull/1)",
  'Write the popup pages for the next release and check every one on a narrow phone screen, then the wide one, and the tablet',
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
if (params.get('dark') === '1') document.documentElement.dataset.theme = 'dark';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function Card() {
  const [pending, setPending] = useState<TaskTick>();
  const [saving, setSaving] = useState<number | undefined>(params.get('dialog') === '1' ? 0 : undefined);
  const [saved, setSaved] = useState<Record<number, Saved>>(params.get('saved') === '1' ? { 0: { number: 143, project: 'Threadbear' } } : {});
  const closes = doneTaskRows(strip, pending);
  return (
    <section className="card" style={{ margin: 16 }}>
      <h2>
        Done
        <button className="btn plain" style={{ marginLeft: 'auto' }}>
          Archive
        </button>
      </h2>
      <DoneTasksStrip closes={closes} busy={false} onClose={(c) => setPending({ key: c.key, on: !c.on })} />
      <div className="choices">
        <div className="loose-label">Or carry on</div>
        {next.map((row, i) => (
          <div key={row} className="choice-row">
            <button className="choice">
              <span className="radio check" />
              <span>
                {row.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')}
                {saved[i] ? <span className="desc">{savedLine(saved[i])}</span> : null}
              </span>
            </button>
            <SaveTaskButton onClick={() => setSaving(i)} />
          </div>
        ))}
      </div>
      {saving !== undefined ? (
        <SaveTaskDialog
          text={next[saving]!}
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
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <main className="thread" style={{ maxWidth: 760 }}>
      <Card />
    </main>
  </StrictMode>,
);
