// Runs a synchronous look at a folder (claude-trust.ts claudeCommands,
// unhashed-scan.ts) so that no read in it can wait on a FIFO or socket.
// Read whole, a FIFO with no writer holds the thread in the OS for good:
// past any time limit, and past the runner's exit, as node joins its
// worker threads (Codex's reviews, 19 Nov). The trust code reads with
// fs.readFileSync and fs.openSync, so for the length of the call those
// open without waiting (O_NONBLOCK), look at what they opened (fstat, so
// nothing can be swapped in between) and refuse a FIFO or socket.
//
// Refusing isn't enough by itself: the trust code takes a file it can't
// read as missing, and a FIFO mustn't pass for missing settings that
// Claude would then read. So the whole call fails, naming the file.
// Devices are read as before (a hook's /dev/null reads as nothing at once).
// Only the runner's own reads: git, which the look runs, reads its config
// itself, and a FIFO there holds it until its time limit (safe-git.ts, 10 s).
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { guardedOpenSync, guardedReadFileSync, watchFifos, type FifoWatch } from './trusted-fs.ts';

// The trust code reads through trusted-fs.ts's copy of node:fs (Daybreak
// 220), which watches while this runs; node:fs itself is guarded too, for
// what reads through it (unhashed-scan.ts).
export function noFifoReads<T>(fn: () => T): T {
  const readFileSync = fs.readFileSync;
  const openSync = fs.openSync;
  const w: FifoWatch = {};
  const was = watchFifos(w);
  fs.openSync = function guarded(this: unknown, p: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode) {
    return guardedOpenSync(w, p, flags, mode);
  } as typeof fs.openSync;
  fs.readFileSync = function guarded(this: unknown, ...args: Parameters<typeof readFileSync>) {
    return guardedReadFileSync(w, args);
  } as typeof fs.readFileSync;
  syncBuiltinESMExports();
  try {
    const value = fn();
    if (w.special !== undefined) throw new Error(`${w.special} is a FIFO or socket, not a file, so Threadbear can't tell what it holds.`);
    return value;
  } catch (e) {
    if (w.special !== undefined) throw new Error(`${w.special} is a FIFO or socket, not a file, so Threadbear can't tell what it holds.`);
    throw e;
  } finally {
    fs.readFileSync = readFileSync;
    fs.openSync = openSync;
    syncBuiltinESMExports();
    watchFifos(was);
  }
}
