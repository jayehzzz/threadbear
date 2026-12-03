// Putting back the files an agent changed, from the thread's own edit.diff
// events, for an edit of an earlier message (docs/protocol/threads.md, "Editing a
// message") when the CLI has no checkpoints of its own: every Codex thread,
// and Claude sessions from before checkpoints were on.
//
// Each diff is reversed against the file as it is now, newest change
// first. A file is only written once all of its hunks fit; one that has
// changed since in a way a diff doesn't fit (Mike edited it, a shell
// command did) is left exactly as it is and reported, never half undone.
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFileSync, inRunnerHome } from './fsutil.ts';
import type { Hunk, PersistedEvent, RewoundFiles } from './protocol.ts';

type Change = { itemId: string; path: string; hunks: Hunk[]; seq: number };

// The changes in `events` (already the cut range, in seq order) that
// happened: each item's latest diff per file (a later edit.diff for the
// same item and path replaces it), for items whose tool.result said ok. A
// change with no result yet was cut off before it ran, or can't be told
// apart from one that was.
export function appliedChanges(events: PersistedEvent[]): Change[] {
  const ok = new Set<string>();
  for (const e of events) if (e.type === 'tool.result' && e.ok) ok.add(e.itemId);
  // A diff that came with a moved thread is the other machine's (R15):
  // stamped since, and, in a thread moved here before that, anything
  // before the note the move left.
  const movedAt = events.findLastIndex((e) => e.type === 'system.note' && e.text.startsWith('Moved from '));
  const byKey = new Map<string, Change>();
  for (const [i, e] of events.entries()) {
    if (e.type !== 'edit.diff' || !ok.has(e.itemId) || e.moved === true || i < movedAt) continue;
    const key = `${e.itemId}\u0000${e.path}`;
    const had = byKey.get(key);
    byKey.set(key, { itemId: e.itemId, path: e.path, hunks: e.hunks, seq: had?.seq ?? e.seq });
  }
  return [...byKey.values()].sort((a, b) => a.seq - b.seq);
}

// Reverses the changes, newest first. Paths are resolved against cwd.
export function undoChanges(changes: Change[], cwd: string): Omit<RewoundFiles, 'how'> {
  const undone: string[] = [];
  const failed: { path: string; reason: string }[] = [];
  // Several changes to one file are undone together, so a file is either
  // put all the way back or left alone.
  const byFile = new Map<string, Change[]>();
  for (const c of changes) {
    const file = path.resolve(cwd, c.path);
    byFile.set(file, [...(byFile.get(file) ?? []), c]);
  }
  for (const [file, list] of byFile) {
    try {
      // Never in Threadbear's own folder: a thread's folder swapped for a
      // link to it (an agent can rename its own) would have it write there.
      const r = inRunnerHome(file) ? { reason: IN_HOME } : throughLink(file, path.resolve(cwd)) ? { reason: NOT_A_FILE } : undoFile(file, [...list].sort((a, b) => b.seq - a.seq));
      if ('reason' in r) failed.push({ path: file, reason: r.reason });
      else undone.push(file);
    } catch (e) {
      failed.push({ path: file, reason: (e as Error).message });
    }
  }
  return { undone, failed };
}

type FileState = { exists: boolean; lines: string[]; trailingNewline: boolean; mode?: number };

const NOT_A_FILE = "It's a link or not a plain file now, so it isn't the file the agent changed. Left as it is.";
const IN_HOME = "It's in Threadbear's own folder. Left as it is.";
const MAX_UNDO_READ = 16 * 1024 * 1024;

// Whether the way to file goes through a link: an agent can swap a file or
// folder it changed for a link to one outside its folder, and the undo
// would write there as Mike (R15). In the thread's folder any link counts,
// from the folder down (one above it, ~/dev on another disk, is Mike's).
// Outside it, a link the system made (root owns /tmp and /var on a Mac)
// doesn't; on Windows, where every owner reads as 0, any link or junction
// does. Gone from some point on: nothing to follow from there.
function throughLink(file: string, cwd: string): boolean {
  // As written: a path in another case is walked from the top (Gemini's
  // review: folding case let a link in a case-sensitive volume by).
  const rel = path.relative(cwd, file);
  const inFolder = rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  const from = inFolder ? cwd : path.parse(file).root;
  let at = from;
  for (const part of (inFolder ? rel : file.slice(from.length)).split(path.sep).filter(Boolean)) {
    at = path.join(at, part);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(at);
    } catch {
      return false;
    }
    if (st.isSymbolicLink() && (inFolder || process.platform === 'win32' || st.uid !== 0)) return true;
  }
  return false;
}

