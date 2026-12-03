import { ConvexError, v } from 'convex/values';
import { components, internal } from './_generated/api';
import { env, internalMutation, type MutationCtx, type QueryCtx } from './_generated/server';
import type { Id } from './_generated/dataModel';
import { ARTIFACT_PATH, ARTIFACT_SLUG, MAX_ARTIFACT_BYTES, slugFromUrl } from './artifactPage';
import {
  UNREAD_DECLARATION,
  canPerformTableOp,
  mayDropTables,
  parseArtifactTables,
  validateTableSpecs,
  type ArtifactTableSpec,
} from '../runner/src/artifact-tables';
import { checkPhoneToken, sha256 } from './lib';
import { utf8Bytes } from './runnerAccess';

export const artifactVisibility = v.union(v.literal('private'), v.literal('public'));
export type ArtifactVisibility = 'private' | 'public';

export const artifactTableAccess = v.union(
  v.literal('owner'),
  v.literal('public-read'),
  v.literal('public-write'),
  v.literal('public-read-write'),
);

export const artifactFieldSpec = v.object({
  name: v.string(),
  type: v.union(v.literal('string'), v.literal('number'), v.literal('boolean'), v.literal('any')),
  required: v.optional(v.boolean()),
});

export const artifactTableSpec = v.object({
  name: v.string(),
  access: artifactTableAccess,
  maxRows: v.number(),
  fields: v.optional(v.array(artifactFieldSpec)),
});

export const artifactDataRequest = v.union(
  v.object({ op: v.literal('tables') }),
  v.object({
    op: v.literal('list'),
    table: v.string(),
    limit: v.optional(v.number()),
    order: v.optional(v.union(v.literal('asc'), v.literal('desc'))),
    cursor: v.optional(v.union(v.string(), v.null())),
  }),
  v.object({
    op: v.literal('add'),
    table: v.string(),
    data: v.any(),
    id: v.optional(v.string()),
  }),
  v.object({
    op: v.literal('update'),
    table: v.string(),
    id: v.string(),
    patch: v.any(),
  }),
  v.object({
    op: v.literal('remove'),
    table: v.string(),
    id: v.string(),
    tableId: v.optional(v.string()),
    createdAt: v.optional(v.number()),
  }),
);

export const artifactDataResponse = v.union(
  v.object({ ok: v.literal(true), status: v.number(), result: v.any() }),
  v.object({ ok: v.literal(false), status: v.number(), error: v.string() }),
);

const INLINE_HTML_LIMIT = 512 * 1024;
const VIEW_TICKET_MS = 30_000;
const DATA_TOKEN_MS = 2 * 60 * 60_000;
const DIGEST_RE = /^[0-9a-f]{64}$/;
const DATA_TOKEN_RE = /^[a-f0-9]{48}$/;

export type ArtifactStorageDeps = {
  attachStorage: (storageId: Id<'_storage'>) => Promise<void>;
  freeStorage: (storageId: Id<'_storage'>) => Promise<void>;
};

async function bySlug(ctx: QueryCtx, slug: string) {
  if (!ARTIFACT_SLUG.test(slug)) return null;
  return ctx.db.query('artifacts').withIndex('by_slug', (q) => q.eq('slug', slug)).unique();
}

function artifactUrl(slug: string) {
  return new URL(ARTIFACT_PATH + slug, env.CONVEX_SITE_URL).href;
}

function visibilityOf(row: { visibility?: ArtifactVisibility } | null): ArtifactVisibility | null {
  if (!row) return null;
  return row.visibility ?? 'public';
}

function expectedMatches(expected: string | null | undefined, current: { slug: string } | null): boolean {
  if (expected === undefined) return true;
  if (expected === null) return current === null;
  return current !== null && slugFromUrl(expected) === current.slug;
}

type Payload = {
  html?: string;
  storageId?: Id<'_storage'>;
  digest?: string;
  tables?: ArtifactTableSpec[];
  tablesAmbiguous?: boolean;
};

