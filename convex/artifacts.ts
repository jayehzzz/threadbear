import { ConvexError, v } from 'convex/values';
import { components, internal } from './_generated/api';
import { env, internalMutation, internalQuery, type MutationCtx, type QueryCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { ARTIFACT_PATH, ARTIFACT_SLUG, MAX_ARTIFACT_BYTES, sanitizeRequesterName, slugFromUrl } from './artifactPage';
import {
  UNREAD_DECLARATION,
  canPerformTableOp,
  mayDropTables,
  parseArtifactTables,
  validateTableSpecs,
  type ArtifactTableSpec,
} from '../runner/src/artifact-tables';
import { checkPhoneToken, sha256 } from './lib';
import { artifactAccessRequest } from './machines';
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
// A read through the data URL also says whose read limits it went against.
const readCounted = v.optional(v.union(v.literal('owner'), v.literal('visitor')));
export const artifactDataReadResponse = v.union(
  v.object({ ok: v.literal(true), status: v.number(), result: v.any(), counted: readCounted }),
  v.object({ ok: v.literal(false), status: v.number(), error: v.string(), counted: readCounted }),
);

const INLINE_HTML_LIMIT = 512 * 1024;
const VIEW_TICKET_MS = 30_000;
const DATA_TOKEN_MS = 2 * 60 * 60_000;
const MINUTE = 60_000;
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

// Every hosted page, for the owner's Live pages list (API 137): what the
// list shows of each and the `source` the runner pairs with its own record
// of the file. Read once by a runner as it starts and when its list is refreshed,
// not followed, so a page saving doesn't read the whole table again.
export const ARTIFACT_LIST_MAX = 2000;
export const artifactListItem = v.object({
  url: v.string(),
  title: v.string(),
  visibility: artifactVisibility,
  hasTables: v.boolean(),
  source: v.optional(v.string()),
  bytes: v.optional(v.number()),
  updatedAt: v.optional(v.number()),
});

export async function listArtifacts(ctx: QueryCtx): Promise<(typeof artifactListItem.type)[]> {
  const rows = await ctx.db.query('artifacts').order('desc').take(ARTIFACT_LIST_MAX);
  return rows.map((row) => ({
    url: artifactUrl(row.slug),
    title: row.title,
    visibility: row.visibility ?? 'public',
    hasTables: Boolean(row.hasTables),
    ...(row.source !== undefined ? { source: row.source } : {}),
    ...(row.bytes !== undefined ? { bytes: row.bytes } : {}),
    updatedAt: row.updatedAt ?? Math.floor(row._creationTime),
  }));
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
    if (current.bodyId) await ctx.db.delete('artifactBodies', current.bodyId);
    await ctx.db.patch('artifacts', current._id, {
      ...await invalidatePreview(ctx, current),
      title,
      html: undefined,
      bodyId: validated.html === undefined ? undefined : await ctx.db.insert('artifactBodies', { html: validated.html }),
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
    ...(validated.html !== undefined ? { bodyId: await ctx.db.insert('artifactBodies', { html: validated.html }) } : {}),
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
    if (current.bodyId) await ctx.db.delete('artifactBodies', current.bodyId);
    if (current.previewId) await ctx.db.delete('artifactCards', current.previewId);
    await ctx.db.delete('artifacts', current._id);
    if (oldStorageId) await deps.freeStorage(oldStorageId);
    if (hadTables) {
      await ctx.runMutation(components.artifactData.lib.purgeArtifact, { slug: oldSlug });
      await revokeDataTokensForSlug(ctx, oldSlug);
    }
    await settlePendingAccessRequests(ctx, oldSlug, 'EXPIRE');
    return { url: null, visibility: null, digest: null, hasTables: false, changed: true };
  }

  if (change.action === 'setVisibility') {
    if (!current) return { url: null, visibility: null, digest: null, hasTables: false, changed: false };
    if (visibility === change.visibility) {
      return { url, visibility, digest, hasTables, changed: true };
    }
    await ctx.db.patch('artifacts', current._id, {
      ...await invalidatePreview(ctx, current),
      visibility: change.visibility,
      updatedAt: Date.now(),
    });
    if (change.visibility === 'public') {
      await settlePendingAccessRequests(ctx, current.slug, 'APPROVE');
    }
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
    if (saved.visibility === 'public' && current) {
      await settlePendingAccessRequests(ctx, current.slug, 'APPROVE');
    }
    return { url: saved.url, visibility: saved.visibility, digest: saved.digest, hasTables: saved.hasTables, changed: true };
  }

  return { url, visibility, digest, hasTables, changed: false };
}

// Signing in to a hosted page (Daybreak 247). Every load of a private page,
// or of ?owner=1, trades the browser's token for a 30 s ticket (POST /a/auth)
// and the ticket for a two-hour owner token when the page has tables, so a
// phone or browser token, a stale or stolen one included, could otherwise
// make rows without end. Each sign-in is counted before anything is written,
// per sign-in (the device's token), per sign-in and page, per source
// (X-Forwarded-For, as VISITOR_WRITE_LIMITS), per page and deployment-wide;
// a request the limits refuse writes nothing. Reloading a page now and then
// is far inside them: 30 sign-ins to one page in ten minutes is one every 20
// seconds. And what's live is capped whatever the rate: a sign-in keeps at
// most LIVE_TICKETS tickets and, of owner tokens, LIVE_TOKENS_PER_PAGE for one
// page and LIVE_TOKENS in all, the oldest going to make room, so the newest
// load always gets one that works. Revoking the sign-in drops the rest
// (dropSignInViews).
export const VIEW_LIMITS = {
  signIn: [{ max: 60, windowMs: 10 * MINUTE }, { max: 300, windowMs: 24 * 60 * MINUTE }],
  signInPage: [{ max: 30, windowMs: 10 * MINUTE }],
  source: [{ max: 120, windowMs: 10 * MINUTE }],
  page: [{ max: 120, windowMs: 10 * MINUTE }],
  everyone: [{ max: 300, windowMs: 10 * MINUTE }, { max: 2000, windowMs: 24 * 60 * MINUTE }],
} as const;
export const LIVE_TICKETS = 8;
export const LIVE_TOKENS_PER_PAGE = 8;
export const LIVE_TOKENS = 32;
// How many of a sign-in's rows one mint reads: its live ones and then some,
// so rows from before these caps (or expired ones not yet swept) go too.
const LIVE_SCAN = 64;

async function viewLimits(tokenId: Id<'tokens'>, slug: string, source: string | undefined): Promise<Limit[]> {
  const { signIn, signInPage, source: perSource, page, everyone } = VIEW_LIMITS;
  const from = await sha256(`${process.env.RUNNER_KEY ?? ''}\nview\n${source ?? ''}`);
  return [
    ...signIn.map((l) => ({ key: `view:signIn:${l.windowMs}:${tokenId}`, ...l })),
    ...signInPage.map((l) => ({ key: `view:signInPage:${l.windowMs}:${tokenId}:${slug}`, slug, ...l })),
    ...perSource.map((l) => ({ key: `view:source:${l.windowMs}:${from}`, ...l })),
    ...page.map((l) => ({ key: `view:page:${l.windowMs}:${slug}`, slug, ...l })),
    ...everyone.map((l) => ({ key: `view:everyone:${l.windowMs}`, ...l })),
  ];
}

export async function issueViewTicket(
  ctx: MutationCtx,
  token: string,
  slug: string,
  source?: string,
): Promise<{ ok: true; ticket: string } | { ok: false; status: 401 | 404 } | { ok: false; status: 429; retryAfterMs: number }> {
  let tokenId: Id<'tokens'>;
  try {
    tokenId = (await checkPhoneToken(ctx, token)).id;
  } catch {
    return { ok: false, status: 401 };
  }
  // Check the limits before looking up the page and count the sign-in once the
  // page is known to be there, so a made-up slug leaves no counter behind.
  if (!ARTIFACT_SLUG.test(slug)) return { ok: false, status: 404 };
  const limits = await viewLimits(tokenId, slug, source);
  const room = await ctx.runMutation(components.artifactData.lib.checkWrite, { limits });
  if (!room.ok) return { ok: false, status: 429, retryAfterMs: room.retryAfterMs };
  const current = await bySlug(ctx, slug);
  if (!current) return { ok: false, status: 404 };
  await ctx.runMutation(components.artifactData.lib.countWrite, { limits });

  const now = Date.now();
  for (const stale of await ctx.db
    .query('artifactViews')
    .withIndex('by_expiresAt', (q) => q.lt('expiresAt', now))
    .take(32)) {
    await ctx.db.delete('artifactViews', stale._id);
  }
  // Room for this one: the sign-in's oldest tickets go past LIVE_TICKETS.
  const mine = await ctx.db
    .query('artifactViews')
    .withIndex('by_tokenId_expiresAt', (q) => q.eq('tokenId', tokenId))
    .take(LIVE_SCAN);
  for (const old of mine.slice(0, Math.max(0, mine.length - (LIVE_TICKETS - 1)))) {
    await ctx.db.delete('artifactViews', old._id);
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
  const epoch = page.dataEpoch ?? 0;
  await makeRoomForDataToken(ctx, taken.tokenId, slug, epoch, now);
  const raw = crypto.getRandomValues(new Uint8Array(24));
  const dataToken = Array.from(raw, (b) => b.toString(16).padStart(2, '0')).join('');
  await ctx.db.insert('artifactDataTokens', {
    tokenHash: await sha256(dataToken),
    slug,
    tokenId: taken.tokenId,
    epoch,
    expiresAt: now + DATA_TOKEN_MS,
  });
  return { allowed: true, dataToken };
}

// Before a sign-in gets another owner token (VIEW_LIMITS): its expired ones
// and this page's from an older epoch (which open nothing now) go, then its
// oldest for this page past LIVE_TOKENS_PER_PAGE, then its oldest anywhere
// past LIVE_TOKENS. Only hashes are kept, so an old token can't be handed
// out again: a reload gets a new one and the oldest stops working, which
// for a tab left open that long means reloading it.
async function makeRoomForDataToken(ctx: MutationCtx, tokenId: Id<'tokens'>, slug: string, epoch: number, now: number): Promise<void> {
  const mine = await ctx.db
    .query('artifactDataTokens')
    .withIndex('by_tokenId_expiresAt', (q) => q.eq('tokenId', tokenId))
    .take(LIVE_SCAN);
  const live: typeof mine = [];
  for (const row of mine) {
    if (row.expiresAt <= now || (row.slug === slug && row.epoch !== epoch)) await ctx.db.delete('artifactDataTokens', row._id);
    else live.push(row);
  }
  const thisPage = live.filter((row) => row.slug === slug);
  const overPage = new Set(thisPage.slice(0, Math.max(0, thisPage.length - (LIVE_TOKENS_PER_PAGE - 1))).map((row) => row._id));
  for (const id of overPage) await ctx.db.delete('artifactDataTokens', id);
  const rest = live.filter((row) => !overPage.has(row._id));
  for (const row of rest.slice(0, Math.max(0, rest.length - (LIVE_TOKENS - 1)))) await ctx.db.delete('artifactDataTokens', row._id);
}

// A revoked or lapsed sign-in's tickets and owner tokens (Daybreak 247), a
// batch at a time: tokens.ts dropDevices starts it once a revoke's devices
// are gone, and the hourly expired sweep (sync:dropExpiredSenders) for the
// ones that ran out. They open nothing already (takeViewTicket and
// verifyDataToken check the sign-in); this takes the rows.
const DROP_VIEWS_BATCH = 100;
export const dropSignInViews = internalMutation({
  args: { tokenId: v.id('tokens') },
  returns: v.null(),
  handler: async (ctx, { tokenId }) => {
    const signIn = await ctx.db.get('tokens', tokenId);
    if (signIn && !signIn.revokedAt && signIn.expiresAt >= Date.now()) return null;
    let left = DROP_VIEWS_BATCH;
    for (const row of await ctx.db.query('artifactViews').withIndex('by_tokenId_expiresAt', (q) => q.eq('tokenId', tokenId)).take(left)) {
      await ctx.db.delete('artifactViews', row._id);
      left--;
    }
    if (left > 0) {
      for (const row of await ctx.db.query('artifactDataTokens').withIndex('by_tokenId_expiresAt', (q) => q.eq('tokenId', tokenId)).take(left)) {
        await ctx.db.delete('artifactDataTokens', row._id);
        left--;
      }
    }
    if (left === 0) await ctx.scheduler.runAfter(0, internal.artifacts.dropSignInViews, { tokenId });
    return null;
  },
});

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

const NO_TABLES: DataResult = { ok: false, status: 404, error: 'This artifact has no data tables.' };
// The same answer for a page that isn't there, told apart only so a read of
// one doesn't count (and leave limits behind for a made-up slug).
const NO_PAGE: DataResult = { ...NO_TABLES };

// Who's asking and whether they may: the page, its tables, and the table the
// request names, or the answer to send instead.
async function authorize(
  ctx: QueryCtx,
  slug: string,
  isOwner: boolean,
  req: DataRequest,
): Promise<{ ok: false; res: DataResult } | { ok: true; visibility: ArtifactVisibility; tables: ArtifactTableSpec[]; spec?: ArtifactTableSpec }> {
  const current = await bySlug(ctx, slug);
  if (!current) return { ok: false, res: NO_PAGE };
  if (!current.hasTables) return { ok: false, res: NO_TABLES };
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

// `limits`, when given, are the ones this write counts against: a visitor's,
// or the owner's budget for writes through the page (ownerWriteLimits). The
// owner's own Data view in the app (sync:artifactData) gives none.
export async function runArtifactData(ctx: MutationCtx, opts: { slug: string; isOwner: boolean; req: DataRequest; visitor?: Visitor; limits?: Limit[] }): Promise<DataResult> {
  const { slug, isOwner, req, visitor } = opts;
  if (isReadRequest(req)) return readArtifactData(ctx, opts);
  if (isOwner && visitor === undefined && opts.limits !== undefined) return ownerWrite(ctx, slug, req, opts.limits);
  const allowed = await authorize(ctx, slug, isOwner, req);
  if (!allowed.ok) return allowed.res;
  if (visitor === undefined) return (await writeRow(ctx, slug, req, allowed, isOwner, undefined)).result;
  const limits = visitorLimits(slug, visitor);
  const room = await ctx.runMutation(components.artifactData.lib.checkWrite, { limits });
  if (!room.ok) return tooMany(room.retryAfterMs);
  const res = await writeRow(ctx, slug, req, allowed, isOwner, visitor.who);
  if (res.changed) await ctx.runMutation(components.artifactData.lib.countWrite, { limits });
  return res.result;
}

// The owner's write through a page: the page's scripts make these, so every
// one tried counts, before it's looked at (a missing table included), not
// just changes. The token already proved the page is there.
async function ownerWrite(ctx: MutationCtx, slug: string, req: DataRequest, limits: Limit[]): Promise<DataResult> {
  const room = await ctx.runMutation(components.artifactData.lib.checkWrite, { limits });
  if (!room.ok) return tooMany(room.retryAfterMs);
  await ctx.runMutation(components.artifactData.lib.countWrite, { limits });
  const allowed = await authorize(ctx, slug, true, req);
  if (!allowed.ok) return allowed.res;
  return (await writeRow(ctx, slug, req, allowed, true, undefined)).result;
}

// The write itself, and whether it changed anything: only a change counts
// against a visitor's limits.
async function writeRow(ctx: MutationCtx, slug: string, req: DataRequest, allowed: { visibility: ArtifactVisibility; spec?: ArtifactTableSpec }, isOwner: boolean, visitor: string | undefined): Promise<{ result: DataResult; changed: boolean }> {
  const done = (result: DataResult, changed = result.ok) => ({ result, changed });
  if (req.op === 'add') {
    // A visitor who can add but not list gets the same answer whether or not
    // the id was there already, so adding can't be used to read rows.
    const blind = !canPerformTableOp({ visibility: allowed.visibility, access: allowed.spec!.access, isOwner, op: 'list' });
    // Ids are for callers who can read the table: a blind add with an id
    // could still learn whether that id exists (from the room left after it).
    if (blind && req.id !== undefined) return done({ ok: false, status: 400, error: 'Only add with an id to a table you can list.' });
    const res = await ctx.runMutation(components.artifactData.lib.addRow, {
      slug,
      table: req.table,
      data: req.data,
      ...(req.id !== undefined ? { id: req.id } : {}),
      ...(blind ? { blind: true } : {}),
      ...(visitor !== undefined ? { source: visitor, sourceMax: visitorShare(allowed.spec!.maxRows) } : {}),
    });
    if (!res.ok) return done({ ok: false, status: res.code === 'missing' ? 404 : res.code === 'full' ? 409 : res.code === 'share' ? 429 : 400, error: res.error });
    return done({ ok: true, status: 200, result: { row: res.row, deduplicated: res.deduplicated } }, !res.deduplicated);
  }
  if (req.op === 'update') {
    const res = await ctx.runMutation(components.artifactData.lib.updateRow, { slug, table: req.table, id: req.id, patch: req.patch });
    if (!res.ok) return done({ ok: false, status: res.code === 'missing' ? 404 : 400, error: res.error });
    return done({ ok: true, status: 200, result: { row: res.row } });
  }
  if (req.op !== 'remove') return done({ ok: false, status: 400, error: 'Unknown operation.' });
  const res = await ctx.runMutation(components.artifactData.lib.removeRow, { slug, table: req.table, id: req.id, ...(req.tableId !== undefined ? { tableId: req.tableId } : {}), ...(req.createdAt !== undefined ? { createdAt: req.createdAt } : {}) });
  if (!res.ok) return done({ ok: false, status: res.code === 'missing' ? 404 : 400, error: res.error });
  return done({ ok: true, status: 200, result: { removed: res.removed } }, res.removed);
}

async function visitorIsOwner(ctx: QueryCtx, slug: string, token: string | undefined): Promise<boolean | null> {
  if (token === undefined) return false;
  return (await verifyDataToken(ctx, token, slug)) ? true : null;
}

const SESSION_EXPIRED: DataResult = { ok: false, status: 401, error: 'Owner session expired. Reload the page to sign in again.' };

// A read through the data URL, once its limits allow it (readLimits), checked
// before anything of the page is read. `counted` says whose limits it went
// against, for the HTTP route to count it by (countArtifactRead); a page
// that isn't there counts against none.
export async function readArtifactDataHttp(ctx: QueryCtx, opts: { slug: string; token?: string; source?: string; req: DataRequest }): Promise<DataResult & { counted?: 'owner' | 'visitor' }> {
  const isOwner = await visitorIsOwner(ctx, opts.slug, opts.token);
  if (isOwner === null) return SESSION_EXPIRED;
  const room = await ctx.runQuery(components.artifactData.lib.checkLimits, { limits: await readLimits(opts.slug, isOwner, opts.source) });
  if (!room.ok) return tooMany(room.retryAfterMs, 'requests');
  const res = await readArtifactData(ctx, { slug: opts.slug, isOwner, req: opts.req });
  return res === NO_PAGE ? res : { ...res, counted: isOwner ? 'owner' : 'visitor' };
}

// Writes from visitors without owner access (Daybreak 233), so one visitor
// can't fill a page's table and lock everyone else out:
// - a source (where the request came from, as the HTTP route saw it) may
//   hold a share of a table's rows (visitorShare) and make 30 changes in ten
//   minutes and 100 a day to a page (a quarter of its day), and 100 in ten
//   minutes across all of them (so one address can't use
//   up the deployment's allowance for every page). Requests with no address
//   all count as one source;
// - a page takes 200 changes in ten minutes and 400 a day from visitors,
//   however many sources they come from;
// - the deployment takes 1000 in ten minutes.
// Limits are checked once the request is allowed, and only a write that
// changed something counts, so requests for missing pages, tables or rights,
// repeated adds and removes of rows already gone cost nothing. The owner's
// writes never count here (they have a budget of their own, OWNER_WRITE_LIMITS).
export const VISITOR_WRITE_LIMITS = {
  source: [{ max: 30, windowMs: 10 * MINUTE }, { max: 100, windowMs: 24 * 60 * MINUTE }],
  sourceAnywhere: { max: 100, windowMs: 10 * MINUTE },
  share: { fraction: 0.1, min: 5 },
  page: [{ max: 200, windowMs: 10 * MINUTE }, { max: 400, windowMs: 24 * 60 * MINUTE }],
  everyone: { max: 1000, windowMs: 10 * MINUTE },
} as const;

// Keyed with the owner key, so the hash can't be turned back into an address.
// One hash for the page (rows and its limits go with it), one for anywhere.
type Visitor = { who: string; anywhere: string };
async function visitorSource(slug: string, source: string): Promise<Visitor> {
  const key = process.env.RUNNER_KEY ?? '';
  return { who: await sha256(`${key}\n${slug}\n${source}`), anywhere: await sha256(`${key}\n*\n${source}`) };
}

type Limit = { key: string; slug?: string; max: number; windowMs: number };
function visitorLimits(slug: string, { who, anywhere }: Visitor): Limit[] {
  const { source, sourceAnywhere, page, everyone } = VISITOR_WRITE_LIMITS;
  return [
    ...source.map((l) => ({ key: `source:${l.windowMs}:${who}`, slug, ...l })),
    { key: `visitor:${anywhere}`, ...sourceAnywhere },
    ...page.map((l) => ({ key: `page:${l.windowMs}:${slug}`, slug, ...l })),
    { key: 'everyone', ...everyone },
  ];
}

// Rows one source may hold at once: a tenth of the table, at least 5 (a
// household on one address), but never more than half of it.
export function visitorShare(maxRows: number): number {
  const { fraction, min } = VISITOR_WRITE_LIMITS.share;
  return Math.min(Math.max(min, Math.ceil(maxRows * fraction)), Math.max(1, Math.floor(maxRows / 2)));
}

function tooMany(retryAfterMs: number, what: 'changes' | 'requests' = 'changes'): { ok: false; status: number; error: string } {
  const minutes = Math.max(1, Math.ceil(retryAfterMs / MINUTE));
  const hours = Math.ceil(minutes / 60);
  const wait = minutes === 1 ? 'a minute' : minutes <= 60 ? `${minutes} minutes` : hours === 1 ? 'an hour' : `${hours} hours`;
  return { ok: false, status: 429, error: `Too many ${what} to this page right now. Try again in ${wait}.` };
}

// Reads through a page's data URL (Daybreak 244): a page's scripts, or anyone
// with its link on a public page, could otherwise ask without end. Counting
// every read would put a write behind each one, so the route counts one read
// in READ_SAMPLE, as READ_SAMPLE reads: the counts are right on average, and
// a limit is checked on every read (so reads at the same moment near a limit,
// or a count lost to a busy moment, can go a little over). Per ten minutes: a
// source may make 1200 reads of a page (2 a second, what the viewer lets one
// page's scripts make) and 3000 across all pages, a page takes 6000 from
// visitors, the deployment 30000 in all, and the
// owner's reads through a page 1200 of their own, so visitors can't use up
// the owner's. The app's own Data view (sync:artifactData) never counts.
export const READ_SAMPLE = 10;
export const READ_LIMITS = {
  source: { max: 1200, windowMs: 10 * MINUTE },
  sourceAnywhere: { max: 3000, windowMs: 10 * MINUTE },
  page: { max: 6000, windowMs: 10 * MINUTE },
  everyone: { max: 30_000, windowMs: 10 * MINUTE },
  owner: { max: 1200, windowMs: 10 * MINUTE },
} as const;

async function readLimits(slug: string, isOwner: boolean, source: string | undefined): Promise<Limit[]> {
  const { owner, source: perSource, sourceAnywhere, page, everyone } = READ_LIMITS;
  if (isOwner) return [{ key: `read:owner:${slug}`, slug, ...owner }];
  const { who, anywhere } = await visitorSource(slug, source ?? '');
  return [
    { key: `read:source:${who}`, slug, ...perSource },
    { key: `read:visitor:${anywhere}`, ...sourceAnywhere },
    { key: `read:page:${slug}`, slug, ...page },
    { key: 'read:everyone', ...everyone },
  ];
}

export async function countArtifactRead(ctx: MutationCtx, opts: { slug: string; source?: string; counted: 'owner' | 'visitor' }): Promise<null> {
  const limits = await readLimits(opts.slug, opts.counted === 'owner', opts.source);
  await ctx.runMutation(components.artifactData.lib.countWrite, { limits, by: READ_SAMPLE });
  return null;
}

// The owner's writes through a page (Daybreak 244): the page's scripts make
// them with the owner's token, so a page an agent wrote could change rows
// without end. 1000 every ten minutes (a full table's worth) and 5000 a day,
// apart from visitors', each write tried counting whether or not it changed
// anything. The app's Data view never counts.
export const OWNER_WRITE_LIMITS = [{ max: 1000, windowMs: 10 * MINUTE }, { max: 5000, windowMs: 24 * 60 * MINUTE }] as const;
const ownerWriteLimits = (slug: string): Limit[] => OWNER_WRITE_LIMITS.map((l) => ({ key: `owner:${l.windowMs}:${slug}`, slug, ...l }));

export async function runArtifactDataHttp(ctx: MutationCtx, opts: { slug: string; token?: string; source?: string; req: DataRequest }): Promise<DataResult> {
  const isOwner = await visitorIsOwner(ctx, opts.slug, opts.token);
  if (isOwner === null) return SESSION_EXPIRED;
  if (isOwner) return runArtifactData(ctx, { slug: opts.slug, isOwner, req: opts.req, limits: ownerWriteLimits(opts.slug) });
  const visitor = await visitorSource(opts.slug, opts.source ?? '');
  return runArtifactData(ctx, { slug: opts.slug, isOwner, req: opts.req, visitor });
}

export const pruneWriteLimits = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    if (await ctx.runMutation(components.artifactData.lib.pruneWriteLimits, {})) await ctx.scheduler.runAfter(0, internal.artifacts.pruneWriteLimits, {});
    return null;
  },
});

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
    if (saved.visibility === 'public' && slug) {
      await settlePendingAccessRequests(ctx, slug, 'APPROVE');
    }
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
    if (current.bodyId) await ctx.db.delete('artifactBodies', current.bodyId);
    if (current.previewId) await ctx.db.delete('artifactCards', current.previewId);
    await ctx.db.delete('artifacts', current._id);
    if (oldStorageId) await deleteUnusedArtifactBlob(ctx, oldStorageId);
    if (hadTables) {
      await ctx.runMutation(components.artifactData.lib.purgeArtifact, { slug });
      await revokeDataTokensForSlug(ctx, slug);
    }
    await settlePendingAccessRequests(ctx, slug, 'EXPIRE');
    return true;
  },
});

