/*
 * This oracle owns full sync's promise about tool bodies (`src/full-sync.ts`,
 * `BodyCollector.see`, `head` and `resume`): what goes up for each tool, what
 * is withheld, and that a runner restarting from its saved catch-up note
 * leaves the backend holding what the live stream would have. It is checked
 * on the bodies `see` returns and on the backend's rows (one per seq, the last
 * sent, as `sync:appendBodies` replaces a row whose body differs).
 *
 * ```ts
 * see(t, call('cat .env')); see(t, result)       // → { threadId, seq, from, withheld: true, reason: 'secret file' }, nothing else
 * see(t, diff('.env')) after the call            // → that tool withheld from then on, its late answer too
 * see(t, call(BashOutput, { bash_id: 'job1' }))  // → withheld 'output of an earlier command' unless job1 was seen to start safely
 * see(t, result)                                 // → text, ok, input, diffs by path, the reasoning before the call, from its seq
 * see(t, eventSeenBefore)                        // → [] (each event once)
 * resume(t, savedHead); see(t, each later event) // → backend rows as the live stream left them
 * ```
 *
 * Why can a restart change what the backend shows for a tool that already went
 * up whole? The catch-up note (`bodyHeads`) holds the head back only for tools
 * still open and bodies still queued, so a restart re-reads from there with a
 * fresh collector. What that collector learned before the head is gone: which
 * background jobs it saw start, and which tools it already sent at a turn's
 * end. A re-read body that differs replaces the one the backend had.
 *
 * Three parts decide it: the open tools (an item's call, its diffs, the
 * reasoning before it, waiting for its answer), the safe jobs (background
 * commands this collector saw start, whose later reads may go up), and the
 * head (the seq before the earliest thing still needed, lowered by
 * `bodyHeads` for bodies still queued).
 *
 * Laws (proposed from the comments in `src/full-sync.ts`, `src/sync.ts`
 * catchUpBodies and `src/withhold.ts`):
 * 1. Bodies say what happened: for every event stream, the bodies `see`
 *    returns at each event are exactly those its events owe: a tool on its
 *    answer and once at a turn that ends with it unanswered ("what's known of
 *    them, and they stay open"), held reasoning on assistant text or a turn's
 *    end, and a tool whose command names a secret file or prints the
 *    environment, that a diff of a secret file marked, or that reads a job
 *    not seen to start safely, as `{ threadId, seq, from, withheld, reason }`
 *    and nothing else ("Nothing of it goes up, its input included").
 * 2. Each event once: for every stream, delivering seen events again, or
 *    resuming at a seq already passed, yields exactly the bodies of the stream
 *    delivered once; a fresh collector resumed at a seq treats everything up
 *    to it as seen ("Each event once: one it's seen is nothing").
 * 3. Catch-up matches live: for every stream, save point, crash point and
 *    point the sends had reached, the head is the seq before the earliest
 *    thing still needed, and the backend after the restart's catch-up holds
 *    the same body under every seq as the live run's ("Pure, so a catch-up
 *    after a restart goes the same way as the live stream").
 *
 * How the oracle knows: histories are short streams over two item ids, so
 * calls replace open ones, answers arrive for items not open, and turns end
 * with tools still going. Law 1's model reads the plan alone, a step function
 * over the open tools, held reasoning and safe jobs. Law 2 and law 3's rows
 * are relations between runs of the real collector, and law 3's head comes
 * from the same model; the driver plays sync.ts's part (the queue, the sent
 * prefix, `bodyHeads`' lowering for queued bodies, `resume`).
 *
 * Limits:
 * - Law 3 allows two differences the code accepts today. A tool sent at a
 *   turn's end before the crash keeps that body when its late answer comes
 *   after the head ("Nothing to read again for it"). A read of a job started
 *   before the head comes up withheld 'output of an earlier command', and
 *   replaces a fuller body the backend had: safe jobs aren't in the note.
 * - A thread with no note goes forward only, so the save point is never
 *   before the thread's first event.
 * - The driver stands in for sync.ts's `bodyHeads`, `catchUpBodies` and
 *   `readBodies` (private to the sync engine). `abandon`, `prepareBody`, and
 *   the size caps (64 KB of reasoning, 200 open tools, 500 jobs, twice the
 *   body limits held) are not exercised.
 */

import fc from 'fast-check';
import { differs, oracleProperty, pass, violation } from '@tanstack/oracles';
import type { Observation, Verdict } from '@tanstack/oracles';
import type { PersistedEvent } from '../../src/protocol.ts';
import type { RawBody } from '../../src/full-sync.ts';
import { BodyCollector } from '../../src/full-sync.ts';

