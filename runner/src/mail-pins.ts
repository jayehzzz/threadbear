// What the email watcher runs and acts on, as last vouched for
// (docs/protocol/outside.md, "What the watcher runs, pinned").
//
// The watcher's commands run by themselves, as the runner's user, outside
// any sandbox, and its standing decisions say what it may do with an email
// unasked. Threads below Full access are kept from writing either
// (secrets-guard.ts, mailScriptProtection and mailDecisionProtection), but a
// path guard has side routes: another server's MCP tool that writes files,
// a command shape it can't read, a hard link made before, and any shell
// command, which nothing confines below Full access (Mike, 17 Dec 2026;
// in Auto, Claude's classifier is told not to). So the runner also keeps a fingerprint of each file they
// name (a script's whole folder, the decisions' text) in its data folder,
// and takes a change only when it can tell it wasn't such a thread's:
//
// - it happened while no thread below Full access had a CLI running (the
//   runner's restricted windows, restricted-exposure.json, the same record
//   its self-update trusts), or
// - during a Full access thread's tool call that names the file or its
//   folder (an edit, a `touch`, a test run there), or
// - the runner wrote it itself (vouch: the memory vault's global rules), or
// - it's a compiled copy or a data file changed while the watcher's own
//   command ran (Python's `__pycache__`).
//
// When a change is made is its ctime, which only the kernel sets, and for a
// file now reached by another way (a folder renamed and made again, a link
// swapped) the ctime of each part of the way that's new. A change that
// can't be vouched for is held: its first ctime is kept, so a later touch
// outside the windows doesn't launder it. Held, the watcher doesn't run its
// commands (its status says why) and reads the decisions as last pinned.
// Nothing asks: a change from Mike or a Full access thread is taken as it
// lands. The first time a file is named it's taken as it is.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { atomicWriteFileSync, readJsonSync } from './fsutil.ts';
import type { Logger } from './log.ts';
import { peekRunnerJson } from './config.ts';
import { decisionPaths, mailDecisionFiles, mailScriptProtection } from './secrets-guard.ts';

// A ctime and the runner's clock can be a little apart (a write lands just
// after a tool's result is read, a coarse disk rounds), as for patch trust.
const SLACK_MS = 2000;
// What one folder of scripts can hold before the rest isn't fingerprinted.
const MAX_FILES = 2000;
const MAX_HASHED_BYTES = 32 * 1024 * 1024;
// Decisions are kept as text up to this; a bigger file is read as none.
const MAX_TEXT = 1024 * 1024;
// A Full access call whose result never came stops counting after this.
const FULL_CALL_MAX_MS = 60 * 60_000;
const OWN_RUN_MS = 60_000;
const CODE_NAME = /\.(?:py|pyw|pyc|pyo|pth|so|dylib|node|js|mjs|cjs|ts|mts|cts|tsx|jsx|sh|bash|zsh|fish|rb|pl|pm|php|lua|swift|ps1|psm1|bat|cmd|applescript|scpt|awk|tcl|exs?|jar|class)$/i;

type Windows = { covers(t: number): boolean };

type Pin = {
  // sha256 of the bytes, `null` for no file there, or a kind for something
  // else (`dir:<real>`, `odd`).
  sha: string | null;
  real?: string;
  // Each part of the way to it: its path and `dev:ino`.
  way?: Record<string, string>;
  // size:mtime:ctime:ino, to skip hashing what hasn't changed.
  sig?: string;
  // A decisions file's text as pinned.
  text?: string;
  // A change not vouched for: what it is, and when it was first made.
  held?: { sha: string | null; at: number; own?: number };
};

// `configs`: what runner.json said each was pinned for (the commands, the
// decisions' list). While that's unchanged the roots only grow: one that
// turns up later (a program found earlier on PATH, a folder no longer
// counted whole) is judged as a change, never taken on first sight.
// `walk`: the roots that are a script's folder, whose files are all
// fingerprinted (never a link, nor a folder pinned only so it isn't made).
type FileShape = { version: 1; scripts: string[]; decisions: string[]; walk?: string[]; files: Record<string, Pin>; configs?: { scripts?: string; decisions?: string } };