type ValidatedPayload =
  | { ok: true; html?: string; storageId?: Id<'_storage'>; bytes: number; digest?: string; tables?: ArtifactTableSpec[] }
  | { ok: false; error: string };

async function validatePayload(
  ctx: MutationCtx,
  payload: Payload,
  deps?: ArtifactStorageDeps,
): Promise<ValidatedPayload> {
  const freeIfNeeded = async () => {
    if (payload.storageId && deps) await deps.freeStorage(payload.storageId);
  };
  const digest = payload.digest;
  if (digest !== undefined && !DIGEST_RE.test(digest)) {
    await freeIfNeeded();
    return { ok: false, error: 'Invalid file digest.' };
  }

  let resolvedTables: ArtifactTableSpec[] | undefined;
  if (payload.tables !== undefined) {
    const checked = validateTableSpecs(payload.tables);
    if (!checked.ok) {
      await freeIfNeeded();
      return checked;
    }
    resolvedTables = checked.tables;
  }

  if (payload.storageId !== undefined) {
    if (deps) await deps.attachStorage(payload.storageId);
    const meta = await ctx.db.system.get('_storage', payload.storageId);
    if (!meta || meta.size <= 0 || meta.size > MAX_ARTIFACT_BYTES) {
      await freeIfNeeded();
      return { ok: false, error: 'Use a nonempty HTML file up to 10 MiB.' };
    }
    return {
      ok: true,
      storageId: payload.storageId,
      bytes: meta.size,
      ...(digest ? { digest } : {}),
      ...(resolvedTables !== undefined ? { tables: resolvedTables } : {}),
    };
  }
  const html = payload.html;
  if (typeof html !== 'string' || !html.trim()) {
    return { ok: false, error: 'Use a nonempty HTML file up to 10 MiB.' };
  }
  const bytes = utf8Bytes(html);
  if (bytes > INLINE_HTML_LIMIT) {
    return { ok: false, error: 'Upload HTML files over 512 KiB via file storage.' };
  }
  if (resolvedTables === undefined) {
    const parsed = parseArtifactTables(html);
    if (!parsed.ok) return parsed;
    resolvedTables = parsed.tables;
  }
  return {
    ok: true,
    html,
    bytes,
    ...(digest ? { digest } : {}),
    tables: resolvedTables,
  };
}

type StoreResult =
  | { ok: true; url: string; visibility: ArtifactVisibility; digest: string | null; hasTables: boolean }
  | { ok: false; error: string };

const REVOKE_BATCH = 64;

// Every owner token for a page, in batches that schedule the next, so none
// outlives its page's tables however many were minted.
async function revokeDataTokensForSlug(ctx: MutationCtx, slug: string): Promise<void> {
  const batch = await ctx.db.query('artifactDataTokens').withIndex('by_slug', (q) => q.eq('slug', slug)).take(REVOKE_BATCH);
  for (const row of batch) await ctx.db.delete('artifactDataTokens', row._id);
  if (batch.length === REVOKE_BATCH) await ctx.scheduler.runAfter(0, internal.artifacts.revokeDataTokens, { slug });
}

export const revokeDataTokens = internalMutation({
  args: { slug: v.string() },
  returns: v.null(),
  handler: async (ctx, { slug }) => {
    await revokeDataTokensForSlug(ctx, slug);
    return null;
  },
});

