import { v } from 'convex/values';

// A pending request for access to a private hosted HTML page expires after a day
// if the owner neither makes the page public nor ignores it.
export const ARTIFACT_ACCESS_REQUEST_TTL_MS = 24 * 60 * 60_000;

export const accessRequestStateV = v.union(
  v.object({ kind: v.literal('pending'), requestedAt: v.number(), expiresAt: v.number() }),
  v.object({ kind: v.literal('approved'), resolvedAt: v.number() }),
  v.object({ kind: v.literal('ignored'), resolvedAt: v.number() }),
  v.object({ kind: v.literal('expired'), resolvedAt: v.number() }),
);
