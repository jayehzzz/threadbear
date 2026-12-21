// The bundle a moving thread travels in (docs/protocol/moves.md, "Moving a thread
// to another runner"): a flat archive of its files, gzipped, sealed to the
// new runner's key (secrets.ts sealBytes) and cut into chunks small enough
// for a runner key's uploads. Its own format rather than tar, so packing
// and unpacking are the same on macOS and Linux, and unpacking can refuse
// anything that isn't a plain file at a plain relative path.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import os from 'node:os';

const MAGIC = Buffer.from('TBMOVE1\n', 'utf8');
// A runner key's upload is at most 10 MB; a chunk leaves room.
const CHUNK_BYTES = 9 * 1024 * 1024;
// What a move may carry, sealed (convex/moves.ts MAX_MOVE_CHUNKS of them).
export const MAX_SEALED_BYTES = 100 * 1024 * 1024;
// Unpacked, at most this: a gzip that grows past it is refused.
export const MAX_UNPACKED_BYTES = 128 * 1024 * 1024;
export const MAX_ENTRIES = 4096;
export const MAX_FILE_BYTES = 64 * 1024 * 1024;
export const MAX_DIRECTORIES = 8192;
const MAX_HEADER_BYTES = 1024 * 1024;
const DISK_RESERVE_BYTES = 100 * 1024 * 1024;
const MAX_PATH = 1024;

export type PackEntry = { path: string; data: Buffer; mode?: number };

// A path in the archive: relative, forward slashes, no `..`, nothing empty.
export function safeEntryPath(p: string): boolean {
  if (!p || p.length > MAX_PATH || p.startsWith('/') || p.includes('\\') || p.includes('\0')) return false;
  return p.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..');
}

export function archive(entries: PackEntry[]): Buffer {
  const header = entries.map((e) => {
    if (!safeEntryPath(e.path)) throw new Error(`can't pack ${e.path}`);
    return { path: e.path, size: e.data.length, ...(e.mode !== undefined ? { mode: e.mode & 0o777 } : {}) };
  });
  const json = Buffer.from(JSON.stringify(header), 'utf8');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(json.length);
  return zlib.gzipSync(Buffer.concat([MAGIC, len, json, ...entries.map((e) => e.data)]));
}

// How big an archive of these entries is before it's gzipped: what
// unarchive's maxUnpacked is held to.
export function unpackedSize(entries: PackEntry[]): number {
  const header = Buffer.byteLength(JSON.stringify(entries.map((e) => ({ path: e.path, size: e.data.length, ...(e.mode !== undefined ? { mode: e.mode & 0o777 } : {}) }))));
  return MAGIC.length + 4 + header + entries.reduce((n, e) => n + e.data.length, 0);
}

// `maxUnpacked`: a box's save is held to less than a move (box-save.ts).
export function unarchive(packed: Buffer, opts: { maxUnpacked?: number } = {}): PackEntry[] {
  const fail = (why: string) => new Error(`The moved thread's bundle is damaged (${why}).`);
  let raw: Buffer;
  try {
    raw = zlib.gunzipSync(packed, { maxOutputLength: opts.maxUnpacked ?? MAX_UNPACKED_BYTES });
  } catch {
    throw fail('not a gzip, or too big');
  }
  if (raw.length < MAGIC.length + 4 || !raw.subarray(0, MAGIC.length).equals(MAGIC)) throw fail('not a move bundle');
  const len = raw.readUInt32BE(MAGIC.length);
  if (len > MAX_HEADER_BYTES || len > raw.length - MAGIC.length - 4) throw fail('bad header size');
  let header: unknown;
  try {
    header = JSON.parse(raw.subarray(MAGIC.length + 4, MAGIC.length + 4 + len).toString('utf8'));
  } catch {
    throw fail('no header');
  }
  if (!Array.isArray(header) || header.length > MAX_ENTRIES) throw fail('bad header');
  const out: PackEntry[] = [];
  const seen = new Set<string>();
  let at = MAGIC.length + 4 + len;
  for (const h of header as { path?: unknown; size?: unknown; mode?: unknown }[]) {
    if (typeof h?.path !== 'string' || !safeEntryPath(h.path) || seen.has(h.path)) throw fail('a bad path');
    if (!Number.isSafeInteger(h.size) || (h.size as number) < 0 || at + (h.size as number) > raw.length) throw fail('a bad size');
    seen.add(h.path);
    const mode = typeof h.mode === 'number' && Number.isInteger(h.mode) ? h.mode & 0o777 : undefined;
    out.push({ path: h.path, data: raw.subarray(at, at + (h.size as number)), ...(mode !== undefined ? { mode } : {}) });
    at += h.size as number;
  }
  if (at !== raw.length) throw fail('trailing bytes');
  checkEntries(out);
  return out;
}

