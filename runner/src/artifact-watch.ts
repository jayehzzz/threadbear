// The pages whose Data view is open in the app, followed live in Convex
// (sync:artifactDataWatch, API 125) so new rows show without a Refresh.
//
// Each open view has its own id and asks for a watch when it opens, again
// every minute while it stays open, and says stop when it closes. A page is
// followed while any of its views still asks; a view that stops asking (the
// app quit, the Mac slept) lets go by itself after LEASE_MS.
//
// Every ask also starts the page's subscription afresh, so one a reconnect or
// a closed client left silent comes back within a minute. What it last saw is
// kept across that, so only a real difference counts as a change, and the
// first answer for a page counts too: a row added between the app's read and
// the watch starting isn't missed.

export const LEASE_MS = 3 * 60_000;
// At most one "changed" a second for a page: a burst of rows is one reload.
export const SETTLE_MS = 1_000;
export const MAX_WATCHES = 16;
export const MAX_VIEWS = 8;

export type ArtifactWatchDeps = {
  // The page's web copy now, if it has tables and the backend can be watched;
  // throws when that couldn't be found out (the backend didn't answer).
  slug(source: string): Promise<string | undefined>;
  subscribe(slug: string, onUpdate: (value: unknown) => void, onError: (error: Error) => void): (() => void) | undefined;
  changed(path: string): void;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
};

type Watch = {
  path: string;
  slug: string;
  unsub: () => void;
  // Bumped by each new subscription: an older one's answers are ignored.
  sub: number;
  last?: string;
  views: Map<string, unknown>;
  settle?: unknown;
  pending: boolean;
};

export class ArtifactWatches {
  private readonly deps: ArtifactWatchDeps;
  private watches = new Map<string, Watch>();
  // Bumped by every ask from a view, so an older ask still finding its page
  // can't undo a newer one (a stop sent while a start was on its way).
  private asks = new Map<string, number>();
  // Never repeats, so an ask's number can't come back after its entry goes.
  private seq = 0;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (t: unknown) => void;

  constructor(deps: ArtifactWatchDeps) {
    this.deps = deps;
    this.setTimer = deps.setTimer ?? ((fn, ms) => {
      const t = setTimeout(fn, ms);
      t.unref?.();
      return t;
    });
    this.clearTimer = deps.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
  }

  get size(): number {
    return this.watches.size;
  }

  async watch(path: string, source: string, view: string, on: boolean): Promise<{ watching: boolean }> {
    const askKey = `${source}\n${view}`;
    const ask = ++this.seq;
    this.asks.set(askKey, ask);
    if (!on) {
      this.asks.delete(askKey);
      this.dropView(source, view);
      return { watching: false };
    }
    let slug: string | undefined;
    let known = true;
    try {
      slug = await this.deps.slug(source);
    } catch {
      known = false;
    }
    if (this.asks.get(askKey) !== ask) return { watching: this.watches.get(source)?.views.has(view) ?? false };
    let w = this.watches.get(source);
    if (!known) {
      // The backend didn't say: a watch already running carries on, on this
      // view's lease too, rather than dropping at the first hiccup.
      if (!w) {
        this.asks.delete(askKey);
        return { watching: false };
      }
      this.renewView(source, w, view);
      return { watching: true };
    }
    if (!slug) {
      this.asks.delete(askKey);
      this.drop(source);
      return { watching: false };
    }
    if (w && w.slug !== slug) {
      // Another web copy in its place since: follow that one, for every view.
      w.slug = slug;
      w.last = undefined;
    }
    if (!w) {
      while (this.watches.size >= MAX_WATCHES) {
        const oldest = this.watches.keys().next().value;
        if (oldest === undefined) break;
        this.drop(oldest);
      }
      w = { path, slug, unsub: () => {}, sub: 0, views: new Map(), pending: false };
      this.watches.set(source, w);
    }
    // Most recently asked last, so the cap lets go of the quietest page.
    this.watches.delete(source);
    this.watches.set(source, w);
    if (!w.views.has(view) && w.views.size >= MAX_VIEWS) {
      const oldest = w.views.keys().next().value;
      if (oldest !== undefined) this.dropView(source, oldest);
      if (this.watches.get(source) !== w) return { watching: false };
    }
    this.renewView(source, w, view);
    if (!this.resubscribe(source, w)) {
      // Nothing to follow it with (the backend went off): no watch.
      this.drop(source);
      return { watching: false };
    }
    return { watching: this.watches.get(source) === w };
  }

  // False when there's nothing to subscribe with.
  private resubscribe(source: string, w: Watch): boolean {
    const sub = ++w.sub;
    const old = w.unsub;
    w.unsub = () => {};
    let failed = false;
    let unsub: (() => void) | undefined;
    // The new one first: the same query stays live in the client, so its
    // answer comes straight back.
    try {
      unsub = this.deps.subscribe(
        w.slug,
        (value) => {
          if (this.watches.get(source) === w && w.sub === sub) this.onValue(w, value);
        },
        () => {
          // A failed subscription waits for the next ask to start again.
          failed = true;
          if (this.watches.get(source) === w && w.sub === sub) {
            const off = w.unsub;
            w.unsub = () => {};
            off();
          }
        },
      );
    } catch {
      unsub = undefined;
    }
    try {
      old();
    } catch {
      // Already gone.
    }
    if (!unsub) return false;
    if (w.sub === sub && !failed) w.unsub = unsub;
    else unsub();
    return true;
  }

  private renewView(source: string, w: Watch, view: string): void {
    const was = w.views.get(view);
    if (was !== undefined) this.clearTimer(was);
    w.views.delete(view);
    w.views.set(view, this.setTimer(() => {
      if (this.watches.get(source) === w && w.views.has(view)) this.dropView(source, view);
    }, LEASE_MS));
  }

  private onValue(w: Watch, value: unknown): void {
    const now = JSON.stringify(value ?? null);
    if (w.last === now) return;
    w.last = now;
    if (w.settle !== undefined) {
      w.pending = true;
      return;
    }
    this.deps.changed(w.path);
    const settle = () => {
      if (w.pending) {
        w.pending = false;
        if (w.views.size > 0) this.deps.changed(w.path);
        w.settle = this.setTimer(settle, SETTLE_MS);
      } else {
        w.settle = undefined;
      }
    };
    w.settle = this.setTimer(settle, SETTLE_MS);
  }

  private dropView(source: string, view: string): void {
    const w = this.watches.get(source);
    if (!w) return;
    const lease = w.views.get(view);
    if (lease !== undefined) this.clearTimer(lease);
    w.views.delete(view);
    this.asks.delete(`${source}\n${view}`);
    if (w.views.size === 0) this.drop(source);
  }

  private drop(source: string): void {
    const w = this.watches.get(source);
    if (!w) return;
    this.watches.delete(source);
    for (const [view, lease] of w.views) {
      this.clearTimer(lease);
      this.asks.delete(`${source}\n${view}`);
    }
    w.views.clear();
    if (w.settle !== undefined) this.clearTimer(w.settle);
    w.settle = undefined;
    w.sub++;
    try {
      w.unsub();
    } catch {
      // Already gone.
    }
  }
}
