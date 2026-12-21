// What the thread index (archive-index.ts, the archiveSearch experiment;
// docs/archive-search-plan.md, stage 1) holds of each event, and how a
// query is made safe for SQLite's full-text search. Pure: the worker, the
// tests and the replay all go through these.
//
// One document per event. Only scrubbed text goes in, and a tool full sync
// would withhold (withhold.ts) goes in as an empty "withheld" row, so a
// search never finds it and read_thread can say why it's missing. The same
// rules as full sync's BodyCollector (full-sync.ts), kept per event here,
// as that one joins a tool's call, result and diffs into one body.
import type { PersistedEvent } from './protocol.ts';
import { outputOfJob, withholdPath, withholdReason } from './withhold.ts';

type DocKind = 'user' | 'agent' | 'reasoning' | 'call' | 'result' | 'diff' | 'action' | 'plan' | 'note' | 'error' | 'withheld';

// A document about to go in, not yet scrubbed: `text` as the event has it,
// a call's `input` (scrubbed field by field, as full sync does), or `blob`
// naming the file that holds a cut tool result whole.
export type RawDoc = { seq: number; ts: number; kind: DocKind; tool?: string; text: string; input?: Record<string, unknown>; blob?: string; reason?: string };

// Tools a thread can have open before the oldest is forgotten (as full sync).
const OPEN_PER_THREAD = 200;
const SAFE_JOBS = 500;

// A search's own answer: snippets of other threads, which would make every
// thread that searched for a word look like one about it. Threadbear's own
// tool only (Gmail's search_threads is a mail search). A read_thread's
// answer stays: on Mike's replay a thread that had read another was what an
// agent went on to open in 3 of 79 searches.
const COPY_TOOLS = /^(?:mcp__threadbear__)?search_threads$/;

type Open = {
  seq: number;
  ts: number;
  name: string;
  title?: string;
  input: Record<string, unknown>;
  withheld?: string;
  background: boolean;
  // Diffs under it not given out yet.
  diffs: RawDoc[];
  // Given out at a turn's end with no answer yet: what went in.
  sent?: number[];
};

/**
 * One thread's withhold state, fed its events in order from the first. As
 * full sync's BodyCollector, a tool's call and diffs are given out only once
 * it has finished (its result, or its turn's end), so a later diff of a
 * secret file can still hold the whole tool back.
 */
export class DocBuilder {
  private open = new Map<string, Open>();
  private safeJobs = new Set<string>();
  // Seqs given out earlier that a later event showed must not be (a diff of
  // a secret file under a tool given out at its turn's end): the caller
  // takes them out.
  readonly retract: { seq: number; reason: string; ts: number; tool: string }[] = [];