function entryByteLimit(name: string): number {
  if (name === 'thread/thread.json') return 1024 * 1024;
  if (name === 'move.json' || name === 'schedules.json') return 512 * 1024;
  if (name === 'git/meta.json') return 64 * 1024;
  return MAX_FILE_BYTES;
}

/** Check JSON expansion before JSON.parse allocates its object graph. */
export function parseMoveJSON(data: Buffer, maxBytes = 1024 * 1024): unknown {
  if (data.length > maxBytes) throw new Error('The moved metadata is too big.');
  const text = data.toString('utf8');
  let quoted = false;
  let escaped = false;
  let depth = 0;
  let containers = 0;
  for (const char of text) {
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === '{' || char === '[') {
      if (++depth > 64 || ++containers > 10_000) throw new Error('The moved metadata is too complex.');
    } else if (char === '}' || char === ']') depth--;
  }
  return JSON.parse(text) as unknown;
}

/** Charge disk and inode use before creating any paths, including directory fan-out. */
export function checkEntries(entries: PackEntry[]): { bytes: number; directories: number } {
  if (entries.length > MAX_ENTRIES) throw new Error('The moved thread has too many files.');
  let bytes = 0;
  const dirs = new Set<string>();
  for (const e of entries) {
    if (!safeEntryPath(e.path)) throw new Error('The moved thread has a bad path.');
    if (e.data.length > entryByteLimit(e.path)) throw new Error('A moved file is too big.');
    bytes += e.data.length;
    if (bytes > MAX_UNPACKED_BYTES) throw new Error('The moved files are too big.');
    const parts = e.path.split('/');
    for (let i = 1; i < parts.length; i++) {
      dirs.add(parts.slice(0, i).join('/'));
      if (dirs.size > MAX_DIRECTORIES) throw new Error('The moved thread has too many folders.');
    }
  }
  return { bytes, directories: dirs.size };
}

function checkSpace(dir: string, bytes: number, inodes: number): void {
  const space = fs.statfsSync(dir);
  if (space.bavail * space.bsize < bytes + DISK_RESERVE_BYTES) throw new Error('There is not enough free disk space for the moved thread.');
  // Some filesystems report zero for inode counts because they allocate them dynamically.
  if (space.files > 0 && space.ffree < inodes + 128) throw new Error('There are not enough free file slots for the moved thread.');
}

