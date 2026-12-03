// The node:fs that patch trust reads files through (Daybreak 220).
//
// A trusted project patch runs in the runner's own process (patches.ts),
// and node:fs is one object shared by every module there, so a patch could
// put its own readFileSync or statSync on it and hand the trust code a
// script's old, approved bytes while the shell that runs the script opens
// the new ones. This module copies node:fs's functions when it's first
// imported, which is as the runner starts, before any patch is (main.ts
// imports it first), and the trust code (script-trust.ts, patch-trust.ts,
// module-scan.ts and their helpers) reads only through that copy. It also
// freezes node:path and the prototypes those reads hand back methods on
// (fs.Stats, fs.Dirent, crypto's Hash), so a patch can't change where a
// path leads, or what `isFile()` or `digest()` answer, either.
//
// What's left: a trusted patch still shares the rest of JavaScript with
// the runner (String, Array, Buffer), as a trusted patch's code is
// trusted (docs/protocol/trust-shared.md, "What a trusted patch shares").
import crypto from 'node:crypto';
import nodeFs from 'node:fs';
import type { Dirent, Mode, OpenMode, PathLike, Stats } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

type ReadFileArgs = Parameters<typeof nodeFs.readFileSync>;

const copy: Record<string, unknown> = {};
for (const [name, value] of Object.entries(nodeFs)) if (typeof value === 'function') copy[name] = value;

const nativeOpenSync = nodeFs.openSync;
const nativeReadFileSync = nodeFs.readFileSync;
const nativeReadSync = nodeFs.readSync;
const nativeReaddirSync = nodeFs.readdirSync;
const nativeLstatSync = nodeFs.lstatSync;
const nativeStatSync = nodeFs.statSync;
const getOwnDescriptor = Object.getOwnPropertyDescriptor;
const allocUnsafe = Buffer.allocUnsafe;
const concat = Buffer.concat;
const bufferCopy = Buffer.prototype.copy;
const apply = Reflect.apply;
const matchesGlob = path.matchesGlob;
const nativeJoin = path.join;
const nativeIsAbsolute = path.isAbsolute;
const nativeParse = path.parse;
const nativeFstatSync = nodeFs.fstatSync;
const nativeCloseSync = nodeFs.closeSync;
const nativeRealpathSync = nodeFs.realpathSync;
const nativeRealpathSyncNative = nodeFs.realpathSync.native;
const nativeRealpath = nodeFs.realpath;
const nativeRealpathNative = nodeFs.realpath.native;
const constants = Object.freeze({ ...nodeFs.constants });
const NONBLOCK = constants.O_NONBLOCK ?? 0;

// The trust code's hashes, through Node's one-shot crypto.hash, captured
// here: no Hash object, whose methods, native handle and the stream classes
// it inherits from a patch shares and could swap (Codex's and Gemini's
// reviews). `parts` are hashed one after another, as update() calls were.
const oneShotHash = crypto.hash;
const bufferFrom = Buffer.from;
export function digestOf(algorithm: 'sha256' | 'sha1', ...parts: (string | Uint8Array)[]): string {
  let data = parts[0]!;
  if (parts.length > 1) {
    const bytes: Uint8Array[] = [];
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i]!;
      bytes[i] = typeof p === 'string' ? bufferFrom(p, 'utf8') : p;
    }
    data = concat(bytes);
  }
  return oneShotHash(algorithm, data, 'hex');
}

// The prototypes the trust code calls methods on, and the classes that
// hold them, so none can be swapped for another either (Codex's review).
const freezeWithClass = (proto: object) => {
  Object.freeze(proto);
  const made = getOwnDescriptor(proto, 'constructor')?.value as unknown;
  if (typeof made === 'function' && made !== Object) Object.freeze(made);
};
for (const made of [nodeFs.Stats, nodeFs.Dirent]) {
  Object.freeze(made); // Stats.prototype has no constructor of its own
  for (let p: object | null = made.prototype as object; p && p !== Object.prototype; p = Object.getPrototypeOf(p) as object | null) freezeWithClass(p);
}
// node:path is plain functions that call each other through its exports
// (`relative` through `resolve`), and nothing sets anything on it, so it's
// frozen whole rather than copied.
for (const p of [path, path.posix, path.win32]) Object.freeze(p);

