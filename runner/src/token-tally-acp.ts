// What Grok and Antigravity (Gemini) keep about the tokens their turns spent,
// read for the token tally (token-tally.ts; docs/protocol/settings.md, "Usage
// history"). Neither says it over ACP, so both are read from the agent's own
// files, numbers and times only, never prompts, answers or credentials:
//
// - Grok writes <configDir>/sessions/<folder>/<session>/usage.json when a
//   turn ends: `turns`, each with its own counts and `endedAt`.
// - Antigravity keeps a SQLite file per conversation in
//   <gemini home>/antigravity-acp/conversations (and antigravity-cli's, for
//   `agy`), with a `gen_metadata` row per model call. The row is a protobuf
//   with no published schema: the fields read here were worked out from
//   Antigravity 1.4's files (11 Dec 2026), and a row that doesn't add up the
//   way those did (output = thinking + answer) is left out rather than guessed.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { openSqlite, type DatabaseSync } from './sqlite.ts';
import type { Counts } from './token-tally.ts';

// wal: an Antigravity conversation with rows still in its write-ahead log.
export type TallyFileStat = { path: string; size: number; mtimeMs: number; wal?: boolean };
export type Spent = { at: number; counts: Counts };

const AGY_BATCH = 16;
// One model call spending more than this is a misread, not a number.
const MAX_CALL_TOKENS = 1_000_000_000;

function count(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
}

async function breathe(): Promise<void> {
  await new Promise((r) => setImmediate(r));
}

