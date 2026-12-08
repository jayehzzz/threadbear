import { v } from 'convex/values';
import { internal } from './_generated/api';
import { internalMutation, mutation, query, type MutationCtx, type QueryCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { accessValidator, fieldValidator } from './schema';
import {
  DEFAULT_LIST_LIMIT,
  MAX_LIST_LIMIT,
  MAX_TABLES_PER_ARTIFACT,
  ROW_ID_RE,
  applyRowPatch,
  validateRowData,
  validateTableSpecs,
  type ArtifactTableSpec,
} from '../../../runner/src/artifact-tables';

// 200 rows of at most 8 KiB stay well under a mutation's 16 MiB of reads.
const PURGE_BATCH = 200;
const TABLE_SCAN_LIMIT = MAX_TABLES_PER_ARTIFACT * 2;

export const tableSpecValidator = v.object({
  name: v.string(),
  access: accessValidator,
  maxRows: v.number(),
  fields: v.optional(v.array(fieldValidator)),
});

export const rowResultValidator = v.object({
  id: v.string(),
  data: v.any(),
  createdAt: v.number(),
  updatedAt: v.number(),
});

function randomRowId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function rowResult(row: Doc<'rows'>) {
  return { id: row.rowId, data: row.data, createdAt: row.createdAt, updatedAt: row.updatedAt };
}

function tableByName(ctx: QueryCtx, slug: string, name: string) {
  return ctx.db.query('tables').withIndex('by_slug_name', (q) => q.eq('slug', slug).eq('name', name)).unique();
}

function rowById(ctx: QueryCtx, tableId: Id<'tables'>, rowId: string) {
  return ctx.db.query('rows').withIndex('by_table_rowId', (q) => q.eq('tableId', tableId).eq('rowId', rowId)).unique();
}

// A dropped table's rows go in batches of their own, each its own mutation.
async function dropTable(ctx: MutationCtx, table: Doc<'tables'>) {
  await ctx.db.delete('tables', table._id);
  await ctx.scheduler.runAfter(0, internal.lib.purgeRowsBatch, { tableId: table._id });
}

export const purgeRowsBatch = internalMutation({
  args: { tableId: v.id('tables') },
  returns: v.null(),
  handler: async (ctx, { tableId }) => {
    const rows = await ctx.db.query('rows').withIndex('by_table', (q) => q.eq('tableId', tableId)).take(PURGE_BATCH);
    for (const row of rows) await ctx.db.delete('rows', row._id);
    if (rows.length === PURGE_BATCH) await ctx.scheduler.runAfter(0, internal.lib.purgeRowsBatch, { tableId });
    return null;
  },
});

export const syncTables = mutation({
  args: { slug: v.string(), tables: v.array(tableSpecValidator) },
  returns: v.union(
    v.object({ ok: v.literal(true), count: v.number() }),
    v.object({ ok: v.literal(false), error: v.string() }),
  ),
  handler: async (ctx, { slug, tables }) => {
    const validated = validateTableSpecs(tables);
    if (!validated.ok) return validated;
    const now = Date.now();
    const existing = await ctx.db.query('tables').withIndex('by_slug_name', (q) => q.eq('slug', slug)).take(TABLE_SCAN_LIMIT);
    const byName = new Map(existing.map((row) => [row.name, row]));
    const keep = new Set<string>();

    for (const spec of validated.tables) {
      keep.add(spec.name);
      const prev = byName.get(spec.name);
      if (prev) {
        // Always later than before, so the owner's watch (watchTables'
        // specAt) changes even when it's redeclared in the same millisecond
        // (Windows' clock moves in steps of up to 16 ms).
        await ctx.db.patch('tables', prev._id, { access: spec.access, maxRows: spec.maxRows, fields: spec.fields, updatedAt: Math.max(now, prev.updatedAt + 1) });
      } else {
        await ctx.db.insert('tables', {
          slug,
          name: spec.name,
          access: spec.access,
          maxRows: spec.maxRows,
          ...(spec.fields !== undefined ? { fields: spec.fields } : {}),
          rowCount: 0,
          updatedAt: now,
        });
      }
    }
    for (const prev of existing) {
      if (!keep.has(prev.name)) await dropTable(ctx, prev);
    }
    return { ok: true as const, count: validated.tables.length };
  },
});

export const listTables = query({
  args: { slug: v.string() },
  returns: v.array(tableSpecValidator),
  handler: async (ctx, { slug }) => {
    const rows = await ctx.db.query('tables').withIndex('by_slug_name', (q) => q.eq('slug', slug)).take(TABLE_SCAN_LIMIT);
    return rows
      .map((row): ArtifactTableSpec => ({
        name: row.name,
        access: row.access,
        maxRows: row.maxRows,
        ...(row.fields !== undefined ? { fields: row.fields } : {}),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  },
});

export const listRows = query({
  args: {
    slug: v.string(),
    table: v.string(),
    limit: v.optional(v.number()),
    order: v.optional(v.union(v.literal('asc'), v.literal('desc'))),
    // Where the last page ended (API 123): an export reads every row.
    cursor: v.optional(v.union(v.string(), v.null())),
  },
  returns: v.union(
    v.object({ ok: v.literal(true), rows: v.array(rowResultValidator), cursor: v.optional(v.string()) }),
    v.object({ ok: v.literal(false), code: v.union(v.literal('missing'), v.literal('invalid')), error: v.string() }),
  ),
  handler: async (ctx, { slug, table, limit, order, cursor }) => {
    const spec = await tableByName(ctx, slug, table);
    if (!spec) return { ok: false as const, code: 'missing' as const, error: `Table "${table}" does not exist.` };
    const take = Math.max(1, Math.min(MAX_LIST_LIMIT, Number.isInteger(limit) ? limit! : DEFAULT_LIST_LIMIT));
    let page;
    try {
      page = await ctx.db
        .query('rows')
        .withIndex('by_table', (q) => q.eq('tableId', spec._id))
        .order(order === 'asc' ? 'asc' : 'desc')
        .paginate({ numItems: take, cursor: cursor ?? null });
    } catch {
      // A cursor from another list, a different order, or made up.
      return { ok: false as const, code: 'invalid' as const, error: 'That page of rows is no longer valid. Load the list again.' };
    }
    return { ok: true as const, rows: page.page.map(rowResult), ...(page.isDone ? {} : { cursor: page.continueCursor }) };
  },
});

// How many rows each of a page's tables holds, for its owner.
export const tableCounts = query({
  args: { slug: v.string() },
  // `id` tells this table from one taken out and put back under its name.
  returns: v.array(v.object({ name: v.string(), rows: v.number(), id: v.string() })),
  handler: async (ctx, { slug }) => {
    const tables = await ctx.db.query('tables').withIndex('by_slug_name', (q) => q.eq('slug', slug)).take(TABLE_SCAN_LIMIT);
    return tables.map((t) => ({ name: t.name, rows: t.rowCount, id: t._id }));
  },
});

// What the owner's open Data view watches: it changes whenever a table is
// added, taken out, put back or redeclared, or any of its rows is added, changed or
// removed. Only the table documents are read, so it stays cheap to follow.
export const watchTables = query({
  args: { slug: v.string() },
  returns: v.array(v.object({ id: v.string(), rows: v.number(), version: v.number(), specAt: v.number() })),
  handler: async (ctx, { slug }) => {
    const tables = await ctx.db.query('tables').withIndex('by_slug_name', (q) => q.eq('slug', slug)).take(TABLE_SCAN_LIMIT);
    return tables.map((t) => ({ id: t._id, rows: t.rowCount, version: t.rowsVersion ?? 0, specAt: t.updatedAt }));
  },
});

export const addRow = mutation({
  args: {
    slug: v.string(),
    table: v.string(),
    data: v.any(),
    id: v.optional(v.string()),
    // A caller who may not list the table: an id that's already there is
    // answered exactly as a fresh add would be, so it can't read or probe rows.
    blind: v.optional(v.boolean()),
    // A visitor's source (artifacts.ts), and how many of the table's rows
    // it may hold at once, so one can't fill a table alone.
    source: v.optional(v.string()),
    sourceMax: v.optional(v.number()),
  },
  returns: v.union(
    v.object({ ok: v.literal(true), row: rowResultValidator, deduplicated: v.boolean() }),
    v.object({
      ok: v.literal(false),
      code: v.union(v.literal('missing'), v.literal('invalid'), v.literal('full'), v.literal('share')),
      error: v.string(),
    }),
  ),
  handler: async (ctx, { slug, table, data, id, blind, source, sourceMax }) => {
    const spec = await tableByName(ctx, slug, table);
    if (!spec) return { ok: false as const, code: 'missing' as const, error: `Table "${table}" does not exist.` };
    if (id !== undefined && !ROW_ID_RE.test(id)) {
      return { ok: false as const, code: 'invalid' as const, error: 'Row id must be 1-64 letters, digits, _ or -.' };
    }
    const validated = validateRowData(data, spec.fields);
    if (!validated.ok) return { ok: false as const, code: 'invalid' as const, error: validated.error };
    const full = { ok: false as const, code: 'full' as const, error: `Table "${table}" is full (${spec.maxRows} rows).` };
    const now = Date.now();

    if (blind && spec.rowCount >= spec.maxRows) return full;
    const existing = id !== undefined ? await rowById(ctx, spec._id, id) : null;
    if (existing) {
      if (blind) return { ok: true as const, deduplicated: false, row: { id: existing.rowId, data: validated.data, createdAt: now, updatedAt: now } };
      return { ok: true as const, deduplicated: true, row: rowResult(existing) };
    }
    if (spec.rowCount >= spec.maxRows) return full;
    if (source !== undefined && sourceMax !== undefined) {
      const held = await ctx.db.query('rows').withIndex('by_table_source', (q) => q.eq('tableId', spec._id).eq('source', source)).take(sourceMax);
      if (held.length >= sourceMax) return { ok: false as const, code: 'share' as const, error: `You've added as many rows to "${table}" as one visitor can (${sourceMax}).` };
    }

    const rowId = id ?? randomRowId();
    await ctx.db.insert('rows', { tableId: spec._id, rowId, data: validated.data, createdAt: now, updatedAt: now, ...(source !== undefined ? { source } : {}) });
    await ctx.db.patch('tables', spec._id, { rowCount: spec.rowCount + 1, rowsVersion: (spec.rowsVersion ?? 0) + 1 });
    return { ok: true as const, deduplicated: false, row: { id: rowId, data: validated.data, createdAt: now, updatedAt: now } };
  },
});

export const updateRow = mutation({
  args: {
    slug: v.string(),
    table: v.string(),
    id: v.string(),
    patch: v.any(),
  },
  returns: v.union(
    v.object({ ok: v.literal(true), row: rowResultValidator }),
    v.object({
      ok: v.literal(false),
      code: v.union(v.literal('missing'), v.literal('invalid')),
      error: v.string(),
    }),
  ),
  handler: async (ctx, { slug, table, id, patch }) => {
    const spec = await tableByName(ctx, slug, table);
    if (!spec) return { ok: false as const, code: 'missing' as const, error: `Table "${table}" does not exist.` };
    if (!ROW_ID_RE.test(id)) {
      return { ok: false as const, code: 'invalid' as const, error: 'Row id must be 1-64 letters, digits, _ or -.' };
    }
    const existing = await rowById(ctx, spec._id, id);
    if (!existing) return { ok: false as const, code: 'missing' as const, error: `Row "${id}" was not found.` };
    const merged = applyRowPatch(existing.data, patch, spec.fields);
    if (!merged.ok) return { ok: false as const, code: 'invalid' as const, error: merged.error };
    const validated = validateRowData(merged.data, spec.fields);
    if (!validated.ok) return { ok: false as const, code: 'invalid' as const, error: validated.error };
    const now = Date.now();
    await ctx.db.patch('rows', existing._id, { data: validated.data, updatedAt: now });
    // A counter, not the newest timestamp: two edits in one millisecond, or
    // saved out of order, still each change what the Data view watches.
    await ctx.db.patch('tables', spec._id, { rowsVersion: (spec.rowsVersion ?? 0) + 1 });
    return { ok: true as const, row: { id: existing.rowId, data: validated.data, createdAt: existing.createdAt, updatedAt: now } };
  },
});

export const removeRow = mutation({
  args: {
    slug: v.string(),
    table: v.string(),
    id: v.string(),
    // The table the caller saw (tableCounts' id): a different one under the
    // same name is missing to it.
    tableId: v.optional(v.string()),
    // When the caller saw the row: another under the same id since isn't it.
    createdAt: v.optional(v.number()),
  },
  returns: v.union(
    v.object({ ok: v.literal(true), removed: v.boolean() }),
    v.object({ ok: v.literal(false), code: v.union(v.literal('missing'), v.literal('invalid')), error: v.string() }),
  ),
  handler: async (ctx, { slug, table, id, tableId, createdAt }) => {
    const spec = await tableByName(ctx, slug, table);
    if (!spec || (tableId !== undefined && spec._id !== tableId)) {
      return { ok: false as const, code: 'missing' as const, error: `Table "${table}" has changed. Refresh to see it.` };
    }
    if (!ROW_ID_RE.test(id)) {
      return { ok: false as const, code: 'invalid' as const, error: 'Row id must be 1-64 letters, digits, _ or -.' };
    }
    const existing = await rowById(ctx, spec._id, id);
    if (!existing || (createdAt !== undefined && existing.createdAt !== createdAt)) return { ok: true as const, removed: false };
    await ctx.db.delete('rows', existing._id);
    await ctx.db.patch('tables', spec._id, { rowCount: Math.max(0, spec.rowCount - 1), rowsVersion: (spec.rowsVersion ?? 0) + 1 });
    return { ok: true as const, removed: true };
  },
});

export const purgeArtifact = mutation({
  args: { slug: v.string() },
  returns: v.null(),
  handler: async (ctx, { slug }) => {
    const tables = await ctx.db.query('tables').withIndex('by_slug_name', (q) => q.eq('slug', slug)).take(TABLE_SCAN_LIMIT);
    for (const table of tables) await dropTable(ctx, table);
    await ctx.scheduler.runAfter(0, internal.lib.purgeWriteLimitsBatch, { slug });
    return null;
  },
});

const limitsArg = v.array(v.object({ key: v.string(), slug: v.optional(v.string()), max: v.number(), windowMs: v.number() }));

// Whether one more write fits every limit given (fixed windows, each started
// by the first write after the last one ended), and if not, how long until
// all of them do. Nothing is counted: countWrite does that, once the write
// has gone through, in the same transaction.
const roomArgs = { limits: limitsArg };
const roomReturns = v.union(v.object({ ok: v.literal(true) }), v.object({ ok: v.literal(false), retryAfterMs: v.number() }));
async function room(ctx: QueryCtx, limits: (typeof limitsArg.type)) {
  const now = Date.now();
  let wait = 0;
  for (const limit of limits) {
    const row = await ctx.db.query('writeLimits').withIndex('by_key', (q) => q.eq('key', limit.key)).first();
    if (row && row.windowEnd > now && row.count >= limit.max) wait = Math.max(wait, row.windowEnd - now);
  }
  return wait > 0 ? { ok: false as const, retryAfterMs: wait } : { ok: true as const };
}

export const checkWrite = mutation({
  args: roomArgs,
  returns: roomReturns,
  handler: (ctx, { limits }) => room(ctx, limits),
});

// The same, from a query: reads through a page's data URL check their
// limits here, and count only now and then (artifacts.ts, READ_SAMPLE).
export const checkLimits = query({
  args: roomArgs,
  returns: roomReturns,
  handler: (ctx, { limits }) => room(ctx, limits),
});

// `by` counts a sampled read as the reads it stands for.
export const countWrite = mutation({
  args: { limits: limitsArg, by: v.optional(v.number()) },
  returns: v.null(),
  handler: async (ctx, { limits, by }) => {
    const now = Date.now();
    const n = by !== undefined && Number.isInteger(by) && by > 0 ? by : 1;
    for (const limit of limits) {
      const row = await ctx.db.query('writeLimits').withIndex('by_key', (q) => q.eq('key', limit.key)).first();
      if (row && row.windowEnd > now) await ctx.db.patch('writeLimits', row._id, { count: row.count + n });
      else if (row) await ctx.db.patch('writeLimits', row._id, { windowStart: now, windowEnd: now + limit.windowMs, count: n });
      else await ctx.db.insert('writeLimits', { key: limit.key, ...(limit.slug !== undefined ? { slug: limit.slug } : {}), windowStart: now, windowEnd: now + limit.windowMs, count: n });
    }
    return null;
  },
});

// A removed page's limits, a batch at a time.
export const purgeWriteLimitsBatch = internalMutation({
  args: { slug: v.string() },
  returns: v.null(),
  handler: async (ctx, { slug }) => {
    const limits = await ctx.db.query('writeLimits').withIndex('by_slug', (q) => q.eq('slug', slug)).take(PURGE_BATCH);
    for (const limit of limits) await ctx.db.delete('writeLimits', limit._id);
    if (limits.length === PURGE_BATCH) await ctx.scheduler.runAfter(0, internal.lib.purgeWriteLimitsBatch, { slug });
    return null;
  },
});

// Windows long over, a batch at a time (crons.ts): true when there may be more.
export const pruneWriteLimits = mutation({
  args: {},
  returns: v.boolean(),
  handler: async (ctx) => {
    const old = await ctx.db.query('writeLimits').withIndex('by_windowEnd', (q) => q.lt('windowEnd', Date.now())).take(PURGE_BATCH);
    for (const row of old) await ctx.db.delete('writeLimits', row._id);
    return old.length === PURGE_BATCH;
  },
});
