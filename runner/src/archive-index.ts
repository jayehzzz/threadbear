// The thread index: a SQLite full-text index (FTS5) of this runner's own
// threads, one document per event (archive-docs.ts), in its own database
// file in the data folder (the archiveSearch experiment;
// docs/archive-search-plan.md, stage 1). Synchronous, as node:sqlite is:
// the runner only ever uses it from worker threads (archive-worker.ts), one
// that writes and one that answers, and catching a thread up works in
// slices of bounded time.
//
// Each event's text is scrubbed whole before anything is cut from it (as
// full sync's prepareBody), and the scrubbed text is what's kept: the
// full-text table holds only its words, and `rows` each event's time, kind
// and tool with a compressed copy of the text that snippets and
// read_thread's ranges are cut from. `rows` is also how a range of a thread
// is found: FTS5 reads every row for a range of ids, a plain table doesn't. Nothing is ever read again
// from the thread's own files to answer. A cut tool result's whole text
// (its blob) goes in as several pieces of one event, each scrubbed whole
// with its edges checked, so a blob of any size is read in bounded memory.
//
// A row's id is the thread's number here times 2^32, plus the event's seq
// times 256, plus the piece: a thread, or any range of one, is a range of ids.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import zlib from 'node:zlib';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { openSqlite } from './sqlite.ts';
import type { PersistedEvent } from './protocol.ts';
import { DocBuilder, exactMatch, fold, inputText, rankedMatch, RECENCY_BOOST, recencyFactor, snippet, type RawDoc } from './archive-docs.ts';
import { SCRUB_RULES_VERSION, scrubEveryString } from './redaction.ts';
import { firstOwnSeq, MAX_BLOCK_TEXT, type ArchiveBlock } from './archive-format.ts';
import { plan, UNDATED_END, type Period } from './archive-periods.ts';
import { applySpans, clipSpans, mergeSpans, sameSpans, unionSpans, type Span } from './secret-values.ts';

// Bumped when what a document holds changes: the index is built again.
// A rebuild for FORMAT alone redoes nothing in Convex (archive-upload.ts
// drops and sends this runner's text again only for older scrub rules):
// any change to what is withheld, scrubbed or cut out of a document that
// the archive's text in Convex must follow needs SCRUB_RULES_VERSION
// (redaction.ts) bumped too, not only this. A bump that renames a kind or
// a tool makes every event's kept text fail put's check that it's the same
// event (kind, tool, time) and be dropped: look at that check with it.
const FORMAT = 4;
// `format` while a rebuild is under way: one no runner takes for its own,
// so an older runner, which knows nothing of a rebuild's marks, builds the
// index again from scratch rather than open it half carried.
const REBUILDING = 'rebuilding';
// Rows a rebuild's carry reads between looks at the time, and at most a
// transaction (each kept, with how far it got, as it ends).
const CARRY_ROWS = 256;
const CARRY_BATCH = 4096;
// How every mask a piece is shown with starts (redaction.ts, secret-values.ts).
const MASK_START = '[REDACTED';
const THREAD = 2 ** 32;
// Pieces an event can have, and so the most seqs a thread can have here.
const PIECES = 256;
const MAX_SEQ = THREAD / PIECES - 1;
// A piece of a blob: about this many characters, or more for a very big
// one (a hundredth of it), so even cut at half that it needs at most about
// 200 pieces.
const PIECE = 1024 * 1024;
// How far a piece can grow looking for a clean place to cut, as a multiple
// of what it was meant to be: past it the rest is left out, and says so.
const GROW = 4;
// What's scrubbed either side of a cut between pieces to see it's clean.
const SEAM = 64 * 1024;
const READ_CHUNK = 1024 * 1024;
// A line of events.ndjson longer than this is passed over, not read.
const MAX_LINE = 64 * 1024 * 1024;
// Threads whose withhold state is kept between slices.
const STATES = 64;
// Bytes at the start and before the place it got to that say a thread's
// events file is still the one it read.
const MARK_BYTES = 4096;
// Ranked search: documents looked at first, and the most it widens to.
// Each look scores every matching event again, and asking for more costs
// little more than asking for fewer (only the times of those used are read).
const FIRST_ROWS = 20_000;
const MAX_ROWS = 2_000_000;
const EXACT_READS = 20_000;
// A word in more than this share of events is left out of a ranked search
// that has rarer ones: it decides little and costs the most.
const COMMON = 0.1;
// The deepest a ranked search pages.
const MAX_SKIP = 500;
// What either side of a piece is masked with it, for a value across the cut.
const AROUND = 4096;
// For this long after the index opens, a value known before and missing now
// (a folder whose .env answered late) is waited for: no stretch is built
// without it, and a look only starts on a thread already looked at for it
// (chunk, scanNext), so one back in time keeps its epoch and nothing is
// looked at again for it. After that, a value gone is forgotten at the next
// stretch or look, and back it's new: nothing waits on a value gone later
// (a key rotated, a .env rewritten every minute).
const HOLD_MS = 3 * 60_000;
// The most threads a thread's number may reach: its rows' ids (n * THREAD
// + ...) stay exact in a JavaScript number.
const MAX_N = 2 ** 21 - 1;
// What a known value is masked as (secret-values.ts): a stage 1 piece, with
// no `vm`, that has none had no known value masked in it.
const MASKED = '[REDACTED]';

export type Cut = { from: number; to: number };
// A piece of an event a rebuild kept (keptTextTable).
type KeptPiece = { piece: number; count: number; kind: string; tool: string | null; ts: number; vm: number | null; note: number; bad: number; text: Uint8Array | null };
// A stretch of a thread Convex's mark says it doesn't hold (`mixed`: two
// joined, which may hold some stored text after all).
export type Hole = { from: number; to: number; mixed?: boolean };
// What Convex said of a thread (archive-upload.ts gives each answer): how
// far it holds it, as the mark has it.
export type Confirm = { id: string; through: number; high?: number; rev?: number; holes?: Hole[]; num?: number };
// A build's snapshot (ArchiveIndex.buildSnapshot): the values' epoch it
// masks with, what it must not run across (`mark`), and each period's
// threads from the first seq this runner sent of them (`from`, past a
// move-in note) up to what Convex holds of them (`through`, also no further
// than this index built), with Convex's holes.
type BuildThread = { n: number; id: string; from: number; through: number; holes: Hole[]; num?: number };
export type BuildSnapshot = { buildGen: number; newestKnown: number; mark: string; buildSeq: number; periods: (Period & { threads: BuildThread[] })[] };

/** The UTC day a row's time is dirt for (dirt table): -1 for undated, before 2024. */
function dirtDay(ts: number): number {
  return ts < UNDATED_END ? -1 : Math.floor(ts / 86_400_000);
}
export type Hit = { seq: number; ts: number; kind: string; tool?: string; snippet: string; cursor?: string };
type ThreadHits = { threadId: string; hits: Hit[]; cursor?: string };
export type SearchOptions = {
  query: string;
  mode?: 'ranked' | 'exact';
  // Threads to show (ranked) or events (exact), and where the last page ended.
  limit?: number;
  cursor?: string;
  hitsPerThread?: number;
  // ms since 1970. Events from `since` on and before `until`.
  since?: number;
  until?: number;
  // Only these threads, or none of these.
  only?: string[];
  exclude?: string[];
  now?: number;
  // When it stops looking and answers with what it has (ms since 1970).
  deadline?: number;
};
// `next`: where the page after this starts. Each thread (ranked) or hit
// (exact) has its own `cursor` too, for an answer that shows only some.
// `pagedOut`: there's more, past as deep as paging goes. `cut`: a deadline
// or a ceiling stopped it before it had looked at every match.
export type SearchAnswer = { threads: ThreadHits[]; next?: string; words: string[]; leftOut?: string[]; cut?: boolean; pagedOut?: boolean };
type RangeEvent = { seq: number; ts: number; kind: string; tool?: string; text: string; from?: number };
export type RangeAnswer = { events: RangeEvent[]; next?: number; nextOffset?: number };
export type CatchUp = { done: boolean; events: number };
// Where the values known now are in a piece of scrubbed text, given what's
// either side of it (KnownValues.maskSpans).
export type MaskSpans = (text: string, before: string, after: string) => Span[];

// What the archive's upload knows of a thread, kept across its row going and coming back.
type Upload = { redo: number | null; again: number; sent: number; cov: number };
type ThreadRow = { n: number; id: string; seq: number; offset: number; cuts: string; ino: string | null; mark: string | null; size: number; mtime: number; moved_in: number };
type DocRow = { rowid: number; ts: number; kind: string; tool: string | null };
type State = { n: number; builder: DocBuilder; pos: number; rewound: Cut[]; movedIn: number };

// What the archive's upload to Convex (archive-upload.ts) needs of a thread.
// `settled`: the last seq whose documents are as they'll stay (nothing
// before it still waits on a tool), or -1. `redo`: the lowest seq whose
// documents changed after they were in (a tool withheld at last, a rewind,
// other cuts, the file rewritten), until the upload has seen it. `movedIn`:
// the seq of the last "Moved from" note, so the events before it are
// another runner's and never uploaded from here, or -1.
// `redo`: what changed from that seq on since it was uploaded. `again`: its
// file was read again from the start, so what this runner uploaded is redone
// (from its move-in note on; a count, so a clear can't lose a newer one).
// `whole`: the index has read all of its file (so its move-in note is known).
// `refusal`: Convex said it won't take it (noteRefusal). `seq`: its newest event here.
export type Refusal = { seq: number; tries: number; at: number; until: number; drop?: boolean };
// `sent`: how far this index ever built a stretch of it for Convex, or learned Convex holds (-1: never).
/**
 * Whether the index holds a thread's whole file (its `size`, -1 while a read
 * is partway): only then is its move-in note known, and nothing in the part
 * not yet read (a rewind, a cut, a withhold) can still take back its rows.
 * The upload (through uploadState().whole) sends a thread's text, and a build
 * indexes it, only then.
 */
function wholeFile(size: number): boolean {
  return size >= 0;
}
export type UploadState = { id: string; settled: number; redo?: number; again?: number; movedIn: number; lastTs: number; whole: boolean; seq: number; sent: number; refusal?: Refusal };
// Where a scan is (scanStep): the thread, the next row, the `cov` it started
// from and the epoch it looks up to, the piece before (for a value across
// two), and whether it's done with this thread.
// `n` and `id`: the row it began on (n is never used again, so a thread
// dropped or read again since is a row of another number).
// `waiting`: its thread is part read just now; asked again in a while.
// Where the pass that keeps the spans of rows from before S1 is
// (spansNext): the thread, its next row, the `sent` it's kept for, how many
// rows it gave spans to; `done` once through, `stopped` if the thread went.
export type SpansCursor = { n: number; id: string; next: number; through: number; wrote?: number; done?: boolean; stopped?: boolean; again?: boolean };
// `found`: the step that ended it left the thread owing the pass (FOUND), for the worker to run it straight away.
export type ScanCursor = { n: number; id: string; next: number; cov: number; epoch: number; prev?: { seq: number; text: string }; done?: boolean; waiting?: boolean; found?: boolean };
// One stretch of a thread's documents, as the archive's files hold them.
export type ChunkBlocks = { fromSeq: number; toSeq: number; blocks: ArchiveBlock[]; chars: number; full: boolean; cut?: number[] };
// The note that stands for a piece too big for one archive file, and for the rest of an event too big for one stretch.
const TOO_BIG = (kb: number) => `[This part of the output, about ${kb} KB compressed, is too big for one archive file and is only in this computer's thread index.]`;
const CUT_SHORT = (kb: number) => `[The rest of this output, after the first ${kb} KB compressed, is more than the archive takes of one event and is only in this computer's thread index.]`;

/**
 * What becomes of each piece of one event as it goes up (chunk) and so in
 * a segment (archive-build.ts SegmentBuild), decided once, here, for both:
 * a segment indexes exactly the pieces an upload sends whole. `ev` is the
 * event's so far (a fresh one, newEvent(), for each), `zBytes` the piece's
 * text compressed as it's sent (deflated at level 6, or as stored when
 * masking leaves it alone), 0 for a piece with no text, and `len` that
 * text's length. Decided on the text as sent, masked (with its spans and
 * the values known now), not as stored: that's what Convex holds, and a
 * build renders a row the same way, from the same spans, for rows below
 * `redo` (unchanged since they went up). `whole`: sent as it is;
 * `empty`: no text; `tooBig`: sent as `note` (past `maxBlock` compressed,
 * or longer than a reader takes); `cut`: the event's first piece past
 * `maxEvent`, sent as `note`, and every piece of it after that `rest`,
 * not sent. Only `whole` is indexed.
 */
export type PieceFate = { fate: 'whole' | 'empty' | 'rest' } | { fate: 'tooBig' | 'cut'; note: string; z: Uint8Array };
export type EventFates = { bytes: number; cut: boolean };
export const newEvent = (): EventFates => ({ bytes: 0, cut: false });
export function pieceFate(ev: EventFates, zBytes: number, len: number, maxBlock: number, maxEvent: number): PieceFate {
  if (ev.cut) return { fate: 'rest' };
  if (!zBytes) return { fate: 'empty' };
  let out: PieceFate = { fate: 'whole' };
  let bytes = zBytes;
  if (zBytes > maxBlock || len > MAX_BLOCK_TEXT) {
    const note = TOO_BIG(Math.round(zBytes / 1024));
    out = { fate: 'tooBig', note, z: zlib.deflateRawSync(note) };
    bytes = out.z.length;
  }
  if (ev.bytes + bytes > maxEvent) {
    const note = CUT_SHORT(Math.round(ev.bytes / 1024));
    out = { fate: 'cut', note, z: zlib.deflateRawSync(note) };
    bytes = out.z.length;
    ev.cut = true;
  }
  ev.bytes += bytes;
  return out;
}

export class ArchiveIndex {
  readonly db: DatabaseSync;
  private threadsDir: string;
  private scrub: (text: string) => string;
  private maskSpans: MaskSpans;
  private states = new Map<string, State>();
  private reads = new Map<string, StatementSync>();
  private writes = new Map<string, StatementSync>();
  // When the search under way stops (ms since 1970), and whether it had to.
  private deadline = Infinity;
  private late = false;

  // The highest epoch (noteValues) of the known values the scrub has masked
  // since it was last asked, 0 for none: what a piece's `vm` records.
  private maskedBy: () => number;
  // Said once an index (the worker's log): a row whose spans can't be read.
  private warn: (message: string) => void;
  private warned = false;

  constructor(o: { dbFile: string; threadsDir: string; scrub: (text: string) => string; maskSpans?: MaskSpans; maskedBy?: () => number; readOnly?: boolean; sliced?: boolean; holdMs?: number; now?: () => number; clock?: () => number; warn?: (message: string) => void }) {
    this.threadsDir = o.threadsDir;
    // The wall clock periods are laid out by (archive-periods.ts).
    this.clock = o.clock ?? Date.now;
    this.holdMs = o.holdMs ?? HOLD_MS;
    // The hold's clock: one that never goes back (a wall clock set back
    // would hold uploads for as long).
    this.now = o.now ?? (() => performance.now());
    // Again as it opens (opened): a rebuild's carry, however long, takes none of the hold.
    this.openedAt = this.now();
    this.scrub = o.scrub;
    this.maskSpans = o.maskSpans ?? (() => []);
    this.maskedBy = o.maskedBy ?? (() => 0);
    this.warn = o.warn ?? (() => {});
    const want = `${FORMAT}/${SCRUB_RULES_VERSION}`;
    if (o.readOnly) {
      this.db = openSqlite(o.dbFile, { readOnly: true });
      this.db.exec('PRAGMA busy_timeout=5000;');
      const have = (this.db.prepare("SELECT value FROM meta WHERE key = 'format'").get() as { value?: string } | undefined)?.value;
      if (have !== want || this.metaValue('rebuild') !== undefined) throw new Error('the index is not built yet');
      this.stopwatch();
      return;
    }
    fs.mkdirSync(path.dirname(o.dbFile), { recursive: true });
    this.db = openSqlite(o.dbFile);
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000;');
    this.db.exec('CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    const have = this.metaValue('format');
    // Thread numbers near their end: built again, numbered from 1.
    const nearEnd = Number(this.metaValue('nextn') ?? 0) > MAX_N / 2;
    // A rebuild begun and not ended (`rebuild`): it goes on, whatever else
    // has been done of it (nextn already gone, a table dropped and not the
    // next), so a start stopped anywhere in it never leaves an index half
    // built that looks whole. Unless an older runner has built it since
    // (its own format there, the marks left as they were, which it doesn't
    // know): begun again, from that.
    const marked = this.metaValue('rebuild');
    const resumed = marked !== undefined && have === REBUILDING;
    if (have !== want || nearEnd || marked !== undefined) {
      if (!resumed) {
        this.db.exec('BEGIN');
        try {
          this.write("INSERT OR REPLACE INTO meta(key, value) VALUES('rebuild', ?)", have ?? '');
          this.write("INSERT OR REPLACE INTO meta(key, value) VALUES('format', ?)", REBUILDING);
          this.db.exec("DELETE FROM meta WHERE key = 'carryAt'");
          this.db.exec('COMMIT');
        } catch (e) {
          if (this.db.isTransaction) this.db.exec('ROLLBACK');
          throw e;
        }
      }
      this.db.exec("DELETE FROM meta WHERE key = 'nextn'");
      // Another format, or text scrubbed under other rules: built again.
      // `excluded` stays: a thread that was ever private never goes in.
      // What the archive's upload knows of each thread stays too (`kept`):
      // how far Convex may hold it and for which values that's been looked
      // at (`sent`, `cov`), and what's still to redo. Its text in Convex is
      // still what it was: older rules go again by its mark (archive-upload.ts),
      // and nothing else of it needs to.
      this.keptTable();
      const old = this.db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'threads'").get() ? (this.db.prepare('PRAGMA table_info(threads)').all() as { name: string }[]).map((c) => c.name) : [];
      if (old.includes('sent')) {
        const col = (name: string, or: string) => (old.includes(name) ? name : or);
        this.db.exec(`INSERT OR REPLACE INTO kept(id, redo, again, sent, cov) SELECT id, redo, ${col('again', '0')}, sent, ${col('cov', '0')} FROM threads WHERE sent >= 0 OR redo IS NOT NULL OR ${col('again', '0')} != 0`);
      }
      // And the text of every event anything was masked in (keptTextTable),
      // a slice at a time, each kept as it's done, so however many rows
      // there are, a start (archive-worker.ts, init then initMore) always
      // gets on. `sliced`: the caller asks for each (openMore), one a call;
      // else all now.
      this.keptTextTable();
      this.rebuilding = want;
      if (!o.sliced) this.openMore(Infinity);
      return;
    }
    this.opened(want);
  }

  // The format a rebuild under way builds, until its old rows are carried
  // and gone and the index is open (openMore).
  private rebuilding?: string;

  /** Whether the index is open yet: false while a rebuild is still carrying its old rows (openMore). */
  get open(): boolean {
    return this.rebuilding === undefined;
  }

  /**
   * A rebuild's next slice, for about `maxMs`: true once the index is open
   * (its old rows' masked text kept, the old tables dropped, the new ones
   * made). Each slice is kept as it ends, so a start stopped in one loses
   * only it.
   */
  openMore(maxMs: number): boolean {
    const want = this.rebuilding;
    if (want === undefined) return true;
    // The old tables dropped in a call of their own (a few seconds a GB),
    // never after a slice of the carry in the same one.
    const carried = this.metaValue('carryAt') === 'done';
    if (!this.carryText(maxMs) || (!carried && maxMs !== Infinity)) return false;
    this.db.exec('DROP TABLE IF EXISTS docs_v; DROP TABLE IF EXISTS docs; DROP TABLE IF EXISTS texts; DROP TABLE IF EXISTS rows; DROP TABLE IF EXISTS threads;');
    // Dropping a contentless_unindexed FTS5 table leaves its docs_content
    // behind (SQLite 3.54), which then stops it being made again, and
    // defensive mode won't drop a shadow table: let it, for this.
    if (this.db.prepare("SELECT 1 AS x FROM sqlite_master WHERE name = 'docs_content'").get()) {
      const db = this.db as DatabaseSync & { enableDefensive?: (on: boolean) => void };
      db.enableDefensive?.(false);
      try {
        this.db.exec('DROP TABLE docs_content');
      } finally {
        db.enableDefensive?.(true);
      }
    }
    this.db.exec("DELETE FROM meta WHERE key = 'rows'");
    this.rebuilding = undefined;
    this.opened(want);
    return true;
  }

  private metaValue(key: string): string | undefined {
    return (this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value?: string } | undefined)?.value;
  }

