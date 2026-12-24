// What `tb status` and `tb archive limits` say of the archive's search
// index in Convex (docs/archive-search-plan.md, stage 3, S8): when it last
// took today's text, and what it's short of, from what the schedule already
// keeps (archive-schedule.ts). It says what's known and no more: that all
// of something is in it only by the proof (archive-proof.ts), which looks
// at each thread.
// Any of this runner's threads may ask too (runner.status, rpc-gate.ts), as
// they may for every title but a private thread's, which is never in it.
import { dayStart, periodSpan, samePeriod, type Period } from './archive-periods.ts';
import { inPeriod, putOrder, type Live } from './archive-put.ts';
import { blocker, nextAt, type Blocked, type PeriodState } from './archive-schedule.ts';
import type { BuiltAt } from './archive-index.ts';
import type { Free } from './archive-limits.ts';
import type { UploadStatus } from './archive-upload.ts';
import type { Span, Why } from './archive-proof.ts';

// A period with something its segment lacks, or with none. `put`: when it
// last went up (true: at a time not kept; none: Convex has none of it).
// `why` it can't go now (none: it goes when it's due), for a newer one that
// has to go first `on` which, and `reason`, why its last try failed.
export type Behind = Period & { put?: number | true; why?: Exclude<Blocked, 'again'> | 'failed' | 'now'; on?: Period; reason?: string };
// `open`: when today starts (midnight UTC). `built`: when the newest text
// Convex holds of it was built, by its snapshot (true: at a time not kept; none: it holds none).
// `next`: when it's next due, if it has text that isn't in that.
// `joins`: held in parts, all of it, and what keeps it from being put as one.
export type Progress = { open: number; built?: number | true; next?: number; behind: Behind[]; joins?: Behind[] };

/** Threads not in the index, or not all of them: how many, and the first few. */
type Out = { n: number; ids: string[] };
export type LeftOut = { held: string[]; cut: Out; part: Out; again: Out; refused: Out; unread: Out; noNum: number };
type Named = { n: number; names: string[] };

export type IndexStatus = {
  // Not said until Convex has been asked what it holds.
  progress?: Progress;
  // Nothing is asked or built yet, and why: threads still to be read in, a
  // start's wait for secret values, or one after a failure. `short`: Convex
  // holds text of one still to be read (or it isn't known what it holds), so a
  // build now would lack it. `marks`: what it holds hasn't been read yet.
  wait?: { reading: number; short?: true } | 'marks' | 'start' | 'failed';
  // The names of the first few of each, those that may be shown.
  // `refused`: Convex won't take its text yet. `unread`: its file couldn't be read.
  // `cut`: something removed from it couldn't be taken out of this computer's index (an older runner doesn't say).
  // `stuck`: couldn't be opened as the last runner handed over, so nothing new of them is read.
  leftOut: { held: Named; cut?: Named; part: Named; again: Named; refused: Named; unread: Named; stuck: Named; noNum: number };
  // What of this runner's threads is in it (archive-proof.ts), as of when it
  // was last asked: all text before `to`, but in `gaps` and of `threads`.
  // `lost`: events that aren't whole in this computer's own index;
  // `withheld`: those left out of it. `unproved`: not worked out in the time it had, so far.
  proof?: { to: number; gaps: Span[]; threads: ({ why: Why | 'held' } & Named)[]; lost: number; withheld: number };
  unproved?: true;
  // What went up (tries that failed too) since then: midnight UTC, or the runner's start.
  sent: { since: number; puts: number; bytes: number };
  // Why the last try at all of it failed, until a put goes or the wait after it is over.
  failing?: string;
  // The text's own upload: what isn't up can't be in the index.
  text?: UploadStatus;
};
// This runner puts none: another key than the main Mac's, or a backend that can't take it.
export type NoIndex = { none: 'notOwner' | 'tooOld' };