async function storeArtifact(
  ctx: MutationCtx,
  title: string,
  payload: Payload,
  opts: {
    slug?: string;
    source?: string;
    visibility?: ArtifactVisibility;
    defaultVisibility: ArtifactVisibility;
    deps?: ArtifactStorageDeps;
  },
): Promise<StoreResult> {
  title = title.trim();
  if (!title || title.length > 120) {
    if (payload.storageId && opts.deps) await opts.deps.freeStorage(payload.storageId);
    return { ok: false, error: 'Use a title of 1 to 120 characters.' };
  }
  const validated = await validatePayload(ctx, payload, opts.deps);
  if (!validated.ok) return validated;
  const now = Date.now();

  if (opts.slug !== undefined) {
    const current = await bySlug(ctx, opts.slug);
    if (!current) {
      if (validated.storageId && opts.deps) await opts.deps.freeStorage(validated.storageId);
      return { ok: false, error: 'This artifact is unavailable.' };
    }
    const oldStorageId = current.storageId;
    // Existing legacy rows without `visibility` were public; preserve that on update.
    const nextVisibility = opts.visibility ?? current.visibility ?? 'public';
    const ambiguous = payload.tablesAmbiguous === true || (validated.html !== undefined && !mayDropTables(validated.html));
    if (validated.tables !== undefined && current.hasTables && ambiguous) {
      const kept = new Set(validated.tables.map((t) => t.name));
      const stored = await ctx.runQuery(components.artifactData.lib.listTables, { slug: current.slug });
      if (stored.some((t) => !kept.has(t.name))) {
        if (validated.storageId && opts.deps) await opts.deps.freeStorage(validated.storageId);
        return { ok: false, error: UNREAD_DECLARATION };
      }
    }
    const nextHasTables = validated.tables !== undefined ? validated.tables.length > 0 : Boolean(current.hasTables);
    if (validated.tables !== undefined && (validated.tables.length > 0 || current.hasTables)) {
      const synced = await ctx.runMutation(components.artifactData.lib.syncTables, {
        slug: opts.slug,
        tables: validated.tables,
      });
      if (!synced.ok) {
        if (validated.storageId && opts.deps) await opts.deps.freeStorage(validated.storageId);
        return synced;
      }
    }
    // Taking every table out ends the page's owner tokens: they carry the
    // generation they were minted in, and stale ones are pruned as they expire.
    const dataEpoch = (current.dataEpoch ?? 0) + (current.hasTables && !nextHasTables ? 1 : 0);
    await ctx.db.patch('artifacts', current._id, {
      title,
      html: validated.html,
      storageId: validated.storageId,
      bytes: validated.bytes,
      digest: validated.digest,
      visibility: nextVisibility,
      ...(nextHasTables ? { hasTables: true } : { hasTables: undefined }),
      ...(dataEpoch > 0 ? { dataEpoch } : {}),
      updatedAt: now,
    });
    if (oldStorageId && oldStorageId !== validated.storageId && opts.deps) {
      await opts.deps.freeStorage(oldStorageId);
    }
    return {
      ok: true,
      url: artifactUrl(opts.slug),
      visibility: nextVisibility,
      digest: validated.digest ?? null,
      hasTables: nextHasTables,
    };
  }

  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const fresh = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  if (await bySlug(ctx, fresh)) {
    if (validated.storageId && opts.deps) await opts.deps.freeStorage(validated.storageId);
    return { ok: false, error: 'Could not make a link. Try again.' };
  }
  const nextVisibility = opts.visibility ?? opts.defaultVisibility;
  const nextHasTables = Boolean(validated.tables && validated.tables.length > 0);
  if (validated.tables && validated.tables.length > 0) {
    const synced = await ctx.runMutation(components.artifactData.lib.syncTables, {
      slug: fresh,
      tables: validated.tables,
    });
    if (!synced.ok) {
      if (validated.storageId && opts.deps) await opts.deps.freeStorage(validated.storageId);
      return synced;
    }
  }
  await ctx.db.insert('artifacts', {
    slug: fresh,
    title,
    ...(validated.html !== undefined ? { html: validated.html } : {}),
    ...(validated.storageId !== undefined ? { storageId: validated.storageId } : {}),
    bytes: validated.bytes,
    ...(validated.digest !== undefined ? { digest: validated.digest } : {}),
    visibility: nextVisibility,
    ...(nextHasTables ? { hasTables: true } : {}),
    ...(opts.source ? { source: opts.source } : {}),
    updatedAt: now,
  });
  return {
    ok: true,
    url: artifactUrl(fresh),
    visibility: nextVisibility,
    digest: validated.digest ?? null,
    hasTables: nextHasTables,
  };
}

