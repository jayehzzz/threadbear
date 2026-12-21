// The Live pages list (docs/protocol/connection.md, `artifacts.list`): every
// HTML page this Mac has been shown or has opened, with the threads it came
// up in, and the web copy of each (docs/guide.md, "Live pages").
//
// Two halves, joined by the SHA-256 of the file's path (`source`, the only
// thing about the path the backend is ever told):
//   - this Mac's own record, live-pages.json: the path, the title an agent
//     gave it, which threads showed or opened it and how often it was
//     opened. None of it leaves the Mac.
//   - the backend's rows (sync:artifactsList, API 137): the link, who can
//     open it and whether it holds data. Read as the runner starts and when
//     the list is refreshed, then kept in step from what each
//     artifacts.manage answers, so a page saving never reads them all again.
// A thread's projects are looked up as the list is read, so a thread filed
// into a project later moves its pages with it.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Clock, TimerHandle } from './clock.ts';
import type { Logger } from './log.ts';
import type { Notification, Runner } from './runner.ts';
import { ErrorCode, RpcError, type PersistedEvent } from './protocol.ts';
import { atomicWriteFileSync, readJsonSync } from './fsutil.ts';
import { pagesInEvent, PIN_TOOL } from './share-images.ts';

export type PageVisibility = 'private' | 'public';

// A web copy, as sync:artifactsList gives it. `source` is missing on one
// made with the admin CLI, which no file on this Mac stands behind.
export type HostedPage = {
  url: string;
  title: string;
  visibility: PageVisibility;
  hasTables: boolean;
  source?: string;
  bytes?: number;
  updatedAt?: number;
};

type Entry = {
  path: string;
  title?: string;
  // Newest last, at most THREADS_KEPT.
  threadIds: string[];
  shownByAgent?: true;
  opens: number;
  firstSeenAt: number;
  lastOpenedAt?: number;
};

// A row of the list.
export type LivePage = {
  // The hash of the file's path; `web:<slug>` for a web copy with none.
  id: string;
  title: string;
  // Absent until this Mac knows the web copy's local path.
  path?: string;
  // The file isn't there now (moved or deleted). Its web copy, if any, still is.
  missing?: true;
  url?: string;
  visibility?: PageVisibility;
  hasTables?: true;
  // The threads that showed or opened it, the latest first, and their projects.
  threads: { id: string; title: string }[];
  projects: { id: string; title: string }[];
  shownByAgent?: true;
  opens: number;
  // Opened at most once, never shared and holding no data: what the list's
  // filter hides.
  oneOff?: true;
  // When it was last opened, shown or saved, for the newest first.
  at: number;
};

export type ShownPage = { path: string; title?: string };
type ManageResult = { available?: boolean; url?: string | null; visibility?: PageVisibility | null; hasTables?: boolean; changed?: boolean };

const PAGES_KEPT = 5000;
// Opening the same page again within the hour is the same visit.
const SAME_VISIT_MS = 60 * 60_000;
const THREADS_KEPT = 10;
const TITLE_MAX = 120;
const PATH_MAX = 4096;
const TELL_AFTER_MS = 200;
const SOURCE_RE = /^[0-9a-f]{64}$/;
const PAGE_RE = /\.html?$/i;

// The file a path leads to, as the app names it when it opens one (a link
// to a page is that page), or the path itself when it can't be followed.
function realPage(file: string): string {
  try {
    return fs.realpathSync(file);
  } catch {
    return path.resolve(file);
  }
}

export const pageSource = (realPath: string): string => crypto.createHash('sha256').update(realPath).digest('hex');

const slugOf = (url: string): string | undefined => {
  try {
    return /^\/a\/([a-f0-9]{32})$/.exec(new URL(url).pathname)?.[1];
  } catch {
    return undefined;
  }
};

const clean = (title: string | undefined): string | undefined => {
  const one = title?.replace(/\s+/g, ' ').trim();
  return one ? Array.from(one).slice(0, TITLE_MAX).join('') : undefined;
};

const nameOf = (file: string): string => Array.from(path.basename(file, path.extname(file))).slice(0, 60).join('').trim() || 'HTML page';

export type LivePagesDeps = {
  file: string;
  clock: Clock;
  log: Logger;
  // A thread's title and projects, or undefined once it's deleted.
  thread: (id: string) => { title: string; projects: { id: string; title: string }[] } | undefined;
  // The backend's rows, or undefined while there is none to ask.
  hosted: () => Promise<HostedPage[] | undefined>;
  publish: (n: Notification) => void;
};