/** Which periods are behind, and why, given what Convex holds and has room for; `builtAt`: when each segment was built; `going`: which is being built and put now. */
export function progressOf(states: readonly PeriodState[], look: { live: Live; free: Free }, now: number, builtAt: BuiltAt = {}, going?: Period): Progress {
  // A try counts as failed from its start (buildNote): one still going is as it was before.
  const periods = states.map((p) => (going && samePeriod(p, going) && p.last?.was ? { ...p, last: p.last.was } : p));
  // One with no end has what there was when it was built (or put, if that wasn't kept).
  const there = (p: Period) => look.live.segments.some((s) => inPeriod(s.t0, p) || (s.t0 < p.t0 && (s.t1 ?? builtAt[s.id] ?? s.at ?? Infinity) > p.t0));
  const behind: Behind[] = [];
  const joins: Behind[] = [];
  let next: number | undefined;
  for (const p of [...periods].reverse()) {
    if ((p.covered && !p.dirt) || p.empty) continue;
    const drop = p.dirt?.drop?.seq ?? -1;
    // What time alone won't mend (no room, too big), whatever its last try and wait.
    const stays = (order: readonly Period[]) => {
      const b = blocker(order, periods, look, now, drop, false);
      return b && b.why !== 'again' ? { p: b.p, why: b.why } : undefined;
    };
    const failed = (order: readonly Period[]) => {
      const b = blocker(order, periods, look, now, drop);
      return b?.why === 'again' && (b.p.last?.fails ?? 0) > 0 ? { p: b.p, why: 'failed' as const } : undefined;
    };
    // Its own trouble first, then that of a newer one its put needs.
    const order = putOrder([p], look.live.segments, periods);
    const by = stays([p]) ?? failed([p]) ?? stays(order) ?? failed(order);
    // Held in parts, it's all there: only what keeps them from being joined is news.
    if (p.inParts && !p.dirt) {
      if (by) joins.push({ t0: p.t0, t1: p.t1, why: by.why });
      continue;
    }
    // Today is always a little behind: listed only for a reason.
    if (p.t1 === null && !by) {
      if (!going || !samePeriod(p, going)) next = nextAt(p, now);
      continue;
    }
    behind.push({ t0: p.t0, t1: p.t1, ...(there(p) ? { put: p.last?.put ?? true } : {}), ...(by ? { why: by.why } : {}), ...(by && by.p.t0 !== p.t0 ? { on: { t0: by.p.t0, t1: by.p.t1 } } : {}) });
  }
  const open = dayStart(now);
  // One of yesterday's with no end, built since midnight, has some of today.
  const has = look.live.segments.filter((s) => s.t0 >= open || (s.t1 === null && (builtAt[s.id] ?? s.at ?? 0) > open));
  return { open, ...(has.length ? { built: builtAt[has.at(-1)!.id] ?? true } : {}), ...(next !== undefined ? { next } : {}), behind, ...(joins.length ? { joins } : {}) };
}

// Periods listed of each kind, and names of threads.
const SPANS = 4;
export const NAMES = 3;

const mib = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MiB`;
function ago(ms: number): string {
  const h = ms / 3_600_000;
  return h < 1 ? `${Math.max(0, Math.round(h * 60))} min ago` : h < 48 ? `${Math.floor(h)} h ago` : `${Math.floor(h / 24)} days ago`;
}
const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
const startOfDay = (t: number) => new Date(t).setHours(0, 0, 0, 0);

// A time where this computer is, with its day unless that's today.
function clock(t: number, now: number): string {
  const d = new Date(t);
  const two = (n: number) => String(n).padStart(2, '0');
  const day = startOfDay(t) === startOfDay(now) ? '' : `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} `;
  return `${day}${two(d.getHours())}:${two(d.getMinutes())}`;
}

// What the text's upload is short of; undefined: nothing.
function textLine(s: UploadStatus, now: number): string | undefined {
  const until = s.retryAt ? clock(Date.parse(s.retryAt), now) : undefined;
  const state = {
    up: '',
    off: 'off',
    starting: 'waiting for sync',
    tooOld: 'waiting for a newer Convex backend (it deploys with the next update)',
    held: `waiting${until ? ` until ${until}` : ''} for secret values still being read since the start`,
    notAllowed: "waiting, the main Mac hasn't allowed this computer to upload",
    over: `new text paused${until ? ` until ${until}` : ''} (${s.error ?? "at the archive storage limit or this computer's allowance"})`,
    stopped: 'threads from before paused, near the archive storage limit',
    error: `failing, will try again${until ? ` at ${until}` : ''}${s.error ? ` (${s.error})` : ''}`,
  }[s.state];
  const some = [state, s.behind ? `${count(s.behind, 'thread')} with text not uploaded yet` : '', s.skipped ? `${count(s.skipped, 'thread')} left for an hour (${s.skipReason ?? 'refused'})` : ''].filter(Boolean);
  return some.length ? `    text upload, which it's built from: ${some.join('; ')}` : undefined;
}

