// OpenCode 2 sub-agent liveness and transcript reader.
//
// OpenCode 2 spawns sub-agents in the background (`subagent` tool returning
// `{ metadata: { sessionID, status: "running" } }`) and wakes the parent over
// its background ACP turn fiber when the child goes idle, without sending a
// dedicated ACP completion notification. Its local SQLite store
// (`$XDG_DATA_HOME/opencode/opencode.db`, table `session_v2`) records each
// child session's busy/idle timestamps, outcome, model, messages and parts.
// Opened read-only per call and closed in `finally` so WAL checkpoints are
// never held up.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openSqlite, type DatabaseSync } from '../../sqlite.ts';
import { isEffortLevel, type EffortLevel, type EventBody, type SubagentStatus, type ToolKind } from '../../protocol.ts';
import { firstLineSafely } from '../../safe-cut.ts';
import { displayPath, truncateInput } from '../../tools.ts';
import { truncateResultText, type NormalizerContext } from '../context.ts';
import type { SubagentRead, TranscriptEvent } from '../claude/subagents.ts';
import { canonicalToolName, isPlainObject } from './normalize.ts';

const MAX_RAW_DB_BYTES = 64 * 1024 * 1024;
const MAX_TRANSCRIPT_BYTES = 8 * 1024 * 1024;
const MAX_POLL_TOOL_JSON_BYTES = 512 * 1024;
const MAX_POLL_TEXT_JSON_BYTES = 1024 * 1024;
const MAX_POLL_MSG_JSON_BYTES = 64 * 1024;
const MAX_ANCESTOR_HOPS = 8;
const CACHE_ENTRIES = 32;
const CACHE_BYTES = 32 * 1024 * 1024;

export type OpencodeSubagentSnapshot = {
  id: string;
  parentId?: string;
  title?: string;
  agentType?: string;
  model?: string;
  effort?: EffortLevel;
  timeBusy?: number;
  timeIdle?: number;
  idleOutcome?: string;
  toolUses: number;
  activity?: string;
  activeTools?: string[];
  summary?: string;
};

export type OpencodeSubagentProbe = {
  available: boolean;
  transient?: boolean;
  sessions: Map<string, OpencodeSubagentSnapshot>;
};

export type IdleGate = {
  // Exact previous round's time_idle: new completion must be strictly greater.
  afterIdle?: number;
  // Wall-clock floor when resuming without a known prior time_idle: same-ms completion counts.
  atOrAfterIdle?: number;
};

