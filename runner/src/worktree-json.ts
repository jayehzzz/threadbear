// A repo's own worktree settings, `.threadbear/worktree.json`
// (docs/thread-worktrees.md, "Opting in"): what a patch's `worktree` says,
// as data, so a repo needs no code of its own to have it. Trust holds it as
// it does a patch file (patch-trust.ts): the same yes for the repo, and the
// scripts it names approved by their bytes.
import fs from 'node:fs';
import path from 'node:path';

const NAME = 'worktree.json';
// What it's called where a patch would give its name.
export const WORKTREE_JSON_ID = 'worktree-setup';
const MAX_BYTES = 64 * 1024;

export function isWorktreeJson(file: string): boolean {
  const named = path.resolve(file);
  return path.basename(named) === NAME && path.basename(path.dirname(named)) === '.threadbear';
}

export function worktreeJsonIn(folder: string): string {
  return path.join(folder, '.threadbear', NAME);
}

// The `.threadbear` folder a patch file or a worktree.json is in, by name.
export function dotDirOf(file: string): string {
  const dir = path.dirname(path.resolve(file));
  return isWorktreeJson(file) ? dir : path.dirname(dir);
}

// The folder holding that `.threadbear`: where what it says runs from.
export function folderHolding(file: string): string {
  return path.dirname(dotDirOf(file));
}

// Its bytes: only a plain file's, opened without waiting (a fifo put there
// would hold the runner for ever), and no more than it may be.
export function readWorktreeJsonBytes(file: string): Buffer {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error(`${NAME} isn't a file.`);
    const buf = Buffer.alloc(MAX_BYTES + 1);
    let got = 0;
    for (let n = -1; n !== 0 && got < buf.length; got += n) n = fs.readSync(fd, buf, got, buf.length - got, got);
    return buf.subarray(0, got);
  } finally {
    fs.closeSync(fd);
  }
}

export function parseWorktreeJson(text: Buffer | string): { value: Record<string, unknown> } | { problem: string } {
  if (Buffer.byteLength(text) > MAX_BYTES) return { problem: `${NAME} is over ${MAX_BYTES / 1024} KB.` };
  let value: unknown;
  try {
    value = JSON.parse(text.toString());
  } catch (e) {
    return { problem: `${NAME} isn't JSON (${String((e as Error).message).slice(0, 200)}).` };
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { problem: `${NAME} should be an object with setup and/or check.` };
  return { value: value as Record<string, unknown> };
}

// The commands in it. A name this Threadbear doesn't know is none of them:
// nothing runs it.
export function commandsIn(value: Record<string, unknown>): string[] {
  return ['setup', 'check', 'teardown'].map((k) => (Object.hasOwn(value, k) ? value[k] : undefined)).filter((c): c is string => typeof c === 'string');
}