const AUTHORITY = 'The comments in runner/src/full-sync.ts (BodyCollector), runner/src/sync.ts (catchUpBodies, bodyHeads) and runner/src/withhold.ts; proposed 2026-12-20';
const THREAD = 't1';

// ---------------------------------------------------------------------------
// Histories: a stream of steps over two items, and where a crash cuts it.
// ---------------------------------------------------------------------------

// The commands a call can run, each with what withhold.ts says of it.
//   ls, npm run dev (in the background): nothing to withhold
//   cat .env: names a secret file; printenv: prints the environment
//   read-job: reads job1's output (BashOutput); kill-job stops it (KillShell)
const COMMANDS = ['ls', 'bg', 'cat-env', 'printenv', 'read-job', 'kill-job'] as const;
type Command = (typeof COMMANDS)[number];
// `other`: an event full sync has nothing to do with (a message from Mike).
const KINDS = ['reasoning', 'call', 'diff', 'result', 'text', 'turn', 'other'] as const;
type Kind = (typeof KINDS)[number];

// `answer`: how a result says it went (ok, failed, or no `ok` at all, which
// counts as ok); `extra`: a cut answer, two pictures, no text, or an empty
// reasoning event.
const ANSWERS = ['ok', 'failed', 'unsaid'] as const;
const EXTRAS = ['none', 'none', 'truncated', 'pictures', 'no-text'] as const;
type Step = { kind: Kind; item: number; command: Command; secretPath: boolean; answer: (typeof ANSWERS)[number]; extra: (typeof EXTRAS)[number] };
type BodiesHistory = {
  steps: Step[];
  // Where the crash comes, the note was saved, and the sends had got to,
  // each clamped to what's legal given the others (resolve).
  crashAt: number;
  saveAt: number;
  sentAtSave: number;
  sentAtCrash: number;
  // Events delivered again: after event i, the one at dupes[i] (mod i+1), if any.
  dupes: number[];
};

const stepArb: fc.Arbitrary<Step> = fc.record({
  kind: fc.constantFrom(...KINDS),
  item: fc.integer({ min: 0, max: 1 }),
  command: fc.constantFrom(...COMMANDS),
  secretPath: fc.boolean(),
  answer: fc.constantFrom(...ANSWERS),
  extra: fc.constantFrom(...EXTRAS),
});

const historyArb: fc.Arbitrary<BodiesHistory> = fc.record({
  steps: fc.array(stepArb, { minLength: 1, maxLength: 16 }),
  crashAt: fc.nat({ max: 16 }),
  saveAt: fc.nat({ max: 16 }),
  sentAtSave: fc.nat({ max: 16 }),
  sentAtCrash: fc.nat({ max: 16 }),
  dupes: fc.array(fc.integer({ min: -1, max: 20 }), { maxLength: 16 }),
});

type Plan = {
  events: PersistedEvent[];
  steps: Step[];
  // Events 1..crash seen before the crash; the note saved after event `save`
  // with bodies from events 1..sentAtSave already sent; bodies from events
  // 1..sentAtCrash sent by the crash.
  crash: number;
  save: number;
  sentAtSave: number;
  sentAtCrash: number;
  // Redeliveries: after event i (1-based), the events listed again.
  again: number[][];
};

