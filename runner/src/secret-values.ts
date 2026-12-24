// Secrets the runner can actually know, masked wherever they turn up: its own
// (secrets/, answers to ask_secret, secret-named variables in its environment)
// and what's in the .env files of the folders its threads work in. The rules
// in redaction.ts go by shape, so they miss a value with no telling prefix;
// these go by the value itself, however it was mangled, a line at a time.
//
// In memory only. Nothing here logs a value, writes one down or sends one
// anywhere, and errors name the file at most. Files are looked at when a
// folder first turns up and then at most every REFRESH_MS, read again only if
// their size or time changed.
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { nameHoldsSecret } from './redaction.ts';
import { hasLineBreak, hasUrlCredentials, isSpace, lastLineBreakIn, stripEnvComment } from './linear-text.ts';
import { ownFolder } from './secrets.ts';

export const REFRESH_MS = 5 * 60_000;
// A value shorter than this is too likely to be an ordinary word, and masking
// it would shred text. An answer to ask_secret was a secret for certain, so it
// can be a little shorter.
const MIN_ENV_VALUE = 12;
const MIN_ASKED_VALUE = 8;
// A line of a multi-line value, such as a key's base64.
const MIN_LINE = 16;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_CHILD_FOLDERS = 100;
// No limit on how many .env files a look reads, though a repo decides how
// many it has. One that stopped at a count (tried for Gautam's scan, F25)
// let a repo's 500 junk .env.<x> files push your own .env.qa.local out of
// the mask while the mirror carried on (Codex's review, 6 Nov 2026). Each
// file is at most MAX_FILE_BYTES, parses in time linear in its length and
// is read with an await between, so many of them take longer to read but
// never hold the event loop for more than one file's parse.
const SKIP_FOLDERS = new Set(['node_modules', 'dist', 'build', 'vendor', 'Pods', 'DerivedData']);

// How much of a value has to be there for its cut-off start to be recognised,
// and what can follow one: the marks the runner's cuts leave.
const MIN_CUT_OFF = 12;
// How long one folder gets before it's left for the next look.
const FOLDER_MS = 5000;
// A folder looked at only once (its threads archived) that didn't answer is
// looked at again after this: until it has, its threads are in no index segment.
const ONCE_AGAIN_MS = 60 * 60_000;
const CUT_ENDING = /(?:…|\.\.\.|\n\n\[cut: [^\]\n]*\](?:\n\n\[\d+ pictures?\])?)?\s*$/;

// Examples and templates hold placeholders, not values.
const ENV_FILE = /^\.env(\.[\w.-]+)?$/;
const ENV_EXAMPLE = /\.(example|sample|template|dist|defaults?)$/i;
// Names that hold an address, a place or a label. Worth saying what they are,
// as masking `CONVEX_URL` would blank a deployment's address out of every row.
const PLAIN_NAME = /(?:^|_)(?:URL|URI|HOST|HOSTNAME|DOMAIN|ENDPOINT|DEPLOYMENT|REGION|PATH|DIR|FILE|PORT|MODE|ENV|VERSION|NAME|TEAM|PROJECT|ORG|BUCKET|ID|EMAIL|USER|USERNAME|SITE)$/i;

function entropy(s: string): number {
  const counts = new Map<string, number>();
  for (const c of s) counts.set(c, (counts.get(c) ?? 0) + 1);
  let bits = 0;
  for (const n of counts.values()) bits -= (n / s.length) * Math.log2(n / s.length);
  return bits;
}

// Could this value be a credential whatever its name says?
export function looksRandom(value: string): boolean {
  if (value.length < 20 || /\s/.test(value)) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value) && !hasUrlCredentials(value)) return false;
  if (value.startsWith('/') || value.startsWith('~')) return false;
  return entropy(value) >= 3.5 && /\d/.test(value) && /[A-Za-z]/.test(value);
}

