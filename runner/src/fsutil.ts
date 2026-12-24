import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { IS_WINDOWS } from './platform.ts';

// Windows won't rename over a file another program has open without allowing
// that (antivirus, the indexer, a backup, a viewer): the rename fails with
// EPERM, EBUSY or EACCES until it lets go, which is usually a moment. These
// are the waits between tries, a little over three seconds in all (a loaded
// GitHub runner kept a file busy for longer than half of that).
const RENAME_RETRY_MS = [10, 25, 50, 100, 200, 400, 800, 1600];
const RENAME_BUSY = new Set(['EPERM', 'EBUSY', 'EACCES']);

// A pause that holds this thread, as the writes it serves are synchronous.
export function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function renameWithRetry(from: string, to: string, retryMs: number[] = RENAME_RETRY_MS): void {
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (e) {
      if (i >= retryMs.length || !RENAME_BUSY.has((e as NodeJS.ErrnoException).code ?? '')) throw e;
      sleepSync(retryMs[i]);
    }
  }
}

// Write to a temp file in the same folder, fsync, then rename, so a crash
// never leaves a half-written thread.json behind. On Windows the rename is
// tried again if another program has the file open.
export function atomicWriteFileSync(file: string, data: string | Buffer, mode?: number): void {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  const fd = fs.openSync(tmp, 'w', mode ?? 0o644);
  try {
    try {
      // A write can take only part of it and say so in the count, as a nearly
      // full disk does (THREADBEAR-1R). Keep going, so the next one gets the
      // ENOSPC, or the rename below would put a cut-off file over a good one.
      const bytes = typeof data === 'string' ? Buffer.from(data) : data;
      for (let done = 0; done < bytes.length; ) {
        const wrote = fs.writeSync(fd, bytes, done, bytes.length - done);
        if (wrote <= 0) throw new Error(`could not write ${file}: no progress at byte ${done}`);
        done += wrote;
      }
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (IS_WINDOWS) renameWithRetry(tmp, file);
    else fs.renameSync(tmp, file);
  } catch (e) {
    // A save that's tried again (Runner.flush) would otherwise leave one
    // behind each time, say while the disk is full.
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // (Windows can refuse while another program has it open.) removeTempFiles
      // finds it at the next start.
    }
    throw e;
  }
}

export function readJsonSync<T>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

export function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

// Removes the `.<name>.<pid>.<hex>.tmp` files atomicWriteFileSync (and
// token-tally.ts) leave if the process dies between writing and renaming.
// dirs are scanned one level down as well (the thread folders). A file whose
// pid is still running is left alone: during a handover the draining runner
// goes on saving without the runner lock, and sweeping its temp file
// mid-save made the save fail (THREADBEAR-9). A recycled pid only keeps a
// stale file until a later start.
export function removeTempFiles(...dirs: string[]): number {
  let removed = 0;
  const clean = (dir: string, depth: number) => {
    let names: fs.Dirent[];
    try {
      names = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of names) {
      const p = path.join(dir, d.name);
      const m = d.isFile() ? /^\..+\.(\d+)\.[0-9a-f]{8}\.tmp$/.exec(d.name) : null;
      if (m) {
        if (pidAlive(Number(m[1]))) continue;
        try {
          fs.unlinkSync(p);
          removed++;
        } catch {
          // gone already
        }
      } else if (d.isDirectory() && depth > 0) clean(p, depth - 1);
    }
  };
  for (const d of dirs) clean(d, 1);
  return removed;
}

// Asynchronous version of removeTempFiles for large folders like threads/
// after the runner is already listening, so sweeping thousands of thread
// directories doesn't stall startup or block the event loop.
export async function removeTempFilesAsync(...dirs: string[]): Promise<number> {
  let removed = 0;
  const clean = async (dir: string, depth: number): Promise<void> => {
    let names: fs.Dirent[];
    try {
      names = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of names) {
      const p = path.join(dir, d.name);
      const m = d.isFile() ? /^\..+\.(\d+)\.[0-9a-f]{8}\.tmp$/.exec(d.name) : null;
      if (m) {
        if (pidAlive(Number(m[1]))) continue;
        try {
          await fsp.unlink(p);
          removed++;
        } catch {
          // gone already
        }
      } else if (d.isDirectory() && depth > 0) await clean(p, depth - 1);
    }
  };
  for (const d of dirs) await clean(d, 1);
  return removed;
}

