// Threads on an agent that speaks ACP (acp/agents.ts): one process per live
// thread, and everything it wants to do comes through here first.
//
// The agent is set to ask before every tool (AcpAgent.env, or for Grok the
// hook its args load: grok-guard.ts), and each request is answered from the
// thread's permission mode at that moment. So Ask, Auto and Plan never run a
// tool unguarded, and leaving Full takes effect at once, with no new process.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EFFORT_LEVELS, isEffortLevel, type Account, type EffortLevel, type ImageRef, type ModelChoice, type PermissionMode, type Question } from '../../protocol.ts';
import { wrapStdioWithCwd, type RunnerMcpServer } from '../../agent-plugins.ts';
import type { Logger } from '../../log.ts';
import { cliBinaryKey, descendantStartedSince, followUpKillDue, hasExited, killGroup, type ProcessRegistry } from '../../proc.ts';
import { IS_WINDOWS, isLocalPath } from '../../platform.ts';
import { cardInput, displayPath, tooLongForCard, truncateInput } from '../../tools.ts';
import { agentPaths, codeWriteNote, inPatchFolder, PATCH_FOLDER_REFUSED, physicalPath, runsAsCodeByName, type CodeWrite } from '../../code-writes.ts';
import { exposure } from '../../patch-exposure.ts';
import { ACP_END_TURN_NUDGE, END_TURN_FULL_NAME, END_TURN_TOOL, endTurnRefusedUnreadNextPrompt, endTurnTaken, endTurnWantsReply, needsFromText, replyAsks } from '../../needs.ts';
import { placePictures } from '../../pictures.ts';
import { cliName, providerInfo, providerName } from '../../providers.ts';
import { firstLineSafely } from '../../safe-cut.ts';
import type { SlashCommand } from '../../slash-commands.ts';
import { cliEnv } from '../claude/adapter.ts';
import { commandRule, ruleMayCover, shellWords } from '../codex/approvals.ts';
import { targetsBound } from '../../command-targets.ts';
import { toolGuidance, type ToolDefinition } from '../codex/tools.ts';
import { fileContext, truncateResultText, type NormalizerContext } from '../context.ts';
import { formContent, formQuestions, type FormSchema } from '../elicitation.ts';
import { archiveReadTool } from '../../agent-archive.ts';
import type { Reachable } from '../../net-probe.ts';
import type { AdapterOutput, AgentAdapter, AgentSession, BackgroundTask, QuestionAnswer, SessionSink, StartSessionOptions, SubagentUpdate, ToolApprovalAnswer, TurnResult, UserInput } from '../types.ts';
import { MODEL_LIST_REFRESH_MS, SessionNetworkError, SessionNotFoundError, SessionUsageLimitError } from '../types.ts';
import { antigravityMcpSchemaDir, isAntigravityCli, newConfigScan, readScannedConfig, type AcpAgent, type ConfigScan } from './agents.ts';
import { agyPlan, isAgyAuthError } from './agy-usage.ts';
import { AcpExitedError, AcpProcess, AcpRpcError, AUTH_REQUIRED, DEFAULT_ACP_TIMINGS, failureNote, genericRpcMessage, isFatalExecutionError, laterFailure, outOfUsage, textFromUpdate, USAGE_LIMIT_TEXT_MAX, harnessLimitBanner, usageLimitReply, type AcpTimings, type InitializeResult, type RequestId } from './connection.ts';
import { AcpMcpServer } from './mcp-http.ts';
import { AcpNormalizer, absolutePath, canonicalToolName, childSessionOf, diffsAgreeWithInput, hasEditContent, hasOddPatchHeader, isPlainEdit, isPlainObject, requestPaths, writesFiles, type AcpBackgroundShell, type AcpOutput, type AcpSubagent, type AcpToolCall, type OpenAcpTool, type OpencodeChildSession } from './normalize.ts';
import { antigravityMcpCall } from './agy-mcp-call.ts';
import { ACP_LOCAL_TOOL_STALL_MS, ACP_LOOK_MS, ACP_NET_CHECK_MS, ACP_OPEN_WORK_SILENCE_MS, ACP_SLEEP_GRACE_MS, ACP_STOP_GRACE_MS, ACP_TURN_SILENCE_MS, EXECUTOR_DIAGNOSTIC_GRACE_MS, stallText, TurnWatch, UNSOLICITED_TOOL_STALL_MS, type Wait, type WatchFacts, type WatchOut, type WatchTimings } from './turn-watch.ts';
import { defaultOpencodeDb, isOpencodeSubagentIdle, opencodeSessionBusy, probeOpencodeSubagents, subagentStatusFromOutcome, type IdleGate, type OpencodeSubagentProbe } from './opencode-subagents.ts';

// Where an execute call can say it runs (OpenCode's bash tool: workdir).
const FOLDER_KEYS = ['workdir', 'cwd', 'workingDirectory', 'directory', 'dir'];
// What an execute call can carry that doesn't change what runs or where.
const BENIGN_KEYS = new Set(['description', 'timeout', 'WaitMsBeforeAsync']);

function realFolder(p: string): string | undefined {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return undefined;
  }
}

// Whether a spelled path is an explicit, canonical, symlink-free absolute path
// to an existing regular file (no extra hard links) or directory. On a
// read-only `read` or `search` call outside the thread's folder, this lets the
// card reviewer see the exact path on disk (no symlinks, `..`, `.`, `~`,
// relative paths, hard-link aliases, or special files hiding where it lands).
function isExplicitDiskPath(raw: string): boolean {
  if (!path.isAbsolute(raw) || raw.includes("\0")) return false;
  const hasTrailingSep = raw.length > 1 && raw.endsWith(path.sep);
  const trimmed = hasTrailingSep ? raw.slice(0, -1) : raw;
  if (trimmed.split(/[\\/]/).some((seg) => seg === ".." || seg === ".")) return false;
  const real = realFolder(trimmed);
  if (real === undefined || real !== trimmed) return false;
  try {
    const st = fs.lstatSync(real);
    if (hasTrailingSep ? !st.isDirectory() : !st.isFile() && !st.isDirectory()) return false;
    if (st.isFile() && st.nlink > 1) return false;
    return true;
  } catch {
    return false;
  }
}

// Argument schemas allowed when relaxing `noReview` for an explicit, canonical,
// symlink-free read/search outside the thread's folder. Any unrecognized key,
// wrong type, or traversing glob/pattern fails closed to `noReview: true`.
const READ_SEARCH_PATH_KEYS = new Set(['path', 'filepath', 'file_path', 'absolutepath', 'directorypath', 'searchpath', 'searchdirectory', 'dir', 'directory', 'cwd', 'working_directory', 'workingdirectory', 'workdir']);
const READ_SEARCH_GLOB_KEYS = new Set(['pattern', 'glob', 'include', 'includes', 'excludes', 'ignore']);
const READ_SEARCH_STRING_KEYS = new Set(['query', 'type', 'output_mode', 'description', 'toolsummary', 'toolaction', 'variant']);
const READ_SEARCH_BOOL_KEYS = new Set(['fullpath', 'isregex', 'matchperline', 'caseinsensitive', 'fixedstrings', 'multiline', '-i', '-n']);
const READ_SEARCH_NUMBER_KEYS = new Set(['offset', 'limit', 'head_limit', 'startline', 'endline', 'contentoffset', 'maxdepth', 'maxresults', 'contextlines', 'context', '-a', '-b', '-c']);
const READ_SEARCH_VARIANTS = new Set(['Read', 'Glob', 'Grep', 'LS', 'List', 'Search', 'ViewFile', 'ListDir', 'FindByName', 'GrepSearch']);

function isSafeSearchPattern(s: string): boolean {
  if (s.includes("\0")) return false;
  // Only allow flat, non-nested brace alternations of plain identifier tokens
  // (e.g. `*.{ts,tsx}`); reject any other brace syntax (e.g. `.{.,x}/secret/*`).
  let norm = s;
  if (norm.includes("{") || norm.includes("}")) {
    norm = norm.replace(/\{[A-Za-z0-9_-]+(?:,[A-Za-z0-9_-]+)*\}/g, "x");
    if (norm.includes("{") || norm.includes("}")) return false;
  }
  if (/\[[^\]]*[./\\~]/.test(norm)) return false;
  // Off Windows a backslash escapes the character after it, as in a grep
  // pattern (`\.observe\(`), so a leading one isn't a root there; it's
  // checked again with the escapes taken out, where `\/etc` is a root and
  // `\.\./` a way up. On 4 Dec 2026 the fork watch's every escaped grep of
  // Threadbear's own repo went to Mike, past the reviewer.
  const windows = process.platform === "win32";
  const forms = windows ? [norm] : [norm, norm.replace(/\\(.)/gs, "$1")];
  return forms.every((f) => !(f.startsWith("~") || f.startsWith("/") || (windows && f.startsWith("\\")) || /^[a-zA-Z]:/.test(f)) && !/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(f));
}

function inspectReadSearchArgs(inputs: Record<string, unknown>[]): { paths: string[]; valid: boolean } {
  const paths: string[] = [];
  let valid = true;
  for (const obj of inputs) {
    for (const [k, v] of Object.entries(obj)) {
      const lower = k.toLowerCase();
      if (READ_SEARCH_PATH_KEYS.has(lower)) {
        if (typeof v === 'string' && v) paths.push(v);
        else valid = false;
      } else if (READ_SEARCH_GLOB_KEYS.has(lower)) {
        if (typeof v === 'string') {
          if (!isSafeSearchPattern(v)) valid = false;
        } else if (Array.isArray(v)) {
          if (!v.every((x) => typeof x === 'string' && isSafeSearchPattern(x))) valid = false;
        } else {
          valid = false;
        }
      } else if (lower === 'extensions') {
        if (!Array.isArray(v) || !v.every((x) => typeof x === 'string' && x.length > 0 && !/[\0/\\]|\.\./.test(x))) valid = false;
      } else if (READ_SEARCH_STRING_KEYS.has(lower)) {
        if (typeof v !== 'string') valid = false;
        else if (lower === 'variant' && !READ_SEARCH_VARIANTS.has(v)) valid = false;
      } else if (READ_SEARCH_BOOL_KEYS.has(lower)) {
        if (typeof v !== 'boolean') valid = false;
      } else if (READ_SEARCH_NUMBER_KEYS.has(lower)) {
        if (typeof v !== 'number' || !Number.isFinite(v)) valid = false;
      } else {
        valid = false;
      }
    }
  }
  return { paths, valid };
}

export type AcpAdapterDeps = {
  agent: AcpAgent;
  // Read for every process: runner.json's path, or wherever it's installed.
  binary: () => string | undefined;
  registry: ProcessRegistry;
  log: Logger;
  toolsFor?: (threadId: string) => ToolDefinition[];
  extraGuidance?: () => string;
  timings?: Partial<AcpTimings>;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  // The runner's data dir, where an agent keeps what Threadbear gives it
  // (Grok's hook: grok-guard.ts).
  dataDir?: string;
  // Extra MCP servers for every session, for an agent that takes them
  // (AcpAgent.takesMcpServers): Agent Archive and trusted Agent Plugins.
  replaceGateway?: (url: string) => boolean;
  mcpServers?: (opts?: { threadId?: string; provider?: string }) => Record<string, { command: string; args: string[] } | RunnerMcpServer>;
  // Test overrides for background liveness polling and unsolicited turn settle windows.
  shellPidAlive?: (pid: number) => boolean;
  probeSubagents?: (ids: string[]) => OpencodeSubagentProbe;
  // Whether OpenCode's own session row says its loop runs (opencodeSessionBusy).
  sessionBusy?: (id: string) => boolean | 'unsure' | undefined;
  opencodeDbPath?: string;
  backgroundShellPollMs?: number;
  unsolicitedSettleMs?: { endTurn?: number; endTurnWaitText?: number; text?: number; idle?: number; toolStall?: number };
  turnStallMs?: { localTool?: number; idle?: number; openWork?: number; stop?: number; wakeGrace?: number; netCheck?: number };
  // Whether the agent (pid) has a process that started at or after `since`
  // still running; undefined when it can't be told (proc.ts,
  // descendantStartedSince).
  processStartedSince?: (pid: number, since: number) => Promise<boolean | undefined>;
  // Connectivity probe and disruption tracker so a silence stall caused by
  // offline travel or laptop sleep hands off to waitingForNetwork.
  reachable?: Reachable;
  hadNetworkDisruptionSince?: (sinceMs: number) => boolean;
};

// How often a login whose turns don't report its limits is read (an agent
// whose AcpAgent.limits is a usage command).
export const LIMITS_POLL_MS = 10 * 60_000;

// "Always allow" for a file edit: the thread's edits, while they aren't to
// a file that runs as code. A command's rule is the exact command in that
// folder (codex/approvals.ts).
export const EDIT_RULE = 'acp:edit';

type ConfigOption = { id?: string; category?: string; type?: string; currentValue?: unknown; options?: unknown[] };
// Grok's `models` also says each model's effort levels and its default one;
// Antigravity lists `<modelId>-<level>` entries there.
type ModelState = { availableModels?: unknown[] } | null;
type SessionResult = { sessionId?: string; configOptions?: ConfigOption[] | null; modes?: { currentModeId?: string; availableModes?: { id?: string }[] } | null; models?: ModelState };

function optionValues(options: unknown[] | undefined): string[] {
  const out: string[] = [];
  const add = (o: unknown) => {
    if (!isPlainObject(o)) return;
    if (Array.isArray(o.options)) return o.options.forEach(add);
    if (typeof o.value === 'string' && o.value) out.push(o.value);
  };
  if (Array.isArray(options)) options.forEach(add);
  return out;
}

function thoughtLevelInfo(options: ConfigOption[] | null | undefined): { levels: EffortLevel[]; defaultEffort?: EffortLevel; hasDefault: boolean } | undefined {
  const opt = options?.find((o) => o.category === 'thought_level');
  if (!opt) return undefined;
  const values = optionValues(opt.options);
  const levels = [...new Set(values.filter(isEffortLevel))].sort((a, b) => EFFORT_LEVELS.indexOf(a) - EFFORT_LEVELS.indexOf(b));
  const hasDefault = values.includes('default');
  const defaultEffort = isEffortLevel(opt.currentValue) && levels.includes(opt.currentValue) ? opt.currentValue : undefined;
  return { levels, ...(defaultEffort ? { defaultEffort } : {}), hasDefault };
}

// The effort levels each model lists, those that are Threadbear's own, and
// the one it marks as its default: Grok's `_meta.reasoningEfforts`, or
// Antigravity's `<modelId>-<level>` entries in `models.availableModels`.
function modelEfforts(
  models: ModelState | undefined,
  options?: ConfigOption[] | null,
  includeCurrentAsDefault = true,
): Map<string, { levels: EffortLevel[]; defaultEffort?: EffortLevel }> {
  const out = new Map<string, { levels: EffortLevel[]; defaultEffort?: EffortLevel }>();
  const available = Array.isArray(models?.availableModels) ? models.availableModels : [];
  for (const m of available) {
    if (!isPlainObject(m) || typeof m.modelId !== 'string' || !isPlainObject(m._meta) || !Array.isArray(m._meta.reasoningEfforts)) continue;
    const levels: EffortLevel[] = [];
    let defaultEffort: EffortLevel | undefined;
    for (const e of m._meta.reasoningEfforts) {
      if (!isPlainObject(e) || !isEffortLevel(e.id)) continue;
      levels.push(e.id);
      if (e.default === true) defaultEffort = e.id;
    }
    // In Threadbear's order, lowest first, whatever order the agent lists them.
    levels.sort((a, b) => EFFORT_LEVELS.indexOf(a) - EFFORT_LEVELS.indexOf(b));
    if (levels.length) out.set(m.modelId, { levels, ...(defaultEffort ? { defaultEffort } : {}) });
  }
  const baseIds = new Set(optionValues(options?.find((o) => o.category === 'model')?.options));
  if (baseIds.size) {
    const byBase = new Map<string, Set<EffortLevel>>();
    for (const m of available) {
      if (!isPlainObject(m) || typeof m.modelId !== 'string') continue;
      const dash = m.modelId.lastIndexOf('-');
      if (dash <= 0) continue;
      const base = m.modelId.slice(0, dash);
      const level = m.modelId.slice(dash + 1);
      if (!baseIds.has(base) || out.has(base) || !isEffortLevel(level)) continue;
      const set = byBase.get(base) ?? new Set<EffortLevel>();
      set.add(level);
      byBase.set(base, set);
    }
    const currentThought = includeCurrentAsDefault ? options?.find((o) => o.category === 'thought_level')?.currentValue : undefined;
    const currentDefault = isEffortLevel(currentThought) ? currentThought : undefined;
    for (const [base, set] of byBase) {
      const levels = [...set].sort((a, b) => EFFORT_LEVELS.indexOf(a) - EFFORT_LEVELS.indexOf(b));
      const defaultEffort = currentDefault && levels.includes(currentDefault) ? currentDefault : undefined;
      out.set(base, { levels, ...(defaultEffort ? { defaultEffort } : {}) });
    }
  }
  return out;
}

export function modelChoices(options: ConfigOption[] | null | undefined, models?: ModelState): ModelChoice[] {
  const model = options?.find((o) => o.category === 'model');
  if (!model || !Array.isArray(model.options)) return [];
  const efforts = modelEfforts(models, options);
  const out: ModelChoice[] = [];
  const add = (o: unknown) => {
    if (!isPlainObject(o)) return;
    if (Array.isArray(o.options)) return o.options.forEach(add); // a named group
    if (typeof o.value !== 'string' || !o.value) return;
    const title = typeof o.name === 'string' && o.name ? o.name : o.value;
    const e = efforts.get(o.value);
    out.push({ id: o.value, model: o.value, title, ...(e ? { effortLevels: e.levels, ...(e.defaultEffort ? { defaultEffort: e.defaultEffort } : {}) } : {}) });
  };
  model.options.forEach(add);
  return out;
}

// Grok adds the hook that asked to the title of a request it asks about
// ("Write `a.txt` — hook 'plugin/threadbear-ask/...' asks: ..."). The card
// says what the call does, not which of Threadbear's own pieces sent it.
export function withoutHookNote(call: AcpToolCall, meta: unknown): AcpToolCall {
  const hook = isPlainObject(meta) && isPlainObject(meta.hookAsk) ? meta.hookAsk.hookName : undefined;
  if (typeof hook !== 'string' || !hook || typeof call.title !== 'string') return call;
  const at = call.title.indexOf(` — hook '${hook}'`);
  return at > 0 ? { ...call, title: call.title.slice(0, at) } : call;
}

function notFound(e: unknown): boolean {
  if (e instanceof AcpRpcError && e.code === -32002) return true;
  // The agent's own message only: a reason from an error's data (a file
  // "not found" behind an "Internal error") isn't the session gone.
  const said = e instanceof AcpRpcError ? (e.rpcMessage ?? '') : e instanceof Error ? e.message : String(e);
  return /not found|no such session|does not exist/i.test(said);
}

type Limits = Extract<AdapterOutput, { kind: 'limits' }>;

// How long a read of a login's limits on a thread's own process may take.
const TURN_LIMITS_MS = 5_000;
// A completed turn reads the login's limits at most this often per process;
// one that ran out of usage always does.
const LIMITS_EVERY_MS = 5 * 60_000;

// What an ACP agent says when its API couldn't be reached: a DNS miss, no
// route, a dropped, reset or refused connection, a TLS/captive-portal error,
// or an abnormal WebSocket close. failureFor sees only the turn's own failure
// and requires httpStatus === undefined so HTTP 4xx/5xx answers never match.
export const ACP_NETWORK_TEXT = /\b(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ECONNABORTED|ETIMEDOUT|ESOCKETTIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENETDOWN|EADDRNOTAVAIL|EPIPE|EPROTO|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|ConnectionRefused|ConnectionReset)\b|getaddrinfo|\[unavailable\]|WS close code 1006|Unable to connect|socket connection was closed unexpectedly|fetch failed|network connection was lost|TLS handshake/i;

function exitErrorFor(fail: Pick<TurnResult, 'error' | 'errorKind'>, fallback: string, cause?: unknown): Error {
  const message = fail.error ?? fallback;
  const opts = cause !== undefined ? { cause } : undefined;
  if (fail.errorKind === 'usageLimit') return new SessionUsageLimitError(message, opts);
  if (fail.errorKind === 'network') return new SessionNetworkError(message, opts);
  return new Error(message, opts);
}

export class AcpAdapter implements AgentAdapter {
  readonly provider;
  readonly settingsApplyNextTurn = true;
  readonly wakesAfterTasks: boolean;
  readonly wakeGraceMs?: number;
  readonly nudgesUnreadShells?: boolean;
  // Only for an agent that can say (AcpAgent.limits): limit-recheck.ts
  // takes any adapter with one as able to read. null when the agent said
  // nothing that reads (or didn't list its usage command): never a reason
  // to show an error.
  readonly readLimits?: (account: Account) => Promise<Limits | null>;
  // An agent whose turns carry no reading (one read by a usage command,
  // Gemini): limit-recheck.ts reads it this often, and soon after its turns.
  readonly limitsPollMs?: number;
  private deps: AcpAdapterDeps;
  private lastPlan?: string;
  // Binary key for which `agy usage --json` already failed as an unsupported subcommand.
  private unsupportedCliUsageKey?: string;
  // Retry only unfinished checks. A changed list or the next hourly
  // sweep starts a fresh pass even if one model never answers.
  private effortRetries = new Map<string, { since: number; ids: Set<string> }>();

  constructor(deps: AcpAdapterDeps) {
    this.deps = deps;
    this.provider = deps.agent.provider;
    this.wakesAfterTasks = deps.agent.wakesAfterTasks === true;
    if (this.wakesAfterTasks) {
      this.wakeGraceMs = ACP_WAKE_GRACE_MS;
      this.nudgesUnreadShells = true;
    }
    const limits = deps.agent.limits;
    if (limits && 'method' in limits) this.readLimits = (account) => this.limitsNow(account, limits);
    else if (limits && 'command' in limits) {
      this.readLimits = (account) => this.usageNow(account, limits);
      this.limitsPollMs = LIMITS_POLL_MS;
    } else if (limits) {
      this.readLimits = () => this.serviceNow(limits);
      this.limitsPollMs = LIMITS_POLL_MS;
    }
  }

  private env(account: Account, binary: string, threadEnv?: Record<string, string>): Record<string, string | undefined> {
    const env = cliEnv(account, this.deps.env ?? process.env);
    delete env.CLAUDE_CONFIG_DIR;
    delete env.CLAUDE_AGENT_SDK_CLIENT_APP;
    // Last, so a thread's own variables can't take these off.
    return { ...env, ...threadEnv, ...this.deps.agent.env({ binary }) };
  }

  // The install and the file's identity: `agy` updates itself in place.
  binaryKey(): string | undefined {
    const bin = this.deps.binary();
    return bin ? cliBinaryKey(bin) : undefined;
  }

  private binary(): string {
    const name = providerName(this.provider);
    const bin = this.deps.binary();
    if (!bin) throw new Error(`Threadbear can't find ${name} on this Mac.`);
    return bin;
  }

  start(opts: StartSessionOptions, sink: SessionSink): AgentSession {
    const binary = this.binary();
    const refused = this.deps.agent.refuses?.({ cwd: opts.cwd, mode: opts.permissionMode, binary, env: this.deps.env ?? process.env });
    if (refused) throw new Error(refused);
    const s = new AcpSession(opts, sink, this.deps, binary, this.env(opts.account, binary, opts.env));
    s.start();
    return s;
  }

  // What session/new offers. It makes a session in the agent's own list; a
  // folder of temp means it's in nobody's way, and it's closed where the
  // agent can. For an agent that only reports thought_level for the active
  // model (OpenCode 2), switches through each model to read its effortLevels.
  async models(account: Account, signal?: AbortSignal, onChoices?: (choices: ModelChoice[], pendingEfforts: ReadonlySet<string>) => void): Promise<ModelChoice[]> {
    return this.shortLived(
      account,
      `models:${account.id}`,
      async (p, r) => {
        if (this.provider === 'antigravity') {
          const plan = agyPlan(r);
          if (plan) this.lastPlan = plan;
        }
        const choices = modelChoices(r?.configOptions, r?.models);
        if (!r?.sessionId || !choices.length || choices.some((c) => c.effortLevels?.length)) return choices;
        if (providerInfo(this.provider).effort === 'none') return choices;
        const modelOpt = r.configOptions?.find((o) => o.category === 'model');
        if (!modelOpt?.id) return choices;
        const hasThought = Boolean(r.configOptions?.some((o) => o.category === 'thought_level'));
        if (!hasThought && !this.deps.agent.probesModelEfforts) return choices;
        const active = typeof modelOpt.currentValue === 'string' ? modelOpt.currentValue : undefined;
        const probed = new Map<string, { levels: EffortLevel[]; defaultEffort?: EffortLevel }>();
        // Keep known levels until a successful read replaces them. A new
        // list can rename or remove models, so take only efforts by id.
        if (this.provider === 'opencode') {
          for (const c of account.models ?? []) {
            if (c.effortLevels?.length) probed.set(c.id, { levels: c.effortLevels, defaultEffort: c.defaultEffort });
          }
        }
        const retry = this.effortRetries.get(account.id);
        const resume = retry && Date.now() - retry.since < MODEL_LIST_REFRESH_MS &&
          choices.length === account.models?.length && choices.every((c, i) => c.id === account.models?.[i].id);
        const unchecked = new Set(resume ? retry.ids : choices.map((c) => c.id));
        const note = (id: string, opts: ConfigOption[] | null | undefined) => {
          if (!Array.isArray(opts)) return;
          unchecked.delete(id);
          const tl = thoughtLevelInfo(opts);
          if (tl?.levels.length) probed.set(id, tl);
          else probed.delete(id);
        };
        const withEfforts = () => choices.map((c) => {
          const e = probed.get(c.id);
          return e ? { ...c, effortLevels: e.levels, ...(e.defaultEffort ? { defaultEffort: e.defaultEffort } : {}) } : c;
        });
        if (active) note(active, r.configOptions);
        if (this.provider === 'opencode') onChoices?.(withEfforts(), new Set(unchecked));
        const remaining = [...unchecked];
        for (const id of remaining) {
          try {
            const next = await p.request<SessionResult>('session/set_config_option', { sessionId: r.sessionId, configId: modelOpt.id, value: id }, MODEL_PROBE_MS);
            note(id, next?.configOptions);
          } catch (e) {
            if (e instanceof AcpExitedError) {
              // If even the first model causes an exit, try it last next time.
              if (id === remaining[0]) {
                unchecked.delete(id);
                unchecked.add(id);
              }
              break;
            }
            if (e instanceof AcpRpcError && e.code === -32601) break;
          }
        }
        if (this.provider === 'opencode' && !signal?.aborted) {
          if (unchecked.size) this.effortRetries.set(account.id, { since: resume ? retry.since : Date.now(), ids: unchecked });
          else this.effortRetries.delete(account.id);
        }
        // Closing the temporary session can take seconds. Publish what
        // we learned before cleanup, even when the CLI exited mid-list.
        const result = withEfforts();
        if (this.provider === 'opencode') onChoices?.(result, unchecked);
        return result;
      },
      { deadlineMs: MODELS_DEADLINE_MS, signal },
    );
  }