type Seen = { sha: string | null; real?: string; way: Record<string, string>; sig?: string; ctime: number; text?: string; buf?: Buffer };

function sha256(b: Buffer | string): string {
  return crypto.createHash('sha256').update(b).digest('hex');
}

// Each entry met on the way to `p`, each link by its own entry and then
// where it leads, hop by hop (a link in the middle of a chain too), with its
// `dev:ino`.
function wayTo(p: string): Record<string, string> {
  const out: Record<string, string> = {};
  let rest = path.resolve(p).slice(path.parse(path.resolve(p)).root.length).split(path.sep).filter(Boolean);
  let at = path.parse(path.resolve(p)).root;
  for (let hops = 0; rest.length && hops < 400; ) {
    const next = path.join(at, rest[0]);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(next);
    } catch {
      break;
    }
    out[next] = `${st.dev}:${st.ino}`;
    if (!st.isSymbolicLink()) {
      at = next;
      rest = rest.slice(1);
      continue;
    }
    hops++;
    let to: string;
    try {
      to = fs.readlinkSync(next);
    } catch {
      break;
    }
    const target = path.resolve(at, to);
    rest = [...target.slice(path.parse(target).root.length).split(path.sep).filter(Boolean), ...rest.slice(1)];
    at = path.parse(target).root;
  }
  return out;
}

// A link by its own entry (`follow`: a folder through a link to it, where
// an entry made or removed shows).
function ctimeOf(p: string, follow = false): number | undefined {
  try {
    return (follow ? fs.statSync(p) : fs.lstatSync(p)).ctimeMs;
  } catch {
    try {
      return fs.lstatSync(p).ctimeMs;
    } catch {
      return undefined;
    }
  }
}