function linesOf(value: string): string[] {
  return value
    .split(/\r?\n|(?:\\r)?\\n/)
    .map((l) => l.trim().replace(/^['"]|['"]$/g, ''))
    .filter((l) => l.length >= MIN_LINE && !l.startsWith('-----'));
}

// What to mask of one variable: the whole value, and each line of a multi-line
// one, since `sed`, `cut` and `sort` leave the lines of a key on their own.
export function valuesOfVariable(name: string, value: string): string[] {
  const v = value.trim();
  if (v.length < MIN_ENV_VALUE) return [];
  const named = nameHoldsSecret(name);
  if (!named && (PLAIN_NAME.test(name) || /public/i.test(name)) && !hasUrlCredentials(v)) return [];
  const pieces = linesOf(v);
  if (!named && !looksRandom(v) && !pieces.some(looksRandom)) return [];
  return [...new Set([v, ...pieces])];
}

// KEY=value lines, `export` or not, with quoted values that may run over
// several lines. Not a full dotenv: a line it can't read is left out.
//
// A repo writes these files, so this takes time in proportion to the file
// however it's laid out: no regex here can backtrack over a long run of
// spaces (`/\s+#.*$/` could, for minutes: Gautam's scan, F25), and a
// quote that never closes looks for its end once, not again from every
// line after it.
export function parseEnvFile(text: string): { name: string; value: string }[] {
  const out: { name: string; value: string }[] = [];
  const lines = text.split(/\r?\n/);
  // Per quote mark, the next line it closes on, from the last look. Asked
  // with i only ever growing, so each line is looked at once per mark.
  const closes = new Map<string, number>();
  const nextClose = (quote: string, after: number): number => {
    const known = closes.get(quote);
    if (known !== undefined && known > after) return known;
    let j = after + 1;
    while (j < lines.length && closeOn(lines[j]!, quote) < 0) j++;
    closes.set(quote, j);
    return j;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const m = /^\s*(?:export\s+)?([A-Za-z_][\w.-]*)\s*=/.exec(line);
    if (!m) continue;
    // What `\s*(.*)$` took: a line break left in the value (a lone \r)
    // was no match.
    let value = line.slice(m[0].length).trimStart();
    if (hasLineBreak(value)) continue;
    const name = m[1]!;
    const quote = value[0];
    if (quote === '"' || quote === "'") {
      // Where the quote closes on this line: what follows it can only be
      // a comment. Not closed here, it runs on.
      const rest = value.slice(1);
      const here = closeOn(rest, quote);
      if (here >= 0) {
        value = rest.slice(0, here);
      } else {
        const j = nextClose(quote, i);
        if (j < lines.length) {
          value = [rest, ...lines.slice(i + 1, j), lines[j]!.slice(0, closeOn(lines[j]!, quote))].join('\n');
          i = j;
        } else value = rest; // never closed: take the one line
      }
    } else {
      // An unquoted value ends at a comment.
      value = stripEnvComment(value);
    }
    out.push({ name, value });
  }
  return out;
}

// Where `quote` closes in `s`, ignoring an escaped one in double quotes: the
// first one followed only by whitespace, or by whitespace and a comment.
// What `/^\s*(#.*)?$/` said of the rest, with no regex run again from
// each quote mark.
function closeOn(s: string, quote: string): number {
  const lastBreak = lastLineBreakIn(s);
  for (let k = 0; k < s.length; k++) {
    if (s[k] === '\\' && quote === '"') k++;
    else if (s[k] === quote) {
      let j = k + 1;
      while (j < s.length && isSpace(s[j])) j++;
      // A comment runs to the end, so no line break after its #.
      if (j === s.length || (s[j] === '#' && lastBreak < j)) return k;
    }
  }
  return -1;
}

// A file under secrets/: the variables of a .env-style file, the string values
// of a JSON one (a kept deploy key), else its whole content and each line.
export function valuesOfSecretFile(file: string, text: string): string[] {
  const base = path.basename(file);
  if (base.endsWith('.env')) return parseEnvFile(text).flatMap((v) => valuesOfVariable(v.name, v.value));
  const trimmed = text.trim();
  if (base.endsWith('.json')) {
    try {
      const found: string[] = [];
      const walk = (v: unknown, name = ''): void => {
        if (typeof v === 'string') found.push(...valuesOfVariable(name, v));
        else if (Array.isArray(v)) v.forEach((x) => walk(x, name));
        else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, k);
      };
      walk(JSON.parse(trimmed));
      return found;
    } catch {
      // Not JSON after all: the rest of the way, as text.
    }
  }
  if (trimmed.length < MIN_ASKED_VALUE) return [];
  return [...new Set([trimmed, ...linesOf(trimmed)])];
}

type Source = { stamp: string; values: string[]; owner: string };

export class KnownValues {
  private secretsDir?: string;
  // ask_secret's answers (config.ts paths.answers), kept like secrets/asked's.
  private answersDir?: string;
  private env: NodeJS.ProcessEnv;
  private home: string;
  private now: () => number;
  private onError: (what: string) => void;
  // Per file. A folder's file that goes away takes its values with it.
  private sources = new Map<string, Source>();
  // Kept for this process's life even once the file's gone: answers to
  // ask_secret are swept after 24 hours, and a thread may still quote one.
  private sticky = new Set<string>();
  private folders = new Map<string, number>(); // folder -> when it was last looked at
  // Looked at once, then left: an archived thread's folder, for its history.
  private onceOnly = new Set<string>();
  private pattern?: Matcher | null;
  // A test's stand-ins for the engine refusing a pattern (S1d): `refuse`,
  // true for a group of values to refuse as it's compiled; `refuseLater`,
  // the exec of a group's pattern (counting from 1) to refuse it at instead,
  // as V8 does for two-byte text it hasn't compiled the pattern for yet;
  // `refuseOn`, at every exec (the probes too) of a group on a text, true
  // to refuse it as too large, or an error to throw instead (any other is
  // no refusal: a stack overflow, say).
  private refuse?: (values: readonly string[]) => boolean;
  private refuseLater?: (values: readonly string[]) => number | undefined;
  private refuseOn?: (values: readonly string[], text: string) => boolean | Error;
  // Told when the split of the values' pattern changes (S1d): how many
  // values are looked for as text, and how many patterns the rest are in;
  // `said`, the split last told of (undefined: in one pattern).
  private onSplit?: (split: Split) => void;
  private said?: Split;
  private starts = new Map<string, string[]>();
  private longest = 0;
  private refreshing?: Promise<void>;
  // Asked for during a look that may be past what changed (answerSoon): another follows it.
  private lookAgain = false;
  private lastRefresh = -Infinity;
  // What the look in progress has found, and which root it's looking through.
  private seen = new Set<string>();
  private owner = '';
  private unreadFolders = new Set<string>();
  // Folders marked to be looked at (new, or lookSoon) whose look hasn't
  // answered yet: what's known of them isn't in.
  private unanswered = new Set<string>();
  private lookInFolders: boolean;
  private folderMs: number;

  constructor(opts: { secretsDir?: string; answersDir?: string; env?: NodeJS.ProcessEnv; home?: string; now?: () => number; onError?: (what: string) => void; folders?: boolean; folderMs?: number; refuse?: (values: readonly string[]) => boolean; refuseLater?: (values: readonly string[]) => number | undefined; refuseOn?: (values: readonly string[], text: string) => boolean | Error; onSplit?: (split: Split) => void } = {}) {
    this.secretsDir = opts.secretsDir;
    this.refuse = opts.refuse;
    this.refuseLater = opts.refuseLater;
    this.refuseOn = opts.refuseOn;
    this.onSplit = opts.onSplit;
    this.answersDir = opts.answersDir;
    // Tests that check what's read, not how fast, give it longer: a busy
    // check host took over 5 s on 600 small files (7 Nov).
    this.folderMs = opts.folderMs ?? FOLDER_MS;
    this.lookInFolders = opts.folders !== false;
    this.env = opts.env ?? process.env;
    this.home = opts.home ?? os.homedir();
    this.now = opts.now ?? Date.now;
    this.onError = opts.onError ?? (() => {});
    for (const [name, value] of Object.entries(this.env)) {
      // Only ones named as secrets: the rest of the environment is paths.
      if (value && nameHoldsSecret(name)) for (const v of valuesOfVariable(name, value)) this.sticky.add(v);
    }
  }

  get count(): number {
    return this.values().length;
  }

  // Every value it masks now, for a worker thread's own copy (`adopt`): the
  // thread index scrubs off the main thread (archive-worker.ts). In memory only.
  values(): string[] {
    return [...new Set([...this.sticky, ...[...this.sources.values()].flatMap((s) => s.values)])];
  }

  // Masks exactly these from now on, as another copy's `values()` gave them.
  adopt(values: string[]): void {
    this.sticky = new Set(values);
    this.sources.clear();
    this.pattern = undefined;
  }

  // A value just learned for certain: an answer to ask_secret, the moment it's
  // given, since the agent may quote it straight away.
  add(value: string): void {
    const v = value.trim();
    if (v.length < MIN_ASKED_VALUE) return;
    this.sticky.add(v);
    for (const line of linesOf(v)) this.sticky.add(line);
    this.pattern = undefined;
  }

  // Something in this folder may have changed: a thread just wrote or read a
  // file with secrets in it. Sooner than the usual look, and once a thread
  // reads a .env somewhere else, that folder too.
  lookSoon(dir: string | undefined): void {
    if (!this.lookInFolders || !dir) return;
    if (!this.folders.has(dir)) {
      this.noteFolder(dir);
      return;
    }
    this.folders.set(dir, -Infinity);
    this.unanswered.add(dir);
    void this.refresh();
  }

  // An answer to ask_secret just written by another runner (add() is this
  // runner's own): read now, not at the next look due. settled() waits for it.
  answerSoon(): void {
    this.lookAgain = true;
    void this.refresh();
  }

  // A folder a thread works in. Looked at soon, and mask() is right for it
  // once settled() has answered.
  noteFolder(dir: string | undefined, once = false): void {
    if (!this.lookInFolders || !dir) return;
    if (this.folders.has(dir)) {
      if (!once) this.onceOnly.delete(dir);
      return;
    }
    if (!path.isAbsolute(dir) || dir.startsWith('/Volumes/') || dir === this.home || dir === '/') return;
    if (once) this.onceOnly.add(dir);
    this.folders.set(dir, -Infinity);
    this.unanswered.add(dir);
    void this.refresh();
  }

  // The looks in progress, up to a limit: a stuck disk shouldn't stop the
  // mirror, and the shape rules still run.
  // True once there's nothing left to look at. False means it ran out of time,
  // so what's masked may be missing something: the caller holds its text back
  // and tries again rather than sending it. A folder that doesn't answer can't
  // keep this false for ever, as look() gives up on it after FOLDER_MS.
  async settled(ms = 60_000): Promise<boolean> {
    const end = Date.now() + ms;
    // A folder that turned up meanwhile starts another look as this one ends.
    while (this.refreshing) {
      const left = end - Date.now();
      if (left <= 0) return false;
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([this.refreshing, new Promise<void>((r) => (timer = setTimeout(r, left)))]);
      clearTimeout(timer);
    }
    return true;
  }

  // Whether mask() is right for this folder now: looked through, and it
  // answered. One never looked through (home, an external drive) only
  // ever has the shape rules, as everywhere else.
  folderRead(dir: string): boolean {
    if (!this.lookInFolders || !this.folders.has(dir)) return true;
    return !this.unanswered.has(dir) && !this.unreadFolders.has(dir);
  }

  // Folders that didn't answer in time on the last look: stuck disks, say. Only
  // the shape rules cover what's in those, and `tb status` says so.
  get unread(): number {
    return this.unreadFolders.size;
  }

  // At most every REFRESH_MS, or sooner for a new folder (noteFolder).
  refreshIfDue(): void {
    if ((this.secretsDir || this.answersDir || this.folders.size) && this.now() - this.lastRefresh >= REFRESH_MS) void this.refresh();
  }

  refresh(): Promise<void> {
    this.refreshing ??= this.look().finally(() => {
      this.refreshing = undefined;
      // A folder that turned up during this look. Started here, before anyone
      // waiting on this one runs, so settled() sees there's more to wait for.
      if (this.lookAgain || [...this.folders.values()].some((at) => at === -Infinity)) void this.refresh();
    });
    return this.refreshing;
  }

  private async look(): Promise<void> {
    const started = this.now();
    this.lastRefresh = started;
    this.lookAgain = false;
    this.seen = new Set();
    const lookedIn = new Set<string>();
    if (this.secretsDir) {
      this.owner = this.secretsDir;
      lookedIn.add(this.owner);
      await this.lookInSecrets(this.secretsDir, 0);
    }
    // Only a folder of this account's own (not a link to elsewhere), and only
    // its answer files: it sits beside the data folder, not in it.
    if (this.answersDir && ownFolder(this.answersDir, false)) {
      this.owner = this.answersDir;
      lookedIn.add(this.owner);
      await this.lookInSecrets(this.answersDir, 3, true);
    }
    const due = [...this.folders.entries()].filter(([d, at]) => at === -Infinity || started - at >= (this.onceOnly.has(d) ? (this.unreadFolders.has(d) ? ONCE_AGAIN_MS : Infinity) : REFRESH_MS)).map(([d]) => d);
    for (const dir of due) {
      // Set first: one marked due again during its look gets looked at again.
      this.folders.set(dir, started);
      this.owner = dir;
      let timer: NodeJS.Timeout | undefined;
      const answered = await Promise.race([
        this.lookInFolder(dir).then(() => true),
        new Promise<boolean>((r) => (timer = setTimeout(() => r(false), this.folderMs))),
      ]);
      clearTimeout(timer);
      // This look's answer is in (unread below when there was none), unless
      // it was marked due again meanwhile: the next look's answers that.
      if (this.folders.get(dir) !== -Infinity) this.unanswered.delete(dir);
      // Not counted as looked through: what's known from it stays.
      if (answered) {
        lookedIn.add(dir);
        this.unreadFolders.delete(dir);
      } else this.unreadFolders.add(dir);
    }
    // A file that's gone takes its values with it. An answer to ask_secret
    // doesn't, as those are kept in `sticky`.
    for (const [file, source] of this.sources) {
      if (lookedIn.has(source.owner) && !this.seen.has(file)) {
        this.sources.delete(file);
        this.pattern = undefined;
      }
    }
  }

  private async lookInSecrets(dir: string, depth: number, answers = false): Promise<void> {
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const file = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (depth < 3) await this.lookInSecrets(file, depth + 1);
      } else if (e.isFile() && (!answers || /^[0-9a-f]{32}$/.test(e.name)) && !e.name.endsWith('.host') && !e.name.endsWith('.askpass') && !e.name.endsWith('.pub')) {
        // Answers to ask_secret outlive their file.
        const sticky = answers || path.basename(dir) === 'asked';
        await this.readSource(file, (text) => valuesOfSecretFile(file, text), sticky);
      }
    }
  }

  // The folder, up to its repo's root, and one level down (web/.env.local).
  private async lookInFolder(dir: string): Promise<void> {
    const seen = new Set<string>();
    const lookFor = async (d: string) => {
      if (seen.has(d)) return;
      seen.add(d);
      let entries;
      try {
        entries = await fsp.readdir(d, { withFileTypes: true });
      } catch {
        return;
      }
      const names = new Set<string>();
      for (const e of entries) {
        names.add(e.name);
        if ((e.isFile() || e.isSymbolicLink()) && ENV_FILE.test(e.name) && !ENV_EXAMPLE.test(e.name)) {
          const file = path.join(d, e.name);
          await this.readSource(file, (text) => parseEnvFile(text).flatMap((v) => valuesOfVariable(v.name, v.value)), false);
        }
      }
      return { entries, names };
    };
    const here = await lookFor(dir);
    if (here) {
      let children = 0;
      for (const e of here.entries) {
        if (children >= MAX_CHILD_FOLDERS) break;
        if (!e.isDirectory() || e.name.startsWith('.') || SKIP_FOLDERS.has(e.name)) continue;
        children++;
        await lookFor(path.join(dir, e.name));
      }
    }
    let d = dir;
    for (let up = 0; up < 4; up++) {
      const atRoot = await fsp.stat(path.join(d, '.git')).then(() => true, () => false);
      if (atRoot) break;
      const parent = path.dirname(d);
      if (parent === d || parent === this.home || !parent.startsWith(this.home + path.sep)) break;
      d = parent;
      await lookFor(d);
    }
  }

  private async readSource(file: string, values: (text: string) => string[], sticky: boolean): Promise<void> {
    try {
      const st = await fsp.stat(file);
      if (!st.isFile() || st.size > MAX_FILE_BYTES) return;
      // A link that leads to an external drive, which is never looked through.
      if ((await fsp.realpath(file)).startsWith('/Volumes/')) return;
      this.seen.add(file);
      const stamp = `${st.size}:${st.mtimeMs}`;
      if (this.sources.get(file)?.stamp === stamp) return;
      const found = values(await fsp.readFile(file, 'utf8'));
      if (sticky) for (const v of found) this.sticky.add(v);
      this.sources.set(file, { stamp, values: found, owner: this.owner });
      this.pattern = undefined;
    } catch (e) {
      // Gone, or not ours to read. The code alone: nothing else to go on is
      // worth a chance of a value turning up in a log.
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') this.onError(`${path.basename(file)}: ${(e as NodeJS.ErrnoException).code ?? 'unreadable'}`);
    }
  }

  // Longest first, so a whole value goes before a line of it. With how it reads
  // inside JSON text too, where a quote or a newline in it is escaped. Whitespace
  // in one matches any whitespace, as a preview's line has its runs closed up.
  // A short one only as a whole word: an eight-letter password shouldn't take a
  // piece out of every longer word it happens to be in.
  //
  // One pattern of them all, compiled here and now (V8 compiles a pattern at
  // its first use). One the engine won't take (a value starting with some
  // 32,000 of one or two characters repeated is "too large", S1d) is split
  // in two, and each half again, until each compiles; a value that won't
  // alone is looked for as text (findLiteral). Matched as the one pattern
  // would match (matchesOf), so every value is masked the same either way.
  private compiled(): Matcher | null {
    if (this.pattern !== undefined) return this.pattern;
    const all = new Set(this.sticky);
    for (const s of this.sources.values()) for (const v of s.values) all.add(v);
    for (const v of [...all]) {
      all.add(JSON.stringify(v).slice(1, -1));
      // As a preview has it, cut off or whole, with its runs of whitespace closed up.
      if (/\s/.test(v)) all.add(v.replace(/\s+/g, ' '));
    }
    this.starts = new Map();
    this.longest = 0;
    for (const v of all) {
      this.longest = Math.max(this.longest, v.length);
      if (v.length <= MIN_CUT_OFF) continue;
      const start = v.slice(0, MIN_CUT_OFF);
      const list = this.starts.get(start);
      if (list) list.push(v);
      else this.starts.set(start, [v]);
    }
    const alts = [...all]
      .sort((a, b) => b.length - a.length)
      .map((v): Alt => {
        const lit = v.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&').replace(/\s+/g, '\\s+');
        const word = v.length < 16 && /^[A-Za-z0-9]/.test(v) && /[A-Za-z0-9]$/.test(v);
        return { v, src: word ? `(?<![A-Za-z0-9])${lit}(?![A-Za-z0-9])` : lit, word };
      });
    if (!alts.length) return (this.pattern = null);
    const m: Matcher = { units: this.units(alts), size: alts.length };
    this.pattern = m;
    return m;
  }

  // Halves of halves: as many tries as values the engine refuses times the depth, at most.
  private units(group: Alt[]): Unit[] {
    const re = this.compile(group);
    if (re) return [{ re, alts: group, ...(this.refuseLater ? { failIn: this.refuseLater(group.map((a) => a.v)) } : {}), ...(this.refuseOn ? { failOn: this.failOn(group) } : {}) }];
    if (group.length === 1) return [literalOf(group[0]!)];
    const mid = group.length >> 1;
    return [...this.units(group.slice(0, mid)), ...this.units(group.slice(mid))];
  }

  // The pattern of these, compiled, or undefined if the engine won't take it.
  // Never its error: the engine's message quotes the pattern, every value in it.
  // V8 compiles a pattern apart for one-byte (Latin-1) and two-byte text,
  // each at its first use, so both are tried (a value of 'Ж' x 40,000 is
  // only refused for two-byte text). Not counted on to be all: a refusal
  // when matching splits the pattern there and then (demote).
  // Only the engine's refusal (a SyntaxError: "too large") is one: anything
  // else (a RangeError, the stack run out) is thrown, failing this call
  // alone (maskSpans), so nothing is split for it.
  private compile(group: Alt[]): RegExp | undefined {
    if (this.refuse?.(group.map((a) => a.v))) return undefined;
    const failOn = this.refuseOn ? this.failOn(group) : undefined;
    try {
      const re = new RegExp(group.map((a) => a.src).join('|'), 'g');
      // Twice each: V8 compiles to bytecode at a pattern's first use and to
      // native code, which is bigger, at the next.
      for (const t of ['', '', '\u0100', '\u0100']) {
        failOn?.(t);
        re.exec(t);
        re.lastIndex = 0;
      }
      return re;
    } catch (e) {
      if (e instanceof SyntaxError) return undefined;
      throw e;
    }
  }

  // refuseOn for one group: throws as the engine would on `text`.
  private failOn(group: Alt[]): (text: string) => void {
    const values = group.map((a) => a.v);
    return (text) => {
      const r = this.refuseOn!(values, text);
      if (r === true) throw new SyntaxError('Regular expression too large');
      if (r) throw r;
    };
  }

  // A part of the pattern the engine refused as it matched: in its place,
  // its halves (or its one value, looked for as text), for every match from
  // now on, until the values change.
  private demote(m: Matcher, unit: Group): void {
    const at = m.units.indexOf(unit);
    const group = unit.alts;
    const mid = group.length >> 1;
    m.units.splice(at, 1, ...(group.length === 1 ? [literalOf(group[0]!)] : [...this.units(group.slice(0, mid)), ...this.units(group.slice(mid))]));
  }

  // Told once a call is done (however many halvings it took), and only
  // when the split differs from the one last told of by this KnownValues:
  // the same split again (values changed elsewhere, a matcher made anew)
  // isn't said again. Back in one pattern, nothing is said, and a split
  // after that is.
  private saySplit(): void {
    // Not made (the call failed before it was): nothing new to tell.
    if (this.pattern === undefined) return;
    const split = this.split;
    const was = this.said;
    this.said = split;
    if (!split || (split.groups === was?.groups && split.literals === was?.literals)) return;
    try {
      this.onSplit?.(split);
    } catch {
      // Only words for the log: masking goes on.
    }
  }

  /** Whether the values known now are in more than one pattern, and how (S1d); undefined if in one. */
  get split(): Split | undefined {
    return this.pattern ? splitOf(this.pattern) : undefined;
  }

  // A piece of a longer text, as mask() would do it in place: also a value
  // that runs on into `before` or `after` (the text either side of the
  // piece), which on its own it would only show half of.
  maskBetween(text: string, before: string, after: string): string {
    return applySpans(text, this.maskSpans(text, before, after));
  }

  mask(text: string): string {
    return applySpans(text, this.maskSpans(text));
  }

  /**
   * Where mask() / maskBetween() mask `text`: its spans [start, end), in
   * the text's own UTF-16 units, sorted, those that overlap merged
   * (applySpans). The archive's index keeps them (archive-index.ts
   * `spans`): the text stays as it came, and every span it was ever masked
   * at is added to, never taken from. Throws only a SecretCheckError, its
   * words fixed: never the engine's, which can quote a value.
   */
  maskSpans(text: string, before = '', after = ''): Span[] {
    try {
      // A part the engine refuses as it matches is split (Refused) and the
      // call made again: each time a pattern given to the engine is
      // smaller, so at most twice as many tries as values, each part of
      // the halving tree refused once.
      for (let tries = 0; ; tries++) {
        const m = this.compiled();
        try {
          return m ? this.spansOf(m, text, before, after) : [];
        } catch (e) {
          if (!(e instanceof Refused) || !m || tries > 2 * m.size) throw e;
          this.demote(m, e.unit);
        }
      }
    } catch {
      throw new SecretCheckError();
    } finally {
      this.saySplit();
    }
  }

  private spansOf(m: Matcher, text: string, before: string, after: string): Span[] {
    if (!before && !after) return widened(text, this.textSpans(m, text));
    const lo = before.length;
    const hi = lo + text.length;
    let head = 0;
    let tail = text.length;
    for (const [s, end] of matchesOf(m, before + text + after)) {
      if (s < lo && end > lo) head = Math.max(head, Math.min(end, hi) - lo);
      if (s < hi && end > hi) tail = Math.min(tail, Math.max(s, lo) - lo);
    }
    // The last piece: a value cut off at the very end that started in the one before.
    if (!after && before) {
      const cut = this.cutOff(before + text);
      if (cut && cut[0] < lo) head = Math.max(head, Math.min(cut[1], hi) - lo);
    }
    if (head >= tail) return head || tail < text.length ? [[0, text.length]] : widened(text, this.textSpans(m, text));
    const spans: Span[] = head ? [[0, head]] : [];
    for (const [s, e] of this.textSpans(m, text.slice(head, tail))) spans.push([s + head, e + head]);
    if (tail < text.length) spans.push([tail, text.length]);
    return widened(text, spans);
  }

  private textSpans(m: Matcher, text: string): Span[] {
    const whole = matchesOf(m, text);
    // A cut-off value is looked for in the text as it came too, not only
    // once whole values are out: a shorter value that's the start of a
    // longer one cut off at the end was taken out of it, and the rest of the
    // longer one no longer looked like its start (Codex's review, 13 Nov
    // 2026). Both are masked, so this never masks less than before.
    const before = this.cutOff(text);
    // As text.replace(pattern, '[REDACTED]'): each match, in turn, replaced.
    const after = this.cutOff(applySpans(text, whole));
    const spans: Span[] = [...whole];
    if (before) spans.push(before);
    if (after) spans.push([toOriginal(after[0], whole, false), toOriginal(after[1], whole, true)]);
    return mergeSpans(spans);
  }

  // A value cut off at the end of the text: a title, a tool line or a message
  // cut short before this runner knew the value. All but the last few
  // characters would otherwise go up, and no whole-value match can see it. By
  // each value's first few characters in a table, so this costs the same however
  // many values there are. Where it is, [start, end), or undefined.
  private cutOff(text: string): [number, number] | undefined {
    if (text.length < MIN_CUT_OFF || !this.starts.size) return undefined;
    const from = Math.max(0, text.length - this.longest - 64);
    const tail = text.slice(from);
    const ending = CUT_ENDING.exec(tail.slice(-200));
    const end = ending ? Math.max(0, tail.length - 200) + ending.index : tail.length;
    const head = tail.slice(0, end);
    for (let at = 0; at + MIN_CUT_OFF <= head.length; at++) {
      const candidates = this.starts.get(head.slice(at, at + MIN_CUT_OFF));
      if (!candidates) continue;
      const rest = head.slice(at);
      if (candidates.some((v) => rest.length < v.length && v.startsWith(rest))) return [from + at, from + end];
    }
    return undefined;
  }
}