const MISSING: Record<Why | 'held', string> = {
  new: "not in this computer's index yet",
  unread: 'with something new not read yet',
  held: "whose folder can't be read yet",
  tool: 'waiting for a tool to finish',
  refused: "whose text Convex won't take yet",
  sending: 'not all uploaded yet',
  number: 'waiting for the next upload of the index',
  left: 'waiting for the next upload of the index',
};

// What's in it for sure, and what may not be: one line, short when all is.
function proofLine(p: NonNullable<IndexStatus['proof']>, now: number): string {
  const parts = [...(p.lost ? [`${count(p.lost, 'event')} only in part`] : []), ...(p.withheld ? [`${p.withheld.toLocaleString('en-US')} withheld`] : [])];
  const lost = parts.length ? ` (${parts.join(', ')})` : '';
  const spans = p.gaps.slice(0, SPANS).map((g) => (g.from <= 0 ? `before ${clock(g.to, now)}` : `${clock(g.from, now)} to ${clock(g.to, now)}`));
  const missing = [
    ...(spans.length ? [`text from ${spans.join(', ')}${p.gaps.length > SPANS ? ` and ${p.gaps.length - SPANS} more times` : ''}`] : []),
    ...p.threads.map((t) => `${count(t.n, 'thread')} ${MISSING[t.why]}${t.names.length ? ` (${t.names.map((n) => `"${n}"`).join(', ')}${t.n > t.names.length ? `, and ${t.n - t.names.length} more` : ''})` : ''}`),
  ];
  return `    all text to ${clock(p.to, now)} is in it${lost}${missing.length ? `, but maybe not: ${missing.join('; ')}` : ''}`;
}

/** What `tb archive limits <size>` says instead of lines worked out under the old limit. */
export function formatRecheck(s: IndexStatus | NoIndex): string {
  if ('none' in s) return formatIndex(s);
  return `  search index in Convex: checked against the new limit ${s.wait || s.failing ? 'once its wait is over (tb status says what for)' : 'within a minute'}`;
}

