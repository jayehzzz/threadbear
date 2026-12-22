// The in-memory backend's own promises, where tests of Convex functions
// rely on it acting as a deployment does (test/helpers/convex-memory.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { v } from 'convex/values';
import { call, memoryBackend } from '../helpers/convex-memory.ts';

type Ctx = ReturnType<typeof memoryBackend>['ctx'];
type Range = { lt(f: string, x: unknown): Range; lte(f: string, x: unknown): Range; gt(f: string, x: unknown): Range; gte(f: string, x: unknown): Range };

test('a function that throws keeps none of its writes, a nested call and its files and jobs included', async () => {
  const b = memoryBackend();
  const kept = await b.ctx.db.insert('archiveCounters', { name: 'rev', value: 1 });
  const gone = await b.ctx.db.insert('archiveCounters', { name: 'num', value: 1 });
  b.file('f1');
  const inner = { handler: async (ctx: Ctx) => ctx.db.insert('archiveCounters', { name: 'num', value: 5 }) };
  const fn = {
    handler: async (ctx: Ctx) => {
      await ctx.db.insert('archiveCounters', { name: 'rev', value: 4 });
      await ctx.db.patch(kept, { value: 2 });
      await ctx.db.replace(gone, { name: 'rev', value: 9 });
      await ctx.db.delete(gone);
      await ctx.storage.delete('f1');
      await ctx.scheduler.runAfter(1000, 'internal.x.y', {});
      await ctx.scheduler.runAt(5000, 'internal.x.z', {});
      await call(ctx, inner, {});
      throw new Error('no');
    },
  };
  await assert.rejects(call(b.ctx, fn, {}), /no/);
  assert.deepEqual(
    b.rows('archiveCounters').map((r) => [r._id, r.name, r.value]),
    [
      [kept, 'rev', 1],
      [gone, 'num', 1],
    ],
  );
  assert.equal(b.hasFile('f1'), true);
  assert.deepEqual(b.deleted, []);
  assert.deepEqual(b.scheduled, []);
  assert.deepEqual(b.pendingTimers(), []);
  // One that returns keeps them.
  await call(b.ctx, { handler: async (ctx: Ctx) => ctx.db.patch(kept, { value: 3 }) }, {});
  assert.equal(b.rows('archiveCounters')[0]!.value, 3);
});

test('a range orders values as Convex does: unset, then null, then numbers', async () => {
  const b = memoryBackend();
  // Written by the test, so not held to the schema: one row a kind of value.
  for (const [i, name] of [undefined, null, -5, 0, 7].entries()) await b.ctx.db.insert('archiveCounters', { value: i, ...(name === undefined ? {} : { name }) } as never);
  const at = async (f: (q: Range) => unknown) => (await b.ctx.db.query('archiveCounters').withIndex('by_name', f as never).collect()).map((r) => r.value as number);
  assert.deepEqual(await at((q) => q.lt('name', 0)), [0, 1, 2]);
  assert.deepEqual(await at((q) => q.lt('name', null)), [0]);
  assert.deepEqual(await at((q) => q.gt('name', -10)), [2, 3, 4]);
  assert.deepEqual(await at((q) => q.gte('name', null)), [1, 2, 3, 4]);
  assert.deepEqual(await at((q) => q.lte('name', -5)), [0, 1, 2]);
});

test('a function that throws undoes a component mutation it called, a job it cancelled, and history it recorded', async () => {
  const b = memoryBackend();
  const countWrite = { toString: () => 'components.artifactData.lib.countWrite' };
  const record = { toString: () => 'components.history.lib.record' };
  const limits = [{ key: 'k', windowMs: 60_000, max: 5 }];
  const job = await b.ctx.scheduler.runAt(5000, 'internal.x.z', {});
  const fn = {
    handler: async (ctx: Ctx) => {
      await ctx.runMutation(countWrite, { limits });
      await ctx.scheduler.cancel(job);
      await ctx.runMutation(record, { facts: [{ machine: 'm', subject: 's' }] });
      throw new Error('no');
    },
  };
  await assert.rejects(call(b.ctx, fn, {}), /no/);
  assert.deepEqual(b.componentRows('writeLimits'), []);
  assert.deepEqual(b.pendingTimers().map((t) => t.id), [job]);
  assert.deepEqual(b.history, []);
  // One that returns keeps them.
  await call(b.ctx, { handler: async (ctx: Ctx) => ctx.runMutation(countWrite, { limits }) }, {});
  assert.equal(b.componentRows('writeLimits').length, 1);
});

test('a return value its validator refuses fails the call, with none of its writes kept', async () => {
  const b = memoryBackend();

  const fn = { returns: v.null(), handler: async (ctx: Ctx) => (await ctx.db.insert('archiveCounters', { name: 'rev', value: 1 }), 5) };
  await assert.rejects(call(b.ctx, fn, {}), /return value/);
  assert.deepEqual(b.rows('archiveCounters'), []);
});