export const artifactChange = v.union(
  v.object({ action: v.literal('status') }),
  v.object({
    action: v.literal('sync'),
    title: v.string(),
    html: v.optional(v.string()),
    storageId: v.optional(v.id('_storage')),
    digest: v.optional(v.string()),
    visibility: v.optional(artifactVisibility),
    expected: v.optional(v.union(v.string(), v.null())),
    tables: v.optional(v.array(artifactTableSpec)),
    // The runner couldn't be sure of the page's declaration (mayDropTables
    // false): checked against the tables stored when this saves.
    tablesAmbiguous: v.optional(v.boolean()),
  }),
  v.object({
    action: v.literal('setVisibility'),
    visibility: artifactVisibility,
    expected: v.optional(v.string()),
  }),
  v.object({
    action: v.literal('publish'),
    expected: v.union(v.string(), v.null()),
    title: v.string(),
    html: v.optional(v.string()),
    storageId: v.optional(v.id('_storage')),
    digest: v.optional(v.string()),
    tables: v.optional(v.array(artifactTableSpec)),
    // The runner couldn't be sure of the page's declaration (mayDropTables
    // false): checked against the tables stored when this saves.
    tablesAmbiguous: v.optional(v.boolean()),
  }),
  v.object({ action: v.literal('unpublish'), expected: v.string() }),
);

export const artifactManageResult = v.object({
  url: v.union(v.string(), v.null()),
  visibility: v.union(artifactVisibility, v.null()),
  digest: v.union(v.string(), v.null()),
  hasTables: v.optional(v.boolean()),
  tables: v.optional(v.array(artifactTableSpec)),
  changed: v.boolean(),
  error: v.optional(v.string()),
});

export async function manageArtifact(
  ctx: MutationCtx,
  source: string,
  change: typeof artifactChange.type,
  deps: ArtifactStorageDeps,
) {
  if (!DIGEST_RE.test(source)) {
    if ('storageId' in change && change.storageId) await deps.freeStorage(change.storageId);
    return { url: null, visibility: null, digest: null, hasTables: false, changed: false, error: 'This file could not be identified.' };
  }
  const current = await ctx.db.query('artifacts').withIndex('by_source', (q) => q.eq('source', source)).unique();
  const url = current ? artifactUrl(current.slug) : null;
  const visibility = visibilityOf(current);
  const digest = current?.digest ?? null;
  const hasTables = Boolean(current?.hasTables);

  if (change.action === 'status') {
    // The stored tables too, so a runner can tell that unchanged bytes still
    // need their declaration sent (one synced by a runner from before API 121).
    const tables = current && hasTables ? await ctx.runQuery(components.artifactData.lib.listTables, { slug: current.slug }) : undefined;
    return { url, visibility, digest, hasTables, ...(tables ? { tables } : {}), changed: false };
  }

  if (!expectedMatches(change.expected, current)) {
    if ('storageId' in change && change.storageId) {
      await deps.freeStorage(change.storageId);
    }
    return { url, visibility, digest, hasTables, changed: false };
  }

  if (change.action === 'unpublish') {
    if (!current) return { url: null, visibility: null, digest: null, hasTables: false, changed: false };
    const oldStorageId = current.storageId;
    const oldSlug = current.slug;
    const hadTables = Boolean(current.hasTables);
    await ctx.db.delete('artifacts', current._id);
    if (oldStorageId) await deps.freeStorage(oldStorageId);
    if (hadTables) {
      await ctx.runMutation(components.artifactData.lib.purgeArtifact, { slug: oldSlug });
      await revokeDataTokensForSlug(ctx, oldSlug);
    }
    return { url: null, visibility: null, digest: null, hasTables: false, changed: true };
  }

  if (change.action === 'setVisibility') {
    if (!current) return { url: null, visibility: null, digest: null, hasTables: false, changed: false };
    if (visibility === change.visibility) {
      return { url, visibility, digest, hasTables, changed: true };
    }
    await ctx.db.patch('artifacts', current._id, {
      visibility: change.visibility,
      updatedAt: Date.now(),
    });
    return { url, visibility: change.visibility, digest, hasTables, changed: true };
  }

  if (change.action === 'sync' || change.action === 'publish') {
    const saved = await storeArtifact(
      ctx,
      change.title,
      { html: change.html, storageId: change.storageId, digest: change.digest, tables: change.tables, tablesAmbiguous: change.tablesAmbiguous },
      {
        slug: current?.slug,
        source,
        visibility: change.action === 'publish' ? 'public' : change.visibility,
        defaultVisibility: change.action === 'publish' ? 'public' : 'private',
        deps,
      },
    );
    // Return validation errors instead of throwing so any freed storageId deletion commits.
    if (!saved.ok) {
      return { url, visibility, digest, hasTables, changed: false, error: saved.error };
    }
    return { url: saved.url, visibility: saved.visibility, digest: saved.digest, hasTables: saved.hasTables, changed: true };
  }

  return { url, visibility, digest, hasTables, changed: false };
}