export const data = internalMutation({
  args: { slug: v.string(), req: artifactDataRequest },
  returns: artifactDataResponse,
  handler: (ctx, { slug, req }) => runArtifactData(ctx, { slug, isOwner: true, req }),
});

async function invalidatePreview(ctx: MutationCtx, page: { previewId?: Id<'artifactCards'>; previewVersion?: number }) {
  if (page.previewId) await ctx.db.delete('artifactCards', page.previewId);
  return { previewId: undefined, previewVersion: (page.previewVersion ?? 0) + 1 };
}

// A gate waiting for approval polls 20 times a minute. Allow several tabs
// at one address. Count polls separately so the last poll that reports
// approval can still be followed by a page load.
export const PAGE_GET_LIMITS = { source: 120, shared: 1200 } as const;
export const admitPageGet = internalMutation({
  args: { slug: v.string(), source: v.string(), poll: v.boolean() },
  returns: v.number(),
  handler: async (ctx, { slug, source, poll }) => {
    const { who } = await visitorSource(slug, source);
    const max = source ? PAGE_GET_LIMITS.source : PAGE_GET_LIMITS.shared;
    const limits = [{ key: `get:${poll ? 'poll' : 'page'}:${who}`, slug, max, windowMs: MINUTE }];
    const room = await ctx.runMutation(components.artifactData.lib.checkWrite, { limits });
    if (!room.ok) return room.retryAfterMs;
    // Missing links mustn't leave counter rows behind.
    if (await bySlug(ctx, slug)) await ctx.runMutation(components.artifactData.lib.countWrite, { limits });
    return 0;
  },
});