/** The gzip stays on disk; only bounded file contents, not the whole archive, remain. */
export async function unarchiveFile(file: string): Promise<PackEntry[]> {
  const out: PackEntry[] = [];
  let total = 0;
  let pending: Buffer = Buffer.alloc(0);
  let header: { path: string; size: number; mode?: number }[] | undefined;
  let current: Buffer | undefined;
  let at = 0;
  let index = 0;
  const source = fs.createReadStream(file);
  const gunzip = zlib.createGunzip();
  source.on('error', (error) => gunzip.destroy(error));
  source.pipe(gunzip);
  try {
    for await (const value of gunzip) {
      const chunk = value as Buffer;
      total += chunk.length;
      if (total > MAX_UNPACKED_BYTES) throw new Error('The moved bundle expands too far.');
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      if (!header) {
        if (pending.length < MAGIC.length + 4) continue;
        if (!pending.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('The moved bundle has no header.');
        const len = pending.readUInt32BE(MAGIC.length);
        if (len > MAX_HEADER_BYTES) throw new Error('The moved bundle header is too big.');
        if (pending.length < MAGIC.length + 4 + len) continue;
        const parsed = JSON.parse(pending.subarray(MAGIC.length + 4, MAGIC.length + 4 + len).toString('utf8')) as { path: string; size: number; mode?: number }[];
        if (!Array.isArray(parsed) || parsed.length > MAX_ENTRIES) throw new Error('The moved bundle has too many files.');
        let bytes = MAGIC.length + 4 + len;
        const seen = new Set<string>();
        const dirs = new Set<string>();
        for (const h of parsed) {
          if (!h || typeof h.path !== 'string' || !safeEntryPath(h.path) || seen.has(h.path)) throw new Error('The moved bundle has a bad path.');
          if (!Number.isSafeInteger(h.size) || h.size < 0 || h.size > entryByteLimit(h.path)) throw new Error('The moved bundle has a bad file size.');
          bytes += h.size;
          if (bytes > MAX_UNPACKED_BYTES) throw new Error('The moved bundle expands too far.');
          seen.add(h.path);
          const parts = h.path.split('/');
          for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'));
          if (dirs.size > MAX_DIRECTORIES) throw new Error('The moved bundle has too many folders.');
        }

        header = parsed;
        pending = pending.subarray(MAGIC.length + 4 + len);
      }
      while (index < header.length) {
        const h = header[index]!;
        current ??= Buffer.alloc(h.size);
        const n = Math.min(current.length - at, pending.length);
        pending.copy(current, at, 0, n);
        at += n;
        pending = pending.subarray(n);
        if (at !== current.length) break;
        out.push({ path: h.path, data: current, ...(typeof h.mode === 'number' ? { mode: h.mode & 0o777 } : {}) });
        current = undefined;
        at = 0;
        index++;
      }
      if (index === header.length && pending.length) throw new Error('The moved bundle has trailing bytes.');
    }
    if (!header || index !== header.length || pending.length) throw new Error('The moved bundle is incomplete.');
    return out;
  } finally { source.destroy(); gunzip.destroy(); }
}

// Keep a burst of moves from multiplying the receiver's memory budget.
let receiving: Promise<void> = Promise.resolve();
export async function receiveMove(o: {
  urls: string[]; digest?: string;
  download: (url: string) => AsyncIterable<Uint8Array>;
  openFile: (sealed: string, plain: string) => Promise<void>;
  use?: (entries: PackEntry[]) => Promise<void>;
}): Promise<PackEntry[]> {
  const before = receiving;
  let release!: () => void;
  receiving = new Promise<void>((resolve) => { release = resolve; });
  await before;
  let dir: string | undefined;
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-move-receive-'));
    if (!o.urls.length || o.urls.length > 12) throw new Error('The moved bundle has too many chunks.');
    checkSpace(dir, 0, 2);
    const sealed = path.join(dir, 'sealed');
    const target = await fs.promises.open(sealed, 'wx', 0o600);
    const hash = crypto.createHash('sha256');
    let bytes = 0;
    try {
      for (const url of o.urls) {
        let chunkBytes = 0;
        for await (const part of o.download(url)) {
          bytes += part.byteLength;
          chunkBytes += part.byteLength;
          if (bytes > MAX_SEALED_BYTES || chunkBytes > 10 * 1024 * 1024) throw new Error('The moved bundle is too big.');
          hash.update(part);
          checkSpace(dir, part.byteLength, 2);
          await target.writeFile(part);
        }
      }
    } finally { await target.close(); }
    if (o.digest && hash.digest('hex') !== o.digest) throw new Error("The moved thread's bundle didn't arrive whole.");
    const plain = path.join(dir, 'plain');
    checkSpace(dir, bytes, 1);
    await o.openFile(sealed, plain);
    await fs.promises.unlink(sealed);
    const entries = await unarchiveFile(plain);
    if (o.use) { await o.use(entries); return []; }
    return entries;
  } finally {
    try { if (dir) await fs.promises.rm(dir, { recursive: true, force: true }); }
    finally { release(); }
  }
}

/**
 * Every plain file under `dir`, as entries under `prefix`. Symlinks and
 * anything else that isn't a file or folder are left out, and so are the
 * top-level names in `skip`.
 */