export async function issueViewTicket(
  ctx: MutationCtx,
  token: string,
  slug: string,
): Promise<{ ok: true; ticket: string } | { ok: false; status: 401 | 404 }> {
  let tokenId: Id<'tokens'>;
  try {
    tokenId = (await checkPhoneToken(ctx, token)).id;
  } catch {
    return { ok: false, status: 401 };
  }
  const current = await bySlug(ctx, slug);
  if (!current) return { ok: false, status: 404 };

  const now = Date.now();
  for (const stale of await ctx.db
    .query('artifactViews')
    .withIndex('by_expiresAt', (q) => q.lt('expiresAt', now))
    .take(32)) {
    await ctx.db.delete('artifactViews', stale._id);
  }
  const raw = crypto.getRandomValues(new Uint8Array(24));
  const ticket = Array.from(raw, (b) => b.toString(16).padStart(2, '0')).join('');
  await ctx.db.insert('artifactViews', {
    ticketHash: await sha256(ticket),
    slug,
    tokenId,
    expiresAt: now + VIEW_TICKET_MS,
  });
  return { ok: true, ticket };
}

async function takeViewTicket(ctx: MutationCtx, ticket: string, slug: string): Promise<{ tokenId?: Id<'tokens'> } | null> {
  const ticketHash = await sha256(ticket);
  const row = await ctx.db
    .query('artifactViews')
    .withIndex('by_ticketHash', (q) => q.eq('ticketHash', ticketHash))
    .first();
  if (!row) return null;
  await ctx.db.delete('artifactViews', row._id);
  const now = Date.now();
  if (row.slug !== slug || row.expiresAt <= now) return null;
  if (row.tokenId === undefined) return {};
  // A sign-in revoked in the ticket's 30 seconds opens nothing.
  const signIn = await ctx.db.get('tokens', row.tokenId);
  if (!signIn || signIn.revokedAt || signIn.expiresAt < now) return null;
  return { tokenId: row.tokenId };
}

export async function consumeViewTicket(ctx: MutationCtx, ticket: string, slug: string): Promise<boolean> {
  return (await takeViewTicket(ctx, ticket, slug)) !== null;
}

