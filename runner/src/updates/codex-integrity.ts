import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { MessageChannel, receiveMessageOnPort, Worker, type MessagePort } from 'node:worker_threads';
import { atomicWriteFileSync } from '../fsutil.ts';
import { spawnGateInstalled } from '../spawn-gate.ts';

// Where an install keeps the official archives it was extracted from, one
// per pin target (`launcher`, `darwin-arm64`, ...).
export const ARCHIVES = 'archives';
// Which node_modules folder each target's archive extracts into.
export function codexPackageDir(target: string): string {
  return path.join('@openai', target === 'launcher' ? 'codex' : `codex-${target}`);
}

function inventory(folder: string, prefix = ''): string[] {
  const result: string[] = [];
  for (const entry of fs.readdirSync(path.join(folder, prefix), { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) throw new Error('A managed Codex package contains a symlink');
    if (entry.isDirectory()) result.push(...inventory(folder, relative));
    else if (entry.isFile()) result.push(relative);
    else throw new Error('A managed Codex package contains a special file');
  }
  return result.sort();
}

function identityOf(stat: fs.BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

// A file changed close to when its read began can change again without its
// identity moving: Linux stamps times from a coarse clock (a few ms a tick,
// a second or two on some filesystems), so a same-size rewrite in that tick
// keeps size, mtime and ctime. Such a digest is good for the check that
// read it, never reused (git's "racily clean"). `started` is the wall
// clock before the read opened the file, so a slow read or a stall before
// it's kept can't make it look settled.
const RACY_NS = 2_000_000_000n;
function readStart(): bigint {
  return BigInt(Date.now()) * 1_000_000n;
}
function racy(stat: fs.BigIntStats, started: bigint): boolean {
  const changed = stat.ctimeNs > stat.mtimeNs ? stat.ctimeNs : stat.mtimeNs;
  return changed >= started - RACY_NS;
}

// How a file is opened to be hashed: never through a link, and never
// waiting on a FIFO (O_NONBLOCK lets its open return, and the fstat below
// refuses it). Windows has neither flag.
const OPEN_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
const CHUNK = 1024 * 1024;

// What a descriptor is, if it's one regular file with no other name; the
// identity is the descriptor's own, so a hash is kept for the very file read,
// whatever the path came to name meanwhile (a folder above it renamed).
function loneFile(stat: fs.BigIntStats, maxSize?: bigint): string {
  if (!stat.isFile() || stat.nlink !== 1n || (maxSize !== undefined && stat.size > maxSize)) throw new Error('Not a lone regular file');
  return identityOf(stat);
}

type FileDigest = { identity: string; hash: string; racy?: boolean };

// A file's SHA-256, a megabyte at a time, with the identity of what was read:
// the same before and after, or it changed while being read.
function digest(file: string): FileDigest {
  const started = readStart();
  const fd = fs.openSync(file, OPEN_FLAGS);
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    const identity = loneFile(stat, MAX_FILE_BYTES);
    const hash = crypto.createHash('sha256');
    const buffer = Buffer.allocUnsafe(CHUNK);
    // No further than its size: a file still growing has changed anyway.
    let left = Number(stat.size);
    let length: number;
    while (left > 0 && (length = fs.readSync(fd, buffer, 0, Math.min(buffer.length, left), null)) > 0) {
      hash.update(buffer.subarray(0, length));
      left -= length;
    }
    if (loneFile(fs.fstatSync(fd, { bigint: true }), MAX_FILE_BYTES) !== identity) throw new Error('A file changed while it was read');
    return { identity, hash: hash.digest('hex'), racy: racy(stat, started) };
  } finally { fs.closeSync(fd); }
}

// The same without holding this thread: one megabyte, then whatever else
// is waiting. `stopped` ends it early (it then throws).
async function digestAsync(file: string, stopped: () => boolean = () => false): Promise<FileDigest> {
  const started = readStart();
  const fh = await fs.promises.open(file, OPEN_FLAGS);
  try {
    const stat = await fh.stat({ bigint: true });
    const identity = loneFile(stat, MAX_FILE_BYTES);
    const hash = crypto.createHash('sha256');
    const buffer = Buffer.allocUnsafe(CHUNK);
    let left = Number(stat.size);
    while (left > 0) {
      if (stopped()) throw new Error('Stopped');
      const { bytesRead } = await fh.read(buffer, 0, Math.min(buffer.length, left), null);
      if (!bytesRead) break;
      hash.update(buffer.subarray(0, bytesRead));
      left -= bytesRead;
    }
    if (loneFile(await fh.stat({ bigint: true }), MAX_FILE_BYTES) !== identity) throw new Error('A file changed while it was read');
    return { identity, hash: hash.digest('hex'), racy: racy(stat, started) };
  } finally { await fh.close(); }
}

// An archive's regular files by path below its first component (what
// `tar --strip-components=1` extracts), with their SHA-256, worked out from
// the tar bytes a piece at a time. Anything but files and folders (links,
// devices) or a path that climbs out rejects the archive, as extracting it
// would. Only a header and the entry being hashed are held, never the
// archive: Codex's darwin-arm64 one is 160 MB gzipped and 400 MB of tar, and
// holding all of it (with gunzipSync's chunks besides) took the runner past
// 1 GB at every start (ADEMark tb-A-4, 1 Dec 2026).
export class TarDigests {
  private files = new Map<string, string>();
  private header = Buffer.alloc(512);
  private headerHave = 0;
  // The entry being read: its body still to come, the padding after it,
  // and what's done with the body (hashed, or kept when it's a pax or GNU
  // long-name record, which are small).
  private bodyLeft = 0;
  private padLeft = 0;
  private hash?: crypto.Hash;
  private name = '';
  private meta?: { type: string; parts: Buffer[] };
  private longPath?: string;
  private paxSize?: number;
  private done = false;
  private total = 0;
  private nameBytes = 0;

  push(chunk: Buffer): void {
    this.total += chunk.length;
    if (this.total > MAX_TAR_BYTES) throw new Error('A Codex archive is too big');
    let off = 0;
    while (off < chunk.length && !this.done) {
      if (this.bodyLeft > 0) {
        const n = Math.min(this.bodyLeft, chunk.length - off);
        const piece = chunk.subarray(off, off + n);
        if (this.hash) this.hash.update(piece);
        else if (this.meta) this.meta.parts.push(Buffer.from(piece));
        this.bodyLeft -= n;
        off += n;
        if (this.bodyLeft === 0) this.entryDone();
      } else if (this.padLeft > 0) {
        const n = Math.min(this.padLeft, chunk.length - off);
        this.padLeft -= n;
        off += n;
      } else {
        const n = Math.min(512 - this.headerHave, chunk.length - off);
        chunk.copy(this.header, this.headerHave, off, off + n);
        this.headerHave += n;
        off += n;
        if (this.headerHave === 512) {
          this.headerHave = 0;
          this.startEntry(this.header);
        }
      }
    }
  }

  // The digests, once the whole archive has gone through push. Bytes after
  // the last whole header (none, in a real one) are left, as tar leaves them.
  end(): Map<string, string> {
    if (!this.done && (this.bodyLeft > 0 || this.hash || this.meta)) throw new Error('Truncated tar archive');
    return this.files;
  }

  private startEntry(h: Buffer): void {
    if (h.every((b) => b === 0)) {
      this.done = true;
      return;
    }
    const field = (a: number, b: number) => { const t = h.subarray(a, b).toString('utf8'); const z = t.indexOf('\0'); return z < 0 ? t : t.slice(0, z); };
    const sizeText = field(124, 136).trim();
    if (!/^[0-7]*$/.test(sizeText)) throw new Error('Unsupported tar entry size');
    const size = sizeText ? parseInt(sizeText, 8) : 0;
    const type = h[156] === 0 ? '0' : String.fromCharCode(h[156]!);
    let name = field(0, 100);
    // POSIX ustar ("ustar\0") keeps a name prefix at 345; GNU's "ustar  "
    // header keeps times there instead.
    const prefix = h.subarray(257, 263).toString('latin1') === 'ustar\0' ? field(345, 500) : '';
    if (prefix) name = `${prefix}/${name}`;
    const length = this.paxSize ?? size;
    this.paxSize = undefined;
    this.bodyLeft = length;
    this.padLeft = Math.ceil(length / 512) * 512 - length;
    if (type === 'x' || type === 'L') {
      if (length > MAX_META_BYTES) throw new Error('A Codex archive has an oversized header record');
      this.meta = { type, parts: [] };
    } else if (type !== 'g') {
      const full = this.longPath ?? name;
      this.longPath = undefined;
      if (type !== '5') {
        if (type !== '0' && type !== '7') throw new Error(`A Codex archive contains a ${type} entry`);
        const parts = full.split('/').filter((p) => p && p !== '.');
        if (parts.length < 2 || parts.some((p) => p === '..' || p.includes('\\'))) throw new Error('A Codex archive entry escapes its package');
        this.name = parts.slice(1).join('/');
        // A real archive has dozens of files with short names; a planted one
        // could otherwise fill memory with names alone, before its pin fails.
        const bytes = Buffer.byteLength(this.name);
        this.nameBytes += bytes;
        if (bytes > MAX_NAME_BYTES || this.nameBytes > MAX_NAMES_BYTES || this.files.size >= MAX_FILES) throw new Error('A Codex archive has too many files or too long a name');
        this.hash = crypto.createHash('sha256');
      }
    }
    if (length === 0) this.entryDone();
  }

  private entryDone(): void {
    if (this.hash) {
      this.files.set(this.name, this.hash.digest('hex'));
      this.hash = undefined;
    } else if (this.meta) {
      const body = Buffer.concat(this.meta.parts);
      if (this.meta.type === 'x') {
        for (const m of body.toString('utf8').matchAll(/^\d+ (path|size)=(.*)$/gm)) {
          if (m[1] === 'path') this.longPath = m[2];
          else if (/^\d+$/.test(m[2]!)) this.paxSize = Number(m[2]);
          else throw new Error('Unsupported tar entry size');
        }
      } else {
        const z = body.indexOf(0);
        this.longPath = (z < 0 ? body : body.subarray(0, z)).toString('utf8');
      }
      this.meta = undefined;
    }
  }
}

// The most tar an archive may unpack to, as gunzipSync's limit was; and the
// most a pax or long-name record may hold.
const MAX_TAR_BYTES = 1024 * 1024 * 1024;
const MAX_META_BYTES = 1024 * 1024;
const MAX_NAME_BYTES = 4096;
const MAX_FILES = 100_000;
// All its names together (Codex's come to a few kilobytes).
const MAX_NAMES_BYTES = 4 * 1024 * 1024;
// The biggest installed file hashed (Codex's binary is 300 MB): a file grown
// past it, or while it's read, isn't read to its end.
const MAX_FILE_BYTES = BigInt(MAX_TAR_BYTES);
// The biggest archive read at all (Codex's largest is 160 MB).
const MAX_ARCHIVE_BYTES = 256n * 1024n * 1024n;

// A gzipped tarball held whole: for the small ones tests make. A real
// archive goes through digestArchive, which streams it.
export function archiveFileDigests(gz: Buffer): Map<string, string> {
  const tar = new TarDigests();
  tar.push(zlib.gunzipSync(gz, { maxOutputLength: MAX_TAR_BYTES }));
  return tar.end();
}

export type ArchiveDigests = { identity: string; hash: string; files: Map<string, string>; racy?: boolean };

export function archiveAlgorithm(pin: string): 'sha256' | 'sha512' {
  return pin.length === 128 ? 'sha512' : 'sha256';
}

// An archive file's own digest and its files', read a megabyte at a time
// through one descriptor, with that descriptor's identity.
export async function digestArchive(file: string, algorithm: 'sha256' | 'sha512' = 'sha256'): Promise<ArchiveDigests> {
  const started = readStart();
  const fh = await fs.promises.open(file, OPEN_FLAGS);
  try {
    const stat = await fh.stat({ bigint: true });
    const identity = loneFile(stat, MAX_ARCHIVE_BYTES);
    const hash = crypto.createHash(algorithm);
    const tar = new TarDigests();
    await pipeline(
      fh.createReadStream({ highWaterMark: CHUNK, autoClose: false, start: 0 }),
      new Transform({ transform(chunk: Buffer, _enc, cb) { hash.update(chunk); cb(null, chunk); } }),
      zlib.createGunzip({ chunkSize: 256 * 1024 }),
      new Writable({ write(chunk: Buffer, _enc, cb) { try { tar.push(chunk); cb(); } catch (e) { cb(e as Error); } } }),
    );
    if (loneFile(await fh.stat({ bigint: true }), MAX_ARCHIVE_BYTES) !== identity) throw new Error('A Codex archive changed while it was read');
    return { identity, hash: hash.digest('hex'), files: tar.end(), racy: racy(stat, started) };
  } finally { await fh.close(); }
}

// Everything a check of a copy reads, read without holding the thread
// that asked: each archive, and, when they all match their pins and the
// installed files are exactly the ones they name, those files. Each is
// given with the identity of the file read; one that couldn't be read is
// left out, for check() to refuse.
export type CopyLook = { archives: [string, ArchiveDigests][]; files: [string, FileDigest][] };
export async function lookAtCopy(folder: string, pins: Record<string, string>, stopped: () => boolean = () => false): Promise<CopyLook> {
  const look: CopyLook = { archives: [], files: [] };
  const expected: string[] = [];
  const root = path.join(folder, 'node_modules');
  try {
    for (const dir of [folder, root]) if (!fs.lstatSync(dir).isDirectory()) return look;
  } catch {
    return look;
  }
  let pinned = true;
  for (const [target, pin] of Object.entries(pins)) {
    const file = path.join(folder, ARCHIVES, `${target}.tgz`);
    let a: ArchiveDigests;
    try {
      a = await digestArchive(file, archiveAlgorithm(pin));
    } catch {
      pinned = false;
      continue;
    }
    if (a.hash !== pin) {
      // check() refuses it on its hash; its names needn't cross over.
      look.archives.push([file, { ...a, files: new Map() }]);
      pinned = false;
      continue;
    }
    look.archives.push([file, a]);
    const dir = codexPackageDir(target).split(path.sep).join('/');
    for (const rel of a.files.keys()) expected.push(`${dir}/${rel}`);
  }
  try {
    if (!pinned || JSON.stringify(inventory(root)) !== JSON.stringify(expected.sort())) return look;
  } catch {
    return look;
  }
  for (const rel of expected) {
    if (stopped()) break;
    const name = path.join(root, rel);
    try {
      look.files.push([name, await digestAsync(name, stopped)]);
    } catch {
      // check() says what's wrong.
    }
  }
  return look;
}

// The look, on a worker thread (codex-archive-worker.ts), so a check that
// must answer at once can wait for it (Atomics.wait) while it reads, rather
// than read the archives here. The worker lets the waiting thread go however
// it ends (its error and exit events can't reach a thread that's waiting);
// a look that hasn't finished in LOOK_TIMEOUT_MS (a hung disk; a real one
// takes 2-3 s) counts as a failed check. A start waits for its looks, all at
// once, so this stays well inside launch.mjs's 90 s.
const LOOK_TIMEOUT_MS = 30_000;
// A cloud runner's disk: about 600 MB at 16 MB a second, and no launch.mjs waiting on it.
const SLOW_LOOK_TIMEOUT_MS = 120_000;
type Job = { flag: Int32Array; port: MessagePort; worker: Worker; done: Promise<CopyLook>; result?: CopyLook | Error; end: (e: Error) => void };
export function startJob(folder: string, pins: Record<string, string>): Job {
  // Box mode's gate (spawn-gate.ts) holds the main thread's processes only.
  // A look starts none, but no worker runs there (CodexIntegrity reads in
  // this thread instead).
  if (spawnGateInstalled()) throw new Error("No Codex check worker in box mode: a worker's processes would get round its spawn gate.");
  const flag = new Int32Array(new SharedArrayBuffer(4));
  const { port1, port2 } = new MessageChannel();
  let worker: Worker;
  try {
    worker = new Worker(new URL('./codex-archive-worker.ts', import.meta.url), { workerData: { folder, pins, flag, port: port2 }, transferList: [port2], execArgv: [] });
  } catch (e) {
    port1.close();
    port2.close();
    throw e;
  }
  worker.unref();
  const job: Job = { flag, port: port1, worker, done: undefined as unknown as Promise<CopyLook>, end: () => {} };
  job.done = new Promise<CopyLook>((resolve, reject) => {
    let settled = false;
    const settle = (m?: WorkerReply | Error) => {
      if (job.result === undefined) job.result = m instanceof Error ? m : m ? fromReply(m) : new Error('the Codex check stopped');
      if (settled) return;
      settled = true;
      void worker.terminate();
      port1.close();
      if (job.result instanceof Error) reject(job.result);
      else resolve(job.result);
    };
    // Given up on (stopped, or too slow): settled now, whether or not the
    // worker ever comes back from a hung read.
    job.end = (e) => settle(e);
    port1.once('message', (m: WorkerReply) => settle(m));
    worker.once('error', (e: Error) => settle({ ok: false, error: e.message }));
    // Its answer may still be on the port when it's gone.
    worker.once('exit', () => settle(settled || job.result !== undefined ? undefined : (receiveMessageOnPort(port1)?.message as WorkerReply | undefined)));
  });
  // Nobody may be waiting on it (a sync check took the answer).
  job.done.catch(() => {});
  return job;
}
export type WorkerReply = { ok: true; look: { archives: [string, { identity: string; hash: string; files: [string, string][]; racy?: boolean }][]; files: [string, FileDigest][] } } | { ok: false; error: string };
export function toReply(look: CopyLook): WorkerReply {
  return { ok: true, look: { archives: look.archives.map(([f, a]) => [f, { identity: a.identity, hash: a.hash, files: [...a.files], racy: a.racy }]), files: look.files } };
}
function fromReply(m: WorkerReply): CopyLook | Error {
  if (!m.ok) return new Error(m.error);
  return { archives: m.look.archives.map(([f, a]) => [f, { identity: a.identity, hash: a.hash, files: new Map(a.files), racy: a.racy }]), files: m.look.files };
}
// What a `remember` file holds, or nothing unless all of it has the right
// shape: a digest missing from it would otherwise be compared as if it were one.
const MAX_REMEMBERED_BYTES = 16n * 1024n * 1024n;
function readRemembered(file: string): CopyLook | undefined {
  const sha = (h: unknown) => typeof h === 'string' && /^([0-9a-f]{64}|[0-9a-f]{128})$/.test(h);
  const pairs = (v: unknown, ok: (second: never) => boolean) => Array.isArray(v) && v.every((p) => Array.isArray(p) && p.length === 2 && typeof p[0] === 'string' && ok(p[1] as never));
  type Kept = { identity?: unknown; hash?: unknown; racy?: unknown; files?: unknown };
  const read = (d: Kept | null) => !!d && typeof d.identity === 'string' && sha(d.hash) && !d.racy;
  try {
    // Opened as the others are, so a pipe in its place never holds the start up.
    const fd = fs.openSync(file, OPEN_FLAGS);
    let m: WorkerReply;
    try {
      loneFile(fs.fstatSync(fd, { bigint: true }), MAX_REMEMBERED_BYTES);
      m = JSON.parse(fs.readFileSync(fd, 'utf8')) as WorkerReply;
    } finally { fs.closeSync(fd); }
    if (!m.ok || !pairs(m.look.files, read) || !pairs(m.look.archives, (a: Kept) => read(a) && pairs(a.files, sha))) return undefined;
    const look = fromReply(m);
    return look instanceof Error ? undefined : look;
  } catch {
    return undefined;
  }
}
const TIMED_OUT = 'Looking at a Codex copy took too long';
function waitForJob(job: Job, timeoutMs: number): CopyLook {
  if (job.result === undefined) {
    if (Atomics.wait(job.flag, 0, 0, timeoutMs) === 'timed-out') {
      job.end(new Error(TIMED_OUT));
    } else {
      const m = receiveMessageOnPort(job.port);
      if (job.result === undefined) job.result = m ? fromReply(m.message as WorkerReply) : new Error('the Codex check said nothing');
    }
  }
  const result = job.result as CopyLook | Error;
  if (result instanceof Error) throw result;
  return result;
}

// A cached install is trusted only when every file under node_modules is
// exactly what the archives it keeps say, and each archive matches the
// release digest pinned in this runner's own code. Nothing here is a secret
// a same-user process could read and use to vouch for altered bytes (r5).
// Hashes are re-taken only when a file's inode/size/mtime/ctime changes.
export class CodexIntegrity {
  // Each kept with the identity of the file as it was read (its
  // descriptor's), and used only while the path names a file with that one.
  private measured = new Map<string, FileDigest>();
  private archives = new Map<string, ArchiveDigests>();
  // Looks under way on a worker, by copy (its folder and its archives as
  // they are now): prepare's and a check's wait share one.
  private jobs = new Map<string, Job>();
  // Copies whose look hung and whose worker hasn't ended since: not waited
  // on again. A copy put in their place (a reinstall) is another key.
  private hung = new Map<string, Job>();
  private stopped = false;
  private remember?: string;
  private lookMs: number;
  // Something was read since what's remembered was last written.
  private unsaved = false;

  /**
   * `remember`: a file to keep what was read in, for a personal cloud runner
   * (docs/cloud-runner.md): it starts again for every message after a sleep,
   * and its disk reads 16 MB a second, so a look takes over half a minute.
   * What's kept is used as if this process had read it, only for a file
   * whose identity hasn't moved. Something running as the runner's user
   * could write the file, but there it could as well change the release it
   * starts from, on the same disk, which nothing checks. Nowhere else.
   */
  constructor(o: { remember?: string } = {}) {
    this.remember = o.remember;
    this.lookMs = o.remember ? SLOW_LOOK_TIMEOUT_MS : LOOK_TIMEOUT_MS;
    if (!o.remember) return;
    // None yet, or not one: everything is read.
    const kept = readRemembered(o.remember);
    if (kept) this.take(kept);
    this.unsaved = false;
  }

  // Whether what was read of `file` still holds: not a racy one, which is
  // only good for the check that read it, nor one for a file that has changed or gone.
  private holds(file: string, d: { identity: string; racy?: boolean } | undefined): boolean {
    try {
      return !!d && !d.racy && identityOf(fs.lstatSync(file, { bigint: true })) === d.identity;
    } catch {
      return false;
    }
  }

  // Whether everything a check of this copy needs has been read already, and nothing of it has changed since.
  private hasRead(folder: string, pins: Record<string, string>): boolean {
    return Object.entries(pins).every(([target, pin]) => {
      const file = path.join(folder, ARCHIVES, `${target}.tgz`);
      const archive = this.archives.get(file);
      return archive?.hash.length === pin.length && this.holds(file, archive) && [...archive.files.keys()].every((rel) => {
        const name = path.join(folder, 'node_modules', codexPackageDir(target), rel);
        return this.holds(name, this.measured.get(name));
      });
    });
  }

  private save(): void {
    if (!this.remember || !this.unsaved) return;
    const still = ([file, d]: [string, { identity: string; racy?: boolean }]) => this.holds(file, d);
    // Nor an archive that didn't match its pin, which was read without its
    // files: a later release may put the pin right.
    try {
      atomicWriteFileSync(this.remember, JSON.stringify(toReply({ archives: [...this.archives].filter((a) => a[1].files.size > 0 && still(a)), files: [...this.measured].filter(still) })));
      this.unsaved = false;
    } catch {
      // Read again next time.
    }
  }

  private archiveStat(file: string): string {
    const stat = fs.lstatSync(file, { bigint: true });
    if (stat.isSymbolicLink()) throw new Error('Bad archive');
    return loneFile(stat, MAX_ARCHIVE_BYTES);
  }

  private copyKey(folder: string, pins: Record<string, string>): string {
    const ids = Object.keys(pins).map((target) => {
      try {
        return this.archiveStat(path.join(folder, ARCHIVES, `${target}.tgz`));
      } catch {
        return '-';
      }
    });
    return JSON.stringify([folder, ...ids]);
  }

  private job(key: string, folder: string, pins: Record<string, string>): Job {
    if (this.hung.has(key)) throw new Error('Looking at this Codex copy hung before');
    const running = this.jobs.get(key);
    if (running && running.result === undefined) return running;
    const made = startJob(folder, pins);
    this.jobs.set(key, made);
    const forget = () => {
      if (this.jobs.get(key) === made) this.jobs.delete(key);
    };
    made.done.then((look) => this.take(look), () => {}).finally(forget).catch(() => {});
    // A worker that comes back from a hung read frees its copy to be looked
    // at again.
    made.worker.once('exit', () => {
      if (this.hung.get(key) === made) this.hung.delete(key);
    });
    return made;
  }

  private gaveUp(key: string, job: Job): void {
    this.hung.set(key, job);
    job.end(new Error(TIMED_OUT));
    if (this.jobs.get(key) === job) this.jobs.delete(key);
  }

  private take(look: CopyLook): void {
    for (const [file, a] of look.archives) this.archives.set(file, a);
    for (const [name, d] of look.files) this.measured.set(name, d);
    this.unsaved = true;
  }

  // The archive at `file` now, if it's one a look has read; else a look at
  // the copy, waited for here.
  private archive(folder: string, pins: Record<string, string>, file: string): ArchiveDigests {
    const identity = this.archiveStat(file);
    const pin = pins[path.basename(file, '.tgz')];
    const known = this.archives.get(file);
    // Read again for a pin of the other kind (SHA-512 from npm's provenance,
    // SHA-256 once a release of the runner pins that version).
    if (known?.identity === identity && !known.racy && known.hash.length === pin.length) return known;
    if (spawnGateInstalled()) return this.readHere(file, identity, pin);
    const key = this.copyKey(folder, pins);
    // A look already under way (prepare's) may have read the archive before
    // this check began: a racy read from it gets one look of this check's own.
    for (let attempt = 0; ; attempt++) {
      const running = this.jobs.get(key);
      const job = this.job(key, folder, pins);
      const joined = job === running;
      let look: CopyLook;
      try {
        look = waitForJob(job, this.lookMs);
        this.take(look);
      } catch (e) {
        if ((e as Error).message === TIMED_OUT) this.gaveUp(key, job);
        throw e;
      } finally {
        // Answered: the next look at this copy reads it again.
        if (this.jobs.get(key) === job) this.jobs.delete(key);
      }
      // From this look only: an archive it couldn't read isn't answered by
      // an older (racy) read of it.
      const read = look.archives.find(([name]) => name === file)?.[1];
      if (read?.identity !== identity) throw new Error('A Codex archive changed while it was read');
      if (read.racy && joined && attempt === 0) continue;
      return read;
    }
  }

  // Box mode, where no worker runs: the archive read whole here, as before
  // the worker (a few hundred MB for a moment), only when the read-ahead
  // hasn't read it (a copy just installed).
  private readHere(file: string, identity: string, pin: string): ArchiveDigests {
    const started = readStart();
    const fd = fs.openSync(file, OPEN_FLAGS);
    let read: ArchiveDigests;
    try {
      const stat = fs.fstatSync(fd, { bigint: true });
      const at = loneFile(stat, MAX_ARCHIVE_BYTES);
      const gz = fs.readFileSync(fd);
      if (loneFile(fs.fstatSync(fd, { bigint: true }), MAX_ARCHIVE_BYTES) !== at) throw new Error('A Codex archive changed while it was read');
      read = { identity: at, hash: crypto.createHash(archiveAlgorithm(pin)).update(gz).digest('hex'), files: archiveFileDigests(gz), racy: racy(stat, started) };
    } finally { fs.closeSync(fd); }
    this.archives.set(file, read);
    if (read.identity !== identity) throw new Error('A Codex archive changed while it was read');
    return read;
  }

  // Reads what `check` will need without holding this thread up, so the
  // first check after a start (the first Codex process) doesn't wait
  // seconds for it. Never fails, and reads nothing a check wouldn't.
  async prepare(folder: string, pins: Record<string, string> | undefined): Promise<void> {
    if (this.stopped || !pins || !Object.keys(pins).length) return;
    try {
      if (this.remember && this.hasRead(folder, pins)) return;
      const key = this.copyKey(folder, pins);
      if (this.hung.has(key)) return;
      // Box mode: the same look, streamed, in this thread.
      const job = spawnGateInstalled() ? undefined : this.job(key, folder, pins);
      const done = job ? job.done : lookAtCopy(folder, pins, () => this.stopped);
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<'late'>((resolve) => {
        timer = setTimeout(() => resolve('late'), this.lookMs);
        timer.unref();
      });
      const look = await Promise.race([done, late]).finally(() => clearTimeout(timer));
      if (look !== 'late') {
        this.take(look);
        this.save();
      } else if (job) this.gaveUp(key, job);
    } catch {
      // check() says what's wrong, if anything is.
    }
  }

  // No more reading ahead (the runner is stopping or handing over); checks
  // still work.
  stop(): void {
    this.stopped = true;
    for (const [key, job] of this.jobs) {
      this.jobs.delete(key);
      job.end(new Error('the Codex check stopped'));
    }
  }

  // pins: the target -> archive digest map for this version and platform.
  check(folder: string, pins: Record<string, string> | undefined): boolean {
    try {
      if (!pins || !Object.keys(pins).length) return false;
      if (!fs.lstatSync(folder).isDirectory() || fs.lstatSync(folder).isSymbolicLink()) return false;
      const root = path.join(folder, 'node_modules');
      if (!fs.lstatSync(root).isDirectory() || fs.lstatSync(root).isSymbolicLink()) return false;
      const expected = new Map<string, string>();
      for (const [target, pin] of Object.entries(pins)) {
        const a = this.archive(folder, pins, path.join(folder, ARCHIVES, `${target}.tgz`));
        if (a.hash !== pin) return false;
        const dir = codexPackageDir(target).split(path.sep).join('/');
        for (const [rel, hash] of a.files) expected.set(`${dir}/${rel}`, hash);
      }
      const names = inventory(root);
      if (JSON.stringify(names) !== JSON.stringify([...expected.keys()].sort())) return false;
      for (const rel of names) {
        const name = path.join(root, rel);
        const stat = fs.lstatSync(name, { bigint: true });
        // One link only: a hard link made elsewhere (say /tmp) by a process
        // that could write here once would stay writable through that name.
        if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n) return false;
        const identity = identityOf(stat);
        let known = this.measured.get(name);
        if (known?.identity !== identity || known.racy) {
          known = digest(name);
          this.measured.set(name, known);
          this.unsaved = true;
          if (known.identity !== identity) return false;
        }
        if (known.hash !== expected.get(rel)) return false;
      }
      this.save();
      return true;
    } catch { return false; }
  }
}

// Tests only (CodexCopies' injected installer): a plain record of what was
// installed, so tests of updating and switching versions can tell an intact
// copy from a changed one. It vouches for nothing a same-user process
// couldn't rewrite, which is why production installs never use it.
const TEST_STAMP = 'test-install.json';
// npm's own installs (the tests') have .bin links, so links count here by target.
function testEntries(root: string, prefix = ''): [string, string][] {
  const out: [string, string][] = [];
  for (const entry of fs.readdirSync(path.join(root, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(root, rel);
    if (entry.isSymbolicLink()) out.push([rel, `link:${fs.readlinkSync(full)}`]);
    else if (entry.isDirectory()) out.push(...testEntries(root, rel));
    else out.push([rel, digest(full).hash]);
  }
  return out.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}
export function recordTestInstall(folder: string): void {
  fs.writeFileSync(path.join(folder, TEST_STAMP), JSON.stringify(testEntries(path.join(folder, 'node_modules'))));
}
export function testInstallIntact(folder: string): boolean {
  try {
    const recorded = fs.readFileSync(path.join(folder, TEST_STAMP), 'utf8');
    return recorded === JSON.stringify(testEntries(path.join(folder, 'node_modules')));
  } catch { return false; }
}
