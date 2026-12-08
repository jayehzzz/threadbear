// A small seeded property-test kit: generators with built-in shrinking and a
// runner that reports a reproducible seed. Written here rather than taken
// from npm: worktrees share the main checkout's node_modules, so a new
// package breaks other threads' tests until main is reinstalled.
//
// Each generator returns a lazy shrink tree: the value plus a function giving
// smaller candidates, so `map`, `chain`, `array` and friends shrink for free.
//
// Env:
//   PROP_RUNS=5000    runs per property (default: each property's own `runs`)
//   PROP_SEED=1234    base seed (default fixed, so CI runs are deterministic)
//   PROP_REPLAY=s:z   run one case only: the seed and size a failure printed

import { inspect } from 'node:util';

export interface Tree<T> {
  value: T;
  shrinks: () => Iterable<Tree<T>>;
}

export interface Rand {
  /** A uniform uint32. */
  u32(): number;
  /** An integer in [lo, hi], inclusive. */
  int(lo: number, hi: number): number;
  /** A fresh, independent stream (for chain, so outer shrinks replay the inner). */
  fork(): Rand;
}

export type Gen<T> = (r: Rand, size: number) => Tree<T>;

function mulberry(seed: number): Rand {
  let a = seed >>> 0;
  const u32 = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  };
  return {
    u32,
    int(lo, hi) {
      if (hi <= lo) return lo;
      const span = hi - lo + 1;
      return lo + Math.floor((u32() / 0x100000000) * span);
    },
    fork() {
      return mulberry(u32() ^ 0x9e3779b9);
    },
  };
}