// The page's owner token is tied to the browser sign-in whose ticket made
// it: revoking that sign-in ends the token at once, not two hours later.
export async function consumeViewTicketAndMintDataToken(
  ctx: MutationCtx,
  ticket: string,
  slug: string,
  mintDataToken: boolean,
): Promise<{ allowed: boolean; dataToken?: string }> {
  const taken = await takeViewTicket(ctx, ticket, slug);
  if (!taken) return { allowed: false };
  if (!mintDataToken || taken.tokenId === undefined) return { allowed: true };
  const page = await bySlug(ctx, slug);
  if (!page?.hasTables) return { allowed: true };

  const now = Date.now();
  for (const stale of await ctx.db
    .query('artifactDataTokens')
    .withIndex('by_expiresAt', (q) => q.lt('expiresAt', now))
    .take(32)) {
    await ctx.db.delete('artifactDataTokens', stale._id);
  }
  const raw = crypto.getRandomValues(new Uint8Array(24));
  const dataToken = Array.from(raw, (b) => b.toString(16).padStart(2, '0')).join('');
  await ctx.db.insert('artifactDataTokens', {
    tokenHash: await sha256(dataToken),
    slug,
    tokenId: taken.tokenId,
    epoch: page.dataEpoch ?? 0,
    expiresAt: now + DATA_TOKEN_MS,
  });
  return { allowed: true, dataToken };
}

export async function verifyDataToken(ctx: QueryCtx, token: string, slug: string): Promise<boolean> {
  if (!DATA_TOKEN_RE.test(token) || !ARTIFACT_SLUG.test(slug)) return false;
  const tokenHash = await sha256(token);
  const row = await ctx.db
    .query('artifactDataTokens')
    .withIndex('by_tokenHash', (q) => q.eq('tokenHash', tokenHash))
    .first();
  const now = Date.now();
  if (!row || row.slug !== slug || row.expiresAt <= now) return false;
  const page = await bySlug(ctx, slug);
  if (!page?.hasTables || row.epoch !== (page.dataEpoch ?? 0)) return false;
  const signIn = await ctx.db.get('tokens', row.tokenId);
  return Boolean(signIn && !signIn.revokedAt && signIn.expiresAt >= now);
}

type DataRequest = typeof artifactDataRequest.type;
type DataResult = { ok: true; status: number; result: unknown } | { ok: false; status: number; error: string };
export const isReadRequest = (req: DataRequest) => req.op === 'tables' || req.op === 'list';

// Who's asking and whether they may: the page, its tables, and the table the
// request names, or the answer to send instead.
async function authorize(
  ctx: QueryCtx,
  slug: string,
  isOwner: boolean,
  req: DataRequest,
): Promise<{ ok: false; res: DataResult } | { ok: true; visibility: ArtifactVisibility; tables: ArtifactTableSpec[]; spec?: ArtifactTableSpec }> {
  const current = await bySlug(ctx, slug);
  if (!current || !current.hasTables) return { ok: false, res: { ok: false, status: 404, error: 'This artifact has no data tables.' } };
  const visibility = current.visibility ?? 'public';
  if (!isOwner && visibility !== 'public') return { ok: false, res: { ok: false, status: 401, error: 'Owner sign-in is required.' } };
  const tables = await ctx.runQuery(components.artifactData.lib.listTables, { slug });
  if (req.op === 'tables') return { ok: true, visibility, tables };
  const spec = tables.find((t) => t.name === req.table);
  if (!spec) return { ok: false, res: { ok: false, status: 404, error: `Table "${req.table}" does not exist.` } };
  if (!canPerformTableOp({ visibility, access: spec.access, isOwner, op: req.op })) {
    return { ok: false, res: { ok: false, status: 403, error: 'This action requires owner access.' } };
  }
  return { ok: true, visibility, tables, spec };
}

