// The owner's cloud runner on Fly, from the app (docs/cloud-runner.md):
// setting it up, handing its runner a key, and deleting it. Its lifecycle
// is cloudHostMachine.ts, what's asked of Fly is cloudFly.ts, and waking it
// for a message is cloudRunner.ts.
//
// The app's Fly key can make, wake and delete machines in that one app and
// reach nothing else in the account. It's sealed on the row, opened only in
// these actions, and never in a log, an error, a job's args or an answer.
import { ConvexError, v } from 'convex/values';
import { internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { action, internalAction, internalMutation, internalQuery, mutation, query, type ActionCtx, type MutationCtx } from './_generated/server';
import { cloudPlace, type CloudGrant } from './cloudControl';
import { destroy as destroyOnFly, FlyRefusal, provision as provisionOnFly } from './cloudFly';
import { actionAuth, checkRunnerId, runnerAuth, sha256 } from './lib';
import { cloudHost as host, machines } from './machines';
import { seal, sealKey, unseal } from './sealing';
import { canWake, endRunnerKey, putRunnerKey, runnerKeysFull } from './sync';

const BOOT_TOKEN = /^tbc_[0-9a-f]{64}$/;
const bad = (message: string) => new ConvexError({ kind: 'badArgs', message });
const conflict = (message: string) => new ConvexError({ kind: 'conflict', message });
const refused = () => new ConvexError({ kind: 'auth', message: 'That boot token is no good any more.' });
// Bound into the seal, so one runner's secrets can't be opened as another's.
const purpose = (runnerId: string) => `cloudHost:${runnerId}`;
type Secrets = { fly: string; boot: string };

const setup = {
  runnerId: v.string(), name: v.string(), ownerRunnerId: v.string(),
  app: v.string(), org: v.string(), region: v.string(), commit: v.string(), keyExpiresAt: v.number(),
};

/** Asks for a cloud runner. Answers once it's under way: `cloud` says how it's going. */
export const setUpCloud = action({
  args: { key: v.string(), flyKey: v.string(), ...setup },
  returns: v.null(),
  handler: async (ctx, { key, flyKey, ...s }) => {
    await actionAuth(ctx, key, 'setUpCloud');
    const url = process.env.CONVEX_CLOUD_URL ?? '';
    checkRunnerId(s.runnerId);
    // Fly's own shapes, as the values go into its paths; the runner id is its machine's name.
    if (!/^[a-z][a-z0-9-]{1,38}[a-z0-9]$/.test(s.runnerId) || !/^[a-z][a-z0-9-]{1,61}[a-z0-9]$/.test(s.app) || !/^[a-z0-9]{3}$/.test(s.region)
      || !/^[0-9a-f]{40}$/.test(s.commit) || !/^FlyV1 fm2_\S{1,8000}$/.test(flyKey) || !s.org.trim() || s.org.length > 200) throw bad("Those details don't look right for a cloud runner on Fly.");
    if (!Number.isSafeInteger(s.keyExpiresAt) || s.keyExpiresAt < Date.now() + 86_400_000) throw bad('That Fly key runs out too soon.');
    // The machine has to reach it from Fly.
    if (!/^https:\/\/[a-z0-9.-]+\.[a-z]+(?::\d+)?$/.test(url)) throw new ConvexError({ kind: 'config', message: 'A cloud runner needs a backend it can reach over https.' });
    const boot = 'tbc_' + Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, '0')).join('');
    const secrets: Secrets = { fly: flyKey, boot };
    const sealed = await seal(await sealKey(), new TextEncoder().encode(JSON.stringify(secrets)), purpose(s.runnerId));
    await ctx.runMutation(internal.cloudHost.add, {
      ...s, url, sealed, bootTokenHash: await sha256(boot),
      disk: 'tb_' + (await sha256(JSON.stringify([s.app, s.runnerId, url]))).slice(0, 20),
    });
    return null;
  },
});

export const add = machines.internalMutation({
  args: { ...setup, url: v.string(), disk: v.string(), sealed: v.string(), bootTokenHash: v.string() },
  returns: v.null(),
  handler: async (ctx, row) => {
    const had = await ctx.db.query('cloudHosts').first();
    if (had && !['failed', 'removed'].includes(had.hostState.kind)) throw conflict(had.hostState.kind === 'removing' ? 'The last cloud runner is still being deleted. Try again in a minute.' : 'There is a cloud runner already.');
    if (had) {
      if (had.hostState.kind === 'failed') await host.send(ctx, had._id, { type: 'REMOVE' });
      await host.purge(ctx, had._id);
    }
    // Its place among the runner keys now, with a hash nothing has: a runner
    // id that's taken or no room for another key is said here, not found out
    // by a machine as it boots.
    const keyId = await putRunnerKey(ctx as unknown as MutationCtx, row.runnerId, row.name, row.ownerRunnerId, false, `unclaimed:${row.bootTokenHash}`);
    const r = await host.create(ctx, { ...row, keyId, busyUntil: 0, createdAt: Date.now() } as never, { type: 'CREATE' });
    if (r.status !== 'done') throw conflict(`The cloud runner couldn't be set up: ${r.reasons.join(' ')}`);
    await ctx.scheduler.runAfter(0, internal.cloudHost.provision, { hostId: r.id as Id<'cloudHosts'> });
    return null;
  },
});