const ITEMS = ['a', 'b'];
const HUNK = [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-x', '+y'] }];

function eventOf(step: Step, seq: number): PersistedEvent {
  const itemId = ITEMS[step.item]!;
  switch (step.kind) {
    case 'reasoning':
      return { seq, type: 'reasoning', text: step.extra === 'no-text' ? '' : `thought ${seq}` } as PersistedEvent;
    case 'call': {
      const c = step.command;
      const input =
        c === 'bg' ? { command: 'npm run dev', run_in_background: true }
        : c === 'cat-env' ? { command: 'cat .env' }
        : c === 'printenv' ? { command: 'printenv' }
        : c === 'read-job' ? { bash_id: 'job1' }
        : c === 'kill-job' ? { shell_id: 'job1' }
        : { command: 'ls' };
      const name = c === 'read-job' ? 'BashOutput' : c === 'kill-job' ? 'KillShell' : 'Bash';
      return { seq, type: 'tool.call', itemId, name, kind: 'shell', input } as unknown as PersistedEvent;
    }
    case 'diff':
      return { seq, type: 'edit.diff', itemId, path: step.secretPath ? '.env' : 'src/app.ts', hunks: HUNK } as unknown as PersistedEvent;
    case 'result':
      // A background start says its job's id, as Claude Code's Bash does.
      return {
        seq,
        type: 'tool.result',
        itemId,
        ...(step.extra === 'no-text' ? {} : { text: `output ${seq}. Command running in background with ID: job1` }),
        ...(step.answer === 'unsaid' ? {} : { ok: step.answer === 'ok' }),
        ...(step.extra === 'truncated' ? { truncated: true } : {}),
        ...(step.extra === 'pictures' ? { images: [{ id: 'p1' }, { id: 'p2' }] } : {}),
      } as unknown as PersistedEvent;
    case 'text':
      return { seq, type: 'assistant.text', text: `said ${seq}` } as PersistedEvent;
    case 'turn':
      return { seq, type: 'turn.completed' } as PersistedEvent;
    case 'other':
      return { seq, type: 'user.message', text: 'go on', images: [] } as unknown as PersistedEvent;
  }
}

function resolve(h: BodiesHistory): Plan {
  const n = h.steps.length;
  const events = h.steps.map((s, i) => eventOf(s, i + 1));
  const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
  const crash = clamp(h.crashAt, 1, n);
  const save = clamp(h.saveAt, 1, crash);
  const sentAtSave = clamp(h.sentAtSave, 0, save);
  const sentAtCrash = clamp(h.sentAtCrash, sentAtSave, crash);
  const again = events.map((_, i) => {
    const d = h.dupes[i];
    return d === undefined || d < 0 ? [] : [1 + (d % (i + 1))];
  });
  return { events, steps: h.steps, crash, save, sentAtSave, sentAtCrash, again };
}

// ---------------------------------------------------------------------------
// The model: every body owed, event by event, and the head after each event.
// ---------------------------------------------------------------------------

type Body = Record<string, unknown>;
type ModelTool = { seq: number; from: number; input: Record<string, unknown>; command: Command; withheld?: string; diffs: [string, unknown][]; reasoning?: string; early?: true };

// Rules, each from the comments in full-sync.ts (BodyCollector) and withhold.ts:
// - reasoning is held until a tool call, assistant text or the turn's end
//   takes it, as one text joined by blank lines, from its first seq; an
//   empty one is nothing
// - a call opens its tool, from the held reasoning's seq (else its own), with
//   that reasoning; a new call on an item still open replaces it
// - a command naming a secret file is 'secret file', one printing the
//   environment 'environment' (withholdReason); a read of a job's output is
//   'output of an earlier command' unless a background command that could go
//   up was answered with that job's id earlier; stopping a job reads nothing
// - a diff of an open tool is kept by path, the latest per path; one of a
//   secret file withholds the tool from then on (withholdPath)
// - a result closes its tool, with its text, `ok` unless it says false, and
//   whether it was cut and how many pictures; one for an item not open is nothing
// - a turn's end sends what's known of each tool still going, once per tool,
//   then any reasoning still held
// - a withheld tool's body is its thread, seq, from, `withheld` and reason, nothing else
// - the head is the seq before the earliest thing still needed: a tool not
//   sent early (from its `from`), held reasoning, else the last event
function modelRun(plan: Plan): { perEvent: Body[][]; heads: number[] } {
  const open = new Map<string, ModelTool>();
  let held: { seq: number; text: string } | undefined;
  let safeJob = false;
  const take = () => {
    const r = held;
    held = undefined;
    return r;
  };
  const finish = (o: ModelTool, answer?: Body): Body =>
    o.withheld
      ? { threadId: THREAD, seq: o.seq, from: o.from, withheld: true, reason: o.withheld }
      : { threadId: THREAD, seq: o.seq, from: o.from, ...(answer ?? {}), input: o.input, ...(o.diffs.length ? { diffs: o.diffs.map(([path, hunks]) => ({ path, hunks })) } : {}), ...(o.reasoning ? { reasoning: o.reasoning } : {}) };
  const perEvent: Body[][] = [];
  const heads: number[] = [];
  plan.events.forEach((e, i) => {
    const step = plan.steps[i]!;
    const item = ITEMS[step.item]!;
    const out: Body[] = [];
    switch (step.kind) {
      case 'reasoning': {
        const text = (e as { text: string }).text;
        if (text) held = { seq: held?.seq ?? e.seq, text: held ? `${held.text}\n\n${text}` : text };
        break;
      }
      case 'call': {
        const r = take();
        const c = step.command;
        const withheld = c === 'cat-env' ? 'secret file' : c === 'printenv' ? 'environment' : c === 'read-job' && !safeJob ? 'output of an earlier command' : undefined;
        const tool: ModelTool = { seq: e.seq, from: r?.seq ?? e.seq, input: (e as { input: Record<string, unknown> }).input, command: c, diffs: [], ...(withheld ? { withheld } : {}), ...(r ? { reasoning: r.text } : {}) };
        open.set(item, tool);
        break;
      }
      case 'diff': {
        const o = open.get(item);
        if (!o) break;
        const d = e as { path: string; hunks: unknown };
        if (step.secretPath) o.withheld = 'secret file';
        const at = o.diffs.findIndex(([p]) => p === d.path);
        if (at >= 0) o.diffs[at] = [d.path, d.hunks];
        else o.diffs.push([d.path, d.hunks]);
        break;
      }
      case 'result': {
        const o = open.get(item);
        if (!o) break;
        open.delete(item);
        const r = e as { text?: string; ok?: boolean; truncated?: boolean; images?: unknown[] };
        if (!o.withheld && o.command === 'bg' && r.text?.includes('ID: job1')) safeJob = true;
        out.push(finish(o, { text: r.text ?? '', ok: r.ok !== false, ...(r.truncated ? { truncated: true } : {}), ...(r.images?.length ? { images: r.images.length } : {}) }));
        break;
      }
      case 'text': {
        const r = take();
        if (r) out.push({ threadId: THREAD, seq: e.seq, from: r.seq, reasoning: r.text });
        break;
      }
      case 'turn': {
        for (const o of open.values()) {
          if (o.early) continue;
          o.early = true;
          out.push(finish(o));
        }
        const r = take();
        if (r) out.push({ threadId: THREAD, seq: r.seq, from: r.seq, reasoning: r.text });
        break;
      }
      case 'other':
        break;
    }
    perEvent.push(out);
    let head = e.seq;
    for (const o of open.values()) if (!o.early) head = Math.min(head, o.from - 1);
    if (held) head = Math.min(head, held.seq - 1);
    heads.push(head);
  });
  return { perEvent, heads };
}

// Bodies as data with their keys in one order, so a comparison is of what
// they say, not of how production happened to build them.
function canon(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canon);
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon((v as Record<string, unknown>)[k])]));
  return v;
}