// `tables` and `list`, as a query: reads never take part in writers' conflicts.
export async function readArtifactData(ctx: QueryCtx, opts: { slug: string; isOwner: boolean; req: DataRequest }): Promise<DataResult> {
  const { slug, isOwner, req } = opts;
  const allowed = await authorize(ctx, slug, isOwner, req);
  if (!allowed.ok) return allowed.res;
  if (req.op === 'tables') {
    if (!isOwner) return { ok: true, status: 200, result: { mode: 'public', tables: allowed.tables.filter((t) => t.access !== 'owner') } };
    const counts = await ctx.runQuery(components.artifactData.lib.tableCounts, { slug });
    const byName = new Map(counts.map((c) => [c.name, c]));
    return { ok: true, status: 200, result: { mode: 'owner', tables: allowed.tables.map((t) => ({ ...t, rows: byName.get(t.name)?.rows ?? 0, id: byName.get(t.name)?.id })) } };
  }
  if (req.op !== 'list') return { ok: false, status: 400, error: 'Use a mutation for writes.' };
  const res = await ctx.runQuery(components.artifactData.lib.listRows, {
    slug,
    table: req.table,
    ...(req.limit !== undefined ? { limit: req.limit } : {}),
    ...(req.order !== undefined ? { order: req.order } : {}),
    ...(req.cursor !== undefined ? { cursor: req.cursor } : {}),
  });
  if (!res.ok) return { ok: false, status: res.code === 'invalid' ? 400 : 404, error: res.error };
  return { ok: true, status: 200, result: { rows: res.rows, ...(res.cursor ? { cursor: res.cursor } : {}) } };
}

export async function runArtifactData(ctx: MutationCtx, opts: { slug: string; isOwner: boolean; req: DataRequest }): Promise<DataResult> {
  const { slug, isOwner, req } = opts;
  if (isReadRequest(req)) return readArtifactData(ctx, opts);
  const allowed = await authorize(ctx, slug, isOwner, req);
  if (!allowed.ok) return allowed.res;
  if (req.op === 'add') {
    // A visitor who can add but not list gets the same answer whether or not
    // the id was there already, so adding can't be used to read rows.
    const blind = !canPerformTableOp({ visibility: allowed.visibility, access: allowed.spec!.access, isOwner, op: 'list' });
    // Ids are for callers who can read the table: a blind add with an id
    // could still learn whether that id exists (from the room left after it).
    if (blind && req.id !== undefined) return { ok: false, status: 400, error: 'Only add with an id to a table you can list.' };
    const res = await ctx.runMutation(components.artifactData.lib.addRow, {
      slug,
      table: req.table,
      data: req.data,
      ...(req.id !== undefined ? { id: req.id } : {}),
      ...(blind ? { blind: true } : {}),
    });
    if (!res.ok) return { ok: false, status: res.code === 'missing' ? 404 : res.code === 'full' ? 409 : 400, error: res.error };
    return { ok: true, status: 200, result: { row: res.row, deduplicated: res.deduplicated } };
  }
  if (req.op === 'update') {
    const res = await ctx.runMutation(components.artifactData.lib.updateRow, { slug, table: req.table, id: req.id, patch: req.patch });
    if (!res.ok) return { ok: false, status: res.code === 'missing' ? 404 : 400, error: res.error };
    return { ok: true, status: 200, result: { row: res.row } };
  }
  if (req.op !== 'remove') return { ok: false, status: 400, error: 'Unknown operation.' };
  const res = await ctx.runMutation(components.artifactData.lib.removeRow, { slug, table: req.table, id: req.id, ...(req.tableId !== undefined ? { tableId: req.tableId } : {}), ...(req.createdAt !== undefined ? { createdAt: req.createdAt } : {}) });
  if (!res.ok) return { ok: false, status: res.code === 'missing' ? 404 : 400, error: res.error };
  return { ok: true, status: 200, result: { removed: res.removed } };
}

async function visitorIsOwner(ctx: QueryCtx, slug: string, token: string | undefined): Promise<boolean | null> {
  if (token === undefined) return false;
  return (await verifyDataToken(ctx, token, slug)) ? true : null;
}

const SESSION_EXPIRED: DataResult = { ok: false, status: 401, error: 'Owner session expired. Reload the page to sign in again.' };