  /** The documents this event makes or finishes. */
  see(e: PersistedEvent): RawDoc[] {
    const ts = Date.parse(e.ts) || 0;
    switch (e.type) {
      case 'user.message':
        return text(e.seq, ts, 'user', e.text);
      case 'assistant.text':
        return text(e.seq, ts, 'agent', e.text);
      case 'reasoning':
        return text(e.seq, ts, 'reasoning', e.text);
      case 'plan.proposed':
        return text(e.seq, ts, 'plan', e.text);
      case 'system.note':
        return text(e.seq, ts, 'note', e.text);
      case 'error':
        return text(e.seq, ts, 'error', e.message);
      case 'action.run': {
        const why = withholdReason({ input: { command: e.command } });
        if (why) return [{ seq: e.seq, ts, kind: 'withheld', tool: 'action', text: '', reason: why }];
        return text(e.seq, ts, 'action', eventText(e));
      }
      case 'tool.call': {
        const input = e.input ?? {};
        // Stopping a job prints nothing of what it printed.
        const job = /stop|kill/i.test(e.name) ? undefined : outputOfJob(input);
        const withheld = withholdReason(e) ?? (job !== undefined && !this.safeJobs.has(job) ? 'output of an earlier command' : undefined);
        const o: Open = { seq: e.seq, ts, name: e.name, input, background: input.run_in_background === true, diffs: [], ...(e.title ? { title: e.title } : {}), ...(withheld ? { withheld } : {}) };
        this.open.set(e.itemId, o);
        if (this.open.size > OPEN_PER_THREAD) this.open.delete(this.open.keys().next().value!);
        // Withheld: an empty row now, so read_thread can say why.
        return withheld ? [withheldDoc(e.seq, ts, e.name, withheld)] : [];
      }
      case 'edit.diff': {
        const o = this.open.get(e.itemId);
        // From before anything here followed the thread: nothing says it's safe.
        if (!o) return [];
        const why = withholdPath(e.path);
        if (why && !o.withheld) {
          o.withheld = why;
          o.diffs = [];
          const out = [withheldDoc(o.seq, o.ts, o.name, why)];
          for (const seq of o.sent ?? []) if (seq !== o.seq) this.retract.push({ seq, reason: why, ts, tool: o.name });
          o.sent = undefined;
          out.push(withheldDoc(e.seq, ts, o.name, why));
          return out;
        }
        if (o.withheld) return [withheldDoc(e.seq, ts, o.name, o.withheld)];
        const doc: RawDoc = { seq: e.seq, ts, kind: 'diff', tool: o.name, text: eventText(e) };
        if (o.sent) {
          o.sent.push(e.seq);
          return [doc];
        }
        o.diffs.push(doc);
        return [];
      }
      case 'tool.result': {
        const o = this.open.get(e.itemId);
        if (!o) return [];
        this.open.delete(e.itemId);
        // A job started here that could be indexed: what's read of it later can too.
        if (!o.withheld && o.background) {
          const id = /\bID:?\s*["'`]?([\w-]+)/i.exec(e.text ?? '')?.[1];
          if (id) {
            if (this.safeJobs.size >= SAFE_JOBS) this.safeJobs.clear();
            this.safeJobs.add(id);
          }
        }
        if (o.withheld) return [withheldDoc(e.seq, ts, o.name, o.withheld)];
        const out = o.sent ? [] : this.finish(o);
        if (COPY_TOOLS.test(o.name)) return out;
        const blob = e.truncated && e.blobPath ? e.blobPath : undefined;
        out.push({ seq: e.seq, ts, kind: 'result', tool: o.name, text: e.text ?? '', ...(blob ? { blob } : {}) });
        return out;
      }
      case 'turn.completed': {
        // Tools with no answer yet (stopped, or still going in the
        // background): what's known of them, and they stay open in case an
        // answer comes after all.
        const out: RawDoc[] = [];
        for (const o of this.open.values()) if (!o.withheld && !o.sent) out.push(...this.finish(o));
        return out;
      }
      default:
        return [];
    }
  }

  /**
   * The lowest seq something here may still give out a document for: a tool
   * not finished and not given out yet (its call and diffs wait for it).
   * Infinity when none is. Everything before it is as it will stay, but for
   * a tool given out at its turn's end that a later diff withholds (retract).
   */
  oldestOpen(): number {
    let low = Infinity;
    for (const o of this.open.values()) if (!o.withheld && !o.sent && o.seq < low) low = o.seq;
    return low;
  }

  private finish(o: Open): RawDoc[] {
    const out: RawDoc[] = [{ seq: o.seq, ts: o.ts, kind: 'call', tool: o.name, text: [o.name, o.title].filter(Boolean).join('\n'), input: o.input }, ...o.diffs];
    o.sent = out.map((d) => d.seq);
    o.diffs = [];
    return out;
  }
}

function withheldDoc(seq: number, ts: number, tool: string, reason: string): RawDoc {
  return { seq, ts, kind: 'withheld', tool, text: '', reason };
}

/** An event's words as the index has them, before scrubbing (a call's input is apart: inputText). */
function eventText(e: PersistedEvent): string {
  switch (e.type) {
    case 'user.message':
    case 'assistant.text':
    case 'reasoning':
    case 'plan.proposed':
    case 'system.note':
    case 'tool.result':
      return e.text ?? '';
    case 'error':
      return e.message ?? '';
    case 'action.run':
      return [e.title, e.command, e.text].filter(Boolean).join('\n');
    case 'tool.call':
      return [e.name, e.title, inputText(e.input ?? {})].filter(Boolean).join('\n');
    case 'edit.diff':
      return `${e.path}\n${(e.hunks ?? []).flatMap((h) => h.lines.map((l) => l.slice(1))).join('\n')}`;
    default:
      return '';
  }
}

function text(seq: number, ts: number, kind: DocKind, t: string | undefined): RawDoc[] {
  return t ? [{ seq, ts, kind, text: t }] : [];
}

// A tool's input as words: each string or number with its key, so a path
// or a command reads as it was typed (JSON would glue `\n` onto the next word).
// Given it already scrubbed (scrubEveryString), which knows what a field's
// name says about its value.
export function inputText(v: unknown, key = '', out: string[] = [], depth = 0): string {
  if (depth > 8) return out.join('\n');
  if (typeof v === 'string') out.push(key ? `${key}: ${v}` : v);
  else if (typeof v === 'number' || typeof v === 'boolean') out.push(key ? `${key}: ${v}` : String(v));
  else if (Array.isArray(v)) for (const x of v) inputText(x, key, out, depth + 1);
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) inputText(x, key ? `${key}.${k}` : k, out, depth + 1);
  return depth === 0 ? out.join('\n') : '';
}

// ---- Queries. Nothing an agent typed reaches FTS5's query syntax: each word
// goes in as a quoted string ("" for a quote), so paths, dotted names,
// colons, dashes, stars, NEAR and AND are only ever words.