// ---------------------------------------------------------------------------
// Drivers: the live run, a run with redeliveries, and a crash and catch-up.
// ---------------------------------------------------------------------------

type Emitted = { at: number; body: Omit<RawBody, 'from'> };
const strip = (b: RawBody): Omit<RawBody, 'from'> => {
  const { from: _from, ...rest } = b;
  return rest;
};

function liveRun(plan: Plan): { emitted: Emitted[]; perEvent: RawBody[][] } {
  const c = new BodyCollector();
  const perEvent = plan.events.map((e) => c.see(THREAD, e));
  return { emitted: perEvent.flatMap((bs, i) => bs.map((b) => ({ at: i + 1, body: strip(b) }))), perEvent };
}

// The backend's rows, as sync:appendBodies leaves them: one per seq, the last
// one sent (a body that differs replaces the row).
function backendOf(bodies: RawBody[]): Record<string, unknown> {
  const rows: Record<string, unknown> = {};
  for (const b of bodies) rows[String(b.seq)] = strip(b);
  return rows;
}

// A crash and restart, as sync.ts runs them: the note saved after event
// `save` is the collector's head lowered to just before each body still
// queued (bodyHeads); bodies up to `sentAtCrash` reached the backend; the
// next start resumes at the note's head and reads every later event.
function crashRun(plan: Plan, perEvent: RawBody[][]): { rows: Record<string, unknown>; head: number; collectorHead: number | undefined } {
  const before = new BodyCollector();
  let head = 0;
  let collectorHead: number | undefined;
  plan.events.slice(0, plan.crash).forEach((e, i) => {
    before.see(THREAD, e);
    if (i + 1 === plan.save) {
      collectorHead = before.head(THREAD);
      head = collectorHead ?? i + 1;
      for (const b of perEvent.slice(plan.sentAtSave, plan.save).flat()) head = Math.min(head, (b.from ?? b.seq) - 1);
    }
  });
  const sent = perEvent.slice(0, plan.sentAtCrash).flat();
  const after = new BodyCollector();
  after.resume(THREAD, head);
  const replayed = plan.events.filter((e) => e.seq > head).flatMap((e) => after.see(THREAD, e));
  return { rows: backendOf([...sent, ...replayed]), head, collectorHead };
}

