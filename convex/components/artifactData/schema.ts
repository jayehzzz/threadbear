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
  })
    .index('by_table', ['tableId', 'createdAt'])
    .index('by_table_rowId', ['tableId', 'rowId']),
});