export function readTree(dir: string, prefix: string, skip: string[] = []): PackEntry[] {
  const out: PackEntry[] = [];
  const walk = (abs: string, rel: string, top: boolean) => {
    let names: fs.Dirent[];
    try {
      names = fs.readdirSync(abs, { withFileTypes: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw e;
    }
    for (const d of names.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (top && skip.includes(d.name)) continue;
      const a = path.join(abs, d.name);
      const r = rel ? `${rel}/${d.name}` : d.name;
      if (d.isDirectory()) walk(a, r, false);
      else if (d.isFile()) out.push({ path: `${prefix}/${r}`, data: fs.readFileSync(a), mode: fs.statSync(a).mode });
    }
  };
  walk(dir, '', true);
  return out;
}

/**
 * What readTree(dir, prefix, skip) would read, without reading it: how
 * many files, their bytes, and the header bytes their entries take (an
 * entry's JSON is its path and about 40 more). From lstat alone, so a
 * caller can refuse a tree too big before it allocates any of it.
 */
export function treeStats(dir: string, prefix: string, skip: string[] = []): { files: number; bytes: number; header: number } {
  const out = { files: 0, bytes: 0, header: 0 };
  const walk = (abs: string, rel: string, top: boolean) => {
    let names: fs.Dirent[];
    try {
      names = fs.readdirSync(abs, { withFileTypes: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw e;
    }
    for (const d of names) {
      if (top && skip.includes(d.name)) continue;
      const a = path.join(abs, d.name);
      const r = rel ? `${rel}/${d.name}` : d.name;
      if (d.isDirectory()) walk(a, r, false);
      else if (d.isFile()) {
        out.files++;
        out.bytes += fs.lstatSync(a).size;
        out.header += Buffer.byteLength(`${prefix}/${r}`) + 40;
      }
    }
  };
  walk(dir, '', true);
  return out;
}

/**
 * Writes the entries under `prefix` into `dir`, the prefix taken off.
 * Never writes through a symlink or outside `dir`; an existing file is
 * replaced. Returns how many it wrote.
 */
export function writeTree(entries: PackEntry[], prefix: string, dir: string): number {
  const budget = checkEntries(entries);
  const root = path.resolve(dir);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  checkSpace(root, budget.bytes, entries.length + budget.directories);
  let n = 0;
  for (const e of entries) {
    if (!e.path.startsWith(`${prefix}/`)) continue;
    const rel = e.path.slice(prefix.length + 1);
    if (!safeEntryPath(rel)) throw new Error(`can't unpack ${e.path}`);
    const dest = path.join(root, ...rel.split('/'));
    if (!dest.startsWith(root + path.sep)) throw new Error(`can't unpack ${e.path}`);
    // Each folder on the way must be a real folder of ours, not a link out.
    let at = root;
    for (const seg of rel.split('/').slice(0, -1)) {
      at = path.join(at, seg);
      const st = fs.lstatSync(at, { throwIfNoEntry: false });
      if (!st) fs.mkdirSync(at, { mode: 0o700 });
      else if (!st.isDirectory()) throw new Error(`can't unpack ${e.path}: ${seg} isn't a folder`);
    }
    const st = fs.lstatSync(dest, { throwIfNoEntry: false });
    if (st && !st.isFile()) throw new Error(`can't unpack ${e.path} over something that isn't a file`);
    fs.writeFileSync(dest, e.data, { mode: (e.mode ?? 0o600) & 0o777 });
    n++;
  }
  return n;
}

/** Write staging without blocking every other thread for the entire move. */
export async function writeTreeAsync(entries: PackEntry[], prefix: string, dir: string, onCreated?: (file: string, kind: 'file' | 'dir') => void): Promise<number> {
  const budget = checkEntries(entries);
  const root = path.resolve(dir);
  await fs.promises.mkdir(root, { recursive: true, mode: 0o700 });
  if (!(await fs.promises.lstat(root)).isDirectory()) throw new Error('The move staging root is not a plain folder.');
  checkSpace(root, budget.bytes, entries.length + budget.directories);
  let n = 0;
  for (const e of entries) {
    if (!e.path.startsWith(`${prefix}/`)) continue;
    const rel = e.path.slice(prefix.length + 1);
    if (!safeEntryPath(rel)) throw new Error('The moved file has a bad path.');
    let at = root;
    for (const seg of rel.split('/').slice(0, -1)) {
      at = path.join(at, seg);
      const st = await fs.promises.lstat(at).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
      });
      if (!st) {
        await fs.promises.mkdir(at, { mode: 0o700 });
        onCreated?.(at, 'dir');
      } else if (!st.isDirectory()) throw new Error('A moved folder is not a folder.');
    }
    const dest = path.join(root, ...rel.split('/'));
    const before = await fs.promises.lstat(dest).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    });
    if (before && !before.isFile()) throw new Error('A moved file is not a plain file.');
    // Shared destinations must never replace an existing file. Record only
    // what we created, so cancellation leaves other sessions alone.
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | (onCreated ? fs.constants.O_EXCL : fs.constants.O_TRUNC) | (fs.constants.O_NOFOLLOW ?? 0);
    const handle = await fs.promises.open(dest, flags, (e.mode ?? 0o600) & 0o777);
    try {
      onCreated?.(dest, 'file');
      if (!(await handle.stat()).isFile()) throw new Error('A moved file is not a file.');
      await handle.writeFile(e.data);
    } finally { await handle.close(); }
    n++;
  }
  return n;
}

export function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function chunks(buf: Buffer, size = CHUNK_BYTES): Buffer[] {
  const out: Buffer[] = [];
  for (let at = 0; at < buf.length; at += size) out.push(buf.subarray(at, at + size));
  return out.length ? out : [buf];
}

// What a move seals its bundle under (secrets.ts sealBytes), so a bundle
// opens only as the move it was made for.
export function sealInfo(moveId: string): string {
  return `threadbear move v1 ${moveId}`;
}

// The biggest entries, for saying what made a bundle too big.
export function biggest(entries: PackEntry[], n = 3): string {
  return [...entries]
    .sort((a, b) => b.data.length - a.data.length)
    .slice(0, n)
    .map((e) => `${e.path} (${Math.round(e.data.length / 1024 / 1024)} MB)`)
    .join(', ');
}
