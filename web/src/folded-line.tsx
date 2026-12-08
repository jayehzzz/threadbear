import type { Folded } from './folded-message';
import { go, threadPath } from './route';
import * as Icon from './icons';

// A schedule's or another thread's message as one line (folded-message.ts):
// its clock or arrow, the schedule's name or the sending thread, the gist and
// a chevron. A click shows the whole card; the sending thread's chip opens
// that thread when it's one of Mike's here. fullId: the whole id for an
// id's start, if it's known.
export function FoldedLine({ folded, onOpen, fullId }: { folded: Folded; onOpen: () => void; fullId: (id: string) => string | undefined }) {
  const id = folded.kind === 'agent' ? fullId(folded.threadId) : undefined;
  const name = folded.title || (folded.kind === 'agent' ? folded.threadId : '');
  return (
    <div
      className="folded-msg"
      role="button"
      tabIndex={0}
      title="Show the whole message"
      onClick={onOpen}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget || (e.key !== 'Enter' && e.key !== ' ')) return;
        e.preventDefault();
        onOpen();
      }}
    >
      <span className="folded-msg-icon">{folded.kind === 'schedule' ? <Icon.Clock /> : <Icon.TurnDownRight />}</span>
      {folded.kind === 'schedule' ? (
        name ? <span className="folded-msg-name">{name}</span> : null
      ) : id ? (
        <a
          className="folded-msg-name thread-chip"
          href={threadPath(id)}
          title={`Open ${name}`}
          onClick={(e) => {
            e.stopPropagation();
            if (e.metaKey || e.ctrlKey) return;
            e.preventDefault();
            go(threadPath(id));
          }}
        >
          {name}
        </a>
      ) : (
        <span className="folded-msg-name thread-chip">{name}</span>
      )}
      {folded.gist ? <span className="folded-msg-gist">{folded.gist}</span> : null}
      <Icon.Chevron className="folded-msg-chev" />
    </div>
  );
}