/**
 * What KnownValues throws when masking fails, whatever failed: words of
 * its own, with no value, pattern or text in them (S1d). The engine's
 * message for a pattern it won't take quotes the pattern, every value.
 */
export class SecretCheckError extends Error {
  override name = 'SecretCheckError';
  readonly code = 'ESECRETCHECK';
  constructor() {
    super('the secret check failed');
  }
}

// One value as the pattern has it: `src` its alternative, `word` whether it
// only matches as a whole word.
type Alt = { v: string; src: string; word: boolean };
// The values in the pattern's order: runs compiled together, and any value
// the engine won't take alone looked for as text, its runs of whitespace
// (`parts` at odd places) matching any run of whitespace, as `\s+` does.
type Literal = { parts: string[]; word: boolean };
type Group = { re: RegExp; alts: Alt[]; failIn?: number; failOn?: (text: string) => void };
type Unit = Group | Literal;
// `size`: how many alternatives in all.
type Matcher = { units: Unit[]; size: number };
export type Split = { groups: number; literals: number };

function splitOf(m: Matcher): Split | undefined {
  if (m.units.length < 2 && !m.units.some((u) => !('re' in u))) return undefined;
  const literals = m.units.filter((u) => !('re' in u)).length;
  return { groups: m.units.length - literals, literals };
}