export class LivePagesStore {
  private readonly entries = new Map<string, Entry>();
  private readonly hosted = new Map<string, HostedPage>();
  private readonly file: string;
  private telling?: TimerHandle;
  private loading?: Promise<void>;
  private loaded = false;
  private stopped = false;

  private readonly deps: LivePagesDeps;

  constructor(deps: LivePagesDeps) {
    this.deps = deps;
    this.file = deps.file;
    const saved = readJsonSync<{ pages?: unknown }>(this.file);
    for (const raw of Array.isArray(saved?.pages) ? saved.pages : []) {
      const e = readEntry(raw);
      if (e) this.entries.set(pageSource(e.path), e);
    }
  }

  stop(): void {
    this.stopped = true;
    this.telling?.cancel();
    this.telling = undefined;
  }

  // Pages an agent put in a reply or pinned, in that thread.
  shown(threadId: string, pages: ShownPage[]): void {
    let changed = false;
    for (const p of pages) {
      const { entry, made } = this.entry(p.path);
      if (!entry) continue;
      const title = clean(p.title);
      const before = JSON.stringify(entry);
      entry.shownByAgent = true;
      if (title) entry.title = title;
      this.addThread(entry, threadId, false);
      if (made || JSON.stringify(entry) !== before) changed = true;
    }
    if (changed) this.changed();
  }

  // The user opened the page in the app (not a reload of one that's open).
  // A second open within the hour counts as the same visit, so a double
  // click or going back and forth doesn't make a page look returned to.
  opened(file: string, threadId?: string): void {
    const { entry } = this.entry(file);
    if (!entry) return;
    const now = this.deps.clock.now();
    if (entry.lastOpenedAt === undefined || now - entry.lastOpenedAt >= SAME_VISIT_MS) entry.opens += 1;
    entry.lastOpenedAt = now;
    if (threadId) this.addThread(entry, threadId, true);
    this.changed();
  }

  // What artifacts.manage answered for a page: its web copy as it is now.
  // With `path`, the page is on the list from then on, opened or not.
  managed(source: string, opts: { path?: string; result: unknown }): void {
    if (!SOURCE_RE.test(source)) return;
    const r = (opts.result ?? {}) as ManageResult;
    let changed = false;
    if (opts.path !== undefined && pageSource(opts.path) === source && !this.entries.has(source)) {
      changed = Boolean(this.entry(opts.path).made);
    }
    if (r.available === true) {
      const was = this.hosted.get(source);
      if (typeof r.url === 'string') {
        const next: HostedPage = {
          url: r.url,
          title: was?.title ?? nameOf(opts.path ?? this.entries.get(source)?.path ?? ''),
          visibility: r.visibility === 'public' ? 'public' : 'private',
          hasTables: r.hasTables ?? was?.hasTables ?? false,
          source,
          ...(was?.bytes !== undefined ? { bytes: was.bytes } : {}),
          updatedAt: r.changed === true || !was ? this.deps.clock.now() : was.updatedAt,
        };
        if (JSON.stringify(next) !== JSON.stringify(was)) {
          this.hosted.set(source, next);
          changed = true;
        }
      } else if (r.url === null && was) {
        this.hosted.delete(source);
        changed = true;
      }
    }
    if (changed) this.changed();
  }

  // A private page a visitor asked to see was made public (or the other way).
  visibilityChanged(slug: string, visibility: PageVisibility): void {
    for (const [key, h] of this.hosted) {
      if (slugOf(h.url) !== slug || h.visibility === visibility) continue;
      this.hosted.set(key, { ...h, visibility });
      this.changed(false);
      return;
    }
  }

  // Takes a page off this Mac's record. Its web copy, if it has one, is
  // taken down with artifacts.manage first; one still up stays listed.
  forget(id: string): boolean {
    if (!this.entries.delete(id)) return false;
    this.changed();
    return true;
  }

  // Reads the backend's rows again. The list is told if they changed.
  refresh(): Promise<void> {
    this.loading ??= this.deps
      .hosted()
      .then((rows) => {
        if (!rows || this.stopped) return;
        const next = new Map<string, HostedPage>();
        for (const row of rows) {
          const slug = slugOf(row.url);
          const key = row.source && SOURCE_RE.test(row.source) ? row.source : slug ? `web:${slug}` : undefined;
          if (key) next.set(key, row);
        }
        const same = this.loaded && next.size === this.hosted.size && [...next].every(([k, v]) => JSON.stringify(this.hosted.get(k)) === JSON.stringify(v));
        this.loaded = true;
        if (same) return;
        this.hosted.clear();
        for (const [k, v] of next) this.hosted.set(k, v);
        this.changed(false);
      })
      .catch((e: unknown) => this.deps.log.warn('live pages: the web copies could not be listed', { error: String(e) }))
      .finally(() => {
        this.loading = undefined;
      });
    return this.loading;
  }

