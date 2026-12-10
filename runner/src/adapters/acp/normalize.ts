// Turns ACP's session/update notifications into the runner's events. Pure
// apart from NormalizerContext, so recorded agent output can be fed straight
// through it in tests.
import crypto from 'node:crypto';
import path from 'node:path';
import type { ImageRef, PlanEntry, ToolKind } from '../../protocol.ts';
import { diffLines } from '../../diff.ts';
import { displayPath, truncateInput } from '../../tools.ts';
import { firstLineSafely } from '../../safe-cut.ts';
import { isCodeModeVisualCall } from '../../visual-tool.ts';
import { isPlainObject } from './plain-object.ts';
import { antigravityMcpCall } from './agy-mcp-call.ts';
import { agentPath } from '../../code-writes.ts';
import { truncateResultText, type NormalizerContext } from '../context.ts';
import type { AdapterOutput } from '../types.ts';

export { isPlainObject };

// The reason to show for a denied call. Keep the provider's result intact
// in the adapter, which also reads it for executor and quota failures.
// A background shell reported by an ACP shell tool result (OpenCode 2 moves
// explicit or timed-out commands to the background with metadata { shellID,
// status: "running", pid } and wakes the session when they exit).
export type AcpBackgroundShell = {
  id: string;
  status: 'running' | 'ended';
  pid?: number;
  description?: string;
};

// A background sub-agent reported by an ACP subagent tool result (OpenCode 2
// returns metadata { sessionID, status: "running" } immediately and wakes the
// parent session with <background-result kind="subagent"> when it goes idle).
export type AcpSubagent = {
  id: string;
  itemId: string;
  parentId?: string;
  status: 'running' | 'completed' | 'failed' | 'stopped';
  description?: string;
  agentType?: string;
  model?: string;
  resumed?: boolean;
  startedAt?: number;
};

export type OpencodeChildSession = {
  id: string;
  parentId?: string;
  depth?: number;
  title?: string;
};

export function childSessionOf(u: unknown): OpencodeChildSession | undefined {
  if (!isPlainObject(u) || !isPlainObject(u._meta)) return undefined;
  const raw = u._meta['opencode/child-session'];
  if (!isPlainObject(raw) || typeof raw.id !== 'string' || !raw.id.trim()) return undefined;
  return {
    id: raw.id.trim(),
    ...(typeof raw.parentID === 'string' && raw.parentID.trim() ? { parentId: raw.parentID.trim() } : {}),
    ...(typeof raw.depth === 'number' && Number.isInteger(raw.depth) ? { depth: raw.depth } : {}),
    ...(typeof raw.title === 'string' && raw.title.trim() ? { title: raw.title.trim() } : {}),
  };
}

export type AcpOutput = AdapterOutput & { toolRefusal?: string; backgroundShell?: AcpBackgroundShell; subagent?: AcpSubagent };

export type OpenAcpTool = {
  id: string;
  acpKind?: string;
  name?: string;
  title?: string;
  wrapped?: boolean;
  unwrapped?: boolean;
  ran?: boolean;
  emitted?: boolean;
  asked?: boolean;
  allowed?: boolean;
  // When the tool was first seen (the stall watchdog's look at a shell).
  startedAt?: number;
};

export type AcpToolCall = {
  toolCallId?: string;
  title?: string;
  name?: string;
  kind?: string;
  status?: string;
  locations?: { path?: string }[];
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: AcpToolContent[];
};

type AcpBlock = { type?: string; text?: string; data?: string; mimeType?: string };
type AcpToolContent = { type?: string; content?: AcpBlock; path?: string; newText?: string; oldText?: string | null };

type Tool = {
  id: string;
  childId?: string;
  // Its input came from Cursor's MCP wrapper, which later frames don't replace.
  unwrapped?: boolean;
  // The row's item id: the call's own, or the request's it took over
  // (askedFor).
  row: string;
  emitted: boolean;
  done: boolean;
  acpKind?: string;
  name?: string;
  title?: string;
  input: Record<string, unknown>;
  paths: string[];
  namedPaths: string[];
  output: AcpToolContent[];
  rawOutput?: unknown;
  diffed: Set<string>;
  // A call through Grok's use_tool (useToolCall), and once it names the
  // tool it calls.
  wrapped?: boolean;
  resolved?: boolean;
  // Known only from a permission request so far, with the previews it
  // carried, kept apart from what the call's own updates later say.
  asked?: boolean;
  // Said by the agent to be running or over (in_progress, completed,
  // failed): a frame that only proposes it (Antigravity's pending "Run
  // create_file?") doesn't count.
  ran?: boolean;
  // Whether the request was let go ahead, once it's answered.
  allowed?: boolean;
  // Why Threadbear refused the request without asking the user.
  refusal?: string;
  // The files the request named outright (namedFiles).
  askedFiles?: string[];
  // When a tool runs under a second ID, keep the approval link even if
  // both rows are already visible and their IDs can no longer be merged.
  approvalLink?: { kind: 'uses' | 'usedBy'; toolCallId: string };
  askedDiffs?: AcpToolContent[];
  startedAt: number;
};

function toolKind(acp: string | undefined): ToolKind {
  switch (acp) {
    case 'read':
      return 'read';
    case 'edit':
    case 'delete':
    case 'move':
      return 'edit';
    case 'search':
      return 'search';
    case 'execute':
      return 'command';
    case 'fetch':
      return 'web';
    default:
      return 'other';
  }
}

// Every file a permission request names, from what the agent says it touches
// and from the tool's own arguments, as one could say less than the other.
// A check takes all of them: more names only makes it stricter.
const PATH_KEY = /path|file|dest|target|document|searchdirectory|^to$|^from$/i;
const TEXT_KEY = /^(?:target|replacement|code)?content$|^instruction$|^description$/i;
const PATCH_KEY = /^(?:patch|diff)(?:_?text)?$/i;
// The files a patch body names: unified diffs and the `*** Update File:` kind.
const PATCH_HEADER = /^(?:\*\*\* (?:Add|Update|Delete) File: |\*\*\* Move to: |\+\+\+ |--- |Index: |(?:rename|copy) (?:from|to) |diff --git )(.+)$/gm;

