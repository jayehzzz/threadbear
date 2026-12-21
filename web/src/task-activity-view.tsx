// A task's activity as a timeline, as the Mac's drawer
// (desktop/gpui/src/task_activity.rs): each row a mark on a rail, a sentence
// naming who did what, and the comment written with it under it. The words
// are task-activity.ts's.
import type { FunctionReturnType } from 'convex/server';
import type { api } from '../../convex/_generated/api';
import { Mark } from './project-tasks-view';
import type { Status } from './project-tasks';
import { threadPath } from './route';
import { ago } from './format';
import * as Icon from './icons';
import { actor, changeMark, phrases, turns, type Tone, type Turn } from './task-activity';

type ActivityItem = FunctionReturnType<typeof api.phone.taskActivity>['items'][number];

// A tone's colour, as the Mac's status_color and priority_color.
const TONE_CLASS: Record<string, string> = { doing: 'blue', done: 'green', waiting: 'faint', todo: 'faint', dropped: 'faint', urgent: 'red', high: 'red', medium: 'orange', low: 'blue', date: 'blue', plain: 'plain' };
const toneClass = (tone: Tone) => TONE_CLASS[tone.split(':').pop()!] ?? 'plain';

const CHANGE_MARKS = { plus: Icon.Plus, flag: Icon.Flag, calendar: Icon.Calendar, link: Icon.Link, tag: Icon.Tag, pencil: Icon.Pencil };

// One row on the activity timeline, as the Mac's drawer: a mark on the rail
// (an agent comment's model logo, a status move's status, else what the
// change touched), then a sentence ("Opus 5.5 moved this to [Waiting] from
// To do and commented") and the comment under it.
function ActivityTurn({ turn }: { turn: Turn<ActivityItem> }) {
  const head = (turn.change ?? turn.comment)!;
  const said = turn.change ? phrases(turn.change.body) : [];
  const logo = turn.comment && head.by === 'agent' && head.provider ? <Icon.ProviderMark provider={head.provider} /> : null;
  let mark = logo;
  if (!mark && turn.change) {
    const symbol = changeMark(turn.change.kind, turn.change.body);
    const status = said[0]?.tone?.startsWith('status:') ? (said[0].tone.slice(7) as Status) : undefined;
    const Drawn = symbol ? CHANGE_MARKS[symbol] : undefined;
    mark = Drawn ? <Drawn /> : status ? <Mark status={status} question={false} /> : <Icon.Pencil />;
  }
  return (
    <li className={`activity-turn ${logo ? 'logo' : ''}`}>
      <span className="activity-mark">{mark ?? <Icon.Bubbles />}</span>
      <div className="activity-body">
        <div className="activity-head">
          <p className="activity-words">
            <strong>{actor(head.by, head.provider, head.model)}</strong>
            {said.map((p, i) => (
              <span key={i}>
                {i > 0 ? <span className="faint"> · </span> : ' '}
                {p.verb}
                {p.value ? <> <span className={`activity-value ${toneClass(p.tone!)}`}>{p.value}</span></> : null}
                {p.rest ? <span className="faint"> {p.rest}</span> : null}
              </span>
            ))}
            {turn.comment ? (said.length ? ' and commented' : ' commented') : null}
          </p>
          {turn.change?.threadId && !turn.comment ? <a href={threadPath(turn.change.threadId)} title="Open the source thread">↗</a> : null}
          <time dateTime={head.createdAt} title={new Date(head.createdAt).toLocaleString()}>{ago(Date.parse(head.createdAt))}</time>
        </div>
        {turn.comment ? (
          <div className="activity-comment">
            <p>{turn.comment.body}</p>
            {turn.comment.threadId ? <a href={threadPath(turn.comment.threadId)} title="Open the source thread">View message ↗</a> : null}
          </div>
        ) : null}
      </div>
    </li>
  );
}

// The rows, oldest first like the items.
export function ActivityTimeline({ items }: { items: ActivityItem[] }) {
  return (
    <ol className="activity-rail">
      {turns(items).map((turn) => (
        <ActivityTurn key={(turn.change ?? turn.comment)!.id} turn={turn} />
      ))}
    </ol>
  );
}