function observationOf(observations: ReadonlyArray<Observation>, checkpoint: string): unknown {
  return observations.find((o) => o.checkpoint === checkpoint)?.value;
}

const commonHistories = (states: string[], constructed: { name: string; enters: string[]; build: (base: BodiesHistory) => BodiesHistory }[]) => ({
  arbitrary: historyArb,
  runs: 150,
  fixedSeeds: [20261220],
  states,
  constructed,
});

const step = (kind: Kind, item = 0, command: Command = 'ls', secretPath = false, extra: Step['extra'] = 'none', answer: Step['answer'] = 'ok'): Step => ({ kind, item, command, secretPath, answer, extra });

// ---------------------------------------------------------------------------
// Law 1: each body says what its events said, and withheld means nothing.
// ---------------------------------------------------------------------------

oracleProperty({
  id: 'sync-bodies-say-what-happened',
  owns: ['src/full-sync.ts#BodyCollector.see'],
  law: {
    statement:
      'For every event stream, the bodies see returns at each event are exactly those the events owe: a tool on its answer (text, ok unless it says false, cut, pictures, input, its diffs by path, the reasoning before it) and once at a turn that ends with it unanswered; held reasoning on assistant text or a turn end; and a tool whose command names a secret file or prints the environment, that a diff of a secret file marked, or that reads a job this collector did not see start safely, as { threadId, seq, from, withheld, reason } and nothing else.',
    authority: AUTHORITY,
    limits: 'Only the commands and paths in COMMANDS stand for withhold.ts: its patterns have their own tests. The size caps (64 KB of reasoning, 200 open tools, 500 jobs, twice the body limits held) are not reached.',
  },
  histories: commonHistories(
    ['secret-command', 'secret-diff-after-early', 'job-read-unsafe', 'job-read-safe', 'answer-variants', 'reasoning-joined'],
    [
      {
        name: 'secret-command',
        enters: ['secret-command'],
        build: (base) => ({ ...base, steps: [step('call', 0, 'cat-env'), step('result', 0), step('call', 1, 'printenv'), step('turn')] }),
      },
      {
        // Sent early at a turn's end, then a diff of .env: the late answer is withheld.
        name: 'secret-diff-after-early',
        enters: ['secret-diff-after-early'],
        build: (base) => ({ ...base, steps: [step('call', 0, 'bg'), step('diff', 0, 'ls', false), step('turn'), step('diff', 0, 'ls', true), step('result', 0)] }),
      },
      {
        // A plain command's answer names a job id too: only a background start makes it safe.
        name: 'job-read-unsafe',
        enters: ['job-read-unsafe'],
        build: (base) => ({ ...base, steps: [step('call', 0, 'ls'), step('result', 0), step('call', 0, 'bg'), step('result', 0, 'ls', false, 'no-text'), step('call', 1, 'read-job'), step('result', 1), step('call', 0, 'kill-job'), step('result', 0), step('other')] }),
      },
      {
        name: 'job-read-safe',
        enters: ['job-read-safe'],
        build: (base) => ({ ...base, steps: [step('call', 0, 'bg'), step('result', 0), step('call', 1, 'read-job'), step('result', 1)] }),
      },
      {
        name: 'answer-variants',
        enters: ['answer-variants'],
        build: (base) => ({ ...base, steps: [step('call', 0), step('result', 0, 'ls', false, 'truncated', 'failed'), step('call', 1), step('result', 1, 'ls', false, 'pictures', 'unsaid'), step('call', 0), step('result', 0, 'ls', false, 'no-text')] }),
      },
      {
        name: 'reasoning-joined',
        enters: ['reasoning-joined'],
        build: (base) => ({ ...base, steps: [step('reasoning'), step('reasoning', 0, 'ls', false, 'no-text'), step('reasoning'), step('call', 0), step('diff', 0), step('diff', 0, 'ls', false), step('reasoning'), step('text'), step('reasoning'), step('turn'), step('result', 0)] }),
      },
    ],
  ),
  resolve,
  model: (plan) => ({ perEvent: canon(modelRun(plan).perEvent) as Body[][] }),
  reached: (plan, _trace, expected) => {
    const r = new Set<string>();
    const earlySeqs = new Set<number>();
    expected.perEvent.forEach((bodies, i) => {
      for (const b of bodies) {
        const seq = b.seq as number;
        const s = plan.steps[seq - 1]!;
        if (s.kind !== 'call') continue;
        if (plan.steps[i]!.kind === 'turn' && !b.withheld) earlySeqs.add(seq);
        if (b.withheld && (s.command === 'cat-env' || s.command === 'printenv')) r.add('secret-command');
        if (b.reason === 'secret file' && earlySeqs.has(seq)) r.add('secret-diff-after-early');
        if (s.command === 'read-job') r.add(b.withheld ? 'job-read-unsafe' : 'job-read-safe');
        if (b.truncated || b.images || b.ok === false) r.add('answer-variants');
        if (typeof b.reasoning === 'string' && b.reasoning.includes('\n\n')) r.add('reasoning-joined');
      }
    });
    return r;
  },
  driver: (plan, observe) => {
    try {
      observe('perEvent', canon(liveRun(plan).perEvent));
    } catch (e) {
      observe('error', e instanceof Error ? e.message : String(e));
    }
  },
  check: (_plan, observations, expected): Verdict => {
    const LAW = 'bodies say what happened';
    return differs('error', LAW, observationOf(observations, 'error'), undefined) ?? differs('perEvent', LAW, observationOf(observations, 'perEvent'), expected.perEvent) ?? pass;
  },
  calibrations: [
    {
      name: 'rejects a secret command whose input went up',
      law: 'bodies say what happened',
      history: { constructed: 'secret-command' },
      corrupt: (trace) => trace.map((o) => (o.checkpoint === 'perEvent' ? { ...o, value: (o.value as Body[][]).map((bs) => bs.map((b) => ({ ...b, input: { command: 'cat .env' } }))) } : o)),
    },
  ],
});

