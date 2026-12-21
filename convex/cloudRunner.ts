// Wake one ordinary runner on a private Fly Machine (docs/cloud-runner.md).
// Queued commands are the source of truth. Neither an external request nor
// the scheduled job alone can start a machine.
import { v } from 'convex/values';
import { internal } from './_generated/api';
import type { Doc, Id } from './_generated/dataModel';
import { internalAction, internalMutation, internalQuery, type MutationCtx, type QueryCtx } from './_generated/server';
import { readGrant, readIntervals, requestsCompute, startIfNeeded } from './cloudControl';
import { senderGone } from './commandSender';
import { command, machines } from './machines';
import { canWake, cleanUntaken } from './sync';

const identity = { keyId: v.string(), machineId: v.string() };
const work = { commandId: v.id('commands'), ...identity };
type Work = { commandId: Id<'commands'>; keyId: string; machineId: string };
const delays = [3_000, 5_000, 7_000, 9_000, 12_000, 15_000, 15_000, 14_000];
const failed = 'The cloud runner could not be reached. Check its connection and try again.';

// Only for the owner's setup CLI. Never return the grant, even to the CLI.
export const enrollment = internalQuery({
  args: { runnerId: v.string() },
  returns: v.object({ url: v.string(), keyId: v.union(v.string(), v.null()), configured: v.boolean(), current: v.union(v.null(), v.object({ runnerId: v.string(), keyId: v.string(), machineId: v.string(), volumeId: v.string(), app: v.string(), expiresAt: v.number(), revision: v.optional(v.string()) })) }),
  handler: async (ctx, { runnerId }) => {
    const grant = readGrant();
    const runner = await ctx.db.query('runners').withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId)).unique();
    const key = runner && !runner.box && !runner.byOwner ? await ctx.db.query('runnerKeys').withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId)).order('desc').first() : null;
    return {
      url: process.env.CONVEX_CLOUD_URL ?? '', keyId: key && key.revokedAt === undefined ? key._id : null, configured: !!process.env.CLOUD_RUNNER_FLY,
      current: grant ? { runnerId: grant.runnerId, keyId: grant.keyId, machineId: grant.machineId, volumeId: grant.volumeId, app: grant.app, expiresAt: grant.expiresAt, ...(grant.revision ? { revision: grant.revision } : {}) } : null,
    };
  },
});

async function problem(ctx: QueryCtx, c: Doc<'commands'>, job: Work) {
  const gone = await senderGone(ctx, c);
  if (gone) return { type: 'SENDER_GONE', note: gone } as const;
  if (c.threadId) {
    const thread = await ctx.db.query('threads').withIndex('by_threadId', (q) => q.eq('threadId', c.threadId!)).unique();
    if (thread?.runnerId !== c.runnerId) return { type: 'THREAD_ELSEWHERE', note: thread ? 'That thread is on another runner now.' : 'That thread has gone.' } as const;
  }
  const g = readGrant();
  if (!g || g.runnerId !== c.runnerId || g.machineId !== job.machineId || g.keyId !== job.keyId || !await canWake(ctx, g)) {
    return { type: 'WAKE_FAILED', note: failed } as const;
  }
  return null;
}

export const pending = internalQuery({
  args: work,
  returns: v.boolean(),
  handler: async (ctx, job) => {
    const c = await ctx.db.get('commands', job.commandId);
    return !!c && c.state === 'pending' && requestsCompute(c.kind, c.args) && !(await problem(ctx, c, job));
  },
});