function pathsIn(v: unknown, key: string, out: Set<string>, depth: number, anyPatchHeader = true): void {
  if (depth > 8) return;
  if (typeof v === 'string') {
    // A key about text (Antigravity's TargetContent, ReplacementContent,
    // Instruction) holds words, not a file, whatever else it's called.
    if (v && PATH_KEY.test(key) && !TEXT_KEY.test(key)) out.add(v);
    if ((anyPatchHeader || PATCH_KEY.test(key)) && v.includes('\n')) {
      for (const m of v.matchAll(PATCH_HEADER)) {
        // A git header names two (`diff --git a/x b/y`), and git quotes a
        // name with odd characters in it: each one counts, unquoted
        // (Gemini's tenth review, 20 Nov 2026).
        const line = m[1].trim();
        const names = m[0].startsWith('diff --git ') ? line.split(/ (?=["]?b\/)/) : [line];
        for (const name of names) {
          const p = name.trim().replace(/^"(.*)"$/, '$1').replace(/^[ab]\//, '').split('\t')[0].replace(/^"(.*)"$/, '$1');
          if (p && p !== '/dev/null') out.add(p);
        }
      }
    }
  } else if (Array.isArray(v)) {
    for (const x of v) pathsIn(x, key, out, depth + 1, anyPatchHeader);
  } else if (isPlainObject(v)) {
    for (const [k, x] of Object.entries(v)) pathsIn(x, k, out, depth + 1, anyPatchHeader);
  }
}

// The files a call names outright: its locations and diffs, or failing
// those, every path its arguments name. Not what requestPaths finds in a
// file's new text (a `--- ` line in a Markdown file), which would keep a
// call from being matched with its request (askedFor; Gemini's review, 20
// Nov 2026).
function namedFiles(call: AcpToolCall): string[] {
  const out = new Set<string>();
  for (const l of Array.isArray(call.locations) ? call.locations : []) if (typeof l?.path === 'string' && l.path) out.add(l.path);
  for (const c of Array.isArray(call.content) ? call.content : []) if (c?.type === 'diff' && typeof c.path === 'string' && c.path) out.add(c.path);
  if (!out.size) pathsIn(call.rawInput, '', out, 0, false);
  return [...out];
}

function hasAbsoluteFiles(files: string[]): boolean {
  return files.length > 0 && files.every((p) => path.isAbsolute(p));
}

export function requestPaths(call: AcpToolCall): string[] {
  const out = new Set<string>();
  for (const l of Array.isArray(call.locations) ? call.locations : []) if (typeof l?.path === 'string' && l.path) out.add(l.path);
  for (const c of Array.isArray(call.content) ? call.content : []) if (c?.type === 'diff' && typeof c.path === 'string' && c.path) out.add(c.path);
  pathsIn(call.rawInput, '', out, 0);
  return [...out];
}

// The arguments of the plain file tools the agents have, where what's named
// is all there is. Any other shape might write somewhere nobody has found:
// such a call can't be covered by "Always allow". Grok's requests say which
// of its tools as `variant` ("Write"), which names no place.
const PLAIN_EDIT_STRING_KEYS = new Set([
  'filepath',
  'file_path',
  'path',
  'targetfile',
  'content',
  'codecontent',
  'oldstring',
  'newstring',
  'old_string',
  'new_string',
  'targetcontent',
  'replacementcontent',
  'diff',
  'description',
  'instruction',
  'variant',
]);
const PLAIN_EDIT_BOOL_KEYS = new Set(['replaceall', 'replace_all', 'allowmultiple', 'overwrite', 'append']);
const PLAIN_EDIT_NUMBER_KEYS = new Set(['startline', 'endline']);

// Whether a patch among the arguments has a file header that can't be read
// for certain: a quoted or escaped name, a name with spaces in it, a tab
// right after the marker, or a `diff --git` line without a/ and b/. Such a
// patch could name a file the paths above don't (Gemini's eleventh review,
// 20 Nov 2026), so it's an edit nobody has checked.
const HEADER_LINE = /^(\*\*\* (?:Add|Update|Delete) File:|\*\*\* Move to:|\+\+\+|---|Index:|(?:rename|copy) (?:from|to)|diff --git)([ \t])(.*)$/gm;
export function hasOddPatchHeader(v: unknown, depth = 0): boolean {
  if (depth > 8) return true;
  if (typeof v === 'string') {
    if (!v.includes('\n')) return false;
    for (const m of v.matchAll(HEADER_LINE)) {
      const [, marker, sep, rest] = m;
      if (marker === 'diff --git') {
        if (!/^a\/\S+ b\/\S+$/.test(rest)) return true;
        continue;
      }
      // A unified diff's name may be followed by a tab and a timestamp.
      const name = rest.split('\t')[0];
      if (sep !== ' ' || /[\s"\\]/.test(name)) return true;
    }
    return false;
  }
  if (Array.isArray(v)) return v.some((x) => hasOddPatchHeader(x, depth + 1));
  if (v && typeof v === 'object') return Object.values(v).some((x) => hasOddPatchHeader(x, depth + 1));
  return false;
}

// Grok's tool names, as `variant`, that only write the files they name.
const EDIT_VARIANTS = new Set(['Write', 'Edit', 'MultiEdit', 'StrReplace']);

export function isPlainEdit(input: Record<string, unknown>): boolean {
  if (hasOddPatchHeader(input)) return false;
  return Object.entries(input).every(([k, v]) => {
    const lower = k.toLowerCase();
    if (PLAIN_EDIT_NUMBER_KEYS.has(lower)) return typeof v === 'number' && Number.isInteger(v) && v >= 1;
    if (PLAIN_EDIT_BOOL_KEYS.has(lower)) return typeof v === 'boolean';
    return PLAIN_EDIT_STRING_KEYS.has(lower) && typeof v === 'string' && (lower !== 'variant' || EDIT_VARIANTS.has(v));
  });
}

// Whether an edit's rawInput actually carries what it writes (new text, a
// complete text diff, or a list of edit chunks). An edit naming only its file
// path or a binary-diff summary is opaque, like Codex's apply_patch, so Auto's
// reviewer skips it.
const EDIT_TEXT_KEYS = new Set(['content', 'codecontent', 'new_string', 'newstring', 'new_text', 'newtext', 'replacement', 'replacementcontent', 'text', 'body']);
const FULL_FILE_KEYS = new Set(['content', 'codecontent', 'text', 'body']);
const OLD_TEXT_KEYS = new Set(['old_string', 'oldstring', 'old_text', 'oldtext', 'targetcontent']);
const NEW_TEXT_KEYS = new Set(['new_string', 'newstring', 'new_text', 'newtext', 'replacement', 'replacementcontent']);
const EDIT_DIFF_KEYS = new Set(['diff', 'patch']);
const EDIT_LIST_KEYS = new Set(['edits', 'changes', 'replacementchunks']);
const BINARY_DIFF_LINE = /^(?:Binary files\b.*\bdiffer|Files\b.*\bdiffer|GIT binary patch)\s*$/m;
const UNIFIED_HUNK = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/m;
const DIFF_CHANGE_LINE = /^[+-](?![+-]{2})/m;
const APPLY_PATCH_BLOCK = /^\*\*\* (?:Add|Update|Delete) File: \S+/m;

export function isCompleteDiff(s: string): boolean {
  if (!s.trim() || BINARY_DIFF_LINE.test(s)) return false;
  if (UNIFIED_HUNK.test(s) && DIFF_CHANGE_LINE.test(s)) return true;
  if (APPLY_PATCH_BLOCK.test(s) && (DIFF_CHANGE_LINE.test(s) || /^\*\*\* Delete File: \S+/m.test(s))) return true;
  return false;
}

export function hasEditContent(input: Record<string, unknown>, depth = 0): boolean {
  if (depth > 4) return false;
  let found = false;
  for (const [k, v] of Object.entries(input)) {
    const lower = k.toLowerCase();
    if (EDIT_DIFF_KEYS.has(lower)) {
      if (typeof v !== 'string' || !isCompleteDiff(v)) return false;
      found = true;
    } else if (EDIT_TEXT_KEYS.has(lower) && typeof v === 'string') {
      found = true;
    } else if (EDIT_LIST_KEYS.has(lower)) {
      if (!Array.isArray(v) || v.length === 0 || !v.every((x) => isPlainObject(x) && hasEditContent(x, depth + 1))) return false;
      found = true;
    }
  }
  return found;
}

function singleReplacementMatches(oldText: string, newText: string, oldVal: string, newVal: string): boolean {
  if (!oldVal) return false;
  let idx = oldText.indexOf(oldVal);
  while (idx !== -1) {
    if (oldText.slice(0, idx) + newVal + oldText.slice(idx + oldVal.length) === newText) return true;
    idx = oldText.indexOf(oldVal, idx + 1);
  }
  return false;
}

// Character range [start, end) for 1-indexed inclusive line bounds in text.
function lineRange(text: string, startLine?: number, endLine?: number): [number, number] | undefined {
  if (startLine === undefined && endLine === undefined) return [0, text.length];
  const starts: number[] = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1);
  const lineCount = text.length > 0 && text.endsWith('\n') ? starts.length - 1 : starts.length;
  const from = startLine ?? 1;
  const to = endLine ?? lineCount;
  if (from < 1 || to < from || from > lineCount || to > lineCount) return undefined;
  return [starts[from - 1], to < lineCount ? starts[to] : text.length];
}

// Whether every ACP content diff preview agrees with what rawInput says it
// writes. Contradictory or unverifiable previews bypass Auto's reviewer.
export function diffsAgreeWithInput(diffs: Record<string, unknown>[], input: Record<string, unknown>, cwd: string): boolean {
  if (!diffs.length) return true;
  const seenPaths = new Set<string>();
  for (const d of diffs) {
    if (typeof d.path !== 'string' || !d.path || typeof d.newText !== 'string') return false;
    if (d.oldText !== undefined && d.oldText !== null && typeof d.oldText !== 'string') return false;
    const abs = absolutePath(d.path, cwd);
    if (seenPaths.has(abs)) return false;
    seenPaths.add(abs);
  }
  if (diffs.length !== 1) return false;
  const d = diffs[0];
  const newText = d.newText as string;
  const oldText = typeof d.oldText === 'string' ? d.oldText : undefined;

  let fullVal: string | undefined;
  let oldVal: string | undefined;
  let newVal: string | undefined;
  let replaceAll = false;
  let append = false;
  let startLine: number | undefined;
  let endLine: number | undefined;
  let fullCount = 0;
  let newCount = 0;
  let oldCount = 0;
  for (const [k, v] of Object.entries(input)) {
    const lower = k.toLowerCase();
    if (EDIT_DIFF_KEYS.has(lower) || EDIT_LIST_KEYS.has(lower)) return false;
    if (FULL_FILE_KEYS.has(lower)) {
      if (typeof v !== 'string') return false;
      fullVal = v;
      fullCount++;
    } else if (NEW_TEXT_KEYS.has(lower)) {
      if (typeof v !== 'string') return false;
      newVal = v;
      newCount++;
    } else if (OLD_TEXT_KEYS.has(lower)) {
      if (typeof v !== 'string') return false;
      oldVal = v;
      oldCount++;
    } else if (lower === 'replaceall' || lower === 'replace_all' || lower === 'allowmultiple') {
      if (typeof v !== 'boolean') return false;
      replaceAll = v;
    } else if (lower === 'append') {
      if (typeof v !== 'boolean') return false;
      append = v;
    } else if (lower === 'startline') {
      if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) return false;
      startLine = v;
    } else if (lower === 'endline') {
      if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) return false;
      endLine = v;
    }
  }
  if (fullCount === 1 && newCount === 0 && oldCount === 0) {
    if (startLine !== undefined || endLine !== undefined) return false;
    return append ? oldText !== undefined && newText === oldText + fullVal : newText === fullVal;
  }
  if (fullCount === 0 && newCount === 1 && oldCount === 1 && oldText !== undefined && oldVal !== undefined && newVal !== undefined) {
    const range = lineRange(oldText, startLine, endLine);
    if (!range) return false;
    const [rangeStart, rangeEnd] = range;
    const suffixLen = oldText.length - rangeEnd;
    if (newText.length < rangeStart + suffixLen) return false;
    if (newText.slice(0, rangeStart) !== oldText.slice(0, rangeStart)) return false;
    if (suffixLen > 0 && newText.slice(newText.length - suffixLen) !== oldText.slice(rangeEnd)) return false;
    const oldSlice = oldText.slice(rangeStart, rangeEnd);
    const newSlice = newText.slice(rangeStart, newText.length - suffixLen);
    if (replaceAll) return oldVal !== '' && oldSlice.includes(oldVal) && oldSlice.replaceAll(oldVal, newVal) === newSlice;
    return singleReplacementMatches(oldSlice, newSlice, oldVal, newVal);
  }
  return false;
}

// Kinds whose paths say what a call will change.
export function writesFiles(kind: string | undefined): boolean {
  return kind === 'edit' || kind === 'delete' || kind === 'move';
}


const firstLine = (s: string): string => firstLineSafely(s, 200, '…');

// The threadbear tools reach the agent as an MCP server; called
// `threadbear_end_turn` there (Cursor's "threadbear: end_turn"), and
// mcp__threadbear__end_turn everywhere else.
export function canonicalToolName(name: string): string {
  const m = /^threadbear[_:.\-\s]+(.+)$/.exec(name);
  return m ? `mcp__threadbear__${m[1]}` : name;
}

// Grok calls a deferred tool (an MCP server's, threadbear's among them)
// through its own `use_tool`, as `{ tool_name: "threadbear__end_turn",
// tool_input: {...} }`. Its first frame is titled use_tool and only a later
// one names the tool, so the shape is enough once the call has been seen as
// use_tool by its title or name. Not the shape alone, nor Grok's `variant`
// in it: any tool's arguments can say those, and would pass for end_turn
// (Codex's review, 16 Nov 2026).
function useToolCall(u: AcpToolCall, t: Tool): { name: string; input: Record<string, unknown> } | undefined {
  // Before its row is out: a call seen as something else can't become one.
  if (!t.emitted && [u.title, u.name].includes('use_tool')) t.wrapped = true;
  const raw = u.rawInput;
  if (!isPlainObject(raw) || typeof raw.tool_name !== 'string' || !raw.tool_name || !isPlainObject(raw.tool_input)) return undefined;
  if (!t.wrapped) return undefined;
  t.resolved = true;
  return { name: raw.tool_name, input: raw.tool_input };
}

export class AcpNormalizer {
  private ctx: NormalizerContext;
  private tools = new Map<string, Tool>();
  // Child-session tool frames (OpenCode sub-agents): kept separate from
  // `this.tools` so they never emit parent rows, count in `hasRunningTools`,
  // or close in `closeOpen`, while preserving merged frame history for
  // permission checks (Finding 1, 30 Nov 2026).
  private childTools = new Map<string, Tool>();
  private text?: { messageId?: string; itemId: string; text: string };
  private thought?: { messageId?: string; itemId: string; text: string };
  private lastAssistant = '';
  costUsd?: number;

  private movesAskedCalls: boolean;
  // Cursor: an MCP call's rawInput is { providerIdentifier, toolName, args },
  // and its result only says it worked, with the arguments as its content.
  private wrapsMcpCalls: boolean;
  // Antigravity's `agy`: call_mcp_tool { ServerName, ToolName, Arguments }.
  private callsMcpTool: boolean;
  // What Threadbear's own MCP server answered a call of one of its tools
  // (adapter.ts), matched by tool and input: for an agent whose frames don't
  // carry it, the runner's only way to see the real tool output.
  private ownResult?: (tool: string, input: Record<string, unknown>, ok: boolean) => { ok: boolean; text: string } | undefined;
  private now: () => number;

  constructor(
    ctx: NormalizerContext,
    o: {
      movesAskedCalls?: boolean;
      wrapsMcpCalls?: boolean;
      callsMcpTool?: boolean;
      ownResult?: (tool: string, input: Record<string, unknown>, ok: boolean) => { ok: boolean; text: string } | undefined;
      now?: () => number;
    } = {},
  ) {
    this.ctx = ctx;
    this.movesAskedCalls = o.movesAskedCalls === true;
    this.wrapsMcpCalls = o.wrapsMcpCalls === true;
    this.callsMcpTool = o.callsMcpTool === true;
    this.ownResult = o.ownResult;
    this.now = o.now ?? Date.now;
  }

  pendingAssistantText(): string {
    return this.text?.text ?? '';
  }

  // The last reply's words, for a Plan first thread's plan card.
  takeLastAssistantText(): string {
    const t = this.lastAssistant;
    this.lastAssistant = '';
    return t;
  }

  handle(update: unknown): AcpOutput[] {
    if (!isPlainObject(update)) return [];
    const out: AcpOutput[] = [];
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
        this.chunk(update, 'text', out);
        break;
      case 'agent_thought_chunk':
        this.chunk(update, 'thought', out);
        break;
      case 'tool_call':
      case 'tool_call_update':
        this.flush(out);
        this.toolUpdate(update as AcpToolCall, out);
        break;
      case 'plan':
        this.flush(out);
        if (Array.isArray(update.entries)) out.push({ kind: 'event', event: { type: 'plan.updated', entries: planEntries(update.entries) } });
        break;
      case 'usage_update':
        if (typeof update.used === 'number') out.push({ kind: 'context', contextTokens: update.used, ...(typeof update.size === 'number' ? { contextWindow: update.size } : {}) });
        if (isPlainObject(update.cost) && update.cost.currency === 'USD' && typeof update.cost.amount === 'number') this.costUsd = update.cost.amount;
        break;
      // user_message_chunk, modes, commands and anything newer: nothing to show.
    }
    return out;
  }

  private chunk(update: Record<string, unknown>, which: 'text' | 'thought', out: AdapterOutput[]): void {
    const block = (isPlainObject(update.content) ? update.content : {}) as AcpBlock;
    if (block.type !== 'text' || typeof block.text !== 'string' || !block.text) return;
    const messageId = typeof update.messageId === 'string' ? update.messageId : undefined;
    const open = which === 'text' ? this.text : this.thought;
    if (which === 'text') this.flushThought(out);
    else this.flushText(out);
    let current = open;
    if (!current || (messageId && current.messageId && current.messageId !== messageId)) {
      if (which === 'text') this.flushText(out);
      else this.flushThought(out);
      current = { messageId, itemId: crypto.randomUUID(), text: '' };
      if (which === 'text') this.text = current;
      else this.thought = current;
    }
    current.text += block.text;
    out.push({ kind: 'delta', delta: { type: which === 'text' ? 'assistant.text.delta' : 'reasoning.delta', itemId: current.itemId, text: block.text } });
  }

  private flushText(out: AdapterOutput[]): void {
    const t = this.text;
    this.text = undefined;
    if (!t?.text) return;
    this.lastAssistant = t.text;
    out.push({ kind: 'event', event: { type: 'assistant.text', itemId: t.itemId, text: t.text } });
  }

  private flushThought(out: AdapterOutput[]): void {
    const t = this.thought;
    this.thought = undefined;
    if (t?.text) out.push({ kind: 'event', event: { type: 'reasoning', itemId: t.itemId, text: t.text } });
  }

  // Closes what's being written, before a tool row or the end of a turn.
  flush(out: AdapterOutput[] = []): AdapterOutput[] {
    this.flushThought(out);
    this.flushText(out);
    return out;
  }

  private tool(id: string): Tool {
    let t = this.tools.get(id);
    if (!t) {
      t = { id, row: id, emitted: false, done: false, input: {}, paths: [], namedPaths: [], output: [], diffed: new Set(), startedAt: this.now() };
      this.tools.set(id, t);
      this.pruneTools(this.tools);
    }
    return t;
  }

  // Prefer evicting completed tool history so long-running unfinished tools
  // (e.g. a quiet foreground shell) are retained for stall-watchdog checks.
  private pruneTools(map: Map<string, Tool>): void {
    if (map.size <= 500) return;
    for (const [key, tool] of map) {
      if (map.size <= 500) return;
      if (tool.done) map.delete(key);
    }
    while (map.size > 2000) {
      map.delete(map.keys().next().value!);
    }
  }

  private merge(t: Tool, u: AcpToolCall): void {
    if (typeof u.kind === 'string') t.acpKind = u.kind;
    if (typeof u.name === 'string' && u.name && !t.unwrapped) t.name = u.name;
    if (typeof u.title === 'string' && u.title) t.title = u.title;
    const wrapped = useToolCall(u, t);
    const agyCall = this.callsMcpTool ? antigravityMcpCall(u) : undefined;
    if (wrapped) {
      // The row is the tool it calls, so the runner sees end_turn as
      // end_turn: named `use_tool`, every Grok review's verdict went unseen
      // and the thread it reviewed slept on (16 Nov 2026, 53cd067b).
      t.name = wrapped.name;
      t.input = wrapped.input;
    } else if (
      this.wrapsMcpCalls &&
      isPlainObject(u.rawInput) &&
      typeof u.rawInput.providerIdentifier === 'string' &&
      u.rawInput.providerIdentifier.trim() &&
      typeof u.rawInput.toolName === 'string' &&
      u.rawInput.toolName.trim() &&
      isPlainObject(u.rawInput.args)
    ) {
      // Cursor's wrapper: the row is the tool it calls, with that tool's
      // arguments, so MCP tool fields reach the runner (27 Nov 2026).
      t.name = `mcp__${u.rawInput.providerIdentifier}__${u.rawInput.toolName}`;
      t.input = u.rawInput.args;
      t.unwrapped = true;
    } else if (agyCall) {
      // `agy acp`'s wrapper, as Cursor's: the row is the tool it calls.
      t.name = `mcp__${agyCall.server}__${agyCall.tool}`;
      t.input = agyCall.args ?? {};
      t.unwrapped = true;
    } else if (isPlainObject(u.rawInput) && Object.keys(u.rawInput).length && !t.unwrapped) t.input = u.rawInput;
    // Everything this call has ever named, however it was named.
    for (const p of requestPaths(u)) if (!t.paths.includes(p)) t.paths.push(p);
    // An absolute location can supersede earlier relative input. Patch-like
    // lines in a file body are only relevant to the permission checks above.
    const named = namedFiles(u);
    if (hasAbsoluteFiles(named)) t.namedPaths = t.namedPaths.filter((p) => path.isAbsolute(p));
    for (const p of named) {
      // A later update can repeat a relative argument after confirming it.
      if (!t.namedPaths.includes(p) && !t.namedPaths.includes(path.resolve(this.ctx.cwd, p))) t.namedPaths.push(p);
    }
    if (Array.isArray(u.content)) t.output = u.content;
    if (u.rawOutput !== undefined) t.rawOutput = u.rawOutput;
  }

  // A permission request carries the call as the agent sees it then. Its
  // row comes out only when a card is put up (showCall), as the card names
  // it, or when the call's own updates say it runs: one allowed without a
  // card may be run under another id (Antigravity's create_file, 20 Nov
  // 2026), and a row for the request would be left open, then failed.
  noteCall(call: AcpToolCall): { id: string; row: string; paths: string[]; kind?: string; input: Record<string, unknown>; title?: string; name?: string; hasPreview: boolean } {
    const id = typeof call.toolCallId === 'string' && call.toolCallId ? call.toolCallId : crypto.randomUUID();
    const t = this.tool(id);
    t.asked = true;
    this.merge(t, call);
    const diffs = (Array.isArray(call.content) ? call.content : []).filter((c) => c?.type === 'diff');
    if (diffs.length) t.askedDiffs = diffs;
    t.askedFiles = namedFiles(call);
    const hasPreview =
      t.diffed.size > 0 ||
      [...t.output, ...(t.askedDiffs ?? [])].some((c) => c?.type === 'diff' && typeof c.path === 'string' && typeof c.newText === 'string');
    return { id, row: t.row, paths: [...t.paths], kind: t.acpKind, input: t.input, title: t.title, name: t.name, hasPreview };
  }

  // Merges a child-session tool frame (OpenCode sub-agent `tool_call`,
  // `tool_call_update`, or `session/request_permission`) into `childTools`
  // without registering a parent transcript row. Returns the full merged view
  // across all frames seen for this child tool call, plus any nested background
  // shell or sub-agent announced when the child tool call finishes.
  noteChildCall(childId: string, call: AcpToolCall, opts: { asked?: boolean } = {}): {
    id: string;
    row: string;
    paths: string[];
    kind?: string;
    input: Record<string, unknown>;
    title?: string;
    name?: string;
    hasPreview: boolean;
    backgroundShell?: AcpBackgroundShell;
    subagent?: AcpSubagent;
  } {
    const id = typeof call.toolCallId === 'string' && call.toolCallId ? call.toolCallId : crypto.randomUUID();
    const key = `${childId}\0${id}`;
    let t = this.childTools.get(key);
    if (!t) {
      t = { id, childId, row: id, emitted: false, done: false, input: {}, paths: [], namedPaths: [], output: [], diffed: new Set(), startedAt: this.now() };
      this.childTools.set(key, t);
      this.pruneTools(this.childTools);
    }
    if (opts.asked) t.asked = true;
    else t.ran = true;
    this.merge(t, call);
    const diffs = (Array.isArray(call.content) ? call.content : []).filter((c) => c?.type === 'diff');
    if (diffs.length) t.askedDiffs = [...(t.askedDiffs ?? []), ...diffs];
    const hasPreview = [...t.output, ...(t.askedDiffs ?? [])].some((c) => c?.type === 'diff' && typeof c.path === 'string' && typeof c.newText === 'string');
    let backgroundShell: AcpBackgroundShell | undefined;
    let subagent: AcpSubagent | undefined;
    if ((call.status === 'completed' || call.status === 'failed') && !t.done) {
      t.done = true;
      const ok = call.status === 'completed';
      const joined = this.toolOutputText(t);
      backgroundShell = backgroundShellOf(t, ok, joined);
      subagent = backgroundShell ? undefined : subagentOf(t, ok);
    }
    return {
      id,
      row: t.row,
      paths: [...t.paths],
      kind: t.acpKind,
      input: t.input,
      title: t.title,
      name: t.name,
      hasPreview,
      ...(backgroundShell ? { backgroundShell } : {}),
      ...(subagent ? { subagent } : {}),
    };
  }

  private toolOutputText(t: Tool): string {
    const texts: string[] = [];
    const pushText = (block: unknown): void => {
      if (isPlainObject(block) && block.type === 'text' && typeof block.text === 'string') texts.push(block.text);
    };
    for (const c of t.output) {
      if (!c) continue;
      if (c.type === 'content' && c.content) pushText(c.content);
      else pushText(c);
    }
    if (!texts.length && t.rawOutput !== undefined && t.rawOutput !== null) {
      if (typeof t.rawOutput === 'string') {
        if (t.rawOutput) texts.push(t.rawOutput);
      } else if (Array.isArray(t.rawOutput)) {
        for (const item of t.rawOutput) {
          if (typeof item === 'string' && item) texts.push(item);
          else pushText(item);
        }
      } else if (isPlainObject(t.rawOutput)) {
        const said = t.rawOutput.output ?? t.rawOutput.error ?? t.rawOutput.message ?? t.rawOutput.text;
        if (typeof said === 'string' && said) texts.push(said);
        else if (isPlainObject(said)) {
          for (const v of Object.values(said)) if (typeof v === 'string' && v) texts.push(v);
        }
        if (!texts.length && Array.isArray(t.rawOutput.content)) {
          for (const item of t.rawOutput.content) pushText(item);
        }
      }
    }
    return texts.join('\n');
  }

  // How a request was answered: only one let go ahead can be the call an
  // agent then runs under another id.
  answered(id: string, allowed: boolean, refusal?: string): void {
    const t = this.tools.get(id);
    if (!t || t.done) return;
    t.allowed = allowed;
    t.refusal = refusal;
  }

  // The row for a request that's getting a card, with its preview.
  showCall(id: string): AdapterOutput[] {
    const t = this.tools.get(id);
    if (!t) return [];
    const out: AdapterOutput[] = [];
    this.emitCall(t, out);
    this.emitDiffs(t, out);
    return out;
  }

  // A call the agent opens under a new id that is plainly the one an earlier
  // request asked about, when nothing has been said under that request's id
  // since: the same kind of file change, naming the same files, each by its
  // whole path, and the request was let go ahead. Antigravity asks for
  // create_file under one id and runs it as edit_file under its step's id,
  // with no link between the two. The new call then shows on the request's
  // row, so a card's row is the one that runs; what each call has said stays
  // its own, as the permission checks read it (Codex's review, 20 Nov 2026).
  private askedFor(u: AcpToolCall, tool: Tool): { approval: Tool; exact: boolean } | undefined {
    // Only for an agent known to do it, and only once the new call says it
    // runs: a call that's only proposed may be another one entirely, still to
    // be asked about (Codex's third review, 20 Nov 2026).
    const over = u.status === 'completed' || u.status === 'failed';
    if (!this.movesAskedCalls || (!tool.ran && u.status !== 'in_progress' && !over)) return undefined;
    if (!writesFiles(tool.acpKind) || !hasAbsoluteFiles(tool.namedPaths)) return undefined;
    const files = new Set(tool.namedPaths.map((p) => path.resolve(p)));
    const partial: Tool[] = [];
    for (const t of this.tools.values()) {
      if (t === tool || !t.asked || !t.allowed || t.approvalLink || t.ran || t.done || t.acpKind !== tool.acpKind || !t.askedFiles || !hasAbsoluteFiles(t.askedFiles)) continue;
      const approved = new Set(t.askedFiles.map((p) => path.resolve(p)));
      if (![...files].every((p) => approved.has(p))) continue;
      // Use the first exact match. Once a tool ends, a unique partial
      // match can consume its approval while keeping the transcript rows.
      if (files.size === approved.size) return { approval: t, exact: true };
      if (over) partial.push(t);
    }
    if (partial.length === 1) return { approval: partial[0], exact: false };
    return undefined;
  }

  private toolUpdate(u: AcpToolCall, out: AcpOutput[]): void {
    if (typeof u.toolCallId !== 'string' || !u.toolCallId) return;
    // Later frames may name the file after the tool's row is already out.
    const had = this.tools.get(u.toolCallId);
    const canLink = !had || ((!had.emitted || !had.asked) && !had.approvalLink && had.allowed === undefined && !had.done && had.row === had.id);
    const t = this.tool(u.toolCallId);
    // Closed at a turn's end before it was ever shown: a row now would never
    // get its result.
    if (t.done && !t.emitted) return;
    this.merge(t, u);
    const match = canLink ? this.askedFor(u, t) : undefined;
    if (match) {
      const asked = match.approval;
      t.approvalLink = { kind: 'uses', toolCallId: asked.id };
      asked.approvalLink = { kind: 'usedBy', toolCallId: t.id };
      if (match.exact && !t.emitted) {
        asked.done = true;
        t.row = asked.row;
        t.emitted = asked.emitted;
        t.diffed = asked.diffed;
        t.askedDiffs = asked.askedDiffs;
      }
    }
    if (u.status === 'in_progress' || u.status === 'completed' || u.status === 'failed') t.ran = true;
    // Agents can open a call with nothing filled in yet (OpenCode: title
    // "write", rawInput {}), so the row waits for its input or its start.
    const over = u.status === 'completed' || u.status === 'failed';
    // An unseen refusal appears with its result, even when the provider
    // sends some of the call's details first.
    if (t.refusal && !t.emitted && !over) return;
    const under = u.status === 'in_progress' || over;
    // A use_tool call's row waits for the tool it names (its arguments can
    // stream in after it starts), or its row would be use_tool for good.
    const unnamed = t.wrapped && !t.resolved && !over;
    if (!unnamed && (Object.keys(t.input).length || under)) this.emitCall(t, out);
    if (t.emitted) this.emitDiffs(t, out);
    if ((u.status === 'completed' || u.status === 'failed') && !t.done) this.emitResult(t, u.status === 'completed', out);
  }

  private title(t: Tool): string {
    const command = typeof t.input.command === 'string' ? t.input.command : '';
    if (t.acpKind === 'execute' && command) return firstLine(command);
    if (writesFiles(t.acpKind) && t.paths.length === 1) return `Edit ${displayPath(t.paths[0], this.ctx.cwd)}`;
    return firstLine(t.title || t.name || t.acpKind || 'Tool');
  }

  private emitCall(t: Tool, out: AdapterOutput[]): void {
    if (t.emitted) return;
    t.emitted = true;
    const name = canonicalToolName(t.name || t.title || t.acpKind || 'tool');
    const kind = isCodeModeVisualCall(name, t.input) ? 'image' : name.startsWith('mcp__') ? 'mcp' : toolKind(t.acpKind);
    out.push({ kind: 'event', event: { type: 'tool.call', itemId: t.row, name, kind, title: this.title(t), input: truncateInput(t.input) } });
  }

  private emitDiffs(t: Tool, out: AdapterOutput[]): void {
    for (const c of [...t.output, ...(t.askedDiffs ?? [])]) {
      if (c?.type !== 'diff' || typeof c.path !== 'string' || typeof c.newText !== 'string' || t.diffed.has(c.path)) continue;
      t.diffed.add(c.path);
      out.push({ kind: 'event', event: { type: 'edit.diff', itemId: t.row, path: c.path, hunks: diffLines(typeof c.oldText === 'string' ? c.oldText : '', c.newText) } });
    }
  }

  private emitResult(t: Tool, ok: boolean, out: AcpOutput[]): void {
    t.done = true;
    const name = canonicalToolName(t.name || t.title || t.acpKind || 'tool');
    // Consume our own MCP server's recorded result on both completed and failed
    // ACP frames so failures never leave stale entries behind for later calls.
    const own = this.wrapsMcpCalls && !t.refusal && name.startsWith('mcp__threadbear__')
      ? this.ownResult?.(name.slice('mcp__threadbear__'.length), t.input, ok)
      : undefined;
    if (own && (ok || !own.ok)) {
      out.push({ kind: 'event', event: { type: 'tool.result', itemId: t.row, ok: ok && own.ok, ...truncateResultText(own.text, t.row, this.ctx), images: [] } });
      return;
    }
    const texts: string[] = [];
    const images: ImageRef[] = [];
    const pushContentBlock = (block: unknown): void => {
      if (!isPlainObject(block)) return;
      if (block.type === 'text' && typeof block.text === 'string') texts.push(block.text);
      else if (block.type === 'image' && typeof block.data === 'string' && typeof block.mimeType === 'string') {
        try {
          images.push(this.ctx.saveImage(block.data, block.mimeType, t.row));
        } catch {
          // Not an image this can save: the row still shows its text.
        }
      }
    };
    for (const c of t.output) {
      if (!c) continue;
      if (c.type === 'content' && c.content) pushContentBlock(c.content);
      else pushContentBlock(c);
    }
    if (!texts.length && t.rawOutput !== undefined && t.rawOutput !== null) {
      if (typeof t.rawOutput === 'string') {
        if (t.rawOutput) texts.push(t.rawOutput);
      } else if (Array.isArray(t.rawOutput)) {
        for (const item of t.rawOutput) {
          if (typeof item === 'string' && item) texts.push(item);
          else pushContentBlock(item);
        }
      } else if (isPlainObject(t.rawOutput)) {
        const said = t.rawOutput.output ?? t.rawOutput.error ?? t.rawOutput.message ?? t.rawOutput.text;
        if (typeof said === 'string' && said) texts.push(said);
        // Grok's MCP result: `output: { OkayOutput: "Noted: ..." }` (or its
        // error's). Dropped, end_turn's "Noted" never reached the runner.
        else if (isPlainObject(said)) {
          for (const v of Object.values(said)) if (typeof v === 'string' && v) texts.push(v);
        }
        if (!texts.length && Array.isArray(t.rawOutput.content)) {
          for (const item of t.rawOutput.content) pushContentBlock(item);
        }
      }
    }
    const joined = texts.join('\n');
    const backgroundShell = backgroundShellOf(t, ok, joined);
    const subagent = backgroundShell ? undefined : subagentOf(t, ok);
    out.push({
      kind: 'event',
      event: { type: 'tool.result', itemId: t.row, ok, ...truncateResultText(joined, t.row, this.ctx), images },
      ...(!ok && t.refusal ? { toolRefusal: t.refusal } : {}),
      ...(backgroundShell ? { backgroundShell } : {}),
      ...(subagent ? { subagent } : {}),
    });
  }

  isNewToolWork(toolCallId: string, earlierIds: ReadonlySet<string>): boolean {
    const tool = this.tools.get(toolCallId);
    if (!tool?.ran || earlierIds.has(tool.id) || earlierIds.has(tool.row)) return false;
    if (tool.approvalLink?.kind === 'uses') return !earlierIds.has(tool.approvalLink.toolCallId);
    const kind = tool.acpKind === 'other' ? undefined : tool.acpKind;
    if (tool.asked || (kind && !writesFiles(kind))) return true;
    // A write can start under a second ID before the bridge sends its paths.
    // An earlier, unused approval may still be the source of this work.
    for (const id of earlierIds) {
      const earlier = this.tools.get(id);
      if (!earlier?.asked || !earlier.allowed || earlier.approvalLink || earlier.ran || earlier.done || !writesFiles(earlier.acpKind)) continue;
      if (kind && kind !== earlier.acpKind) continue;
      const files = earlier.askedFiles;
      if (!tool.done || !hasAbsoluteFiles(tool.namedPaths) || !files || !hasAbsoluteFiles(files)) return false;
      const approved = new Set(files.map((p) => path.resolve(p)));
      if (tool.namedPaths.every((p) => approved.has(path.resolve(p)))) return false;
    }
    return true;
  }

  hasRunningTools(): boolean {
    for (const tool of this.tools.values()) {
      if (tool.ran && !tool.done && !tool.refusal) return true;
    }
    return false;
  }

  // Open tools in the current turn: running, already shown in the transcript
  // (e.g. a pending tool with input awaiting a permission reply), or on agents
  // with stable tool IDs, explicitly allowed to run. Excludes completed,
  // refused, denied, and superseded pre-approval entries.
  openTools(): OpenAcpTool[] {
    const out: OpenAcpTool[] = [];
    for (const tool of this.tools.values()) {
      if (tool.done || tool.refusal || tool.allowed === false || tool.approvalLink?.kind === 'usedBy') continue;
      if (!tool.ran && !tool.emitted && (this.movesAskedCalls || !tool.asked || tool.allowed !== true)) continue;
      out.push({
        id: tool.id,
        acpKind: tool.acpKind,
        name: tool.name,
        title: tool.title,
        wrapped: tool.wrapped,
        unwrapped: tool.unwrapped,
        ran: tool.ran,
        emitted: tool.emitted,
        asked: tool.asked,
        allowed: tool.allowed,
        startedAt: tool.startedAt,
      });
    }
    return out;
  }

  answeredChild(childId: string, id: string, allowed: boolean, refusal?: string): void {
    const t = this.childTools.get(`${childId}\0${id}`);
    if (!t) return;
    t.allowed = allowed;
    if (!allowed && refusal) t.refusal = refusal;
  }

  closeChildTools(childId: string): void {
    for (const t of this.childTools.values()) {
      if (t.childId === childId && !t.done) t.done = true;
    }
  }

  openChildTools(childId: string): OpenAcpTool[] {
    const out: OpenAcpTool[] = [];
    for (const tool of this.childTools.values()) {
      if (tool.childId !== childId) continue;
      if (tool.done || tool.refusal || tool.allowed === false) continue;
      if (!tool.ran && (!tool.asked || tool.allowed !== true)) continue;
      out.push({
        id: tool.id,
        acpKind: tool.acpKind,
        name: tool.name,
        title: tool.title,
        wrapped: tool.wrapped,
        unwrapped: tool.unwrapped,
        ran: tool.ran,
        emitted: tool.emitted,
        asked: tool.asked,
        allowed: tool.allowed,
        startedAt: tool.startedAt,
      });
    }
    return out;
  }

  // The turn has ended, or the agent has gone: no more updates are coming
  // for anything still open.
  closeOpen(reason: string): AcpOutput[] {
    const out: AcpOutput[] = this.flush();
    for (const t of this.tools.values()) {
      if (t.done) continue;
      t.done = true;
      // A refused request still needs an explanation if there was no final
      // frame. Other calls never shown stay hidden (see askedFor).
      if (t.refusal) this.emitCall(t, out);
      if (!t.emitted) continue;
      this.emitDiffs(t, out);
      out.push({
        kind: 'event',
        event: { type: 'tool.result', itemId: t.row, ok: false, text: reason, truncated: false, images: [] },
        ...(t.refusal ? { toolRefusal: t.refusal } : {}),
      });
    }
    return out;
  }
}

function planEntries(raw: unknown[]): PlanEntry[] {
  return raw.filter(isPlainObject).map((e) => ({
    text: typeof e.content === 'string' ? e.content : '',
    status: e.status === 'in_progress' || e.status === 'completed' ? e.status : 'pending',
  }));
}


const BACKGROUND_SHELL_PID = /^PID: (\d+)$/m;
const ENDED_SHELL_STATUSES = new Set(['exited', 'completed', 'killed', 'timeout']);

function positivePid(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : undefined;
}

function shellDescription(t: Tool): string {
  const desc = typeof t.input.description === 'string' ? t.input.description.trim() : '';
  if (desc) return firstLine(desc);
  const cmd = typeof t.input.command === 'string' ? t.input.command.trim() : '';
  if (cmd) return firstLine(cmd);
  return firstLine(t.title || t.name || 'shell');
}

function backgroundShellOf(t: Tool, ok: boolean, text: string): AcpBackgroundShell | undefined {
  const raw = isPlainObject(t.rawOutput) ? t.rawOutput : undefined;
  const meta = raw && isPlainObject(raw.metadata) ? raw.metadata : raw;
  const metaShellId = typeof meta?.shellID === 'string' && meta.shellID.trim() ? meta.shellID.trim() : undefined;
  const metaStatus = typeof meta?.status === 'string' ? meta.status : undefined;
  if (!metaShellId) return undefined;
  if (ok && t.acpKind === 'execute' && metaStatus === 'running') {
    const fromText = BACKGROUND_SHELL_PID.exec(text);
    const pid = positivePid(meta?.pid) ?? (fromText ? positivePid(Number(fromText[1])) : undefined);
    return { id: metaShellId, status: 'running', ...(pid !== undefined ? { pid } : {}), description: shellDescription(t) };
  }
  if ((metaStatus && ENDED_SHELL_STATUSES.has(metaStatus)) || meta?.interrupted === true) {
    return { id: metaShellId, status: 'ended' };
  }
  return undefined;
}

const SUBAGENT_TOOL_NAMES = new Set(['subagent', 'task']);

function subagentDescription(t: Tool, agentType: string | undefined): string {
  const desc = typeof t.input.description === 'string' ? t.input.description.trim() : '';
  if (desc) return firstLine(desc);
  const prompt = typeof t.input.prompt === 'string' ? t.input.prompt.trim() : '';
  if (prompt) return firstLine(prompt);
  if (agentType) return firstLine(agentType);
  return 'sub-agent';
}

function subagentStatusOf(status: string | undefined): AcpSubagent['status'] | undefined {
  switch ((status ?? '').trim().toLowerCase()) {
    case 'running':
    case 'in_progress':
      return 'running';
    case 'completed':
    case 'succeeded':
    case 'idle':
      return 'completed';
    case 'failed':
    case 'error':
      return 'failed';
    case 'interrupted':
    case 'aborted':
    case 'cancelled':
    case 'canceled':
    case 'stopped':
      return 'stopped';
    default:
      return undefined;
  }
}

function subagentOf(t: Tool, ok: boolean): AcpSubagent | undefined {
  if (!ok) return undefined;
  const raw = isPlainObject(t.rawOutput) ? t.rawOutput : undefined;
  const meta = raw && isPlainObject(raw.metadata) ? raw.metadata : raw;
  if (!meta || typeof meta.shellID === 'string') return undefined;
  const id = typeof meta.sessionID === 'string' && meta.sessionID.trim() ? meta.sessionID.trim() : undefined;
  const status = subagentStatusOf(typeof meta.status === 'string' ? meta.status : undefined);
  if (!id || !status) return undefined;
  const nameLower = (t.name ?? '').trim().toLowerCase();
  const titleLower = (t.title ?? '').trim().toLowerCase();
  const hasPrompt = typeof t.input.prompt === 'string' && t.input.prompt.trim().length > 0;
  const looksLikeSubagent =
    SUBAGENT_TOOL_NAMES.has(nameLower) ||
    SUBAGENT_TOOL_NAMES.has(titleLower) ||
    (t.acpKind !== 'execute' && hasPrompt && (t.acpKind === 'think' || id.startsWith('ses_')));
  if (!looksLikeSubagent) return undefined;
  const agentType =
    typeof t.input.agent === 'string' && t.input.agent.trim()
      ? t.input.agent.trim()
      : typeof t.input.subagent_type === 'string' && t.input.subagent_type.trim()
        ? t.input.subagent_type.trim()
        : undefined;
  const model = typeof t.input.model === 'string' && t.input.model.trim() ? t.input.model.trim() : undefined;
  const resumed = typeof t.input.sessionID === 'string' && t.input.sessionID.trim().length > 0;
  return {
    id,
    itemId: t.row,
    status,
    description: subagentDescription(t, agentType),
    ...(agentType ? { agentType } : {}),
    ...(model ? { model } : {}),
    ...(resumed ? { resumed: true } : {}),
    startedAt: t.startedAt,
  };
}

// Whether a path someone reported is inside the given folder, resolved.
export const absolutePath = (p: string, cwd: string): string => agentPath(cwd, p);