export function hashSeed(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

const leaf = <T>(value: T): Tree<T> => ({ value, shrinks: () => [] });

function mapTree<A, B>(t: Tree<A>, f: (a: A) => B): Tree<B> {
  return { value: f(t.value), shrinks: () => lazyMap(t.shrinks(), (c) => mapTree(c, f)) };
}

function* lazyMap<A, B>(it: Iterable<A>, f: (a: A) => B): Iterable<B> {
  for (const a of it) yield f(a);
}

// ---- generators ----

export const constant = <T>(value: T): Gen<T> => () => leaf(value);

function intTree(n: number, target: number): Tree<number> {
  return {
    value: n,
    *shrinks() {
      if (n === target) return;
      yield intTree(target, target);
      // Halve the distance to the target each step.
      let d = Math.trunc((n - target) / 2);
      while (d !== 0) {
        yield intTree(n - d, target);
        d = Math.trunc(d / 2);
      }
    },
  };
}

/** An integer in [lo, hi], shrinking toward 0 (or lo when 0 isn't in range). */
export const int =
  (lo: number, hi: number): Gen<number> =>
  (r) =>
    intTree(r.int(lo, hi), lo <= 0 && hi >= 0 ? 0 : lo);

export const bool: Gen<boolean> = (r) => mapTree(intTree(r.int(0, 1), 0), (n) => n === 1);

/** One of the given values, shrinking toward the first. */
export const elementOf =
  <T>(...items: T[]): Gen<T> =>
  (r) =>
    mapTree(intTree(r.int(0, items.length - 1), 0), (i) => items[i]!);

/** One of the generators, shrinking toward the first one's values. */
export const oneOf =
  <T>(...gens: Gen<T>[]): Gen<T> =>
  (r, size) => {
    const i = r.int(0, gens.length - 1);
    const t = gens[i]!(r, size);
    if (i === 0) return t;
    const first = gens[0]!(r.fork(), size);
    return { value: t.value, shrinks: () => [first, ...t.shrinks()] };
  };

/** Weighted pick of generators. */
export const frequency =
  <T>(...pairs: [number, Gen<T>][]): Gen<T> =>
  (r, size) => {
    const total = pairs.reduce((s, [w]) => s + w, 0);
    let roll = r.int(0, total - 1);
    for (const [w, g] of pairs) {
      if (roll < w) return g(r, size);
      roll -= w;
    }
    return pairs[pairs.length - 1]![1](r, size);
  };

export const map =
  <A, B>(g: Gen<A>, f: (a: A) => B): Gen<B> =>
  (r, size) =>
    mapTree(g(r, size), f);

/** A generator whose shape depends on an earlier value. */
export const chain =
  <A, B>(g: Gen<A>, f: (a: A) => Gen<B>): Gen<B> =>
  (r, size) => {
    const outer = g(r, size);
    const seed = r.u32();
    const build = (o: Tree<A>): Tree<B> => {
      const inner = f(o.value)(mulberry(seed), size);
      return {
        value: inner.value,
        *shrinks() {
          for (const os of o.shrinks()) yield build(os);
          yield* inner.shrinks();
        },
      };
    };
    return build(outer);
  };

function arrayTree<T>(items: Tree<T>[], min: number): Tree<T[]> {
  return {
    value: items.map((t) => t.value),
    *shrinks() {
      // Drop chunks, halving the chunk size, then shrink single elements.
      for (let k = items.length - min; k >= 1; k = Math.floor(k / 2)) {
        for (let at = 0; at + k <= items.length; at += k) {
          yield arrayTree([...items.slice(0, at), ...items.slice(at + k)], min);
        }
      }
      for (let i = 0; i < items.length; i++) {
        for (const s of items[i]!.shrinks()) {
          const next = items.slice();
          next[i] = s;
          yield arrayTree(next, min);
        }
      }
    },
  };
}

export const array =
  <T>(g: Gen<T>, opts: { min?: number; max?: number } = {}): Gen<T[]> =>
  (r, size) => {
    const min = opts.min ?? 0;
    const max = Math.max(min, Math.min(opts.max ?? size, size));
    const n = r.int(min, max);
    const items: Tree<T>[] = [];
    for (let i = 0; i < n; i++) items.push(g(r, size));
    return arrayTree(items, min);
  };

export const tuple =
  <T extends unknown[]>(...gens: { [K in keyof T]: Gen<T[K]> }): Gen<T> =>
  (r, size) => {
    const trees = gens.map((g) => g(r, size));
    const build = (ts: Tree<unknown>[]): Tree<T> => ({
      value: ts.map((t) => t.value) as T,
      *shrinks() {
        for (let i = 0; i < ts.length; i++) {
          for (const s of ts[i]!.shrinks()) {
            const next = ts.slice();
            next[i] = s;
            yield build(next);
          }
        }
      },
    });
    return build(trees);
  };

export const record = <T extends Record<string, unknown>>(shape: { [K in keyof T]: Gen<T[K]> }): Gen<T> => {
  const keys = Object.keys(shape) as (keyof T)[];
  return map(tuple(...keys.map((k) => shape[k] as Gen<unknown>)), (vals) => {
    const out = {} as T;
    keys.forEach((k, i) => (out[k] = vals[i] as T[keyof T]));
    return out;
  });
};

/** A string of pieces from `piece`, joined. */
export const stringOf = (piece: Gen<string>, opts: { min?: number; max?: number } = {}): Gen<string> =>
  map(array(piece, opts), (parts) => parts.join(''));

/** Characters that break text handling: ASCII, controls, quotes, combining marks, astral, lone surrogates. */
export const nastyChar: Gen<string> = frequency(
  [8, map(int(0x61, 0x7a), (c) => String.fromCharCode(c))],
  [3, map(int(0x20, 0x7e), (c) => String.fromCharCode(c))],
  [2, elementOf('\n', '\r', '\t', '\r\n', '\0', ' ', ' ', '﻿', '​')],
  [2, elementOf('é', 'ß', 'İ', 'ﬁ', '́', '—', '“', '’', '…', '中', 'Ω')],
  [2, elementOf('😀', '👍🏽', '👨‍👩‍👧', '🇬🇧', '𝔸', '\u{10ffff}')],
  [1, elementOf('\ud800', '\udfff')],
);

export const nastyString = (max = 40): Gen<string> => stringOf(nastyChar, { max });

// ---- running ----

export interface CheckOpts {
  /** Runs at the default setting (PROP_RUNS overrides). */
  runs?: number;
  /** Largest size handed to the generator; runs grow toward it. */
  maxSize?: number;
  /** Values that must always pass: earlier counterexamples. */
  examples?: unknown[];
}

const MAX_SHRINK_STEPS = 2000;

async function fails<T>(prop: (v: T) => unknown, value: T): Promise<Error | null> {
  try {
    const out = await prop(value);
    if (out === false) return new Error('property returned false');
    return null;
  } catch (e) {
    return e instanceof Error ? e : new Error(String(e));
  }
}

/**
 * Run `prop` against `runs` generated values. A failure is shrunk and thrown
 * with the seed and size that reproduce it (PROP_REPLAY=seed:size).
 */
export async function check<T>(name: string, gen: Gen<T>, prop: (v: T) => unknown, opts: CheckOpts = {}): Promise<void> {
  for (const ex of opts.examples ?? []) {
    const err = await fails(prop, ex as T);
    if (err) throw new Error(`${name}: saved example failed\n  value: ${show(ex)}\n  ${err.message}`, { cause: err });
  }
  const replay = process.env.PROP_REPLAY?.match(/^(\d+):(\d+)$/);
  const asked = process.env.PROP_RUNS;
  // A typo'd or negative count would skip every case and still pass.
  if (asked !== undefined && asked !== '' && !/^[1-9]\d*$/.test(asked)) throw new Error(`PROP_RUNS must be a whole number above 0, not "${asked}"`);
  const runs = replay ? 1 : Number(asked) || opts.runs || 200;
  const maxSize = opts.maxSize ?? 30;
  const base = (Number(process.env.PROP_SEED) || 0x5eed) >>> 0;
  const master = mulberry(base ^ hashSeed(name));
  for (let i = 0; i < runs; i++) {
    const seed = replay ? Number(replay[1]) : master.u32();
    const size = replay ? Number(replay[2]) : 1 + Math.floor((i * maxSize) / Math.max(1, runs - 1));
    const tree = gen(mulberry(seed), size);
    const err = await fails(prop, tree.value);
    if (!err) continue;
    let smallest = tree;
    let smallestErr = err;
    let steps = 0;
    outer: while (steps < MAX_SHRINK_STEPS) {
      for (const c of smallest.shrinks()) {
        if (++steps >= MAX_SHRINK_STEPS) break outer;
        const e = await fails(prop, c.value);
        if (e) {
          smallest = c;
          smallestErr = e;
          continue outer;
        }
      }
      break;
    }
    const msg = [
      `${name}: failed after ${i + 1} run(s), shrunk in ${steps} step(s)`,
      `  replay: PROP_REPLAY=${seed}:${size}`,
      `  shrunk: ${show(smallest.value)}`,
      `  first:  ${show(tree.value)}`,
      `  ${smallestErr.message.split('\n').join('\n  ')}`,
    ].join('\n');
    throw new Error(msg, { cause: smallestErr });
  }
}

function show(v: unknown): string {
  return inspect(v, { depth: 8, breakLength: Infinity, maxArrayLength: 200, maxStringLength: 2000 });
}
