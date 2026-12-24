// A personal cloud runner's machine on Fly as its state machine holds it
// (cloudHostMachine.ts, docs/cloud-runner.md, docs/lifecycles.md): one
// member per state, each with only its own data.
import { v } from 'convex/values';

// One try at making the disk and machine, which asks Fly a few things of up
// to 20 seconds each (cloudFly.ts). One that's slower holds the next back
// (cloudHost.ts begin).
export const TRY_MS = 90_000;
// Tries go on for this long, then what was made is deleted.
export const CREATE_MS = 10 * 60_000;
// From the machine being made to its runner's first heartbeat: the first
// boot downloads the release, its packages and the CLIs.
export const HOST_BOOT_MS = 15 * 60_000;
// Deleting never gives up, as what's left is billed: from a try's length
// up to an hour apart.
export const REMOVE_MAX_MS = 60 * 60_000;

export const hostStateV = v.union(
  // `retryAt`: when the next try starts if this one hasn't answered.
  v.object({ kind: v.literal('creating'), retryAt: v.number(), giveUpAt: v.number() }),
  v.object({ kind: v.literal('booting'), machineId: v.string(), giveUpAt: v.number() }),
  v.object({ kind: v.literal('ready'), machineId: v.string(), at: v.number() }),
  // Its machine, disk and app are being deleted, whether the owner asked or
  // it never came up (`error`). `settledAt`: when no earlier try can still
  // be making something. `refused`: Fly won't take the app's key any more,
  // so only the owner can say it's gone.
  v.object({ kind: v.literal('removing'), settledAt: v.number(), retryAt: v.number(), tries: v.number(), error: v.optional(v.string()), refused: v.optional(v.boolean()) }),
  // It never came up, and nothing of it is left on Fly.
  v.object({ kind: v.literal('failed'), error: v.string(), at: v.number() }),
  v.object({ kind: v.literal('removed'), at: v.number() }),
);