// What unicode61 counts as part of a word: letters, numbers, marks and
// private-use characters; everything else separates. Lowercased, as it is.
const WORD = /[\p{L}\p{N}\p{M}\p{Co}]+/gu;
// A query with more words than this is cut: past it nothing ranks better.
const MAX_WORDS = 32;

export function words(text: string): string[] {
  return [...new Set(tokens(text))];
}

// Every word in order, repeats kept: a phrase's.
function tokens(text: string): string[] {
  return [...text.toLowerCase().matchAll(WORD)].map((m) => m[0]);
}

// As unicode61 compares them: without accents (café is cafe).
export function fold(word: string): string {
  return /^[\x00-\x7f]*$/.test(word) ? word.toLowerCase() : word.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

function quoted(s: string): string {
  return `"${s.replace(/"/g, '""')}"`;
}

/** Ranked mode: any of the words (one letter only when there's nothing longer), BM25 over them. */
export function rankedMatch(query: string, leaveOut: string[] = []): { match: string; words: string[] } | undefined {
  const all = words(query);
  const long = all.filter((w) => w.length >= 2);
  const use = (long.length ? long : all).slice(0, MAX_WORDS).filter((w) => !leaveOut.includes(w));
  return use.length ? { match: use.map(quoted).join(' OR '), words: use } : undefined;
}

/** Exact mode: every word and every "quoted phrase" (its words in order, repeats kept), in any order. */
export function exactMatch(query: string): { match: string; words: string[] } | undefined {
  const parts: string[] = [];
  const all: string[] = [];
  const rest = query.replace(/"([^"]*)"/g, (_, phrase: string) => {
    const w = tokens(phrase);
    if (w.length) {
      parts.push(quoted(w.join(' ')));
      all.push(...w);
    }
    return ' ';
  });
  for (const w of words(rest)) {
    if (all.includes(w)) continue;
    parts.push(quoted(w));
    all.push(w);
  }
  // Every one has to be there, so none can quietly go.
  if (parts.length > MAX_WORDS) throw new Error(`exact mode takes at most ${MAX_WORDS} words and phrases; this has ${parts.length}.`);
  return parts.length ? { match: parts.join(' AND '), words: [...new Set(all)] } : undefined;
}

// The plan's lean to recent events: up to 30% more for one written today,
// half that at two weeks old (docs/archive-search-plan.md, "What was measured").
export const RECENCY_BOOST = 0.3;
const RECENCY_HALF_LIFE_MS = 14 * 24 * 3600_000;
export function recencyFactor(ageMs: number): number {
  return 1 + RECENCY_BOOST * 0.5 ** (Math.max(0, ageMs) / RECENCY_HALF_LIFE_MS);
}

/** A short piece of `text` around the most of `want` in one place, on one line. */
export function snippet(text: string, want: string[], width = 220): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= width) return flat;
  const hits: { at: number; w: number }[] = [];
  const folded = want.map(fold);
  // A common word's first few hundred only, so a rare one further on is still seen.
  const per = new Array<number>(want.length).fill(0);
  for (const m of flat.matchAll(WORD)) {
    const w = folded.indexOf(fold(m[0]));
    if (w >= 0 && per[w]++ < 300) hits.push({ at: m.index, w });
  }
  let start = 0;
  if (hits.length) {
    // The window holding the most different words, a rare one counting a
    // little more than a common one; the first such.
    const weight = per.map((n) => 1 + 1 / Math.max(1, n));
    let best = -1;
    let j = 0;
    let score = 0;
    const seen = new Map<number, number>();
    for (let i = 0; i < hits.length; i++) {
      const n = seen.get(hits[i].w) ?? 0;
      if (!n) score += weight[hits[i].w];
      seen.set(hits[i].w, n + 1);
      while (hits[i].at - hits[j].at > width - 40) {
        const left = seen.get(hits[j].w)! - 1;
        if (left) seen.set(hits[j].w, left);
        else {
          seen.delete(hits[j].w);
          score -= weight[hits[j].w];
        }
        j++;
      }
      if (score > best + 1e-9) {
        best = score;
        start = Math.max(0, hits[j].at - 40);
      }
    }
  }
  start = Math.min(start, flat.length - width);
  // On a word's edge, and never inside a surrogate pair.
  if (start > 0) {
    const sp = flat.lastIndexOf(' ', start);
    start = sp >= 0 && start - sp < 20 ? sp + 1 : start;
    if (/[\uDC00-\uDFFF]/.test(flat[start] ?? '')) start++;
  }
  let end = Math.min(flat.length, start + width);
  if (/[\uD800-\uDBFF]/.test(flat[end - 1] ?? '')) end--;
  return `${start > 0 ? '…' : ''}${flat.slice(start, end)}${end < flat.length ? '…' : ''}`;
}
