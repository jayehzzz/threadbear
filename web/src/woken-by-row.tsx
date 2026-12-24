// The email or message that woke a thread, as whoever sent it wrote it: their
// initials with the app's mark on the corner, their words in a bubble on the
// left, and its link under it. The Mac's rows/person_wait.rs (Mike's pick A,
// 22 Dec 2026). "Not it, keep waiting" is only on the Mac (runner/src/parity.ts).
import { OutLink } from './link-confirm';
import { noteTime } from './note-card';
import type { TurnMessage } from './turns';
import { NO_WORDS, wokenBy } from './woken-by';
import * as Icon from './icons';

// unread: its agent (Codex) only starts on it once the user writes.
export function WokenByRow({ m, unread }: { m: Pick<TurnMessage, 'reply' | 'at'>; unread: boolean }) {
  const by = wokenBy(m.reply);
  if (!by) return null;
  const time = noteTime(m.reply?.at) ?? noteTime(m.at);
  return (
    <div className="woken-by">
      <span className="woken-face" style={{ background: `hsl(${by.hue} 48% 46%)` }} aria-hidden="true">
        {by.initials}
        <span className="woken-app">{by.app?.toLowerCase() === 'slack' ? <Icon.Slack /> : by.app ? <Icon.Bubble /> : <Icon.Envelope />}</span>
      </span>
      <div className="woken-main">
        <div className="woken-bubble">
          <div className="woken-head">
            <span className="woken-from">{by.from}</span>
            {time ? <span className="woken-time">{time}</span> : null}
          </div>
          {by.subject ? <div className="woken-subject">{by.subject}</div> : null}
          {by.text ? <div className="woken-text">{by.text}</div> : null}
          {!by.subject && !by.text ? <div className="woken-text none">{NO_WORDS}</div> : null}
        </div>
        {by.link ? (
          <OutLink className="woken-link" href={by.link.url} title={by.link.url}>
            {by.link.label}
          </OutLink>
        ) : null}
        {unread ? <div className="woken-unread">Its agent reads this when you write.</div> : null}
      </div>
    </div>
  );
}