export function defaultOpencodeDb(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string {
  const dataHome = env.XDG_DATA_HOME || path.join(home, '.local', 'share');
  return path.join(dataHome, 'opencode', 'opencode.db');
}

export function subagentStatusFromOutcome(outcome: string | undefined): Exclude<SubagentStatus, 'running'> {
  const lower = (outcome ?? '').trim().toLowerCase();
  if (lower === 'failed' || lower === 'error') return 'failed';
  if (lower === 'interrupted' || lower === 'aborted' || lower === 'cancelled' || lower === 'canceled' || lower === 'stopped') return 'stopped';
  return 'completed';
}

export function isOpencodeSubagentIdle(
  snap: Pick<OpencodeSubagentSnapshot, 'timeBusy' | 'timeIdle'>,
  gate?: IdleGate,
): boolean {
  if (snap.timeIdle === undefined) return false;
  if (snap.timeBusy !== undefined && snap.timeIdle < snap.timeBusy) return false;
  if (gate?.afterIdle !== undefined && snap.timeIdle <= gate.afterIdle) return false;
  if (gate?.atOrAfterIdle !== undefined && snap.timeIdle < gate.atOrAfterIdle) return false;
  return true;
}

function isRegularFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function parseJson(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw !== 'string' || !raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isPlainObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function parseModelObj(v: unknown): { model?: string; effort?: EffortLevel } {
  const obj = typeof v === 'string' ? parseJson(v) : isPlainObject(v) ? v : undefined;
  if (!obj) return {};
  const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : undefined;
  const provider = typeof obj.providerID === 'string' && obj.providerID.trim() ? obj.providerID.trim() : undefined;
  const model = id ? (provider && !id.includes('/') ? `${provider}/${id}` : id) : undefined;
  const variant = typeof obj.variant === 'string' && obj.variant !== 'default' && isEffortLevel(obj.variant) ? obj.variant : undefined;
  return { ...(model ? { model } : {}), ...(variant ? { effort: variant } : {}) };
}

function optNum(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function optStr(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

function isBusySqliteError(err: unknown): boolean {
  const code = typeof err === 'object' && err !== null && 'errcode' in err ? (err as { errcode?: unknown }).errcode : undefined;
  if (code === 5 || code === 6) return true;
  const msg = String(err);
  return /SQLITE_BUSY|SQLITE_LOCKED|database is locked/i.test(msg);
}

function hasTables(db: DatabaseSync, required: string[]): boolean {
  const placeholders = required.map(() => '?').join(', ');
  const rows = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${placeholders})`).all(...required) as { name?: unknown }[];
  const names = new Set(rows.map((r) => r.name));
  return required.every((t) => names.has(t));
}

function toolActivityFromRow(row: Record<string, unknown> | undefined): string | undefined {
  if (!row) return undefined;
  let name = optStr(row.name);
  if (!name && typeof row.head === 'string') {
    const m = /"name"\s*:\s*"([^"]{1,80})"/.exec(row.head);
    if (m?.[1]) name = m[1];
  }
  const cmd = optStr(row.cmd);
  if (cmd && (name === 'shell' || name === 'bash' || name === 'execute')) return firstLineSafely(cmd, 200, '…');
  const file = optStr(row.filePath);
  if (file && name) return firstLineSafely(`${name} ${path.basename(file)}`, 200, '…');
  const pattern = optStr(row.pattern);
  if (pattern && name) return firstLineSafely(`${name} ${pattern}`, 200, '…');
  const desc = optStr(row.desc);
  if (desc) return firstLineSafely(desc, 200, '…');
  return name ? firstLineSafely(name, 200, '…') : undefined;
}

function firstNonEmptyLine(text: string): string | undefined {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed) return firstLineSafely(trimmed, 200, '…');
  }
  return undefined;
}

// Whether an OpenCode session's loop still runs, from its session_v2 row
// alone (time_busy after time_idle): what a settling wake asks (adapter.ts
// ownTurnBusy), so a light read, not the sub-agent probe's history scan.
// 'unsure': the database was locked, or the row can't be read.
export function opencodeSessionBusy(id: string, dbPath = defaultOpencodeDb()): boolean | 'unsure' | undefined {
  if (!id || !isRegularFile(dbPath)) return undefined;
  let db: DatabaseSync;
  try {
    db = openSqlite(dbPath, { readOnly: true, timeout: 50 });
  } catch (err) {
    return isBusySqliteError(err) ? 'unsure' : undefined;
  }
  try {
    if (!hasTables(db, ['session_v2'])) return undefined;
    const row = db.prepare('SELECT time_busy, time_idle FROM session_v2 WHERE id = ?').get(id) as { time_busy?: unknown; time_idle?: unknown } | undefined;
    const timeBusy = optNum(row?.time_busy);
    if (timeBusy === undefined) return undefined;
    return !isOpencodeSubagentIdle({ timeBusy, timeIdle: optNum(row?.time_idle) });
  } catch (err) {
    return isBusySqliteError(err) ? 'unsure' : undefined;
  } finally {
    db.close();
  }
}

export function probeOpencodeSubagents(ids: string[], dbPath = defaultOpencodeDb()): OpencodeSubagentProbe {
  const unique = [...new Set(ids.filter((id) => typeof id === 'string' && id.trim().length > 0))];
  const sessions = new Map<string, OpencodeSubagentSnapshot>();
  if (!unique.length) return { available: true, sessions };
  if (!isRegularFile(dbPath)) return { available: false, sessions };
  let db: DatabaseSync;
  try {
    // Short timeout on background poll so a SQLite checkpoint never stalls the runner loop.
    db = openSqlite(dbPath, { readOnly: true, timeout: 50 });
  } catch (err) {
    return { available: false, ...(isBusySqliteError(err) ? { transient: true } : {}), sessions };
  }
  try {
    if (!hasTables(db, ['session_v2'])) return { available: false, sessions };
    const placeholders = unique.map(() => '?').join(', ');
    const rows = db
      .prepare(`SELECT id, parent_id, title, agent, model, time_busy, time_idle, idle_outcome FROM session_v2 WHERE id IN (${placeholders})`)
      .all(...unique) as Record<string, unknown>[];
    if (!rows.length) return { available: true, sessions };

    const hasParts = hasTables(db, ['session_part']);
    const hasMessages = hasTables(db, ['session_message']);

    const toolCounts = new Map<string, number>();
    // Extract only tiny bounded fields inside SQLite so large tool outputs
    // (tens of MB in session_part.data) are never pulled into JS or JSON.parsed
    // on the 1-second poll loop.
    const latestToolStmt = hasParts
      ? db.prepare(`
          SELECT
            CASE WHEN length(data) <= ${MAX_POLL_TOOL_JSON_BYTES} AND json_valid(data) THEN json_extract(data, '$.name') END AS name,
            CASE WHEN length(data) <= ${MAX_POLL_TOOL_JSON_BYTES} AND json_valid(data) THEN substr(json_extract(data, '$.state.input.command'), 1, 256) END AS cmd,
            CASE WHEN length(data) <= ${MAX_POLL_TOOL_JSON_BYTES} AND json_valid(data) THEN substr(COALESCE(json_extract(data, '$.state.input.path'), json_extract(data, '$.state.input.filePath'), json_extract(data, '$.state.input.file_path')), 1, 256) END AS filePath,
            CASE WHEN length(data) <= ${MAX_POLL_TOOL_JSON_BYTES} AND json_valid(data) THEN substr(json_extract(data, '$.state.input.pattern'), 1, 256) END AS pattern,
            CASE WHEN length(data) <= ${MAX_POLL_TOOL_JSON_BYTES} AND json_valid(data) THEN substr(json_extract(data, '$.state.input.description'), 1, 256) END AS desc,
            CASE WHEN length(data) > ${MAX_POLL_TOOL_JSON_BYTES} THEN substr(data, 1, 512) END AS head
          FROM session_part
          WHERE session_id = ? AND type = 'tool'
          ORDER BY time_created DESC, ordinal DESC
          LIMIT 1
        `)
      : undefined;
    const latestTextStmt = hasParts
      ? db.prepare(`
          SELECT CASE WHEN length(data) <= ${MAX_POLL_TEXT_JSON_BYTES} AND json_valid(data) THEN substr(json_extract(data, '$.text'), 1, 512) END AS text
          FROM session_part
          WHERE session_id = ? AND type = 'text'
          ORDER BY time_created DESC, ordinal DESC
          LIMIT 1
        `)
      : undefined;
    const latestModelStmt = hasMessages
      ? db.prepare(`
          SELECT CASE WHEN length(data) <= ${MAX_POLL_MSG_JSON_BYTES} AND json_valid(data) THEN json_extract(data, '$.model') END AS model
          FROM session_message
          WHERE session_id = ? AND type = 'assistant'
          ORDER BY seq DESC, time_created DESC
          LIMIT 1
        `)
      : undefined;

    const activeToolsBySession = new Map<string, string[]>();
    if (hasParts) {
      const countRows = db
        .prepare(`SELECT session_id, COUNT(*) AS n FROM session_part WHERE type = 'tool' AND session_id IN (${placeholders}) GROUP BY session_id`)
        .all(...unique) as { session_id?: unknown; n?: unknown }[];
      for (const r of countRows) {
        if (typeof r.session_id === 'string' && typeof r.n === 'number') toolCounts.set(r.session_id, r.n);
      }
      const runningRows = db
        .prepare(`
          SELECT session_id, json_extract(data, '$.name') AS name
          FROM session_part
          WHERE type = 'tool'
            AND session_id IN (${placeholders})
            AND length(data) <= ${MAX_POLL_TOOL_JSON_BYTES}
            AND json_valid(data)
            AND lower(json_extract(data, '$.state.status')) IN ('running', 'pending')
        `)
        .all(...unique) as { session_id?: unknown; name?: unknown }[];
      for (const r of runningRows) {
        const sid = optStr(r.session_id);
        const name = optStr(r.name);
        if (!sid || !name) continue;
        let list = activeToolsBySession.get(sid);
        if (!list) {
          list = [];
          activeToolsBySession.set(sid, list);
        }
        if (!list.includes(name)) list.push(name);
      }
      for (const list of activeToolsBySession.values()) list.sort();
    }

    for (const r of rows) {
      const id = optStr(r.id);
      if (!id) continue;
      const timeBusy = optNum(r.time_busy);
      const timeIdle = optNum(r.time_idle);
      const currentlyIdle = timeIdle !== undefined && (timeBusy === undefined || timeIdle >= timeBusy);

      let { model, effort } = parseModelObj(r.model);
      if (!model && latestModelStmt) {
        const msgRow = latestModelStmt.get(id) as { model?: unknown } | undefined;
        const fromMsg = parseModelObj(msgRow?.model);
        model = fromMsg.model;
        effort ??= fromMsg.effort;
      }
      let activity: string | undefined;
      if (latestToolStmt) {
        const partRow = latestToolStmt.get(id) as Record<string, unknown> | undefined;
        activity = toolActivityFromRow(partRow);
      }
      const activeTools = activeToolsBySession.get(id);
      let summary: string | undefined;
      if (currentlyIdle && latestTextStmt) {
        const textRow = latestTextStmt.get(id) as { text?: unknown } | undefined;
        if (typeof textRow?.text === 'string') summary = firstNonEmptyLine(textRow.text);
      }
      sessions.set(id, {
        id,
        parentId: optStr(r.parent_id),
        title: optStr(r.title),
        agentType: optStr(r.agent),
        model,
        effort,
        timeBusy,
        timeIdle,
        idleOutcome: optStr(r.idle_outcome),
        toolUses: toolCounts.get(id) ?? 0,
        activity,
        ...(activeTools?.length ? { activeTools } : {}),
        summary,
      });
    }
    return { available: true, sessions };
  } catch (err) {
    return { available: false, ...(isBusySqliteError(err) ? { transient: true } : {}), sessions };
  } finally {
    db.close();
  }
}

function toolKindForName(name: string): ToolKind {
  if (name.startsWith('mcp__')) return 'mcp';
  switch (name.toLowerCase()) {
    case 'read':
    case 'view_file':
      return 'read';
    case 'edit':
    case 'write':
    case 'patch':
    case 'apply_patch':
    case 'delete':
    case 'move':
      return 'edit';
    case 'grep':
    case 'glob':
    case 'list':
    case 'find':
      return 'search';
    case 'shell':
    case 'bash':
    case 'execute':
      return 'command';
    case 'webfetch':
    case 'websearch':
      return 'web';
    default:
      return 'other';
  }
}

function toolTitleForPart(name: string, kind: ToolKind, input: Record<string, unknown>, cwd: string): string {
  const command = typeof input.command === 'string' ? input.command : '';
  if (kind === 'command' && command) return firstLineSafely(command, 200, '…');
  const file = optStr(input.path) ?? optStr(input.filePath) ?? optStr(input.file_path);
  if (kind === 'edit' && file) return `Edit ${displayPath(file, cwd)}`;
  if (kind === 'read' && file) return `Read ${displayPath(file, cwd)}`;
  return firstLineSafely(name || 'Tool', 200, '…');
}

function toolResultText(state: Record<string, unknown>): string {
  const parts: string[] = [];
  if (Array.isArray(state.content)) {
    for (const block of state.content) {
      if (isPlainObject(block) && block.type === 'text' && typeof block.text === 'string' && block.text) parts.push(block.text);
    }
  }
  if (!parts.length) {
    const raw = state.output ?? state.error ?? state.message ?? state.text;
    if (typeof raw === 'string' && raw) parts.push(raw);
  }
  return parts.join('\n');
}

function isoTime(ms: unknown): string | undefined {
  return typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : undefined;
}

type MsgRow = { id?: unknown; type?: unknown; seq?: unknown; time_created?: unknown; data?: unknown };
type PartRow = { message_id?: unknown; ordinal?: unknown; type?: unknown; call_id?: unknown; time_created?: unknown; data?: unknown };

const oversizedErrors = new WeakSet<object>();

function oversizedError(message: string): Error {
  const err = new Error(message);
  oversizedErrors.add(err);
  return err;
}

function buildTranscriptEvents(
  msgRows: MsgRow[],
  partsByMsg: Map<string, PartRow[]>,
  baseModel: { model?: string; effort?: EffortLevel },
  ctx: NormalizerContext,
): SubagentRead {
  let model = baseModel.model;
  let effort = baseModel.effort;
  const events: TranscriptEvent[] = [];
  let bytes = 0;
  const push = (ts: string | undefined, body: EventBody): void => {
    const ev: TranscriptEvent = ts ? { ts, body } : { body };
    bytes += Buffer.byteLength(JSON.stringify(ev));
    if (bytes > MAX_TRANSCRIPT_BYTES) throw oversizedError('The subagent transcript has too much output to show at once');
    events.push(ev);
  };

  for (const m of msgRows) {
    const msgId = optStr(m.id);
    const msgType = optStr(m.type);
    if (!msgId || !msgType) continue;
    const msgData = parseJson(m.data);
    const msgTs = isoTime(m.time_created);

    if (msgType === 'user') {
      const text = typeof msgData?.text === 'string' ? msgData.text : '';
      if (text.trim()) {
        ctx.beginTurn?.();
        push(msgTs, { type: 'user.message', text, images: [] });
      }
      continue;
    }

    if (msgType !== 'assistant') continue;
    const msgModel = parseModelObj(msgData?.model);
    if (msgModel.model) model = msgModel.model;
    if (msgModel.effort) effort = msgModel.effort;

    for (const p of partsByMsg.get(msgId) ?? []) {
      const partType = optStr(p.type);
      const ordinal = typeof p.ordinal === 'number' ? p.ordinal : 0;
      const partData = parseJson(p.data);
      if (!partType || !partData) continue;
      const partTs = isoTime(p.time_created) ?? msgTs;

      if (partType === 'reasoning') {
        const text = typeof partData.text === 'string' ? partData.text : '';
        if (text) push(partTs, { type: 'reasoning', itemId: `${msgId}:${ordinal}`, text });
      } else if (partType === 'text') {
        const text = typeof partData.text === 'string' ? partData.text : '';
        if (text) push(partTs, { type: 'assistant.text', itemId: `${msgId}:${ordinal}`, text });
      } else if (partType === 'tool') {
        const itemId = optStr(partData.id) ?? optStr(p.call_id) ?? `${msgId}:${ordinal}`;
        const name = canonicalToolName(optStr(partData.name) ?? 'tool');
        const state = isPlainObject(partData.state) ? partData.state : {};
        const input = isPlainObject(state.input) ? state.input : {};
        const kind = toolKindForName(name);
        const title = toolTitleForPart(name, kind, input, ctx.cwd);
        push(partTs, { type: 'tool.call', itemId, name, kind, title, input: truncateInput(input) });
        const status = optStr(state.status);
        if (status === 'completed' || status === 'error' || status === 'failed') {
          const text = toolResultText(state);
          push(partTs, {
            type: 'tool.result',
            itemId,
            ok: status === 'completed',
            ...truncateResultText(text, itemId, ctx),
            images: [],
          });
        }
      }
    }
  }

  const result: SubagentRead = { events, ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
  if (Buffer.byteLength(JSON.stringify(result)) > MAX_TRANSCRIPT_BYTES) {
    throw oversizedError('The subagent transcript has too much output to show at once');
  }
  return result;
}

function verifySubagentOwnership(db: DatabaseSync, parentSessionId: string, subagentId: string): { model?: unknown; timeBusy?: unknown; timeIdle?: unknown } | null {
  const sessionRow = db
    .prepare('SELECT id, parent_id, model, time_busy, time_idle FROM session_v2 WHERE id = ?')
    .get(subagentId) as { id?: unknown; parent_id?: unknown; model?: unknown; time_busy?: unknown; time_idle?: unknown } | undefined;
  if (!sessionRow) return null;

  const parentStmt = db.prepare('SELECT parent_id FROM session_v2 WHERE id = ?');
  let cur = optStr(sessionRow.parent_id);
  const seen = new Set<string>([subagentId]);
  let matched = false;
  for (let hop = 0; hop < MAX_ANCESTOR_HOPS && cur; hop++) {
    if (cur === parentSessionId) {
      matched = true;
      break;
    }
    if (seen.has(cur)) break;
    seen.add(cur);
    const row = parentStmt.get(cur) as { parent_id?: unknown } | undefined;
    cur = optStr(row?.parent_id);
  }
  return matched ? { model: sessionRow.model, timeBusy: sessionRow.time_busy, timeIdle: sessionRow.time_idle } : null;
}

function readTranscriptFromDb(
  db: DatabaseSync,
  subagentId: string,
  baseModel: { model?: string; effort?: EffortLevel },
  ctx: NormalizerContext,
): SubagentRead {
  // Stream rows via iterate() and enforce a 64 MB raw DB budget before
  // materializing any oversized child session.
  let rawBytes = 0;
  const msgRows: MsgRow[] = [];
  for (const m of db
    .prepare('SELECT id, type, seq, time_created, data FROM session_message WHERE session_id = ? ORDER BY seq ASC, time_created ASC, id ASC')
    .iterate(subagentId) as Iterable<MsgRow>) {
    rawBytes += typeof m.data === 'string' ? Buffer.byteLength(m.data) : 64;
    if (rawBytes > MAX_RAW_DB_BYTES) throw oversizedError('The subagent transcript is too large to read');
    msgRows.push(m);
  }

  const partsByMsg = new Map<string, PartRow[]>();
  for (const p of db
    .prepare('SELECT message_id, ordinal, type, call_id, time_created, data FROM session_part WHERE session_id = ? ORDER BY message_id ASC, ordinal ASC')
    .iterate(subagentId) as Iterable<PartRow>) {
    rawBytes += typeof p.data === 'string' ? Buffer.byteLength(p.data) : 64;
    if (rawBytes > MAX_RAW_DB_BYTES) throw oversizedError('The subagent transcript is too large to read');
    if (typeof p.message_id !== 'string') continue;
    const list = partsByMsg.get(p.message_id) ?? [];
    list.push(p);
    partsByMsg.set(p.message_id, list);
  }

  // Preflight size check without writing blobs to disk: rejected oversized
  // transcripts leave no blob files behind.
  const placeholder = 'x'.repeat(ctx.savedPathBudget ?? 8192);
  buildTranscriptEvents(msgRows, partsByMsg, baseModel, {
    ...ctx,
    beginTurn: () => {},
    saveImage: (_data, mediaType) => ({ path: placeholder, mediaType, width: Number.MAX_SAFE_INTEGER, height: Number.MAX_SAFE_INTEGER }),
    saveBlob: () => placeholder,
    copyBlob: () => placeholder,
  });

  return buildTranscriptEvents(msgRows, partsByMsg, baseModel, ctx);
}

// Reads an OpenCode 2 child session's transcript from `opencode.db` as protocol
// events for `threads.subagent`. Fails closed unless `parentSessionId` is a
// non-empty ancestor of `subagentId` in `session_v2` (up to MAX_ANCESTOR_HOPS).
export function readOpencodeSubagentTranscript(
  dbPath: string,
  parentSessionId: string,
  subagentId: string,
  ctx: NormalizerContext,
): SubagentRead | null {
  if (!parentSessionId || !subagentId || !isRegularFile(dbPath)) return null;
  let db: DatabaseSync;
  try {
    db = openSqlite(dbPath, { readOnly: true, timeout: 250 });
  } catch {
    return null;
  }
  try {
    db.exec('BEGIN');
    if (!hasTables(db, ['session_v2', 'session_message', 'session_part'])) return null;
    const owned = verifySubagentOwnership(db, parentSessionId, subagentId);
    if (!owned) return null;
    return readTranscriptFromDb(db, subagentId, parseModelObj(owned.model), ctx);
  } finally {
    try {
      db.exec('ROLLBACK');
    } catch {
      // No active transaction.
    }
    db.close();
  }
}

type CachedRead = { kind: 'parsed'; value: SubagentRead } | { kind: 'refused'; message: string };

// Bounded cache keyed by (dbPath, cwd, parentSessionId, subagentId) and
// validated against an in-transaction SQLite snapshot stamp of that child
// session (no -wal/-shm visibility race). Transient SQLITE_BUSY / missing
// outcomes are never cached.
export class OpencodeSubagentTranscripts {
  private entries = new Map<string, { stamp: string; result: CachedRead; bytes: number }>();
  private bytes = 0;

  read(dbPath: string, parentSessionId: string, subagentId: string, ctx: NormalizerContext): SubagentRead | null {
    if (!parentSessionId || !subagentId || !isRegularFile(dbPath)) return null;
    const db = openSqlite(dbPath, { readOnly: true, timeout: 250 });
    try {
      db.exec('BEGIN');
      if (!hasTables(db, ['session_v2', 'session_message', 'session_part'])) return null;
      const owned = verifySubagentOwnership(db, parentSessionId, subagentId);
      if (!owned) return null;

      const msgAgg = db
        .prepare('SELECT COUNT(*) AS c, COALESCE(MAX(seq), 0) AS s FROM session_message WHERE session_id = ?')
        .get(subagentId) as { c?: unknown; s?: unknown } | undefined;
      const partAgg = db
        .prepare('SELECT COUNT(*) AS c, COALESCE(MAX(time_updated), 0) AS u, COALESCE(SUM(length(data)), 0) AS b FROM session_part WHERE session_id = ?')
        .get(subagentId) as { c?: unknown; u?: unknown; b?: unknown } | undefined;
      const stamp = `${String(owned.timeBusy ?? '')}:${String(owned.timeIdle ?? '')}:${String(msgAgg?.c ?? 0)}:${String(msgAgg?.s ?? 0)}:${String(partAgg?.c ?? 0)}:${String(partAgg?.u ?? 0)}:${String(partAgg?.b ?? 0)}`;

      const key = `${dbPath}\0${ctx.cwd}\0${parentSessionId}\0${subagentId}`;
      const before = this.entries.get(key);
      if (before?.stamp === stamp) {
        if (before.result.kind === 'refused') throw new Error(before.result.message);
        return before.result.value;
      }

      let result: CachedRead;
      try {
        result = { kind: 'parsed', value: readTranscriptFromDb(db, subagentId, parseModelObj(owned.model), ctx) };
      } catch (e) {
        // Never cache transient SQLite lock/busy errors; only cache deterministic size refusals.
        if (!(e instanceof Error) || !oversizedErrors.has(e)) throw e;
        result = { kind: 'refused', message: e.message.slice(0, 500) };
      }

      const bytes = Buffer.byteLength(JSON.stringify(result));
      if (before) {
        this.entries.delete(key);
        this.bytes -= before.bytes;
      }
      while (this.entries.size >= CACHE_ENTRIES || this.bytes + bytes > CACHE_BYTES) {
        const first = this.entries.keys().next().value;
        if (!first) break;
        this.bytes -= this.entries.get(first)!.bytes;
        this.entries.delete(first);
      }
      this.entries.set(key, { stamp, result, bytes });
      this.bytes += bytes;
      if (result.kind === 'refused') throw new Error(result.message);
      return result.value;
    } finally {
      try {
        db.exec('ROLLBACK');
      } catch {
        // No active transaction.
      }
      db.close();
    }
  }
}
