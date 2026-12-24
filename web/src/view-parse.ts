// Reading a sentence into a saved view from the website: the Mac's runner
// does it with its model (tasks.parseView), asked through Convex as a
// command not tied to a thread (`phone:parseView`, answered as `result` on
// `phone:command`; contract: misc/tasks-saved-views/WEB-EDIT-CONTRACT.md,
// part A). The one place the website reaches it, so tasks-fixture.html can
// stand a fake in (`ViewParser`). What's done with an answer is
// task-view-edit.ts (readParseReply, judgeReply), tested there.
import type { ConvexReactClient } from 'convex/react';
import { api } from '../../convex/_generated/api';
import { followCommand } from './review-backend';
import { isOnline } from './view-logic';
import { explainRefusal, NO_ANSWER, readParseReply, type ParseReply } from './task-view-edit';

// phone:parseView({ token, runnerId, text, current? }), which queues the
// command and returns its id, as phone:slashCommands does.
const parseViewMutation = api.phone.parseView;

// How long the dialog waits for the Mac before saying so.
const PARSE_WAIT_MS = 60_000;

// Whether the Mac can read a sentence now: yes; offline; or too old to
// answer one (it would never say). Even a yes waits PARSE_WAIT_MS at most.
export type Reading = 'yes' | 'offline' | 'old';

// The runner the website asks: the one Tasks shows (task-workspace.tsx: the
// one picked, else the main Mac's, else the first with Tasks on), which is
// the runner that writes taskViews. `parseView` is set on a runner that
// reads sentences for the website, `askTask` on one that answers a task's
// Ask librarian box; each is read as an optional field.
export type ReaderRunner = { runnerId: string; lastSeenAt: string; draining: boolean; parseView?: boolean; askTask?: boolean };

// Whether that runner can read a sentence (or `can` do what else its flag
// says) now: one without the flag never
// answers (too old), and one that's offline or shutting down won't in time.
export function findReading(runner: ReaderRunner | undefined, nowMs: number, can: 'parseView' | 'askTask' = 'parseView'): Reading {
  if (!runner) return 'offline';
  if (runner[can] !== true) return 'old';
  return isOnline(runner, nowMs) && !runner.draining ? 'yes' : 'offline';
}

// Asks the Mac to read a sentence, with the view as it is when it's a
// change. Throws with plain words when it can't.
export type ViewParser = {
  reading: Reading;
  parse: (text: string, current?: Record<string, unknown>) => Promise<ParseReply>;
};

export function makeConvexParser(client: ConvexReactClient, token: string, runnerId: string, reading: Reading): ViewParser {
  return {
    reading,
    async parse(text, current) {
      const id = await client.mutation(parseViewMutation, { token, runnerId, text, ...(current ? { current } : {}) });
      const o = await followCommand(client, token, id, PARSE_WAIT_MS);
      if (o.kind === 'timedOut') throw new Error(NO_ANSWER);
      // A plain sentence from the runner or the backend.
      if (o.kind === 'failed') throw new Error(explainRefusal(o.note, current));
      return readParseReply(o.result);
    },
  };
}
