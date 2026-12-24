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
import { isLetter } from './archive-segment.ts';
import { wroteInstead } from './runner/carry-on.ts';
import { EARLIER, outputOfJob, wasCut, withholdPath, withholdReason } from './withhold.ts';

type DocKind = 'user' | 'agent' | 'reasoning' | 'call' | 'result' | 'diff' | 'action' | 'plan' | 'note' | 'error' | 'withheld';

// A document about to go in, not yet scrubbed: `text` as the event has it,
// a call's `input` (scrubbed field by field, as full sync does), or `blob`
// naming the file that holds a cut tool result whole. `short`: cut as it
// was written, with the rest kept nowhere.
export type RawDoc = { seq: number; ts: number; kind: DocKind; tool?: string; text: string; input?: Record<string, unknown>; blob?: string; short?: true; reason?: string };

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
  sent?: { seq: number; ts: number }[];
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
  // Those in no document (the caller notes them). `tool`: too many tools were
  // open at once, so a call dropped before it was given out, or what came of
  // one dropped. `stray`: what came of a call that isn't known here, or has
  // its answer already, and a call with another's id while that one's open.
  readonly dropped: { seq: number; ts: number; why: 'tool' | 'stray' }[] = [];
  private droppedIds = new Set<string>();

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
      case 'approval.resolved':
        // What the user wrote as they refused, not what the runner says for them.
        return text(e.seq, ts, 'user', e.decision === 'deny' && !wroteInstead(e.message) ? e.message : undefined);
      case 'action.run': {
        const why = withholdReason({ input: { command: e.command } });
        if (why) return [{ seq: e.seq, ts, kind: 'withheld', tool: 'action', text: '', reason: why }];
        return text(e.seq, ts, 'action', eventText(e)).map((d) => (e.truncated ? { ...d, short: true } : d));
      }
      case 'tool.call': {
        const input = e.input ?? {};
        // Stopping a job prints nothing of what it printed.
        const job = /stop|kill/i.test(e.name) ? undefined : outputOfJob(input);
        const withheld = withholdReason(e) ?? (job !== undefined && !this.safeJobs.has(job) ? EARLIER : undefined);
        const o: Open = { seq: e.seq, ts, name: e.name, input, background: input.run_in_background === true, diffs: [], ...(e.title ? { title: e.title } : {}), ...(withheld ? { withheld } : {}) };
        const was = this.open.get(e.itemId);
        if (was && !was.withheld && !was.sent) for (const x of [was, ...was.diffs]) this.dropped.push({ seq: x.seq, ts: x.ts, why: 'stray' });
        this.open.set(e.itemId, o);
        if (this.open.size > OPEN_PER_THREAD) {
          const [id, old] = this.open.entries().next().value!;
          this.open.delete(id);
          // Withheld: its row says so.
          if (!old.withheld && !old.sent) for (const x of [old, ...old.diffs]) this.dropped.push({ seq: x.seq, ts: x.ts, why: 'tool' });
          this.droppedIds.add(id);
        }
        // Withheld: an empty row now, so read_thread can say why.
        return withheld ? [withheldDoc(e.seq, ts, e.name, withheld)] : [];
      }
      case 'edit.diff': {
        const o = this.open.get(e.itemId);
        // From before anything here followed the thread: nothing says it's safe.
        if (!o) {
          this.dropped.push({ seq: e.seq, ts, why: this.droppedIds.has(e.itemId) ? 'tool' : 'stray' });
          return [];
        }
        const why = withholdPath(e.path);
        if (why && !o.withheld) {
          // The call, and each change of it before this one, given out already or not.
          for (const x of o.sent ?? []) if (x.seq !== o.seq) this.retract.push({ ...x, reason: why, tool: o.name });
          const out = [o, ...o.diffs, { seq: e.seq, ts }].map((x) => withheldDoc(x.seq, x.ts, o.name, why));
          o.withheld = why;
          o.diffs = [];
          o.sent = undefined;
          return out;
        }
        if (o.withheld) return [withheldDoc(e.seq, ts, o.name, o.withheld)];
        const doc: RawDoc = { seq: e.seq, ts, kind: 'diff', tool: o.name, text: eventText(e) };
        if (o.sent) {
          o.sent.push({ seq: e.seq, ts });
          return [doc];
        }
        o.diffs.push(doc);
        return [];
      }
      case 'tool.result': {
        const o = this.open.get(e.itemId);
        if (!o) {
          if (this.droppedIds.delete(e.itemId)) this.dropped.push({ seq: e.seq, ts, why: 'tool' });
          else if (e.text || e.truncated) this.dropped.push({ seq: e.seq, ts, why: 'stray' });
          return [];
        }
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
        out.push({ seq: e.seq, ts, kind: 'result', tool: o.name, text: e.text ?? '', ...(blob ? { blob } : e.truncated ? { short: true } : {}) });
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

  /** The earliest and latest time of anything a tool not finished may still give out: a clock set back can date it before what came before it. */
  openTimes(): [number, number] | undefined {
    const ts = [...this.open.values()].flatMap((o) => (o.withheld || o.sent ? [] : [o.ts, ...o.diffs.map((d) => d.ts)]));
    return ts.length ? [Math.min(...ts), Math.max(...ts)] : undefined;
  }

  private finish(o: Open): RawDoc[] {
    const out: RawDoc[] = [{ seq: o.seq, ts: o.ts, kind: 'call', tool: o.name, text: [o.name, o.title].filter(Boolean).join('\n'), input: o.input, ...(cutShort(o.input) ? { short: true as const } : {}) }, ...o.diffs];
    o.sent = out.map(({ seq, ts }) => ({ seq, ts }));
    o.diffs = [];
    return out;
  }
}