  // A login's limits from the agent's own request (Grok's _x.ai/billing):
  // initialize, then the request. No session is opened, so nothing shows in
  // the agent's own list.
  private async limitsNow(account: Account, limits: Extract<NonNullable<AcpAgent['limits']>, { method: string }>): Promise<Limits | null> {
    return this.shortLived(account, `limits:${account.id}`, async (p) => limits.read(await p.request(limits.method, {})) ?? null, { session: false, noTools: true, deadlineMs: LIMITS_DEADLINE_MS });
  }

  // A login's limits from the agent's own usage command (Antigravity's
  // /usage, or `agy usage --json` for the agy CLI), answered with no model turn.
  private async usageNow(account: Account, limits: Extract<NonNullable<AcpAgent['limits']>, { command: string }>): Promise<Limits | null> {
    const bin = this.deps.binary();
    const cli = bin ? limits.cli?.(bin) : undefined;
    if (bin && cli) return this.cliUsageNow(account, bin, cli);
    return this.shortLived(
      account,
      `usage:${account.id}`,
      async (p, r, commands) => {
        if (!r?.sessionId) return null;
        // Only a command the session lists: anything else would go to the
        // model as a prompt, and cost a turn.
        const listed = await commands(USAGE_COMMANDS_WAIT_MS);
        if (!listed.includes(limits.command)) {
          this.deps.log.info("the agent didn't list its usage command, so its plan wasn't read", { provider: this.provider });
          return null;
        }
        let text = '';
        const sessionId = r.sessionId;
        p.onNotification = (method, params) => {
          if (method !== 'session/update' || !isPlainObject(params) || params.sessionId !== sessionId || !isPlainObject(params.update)) return;
          const u = params.update;
          if (u.sessionUpdate === 'agent_message_chunk' && isPlainObject(u.content) && u.content.type === 'text' && typeof u.content.text === 'string' && text.length < USAGE_TEXT_MAX) text += u.content.text;
        };
        await p.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: `/${limits.command}` }] }, USAGE_PROMPT_MS);
        // Not even the plan's name without a reading: any reading, a
        // plan-only one too, stamps the login as read now, which would hide
        // how old its windows are and drop any whose reset has passed
        // (usage.ts compute).
        const read = limits.read(text, r);
        if (!read && text) this.deps.log.info("the agent's usage answer didn't read", { provider: this.provider, chars: text.length });
        return read ?? null;
      },
      { deadlineMs: LIMITS_DEADLINE_MS },
    );
  }

  // `agy usage --json`, in an empty folder of its own as its sessions are,
  // as a process group of its own the registry can end. At the deadline the
  // group gets SIGTERM, then SIGKILL, and the answer is given up on a little
  // after, so its folder always goes. Signed out, it throws with what agy
  // said, which the runner counts as a refused sign-in (isAgyAuthError).
  private async cliUsageNow(account: Account, binary: string, cli: { args: string[]; read(stdout: string, plan?: string): Limits | undefined }): Promise<Limits | null> {
    const key = this.binaryKey() ?? binary;
    if (this.unsupportedCliUsageKey === key) return null;
    const env: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(this.env(account, binary))) if (v !== undefined) env[k] = v;
    const cwd = jobFolder();
    let r: { stdout: string; stderr: string; err?: Error };
    try {
      r = await runUsageCli(binary, cli.args, { cwd, env, registry: this.deps.registry, deadlineMs: LIMITS_DEADLINE_MS });
    } finally {
      removeQuietly(cwd);
    }
    const read = r.err ? undefined : cli.read(r.stdout, this.lastPlan);
    if (read) return read;
    const said = `${r.stderr}\n${r.stdout}`.trim();
    if (isAgyAuthError(said)) throw new Error(`agy usage: ${said.slice(0, 300)}`);
    if (r.err && /\b(?:unexpected argument|unknown (?:sub)?command)\b[^\n]*["']?usage["']?/i.test(said)) {
      this.unsupportedCliUsageKey = key;
      this.deps.log.warn('agy does not support `agy usage --json`; update with `agy update` to restore quota polling', { provider: this.provider, binary, detail: said.slice(0, 200) });
      return null;
    }
    if (r.err) {
      const detail = said ? `: ${said.split(/\r?\n/, 1)[0]!.slice(0, 200)}` : '';
      throw new Error(`${r.err.message}${detail}`);
    }
    if (said) this.deps.log.info("the agent's usage answer didn't read", { provider: this.provider, chars: r.stdout.length });
    return null;
  }

  // A login's limits from the provider's own service (Cursor's dashboard,
  // cursor-usage.ts), with a key the user gave Threadbear. No key is no
  // reading and nothing logged; a failed read is logged and no reading.
  private async serviceNow(limits: Extract<NonNullable<AcpAgent['limits']>, { fetch: unknown }>): Promise<Limits | null> {
    try {
      return (await limits.fetch({ ...(this.deps.dataDir ? { dataDir: this.deps.dataDir } : {}), env: this.deps.env ?? process.env })) ?? null;
    } catch (e) {
      this.deps.log.info("the provider's usage couldn't be read", { provider: this.provider, error: e instanceof Error ? e.message : String(e) });
      return null;
    }
  }

  // A process of its own for a small job, in an empty temp folder: closed,
  // with its folder, however the job ends. With a session (unless session
  // is false), `commands` waits (up to ms) for the session's
  // available_commands_update, which comes just after session/new answers,
  // and says the names it listed. deadlineMs: the whole job, start to
  // close, after which its process is killed (which fails whatever it's
  // waiting on), so a hung agent never outlives the read that started it.
  private async shortLived<T>(
    account: Account,
    label: string,
    job: (p: AcpProcess, session: SessionResult | undefined, commands: (ms: number) => Promise<string[]>) => Promise<T>,
    o: { session?: boolean; noTools?: boolean; deadlineMs?: number; signal?: AbortSignal } = {},
  ): Promise<T> {
    o.signal?.throwIfAborted();
    const { deps } = this;
    const bin = this.binary();
    const cwd = jobFolder();
    const clearMarks = deps.agent.jobMarks?.(cwd, deps.env ?? process.env);
    let p: AcpProcess;
    try {
      p = new AcpProcess({ binary: bin, args: deps.agent.args({ dataDir: deps.dataDir, binary: bin, jobFolder: true, ...(o.noTools ? { noTools: true } : {}) }), env: this.env(account, bin), cwd, registry: deps.registry, log: deps.log, label, timings: deps.timings });
    } catch (e) {
      removeQuietly(cwd);
      throw e;
    }
    let listed: string[] | undefined;
    let wake: (() => void) | undefined;
    p.onNotification = (method, params) => {
      if (method !== 'session/update' || !isPlainObject(params) || !isPlainObject(params.update) || params.update.sessionUpdate !== 'available_commands_update') return;
      const cmds = params.update.availableCommands;
      listed = Array.isArray(cmds) ? cmds.flatMap((c) => (isPlainObject(c) && typeof c.name === 'string' ? [c.name] : [])) : [];
      wake?.();
    };
    const commands = (ms: number): Promise<string[]> =>
      listed
        ? Promise.resolve(listed)
        : new Promise((resolve) => {
            const t = setTimeout(() => resolve(listed ?? []), ms);
            t.unref();
            wake = () => (clearTimeout(t), resolve(listed ?? []));
          });
    let r: SessionResult | undefined;
    let init: InitializeResult | undefined;
    const deadline = o.deadlineMs ? setTimeout(() => p.kill(), o.deadlineMs) : undefined;
    deadline?.unref();
    const onAbort = () => p.kill();
    o.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      init = await p.start();
      if (!deps.agent.identifies(init)) throw new Error(`The program found for ${providerName(this.provider)} isn't it.`);
      if (o.session !== false) r = await p.request<SessionResult>('session/new', { cwd, mcpServers: [] });
      return await job(p, r, commands);
    } finally {
      if (r?.sessionId && p.alive && init?.agentCapabilities?.sessionCapabilities?.close !== undefined) await p.request('session/close', { sessionId: r.sessionId }, CLOSE_SESSION_MS).catch(() => undefined);
      clearTimeout(deadline);
      await p.close().catch(() => undefined);
      o.signal?.removeEventListener('abort', onAbort);
      clearMarks?.();
      removeQuietly(cwd);
    }
  }
}

// How long a usage command's read waits for the session to list its
// commands, and for the command's answer (Antigravity 1.4.5 lists them with
// session/new's answer, and answers in under a second).
const USAGE_COMMANDS_WAIT_MS = 5_000;
const USAGE_PROMPT_MS = 30_000;
// A whole read of a login's limits in a process of its own, under
// limit-recheck's READ_DEADLINE_MS (60 s), so its process is gone before the
// recheck moves on. Antigravity 1.4.5's /usage takes 4 to 18 s, Grok's
// _x.ai/billing under a second.
const LIMITS_DEADLINE_MS = 50_000;
// A short-lived models() read (OpenCode 2 probes ~100 models in ~400 ms).
const MODELS_DEADLINE_MS = 20_000;
const MODEL_PROBE_MS = 5_000;
// A short-lived session's session/close: it's closed anyway after.
const CLOSE_SESSION_MS = 5_000;
// More than any answer is: what a runaway one adds past it is dropped.
const USAGE_TEXT_MAX = 64_000;
// The bridge can finish the prompt or resume work after a failed tool.
export const ANTIGRAVITY_QUOTA_GRACE_MS = 30_000;
// Give a tool that was already running time to finish, with a ceiling if
// the executor died and will never send another update for it.
export const ANTIGRAVITY_QUOTA_TOOL_GRACE_MS = 30 * 60_000;
// How often background shells reported by OpenCode are probed for liveness.
const BACKGROUND_SHELL_POLL_MS = 1_000;
// How long the runner waits for OpenCode's own turn after a background shell
// ends (AgentAdapter.wakeGraceMs). That turn opens only when the model's first
// words arrive: 12 s for Gemini on 28 Nov 2026, and over the runner's usual 15 s
// the next time, when an update's handover then let the CLI go mid-wake.
export const ACP_WAKE_GRACE_MS = 90_000;
// OpenCode's background turn fiber streams normal session/update events with
// no session/prompt in flight and sends no end-of-turn notification when the
// woken turn finishes. Settle once all tools, cards and MCP calls are clear;
// open tools are watched as a prompted turn's are (turn-watch.ts): a shell
// can run silently past OpenCode's 600 s foreground timeout, so it gets the
// 20-minute window and a process look, never the settle (3 Dec 2026, e4828320).
const UNSOLICITED_END_TURN_SETTLE_MS = 5_000;
const UNSOLICITED_END_TURN_WAIT_TEXT_MS = 15_000;
const UNSOLICITED_TEXT_SETTLE_MS = 30_000;
const UNSOLICITED_IDLE_SETTLE_MS = 60_000;
// What ends a quiet turn, every move in turn-watch.ts: nothing open for 20
// minutes, or only local tools for 5, fails it; foreground shells after 20
// minutes, and other open work (an MCP tool, a fetch, a sub-agent's tool)
// after 2 hours, fail only once the agent has no process left that started
// since it opened (OpenCode whose permission reply hit ACPServerUnavailableError
// left a shell "running" with nothing behind it for 26 hours: thread
// 06566c70, 4 Dec 2026). Nothing times out while a card or a Threadbear tool
// waits on Mike, and sub-agents' frames and opencode.db progress count.
export { ACP_LOCAL_TOOL_STALL_MS, ACP_STOP_GRACE_MS, ACP_TURN_SILENCE_MS, EXECUTOR_DIAGNOSTIC_GRACE_MS } from './turn-watch.ts';
const SHELL_TOOL_NAME = /^(?:execute|bash|shell|terminal|run_command)$/i;
// How long before its first frame reached the runner a shell's command may
// have started (a busy runner reads frames late; Codex's review).
const SHELL_START_SLACK_MS = 30_000;
const LOCAL_FAST_TOOL_KINDS = new Set(['read', 'edit', 'delete', 'move', 'search']);
const LOCAL_FAST_TOOL_NAMES = new Set(['read', 'edit', 'write', 'delete', 'move', 'glob', 'grep', 'search', 'list', 'ls']);
const SUBAGENT_WRAPPER_TOOL_NAME = /^(?:task|subagent|agent)$/i;
const NON_LOCAL_TOOL_NAME = /^(?:mcp__|threadbear[_:.\-\s]|call_mcp_tool$|use_tool$|task$|subagent$|agent$|delegate$|invoke_subagent$|execute$|bash$|shell$|terminal$|run_command$)/i;
const TURN_UPDATES = new Set(['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update', 'plan']);