// While a look runs under noFifoReads (no-fifo-reads.ts): where it notes
// the first FIFO or socket a read met. Reads through this module open
// without waiting then, as node:fs's do.
export type FifoWatch = { special?: string };
let watching: FifoWatch | undefined;

// Starts (or with undefined, stops) watching; returns what was watched
// before, for nesting.
export function watchFifos(w: FifoWatch | undefined): FifoWatch | undefined {
  const was = watching;
  watching = w;
  return was;
}

// The open flags to read with, or undefined for flags that write.
function readFlags(flags: unknown): number | undefined {
  if (flags === undefined || flags === 'r' || flags === 'rs' || flags === 'sr') return constants.O_RDONLY;
  if (typeof flags === 'number' && (flags & 3) === constants.O_RDONLY) return flags;
  return undefined;
}

// Opens `p` to read without waiting, refusing a FIFO or socket (and noting
// it in `w`, so the look fails even when its code catches the error).
function openNoWait(w: FifoWatch, p: PathLike, mode?: Mode, flags: number = constants.O_RDONLY): number {
  const fd = nativeOpenSync(p, flags | NONBLOCK, mode);
  let isSpecial: boolean;
  try {
    const st = nativeFstatSync(fd);
    isSpecial = st.isFIFO() || st.isSocket();
  } catch (e) {
    nativeCloseSync(fd);
    throw e;
  }
  if (isSpecial) {
    nativeCloseSync(fd);
    w.special ??= String(p);
    throw new Error(`${String(p)} is a FIFO or socket`);
  }
  return fd;
}

// A whole file from an open descriptor. Not node:fs's readFileSync, which
// opens, reads and closes through node:fs's own exports, so a patch's
// openSync or readSync there would be what it read with.
function readAll(fd: number): Buffer {
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const buf = allocUnsafe(64 * 1024);
    const n = nativeReadSync(fd, buf, 0, buf.length, null);
    if (n === 0) break;
    // A short read is copied out with Buffer's own copy, captured: not
    // subarray, which a patch could put its own on Buffer for (the
    // verify-fix scan of Daybreak 220).
    let chunk = buf;
    if (n < buf.length) {
      chunk = allocUnsafe(n);
      apply(bufferCopy, buf, [chunk, 0, 0, n]);
    }
    chunks.push(chunk);
    total += n;
  }
  return concat(chunks, total);
}

// readFileSync's way of reading, opening a path with `open`.
function readWith(open: (p: PathLike, flags: number) => number, args: ReadFileArgs): string | Buffer {
  const [p, options] = args;
  const flag = typeof options === 'object' && options !== null ? options.flag : undefined;
  const encoding = typeof options === 'string' ? options : typeof options === 'object' && options !== null ? options.encoding : undefined;
  const flags = readFlags(flag);
  if (flags === undefined) return nativeReadFileSync(...args);
  if (typeof p === 'number') return decode(readAll(p), encoding);
  const fd = open(p as PathLike, flags);
  try {
    return decode(readAll(fd), encoding);
  } finally {
    nativeCloseSync(fd);
  }
}

function decode(b: Buffer, encoding: BufferEncoding | null | undefined): string | Buffer {
  return encoding ? b.toString(encoding) : b;
}

// openSync and readFileSync as a look under `w` has them.
export function guardedOpenSync(w: FifoWatch, p: PathLike, flags?: OpenMode, mode?: Mode): number {
  const read = readFlags(flags);
  return read !== undefined ? openNoWait(w, p, mode, read) : nativeOpenSync(p, flags!, mode);
}
export function guardedReadFileSync(w: FifoWatch, args: ReadFileArgs): string | Buffer {
  return readWith((p, flags) => openNoWait(w, p, undefined, flags), args);
}

copy.openSync = function openSync(p: PathLike, flags?: OpenMode, mode?: Mode): number {
  return watching ? guardedOpenSync(watching, p, flags, mode) : nativeOpenSync(p, flags!, mode);
};
copy.readFileSync = function readFileSync(...args: ReadFileArgs) {
  const w = watching;
  return readWith(w ? (p, flags) => openNoWait(w, p, undefined, flags) : (p, flags) => nativeOpenSync(p, flags), args);
};