  // Whether the backend's rows have been read since the runner started.
  heard(): boolean {
    return this.loaded;
  }

  list(includeDuplicates = false): LivePage[] {
    const out: LivePage[] = [];
    // Each thread looked up once: many pages come from the same few.
    const seen = new Map<string, ReturnType<LivePagesDeps['thread']>>();
    const thread = (id: string) => {
      if (!seen.has(id)) seen.set(id, this.deps.thread(id));
      return seen.get(id);
    };
    for (const [id, e] of this.entries) {
      const row = this.row(id, e, this.hosted.get(id), thread);
      // Older replies recorded "Application%20Support" beside the real page.
      // Hide a missing duplicate only while the same threads have the real
      // file. Keep its history in case the literal name comes back.
      if (!includeDuplicates && row.missing && !row.url && e.shownByAgent && e.path.includes('%20') && e.threadIds.length) {
        const page = this.entries.get(pageSource(realPage(e.path.replaceAll('%20', ' '))));
        if (page?.shownByAgent && e.threadIds.every((t) => page.threadIds.includes(t)) && fs.existsSync(page.path)) continue;
      }
      out.push(row);
    }
    for (const [id, h] of this.hosted) if (!this.entries.has(id)) out.push(this.row(id, undefined, h, thread));
    return out.sort((a, b) => b.at - a.at || a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
  }

  // Keeps the record to `max` pages: the oldest one-offs go first, then the
  // oldest of the rest. A page with a web copy is only dropped from this
  // record, and comes back as web only.
  prune(max = PAGES_KEPT): void {
    if (this.entries.size <= max) return;
    const rows = this.list(true).filter((r) => this.entries.has(r.id));
    const order = [...rows.filter((r) => r.oneOff).reverse(), ...rows.filter((r) => !r.oneOff).reverse()];
    for (const r of order) {
      if (this.entries.size <= max) break;
      this.entries.delete(r.id);
    }
    this.changed();
  }

  private row(id: string, e: Entry | undefined, h: HostedPage | undefined, thread: LivePagesDeps['thread']): LivePage {
    const threads: LivePage['threads'] = [];
    const projects: LivePage['projects'] = [];
    for (const threadId of [...(e?.threadIds ?? [])].reverse()) {
      const t = thread(threadId);
      if (!t) continue;
      threads.push({ id: threadId, title: t.title });
      for (const p of t.projects) if (!projects.some((x) => x.id === p.id)) projects.push({ id: p.id, title: p.title });
    }
    const opens = e?.opens ?? 0;
    const oneOff = opens <= 1 && h?.visibility !== 'public' && !h?.hasTables;
    return {
      id,
      title: e?.title ?? (e ? nameOf(e.path) : (h?.title ?? 'HTML page')),
      ...(e ? { path: e.path } : {}),
      ...(e && !fs.existsSync(e.path) ? { missing: true as const } : {}),
      ...(h ? { url: h.url, visibility: h.visibility } : {}),
      ...(h?.hasTables ? { hasTables: true as const } : {}),
      threads,
      projects,
      ...(e?.shownByAgent ? { shownByAgent: true as const } : {}),
      opens,
      ...(oneOff ? { oneOff: true as const } : {}),
      at: Math.max(e?.lastOpenedAt ?? 0, e?.firstSeenAt ?? 0, h?.updatedAt ?? 0),
    };
  }

  private entry(file: string): { entry?: Entry; made?: true } {
    if (typeof file !== 'string' || !path.isAbsolute(file) || file.length > PATH_MAX || file.includes('\0')) return {};
    const real = realPage(file);
    if (!PAGE_RE.test(real)) return {};
    const id = pageSource(real);
    const had = this.entries.get(id);
    if (had) return { entry: had };
    const entry: Entry = { path: real, threadIds: [], opens: 0, firstSeenAt: this.deps.clock.now() };
    this.entries.set(id, entry);
    if (this.entries.size > PAGES_KEPT) this.prune();
    return { entry, made: true };
  }

  // `front`: the thread it was just opened from leads; one that only showed
  // it again keeps its place.
  private addThread(e: Entry, threadId: string, front: boolean): void {
    if (typeof threadId !== 'string' || !threadId || threadId.length > 200) return;
    const at = e.threadIds.indexOf(threadId);
    if (at >= 0 && !front) return;
    if (at >= 0) e.threadIds.splice(at, 1);
    e.threadIds.push(threadId);
    if (e.threadIds.length > THREADS_KEPT) e.threadIds.splice(0, e.threadIds.length - THREADS_KEPT);
  }

  private changed(save = true): void {
    if (save) {
      try {
        atomicWriteFileSync(this.file, JSON.stringify({ pages: [...this.entries.values()] }, null, 2));
      } catch (e) {
        this.deps.log.error('live-pages.json not saved', { error: String(e) });
      }
    }
    if (this.stopped) return;
    this.telling ??= this.deps.clock.setTimeout(() => {
      this.telling = undefined;
      this.deps.publish({ method: 'artifacts.updated', params: { pages: this.list() } });
    }, TELL_AFTER_MS);
  }
}

function readEntry(raw: unknown): Entry | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.path !== 'string' || !path.isAbsolute(r.path) || r.path.length > PATH_MAX || !PAGE_RE.test(r.path)) return undefined;
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);
  const title = typeof r.title === 'string' ? clean(r.title) : undefined;
  const lastOpenedAt = num(r.lastOpenedAt);
  return {
    path: r.path,
    ...(title ? { title } : {}),
    threadIds: Array.isArray(r.threadIds) ? r.threadIds.filter((t): t is string => typeof t === 'string' && t.length > 0 && t.length <= 200).slice(-THREADS_KEPT) : [],
    ...(r.shownByAgent === true ? { shownByAgent: true as const } : {}),
    opens: Math.floor(num(r.opens) ?? 0),
    firstSeenAt: num(r.firstSeenAt) ?? 0,
    ...(lastOpenedAt !== undefined ? { lastOpenedAt } : {}),
  };
}