// ---------------------------------------------------------------------------
// Law 2: each event once.
// ---------------------------------------------------------------------------

oracleProperty({
  id: 'sync-bodies-each-event-once',
  owns: ['src/full-sync.ts#BodyCollector.see', 'src/full-sync.ts#BodyCollector.resume'],
  law: {
    statement: 'For every event stream, delivering any already-seen events again, or resuming at a seq already passed, yields exactly the bodies of the stream delivered once, in the same order; a fresh collector resumed at a seq treats every event up to it as seen; and a thread it has never seen has no head.',
    authority: AUTHORITY,
    limits: 'Redeliveries are of events already seen; an event arriving out of order for the first time (a seq below the newest seen) is the same case to the collector and is not separately generated.',
  },
  histories: commonHistories(
    ['redelivered'],
    [
      {
        name: 'redelivered',
        enters: ['redelivered'],
        build: (base) => ({ ...base, steps: [step('reasoning'), step('call', 0, 'ls'), step('turn'), step('result', 0)], dupes: [0, 1, 2, 3] }),
      },
    ],
  ),
  resolve,
  model: () => ({}),
  reached: (plan) => (plan.again.some((a) => a.length) ? ['redelivered'] : []),
  driver: (plan, observe) => {
    try {
      observe('once', liveRun(plan).emitted);
      const c = new BodyCollector();
      const twice: Emitted[] = [];
      plan.events.forEach((e, i) => {
        for (const b of c.see(THREAD, e)) twice.push({ at: i + 1, body: strip(b) });
        // A catch-up resuming at a seq already passed changes nothing, so an
        // event delivered again after it is still nothing.
        c.resume(THREAD, plan.again[i]!.length ? 0 : e.seq - 1);
        for (const j of plan.again[i]!) for (const b of c.see(THREAD, plan.events[j - 1]!)) twice.push({ at: i + 1, body: strip(b) });
      });
      observe('twice', twice);
      // A fresh collector resumed at a seq: every event up to it is nothing,
      // as if the stream had started just after it.
      const mid = plan.save;
      const resumed = new BodyCollector();
      resumed.resume(THREAD, mid);
      observe('resumed', plan.events.flatMap((e) => resumed.see(THREAD, e)).map(strip));
      const fresh = new BodyCollector();
      observe('startedAfter', plan.events.filter((e) => e.seq > mid).flatMap((e) => fresh.see(THREAD, e)).map(strip));
      observe('unknownHead', fresh.head('another thread') ?? null);
    } catch (e) {
      observe('error', e instanceof Error ? e.message : String(e));
    }
  },
  check: (_plan, observations): Verdict =>
    differs('error', 'each event once', observationOf(observations, 'error'), undefined) ??
    differs('twice', 'each event once', observationOf(observations, 'twice'), observationOf(observations, 'once')) ??
    differs('resumed', 'each event once', observationOf(observations, 'resumed'), observationOf(observations, 'startedAfter')) ??
    differs('unknownHead', 'each event once', observationOf(observations, 'unknownHead'), null) ??
    pass,
  calibrations: [
    {
      name: 'rejects a redelivered event that emits again',
      law: 'each event once',
      history: { constructed: 'redelivered' },
      corrupt: (trace) => trace.map((o) => (o.checkpoint === 'twice' ? { ...o, value: [...(o.value as Emitted[]), ...(o.value as Emitted[]).slice(0, 1)] } : o)),
    },
  ],
});