// The engine refused `unit`'s pattern as it matched: split it, and try again.
class Refused {
  readonly unit: Group;
  constructor(unit: Group) {
    this.unit = unit;
  }
}

// One exec of a part's pattern, its refusal (a SyntaxError, as compile)
// said as Refused; anything else thrown as it is.
function execOf(u: Group, text: string): RegExpExecArray | null {
  try {
    if (u.failIn !== undefined && --u.failIn <= 0) throw new SyntaxError('Regular expression too large');
    u.failOn?.(text);
    return u.re.exec(text);
  } catch (e) {
    if (e instanceof SyntaxError) throw new Refused(u);
    throw e;
  }
}

function literalOf(a: Alt): Literal {
  return { parts: a.v.split(/(\s+)/), word: a.word };
}

/**
 * Where the one pattern of every unit's values, in order, matches `text`,
 * as String.prototype.matchAll would give it: from the left, at each place
 * the first value in order that matches there, then on from its end (one
 * on from a match of nothing). Each unit's next match is kept until a
 * match before it passes it, so each unit reads the text about once.
 */
function matchesOf(m: Matcher, text: string): [number, number][] {
  const { units } = m;
  const one = units.length === 1 ? units[0]! : undefined;
  if (one && 're' in one) {
    const out: [number, number][] = [];
    one.re.lastIndex = 0;
    for (let x = execOf(one, text); x; x = execOf(one, text)) {
      out.push([x.index, x.index + x[0].length]);
      // As matchAll steps past a match of nothing.
      if (!x[0].length) one.re.lastIndex++;
    }
    return out;
  }
  const next: ([number, number] | null | undefined)[] = units.map(() => undefined);
  const out: [number, number][] = [];
  for (let p = 0; p <= text.length; ) {
    let best = -1;
    for (let u = 0; u < units.length; u++) {
      let c = next[u];
      if (c === undefined || (c !== null && c[0] < p)) next[u] = c = findFrom(units[u]!, text, p);
      if (c && (best < 0 || c[0] < next[best]![0])) best = u;
    }
    if (best < 0) break;
    const [s, e] = next[best]!;
    out.push([s, e]);
    p = e > s ? e : e + 1;
  }
  return out;
}