// What's at `p` now. `keepText`: a decisions file, whose text is kept.
function look(p: string, prev: Pin | undefined, keepText: boolean): Seen {
  let st: fs.Stats;
  try {
    fs.lstatSync(p);
    st = fs.statSync(p);
  } catch {
    // Gone, or a link to nothing: when its folder last changed.
    let up = path.dirname(p);
    let ctime = ctimeOf(up, true);
    while (ctime === undefined && path.dirname(up) !== up) {
      up = path.dirname(up);
      ctime = ctimeOf(up, true);
    }
    return { sha: null, way: wayTo(p), ctime: ctime ?? 0 };
  }
  let real: string;
  try {
    real = fs.realpathSync.native(p);
  } catch {
    real = path.resolve(p);
  }
  const way = wayTo(p);
  // Whether it can be run as a program is part of what it is.
  const x = st.mode & 0o111 ? ':x' : '';
  const sig = `${st.size}:${st.mtimeMs}:${st.ctimeMs}:${st.dev}:${st.ino}`;
  if (st.isDirectory()) return { sha: `dir:${real}`, real, way, sig, ctime: st.ctimeMs };
  if (!st.isFile()) return { sha: 'odd', real, way, sig, ctime: st.ctimeMs };
  const sig2 = `${sig}${x}`;
  if (prev && prev.sig === sig2 && prev.real === real && prev.sha && (!keepText || prev.text !== undefined)) return { sha: prev.sha, real, way, sig: sig2, ctime: st.ctimeMs, text: prev.text };
  // Opened without waiting: a FIFO swapped in would otherwise hold the runner.
  let fd: number | undefined;
  try {
    fd = fs.openSync(real, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
    const fst = fs.fstatSync(fd);
    if (!fst.isFile()) return { sha: 'odd', real, way, sig, ctime: fst.ctimeMs };
    // Too big to hash each time: any change to it at all, its ctime included.
    if (fst.size > MAX_HASHED_BYTES) return { sha: `big:${fst.size}:${fst.mtimeMs}:${fst.ctimeMs}:${fst.ino}${x}`, real, way, sig: sig2, ctime: fst.ctimeMs };
    const buf = Buffer.alloc(fst.size);
    let got = 0;
    while (got < buf.length) {
      const n = fs.readSync(fd, buf, got, buf.length - got, got);
      if (!n) break;
      got += n;
    }
    const bytes = buf.subarray(0, got);
    return { sha: sha256(bytes) + x, real, way, sig: sig2, ctime: fst.ctimeMs, ...(keepText && got <= MAX_TEXT ? { text: bytes.toString('utf8') } : {}), buf: bytes };
  } catch {
    return { sha: 'odd', real, way, sig, ctime: st.ctimeMs };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// Whether the user (so a thread) could change what's at `p`: the file, or
// the folder it's in (to swap it). /usr/bin's aren't looked at.
function changeable(p: string): boolean {
  for (const q of [p, path.dirname(p)]) {
    try {
      fs.accessSync(q, fs.constants.W_OK);
      return true;
    } catch {
      // Not this one.
    }
  }
  try {
    fs.lstatSync(p);
    return false;
  } catch {
    // Not there: could it be made, somewhere on the way?
    let up = path.dirname(p);
    while (path.dirname(up) !== up) {
      try {
        fs.lstatSync(up);
        break;
      } catch {
        up = path.dirname(up);
      }
    }
    try {
      fs.accessSync(up, fs.constants.W_OK);
      return true;
    } catch {
      return false;
    }
  }
}

// What a folder of scripts holds, every file under it, through a link to
// another folder too (an import goes through it; each real folder once),
// up to MAX_FILES.
function under(dir: string): { files: string[]; cut: boolean } {
  const files: string[] = [];
  const visited = new Set<string>();
  const walk = (d: string): boolean => {
    try {
      const real = fs.realpathSync.native(d);
      if (visited.has(real)) return true;
      visited.add(real);
    } catch {
      return true;
    }
    let names: fs.Dirent[];
    try {
      names = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return true;
    }
    names.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    // A folder's own files before what's in its folders, so a big one (a
    // `.venv`) can't crowd out the modules beside the script.
    const folders: string[] = [];
    for (const n of names) {
      const p = path.join(d, n.name);
      if (files.length >= MAX_FILES) return false;
      files.push(p);
      let folder = n.isDirectory();
      if (n.isSymbolicLink()) {
        try {
          folder = fs.statSync(p).isDirectory();
        } catch {
          folder = false;
        }
      }
      if (folder) folders.push(p);
    }
    for (const f of folders) if (!walk(f)) return false;
    return true;
  };
  const whole = walk(dir);
  return { files, cut: !whole };
}

// Python's compiled copies, which it reads in place of the source when
// their header matches it.
function inCache(p: string): boolean {
  return p.split(path.sep).includes('__pycache__') || /\.py[co](?:\.\d+)?$/i.test(p);
}

// One Python made and makes again: a plain `.pyc` file in a `__pycache__`
// folder really inside the scripts' folder (never through a link to
// elsewhere, never a sourceless `.pyc` beside the source), safe to delete.
// (`x.cpython-312.pyc.<n>` too: the copy as Python writes it, before it
// renames it into place.) Only beside a source it's a copy of.
function compiledCopyIn(p: string, root: string): boolean {
  if (!/\.py[co](?:\.\d+)?$/i.test(p) || path.basename(path.dirname(p)) !== '__pycache__') return false;
  try {
    if (!fs.lstatSync(p).isFile()) return false;
    // `audit.v2.cpython-312.opt-1.pyc` is `audit.v2.py`'s.
    const source = path.basename(p).replace(/\.py[co](?:\.\d+)?$/i, '').replace(/\.[a-z]+-?\d+(?:\.opt-\d+)?$/i, '');
    if (!fs.statSync(path.join(path.dirname(path.dirname(p)), `${source}.py`)).isFile()) return false;
    // No link from the root down, the root included: one swapped in for
    // the folder isn't where Python wrote (Codex's fourth review).
    for (let q = path.dirname(p); ; q = path.dirname(q)) {
      if (fs.lstatSync(q).isSymbolicLink()) return false;
      if (q === root || path.dirname(q) === q) break;
    }
    const real = fs.realpathSync.native(p);
    const top = fs.realpathSync.native(root);
    return real === path.join(top, path.relative(root, p)) && real.startsWith(top + path.sep);
  } catch {
    return false;
  }
}

// A data file: what a command may write beside itself as it runs (a state
// file). Never something that reads as code by its name, its `#!` or its
// mode.
// Only by a name that reads as data, too: a `settings.conf` a shell script
// sources is code (Codex's fourth review).
const DATA_NAME = /\.(?:json|jsonl|ndjson|txt|log|(?:db|sqlite3?)(?:-wal|-shm|-journal)?|csv|tsv|state|lock|pid|cache|tmp|xml|eml|mbox|bak)$/i;
function isData(p: string, buf: Buffer | undefined): boolean {
  if (CODE_NAME.test(p) || !DATA_NAME.test(p)) return false;
  if (buf && buf.length >= 2 && buf[0] === 0x23 && buf[1] === 0x21) return false;
  try {
    if (fs.statSync(p).mode & 0o111) return false;
  } catch {
    // Gone: nothing to run.
  }
  return true;
}

type FullCall = { start: number; end?: number; text: string };

export class MailPins {
  private readonly file: string;
  private readonly userHome: string;
  private readonly now: () => number;
  private state: FileShape;
  private readonly vouched = new Map<string, Set<string>>();
  private readonly fullCalls = new Map<string, FullCall>();
  private ownRuns: [number, number | undefined][] = [];
  private warned = new Set<string>();
  private cutWarned = new Set<string>();

  private readonly o: { home: string; restricted: Windows; userHome?: string; log?: Logger; now?: () => number; envPath?: string; slackMs?: number };
  private readonly slack: number;

  // `slackMs`: tests' own, to tell times apart without waiting seconds.
  constructor(o: { home: string; restricted: Windows; userHome?: string; log?: Logger; now?: () => number; envPath?: string; slackMs?: number }) {
    this.o = o;
    this.slack = o.slackMs ?? SLACK_MS;
    this.file = path.join(o.home, 'runner', 'mail-pins.json');
    this.userHome = o.userHome ?? os.homedir();
    this.now = o.now ?? Date.now;
    const raw = readJsonSync<Partial<FileShape>>(this.file);
    this.state = {
      version: 1,
      scripts: Array.isArray(raw?.scripts) ? raw.scripts.filter((x) => typeof x === 'string') : [],
      decisions: Array.isArray(raw?.decisions) ? raw.decisions.filter((x) => typeof x === 'string') : [],
      walk: Array.isArray(raw?.walk) ? raw.walk.filter((x) => typeof x === 'string') : [],
      files: raw?.files && typeof raw.files === 'object' ? raw.files : {},
      ...(raw?.configs && typeof raw.configs === 'object' ? { configs: raw.configs } : {}),
    };
  }

  // Why the watcher's commands shouldn't run now, or undefined.
  // `run`: the command about to run, which has to be one runner.json has.
  scripts(run?: string): string | undefined {
    // And each link on the way to one, by its own name: repointed, what
    // it leads to is a change (Codex's second review).
    this.reload();
    const named = mailScriptProtection(this.o.home, this.userHome, this.o.envPath);
    // Unreadable for a moment (being written): what's pinned, as it is.
    const config = named.commands ? JSON.stringify(named.commands) : (this.state.configs?.scripts ?? '');
    const roots = [...named.trees, ...named.links].filter(changeable);
    const held = this.check('scripts', roots, config, named.folders);
    // The command about to run, read before runner.json changed: not what
    // was checked (Codex's fourth review). The next look runs the new one.
    // (Space at its ends doesn't count, unless a backslash keeps it.)
    const norm = (c: string) => (/\\\s+$/.test(c) ? c.trimStart() : c.trim());
    if (!held.length && run !== undefined && !(named.commands ?? []).some((c) => typeof c === 'string' && norm(c) === norm(run))) {
      return "The email watcher's commands changed in runner.json as it looked; they run from its next look.";
    }
    if (!held.length) return undefined;
    return `The email watcher's script ${held[0]} changed while a thread without Full access was running, so the watcher doesn't run its commands until that change is vouched for. If it's a change you meant, have a Full access thread look at it and touch that file.`;
  }

  // Each decisions file's text as last vouched for (undefined: none).
  decisions(files: string[]): (string | undefined)[] {
    const each = decisionPaths(files, this.userHome);
    const paths = each.filter((p): p is string => p !== undefined);
    // Only for the list runner.json has now: one read before it changed
    // (or while it can't be read) pins nothing anew (Codex's third review).
    let now: string | undefined;
    try {
      const mw = peekRunnerJson(this.o.home).mailWatch;
      now = JSON.stringify(decisionPaths(mw && typeof mw === 'object' && Array.isArray(mw.decisions) ? mw.decisions : [], this.userHome).filter((p): p is string => p !== undefined));
    } catch {
      // Unreadable: as pinned.
    }
    this.reload();
    if (now === JSON.stringify(paths)) this.check('decisions', paths, now);
    else if (this.state.configs?.decisions !== JSON.stringify(paths)) return each.map(() => undefined);
    return each.map((p) => {
      const pin = p === undefined ? undefined : this.state.files[`decisions:${p}`];
      return pin && pin.sha !== null ? pin.text : undefined;
    });
  }

  // The watcher's own command runs from now until the function's called
  // (or a minute, for the doorbell, which keeps running).
  ownRun(): () => void {
    const w: [number, number | undefined] = [this.now(), undefined];
    this.ownRuns = this.ownRuns.filter(([, e]) => e === undefined || e > this.now() - 10 * 60_000);
    this.ownRuns.push(w);
    return () => {
      if (w[1] === undefined) w[1] = this.now();
    };
  }

  // A Full access thread's tool call, as the CLI said it (before it runs),
  // and its result: one that names a pinned file or its folder is when a
  // change there is its. Checked again once it's done, so the change is
  // taken while that's known.
  fullCall(id: string, input: unknown, kind?: string): void {
    // Reading or searching changes nothing.
    if (kind === 'read' || kind === 'search' || kind === 'web' || kind === 'todo' || kind === 'image') return;
    let text: string;
    try {
      text = (typeof input === 'string' ? input : JSON.stringify(input) ?? '').slice(0, 200_000).toLowerCase();
    } catch {
      return;
    }
    // Names are written with `/` (`tb/mail`); on Windows a call says
    // `tb\mail`, doubled once JSON-quoted.
    if (path.sep === '\\') text = text.replace(/\\+/g, '/');
    if (!this.names().some((n) => text.includes(n))) return;
    const now = this.now();
    for (const [k, c] of this.fullCalls) if ((c.end ?? c.start) < now - FULL_CALL_MAX_MS) this.fullCalls.delete(k);
    this.fullCalls.set(id, { start: now, text });
  }

  fullResult(id: string): void {
    const c = this.fullCalls.get(id);
    if (!c || c.end !== undefined) return;
    c.end = this.now();
    try {
      this.refresh();
    } catch (e) {
      this.o.log?.warn('email watch: could not check its scripts after a Full access call', { error: String(e) });
    }
  }

  // The runner wrote `file` itself with `data` (the memory vault's global
  // rules): that's a change to take.
  // (`null`: it removed it.)
  vouch(file: string, data: string | Buffer | null): void {
    let real: string;
    try {
      real = fs.realpathSync.native(file);
    } catch {
      real = path.resolve(file);
    }
    // Only what it wrote last: an older one put back isn't the runner's.
    // (Fingerprinted as look() does, its mode too.)
    let x = '';
    try {
      x = fs.statSync(real).mode & 0o111 ? ':x' : '';
    } catch {
      // Gone: as written.
    }
    this.vouched.set(real, new Set([data === null ? 'gone' : sha256(data) + x]));
    try {
      this.decisions(mailDecisionFiles(this.o.home, this.userHome));
    } catch {
      // Taken at the next look.
    }
  }

  private refresh(): void {
    this.scripts();
    this.decisions(mailDecisionFiles(this.o.home, this.userHome));
  }

  // The lower-case names a Full access call can name a pinned file by: its
  // own, and for a script in a folder of them, the folder's and any file's
  // in it (a test run there, a copy into it). Never a folder above (`misc`,
  // `.claude`, `memory`), which ordinary calls name all the time.
  private namesFor(kind: 'scripts' | 'decisions', p: string, root: string): string[] {
    // A name long enough to mean the file (`fetch.py`, `memory.md`), or
    // with its folder's in front (`bin/mail`): never a bare short word.
    const named = (q: string) => (path.basename(q).length >= 5 ? path.basename(q) : `${path.basename(path.dirname(q))}/${path.basename(q)}`);
    const out = new Set([named(p)]);
    // And where it really is, by that name (a link to it named otherwise:
    // Gemini's fourth review).
    const real = this.state.files[`${kind}:${p}`]?.real;
    if (real) out.add(named(real));
    // Each script's folder it's in, whichever root's look this is (a
    // script named by itself is in its folder's too: Gemini's fourth
    // review), by its name or where it really is. Never a folder pinned
    // only so it isn't made (Codex's fifth review).
    const walk = new Set(this.state.walk);
    const folders = kind === 'scripts' ? [root, ...this.state.scripts].filter((r) => walk.has(r) && [p, real].some((q) => q !== undefined && q !== r && q.startsWith(r + path.sep))) : [];
    for (const r of new Set(folders)) {
      out.add(named(r));
      // The files straight in the folder (a test run of one), not deeper.
      for (const key of Object.keys(this.state.files)) {
        const q = key.slice('scripts:'.length);
        if (key.startsWith('scripts:') && path.dirname(q) === r) out.add(named(q));
      }
    }
    return [...out].filter((n) => n !== '__pycache__').map((n) => n.toLowerCase());
  }

  private names(): string[] {
    const out = new Set<string>();
    for (const key of Object.keys(this.state.files)) {
      const kind = key.slice(0, key.indexOf(':')) as 'scripts' | 'decisions';
      const p = key.slice(key.indexOf(':') + 1);
      const root = this.state[kind].find((r) => p === r || p.startsWith(r + path.sep)) ?? p;
      for (const n of this.namesFor(kind, p, root)) out.add(n);
    }
    return [...out];
  }

  private fullCovers(kind: 'scripts' | 'decisions', p: string, root: string, t: number): boolean {
    const now = this.now();
    const names = this.namesFor(kind, p, root);
    for (const c of this.fullCalls.values()) {
      // One whose result never came counts for an hour at most.
      const end = Math.min(c.end ?? now, c.start + FULL_CALL_MAX_MS);
      if (t < c.start - this.slack || t > end + this.slack) continue;
      for (const n of names) if (c.text.includes(n)) return true;
    }
    return false;
  }

  private ownCovers(t: number): boolean {
    const now = this.now();
    return this.ownRuns.some(([s, e]) => t >= s - this.slack && t <= Math.min(e ?? now, s + OWN_RUN_MS) + this.slack);
  }

  // Looks at each root (a file, or a folder and everything under it) and
  // takes what changed that it can vouch for. The files held back.
  private check(kind: 'scripts' | 'decisions', roots: string[], config: string, walk: string[] = []): string[] {
    this.reload();
    const held: string[] = [];
    let dirty = false;
    // Named anew (an upgrade, or the commands changed in runner.json, which
    // only Mike or a Full access thread can write): taken as they are.
    const fresh = this.state.configs?.[kind] !== config;
    if (fresh) {
      this.state[kind] = [];
      if (kind === 'scripts') this.state.walk = [];
      for (const key of Object.keys(this.state.files)) if (key.startsWith(`${kind}:`)) delete this.state.files[key];
      this.state.configs = { ...this.state.configs, [kind]: config };
      dirty = true;
    }
    const known = new Set(this.state[kind]);
    const walking = new Set(this.state.walk);
    for (const w of walk) {
      if (!walking.has(w)) {
        walking.add(w);
        this.state.walk = [...walking];
        dirty = true;
      }
    }
    const allRoots = new Set([...roots, ...this.state[kind]]);
    for (const root of allRoots) {
      const first = fresh && !known.has(root);
      if (!known.has(root)) {
        this.state[kind].push(root);
        known.add(root);
        dirty = true;
      }
      // The way to it as pinned, before this look moves it on: a file in it
      // is judged by what changed since then (Codex's third review).
      const rootWay = this.state.files[`${kind}:${root}`]?.way ?? {};
      const seen = look(root, this.state.files[`${kind}:${root}`], kind === 'decisions');
      let paths = [root];
      let isLink = false;
      try {
        isLink = fs.lstatSync(root).isSymbolicLink();
      } catch {
        // Not there.
      }
      // Only a script's own folder: never through a link root (where it
      // leads is its change), nor a folder pinned so it isn't made.
      if (kind === 'scripts' && seen.sha?.startsWith('dir:') && !isLink && walking.has(root)) {
        const got = under(root);
        if (got.cut && !this.cutWarned.has(root)) {
          this.cutWarned.add(root);
          this.o.log?.warn("email watch: a script's folder holds too many files to fingerprint them all; give the scripts a folder of their own", { folder: root, max: MAX_FILES });
        }
        paths.push(...got.files);
      }
      // Ones pinned under it that are gone now count too.
      const prefix = `${kind}:${root}${path.sep}`;
      for (const key of Object.keys(this.state.files)) if (key.startsWith(prefix)) paths.push(key.slice(kind.length + 1));
      paths = [...new Set(paths)];
      for (const p of paths) {
        const key = `${kind}:${p}`;
        const pin = this.state.files[key];
        const now = p === root ? seen : look(p, pin, kind === 'decisions');
        const keep = (): Pin => ({ sha: now.sha, ...(now.real ? { real: now.real } : {}), way: now.way, ...(now.sig ? { sig: now.sig } : {}), ...(now.text !== undefined ? { text: now.text } : {}) });
        // Never seen: a root named for the first time is taken as it is;
        // a new file in a pinned folder is a change from nothing, and
        // nothing still there is just noted.
        if (first || (!pin && now.sha === null)) {
          this.state.files[key] = keep();
          dirty = true;
          continue;
        }
        // Gone, and nothing held: forgotten (one made again is a change).
        if (pin && pin.sha === null && now.sha === null && !pin.held && p !== root) {
          delete this.state.files[key];
          dirty = true;
          continue;
        }
        if (pin && pin.sha === now.sha && pin.real === now.real) {
          // The same bytes: a way or a time that moved is just noted.
          if (pin.held || pin.sig !== now.sig || JSON.stringify(pin.way) !== JSON.stringify(now.way) || (now.text !== undefined && pin.text !== now.text)) {
            this.state.files[key] = keep();
            dirty = true;
          }
          continue;
        }
        // Changed: when. The file's own ctime (or its folder's, gone), and
        // each part of the way that's new since.
        // A file new in a pinned folder is judged by the folder's way, and
        // each part of its way under the folder that's new (a file or a
        // folder moved in keeps its old ctime; the rename that put it there
        // sets its folder's), and the folder it's in.
        const before = pin?.way ?? rootWay;
        const times = [now.ctime];
        let moved = false;
        for (const [q, id] of Object.entries(now.way)) {
          if (before[q] !== id) {
            moved = true;
            const t = ctimeOf(q);
            if (t !== undefined) times.push(t);
          }
        }
        // New, or reached another way (one renamed over it): the folder it's
        // in changed then too (Gemini's third review).
        if (!pin || moved) {
          const t = ctimeOf(path.dirname(p), true);
          if (t !== undefined) times.push(t);
        }
        const t = Math.max(...times);
        // Each time on its own: a later change beside it (its folder's)
        // doesn't stand for the file's own (Codex's second review). Held,
        // the first time it was held at.
        const covered = pin?.held && pin.held.sha === now.sha ? [pin.held.at] : times.filter((x) => this.o.restricted.covers(x));
        const since = covered.length ? Math.min(...covered) : t;
        // A removal once: one later isn't the runner's (Codex's fifth review).
        const was = pin?.real;
        const gone = now.sha === null && was !== undefined && Boolean(this.vouched.get(was)?.has('gone'));
        if (gone && was !== undefined) this.vouched.delete(was);
        const vouched = gone || (now.sha !== null && now.real !== undefined && Boolean(this.vouched.get(now.real)?.has(now.sha)));
        const cache = kind === 'scripts' && inCache(p);
        // A folder runs nothing itself: what's in it is judged (and a folder
        // put in another's place shows in each file's way). Not one put
        // where a file was, nor a decisions file's place (Gemini's third
        // review).
        let folder = kind === 'scripts' && now.sha?.startsWith('dir:') === true && !(pin?.sha && !pin.sha.startsWith('dir:'));
        // Never a link to a folder: where it leads is the change.
        try {
          if (folder && fs.lstatSync(p).isSymbolicLink()) folder = false;
        } catch {
          folder = false;
        }
        // The watcher's own run vouches only for a data file it found in a
        // folder, never one a command names (a config it sources).
        // Each covered time vouched for by one call or run, not just the
        // latest (a Full access save beside a file new before it: both
        // third reviews). One held is vouched for by a change to the file
        // itself made since (a touch), never its folder's.
        // (Later than its own time when held, not the earliest of the times
        // it was held for: Gemini's fourth review.)
        const each = (f: (x: number) => boolean) => (pin?.held && pin.held.sha === now.sha ? now.sha !== null && now.ctime > (pin.held.own ?? pin.held.at) && f(now.ctime) : covered.every(f));
        const ok = folder || vouched || !covered.length || each((x) => this.fullCovers(kind, p, root, x)) || (kind === 'scripts' && !cache && !allRoots.has(p) && each((x) => this.ownCovers(x)) && isData(p, now.buf));
        if (ok) {
          if (pin?.held) this.o.log?.info('email watch: a held change is vouched for now', { file: p });
          this.state.files[key] = keep();
          dirty = true;
          continue;
        }
        // A compiled copy (Python's own, as the watcher's command runs, or
        // one planted to match its source's header) isn't vouched for: it
        // goes, and Python compiles the source again (Gemini's review).
        if (cache && now.sha !== null && now.sha !== 'odd' && !now.sha.startsWith('dir:') && compiledCopyIn(p, root)) {
          try {
            fs.unlinkSync(p);
            delete this.state.files[key];
            dirty = true;
            continue;
          } catch {
            // Can't: held, as anything else.
          }
        }
        held.push(p);
        if (!pin?.held || pin.held.sha !== now.sha) {
          this.state.files[key] = { ...(pin ?? { sha: null }), held: { sha: now.sha, at: since, own: now.ctime } };
          dirty = true;
        }
        const note = `${key}:${now.sha}`;
        if (!this.warned.has(note)) {
          this.warned.add(note);
          this.o.log?.warn(kind === 'scripts' ? "email watch: a script changed while a thread below Full access was running; its commands don't run until that's vouched for" : 'email watch: a decisions file changed while a thread below Full access was running; the watcher reads it as it was before', { file: p, changedAt: new Date(since).toISOString() });
        }
      }
    }
    if (dirty) this.save();
    return held;
  }

  // What another runner (one finishing turns after a handover) saved
  // since: its pins are as good as these.
  private savedMtime: number | undefined;
  private reload(): void {
    let mtime: number | undefined;
    try {
      mtime = fs.statSync(this.file).mtimeMs;
    } catch {
      return;
    }
    if (mtime === this.savedMtime) return;
    this.savedMtime = mtime;
    const raw = readJsonSync<Partial<FileShape>>(this.file);
    if (!raw || typeof raw !== 'object' || !raw.files || typeof raw.files !== 'object') return;
    this.state = {
      version: 1,
      scripts: Array.isArray(raw.scripts) ? raw.scripts.filter((x) => typeof x === 'string') : [],
      decisions: Array.isArray(raw.decisions) ? raw.decisions.filter((x) => typeof x === 'string') : [],
      walk: Array.isArray(raw.walk) ? raw.walk.filter((x) => typeof x === 'string') : [],
      files: raw.files,
      ...(raw.configs && typeof raw.configs === 'object' ? { configs: raw.configs } : {}),
    };
  }

  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      atomicWriteFileSync(this.file, JSON.stringify(this.state) + '\n', 0o600);
      this.savedMtime = fs.statSync(this.file).mtimeMs;
    } catch (e) {
      this.o.log?.warn('email watch: could not save what its scripts were pinned at', { error: String(e) });
    }
  }
}

// The runner's one (main.ts); tool calls and the memory vault reach it here.
let current: MailPins | undefined;

export function mailPins(): MailPins | undefined {
  return current;
}

export function setMailPins(p: MailPins | undefined): MailPins | undefined {
  const was = current;
  current = p;
  return was;
}