// Arm the next check in the same transaction as each attempt. If an action
// drops out after asking Fly to start, the command still has its next check.
export const dispatch = machines.internalMutation({
  args: { ...work, attempt: v.number(), refusedUntil: v.optional(v.number()) },
  returns: v.null(),
  handler: async (ctx, { attempt, refusedUntil, ...job }) => {
    const c = await ctx.db.get('commands', job.commandId);
    if (!c || c.state !== 'pending' || !requestsCompute(c.kind, c.args)) return null;
    if (refusedUntil !== undefined && readGrant()?.expiresAt !== refusedUntil) return null; // replaced while in flight
    const why = await problem(ctx, c, job);
    const delay = delays[attempt];
    if (why || refusedUntil !== undefined || delay === undefined || Date.now() - c.createdAt > 90_000) {
      // Fly permission isn't needed to accept work on an already running
      // host. Give a busy runner time to take it. A refusal from the action
      // already has its next check armed.
      if ((!why || why.type === 'WAKE_FAILED') && delay !== undefined && Date.now() - c.createdAt < 90_000) {
        const runner = await ctx.db.query('runners').withIndex('by_runnerId', (q) => q.eq('runnerId', c.runnerId)).unique();
        const keyId = ctx.db.normalizeId('runnerKeys', job.keyId);
        const key = keyId ? await ctx.db.get('runnerKeys', keyId) : null;
        if (runner && Date.now() - runner.lastSeenAt < 70_000 && key?.runnerId === c.runnerId && key.revokedAt === undefined) {
          if (refusedUntil === undefined) await ctx.scheduler.runAfter(delay, internal.cloudRunner.dispatch, { ...job, attempt: attempt + 1 });
          return null;
        }
      }
      if ((await command.send(ctx, c._id, { type: why?.type ?? 'WAKE_FAILED' })).status === 'done') {
        await cleanUntaken(ctx as unknown as MutationCtx, c, why?.note ?? failed);
      }
    } else {
      await ctx.scheduler.runAfter(delay, internal.cloudRunner.dispatch, { ...job, attempt: attempt + 1 });
      await ctx.scheduler.runAfter(0, internal.cloudRunner.wake, job);
    }
    return null;
  },
});

export const wake = internalAction({
  args: work,
  returns: v.null(),
  handler: async (ctx, job) => {
    const grant = readGrant();
    if (!grant || grant.machineId !== job.machineId || grant.keyId !== job.keyId) return null;
    const needed = async (): Promise<boolean> => ctx.runQuery(internal.cloudRunner.pending, job);
    if (await needed() && await startIfNeeded(grant, needed) === 'refused') {
      await ctx.runMutation(internal.cloudRunner.dispatch, { ...job, attempt: 0, refusedUntil: grant.expiresAt });
    }
    return null;
  },
});

export const sample = internalAction({
  args: identity,
  returns: v.null(),
  handler: async (ctx, job) => {
    const g = readGrant();
    if (!g || g.machineId !== job.machineId || g.keyId !== job.keyId || g.expiresAt <= Date.now()) return null;
    const owner = await ctx.runQuery(internal.cloudRunner.enrollment, { runnerId: g.runnerId });
    if (owner.keyId !== g.keyId) return null;
    const intervals = await readIntervals(g);
    if (intervals.length) await ctx.runMutation(internal.cloudRunner.record, { ...job, intervals });
    return null;
  },
});

export const record = internalMutation({
  args: { ...identity, intervals: v.array(v.object({ from: v.number(), until: v.number(), running: v.boolean() })) },
  returns: v.null(),
  handler: async (ctx, { machineId, keyId, intervals }) => {
    const g = readGrant();
    if (!g || g.machineId !== machineId || g.keyId !== keyId || !await canWake(ctx, g)) return null;
    for (const interval of intervals) {
      const known = await ctx.db.query('cloudIntervals').withIndex('by_machine_until', q => q.eq('machineId', machineId).eq('until', interval.until)).first();
      if (!known) await ctx.db.insert('cloudIntervals', { machineId, ...interval });
    }
    return null;
  },
});

// The operator supplies regional prices for 30 days. Never extrapolate CPU
// usage beyond observed pairs or charge compute for a gap between pages.
export const usage = internalQuery({
  args: { machineId: v.string(), computeUsd30Days: v.number(), volumeUsd30Days: v.number() },
  returns: v.union(v.null(), v.object({
    from: v.number(), until: v.number(), runningMs: v.number(), stoppedMs: v.number(), unknownMs: v.number(),
    computeUsd: v.number(), volumeUsd: v.number(), more: v.boolean(),
  })),
  handler: async (ctx, { machineId, computeUsd30Days, volumeUsd30Days }) => {
    const rows = await ctx.db.query('cloudIntervals').withIndex('by_machine_until', q => q.eq('machineId', machineId)).order('desc').take(513);
    if (!rows.length) return null;
    const more = rows.length > 512;
    if (more) rows.pop();
    const from = rows[rows.length - 1]!.from;
    const until = rows[0]!.until;
    let runningMs = 0;
    let stoppedMs = 0;
    for (const row of rows) {
      if (row.running) runningMs += row.until - row.from;
      else stoppedMs += row.until - row.from;
    }
    const cost = (ms: number, price: number) => ms * price / (30 * 86_400_000);
    return {
      from, until, runningMs, stoppedMs, unknownMs: until - from - runningMs - stoppedMs, more,
      computeUsd: cost(runningMs, computeUsd30Days), volumeUsd: cost(until - from, volumeUsd30Days),
    };
  },
});