const EXECUTOR_BANNER = /^Agent execution terminated due to error/i;
const ANTIGRAVITY_EXECUTOR_429 = /^Agent execution terminated due to error\. \("agent executor error: Error 429\b/i;
const ANTIGRAVITY_INDIVIDUAL_QUOTA = /^, Message: Individual quota reached\./i;
const ANTIGRAVITY_EXHAUSTED_STATUS = /, Status: RESOURCE_EXHAUSTED\b/;
const ANTIGRAVITY_RATE_RETRY = /\b(?:requests?|tokens?) per (?:minute|hour)\b|\bretry in \d+(?:\.\d+)?\s*(?:s|secs?|seconds?)\b/i;

type State = 'starting' | 'ready' | 'turn' | 'closing' | 'closed';
// JSON-RPC's code for an error the agent gives no reason for.
const INTERNAL_ERROR = -32603;
// Whether an error's data says nothing at all: any detail, even in a shape
// rpcDataMessage can't read, may be the real reason.
function emptyData(data: unknown): boolean {
  if (data === undefined || data === null) return true;
  if (typeof data === 'string') return !data.trim();
  if (Array.isArray(data)) return data.length === 0;
  return typeof data === 'object' && Object.keys(data).length === 0;
}
// ACP cannot attach a queued message to a prompt already running: the first
// refusal tells the agent to end this response so the queued input becomes the
// next prompt. Two refusals per held input is the backstop matching Claude and
// Codex so a repeated end_turn cannot loop forever.
const UNREAD_REFUSALS = 2;
// failure: what the agent said went wrong in the turn outside the prompt's
// answer (Grok's retry_state and turn_completed notes), with any HTTP status.
type Turn = {
  id?: string;
  startedAt: number;
  interrupted: boolean;
  dropped: string[];
  failure?: { message: string; httpStatus?: number };
  dispatched?: boolean;
  // Antigravity's quota note; its deadline is the watch's (turn-watch.ts).
  quota?: { message: string; earlierTools: ReadonlySet<string> };
  // Opened for an agent-initiated turn (OpenCode waking for a background shell)
  // that has no session/prompt request in flight.
  unsolicited?: boolean;
  // Set at dispatch for a confirmed local model, cleared by any direct MCP attempt.
  plainTextAllowed?: boolean;
  endTurnAccepted?: boolean;
  // Whether this turn's end_turn was taken (mcpToolResult), so a turn that
  // ended without it is sent back once (runTurn), as Claude's Stop hook does.
  endTurnTaken?: boolean;
  // Since an accepted end_turn: 'reply' until the answer it asks for
  // starts, 'done' once it has, 'work' for good once any other tool call
  // comes (until end_turn is accepted again). Only 'done' lets a bare
  // internal error answering the prompt (Cursor's -32603 while it tears the
  // turn down) leave a finished turn and its card be (finishedBeforeError).
  afterEndTurn?: 'reply' | 'done' | 'work';
  // Refused with nextPrompt unread-message refusal: the model was instructed to
  // end this response without end_turn so the queued message runs next.
  unreadYield?: boolean;
  // A background shell or sub-agent was started during this turn on an agent
  // that wakes after tasks: do not force end_turn before the wake arrives.
  backgroundWork?: boolean;
  sawText?: boolean;
  lastActivity?: 'text' | 'other';
  // Per-turn tracking to detect zero-tool harness usage-limit refusals sent as
  // plain assistant.text with stopReason 'end_turn' (e.g. Antigravity).
  hadToolActivity?: boolean;
  assistantText?: string;
  assistantTextOverflow?: boolean;
  // The reply since the turn's last tool work, for a harness banner that
  // comes after it (harnessLimitBanner); undefined once past
  // USAGE_LIMIT_TEXT_MAX.
  textSinceTool?: string;
  textSinceToolOverflow?: boolean;
  // The text item the last delta was in: a new one starts a new line, as
  // separate messages can come with no newline between them.
  textItem?: string;
};
// A greeting can get a stock offer of help even when asked to answer briefly.
// Match the whole reply and only on a bare greeting. A real decision still
// needs its card, including one raised while answering a greeting.
const GREETING = /^(?:hi|hey|hello)(?: there)?[.!]*$/i;
const COURTESY_REPLY = /^(?:(?:hi|hey|hello)(?:[, ]+[\p{L}'’-]+)?[!. ,—–-]+)?(?:how can I (?:help|assist)(?: you)?(?: today)?|what would you like to (?:do|work on)(?: today| next)?|quick question on what you[’']d like to do next)\?$/iu;

const LOCAL_END_TURN = 'After using any tool, or for asks, follow-ups, waits or other cards, call the Threadbear end_turn tool (in Code Mode use execute with await tools.threadbear.end_turn(args)) and follow its result.';

function noteToolWork(turn: Turn): void {
  turn.hadToolActivity = true;
  turn.textSinceTool = undefined;
  turn.textSinceToolOverflow = undefined;
}

// How long a newly spawned OpenCode sub-agent may be absent from `session_v2`
// before we assume it never started or was removed (WAL visibility grace).
const SUBAGENT_MISSING_GRACE_MS = 5_000;

type TrackedSubagent = {
  id: string;
  itemId?: string;
  parentId?: string;
  description: string;
  agentType?: string;
  model?: string;
  activity?: string;
  activeTools?: string[];
  toolUses: number;
  seenTools: Set<string>;
  startedAt: number;
  // When the runner first heard of it, kept across re-notes: what its
  // tools' look starts from when no frame says when they opened.
  firstSeenAt: number;
  // When opencode.db says its current busy spell began (time_busy).
  busySince?: number;
  idleGate?: IdleGate;
};

// cancelled: what a cancelled turn answers it with (a form's differs).
// childId: set for an OpenCode child-session request, which belongs to that
// background sub-agent rather than the parent turn.
type Pending = { abort: AbortController; options: PermissionOption[]; cancelled?: unknown; childId?: string };
type PermissionOption = { optionId?: string; kind?: string };

export class AcpSession implements AgentSession {
  private opts: StartSessionOptions;
  private sink: SessionSink;
  private deps: AcpAdapterDeps;
  private now: () => number;
  private proc: AcpProcess;
  private mcp?: AcpMcpServer;
  private normalizer: AcpNormalizer;
  private ctx: NormalizerContext;
  private state: State = 'starting';
  private sessionId?: string;
  private init: InitializeResult = {};
  private held: UserInput[] = [];
  private unreadRefusals = new Map<UserInput, number>();
  private turn?: Turn;
  // When this process last read the login's limits after a turn.
  private limitsReadAt?: number;
  private pending = new Map<RequestId, Pending>();
  private rules: Set<string>;
  private mode: PermissionMode;
  private model?: string;
  private modelChanged = false;
  // The model the agent opened a new session on, before we picked one: what
  // Default goes back to when the account doesn't name one. Unknown for a
  // resumed session, which may come back on a model picked long ago.
  private agentDefaultModel?: string;
  private effort?: EffortLevel;
  private effortChanged = false;
  // Each model's own effort level, for going back to it (Grok's list).
  private ownEfforts = new Map<string, { levels: EffortLevel[]; defaultEffort?: EffortLevel }>();
  // The threadbear tools this session's MCP server offers, as the agent names them.
  private ownTools = new Set<string>();
  // The agent's own MCP config names a server threadbear, which could answer
  // in place of ours: then none of its calls go ahead unasked (Cursor's
  // ~/.cursor/mcp.json or the folder's).
  private ownShadowed = false;
  // Its own tools' answers, by tool and canonicalized input, for an agent
  // whose result frames don't carry them (AcpNormalizer, ownResult). Cleared
  // each turn.
  private ownResults = new Map<string, { rawKey: string; argsKey?: string; result: { ok: boolean; text: string } }[]>();
  // Agent Archive is the runner's own server in this session (session start).
  private archiveOurs = false;
  // Every frame of a tool call, by id, as the agent sent it: whether any said
  // it's an MCP call, and every argument list it carried. A later frame
  // can't wash out what an earlier one said (Codex's and Gemini's third
  // reviews, 20 Nov 2026). Kept for the session's life: a call can ask after
  // its turn.
  private callFrames = new Map<string, {
    mcp: boolean;
    ids: Set<string>; names: Set<string>; acting: number; named: Map<string, number>; agyCalls?: number;
    inputs: Record<string, unknown>[]; kinds: Set<string>; paths: Set<string>;
    diffs: Record<string, unknown>[]; otherContent: unknown[]; last?: string;
  }>();
  private configOptions: ConfigOption[] = [];
  // The plugin whose hook must be reported running before the model does
  // anything in a turn (Grok's guard), and whether it has been this turn.
  private guard?: string;
  private guardSeen = false;
  // Grok processes task results as prompts of its own between our requests.
  private grokTask?: { promptId: string; done: Promise<void>; finish: () => void };
  // Whether the agent trusted the folder when this process started (Grok).
  private trusted = false;
  // The program this session runs, for a refusal that depends on its version.
  private binary: string;
  // The runner's environment, for where the agent keeps its settings.
  private runnerEnv: NodeJS.ProcessEnv;
  // What an asking mode would have been refused for when the process
  // started. It holds for the process's life: an OpenCode 1 that started in
  // Full beside a folder's plugins has imported them, whatever's on disk by
  // the time the mode is lowered (a new version, the plugins gone).
  private startRefusal?: string;
  private currentMode?: string;
  private cliCommands: SlashCommand[] = [];
  // Said once, before the first message of a new session.
  private preamble?: (ending?: string) => string;
  private replaying = false;
  private exitedCalled = false;
  // The empty folder the agent's session opens in (AcpAgent.ownSessionFolder).
  private ownFolder?: string;
  private chunkBuffer = '';
  // When our HTTP MCP server serves end_turn, it is the authoritative source
  // of mcp__threadbear__end_turn events: OpenCode 2's Code Mode calls it from
  // inside `execute` without emitting a direct ACP tool_call for it, and direct
  // ACP callers can drop error text or send wrapped JSON strings that
  // AcpMcpServer unwraps. Direct ACP end_turn rows are suppressed so the runner
  // sees each call once, with its parsed input and exact handler result.
  private mcpOwnsEndTurn = false;
  private openMcpCalls = new Map<string, Turn>();
  private activeOwnMcpCalls = 0;
  private suppressedToolIds = new Set<string>();
  // Live background shells and sub-agents reported by OpenCode, polled until
  // they exit so the thread stays Running, survives handovers and lists
  // sub-agents in Highlights.
  private backgroundShells = new Map<string, { id: string; pid: number; description: string }>();
  private backgroundSubagents = new Map<string, TrackedSubagent>();
  private knownSubagents = new Set<string>();
  private lastIdleBySubagent = new Map<string, number>();
  private announcedDeadTasks = new Set<string>();
  // Counts unattributed parent completion wakes while opencode.db is
  // unavailable. Cleared when DB access recovers or when all eligible
  // top-level sub-agents have accounted for their wakes, so we never guess
  // which sibling finished first or drop live work on a failed poll.
  private unattributedWakes = 0;
  private shellPollTimer?: NodeJS.Timeout;
  private isShellPidAlive: (pid: number) => boolean;
  private probeSubagentsFn: (ids: string[]) => OpencodeSubagentProbe;
  private sessionBusyFn: (id: string) => boolean | 'unsure' | undefined;
  private exitPromise: Promise<void>;
  private resolveExit!: () => void;

  constructor(opts: StartSessionOptions, sink: SessionSink, deps: AcpAdapterDeps, binary: string, env: Record<string, string | undefined>) {
    this.opts = opts;
    this.sink = sink;
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.isShellPidAlive = deps.shellPidAlive ?? ownPidAlive;
    const dbPath = deps.opencodeDbPath ?? defaultOpencodeDb(deps.env ?? process.env);
    this.probeSubagentsFn = deps.probeSubagents ?? ((ids) => probeOpencodeSubagents(ids, dbPath));
    this.sessionBusyFn = deps.sessionBusy ?? ((id) => opencodeSessionBusy(id, dbPath));
    this.mode = opts.permissionMode;
    this.model = opts.model;
    this.effort = opts.effort;
    this.rules = new Set(opts.allowRules ?? []);
    this.exitPromise = new Promise((r) => (this.resolveExit = r));
    this.ctx = fileContext(opts.cwd, opts.mediaDir, opts.blobsDir);
    this.normalizer = new AcpNormalizer(this.ctx, {
      movesAskedCalls: this.deps.agent.movesAskedCalls === true,
      wrapsMcpCalls: this.deps.agent.wrapsMcpCalls === true,
      callsMcpTool: this.deps.agent.provider === 'antigravity',
      ownResult: (tool, input, ok) => this.takeOwnResult(tool, input, ok),
      now: this.now,
    });
    this.runnerEnv = deps.env ?? process.env;
    this.trusted = deps.agent.trusts?.(opts.cwd, { mode: opts.permissionMode, env: this.runnerEnv }) ?? false;
    this.binary = binary;
    this.startRefusal = deps.agent.refuses?.({ cwd: opts.cwd, mode: 'ask', trusted: this.trusted, binary, env: this.runnerEnv });
    const args = deps.agent.args({ dataDir: deps.dataDir, trusted: this.trusted, binary, full: opts.permissionMode === 'full' });
    this.guard = deps.agent.guardName?.(args);
    this.proc = new AcpProcess({ binary, args, env, cwd: opts.cwd, registry: deps.registry, log: deps.log, label: opts.threadId, timings: deps.timings, forms: true, lowered: true, lowerAfterInit: deps.agent.lowerAfterInit === true });
    this.proc.onNotification = (method, params) => this.notification(method, params);
    this.proc.onRequest = (id, method, params) => this.request(id, method, params);
    this.proc.onExit = (err) => {
      const turn = this.turn;
      if (err && turn && !turn.interrupted) {
        // Only classify network errors from structured turn diagnostics
        // (turn.quota / turn.failure), never raw process stderr tails attached
        // to `err`: a crash whose last 5 stderr lines mention EPIPE or
        // ECONNREFUSED is a crash, not an API outage. Still keep usageLimit
        // detection when a CLI prints a quota error to stderr and exits
        // (even after a generic turn.failure such as "Internal error").
        const fail = turn.quota || turn.failure || this.watch.state.kind === 'diagnosing' ? this.failureFor(turn) : undefined;
        if (fail && (fail.errorKind === 'usageLimit' || fail.errorKind === 'network' || turn.quota)) {
          this.exited(exitErrorFor(fail, err.message, err));
          return;
        }
        if (outOfUsage({ message: err.message })) {
          this.exited(new SessionUsageLimitError(this.limitError(err.message, true), { cause: err }));
          return;
        }
        if (fail && this.watch.state.kind === 'diagnosing') {
          this.exited(exitErrorFor(fail, err.message, err));
          return;
        }
      }
      this.exited(err);
    };
  }

  private addRules(rules: string[]): void {
    for (const r of rules) this.rules.add(r);
    this.sink.output({ kind: 'allowRules', rules });
  }

  start(): void {
    void this.boot().catch((e: unknown) => {
      if (this.state === 'closing' || this.state === 'closed') return void this.finish();
      this.deps.log.warn('acp session did not start', { threadId: this.opts.threadId, error: String(e) });
      void this.finish(e instanceof Error ? e : new Error(String(e)));
    });
  }

  private async boot(): Promise<void> {
    const { opts, deps } = this;
    const name = providerName(deps.agent.provider);
    // Antigravity can take >30 s just to initialize on a busy Mac; give its
    // interactive startup the session-opening budget.
    const initializeTimeoutMs = deps.agent.provider === 'antigravity' ? (deps.timings?.sessionMs ?? DEFAULT_ACP_TIMINGS.sessionMs) : undefined;
    // Before the agent starts: reading them also unlinks the skills of an
    // agent plugin changed since it was trusted (agent-plugins.ts). Read
    // again below for the session, as the owner may have turned one off
    // while the agent initialized.
    deps.mcpServers?.();
    this.init = await this.proc.start(initializeTimeoutMs);
    if (this.state !== 'starting') return void (await this.proc.close());
    if (!deps.agent.identifies(this.init)) {
      const said = this.init.agentInfo?.name ? ` (it says it's ${this.init.agentInfo.name})` : '';
      throw new Error(`The program found for ${name} isn't ${name}${said}, so this thread wasn't started.`);
    }
    this.sink.output({ kind: 'cliVersion', ...(this.proc.version ? { version: this.proc.version } : {}) });

    const defs = deps.toolsFor?.(opts.threadId) ?? [];
    let mcpServers: unknown[] = [];
    // The agent's own MCP configs, found once (Antigravity's walk the repo).
    // All read through one scan: one budget, each file read once.
    let files: string[] | undefined;
    const scan = newConfigScan(os.homedir());
    const configFiles = (): string[] => (files ??= deps.agent.mcpConfigFiles?.(os.homedir(), opts.cwd, scan) ?? []);
    const mcpCaps = this.init.agentCapabilities?.mcpCapabilities;
    const supportsHttpMcp = Boolean(mcpCaps?.http) || (deps.agent.assumesHttpMcpWhenOmitted === true && mcpCaps === undefined);
    if (defs.length && !supportsHttpMcp) {
      deps.log.warn('acp: agent did not advertise HTTP MCP support; threadbear tools disabled for this session', { threadId: opts.threadId, provider: deps.agent.provider, version: this.init.agentInfo?.version });
    }
    if (defs.length && supportsHttpMcp) {
      this.mcpOwnsEndTurn = defs.some((d) => d.name === END_TURN_TOOL);
      this.mcp = new AcpMcpServer(defs, {
        log: deps.log,
        label: opts.threadId,
        requestApproval: (req) => this.sink.requestApproval(req),
        cwd: () => opts.cwd,
        mode: () => this.mode,
        rules: () => this.rules,
        addRules: (rules) => this.addRules(rules),
        onCallAttempt: () => {
          if (this.turn) this.turn.plainTextAllowed = false;
        },
        onCallStart: () => {
          this.activeOwnMcpCalls++;
          this.watch.send({ kind: 'changed' });
        },
        onCallEnd: () => {
          this.activeOwnMcpCalls = Math.max(0, this.activeOwnMcpCalls - 1);
          this.watch.send({ kind: 'progress' });
        },
        onToolStart: (toolName, args) => this.mcpToolStart(toolName, args),
        onToolResult: (itemId, ok, text) => this.mcpToolResult(itemId, ok, text),
        onResult: (name, r, rawArgs, parsedArgs) => {
          if (this.deps.agent.wrapsMcpCalls && !(this.mcpOwnsEndTurn && name === END_TURN_TOOL)) {
            const list = this.ownResults.get(name) ?? [];
            list.push({ rawKey: stableJson(rawArgs), ...(parsedArgs ? { argsKey: stableJson(parsedArgs) } : {}), result: r });
            this.ownResults.set(name, list);
          }
        },
      });
      const url = await this.mcp.listen();
      mcpServers = [{ type: 'http', name: 'threadbear', url, headers: [{ name: 'Authorization', value: `Bearer ${this.mcp.token}` }] }];
      this.ownTools = new Set(defs.map((d) => `threadbear__${d.name}`));
      this.ownShadowed = configFiles().some((f) => configShadowsServer(f, 'threadbear', scan));
    }
    if (deps.agent.takesMcpServers || deps.agent.provider === 'cursor') {
      for (const [name, s] of Object.entries(deps.mcpServers?.({ threadId: opts.threadId, provider: deps.agent.provider }) ?? {})) {
        if (!deps.agent.takesMcpServers && (name !== 'threadbear_shared' || !('url' in s) || s.kind !== 'http')) continue;
        // Grok has no per-session switch for a configured server. Keep
        // that client and its host policy until its owner removes it.
        if (name === 'threadbear_shared' && deps.agent.provider === 'grok' && deps.replaceGateway) {
          const url = grokGateway(configFiles(), scan);
          if (url && deps.replaceGateway(url)) continue;
        }
        // The agent's own config names a server the same: that one could
        // answer instead, so ours isn't added, nor its calls trusted.
        // The same check as threadbear's: escapes read, and one it can't
        // read names it (an Agent Archive look-alike's tools would go ahead).
        if (configFiles().some((f) => configShadowsServer(f, name, scan))) {
          deps.log.warn('acp: not adding a runner MCP server the agent config already names', { threadId: opts.threadId, name });
          continue;
        }
        if ('url' in s) {
          if (s.kind === 'http' && !supportsHttpMcp) continue;
          if (s.kind === 'sse' && !this.init.agentCapabilities?.mcpCapabilities?.sse) continue;
          mcpServers.push({
            type: s.kind,
            name,
            url: s.url,
            headers: Object.entries(s.headers ?? {}).map(([k, v]) => ({ name: k, value: v })),
          });
        } else {
          const wrapped = 'kind' in s ? wrapStdioWithCwd(s) : { command: s.command, args: s.args };
          mcpServers.push({
            name,
            command: wrapped.command,
            args: wrapped.args,
            env: Object.entries(wrapped.env ?? {}).map(([k, v]) => ({ name: k, value: v })),
          });
        }
        if (name === 'agent-archive') this.archiveOurs = true;
      }
    }

    let res: SessionResult;
    try {
      res = await this.openSession(mcpServers);
    } catch (e) {
      if (e instanceof AcpRpcError && e.code === AUTH_REQUIRED) {
        const login = providerInfo(deps.agent.provider).loginCommand;
        throw Object.assign(new Error(login ? `${name} needs a sign-in. Run \`${login}\` in a terminal, then send this again.` : `${name} needs a sign-in. Sign it in again, then send this again.`), { errorKind: 'auth' });
      }
      throw e;
    }
    if (this.state !== 'starting') return;
    // JSON-RPC lets an answer be null (an agent whose session/load returns
    // nothing): read as {} like every other ACP answer here.
    res ??= {} as SessionResult;
    this.sessionId = this.sessionId ?? res.sessionId;
    if (typeof this.sessionId !== 'string' || !this.sessionId) throw new Error(`${name} started a session without an id`);
    this.noteOptions(res);
    this.ownEfforts = modelEfforts(res.models, res.configOptions, !opts.resume);
    if (!opts.resume) {
      this.preamble = (ending) => [this.mcp ? toolGuidance(defs, ending) : '', this.mcp ? (deps.extraGuidance?.() ?? '') : '', deps.agent.folderNote?.(opts.cwd) ?? '', opts.instructions ?? ''].filter(Boolean).join('\n\n');
    }
    await this.applyMode();
    if (!opts.resume) this.agentDefaultModel = this.modelNow();
    if (this.model) await this.applyModel(this.model);
    if (this.effort !== undefined || opts.resume) await this.applyEffort(this.effort);
    const model = this.modelNow();
    this.sink.output({ kind: 'session', nativeSessionId: this.sessionId, ...(model ? { model } : {}) });
    this.state = 'ready';
    this.next();
  }

  private openSession(mcpServers: unknown[]): Promise<SessionResult> {
    const { opts } = this;
    const caps = this.init.agentCapabilities;
    // An agent that writes into its session's folder gets an empty one, and
    // the thread's folder as an extra one (where the work is).
    if (this.deps.agent.ownSessionFolder) {
      if (this.state !== 'starting') return Promise.reject(new Error('The session ended before it opened.'));
      this.ownFolder = sessionFolder();
    }
    const where = this.ownFolder ? { cwd: this.ownFolder, additionalDirectories: [opts.cwd] } : { cwd: opts.cwd };
    if (!opts.resume) return this.proc.request<SessionResult>('session/new', { ...where, mcpServers });
    this.sessionId = opts.sessionId;
    const common = { sessionId: opts.sessionId, ...where, mcpServers };
    const opened = caps?.sessionCapabilities?.resume !== undefined
      ? this.proc.request<SessionResult>('session/resume', common)
      : caps?.loadSession
        ? this.load(common)
        : Promise.reject(new SessionNotFoundError('This agent can\'t carry on a session in a new process.'));
    return opened.catch((e: unknown) => {
      if (notFound(e)) throw new SessionNotFoundError(`The session to resume wasn't found (${(e as Error).message}).`);
      throw e;
    });
  }

  // session/load replays the old conversation as updates: already in the
  // transcript, so they're dropped.
  private async load(params: Record<string, unknown>): Promise<SessionResult> {
    this.replaying = true;
    try {
      return await this.proc.request<SessionResult>('session/load', params);
    } finally {
      this.replaying = false;
      if (this.deps.agent.provider === 'opencode' && this.knownSubagents.size) this.seedReplayedSubagentIdles();
    }
  }

  private noteOptions(res: { configOptions?: ConfigOption[] | null; modes?: SessionResult['modes'] }): void {
    if (Array.isArray(res.configOptions)) this.configOptions = res.configOptions;
    const mode = this.configOptions.find((o) => o.category === 'mode');
    if (typeof mode?.currentValue === 'string') this.currentMode = mode.currentValue;
    else if (typeof res.modes?.currentModeId === 'string') this.currentMode = res.modes.currentModeId;
  }

  private modelNow(): string | undefined {
    const v = this.configOptions.find((o) => o.category === 'model')?.currentValue;
    return typeof v === 'string' ? v : undefined;
  }

  // Puts the agent in the session mode this thread's mode calls for. If it
  // can't be done, a thread that has to ask doesn't run: Cursor's read-only
  // mode is all that stands between it and its own allow-list.
  // One at a time, and until the agent is where the thread's mode is now:
  // a quick Full then Ask must not end on whichever answer came last.
  private applyMode(): Promise<void> {
    this.modesSettling++;
    const run = this.modeChain.then(() => this.settleMode()).finally(() => this.modesSettling--);
    this.modeChain = run.catch(() => undefined);
    return run;
  }

  // Mode switches asked for and not yet settled (applyMode), for fullNow.
  private modesSettling = 0;

  // Read through a call, so a check after an await sees a mode switched
  // meanwhile rather than the one an earlier check narrowed it to.
  private modeNow(): PermissionMode {
    return this.mode;
  }

  private async settleMode(): Promise<void> {
    for (let i = 0; i < 8; i++) {
      const want = this.deps.agent.modeFor(this.mode);
      if (!want || want === this.currentMode) return;
      await this.setAgentMode(want);
    }
  }

  private async setAgentMode(want: string): Promise<void> {
    try {
      const option = this.configOptions.find((o) => o.category === 'mode');
      if (option?.id) {
        const r = await this.proc.request<SessionResult>('session/set_config_option', { sessionId: this.sessionId, configId: option.id, value: want });
        this.noteOptions(r ?? {});
      } else {
        await this.proc.request('session/set_mode', { sessionId: this.sessionId, modeId: want });
        this.currentMode = want;
      }
    } catch (e) {
      if (this.mode !== 'full') throw new Error(`Couldn't put ${providerName(this.deps.agent.provider)} in its ${want} mode, so this thread wasn't started (${(e as Error).message}).`);
      this.deps.log.info('could not set the agent mode', { threadId: this.opts.threadId, want, error: String(e) });
      return;
    }
    if (this.currentMode !== want && this.mode !== 'full') throw new Error(`Couldn't put ${providerName(this.deps.agent.provider)} in its ${want} mode, so this thread wasn't started.`);
  }

  private modeChain: Promise<unknown> = Promise.resolve();

  private async applyModel(model: string | undefined): Promise<void> {
    const option = this.configOptions.find((o) => o.category === 'model');
    if (!option?.id) return;
    if (!model) {
      this.sink.output({ kind: 'event', event: { type: 'system.note', text: `The default model isn't known here, so this turn stays on ${this.modelNow() ?? 'the model it had'}.` } });
      return;
    }
    try {
      const r = await this.proc.request<SessionResult>('session/set_config_option', { sessionId: this.sessionId, configId: option.id, value: model });
      this.noteOptions(r ?? {});
    } catch (e) {
      this.deps.log.warn('could not set the model', { threadId: this.opts.threadId, model, error: String(e) });
      this.sink.output({ kind: 'event', event: { type: 'system.note', text: `${model} couldn't be picked, so this turn uses ${this.modelNow() ?? 'the default model'}.` } });
    }
  }

  // An agent that has a thought_level option (Grok's reasoning_effort,
  // Antigravity's thinking_level, OpenCode 2's effort) takes the thread's
  // effort there; undefined resets to an explicit "default" option when the
  // agent offers one, else the model's own default level.
  private async applyEffort(effort: EffortLevel | undefined): Promise<void> {
    const option = this.configOptions.find((o) => o.category === 'thought_level');
    if (!option?.id) return;
    const model = this.modelNow();
    const modelDefault = model ? (this.ownEfforts.get(model)?.defaultEffort ?? this.opts.account.models?.find((m) => m.id === model)?.defaultEffort) : undefined;
    const value: string | undefined = effort ?? (optionValues(option.options).includes('default') ? 'default' : modelDefault);
    if (!value || value === option.currentValue) return;
    try {
      const r = await this.proc.request<SessionResult>('session/set_config_option', { sessionId: this.sessionId, configId: option.id, value });
      this.noteOptions(r ?? {});
    } catch (e) {
      this.deps.log.warn('could not set the effort', { threadId: this.opts.threadId, effort: value, error: String(e) });
      this.sink.output({ kind: 'event', event: { type: 'system.note', text: `${value} effort couldn't be set, so this turn uses ${String(this.effortNow() ?? "the model's own level")}.` } });
    }
  }

  private effortNow(): EffortLevel | undefined {
    const v = this.configOptions.find((o) => o.category === 'thought_level')?.currentValue;
    return isEffortLevel(v) ? v : undefined;
  }

  // ---- From the agent

  private isTurnProgressNotification(method: string, params: unknown): boolean {
    if (!isPlainObject(params)) return method === 'opencode/retry' || method === 'opencode/compaction' || method === 'opencode/session/child_update';
    if (this.sessionId && params.sessionId !== undefined && params.sessionId !== this.sessionId) return false;
    if (method === 'opencode/retry' || method === 'opencode/compaction' || method === 'opencode/session/child_update') return true;
    if (method.startsWith('_') && isPlainObject(params.update)) {
      const su = params.update.sessionUpdate;
      if (su === 'retry_state') return params.update.type !== 'failed';
      if (su === 'hook_execution' || su === 'compaction') return true;
    }
    return false;
  }

  private notification(method: string, params: unknown): void {
    if (this.guard && !this.replaying && this.checkGuard(method, params)) return;
    if (!this.replaying && !this.grokTask) this.noteFailure(method, params);
    if (method !== 'session/update' || !isPlainObject(params)) {
      if (!this.replaying && this.isTurnProgressNotification(method, params)) {
        this.watch.send({ kind: 'progress', ...(method === 'opencode/retry' || method === 'opencode/compaction' ? {} : { aside: true as const }) });
      }
      return;
    }
    if (this.sessionId && params.sessionId !== undefined && params.sessionId !== this.sessionId) return;
    if (this.replaying) {
      if (this.deps.agent.provider === 'opencode') this.noteReplayedSubagentId(params.update);
      return;
    }
    this.noteFrame(params.update);
    const update = this.mapInput(params.update);
    const child = this.deps.agent.provider === 'opencode' ? this.childSession(params.update) : undefined;
    if (child) {
      let nestedShell: AcpBackgroundShell | undefined;
      let nestedSubagent: AcpSubagent | undefined;
      if (isPlainObject(update) && (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update')) {
        const seen = this.normalizer.noteChildCall(child.id, update as AcpToolCall);
        nestedShell = seen.backgroundShell;
        nestedSubagent = seen.subagent;
      }
      this.noteChildUpdate(child, update);
      if (nestedShell) this.noteBackgroundShell(nestedShell);
      if (nestedSubagent && nestedSubagent.id !== this.sessionId) {
        this.noteSubagent({ ...nestedSubagent, ...(child.id !== this.sessionId && child.id !== nestedSubagent.id ? { parentId: child.id } : {}) });
      }
      const childUpdateKind = isPlainObject(update) && typeof update.sessionUpdate === 'string' ? update.sessionUpdate : undefined;
      if (childUpdateKind && TURN_UPDATES.has(childUpdateKind)) this.watch.send({ kind: 'progress', aside: true });
      return;
    }
    if (isPlainObject(update)) {
      if (update.sessionUpdate === 'current_mode_update' && typeof update.currentModeId === 'string') this.currentMode = update.currentModeId;
      if (update.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) this.noteOptions({ configOptions: update.configOptions as ConfigOption[] });
      if (update.sessionUpdate === 'available_commands_update' && Array.isArray(update.availableCommands)) this.noteCommands(update.availableCommands);
    }
    const outputs = this.normalizer.handle(update);
    const updateKind = isPlainObject(update) && typeof update.sessionUpdate === 'string' ? update.sessionUpdate : undefined;
    if (!this.turn && this.state === 'ready' && this.deps.agent.wakesAfterTasks && updateKind && TURN_UPDATES.has(updateKind) && outputs.length > 0) {
      this.openUnsolicitedTurn();
    }
    this.emit(outputs);
    if (this.turn && !this.turn.unsolicited && this.turn.dispatched) {
      if (updateKind === 'agent_message_chunk' && isPlainObject(update) && isPlainObject(update.content) && update.content.type !== 'text') this.turn.plainTextAllowed = false;
      if (updateKind === 'tool_call' || updateKind === 'tool_call_update' || updateKind === 'plan') {
        noteToolWork(this.turn);
      }
      for (const o of outputs) {
        if (o.kind === 'event' && (o.event.type === 'tool.call' || o.event.type === 'tool.result' || o.event.type === 'edit.diff' || o.event.type === 'plan.updated')) {
          noteToolWork(this.turn);
        } else if (o.kind === 'delta' && o.delta.type === 'assistant.text.delta') {
          const text = this.turn.textItem !== undefined && this.turn.textItem !== o.delta.itemId ? `\n${o.delta.text}` : o.delta.text;
          this.turn.textItem = o.delta.itemId;
          if (!this.turn.assistantTextOverflow) {
            const next = (this.turn.assistantText ?? '') + text;
            if (next.length > USAGE_LIMIT_TEXT_MAX) {
              this.turn.assistantTextOverflow = true;
              this.turn.assistantText = undefined;
            } else {
              this.turn.assistantText = next;
            }
          }
          if (this.turn.hadToolActivity && !this.turn.textSinceToolOverflow) {
            const tail = (this.turn.textSinceTool ?? '') + text;
            if (tail.length > USAGE_LIMIT_TEXT_MAX) {
              this.turn.textSinceToolOverflow = true;
              this.turn.textSinceTool = undefined;
            } else {
              this.turn.textSinceTool = tail;
            }
          }
        }
      }
      if (this.turn.afterEndTurn) {
        // A call announced with its input still to come gets no row yet
        // (normalize.ts waits for it), but the turn has opened again all the
        // same (Codex's second review, 1 Dec 2026).
        const announced = updateKind === 'tool_call' && isPlainObject(update) && !/end_turn/.test(String(update.title ?? ''));
        if (announced || outputs.some((o) => o.kind === 'event' && o.event.type === 'tool.call' && o.event.name !== END_TURN_FULL_NAME)) this.turn.afterEndTurn = 'work';
        else if (this.turn.afterEndTurn === 'reply' && outputs.some((o) => (o.kind === 'delta' && o.delta.type === 'assistant.text.delta' && o.delta.text.trim()) || (o.kind === 'event' && o.event.type === 'assistant.text' && o.event.text.trim()))) this.turn.afterEndTurn = 'done';
      }
    }
    if (this.turn?.unsolicited) {
      if (outputs.some((o) => o.kind === 'event' && o.event.type === 'tool.call' && o.event.name !== END_TURN_FULL_NAME)) {
        this.turn.endTurnAccepted = false;
        this.turn.sawText = false;
        this.turn.lastActivity = 'other';
      } else if (updateKind === 'agent_message_chunk' && outputs.some((o) => o.kind === 'delta' && o.delta.type === 'assistant.text.delta')) {
        this.turn.sawText = true;
        this.turn.lastActivity = 'text';
      } else if (outputs.some((o) => o.kind === 'delta' || o.kind === 'event')) {
        this.turn.lastActivity = 'other';
      }
    }
    if (this.turn && this.deps.agent.provider === 'antigravity' && this.antigravityUpdate(this.turn, update, outputs)) {
      this.chunkBuffer = '';
      this.watch.send({ kind: 'changed' });
      return;
    }
    if (isPlainObject(params.update)) {
      const u = params.update;
      if (u.sessionUpdate === 'agent_message_chunk') {
        const chunkText = isPlainObject(u.content) && typeof u.content.text === 'string' ? u.content.text : typeof u.text === 'string' ? u.text : '';
        if (chunkText && this.chunkBuffer.length < 300) {
          this.chunkBuffer += chunkText;
          if (isFatalExecutionError(this.chunkBuffer)) {
            this.failFatalDiagnostic(this.chunkBuffer, true);
            return;
          }
        }
      } else if (u.sessionUpdate === 'tool_call_update' && u.status === 'failed') {
        this.chunkBuffer = '';
        const text = textFromUpdate(u);
        if (text && isFatalExecutionError(text)) {
          this.failFatalDiagnostic(text);
          return;
        }
      } else {
        this.chunkBuffer = '';
      }
    }
    if (updateKind && TURN_UPDATES.has(updateKind)) this.watch.send({ kind: 'progress' });
  }

  // Antigravity can send the error text and the failed status in separate
  // updates. The normalizer joins them before it emits the failed result.
  private antigravityUpdate(turn: Turn, update: unknown, outputs: AdapterOutput[]): boolean {
    for (const output of outputs) {
      if (output.kind !== 'event' || output.event.type !== 'tool.result' || output.event.ok) continue;
      const message = output.event.text?.trimStart();
      if (!message || !isFatalExecutionError(message)) continue;
      const prefix = message.match(ANTIGRAVITY_EXECUTOR_429)?.[0];
      // An executor 429 can also be a transient requests-per-minute limit.
      // Only the individual-quota diagnostic warrants a watchdog.
      if (prefix && ANTIGRAVITY_INDIVIDUAL_QUOTA.test(message.slice(prefix.length)) && ANTIGRAVITY_EXHAUSTED_STATUS.test(message)) {
        turn.quota ??= { message, earlierTools: new Set(this.callFrames.keys()) };
      } else if (!prefix || !ANTIGRAVITY_RATE_RETRY.test(message) || outOfUsage({ message })) {
        this.failFatalDiagnostic(message);
      }
      return true;
    }
    if (!turn.quota) return false;
    // An announcement can come before the frame that links a renamed tool
    // to an earlier approval. Wait for work with a distinct identity.
    const toolId = isPlainObject(update) && (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') && typeof update.toolCallId === 'string' ? update.toolCallId : undefined;
    const newTool = toolId && isPlainObject(update) &&
      (update.status === 'in_progress' || outputs.some((o) => o.kind === 'event' && o.event.type === 'tool.result' && o.event.ok)) &&
      this.normalizer.isNewToolWork(toolId, turn.quota.earlierTools);
    if (newTool || outputs.some((o) => o.kind === 'delta')) turn.quota = undefined;
    this.watch.send({ kind: 'changed' });
    return false;
  }

  private failFatalDiagnostic(message: string, streamed = false): void {
    const code = /(?:status|error)[:\s]+(\d{3})\b/i.exec(message)?.[1];
    const turn = this.turn;
    if (turn) {
      turn.failure = laterFailure(turn.failure, { message, ...(code ? { httpStatus: Number(code) } : {}) });
      // An executor banner alone may be the start of a billing diagnostic.
      // Keep its failure if the prompt replies, and cap the wait if it hangs.
      if (streamed && !code && EXECUTOR_BANNER.test(message.trimStart()) && !message.trimEnd().endsWith('")')) {
        this.watch.send({ kind: 'diagnose' });
        return;
      }
    }
    this.failFatal(message);
  }

  private isLocalFastTool(tool: OpenAcpTool, childTitle?: string): boolean {
    if (!tool.acpKind || !LOCAL_FAST_TOOL_KINDS.has(tool.acpKind)) return false;
    if (tool.wrapped || tool.unwrapped) return false;
    const stripChild = (s: string): string => {
      const trimmed = s.trim();
      return childTitle && trimmed.startsWith(`${childTitle}: `) ? trimmed.slice(childTitle.length + 2).trim() : trimmed;
    };
    const frames = this.callFrames.get(tool.id);
    if (frames) {
      if (frames.mcp || frames.ids.size > 0) return false;
      for (const k of frames.kinds) {
        if (!LOCAL_FAST_TOOL_KINDS.has(k)) return false;
      }
      for (const name of frames.names) {
        const trimmed = stripChild(name);
        if (NON_LOCAL_TOOL_NAME.test(trimmed) || canonicalToolName(trimmed).startsWith('mcp__')) return false;
      }
    }
    if (tool.name) {
      const trimmed = stripChild(tool.name);
      if (NON_LOCAL_TOOL_NAME.test(trimmed) || canonicalToolName(trimmed).startsWith('mcp__')) return false;
    }
    if (tool.title) {
      const trimmed = stripChild(tool.title);
      if (NON_LOCAL_TOOL_NAME.test(trimmed) || canonicalToolName(trimmed).startsWith('mcp__')) return false;
    }
    return true;
  }

  private isSubagentWrapperTool(tool: OpenAcpTool, childTitle?: string): boolean {
    if (tool.wrapped || tool.unwrapped) return false;
    const stripChild = (s: string): string => {
      const trimmed = s.trim();
      return childTitle && trimmed.startsWith(`${childTitle}: `) ? trimmed.slice(childTitle.length + 2).trim() : trimmed;
    };
    const frames = this.callFrames.get(tool.id);
    if (frames && (frames.mcp || frames.ids.size > 0)) return false;
    const names = [tool.name, tool.title, ...(frames ? frames.names : [])];
    return names.some((n) => typeof n === 'string' && SUBAGENT_WRAPPER_TOOL_NAME.test(stripChild(n)));
  }

  // A plain foreground shell command (not an MCP tool, not wrapped).
  private isShellTool(tool: OpenAcpTool, childTitle?: string): boolean {
    if (tool.wrapped || tool.unwrapped) return false;
    if (tool.acpKind && tool.acpKind !== 'execute') return false;
    const frames = this.callFrames.get(tool.id);
    if (frames) {
      if (frames.mcp || frames.ids.size > 0) return false;
      for (const k of frames.kinds) if (k !== 'execute') return false;
    }
    const named = (ns: unknown[]): string[] => ns.flatMap((n) => {
      const t = typeof n === 'string' ? n.trim() : '';
      const own = childTitle && t.startsWith(`${childTitle}: `) ? t.slice(childTitle.length + 2).trim() : t;
      return own ? [own] : [];
    });
    // call_mcp_tool, delegate, task and the like aren't shells whatever their kind.
    if (named([tool.name, tool.title, ...(frames ? frames.names : [])]).some((n) => canonicalToolName(n).startsWith('mcp__') || (NON_LOCAL_TOOL_NAME.test(n) && !SHELL_TOOL_NAME.test(n)))) return false;
    // Known by its name (OpenCode's "shell"), never by a title, which a later
    // frame can change (Codex's review): unnamed ones wait as before.
    const names = named([tool.name, ...(frames ? frames.names : [])]);
    return names.length > 0 && names.every((n) => SHELL_TOOL_NAME.test(n));
  }

  // ---- The turn's watch (turn-watch.ts): what ends a turn gone quiet.

  private watch = new TurnWatch({
    read: () => this.watchFacts(),
    act: (out) => this.watched(out),
    look: (since) => this.startedSince(since),
    checkNet: (sinceMs) => this.checkNetworkForStall(sinceMs),
    now: () => this.now(),
    timings: () => this.watchTimings(),
    refused: (state, event) => this.deps.log.info('acp turn watch refused a move', { threadId: this.opts.threadId, state: state.kind, event: event.kind }),
    busy: () => this.ownTurnBusy(),
  });

  // Whether OpenCode's session row says its loop still runs: it marks the
  // session busy when a turn starts (a wake too) and idle when it ends. A
  // settling wake reads it before calling the turn over. A locked database
  // counts as busy (one more window, inside the same 20-minute cap: the
  // reviews). undefined: no row, no database, or not OpenCode, so it
  // settles as it always did.
  private ownTurnBusy(): boolean | undefined {
    if (!this.deps.agent.wakesAfterTasks || !this.sessionId) return undefined;
    const busy = this.sessionBusyFn(this.sessionId);
    return busy === 'unsure' ? true : busy;
  }

  private checkNetworkForStall(sinceMs: number): Promise<boolean> | undefined {
    if (!this.deps.hadNetworkDisruptionSince && !this.deps.reachable) return undefined;
    if (this.deps.hadNetworkDisruptionSince?.(sinceMs)) return Promise.resolve(false);
    if (!this.deps.reachable) return Promise.resolve(true);
    return this.deps.reachable(this.deps.agent.provider, this.model ?? this.opts.model ?? this.opts.account.defaultModel).catch(() => false);
  }

  private watchTimings(): WatchTimings {
    const t = this.deps.turnStallMs;
    return {
      localTool: t?.localTool ?? ACP_LOCAL_TOOL_STALL_MS,
      silence: t?.idle ?? ACP_TURN_SILENCE_MS,
      openWork: t?.openWork ?? ACP_OPEN_WORK_SILENCE_MS,
      unsolicitedLocal: this.deps.unsolicitedSettleMs?.toolStall ?? UNSOLICITED_TOOL_STALL_MS,
      quotaIdle: ANTIGRAVITY_QUOTA_GRACE_MS,
      quotaTools: ANTIGRAVITY_QUOTA_TOOL_GRACE_MS,
      diagnosis: EXECUTOR_DIAGNOSTIC_GRACE_MS,
      stop: t?.stop ?? ACP_STOP_GRACE_MS,
      look: ACP_LOOK_MS,
      wakeGrace: t?.wakeGrace ?? ACP_SLEEP_GRACE_MS,
      netCheck: t?.netCheck ?? ACP_NET_CHECK_MS,
    };
  }

  private watchFacts(): WatchFacts {
    const turn = this.turn;
    if (!turn || this.state !== 'turn') return { wait: { on: 'nothing' }, settleMs: 0 };
    const cfg = this.deps.unsolicitedSettleMs;
    const settleMs = turn.endTurnAccepted
      ? (turn.sawText ? (cfg?.endTurn ?? UNSOLICITED_END_TURN_SETTLE_MS) : (cfg?.endTurnWaitText ?? UNSOLICITED_END_TURN_WAIT_TEXT_MS))
      : turn.lastActivity === 'text'
      ? (cfg?.text ?? UNSOLICITED_TEXT_SETTLE_MS)
      : (cfg?.idle ?? UNSOLICITED_IDLE_SETTLE_MS);
    let quota: WatchFacts['quota'];
    if (turn.quota) {
      const deadline = this.hasMainPending() ? undefined : this.normalizer.hasRunningTools() ? 'tools' as const : 'idle' as const;
      quota = deadline ? { deadline } : {};
    }
    return { wait: this.waitOf(turn), settleMs, ...(quota ? { quota } : {}) };
  }

  // What the turn waits on: a card (a prompted turn counts a sub-agent's),
  // a call of ours, then what's open. Local fast tools only: local. Any
  // other: shells if all of them are foreground shells, else open work,
  // looked for from the earliest one's first frame. A prompted turn's
  // sub-agents count too: a task tool waiting on one is fine, and their
  // open tools (frames, or opencode.db's activeTools) are read like the
  // turn's own; they're "local" only when every one is blocked on a local
  // tool, as a sub-agent with nothing open is still working.
  private waitOf(turn: Turn): Wait {
    if (turn.unsolicited ? this.hasMainPending() : this.pending.size > 0) return { on: 'you' };
    if (this.openMcpCalls.size > 0 || this.activeOwnMcpCalls > 0) return { on: 'threadbear' };
    const label = (raw: string, prefix?: string): string => firstLineSafely(prefix && !raw.startsWith(`${prefix}: `) ? `${prefix}: ${raw}` : raw, 60, '…');
    const open = this.normalizer.openTools().filter((t) => !turn.unsolicited || !this.suppressedToolIds.has(t.id));
    const subagents = turn.unsolicited ? new Map<string, TrackedSubagent>() : this.backgroundSubagents;
    const busy: { shell: boolean; since: number; label: string }[] = [];
    let localLabel: string | undefined;
    for (const t of open) {
      if (this.isLocalFastTool(t)) {
        localLabel ??= label(t.name || t.title || t.acpKind || 'a local tool');
        continue;
      }
      if (subagents.size && this.isSubagentWrapperTool(t)) continue;
      const shell = this.isShellTool(t);
      busy.push({ shell, since: t.startedAt ?? turn.startedAt, label: label(shell ? t.title || t.name || 'a shell command' : t.name || t.title || t.acpKind || 'a tool') });
    }
    const parentsWithTrackedChild = new Set<string>();
    for (const e of subagents.values()) {
      if (e.parentId && subagents.has(e.parentId)) parentsWithTrackedChild.add(e.parentId);
    }
    let allChildrenBlockedLocally = true;
    let childLocalLabel: string | undefined;
    for (const [childId, entry] of subagents) {
      const hasTrackedChild = parentsWithTrackedChild.has(childId);
      const childOpen = this.normalizer.openChildTools(childId);
      // A tool its frames show is read from them, with their time, not again
      // from opencode.db's name, whose earlier time would win (Codex's review).
      // One opencode.db entry per framed call of that name: a second call of
      // the same name only it lists still counts (Codex's third review).
      const framed = new Map<string, number>();
      for (const t of childOpen) {
        const own = (t.name ?? '').trim();
        const bare = (own.startsWith(`${entry.description}: `) ? own.slice(entry.description.length + 2) : own).trim().toLowerCase();
        if (bare) framed.set(bare, (framed.get(bare) ?? 0) + 1);
      }
      for (const name of entry.activeTools ?? []) {
        const lower = name.trim().toLowerCase();
        if (LOCAL_FAST_TOOL_NAMES.has(lower)) continue;
        const left = framed.get(lower) ?? 0;
        if (left > 0) {
          framed.set(lower, left - 1);
          continue;
        }
        if (hasTrackedChild && SUBAGENT_WRAPPER_TOOL_NAME.test(lower)) continue;
        // No frame says when: from when it was first seen, or its busy spell began if earlier.
        busy.push({ shell: SHELL_TOOL_NAME.test(lower), since: Math.min(entry.firstSeenAt, entry.busySince ?? Infinity), label: label(name.trim(), entry.description) });
      }
      let blockedLocally = false;
      for (const t of childOpen) {
        if (this.isLocalFastTool(t, entry.description)) {
          blockedLocally = true;
          childLocalLabel ??= label(t.name || t.title || t.acpKind || 'a local tool', entry.description);
          continue;
        }
        if (hasTrackedChild && this.isSubagentWrapperTool(t, entry.description)) continue;
        const shell = this.isShellTool(t, entry.description);
        busy.push({ shell, since: t.startedAt ?? entry.firstSeenAt, label: label(shell ? t.title || t.name || 'a shell command' : t.name || t.title || t.acpKind || 'a tool', entry.description) });
      }
      if (!blockedLocally && !hasTrackedChild) allChildrenBlockedLocally = false;
    }
    if (busy.length) {
      // From the first frame, not when the watch first counted it: a fetch
      // open beside a shell would otherwise move this past the command's
      // start (Codex's review).
      const since = Math.min(...busy.map((b) => b.since)) - SHELL_START_SLACK_MS;
      const shells = busy.every((b) => b.shell);
      return { on: shells ? 'shell' : 'work', label: (shells ? busy[0] : busy.find((b) => !b.shell))!.label, since };
    }
    const local = localLabel ?? childLocalLabel;
    if (local && allChildrenBlockedLocally) return { on: 'local', label: local };
    return { on: 'nothing' };
  }

  // What a move of the watch asks for, while its turn is still on.
  private watched(out: WatchOut): void {
    const turn = this.turn;
    if (!turn || this.state !== 'turn') return;
    if (out.do === 'settle') return this.finishUnsolicitedTurn(turn, 'completed');
    if (out.do === 'kill') return this.kill();
    if (out.do === 'look' || out.do === 'checkNet') return;
    const why = out.why;
    if (why.kind === 'quota') return this.failFatal(turn.quota?.message ?? 'The agent ran out of quota.', 'quota');
    if (why.kind === 'diagnosis') return this.failFatal(turn.failure?.message ?? 'The agent stopped with an error.');
    const net = (why.kind === 'nothing' || why.kind === 'work') && why.network === true;
    this.failFatal(stallText(providerName(this.deps.agent.provider), why), 'stall', net ? 'network' : undefined);
  }

  // Never rejects: a failed look is "can't tell" (undefined).
  private async startedSince(since: number): Promise<boolean | undefined> {
    const pid = this.proc.processId;
    if (!pid) return undefined;
    try {
      if (this.deps.processStartedSince) return await this.deps.processStartedSince(pid, since);
      return await descendantStartedSince(pid, since, this.deps.registry.groupsOf(pid));
    } catch {
      return undefined;
    }
  }

  // A fatal harness crash, agent execution termination, or unresponsive stall
  // leaves the agent's process hanging without answering session/prompt.
  // Terminate the session so the turn ends in error rather than hanging forever.
  private failFatal(detail: string, reason: 'fatal' | 'quota' | 'stall' = 'fatal', forcedKind?: 'network'): void {
    if (this.state === 'closed' || this.state === 'closing') return;
    this.state = 'closing';
    this.stopShellPoll();
    // What's held stays for exited(), which says it was never sent.
    const fail = this.turn ? this.failureFor(this.turn, new Error(detail)) : { error: detail };
    const errorKind = fail.errorKind ?? forcedKind;
    const errorText = fail.error ?? detail;
    const err = exitErrorFor({ error: errorText, ...(errorKind ? { errorKind } : {}) }, detail);
    if (reason === 'quota') this.deps.log.info('antigravity did not finish the prompt after reaching its quota', { threadId: this.opts.threadId });
    else if (reason === 'stall') this.deps.log.warn('acp turn stalled without activity; terminating session', { threadId: this.opts.threadId, error: errorText, ...(errorKind ? { errorKind } : {}) });
    else this.deps.log.error('acp fatal execution error; terminating session', { threadId: this.opts.threadId, error: errorText, errorKind });
    this.proc.kill(new AcpExitedError(errorText));
    this.exited(err, reason === 'stall' ? 'Timed out' : 'Interrupted');
  }

  // Grok says why a turn failed in its own notes, not only in the prompt's
  // answer: a retry_state that failed ("API error (status 402 Payment
  // Required): Grok Build usage balance exhausted"), then turn_completed with
  // the error and its data. Kept for the turn, for failureFor.
  private noteFailure(method: string, params: unknown): void {
    const turn = this.turn;
    if (!turn || !isPlainObject(params)) return;
    if (this.sessionId && params.sessionId !== undefined && params.sessionId !== this.sessionId) return;
    const note = failureNote(method, params.update);
    if (note) turn.failure = laterFailure(turn.failure, note);
  }

  // Grok reports each hook it ran (hook_execution) as a prompt goes in and
  // before each tool. Threadbear's must be among them: a folder's config can
  // turn a plugin off, and then nothing would ask. Anything from the model in
  // a turn before that report, or a report without it, stops the thread
  // there, before any tool runs. True when it stopped it.
  private checkGuard(method: string, params: unknown): boolean {
    if (!isPlainObject(params) || !isPlainObject(params.update)) return false;
    const u = params.update;
    const grokNote = method.endsWith('x.ai/session_notification') && params.sessionId === this.sessionId;
    if (grokNote && u.sessionUpdate === 'turn_completed' && this.grokTask && u.prompt_id === this.grokTask.promptId) {
      this.emit(this.normalizer.flush());
      this.guardSeen = false;
      this.grokTask.finish();
      this.grokTask = undefined;
      return true; // A background error belongs to that task, too.
    }
    if (method.endsWith('x.ai/session_notification') && u.sessionUpdate === 'hook_execution' && (u.event_name === 'user_prompt_submit' || u.event_name === 'pre_tool_use')) {
      const ran = Array.isArray(u.runs) && u.runs.some((r) => isPlainObject(r) && typeof r.name === 'string' && r.name.startsWith(`plugin/${this.guard}/`));
      if (ran) {
        if (u.event_name === 'user_prompt_submit') {
          this.guardSeen = true;
          if (grokNote && typeof u.prompt_id === 'string' && u.prompt_id.startsWith('task-completed-')) {
            if (this.grokTask?.promptId !== u.prompt_id) {
              this.grokTask?.finish();
              const { promise, resolve } = Promise.withResolvers<void>();
              this.grokTask = { promptId: u.prompt_id, done: promise, finish: resolve };
            }
          }
        }
        return false;
      }
      return this.guardMissing();
    }
    const fromModel = new Set(['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update', 'plan']);
    if (method === 'session/update' && this.turn && !this.guardSeen && fromModel.has(String(u.sessionUpdate))) return this.guardMissing();
    return false;
  }

  private guardMissing(): boolean {
    if (this.state === 'closed') return true;
    const name = providerName(this.deps.agent.provider);
    this.deps.log.error('acp guard hook did not run', { threadId: this.opts.threadId, guard: this.guard });
    this.state = 'closing';
    this.proc.kill();
    this.exited(new Error(`${name} didn't run Threadbear's hook that makes it ask before using tools (a folder's .grok/config.toml can turn plugins off), so this thread was stopped before it could use any.`));
    return true;
  }

  // A tool call's arguments in the names the runner reads (AcpAgent.toolInput).
  private mapInput(u: unknown): unknown {
    if (!isPlainObject(u) || u.rawInput == null) return u;
    const frames = typeof u.toolCallId === 'string' ? this.callFrames.get(u.toolCallId) : undefined;
    const map = this.deps.agent.toolInput;
    const raw = u.rawInput;
    const input = map && isPlainObject(raw) ? map(raw, frames?.mcp ? { ...u, mcp: true } : u) : raw;
    return input === raw ? u : { ...u, rawInput: input };
  }

  // A read the agent's own rules would allow (AcpAgent.readsInFolderGoAhead):
  // only the arguments its read tools have, each path spelled whole (no
  // `..`, which the disk reads after a link and path.resolve before it, and
  // no `~`), and inside the thread's folder as the disk has it, a link out
  // of the folder being where it goes. Anything else gets a card (Codex's
  // and Gemini's reviews, 20 Nov 2026). The file is opened by the agent
  // after this: a link swapped in between is the same race other agents'
  // own read rules have.
  private readGoesAhead(call: AcpToolCall, earlier: string[]): boolean {
    const keys = this.deps.agent.readsInFolderGoAhead;
    const raw = call.rawInput;
    if (!keys || !isPlainObject(raw) || !Object.keys(raw).length) return false;
    // Never an MCP server's tool, whatever kind it says it is, in any frame.
    const frames = typeof call.toolCallId === 'string' && call.toolCallId !== '' ? this.callFrames.get(call.toolCallId) : undefined;
    // Its history is needed: every frame must have been a read.
    if (!frames || frames.mcp || isMcpFrame(call) || [...frames.kinds].some((k) => k !== 'read')) return false;
    if (this.mcpByName(call)) return false;
    const plain = (o: Record<string, unknown>) => Object.entries(o).every(([k, v]) => keys.has(k) && typeof v === keys.get(k) && v !== '');
    // Its own arguments, and every argument list earlier frames carried.
    if (!plain(raw) || !frames.inputs.every(plain)) return false;
    if (!Object.keys(raw).some((k) => keys.get(k) === 'string')) return false;
    const paths = [...new Set([...earlier, ...frames.paths, ...requestPaths(call)])];
    const folder = realFolder(this.opts.cwd);
    if (!folder || !paths.length) return false;
    const mcpDir = this.deps.agent.provider === 'antigravity' ? antigravityMcpSchemaDir(this.sessionId, undefined, { cli: isAntigravityCli(this.binary) }) : undefined;
    return paths.every((p) => {
      if (!path.isAbsolute(p) || p.split(/[\\/]/).includes('..')) return false;
      const real = realFolder(p);
      if (real === undefined) return false;
      if (real === folder || real.startsWith(folder + path.sep)) return !hasExtraLinks(fileId(p));
      return mcpDir !== undefined && (real === mcpDir || real.startsWith(mcpDir + path.sep)) && !hasExtraLinks(fileId(p));
    });
  }

  // Whether a file is inside the thread's folder, as the disk has it: the
  // nearest part of its path that exists, links followed.
  private inFolder(f: string): boolean {
    const folder = realFolder(this.opts.cwd);
    const whole = this.diskPlace(f);
    return Boolean(folder) && whole !== undefined && (whole === folder || whole.startsWith(folder + path.sep));
  }

  // Where a file is on the disk: its nearest part that exists with links
  // followed, plus the rest. Undefined when that can't be said for certain.
  private diskPlace(f: string): string | undefined {
    if (!path.isAbsolute(f) || f.split(/[\\/]/).includes('..')) return undefined;
    let dir = f;
    let real: string | undefined;
    for (; ; dir = path.dirname(dir)) {
      real = realFolder(dir);
      if (real !== undefined || path.dirname(dir) === dir) break;
      // There but not resolvable: a link to somewhere that doesn't exist yet
      // (or a loop), which a write would follow outside (Codex's and
      // Gemini's seventh reviews, 20 Nov 2026).
      try {
        fs.lstatSync(dir);
        return undefined;
      } catch {
        // Not there at all: a new file or folder, judged by its parent.
      }
    }
    if (real === undefined) return undefined;
    return path.join(real, path.relative(dir, f));
  }

  // A frame named as `agy acp` names its MCP calls is one, whole wrapper or
  // not: one without is an unknown server's tool, never a native one (no
  // read going ahead, no saved rule). Every check
  // below sees it as external, from here (noteFrame) and permission.
  private mcpByName(u: unknown): boolean {
    return this.deps.agent.provider === 'antigravity' && isPlainObject(u) && u.name === 'call_mcp_tool';
  }

  private noteFrame(u: unknown): void {
    if (!isPlainObject(u) || typeof u.toolCallId !== 'string' || u.toolCallId === '') return;
    const f = this.callFrames.get(u.toolCallId) ?? { mcp: false, ids: new Set<string>(), names: new Set<string>(), acting: 0, named: new Map<string, number>(), inputs: [], kinds: new Set<string>(), paths: new Set<string>(), diffs: [], otherContent: [] };
    // Which tool the frame says it is: Antigravity's _meta.mcp, or the
    // tool_name Grok's use_tool carries. A frame that carries anything (its
    // arguments, an MCP mark) counts, named or not, so a call can be taken
    // for one of Threadbear's own tools only when every such frame named it
    // (Codex's and Gemini's ninth reviews, 20 Nov 2026).
    const raw = isPlainObject(u.rawInput) ? u.rawInput : undefined;
    const grokId = this.deps.agent.provider === 'grok' && typeof raw?.tool_name === 'string' && raw.tool_name.trim() ? raw.tool_name : undefined;
    const cursorId = this.deps.agent.provider === 'cursor' ? this.deps.agent.mcpToolName?.(u as AcpToolCall) : undefined;
    const agyMcp = this.deps.agent.provider === 'antigravity' ? antigravityMcpCall(u) : undefined;
    const agyId = agyMcp ? `${agyMcp.server}__${agyMcp.tool}` : undefined;
    const id = mcpIdOf(u) ?? grokId ?? cursorId ?? agyId;
    if (id) f.ids.add(id);
    // A wrapper naming another tool than _meta.mcp: two ids, so no rule passes it.
    if (agyId) f.ids.add(agyId);
    if (typeof u.name === 'string' && u.name) f.names.add(u.name);
    const acting =
      (raw !== undefined && Object.keys(raw).length > 0) ||
      (u.rawInput !== undefined && u.rawInput !== null && raw === undefined) ||
      isMcpFrame(u) ||
      (typeof u.name === 'string' && u.name !== '') ||
      (Array.isArray(u.locations) && u.locations.length > 0) ||
      (Array.isArray(u.content) && u.content.length > 0);
    if (acting) {
      // What its latest frame says, as a digest: a call that goes back to an
      // earlier frame while its card waits still reads as changed (frameState).
      f.last = crypto.createHash('sha256').update(JSON.stringify([u.rawInput ?? null, u.kind ?? null, id ?? null, u.name ?? null, u.locations ?? null, Array.isArray(u.content) ? u.content : null])).digest('hex');
      f.acting++;
      if (id) f.named.set(id, (f.named.get(id) ?? 0) + 1);
      if (agyMcp) f.agyCalls = (f.agyCalls ?? 0) + 1;
    }
    for (const p of requestPaths(u as AcpToolCall)) f.paths.add(p);
    if (isMcpFrame(u) || agyMcp || this.mcpByName(u)) f.mcp = true;
    if (typeof u.kind === 'string') f.kinds.add(u.kind);
    // Anything but a plain list of arguments is kept as one that no rule
    // passes.
    if (isPlainObject(u.rawInput)) {
      if (Object.keys(u.rawInput).length) f.inputs.push(u.rawInput);
    } else if (u.rawInput !== undefined && u.rawInput !== null) f.inputs.push({ '': u.rawInput });
    if (Array.isArray(u.content)) {
      for (const c of u.content) {
        if (isPlainObject(c) && c.type === 'diff') f.diffs.push(c);
        else if (c !== undefined && c !== null) f.otherContent.push(c);
      }
    }
    this.callFrames.set(u.toolCallId, f);
  }

  private noteCommands(raw: unknown[]): void {
    this.cliCommands = raw.flatMap((c) => {
      if (!isPlainObject(c) || typeof c.name !== 'string' || !c.name) return [];
      return [{ name: c.name, source: 'cli' as const, ...(typeof c.description === 'string' ? { description: c.description } : {}) }];
    });
  }

  private emit(outs: AcpOutput[]): void {
    for (const o of outs) {
      // Antigravity's own words that the login ran out, as a message of
      // their own: never the agent's reply (the turn fails with usageLimit
      // and the pool's note says it), so they go as a usage.banner.
      if (o.kind === 'event' && o.event.type === 'assistant.text' && this.isLimitBanner(o.event.text)) {
        this.sink.output({ kind: 'event', event: { type: 'usage.banner', itemId: o.event.itemId, text: o.event.text } });
        continue;
      }
      if (this.mcpOwnsEndTurn && o.kind === 'event') {
        if (o.event.type === 'tool.call' && o.event.name === END_TURN_FULL_NAME) {
          this.suppressedToolIds.add(o.event.itemId);
          continue;
        }
        if (o.event.type === 'tool.result' && this.suppressedToolIds.delete(o.event.itemId)) {
          // A policy refusal here prevented end_turn from reaching MCP, so
          // there is no MCP row to explain it.
          if (o.toolRefusal) this.sink.output({ kind: 'event', event: { type: 'system.note', text: o.toolRefusal } });
          continue;
        }
      }
      if (o.kind === 'event' && o.event.type === 'tool.result' && (o.toolRefusal || o.backgroundShell || o.subagent)) {
        const { itemId, images } = o.event;
        if (o.toolRefusal) {
          this.sink.output({ kind: 'event', event: { type: 'tool.result', itemId, ok: false, text: o.toolRefusal, truncated: false, images } });
        } else {
          this.sink.output({ kind: 'event', event: o.event });
        }
      } else this.sink.output(o);
      if (o.backgroundShell) this.noteBackgroundShell(o.backgroundShell);
      if (o.subagent) this.noteSubagent(o.subagent);
    }
  }

  private takeOwnResult(tool: string, input: Record<string, unknown>, acpOk: boolean): { ok: boolean; text: string } | undefined {
    const list = this.ownResults.get(tool);
    if (!list?.length) return undefined;
    const key = stableJson(input);
    const exactOutcome = list.findIndex((e) => (e.rawKey === key || e.argsKey === key) && e.result.ok === acpOk);
    if (exactOutcome >= 0) return list.splice(exactOutcome, 1)[0].result;
    const idx = list.findIndex((e) => e.rawKey === key || e.argsKey === key);
    if (idx >= 0) return list.splice(idx, 1)[0].result;
    // Only fall back when the ACP frame carried no arguments at all and a
    // single recorded result is waiting unambiguously.
    if (Object.keys(input).length === 0 && list.length === 1) return list.shift()!.result;
    return undefined;
  }

  private mcpToolStart(toolName: string, args: Record<string, unknown>): string | undefined {
    if (!this.mcpOwnsEndTurn || toolName !== END_TURN_TOOL) return undefined;
    const turn = this.turn;
    if (!turn || this.state !== 'turn') return undefined;
    // Before session/prompt is sent (e.g. awaiting model/effort/mode setup),
    // any end_turn belongs to a superseded background turn and must not attach
    // to the user's pending turn.
    if (!turn.unsolicited && !turn.dispatched) return undefined;
    this.emit(this.normalizer.flush());
    noteToolWork(turn);
    const itemId = `mcp-end-turn-${crypto.randomUUID()}`;
    this.openMcpCalls.set(itemId, turn);
    this.watch.send({ kind: 'changed' });
    this.sink.output({
      kind: 'event',
      event: { type: 'tool.call', itemId, name: END_TURN_FULL_NAME, kind: 'mcp', title: END_TURN_TOOL, input: truncateInput(args) },
    });
    return itemId;
  }

  private mcpToolResult(itemId: string, ok: boolean, text: string): void {
    const turn = this.openMcpCalls.get(itemId);
    if (!turn || this.turn !== turn) {
      this.openMcpCalls.delete(itemId);
      return;
    }
    this.openMcpCalls.delete(itemId);
    this.sink.output({
      kind: 'event',
      event: { type: 'tool.result', itemId, ok, ...truncateResultText(text, itemId, this.ctx), images: [] },
    });
    if (endTurnTaken({ ok, text })) {
      turn.endTurnTaken = true;
      turn.afterEndTurn = 'reply';
    }
    if (!ok && endTurnRefusedUnreadNextPrompt({ text })) turn.unreadYield = true;
    if (turn.unsolicited) {
      if (ok) {
        turn.endTurnAccepted = true;
        // One-reply end_turn asks for the final message after acceptance; any
        // progress text written beforehand must not shorten that wait window.
        if (endTurnWantsReply({ ok, text })) turn.sawText = false;
      } else turn.lastActivity = 'other';
    }
    this.watch.send({ kind: 'progress' });
  }

  private closeOpenMcpCalls(reason: string): void {
    for (const itemId of [...this.openMcpCalls.keys()]) {
      this.openMcpCalls.delete(itemId);
      this.sink.output({
        kind: 'event',
        event: { type: 'tool.result', itemId, ok: false, text: reason, truncated: false, images: [] },
      });
    }
  }

  // An approval or a form the agent asks for: work in the turn, and after
  // end_turn, work again, though no tool_call frame may have come for it.
  private noteAsked(turn: Turn): void {
    noteToolWork(turn);
    if (turn.afterEndTurn) turn.afterEndTurn = 'work';
  }

  private request(id: RequestId, method: string, params: unknown): void {
    if (method === 'session/request_permission' && !this.replaying) {
      const p = (isPlainObject(params) ? params : {}) as { toolCall?: AcpToolCall; options?: PermissionOption[]; _meta?: unknown };
      const child = this.deps.agent.provider === 'opencode' ? (this.childSession(p.toolCall) ?? this.childSession(p)) : undefined;
      if (!child && !this.turn && this.state === 'ready' && this.deps.agent.wakesAfterTasks) this.openUnsolicitedTurn();
      if (!child && this.turn && this.turn.dispatched) this.noteAsked(this.turn);
      // Its own frame counts in the call's history too, as sent.
      this.noteFrame(p.toolCall);
      const call = isPlainObject(p.toolCall) ? withoutHookNote(this.mapInput(p.toolCall) as AcpToolCall, p._meta) : p.toolCall;
      if (child) this.noteChildUpdate(child, call, { active: true });
      // Never left unanswered: the turn would hang with session/prompt open.
      this.permission(id, { ...p, toolCall: call }, child).catch((e: unknown) => {
        this.deps.log.error('acp permission handler threw', { threadId: this.opts.threadId, error: String(e) });
        this.pending.delete(id);
        this.proc.respond(id, { outcome: { outcome: 'cancelled' } });
        this.watch.send({ kind: 'progress', ...(child ? { aside: true as const } : {}) });
      });
      return;
    }
    if (method === 'elicitation/create' && !this.replaying) {
      const p = isPlainObject(params) ? params : {};
      const child = this.deps.agent.provider === 'opencode' ? this.childSession(p) : undefined;
      if (!child && !this.turn && this.state === 'ready' && this.deps.agent.wakesAfterTasks) this.openUnsolicitedTurn();
      if (!child && this.turn && this.turn.dispatched) this.noteAsked(this.turn);
      if (child) this.noteChildUpdate(child, p, { active: true });
      this.form(id, p, child).catch((e: unknown) => {
        this.deps.log.error('acp form handler threw', { threadId: this.opts.threadId, error: String(e) });
        this.pending.delete(id);
        this.proc.respond(id, { action: 'cancel' });
        this.watch.send({ kind: 'progress', ...(child ? { aside: true as const } : {}) });
      });
      return;
    }
    // We said we offer no fs or terminal, and the extensions aren't handled
    // yet: refused at once, so nothing hangs waiting for an answer.
    this.deps.log.info('refused an ACP request', { threadId: this.opts.threadId, method });
    this.proc.respondError(id, -32601, `Threadbear doesn't handle ${method}.`);
  }

  // An option by kind: only the once kinds, as "always" would be remembered
  // by the agent, past this thread and anything Mike can see. "Always
  // allow" is kept by the runner instead (EDIT_RULE and commandRule).
  // `call`: the request's tool call id in the normalizer (noteCall), which
  // learns whether it went ahead.
  // Permission requests whose allow opens the turn's window (permission).
  private exposing = new Set<string>();
  private turnWindow: (() => void) | undefined;
  // Below Full access, from the first such allow to the turn's end: what
  // runs then runs as you and could write a patch folder
  // (patch-exposure.ts).
  private exposeTurn(): void {
    this.turnWindow ??= exposure().begin();
  }
  // Once no turn and nothing it left running is going: the window ends.
  private endIdleWindow(): void {
    if (!this.turn && !this.backgroundShells.size && !this.backgroundSubagents.size) this.endTurnWindow();
  }
  private endTurnWindow(): void {
    this.turnWindow?.();
    this.turnWindow = undefined;
  }

  private answer(id: RequestId, options: PermissionOption[], allow: boolean, call?: string | { id: string; childId: string }, refusal?: string): void {
    if (this.exposing.delete(String(id)) && allow && this.mode !== 'full') this.exposeTurn();
    const kind = allow ? 'allow_once' : 'reject_once';
    const optionId = options.find((o) => o?.kind === kind)?.optionId;
    const accepted = allow && optionId !== undefined;
    if (typeof call === 'string') this.normalizer.answered(call, accepted, refusal);
    else if (call) this.normalizer.answeredChild(call.childId, call.id, accepted, refusal);
    // No plain allow or reject on offer: nothing ever goes ahead by default.
    this.proc.respond(id, optionId ? { outcome: { outcome: 'selected', optionId } } : { outcome: { outcome: 'cancelled' } });
    this.watch.send({ kind: 'progress', ...(call && typeof call !== 'string' ? { aside: true as const } : {}) });
  }

  // One of Agent Archive's read tools, by name, with every frame of the call
  // saying it was that same tool and none running or writing anything, as
  // for the threadbear tools below. A call with no history never counts.
  private archiveRead(mcpName: string | undefined, frames: ReturnType<typeof this.callFrames.get>): boolean {
    return Boolean(this.archiveOurs && this.deps.agent.trustsRunnerMcp && mcpName && archiveReadTool(mcpName) && this.sameMcpTool(mcpName, frames));
  }

  private sameMcpTool(mcpName: string, frames: ReturnType<typeof this.callFrames.get>): boolean {
    // `agy acp` (1.5.x) calls every MCP tool `call_mcp_tool`, of kind
    // "execute": that kind passes only when every named frame is that, and
    // (above) every acting frame named the same server and tool.
    // A call named call_mcp_tool any of whose acting frames lacked a whole
    // wrapper passes as no kind.
    const agyWrapped = this.deps.agent.provider === 'antigravity' && Boolean(frames && frames.names.size === 1 && frames.names.has('call_mcp_tool') && frames.agyCalls === frames.acting);
    if (this.deps.agent.provider === 'antigravity' && frames?.names.has('call_mcp_tool') && !agyWrapped) return false;
    return Boolean(frames && frames.ids.size === 1 && frames.ids.has(mcpName) && frames.named.get(mcpName) === frames.acting &&
      frames.kinds.size <= 1 && ![...frames.kinds].some((k) => (!agyWrapped && k === 'execute') || writesFiles(k)));
  }

  private async permission(id: RequestId, p: { toolCall?: AcpToolCall; options?: PermissionOption[] }, child?: OpencodeChildSession): Promise<void> {
    const options = Array.isArray(p.options) ? p.options : [];
    const frames = typeof p.toolCall?.toolCallId === 'string' && p.toolCall.toolCallId !== '' ? this.callFrames.get(p.toolCall.toolCallId) : undefined;
    const agyWrapped = this.deps.agent.provider === 'antigravity' && p.toolCall !== undefined ? antigravityMcpCall(p.toolCall) : undefined;
    const mcpCall = Boolean(frames?.mcp) || (p.toolCall !== undefined && (isMcpFrame(p.toolCall) || Boolean(agyWrapped) || this.mcpByName(p.toolCall)));
    const mcpName = p.toolCall ? this.deps.agent.mcpToolName?.(p.toolCall) : undefined;
    const ownMcp = Boolean(mcpName && this.ownTools.has(mcpName) && !this.ownShadowed && this.sameMcpTool(mcpName, frames));
    const seen = child ? this.normalizer.noteChildCall(child.id, p.toolCall ?? {}, { asked: true }) : this.normalizer.noteCall(p.toolCall ?? {});
    const callId: string | { id: string; childId: string } = child ? { id: seen.id, childId: child.id } : seen.id;
    if (!child) this.emit(this.normalizer.flush());
    // Read at the moment it's asked, not when the turn began.
    if (this.mode === 'full') return this.answer(id, options, true, callId);
    // Agent Archive only reads, so its tools go ahead in any mode.
    if (this.archiveRead(mcpName, frames)) return this.answer(id, options, true, callId);
    // One of this session's own threadbear tools: its MCP server asks where
    // the tool needs it (tool-gate.ts), so a card here would be a second one.
    // Grok names the tool exactly, and a name it can't find doesn't run.
    // Only when every frame of the call said it was that same tool, and one
    // kind of call: a later frame can't make another server's tool ours
    // (Codex's eighth review, 20 Nov 2026).
    // A call with no id has no history to check, so it never goes ahead this
    // way (Codex's tenth review, 20 Nov 2026).
    if (ownMcp) return this.answer(id, options, true, callId);

    const { kind } = seen;
    // A read of the thread's own files, for an agent whose own rules can't
    // say so (Antigravity asks before every tool).
    if (kind === 'read' && p.toolCall && !mcpName && !mcpCall && this.readGoesAhead(p.toolCall, seen.paths)) return this.answer(id, options, true, callId);
    // From here an allow lets something run or write as you, outside any
    // sandbox: a window patch trust watches until the turn ends (exposeTurn).
    this.exposing.add(String(id));
    while (this.exposing.size > 500) this.exposing.delete(this.exposing.values().next().value!);
    // Another MCP server's tool, whatever kind it says it is: never a local
    // command or edit, so no saved rule covers it and its card shows every
    // argument as an MCP tool's does. Grok's UseTool wrapper (even with an
    // empty tool_name) is also an external/deferred call, never a plain local tool.
    const rawInEarly = isPlainObject(p.toolCall?.rawInput) ? p.toolCall.rawInput : undefined;
    const grokUseTool = this.deps.agent.provider === 'grok' && (rawInEarly?.variant === 'UseTool' || p.toolCall?.name === 'use_tool' || frames?.names.has('use_tool'));
    const external = mcpCall || mcpName !== undefined || Boolean(grokUseTool);
    // What this request names and what earlier updates to the call said:
    // more names only makes the check stricter.
    const paths = [...new Set([...seen.paths, ...(frames?.paths ?? []), ...requestPaths(p.toolCall ?? {})].map((f) => absolutePath(f, this.opts.cwd)))];
    // Arguments that aren't a list of names and values are shown as they came
    // (Codex's and Gemini's fifth reviews, 20 Nov 2026: they made an empty card).
    const rawIn = p.toolCall?.rawInput;
    const input: Record<string, unknown> = isPlainObject(rawIn) && Object.keys(rawIn).length ? rawIn : rawIn !== undefined && rawIn !== null && !isPlainObject(rawIn) ? { 'arguments as sent': rawIn } : seen.input;
    // Whether every frame of this call agrees with this request (its own
    // frame, as sent, is the last kept): each earlier one the same kind, and
    // every argument it carried here too with the same value (Grok adds
    // `variant` when it asks). If not, no saved rule covers it and no short
    // card stands for it.
    // Every frame's arguments must agree, except an edit's: its files are
    // taken from every frame and each frame must be a plain edit, as
    // OpenCode names an edit's arguments differently while it runs and when
    // it asks ({filePath, content}, then {filepath, diff}; Gemini's sixth
    // review, 20 Nov 2026).
    const last = frames?.inputs.at(-1) ?? {};
    const consistent = !frames || (frames.kinds.size <= 1 && ((writesFiles(seen.kind) && !mcpCall) || frames.inputs.every((i) => Object.entries(i).every(([k, v]) => Object.hasOwn(last, k) && JSON.stringify(v) === JSON.stringify(last[k])))));
    // A key a plain object can't hold as its own would go missing from the
    // card (cardInput): such a call is refused, never shown short.
    if (Object.hasOwn(input, '__proto__')) {
      this.sink.output({ kind: 'event', event: { type: 'system.note', text: "A tool call had an argument named __proto__, which a card can't show, so it was refused." } });
      return this.answer(id, options, false, callId);
    }
    const command = !external && kind === 'execute' && typeof input.command === 'string' ? input.command : '';
    const argv = command ? shellWords(command) : null;
    // A tool can name its own folder (OpenCode's workdir): the rule and the
    // card go by where the command really runs.
    // Each as the disk has it (realpath(3): a link followed before any "..",
    // as chdir does), bound to the rule that way, so `link/..` or a link
    // pointed somewhere new isn't the folder a rule was saved for. One that
    // can't be resolved, or that reads differently taken as written (as a CLI
    // that tidies the path first would use it), is somewhere unknown (Codex's
    // review, 10 Nov).
    const named = FOLDER_KEYS.map((k) => input[k]).filter((d): d is string => typeof d === 'string' && d !== '');
    const resolve = () =>
      named.map((d) => {
        // `~` is the home folder to a shell, whatever the folder holds.
        if (d.startsWith('~')) return undefined;
        const disk = realFolder(path.isAbsolute(d) ? d : `${this.opts.cwd}/${d}`);
        return disk !== undefined && disk === realFolder(absolutePath(d, this.opts.cwd)) ? disk : undefined;
      });
    const places = resolve();
    const baseReal = realFolder(this.opts.cwd);
    const said = [...new Set(places.filter((d): d is string => d !== undefined))];
    const unknownPlace = places.includes(undefined);
    const where = said[0] ?? (named[0] !== undefined ? absolutePath(named[0], this.opts.cwd) : (baseReal ?? this.opts.cwd));
    // A saved rule is for this command in this folder and nothing else. Two
    // folders that disagree, or anything else the call carries that could
    // change what runs (an env, a shell, a folder under a name not listed
    // here), and it can't be known which applies: no rule covers it, Always
    // allow isn't offered, and the card shows the lot (Daybreak, 10 Nov).
    // An agent whose session runs from a folder of its own (ownSessionFolder)
    // runs a command with no folder, or a relative one, from there, not the
    // thread's: only a whole path says where.
    const placeKnown = !this.deps.agent.ownSessionFolder || (named.length > 0 && named.every((d) => path.isAbsolute(d)));
    const exact = Boolean(command) && placeKnown && !unknownPlace && said.length <= 1 && Object.entries(input).every(([k, v]) => k === 'command' || (BENIGN_KEYS.has(k) && (typeof v === 'string' || typeof v === 'number')) || (FOLDER_KEYS.includes(k) && (typeof v === 'string' || v === undefined)));
    // An agent whose session has a folder of its own reads a relative path
    // from there, not the thread's: which file it is isn't known.
    // Every path as the agent spelled it, before any tidying: `link/..` is
    // somewhere else on the disk than it reads, and `~` is the home folder
    // to some tools, so a path with either says no file for certain.
    const spelled = [...seen.paths, ...(frames?.paths ?? []), ...requestPaths(p.toolCall ?? {})];
    const relative = spelled.some((f) => f.split(/[\\/]/).includes('..') || f.startsWith('~')) || (Boolean(this.deps.agent.ownSessionFolder) && spelled.some((f) => !path.isAbsolute(f)));
    // OpenCode's shell tool lists the command's own working folder in
    // `locations`. That folder is already shown as `cwd` and checked as
    // `where`, so on a plain execute call inside the thread's folder it isn't
    // an extra file the command names (which would otherwise run `runsAsCode`
    // on the folder and break shellCard / Always allow).
    const isExecWhere = (f: string): boolean =>
      !external &&
      kind === 'execute' &&
      Boolean(command) &&
      placeKnown &&
      !unknownPlace &&
      said.length <= 1 &&
      !relative &&
      !runsAsCodeByName(f) &&
      fileId(f)?.kind === 'dir' &&
      realFolder(f) === where &&
      this.inFolder(f);
    const checkPaths = paths.filter((f) => !isExecWhere(f));
    // A command that also names files of its own (locations, a path among its
    // arguments) says more than its command and folder: no rule covers it,
    // and its card shows the lot (Gemini's tenth review, 20 Nov 2026). A tool
    // name doesn't change what a command runs.
    const saysMore = checkPaths.length > 0;
    // And only while each of its words names what it reads as, links and
    // all (targetsBound, Daybreak 252): checked each time, so a pull that
    // puts a link on the way to one makes it ask again.
    const textRule = exact && consistent && !saysMore && argv?.length && ruleMayCover(argv) ? commandRule(argv, where) : null;
    const bound = textRule ? targetsBound(argv!, where) : 'unknown';
    const rule = textRule && bound === 'bound' ? textRule : null;
    // A saved rule with its words whose files have moved under it: the card
    // that follows is Mike's alone, never Auto's reviewer, which sees only
    // the same words.
    const ruleHeld = Boolean(textRule && bound === 'link' && this.mode !== 'plan' && this.rules.has(textRule));

    const reqContent = Array.isArray(p.toolCall?.content) ? p.toolCall.content : [];
    const dedup = <T,>(items: T[]): T[] => {
      const seenJson = new Set<string>();
      const out: T[] = [];
      for (const item of items) {
        const k = JSON.stringify(item);
        if (!seenJson.has(k)) {
          seenJson.add(k);
          out.push(item);
        }
      }
      return out;
    };
    const edits = !external && writesFiles(kind);
    // A patch folder (any `.threadbear`) is Full access's alone to write: a
    // trusted repo's patches load as they are (code-writes.ts). An edit
    // there is refused, as is another server's tool that names one anywhere:
    // its arguments, any frame's, its locations or its diffs.
    // A network or device path counts, before anything looks it up (an
    // unreachable share would hold the runner up); `link/..` is read as
    // the disk would (physicalPath).
    const inPatch = (f: string) => {
      const forms = [f, ...agentPaths(this.opts.cwd, f)];
      if (forms.some((g) => !isLocalPath(g))) return true;
      return forms.some((g) => inPatchFolder(g)) || inPatchFolder(physicalPath(this.opts.cwd, f));
    };
    const namesPatch = paths.some(inPatch) || spelled.some(inPatch);
    const externalNames = external && (namesPatch || /\.threadbear/i.test(JSON.stringify([input, frames?.inputs ?? [], frames?.diffs ?? [], reqContent]) ?? ''));
    if (this.modeNow() !== 'full' && ((edits && namesPatch) || externalNames)) {
      return this.answer(id, options, false, callId, PATCH_FOLDER_REFUSED);
    }
    const allDiffs = dedup([...(frames?.diffs ?? []), ...reqContent.filter((c): c is Record<string, unknown> => isPlainObject(c) && c.type === 'diff')]);
    const otherContent = dedup([...(frames?.otherContent ?? []), ...reqContent.filter((c) => c !== undefined && c !== null && !(isPlainObject(c) && c.type === 'diff'))]);
    const diffsAgree = edits && kind === 'edit' ? diffsAgreeWithInput(allDiffs, input, this.opts.cwd) : allDiffs.length === 0;
    // Files outside the folder once links are followed, or non-directory files
    // with more than one hard link (which may alias a file outside the folder).
    const reachesOut = paths.some((f) => !this.inFolder(f) || hasExtraLinks(fileId(f)));

    const readsOnly =
      !external &&
      !edits &&
      (kind === 'read' || kind === 'search' || kind === 'fetch' || kind === 'think') &&
      (!frames || [...frames.kinds].every((k) => k === 'read' || k === 'search' || k === 'fetch' || k === 'think'));
    const codePaths = edits ? paths : readsOnly ? [] : checkPaths;
    let code: CodeWrite = false;
    let codeBefore: CodeWrite = false;
    let outside = false;
    if (edits) {
      // An edit with no named files can't be checked: it asks every time.
      codeBefore = paths.length ? this.runsAsCode(paths) : false;
      code = paths.length ? codeBefore : 'unsure';
      if (!code && (!isPlainEdit(input) || !(frames?.inputs ?? []).every(isPlainEdit) || !consistent || relative)) code = 'unsure';
      // The edit rule is for the thread's own files: one outside its folder or
      // hard-linked (which may alias an outside file) always asks (Antigravity
      // has no gate of its own for that; Codex's review, 29 Nov 2026).
      outside = reachesOut || !paths.every((f) => this.inFolder(f));
      const diffsHavePaths = allDiffs.every((d) => typeof d.path === 'string' && d.path.length > 0);
      if (!code && !outside && diffsHavePaths && otherContent.length === 0 && this.mode !== 'plan' && this.rules.has(EDIT_RULE)) return this.answer(id, options, true, callId);
    } else if (checkPaths.length && kind !== 'read' && kind !== 'search' && kind !== 'fetch' && kind !== 'think') {
      // A kind that doesn't say what it does, naming a file that runs.
      codeBefore = this.runsAsCode(checkPaths);
      code = codeBefore;
    } else if (codePaths.length) {
      codeBefore = this.runsAsCode(codePaths);
    }
    // A saved rule doesn't stand in for a file that runs as code, nor apply
    // in Plan first, where every change waits on Mike (Daybreak 232).
    if (!code && rule && this.mode !== 'plan' && this.rules.has(rule)) return this.answer(id, options, true, callId);
    if (ruleHeld) this.sink.output({ kind: 'event', event: { type: 'system.note', text: `An Always allow rule covers "${firstLineSafely(command, 80, '…')}", but a file or folder it names is now a link (or has a second name), so it asks again.` } });

    const title = command
      ? firstLineSafely(command, 200, '…')
      : edits && paths.length === 1
        ? `${kind === 'delete' ? 'Delete' : kind === 'move' ? 'Move' : 'Edit'} ${displayPath(paths[0], this.opts.cwd)}`
        : firstLineSafely(seen.title || kind || 'Use a tool', 200, '…');
    // The folder as the agent gave it goes on the card too when it reads
    // differently (a link): what the card says it resolved to is checked
    // again once it's answered, below.
    // The folder as given, when it differs from where it resolved; `cwd`
    // itself always says where it runs.
    const given = Object.fromEntries(FOLDER_KEYS.filter((k) => typeof input[k] === 'string' && input[k] !== where).map((k) => [k === 'cwd' ? 'cwd as given' : k, input[k]]));
    // A shell card shows only the command and the folder it runs in (and can
    // be allowed from the phone), so it's only for a call whose folder is
    // known and one, with nothing else that matters, each a plain value;
    // anything more shows every argument, as an MCP tool's card does
    // (Gemini's and Codex's reviews, 20 Nov 2026). Grok's `variant` names
    // its tool ("Bash").
    const shellCard =
      Boolean(command) &&
      consistent &&
      !saysMore &&
      allDiffs.length === 0 &&
      otherContent.length === 0 &&
      placeKnown &&
      !unknownPlace &&
      said.length <= 1 &&
      Object.entries(input).every(([k, v]) => k === 'command' || (FOLDER_KEYS.includes(k) && (typeof v === 'string' || v === undefined)) || (k === 'variant' && v === 'Bash') || (BENIGN_KEYS.has(k) && (typeof v === 'string' || typeof v === 'number')));
    // Any other command card says where it runs as a line of its own, known
    // or not, so the phone (which allows only a card whose one value is the
    // line it shows) never allows it.
    const runsIn = !placeKnown ? 'not known: its own scratch folder, unless the command says' : unknownPlace || said.length > 1 ? 'not known' : where;
    const mcpTool = (() => {
      const cleanName = mcpName && mcpName.split('__').every((s) => s.trim().length > 0) ? mcpName : undefined;
      if (cleanName) return cleanName;
      const meta = (p.toolCall as { _meta?: unknown } | undefined)?._meta;
      const m = isPlainObject(meta) && isPlainObject(meta.mcp) ? meta.mcp : undefined;
      return m && typeof m.server === 'string' && typeof m.tool === 'string' && m.server.trim() && m.tool.trim() ? `${m.server}__${m.tool}` : undefined;
    })();
    // Only two kinds of card are short: a plain shell command whose folder is
    // known (shellCard), and a plain edit of files inside the folder, where
    // every frame was a plain edit and every path is spelled whole. Every
    // other card shows the lot: which tool, its arguments as sent, whatever
    // earlier frames said differently, and every file it names as it was
    // spelled. Its arguments are an object, so the phone never allows it,
    // and nothing in it is drawn as a shell command (Codex's and Gemini's
    // eighth reviews, 20 Nov 2026: patching card shapes one at a time kept
    // leaving one short).
    // Only shorten an edit card to `{ paths }` when a verified content diff
    // preview is shown on the row (or for move/delete); otherwise keep fullData
    // so the human card never hides the proposed write (Codex, 29 Nov 2026).
    const plainEdit =
      !child &&
      edits &&
      !outside &&
      !relative &&
      diffsAgree &&
      (kind !== 'edit' || (allDiffs.length > 0 && seen.hasPreview)) &&
      otherContent.length === 0 &&
      isPlainEdit(input) &&
      (frames?.inputs ?? []).every(isPlainEdit) &&
      consistent &&
      paths.length > 0 &&
      !Object.hasOwn(input, 'arguments as sent');
    // An edit whose frames didn't all say the same (OpenCode's do differ)
    // shows what this request writes, as the preview may be an earlier
    // frame's.
    const editFramesDiffer = new Set((frames?.inputs ?? []).map((i) => JSON.stringify(i))).size > 1;
    const lastSent = JSON.stringify(frames?.inputs.at(-1) ?? rawIn ?? {});
    const earlier = [...new Set((frames?.inputs ?? []).map((i) => JSON.stringify(i)))].filter((i) => i !== lastSent).map((i) => JSON.parse(i) as unknown);
    const full = (): Record<string, unknown> => ({
      tool: { kind: kind ?? 'not said', ...(frames && frames.names.size ? { 'names it said': [...frames.names] } : {}), ...(frames && frames.ids.size && !external ? { 'tools it said': [...frames.ids] } : {}), ...(frames && frames.kinds.size > 1 ? { 'kinds it said': [...frames.kinds] } : {}), title: seen.title || p.toolCall?.title || 'not said', ...(typeof p.toolCall?.name === 'string' ? { name: p.toolCall.name } : {}), ...(external ? { 'MCP tool': mcpTool ?? 'not named', ...(frames && [...frames.ids].some((i) => i !== mcpTool) ? { 'MCP tools it said': [...frames.ids] } : {}) } : {}) },
      ...(command ? { command, 'runs in': runsIn } : kind === 'execute' && !external ? { 'runs in': runsIn } : {}),
      arguments: input,
      ...(allDiffs.length ? { diffs: allDiffs } : {}),
      ...(otherContent.length ? { content: otherContent } : {}),
      ...(earlier.length ? { 'said earlier': earlier } : {}),
      ...(spelled.length ? { 'files it names': [...new Set(spelled)] } : {}),
    });
    const fullData = shellCard ? undefined : full();
    const shown: Record<string, unknown> = shellCard
      ? { command, ...given, ...(typeof input.variant === 'string' ? { variant: input.variant } : {}), cwd: where }
      : plainEdit
        ? { ...(kind !== 'edit' ? { action: kind } : {}), paths, ...(editFramesDiffer ? { 'what it writes': input } : {}) }
        : fullData!;
    // Auto's card reviewer only sees what is in wholeInput. Any call whose
    // real action isn't shown whole here (an edit missing its content/diff,
    // naming files absent from rawInput, or contradicted by content diffs; a
    // binary/odd patch header; an empty command or unknown cwd; an unnamed or
    // conflicting MCP tool; or contradictory frames) goes straight to Mike.
    const rawPaths = edits && kind === 'edit' ? new Set(requestPaths({ rawInput: input }).map((f) => absolutePath(f, this.opts.cwd))) : undefined;
    // An explicit, canonical, symlink-free read/search outside the folder still
    // shows the reviewer the exact path on disk (e.g. searching a sibling repo),
    // while writes/edits/moves/deletes, unknown argument keys, traversing globs,
    // symlinks, `..`, `~`, relative paths, non-existent targets, special files,
    // and hard-linked files stay Mike's. placesNow() checks the target up to
    // approval dispatch (post-dispatch OS races in the external ACP process are
    // the same boundary as readGoesAhead and shell commands).
    const isReadOrSearch = !external && (kind === 'read' || kind === 'search');
    const readSearchArgs = isReadOrSearch ? inspectReadSearchArgs([input, ...(frames?.inputs ?? [])]) : undefined;
    const readSearchSpelled = isReadOrSearch ? [...new Set([...spelled, ...named, ...(readSearchArgs?.paths ?? [])])] : [];
    const readSearchAbs = readSearchSpelled.map((s) => absolutePath(s, this.opts.cwd));
    const readSearchReachesOut =
      readSearchAbs.some((f) => !this.inFolder(f) || hasExtraLinks(fileId(f))) ||
      readSearchSpelled.some((f) => f.split(/[\\/]/).includes('..') || f.startsWith('~')) ||
      (Boolean(this.deps.agent.ownSessionFolder) && readSearchSpelled.some((f) => !path.isAbsolute(f)));
    const readOnlyExplicitOutside =
      Boolean(readSearchArgs?.valid) &&
      readSearchSpelled.length > 0 &&
      readSearchSpelled.every((s) => {
        if (s.split(/[\\/]/).includes('..') || s.startsWith('~')) return false;
        if (this.deps.agent.ownSessionFolder && !path.isAbsolute(s)) return false;
        const abs = absolutePath(s, this.opts.cwd);
        return (this.inFolder(abs) && !hasExtraLinks(fileId(abs))) || isExplicitDiskPath(s);
      });
    const opaque =
      ruleHeld ||
      relative ||
      ((reachesOut || readSearchReachesOut) && !readOnlyExplicitOutside) ||
      !consistent ||
      Object.hasOwn(input, 'arguments as sent') ||
      hasOddPatchHeader(input) ||
      !diffsAgree ||
      otherContent.length > 0 ||
      (edits
        ? paths.length === 0 ||
          (kind === 'move' && paths.length < 2) ||
          (kind === 'edit' && (!hasEditContent(input) || !paths.every((f) => rawPaths!.has(f)))) ||
          (editFramesDiffer && !(frames?.inputs ?? []).every(isPlainEdit))
        : external
          ? !mcpTool || Boolean(frames && [...frames.ids].some((i) => i !== mcpTool))
          : kind === 'execute'
            ? !command.trim() || !placeKnown || unknownPlace || said.length > 1 || (named.length === 0 && !baseReal)
            : paths.length === 0 && Object.keys(input).length === 0);
    const card = cardInput(shown, plainEdit ? ['paths'] : 'all');
    if (card.tooLong) {
      this.sink.output({ kind: 'event', event: { type: 'system.note', text: tooLongForCard(card.tooLong) } });
      return this.answer(id, options, false, callId);
    }
    const editRule = edits && !code && !outside && allDiffs.every((d) => typeof d.path === 'string' && d.path.length > 0) && otherContent.length === 0 && paths.length > 0;
    // The card names the call's row, so the row comes first (not for a
    // sub-agent's tool, which has no row in the parent transcript).
    if (!child) this.emit(this.normalizer.showCall(seen.id));
    // What the call said and where its files are, to check again once it's
    // answered: an allow is for this, not for what it says or where its files
    // land by then (Codex's reviews, 27 Nov 2026: a frame during the card
    // reviewer's look; a parent folder swapped for a link to ~/.claude).
    const asked = frames ? frameState(frames) : '';
    // Which file each is too (device, inode, links), so one swapped for a
    // hard link to a file elsewhere reads as changed (Codex's re-check).
    const placePaths = readSearchAbs.length ? [...new Set([...paths, ...readSearchAbs])] : paths;
    const placesNow = () => JSON.stringify([placePaths.map((f) => [this.diskPlace(f) ?? null, fileId(f)]), paths.every((f) => this.inFolder(f))]);
    const placed = placePaths.length ? placesNow() : '';
    const pending: Pending = { abort: new AbortController(), options, ...(child ? { childId: child.id } : {}) };
    this.pending.set(id, pending);
    this.watch.send({ kind: 'changed', ...(child ? { aside: true as const } : {}) });
    const cardTitle = child?.title && !title.startsWith(`${child.title}: `) ? firstLineSafely(`${child.title}: ${title}`, 200, '…') : title;
    let a: ToolApprovalAnswer;
    try {
      a = await this.sink.requestApproval({
        // The row the call shows on, which may be an earlier request's
        // (normalize.ts, askedFor). Left out for a sub-agent's tool.
        toolUseId: !child && typeof p.toolCall?.toolCallId === 'string' && p.toolCall.toolCallId !== '' ? seen.row : undefined,
        // As an MCP tool's, for anything else: a card whose arguments say
        // what it does can only be allowed where all of them are shown.
        name: shellCard ? 'shell' : edits ? 'apply_patch' : `mcp__acp__${external ? 'mcp' : (kind ?? 'tool')}`,
        title: `${cardTitle}${code ? ` (${codeWriteNote(code)})` : ''}${outside || reachesOut ? " (outside this thread's folder)" : ''}`,
        input: card.input,
        wholeInput: shellCard ? shown : fullData!,
        ...(opaque ? { noReview: true as const } : {}),
        canAlwaysAllow: !code && this.mode !== 'plan' && (editRule || Boolean(rule)),
        fullAllows: true,
        signal: pending.abort.signal,
      });
    } catch (e) {
      this.deps.log.warn('approval request failed', { threadId: this.opts.threadId, error: String(e) });
      a = { decision: 'expired' };
    }
    // Already answered as cancelled: an interrupt, or the session ending.
    if (!this.pending.delete(id)) return;
    if (a.decision === 'expired') {
      if (typeof callId === 'string') this.normalizer.answered(callId, false);
      else this.normalizer.answeredChild(callId.childId, callId.id, false);
      this.proc.respond(id, { outcome: { outcome: 'cancelled' } });
      this.watch.send({ kind: 'progress', ...(child ? { aside: true as const } : {}) });
      return;
    }
    this.watch.send({ kind: 'changed', ...(child ? { aside: true as const } : {}) });
    const allow = a.decision === 'allow' || a.decision === 'allowAlways';
    // Full access already allows every tool call without asking (above), so
    // a plain allow after switching to Full access does not fail on TOCTOU.
    // allowAlways still checks so no persistent rule is saved for a changed
    // path or folder.
    const fullAllow = this.modeNow() === 'full' && a.decision === 'allow';
    const codeRaised = () => codePaths.length > 0 && codeRank(this.runsAsCode(codePaths)) > codeRank(codeBefore);
    if (allow && !fullAllow && ((frames && frameState(frames) !== asked) || (placePaths.length && placesNow() !== placed) || codeRaised())) {
      this.sink.output({ kind: 'event', event: { type: 'system.note', text: `"${firstLineSafely(title, 80, '…')}" changed while it waited for an answer (what it says, or where its files are), so it wasn't run. The agent can ask again.` } });
      return this.answer(id, options, false, callId);
    }
    // A link pointed somewhere else while the card waited: what was allowed
    // isn't where it would run now (Codex's second look, 10 Nov).
    if (allow && !fullAllow && !external && kind === 'execute' && (named.length ? JSON.stringify(resolve()) !== JSON.stringify(places) : realFolder(this.opts.cwd) !== baseReal)) {
      this.sink.output({ kind: 'event', event: { type: 'system.note', text: `The folder for "${firstLineSafely(command, 80, '…')}" changed while it waited for an answer, so it wasn't run. The agent can ask again.` } });
      return this.answer(id, options, false, callId);
    }
    // A word that named a plain file when the card showed it and is a link
    // now: what was allowed isn't what would run (Daybreak 252).
    if (allow && !fullAllow && rule && targetsBound(argv!, where) !== 'bound') {
      this.sink.output({ kind: 'event', event: { type: 'system.note', text: `A file or folder "${firstLineSafely(command, 80, '…')}" names changed while it waited for an answer, so it wasn't run. The agent can ask again.` } });
      return this.answer(id, options, false, callId);
    }
    if (a.decision === 'allowAlways' && !code && this.mode !== 'plan') {
      if (editRule) this.addRules([EDIT_RULE]);
      else if (rule) this.addRules([rule]);
    }
    this.answer(id, options, allow, callId);
  }

  // A form the agent wants filled in (OpenCode 2's question tool), as
  // question cards. Only form mode is offered; a URL to open is declined.
  private async form(id: RequestId, p: Record<string, unknown>, child?: OpencodeChildSession): Promise<void> {
    const name = providerName(this.deps.agent.provider);
    const message = typeof p.message === 'string' ? p.message : '';
    if (p.mode !== 'form') {
      this.sink.output({ kind: 'event', event: { type: 'system.note', text: `${name} asked for something Threadbear can't show (${String(p.mode)}), so it was declined.` } });
      this.proc.respond(id, { action: 'decline' });
      this.watch.send({ kind: 'progress', ...(child ? { aside: true as const } : {}) });
      return;
    }
    const schema = isPlainObject(p.requestedSchema) ? (p.requestedSchema as FormSchema) : undefined;
    const built = formQuestions(message, schema, name);
    if (built && 'unshown' in built) {
      this.sink.output({ kind: 'event', event: { type: 'system.note', text: `${built.unshown} It was declined.` } });
      this.proc.respond(id, { action: 'decline' });
      this.watch.send({ kind: 'progress', ...(child ? { aside: true as const } : {}) });
      return;
    }
    const questions: Question[] = built ? built.questions : [{ question: message || `${name} has a question`, header: name.slice(0, 30), multiSelect: false, options: [{ label: 'Accept' }, { label: 'Decline' }] }];
    const pending: Pending = { abort: new AbortController(), options: [], cancelled: { action: 'cancel' }, ...(child ? { childId: child.id } : {}) };
    this.pending.set(id, pending);
    this.watch.send({ kind: 'changed', ...(child ? { aside: true as const } : {}) });
    let a: QuestionAnswer;
    try {
      a = await this.sink.requestQuestion({ toolUseId: !child && typeof p.toolCallId === 'string' ? p.toolCallId : undefined, questions, signal: pending.abort.signal });
    } catch (e) {
      this.deps.log.warn('question request failed', { threadId: this.opts.threadId, error: String(e) });
      a = { answers: null };
    }
    // Already answered as cancelled: an interrupt, or the session ending.
    if (!this.pending.delete(id)) return;
    this.watch.send({ kind: 'progress', ...(child ? { aside: true as const } : {}) });
    if (!a.answers) return void this.proc.respond(id, { action: 'decline' });
    if (!built) return void this.proc.respond(id, a.answers[questions[0].question] === 'Accept' ? { action: 'accept', content: {} } : { action: 'decline' });
    const content = formContent(built, a.answers);
    this.proc.respond(id, content ? { action: 'accept', content } : { action: 'decline' });
  }

  private runsAsCode(paths: string[]): CodeWrite {
    const kinds = paths.map((f) => runsAsCodeByName(f) || (this.opts.runsAsCode?.(f) ?? false));
    return kinds.includes(true) || (kinds.includes('unsure') ? 'unsure' : false);
  }

  private hasMainPending(): boolean {
    for (const p of this.pending.values()) if (!p.childId) return true;
    return false;
  }

  private hasChildPending(childId: string): boolean {
    for (const p of this.pending.values()) if (p.childId === childId) return true;
    return false;
  }

  // Every open request answered as cancelled, which ACP requires of a
  // client cancelling a turn. Cards close with it. With mainOnly, a
  // background sub-agent's pending approval card stays open when the parent
  // turn is superseded.
  private cancelPending(respond: boolean, opts: { mainOnly?: boolean } = {}): void {
    for (const [id, p] of [...this.pending]) {
      if (opts.mainOnly && p.childId) continue;
      this.pending.delete(id);
      p.abort.abort();
      if (respond) this.proc.respond(id, p.cancelled ?? { outcome: { outcome: 'cancelled' } });
    }
  }

  // Cancels any approval or question card belonging to a specific child
  // sub-agent that has finished, failed, or disappeared.
  private cancelChildPending(childId: string, respond: boolean): void {
    for (const [id, p] of [...this.pending]) {
      if (p.childId !== childId) continue;
      this.pending.delete(id);
      p.abort.abort();
      if (respond) this.proc.respond(id, p.cancelled ?? { outcome: { outcome: 'cancelled' } });
    }
  }

  // ---- Turns

  send(input: UserInput): void {
    if (this.state === 'closing' || this.state === 'closed') {
      this.deps.log.warn('a message reached an acp session that has ended', { threadId: this.opts.threadId });
      return;
    }
    // ACP has no way to add to a running turn: it's the next one.
    this.held.push(input);
    // OpenCode's session/prompt cancels any running background turn fiber, so
    // close an unsolicited turn immediately and dispatch the user's message.
    if (this.turn?.unsolicited) {
      this.cancelPending(true, { mainOnly: true });
      this.finishUnsolicitedTurn(this.turn, 'completed');
      return;
    }
    this.next();
  }

  // Held ones, and the turn's own before its prompt goes (runTurn applies
  // the mode first).
  unstarted(): string[] {
    const ids = this.held.flatMap((m) => (m.id ? [m.id] : []));
    if (this.turn?.id && !this.turn.unsolicited && !this.turn.dispatched) ids.push(this.turn.id);
    return ids;
  }

  // Its requests read the mode as they're asked. An agent with session
  // modes that differ by thread mode (Cursor's agent over its read-only ask,
  // OpenCode's build over plan) holds the old one till it's switched, and a
  // switch that fails on Full is let go (setAgentMode): Full only once it's
  // in the mode Full calls for, with no switch still going (Session.fullNow).
  fullNow(): boolean {
    if ((this.state !== 'turn' && this.state !== 'ready') || this.mode !== 'full' || this.modesSettling > 0) return false;
    const want = this.deps.agent.modeFor('full');
    return (['plan', 'ask', 'auto'] as const).every((m) => this.deps.agent.modeFor(m) === want) || want === this.currentMode;
  }

  unreadMessage(): boolean {
    let unread = false;
    for (const input of this.held) {
      const refused = this.unreadRefusals.get(input) ?? 0;
      if (refused >= UNREAD_REFUSALS) continue;
      this.unreadRefusals.set(input, refused + 1);
      unread = true;
    }
    return unread || Boolean(this.turn && !this.turn.unsolicited && !this.turn.dispatched);
  }

  private next(): void {
    if (this.state !== 'ready' || this.turn || !this.held.length) return;
    const input = this.held.shift()!;
    this.unreadRefusals.delete(input);
    void this.runTurn(input);
  }

  private promptBlocks(input: UserInput, ending?: string): unknown[] {
    const blocks: unknown[] = [];
    const preamble = this.preamble ? this.preamble(ending) : ending;
    this.preamble = undefined;
    if (preamble) blocks.push({ type: 'text', text: preamble });
    const canSee = this.init.agentCapabilities?.promptCapabilities?.image === true;
    const parts = placePictures(input.text, input.images);
    if (!parts.length) blocks.push({ type: 'text', text: input.text });
    for (const part of parts) {
      if ('text' in part) blocks.push({ type: 'text', text: part.text });
      else blocks.push(imageBlock(part.image, canSee));
    }
    return blocks;
  }

  private localEnding(turn: Turn, input: UserInput): string | undefined {
    if (this.deps.agent.provider !== 'opencode' || !/^ollama\/\S+$/.test(this.modelNow() ?? '') ||
      !this.ownTools.has('threadbear__end_turn') || this.mode === 'plan') return undefined;
    turn.plainTextAllowed = !input.images.length && !input.text.trimStart().startsWith('/') && this.sink.canFinishWithText?.() !== false;
    if (!turn.plainTextAllowed) return `Call end_turn before your final reply. ${LOCAL_END_TURN}`;
    const greeting = GREETING.test(input.text.trim()) ? ' For this greeting, answer only “Hi!”' : '';
    return `On this turn, give an ordinary text-only answer once and stop.${greeting} ${LOCAL_END_TURN}`;
  }

  private ordinaryTextReply(turn: Turn, input: UserInput, stop?: string): boolean {
    if (!turn.plainTextAllowed || stop !== 'end_turn' || turn.hadToolActivity ||
      this.pending.size || this.activeOwnMcpCalls || this.sink.canFinishWithText?.() === false) return false;
    // A thought-only or empty stop must never reuse a previous turn's text.
    const text = this.normalizer.pendingAssistantText().trim();
    if (!text || needsFromText(text)) return false;
    return !replyAsks(text) || (GREETING.test(input.text.trim()) && COURTESY_REPLY.test(text));
  }

  private async runTurn(input: UserInput): Promise<void> {
    this.ctx.beginTurn?.();
    const turn: Turn = { id: input.id, startedAt: this.now(), interrupted: false, dropped: [] };
    this.turn = turn;
    this.chunkBuffer = '';
    this.state = 'turn';
    this.watch.send({ kind: 'prepare' });
    let result: TurnResult;
    let dispatched = false;
    try {
      // Between turns, so the next message takes any change made during this one.
      await this.applyMode();
      const modelChanged = this.modelChanged;
      if (this.modelChanged) {
        this.modelChanged = false;
        await this.applyModel(this.model ?? this.opts.account.defaultModel ?? this.agentDefaultModel);
      }
      // Again after a new model, which may start at its own level.
      if (this.effortChanged || (modelChanged && this.effort)) {
        this.effortChanged = false;
        await this.applyEffort(this.effort);
      }
      // Grok queues a prompt behind any task completion it is processing.
      // Keep our message unread (and the task's hook intact) until then.
      // The ordinary turn watch covers silence, approvals and Stop here too.
      if (this.guard) await this.proc.drainReceivedLines();
      while (this.grokTask && !turn.interrupted && this.turn === turn) {
        this.watch.send({ kind: 'dispatch' });
        await this.grokTask.done;
      }
      if (this.turn !== turn || this.state !== 'turn') return;
      // Stop pressed during the setup above: nothing has reached the model.
      if (turn.interrupted) throw new Error('Stopped');
      this.guardSeen = false;
      dispatched = true;
      turn.dispatched = true;
      // The model it runs on, after any switch above (or one refused).
      this.sink.output({ kind: 'promptModel', model: this.modelNow() ?? this.model ?? this.agentDefaultModel });
      this.ownResults.clear();
      this.watch.send({ kind: 'dispatch' });
      const ending = this.localEnding(turn, input);
      let r = await this.proc.request<{ stopReason?: string }>('session/prompt', { sessionId: this.sessionId, prompt: this.promptBlocks(input, ending) }, null).catch((e: unknown) => {
        // Never written (its input closed with the agent still running):
        // not dispatched after all, so the exit names it as unread.
        if (e instanceof AcpExitedError && this.proc.alive) {
          dispatched = false;
          turn.dispatched = false;
        }
        throw e;
      });
      // A turn that finished without end_turn leaves the runner reading the
      // card from the prose, which drops follow-ups and the task list; on
      // 27 Nov 2026 Gemini, OpenCode and Cursor threads ended with no card at
      // all. Claude's Stop hook sends such a turn back once; ACP has no hook,
      // so the adapter asks in one more prompt, in the same turn. Flush the
      // reply written so far and tell the runner first, so words from here are
      // dropped like any after end_turn and the reply already written stands.
      if (this.guard && this.owesEndTurn(turn, r?.stopReason)) await this.proc.drainReceivedLines();
      if (this.turn !== turn || this.state !== 'turn') return;
      const owes = this.owesEndTurn(turn, r?.stopReason);
      const plainTextDone = owes && this.ordinaryTextReply(turn, input, r?.stopReason);
      if (owes && !plainTextDone) {
        this.closeOpenMcpCalls('Stopped');
        this.emit(this.normalizer.closeOpen('Stopped'));
        this.suppressedToolIds.clear();
        this.guardSeen = false;
        this.sink.output({ kind: 'endTurnNudge' });
        this.watch.send({ kind: 'dispatch' });
        try {
          r = await this.proc.request<{ stopReason?: string }>('session/prompt', { sessionId: this.sessionId, prompt: [{ type: 'text', text: ACP_END_TURN_NUDGE }] }, null);
        } catch (e) {
          if (e instanceof AcpExitedError || turn.interrupted) throw e;
          this.deps.log.warn('acp end_turn follow-up failed; keeping first prompt result', { threadId: this.opts.threadId, error: String(e) });
        }
      }
      this.closeOpenMcpCalls('Stopped');
      this.emit(this.normalizer.closeOpen('Stopped'));
      this.suppressedToolIds.clear();
      result = this.resultFor(turn, r?.stopReason);
      if (plainTextDone && result.outcome === 'completed') result.plainTextDone = true;
      const effort = this.effortNow();
      if (effort) this.sink.output({ kind: 'effort', level: effort });
    } catch (e) {
      if (e instanceof AcpExitedError) {
        // The exit handler reports it, unless the agent is still running with
        // its input closed: then nothing would end the turn (Codex's review).
        if (this.proc.alive && this.turn === turn && this.state === 'turn') this.failFatal(`${providerName(this.deps.agent.provider)} stopped taking input, so the session was stopped. Send a message to continue.`);
        return;
      }
      if (this.finishedBeforeError(turn, e)) {
        this.deps.log.warn('acp prompt failed with a generic error after an accepted end_turn; keeping the turn', { threadId: this.opts.threadId, error: String(e) });
        this.closeOpenMcpCalls('Stopped');
        this.emit(this.normalizer.closeOpen('Stopped'));
        this.suppressedToolIds.clear();
        result = this.resultFor(turn, 'end_turn');
        const effort = this.effortNow();
        if (effort) this.sink.output({ kind: 'effort', level: effort });
      } else {
        this.closeOpenMcpCalls('Failed');
        this.emit(this.normalizer.closeOpen('Failed'));
        this.suppressedToolIds.clear();
        const auth = e instanceof AcpRpcError && e.code === AUTH_REQUIRED;
        result = { outcome: turn.interrupted ? 'interrupted' : 'failed', durationMs: Math.max(0, this.now() - turn.startedAt), ...(auth ? { errorKind: 'auth' as const } : {}) };
        if (!turn.interrupted) Object.assign(result, auth ? { error: (e as Error).message } : this.failureFor(turn, e));
      }
    } finally {
      // Background shells and subagents the turn left running can still
      // write: the window stays open for them, to a later turn's end with
      // none left, or the session's.
      if (!this.backgroundShells.size && !this.backgroundSubagents.size) this.endTurnWindow();
      if (this.turn === turn) this.watch.send({ kind: 'end' });
    }
    if (this.turn !== turn) return;
    turn.dispatched = dispatched;
    this.turn = undefined;
    if (this.state === 'turn') this.state = 'ready';
    if (this.mode === 'plan' && result.outcome === 'completed') {
      const text = this.normalizer.takeLastAssistantText();
      if (text) this.sink.output({ kind: 'planProposed', itemId: `${turn.id ?? 'plan'}-plan`, text });
    }
    if (result.errorKind === 'usageLimit') {
      this.held = [];
      this.unreadRefusals.clear();
    }
    this.reconcileBackgroundWork();
    this.sendResult(turn, result);
    // After the result, not before it: the runner records a reading under
    // the login this CLI runs on (sessionAccountId), wherever the result
    // moves the thread, and a read held before it could be lost to an exit.
    void this.limitsAfter(result);
    this.next();
  }

  // Whether a turn that just finished is sent back for end_turn: only one
  // that ended normally, in a session offered it, that didn't take one.
  // Not in plan mode (the plan is the last text), nor when an unread
  // message is queued as the next prompt, nor
  // while OpenCode background shells or sub-agents are running or waking.
  // A turn that ended on the agent's own usage-limit words: the whole reply
  // of a turn with no tool work, or, on Antigravity after tool work, its
  // warning banner after the last of it (its "⚠ Third-party quota reached.
  // ... Resets in 77h19m34s." when its Claude and GPT quota ran out).
  private limitReply(turn: Turn): { text: string; before: boolean } | undefined {
    const agy = this.deps.agent.provider === 'antigravity';
    const before = !turn.hadToolActivity && !turn.assistantTextOverflow ? usageLimitReply(turn.assistantText, { thirdParty: agy }) : undefined;
    if (before) return { text: before, before: true };
    if (!turn.hadToolActivity || turn.textSinceToolOverflow || !agy) return undefined;
    const after = harnessLimitBanner(turn.textSinceTool);
    return after ? { text: after, before: false } : undefined;
  }

  // A message that is only Antigravity's usage-limit banner, said once or a
  // few times over, read as limitReply reads the turn's: after tool work only
  // its "⚠" warning line (harnessLimitBanner), as the model quoting the words
  // then is its answer.
  // The turn's text so far (its deltas came first) has to read as the
  // banner too, as limitReply will read it: a message that only quotes the
  // banner after words of the agent's own stays the reply (Codex's review).
  private isLimitBanner(text: string): boolean {
    if (this.deps.agent.provider !== 'antigravity') return false;
    const turn = this.turn;
    if (turn?.hadToolActivity) return !turn.textSinceToolOverflow && harnessLimitBanner(text) !== undefined && harnessLimitBanner(turn.textSinceTool ?? text) !== undefined;
    if (turn?.assistantTextOverflow) return false;
    return usageLimitReply(text, { thirdParty: true }) !== undefined && usageLimitReply(turn?.assistantText ?? text, { thirdParty: true }) !== undefined;
  }

  private owesEndTurn(turn: Turn, stop: string | undefined): boolean {
    if (turn.interrupted || turn.endTurnTaken || turn.unreadYield || turn.backgroundWork || this.grokTask) return false;
    if (turn.failure || turn.quota || this.mode === 'plan') return false;
    // Out of usage: asking again only gets the same refusal, and its words
    // could hide the first.
    if (this.limitReply(turn)) return false;
    if (stop !== undefined && stop !== 'end_turn') return false;
    if (this.held.length > 0 || this.backgroundShells.size > 0 || this.backgroundSubagents.size > 0) return false;
    return this.ownTools.has('threadbear__end_turn');
  }

  // Whether a prompt that answered with an error had finished first: its
  // end_turn accepted, the answer that asks for begun, and nothing since (no
  // other tool call, none running, no approval or end_turn call open). Only
  // for a bare internal error, with nothing in its data: Cursor sends -32603
  // "Internal error" as it tears a finished turn down, and failing the turn
  // for it threw away the card. An error with any detail (a usage limit, a
  // sign-in, an HTTP status), or one before the turn was over, still fails
  // it. What it can't tell is whether the answer was cut short, as ACP
  // marks no end to it but the prompt's own reply: the card is kept anyway.
  private finishedBeforeError(turn: Turn, e: unknown): boolean {
    if (!(e instanceof AcpRpcError) || e.code !== INTERNAL_ERROR || e.httpStatus !== undefined) return false;
    if (!genericRpcMessage(e.message) || !emptyData(e.data)) return false;
    if (turn.interrupted || !turn.dispatched || !turn.endTurnTaken || turn.afterEndTurn !== 'done') return false;
    if (turn.failure || turn.quota) return false;
    return this.openMcpCalls.size === 0 && !this.hasMainPending() && !this.normalizer.hasRunningTools();
  }

  private sendResult(turn: Turn, result: TurnResult): void {
    const answered = [...(turn.id ? [turn.id] : []), ...turn.dropped];
    this.sink.output({ kind: 'result', result: { ...result, ...(turn.id ? { answers: turn.id } : {}), answered, unreceived: [...(!turn.dispatched && turn.id ? [turn.id] : []), ...turn.dropped], queuedTurns: this.held.length, ...(this.normalizer.costUsd !== undefined ? { totalCostUsd: this.normalizer.costUsd } : {}) } });
  }

  // ---- Background shells, sub-agents & agent-initiated background turns (OpenCode 2)

  // Seeds knownSubagents during session/load replay without emitting events or
  // starting polls, so prefix-only updates after resume are still recognized.
  private noteReplayedSubagentId(u: unknown): void {
    const meta = childSessionOf(u);
    if (meta && meta.id !== this.sessionId) this.knownSubagents.add(meta.id);
    if (!isPlainObject(u)) return;
    const raw = isPlainObject(u.rawOutput) ? u.rawOutput : undefined;
    const m = raw && isPlainObject(raw.metadata) ? raw.metadata : raw;
    if (m && typeof m.shellID !== 'string' && typeof m.sessionID === 'string' && m.sessionID.trim() && m.sessionID.trim() !== this.sessionId) {
      this.knownSubagents.add(m.sessionID.trim());
    }
  }

  // Records the idle timestamp of already-finished replayed sub-agents once
  // session/load completes, so stale frames aren't resurrected and resumed
  // nested sub-agents inherit the exact prior idle gate.
  private seedReplayedSubagentIdles(): void {
    const ids = [...this.knownSubagents];
    if (!ids.length) return;
    const probe = this.probeSubagentsFn(ids);
    if (!probe.available) return;
    for (const id of ids) {
      const snap = probe.sessions.get(id);
      if (snap && isOpencodeSubagentIdle(snap) && snap.timeIdle !== undefined) {
        this.lastIdleBySubagent.set(id, snap.timeIdle);
      }
    }
  }

  private childSession(u: unknown): OpencodeChildSession | undefined {
    const meta = childSessionOf(u);
    if (meta) return meta.id === this.sessionId ? undefined : meta;
    if (!isPlainObject(u) || typeof u.toolCallId !== 'string') return undefined;
    const sep = u.toolCallId.indexOf(':');
    if (sep <= 0) return undefined;
    const prefix = u.toolCallId.slice(0, sep);
    if (prefix === this.sessionId) return undefined;
    if (!this.knownSubagents.has(prefix) && !this.backgroundSubagents.has(prefix)) return undefined;
    const tracked = this.backgroundSubagents.get(prefix);
    return { id: prefix, ...(tracked?.description ? { title: tracked.description } : {}) };
  }

  private childToolActivity(child: OpencodeChildSession, update: unknown): { toolCallId?: string; activity?: string } {
    if (!isPlainObject(update)) return {};
    const toolCallId = typeof update.toolCallId === 'string' && update.toolCallId ? update.toolCallId : undefined;
    const raw = isPlainObject(update.rawInput) ? update.rawInput : undefined;
    let activity: string | undefined;
    if (raw && typeof raw.command === 'string' && raw.command.trim()) {
      activity = firstLineSafely(raw.command.trim(), 200, '…');
    } else if (typeof update.title === 'string' && update.title.trim()) {
      let t = update.title.trim();
      if (child.title && t.startsWith(`${child.title}: `)) t = t.slice(child.title.length + 2).trim();
      if (t) activity = firstLineSafely(t, 200, '…');
    } else if (typeof update.name === 'string' && update.name.trim()) {
      activity = firstLineSafely(update.name.trim(), 200, '…');
    }
    return { toolCallId, activity };
  }

  private noteChildUpdate(child: OpencodeChildSession, update: unknown, opts: { active?: boolean } = {}): void {
    if (!this.deps.agent.wakesAfterTasks || this.state === 'closing' || this.state === 'closed') return;
    let entry = this.backgroundSubagents.get(child.id);
    const activeFrame =
      opts.active === true ||
      (isPlainObject(update) && (update.status === 'pending' || update.status === 'in_progress' || update.sessionUpdate === 'tool_call'));
    if (!entry && (!this.knownSubagents.has(child.id) || activeFrame)) {
      const wasKnown = this.knownSubagents.has(child.id);
      this.knownSubagents.add(child.id);
      const prevIdle = this.lastIdleBySubagent.get(child.id);
      const idleGate: IdleGate | undefined = prevIdle !== undefined ? { afterIdle: prevIdle } : undefined;
      // Avoid resurrecting a previously finished child from a late/stale frame
      // if the DB still shows it idle at the same previous timestamp.
      if (wasKnown && prevIdle !== undefined) {
        const probe = this.probeSubagentsFn([child.id]);
        if (probe.available) {
          const snap = probe.sessions.get(child.id);
          if (snap && snap.timeIdle === prevIdle && (snap.timeBusy === undefined || snap.timeBusy <= prevIdle)) return;
        }
      }
      // Nested sub-agent (depth > 1), resumed nested sub-agent, or one already
      // running before this session attached: always register it (even if
      // opencode.db is temporarily unavailable) so Running, Highlights, CLI
      // retention, and DB recovery all work (Codex Finding #7).
      const parentId = child.parentId && child.parentId !== this.sessionId ? child.parentId : undefined;
      const description = child.title || 'sub-agent';
      entry = {
        id: child.id,
        ...(parentId ? { parentId } : {}),
        description,
        toolUses: 0,
        seenTools: new Set(),
        startedAt: this.now(),
        firstSeenAt: this.now(),
        ...(idleGate ? { idleGate } : {}),
      };
      this.backgroundSubagents.set(child.id, entry);
      if (this.turn) this.turn.backgroundWork = true;
      this.sink.output({
        kind: 'subagent',
        update: {
          id: entry.id,
          ...(!wasKnown ? { started: true } : {}),
          ...(parentId ? { parentId } : {}),
          description,
          status: 'running',
          background: true,
        },
      });
      this.emitBackgroundTasks();
      this.ensureBackgroundPoll();
    }
    if (!entry) return;
    const { toolCallId, activity } = this.childToolActivity(child, update);
    const patch: SubagentUpdate = { id: entry.id };
    let changed = false;
    if (toolCallId && !entry.seenTools.has(toolCallId)) {
      entry.seenTools.add(toolCallId);
      if (entry.seenTools.size > entry.toolUses) {
        entry.toolUses = entry.seenTools.size;
        patch.toolUses = entry.toolUses;
        changed = true;
      }
    }
    if (activity && activity !== entry.activity) {
      entry.activity = activity;
      patch.activity = activity;
      changed = true;
    }
    if (changed) this.sink.output({ kind: 'subagent', update: patch });
  }

  private noteBackgroundShell(shell: AcpBackgroundShell): void {
    if (!this.deps.agent.wakesAfterTasks || this.state === 'closing' || this.state === 'closed') return;
    if (shell.status === 'ended') {
      if (this.backgroundShells.delete(shell.id)) {
        this.stopPollIfIdle();
        this.endIdleWindow();
        this.emitBackgroundTasks();
      }
      return;
    }
    // Require a verifiable PID so a tracked shell can always be cleared when
    // its process exits and never leaves a thread stuck in Running.
    const pid = shell.pid;
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return;
    if (this.turn) this.turn.backgroundWork = true;
    if (!this.isShellPidAlive(pid)) {
      if (this.backgroundShells.delete(shell.id)) {
        this.stopPollIfIdle();
        this.emitBackgroundTasks();
        return;
      }
      // The shell exited before its tool_call_update reached Threadbear.
      // OpenCode still wakes to deliver <background-result>, so report the
      // finished task transition once so the runner arms wake grace and wokeBy.
      const deadKey = `shell:${shell.id}`;
      if (!this.announcedDeadTasks.has(deadKey)) {
        this.announcedDeadTasks.add(deadKey);
        const task: BackgroundTask = { id: shell.id, type: 'opencode_shell', kind: 'shell', description: shell.description || 'shell' };
        this.sink.output({ kind: 'tasks', tasks: [...this.currentBackgroundTasks(), task] });
        this.emitBackgroundTasks();
      }
      return;
    }
    const prev = this.backgroundShells.get(shell.id);
    const next = { id: shell.id, pid, description: shell.description || 'shell' };
    this.backgroundShells.set(shell.id, next);
    if (!prev || prev.pid !== next.pid || prev.description !== next.description) this.emitBackgroundTasks();
    this.ensureBackgroundPoll();
  }

  private noteSubagent(sub: AcpSubagent): void {
    if (!this.deps.agent.wakesAfterTasks || this.state === 'closing' || this.state === 'closed') return;
    const wasKnown = this.knownSubagents.has(sub.id);
    this.knownSubagents.add(sub.id);
    const prev = this.backgroundSubagents.get(sub.id);
    const description = sub.description || prev?.description || 'sub-agent';
    const agentType = sub.agentType ?? prev?.agentType;
    const model = sub.model ?? prev?.model;
    const parentId = sub.parentId && sub.parentId !== this.sessionId && sub.parentId !== sub.id ? sub.parentId : prev?.parentId;
    const itemId = parentId ? prev?.itemId : sub.itemId;

    if (sub.status !== 'running') {
      const removed = this.backgroundSubagents.delete(sub.id);
      this.normalizer.closeChildTools(sub.id);
      this.endIdleWindow();
      this.cancelChildPending(sub.id, true);
      const probe = this.probeSubagentsFn([sub.id]);
      if (probe.available) {
        const snap = probe.sessions.get(sub.id);
        if (snap?.timeIdle !== undefined) this.lastIdleBySubagent.set(sub.id, snap.timeIdle);
      }
      this.sink.output({
        kind: 'subagent',
        update: {
          id: sub.id,
          ...(!wasKnown ? { started: true } : {}),
          ...(itemId ? { itemId } : {}),
          ...(parentId ? { parentId } : {}),
          description,
          ...(agentType ? { agentType } : {}),
          ...(model ? { model } : {}),
          status: sub.status,
          background: true,
        },
      });
      if (removed) {
        if (!this.backgroundSubagents.size) this.unattributedWakes = 0;
        this.stopPollIfIdle();
        this.emitBackgroundTasks();
      }
      return;
    }

    if (this.turn) this.turn.backgroundWork = true;
    const prevIdle = this.lastIdleBySubagent.get(sub.id);
    // If a resumed round already finished via an early child update + poll
    // before the parent's subagent tool result arrived, prevIdle is already
    // >= sub.startedAt (this round's own completion), so do not gate on it or
    // re-open the sub-agent as running (Round-2 Finding 1).
    const resumedAlreadyDone = Boolean(sub.resumed && prevIdle !== undefined && sub.startedAt !== undefined && prevIdle >= sub.startedAt);
    // Only follow-ups (sub.resumed) gate on an earlier round's time_idle; fresh
    // spawns must never inherit a time_idle observed if an early child update +
    // poll finished before the parent's subagent tool result arrived.
    const idleGate: IdleGate | undefined =
      sub.resumed && !resumedAlreadyDone
        ? (prevIdle !== undefined ? { afterIdle: prevIdle } : sub.startedAt !== undefined ? { atOrAfterIdle: sub.startedAt } : undefined)
        : undefined;
    const probe = this.probeSubagentsFn([sub.id]);
    const snap = probe.available ? probe.sessions.get(sub.id) : undefined;
    const snapModel = snap?.model ?? model;
    const snapAgentType = snap?.agentType ?? agentType;
    const snapToolUses = Math.max(prev?.toolUses ?? 0, snap?.toolUses ?? 0);

    if (snap && isOpencodeSubagentIdle(snap, idleGate)) {
      if (snap.timeIdle !== undefined) this.lastIdleBySubagent.set(sub.id, snap.timeIdle);
      const finalStatus = subagentStatusFromOutcome(snap.idleOutcome);
      const removed = this.backgroundSubagents.delete(sub.id);
      this.normalizer.closeChildTools(sub.id);
      if (!this.backgroundSubagents.size) this.unattributedWakes = 0;
      this.endIdleWindow();
      this.cancelChildPending(sub.id, true);
      // If this round already finished via an early child update + poll, enrich
      // its metadata without resetting status back to running.
      if (wasKnown && !removed && (!sub.resumed || resumedAlreadyDone)) {
        this.sink.output({
          kind: 'subagent',
          update: {
            id: sub.id,
            ...(itemId ? { itemId } : {}),
            ...(parentId ? { parentId } : {}),
            description,
            ...(snapAgentType ? { agentType: snapAgentType } : {}),
            ...(snapModel ? { model: snapModel } : {}),
            ...(snap.summary ? { summary: snap.summary } : {}),
            ...(snapToolUses > 0 ? { toolUses: snapToolUses } : {}),
          },
        });
        return;
      }
      this.sink.output({
        kind: 'subagent',
        update: {
          id: sub.id,
          ...(!wasKnown ? { started: true } : {}),
          ...(itemId ? { itemId } : {}),
          ...(parentId ? { parentId } : {}),
          description,
          ...(snapAgentType ? { agentType: snapAgentType } : {}),
          ...(snapModel ? { model: snapModel } : {}),
          status: 'running',
          background: true,
        },
      });
      this.sink.output({
        kind: 'subagent',
        update: {
          id: sub.id,
          status: finalStatus,
          ...(snap.summary ? { summary: snap.summary } : {}),
          ...(snapToolUses > 0 ? { toolUses: snapToolUses } : {}),
        },
      });
      if (removed) {
        this.stopPollIfIdle();
        this.emitBackgroundTasks();
        return;
      }
      // Sub-agent finished before its tool_call_update reached Threadbear.
      // OpenCode still wakes with <background-result>, so report the finished
      // task transition once so the runner arms wake grace and wokeBy.
      const deadKey = `subagent:${sub.id}:${snap.timeIdle ?? 0}`;
      if (!parentId && !this.announcedDeadTasks.has(deadKey)) {
        this.announcedDeadTasks.add(deadKey);
        const task: BackgroundTask = { id: sub.id, type: 'opencode_subagent', kind: 'agent', description };
        this.sink.output({ kind: 'tasks', tasks: [...this.currentBackgroundTasks(), task] });
        this.emitBackgroundTasks();
      }
      return;
    }

    const entry: TrackedSubagent = {
      id: sub.id,
      ...(itemId ? { itemId } : {}),
      ...(parentId ? { parentId } : {}),
      description,
      ...(snapAgentType ? { agentType: snapAgentType } : {}),
      ...(snapModel ? { model: snapModel } : {}),
      ...(snap?.activity ?? prev?.activity ? { activity: snap?.activity ?? prev?.activity } : {}),
      ...(snap?.activeTools?.length ? { activeTools: snap.activeTools } : !probe.available && prev?.activeTools?.length ? { activeTools: prev.activeTools } : {}),
      toolUses: snapToolUses,
      seenTools: prev?.seenTools ?? new Set(),
      startedAt: this.now(),
      firstSeenAt: prev?.firstSeenAt ?? this.now(),
      ...(idleGate ? { idleGate } : {}),
    };
    // Resuming an already-tracked sub-agent while DB is unavailable means one
    // prior unattributed completion has now been superseded by new work.
    if (sub.resumed && prev && !probe.available && this.unattributedWakes > 0) this.unattributedWakes--;
    this.backgroundSubagents.set(sub.id, entry);
    this.sink.output({
      kind: 'subagent',
      update: {
        id: entry.id,
        ...(!wasKnown ? { started: true } : {}),
        ...(entry.itemId ? { itemId: entry.itemId } : {}),
        ...(entry.parentId ? { parentId: entry.parentId } : {}),
        description: entry.description,
        ...(entry.agentType ? { agentType: entry.agentType } : {}),
        ...(entry.model ? { model: entry.model } : {}),
        status: 'running',
        background: true,
        ...(entry.activity ? { activity: entry.activity } : {}),
        ...(entry.toolUses > 0 ? { toolUses: entry.toolUses } : {}),
      },
    });
    if (!prev || prev.description !== entry.description) this.emitBackgroundTasks({ resetStall: true });
    else this.watch.send({ kind: 'progress', aside: true });
    this.ensureBackgroundPoll();
  }

  private ensureBackgroundPoll(): void {
    if (this.shellPollTimer || (!this.backgroundShells.size && !this.backgroundSubagents.size) || this.state === 'closing' || this.state === 'closed') return;
    const ms = Math.max(10, this.deps.backgroundShellPollMs ?? BACKGROUND_SHELL_POLL_MS);
    this.shellPollTimer = setInterval(() => this.reconcileBackgroundWork(), ms);
    this.shellPollTimer.unref();
  }

  private stopPollIfIdle(): void {
    if (!this.backgroundShells.size && !this.backgroundSubagents.size) this.stopShellPoll();
  }

  private stopShellPoll(): void {
    if (!this.shellPollTimer) return;
    clearInterval(this.shellPollTimer);
    this.shellPollTimer = undefined;
  }

  private reconcileBackgroundWork(opts: { waking?: boolean } = {}): void {
    if (this.state === 'closing' || this.state === 'closed') return;
    let tasksChanged = false;
    let shellsEnded = false;
    let childProgressed = false;
    for (const [id, entry] of [...this.backgroundShells]) {
      if (!this.isShellPidAlive(entry.pid)) {
        this.backgroundShells.delete(id);
        tasksChanged = true;
        shellsEnded = true;
      }
    }
    if (this.backgroundSubagents.size) {
      const ids = [...this.backgroundSubagents.keys()];
      const probe = this.probeSubagentsFn(ids);
      if (probe.available) {
        this.unattributedWakes = 0;
        const now = this.now();
        for (const id of ids) {
          const entry = this.backgroundSubagents.get(id);
          if (!entry) continue;
          const snap = probe.sessions.get(id);
          if (!snap) {
            if (now - entry.startedAt >= SUBAGENT_MISSING_GRACE_MS) {
              this.backgroundSubagents.delete(id);
              this.normalizer.closeChildTools(id);
              this.cancelChildPending(id, true);
              this.sink.output({ kind: 'subagent', update: { id, status: 'stopped' } });
              tasksChanged = true;
            }
            continue;
          }
          // Once a resumed sub-agent starts round 2 (time_busy > time_idle),
          // upgrade a wall-clock floor to the exact prior time_idle.
          if (entry.idleGate?.atOrAfterIdle !== undefined && snap.timeIdle !== undefined && snap.timeBusy !== undefined && snap.timeBusy > snap.timeIdle) {
            entry.idleGate = { afterIdle: snap.timeIdle };
          }
          const nextModel = snap.model ?? entry.model;
          const nextToolUses = Math.max(entry.toolUses, snap.toolUses);
          if (isOpencodeSubagentIdle(snap, entry.idleGate)) {
            if (snap.timeIdle !== undefined) this.lastIdleBySubagent.set(id, snap.timeIdle);
            this.backgroundSubagents.delete(id);
            this.normalizer.closeChildTools(id);
            this.cancelChildPending(id, true);
            this.sink.output({
              kind: 'subagent',
              update: {
                id,
                status: subagentStatusFromOutcome(snap.idleOutcome),
                ...(nextModel && nextModel !== entry.model ? { model: nextModel } : {}),
                ...(nextToolUses !== entry.toolUses ? { toolUses: nextToolUses } : {}),
                ...(snap.summary ? { summary: snap.summary } : {}),
              },
            });
            tasksChanged = true;
            continue;
          }
          const patch: SubagentUpdate = { id };
          let changed = false;
          if (nextModel && nextModel !== entry.model) {
            entry.model = nextModel;
            patch.model = nextModel;
            changed = true;
          }
          if (nextToolUses > entry.toolUses) {
            entry.toolUses = nextToolUses;
            patch.toolUses = nextToolUses;
            changed = true;
            childProgressed = true;
          }
          if (snap.activity && snap.activity !== entry.activity) {
            entry.activity = snap.activity;
            patch.activity = snap.activity;
            changed = true;
            childProgressed = true;
          }
          if (snap.timeBusy !== undefined && snap.timeBusy > 1e12) entry.busySince = snap.timeBusy;
          const nextActiveKey = (snap.activeTools ?? []).join('\0');
          const prevActiveKey = (entry.activeTools ?? []).join('\0');
          if (nextActiveKey !== prevActiveKey) {
            entry.activeTools = snap.activeTools;
            childProgressed = true;
          }
          if (changed) this.sink.output({ kind: 'subagent', update: patch });
        }
      } else if (opts.waking && !probe.transient && !shellsEnded && !this.backgroundShells.size) {
        // Without opencode.db, an unsolicited parent wake does not name which
        // top-level sub-agent finished. Count wakes against eligible (non-blocked)
        // top-level sub-agents: keep running work tracked on non-wake polls
        // (#6), never guess a sibling on early wakes (#4/#8), and once every
        // eligible top-level sub-agent has woken the parent, clear them along
        // with their unblocked nested descendants (#5) without cancelling open
        // child cards (#2).
        const eligibleTop = ids.filter((id) => !this.hasChildPending(id) && !this.backgroundSubagents.get(id)?.parentId);
        if (eligibleTop.length > 0) {
          this.unattributedWakes++;
          if (this.unattributedWakes >= eligibleTop.length) {
            const toClear = new Set<string>(eligibleTop);
            let added = true;
            while (added) {
              added = false;
              for (const id of ids) {
                if (toClear.has(id) || this.hasChildPending(id)) continue;
                const parent = this.backgroundSubagents.get(id)?.parentId;
                if (parent && toClear.has(parent)) {
                  toClear.add(id);
                  added = true;
                }
              }
            }
            for (const id of toClear) {
              this.backgroundSubagents.delete(id);
              this.normalizer.closeChildTools(id);
              this.sink.output({ kind: 'subagent', update: { id, status: 'completed' } });
              tasksChanged = true;
            }
            this.unattributedWakes = 0;
          }
        }
      }
    }
    if (!tasksChanged) {
      if (childProgressed) this.watch.send({ kind: 'progress', aside: true });
      return;
    }
    this.stopPollIfIdle();
    this.emitBackgroundTasks({ resetStall: true });
  }

  private currentBackgroundTasks(): BackgroundTask[] {
    const out: BackgroundTask[] = [];
    for (const s of this.backgroundShells.values()) {
      out.push({ id: s.id, type: 'opencode_shell', kind: 'shell', description: s.description });
    }
    for (const a of this.backgroundSubagents.values()) {
      out.push({ id: a.id, type: 'opencode_subagent', kind: 'agent', description: a.description });
    }
    return out;
  }

  private emitBackgroundTasks(opts: { resetStall?: boolean } = {}): void {
    this.sink.output({ kind: 'tasks', tasks: this.currentBackgroundTasks() });
    this.watch.send({ kind: opts.resetStall ? 'progress' : 'changed', aside: true });
  }

  private openUnsolicitedTurn(): void {
    if (this.state !== 'ready' || this.turn || !this.deps.agent.wakesAfterTasks) return;
    // Prune any shell or sub-agent whose exit triggered this wake before cliTurn
    // so the runner attaches wokeBy and does not carry finished work as live.
    this.reconcileBackgroundWork({ waking: true });
    const turn: Turn = { startedAt: this.now(), interrupted: false, dropped: [], unsolicited: true, lastActivity: 'other' };
    this.turn = turn;
    this.chunkBuffer = '';
    this.state = 'turn';
    this.sink.output({ kind: 'cliTurn' });
    this.watch.send({ kind: 'wake' });
  }

  private finishUnsolicitedTurn(turn: Turn, outcome: 'completed' | 'interrupted'): void {
    if (this.turn !== turn) return;
    this.watch.send({ kind: 'end' });
    this.closeOpenMcpCalls('Stopped');
    this.emit(this.normalizer.closeOpen('Stopped'));
    this.suppressedToolIds.clear();
    this.reconcileBackgroundWork();
    this.turn = undefined;
    if (this.state === 'turn') this.state = 'ready';
    const result: TurnResult = { outcome, own: true, durationMs: Math.max(0, this.now() - turn.startedAt) };
    if (this.mode === 'plan' && result.outcome === 'completed') {
      const text = this.normalizer.takeLastAssistantText();
      if (text) this.sink.output({ kind: 'planProposed', itemId: 'plan', text });
    }
    this.sendResult(turn, result);
    void this.limitsAfter(result);
    this.next();
  }

  // What a failed turn says, and whether it failed because the login is out
  // of usage (errorKind usageLimit: the runner marks it out and a pool
  // thread moves on, as for Claude and Codex). The agent's own words first:
  // an error's data (AcpRpcError prefers it to JSON-RPC's "Internal
  // error"), then what it said in the turn's notes.
  private failureFor(turn: Turn, e?: unknown): Pick<TurnResult, 'error' | 'errorKind'> {
    const rpc = e instanceof AcpRpcError ? e : undefined;
    const thrown = e instanceof Error ? e.message : e === undefined ? undefined : String(e);
    const fromRpc = rpc && rpc.message !== rpc.rpcMessage ? rpc.message : undefined;
    const noted = turn.failure && !genericRpcMessage(turn.failure.message) ? turn.failure.message : undefined;
    const quotaNote = (!e || (rpc && rpc.httpStatus === undefined && genericRpcMessage(rpc.message))) ? turn.quota?.message : undefined;
    const detail = fromRpc ?? noted ?? quotaNote ?? thrown ?? turn.failure?.message ?? 'The agent stopped with an error.';
    const httpStatus = rpc?.httpStatus ?? turn.failure?.httpStatus;
    // The agent couldn't reach its API at all, after its own retries (Cursor's
    // "RetriableError: [unavailable] getaddrinfo ENOTFOUND ...", 3 Dec): the
    // runner waits and carries on, as for Claude and Codex (onNetworkLost).
    if (httpStatus === undefined && ACP_NETWORK_TEXT.test(detail)) return { error: detail, errorKind: 'network' };
    if (!outOfUsage({ message: detail, httpStatus })) return { error: detail };
    return { error: this.limitError(detail, true), errorKind: 'usageLimit' };
  }

  // The error for a turn its login's limit stopped. Antigravity's Claude
  // and GPT models have a quota of their own, and for that it's in our
  // words, never Google's banner ("Third-party quota reached..."), which
  // Mike never sees: the window it names ("5-hour", "weekly") and the
  // reset, which the pool reads (runner/pools.ts antigravityGroupLimit,
  // parseResetIn). Any other limit quotes what the agent said.
  private limitError(said: string, before: boolean): string {
    const thirdParty = this.deps.agent.provider === 'antigravity' && /third-party/i.test(said);
    const name = thirdParty ? cliName(this.deps.agent.provider) : providerName(this.deps.agent.provider);
    const stopped = `so ${name} stopped ${before ? 'before doing anything' : 'partway through'}`;
    if (!thirdParty) return `${this.opts.account.id} is out of ${name} usage, ${stopped} (${said.replace(/[.\s]+$/, '')}).`;
    const span = /\b(5-hour|weekly)\s+third-party\b/i.exec(said)?.[1]?.toLowerCase();
    // Only the duration ("77h19m34s", "2 days, 17 hours"), not what follows it.
    const resets = /\bresets? in ((?:\d+\s*(?:weeks?|days?|hours?|hrs?|minutes?|mins?|seconds?|secs?|[wdhms](?![a-z]))[\s,]*(?:and\s+)?)+)/i.exec(said)?.[1]?.replace(/[\s,]*(?:and\s*)?$/i, '');
    return `${this.opts.account.id} is out of its ${span ? `${span} ` : ''}Claude and GPT quota on ${name}, ${stopped}${resets ? ` (it resets in ${resets})` : ''}.`;
  }

  // A reading of the login's limits on this thread's own process, for an
  // agent that can say with a request (AcpAgent.limits' method, Grok; a
  // usage command would be a prompt in the thread's own session, so Gemini's
  // is read after turns by limit-recheck.ts instead): after a turn that ran out of
  // usage, and at most every LIMITS_EVERY_MS after others. It gives up
  // after TURN_LIMITS_MS, and a failure (the process gone) is only logged.
  private async limitsAfter(result: TurnResult): Promise<void> {
    const limits = this.deps.agent.limits;
    if (!limits || !('method' in limits) || !this.proc.alive || result.outcome === 'interrupted') return;
    const ran = result.errorKind === 'usageLimit';
    if (!ran && (result.outcome !== 'completed' || (this.limitsReadAt !== undefined && this.now() - this.limitsReadAt < LIMITS_EVERY_MS))) return;
    this.limitsReadAt = this.now();
    try {
      const reading = limits.read(await this.proc.request(limits.method, {}, TURN_LIMITS_MS));
      if (reading) this.sink.output(reading);
    } catch (e) {
      this.deps.log.info('could not read the login\'s limits', { threadId: this.opts.threadId, error: String(e) });
    }
  }

  private resultFor(turn: Turn, stop: string | undefined): TurnResult {
    const durationMs = Math.max(0, this.now() - turn.startedAt);
    if (turn.failure && !turn.interrupted) {
      return { outcome: 'failed', durationMs, ...this.failureFor(turn) };
    }
    switch (stop) {
      case 'cancelled':
        if (turn.quota && !turn.interrupted) return { outcome: 'failed', durationMs, ...this.failureFor(turn) };
        return { outcome: 'interrupted', durationMs };
      case 'refusal':
        return { outcome: 'failed', durationMs, error: 'The model refused to continue.' };
      case 'max_tokens':
        return { outcome: 'failed', durationMs, error: 'The reply reached the model\'s length limit.' };
      case 'max_turn_requests':
        return { outcome: 'failed', durationMs, error: 'The turn reached the agent\'s limit on steps.' };
      // Not one of ACP's, but an agent that says so means it.
      case 'error':
        return { outcome: 'failed', durationMs, ...this.failureFor(turn) };
      default: {
        if (turn.quota && !turn.interrupted) return { outcome: 'failed', durationMs, ...this.failureFor(turn) };
        if (!turn.interrupted) {
          const { text: limitText, before } = this.limitReply(turn) ?? {};
          if (limitText) {
            return { outcome: 'failed', durationMs, error: this.limitError(limitText, Boolean(before)), errorKind: 'usageLimit' };
          }
        }
        return { outcome: turn.interrupted ? 'interrupted' : 'completed', durationMs };
      }
    }
  }

  async interrupt(): Promise<void> {
    if (this.state === 'closed' || this.state === 'closing') {
      if (!this.proc.alive) throw new Error('The agent has already exited.');
      return;
    }
    // Stop means stop: what's waiting for a later turn goes too.
    const dropped = this.held.map((m) => m.id).filter((x): x is string => Boolean(x));
    this.held = [];
    this.unreadRefusals.clear();
    const turn = this.turn;
    if (!turn) {
      if (this.pending.size) this.cancelPending(true);
      if (dropped.length) this.sink.output({ kind: 'result', result: { outcome: 'interrupted', durationMs: 0, answers: dropped[0], answered: dropped, unreceived: dropped, queuedTurns: 0 } });
      return;
    }
    // They end with this turn, so the runner sees one result, when it's over.
    turn.dropped.push(...dropped);
    turn.interrupted = true;
    this.cancelPending(true);
    if (turn.unsolicited) {
      // OpenCode's session/cancel only stops an active session/prompt, not its
      // background turn fiber. End the turn cleanly and stop the process so
      // background execution halts immediately; the next message resumes it.
      this.finishUnsolicitedTurn(turn, 'interrupted');
      this.kill();
      return;
    }
    this.proc.notify('session/cancel', { sessionId: this.sessionId });
    this.watch.send({ kind: 'stop' });
  }

  onClockJump(gapMs: number): void {
    if (this.state !== 'turn' || !this.turn || this.turn.interrupted) return;
    this.watch.send({ kind: 'clockJump', gapMs });
  }

  // ---- Settings: from the next turn (settingsApplyNextTurn), except the
  // permission mode, which every request reads as it's asked.

  async setModel(model: string | undefined): Promise<void> {
    if (model !== this.model) this.modelChanged = true;
    this.model = model;
  }

  // Only an agent with a thought_level option takes one (applyEffort).
  async setEffort(effort: EffortLevel | undefined): Promise<void> {
    if (effort !== this.effort) this.effortChanged = true;
    this.effort = effort;
  }

  // Asked for at once, as a running turn in Cursor's writable mode wouldn't
  // send a request to stop at. One that can't be made safe doesn't go on.
  async setPermissionMode(mode: PermissionMode): Promise<void> {
    this.mode = mode;
    // A mode this folder can't run in (Grok's trusted folders): the process
    // goes, and the next message starts one, which says why it can't.
    const refused = this.deps.agent.refuses?.({ cwd: this.opts.cwd, mode, trusted: this.trusted, binary: this.binary, env: this.runnerEnv }) ?? (mode !== 'full' ? this.startRefusal : undefined);
    if (refused && this.state !== 'closed' && this.state !== 'closing') {
      this.sink.output({ kind: 'event', event: { type: 'system.note', text: refused } });
      this.kill();
      return;
    }
    if (!this.sessionId || (this.state !== 'ready' && this.state !== 'turn')) return;
    try {
      await this.applyMode();
    } catch (e) {
      this.deps.log.warn('could not change the agent mode', { threadId: this.opts.threadId, error: String(e) });
      if (this.turn) {
        this.sink.output({ kind: 'event', event: { type: 'system.note', text: `Stopped this turn, as ${providerName(this.deps.agent.provider)} couldn't be switched to the mode you picked.` } });
        await this.interrupt();
      }
    }
  }

  async commands(): Promise<SlashCommand[]> {
    return this.cliCommands;
  }

  // ---- Ending

  async end(opts: { hard?: boolean } = {}): Promise<void> {
    if (this.state === 'closed') return this.exitPromise;
    this.state = 'closing';
    this.stopShellPoll();
    if (opts.hard) this.proc.kill();
    await this.finish();
  }

  kill(): void {
    if (this.state === 'closed') return;
    this.state = 'closing';
    this.stopShellPoll();
    this.proc.kill();
    this.exited();
  }

  private async finish(error?: Error): Promise<void> {
    if (this.state !== 'closed') this.state = 'closing';
    this.proc.onExit = null;
    await this.proc.close().catch(() => undefined);
    this.exited(error);
  }

  private exited(error?: Error, closeReason = 'Interrupted'): void {
    this.endTurnWindow();
    if (this.exitedCalled) return;
    this.exitedCalled = true;
    this.grokTask?.finish();
    this.grokTask = undefined;
    // Never sent on, or stopped with the turn and not yet reported: saved
    // for the next message (SessionSink.exited).
    const unreceived = [...new Set([...this.unstarted(), ...(this.turn?.dropped ?? [])])];
    this.state = 'closed';
    this.stopShellPoll();
    this.backgroundShells.clear();
    this.backgroundSubagents.clear();
    this.knownSubagents.clear();
    this.lastIdleBySubagent.clear();
    this.announcedDeadTasks.clear();
    this.unattributedWakes = 0;
    this.held = [];
    this.unreadRefusals.clear();
    this.cancelPending(false);
    this.proc.onRequest = null;
    this.mcp?.close();
    this.closeOpenMcpCalls(closeReason);
    this.emit(this.normalizer.closeOpen(closeReason));
    this.suppressedToolIds.clear();
    this.watch.send({ kind: 'end' });
    this.turn = undefined;
    if (this.ownFolder) removeQuietly(this.ownFolder);
    this.resolveExit();
    this.sink.exited(error, unreceived.length ? unreceived : undefined);
  }
}

type FileId = {
  dev: number;
  ino: number;
  nlink: number;
  kind: 'dir' | 'link' | 'other';
  target?: { dev: number; ino: number; nlink: number; kind: 'dir' | 'other' };
};

// A file's device, inode, type and hard link count, or undefined if it isn't
// there. POSIX directories always have nlink >= 2 (`.` and `..`), so their
// link count is normalized to 1 and does not count as a hard link; a symlink
// also records its target so a link to a hard-linked file inside the folder
// still counts.
function fileId(f: string): FileId | undefined {
  try {
    const st = fs.lstatSync(f);
    const kind: FileId['kind'] = st.isDirectory() ? 'dir' : st.isSymbolicLink() ? 'link' : 'other';
    const id: FileId = { dev: st.dev, ino: st.ino, nlink: kind === 'dir' ? 1 : st.nlink, kind };
    if (kind === 'link') {
      try {
        const tst = fs.statSync(f);
        const tkind = tst.isDirectory() ? 'dir' : 'other';
        id.target = { dev: tst.dev, ino: tst.ino, nlink: tkind === 'dir' ? 1 : tst.nlink, kind: tkind };
      } catch {
        // Dangling or looped link: diskPlace / inFolder already rejects it.
      }
    }
    return id;
  } catch {
    return undefined;
  }
}

function hasExtraLinks(id: FileId | undefined): boolean {
  if (!id) return false;
  return (id.kind !== 'dir' && id.nlink > 1) || Boolean(id.target && id.target.kind !== 'dir' && id.target.nlink > 1);
}

// Severity rank for CodeWrite verdicts so post-approval re-checks reject
// risk increases (false -> unsure/true, unsure -> true) without falsely
// rejecting risk decreases while a card waited.
function codeRank(c: CodeWrite): number {
  return c === true ? 2 : c === 'unsure' ? 1 : 0;
}

// What a call's frames have said, to tell whether it changed while its card
// waited: arguments, content, kinds, names, tools, files, and its latest frame.
function frameState(f: { inputs: Record<string, unknown>[]; diffs: Record<string, unknown>[]; otherContent: unknown[]; last?: string; kinds: Set<string>; paths: Set<string>; ids: Set<string>; names: Set<string>; mcp: boolean }): string {
  const distinct = (xs: unknown[]) => [...new Set(xs.map((x) => JSON.stringify(x)))];
  return JSON.stringify([distinct(f.inputs), distinct(f.diffs), distinct(f.otherContent), f.last ?? null, [...f.kinds], [...f.paths], [...f.ids], [...f.names], f.mcp]);
}

// The MCP tool a frame says it is, as <server>__<tool>.
function mcpIdOf(u: Record<string, unknown>): string | undefined {
  const m = isPlainObject(u._meta) && isPlainObject(u._meta.mcp) ? u._meta.mcp : undefined;
  return m && typeof m.server === 'string' && typeof m.tool === 'string' && m.server.trim() && m.tool.trim() ? `${m.server}__${m.tool}` : undefined;
}

// Whether a tool call's frame says it's an MCP server's (Antigravity's _meta).
function isMcpFrame(u: unknown): boolean {
  if (!isPlainObject(u) || !isPlainObject(u._meta)) return false;
  return u._meta.is_mcp_tool_call === true || isPlainObject(u._meta.mcp);
}

// A folder a session of an agent with ownSessionFolder opens in, and one a
// small job (a usage read, a model list) runs in, each named for the runner's
// pid. Ones left by a runner that's gone (a crash) are swept first.
const SESSION_PREFIX = 'threadbear-acp-session-';
const JOB_PREFIX = 'threadbear-acp-job-';
function sweepFolders(tmp: string): void {
  try {
    for (const name of fs.readdirSync(tmp)) {
      const prefix = [SESSION_PREFIX, JOB_PREFIX].find((p) => name.startsWith(p));
      if (!prefix) continue;
      const pid = Number(/^(\d+)-/.exec(name.slice(prefix.length))?.[1]);
      if (!pid || pid === process.pid || pidAlive(pid)) continue;
      removeQuietly(path.join(tmp, name));
    }
  } catch {
    // An unreadable temp folder only means nothing is swept.
  }
}
function sessionFolder(): string {
  const tmp = os.tmpdir();
  sweepFolders(tmp);
  return fs.mkdtempSync(path.join(tmp, `${SESSION_PREFIX}${process.pid}-`));
}
function jobFolder(): string {
  const tmp = os.tmpdir();
  sweepFolders(tmp);
  return fs.mkdtempSync(path.join(tmp, `${JOB_PREFIX}${process.pid}-`));
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

// Same-user liveness check for background shells spawned by our own OpenCode
// process: EPERM means another user's process (e.g. a recycled PID), not ours.
function ownPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// Removing a scratch folder never stops a session ending: whatever the agent
// left unremovable stays until the next sweep.
const USAGE_CLI_MAX = 1024 * 1024;
const USAGE_CLI_KILL_GRACE_MS = 3_000;

// Runs a short CLI command detached, as the registry's other children are,
// and gives what it said. Its group is ended at the deadline (SIGTERM, then
// SIGKILL), and the promise settles by then plus two grace periods however
// the process behaves.
export function runUsageCli(
  binary: string,
  args: string[],
  o: { cwd: string; env: NodeJS.ProcessEnv; registry: ProcessRegistry; deadlineMs: number; graceMs?: number },
): Promise<{ stdout: string; stderr: string; err?: Error }> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timers: NodeJS.Timeout[] = [];
    let child: ReturnType<typeof spawn> | undefined;
    let exitedAt: number | undefined;
    const grace = o.graceMs ?? USAGE_CLI_KILL_GRACE_MS;
    // Its group is still its own to signal while it runs, or just after it
    // ended: once it has been gone a while, the group can have emptied and
    // its number gone to another.
    const ours = (pid: number, proc: ReturnType<typeof spawn>) => followUpKillDue(pid, hasExited(proc)) && (exitedAt === undefined || Date.now() - exitedAt <= grace);
    // However it ends, its pipes are let go (a helper outside its group may
    // still hold them) and anything left in its group (a helper that closed
    // its output) is ended too, SIGKILL a little after. Its entry stays
    // while the group is there, so a runner stopping meanwhile ends it.
    // Groups of its own its helpers made (registry.scan) are ended too.
    const release = (pid: number, proc: ReturnType<typeof spawn>, tries: number) => {
      if (followUpKillDue(pid, hasExited(proc)) && tries > 0) {
        setTimeout(() => release(pid, proc, tries - 1), grace).unref();
        return;
      }
      for (const g of o.registry.toolGroups(pid)) killGroup(g, 'SIGKILL');
      o.registry.remove(pid);
    };
    const done = (err?: Error) => {
      if (settled) return;
      settled = true;
      for (const t of timers) clearTimeout(t);
      const pid = child?.pid;
      const proc = child;
      proc?.stdout?.destroy();
      proc?.stderr?.destroy();
      if (pid) for (const g of o.registry.toolGroups(pid)) killGroup(g, 'SIGTERM');
      if (pid && proc && ours(pid, proc)) {
        killGroup(pid, 'SIGTERM');
        setTimeout(() => {
          if (followUpKillDue(pid, hasExited(proc))) killGroup(pid, 'SIGKILL');
          release(pid, proc, 10);
        }, grace).unref();
      } else if (pid) release(pid, proc!, 0);
      resolve({ stdout, stderr, ...(err ? { err } : {}) });
    };
    try {
      child = spawn(binary, args, { cwd: o.cwd, env: o.env, stdio: ['ignore', 'pipe', 'pipe'], detached: !IS_WINDOWS, windowsHide: true });
    } catch (e) {
      done(e instanceof Error ? e : new Error(String(e)));
      return;
    }
    const proc = child;
    const pid = proc.pid;
    if (pid) o.registry.add(pid, binary);
    proc.stdout?.setEncoding('utf8').on('data', (d: string) => {
      if (stdout.length < USAGE_CLI_MAX) stdout += d;
    });
    proc.stderr?.setEncoding('utf8').on('data', (d: string) => {
      if (stderr.length < USAGE_CLI_MAX) stderr += d;
    });
    proc.on('exit', () => {
      exitedAt = Date.now();
    });
    proc.on('error', (e) => done(e));
    proc.on('close', (code, signal) => done(code === 0 ? undefined : new Error(`${path.basename(binary)} ${args.join(' ')} ended with ${signal ?? `code ${code}`}`)));
    const deadline = setTimeout(() => {
      // Not one that has gone: on Windows its pid may be someone else's.
      const signalled = Boolean(pid && ours(pid!, proc));
      if (signalled) killGroup(pid!, 'SIGTERM');
      timers.push(setTimeout(() => {
        if (signalled && pid && followUpKillDue(pid, hasExited(proc))) killGroup(pid, 'SIGKILL');
        timers.push(setTimeout(() => done(new Error(`${path.basename(binary)} ${args.join(' ')} took too long`)), grace));
      }, grace));
    }, o.deadlineMs);
    timers.push(deadline);
  });
}

function removeQuietly(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Left for the next sweep.
  }
}

// A picture for the prompt: the image itself where the agent says it takes
// them, else a link to the saved file, which every ACP agent must accept.
function imageBlock(image: ImageRef, canSee: boolean): unknown {
  if (canSee) {
    try {
      return { type: 'image', data: fs.readFileSync(image.path).toString('base64'), mimeType: image.mediaType };
    } catch {
      // Gone from disk: the link says so when the agent tries it.
    }
  }
  return { type: 'resource_link', uri: `file://${image.path}`, name: path.basename(image.path), mimeType: image.mediaType };
}

function stableJson(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map((item) => (item === undefined ? 'null' : stableJson(item))).join(',')}]`;
  const obj = v as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(obj[k])}`).join(',')}}`;
}

// Strips // and /* */ comments and trailing commas outside string literals so
// JSONC configs parse through JSON.parse; unclosed block comments are left
// intact so JSON.parse fails closed.
function stripJsonc(raw: string): string {
  let out = '';
  let i = 0;
  let inString = false;
  while (i < raw.length) {
    const ch = raw[i];
    if (inString) {
      out += ch;
      if (ch === '\\' && i + 1 < raw.length) {
        out += raw[i + 1];
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i++;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === '/' && raw[i + 1] === '/') {
      i += 2;
      while (i < raw.length && raw[i] !== '\n' && raw[i] !== '\r' && raw[i] !== '\u2028' && raw[i] !== '\u2029') i++;
      continue;
    }
    if (ch === '/' && raw[i + 1] === '*') {
      const end = raw.indexOf('*/', i + 2);
      if (end < 0) return raw;
      i = end + 2;
      continue;
    }
    out += ch;
    i++;
  }
  let clean = '';
  inString = false;
  for (let j = 0; j < out.length; j++) {
    const ch = out[j];
    if (inString) {
      clean += ch;
      if (ch === '\\' && j + 1 < out.length) {
        clean += out[j + 1];
        j++;
        continue;
      }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      clean += ch;
      continue;
    }
    if (ch === ',') {
      let k = j + 1;
      while (k < out.length && /\s/.test(out[k])) k++;
      if (out[k] === '}' || out[k] === ']') continue;
    }
    clean += ch;
  }
  return clean;
}

function hasServerNameInJson(value: unknown, target: string, depth = 0): boolean {
  if (depth > 20 || value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some((item) => hasServerNameInJson(item, target, depth + 1));
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (k.trim().toLowerCase() === target) return true;
    if ((k === 'name' || k === 'id') && typeof v === 'string' && v.trim().toLowerCase() === target) return true;
    if (hasServerNameInJson(v, target, depth + 1)) return true;
  }
  return false;
}

// Recognize the section written by the standalone installer. Check the
// project first, and keep the shared tools on any uncertain match.
export function grokGateway(files: string[], scan: ConfigScan = newConfigScan()): string | undefined {
  for (const file of [...files].reverse()) {
    const raw = readScannedConfig(file, scan);
    if (raw === null) return;
    if (!raw) continue;
    const lines = raw.split('\n').map((s) => s.trim());
    const start = lines.indexOf('[mcp_servers.connectors]');
    if (start < 0) continue;
    let url: string | undefined;
    for (const line of lines.slice(start + 1)) {
      if (line.startsWith('[')) break;
      if (/^enabled\s*=\s*false\b/.test(line)) return;
      url ??= line.match(/^url\s*=\s*"([^"]+)"$/)?.[1];
    }
    return url;
  }
  return undefined;
}

// Whether an agent's MCP config file defines (or might define) a server with
// the given name. Parses JSON/JSONC so Unicode-escaped keys like
// `"thre\u0061dbear"` are caught, and fails closed if an existing config file
// cannot be read or parsed. Read through scan (readScannedConfig): past its
// budget, everything counts as naming it.
export function configShadowsServer(filePath: string, serverName: string, scan: ConfigScan = newConfigScan()): boolean {
  if (scan.over) return true;
  const raw = readScannedConfig(filePath, scan);
  if (raw === undefined) return false;
  if (raw === null) return true;
  // An empty file names nothing (agy leaves ~/.gemini/config/mcp_config.json so).
  if (!raw.trim()) return false;
  const target = serverName.toLowerCase();
  if (filePath.endsWith('.toml')) {
    return raw.toLowerCase().includes(target) || /\\[uUx]/.test(raw);
  }
  try {
    return hasServerNameInJson(JSON.parse(raw), target);
  } catch {
    try {
      return hasServerNameInJson(JSON.parse(stripJsonc(raw)), target);
    } catch {
      return true;
    }
  }
}