  // The rest of opening, the index's tables there (built again or not).
  private opened(want: string): void {
    this.openedAt = this.now();
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS threads(n INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, seq INTEGER NOT NULL DEFAULT 0, offset INTEGER NOT NULL DEFAULT 0, cuts TEXT NOT NULL DEFAULT '', first_ts INTEGER, last_ts INTEGER, ino TEXT, mark TEXT, size INTEGER NOT NULL DEFAULT -1, mtime REAL NOT NULL DEFAULT -1)`,
    );
    // For the archive's upload (stage 2): added to an index built before
    // it, whose threads are then each read again once to fill them in.
    const cols = (this.db.prepare('PRAGMA table_info(threads)').all() as { name: string }[]).map((c) => c.name);
    if (!cols.includes('settled')) {
      this.db.exec('ALTER TABLE threads ADD COLUMN settled INTEGER NOT NULL DEFAULT -1; ALTER TABLE threads ADD COLUMN redo INTEGER; ALTER TABLE threads ADD COLUMN moved_in INTEGER NOT NULL DEFAULT -1; UPDATE threads SET size = -1;');
    }
    // How far the archive may have uploaded it (noteSent, chunk), and the
    // newest epoch of values (noteValues) every piece up to there has been
    // masked with as it went up or looked at for since (`cov`, scanStep).
    if (!cols.includes('sent')) this.db.exec('ALTER TABLE threads ADD COLUMN sent INTEGER NOT NULL DEFAULT -1');
    // `again`: read again from the start (its file rewritten), so what this
    // runner uploaded of it is redone: from its move-in note, never the other
    // runner's text before it (UploadState.again).
    if (!cols.includes('cov')) this.db.exec('ALTER TABLE threads ADD COLUMN cov INTEGER NOT NULL DEFAULT 0; ALTER TABLE threads ADD COLUMN again INTEGER NOT NULL DEFAULT 0');
    // `past`: the `sent` for which what Convex may hold past `settled` was
    // already set to be dropped (scanStep), so it's set once, not each look.
    if (!cols.includes('past')) this.db.exec('ALTER TABLE threads ADD COLUMN past INTEGER NOT NULL DEFAULT -1');
    this.keptTable();
    this.keptTextTable();
    this.carrying = this.anyKept();
    this.db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS docs USING fts5(body, ts UNINDEXED, kind UNINDEXED, tool UNINDEXED, content='', contentless_delete=1, contentless_unindexed=1, tokenize='unicode61')`);
    this.db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS docs_v USING fts5vocab(docs, 'row')`);
    // `vm`: the highest epoch of a known value the scrub masked in it as it
    // went in, 0 for none. NULL: indexed by stage 1, before this was kept
    // (scanStep says what that counts as).
    // `ze` (stage 3): the epoch of values (noteValues) the row's text is
    // known clean of, 0 for none known: given at insert (every value known
    // then, unless one is gone), and by a build that masked it and found
    // nothing (archive-build.ts), never above that build's own.
    this.db.exec('CREATE TABLE IF NOT EXISTS rows(id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, kind TEXT NOT NULL, tool TEXT, len INTEGER NOT NULL DEFAULT 0, z BLOB, vm INTEGER DEFAULT 0, ze INTEGER NOT NULL DEFAULT 0)');
    const rowCols = (this.db.prepare('PRAGMA table_info(rows)').all() as { name: string }[]).map((c) => c.name);
    if (!rowCols.includes('vm')) this.db.exec('ALTER TABLE rows ADD COLUMN vm INTEGER');
    // Added to an index from before stage 3: no row known clean, so the first build masks every one.
    if (!rowCols.includes('ze')) this.db.exec('ALTER TABLE rows ADD COLUMN ze INTEGER NOT NULL DEFAULT 0');
    // `frozen` (S1b): its text one a rebuild kept (keptTextTable), so the next one keeps it again.
    if (!rowCols.includes('frozen')) this.db.exec('ALTER TABLE rows ADD COLUMN frozen INTEGER NOT NULL DEFAULT 0');
    // `spans` (stage 3, S1): where in the row's text a value has ever been
    // masked since it went in, [start, end) pairs in the text's UTF-16
    // units (KnownValues.maskSpans), sorted and merged, NULL for none. The
    // text itself is kept as it went in (scrubbed), never rewritten. The rule:
    //
    //   Text is only ever shown, indexed or sent with every span it was
    //   ever masked at AND every place a value known now is in it, both
    //   found on the text as it went in (and its neighbours' as they went
    //   in). The spans only ever grow.
    //
    // Union over the same text is the same in any order and any number of
    // times, so any writer may add to it whenever it likes: chunk() (what
    // goes up), the look on a find (scanStep), and the pass for rows from
    // before this (spansStep). A value forgotten since stays masked in what
    // goes up again, in what's read here, and in a build; a value learned
    // later is still found, as the look and the masking read the text as it
    // went in, never as masked, so masking needn't compose (a later value
    // holding an earlier one is found whole). The FTS words of a row with
    // spans are its text with them applied. Only places are kept, never a
    // value: they say where one sat and how long it was, which the text
    // beside them says anyway. A row put in again (insert) starts with none.
    // Both columns at once, so "owes the pass" (`spn`) can't be left half made.
    const threadCols = (this.db.prepare('PRAGMA table_info(threads)').all() as { name: string }[]).map((c) => c.name);
    if (!rowCols.includes('spans') || !threadCols.includes('spn')) {
      this.db.exec('BEGIN');
      try {
        if (!rowCols.includes('spans')) this.db.exec('ALTER TABLE rows ADD COLUMN spans TEXT');
        // `spn` (S1): how far the thread's rows have had their spans kept,
        // as the `sent` they were kept for. It owes the pass while
        // `spn < max(sent, 0)`. -1 by default, so every thread already in
        // owes it, as does one a runner from before S1 puts in, and one
        // from before S1 raising `sent` (which keeps no spans as it sends)
        // makes it owe it again: a runner that doesn't know of it never has
        // to set it. This one puts its own in owing none (catchUp).
        if (!threadCols.includes('spn')) this.db.exec('ALTER TABLE threads ADD COLUMN spn INTEGER NOT NULL DEFAULT -1');
        this.db.exec('COMMIT');
      } catch (e) {
        if (this.db.isTransaction) this.db.exec('ROLLBACK');
        throw e;
      }
    }
    // A period's rows, by time (a build reads one period at a time). Made
    // once, the first time an index from before stage 3 opens.
    this.db.exec('CREATE INDEX IF NOT EXISTS rows_ts ON rows(ts)');
    // What Convex said it holds of each thread (its mark: how far, `high`,
    // `rev`, `holes`), by thread id, so it holds marks of threads not in
    // the index yet and outlives a thread read again under a new `n`.
    // Changed only by Convex's answers (confirm), every change touching
    // the periods it reaches.
    this.db.exec('CREATE TABLE IF NOT EXISTS confirmed(id TEXT PRIMARY KEY, through INTEGER NOT NULL, high INTEGER, rev INTEGER NOT NULL DEFAULT 0, holes TEXT)');
    // Each thread's number in Convex (archive:nums), which a segment keys it by.
    this.db.exec('CREATE TABLE IF NOT EXISTS nums(id TEXT PRIMARY KEY, num INTEGER NOT NULL)');
    // Dirt by UTC day (dirtDay; -1 for undated), with the `dseq` of the
    // day's last touch, never by period: a period's layout changes at each
    // midnight and month end (archive-periods.ts), so a period of plan(now)
    // is dirty when any of its days is (dirtyPeriods). Piece B clears a
    // period's days when it puts its segment, those not touched since the
    // build's snapshot (their `dseq`). (A3's first `periods` table, by
    // period, never left a dev build: dropped.)
    this.db.exec('DROP TABLE IF EXISTS periods');
    this.db.exec('CREATE TABLE IF NOT EXISTS dirt(day INTEGER PRIMARY KEY, dseq INTEGER NOT NULL)');
    // Two counters that only go up: a touch's (`dseq`) and a build's (`buildSeq`).
    this.db.exec("INSERT OR IGNORE INTO meta(key, value) VALUES('dseq', '0'); INSERT OR IGNORE INTO meta(key, value) VALUES('buildSeq', '0')");
    // `maybe`: the archive may still hold some of it (it was indexed, so may
    // have gone up): dropped from Convex once, then 0 (archive-upload.ts).
    this.db.exec('CREATE TABLE IF NOT EXISTS excluded(id TEXT PRIMARY KEY, maybe INTEGER NOT NULL DEFAULT 1)');
    if (!(this.db.prepare('PRAGMA table_info(excluded)').all() as { name: string }[]).some((c) => c.name === 'maybe')) this.db.exec('ALTER TABLE excluded ADD COLUMN maybe INTEGER NOT NULL DEFAULT 1');
    // The secret values the archive's upload has known, by keyed hash (never
    // the values), each with the epoch it was learned in (noteValues).
    this.db.exec('CREATE TABLE IF NOT EXISTS vals(h TEXT PRIMARY KEY, epoch INTEGER NOT NULL, present INTEGER NOT NULL)');
    // Threads Convex said it won't take (archive-upload.ts): the seq they
    // were at, how many times in a row, when, and until when (ms since 1970)
    // it isn't asked again (sooner once the thread has moved on since);
    // `fordrop`: it was a drop of its text Convex refused.
    this.db.exec('CREATE TABLE IF NOT EXISTS refusals(id TEXT PRIMARY KEY, seq INTEGER NOT NULL, tries INTEGER NOT NULL, at INTEGER NOT NULL, until INTEGER NOT NULL, fordrop INTEGER NOT NULL DEFAULT 0)');
    if (!(this.db.prepare('PRAGMA table_info(refusals)').all() as { name: string }[]).some((c) => c.name === 'fordrop')) this.db.exec('ALTER TABLE refusals ADD COLUMN fordrop INTEGER NOT NULL DEFAULT 0');
    this.db.exec("INSERT OR IGNORE INTO meta(key, value) VALUES('gen', '0')");
    this.db.exec(`INSERT OR IGNORE INTO meta(key, value) VALUES('salt', '${crypto.randomBytes(32).toString('hex')}')`);
    this.db.exec("DELETE FROM meta WHERE key = 'scanned'");
    // The next thread's number: never one used before (SQLite's own would
    // reuse the highest after it's dropped), from past any there now.
    this.db.exec("INSERT OR IGNORE INTO meta(key, value) VALUES('nextn', '1')");
    this.db.exec("UPDATE meta SET value = CAST(max(CAST(value AS INTEGER), coalesce((SELECT max(n) FROM threads), 0) + 1) AS TEXT) WHERE key = 'nextn'");
    // A thread moved here: the other runner may have uploaded all of it
    // before its note, which this runner's values must be looked for in.
    if (!cols.includes('cov')) this.db.exec('UPDATE threads SET sent = moved_in - 1 WHERE moved_in > 0 AND sent < moved_in - 1');
    this.loadValues();
    this.write("INSERT OR IGNORE INTO meta(key, value) VALUES('rows', '0')");
    // Built (or as built as it was): its format, and no rebuild under way, together.
    this.db.exec('BEGIN');
    try {
      this.write("INSERT OR REPLACE INTO meta(key, value) VALUES('format', ?)", want);
      this.db.exec("DELETE FROM meta WHERE key IN ('rebuild', 'carryAt')");
      this.db.exec('COMMIT');
    } catch (e) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw e;
    }
    this.stopwatch();
  }

  // A search's deadline, inside SQLite: every matching row passes through
  // tb_live() before it's scored or sorted, and once it's late none do, so
  // a word in a million events stops there with what it had.
  private stopwatch(): void {
    this.db.function('tb_live', { deterministic: false, varargs: false }, () => {
      if (this.late) return 0;
      if (Date.now() <= this.deadline) return 1;
      this.late = true;
      return 0;
    });
  }

  // The lowest seq a catch-up changed after it was in (UploadState.redo).
  private redoFrom = Infinity;
  // Rows in the index, kept as they change (for what share a word is in).
  private counted = 0;
  private count(n: number): void {
    this.counted += n;
  }
  private saveCount(): void {
    if (this.counted) this.write("UPDATE meta SET value = CAST(value AS INTEGER) + ? WHERE key = 'rows'", this.counted);
    this.counted = 0;
  }

  // A new thread row's number, never one used before (ScanCursor).
  private nextN(): number {
    const n = Number((this.read("SELECT value FROM meta WHERE key = 'nextn'").get() as { value: string }).value);
    if (n > MAX_N) throw new Error('the thread index has run out of thread numbers: it is built again at the next start');
    this.write("UPDATE meta SET value = ? WHERE key = 'nextn'", String(n + 1));
    return n;
  }

  // What the archive's upload knew of a thread not in the index (now): from
  // before the index was built again, or a mark for one not read yet.
  private keptTable(): void {
    const cols = (this.db.prepare('PRAGMA table_info(kept)').all() as { name: string }[]).map((c) => c.name);
    if (cols.length && !cols.includes('cov')) this.db.exec('DROP TABLE kept');
    this.db.exec('CREATE TABLE IF NOT EXISTS kept(id TEXT PRIMARY KEY, redo INTEGER, again INTEGER NOT NULL DEFAULT 0, sent INTEGER NOT NULL DEFAULT -1, cov INTEGER NOT NULL DEFAULT 0)');
  }

  /**
   * What a rebuild keeps of every event anything was masked in (S1b), so a
   * value masked and forgotten since doesn't come back raw when its thread
   * is read again: each of its pieces as it was shown (`text`, deflated:
   * its spans and the values known as it's carried masked, with its
   * neighbours' text either side, so nothing raw is kept), by thread id,
   * seq and piece, with how many pieces the event had, its kind, tool and
   * time, its `vm` (carryText), whether it's a note of ours, and whether
   * its text wouldn't inflate (`bad`). As the event is read again, its text
   * is these pieces, never the file's (put): scrubbed again with the
   * values and rules of then, which can only mask more. So it never shows
   * more than it did, wherever a blob is cut now and whatever the rules.
   * `kept_file`: what said each thread's file was the one read (how far,
   * its mark), for each thread with text kept, until the last of it goes;
   * every read while it's there, a file that isn't it takes nothing kept
   * (catchUp). Taken as each event goes in, and gone with whatever takes
   * the event away first: a cut, a rewind, a drop, an exclude, a thread
   * read again (`again`), its read ending with it unused, its thread not
   * this runner's at the first list after the open.
   */
  private keptTextTable(): void {
    this.db.exec('CREATE TABLE IF NOT EXISTS kept_text(id TEXT NOT NULL, seq INTEGER NOT NULL, piece INTEGER NOT NULL, count INTEGER NOT NULL, kind TEXT NOT NULL, tool TEXT, ts INTEGER NOT NULL, vm INTEGER, note INTEGER NOT NULL DEFAULT 0, bad INTEGER NOT NULL DEFAULT 0, text BLOB, PRIMARY KEY(id, seq, piece))');
    this.db.exec('CREATE TABLE IF NOT EXISTS kept_file(id TEXT PRIMARY KEY, off INTEGER NOT NULL, mark TEXT NOT NULL)');
  }

  // Whether any are kept, text or a file's mark (they're only made at an
  // open): none, no event or new thread looks.
  private carrying = false;
  private anyKept(): boolean {
    return Boolean(this.db.prepare('SELECT 1 AS x FROM kept_text UNION ALL SELECT 1 FROM kept_file LIMIT 1').get());
  }

  /**
   * A rebuild's old rows, carried (keptTextTable) before they go: every
   * event a piece of which has spans, a known value masked as it went in
   * (`vm` above 0, or not known, a stage 1 piece, with a mask in its text),
   * or was carried by a rebuild before (`frozen`), all its pieces. A piece
   * masked by the shape rules alone isn't carried: it's made again under
   * the rules of then. In rows' order, a batch of whole events and how far
   * it got (`carryAt`) kept together, for about `maxMs` (looked at after
   * every event and every few rows, so a batch never runs on past it,
   * however few rows are carried). True once all are ('done'). Values not
   * known yet (none sent to the worker) fail it: it's tried again at the
   * next start.
   *
   * `vm`: the look reads a piece as it goes in for values newer than its
   * thread's `cov`, and counts one masked as it went in (`vm` above `cov`)
   * as found; a carried piece goes in with them masked already. So -1 (the
   * newest epoch as it goes in, put) if masking it with the values known
   * now masked anything its spans didn't; else, with spans, at least the
   * epoch of the old index's values (they may be values it hadn't sent
   * masked); else its own.
   */
  private carryText(maxMs: number): boolean {
    const at = this.metaValue('carryAt');
    if (at === 'done') return true;
    const cols = (table: string) => (this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
    const rowCols = cols('rows');
    const threadCols = cols('threads');
    const done = () => this.write("INSERT OR REPLACE INTO meta(key, value) VALUES('carryAt', 'done')");
    if (!rowCols.includes('z') || !threadCols.includes('n')) {
      done();
      return true;
    }
    const has = (name: string) => rowCols.includes(name);
    const col = (name: string) => (has(name) ? name : 'NULL');
    const pick = `id, z, ${col('len')} AS len, ${col('spans')} AS spans, ${col('vm')} AS vm`;
    const which = [has('frozen') ? 'frozen = 1' : '', has('spans') ? "(spans IS NOT NULL AND spans != '[]')" : '', has('vm') ? '(vm IS NULL OR vm > 0)' : '1'].filter(Boolean).join(' OR ');
    const scan = this.db.prepare(`SELECT ${pick}, ${has('frozen') ? 'frozen' : '0'} AS frozen FROM rows WHERE id > ? AND (${which}) ORDER BY id`);
    const event = this.db.prepare(`SELECT ${pick}, kind, tool, ts FROM rows WHERE id BETWEEN ? AND ? ORDER BY id`);
    const pieces = this.db.prepare('SELECT count(*) AS c FROM rows WHERE id BETWEEN ? AND ?');
    const thread = this.db.prepare('SELECT id FROM threads WHERE n = ?');
    const unkeep = this.db.prepare('DELETE FROM kept_text WHERE id = ? AND seq = ?');
    const put = this.db.prepare('INSERT OR REPLACE INTO kept_text(id, seq, piece, count, kind, tool, ts, vm, note, bad, text) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    const oldGen = Number(this.metaValue('gen') ?? 0);
    type Row = { id: number; z: Uint8Array | null; len: number | null; spans: string | null; vm: number | null };
    type EventRow = Row & { kind: string; tool: string | null; ts: number };
    // Its text, '' for none, undefined for one that won't inflate.
    const textOf = (r: Row) => {
      if (!r.z) return '';
      try {
        return r.len === null ? zlib.inflateRawSync(r.z).toString('utf8') : inflateText(r.z, r.len);
      } catch {
        return undefined;
      }
    };
    // Spans kept, the whole piece for ones that can't be read.
    const spansOf = (r: Row, text: string): Span[] => (r.spans === null ? [] : (readSpans(r.spans) ?? (text ? [[0, text.length]] : [])));
    // A stage 1 piece is carried only with a mask in it (or one that won't inflate, or spans).
    const masked = (r: Row & { frozen: number }) => {
      if (r.frozen || (r.vm !== null && r.vm > 0)) return true;
      const text = textOf(r);
      return text === undefined || spansOf(r, text).length > 0 || text.includes(MASK_START);
    };
    // Event `lo`'s pieces from `start` on: the id of the last one carried
    // if it stopped for the time between two, else undefined (all done).
    const carry = (lo: number, start: number): number | undefined => {
      const t = thread.get(Math.floor(lo / THREAD)) as { id: string } | undefined;
      if (!t) return undefined;
      const count = (pieces.get(lo, lo + PIECES - 1) as { c: number }).c;
      const seq = seqOf(lo);
      // From its first piece, nothing of a carry before (one begun again
      // over an older runner's index) left: its pieces are these alone.
      if (start === lo) unkeep.run(t.id, seq);
      // Three pieces at a time: each with its neighbours, as spansNow reads
      // them (not a note of ours, nor one that won't inflate).
      type Got = { r: EventRow; text: string | undefined; note: boolean };
      const edge = (g: Got | undefined, r: EventRow) => (g && Math.abs(g.r.id - r.id) === 1 && !g.note ? (g.text ?? '') : '');
      const one = (prev: Got | undefined, cur: Got, next: Got | undefined) => {
        const r = cur.r;
        let text = cur.text;
        let vm = r.vm;
        if (text !== undefined && !cur.note) {
          const kept = spansOf(r, text);
          const now = this.maskSpans(text, edge(prev, r).slice(-AROUND), edge(next, r).slice(0, AROUND));
          const all = unionSpans(kept, now);
          vm = !sameSpans(all, kept) ? -1 : kept.length ? Math.max(vm ?? 0, oldGen) : vm;
          text = applySpans(text, all);
        }
        put.run(t.id, seq, r.id - lo, count, r.kind, r.tool, r.ts, vm, cur.note ? 1 : 0, text === undefined ? 1 : 0, text ? zlib.deflateRawSync(text, { level: 6 }) : null);
      };
      let prev: Got | undefined;
      let cur: Got | undefined;
      for (const r of event.iterate(lo, lo + PIECES - 1) as Iterable<EventRow>) {
        // Read again from the one before where it goes on, its neighbour.
        if (r.id < start - 1) continue;
        const text = textOf(r);
        const got = { r, text, note: text !== undefined && isLeftOutNote(text) };
        if (cur && cur.r.id >= start) {
          one(prev, cur, got);
          if (over()) return cur.r.id;
        }
        prev = cur;
        cur = got;
      }
      if (cur && cur.r.id >= start) one(prev, cur, undefined);
      return undefined;
    };
    const started = Date.now();
    const over = () => maxMs !== Infinity && Date.now() - started >= maxMs;
    // How far the scan got, and the next piece of an event part carried.
    const [scanned, partAt] = (at ?? '-1').split(':');
    let from = Number(scanned);
    let part = partAt === undefined ? undefined : Number(partAt);
    for (;;) {
      this.db.exec('BEGIN');
      try {
        let ended = true;
        let seen = 0;
        if (part !== undefined) {
          const stopped = carry(part - (part % PIECES), part);
          part = stopped === undefined ? undefined : stopped + 1;
          // Its time looked at again before the scan goes on.
          ended = part === undefined && !over();
        }
        if (ended) for (const r of scan.iterate(from) as Iterable<Row & { frozen: number }>) {
          if (r.id <= from) continue;
          from = r.id;
          let checked = ++seen % CARRY_ROWS === 0;
          if (masked(r)) {
            // The whole event, a piece at a time: one that runs over its
            // time goes on from where it got at the next batch, before the
            // scan does.
            const lo = r.id - (r.id % PIECES);
            const stopped = carry(lo, lo);
            from = lo + PIECES - 1;
            if (stopped !== undefined) {
              part = stopped + 1;
              ended = false;
              break;
            }
            checked = true;
          }
          if (checked && (seen >= CARRY_BATCH || over())) {
            ended = false;
            break;
          }
        }
        if (ended) {
          // Each file as read, for the threads with text kept (the old
          // threads table is there until the carry's done); none for any other.
          // One there already (a rebuild before, the thread part read since)
          // stays if it was read further: its text kept past here is checked too.
          if (threadCols.includes('mark')) this.db.exec('INSERT INTO kept_file(id, off, mark) SELECT id, offset, mark FROM threads WHERE offset > 0 AND mark IS NOT NULL AND id IN (SELECT id FROM kept_text) ON CONFLICT(id) DO UPDATE SET off = excluded.off, mark = excluded.mark WHERE excluded.off >= kept_file.off');
          this.db.exec('DELETE FROM kept_file WHERE id NOT IN (SELECT id FROM kept_text)');
          done();
        } else this.write("INSERT OR REPLACE INTO meta(key, value) VALUES('carryAt', ?)", part === undefined ? String(from) : `${from}:${part}`);
        this.db.exec('COMMIT');
        if (ended) return true;
      } catch (e) {
        if (this.db.isTransaction) this.db.exec('ROLLBACK');
        throw e;
      }
      if (over()) return false;
    }
  }

  // An event about to go in again (put): what a rebuild kept of it, its
  // pieces in order, taken; undefined for none.
  private takeKept(id: string, seq: number): KeptPiece[] | undefined {
    if (!this.carrying) return undefined;
    const rows = this.read('SELECT piece, count, kind, tool, ts, vm, note, bad, text FROM kept_text WHERE id = ? AND seq = ? ORDER BY piece').all(id, seq) as KeptPiece[];
    if (!rows.length) return undefined;
    this.write('DELETE FROM kept_text WHERE id = ? AND seq = ?', id, seq);
    return rows;
  }

  // All a rebuild kept of a thread, gone.
  private dropKept(id: string): void {
    if (!this.carrying) return;
    this.write('DELETE FROM kept_text WHERE id = ?', id);
    this.write('DELETE FROM kept_file WHERE id = ?', id);
  }

  /**
   * What a rebuild kept of threads that aren't this runner's now (`keep`:
   * every thread it has, as the first list after an open says): theirs go,
   * as nothing of theirs will come back to take it.
   */
  keepTextOf(keep: ReadonlySet<string>): void {
    if (!this.carrying) return;
    for (const { id } of this.read('SELECT id FROM kept_text UNION SELECT id FROM kept_file').all() as { id: string }[]) if (!keep.has(id)) this.dropKept(id);
    this.carrying = this.anyKept();
  }

  close(): void {
    this.db.close();
  }

  // ---- the secret values the archive's upload masks with (noteValues)

  private clock: () => number;
  // The days touched in the transaction under way (dirtDay), marked dirty at its end.
  private touched = new Set<number>();
  // Raised by everything that takes text away from what a build may hold:
  // a row deleted (dropRows: a withhold, a rewind, a cut, a file read
  // again, a thread dropped or made private), a row put again (insert), a
  // newer move-in note (catchUp), and Convex holding less
  // (confirm: a mark lowered, its holes changed, a thread gone). A build
  // run across one is thrown away (buildMark). In memory only: a build
  // never outlives the worker it runs in.
  private removals = 0;
  // The thread being caught up's confirmed mark, for its inserts (catchUp).
  private through = -1;

  // The epoch the newest values were learned in, and the newest of those known now.
  private gen = 0;
  private newestKnown = 0;
  private salt = '';
  private holdMs: number;
  private now: () => number;
  private openedAt: number;
  // Values gone (present 0), by keyed hash, with their epochs.
  private gone = new Map<string, number>();

  private loadValues(): void {
    this.gen = Number((this.db.prepare("SELECT value FROM meta WHERE key = 'gen'").get() as { value: string }).value);
    this.salt = (this.db.prepare("SELECT value FROM meta WHERE key = 'salt'").get() as { value: string }).value;
    this.newestKnown = (this.db.prepare('SELECT max(epoch) AS newest FROM vals WHERE present = 1').get() as { newest: number | null }).newest ?? 0;
    this.gone = new Map((this.db.prepare('SELECT h, epoch FROM vals WHERE present = 0').all() as { h: string; epoch: number }[]).map((r) => [r.h, r.epoch]));
  }

  /**
   * How long building still waits for values gone (HOLD_MS after the index
   * opened, while any value known before is missing), in ms, or undefined.
   */
  holdLeft(): number | undefined {
    const left = this.openedAt + this.holdMs - this.now();
    return this.gone.size && left > 0 ? left : undefined;
  }

  // Values gone are forgotten, once the hold is over (holdLeft): back
  // again, they're new, past every `cov`.
  private forgetGone(): void {
    if (!this.gone.size || this.holdLeft() !== undefined) return;
    this.write('DELETE FROM vals WHERE present = 0');
    this.gone.clear();
  }

  private hashOf(value: string): string {
    return crypto.createHmac('sha256', this.salt).update(value).digest('hex');
  }

  /**
   * The values the scrub and the upload's masking know now (archive-worker.ts
   * gives every change). One not known before is given a new epoch, newer
   * than any thread's `cov`; one gone and back before it was forgotten
   * (forgetGone, after the hold at a start) keeps its own.
   */
  noteValues(values: string[]): void {
    const now = new Map(values.map((v) => [this.hashOf(v), v]));
    const had = new Map((this.read('SELECT h, present FROM vals').all() as { h: string; present: number }[]).map((r) => [r.h, r.present]));
    this.db.exec('BEGIN');
    try {
      let fresh = false;
      for (const h of now.keys()) {
        const was = had.get(h);
        if (was === undefined) {
          if (!fresh) this.gen++;
          fresh = true;
          this.write('INSERT INTO vals(h, epoch, present) VALUES (?, ?, 1)', h, this.gen);
        } else if (!was) this.write('UPDATE vals SET present = 1 WHERE h = ?', h);
      }
      for (const [h, present] of had) if (present && !now.has(h)) this.write('UPDATE vals SET present = 0 WHERE h = ?', h);
      if (fresh) this.write("UPDATE meta SET value = ? WHERE key = 'gen'", String(this.gen));
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      this.loadValues();
      throw e;
    }
    this.loadValues();
  }

  /** A value's epoch, if it's one noteValues has had. */
  epochOf(value: string): number | undefined {
    return (this.read('SELECT epoch FROM vals WHERE h = ?').get(this.hashOf(value)) as { epoch: number } | undefined)?.epoch;
  }

  /** The newest epoch: every value known now was learned in it or before. */
  valuesEpoch(): number {
    return this.gen;
  }

  setScrub(scrub: (text: string) => string): void {
    this.scrub = scrub;
  }

  private read(sql: string): StatementSync {
    let st = this.reads.get(sql);
    if (!st) {
      st = this.db.prepare(sql);
      this.reads.set(sql, st);
    }
    return st;
  }

  // A change. FTS5's own rows can have ids past 2^53, and a statement's
  // last insert id would be read as a number, which throws.
  private write(sql: string, ...params: (string | number | null | Uint8Array)[]): { changes: number | bigint } {
    let st = this.writes.get(sql);
    if (!st) {
      st = this.db.prepare(sql);
      st.setReadBigInts(true);
      this.writes.set(sql, st);
    }
    return st.run(...params);
  }

  private row(id: string): ThreadRow | undefined {
    return this.read('SELECT n, id, seq, offset, cuts, ino, mark, size, mtime, moved_in FROM threads WHERE id = ?').get(id) as ThreadRow | undefined;
  }

  private file(id: string): string {
    return path.join(this.threadsDir, id, 'events.ndjson');
  }

  /** Every thread with anything indexed. */
  ids(): string[] {
    return (this.read('SELECT id FROM threads').all() as { id: string }[]).map((r) => r.id);
  }

  /**
   * Takes a thread out for good: it was in a private folder. One
   * transaction, so whether it may be in Convex (`maybe`), its rows going
   * and its place in `excluded` happen together or not at all: a worker
   * ended half way never leaves it dropped but not recorded, which a retry
   * would record with `maybe` 0, leaving its text in Convex. One recorded
   * already with nothing of it left writes nothing.
   */
  exclude(id: string): void {
    this.states.delete(id);
    const r = this.row(id);
    const kept = this.read('SELECT 1 AS x FROM kept WHERE id = ?').get(id);
    if (!r && !kept && this.isExcluded(id)) return;
    this.db.exec('BEGIN');
    try {
      // In the index (or known to the upload), so maybe uploaded: made sure gone from Convex once.
      const maybe = r || kept ? 1 : 0;
      if (r) this.dropThread(r);
      this.write('DELETE FROM kept WHERE id = ?', id);
      this.dropKept(id);
      this.write('DELETE FROM refusals WHERE id = ?', id);
      this.write('INSERT OR IGNORE INTO excluded(id, maybe) VALUES (?, ?)', id, maybe);
      if (maybe) this.write('UPDATE excluded SET maybe = 1 WHERE id = ?', id);
      this.flushTouch();
      this.db.exec('COMMIT');
    } catch (e) {
      this.counted = 0;
      this.touched.clear();
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  excludedIds(): string[] {
    return (this.read('SELECT id FROM excluded').all() as { id: string }[]).map((r) => r.id);
  }

  /** Private threads whose text the archive may still hold in Convex (exclude). */
  unclearedIds(): string[] {
    return (this.read('SELECT id FROM excluded WHERE maybe != 0').all() as { id: string }[]).map((r) => r.id);
  }

  /** A private thread made sure gone from Convex: not asked about again. */
  noteCleared(id: string): void {
    this.write('UPDATE excluded SET maybe = 0 WHERE id = ?', id);
  }

  private isExcluded(id: string): boolean {
    return Boolean(this.read('SELECT 1 AS x FROM excluded WHERE id = ?').get(id));
  }

  /** Whether catchUp has anything to do for it: new events, other cuts, or a file that changed. */
  needs(id: string, cuts: Cut[] = []): boolean {
    let st: fs.Stats;
    try {
      st = fs.statSync(this.file(id));
    } catch {
      return false;
    }
    if (this.isExcluded(id)) return false;
    const r = this.row(id);
    if (!r) return st.size > 0;
    return st.size !== r.size || String(st.ino) !== r.ino || st.mtimeMs !== r.mtime || r.cuts !== JSON.stringify(cuts);
  }

  /**
   * Whether a build's end may take a thread's rows as they are
   * (archive-worker.ts buildEnd): read whole, its file as it was read
   * (its size, inode and mtime as needs() compares them: a last line half
   * written, read past as far as it can be, is as read), with `cuts` (the
   * runner's now, as it keys them: JSON of cutsOf), and owing Convex
   * nothing (no `redo` or `again`, as buildSnapshot asks: a look can set a
   * redo mid-build). Reads no file but its stat, and writes nothing.
   */
  cleanForEnd(id: string, cuts: string): boolean {
    const r = this.read('SELECT cuts, ino, size, mtime, redo, again FROM threads WHERE id = ?').get(id) as { cuts: string; ino: string | null; size: number; mtime: number; redo: number | null; again: number } | undefined;
    if (!r || !wholeFile(r.size) || r.redo !== null || r.again || (r.cuts || '[]') !== cuts) return false;
    return this.asRead(id, r);
  }

  // Its file as it was read: there, and the size, inode and mtime recorded.
  private asRead(id: string, r: { ino: string | null; size: number; mtime: number }): boolean {
    let st: fs.Stats;
    try {
      st = fs.statSync(this.file(id));
    } catch {
      return false;
    }
    return st.size === r.size && String(st.ino) === r.ino && st.mtimeMs === r.mtime;
  }

  /** Takes a thread out: deleted, moved away or no longer this runner's. */
  drop(id: string): void {
    const r = this.row(id);
    this.states.delete(id);
    if (!r) {
      this.dropKept(id);
      return;
    }
    this.db.exec('BEGIN');
    try {
      this.dropKept(id);
      this.dropThread(r);
      this.flushTouch();
      this.db.exec('COMMIT');
    } catch (e) {
      this.counted = 0;
      this.touched.clear();
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  // Inside the caller's transaction: its rows, its row in threads, the count.
  private dropThread(r: ThreadRow): void {
    this.dropRows(r.n * THREAD, r.n * THREAD + THREAD - 1);
    this.write('DELETE FROM threads WHERE n = ?', r.n);
    this.saveCount();
  }

  private dropSeqs(base: number, from: number, to: number): void {
    const lo = base + Math.max(0, from) * PIECES;
    const hi = base + Math.min(MAX_SEQ, to) * PIECES + PIECES - 1;
    if (hi >= lo) this.dropRows(lo, hi);
  }

  // Each row's own delete: FTS5 would read the whole table for a range.
  // One at or below what Convex holds of its thread touches its period
  // first: a segment may have it (inv 3).
  private dropRows(lo: number, hi: number): void {
    // What a rebuild kept of these events goes too (S1b).
    if (this.carrying) {
      const n = Math.floor(lo / THREAD);
      const t = this.read('SELECT id FROM threads WHERE n = ?').get(n) as { id: string } | undefined;
      if (t) this.write('DELETE FROM kept_text WHERE id = ? AND seq BETWEEN ? AND ?', t.id, seqOf(lo), seqOf(hi));
    }
    const ids = this.read('SELECT id, ts FROM rows WHERE id BETWEEN ? AND ?').all(lo, hi) as { id: number; ts: number }[];
    const through = ids.length ? this.throughOf(Math.floor(lo / THREAD)) : -1;
    for (const r of ids) if (seqOf(r.id) <= through) this.touchTs(r.ts);
    for (const r of ids) this.write('DELETE FROM docs WHERE rowid = ?', r.id);
    this.write('DELETE FROM rows WHERE id BETWEEN ? AND ?', lo, hi);
    if (ids.length) this.removals++;
    this.count(-ids.length);
  }

  /**
   * Indexes what's new in the thread, for at most `maxMs` (then it says it isn't done).
   * `cuts`: the seq ranges an edit took out and messages held back (thread.json's
   * `rewinds` and `withheldSeqs`), taken out of the index too.
   */
  catchUp(id: string, cuts: Cut[] = [], maxMs = 100): CatchUp {
    const started = Date.now();
    const over = () => Date.now() - started >= maxMs;
    if (this.isExcluded(id)) return { done: true, events: 0 };
    let fd: number;
    try {
      fd = fs.openSync(this.file(id), 'r');
    } catch (e) {
      // Part read (its rows not all in, so not looked at or sent): it must
      // be read to the end, so the failure is said and it's tried again.
      // So must one with a cut taken back since it was read: done would
      // leave its rows out, as if it still held.
      const r = this.row(id);
      const was = r?.cuts ? (JSON.parse(r.cuts) as Cut[]) : [];
      const added = cuts.filter((c) => !was.some((w) => w.from === c.from && w.to === c.to));
      // Read whole, and cuts only added since: they're taken out of the rows
      // it has, as they would be with the file there.
      if (r && r.size >= 0 && added.length && was.every((w) => cuts.some((c) => w.from === c.from && w.to === c.to))) {
        const from = Math.min(...added.map((c) => seqFrom(c.from)));
        this.db.exec('BEGIN');
        try {
          for (const c of added) this.dropSeqs(r.n * THREAD, c.from, c.to);
          this.write('UPDATE threads SET cuts = ?, redo = min(coalesce(redo, ?), ?) WHERE n = ?', JSON.stringify(cuts), from, from, r.n);
          this.saveCount();
          this.flushTouch();
          this.db.exec('COMMIT');
        } catch (e2) {
          this.counted = 0;
          this.touched.clear();
          this.db.exec('ROLLBACK');
          throw e2;
        }
      } else if (r && (r.size < 0 || (r.cuts || '[]') !== JSON.stringify(cuts))) throw e;
      // Only a file that's gone is done with (stat fails too, so needs() is
      // false). One there but unreadable (EACCES, EPERM) or a passing EMFILE
      // throws, its added cuts applied first: tried again after a wait.
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      return { done: true, events: 0 };
    }
    let events = 0;
    try {
      const st = fs.fstatSync(fd);
      const size = st.size;
      let r = this.row(id);
      // Not the file it read (rewritten, cut short, replaced, or a thread
      // that moved away and came back): again from the start.
      let had: Upload | undefined;
      if (r && r.offset > 0 && (size < r.offset || String(st.ino) !== r.ino || markOf(fd, r.offset) !== r.mark)) {
        // Read again from the start: what this runner uploaded of it is
        // redone (`again`), and what the upload knew of it stays.
        // Its rows are made again from a file that changed under them: what
        // was looked at in the old ones says nothing of the new (`cov` 0).
        const u = this.upload(r.n);
        if (u) had = { ...u, again: u.again + 1, cov: 0 };
        this.drop(id);
        r = undefined;
      }
      if (!r) {
        // Or what it knew before the index was built again, or of a mark read before it was in (`kept`).
        const kept = this.read('SELECT redo, again, sent, cov FROM kept WHERE id = ?').get(id) as Upload | undefined;
        const u = had ?? kept;
        // Owing no pass (`spn`): every row of it goes in from now, scrubbed
        // with the values known as it does, and spans are kept from there.
        const sent = u?.sent ?? -1;
        this.write('INSERT INTO threads(n, id, redo, again, sent, cov, spn) VALUES (?, ?, ?, ?, ?, ?, ?)', this.nextN(), id, u?.redo ?? null, u?.again ?? 0, sent, u?.cov ?? 0, Math.max(sent, 0));
        if (kept) this.write('DELETE FROM kept WHERE id = ?', id);
        r = this.row(id)!;
      }
      // What a rebuild kept of it is used only while its file is still the
      // one that was read then (as a read goes on from where it was), asked
      // at every read while any is kept (kept_file goes with the last of
      // it, dropKept), so a read that fails or stops is asked again. Its
      // inode isn't asked: a disk copied keeps it. One that isn't is a file
      // rewritten, as a read going on finds one (`again`).
      const f = this.carrying ? (this.read('SELECT off, mark FROM kept_file WHERE id = ?').get(id) as { off: number; mark: string } | undefined) : undefined;
      if (f && (size < f.off || markOf(fd, f.off) !== f.mark)) {
        this.db.exec('BEGIN');
        try {
          this.dropKept(id);
          this.write('UPDATE threads SET again = again + 1, cov = 0 WHERE id = ?', id);
          this.db.exec('COMMIT');
        } catch (e) {
          if (this.db.isTransaction) this.db.exec('ROLLBACK');
          throw e;
        }
        r = this.row(id)!;
      }
      let s = this.states.get(id);
      if (!s || s.n !== r.n || s.pos > r.offset) s = { n: r.n, builder: new DocBuilder(), pos: 0, rewound: [], movedIn: -1 };
      this.states.delete(id);
      this.states.set(id, s);
      if (this.states.size > STATES) this.states.delete(this.states.keys().next().value!);
      const state = s;
      // What's already in decides what follows (a tool still open, a
      // background job's output): its state is read again from the
      // thread's start, nothing indexed, a slice at a time like the rest.
      if (state.pos < r.offset) {
        const got = readLines(fd, state.pos, r.offset, (e) => {
          if (e.type === 'thread.rewound') {
            if (isNum(e.fromSeq)) state.rewound.push({ from: seqFrom(e.fromSeq), to: e.toSeq });
          } else {
            // As the main loop below has it: a seq of its own, and never lower.
            if (movedInNote(e) && typeof e.seq === 'number' && e.seq >= 0) state.movedIn = Math.max(state.movedIn, e.seq);
            state.builder.see(e);
          }
        }, over);
        state.pos = got.stopped ? got.at : r.offset;
        state.builder.retract.length = 0;
        if (state.pos < r.offset) return { done: false, events: 0 };
      }

      const base = r.n * THREAD;
      // Its rows going in at or below what Convex holds of it touch their periods (insert).
      this.through = this.throughOf(r.n);
      const cutKey = JSON.stringify(cuts);
      const cutOut = (seq: number) => seq > MAX_SEQ || cuts.some((c) => seq >= c.from && seq <= c.to) || state.rewound.some((c) => seq >= c.from && seq <= c.to);
      let seq = r.seq;
      let first: number | undefined;
      let last: number | undefined;
      let done = false;
      this.redoFrom = Infinity;
      this.db.exec('BEGIN');
      try {
        if (cutKey !== r.cuts) {
          // Other cuts than it had: whatever they reach is redone.
          const was = r.cuts ? (JSON.parse(r.cuts) as Cut[]) : [];
          const changed = [...cuts.filter((c) => !was.some((w) => w.from === c.from && w.to === c.to)), ...was.filter((w) => !cuts.some((c) => w.from === c.from && w.to === c.to))];
          // From 0 at the least: a seq below it is nothing Convex holds, and dropText refuses one.
          for (const c of changed) this.redoFrom = Math.min(this.redoFrom, seqFrom(c.from));
          for (const c of cuts) this.dropSeqs(base, c.from, c.to);
        }
        const got = readLines(fd, r.offset, size, (e) => {
          if (typeof e.seq !== 'number' || e.seq < 0) return;
          seq = Math.max(seq, e.seq);
          events++;
          if (e.type === 'thread.rewound') {
            if (!isNum(e.fromSeq)) return;
            const from = seqFrom(e.fromSeq);
            state.rewound.push({ from, to: e.toSeq });
            this.dropSeqs(base, from, e.toSeq);
            this.redoFrom = Math.min(this.redoFrom, from);
            return;
          }
          if (movedInNote(e)) state.movedIn = Math.max(state.movedIn, e.seq);
          for (const doc of state.builder.see(e)) {
            if (cutOut(doc.seq)) continue;
            this.put(id, base, doc);
            if (doc.ts) {
              first ??= doc.ts;
              last = doc.ts;
            }
          }
          for (const x of state.builder.retract.splice(0)) {
            if (!cutOut(x.seq)) this.put(id, base, { seq: x.seq, ts: x.ts, kind: 'withheld', tool: x.tool, text: '', reason: x.reason });
          }
        }, over);
        state.pos = got.at;
        done = !got.stopped;
        // Read to its end: what a rebuild kept of an event that didn't come
        // back (withheld now, cut) goes, so it doesn't stay for good.
        if (done) this.dropKept(id);
        // As far as nothing can change any more: up to the oldest tool still open.
        const settled = Math.min(seq, state.builder.oldestOpen() - 1);
        // Moved here: the other runner may have uploaded everything before
        // its note, which is looked at for this runner's values (`cov` 0).
        const theirs = state.movedIn - 1;
        // A newer move-in note (moved away and back): less of it is this
        // runner's own, so a build under way may hold what it no longer may,
        // and a period built before holds it too: the days of what Convex
        // holds that's now before the note are touched, to be built again.
        if (state.movedIn > r.moved_in) {
          this.removals++;
          this.touchSeqs(r.n, firstOwnSeq(r.moved_in), Math.min(this.through, state.movedIn - 1));
        }
        this.write(
          'UPDATE threads SET cov = CASE WHEN ? > sent THEN 0 ELSE cov END, sent = max(sent, ?), settled = ?, moved_in = max(moved_in, ?), redo = CASE WHEN ? IS NULL THEN redo ELSE min(coalesce(redo, ?), ?) END, seq = ?, offset = ?, cuts = ?, first_ts = coalesce(first_ts, ?), last_ts = coalesce(?, last_ts), ino = ?, mark = ?, size = ?, mtime = ? WHERE n = ?',
          theirs,
          theirs,
          settled,
          state.movedIn,
          Number.isFinite(this.redoFrom) ? this.redoFrom : null,
          Number.isFinite(this.redoFrom) ? this.redoFrom : 0,
          Number.isFinite(this.redoFrom) ? this.redoFrom : 0,
          seq,
          got.at,
          cutKey,
          first ?? null,
          last ?? null,
          String(st.ino),
          markOf(fd, got.at),
          done ? size : -1,
          done ? st.mtimeMs : -1,
          r.n,
        );
        this.saveCount();
        this.flushTouch();
        this.db.exec('COMMIT');
      } catch (e) {
        this.counted = 0;
        this.touched.clear();
        this.db.exec('ROLLBACK');
        // The state saw events that didn't go in: read again next time.
        this.states.delete(id);
        throw e;
      } finally {
        this.through = -1;
      }
      // Its read ended taking the last kept (committed: one rolled back keeps it): no event or read looks any more.
      if (done && this.carrying) this.carrying = this.anyKept();
      return { done, events };
    } finally {
      fs.closeSync(fd);
    }
  }

  // `words`: what's searchable, when it isn't all of it (a note of ours isn't).
  // `vm`: what maskedBy said of it (its scrub's), 0 for a note of ours or
  // nothing (NULL: carried from a stage 1 piece, carryText). `frozen`: its
  // text one a rebuild kept (putKept), so the next carries it again.
  // `ze`: scrubbed with every value known now, unless one is gone (held for, not masked).
  private insert(rowid: number, body: string, ts: number, kind: string, tool: string | undefined, words = body, vm: number | null = 0, frozen = false): void {
    // A row put again in place of one there (nothing should, but if so): what a build read of it may be untrue now.
    if (this.read('SELECT 1 AS x FROM rows WHERE id = ?').get(rowid)) this.removals++;
    this.write('INSERT OR REPLACE INTO docs(rowid, body, ts, kind, tool) VALUES (?, ?, ?, ?, ?)', rowid, words, ts, kind, tool ?? null);
    this.write('INSERT OR REPLACE INTO rows(id, ts, kind, tool, len, z, vm, ze, frozen) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', rowid, ts, kind, tool ?? null, body.length, body ? zlib.deflateRawSync(body, { level: 6 }) : null, vm, this.gone.size ? 0 : this.gen, frozen ? 1 : 0);
    if (seqOf(rowid) <= this.through) this.touchTs(ts);
    this.count(1);
  }

  private put(id: string, base: number, doc: RawDoc): void {
    const at = base + doc.seq * PIECES;
    // In already (a tool given out at its turn's end, now withheld): out first, every piece.
    if (this.read('SELECT 1 AS x FROM rows WHERE id BETWEEN ? AND ? LIMIT 1').get(at, at + PIECES - 1)) {
      this.dropSeqs(base, doc.seq, doc.seq);
      this.redoFrom = Math.min(this.redoFrom, doc.seq);
    }
    if (doc.kind === 'withheld') {
      if (this.carrying) this.write('DELETE FROM kept_text WHERE id = ? AND seq = ?', id, doc.seq);
      this.insert(at, '', doc.ts, `withheld:${doc.reason ?? ''}`, doc.tool);
      return;
    }
    // What a rebuild kept of it (carryText), taken: its text is that, if
    // it's the event that was kept (its kind, tool and time the same),
    // and nothing of the file's is read. One that isn't says the file
    // isn't what was read: nothing kept of the thread is used.
    let kept = this.takeKept(id, doc.seq);
    if (kept && (kept[0]!.kind !== doc.kind || kept[0]!.tool !== (doc.tool ?? null) || kept[0]!.ts !== doc.ts)) {
      this.dropKept(id);
      kept = undefined;
    }
    try {
      if (kept) {
        this.putKept(at, doc, kept);
        return;
      }
      this.maskedBy();
      // Scrubbed whole, and only then kept or cut: a call's input field by
      // field first, as full sync does, which knows what a field's name says.
      const pieces: Iterable<string | { note: string }> = doc.blob
        ? (this.blobPieces(id, doc.blob) ?? [this.scrub(doc.text)])
        : doc.input
          ? [this.scrub(`${doc.text}\n${inputText(scrubEveryString(doc.input, this.scrub))}`)]
          : [this.scrub(doc.text)];
      let i = 0;
      // Each piece is scrubbed as it's given out, so what was masked since it last asked is that piece's.
      for (const p of pieces) {
        const vm = this.maskedBy();
        if (typeof p === 'string') this.insert(at + i++, p, doc.ts, doc.kind, doc.tool, p, vm);
        else this.insert(at + i++, p.note, doc.ts, doc.kind, doc.tool, '');
      }
    } catch {
      // The check itself failed: nothing of it goes in.
      this.dropSeqs(base, doc.seq, doc.seq);
      this.insert(at, '', doc.ts, 'withheld:the secret check failed', doc.tool);
    }
  }

  /**
   * An event's pieces as a rebuild kept them (carryText), in at `at`. A
   * run of text pieces (between notes of ours) is one text with cuts in
   * it, and whether a cut is clean depends only on that text around it:
   * each is looked at as blobPieces looks at one (cleanAt: the SEAM of
   * the run either side, across its other pieces, scrubbed apart and
   * together, with the values and rules of now), and one that isn't clean
   * (a value learned since, or a rule new since, across it) is moved back
   * to the nearest place that is (cleanCut, each place it tries with a
   * whole SEAM either side), or dropped, its pieces made one, if there's
   * none near or it would reach the cut before it. Only then is each piece
   * scrubbed, alone, as main does (masking only adds; a note of ours as it
   * is, with no words). So nothing either piece alone would do to a value
   * at its end (a value cut off, a token cut short, a key with no end)
   * leaves the rest of it raw in the next. A piece that wouldn't inflate,
   * or one missing, throws: the event goes in withheld (put), nothing of
   * the file's read. `vm`: the kept one (-1: the newest epoch now; a piece
   * with text of several, theirs as one, bothVm), or what masking now
   * masked if that's newer.
   */
  private putKept(at: number, doc: RawDoc, kept: KeptPiece[]): void {
    const count = kept[0]!.count;
    if (kept.length !== count || kept.some((k, i) => k.bad || k.piece !== i)) throw new Error('a kept piece is missing or would not inflate');
    const pieces = kept.map((k) => ({ text: k.text ? zlib.inflateRawSync(k.text).toString('utf8') : '', note: k.note === 1, vm: k.vm === -1 ? this.gen : k.vm }));
    const out: typeof pieces = [];
    for (let i = 0; i < pieces.length; ) {
      if (pieces[i]!.note) {
        out.push(pieces[i++]!);
        continue;
      }
      let j = i + 1;
      while (j < pieces.length && !pieces[j]!.note) j++;
      out.push(...recut(pieces.slice(i, j), this.scrub));
      i = j;
    }
    this.maskedBy();
    out.forEach((p, i) => {
      if (p.note) {
        this.insert(at + i, p.text, doc.ts, doc.kind, doc.tool, '', 0, true);
        return;
      }
      const text = this.scrub(p.text);
      const vm = this.maskedBy();
      this.insert(at + i, text, doc.ts, doc.kind, doc.tool, text, vm > 0 ? Math.max(p.vm ?? 0, vm) : p.vm, true);
    });
  }

  // A cut tool result's whole text, from this thread's own blobs/ only: a
  // thread moved here names the other runner's path, and an event's path is
  // never followed anywhere else. Read a piece at a time, each cut where
  // scrubbing either side apart gives what scrubbing them together does,
  // so no secret is split between two pieces. Undefined when there's no
  // such file to read.
  private blobPieces(id: string, blob: string): Iterable<string | { note: string }> | undefined {
    const file = path.join(this.threadsDir, id, 'blobs', path.basename(blob));
    let fd: number;
    let size: number;
    try {
      fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    } catch {
      return undefined;
    }
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile()) throw new Error('not a file');
      size = st.size;
    } catch {
      fs.closeSync(fd);
      return undefined;
    }
    const scrub = this.scrub;
    return (function* () {
      try {
        const decoder = new StringDecoder('utf8');
        const buf = Buffer.allocUnsafe(READ_CHUNK);
        const target = Math.max(PIECE, Math.ceil(size / 100));
        let pos = 0;
        let ended = false;
        let pending = '';
        let want = target;
        let pieces = 0;
        // What's not read or not yet given out, as a note in its place.
        // Shown where the rest would be, never searched for.
        const leftOut = (why: string) => ({ note: leftOutNote(pieces > 0, Math.round((size - pos + Buffer.byteLength(pending)) / 1024), why) });
        for (;;) {
          while (!ended && pending.length < want + SEAM) {
            const n = pos < size ? fs.readSync(fd, buf, 0, Math.min(buf.length, size - pos), pos) : 0;
            if (n <= 0) {
              pending += decoder.end();
              ended = true;
            } else {
              pos += n;
              pending += decoder.write(buf.subarray(0, n));
            }
          }
          if (ended && pending.length <= want + SEAM) {
            if (pending) yield scrub(pending);
            return;
          }
          // The last piece an event can have.
          if (pieces >= PIECES - 1) {
            yield leftOut('it has more pieces than an event can');
            return;
          }
          const c = cleanCut(pending, want, scrub);
          if (c < 0) {
            // Nowhere clean to cut near here: a bigger piece, up to a point.
            if (want < GROW * target) {
              want += target;
              continue;
            }
            yield leftOut('nowhere in it could be cut without maybe splitting a secret');
            return;
          }
          yield scrub(pending.slice(0, c));
          pieces++;
          pending = pending.slice(c);
          want = target;
        }
      } finally {
        fs.closeSync(fd);
      }
    })();
  }

  // ---- answers

  // A piece's scrubbed text as kept, with the values known now masked over
  // the whole of it (and a value across its edges, from the pieces either side).
  // `text`: the row's own text, when the caller has it inflated already.
  private textAt(rowid: number, text?: string): string {
    if (text === undefined) {
      const z = this.read('SELECT z FROM rows WHERE id = ?').get(rowid) as { z: Uint8Array | null } | undefined;
      if (!z?.z) return '';
      text = zlib.inflateRawSync(z.z).toString('utf8');
    }
    return applySpans(text, unionSpans(this.keptSpans(rowid), this.spansNow(rowid, text)));
  }

  // Where the values known now are in a row's text (as it went in), with
  // its neighbours' text either side, as it went in too.
  private spansNow(rowid: number, text: string): Span[] {
    const piece = rowid % PIECES;
    const before = piece > 0 ? this.rawText(rowid - 1).slice(-AROUND) : '';
    const after = piece < PIECES - 1 ? this.rawText(rowid + 1).slice(0, AROUND) : '';
    return this.maskSpans(text, before, after);
  }

  // The spans kept for a row (`spans`), none for none.
  private keptSpans(rowid: number): Span[] {
    const r = this.read('SELECT spans FROM rows WHERE id = ?').get(rowid) as { spans: string | null } | undefined;
    return this.spansOf(r?.spans ?? null);
  }

  // A row's `spans` as kept. Ones that can't be read (a damaged row) fail
  // closed: the whole piece is masked wherever it's shown or sent, and it's
  // said once. Never a throw, which would break every search that hits it.
  private spansOf(kept: string | null): Span[] {
    const spans = readSpans(kept);
    if (spans) return spans;
    if (!this.warned) this.warn('a row of the thread index has spans that cannot be read: all of its text is masked');
    this.warned = true;
    return UNREADABLE;
  }

  // A row's spans, now `spans` (from `kept`, what it had): kept, and its FTS
  // words made its text with them applied. False when they're the same.
  // Spans that couldn't be read (UNREADABLE) are written over as the whole
  // piece, and its words as masked, the first time a writer has the row.
  private keepSpans(row: { id: number; ts: number; kind: string; tool: string | null }, raw: string, kept: Span[], spans: Span[]): boolean {
    if (kept === UNREADABLE) spans = raw ? [[0, raw.length]] : [];
    else if (sameSpans(kept, spans)) return false;
    this.write('UPDATE rows SET spans = ? WHERE id = ?', JSON.stringify(spans.flat()), row.id);
    // A note of ours has no words (insert), and keeps none.
    if (!isLeftOutNote(raw)) this.write('INSERT OR REPLACE INTO docs(rowid, body, ts, kind, tool) VALUES (?, ?, ?, ?, ?)', row.id, applySpans(raw, spans), row.ts, row.kind, row.tool);
    return true;
  }

  private rawText(rowid: number): string {
    const z = this.read('SELECT z FROM rows WHERE id = ?').get(rowid) as { z: Uint8Array | null } | undefined;
    return z?.z ? zlib.inflateRawSync(z.z).toString('utf8') : '';
  }

  private threadNumbers(): { n: Map<string, number>; id: Map<number, string> } {
    const n = new Map<string, number>();
    const id = new Map<number, string>();
    for (const r of this.read('SELECT n, id FROM threads').all() as { n: number; id: string }[]) {
      n.set(r.id, r.n);
      id.set(r.n, r.id);
    }
    return { n, id };
  }

  // since and until are a read of a row's stored columns for every match,
  // but reading only the best and filtering after needed up to five times
  // as many reads again when most were outside the dates.
  private filters(o: SearchOptions, params: (number | string)[], numbers: Map<string, number>): string {
    let sql = '';
    if (o.since !== undefined) {
      sql += ' AND ts >= ?';
      params.push(o.since);
    }
    if (o.until !== undefined) {
      sql += ' AND ts < ?';
      params.push(o.until);
    }
    const nums = (ids: string[]) => ids.map((id) => numbers.get(id)).filter((n): n is number => n !== undefined);
    if (o.only) sql += ` AND (rowid >> 32) IN (${[-1, ...nums(o.only)].join(',')})`;
    const ex = o.exclude ? nums(o.exclude) : [];
    if (ex.length) sql += ` AND (rowid >> 32) NOT IN (${ex.join(',')})`;
    return sql;
  }

  // Rows in the index now, for what share a word is in: kept by the writer
  // as it goes, so it's right during a catch-up too.
  private total(): number {
    return Number((this.read("SELECT value FROM meta WHERE key = 'rows'").get() as { value?: string } | undefined)?.value ?? 0);
  }

  // Runs a search with its deadline in force inside SQLite.
  private timed<T>(deadline: number | undefined, run: () => T): { value: T; late: boolean } {
    this.deadline = deadline ?? Infinity;
    this.late = false;
    try {
      return { value: run(), late: this.late };
    } finally {
      this.deadline = Infinity;
    }
  }

  private docsWith(word: string): number {
    return (this.read('SELECT doc FROM docs_v WHERE term = ?').get(fold(word)) as { doc?: number } | undefined)?.doc ?? 0;
  }

  search(o: SearchOptions): SearchAnswer {
    const { value, late } = this.timed(o.deadline, () => (o.mode === 'exact' ? this.exact(o) : this.ranked(o)));
    return late && !value.cut ? { ...value, cut: true } : value;
  }

  private ranked(o: SearchOptions): SearchAnswer {
    let q = rankedMatch(o.query);
    if (!q) return { threads: [], words: [] };
    const late = () => o.deadline !== undefined && Date.now() > o.deadline;
    // Common words go when there are rarer ones to rank by.
    let leftOut: string[] = [];
    if (q.words.length > 1) {
      const total = this.total();
      const counts = q.words.map((w) => this.docsWith(w));
      const common = q.words.filter((_, i) => counts[i] > COMMON * total);
      if (common.length && q.words.some((_, i) => counts[i] > 0 && counts[i] <= COMMON * total)) {
        leftOut = common;
        q = rankedMatch(o.query, common)!;
      }
    }
    const limit = o.limit ?? 10;
    const skip = Math.max(0, Number.parseInt(o.cursor ?? '0', 10) || 0);
    // As deep as paging goes.
    if (skip >= MAX_SKIP) return { threads: [], words: q.words, pagedOut: true, ...(leftOut.length ? { leftOut } : {}) };
    const end = Math.min(skip + limit, MAX_SKIP);
    const per = o.hitsPerThread ?? 3;
    const now = o.now ?? Date.now();
    const numbers = this.threadNumbers();
    let cut = false;
    // Events by BM25 first (FTS5 reads no stored column for that), then each
    // one's time, kind and tool by its rowid, in that order, only as far as
    // needed. The lean to recent events is at most RECENCY_BOOST, so once
    // the events read reach BM25 b, nothing further can lean past b with the
    // whole lean: everything read that scores better than that is in its
    // final place. When scores are close that can mean reading very many,
    // so past EXACT_READS the rest go in as read. More are asked for only
    // when those aren't enough threads, and not once it's late.
    const cols = this.read('SELECT ts, kind, tool FROM rows WHERE id = ?');
    const boost = 1 + RECENCY_BOOST;
    for (let rows = FIRST_ROWS; ; rows *= 10) {
      const params: (number | string)[] = [q.match];
      const where = this.filters(o, params, numbers.n);
      params.push(rows);
      const found = this.db.prepare(`SELECT rowid, bm25(docs) AS b FROM docs WHERE docs MATCH ?${where} AND tb_live() ORDER BY b LIMIT ?`).all(...params) as { rowid: number; b: number }[];
      // Every match, unless it stopped at the deadline or the most it reads.
      if (this.late || (rows >= MAX_ROWS && found.length >= rows)) cut = true;
      const all = found.length < rows || rows >= MAX_ROWS || this.late;
      const order: number[] = [];
      const byThread = new Map<number, DocRow[]>();
      const place = (d: DocRow) => {
        const n = Math.floor(d.rowid / THREAD);
        let list = byThread.get(n);
        if (!list) {
          list = [];
          byThread.set(n, list);
          order.push(n);
        }
        const seq = Math.floor((d.rowid % THREAD) / PIECES);
        if (list.length < per && !list.some((x) => Math.floor((x.rowid % THREAD) / PIECES) === seq)) list.push(d);
      };
      const enough = () => order.length >= end + 1;
      // Read but not yet placed, best (lowest) score first.
      const held = new MinHeap<DocRow>();
      for (let i = 0; i < found.length && !enough(); i++) {
        if ((i & 255) === 255 && late()) {
          cut = true;
          break;
        }
        const f = found[i];
        const c = cols.get(f.rowid) as Omit<DocRow, 'rowid'> | undefined;
        if (c) held.push(f.b * recencyFactor(now - c.ts), { rowid: f.rowid, ...c });
        const bar = i >= EXACT_READS || (all && i + 1 === found.length) ? Infinity : i + 1 < found.length ? found[i + 1].b * boost : f.b * boost;
        while (held.size && held.min() < bar && !enough()) place(held.pop()!);
      }
      while (held.size && !enough()) place(held.pop()!);
      if (!enough() && !all && !cut && !late()) continue;
      if (!enough() && !all) cut = true;
      const page = order.slice(skip, end);
      const threads: ThreadHits[] = [];
      page.forEach((n, i) => {
        const id = numbers.id.get(n);
        if (!id) return;
        threads.push({ threadId: id, cursor: String(skip + i + 1), hits: byThread.get(n)!.map((d) => this.hit(d, q.words)) });
      });
      return {
        threads,
        words: q.words,
        ...(order.length > end && end < MAX_SKIP ? { next: String(end) } : {}),
        ...(order.length > end && end >= MAX_SKIP ? { pagedOut: true } : {}),
        ...(leftOut.length ? { leftOut } : {}),
        ...(cut ? { cut } : {}),
      };
    }
  }

  private exact(o: SearchOptions): SearchAnswer {
    const q = exactMatch(o.query);
    if (!q) return { threads: [], words: [] };
    const limit = o.limit ?? 20;
    const numbers = this.threadNumbers();
    const params: (number | string)[] = [q.match];
    let where = this.filters(o, params, numbers.n);
    const at = /^(-?\d+)\.(\d+)$/.exec(o.cursor ?? '');
    if (at) {
      where += ' AND (ts < ? OR (ts = ? AND rowid < ?))';
      params.push(Number(at[1]), Number(at[1]), Number(at[2]));
    }
    const threads: ThreadHits[] = [];
    let shown = 0;
    let last: DocRow | undefined;
    let more = false;
    let cut = false;
    // The pieces of one event come together: one hit, the first piece's place.
    let lastSeqKey = '';
    for (const d of this.db.prepare(`SELECT rowid, ts, kind, tool FROM docs WHERE docs MATCH ?${where} AND tb_live() ORDER BY ts DESC, rowid DESC`).iterate(...params) as Iterable<DocRow>) {
      const n = Math.floor(d.rowid / THREAD);
      const seq = Math.floor((d.rowid % THREAD) / PIECES);
      const key = `${n}.${seq}`;
      if (key === lastSeqKey) {
        last = d;
        continue;
      }
      if (shown >= limit) {
        more = true;
        break;
      }
      if (shown && o.deadline !== undefined && Date.now() > o.deadline) {
        cut = more = true;
        break;
      }
      lastSeqKey = key;
      last = d;
      const id = numbers.id.get(n);
      if (!id) continue;
      shown++;
      const hit = { ...this.hit(d, q.words), cursor: `${d.ts}.${d.rowid - (d.rowid % PIECES)}` };
      const lastThread = threads.at(-1);
      if (lastThread?.threadId === id) lastThread.hits.push(hit);
      else threads.push({ threadId: id, hits: [hit] });
    }
    // Matches the deadline kept out of the sort may be newer than any shown,
    // so there's no page after this one to give: narrower words find them.
    if (this.late) cut = true;
    // Past every piece of the last event shown.
    const next = more && !this.late && last ? `${last.ts}.${last.rowid - (last.rowid % PIECES)}` : undefined;
    return { threads, words: q.words, ...(next ? { next } : {}), ...(cut ? { cut } : {}) };
  }

  private hit(d: DocRow, want: string[]): Hit {
    const kind = d.kind;
    const text = kind.startsWith('withheld') ? '' : this.textAt(d.rowid);
    return { seq: Math.floor((d.rowid % THREAD) / PIECES), ts: d.ts, kind, ...(d.tool ? { tool: d.tool } : {}), snippet: text ? snippet(text, want) : '' };
  }

  /**
   * Events fromSeq..toSeq as indexed (scrubbed, withheld tools named but
   * empty), at most `maxChars` of text; `charOffset` skips that many
   * characters of the first event.
   */
  range(id: string, fromSeq: number, toSeq: number, maxChars: number, charOffset = 0): RangeAnswer {
    const r = this.row(id);
    if (!r) return { events: [] };
    const base = r.n * THREAD;
    const lo = base + Math.max(0, fromSeq) * PIECES;
    const hi = base + Math.min(MAX_SEQ, toSeq) * PIECES + PIECES - 1;
    const rows = this.read('SELECT id AS rowid, ts, kind, tool, len FROM rows WHERE id BETWEEN ? AND ? ORDER BY id').all(lo, hi) as (DocRow & { len: number })[];
    const out: RangeEvent[] = [];
    let used = 0;
    for (let i = 0; i < rows.length; ) {
      const d = rows[i];
      const seq = Math.floor((d.rowid - base) / PIECES);
      let j = i;
      while (j < rows.length && Math.floor((rows[j].rowid - base) / PIECES) === seq) j++;
      const pieces = rows.slice(i, j);
      i = j;
      const left = maxChars - used;
      if (left <= 0) return { events: out, next: seq };
      const head = { seq, ts: d.ts, kind: d.kind, ...(d.tool ? { tool: d.tool } : {}) };
      if (d.kind.startsWith('withheld')) {
        out.push({ ...head, text: '' });
        used += 80;
        continue;
      }
      const skip = out.length === 0 ? charOffset : 0;
      let pos = 0;
      let text = '';
      let rest = false;
      // Offsets are in the text as kept (its stored length), whatever
      // masking does to what's shown, so pages neither overlap nor skip;
      // each part is masked where the whole piece is (its spans kept and
      // those of the values known now), a span across a page's edge on
      // both pages.
      let taken = 0;
      for (let k = 0; k < pieces.length; k++) {
        // A piece wholly before charOffset, not read.
        if (pos + pieces[k].len <= skip) {
          pos += pieces[k].len;
          continue;
        }
        const raw = this.rawText(pieces[k].rowid);
        const from = Math.max(0, skip - pos);
        const room = Math.max(0, left - text.length);
        let end = Math.min(raw.length, from + room);
        // Never half a surrogate pair.
        if (end < raw.length && /[\uD800-\uDBFF]/.test(raw[end - 1] ?? '')) end--;
        const spans = unionSpans(this.keptSpans(pieces[k].rowid), this.spansNow(pieces[k].rowid, raw));
        text += applySpans(raw.slice(from, end), clipSpans(spans, from, end));
        taken += end - from;
        pos += raw.length;
        if (end < raw.length || (text.length >= left && k + 1 < pieces.length)) {
          rest = true;
          break;
        }
      }
      out.push({ ...head, text, ...(skip ? { from: skip } : {}) });
      used += text.length + 80;
      if (rest) return { events: out, next: seq, nextOffset: skip + taken };
    }
    return { events: out };
  }

  /** For tb status and the replay: threads in, and the file's size. */
  stats(): { threads: number; bytes: number } {
    const threads = (this.read('SELECT count(*) AS c FROM threads').get() as { c: number }).c;
    const page = this.db.prepare('PRAGMA page_count').get() as { page_count: number };
    const size = this.db.prepare('PRAGMA page_size').get() as { page_size: number };
    return { threads, bytes: page.page_count * size.page_size };
  }

  // ---- the archive's upload to Convex (archive-upload.ts)

  /** Every thread in the index, newest first, as the upload needs it. */
  uploadState(): UploadState[] {
    const rows = this.read('SELECT t.id, t.settled, t.redo, t.again, t.moved_in, t.size, t.seq, t.sent, coalesce(t.last_ts, 0) AS last, f.seq AS fseq, f.tries, f.at, f.until, f.fordrop FROM threads t LEFT JOIN refusals f ON f.id = t.id ORDER BY last DESC').all() as { id: string; settled: number; redo: number | null; again: number; moved_in: number; size: number; seq: number; sent: number; last: number; fseq: number | null; tries: number | null; at: number | null; until: number | null; fordrop: number | null }[];
    return rows.map((r) => ({
      id: r.id,
      settled: r.settled,
      movedIn: r.moved_in,
      lastTs: r.last,
      whole: wholeFile(r.size),
      seq: r.seq,
      sent: r.sent,
      ...(r.redo !== null ? { redo: r.redo } : {}),
      ...(r.again ? { again: r.again } : {}),
      ...(r.fseq !== null ? { refusal: { seq: r.fseq, tries: r.tries!, at: r.at!, until: r.until!, ...(r.fordrop ? { drop: true } : {}) } } : {}),
    }));
  }

  /** Convex said it won't take the thread (archive-upload.ts), or, undefined, that it will. */
  noteRefusal(id: string, r: Refusal | undefined): void {
    if (r) this.write('INSERT OR REPLACE INTO refusals(id, seq, tries, at, until, fordrop) VALUES (?, ?, ?, ?, ?, ?)', id, r.seq, r.tries, r.at, r.until, r.drop ? 1 : 0);
    else this.write('DELETE FROM refusals WHERE id = ?', id);
  }

  private upload(n: number): Upload | undefined {
    return this.read('SELECT redo, again, sent, cov FROM threads WHERE n = ?').get(n) as Upload | undefined;
  }

  /**
   * The upload has dealt with the thread's documents changing from `redo`
   * on, and with `again`: forgotten, unless they changed again since (from
   * further back, or read again once more).
   */
  clearRedo(id: string, redo: number | undefined, again = 0): void {
    this.db.exec('BEGIN');
    try {
      let cleared = false;
      if (redo !== undefined) cleared = Number(this.write('UPDATE threads SET redo = NULL WHERE id = ? AND redo >= ?', id, redo).changes) > 0;
      if (again) cleared = Number(this.write('UPDATE threads SET again = 0 WHERE id = ? AND again = ?', id, again).changes) > 0 || cleared;
      // Nothing owed any more: a build takes it again (buildSnapshot), so a
      // period built while it was left out is touched, to be built again.
      const t = cleared ? (this.read('SELECT t.n, t.sent, t.moved_in, t.redo, t.again, c.through FROM threads t JOIN confirmed c ON c.id = t.id WHERE t.id = ?').get(id) as { n: number; sent: number; moved_in: number; redo: number | null; again: number; through: number } | undefined) : undefined;
      if (t && t.redo === null && !t.again) this.touchSeqs(t.n, firstOwnSeq(t.moved_in), Math.min(t.through, t.sent));
      this.flushTouch();
      this.db.exec('COMMIT');
    } catch (e) {
      this.touched.clear();
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  /**
   * Convex holds the thread's text up to `through` (its mark, read from
   * Convex): past what this index knew it had sent, it's text this index
   * didn't build (another runner's, or before the index was made again),
   * so every value known is looked for in it (`cov` 0). Never lowered. For
   * a thread not in yet, kept for when it is.
   */
  noteSent(id: string, through: number, doubt = false): void {
    // `doubt`: Convex's mark wasn't what the upload thought (a stale answer),
    // so what it holds may not be this index's build, wherever `sent` is.
    const sql = (table: string) => `UPDATE ${table} SET cov = CASE WHEN ? > sent OR ? THEN 0 ELSE cov END, sent = max(sent, ?) WHERE id = ?`;
    if (this.row(id)) {
      this.write(sql('threads'), through, doubt ? 1 : 0, through, id);
      return;
    }
    if (this.isExcluded(id)) return;
    this.write('INSERT OR IGNORE INTO kept(id) VALUES (?)', id);
    this.write(sql('kept'), through, doubt ? 1 : 0, through, id);
  }

  // ---- what Convex holds, and the periods it touches (stage 3)

  // The thread numbered `n` here: what Convex said it holds of it, -1 for nothing.
  private throughOf(n: number): number {
    return (this.read('SELECT c.through FROM threads t JOIN confirmed c ON c.id = t.id WHERE t.n = ?').get(n) as { through: number } | undefined)?.through ?? -1;
  }

  // The day a row's time is in, to be marked dirty as the transaction ends (flushTouch).
  private touchTs(ts: number): void {
    this.touched.add(dirtDay(ts));
  }

  /**
   * touch(id, fromSeq, toSeq): every period holding one of those rows of
   * the thread numbered `n` is dirty, as the transaction its cause is in
   * ends (inv 3: a segment may hold them, or should).
   */
  private touchSeqs(n: number, from: number, to: number, skip: readonly Period[] = []): void {
    const lo = Math.max(0, from);
    const hi = Math.min(MAX_SEQ, to);
    if (hi < lo) return;
    const skipped = (ts: number) => skip.some((p) => (p.t0 === 0 || ts >= p.t0) && (p.t1 === null || ts < p.t1));
    for (const r of this.read('SELECT ts FROM rows WHERE id BETWEEN ? AND ?').iterate(n * THREAD + lo * PIECES, n * THREAD + hi * PIECES + PIECES - 1) as Iterable<{ ts: number }>) if (!skipped(r.ts)) this.touchTs(r.ts);
  }

  // Inside the cause's transaction, before it commits: one new `dseq` for every day it touched.
  private flushTouch(): void {
    if (!this.touched.size) return;
    const dseq = Number((this.read("SELECT value FROM meta WHERE key = 'dseq'").get() as { value: string }).value) + 1;
    this.write("UPDATE meta SET value = ? WHERE key = 'dseq'", String(dseq));
    for (const day of this.touched) this.write('INSERT INTO dirt(day, dseq) VALUES (?, ?) ON CONFLICT(day) DO UPDATE SET dseq = excluded.dseq', day, dseq);
    this.touched.clear();
  }

  /**
   * What Convex said of threads (archive-upload.ts, from every answer that
   * says: a marks read, textThread, addText, dropText), each change touching
   * what it reaches in one transaction (inv 3):
   * - `through` moving from a to b: the seqs between;
   * - `stretch` (addText ok): that stretch, whatever `through` did (the
   *   same stretch sent again after a lost drop's answer);
   * - otherwise a `rev` past the one known (a re-send this runner doesn't
   *   know of): everything up to `through`;
   * - `holes` changed: the seqs whose hole state changed;
   * - `complete` (a whole marks read, not cut off): a thread with a mark
   *   here that Convex no longer has goes to -1, touching all it held.
   */
  confirm(marks: Confirm[], o: { stretch?: { id: string; from: number; to: number }; complete?: boolean } = {}): void {
    this.db.exec('BEGIN');
    try {
      const n = (id: string) => (this.read('SELECT n FROM threads WHERE id = ?').get(id) as { n: number } | undefined)?.n;
      for (const given of marks) {
        const old = this.read('SELECT through, high, rev, holes FROM confirmed WHERE id = ?').get(given.id) as { through: number; high: number | null; rev: number; holes: string | null } | undefined;
        const oldHoles = old?.holes ? (JSON.parse(old.holes) as Hole[]) : [];
        // Only an answer about this runner's own mark says what Convex
        // holds of it: one of 154 or later always carries `rev` for that,
        // and never for another runner's (a mid-move answer, a stale one
        // about a mark not ours). One without that says only "nothing" (-1,
        // no mark at all), which is only ever less.
        let m: Confirm;
        if (given.rev !== undefined) m = given;
        else if (given.through < 0 && old) m = { id: given.id, through: -1, holes: [] };
        else continue;
        const was = old?.through ?? -1;
        const rev = m.rev ?? old?.rev ?? 0;
        // Holes the answer doesn't speak of stay as they were.
        const holes = m.holes ?? oldHoles;
        const changed = holesChanged(oldHoles, holes);
        if (m.through < was || changed.length) this.removals++;
        const t = n(m.id);
        if (t !== undefined) {
          if (was !== m.through) this.touchSeqs(t, Math.min(was, m.through) + 1, Math.max(was, m.through));
          if (o.stretch?.id === m.id) this.touchSeqs(t, o.stretch.from, o.stretch.to);
          else if (rev > (old?.rev ?? 0)) this.touchSeqs(t, 0, Math.max(was, m.through));
          for (const c of changed) this.touchSeqs(t, c.from, c.to);
        }
        this.write('INSERT OR REPLACE INTO confirmed(id, through, high, rev, holes) VALUES (?, ?, ?, ?, ?)', m.id, m.through, m.high ?? old?.high ?? null, Math.max(rev, old?.rev ?? 0), holes.length ? JSON.stringify(holes) : null);
        if (m.num !== undefined) this.gotNum(m.id, m.num);
      }
      if (o.complete) {
        const seen = new Set(marks.map((m) => m.id));
        for (const c of this.read('SELECT id, through FROM confirmed WHERE through >= 0').all() as { id: string; through: number }[]) {
          if (seen.has(c.id)) continue;
          this.removals++;
          const t = n(c.id);
          if (t !== undefined) this.touchSeqs(t, 0, c.through);
          this.write('UPDATE confirmed SET through = -1, holes = NULL WHERE id = ?', c.id);
        }
      }
      this.flushTouch();
      this.db.exec('COMMIT');
    } catch (e) {
      this.touched.clear();
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  // ---- building segments (archive-build.ts)

  /**
   * What a build must not run across: values learned, back or gone
   * (`gen`, the newest known, the set gone), threads made private, and
   * anything taken away from what it may hold (`removals`). Changed since
   * its snapshot, the build is thrown away (archive-build.ts, the rule).
   * Text added meanwhile (rows in, a mark raised) changes none of it: the
   * build is then an older view, true when it ends, and its days stay
   * dirty.
   */
  buildMark(): string {
    const excluded = (this.read('SELECT count(*) AS c FROM excluded').get() as { c: number }).c;
    return `${this.gen}/${this.newestKnown}/${[...this.gone.keys()].sort().join(',')}/${excluded}/${this.removals}`;
  }

  /**
   * A build's steps 1 and 2: once nothing is held for (holdLeft) and gone
   * values are forgotten, one read of `dseq`, the values' epoch and, for
   * each period, its threads with what Convex holds of each and its num;
   * then `buildSeq` goes up. `{ wait }`: held for that long yet.
   */
  buildSnapshot(periods: Period[], leaveOut: ReadonlySet<string> = new Set()): BuildSnapshot | { wait: number } {
    const held = this.holdLeft();
    if (held !== undefined) return { wait: held };
    this.forgetGone();
    this.db.exec('BEGIN');
    try {
      const meta = (key: string) => Number((this.read('SELECT value FROM meta WHERE key = ?').get(key) as { value: string }).value);
      const buildSeq = meta('buildSeq') + 1;
      this.write("UPDATE meta SET value = ? WHERE key = 'buildSeq'", String(buildSeq));
      const snap: BuildSnapshot = { buildGen: this.gen, newestKnown: this.newestKnown, mark: this.buildMark(), buildSeq, periods: [] };
      for (const p of periods) {
        const ns = (this.read('SELECT DISTINCT id >> 32 AS n FROM rows WHERE ts >= ? AND ts < ?').all(p.t0 === 0 ? -Number.MAX_SAFE_INTEGER : p.t0, p.t1 ?? Number.MAX_SAFE_INTEGER) as { n: number }[]).map((r) => r.n);
        const threads: BuildThread[] = [];
        for (const n of ns) {
          const t = this.read('SELECT t.id, t.sent, t.moved_in, t.size, t.ino, t.mtime, t.redo, t.again, c.through, c.holes, m.num FROM threads t LEFT JOIN confirmed c ON c.id = t.id LEFT JOIN nums m ON m.id = t.id WHERE t.n = ?').get(n) as { id: string; sent: number; moved_in: number; size: number; ino: string | null; mtime: number; redo: number | null; again: number; through: number | null; holes: string | null; num: number | null } | undefined;
          // Nothing Convex holds of it (or more than this index ever built): nothing to index.
          const through = Math.min(t?.through ?? -1, t?.sent ?? -1);
          if (!t || through < 0) continue;
          // Part read: its move-in note may be further on, and so may a
          // rewind, cut or withhold of rows already in. Left out, as the
          // upload leaves it. And one with something owed to Convex (a
          // `redo` or `again` the upload hasn't dropped yet): what Convex
          // holds of it isn't what the index holds now (rule (b)).
          if (!wholeFile(t.size) || t.redo !== null || t.again) continue;
          // Something still to read for it, in the worker or the main
          // thread (the rule's (d), archive-build.ts): left out, as above.
          if (leaveOut.has(t.id)) continue;
          // Its file not as read (more written, replaced, gone): the end's
          // check would leave it out and cost the period a try, so it's
          // left out now. Only the file: the end checks the cuts.
          if (!this.asRead(t.id, t)) continue;
          threads.push({ n, id: t.id, from: firstOwnSeq(t.moved_in), through, holes: t.holes ? (JSON.parse(t.holes) as Hole[]) : [], ...(t.num !== null ? { num: t.num } : {}) });
        }
        snap.periods.push({ ...p, threads });
      }
      this.db.exec('COMMIT');
      return snap;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  /**
   * Thread numbers Convex gave (archive:nums, a build's step 4). A thread
   * with none until now was left out of every build before (a segment keys
   * a thread by its number), so the days of what this runner holds of it
   * in Convex are touched, to be built again with it: all but those in
   * the period(s) of the build running (`building`: the threads it is
   * given numbers for, and its periods), which indexes it with this one.
   * A thread Convex gives no number (it numbers every thread with a mark
   * of this runner's: one being cleared, or whose mark isn't ours) stays
   * out of its build and its period goes clean; if one ever comes, it
   * touches the thread's days (gotNum), wherever it comes from. One
   * transaction.
   */
  noteNums(nums: { threadId: string; num: number }[], o: { building?: { ids: ReadonlySet<string>; periods: readonly Period[] } } = {}): void {
    this.db.exec('BEGIN');
    try {
      for (const x of nums) this.gotNum(x.threadId, x.num, o.building);
      this.flushTouch();
      this.db.exec('COMMIT');
    } catch (e) {
      this.touched.clear();
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  // Inside the caller's transaction: a thread's number, and its days
  // touched if it had none (noteNums), or had another (Convex cleared it and
  // numbered it again): then every day, its build's too, as every segment
  // with it, that one's included (its snapshot took the old), has the old.
  private gotNum(id: string, num: number, building?: { ids: ReadonlySet<string>; periods: readonly Period[] }): void {
    const had = (this.read('SELECT num FROM nums WHERE id = ?').get(id) as { num: number } | undefined)?.num;
    if (had === num) return;
    this.write('INSERT OR REPLACE INTO nums(id, num) VALUES (?, ?)', id, num);
    this.touchHeld(id, had === undefined && building?.ids.has(id) ? building.periods : []);
  }

  // The days of what this runner holds in Convex of a thread (as clearRedo
  // has it: from its own first seq to Convex's mark or what it sent), but
  // those in `skip`.
  private touchHeld(id: string, skip: readonly Period[]): void {
    const t = this.read('SELECT t.n, t.sent, t.moved_in, c.through FROM threads t JOIN confirmed c ON c.id = t.id WHERE t.id = ?').get(id) as { n: number; sent: number; moved_in: number; through: number } | undefined;
    if (t) this.touchSeqs(t.n, firstOwnSeq(t.moved_in), Math.min(t.through, t.sent), skip);
  }

  /** Up to `limit` of a thread's rows in a period after `after`, in order: which, not their text (rowText). */
  periodRows(n: number, p: Period, after: number, limit: number): { id: number; ts: number; text: number; ze: number }[] {
    const lo = Math.max(after + 1, n * THREAD);
    return this.read('SELECT id, ts, z IS NOT NULL AS text, ze FROM rows WHERE id BETWEEN ? AND ? AND ts >= ? AND ts < ? ORDER BY id LIMIT ?').all(lo, n * THREAD + THREAD - 1, p.t0 === 0 ? -Number.MAX_SAFE_INTEGER : p.t0, p.t1 ?? Number.MAX_SAFE_INTEGER, limit) as { id: number; ts: number; text: number; ze: number }[];
  }

  /**
   * A row's text as kept, read now (undefined: none), and masked with the
   * values known now as chunk() masks it (with the pieces either side).
   */
  // `kept`: its spans kept (S1), which whatever shows it applies whether or
  // not it's known clean; `now`: where the values known now are in it,
  // none if it's clean of them; `masked`: with both applied.
  // `z`: its text compressed as stored (sentZ, for its fate).
  rowText(id: number): { raw: string; z: Uint8Array; kept: Span[]; now: () => Span[]; masked: () => string } | undefined {
    const r = this.read('SELECT z, len, spans FROM rows WHERE id = ?').get(id) as { z: Uint8Array | null; len: number; spans: string | null } | undefined;
    if (!r?.z) return undefined;
    const raw = inflateText(r.z, r.len);
    const kept = this.spansOf(r.spans);
    return { raw, z: r.z, kept, now: () => this.spansNow(id, raw), masked: () => applySpans(raw, unionSpans(kept, this.spansNow(id, raw))) };
  }

  /** Rows a build masked and found clean: known clean of the values of `gen`, never lowered. */
  noteClean(ids: number[], gen: number): void {
    if (!ids.length) return;
    this.db.exec('BEGIN');
    try {
      for (const id of ids) this.write('UPDATE rows SET ze = ? WHERE id = ? AND ze < ?', gen, id, gen);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  /** What Convex said of a thread (confirm), or undefined. */
  confirmedOf(id: string): { through: number; high?: number; rev: number; holes: Hole[] } | undefined {
    const r = this.read('SELECT through, high, rev, holes FROM confirmed WHERE id = ?').get(id) as { through: number; high: number | null; rev: number; holes: string | null } | undefined;
    return r && { through: r.through, ...(r.high !== null ? { high: r.high } : {}), rev: r.rev, holes: r.holes ? (JSON.parse(r.holes) as Hole[]) : [] };
  }

  /**
   * The periods of plan(now) with a dirty day. (Piece B adds those with no
   * live segment that matches them: a layout that changed at a midnight or
   * a month end, with nothing touched since.)
   */
  dirtyPeriods(now = this.clock()): Period[] {
    const any = this.read('SELECT 1 AS x FROM dirt WHERE day >= ? AND day < ? LIMIT 1');
    return plan(now).filter((p) => any.get(p.t0 === 0 ? -1 : dirtDay(p.t0), p.t1 === null ? Number.MAX_SAFE_INTEGER : p.t1 === UNDATED_END ? 0 : dirtDay(p.t1)));
  }

  /**
   * The invariant the archive's upload keeps (decision 2 of the stage 2
   * review, round 2): for every thread, every piece up to `sent` has been
   * masked with every value known now as it went up, or looked at for it
   * since. A thread's `cov` is the epoch (noteValues) up to which that holds;
   * this finds the next whose `cov` is behind the newest value known, and
   * scanStep looks at it a slice at a time. `found` says whether masking
   * with the values known as the look began that are newer than its `cov`
   * changes a piece (given the text either side). A piece
   * whose scrub masked a value newer than `cov` as it went in (its `vm`)
   * counts as found, as the text the archive holds may not have had it
   * masked. Found: the thread is redone from that seq (the upload drops its
   * text in Convex from there, before anything else, and sends it again
   * masked). Once it's been through every piece up to `sent` as it is then
   * (stretches built meanwhile included), `cov` goes up to the epoch it
   * looked for, unless something lowered it meanwhile. Undefined: no thread is due.
   */
  scanNext(): ScanCursor | undefined {
    if (this.newestKnown === 0) return undefined;
    // Looked at for the values known now, all of them: one gone is
    // forgotten, but while the hold at a start waits for one, only a thread
    // already looked at for it (`cov` at or past its epoch) is looked at.
    this.forgetGone();
    const floor = this.holdLeft() !== undefined ? Math.max(...this.gone.values()) : 0;
    // All of its file read (`size` set), so every row up to `sent` is in as it will be.
    const t = this.read('SELECT n, id, cov FROM threads WHERE sent >= 0 AND cov < ? AND cov >= ? AND size >= 0 ORDER BY n LIMIT 1').get(this.newestKnown, floor) as { n: number; id: string; cov: number } | undefined;
    if (!t) return undefined;
    return { n: t.n, id: t.id, next: t.n * THREAD, cov: t.cov, epoch: this.gen };
  }

  /** One step of a thread's look (scanNext): where it got to, `done` once it's through. */
  scanStep(found: (text: string, before: string, after: string) => boolean, cursor: ScanCursor, maxMs: number): ScanCursor {
    const started = Date.now();
    const c = { ...cursor };
    delete c.waiting;
    delete c.found;
    const t = this.read('SELECT id, sent, cov, redo, settled, size, moved_in, past FROM threads WHERE n = ?').get(c.n) as { id: string; sent: number; cov: number; redo: number | null; settled: number; size: number; moved_in: number; past: number } | undefined;
    // Gone (dropped, or read again as a row of another number): stopped,
    // nothing recorded, and looked at again later.
    if (!t || t.id !== c.id) return { ...c, done: true };
    // The same row, its file part read (new events coming in): rows up to
    // `sent` may not all be in yet, so it waits where it is and goes on once
    // they are. What's behind it that changes meanwhile sets `redo`, which
    // each step reads again; read again from the start, it's a new row.
    if (t.size < 0) return { ...c, waiting: true };
    // What Convex may hold past what's settled here (a file read again
    // shorter, a tool another runner left open before a move): no row says
    // what it is, so it's dropped from there (the other runner uploaded no
    // further than its own settled, so that drops nothing of theirs).
    // Once for each `sent` (`past`): `sent` is only ever raised, so a later
    // look, new events or a move-in note's rule don't set it again.
    if (t.settled < t.sent && t.past !== t.sent) {
      this.write('UPDATE threads SET redo = min(coalesce(redo, ?), ?), past = ? WHERE n = ?', t.settled + 1, t.settled + 1, t.sent, c.n);
      t.redo = Math.min(t.redo ?? Infinity, t.settled + 1);
    }
    const base = c.n * THREAD;
    // What's redone anyway goes up masked: only what's before it.
    const upTo = Math.min(t.sent, t.redo === null ? Infinity : t.redo - 1, MAX_SEQ);
    const hi = base + upTo * PIECES + PIECES - 1;
    // Stopped short of `sent` (a `redo` pending: a cut, a rewind, a tool
    // left open before a move): the rows past it weren't read for these
    // values, and some may be ones nothing sends again (before a move-in
    // note). `cov` still rises (a look of them now would find nothing the
    // re-send doesn't redo, and leaving it would look again and again), so
    // the thread owes the pass (FOUND), which reads every row for the
    // values known now, those past the stop included. As on a find, once
    // for each look, and looks come only with new values.
    const finish = (found = false) => {
      const owed = found || upTo < t.sent;
      this.write(`UPDATE threads SET cov = CASE WHEN cov < ? THEN cov ELSE ? END, spn = CASE WHEN ? THEN ${FOUND} ELSE spn END WHERE n = ?`, c.cov, c.epoch, owed ? 1 : 0, c.n);
      return { ...c, done: true, ...(owed ? { found: true } : {}) };
    };
    let looked = 0;
    for (const row of this.read('SELECT id, ts, kind, tool, z, vm, spans FROM rows WHERE id BETWEEN ? AND ? ORDER BY id').iterate(c.next, hi) as Iterable<{ id: number; ts: number; kind: string; tool: string | null; z: Uint8Array | null; vm: number | null; spans: string | null }>) {
      // At least one piece a call, however short the time: it always gets on.
      if (looked++ && Date.now() - started >= maxMs) return { ...c, next: row.id };
      const seq = Math.floor((row.id - base) / PIECES);
      const text = row.z ? zlib.inflateRawSync(row.z).toString('utf8') : '';
      const before = c.prev && c.prev.seq === seq ? c.prev.text.slice(-AROUND) : '';
      const after = row.id % PIECES < PIECES - 1 ? this.rawText(row.id + 1).slice(0, AROUND) : '';
      // Masked as it went in with a value newer than `cov`: Convex's copy may
      // not have it masked (text this index didn't build), so found. A stage 1
      // piece (no `vm`) counts so only where Convex's copy can be another
      // runner's: before the thread's move-in note, in a look from `cov` 0,
      // and only if anything in it was masked (`[REDACTED]`, which a pattern
      // rule writes too: such a piece is dropped, fail-safe). Anywhere else
      // its text in Convex was built by this index from that piece, masked
      // the same (an index from before stage 2 uploaded nothing, and one
      // made again has no stage 1 pieces).
      const unknown = row.vm === null ? c.cov === 0 && seq < t.moved_in && text.includes(MASKED) : row.vm > c.cov;
      if (text && (unknown || found(text, before, after))) {
        // Found: kept masked here from now (S1), not only once it's sent
        // again, so a value forgotten before then stays masked in it; its
        // spans and words with `redo`, or none of them. The look reads only
        // the text as it went in, so they can't hide anything from it.
        // The look stops here, so the thread owes the pass again (`spn`
        // FOUND, first in line), in the same transaction: the pass, in
        // slices, gives every row of it the spans of the values known now,
        // the other pieces of this event, later rows holding the value,
        // and rows before a move-in note, which nothing sends again.
        const kept = this.spansOf(row.spans);
        this.db.exec('BEGIN');
        try {
          this.write('UPDATE threads SET redo = min(coalesce(redo, ?), ?), spn = ? WHERE n = ?', seq, seq, FOUND, c.n);
          this.keepSpans(row, text, kept, unionSpans(kept, this.spansNow(row.id, text)));
          this.db.exec('COMMIT');
        } catch (e) {
          if (this.db.isTransaction) this.db.exec('ROLLBACK');
          throw e;
        }
        return finish(true);
      }
      c.prev = { seq, text: text.slice(-AROUND) };
      c.next = row.id + 1;
    }
    return finish();
  }

  /**
   * The documents of seqs `from` to `to` (scrubbed, compressed), every
   * piece of an event together, up to about `maxChars` of text or `maxBytes`
   * compressed (at least one event): `toSeq` is the last seq it covers, `to`
   * when it got there. Each piece is masked again with the values known now
   * (as the index's own answers are), so nothing a value learned since its
   * indexing would take out goes up. A piece whose compressed text is
   * bigger than `maxBlock` goes as a note saying so, and an event's pieces
   * past `maxEvent` compressed bytes as one note, its seq in `cut`; so a
   * stretch is at most about maxBytes + maxEvent. Records how far it went
   * (noteSent) before it answers. Undefined when the thread isn't here, or
   * during the hold at a start (holdLeft): built without a value it waits
   * for, it would have to be looked for again if it came back.
   */
  chunk(id: string, from: number, to: number, o: { maxChars: number; maxBlock: number; maxBytes?: number; maxEvent?: number }): ChunkBlocks | undefined {
    const r = this.row(id);
    if (!r || this.holdLeft() !== undefined) return undefined;
    this.forgetGone();
    const maxBytes = o.maxBytes ?? Infinity;
    const maxEvent = o.maxEvent ?? Infinity;
    const base = r.n * THREAD;
    const lo = base + Math.max(0, from) * PIECES;
    const hi = base + Math.min(MAX_SEQ, to) * PIECES + PIECES - 1;
    const blocks: ArchiveBlock[] = [];
    const cut: number[] = [];
    let chars = 0;
    let bytes = 0;
    let lastSeq = -1;
    let ev = newEvent();
    // Recorded before it answers: Convex may hold it from now on, masked
    // with every value known now. `cov` rises only for what this builds
    // from the thread's very start (nothing of it was in Convex before, as
    // the index knows); a stretch past what it knew was sent (Convex's mark
    // ahead of an index made again, say) leaves text before it the index
    // can't vouch for: `cov` 0, and it's looked at. Otherwise what's built
    // follows on from what's vouched for, and `cov` stays.
    // The spans of what goes up are kept with it (S1), in the same
    // transaction as `sent` and `cov`: none without the other. `spn` follows
    // `sent` while every piece up to it has had its spans kept: not over a
    // stretch that follows on from no `sent` (those between kept none).
    // Measured from `max(sent, 0)`, as `spn` is, unlike `cov`'s `sent + 1`:
    // no row is at seq 0 (events start at 1), so a first stretch from 1
    // leaves nothing between, while for `cov` it's text this index can't
    // vouch Convex doesn't already hold.
    const done = (c: ChunkBlocks): ChunkBlocks => {
      this.write('UPDATE threads SET cov = CASE WHEN ? > sent + 1 THEN 0 WHEN sent < 0 THEN ? ELSE cov END, spn = CASE WHEN spn >= max(sent, 0) AND ? <= max(sent, 0) + 1 THEN max(spn, ?) ELSE spn END, sent = max(sent, ?) WHERE n = ?', from, this.gen, from, c.toSeq, c.toSeq, r.n);
      this.db.exec('COMMIT');
      return c;
    };
    this.db.exec('BEGIN');
    try {
      for (const row of this.read('SELECT id, ts, kind, tool, len, z, spans FROM rows WHERE id BETWEEN ? AND ? ORDER BY id').iterate(lo, hi) as Iterable<{ id: number; ts: number; kind: string; tool: string | null; len: number; z: Uint8Array | null; spans: string | null }>) {
        const seq = Math.floor((row.id - base) / PIECES);
        if (seq !== lastSeq) {
          // A whole event at a time: past the size only between two.
          if ((chars >= o.maxChars || bytes >= maxBytes) && blocks.length) return done({ fromSeq: from, toSeq: lastSeq, blocks, chars, full: true, ...(cut.length ? { cut } : {}) });
          lastSeq = seq;
          ev = newEvent();
        }
        const head = { seq, piece: row.id % PIECES, ts: row.ts, kind: row.kind, ...(row.tool !== null ? { tool: row.tool } : {}) };
        if (!row.z?.length) {
          // No text: sent as it is, unless its event was cut short before it.
          if (pieceFate(ev, 0, 0, o.maxBlock, maxEvent).fate === 'empty') blocks.push({ ...head, z: null, len: row.len });
          continue;
        }
        const raw = inflateText(row.z, row.len);
        const kept = this.spansOf(row.spans);
        const spans = unionSpans(kept, this.spansNow(row.id, raw));
        // The rest of an event cut short goes as its note, and is kept masked all the same.
        this.keepSpans(row, raw, kept, spans);
        if (ev.cut) continue;
        const text = applySpans(raw, spans);
        let z: Uint8Array = sentZ(text, raw, row.z);
        let len = text.length;
        const f = pieceFate(ev, z.length, len, o.maxBlock, maxEvent);
        if (f.fate === 'tooBig' || f.fate === 'cut') {
          z = f.z;
          len = f.note.length;
          // The rest of a very big event: one note, and the header says so.
          if (f.fate === 'cut') cut.push(seq);
        }
        blocks.push({ ...head, z, len });
        bytes += z.length;
        chars += len;
      }
      return done({ fromSeq: from, toSeq: to, blocks, chars, full: false, ...(cut.length ? { cut } : {}) });
    } catch (e) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw e;
    }
  }

  /**
   * The pass for what was sent or indexed before spans were kept (S1):
   * each thread that owes it (`spn < max(sent, 0)`, see `spn`) has every
   * row given the spans of the values known now, whatever was sent of it,
   * moved in or not. As spans only grow and the look never reads them,
   * this can't hide anything from it, and may stop anywhere: stopped part
   * way, the thread begins again next time, the rows it did unchanged.
   * Not during the hold at a start (holdLeft): a value only late to come
   * back would be passed over for good. `skip`: threads not to take now
   * (failed lately). Undefined when none is due.
   */
  spansNext(skip: ReadonlySet<number> = new Set()): SpansCursor | undefined {
    if (this.holdLeft() !== undefined) return undefined;
    // Owed by a find first (FOUND, below the -1 every thread from before S1 has).
    for (const t of this.read('SELECT n, id, sent FROM threads WHERE spn < max(sent, 0) ORDER BY spn, n').iterate() as Iterable<{ n: number; id: string; sent: number }>) {
      if (skip.has(t.n)) continue;
      return { n: t.n, id: t.id, next: t.n * THREAD, through: Math.max(t.sent, 0) };
    }
    return undefined;
  }

  /** One step of the pass (spansNext): where it got to, `done` once through. */
  spansStep(cursor: SpansCursor, maxMs: number): SpansCursor {
    const started = Date.now();
    const c = { ...cursor };
    const t = this.read('SELECT id FROM threads WHERE n = ?').get(c.n) as { id: string } | undefined;
    // Gone, or read again under another number: owed by that one, if anything.
    if (!t || t.id !== c.id) return { ...c, done: true, stopped: true };
    const hi = c.n * THREAD + THREAD - 1;
    let looked = 0;
    this.db.exec('BEGIN');
    try {
      // Begun: owed as any other from here, so a find made while it's under
      // way (a value learned after it went past a row) marks it again, and
      // its end leaves that mark for the next pass.
      if (c.next === c.n * THREAD) this.write('UPDATE threads SET spn = -1 WHERE n = ? AND spn = ?', c.n, FOUND);
      for (const row of this.read('SELECT id, ts, kind, tool, len, z, spans FROM rows WHERE id BETWEEN ? AND ? ORDER BY id').iterate(c.next, hi) as Iterable<{ id: number; ts: number; kind: string; tool: string | null; len: number; z: Uint8Array | null; spans: string | null }>) {
        // At least one row a call, however short the time: it always gets on.
        if (looked++ && Date.now() - started >= maxMs) {
          this.db.exec('COMMIT');
          return { ...c, next: row.id };
        }
        c.next = row.id + 1;
        if (!row.z?.length) continue;
        const raw = inflateText(row.z, row.len);
        const kept = this.spansOf(row.spans);
        if (this.keepSpans(row, raw, kept, unionSpans(kept, this.spansNow(row.id, raw)))) c.wrote = (c.wrote ?? 0) + 1;
      }
      // Through what's been sent meanwhile too: chunk kept the spans of all
      // it sent, and every other row of the thread is one this went past.
      // So a thread sending more as it goes (an active one) isn't passed again.
      const sent = this.read('SELECT sent FROM threads WHERE n = ?').get(c.n) as { sent: number };
      this.write('UPDATE threads SET spn = CASE WHEN spn = ? THEN spn ELSE max(spn, ?) END WHERE n = ?', FOUND, Math.max(c.through, sent.sent), c.n);
      // Still owed (a find while it ran): `again`, so the worker can tell a thread that never gets done.
      const owed = (this.read('SELECT spn < max(sent, 0) AS owed FROM threads WHERE n = ?').get(c.n) as { owed: number }).owed === 1;
      this.db.exec('COMMIT');
      return { ...c, done: true, ...(owed ? { again: true } : {}) };
    } catch (e) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw e;
    }
  }

  /** A thread's first and last indexed event times (the replay's since and until). */
  span(id: string): { first?: number; last?: number } {
    const r = this.read('SELECT first_ts, last_ts FROM threads WHERE id = ?').get(id) as { first_ts: number | null; last_ts: number | null } | undefined;
    return { ...(r?.first_ts != null ? { first: r.first_ts } : {}), ...(r?.last_ts != null ? { last: r.last_ts } : {}) };
  }
}

/**
 * Which known values the scrub masked in `text` (`masked`: as its mask left
 * it), by their epochs (noteValues): the newest, for a piece's `vm`. A guess
 * from the values found in it, checked: unless masking with only the values
 * that old (`masksUpTo`) gives the same, it counts as `newest` (a value cut
 * off at the end, say, or one found as part of a longer word that masking
 * passed over, beside a newer one it can't name).
 */
export function maskedEpoch(text: string, masked: string, epochs: Map<string, number>, newest: number, masksUpTo: (epoch: number) => (text: string) => string): number {
  let best = 0;
  for (const [v, e] of epochs) {
    if (e <= best) continue;
    if (text.includes(v) || text.includes(JSON.stringify(v).slice(1, -1)) || (/\s/.test(v) && text.replace(/\s+/g, ' ').includes(v.replace(/\s+/g, ' ')))) best = e;
  }
  if (!best || best >= newest) return newest;
  return masksUpTo(best)(text) === masked ? best : newest;
}

// The note a runner writes on a thread another runner moved to it
// (runner/moves.ts, MOVED_IN): what's before it is the other runner's.
function isNum(x: unknown): x is number {
  return typeof x === 'number' && Number.isFinite(x);
}

// Where a rewind or cut starts, as a seq dropText takes: whole, and from 0 at the least.
function seqFrom(x: number): number {
  return Math.max(0, Math.floor(x));
}

// The note a piece stands for when the rest of a blob is left out
// (blobPieces): shown, never searched (FTS5 is given nothing of it), and
// never in a segment either (isLeftOutNote).
export function leftOutNote(after: boolean, kb: number, why: string): string {
  return `${after ? '\n' : ''}[The rest of this output, about ${kb} KB, isn't in the thread index: ${why}.]`;
}
const LEFT_OUT = /^\n?\[The rest of this output, about \d+ KB, isn't in the thread index: [^\]]*\.\]$/;

/** Whether a row's text is a left-out note (leftOutNote), which no index has the words of. */
export function isLeftOutNote(text: string): boolean {
  return LEFT_OUT.test(text);
}

// A thread's `spn` once a look has found a value in it: owing the pass
// again, before every other thread owing it (-1).
const FOUND = -2;

// A row's spans that can't be read, as read: the whole piece (spansOf).
const UNREADABLE: Span[] = [[0, Number.MAX_SAFE_INTEGER]];

// A row's `spans` as kept (pairs, flat), none for NULL, sorted and merged
// whatever order they were stored in; undefined when they can't be read
// (not JSON, not a flat list of pairs of whole numbers each with its start before its end).
function readSpans(kept: string | null): Span[] | undefined {
  if (kept === null) return [];
  let flat: unknown;
  try {
    flat = JSON.parse(kept);
  } catch {
    return undefined;
  }
  if (!Array.isArray(flat) || flat.length % 2 || !flat.every((x) => Number.isSafeInteger(x) && (x as number) >= 0)) return undefined;
  const out: Span[] = [];
  for (let i = 0; i < flat.length; i += 2) {
    if (flat[i] >= flat[i + 1]) return undefined;
    out.push([flat[i] as number, flat[i + 1] as number]);
  }
  return mergeSpans(out);
}

// A row id's seq.
function seqOf(rowid: number): number {
  return Math.floor((rowid % THREAD) / PIECES);
}

/** The seqs whose hole state (none, a hole, a mixed one) differs between two marks' holes. */
function holesChanged(a: Hole[], b: Hole[]): Cut[] {
  const ends = [...new Set([...a, ...b].flatMap((h) => [h.from, h.to + 1]))].sort((x, y) => x - y);
  const state = (hs: Hole[], seq: number) => {
    const h = hs.find((x) => x.from <= seq && seq <= x.to);
    return h ? (h.mixed ? 2 : 1) : 0;
  };
  const out: Cut[] = [];
  for (let i = 0; i + 1 < ends.length; i++) {
    const from = ends[i]!;
    if (state(a, from) === state(b, from)) continue;
    const last = out.at(-1);
    if (last && last.to === from - 1) last.to = ends[i + 1]! - 1;
    else out.push({ from, to: ends[i + 1]! - 1 });
  }
  return out;
}

function movedInNote(e: PersistedEvent): boolean {
  return e.type === 'system.note' && typeof e.text === 'string' && e.text.startsWith('Moved from ');
}

// What says an events file is still the one read up to `at`: its start and
// the bytes just before `at`.
function markOf(fd: number, at: number): string {
  const h = crypto.createHash('sha256');
  const take = (from: number, n: number) => {
    const buf = Buffer.alloc(n);
    const got = fs.readSync(fd, buf, 0, n, from);
    h.update(buf.subarray(0, got));
  };
  take(0, Math.min(MARK_BYTES, at));
  take(Math.max(0, at - MARK_BYTES), Math.min(MARK_BYTES, at));
  return h.update(String(at)).digest('hex').slice(0, 32);
}

// A run of kept text pieces (putKept) cut again where it's clean: each cut
// judged on the run's own text around it, a whole SEAM either side of every
// place tried (a window of 2 SEAM before it and SEAM and one after, as
// cleanCut may step one past it), never on where the other cuts are; one
// with no clean place near, at the run's end, or less than SEAM after the
// cut before it, dropped. So no piece with a cut either side is shorter
// than SEAM, and none's text is judged with its neighbours either side at
// once (a rule that needs text on both sides of a short piece would pass
// both its cuts and leave it raw alone); the first, with only the run's
// start before it, and the last may be short. Only the text around each
// cut is joined, never the run.
type RunPiece = { text: string; note: boolean; vm: number | null };
function recut(run: RunPiece[], scrub: (text: string) => string): RunPiece[] {
  const starts: number[] = [];
  let n = 0;
  for (const p of run) {
    starts.push(n);
    n += p.text.length;
  }
  const slice = (a: number, b: number) => {
    let out = '';
    run.forEach((p, k) => {
      const s = starts[k]!;
      if (s < b && s + p.text.length > a) out += p.text.slice(Math.max(0, a - s), Math.min(p.text.length, b - s));
    });
    return out;
  };
  const bounds = [0];
  for (let k = 1; k < run.length; k++) {
    const want = starts[k]!;
    const lo = Math.max(0, want - 2 * SEAM);
    const w = slice(lo, want + SEAM + 1);
    const c = cleanAt(w, want - lo, scrub) ? want - lo : cleanCut(w, want - lo, scrub);
    const prev = bounds.at(-1)!;
    if (c >= 0 && lo + c < n && lo + c >= (bounds.length > 1 ? prev + SEAM : prev + 1)) bounds.push(lo + c);
  }
  bounds.push(n);
  const pieces: RunPiece[] = [];
  const last = bounds.length - 2;
  for (let t = 0; t <= last; t++) {
    const [a, b] = [bounds[t]!, bounds[t + 1]!];
    let vm: number | null | undefined;
    run.forEach((p, k) => {
      const s = starts[k]!;
      // Text in it, or none where it starts (at the run's end, the last).
      const takes = p.text ? s < b && s + p.text.length > a : s >= a && (s < b || t === last);
      if (takes) vm = vm === undefined ? p.vm : bothVm(vm, p.vm);
    });
    pieces.push({ text: slice(a, b), note: false, vm: vm ?? null });
  }
  return pieces;
}

// The vm of a piece with the text of two: the one the look reads more
// cautiously (scanStep). Above 0 it's counted as found; NULL (a stage 1
// piece) is looked at for a mask in its text, which 0 never is, so NULL
// stays NULL unless the other is above 0.
function bothVm(a: number | null, b: number | null): number | null {
  const top = Math.max(a ?? 0, b ?? 0);
  return (a === null || b === null) && top <= 0 ? null : top;
}

// Whether `text` cut at `c` is: scrubbing the SEAM either side apart gives
// what scrubbing them together does.
function cleanAt(text: string, c: number, scrub: (text: string) => string): boolean {
  const l = text.slice(Math.max(0, c - SEAM), c);
  const r = text.slice(c, c + SEAM);
  return scrub(l) + scrub(r) === scrub(l + r);
}

// Where to cut `text` near `want` (after a line, or else a space) so that
// scrubbing either side apart gives what scrubbing them together does: no
// value or key block runs across it. -1 when nowhere near is clean.
export function cleanCut(text: string, want: number, scrub: (text: string) => string): number {
  const clean = (c: number) => cleanAt(text, c, scrub);
  const floor = Math.floor(want / 2);
  for (const sep of ['\n', ' ']) {
    let at = Math.min(want, text.length - 1);
    for (let tries = 0; tries < 16; tries++) {
      const i = text.lastIndexOf(sep, at);
      if (i < floor) break;
      if (clean(i + 1)) return i + 1;
      at = i - SEAM / 16;
    }
  }
  // A run with no line or space in it (minified, encoded): anywhere clean,
  // never inside a surrogate pair.
  for (let c = Math.min(want, text.length - 1), tries = 0; c >= floor && tries < 16; c -= SEAM / 16, tries++) {
    const at = /[\uDC00-\uDFFF]/.test(text[c] ?? '') ? c - 1 : c;
    if (at > 0 && clean(at)) return at;
  }
  return -1;
}

// Lowest score first.
class MinHeap<T> {
  private items: { s: number; v: T }[] = [];
  get size(): number {
    return this.items.length;
  }
  min(): number {
    return this.items[0].s;
  }
  push(s: number, v: T): void {
    const a = this.items;
    a.push({ s, v });
    for (let i = a.length - 1; i > 0; ) {
      const p = (i - 1) >> 1;
      if (a[p].s <= a[i].s) break;
      [a[p], a[i]] = [a[i], a[p]];
      i = p;
    }
  }
  pop(): T | undefined {
    const a = this.items;
    const top = a[0];
    const last = a.pop();
    if (a.length && last) {
      a[0] = last;
      for (let i = 0; ; ) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < a.length && a[l].s < a[m].s) m = l;
        if (r < a.length && a[r].s < a[m].s) m = r;
        if (m === i) break;
        [a[m], a[i]] = [a[i], a[m]];
        i = m;
      }
    }
    return top?.v;
  }
}