const previewArgs = { slug: v.string(), version: v.number() };

async function findPreviewPage(ctx: QueryCtx, slug: string, version: number) {
  const page = await bySlug(ctx, slug);
  return page && visibilityOf(page) === 'public' && (page.previewVersion ?? 0) === version ? page : null;
}

export const readPreview = internalQuery({
  args: previewArgs,
  returns: v.union(v.null(), v.object({ png: v.bytes() }), v.object({
    title: v.string(), html: v.optional(v.string()), storageId: v.optional(v.id('_storage')),
  })),
  handler: async (ctx, { slug, version }) => {
    const page = await findPreviewPage(ctx, slug, version);
    if (!page) return null;
    if (page.previewId) {
      const cached = await ctx.db.get('artifactCards', page.previewId);
      if (cached) return { png: cached.png };
    }
    const html = await readInlineHtml(ctx, page);
    return { title: page.title, html, storageId: page.storageId };
  },
});

// The page may have changed, gone private or been deleted during rendering.
export const savePreview = internalMutation({
  args: { ...previewArgs, png: v.bytes() },
  returns: v.boolean(),
  handler: async (ctx, { slug, version, png }) => {
    const page = await findPreviewPage(ctx, slug, version);
    if (!page) return false;
    if (!page.previewId) {
      const previewId = await ctx.db.insert('artifactCards', { png });
      await ctx.db.patch('artifacts', page._id, { previewId });
    }
    return true;
  },
});

