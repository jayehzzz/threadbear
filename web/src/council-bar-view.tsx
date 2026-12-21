// The stage bar over the message box while a council runs (council-bar.ts).
import { useMutation } from 'convex/react';
import { Fragment, useState } from 'react';
import { api } from '../../convex/_generated/api';
import { useClock } from './clock';
import { CommandNote, useCommand } from './command-state';
import { command, FINISH_TIP, marks, pendingWords, pressTaken, soFar, stageLabel, STOP_TIP, type CouncilBar, type CouncilPress } from './council-bar';

export function CouncilStageBar({ token, threadId, bar }: { token: string; threadId: string; bar: CouncilBar }) {
  const send = useMutation(api.phone.send);
  const now = useClock();
  const cmd = useCommand<CouncilPress>(token);
  // The press, for the council it was for, until the bar shows it took.
  const [pressed, setPressed] = useState<{ press: CouncilPress; startedAt: string }>();
  const standing = pressed && pressed.startedAt === bar.startedAt && !pressTaken(bar, pressed.press) && cmd.state.kind !== 'failed' ? pressed.press : undefined;
  const press = (p: CouncilPress) => {
    setPressed({ press: p, startedAt: bar.startedAt });
    void cmd.run(() => send({ token, threadId, text: command(p) }), p);
  };
  const locked = Boolean(standing) || cmd.busy;
  const m = marks(bar);
  return (
    <div className="council-bar" role="group" aria-label="Council progress">
      <div className="council-steps">
        {m.map((mark, i) => (
          <Fragment key={i}>
            {i > 0 ? <span className={`council-line ${mark === 'ahead' ? '' : 'lit'}`} /> : null}
            <span className={`council-step ${mark}`}>
              <span className="council-dot" />
              <span className="council-label">{stageLabel(bar, i)}</span>
            </span>
          </Fragment>
        ))}
      </div>
      <div className="council-who">
          {bar.models.map((model, i) => (
            <span key={i} className="council-model">
              <span className={`council-mark ${model.active ? 'run' : model.out ? 'off' : 'ok'}`} />
              {model.status}
            </span>
          ))}
      </div>
      <div className="council-meta">
        <span className="council-when">{pendingWords(bar, standing) ?? soFar(bar, now)}</span>
        {bar.canFinish || standing === 'finish' ? (
          <button type="button" className="btn council-btn" disabled={locked} title={FINISH_TIP} aria-label={FINISH_TIP} onClick={() => press('finish')}>
            Finish now
          </button>
        ) : null}
        <button type="button" className="btn council-btn" disabled={locked} title={STOP_TIP} aria-label={STOP_TIP} onClick={() => press('stop')}>
          Stop
        </button>
      </div>
      <CommandNote command={cmd} />
    </div>
  );
}