/**
 * Deletes the owner's cloud runner, with everything on its disk. False:
 * there isn't one. `gone`: the owner has deleted its app on fly.io
 * themselves, which only counts once Fly won't take the app's key.
 */
export const removeCloud = mutation({
  args: { key: v.string(), runnerId: v.string(), gone: v.optional(v.literal(true)) },
  returns: v.boolean(),
  handler: async (ctx, { key, runnerId, gone }) => {
    await runnerAuth(ctx, key, 'removeCloud');
    const row = await ctx.db.query('cloudHosts').first();
    if (row?.runnerId !== runnerId) return false;
    let r = await host.send(ctx, row._id, { type: 'REMOVE' });
    // A copy of the data on another deployment only lets go of it: the machine is the original's.
    const over = r.status === 'done' && r.to === 'removed';
    if (!over && (gone || row.url !== process.env.CONVEX_CLOUD_URL)) r = await host.send(ctx, row._id, { type: 'FORGET' });
    if (r.status === 'done' && r.to === 'removed') await ctx.scheduler.runAfter(0, internal.cloudHost.forget, { hostId: row._id });
    return true;
  },
});

// A `removed` row goes, and its place is free for another.
export const forget = machines.internalMutation({
  args: { hostId: v.id('cloudHosts') },
  returns: v.null(),
  handler: async (ctx, { hostId }) => {
    if ((await ctx.db.get('cloudHosts', hostId))?.hostState.kind === 'removed') await host.purge(ctx, hostId);
    return null;
  },
});

/** Which deployment this is and whether it can seal, for the Mac that deploys to it (cloud-runner.ts setSealKey). */
export const sealing = internalQuery({
  args: {},
  returns: v.object({ url: v.string(), canSeal: v.boolean() }),
  handler: async () => ({ url: process.env.CONVEX_CLOUD_URL ?? '', canSeal: Boolean(process.env.BOX_SEAL_KEY) }),
});

/** How the cloud runner is, for the app. `canSeal` false: BOX_SEAL_KEY has to be set before one can be made. `full`: there's no room for its runner key. */
export const cloud = query({
  args: { key: v.string() },
  returns: v.object({
    canSeal: v.boolean(),
    full: v.boolean(),
    runner: v.optional(v.object({
      runnerId: v.string(), name: v.string(), org: v.string(), region: v.string(), createdAt: v.number(), keyExpiresAt: v.number(),
      app: v.string(), state: v.string(), error: v.optional(v.string()), refused: v.optional(v.literal(true)),
    })),
  }),
  handler: async (ctx, { key }) => {
    await runnerAuth(ctx, key, 'cloud');
    const canSeal = Boolean(process.env.BOX_SEAL_KEY);
    const full = await runnerKeysFull(ctx);
    const row = await ctx.db.query('cloudHosts').first();
    if (!row) return { canSeal, full };
    const { kind } = row.hostState;
    const error = 'error' in row.hostState ? row.hostState.error : undefined;
    return { canSeal, full, runner: { runnerId: row.runnerId, name: row.name, org: row.org, region: row.region, createdAt: row.createdAt, keyExpiresAt: row.keyExpiresAt, app: row.app, state: kind, ...(error ? { error } : {}), ...('refused' in row.hostState && row.hostState.refused ? { refused: true as const } : {}) } };
  },
});

/**
 * A new machine's first call (fly-runner.sh): its boot token, and the hash
 * of the runner key it made, which never leaves its disk. The first hash is
 * the only one, so asking again after a lost answer changes nothing. The
 * token stops working once the runner has checked in.
 */
export const exchange = mutation({
  args: { bootToken: v.string(), keyHash: v.string() },
  returns: v.null(),
  handler: async (ctx, { bootToken, keyHash }) => {
    if (!BOOT_TOKEN.test(bootToken) || !/^[0-9a-f]{64}$/.test(keyHash)) throw refused();
    const hash = await sha256(bootToken);
    const row = await ctx.db.query('cloudHosts').withIndex('by_bootTokenHash', (q) => q.eq('bootTokenHash', hash)).unique();
    if (!row || !['creating', 'booting'].includes(row.hostState.kind)) throw refused();
    // The place kept for it (add), which goes if the runner is revoked first.
    const place = await ctx.db.get('runnerKeys', row.keyId);
    if (!place || place.revokedAt || ![keyHash, `unclaimed:${hash}`].includes(place.keyHash)) throw refused();
    await ctx.db.patch('runnerKeys', row.keyId, { keyHash });
    return null;
  },
});

// ------------------------------------------------------------ the steps on Fly