async function readInlineHtml(ctx: QueryCtx, page: Doc<'artifacts'>) {
  // The signed-in runner can still preview a page during the backfill.
  return page.bodyId ? (await ctx.db.get('artifactBodies', page.bodyId))?.html : page.html ?? undefined;
}

export async function readOwnerPreview(ctx: QueryCtx, slug: string) {
  const page = await bySlug(ctx, slug);
  if (!page) return null;
  if (page.storageId) {
    const download = await ctx.storage.getUrl(page.storageId);
    return download ? { download } : null;
  }
  const html = await readInlineHtml(ctx, page);
  return html ? { html } : null;
}

// After admission, open the current revision and redeem the ticket in one
// transaction. A save during a load can't strand a viewer with a spent ticket.
export async function openHostedPage(ctx: MutationCtx, slug: string, ticket?: string, owner?: boolean) {
  const current = await bySlug(ctx, slug);
  if (!current) return null;
  const visibility = current.visibility ?? 'public';
  let dataToken: string | undefined;
  if (visibility === 'private' || (current.hasTables && owner)) {
    const checked = ticket && await consumeViewTicketAndMintDataToken(ctx, ticket, slug, Boolean(current.hasTables));
    if (!checked || !checked.allowed) return { gate: visibility };
    dataToken = checked.dataToken;
  }
  const html = await readInlineHtml(ctx, current);
  return {
    title: current.title,
    ...(html !== undefined ? { html } : {}),
    ...(current.storageId !== undefined ? { storageId: current.storageId } : {}),
    visibility,
    ...(current.previewVersion !== undefined ? { previewVersion: current.previewVersion } : {}),
    ...(current.hasTables ? { hasTables: true } : {}),
    ...(dataToken ? { dataToken } : {}),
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

// ------------------------------------------------ private page access requests (API 129)

export const ARTIFACT_ACCESS_PUSH_PREFIX = 'artifact-access-';

export const ACCESS_REQUEST_LIMITS = {
  perSourceSlugHour: 3,
  perSourceGlobalHour: 10,
  perSlugPending: 10,
  perSlugHour: 15,
  // High deployment-wide hourly ceiling against pure DoS; never shares a small
  // pending cap across unrelated pages so one leaked slug cannot lock out others.
  deploymentHour: 200,
  windowMs: 60 * 60_000,
  pushCooldownMs: 10 * 60_000,
  maxPendingPages: 10,
  maxPendingScan: 200,
  keepResolvedMs: 7 * 24 * 60 * 60_000,
} as const;

export const artifactAccessRequestItem = v.object({
  id: v.string(),
  slug: v.string(),
  title: v.string(),
  pushId: v.string(),
  count: v.number(),
  requesterName: v.optional(v.string()),
  requestedAt: v.number(),
  artifactUpdatedAt: v.optional(v.number()),
});

export const artifactAccessResolveAction = v.union(v.literal('makePublic'), v.literal('ignore'));

export const artifactAccessResolveResult = v.object({
  ok: v.boolean(),
  slug: v.optional(v.string()),
  visibility: v.optional(artifactVisibility),
  changed: v.boolean(),
  error: v.optional(v.string()),
});

export type ArtifactAccessRequestItem = {
  id: string;
  slug: string;
  title: string;
  pushId: string;
  count: number;
  requesterName?: string;
  requestedAt: number;
  artifactUpdatedAt?: number;
};

async function accessRequestHashes(slug: string, source: string): Promise<{ sourceHash: string; globalSourceHash: string; pushId: string }> {
  const key = process.env.RUNNER_KEY ?? '';
  return {
    sourceHash: await sha256(`${key}\naccess-req\n${slug}\n${source}`),
    globalSourceHash: await sha256(`${key}\naccess-req-all\n${source}`),
    pushId: `${ARTIFACT_ACCESS_PUSH_PREFIX}${(await sha256(`${key}\naccess-push\n${slug}`)).slice(0, 24)}`,
  };
}

async function settlePendingAccessRequests(ctx: MutationCtx, slug: string, eventType: 'APPROVE' | 'IGNORE' | 'EXPIRE'): Promise<number> {
  const pending = await ctx.db
    .query('artifactAccessRequests')
    .withIndex('by_slug_state', (q) => q.eq('slug', slug).eq('requestState.kind', 'pending'))
    .take(50);
  let settled = 0;
  let pushId: string | undefined;
  for (const row of pending) {
    pushId ??= row.pushId;
    const r = await artifactAccessRequest.send(ctx, row._id, { type: eventType });
    if (r.status === 'done') settled++;
  }
  if (settled > 0 && pushId) {
    await ctx.scheduler.runAfter(0, internal.push.clear, { threadId: pushId });
  }
  return settled;
}

export async function requestArtifactAccess(
  ctx: MutationCtx,
  opts: { slug: string; name?: string; source?: string },
): Promise<
  | { ok: true; status: 200; state: 'public' | 'pending' }
  | { ok: false; status: 404 | 429; error: string }
> {
  const current = await bySlug(ctx, opts.slug);
  if (!current) return { ok: false, status: 404, error: 'This page is unavailable.' };
  const visibility = current.visibility ?? 'public';
  if (visibility === 'public') return { ok: true, status: 200, state: 'public' };

  const requesterName = sanitizeRequesterName(opts.name);
  const now = Date.now();
  const since = now - ACCESS_REQUEST_LIMITS.windowMs;
  const { sourceHash, globalSourceHash, pushId } = await accessRequestHashes(opts.slug, opts.source ?? '');

  // Idempotent across the full 24h TTL: if this source already has a pending
  // request for this page, reuse it without duplicating or re-notifying.
  const existingPending = await ctx.db
    .query('artifactAccessRequests')
    .withIndex('by_slug_sourceHash_state', (q) =>
      q.eq('slug', opts.slug).eq('sourceHash', sourceHash).eq('requestState.kind', 'pending'),
    )
    .first();
  if (existingPending) {
    return { ok: true, status: 200, state: 'pending' };
  }

  const recentBySourceSlug = await ctx.db
    .query('artifactAccessRequests')
    .withIndex('by_sourceHash_requestedAt', (q) => q.eq('sourceHash', sourceHash).gte('requestedAt', since))
    .take(ACCESS_REQUEST_LIMITS.perSourceSlugHour);
  if (recentBySourceSlug.length >= ACCESS_REQUEST_LIMITS.perSourceSlugHour) {
    return { ok: false, status: 429, error: 'Too many requests right now. Try again later.' };
  }

  const recentBySourceGlobal = await ctx.db
    .query('artifactAccessRequests')
    .withIndex('by_globalSourceHash_requestedAt', (q) => q.eq('globalSourceHash', globalSourceHash).gte('requestedAt', since))
    .take(ACCESS_REQUEST_LIMITS.perSourceGlobalHour);
  if (recentBySourceGlobal.length >= ACCESS_REQUEST_LIMITS.perSourceGlobalHour) {
    return { ok: false, status: 429, error: 'Too many requests right now. Try again later.' };
  }

  const pendingForSlug = await ctx.db
    .query('artifactAccessRequests')
    .withIndex('by_slug_state', (q) => q.eq('slug', opts.slug).eq('requestState.kind', 'pending'))
    .take(ACCESS_REQUEST_LIMITS.perSlugPending);
  if (pendingForSlug.length >= ACCESS_REQUEST_LIMITS.perSlugPending) {
    return { ok: false, status: 429, error: 'Too many requests right now. Try again later.' };
  }

  const recentForSlug = await ctx.db
    .query('artifactAccessRequests')
    .withIndex('by_slug_requestedAt', (q) => q.eq('slug', opts.slug).gte('requestedAt', since))
    .take(ACCESS_REQUEST_LIMITS.perSlugHour);
  if (recentForSlug.length >= ACCESS_REQUEST_LIMITS.perSlugHour) {
    return { ok: false, status: 429, error: 'Too many requests right now. Try again later.' };
  }

  const recentDeployment = await ctx.db
    .query('artifactAccessRequests')
    .withIndex('by_requestedAt', (q) => q.gte('requestedAt', since))
    .take(ACCESS_REQUEST_LIMITS.deploymentHour);
  if (recentDeployment.length >= ACCESS_REQUEST_LIMITS.deploymentHour) {
    return { ok: false, status: 429, error: 'Too many requests right now. Try again later.' };
  }

  const made = await artifactAccessRequest.create(
    ctx,
    {
      slug: opts.slug,
      artifactTitle: current.title,
      pushId,
      ...(requesterName ? { requesterName } : {}),
      sourceHash,
      globalSourceHash,
      requestedAt: now,
    } as never,
    { type: 'REQUEST' },
  );
  if (made.status !== 'done') {
    return { ok: false, status: 429, error: 'Could not send request. Try again later.' };
  }

  if (now - (current.lastAccessPushAt ?? 0) >= ACCESS_REQUEST_LIMITS.pushCooldownMs) {
    await ctx.db.patch('artifacts', current._id, { lastAccessPushAt: now });
    await ctx.scheduler.runAfter(0, internal.push.notifyAccessRequest, {
      slug: opts.slug,
      ...(requesterName ? { requesterName } : {}),
    });
  }
  return { ok: true, status: 200, state: 'pending' };
}

export async function readArtifactAccessStatus(ctx: QueryCtx, slug: string): Promise<{ exists: boolean; isPublic: boolean }> {
  const current = await bySlug(ctx, slug);
  if (!current) return { exists: false, isPublic: false };
  return { exists: true, isPublic: (current.visibility ?? 'public') === 'public' };
}

export async function readArtifactVisibility(ctx: QueryCtx, slug: string): Promise<ArtifactVisibility | null> {
  const current = await bySlug(ctx, slug);
  return current ? (current.visibility ?? 'public') : null;
}

// Grouped one banner per private page (using the artifact's live title so an
// approval never publishes replacement content under an old title).
export async function listPendingArtifactAccessRequests(ctx: QueryCtx): Promise<ArtifactAccessRequestItem[]> {
  const rows = await ctx.db
    .query('artifactAccessRequests')
    .withIndex('by_state_requestedAt', (q) => q.eq('requestState.kind', 'pending'))
    .order('desc')
    .take(ACCESS_REQUEST_LIMITS.maxPendingScan);
  const grouped = new Map<string, { id: string; slug: string; pushId: string; count: number; requesterName?: string; requestedAt: number; fallbackTitle: string }>();
  for (const row of rows) {
    const existing = grouped.get(row.slug);
    if (existing) {
      existing.count++;
      if (!existing.requesterName && row.requesterName) existing.requesterName = row.requesterName;
    } else if (grouped.size < ACCESS_REQUEST_LIMITS.maxPendingPages) {
      grouped.set(row.slug, {
        id: row._id,
        slug: row.slug,
        pushId: row.pushId,
        count: 1,
        ...(row.requesterName ? { requesterName: row.requesterName } : {}),
        requestedAt: row.requestedAt,
        fallbackTitle: row.artifactTitle,
      });
    }
  }
  const out: ArtifactAccessRequestItem[] = [];
  for (const item of grouped.values()) {
    const current = await bySlug(ctx, item.slug);
    if (!current || (current.visibility ?? 'public') !== 'public') {
      if (!current) continue;
      out.push({
        id: item.id,
        slug: item.slug,
        title: current.title || item.fallbackTitle,
        pushId: item.pushId,
        count: item.count,
        ...(item.requesterName ? { requesterName: item.requesterName } : {}),
        requestedAt: item.requestedAt,
        ...(current.updatedAt !== undefined ? { artifactUpdatedAt: current.updatedAt } : {}),
      });
    }
  }
  return out;
}

export async function resolveArtifactAccessRequest(
  ctx: MutationCtx,
  opts: { id: string; action: 'makePublic' | 'ignore'; expectedUpdatedAt?: number },
): Promise<{ ok: boolean; slug?: string; visibility?: ArtifactVisibility; changed: boolean; error?: string }> {
  const normalized = ctx.db.normalizeId('artifactAccessRequests', opts.id);
  if (!normalized) return { ok: false, changed: false, error: 'Access request not found.' };
  const row = await ctx.db.get('artifactAccessRequests', normalized);
  if (!row) return { ok: false, changed: false, error: 'Access request not found.' };
  const current = await bySlug(ctx, row.slug);
  const currentVisibility = current ? (current.visibility ?? 'public') : undefined;
  if (row.requestState.kind !== 'pending') {
    return {
      ok: true,
      slug: row.slug,
      ...(currentVisibility ? { visibility: currentVisibility } : {}),
      changed: false,
    };
  }

  if (opts.action === 'ignore') {
    await settlePendingAccessRequests(ctx, row.slug, 'IGNORE');
    return {
      ok: true,
      slug: row.slug,
      ...(currentVisibility ? { visibility: currentVisibility } : {}),
      changed: true,
    };
  }

  if (!current) {
    await settlePendingAccessRequests(ctx, row.slug, 'EXPIRE');
    return { ok: false, slug: row.slug, changed: false, error: 'This page was removed.' };
  }
  if (
    opts.expectedUpdatedAt !== undefined &&
    current.updatedAt !== undefined &&
    current.updatedAt !== opts.expectedUpdatedAt
  ) {
    return {
      ok: false,
      slug: row.slug,
      visibility: currentVisibility,
      changed: false,
      error: 'This page was updated. Check the latest version and try again.',
    };
  }
  if (currentVisibility !== 'public') {
    await ctx.db.patch('artifacts', current._id, {
      visibility: 'public',
      updatedAt: Date.now(),
    });
  }
  await settlePendingAccessRequests(ctx, row.slug, 'APPROVE');
  return { ok: true, slug: row.slug, visibility: 'public', changed: true };
}
