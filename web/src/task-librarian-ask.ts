// Asking the librarian about a task from the website: the Mac's runner does
// it with its model, reached through Convex as an askTask command
// (docs/protocol/task-workspace.md, "Asking from the phone and the website").
// The one place the box reaches it, so tasks-fixture.html can stand a fake in.
import type { ConvexReactClient } from 'convex/react';
import type { Id } from '../../convex/_generated/dataModel';
import { api } from '../../convex/_generated/api';
import { followCommand } from './review-backend';
import { readReply, type AskedTurn, type Changes, type LibrarianReply } from './task-librarian';
import type { Reading } from './view-parse';

// One the Mac hasn't started by the first is taken back; one it has started
// gets the second as well.
const START_WAIT_MS = 45_000;
const ANSWER_WAIT_MS = 105_000;

export type LibrarianAsker = {
  /** Whether the Mac can answer now. */
  reading: Reading;
  /** Both throw with plain words when it can't. */
  ask: (taskId: string, text: string, turns: AskedTurn[]) => Promise<LibrarianReply>;
  apply: (changes: Changes, undo: boolean) => Promise<{ undo: Changes }>;
};

export function makeConvexAsker(client: ConvexReactClient, token: string, runnerId: string, reading: Reading): LibrarianAsker {
  const follow = async (commandId: Id<'commands'>): Promise<unknown> => {
    let o = await followCommand(client, token, commandId, START_WAIT_MS);
    if (o.kind === 'timedOut') {
      if (await client.mutation(api.phone.cancel, { token, commandId })) throw new Error('Your Mac isn’t answering, so nothing was changed. It may be asleep or offline.');
      o = await followCommand(client, token, commandId, ANSWER_WAIT_MS);
    }
    if (o.kind === 'timedOut') throw new Error('Your Mac started on that but hasn’t answered. Check the task before asking again.');
    if (o.kind === 'failed') throw new Error(o.note);
    return o.result;
  };
  return {
    reading,
    ask: async (taskId, text, turns) => readReply(await follow(await client.mutation(api.phone.askTask, { token, runnerId, taskId, text, ...(turns.length ? { turns } : {}) }))),
    apply: async (changes, undo) => ({ undo: readReply(await follow(await client.mutation(api.phone.applyTaskChanges, { token, runnerId, changes, ...(undo ? { undo } : {}) }))).undo ?? [] }),
  };
}