function findFrom(u: Unit, text: string, from: number): [number, number] | null {
  if ('re' in u) {
    u.re.lastIndex = from;
    const x = execOf(u, text);
    return x ? [x.index, x.index + x[0].length] : null;
  }
  return findLiteral(u, text, from);
}

const isWordChar = (c: string | undefined) => c !== undefined && /[A-Za-z0-9]/.test(c);

// A value's first match at or after `from`, read as text. Its first part is
// looked for with indexOf (or, for one that starts with whitespace, the
// next whitespace), and the rest compared from there. One that starts with
// whitespace and fails at a run of it fails the same from anywhere in that
// run (the run is taken whole), so the next try is past it.
function findLiteral(l: Literal, text: string, from: number): [number, number] | null {
  const lead = l.parts[0]!;
  for (let i = from; i <= text.length; ) {
    let at = i;
    if (lead) {
      at = text.indexOf(lead, i);
      if (at < 0) return null;
    } else if (l.parts.length > 1) {
      while (at < text.length && !isSpace(text[at])) at++;
      if (at >= text.length) return null;
    }
    const end = literalAt(l, text, at, lead.length);
    if (end >= 0 && (!l.word || (!isWordChar(text[at - 1]) && !isWordChar(text[end])))) return [at, end];
    if (!lead && l.parts.length > 1) {
      let past = at;
      while (isSpace(text[past])) past++;
      i = past;
    } else i = at + 1;
  }
  return null;
}