/**
 * Reads whole lines of events.ndjson from `from` up to `to`, handing each
 * event and its line's offset to `each`, until `stop` says so (checked
 * between lines). Where it got to, never into a line not yet whole, and
 * whether it stopped with whole lines still to read. A line longer than
 * MAX_LINE is passed over.
 */
function readLines(fd: number, from: number, to: number, each: (e: PersistedEvent, at: number) => void, stop: () => boolean = () => false): { at: number; stopped: boolean } {
  let at = from;
  let buf = Buffer.allocUnsafe(READ_CHUNK);
  while (at < to) {
    const n = fs.readSync(fd, buf, 0, Math.min(buf.length, to - at), at);
    if (n <= 0) break;
    let start = 0;
    let nl = buf.subarray(0, n).indexOf(0x0a);
    if (nl < 0) {
      // The rest isn't a whole line yet.
      if (at + n >= to) break;
      if (buf.length >= MAX_LINE) {
        const end = nextLineEnd(fd, at + n, to);
        if (end < 0) break;
        at = end + 1;
        continue;
      }
      buf = Buffer.allocUnsafe(Math.min(buf.length * 2, MAX_LINE));
      continue;
    }
    while (nl >= 0) {
      const line = buf.toString('utf8', start, nl);
      const lineAt = at + start;
      start = nl + 1;
      if (line) {
        let e: PersistedEvent | undefined;
        try {
          e = JSON.parse(line) as PersistedEvent;
        } catch {
          e = undefined;
        }
        if (e) each(e, lineAt);
      }
      if (at + start < to && stop()) return { at: at + start, stopped: true };
      const next = buf.subarray(start, n).indexOf(0x0a);
      nl = next < 0 ? -1 : start + next;
    }
    at += start;
  }
  return { at, stopped: false };
}