export function pidAlive(pid: number): boolean {
  // 0 or less would ask about a process group, which is always there.
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: it's there, just not ours to signal. Anything else (ESRCH, or
    // a number too big to be a pid) means no such process.
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

// The runner's own folders (main.ts sets them at start). An agent below
// Full access may not read secrets/ but can read what the runner copies for it, and a
// path it names can be swapped for a link after any check on the name: so a
// copy is refused when the file opened is one of the secrets, however it was
// reached (R15, Gemini's review).
let guarded: { secrets: string[]; home: string[] } = { secrets: [], home: [] };
export function guardRunnerPaths(paths: { secrets: string[]; home: string[] }): void {
  guarded = paths;
}

// Whether an open file (its fstat) is one in the runner's secrets folders.
export function isRunnerSecret(st: fs.Stats): boolean {
  const walk = (dir: string, depth: number): boolean => {
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return false;
    }
    for (const name of names) {
      let s: fs.Stats;
      try {
        s = fs.lstatSync(path.join(dir, name));
      } catch {
        continue;
      }
      if (s.isFile() && s.dev === st.dev && s.ino === st.ino) return true;
      if (s.isDirectory() && depth > 0 && walk(path.join(dir, name), depth - 1)) return true;
    }
    return false;
  };
  return guarded.secrets.some((d) => {
    // A legacy login token is a single file, not a secrets folder.
    try {
      const entry = fs.lstatSync(d, { throwIfNoEntry: false });
      return entry?.isFile() ? entry.dev === st.dev && entry.ino === st.ino : !!entry && walk(d, 2);
    } catch {
      return false;
    }
  });
}

// Whether file (or the nearest folder of it that's there) is in the runner's
// own folder, its real place.
export function inRunnerHome(file: string): boolean {
  // The disk's own spelling (Windows' long names, not 8.3), one Unicode form.
  const fold = (p: string) => (process.platform === 'win32' || process.platform === 'darwin' ? p.normalize('NFC').toLowerCase() : p);
  let at = path.resolve(file);
  for (;;) {
    try {
      const real = fold(fs.realpathSync.native(at));
      const homes = guarded.home.flatMap((h) => {
        try {
          return [h, fs.realpathSync.native(h)];
        } catch {
          return [h];
        }
      });
      return homes.some((h) => {
        const home = fold(h);
        return real === home || real.startsWith(home.endsWith(path.sep) ? home : home + path.sep);
      });
    } catch (e) {
      // Only a folder that isn't there yet is looked past; anything else
      // can't be told apart from the runner's, so it counts as it.
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return true;
      const up = path.dirname(at);
      if (up === at) return false;
      at = up;
    }
  }
}

// Opens a file to read only if, once open, it's a plain file of at most max
// bytes, and not one of the runner's secrets (isRunnerSecret). A path an agent named can be swapped between a stat and an open
// for a named pipe (the open would block the runner) or /dev/zero (a read
// that never ends), so the open doesn't block and the checks are on the
// open file itself (R15). Null when it isn't one; the caller closes fd.
// noFollow: refused when the file itself is a link (where the system can say);
// oneLink: refused when it has other hard links (another name elsewhere).
export function openRegular(file: string, max = Number.MAX_SAFE_INTEGER, opts: { noFollow?: boolean; oneLink?: boolean } = {}): { fd: number; size: number } | null {
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (opts.noFollow ? (fs.constants.O_NOFOLLOW ?? 0) : 0));
  } catch {
    return null;
  }
  try {
    const st = fs.fstatSync(fd);
    if (st.isFile() && st.size <= max && !isRunnerSecret(st) && (!opts.oneLink || st.nlink === 1)) return { fd, size: st.size };
  } catch {
    // not one
  }
  fs.closeSync(fd);
  return null;
}

// A plain file's bytes (openRegular), at most the size it had when opened.
export function readRegular(file: string, max?: number, opts: { noFollow?: boolean; oneLink?: boolean } = {}): Buffer | null {
  const r = openRegular(file, max, opts);
  if (!r) return null;
  try {
    const buf = Buffer.alloc(r.size);
    let got = 0;
    while (got < r.size) {
      const n = fs.readSync(r.fd, buf, got, r.size - got, got);
      if (n <= 0) break;
      got += n;
    }
    return buf.subarray(0, got);
  } finally {
    fs.closeSync(r.fd);
  }
}

// Copies a plain file (openRegular) to dest, at most the size it had when
// opened. Throws when src isn't one.
export function copyRegular(src: string, dest: string, max?: number): void {
  const r = openRegular(src, max);
  if (!r) throw new Error(`Not a file that can be copied: ${path.basename(src)}`);
  try {
    const out = fs.openSync(dest, 'w');
    try {
      const buf = Buffer.allocUnsafe(Math.min(r.size, 1024 * 1024) || 1);
      for (let done = 0; done < r.size; ) {
        const n = fs.readSync(r.fd, buf, 0, Math.min(buf.length, r.size - done), done);
        if (n <= 0) break;
        for (let put = 0; put < n; ) put += fs.writeSync(out, buf, put, n - put);
        done += n;
      }
    } finally {
      fs.closeSync(out);
    }
  } finally {
    fs.closeSync(r.fd);
  }
}