// Whether any string in a call's input was cut as it was written.
function cutShort(v: unknown): boolean {
  if (typeof v === 'string') return wasCut(v);
  return v !== null && typeof v === 'object' && Object.values(v).some(cutShort);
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
      return [e.name, e.title, inputText(e.input ?? {}).text].filter(Boolean).join('\n');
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
// name says about its value. As deep as it goes, up to INPUT_MAX of text:
// what's past that is `left` out.
export function inputText(input: unknown): { text: string; left: boolean } {
  const out: string[] = [];
  let size = 0;
  const walk = (v: unknown, key: string): boolean => {
    if (Array.isArray(v)) return v.every((x) => walk(x, key));
    if (v !== null && typeof v === 'object') return Object.entries(v).every(([k, x]) => walk(x, key ? `${key}.${k}` : k));
    if (v === null || v === undefined) return true;
    const line = key ? `${key}: ${v}` : String(v);
    if ((size += line.length + 1) > INPUT_MAX) return false;
    out.push(line);
    return true;
  };
  const all = walk(input, '');
  return { text: out.join('\n'), left: !all };
}
const INPUT_MAX = 4 * 1024 * 1024;

// ---- Queries. Nothing an agent typed reaches FTS5's query syntax: each word
// goes in as a quoted string ("" for a quote), so paths, dotted names,
// colons, dashes, stars, NEAR and AND are only ever words.

// What unicode61 counts as part of a word: letters, numbers, marks and
// private-use characters; everything else separates. Lowercased, as it is.
const WORD = /[\p{L}\p{N}\p{M}\p{Co}]+/gu;
// A query with more words than this is cut: past it nothing ranks better.
export const MAX_WORDS = 32;

export function words(text: string): string[] {
  return [...new Set(tokens(text))];
}

// Every word in order, repeats kept: a phrase's. Not a mark on its own (the
// invisible one in ⚠️), which the index has no word for: asked for, it finds nothing.
function tokens(text: string): string[] {
  return [...text.toLowerCase().matchAll(WORD)].map((m) => m[0]).filter(fold);
}

// As unicode61 compares them: without accents (café is cafe).
function fold(word: string): string {
  return /^[\x00-\x7f]*$/.test(word) ? word.toLowerCase() : word.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

function quoted(s: string): string {
  return `"${s.replace(/"/g, '""')}"`;
}

/**
 * Ranked mode: any of the words, BM25 over them. Not searched for, and said:
 * single `letters` when there's anything longer, and how many words were
 * `over` the most it takes.
 */
export function rankedMatch(query: string, leaveOut: string[] = []): { match: string; words: string[]; letters: string[]; over: number } | undefined {
  const all = words(query);
  const long = all.filter((w) => !isLetter(fold(w)));
  const able = long.length ? long : all;
  const use = able.slice(0, MAX_WORDS).filter((w) => !leaveOut.includes(w));
  return use.length ? { match: use.map(quoted).join(' OR '), words: use, letters: long.length ? all.filter((w) => !long.includes(w)) : [], over: Math.max(0, able.length - MAX_WORDS) } : undefined;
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