// ---------------------------------------------------------------------------
// Law 3: a catch-up after a restart leaves the backend as the live run did.
// ---------------------------------------------------------------------------

type CatchUpExpected = { earlyAllowed: number[]; jobReads: number[]; head: number };

const catchUpLaw = (id: string, keepsSafeJobs: boolean) =>
  oracleProperty({
  id,
  owns: ['src/full-sync.ts#BodyCollector.see', 'src/full-sync.ts#BodyCollector.head', 'src/full-sync.ts#BodyCollector.resume'],
  law: {
    statement:
      "For every event stream, note save point, crash point and point the sends had reached, the collector's head is the seq before the earliest thing still needed (a tool not yet sent at a turn's end, held reasoning), else the last event, and the backend rows after the restart resumes at the saved head and reads every later event equal the live run's rows under every seq.",
    authority: AUTHORITY,
    limits: keepsSafeJobs
      ? "Allows one difference: a tool sent early at a turn that ended before the crash may keep its early body. The driver plays bodyHeads and catchUpBodies."
      : "Allows two differences: a tool sent early at a turn that ended before the crash may keep its early body; a job-output read may come up withheld 'output of an earlier command' after a restart, as safe jobs aren't in the note. The driver plays bodyHeads and catchUpBodies.",
  },
  histories: commonHistories(
    ['open-at-crash', 'queued-at-save', 'reasoning-held', 'early-late-answer', 'job-read-across-restart'],
    [
      {
        // A tool open across the crash: the head must hold back to its call.
        name: 'open-at-crash',
        enters: ['open-at-crash'],
        build: (base) => ({ ...base, steps: [step('reasoning'), step('call', 0, 'ls'), step('diff', 0, 'ls', false), step('result', 0)], crashAt: 2, saveAt: 2, sentAtSave: 0, sentAtCrash: 0 }),
      },
      {
        // A body emitted but still queued when the note was saved, lost by the crash.
        name: 'queued-at-save',
        enters: ['queued-at-save'],
        build: (base) => ({ ...base, steps: [step('call', 0, 'ls'), step('result', 0), step('text'), step('call', 1, 'ls'), step('result', 1)], crashAt: 2, saveAt: 2, sentAtSave: 0, sentAtCrash: 0 }),
      },
      {
        name: 'reasoning-held',
        enters: ['reasoning-held'],
        build: (base) => ({ ...base, steps: [step('reasoning'), step('reasoning'), step('call', 0, 'ls'), step('result', 0)], crashAt: 1, saveAt: 1, sentAtSave: 0, sentAtCrash: 0 }),
      },
      {
        name: 'early-late-answer',
        enters: ['early-late-answer'],
        build: (base) => ({ ...base, steps: [step('call', 0, 'bg'), step('turn'), step('text'), step('result', 0)], crashAt: 2, saveAt: 2, sentAtSave: 2, sentAtCrash: 0 }),
      },
      {
        name: 'job-read-across-restart',
        enters: ['job-read-across-restart'],
        build: (base) => ({ ...base, steps: [step('call', 0, 'bg'), step('result', 0), step('call', 1, 'read-job'), step('result', 1)], crashAt: 2, saveAt: 2, sentAtSave: 2, sentAtCrash: 2 }),
      },
    ],
  ),
  resolve,
  // The allowed differences, from the plan alone: seqs of tools still
  // unanswered at a turn that ended by the crash, and seqs of job reads.
  model: (plan): CatchUpExpected => {
    const open = new Map<string, number>();
    const early = new Set<number>();
    const jobReads: number[] = [];
    plan.events.forEach((e, i) => {
      const s = plan.steps[i]!;
      const item = ITEMS[s.item]!;
      if (s.kind === 'call') {
        open.set(item, e.seq);
        if (s.command === 'read-job') jobReads.push(e.seq);
      } else if (s.kind === 'result') open.delete(item);
      else if (s.kind === 'turn' && i + 1 <= plan.crash) for (const seq of open.values()) early.add(seq);
    });
    return { earlyAllowed: [...early], jobReads, head: modelRun(plan).heads[plan.save - 1]! };
  },
  reached: (plan, trace, expected) => {
    const r = new Set<string>();
    const head = observationOf(trace, 'head') as number;
    if (head < plan.crash && plan.steps.slice(head, plan.crash).some((s) => s.kind === 'call')) r.add('open-at-crash');
    if (plan.sentAtSave < plan.save) r.add('queued-at-save');
    if (plan.steps.slice(0, plan.crash).some((s) => s.kind === 'reasoning')) r.add('reasoning-held');
    const answeredLate = (seq: number) => plan.steps.some((s, i) => i + 1 > plan.crash && s.kind === 'result' && s.item === plan.steps[seq - 1]!.item);
    if (expected.earlyAllowed.some(answeredLate)) r.add('early-late-answer');
    // A background start answered before the head, and a read of its job after it.
    if (expected.jobReads.some((seq) => seq > head) && plan.steps.some((s, i) => s.kind === 'result' && i + 1 <= head && plan.steps.slice(0, i).some((c) => c.kind === 'call' && c.command === 'bg' && c.item === s.item))) r.add('job-read-across-restart');
    return r;
  },
  driver: (plan, observe) => {
    try {
      const { perEvent } = liveRun(plan);
      observe('live', backendOf(perEvent.flat()));
      // The early bodies the live run sent at turns up to the crash, by seq.
      const early: Record<string, unknown> = {};
      perEvent.slice(0, plan.crash).forEach((bodies, i) => {
        if (plan.steps[i]!.kind !== 'turn') return;
        for (const b of bodies) if (b.input !== undefined || b.withheld) early[String(b.seq)] ??= strip(b);
      });
      observe('early', early);
      const { rows, head, collectorHead } = crashRun(plan, perEvent);
      observe('collectorHead', collectorHead);
      observe('head', head);
      observe('restarted', rows);
    } catch (e) {
      observe('error', e instanceof Error ? e.message : String(e));
    }
  },
  check: (_plan, observations, expected): Verdict => {
    const LAW = 'catch-up matches live';
    const head = differs('error', LAW, observationOf(observations, 'error'), undefined) ?? differs('collectorHead', LAW, observationOf(observations, 'collectorHead'), expected.head);
    if (head) return head;
    const live = observationOf(observations, 'live') as Record<string, unknown>;
    const restarted = observationOf(observations, 'restarted') as Record<string, unknown>;
    const early = observationOf(observations, 'early') as Record<string, unknown>;
    for (const seq of new Set([...Object.keys(live), ...Object.keys(restarted)])) {
      const want = live[seq];
      const got = restarted[seq];
      if (differs(seq, LAW, got, want) === undefined) continue;
      if (got !== undefined && expected.earlyAllowed.includes(Number(seq)) && differs(seq, LAW, got, early[seq]) === undefined) continue;
      if (!keepsSafeJobs && got !== undefined && expected.jobReads.includes(Number(seq)) && (got as { reason?: string }).reason === 'output of an earlier command') continue;
      return violation(`row ${seq}`, `after the restart the backend holds ${JSON.stringify(got)} where the live run left ${JSON.stringify(want)}`, LAW, { actual: got, expected: want });
    }
    return pass;
  },
  calibrations: [
    {
      name: 'rejects a body lost with the queue',
      law: 'catch-up matches live',
      history: { constructed: 'queued-at-save' },
      corrupt: (trace) => trace.map((o) => (o.checkpoint === 'restarted' ? { ...o, value: Object.fromEntries(Object.entries(o.value as Record<string, unknown>).slice(1)) } : o)),
    },
  ],
});

catchUpLaw('sync-bodies-catch-up-matches-live', false);

// Open: the same law without the job-read allowance fails on today's code, so
// it registers only with THREADBEAR_ORACLE_OPEN_LAWS=1. Smallest case: a
// background start answered with its job's id (seq 1-2), the note saved and
// the runner restarted at seq 2, then a read of that job (seq 3-4): the live
// run sends its output, the restarted one withholds it, as the collector's
// safe jobs aren't in the note.
if (process.env.THREADBEAR_ORACLE_OPEN_LAWS === '1') catchUpLaw('sync-bodies-catch-up-keeps-safe-jobs', true);