// Where the value matched at `at` ends, or -1, its first part already
// found there (`lead` its length). A run of whitespace takes all there is
// (a part after one starts with something else, so as `\s+` would).
function literalAt(l: Literal, text: string, at: number, lead: number): number {
  let pos = at + lead;
  for (let k = 1; k < l.parts.length; k++) {
    const part = l.parts[k]!;
    if (k % 2 === 0) {
      if (!text.startsWith(part, pos)) return -1;
      pos += part.length;
    } else {
      if (!isSpace(text[pos])) return -1;
      while (isSpace(text[pos])) pos++;
    }
  }
  return pos;
}

/** A masked stretch of a text, [start, end) in its UTF-16 units. */
export type Span = [number, number];

/** Sorted, and those that overlap made one (one "[REDACTED]" for both). Two that only meet stay two, as two values side by side always masked. */
export function mergeSpans(spans: Span[]): Span[] {
  const sorted = spans.filter(([s, e]) => e > s).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out: Span[] = [];
  for (const [s, e] of sorted) {
    const last = out.at(-1);
    if (last && s < last[1]) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
  }
  return out;
}

// Never half a surrogate pair either side of one: widened to take all of it.
function widened(text: string, spans: Span[]): Span[] {
  const high = (i: number) => i > 0 && i < text.length && /[\uD800-\uDBFF]/.test(text[i - 1]!) && /[\uDC00-\uDFFF]/.test(text[i]!);
  return mergeSpans(spans.map(([s, e]) => [high(s) ? s - 1 : s, high(e) ? e + 1 : e]));
}