function nextLineEnd(fd: number, from: number, to: number): number {
  const buf = Buffer.allocUnsafe(READ_CHUNK);
  for (let at = from; at < to; ) {
    const n = fs.readSync(fd, buf, 0, Math.min(buf.length, to - at), at);
    if (n <= 0) return -1;
    const i = buf.subarray(0, n).indexOf(0x0a);
    if (i >= 0) return at + i;
    at += n;
  }
  return -1;
}

/**
 * A row's text inflated, its output in one piece when it's ASCII: `len`
 * (its length as kept, in UTF-16 units) sizes the output, where zlib's
 * 16 KiB pieces, joined at the end, each a malloc of its own, left a
 * build of a big month holding about 30 MiB more of the process (A4).
 * Never more than the row can hold (3 bytes a unit) or INFLATE_MAX, and
 * never a piece over INFLATE_PIECE: a row whose text runs past what's
 * recorded (a corrupt row) throws, and allocates nothing for it.
 */
const INFLATE_PIECE = 1 << 20;
const INFLATE_MAX = 512 << 20;
/** A piece's text as sent, compressed: as stored when masking left it alone (pieceFate). */
export function sentZ(text: string, raw: string, stored: Uint8Array): Uint8Array {
  return text === raw ? stored : zlib.deflateRawSync(text, { level: 6 });
}

function inflateText(z: Uint8Array, len: number): string {
  const max = Math.min(INFLATE_MAX, Math.max(0, len) * 3 + 64);
  try {
    return zlib.inflateRawSync(z, { chunkSize: Math.min(INFLATE_PIECE, Math.max(1024, len + 64)), maxOutputLength: max }).toString('utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') throw new Error(`a row's text runs past the ${len} characters recorded for it`);
    throw e;
  }
}