// One step at a time for a runner, whichever it is and however late it
// starts: longer than any step takes (cloudFly.ts, CALL_MS a call).
const STEP_MS = 180_000;
const spec = v.object({ app: v.string(), region: v.string(), runnerId: v.string(), url: v.string(), commit: v.string(), disk: v.string() });
export const begin = internalMutation({
  args: { hostId: v.id('cloudHosts'), state: v.union(v.literal('creating'), v.literal('removing')) },
  returns: v.union(v.null(), v.object({ sealed: v.string(), spec, lease: v.number() })),
  handler: async (ctx, { hostId, state }) => {
    const row = await ctx.db.get('cloudHosts', hostId);
    if (row?.hostState.kind !== state || row.busyUntil > Date.now() || row.url !== process.env.CONVEX_CLOUD_URL) return null;
    const lease = Date.now() + STEP_MS;
    await ctx.db.patch('cloudHosts', hostId, { busyUntil: lease });
    return { lease, sealed: row.sealed, spec: { app: row.app, region: row.region, runnerId: row.runnerId, url: row.url, commit: row.commit, disk: row.disk } };
  },
});

async function open(sealed: string, runnerId: string): Promise<Secrets> {
  return JSON.parse(new TextDecoder().decode(await unseal(await sealKey(), sealed, purpose(runnerId)))) as Secrets;
}

export const provision = internalAction({
  args: { hostId: v.id('cloudHosts') },
  returns: v.null(),
  handler: async (ctx, { hostId }) => {
    const s = await ctx.runMutation(internal.cloudHost.begin, { hostId, state: 'creating' });
    if (!s) return null;
    try {
      const { fly, boot } = await open(s.sealed, s.spec.runnerId);
      const made = await provisionOnFly(s.spec, fly, boot);
      await ctx.runMutation(internal.cloudHost.report, { hostId, lease: s.lease, event: { type: 'CREATED', ...made } });
    } catch (e) {
      // Anything else (no answer, Fly busy) is tried again by the machine's timer.
      await ctx.runMutation(internal.cloudHost.report, { hostId, lease: s.lease, ...(e instanceof FlyRefusal && !e.passing ? { event: { type: 'FAILED' as const, error: e.message } } : {}) });
    }
    return null;
  },
});

export const destroy = internalAction({
  args: { hostId: v.id('cloudHosts') },
  returns: v.null(),
  handler: async (ctx, { hostId }) => {
    const s = await ctx.runMutation(internal.cloudHost.begin, { hostId, state: 'removing' });
    if (!s) return null;
    let event: { type: 'GONE' } | { type: 'REFUSED' } | undefined;
    // A seal key that was changed leaves the app's key as lost as one Fly turns down.
    const fly = await open(s.sealed, s.spec.runnerId).then((x) => x.fly, () => undefined);
    if (!fly) event = { type: 'REFUSED' };
    else {
      try {
        if (await destroyOnFly(s.spec, fly)) event = { type: 'GONE' };
      } catch (e) {
        // The machine's timer asks again: only Fly's own list says it's gone.
        if (e instanceof FlyRefusal && e.key) event = { type: 'REFUSED' };
      }
    }
    await ctx.runMutation(internal.cloudHost.report, { hostId, lease: s.lease, ...(event ? { event } : {}) });
    return null;
  },
});

// A step is over, with what came of it if that changes anything.
export const report = machines.internalMutation({
  args: { hostId: v.id('cloudHosts'), lease: v.number(), event: v.optional(v.union(v.object({ type: v.literal('CREATED'), machineId: v.string() }), v.object({ type: v.literal('FAILED'), error: v.string() }), v.object({ type: v.literal('GONE') }), v.object({ type: v.literal('REFUSED') }))) },
  returns: v.null(),
  handler: async (ctx, { hostId, lease, event }) => {
    const row = await ctx.db.get('cloudHosts', hostId);
    if (!row) return null;
    // One that overran has no say any more: the next has looked at Fly since.
    if (row.busyUntil !== lease) return null;
    await ctx.db.patch('cloudHosts', hostId, { busyUntil: 0 });
    if (!event) return null;
    const r = await host.send(ctx, hostId, event);
    if (r.status === 'done' && r.to === 'removed') await host.purge(ctx, hostId);
    return null;
  },
});

// By its key, not its row, which may have gone by the time this runs. A key
// that's over already may have been replaced, and the new one isn't touched.
export const dropKey = internalMutation({
  args: { runnerId: v.string(), keyId: v.id('runnerKeys') },
  returns: v.null(),
  handler: async (ctx, { runnerId, keyId }) => {
    const key = await ctx.db.get('runnerKeys', keyId);
    if (key && !key.revokedAt) await endRunnerKey(ctx, runnerId);
    return null;
  },
});

// ------------------------------------------------------------ waking it

export const waking = internalQuery({
  args: {},
  returns: v.any(),
  handler: async (ctx) => {
    const place = await cloudPlace(ctx);
    if (!place || !await canWake(ctx, place)) return null;
    return { place, sealed: (await ctx.db.query('cloudHosts').first())!.sealed };
  },
});

/** The cloud runner to wake, with its Fly key: for cloudRunner.ts's actions alone. */
export async function openGrant(ctx: ActionCtx): Promise<CloudGrant | null> {
  const w = (await ctx.runQuery(internal.cloudHost.waking, {})) as { place: Omit<CloudGrant, 'token'>; sealed: string } | null;
  return w && { ...w.place, token: (await open(w.sealed, w.place.runnerId)).fly };
}