// A folder's entries as Dirents. Node's readdirSync works out the type of
// an entry the disk doesn't name (DT_UNKNOWN: some network and FUSE disks)
// with node:fs's own exported lstatSync, and hands it back as a subclass
// that isn't frozen, so each entry is looked at here instead (Codex's
// reviews).
function direntsOf(dir: PathLike): Dirent[] {
  const parent = dir instanceof URL ? fileURLToPath(dir) : String(dir);
  return (nativeReaddirSync(dir) as string[]).flatMap((name) => {
    let st: Stats;
    try {
      st = nativeLstatSync(nativeJoin(parent, name));
    } catch {
      return []; // gone since the listing
    }
    return [Object.freeze({
      name, parentPath: parent, path: parent,
      isFile: () => st.isFile(), isDirectory: () => st.isDirectory(), isSymbolicLink: () => st.isSymbolicLink(),
      isFIFO: () => st.isFIFO(), isSocket: () => st.isSocket(), isBlockDevice: () => st.isBlockDevice(), isCharacterDevice: () => st.isCharacterDevice(),
    }) as unknown as Dirent];
  });
}
// Node's own Dirents, which name their type from the disk and are frozen
// above; one the disk didn't name is a subclass whose type came from
// node:fs's lstatSync, so the folder is looked at here instead.
const DIRENT = nodeFs.Dirent.prototype;
copy.readdirSync = function readdirSync(dir: PathLike, options?: unknown) {
  const withTypes = typeof options === 'object' && options !== null && (options as { withFileTypes?: boolean }).withFileTypes === true;
  if (!withTypes) return nativeReaddirSync(dir, options as never);
  const recursive = (options as { recursive?: boolean }).recursive === true;
  // Node's own only while node:fs's lstatSync is still Node's, so that no
  // code of a patch's runs in the middle of a check (Codex's fourth review).
  const d = getOwnDescriptor(nodeFs, 'lstatSync');
  if (d && 'value' in d && d.value === nativeLstatSync) {
    const got = nativeReaddirSync(dir, options as never) as unknown[];
    if (got.every((e) => Object.getPrototypeOf(e) === DIRENT)) return got;
  }
  if (recursive) throw new Error("a folder's entries can't be listed with their types here");
  return direntsOf(dir);
};

// A brace range's items, or undefined when `inner` isn't one (or is too
// big to be a real list of folders: it's then read as literal text).
function rangeOf(inner: string): string[] | undefined {
  const m = /^(-?\d+|[a-zA-Z])\.\.(-?\d+|[a-zA-Z])(?:\.\.(-?\d+))?$/.exec(inner);
  if (!m) return undefined;
  const [from, to] = [m[1]!, m[2]!];
  const numeric = /\d/.test(from);
  if (numeric !== /\d/.test(to)) return undefined;
  const a = numeric ? Number(from) : from.charCodeAt(0);
  const b = numeric ? Number(to) : to.charCodeAt(0);
  const step = Math.abs(Number(m[3] ?? 1)) || 1;
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || !Number.isSafeInteger(step) || Math.abs(b - a) / step > 1000) return undefined;
  // Padded when either end is written with a leading zero, to the longer.
  const width = numeric && (/^-?0\d/.test(from) || /^-?0\d/.test(to)) ? Math.max(from.length, to.length) : 0;
  const pad = (n: number) => (width ? (n < 0 ? '-' + String(-n).padStart(width - 1, '0') : String(n).padStart(width, '0')) : String(n));
  const items: string[] = [];
  const count = Math.floor(Math.abs(b - a) / step);
  for (let k = 0; k <= count; k++) {
    const n = a <= b ? a + k * step : a - k * step;
    items.push(numeric ? pad(n) : String.fromCharCode(n));
  }
  return items;
}

// Expands `{a,b}` in a glob into its alternatives (nested too), before it's
// split into parts: `{packages/a,packages/b}` spans folders.
function expandBraces(pattern: string, out: string[] = []): string[] {
  if (out.length > 1000) return out;
  let depth = 0;
  let open = -1;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '\\') i++;
    else if (c === '{') {
      if (depth++ === 0) open = i;
    } else if (c === '}' && depth > 0 && --depth === 0) {
      const inner = pattern.slice(open + 1, i);
      const alts: string[] = [];
      let d = 0;
      let from = 0;
      for (let j = 0; j < inner.length; j++) {
        const ch = inner[j];
        if (ch === '\\') j++;
        else if (ch === '{') d++;
        else if (ch === '}') d--;
        else if (ch === ',' && d === 0) {
          alts.push(inner.slice(from, j));
          from = j + 1;
        }
      }
      alts.push(inner.slice(from));
      // `{1..3}`, `{01..10}`, `{1..9..2}` and `{a..c}`, as globs and npm
      // take them; `{a}` with no comma is literal, as in a shell.
      if (alts.length < 2) {
        const range = rangeOf(inner);
        if (!range) continue;
        alts.splice(0, 1, ...range);
      }
      for (const alt of alts) expandBraces(pattern.slice(0, open) + alt + pattern.slice(i + 1), out);
      return out;
    }
  }
  out.push(pattern);
  return out;
}

