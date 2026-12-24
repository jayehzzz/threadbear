// The titles and states of the pull requests on the page, for their pills
// (pr-pill.tsx): asked of the thread's Mac together, once the page has drawn,
// and kept a minute. A Mac that can't say leaves the pill with its link's words.

type PrState = 'open' | 'draft' | 'merged' | 'closed';
export type PrFact = { url: string; state: PrState; title?: string };
export type PrFacts = {
  get: (url: string) => PrFact | undefined;
  /** Asks about a PR on the page, unless it was asked about in the last minute. */
  want: (url: string) => void;
  subscribe: (changed: () => void) => () => void;
};

const FRESH_MS = 60_000;
// phone:prStates' own limit.
const PER_ASK = 40;
const STATES: readonly unknown[] = ['open', 'draft', 'merged', 'closed'];

export function createPrFacts(ask: (urls: string[]) => Promise<PrFact[]>, now: () => number = Date.now, gatherMs = 50): PrFacts {
  const known = new Map<string, PrFact>();
  const askedAt = new Map<string, number>();
  const listeners = new Set<() => void>();
  let waiting: string[] = [];
  const send = () => {
    const urls = waiting;
    waiting = [];
    for (let i = 0; i < urls.length; i += PER_ASK) {
      ask(urls.slice(i, i + PER_ASK)).then(
        (facts) => {
          for (const f of facts) known.set(f.url, f);
          if (facts.length) listeners.forEach((l) => l());
        },
        // The pill is right without it, only plainer: nothing to tell anyone.
        () => undefined,
      );
    }
  };
  return {
    get: (url) => known.get(url),
    want(url) {
      const at = askedAt.get(url);
      if (at !== undefined && now() - at < FRESH_MS) return;
      askedAt.set(url, now());
      if (!waiting.length) setTimeout(send, gatherMs);
      waiting.push(url);
    },
    subscribe(l) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  };
}

/** A prStates command's result, leaving out anything that isn't a PR's state. */
export function readPrFacts(result: unknown): PrFact[] {
  if (!Array.isArray(result)) return [];
  return result.flatMap((r: Partial<PrFact> | null) =>
    r && typeof r.url === 'string' && STATES.includes(r.state) ? [{ url: r.url, state: r.state!, ...(typeof r.title === 'string' && r.title ? { title: r.title } : {}) }] : [],
  );
}