export async function readArtifactDataHttp(ctx: QueryCtx, opts: { slug: string; token?: string; req: DataRequest }): Promise<DataResult> {
  const isOwner = await visitorIsOwner(ctx, opts.slug, opts.token);
  if (isOwner === null) return SESSION_EXPIRED;
  return readArtifactData(ctx, { slug: opts.slug, isOwner, req: opts.req });
}

export async function runArtifactDataHttp(ctx: MutationCtx, opts: { slug: string; token?: string; req: DataRequest }): Promise<DataResult> {
  const isOwner = await visitorIsOwner(ctx, opts.slug, opts.token);
  if (isOwner === null) return SESSION_EXPIRED;
  return runArtifactData(ctx, { slug: opts.slug, isOwner, req: opts.req });
}

async function deleteUnusedArtifactBlob(ctx: MutationCtx, storageId: Id<'_storage'>) {
  if (await ctx.db.query('artifacts').withIndex('by_storageId', (q) => q.eq('storageId', storageId)).first()) return;
  if (await ctx.db.system.get('_storage', storageId)) await ctx.storage.delete(storageId);
}

// The deployment admin can still publish and manage files from the CLI.
export const publish = internalMutation({
  args: {
    title: v.string(),
    html: v.optional(v.string()),
    storageId: v.optional(v.id('_storage')),
    slug: v.optional(v.string()),
    visibility: v.optional(artifactVisibility),
    tables: v.optional(v.array(artifactTableSpec)),
  },
  returns: v.string(),
  handler: async (ctx, { title, html, storageId, slug, visibility, tables }) => {
    const saved = await storeArtifact(
      ctx,
      title,
      { html, storageId, tables },
      {
        slug,
        visibility,
        defaultVisibility: 'public',
        deps: {
          attachStorage: async () => {},
          freeStorage: (id) => deleteUnusedArtifactBlob(ctx, id),
        },
      },
    );
    if (!saved.ok) throw new ConvexError({ kind: 'badArgs', message: saved.error });
    return saved.url;
  },
});

export const unpublish = internalMutation({
  args: { slug: v.string() },
  returns: v.boolean(),
  handler: async (ctx, { slug }) => {
    const current = await bySlug(ctx, slug);
    if (!current) return false;
    const oldStorageId = current.storageId;
    const hadTables = Boolean(current.hasTables);
    await ctx.db.delete('artifacts', current._id);
    if (oldStorageId) await deleteUnusedArtifactBlob(ctx, oldStorageId);
    if (hadTables) {
      await ctx.runMutation(components.artifactData.lib.purgeArtifact, { slug });
      await revokeDataTokensForSlug(ctx, slug);
    }
    return true;
  },
});

export const data = internalMutation({
  args: { slug: v.string(), req: artifactDataRequest },
  returns: artifactDataResponse,
  handler: (ctx, { slug, req }) => runArtifactData(ctx, { slug, isOwner: true, req }),
});

export async function readPublished(ctx: QueryCtx, slug: string) {
  const current = await bySlug(ctx, slug);
  if (!current) return null;
  return {
    title: current.title,
    ...(current.html !== undefined ? { html: current.html } : {}),
    ...(current.storageId !== undefined ? { storageId: current.storageId } : {}),
    visibility: current.visibility ?? 'public',
    ...(current.hasTables ? { hasTables: true } : {}),
  };
}

// What the owner's open Data view follows (sync:artifactDataWatch): any
// change to the page's tables or their rows changes the answer.
export async function watchArtifactTables(ctx: QueryCtx, slug: string): Promise<Array<{ id: string; rows: number; version: number; specAt: number }>> {
  const current = await bySlug(ctx, slug);
  if (!current || !current.hasTables) return [];
  return ctx.runQuery(components.artifactData.lib.watchTables, { slug });
}

export async function readArtifactTables(ctx: QueryCtx, slug: string): Promise<ArtifactTableSpec[]> {
  const current = await bySlug(ctx, slug);
  if (!current || !current.hasTables) return [];
  return ctx.runQuery(components.artifactData.lib.listTables, { slug });
}
