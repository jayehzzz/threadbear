import { defineSchema, defineTable } from 'convex/server';
import { v } from 'convex/values';

export const accessValidator = v.union(
  v.literal('owner'),
  v.literal('public-read'),
  v.literal('public-write'),
  v.literal('public-read-write'),
);

export const fieldValidator = v.object({
  name: v.string(),
  type: v.union(v.literal('string'), v.literal('number'), v.literal('boolean'), v.literal('any')),
  required: v.optional(v.boolean()),
});

export default defineSchema({
  // Per-artifact table definitions declared by an artifact's HTML. `rowCount`
  // is kept in step with `rows`, so a full table answers without a scan.
  tables: defineTable({
    slug: v.string(),
    name: v.string(),
    access: accessValidator,
    maxRows: v.number(),
    fields: v.optional(v.array(fieldValidator)),
    rowCount: v.number(),
    // Bumped by every row added, changed or removed: what the owner's open
    // Data view watches (`watchTables`). Missing on tables made before it.
    rowsVersion: v.optional(v.number()),
    updatedAt: v.number(),
  })
    .index('by_slug_name', ['slug', 'name']),

  // Rows belong to one table document, not a (slug, name) pair: a table taken
  // out and put back under the same name is a new document, so rows still
  // waiting for their purge never show up in it and the purge never touches its rows.
  rows: defineTable({
    tableId: v.id('tables'),
    rowId: v.string(),
    data: v.any(),
    createdAt: v.number(),
    updatedAt: v.number(),
    // Who added it, for a visitor without owner access: a keyed hash of
    // where the request came from and the page (artifacts.ts), never shown.
    source: v.optional(v.string()),
  })
    .index('by_table', ['tableId', 'createdAt'])
    .index('by_table_rowId', ['tableId', 'rowId'])
    .index('by_table_source', ['tableId', 'source']),

  // How many writes visitors without owner access made in a window, per key
  // (one source on one page, one page, or everyone: artifacts.ts
  // VISITOR_WRITE_LIMITS). `slug` is missing on the deployment-wide one.
  writeLimits: defineTable({
    key: v.string(),
    slug: v.optional(v.string()),
    windowStart: v.number(),
    windowEnd: v.number(),
    count: v.number(),
  })
    .index('by_key', ['key'])
    .index('by_slug', ['slug'])
    .index('by_windowEnd', ['windowEnd']),
});