/** The lines of `tb status` and `tb archive limits`, in this computer's time. */
export function formatIndex(s: IndexStatus | NoIndex, now = Date.now()): string {
  const head = '  search index in Convex:';
  if ('none' in s) return `${head} none from this computer: ${s.none === 'tooOld' ? 'the Convex backend is too old for it (it deploys with the next update)' : "only the main Mac's goes up yet"}`;
  const p = s.progress;
  const reading = typeof s.wait === 'object' ? `still reading your threads in${s.wait.reading ? ` (${s.wait.reading} to go)` : ''}, nothing goes into it until that's done` : undefined;
  const many = s.text?.tooManyMarks && `Convex holds text of more threads than are read here (${s.text.tooManyMarks.toLocaleString('en-US')})`;
  const marks = s.wait === 'marks' ? (many ? `can't start: ${many}` : "starts once Convex has said what it holds of your threads' text") : undefined;
  // Its day is a UTC one: called today only where that's today here, too.
  const isToday = p?.open === startOfDay(now);
  // A part of a day by its hours here; today's or an older one's day by day.
  const name = (x: Period) => (x.t1 !== null ? (x.t1 - x.t0 < 86_400_000 ? `${clock(x.t0, now)} to ${clock(x.t1, now)}` : periodSpan(x)) : x.t0 === startOfDay(now) ? 'today' : `since ${clock(x.t0, now)}`);
  const state = !p
    ? (reading ?? marks ?? (s.wait === 'start' ? 'starts a few minutes after the runner does' : s.wait || s.failing ? "what it holds isn't known yet, as the last try failed (will try again)" : "Convex hasn't been asked what it holds yet"))
    : p.built === undefined
      ? isToday
        ? 'nothing of today uploaded yet'
        : `nothing since ${clock(p.open, now)} uploaded yet`
      : `${isToday ? "today's text" : `text since ${clock(p.open, now)}`} ${p.built === true ? 'uploaded, at a time not kept' : `last uploaded ${clock(p.built, now)} (${ago(now - p.built)})`}`;
  // Not while something holds it all up, said below, or it's going now.
  const next = p?.next === undefined || s.wait || s.failing || p.behind.some((b) => b.t1 === null) ? '' : `, ${p.built === undefined ? '' : 'newer text '}goes up next at about ${clock(Math.max(p.next, now), now)}`;
  const lines = [`${head} ${state}${next}; ${mib(s.sent.bytes)} sent since ${clock(s.sent.since, now)}, ${count(s.sent.puts, 'upload')} done`];
  if (p && (reading ?? marks)) lines.push(`    ${reading ?? `nothing goes up: ${many || `it ${marks}`}`}`);
  else if (many && !marks) lines.push(`    ${many}, so it may miss some`);
  if (p && s.wait === 'start') lines.push('    nothing goes up in the first few minutes after the runner starts');
  if (s.failing || (p && s.wait === 'failed')) lines.push(`    the last try failed, will try again${s.failing ? `: ${s.failing}` : ''}`);
  const text = s.text && textLine(s.text, now);
  if (text) lines.push(text);
  // Not while threads are read in for the first time (most are missing), or
  // Convex holds text of more than are read (it may miss some): said above.
  if ((s.proof || s.unproved) && !many && typeof s.wait !== 'object') lines.push(s.proof ? proofLine(s.proof, now) : "    how much of your threads' text is in it isn't worked out yet");
  const say = (what: string, why: Behind['why']) => {
    const some = (p?.behind ?? []).filter((b) => b.why === why);
    if (!some.length) return;
    const each = some.slice(0, SPANS).map((b) => {
      // Today's time is said above.
      const up = b.t1 === null ? '' : b.put === undefined ? 'not uploaded yet' : b.put === true ? 'uploaded before' : `uploaded ${ago(now - b.put)}`;
      const more = [up, b.on ? `needs ${name(b.on)} first` : '', b.reason ?? ''].filter(Boolean).join(', ');
      return `${name(b)}${more ? ` (${more})` : ''}`;
    });
    lines.push(`    ${what}: ${each.join('; ')}${some.length > SPANS ? `; and ${some.length - SPANS} more` : ''}`);
  };
  say('uploading now', 'now');
  say('no room (tb archive limits raises the limit)', 'room');
  say("too much text in one hour, so what's new in it can't be searched from other computers", 'tooBig');
  say('failed, will try again', 'failed');
  say('waiting for its turn', undefined);
  const joins = p?.joins ?? [];
  if (joins.length) {
    const each = joins.slice(0, SPANS).map((b) => `${name(b)} (${b.why === 'room' ? 'no room' : `failed, will try again${b.reason ? `: ${b.reason}` : ''}`})`);
    lines.push(`    in the index, but in smaller pieces, which makes searches a little slower: ${each.join('; ')}${joins.length > SPANS ? `; and ${joins.length - SPANS} more` : ''}`);
  }
  const out = (what: string, o: Named) => {
    if (!o.n) return;
    const names = o.names.map((n) => `"${n}"`).join(', ');
    lines.push(`    ${what}: ${count(o.n, 'thread')}${names ? `: ${names}${o.n > o.names.length ? `, and ${o.n - o.names.length} more` : ''}` : ''}`);
  };
  out('left out until their folder can be read', s.leftOut.held);
  if (s.leftOut.cut) out("left out until what was removed from them is out of this computer's index too (tried again every 10 minutes)", s.leftOut.cut);
  out('still being read', s.leftOut.part);
  out('left out until their text is uploaded again', s.leftOut.again);
  out("Convex won't take their text yet, asked again later", s.leftOut.refused);
  out("their file couldn't be read, tried again later", s.leftOut.unread);
  out("couldn't be opened after an update (restarting the runner tries again)", s.leftOut.stuck);
  out('not in the search index yet, goes in by itself', { n: s.leftOut.noNum, names: [] });
  return lines.join('\n');
}
