// The index segments' put against the backend's own functions (convex/archive.ts
// in the in-memory database, convex-memory.ts), through the real upload route
// (uploads.ts takeUpload) and putSegment's front read, as archive-backend.test.ts's
// S4 tests run them: the runner's SegmentBackend (archive-put.ts) for a test,
// with hooks to lose answers, refuse or throw at each call.
import { call, load, memoryBackend } from './convex-memory.ts';
import type { Live, PutAnswer, SegmentBackend } from '../../src/archive-put.ts';
import type { ArchiveUsage } from '../../src/archive-upload.ts';
import { convexUploader } from '../../src/sync.ts';

const OWNER = 'owner-key';
const archive = load('archive');
const { takeUpload } = load('uploads');
const { archiveRoom } = load('archiveFiles');

type PutArgs = Parameters<SegmentBackend['putSegment']>[0];
// What a hook may do instead of the call going as asked: `lose` runs it and
// throws as if its answer never came; `throw` throws that without running it;
// `answer` answers that without running it.
export type Hook = { lose?: true; throw?: unknown; answer?: PutAnswer } | undefined;

// An action's ctx (as box-backend.ts's actionCtx, which this doesn't import:
// that file moves the process's clock to midday, and the archive tests run
// workers on the real one).
function actionCtx(b: ReturnType<typeof memoryBackend>) {
  const fn = (ref: unknown) => {
    const [, mod, name] = String(ref).split('.');
    const f = load(mod!)[name!];
    if (!f) throw new Error(`segment-backend: no function ${String(ref)}`);
    return f;
  };
  return {
    runQuery: (ref: unknown, args: Record<string, unknown>) => call(b.ctx, fn(ref), args),
    runMutation: (ref: unknown, args: Record<string, unknown>) => call(b.ctx, fn(ref), args),
    storage: b.ctx.storage,
    scheduler: b.ctx.scheduler,
  };
}

export async function convexSegments(runnerId = 'laptop000001') {
  process.env.RUNNER_KEY = OWNER;
  delete process.env.RUNNER_KEY_NEXT;
  process.env.CONVEX_SITE_URL = 'https://site.example';
  const b = memoryBackend();
  await b.ctx.db.insert('backendMarks', { name: 'limits-2026-11-07' });
  await b.ctx.db.insert('backendMarks', { name: 'limits-2026-11-07-done' });
  await b.ctx.db.insert('runners', { runnerId, name: runnerId, version: '1', lastSeenAt: Date.now(), startedAt: new Date().toISOString(), draining: false, threadCount: 0 });
  // The archive's revision past any the fake text backend gives (putSegment's builtRev bound).
  await b.ctx.db.insert('archiveCounters', { name: 'rev', value: 1_000_000 });
  const blobs = new Map<string, Uint8Array>();
  const calls: string[] = [];
  const hooks: { live?: () => Hook | Promise<Hook>; ticket?: (a: { bytes: number; replaces: string[]; put: string }) => Hook | Promise<Hook>; upload?: () => Hook | Promise<Hook>; put?: (a: PutArgs, n: number) => Hook | Promise<Hook> } = {};
  let puts = 0;

  // A body through /archive/upload, as the route runs it: its status, and the file it stored.
  async function viaRoute(url: string, body: Uint8Array): Promise<{ status: number; id?: string }> {
    let id: string | undefined;
    const ctx = {
      runMutation: (ref: unknown, args: Record<string, unknown>) => call(b.ctx, archive[String(ref).split('.')[2]!], args),
      storage: {
        store: async (blob: Blob) => {
          id = await b.ctx.storage.store(blob);
          blobs.set(id, new Uint8Array(await blob.arrayBuffer()));
          return id;
        },
        delete: (x: string) => b.ctx.storage.delete(x),
      },
    };
    const req = { url, method: 'POST', body: new Blob([body as Uint8Array<ArrayBuffer>]).stream(), headers: new Headers({ 'Content-Type': 'application/octet-stream' }) } as unknown as Request;
    const res = (await takeUpload(ctx, req, { maxBytes: 10 * 1024 * 1024, claim: 'internal.archive.claimTextUpload', finish: 'internal.archive.finishTextUpload', refused: 'refused' })) as Response;
    return { status: res.status, ...(id ? { id } : {}) };
  }

  // putSegment run as the deployment runs an action, part 0's front read through `fetch` from the stored bytes.
  async function putAction(a: PutArgs): Promise<PutAnswer> {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
      const id = String(input).split('/').at(-1)!;
      const bytes = blobs.get(id);
      if (!bytes || !b.hasFile(id)) return new Response(null, { status: 404 });
      const m = /^bytes=(\d+)-(\d+)$/.exec(new Headers(init?.headers).get('Range') ?? '');
      return m ? new Response(bytes.slice(Number(m[1]), Number(m[2]) + 1), { status: 206 }) : new Response(bytes, { status: 200 });
    }) as typeof fetch;
    try {
      return (await call(actionCtx(b), archive.putSegment, { key: OWNER, runnerId, ...a })) as PutAnswer;
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  async function hooked<T>(hook: Hook, run: () => Promise<T>): Promise<T> {
    if (hook?.throw !== undefined) throw hook.throw;
    if (hook?.answer) return hook.answer as T;
    const out = await run();
    if (hook?.lose) throw new Error('fetch failed (the answer was lost)');
    return out;
  }

  const api: SegmentBackend = {
    liveSegments: async () => {
      calls.push('liveSegments');
      return hooked(await hooks.live?.(), async () => (await call(b.ctx, archive.liveSegments, { key: OWNER, runnerId })) as Live);
    },
    indexUploadUrl: async (a) => {
      calls.push('indexUploadUrl');
      return hooked(await hooks.ticket?.(a), async () => (await call(b.ctx, archive.indexUploadUrl, { key: OWNER, runnerId, ...a })) as string);
    },
    upload: async (url, bytes) => {
      calls.push('upload');
      // The runner's own uploader (sync.ts), its statuses mapped as in production, over the route.
      return hooked(await hooks.upload?.(), () =>
        convexUploader((async (u: string | URL, init?: RequestInit) => {
          const r = await viaRoute(String(u), init!.body as Uint8Array);
          return new Response(JSON.stringify(r.id ? { storageId: r.id } : {}), { status: r.status });
        }) as typeof fetch)(url, bytes, 'application/octet-stream'),
      );
    },
    putSegment: async (a) => {
      calls.push(`putSegment ${a.put}`);
      return hooked(await hooks.put?.(a, ++puts), () => putAction(a));
    },
  };
  const live = async () => (await call(b.ctx, archive.liveSegments, { key: OWNER, runnerId })) as Live;
  const usage = async () => {
    calls.push('usage');
    return (await call(b.ctx, archive.textUsage, { key: OWNER, runnerId })) as ArchiveUsage;
  };
  // Whether a text file of `bytes` would be given a ticket now.
  const textRoom = async (bytes: number): Promise<boolean> => call(b.ctx, { handler: (ctx) => archiveRoom(ctx, runnerId, bytes, false) }, {});
  return { b, api, usage, textRoom, calls, hooks, blobs, live, retired: () => b.rows('archiveSegments').filter((s) => s.retireAt) };
}
export type ConvexSegments = Awaited<ReturnType<typeof convexSegments>>;
