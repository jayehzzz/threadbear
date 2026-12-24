// Asks a thread's Mac what the pull requests on its page are, through Convex
// (phone:prStates, API 175; docs/convex-backend.md). Apart from the pill, which
// a page with no backend draws too.
import type { ConvexReactClient } from 'convex/react';
import { api } from '../../convex/_generated/api';
import { createPrFacts, readPrFacts, type PrFacts } from './pr-facts';
import { followCommand } from './review-backend';

const ANSWER_MS = 20_000;

export function askThreadPrs(client: ConvexReactClient, token: string, threadId: string): PrFacts {
  return createPrFacts(async (urls) => {
    const id = await client.mutation(api.phone.prStates, { token, threadId, urls });
    if (!id) return [];
    const o = await followCommand(client, token, id, ANSWER_MS);
    return o.kind === 'done' ? readPrFacts(o.result) : [];
  });
}