// Every session's usage.json under Grok's sessions folder.
export async function* grokUsageFiles(sessionsDir: string): AsyncGenerator<TallyFileStat> {
  let folders: fs.Dirent[];
  try {
    folders = fs.readdirSync(sessionsDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const [i, folder] of folders.entries()) {
    if (!folder.isDirectory()) continue;
    if (i % 32 === 0) await breathe();
    let sessions: fs.Dirent[];
    try {
      sessions = fs.readdirSync(path.join(sessionsDir, folder.name), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const session of sessions) {
      if (!session.isDirectory()) continue;
      const file = path.join(sessionsDir, folder.name, session.name, 'usage.json');
      try {
        const st = fs.statSync(file);
        if (st.isFile()) yield { path: file, size: st.size, mtimeMs: st.mtimeMs };
      } catch {
        // No turn has ended in this session.
      }
    }
  }
}

// The turns after number `counted`, and the last turn's number. undefined
// when the file can't be read yet (half written): try again next time.
// Grok's inputTokens includes what it read from and wrote to the cache, and
// its outputTokens includes reasoning.
export function readGrokUsage(file: string, counted: number): { turns: Spent[]; upTo: number } | undefined {
  let doc: unknown;
  try {
    doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
  const turns = (doc as { turns?: unknown } | null)?.turns;
  if (!Array.isArray(turns)) return undefined;
  const out: Spent[] = [];
  let upTo = counted;
  for (const t of turns as Record<string, unknown>[]) {
    if (!t || typeof t !== 'object') continue;
    const n = typeof t.turnNumber === 'number' ? t.turnNumber : 0;
    if (n <= counted) continue;
    upTo = Math.max(upTo, n);
    const at = typeof t.endedAt === 'string' ? Date.parse(t.endedAt) : NaN;
    if (!Number.isFinite(at)) continue;
    const read = count(t.cachedReadTokens);
    const write = count(t.cacheCreationTokens);
    out.push({ at, counts: [Math.max(0, count(t.inputTokens) - read - write), count(t.outputTokens), read, write] });
  }
  return { turns: out, upTo };
}

// Every conversation file in an Antigravity conversations folder. size and
// mtimeMs take in its write-ahead log, where the newest rows are.
export async function* agyConversationFiles(dir: string): AsyncGenerator<TallyFileStat> {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  const have = new Set(names);
  let i = 0;
  for (const name of names) {
    if (!name.endsWith('.db')) continue;
    if (++i % 64 === 0) await breathe();
    const file = path.join(dir, name);
    try {
      const st = fs.statSync(file);
      if (!st.isFile()) continue;
      let size = st.size;
      let mtimeMs = st.mtimeMs;
      let hasWal = false;
      if (have.has(`${name}-wal`)) {
        try {
          const wal = fs.statSync(`${file}-wal`);
          if (wal.size > 0) {
            hasWal = true;
            size += wal.size;
            mtimeMs = Math.max(mtimeMs, wal.mtimeMs);
          }
        } catch {
          // Gone since the listing.
        }
      }
      yield { path: file, size, mtimeMs, wal: hasWal };
    } catch {
      // Gone since the listing.
    }
  }
}

// The model calls from row `from` on, and the row to start at next time.
// settled: nothing is writing to the file any more, so a last row with no
// counts will never get them; otherwise it's read again next time.
// undefined when the file can't be read (not a conversation, or damaged).
// wal: rows are still in its write-ahead log. Only then is it opened the
// ordinary read-only way, which makes SQLite's -shm file beside it if the
// agent left none. Otherwise it's opened as a file nobody is changing, which
// creates nothing (an ordinary read-only open left an empty -wal and a -shm
// beside every conversation it looked at).
export async function readAgyCalls(file: string, from: number, settled: boolean, wal = false): Promise<{ calls: Spent[]; next: number } | undefined> {
  let db: DatabaseSync;
  try {
    db = openSqlite(wal ? file : `${pathToFileURL(file).href}?immutable=1`, { readOnly: true, timeout: 500 });
  } catch {
    return undefined;
  }
  try {
    const stmt = db.prepare(`SELECT idx, data FROM gen_metadata WHERE idx >= ? ORDER BY idx ASC LIMIT ${AGY_BATCH}`);
    const calls: Spent[] = [];
    let next = from;
    let unread: number | undefined;
    for (;;) {
      const rows = stmt.all(next) as { idx?: unknown; data?: unknown }[];
      for (const row of rows) {
        if (typeof row.idx !== 'number') continue;
        next = row.idx + 1;
        const call = row.data instanceof Uint8Array ? agyCall(Buffer.from(row.data.buffer, row.data.byteOffset, row.data.byteLength)) : undefined;
        if (call) calls.push(call);
        unread = call ? undefined : row.idx;
      }
      if (rows.length < AGY_BATCH) break;
      await breathe();
    }
    if (!settled && unread !== undefined && unread === next - 1) next = unread;
    return { calls, next };
  } catch {
    return undefined;
  } finally {
    db.close();
  }
}

// One gen_metadata row: when the call was made and what it spent.
//   1 (the call) > 9 > 4 > 1   when, in seconds
//   1 > 17 > 2                 its tokens: 2 input that wasn't cached,
//                              3 output, 5 read from the cache,
//                              9 thinking and 10 answer (which make up 3)
function agyCall(row: Buffer): Spent | undefined {
  const call = pbMessage(row, 1);
  if (!call) return undefined;
  const usage = pbNumbers(pbMessage(pbMessage(call, 17), 2));
  const seconds = pbNumbers(pbMessage(pbMessage(call, 9), 4))?.get(1);
  if (!usage || !seconds) return undefined;
  const input = usage.get(2) ?? 0;
  const output = usage.get(3) ?? 0;
  const read = usage.get(5) ?? 0;
  if (output !== (usage.get(9) ?? 0) + (usage.get(10) ?? 0)) return undefined;
  if (input + output + read === 0 || input > MAX_CALL_TOKENS || output > MAX_CALL_TOKENS || read > MAX_CALL_TOKENS) return undefined;
  return { at: seconds * 1000, counts: [input, output, read, 0] };
}

type PbField = { field: number; value: number | Buffer };

// A protobuf message's fields, or undefined if the bytes aren't one.
function pbFields(buf: Buffer): PbField[] | undefined {
  const out: PbField[] = [];
  let i = 0;
  const varint = (): number | undefined => {
    let value = 0;
    let scale = 1;
    for (let n = 0; n < 10; n++) {
      if (i >= buf.length) return undefined;
      const byte = buf[i++];
      value += (byte & 0x7f) * scale;
      if (byte < 0x80) return value;
      scale *= 128;
    }
    return undefined;
  };
  while (i < buf.length) {
    const key = varint();
    if (key === undefined) return undefined;
    const field = Math.floor(key / 8);
    const wire = key % 8;
    if (field === 0) return undefined;
    if (wire === 0) {
      const value = varint();
      if (value === undefined) return undefined;
      out.push({ field, value });
    } else if (wire === 1) {
      i += 8;
    } else if (wire === 5) {
      i += 4;
    } else if (wire === 2) {
      const len = varint();
      if (len === undefined || i + len > buf.length) return undefined;
      out.push({ field, value: buf.subarray(i, i + len) });
      i += len;
    } else {
      return undefined;
    }
    if (i > buf.length) return undefined;
  }
  return out;
}

// The first message in `field`.
function pbMessage(buf: Buffer | undefined, field: number): Buffer | undefined {
  if (!buf) return undefined;
  const found = pbFields(buf)?.find((f) => f.field === field && typeof f.value !== 'number');
  return found ? (found.value as Buffer) : undefined;
}

// A message's whole-number fields.
function pbNumbers(buf: Buffer | undefined): Map<number, number> | undefined {
  if (!buf) return undefined;
  const fields = pbFields(buf);
  if (!fields) return undefined;
  const out = new Map<number, number>();
  for (const f of fields) if (typeof f.value === 'number') out.set(f.field, f.value);
  return out;
}
