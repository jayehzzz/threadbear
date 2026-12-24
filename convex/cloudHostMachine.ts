// A personal cloud runner's machine on Fly as a state machine
// (docs/cloud-runner.md, docs/lifecycles.md): made once, woken for each
// message after that (cloudRunner.ts), and deleted. Whatever goes wrong
// before its runner checks in ends in `removing`, so a setup that failed
// never leaves a machine or disk being billed.
//
// Each step on Fly is an action (cloudHost.ts) that looks at what's there
// before it does anything, so one run twice changes nothing. The owner's
// calls carry the owner key in their args, and cloudHost.ts checks it
// before it sends.
import { defineMachine } from '@convex-dev/state-machines';
import { v } from 'convex/values';
import { appSchema } from './schema';
import { internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import type { MutationCtx } from './_generated/server';
import { CREATE_MS, HOST_BOOT_MS, REMOVE_MAX_MS, TRY_MS } from './cloudHostStates';

// Its key stops working at once. A try at making it that's still out there
// (or was late to start) is over by `settledAt`. The first look at Fly is now, and it's
// looked at again until nothing's left and nothing could still be made.
async function remove(ctx: MutationCtx, row: { _id: Id<'cloudHosts'>; runnerId: string; keyId: Id<'runnerKeys'> }, settledAt: number, error?: string) {
  await ctx.scheduler.runAfter(0, internal.cloudHost.dropKey, { runnerId: row.runnerId, keyId: row.keyId });
  await ctx.scheduler.runAfter(0, internal.cloudHost.destroy, { hostId: row._id });
  return { kind: 'removing' as const, settledAt, retryAt: Date.now() + TRY_MS, tries: 0, ...(error ? { error } : {}) };
}

export const cloudHost = defineMachine(
  appSchema,
  {
    name: 'cloudHost',
    table: 'cloudHosts',
    field: 'hostState',
    description: "The owner's cloud runner: one machine and disk in a Fly app of its own, made from the app, woken for messages, and deleted when the owner says or when it never came up.",
    callers: {
      owner: "Only the main Mac's runner makes or deletes it.",
      runner: "Only the runner on the machine, on the key it traded its boot token for, says it's up.",
    },
    events: {
      owner: { CREATE: {}, REMOVE: {}, FORGET: {} },
      runner: { READY: {} },
      server: { CREATED: { machineId: v.string() }, FAILED: { error: v.string() }, GONE: {}, REFUSED: {} },
    },
    guards: {
      timeLeft: 'It has been tried for less than ten minutes.',
      settled: 'No earlier try at making it can still be under way.',
      outOfReach: "Fly doesn't take the app's key any more, or this is a copy of another deployment's data, so it can't be deleted from here.",
      neverCameUp: 'It is being deleted because it never came up, not because the owner asked.',
    },
    states: {
      start: { on: { CREATE: { to: 'creating', effect: 'create', description: 'The owner has connected Fly and said who pays: its disk and machine are asked for.' } } },
      creating: {
        description: 'Fly is being asked for its disk and machine.',
        timers: { RETRY: { at: 'retryAt', description: "This try has had long enough, and hasn't said the machine is made." } },
        on: {
          CREATED: { to: 'booting', effect: 'created', description: 'The machine is made and is starting.' },
          FAILED: { to: 'removing', effect: 'failed', description: "Fly said no in a way that trying again won't change." },
          RETRY: [
            { guard: 'timeLeft', effect: 'createAgain', description: 'Another try, which finds whatever the last one made.' },
            { to: 'removing', effect: 'createTimeout', description: 'Ten minutes of trying: whatever was made is deleted.' },
          ],
          REMOVE: { to: 'removing', effect: 'cancel', description: 'The owner cancels: whatever was made is deleted.' },
        },
      },
      booting: {
        description: 'The machine is on, installing the runner and the CLIs. It checks in once they are there.',
        timers: { BOOT_TIMEOUT: { at: 'giveUpAt', description: "Fifteen minutes, and its runner hasn't checked in." } },
        on: {
          READY: { to: 'ready', effect: 'ready', description: "Its runner's first heartbeat. Its boot token stops working." },
          BOOT_TIMEOUT: { to: 'removing', effect: 'bootTimeout', description: 'It never came up, so it is deleted rather than left on.' },
          REMOVE: { to: 'removing', effect: 'remove', description: 'The owner cancels.' },
        },
      },
      ready: {
        description: 'In use: asleep when idle, and woken by a message (cloudRunner.ts).',
        on: { REMOVE: { to: 'removing', effect: 'remove', description: 'The owner deletes it, with everything on its disk.' } },
      },
      removing: {
        description: 'Its key is dead, and its machine, disk and app are being deleted. This goes on until Fly says they are gone.',
        timers: { RETRY: { at: 'retryAt', description: "Fly hasn't said it's all gone." } },
        on: {
          GONE: [
            { to: 'failed', guard: 'neverCameUp', effect: 'gone', description: 'Nothing is left on Fly. What went wrong is kept for the owner.' },
            { to: 'removed', guard: 'settled', effect: 'removed', description: 'Nothing is left on Fly, and the row goes in this step.' },
          ],
          REFUSED: { effect: 'refused', description: "Fly turned the app's key down: the owner is asked to delete the app on fly.io. It goes on being tried." },
          RETRY: { effect: 'removeAgain', description: 'Fly is asked again.' },
          FORGET: { to: 'removed', guard: 'outOfReach', effect: 'removed', description: 'The owner says they have deleted the app on fly.io themselves, or a copy of the data lets go of it.' },
        },
      },
      failed: {
        description: "It never came up, and nothing of it is on Fly. The owner can see why, and set one up again.",
        on: { REMOVE: { to: 'removed', effect: 'removed', description: 'The owner puts it away, or sets up another.' } },
      },
      removed: { description: 'Gone: the row is deleted in the step that put it here.' },
    },
  },
  {
    callers: { owner: () => true, runner: () => true },
    guards: {
      timeLeft: (_ctx, { state }) => state.giveUpAt > Date.now(),
      settled: (_ctx, { state }) => state.settledAt <= Date.now(),
      outOfReach: (_ctx, { row, state }) => state.refused === true || row.url !== process.env.CONVEX_CLOUD_URL,
      neverCameUp: (_ctx, { state }) => state.error !== undefined && state.settledAt <= Date.now(),
    },
    effects: {
      // cloudHost.ts add schedules the first try, as the row has no id yet.
      create: async () => ({ kind: 'creating' as const, retryAt: Date.now() + TRY_MS, giveUpAt: Date.now() + CREATE_MS }),
      createAgain: async (ctx, { id, state }) => {
        await ctx.scheduler.runAfter(0, internal.cloudHost.provision, { hostId: id });
        return { ...state, retryAt: Date.now() + TRY_MS };
      },
      created: async (_ctx, { event }) => ({ kind: 'booting' as const, machineId: event.machineId, giveUpAt: Date.now() + HOST_BOOT_MS }),
      failed: async (ctx, { row, state, event }) => remove(ctx as unknown as MutationCtx, row, state.retryAt + TRY_MS, event.error),
      createTimeout: async (ctx, { row }) => remove(ctx as unknown as MutationCtx, row, Date.now() + TRY_MS, "Fly couldn't make the machine. Try again in a while."),
      cancel: async (ctx, { row, state }) => remove(ctx as unknown as MutationCtx, row, state.retryAt + TRY_MS),
      ready: async (ctx, { id, state }) => {
        await ctx.db.patch('cloudHosts', id, { bootTokenHash: '' });
        return { kind: 'ready' as const, machineId: state.machineId, at: Date.now() };
      },
      bootTimeout: async (ctx, { row }) => remove(ctx as unknown as MutationCtx, row, Date.now(), "The machine started, but its runner didn't check in within 15 minutes."),
      remove: async (ctx, { row }) => remove(ctx as unknown as MutationCtx, row, Date.now()),
      refused: async (_ctx, { state }) => ({ ...state, refused: true }),
      removeAgain: async (ctx, { id, state }) => {
        await ctx.scheduler.runAfter(0, internal.cloudHost.destroy, { hostId: id });
        return { ...state, tries: state.tries + 1, retryAt: Date.now() + Math.min(TRY_MS * 2 ** Math.min(state.tries, 10), REMOVE_MAX_MS) };
      },
      gone: async (ctx, { id, state }) => {
        // Nothing left for the key to reach.
        await ctx.db.patch('cloudHosts', id, { sealed: '', bootTokenHash: '' });
        return { kind: 'failed' as const, error: state.error ?? '', at: Date.now() };
      },
      removed: async () => ({ kind: 'removed' as const, at: Date.now() }),
    },
  },
);