// node:fs's globSync reads folders through node:fs's own exports too, so
// this is one of this module's: braces expanded, then each part of the
// pattern matched against a folder's names (path.matchesGlob), `**` any
// depth of folders below but never into node_modules or a dot folder, as
// npm's workspaces don't.
copy.globSync = function globSync(pattern: string, opts?: { cwd?: string }): string[] {
  const cwd = opts?.cwd ?? process.cwd();
  const out = new Set<string>();
  const at = (rel: string) => (nativeIsAbsolute(rel) ? rel : nativeJoin(cwd, rel));
  const names = (rel: string): Dirent[] => {
    try {
      return direntsOf(at(rel));
    } catch {
      return [];
    }
  };
  for (const one of expandBraces(pattern)) {
    const root = nativeIsAbsolute(one) ? nativeParse(one).root : '';
    // `packages/*/`: folders only, as node's glob has it.
    const foldersOnly = /[\\/]$/.test(one);
    const parts = one.slice(root.length).split(/[\\/]+/).filter((s) => s !== '' && s !== '.');
    const walk = (rel: string, i: number): void => {
      if (i === parts.length) {
        let st: Stats | undefined;
        try {
          st = nativeStatSync(at(rel || '.'));
        } catch {
          // not there
        }
        if (st && (!foldersOnly || st.isDirectory())) out.add(rel || '.');
        return;
      }
      const part = parts[i]!;
      if (part === '**') {
        walk(rel, i + 1);
        for (const e of names(rel || '.')) if (e.isDirectory() && e.name !== 'node_modules' && !e.name.startsWith('.')) walk(nativeJoin(rel, e.name), i);
      } else if (!/[*?[\]()!+@]/.test(part)) {
        walk(rel ? nativeJoin(rel, part) : part, i + 1);
      } else {
        for (const e of names(rel || '.')) if (matchesGlob(e.name, part)) walk(rel ? nativeJoin(rel, e.name) : e.name, i + 1);
      }
    };
    walk(root, 0);
  }
  return [...out];
};

// realpath's `.native` is a property of the function node:fs shares, so
// it's copied onto a function of this module's own.
copy.realpathSync = Object.freeze(Object.assign((p: PathLike, o?: unknown) => nativeRealpathSync(p, o as never), { native: nativeRealpathSyncNative }));
copy.realpath = Object.freeze(Object.assign((...a: unknown[]) => (nativeRealpath as (...x: unknown[]) => void)(...a), { native: nativeRealpathNative }));
copy.constants = constants;

// This module's own functions, with no stand-in: what a stand-in calls on.
export const natives = Object.freeze({ ...copy }) as unknown as typeof nodeFs;

// While a look is recorded (look-record.ts, a look taken ahead): its
// stand-ins for some of these, which note each path read and then call
// `natives`' own. node:fs's own exports are no longer what the trust code
// reads with, so the look-record's wrapping of them alone wouldn't see it.
type AnyFn = ((...args: never[]) => unknown) & { native?: AnyFn };
let standIns: Readonly<Record<string, AnyFn>> | undefined;
export function useStandIns(s: Readonly<Record<string, AnyFn>> | undefined): Readonly<Record<string, AnyFn>> | undefined {
  const was = standIns;
  standIns = s;
  return was;
}

const fs: Record<string, unknown> = {};
for (const [name, value] of Object.entries(copy)) {
  if (typeof value !== 'function') {
    fs[name] = value;
    continue;
  }
  const own = value as AnyFn;
  const front = function (this: unknown, ...args: unknown[]) {
    return apply(standIns?.[name] ?? own, undefined, args);
  };
  if (own.native) {
    const ownNative = own.native;
    Object.assign(front, { native: (...args: unknown[]) => apply(standIns?.[name]?.native ?? ownNative, undefined, args) });
  }
  fs[name] = Object.freeze(front);
}
export default Object.freeze(fs) as unknown as typeof nodeFs;