const bad = (message: string) => new RpcError(ErrorCode.badParams, message);

// The app's requests (and tb's): refused to agents in rpc-gate.ts, as the
// list names files from every thread and folder. `on` is false only in box
// mode (where nothing is listed or recorded).
export function livePageMethods(store: LivePagesStore, on: () => boolean = () => true): Record<string, (p: Record<string, unknown>) => Record<string, unknown>> {
  return {
    // `refresh` reads the web copies again; the answer is what's known now,
    // and `artifacts.updated` follows if that changed it.
    'artifacts.list': (p) => {
      if (!on()) return { on: false, pages: [] };
      if (p.refresh === true || !store.heard()) void store.refresh();
      return { on: true, pages: store.list() };
    },
    'artifacts.recordOpen': (p) => {
      if (typeof p.path !== 'string' || !path.isAbsolute(p.path) || !PAGE_RE.test(p.path) || p.path.length > PATH_MAX) throw bad('Choose a local HTML file.');
      if (on()) store.opened(p.path, typeof p.threadId === 'string' ? p.threadId : undefined);
      return {};
    },
    'artifacts.forget': (p) => {
      if (typeof p.id !== 'string' || !SOURCE_RE.test(p.id)) throw bad('Name the page to take off the list.');
      return { forgotten: on() && store.forget(p.id) };
    },
  };
}

// Wires a Runner's shown-page signals (replies, pins from any provider,
// visibility changes) into LivePagesStore.
export function wireLivePages(
  runner: Pick<Runner, 'onPinnedPage' | 'onNotification' | 'peek'>,
  store: LivePagesStore,
  on: () => boolean = () => true,
): void {
  runner.onPinnedPage = (threadId, page) => {
    if (on()) store.shown(threadId, [page]);
  };
  runner.onNotification((n) => {
    if (!on()) return;
    if (n.method === 'thread.event') {
      const e = n.params.event as PersistedEvent;
      // Most events can't show one: a reply naming no .htm file, any tool but pin.
      if (!(e.type === 'assistant.text' && /\.html?/i.test(e.text)) && !(e.type === 'tool.call' && e.name === PIN_TOOL)) return;
      let cwd: string | undefined;
      try {
        cwd = runner.peek(n.params.threadId).cwd;
      } catch {
        cwd = undefined;
      }
      const pages = pagesInEvent(e, cwd);
      if (pages.length) store.shown(n.params.threadId, pages);
    } else if (n.method === 'artifacts.visibilityChanged') {
      store.visibilityChanged(n.params.slug, n.params.visibility);
    }
  });
}
