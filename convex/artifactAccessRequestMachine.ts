// A visitor's request to view a private hosted HTML page (API 129): starts
// pending when someone opens a private /a/<slug> link and asks for access, then
// moves to approved when the owner makes the page public, ignored when the owner
// dismisses it, or expired after 24 hours (or if the page is removed).
import { defineMachine } from '@convex-dev/state-machines';
import { internal } from './_generated/api';
import { appSchema } from './schema';
import { ARTIFACT_ACCESS_REQUEST_TTL_MS } from './artifactAccessRequestStates';

export const artifactAccessRequest = defineMachine(
  appSchema,
  {
    name: 'artifactAccessRequest',
    table: 'artifactAccessRequests',
    field: 'requestState',
    description: 'A visitor request to view a private hosted HTML page, waiting for the owner to make the page public or ignore it.',
    callers: {
      backend: 'Only backend mutations create and settle access requests after checking rate limits or owner authorization.',
    },
    events: {
      backend: {
        REQUEST: {},
        APPROVE: {},
        IGNORE: {},
        EXPIRE: {},
      },
    },
    states: {
      start: {
        on: {
          REQUEST: {
            to: 'pending',
            effect: 'startPending',
            description: 'A visitor on a private page asks the owner for access.',
          },
        },
      },
      pending: {
        description: 'Waiting for the owner to make the page public or ignore the request.',
        timers: {
          TIMED_OUT: {
            at: 'expiresAt',
            description: '24 hours passed without owner action, so the request expires.',
          },
        },
        on: {
          APPROVE: {
            to: 'approved',
            effect: 'approve',
            description: 'The owner made the page Anyone with link.',
          },
          IGNORE: {
            to: 'ignored',
            effect: 'ignore',
            description: 'The owner ignored the request.',
          },
          EXPIRE: {
            to: 'expired',
            effect: 'expire',
            description: 'The page was removed before the owner answered.',
          },
          TIMED_OUT: {
            to: 'expired',
            effect: 'expire',
            description: '24 hours passed without owner action.',
          },
        },
      },
      approved: {
        description: 'The page was made public.',
      },
      ignored: {
        description: 'The owner dismissed the request without changing visibility.',
      },
      expired: {
        description: 'The request expired or the page was unpublished.',
      },
    },
  },
  {
    callers: { backend: () => true },
    effects: {
      startPending: async () => {
        const now = Date.now();
        return { kind: 'pending' as const, requestedAt: now, expiresAt: now + ARTIFACT_ACCESS_REQUEST_TTL_MS };
      },
      approve: async () => ({ kind: 'approved' as const, resolvedAt: Date.now() }),
      ignore: async () => ({ kind: 'ignored' as const, resolvedAt: Date.now() }),
      expire: async (ctx, { row }) => {
        const pending = await ctx.db
          .query('artifactAccessRequests')
          .withIndex('by_slug_state', (q) => q.eq('slug', row.slug).eq('requestState.kind', 'pending'))
          .take(2);
        if (!pending.some((r) => r._id !== row._id)) {
          await ctx.scheduler.runAfter(0, internal.push.clear, { threadId: row.pushId });
        }
        return { kind: 'expired' as const, resolvedAt: Date.now() };
      },
    },
  },
);