function undoFile(file: string, newestFirst: Change[]): { ok: true } | { reason: string } {
  const first = read(file);
  if (!first) return { reason: NOT_A_FILE };
  let state = first;
  for (const c of newestFirst) {
    const next = reverse(state, c.hunks);
    if (!next) return { reason: "It has changed since, so the agent's edit no longer fits. Left as it is." };
    state = next;
  }
  if (!state.exists) {
    // The name goes, never what a link there points at.
    if (fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) fs.unlinkSync(file);
    return { ok: true };
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // A new file put in its place, with its mode: never through a link put at
  // the end since it was read, nor into a file hard-linked elsewhere.
  atomicWriteFileSync(file, state.lines.join('\n') + (state.trailingNewline && state.lines.length ? '\n' : ''), first.mode);
  return { ok: true };
}

// The file as it is now; null when it's there but not a plain file (a
// link, a folder, or a named pipe, which would block the runner).
function read(file: string): FileState | null {
  let text: string;
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? { exists: false, lines: [], trailingNewline: true } : null;
  }
  let mode: number;
  try {
    // A hard link here is a file elsewhere too (an agent can make one).
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.size > MAX_UNDO_READ) return null;
    mode = st.mode & 0o7777;
    // No more than the cap, even if it grows while read.
    const buf = Buffer.alloc(MAX_UNDO_READ + 1);
    let got = 0;
    for (let n; got < buf.length && (n = fs.readSync(fd, buf, got, buf.length - got, got)) > 0; ) got += n;
    if (got > MAX_UNDO_READ) return null;
    text = buf.subarray(0, got).toString('utf8');
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
  if (text === '') return { exists: true, lines: [], trailingNewline: true, mode };
  const trailingNewline = text.endsWith('\n');
  const lines = (trailingNewline ? text.slice(0, -1) : text).split('\n');
  return { exists: true, lines, trailingNewline, mode };
}

// The file before one change, from the file after it. Null when the
// change's new lines aren't where they should be (or anywhere).
export function reverse(state: FileState, hunks: Hunk[]): FileState | null {
  const olds = hunks.map((h) => h.lines.filter((l) => !l.startsWith('+')).map((l) => l.slice(1)));
  const news = hunks.map((h) => h.lines.filter((l) => !l.startsWith('-')).map((l) => l.slice(1)));
  const created = hunks.length > 0 && hunks.every((h, i) => h.oldLines === 0 && olds[i].length === 0);
  const deleted = hunks.length > 0 && hunks.every((h, i) => h.newLines === 0 && news[i].length === 0);
  if (deleted) {
    // The change deleted the file (or emptied it): make it again, unless
    // something else is in it now.
    if (state.exists && state.lines.length) return null;
    return { exists: true, lines: olds.flat(), trailingNewline: true };
  }
  if (!state.exists) return null;
  if (created && hunks.length === 1 && same(state.lines, news[0])) {
    // The change made the file, and it still holds just what was written.
    return { exists: false, lines: [], trailingNewline: true };
  }
  let lines = [...state.lines];
  // Bottom up, so an earlier hunk's place isn't moved by a later one.
  for (let i = hunks.length - 1; i >= 0; i--) {
    const at = find(lines, news[i], Math.max(0, hunks[i].newStart - 1));
    if (at < 0) return null;
    lines = [...lines.slice(0, at), ...olds[i], ...lines.slice(at + news[i].length)];
  }
  return { exists: true, lines, trailingNewline: state.trailingNewline };
}

// Where `block` sits in `lines`: at `near` if it's there, else the nearest
// place it is. An empty block sits at `near`.
function find(lines: string[], block: string[], near: number): number {
  if (block.length === 0) return Math.min(near, lines.length);
  const fits = (at: number) => at >= 0 && at + block.length <= lines.length && block.every((l, j) => lines[at + j] === l);
  for (let d = 0; d <= lines.length; d++) {
    if (fits(near - d)) return near - d;
    if (fits(near + d)) return near + d;
  }
  return -1;
}

function same(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((l, i) => l === b[i]);
}