/** Both sets of spans of the same text, as one (mergeSpans). */
export function unionSpans(a: readonly Span[], b: readonly Span[]): Span[] {
  if (!b.length) return a.map(([s, e]) => [s, e]);
  if (!a.length) return b.map(([s, e]) => [s, e]);
  return mergeSpans([...a, ...b].map(([s, e]) => [s, e]));
}

/** The same spans, the same way round. */
export function sameSpans(a: readonly Span[], b: readonly Span[]): boolean {
  return a.length === b.length && a.every(([s, e], i) => b[i]![0] === s && b[i]![1] === e);
}

/** `text` with each span (merged, unionSpans) as one "[REDACTED]". */
export function applySpans(text: string, spans: readonly Span[]): string {
  if (!spans.length) return text;
  let out = '';
  let at = 0;
  for (const [s, e] of spans) {
    out += `${text.slice(at, s)}[REDACTED]`;
    at = e;
  }
  return out + text.slice(at);
}

/** The spans that fall within [from, to), as places in text.slice(from, to). */
export function clipSpans(spans: readonly Span[], from: number, to: number): Span[] {
  // Nothing falls within nothing: never a span of no length (one "[REDACTED]" for no text).
  if (to <= from) return [];
  const out: Span[] = [];
  for (const [s, e] of spans) if (e > from && s < to) out.push([Math.max(s, from) - from, Math.min(e, to) - from]);
  return out;
}

// A place in the text with its whole values replaced by "[REDACTED]", as a
// place in the text as it came. Inside a replacement, its start (or its end).
function toOriginal(i: number, whole: (readonly [number, number])[], isEnd: boolean): number {
  let delta = 0;
  for (const [s, e] of whole) {
    const rs = s + delta;
    if (i < rs || (isEnd && i === rs)) break;
    if (i < rs + 10 || (isEnd && i === rs + 10)) return isEnd ? e : s;
    delta += 10 - (e - s);
  }
  return i - delta;
}
