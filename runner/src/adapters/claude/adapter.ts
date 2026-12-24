import crypto from 'node:crypto';
import { readYearToken } from '../../year-token.ts';
import { denySecrets } from '../../secrets-guard.ts';
import { autoModeRules, type AutoModeRules } from '../../auto-mode-rules.ts';
import { FOLLOW_CHECKOUT_REFUSED, inProtectedFollowTarget } from '../../main-vouch.ts';
import { defaultHome } from '../../config.ts';
import { denyWaitLoop } from '../../wait-loops.ts';
import os from 'node:os';
import { query as sdkQuery } from '@anthropic-ai/claude-agent-sdk';
import type { HookInput, McpServerConfig, ModelInfo, Options, PermissionResult, Query, SDKControlGetContextUsageResponse, SDKUserMessage, PermissionUpdate } from '@anthropic-ai/claude-agent-sdk';
import type { Account, ContextUsage, EffortLevel, ModelChoice, PermissionMode, Question, QueuedAnswers, QueuedCall } from '../../protocol.ts';
import { isEffortLevel } from '../../protocol.ts';
import fs from 'node:fs';
import type { AdapterOutput, AgentAdapter, AgentSession, RewindRequest, RewindResult, SessionSink, StartSessionOptions, UserInput } from '../types.ts';
import { MODEL_LIST_TIMEOUT_MS, RewindRefusedError } from '../types.ts';
import type { SlashCommand } from '../../slash-commands.ts';
import { frontmatter } from '../../claude-trust.ts';
import { cutPointBefore, sessionTranscriptPath } from '../../transcripts.ts';
import type { Logger } from '../../log.ts';
import { ClaudeNormalizer, fileContext, parseClaudeUsage } from './normalize.ts';
import { cliBinaryKey, groupSpawner, type ProcessRegistry } from '../../proc.ts';
import { prepareImageForModel } from '../../media.ts';
import { placePictures } from '../../pictures.ts';
import { EDIT_TOOLS, cardDecisive, cardInput, toolTitle, tooLongForCard } from '../../tools.ts';
import { agentPath, agentPaths, codeWriteNote, codeWriteReason, inPatchFolder, PATCH_FOLDER_REFUSED, runsAsCodeByName, type CodeWrite } from '../../code-writes.ts';
import { exposure, sessionExposed } from '../../patch-exposure.ts';
import { linkedWords, shellTargetsBound, type Bound } from '../../command-targets.ts';
import path from 'node:path';
import { RUNNER_VERSION } from '../../config.ts';
import { stripModelSuffix } from '../../accounts.ts';
import { END_TURN_FULL_NAME, END_TURN_NUDGE, endTurnMessageStands, endTurnWantsReply, needsFromTool, ONE_REPLY_END_TURN_NUDGE, ONE_REPLY_WRITE_NUDGE, missingLinksNudge, owedReplyAfterCompact, replyAsks, replyAsksNudge, WakeRead } from '../../needs.ts';
import { findServerArgProblem } from '../../tool-args.ts';
import { missingFileLinks } from '../../highlights.ts';
import { shareClaudeHome } from '../../claude-home-share.ts';

// Variables a parent Claude Code session sets for its own children. If the
// runner was started from inside one (tests, a terminal in T3), they would
// make the CLI think it's nested, so they're dropped.
const INHERITED_SESSION_VARS = [
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_SSE_PORT',
  'CLAUDE_PID',
  'CLAUDE_EFFORT',
  'CLAUDE_AGENT_SDK_VERSION',
  'AI_AGENT',
];

export function cliEnv(account: Account, base: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): Record<string, string | undefined> {
  const env = signInEnv(account, base, platform);
  if (account.provider === 'claude') {
    const token = readYearToken(account.configDir);
    if (token) env.CLAUDE_CODE_OAUTH_TOKEN = token.token;
  }
  return env;
}

// For plan usage the CLI needs the folder's regular sign-in. A setup
// token only runs models, even when the same folder has both.
function signInEnv(account: Account, base = process.env, platform = process.platform): NodeJS.ProcessEnv {
  const env: Record<string, string | undefined> = { ...base };
  for (const k of INHERITED_SESSION_VARS) delete env[k];
  if (account.id === 'claude-main') delete env.CLAUDE_CONFIG_DIR;
  else env.CLAUDE_CONFIG_DIR = account.configDir;
  // Never inherit another login's token from the runner.
  delete env.CLAUDE_CODE_OAUTH_TOKEN;
  env.CLAUDE_AGENT_SDK_CLIENT_APP = `threadbear-runner/${RUNNER_VERSION}`;
  // On Windows, Claude Code gives the model a PowerShell tool beside Bash.
  // The runner's guards (the secrets guard, approvals, what a limited
  // thread may run) read Bash commands by that name, so a PowerShell call
  // would pass them unread. Off until they read PowerShell too (the 9 Nov
  // audit, docs/gpui-port/runner-windows.md).
  if (platform === 'win32') env.CLAUDE_CODE_USE_POWERSHELL_TOOL = '0';
  // And no program run from the folder by name, as cmd.exe would (main.ts).
  if (platform === 'win32') env.NoDefaultCurrentDirectoryInExePath = '1';
  return env;
}

// The MCP tools whose successful result ends a turn, for the CLI's
// CLAUDE_CODE_TERMINAL_MCP_TOOLS (2.1.312; older CLIs ignore it). Without
// it, a model that stops after a tool result with no text (end_turn is the
// last thing in every turn, and the model obeys "no more text") is nudged
// with "[Your previous response had no visible output. Please continue and
// produce a user-visible response.]" and writes a throwaway "I've marked
// this thread as done" under the real answer: 47 of the 52 such nudges in
// Mike's local CLI transcripts followed an end_turn (28 Oct 2026). Named
// there, end_turn's result lets the empty reply end the turn quietly. Any
// names already in the variable stay.
// With one reply, end_turn isn't the turn's end: the reply comes after
// it, so it stays off the list, and a turn that stops with no words after
// it is sent back for them (onStop).
export function terminalMcpTools(base: string | undefined, oneReply = false): string {
  const names = (base ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!oneReply && !names.includes(END_TURN_FULL_NAME)) names.push(END_TURN_FULL_NAME);
  return names.join(',');
}

export function sdkPermissionMode(mode: PermissionMode): 'bypassPermissions' | 'default' | 'auto' | 'plan' {
  if (mode === 'auto' || mode === 'plan') return mode;
  return mode === 'full' ? 'bypassPermissions' : 'default';
}

// How many end_turn calls are refused for one message the CLI hasn't handed
// over. The CLI hands every waiting message over with the first refusal's
// result (two sent together both started then, 13 Nov 2026), so the second is
// for one it kept back anyway (from Codex's review), and the limit is so a
// frame that never comes can't keep a turn from ending.
const UNREAD_REFUSALS = 2;
// Messages sent that the CLI may not have started on, kept at most.
const PENDING_CAP = 1000;

// Streaming input for query(): the runner pushes one user message per turn
// and ends it to let the CLI exit.
class InputQueue implements AsyncIterable<SDKUserMessage> {
  private items: { message: SDKUserMessage; beforeSend?: () => Promise<boolean> }[] = [];
  private wake: (() => void) | null = null;
  private ended = false;

  push(message: SDKUserMessage, beforeSend?: () => Promise<boolean>): void {
    if (this.ended) throw new Error('input already ended');
    this.items.push({ message, beforeSend });
    this.wake?.();
  }

  end(): void {
    this.ended = true;
    this.wake?.();
  }

  get isEnded(): boolean {
    return this.ended;
  }

  async *[Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    for (;;) {
      while (this.items.length) {
        const { message, beforeSend } = this.items.shift()!;
        if (!beforeSend || await beforeSend()) yield message;
      }
      if (this.ended) return;
      await new Promise<void>((r) => (this.wake = r));
      this.wake = null;
    }
  }
}

export type ClaudeAdapterDeps = {
  claudePath: string;
  registry: ProcessRegistry;
  log: Logger;
  queryFn?: typeof sdkQuery;
  // In-process MCP servers for a thread's session (the threadbear tools).
  replaceGateway?: (configDir: string, cwd: string) => boolean;
  mcpServersFor?: (threadId: string) => Record<string, McpServerConfig>;
  // Tools that ask Mike even in a thread with full access.
  alwaysAsk?: Set<string>;
  // Tools that never ask, whatever the mode (NEVER_ASK_TOOLS).
  neverAsk?: Set<string>;
  // One reply (needs.ts), read when a session starts, as its end_turn is.
  oneReply?: () => boolean;
  // Tests: the platform whose exposure windows apply (sessionExposed), and
  // how often auto mode's rules are compared and a send may hang (refreshRules).
  platform?: NodeJS.Platform;
  rulesTiming?: { everyMs: number; timeoutMs: number };
  // ~/.claude: an extra local Claude login shares CLAUDE.md, skills/ and
  // projects/<slug>/memory/ from here before starting a session (claude-home-share.ts).
  claudeMainDir?: string;
  // The memory vault is the one memory store (docs/protocol/settings.md, "Memory vault",
  // "One store"): true once Claude's memory folders are reconciled into it, read
  // as each session starts, which then runs with Claude Code's own
  // auto-memory off so the vault's remember tool is the one way to save.
  autoMemoryOff?: () => boolean;
};

export class ClaudeAdapter implements AgentAdapter {
  readonly provider = 'claude';
  private deps: ClaudeAdapterDeps;

  constructor(deps: ClaudeAdapterDeps) {
    this.deps = deps;
  }

  start(opts: StartSessionOptions, sink: SessionSink): AgentSession {
    const s = new ClaudeSession(opts, sink, this.deps);
    s.start();
    return s;
  }

  binaryKey(): string {
    return cliBinaryKey(this.deps.claudePath);
  }

  // Asks the account's CLI what its model picker offers. Starting the CLI
  // with no prompt is enough: it answers initialize without a turn (under
  // a second, no tokens), and is closed straight after.
  async models(account: Account, signal = AbortSignal.timeout(MODEL_LIST_TIMEOUT_MS)): Promise<ModelChoice[]> {
    return this.readWithoutTurn(account, 'models', signal, async (q) => modelChoices((await q.initializationResult()).models ?? []));
  }

  readonly limitsPollMs = 10 * 60_000;

  async readLimits(account: Account, signal = AbortSignal.timeout(30_000)): Promise<Extract<AdapterOutput, { kind: 'limits' }> | null> {
    if (account.yearToken && !account.email) return null;
    try {
      return await this.readWithoutTurn(account, 'limits', signal, async (q) => {
        const email = (await q.accountInfo()).email?.trim();
        // A year token takes precedence for turns. Its folder can still
        // have a regular sign-in belonging to someone else.
        if (account.yearToken && (!email || email.toLowerCase() !== account.email?.toLowerCase())) return null;
        const usage = await q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true });
        return parseClaudeUsage(usage, email);
      });
    } catch {
      // Older CLIs lack this control. A failed probe says nothing about
      // whether the login can still run turns (especially a year token).
      this.deps.log.debug('Claude plan usage unavailable', { accountId: account.id });
      return null;
    }
  }

  private async readWithoutTurn<T>(account: Account, purpose: 'models' | 'limits', signal: AbortSignal, read: (q: Query) => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    const { deps } = this;
    const prompt = new InputQueue();
    const abort = new AbortController();
    const options: Options = {
      ...(purpose === 'limits'
        ? { cwd: os.tmpdir(), env: signInEnv(account), settingSources: [], strictMcpConfig: true, persistSession: false }
        : { cwd: os.homedir(), env: cliEnv(account), settingSources: ['user', 'project', 'local'] }),
      pathToClaudeCodeExecutable: deps.claudePath,
      tools: [],
      abortController: abort,
      spawnClaudeCodeProcess: groupSpawner(deps.registry, deps.log, () => {}, `${purpose}:${account.id}`),
    };
    const q = (deps.queryFn ?? sdkQuery)({ prompt, options });
    const cancelled = Promise.withResolvers<never>();
    const onAbort = () => cancelled.reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      return await Promise.race([read(q), cancelled.promise]);
    } finally {
      signal.removeEventListener('abort', onAbort);
      prompt.end();
      try {
        q.close();
      } catch {
        // already closed
      }
      abort.abort();
    }
  }

  // The slash commands the CLI offers in a folder (its built-in ones, the
  // folder's and Mike's commands and skills), for the picker. Like
  // models(): a CLI with no prompt answers initialize without a turn.
  // untrusted: as for a session (StartSessionOptions), so listing never
  // runs what a folder's settings would that Mike hasn't trusted.
  async commands(account: Account, cwd: string, untrusted?: Record<string, unknown>): Promise<SlashCommand[]> {
    const { deps } = this;
    const never = { async *[Symbol.asyncIterator]() { await new Promise<never>(() => {}); } } as AsyncIterable<SDKUserMessage>;
    const abort = new AbortController();
    const options: Options = {
      cwd,
      pathToClaudeCodeExecutable: deps.claudePath,
      env: { ...cliEnv(account), ...(untrusted || isHome(cwd) ? { CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: '1' } : {}) },
      ...(untrusted ? untrustedSettings(cwd, untrusted) : trustedSettings(cwd)),
      tools: [],
      abortController: abort,
      spawnClaudeCodeProcess: groupSpawner(deps.registry, deps.log, () => {}, `commands:${account.id}`),
    };
    const queryFn = deps.queryFn ?? sdkQuery;
    const q = queryFn({ prompt: never, options });
    try {
      return claudeCommands(await q.supportedCommands(), { cwd, configDir: account.configDir });
    } finally {
      try {
        q.close();
      } catch {
        // already closed
      }
      abort.abort();
    }
  }

  // An edit of an earlier message (docs/protocol/threads.md, "Editing a message").
  // The conversation is cut by the next start (resumeAt); here the
  // transcript says where, and a CLI started on the session with no turn
  // rewinds the files its checkpoints cover to how they were when the
  // message arrived. The SDK keys checkpoints by the message's uuid, which
  // is the runner's id for it.
  async rewind(req: RewindRequest): Promise<RewindResult> {
    const file = sessionTranscriptPath(req.account.configDir, req.cwd, req.sessionId);
    const cut = file ? cutPointBefore(fs.readFileSync(file, 'utf8'), req.messageId) : null;
    if (!cut) throw new RewindRefusedError("This message isn't in the thread's current session (it has moved to another login or folder since), so it can't be edited.");
    const files = await this.rewindFiles(req);
    return { ...(cut.first ? { fresh: true } : { resumeAt: cut.resumeAt }), ...(files ? { files } : {}) };
  }

  private async rewindFiles(req: RewindRequest): Promise<RewindResult['files']> {
    const { deps } = this;
    const never = { async *[Symbol.asyncIterator]() { await new Promise<never>(() => {}); } } as AsyncIterable<SDKUserMessage>;
    const abort = new AbortController();
    const options: Options = {
      cwd: req.cwd,
      pathToClaudeCodeExecutable: deps.claudePath,
      env: cliEnv(req.account),
      // No settings: nothing runs but the rewind, hooks included.
      settingSources: [],
      tools: [],
      resume: req.sessionId,
      enableFileCheckpointing: true,
      abortController: abort,
      spawnClaudeCodeProcess: groupSpawner(deps.registry, deps.log, () => {}, `rewind:${req.threadId}`),
    };
    const q = (deps.queryFn ?? sdkQuery)({ prompt: never, options });
    try {
      await q.initializationResult();
      // The dry run lists what will change; the real one doesn't.
      const plan = await q.rewindFiles(req.messageId, { dryRun: true });
      if (!plan.canRewind) {
        // No checkpoint for it: a session from before checkpoints were on.
        deps.log.info('no file checkpoint to rewind to', { threadId: req.threadId, error: plan.error });
        return undefined;
      }
      const done = await q.rewindFiles(req.messageId);
      if (!done.canRewind) return { undone: [], failed: (plan.filesChanged ?? []).map((p) => ({ path: p, reason: done.error || "Couldn't put it back." })) };
      const failed = done.skippedLinks ? [{ path: `${done.skippedLinks} linked file${done.skippedLinks === 1 ? '' : 's'}`, reason: 'Left alone, as it is a link.' }] : [];
      return { undone: plan.filesChanged ?? [], failed };
    } catch (e) {
      deps.log.warn('could not rewind files', { threadId: req.threadId, error: String(e) });
      return undefined;
    } finally {
      try {
        q.close();
      } catch {
        // already closed
      }
      abort.abort();
    }
  }
}

// How a session starts in a folder whose Claude Code settings run commands
// that aren't trusted (claude-trust.ts). Leaving out the project source is
// the only way the SDK has to skip a folder's hooks, .mcp.json servers and
// status line while keeping Mike's own hooks (disableAllHooks would stop
// those too), but it also drops the folder's CLAUDE.md. Naming the folder
// as an extra directory, with CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD
// (set by the caller), brings CLAUDE.md back without its settings (tried
// on CLI 2.1.318, 5 Nov 2026), and the rest of the settings come in as flag
// settings, which sit above user settings as project ones do.
export function untrustedSettings(cwd: string, settings: Record<string, unknown>): Pick<Options, 'settingSources' | 'settings' | 'additionalDirectories'> {
  return { settingSources: ['user'], additionalDirectories: [cwd], ...(Object.keys(settings).length ? { settings } : {}) };
}

// A trusted folder's: all its settings. Except home, whose project
// settings are Mike's own user ones already, but where the project source
// would also have Claude pick up the .claude/skills of any folder under
// home (a cloned repo's, hooks and all) as the agent works on a file
// there, which folder trust can't look through all of home for
// (claude-trust.ts). Its CLAUDE.md comes back as an extra directory's,
// with CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD (set by the caller).
export function trustedSettings(cwd: string, home: string = os.homedir()): Pick<Options, 'settingSources' | 'additionalDirectories'> {
  return isHome(cwd, home) ? { settingSources: ['user', 'local'], additionalDirectories: [cwd] } : { settingSources: ['user', 'project', 'local'] };
}

function isHome(cwd: string, home: string = os.homedir()): boolean {
  const real = (p: string) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  return real(cwd) === real(home);
}

// The CLI's rows as the protocol's ModelChoice. The "default" row stands
// for whatever the CLI would pick, which the account's settings can
// override, so it's left out: the runner works the default out itself.
export function modelChoices(rows: ModelInfo[]): ModelChoice[] {
  const out: ModelChoice[] = [];
  for (const row of rows) {
    if (!row || typeof row.value !== 'string' || !row.value || row.value === 'default') continue;
    const choice: ModelChoice = {
      id: row.value,
      model: typeof row.resolvedModel === 'string' && row.resolvedModel ? row.resolvedModel : stripModelSuffix(row.value),
      title: typeof row.displayName === 'string' && row.displayName ? row.displayName : row.value,
    };
    if (typeof row.description === 'string' && row.description) choice.description = row.description;
    if (row.supportsEffort && Array.isArray(row.supportedEffortLevels)) {
      const levels = row.supportedEffortLevels.filter(isEffortLevel);
      if (levels.length) choice.effortLevels = levels;
    }
    if (row.supportsFastMode === true) choice.supportsFastMode = true;
    out.push(choice);
  }
  return out;
}

// What an agent is told when its permission request closes without an
// answer from anyone. In its result, so it reads it at the call it made.
function cardClosedMessage(why: string | undefined): string {
  return `Threadbear closed this permission request before anyone answered it${why ? ` (${why.replace(/\.$/, '')})` : ''}. The user did not decline it, so don't tell them they did. The tool didn't run.`;
}

// Tools that ask in Ask mode unless a rule allows them, for guessing which
// of a reply's calls will ask (docs/protocol/threads.md, "Queued calls"). Another
// server's tools ask too (wouldAsk). A guess that's wrong costs little: a
// listed call a rule lets through runs as it would have if Mike allowed
// it, and one he denied is refused all the same (onQueuedCall).
const ASKS_IN_ASK = new Set([...EDIT_TOOLS, 'NotebookEdit', 'Bash', 'WebFetch']);

// The PreToolUse hook's tools: edits (onEditCall) and anything that can
// queue (wouldAsk). A regex, as the CLI reads it.
const QUEUE_HOOK_MATCHER = [...ASKS_IN_ASK, 'mcp__.*'].join('|');

export const PLAN_RULES_REASON = 'This thread is in Plan first, so it asks before changing anything, whatever was always allowed before.';

// Whether a saved Always allow rule (Claude's syntax: Tool, Tool(content),
// mcp__server, mcp__server__*, with * anywhere) could cover this call of a
// tool that changes something: a shell command, an edit, another server's
// MCP tool. Plan first asks for those instead (Daybreak 232). Wider than the
// CLI's own matching, never narrower: a shell rule covers a command with
// each of its literal pieces in it, in order, anywhere; an edit rule any
// edit; an MCP rule any tool starting with what comes before its first *;
// any other tool's rule that tool. Shell text is compared without quotes,
// backslashes or runs of spaces, as the CLI reads words. Rules for tools
// that only read (or only plan) aren't looked at.
const PLAN_EDIT_TOOLS = new Set([...EDIT_TOOLS, 'NotebookEdit']);
const PLAN_SHELL_TOOLS = new Set(['Bash', 'PowerShell', 'Monitor']);
// ExitPlanMode isn't one: a rule that covers it would leave Plan first
// without the plan's card (Gemini's sixth review). Nor Agent or Task: a
// subagent can run in a mode of its own (Codex's seventh review).
const PLAN_FREE_TOOLS = new Set(['Read', 'Grep', 'Glob', 'LS', 'NotebookRead', 'WebSearch', 'WebFetch', 'TodoWrite', 'AskUserQuestion', 'BashOutput', 'TaskOutput']);
// Writing its plan, a new .md file straight in the account's plans folder
// (not a link), or one this session made so, is what Plan first is for: the
// CLI lets it through in plan mode (Gemini's seventh review). Another
// file there (another thread's plan) still asks (its eighth). `own`: the
// files this session made, which a let-through write adds to.
export function planFileWrite(configDir: string, name: string, input: Record<string, unknown>, own: Set<string>): boolean {
  if (!EDIT_TOOLS.has(name) || typeof input.file_path !== 'string') return false;
  try {
    const plansAt = path.resolve(configDir, 'plans');
    if (fs.lstatSync(plansAt, { throwIfNoEntry: false })?.isSymbolicLink()) return false;
    const given = path.resolve(input.file_path);
    if (!given.endsWith('.md') || path.basename(given) !== path.basename(input.file_path)) return false;
    // The folder as the CLI may spell it (/var or /private/var), there yet
    // or not (Gemini's tenth review).
    const real = (p: string) => (fs.existsSync(p) ? fs.realpathSync(p) : path.join(fs.realpathSync(path.dirname(p)), path.basename(p)));
    const plans = real(plansAt);
    if (real(path.dirname(given)) !== plans) return false;
    const file = path.join(plans, path.basename(given));
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (st && !(st.isFile() && own.has(file))) return false;
    own.add(file);
    return true;
  } catch {
    return false;
  }
}
const shellWords = (text: string) => text.replace(/\\\r?\n/g, '').replace(/["'\\]/g, '').replace(/\s+/g, ' ').trim();
// `atWord`: a shell rule's first piece only counts where a word could start
// (the start, or after a space, an operator or a `/`), as the CLI only
// matches a rule from the start of a command or of one chained to it. Still
// wider than the CLI, never narrower; for the check on what a rule's
// command names (onRuleTargets), where `rm` in `npm run format` would only
// cost a card.
export function planRuleCovers(rule: string, name: string, input: Record<string, unknown>, atWord = false): boolean {
  const m = /^([^(]+?)(?:\(([\s\S]*)\))?$/.exec(rule.trim());
  if (!m) return false;
  const tool = m[1]!.trim();
  const content = m[2];
  if (name.startsWith('mcp__threadbear__') || PLAN_FREE_TOOLS.has(name)) return false;
  // A tool name with a * in it could name any tool.
  if (tool.includes('*') && !tool.startsWith('mcp__')) return true;
  if (name.startsWith('mcp__')) {
    if (!tool.startsWith('mcp__')) return false;
    const before = tool.split('*')[0]!;
    return name === tool || name.startsWith(before === tool ? `${tool}__` : before);
  }
  if (PLAN_EDIT_TOOLS.has(name)) return PLAN_EDIT_TOOLS.has(tool);
  if (!PLAN_SHELL_TOOLS.has(name)) return tool === name;
  if (tool !== name) return false;
  const pieces = (content ?? '').replace(/:\*$/, '*').split('*').map(shellWords).filter(Boolean);
  if (!pieces.length) return true;
  let text: string;
  try {
    text = shellWords(typeof input.command === 'string' ? input.command : JSON.stringify(input) ?? '');
  } catch {
    return true;
  }
  let at = 0;
  for (const [n, piece] of pieces.entries()) {
    let i = text.indexOf(piece, at);
    if (atWord && n === 0 && !(content ?? '').trimStart().startsWith('*')) while (i > 0 && !/[\s;&|()<>`=/{}!]/.test(text[i - 1]!)) i = text.indexOf(piece, i + 1);
    if (i < 0) return false;
    at = i + piece.length;
  }
  return true;
}

export const RULE_TARGETS_REASON = 'An Always allow rule would cover this command, but a file or folder it names is now a link (or a file with a second name), so it asks again.';
export const LINKED_WHILE_WAITING = 'A file or folder this command names became a link while it waited for approval, so it did not run. Run it again to get a new card.';
export const RULE_UNKNOWN_REASON = 'An Always allow rule would cover this command, but what it does can\'t all be read from its words (or it runs in another folder than the rule was allowed in), so it asks again.';

// Which folder each of the thread's shell rules was allowed in, kept with
// its rules as `threadbear:cwd:{"rule","cwd"}` (never handed to the CLI):
// a rule is only words, and the same words in another folder name other
// files. A rule from before this has none, and asks once more.
const RULE_CWD_TAG = 'threadbear:cwd:';
export function ruleCwdEntry(rule: string, cwd: string): string {
  return RULE_CWD_TAG + JSON.stringify({ rule, cwd });
}
function parseRuleCwd(entry: string): { rule: string; cwd: string } | undefined {
  if (!entry.startsWith(RULE_CWD_TAG)) return undefined;
  try {
    const v = JSON.parse(entry.slice(RULE_CWD_TAG.length)) as { rule?: unknown; cwd?: unknown };
    return typeof v.rule === 'string' && typeof v.cwd === 'string' ? { rule: v.rule, cwd: v.cwd } : undefined;
  } catch {
    return undefined;
  }
}

// Whether a shell command a saved rule covers names only what it reads as
// (command-targets.ts), run from `cwd`, which must be, as the disk has it,
// the thread's folder or inside it.
function ruleTargetsBound(command: string, cwd: string, folder: string): Bound {
  let real: string;
  let root: string;
  try {
    real = fs.realpathSync.native(cwd);
    root = fs.realpathSync.native(folder);
  } catch {
    return 'unknown';
  }
  const inside = (p: string, r: string) => p === r || p.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
  // A folder inside the thread's that's really somewhere else is a link.
  if (!inside(real, root)) return inside(path.resolve(cwd), path.resolve(folder)) || inside(path.resolve(cwd), root) ? 'link' : 'unknown';
  return shellTargetsBound(command, real);
}

export const OUTSIDE_SEND_REASON = 'This thread read something from outside (an email), so sending or posting anything needs your OK until you write here.';

// Whether another server's MCP tool looks like it sends or posts something
// to other people, by its name (mcp__<server>__<tool>): send, post, reply,
// publish, forward, share, invite or comment in it, or making or changing a
// calendar event, an issue or a pull request, or driving another app or a
// browser (a click, typing, a key), which can send from there. Drafts don't
// count. Threadbear's
// own tools have their ceilings instead (runner/ceiling.ts), and outsideAsks
// below. A guess from the
// name, so Auto's classifier stays the check for everything else.
const SEND_WORDS = new Set(['send', 'post', 'reply', 'replie', 'publish', 'forward', 'share', 'invite', 'comment', 'tweet', 'dm', 'click', 'type', 'press', 'hotkey', 'drag', 'navigate', 'submit']);
const MADE_WORDS = new Set(['event', 'issue', 'pull', 'pr', 'invitation']);
const DRAFT_SENDS = new Set(['send', 'publish', 'post', 'submit']);
export function sendsOut(toolName: string): boolean {
  if (!toolName.startsWith('mcp__') || toolName.startsWith('mcp__threadbear__')) return false;
  // sendMessage reads as send_message (Gemini's review).
  // Each word as it is and without a plural s: send_emails, but press too
  // (Codex's review).
  const words = toolName.slice(5).replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).flatMap((w) => (w.length > 3 && w.endsWith('s') ? [w, w.slice(0, -1)] : [w]));
  // A draft is kept, unless the tool sends or publishes it (send_draft).
  if (words.includes('draft') && !words.some((w) => DRAFT_SENDS.has(w))) return false;
  if (words.some((w) => SEND_WORDS.has(w))) return true;
  return words.some((w) => ['create', 'update', 'open', 'add', 'new'].includes(w)) && words.some((w) => MADE_WORDS.has(w));
}
// Threadbear's own tools a thread held back by outside content may still use
// without asking: ones that read, or only reach this thread or the user
// (NEVER_ASK_TOOLS, threadbear-mcp.ts, and its memory and rule proposals,
// which are kept apart: memory-vault.ts, threadTaint). The rest hand its
// words to other threads or to a later turn of its own (a schedule,
// wait_for_app_restart's text, which comes back after the hold may have
// lifted), change what they share (projects, tasks) or open a link or panel
// it picked, so while it's held back they ask the user first too (Codex's
// fourth and fifth reviews, 3 Dec 2026: closing each channel one by one
// kept finding another).
const OUTSIDE_FREE_TB = new Set(['end_turn', 'list_threads', 'read_thread', 'list_accounts', 'list_schedules', 'list_projects', 'read_project', 'list_tasks', 'unpin', 'ask_secret', 'add_button', 'remember', 'propose_rule'].map((n) => `mcp__threadbear__${n}`));
export const OUTSIDE_TB_REASON = 'This thread read something from outside (an email), so anything it says to other threads, or changes for them, needs your OK until you write here.';
// What asks the user while a thread is held back by outside content.
function outsideAsks(toolName: string): boolean {
  if (toolName.startsWith('mcp__threadbear__')) return !OUTSIDE_FREE_TB.has(toolName);
  return sendsOut(toolName);
}
// Tools that only read, checked for the secrets folder (secrets-guard.ts) on
// every session: one on Full can be lowered mid-session, and the matcher is
// fixed when it starts. The hook returns at once on Full.
// The tools that run a shell command: PowerShell (Claude can offer it
// wherever pwsh is) and Monitor take the same secrets checks as
// Bash (onSecretsCall). Bash is in the matcher already, through ASKS_IN_ASK.
const SHELL_TOOLS = new Set(['Bash', 'PowerShell', 'Monitor']);
// How often a session below Full access builds auto mode's rules afresh to
// compare, and how long a send of them may go unanswered before another may
// start (refreshRules).
const RULES_EVERY_MS = 10_000;
const RULES_SEND_TIMEOUT_MS = 30_000;
const SECRETS_ONLY_TOOLS = ['Read', 'Grep', 'Glob', 'LS', 'NotebookRead', 'PowerShell', 'Monitor'];
// The tools the main PreToolUse hook is for, as the CLI matches them.
const MAIN_HOOK = new RegExp(`^(?:${[QUEUE_HOOK_MATCHER, ...SECRETS_ONLY_TOOLS].join('|')})$`);
// Claude's built-in tools outside it that change or start something, for
// Plan first's second hook, with those the thread's saved rules name.
const PLAN_OTHER_TOOLS = ['ExitPlanMode', 'Agent', 'Task', 'CronCreate', 'CronDelete', 'RemoteTrigger', 'ScheduleWakeup', 'Skill', 'SlashCommand', 'KillShell', 'KillBash', 'TaskStop', 'SendMessage', 'EnterWorktree', 'ExitWorktree', 'Workflow', 'PushNotification', 'NotebookEdit'];
export function planOtherMatcher(rules: readonly string[]): string {
  // A rule whose tool name has a * in it could name any tool.
  if (rules.some((r) => /^[^(]*\*/.test(r.trim()) && !r.trim().startsWith('mcp__'))) return '.*';
  const named = rules.map((r) => /^([A-Za-z][\w-]*)(?:\(|$)/.exec(r.trim())?.[1]).filter((n): n is string => !!n && !n.startsWith('mcp__') && !MAIN_HOOK.test(n) && !PLAN_FREE_TOOLS.has(n));
  return [...new Set([...PLAN_OTHER_TOOLS, ...named])].filter((n) => !MAIN_HOOK.test(n)).join('|');
}

// A queued call as a card listed it: its tool, its whole input and
// whether it wrote code then. An allow holds only for exactly that.
type QueuedGrant = { name: string; input: string; code: CodeWrite };
// A card the agent's own call is waiting on: what it lists, and what each
// of those was as it listed it (its own, so another card listing the same
// call can't change what an answer here covers: Codex review).
type WaitingCard = { toolUseId: string; queued: QueuedCall[]; grants: Map<string, QueuedGrant> };

// What the agent is told about a queued call Mike denied on the card. The
// CLI words a hook's refusal as "PreToolUse:Write hook error: ...", and an
// agent told only "denied" passed it on as a permission hook having
// blocked it (8 Nov 2026), so this says whose decision it was.
const QUEUED_DENIED = 'The user said no to this call on its permission card. It is their decision, not an error or a hook failing, so don\'t retry it: ask them how to proceed.';

class ClaudeSession implements AgentSession {
  private opts: StartSessionOptions;
  private sink: SessionSink;
  private deps: ClaudeAdapterDeps;
  private input = new InputQueue();
  private speed: 'ordinary' | 'enabling' | 'fast' | 'clearing' = 'ordinary';
  private q!: Query;
  private abort = new AbortController();
  private normalizer: ClaudeNormalizer;
  private modeNow!: PermissionMode;
  // Every change of mode opens or closes the session's window, where it has
  // one (syncSessionWindow).
  private get mode(): PermissionMode {
    return this.modeNow;
  }
  private set mode(m: PermissionMode) {
    this.modeNow = m;
    this.syncSessionWindow();
  }
  // The permission mode each Edit and Write call went through on, by tool
  // use id, from its PreToolUse hook (and lowered by its approval card):
  // 'full' only when the runner and the CLI were both on Full access then.
  // Sent with the call's 'wrote', so a switch to Full access after an
  // edit was let through in Ask or Auto doesn't make it trusted.
  private writeModes = new Map<string, PermissionMode>();
  // Edit and Write calls outside Full access to a file that runs as code,
  // which the hook made ask (code-writes.ts).
  private codeWrites = new Set<string>();
  // Outside content holds the thread back (runner/outside.ts): calls that
  // send or post ask Mike, never the reviewer, and the ones asked so.
  private outside = false;
  private outsideSends = new Set<string>();
  private exited = false;
  private exitPromise: Promise<void>;
  private resolveExit!: () => void;
  private stderrTail: string[] = [];
  private seenTools = new Set<string>();
  // The agent's own tool calls that have no result yet, as the CLI sent
  // them, in order: what can queue behind a card (docs/protocol/threads.md,
  // "Queued calls").
  private openCalls = new Map<string, { name: string; input: Record<string, unknown> }>();
  // The cards the agent's own calls are waiting on (one at a time, but a
  // parallel call's card can open beside it), and what's queued on each.
  private waitingCards = new Set<WaitingCard>();
  // Mike's answers to queued calls, by tool use id, until each comes up.
  private queuedAnswers = new Map<string, { decision: 'allow' | 'deny' } & QueuedGrant>();
  // Calls that have reached the CLI's checks (the PreToolUse hook): they
  // may already be running, so a tick on a card could no longer stop them.
  private checkedCalls = new Set<string>();
  private toolWaiters = new Map<string, (() => void)[]>();
  // Whether this session has the threadbear server's end_turn, and whether
  // the turn now ending called it (a taken call, from the PostToolUse hook).
  private hasEndTurn = false;
  private threadbearServer: object | undefined;
  private endTurnTaken = false;
  // askBeforeEveryTool was called.
  private askEvery = false;
  // The thread's saved Always allow rules this session has (planRuleCovers),
  // and the tools Plan first's second hook is for, fixed at the start.
  private savedRules = new Set<string>();
  // Shell calls a saved rule would have answered but onRuleTargets held
  // for a link (a card for Mike alone).
  private ruleHeld = new Set<string>();
  // The folder each shell rule was allowed in (RULE_CWD_TAG), and the
  // folder each shell call below Full ran in, for the rule its card makes.
  private ruleCwds = new Map<string, Set<string>>();
  private shellCwds = new Map<string, string>();
  private planOther = '';
  private planOtherRe = /^$/;
  // Plan files this session wrote (planFileWrite).
  private planFiles = new Set<string>();
  // One reply: whether this session's end_turn is that kind, and whether
  // the agent has written words since the turn's end_turn.
  private oneReply = false;
  private wroteAfterEnd = false;
  // end_turn answered that the message before it is the reply, so asking
  // for one would get a second that takes its place (needs.ts).
  private messageStands = false;
  private pastEndTurn = false;
  private endTurnCall?: string;
  // Each end_turn call's arguments until its result, then whether the one
  // taken said nothing was needed, and the words written after it: a reply
  // that closes on a question under a done card is sent back for its card
  // (onStop; needs.ts, REPLY_ASKS).
  private endTurnInputs = new Map<string, unknown>();
  private doneCard = false;
  private replyAfterEnd = '';
  // Every block of that reply, by item: a dead file link can be in any
  // (onStop; needs.ts, missingLinksNudge).
  private replyBlocks = new Map<string, string>();
  // Whether the agent has read a background task's notification that came
  // into the turn: from then its end_turn is behind it, so the Stop hook
  // asks for another (needs.ts, WakeRead).
  private wake = new WakeRead();
  // Each end_turn call's card questions, by item id, until its result.
  private endTurnAsks = new Map<string, string[]>();
  // A reply owed after an accepted one-reply end_turn, with its card's
  // questions, for a compaction to be reminded of (onCompact). Its own
  // state, not pastEndTurn's: a Stop that sends the turn back for its reply
  // clears that, and a compaction can still come before the reply. A reply,
  // a new message from the user (the agent goes on to that) or the turn's
  // result ends it.
  private owedReply?: string[];
  // Messages sent that the CLI hasn't handed to the agent yet, by uuid: one
  // sent while a response is being written waits in the CLI's queue until
  // that response's tools have run, and the CLI's command_lifecycle frame
  // "started" says when it goes over (unreadMessage), with how many calls
  // end_turn has refused for each: a refusal is what hands it over, so a
  // second is only for one the CLI kept back, and there is never a third.
  private notStarted = new Map<string, number>();
  private lifecycle = false;


  constructor(opts: StartSessionOptions, sink: SessionSink, deps: ClaudeAdapterDeps) {
    this.opts = opts;
    this.sink = sink;
    this.deps = deps;
    this.platform = deps.platform ?? process.platform;
    this.mode = opts.permissionMode;
    this.outside = opts.outside === true;
    this.normalizer = new ClaudeNormalizer(fileContext(opts.cwd, opts.mediaDir, opts.blobsDir, undefined, opts.account.configDir));
    this.exitPromise = new Promise((r) => (this.resolveExit = r));
  }

  start(): void {
    const { opts, deps } = this;
    if (deps.claudeMainDir) {
      const report = shareClaudeHome(deps.claudeMainDir, opts.account.configDir, { cwd: opts.cwd });
      if (report.changes.length) deps.log.info('claude login shared with ~/.claude', { account: opts.account.id, changes: report.changes });
      if (report.skipped.length) deps.log.debug('claude login: left as it was', { account: opts.account.id, skipped: report.skipped });
    }
    const env = cliEnv(opts.account);
    this.oneReply = deps.oneReply?.() === true;
    const untrusted = opts.untrustedProjectSettings;
    // Threadbear sends Claude no sandbox settings on any platform (Mike, 17
    // Dec 2026): a user's own, in their Claude settings, apply as they are.
    // Auto mode's classifier is told Threadbear's rules instead, in every
    // mode, as a session on Full can be switched to Auto (autoModeRules).
    const rules = this.rulesNow();
    this.rulesSent = JSON.stringify(rules);
    const cliRules = (opts.allowRules ?? []).filter((r) => !isTbPrefixRule(r) && !r.startsWith(RULE_CWD_TAG));
    for (const r of opts.allowRules ?? []) {
      const bound = parseRuleCwd(r);
      if (bound) this.ruleCwds.set(bound.rule, new Set([...(this.ruleCwds.get(bound.rule) ?? []), bound.cwd]));
    }
    this.planOther = planOtherMatcher(cliRules);
    this.planOtherRe = new RegExp(`^(?:${this.planOther})$`);
    const options: Options = {
      cwd: opts.cwd,
      pathToClaudeCodeExecutable: deps.claudePath,
      env: {
        ...env,
        CLAUDE_CODE_TERMINAL_MCP_TOOLS: terminalMcpTools(env.CLAUDE_CODE_TERMINAL_MCP_TOOLS, this.oneReply),
        ...(deps.autoMemoryOff?.() ? { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' } : {}),
        ...opts.env,
        ...(untrusted || isHome(opts.cwd) ? { CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: '1' } : {}),
      },
      ...(untrusted ? untrustedSettings(opts.cwd, untrusted) : trustedSettings(opts.cwd)),
      // Flag settings: Claude reads autoMode from these, not from a repo's.
      settings: { ...(untrusted ?? {}), autoMode: rules } as Options['settings'],
      systemPrompt: { type: 'preset', preset: 'claude_code', ...(opts.instructions ? { append: opts.instructions } : {}) },
      includePartialMessages: true,
      thinking: { type: 'adaptive', display: 'summarized' },
      // Backups of the files the session's tools change, so an edit of an
      // earlier message can put them back (rewind below).
      enableFileCheckpointing: true,
      permissionMode: sdkPermissionMode(opts.permissionMode),
      // Always allowed so "Ask before edits" can be switched off mid-session.
      allowDangerouslySkipPermissions: true,
      canUseTool: (name, input, o) => this.canUseTool(name, input, o),
      // The CLI says which effort level a turn ran at (after its own
      // defaults and any downgrade) only through hooks; Stop fires once a
      // turn, and is the cheapest place to read it. It's also where a turn
      // that never called end_turn is sent back to call it (onStop).
      // PostToolUse is awaited before the CLI goes on, so a taken end_turn
      // is always noted before the Stop that follows it.
      hooks: {
        Stop: [{ hooks: [(input) => this.onStop(input)] }],
        PostToolUse: [{ matcher: END_TURN_FULL_NAME, hooks: [async (input) => this.onEndTurn(input)] }],

        // Every Edit and Write, in every mode, a sub-agent's too: where the
        // mode it ran on is recorded, and where one that writes code is
        // made to ask outside Full access (onEditCall).
        PreToolUse: [
          // The same hook refuses a queued call Mike denied on a card
          // (onQueuedCall), before any allow rule or Auto's classifier could
          // let it through: only tools that can queue, so the rest don't
          // make a round trip per call.
          // ...and keeps the runner's token from a thread that isn't on Full
          // access (secrets-guard.ts), and refuses a background wait loop,
          // which would keep the thread from hibernating (wait-loops.ts).
          // After onQueuedCall, which notes every call it sees.
          { matcher: [QUEUE_HOOK_MATCHER, ...SECRETS_ONLY_TOOLS].join('|'), hooks: [async (input) => (await this.onSecretsCall(input)) ?? this.onQueuedCall(input) ?? this.onMcpCall(input) ?? this.onWaitLoop(input) ?? this.onEditOrPlanCall(input)] },
          // A hook's ask comes before allow rules, so it's how a folder's
          // untrusted ones stop applying once the thread leaves Full
          // (askBeforeEveryTool). Only on a session that may need it.
          ...(opts.heldGrants ? [{ hooks: [async () => (this.askEvery ? { hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'ask' as const, permissionDecisionReason: "The folder's permission rules aren't trusted for this thread." } } : {})] }] : []),
          // Plan first for the other tools that change something, and any
          // a saved rule names (onPlanRule; the hook above runs it for its
          // own). A matcher, so other calls make no round trip.
          { matcher: this.planOther, hooks: [async (input: HookInput) => this.onPlanRule(input) ?? {}] },
        ],
        SessionStart: [{ hooks: [async (input) => this.onCompact(input)] }],

      },
      abortController: this.abort,
      spawnClaudeCodeProcess: groupSpawner(deps.registry, deps.log, (line) => this.stderr(line), opts.threadId),
    };
    const servers = deps.mcpServersFor?.(opts.threadId);
    if (servers && Object.keys(servers).length) options.mcpServers = servers;
    this.threadbearServer = servers?.threadbear;
    if (servers?.threadbear_shared && deps.replaceGateway?.(opts.account.configDir, opts.cwd)) options.disallowedTools = ['mcp__connectors'];
    this.hasEndTurn = Object.keys(servers ?? {}).some((k) => END_TURN_FULL_NAME.startsWith(`mcp__${k}__`));
    if (opts.model) options.model = opts.model;
    const effort = claudeEffort(opts.effort);
    if (effort) options.effort = effort;
    // The never-ask tools go in as allow rules too, so the CLI lets them
    // through before its own checks (Auto's classifier included) rather
    // than relying on canUseTool being reached. They're not the thread's
    // rules, so they're never saved with them.
    for (const r of cliRules) this.savedRules.add(r);
    const allowed = [...cliRules, ...[...(deps.neverAsk ?? [])].filter((n) => !deps.alwaysAsk?.has(n))];
    if (allowed.length) options.allowedTools = [...new Set(allowed)];
    if (opts.resume) {
      options.resume = opts.sessionId;
      if (opts.resumeAt) options.resumeSessionAt = opts.resumeAt;
    } else options.sessionId = opts.sessionId;
    const queryFn = deps.queryFn ?? sdkQuery;
    this.q = queryFn({ prompt: this.input, options });
    // Its window opens once the CLI is started and pump is there to close
    // it (syncSessionWindow): one opened earlier would be left open if
    // anything above threw (Gemini's review, 17 Dec 2026).
    this.started = true;
    this.syncSessionWindow();
    void this.pump();
  }

  private async onStop(input: HookInput): Promise<{ decision?: 'block'; reason?: string }> {
    const level = (input as { effort?: { level?: unknown } }).effort?.level;
    if (isEffortLevel(level)) this.sink.output({ kind: 'effort', level });
    const stop = input as { stop_hook_active?: boolean; background_tasks?: unknown[] };
    const ended = this.endTurnTaken;
    const wrote = this.wroteAfterEnd || this.messageStands;
    const asks = this.doneCard && this.wroteAfterEnd ? replyAsks(this.replyAfterEnd) : undefined;
    const missing = !stop.stop_hook_active && this.oneReply && this.wroteAfterEnd ? missingFileLinks([...this.replyBlocks.values()].join('\n\n'), { cwd: this.opts.cwd, home: os.homedir(), exists: (p) => fs.existsSync(p) }) : [];
    this.forgetEndTurn();
    // A turn that ended in plain text leaves the runner reading the card
    // from the prose (needs.ts, needsFromText), which drops what end_turn
    // would have carried: on 30 Oct 2026 an agent skipped it for three
    // turns running and its follow-ups never reached the done card (thread
    // 13096d04). So send it back, once: stop_hook_active says this stop
    // already follows a nudge. Not while background work it started is
    // still going, as the turn that work wakes will end it. Sub-agents
    // stop through SubagentStop, never here.
    if (!this.hasEndTurn || stop.stop_hook_active || stop.background_tasks?.length) return {};
    // One reply: end_turn without words after it leaves no reply, so the
    // agent is asked for it, once (the hook's own guard, stop_hook_active).
    if (ended && this.oneReply && !wrote) return { decision: 'block', reason: ONE_REPLY_WRITE_NUDGE };
    // ...and one whose reply links a file that isn't there is sent back,
    // once, to find it and end again: the next end_turn asks for a whole new
    // reply (rewrite), which the apps show in this one's place as after any
    // later card. Before the asking check, as only one nudge is sent: this
    // one's new end_turn can carry the question's card too.
    if (ended && missing.length) {
      this.sink.output({ kind: 'endTurnNudge', reopen: true, rewrite: true });
      return { decision: 'block', reason: missingLinksNudge(missing, Boolean(asks)) };
    }
    // ...and one whose reply closes by asking for an answer, over a card that
    // said nothing was needed, is asked for the card, once. The runner is told
    // first, so the end_turn it brings isn't refused as a repeat.
    if (ended && this.oneReply && asks) {
      this.sink.output({ kind: 'endTurnNudge', reopen: true });
      return { decision: 'block', reason: replyAsksNudge(asks) };
    }
    if (ended) return {};
    this.sink.output({ kind: 'endTurnNudge' });
    return { decision: 'block', reason: this.oneReply ? ONE_REPLY_END_TURN_NUDGE : END_TURN_NUDGE };
  }

  // A compaction between an accepted end_turn and its reply. On 5 Nov 2026
  // (thread 1b770c6a) the context filled up just as one-reply end_turn
  // answered "Now write your reply"; the summary that replaced the
  // conversation didn't say a reply was owed, so the agent went back to
  // work and never wrote the launcher plan its card asked about. Nor did
  // the Stop hook ask, as status lines written while working counted as
  // words after end_turn. SessionStart runs with source "compact" right
  // after a compaction, and what it adds is the first thing the agent reads.
  private onCompact(input: HookInput): { hookSpecificOutput?: { hookEventName: 'SessionStart'; additionalContext: string } } {
    if ((input as { source?: string }).source !== 'compact') return {};
    const additionalContext = this.oneReply && this.owedReply ? owedReplyAfterCompact(this.owedReply) : undefined;
    return additionalContext ? { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext } } : {};
  }

  private forgetEndTurn(): void {
    this.endTurnTaken = false;
    this.wroteAfterEnd = false;
    this.messageStands = false;
    this.pastEndTurn = false;
    this.endTurnCall = undefined;
    this.doneCard = false;
    this.replyAfterEnd = '';
    this.replyBlocks.clear();
  }

  private onEndTurn(input: HookInput): Record<string, never> {
    // A sub-agent's call never reaches the thread (threadbear-mcp.ts).
    if (!(input as { agent_id?: string }).agent_id) this.endTurnTaken = true;
    return {};
  }

  // Before the CLI decides on an Edit or Write's permission. A hook's
  // "ask" goes to canUseTool whatever allow rule ("Always allow", the
  // user's settings) or auto classifier would have let it through, so an
  // edit of a file that runs as code gets a card in Ask and Auto.
  // Below Full access, an edit of a patch folder (any `.threadbear`) is
  // refused outright, whatever any rule says: a trusted repo's patches load
  // as they are (code-writes.ts, inPatchFolder). The rest, from the check
  // to its result, is a window in which a link swapped under the path
  // could still land it in one, which patch trust watches for
  // (patch-exposure.ts).
  private onEditCall(input: HookInput): { hookSpecificOutput?: { hookEventName: 'PreToolUse'; permissionDecision: 'ask' | 'deny'; permissionDecisionReason: string } } {
    const call = input as { tool_name?: string; tool_use_id?: string; tool_input?: unknown; permission_mode?: string };
    if (call.tool_name === 'NotebookEdit' && this.mode !== 'full' && typeof call.tool_use_id === 'string') {
      const nb = (call.tool_input as { notebook_path?: unknown } | undefined)?.notebook_path;
      if (typeof nb === 'string' && nb && agentPaths(this.opts.cwd, nb).some((f) => inPatchFolder(f))) return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: PATCH_FOLDER_REFUSED } };
      if (typeof nb === 'string' && nb && agentPaths(this.opts.cwd, nb).some((f) => inProtectedFollowTarget(f, this.opts.cwd, this.opts.followCheckout))) return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: FOLLOW_CHECKOUT_REFUSED } };
      this.openEditWindow(call.tool_use_id);
      return {};
    }
    if (typeof call.tool_name !== 'string' || !EDIT_TOOLS.has(call.tool_name) || typeof call.tool_use_id !== 'string') return {};
    const id = call.tool_use_id;
    // Both sides on Full access: the runner's mode, and the CLI's own for
    // this call (it says, from this CLI on; one that doesn't is taken as
    // not, so nothing it writes is trusted unasked).
    const full = this.mode === 'full' && call.permission_mode === 'bypassPermissions';
    this.noteWriteMode(id, full ? 'full' : this.mode === 'full' ? 'ask' : this.mode);
    if (this.mode === 'full') return {};
    const file = this.editTarget(call.tool_input);
    const named = (call.tool_input as { file_path?: unknown } | undefined)?.file_path;
    if (typeof named === 'string' && named && agentPaths(this.opts.cwd, named).some((f) => inPatchFolder(f))) return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: PATCH_FOLDER_REFUSED } };
    if (typeof named === 'string' && named && agentPaths(this.opts.cwd, named).some((f) => inProtectedFollowTarget(f, this.opts.cwd, this.opts.followCheckout))) return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: FOLLOW_CHECKOUT_REFUSED } };
    this.openEditWindow(id);
    const kind = file ? this.runsAsCode(file) : false;
    if (!kind) return {};
    this.codeWrites.add(id);
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: codeWriteReason(kind) } };
  }

  // Below Full access, another server's MCP tool may write files: one whose input names a `.threadbear` folder is
  // refused, and the rest are each a window patch trust watches, from here
  // to the result (patch-exposure.ts). Threadbear's own tools write no
  // patch files.
  // Plan first: a call a saved rule would let through asks instead, as a
  // hook's ask comes before allow rules (Daybreak 232). Threadbear's own
  // tools are onMcpCall's.
  // onEditCall always runs (it notes each edit); a call it leaves alone
  // goes on to onPlanRule.
  private onEditOrPlanCall(input: HookInput): ReturnType<ClaudeSession['onEditCall']> {
    const edit = this.onEditCall(input);
    return edit.hookSpecificOutput ? edit : (this.onPlanRule(input) ?? this.onRuleTargets(input) ?? edit);
  }

  // Below Full access, a shell command one of the thread's saved rules
  // could answer goes ahead on it only while every word of it names what it
  // reads as, from a folder inside the thread's (ruleTargetsBound): a pull
  // that puts a link where a file or folder was makes it ask again, as a
  // hook's ask comes before allow rules (Daybreak 252).
  private onRuleTargets(input: HookInput): { hookSpecificOutput: { hookEventName: 'PreToolUse'; permissionDecision: 'ask'; permissionDecisionReason: string } } | undefined {
    if (this.mode === 'full' || input.hook_event_name !== 'PreToolUse') return undefined;
    const call = input as { tool_name?: string; tool_use_id?: unknown; tool_input?: unknown; cwd?: unknown };
    if (typeof call.tool_name !== 'string' || !SHELL_TOOLS.has(call.tool_name)) return undefined;
    const cwd = typeof call.cwd === 'string' && call.cwd ? call.cwd : this.opts.cwd;
    const id = typeof call.tool_use_id === 'string' ? call.tool_use_id : undefined;
    if (id) {
      this.shellCwds.set(id, cwd);
      while (this.shellCwds.size > 500) this.shellCwds.delete(this.shellCwds.keys().next().value!);
    }
    if (!this.savedRules.size) return undefined;
    const args = call.tool_input && typeof call.tool_input === 'object' ? (call.tool_input as Record<string, unknown>) : {};
    const name = call.tool_name;
    const covering = [...this.savedRules].filter((r) => planRuleCovers(r, name, args, true));
    if (!covering.length) return undefined;
    let real: string | undefined;
    try {
      real = fs.realpathSync.native(cwd);
    } catch {
      real = undefined;
    }
    // In the folder the rules that could cover it were allowed in.
    // Each, as the CLI may take any of them for a part of the command.
    const here = real !== undefined && covering.every((r) => this.ruleCwds.get(r)?.has(real));
    // PowerShell's words aren't a POSIX shell's: never vouched for.
    const bound: Bound = name === 'PowerShell' || typeof args.command !== 'string' ? 'unknown' : ruleTargetsBound(args.command, cwd, this.opts.cwd);
    if (bound === 'bound' && here) return undefined;
    // A link: its card is Mike's alone (no Auto reviewer, which sees only
    // the same words, no answer from an earlier card's queue, no Always
    // allow).
    if (bound === 'link' && id) {
      this.ruleHeld.add(id);
      while (this.ruleHeld.size > 500) this.ruleHeld.delete(this.ruleHeld.values().next().value!);
    }
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: bound === 'link' ? RULE_TARGETS_REASON : RULE_UNKNOWN_REASON } };
  }
  // Whether a rule for this tool could be held to Plan first by a hook of
  // this session, or only lets a tool that reads through.
  private holdable(tool: string): boolean {
    return !tool.includes('*') && (MAIN_HOOK.test(tool) || this.planOtherRe.test(tool) || PLAN_FREE_TOOLS.has(tool));
  }

  private onPlanRule(input: HookInput): { hookSpecificOutput: { hookEventName: 'PreToolUse'; permissionDecision: 'ask'; permissionDecisionReason: string } } | undefined {
    if (this.mode !== 'plan' || input.hook_event_name !== 'PreToolUse') return undefined;
    const call = input as { tool_name?: string; tool_input?: unknown };
    if (typeof call.tool_name !== 'string') return undefined;
    const args = call.tool_input && typeof call.tool_input === 'object' ? call.tool_input as Record<string, unknown> : {};
    if (planFileWrite(this.opts.account.configDir, call.tool_name, args, this.planFiles)) return undefined;
    for (const rule of this.savedRules) if (planRuleCovers(rule, call.tool_name, args)) return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: PLAN_RULES_REASON } };
    return undefined;
  }

  private onMcpCall(input: HookInput): { hookSpecificOutput: { hookEventName: 'PreToolUse'; permissionDecision: 'deny' | 'ask'; permissionDecisionReason: string } } | undefined {
    const call = input as { tool_name?: string; tool_use_id?: string; tool_input?: unknown };
    if (typeof call.tool_name !== 'string' || !call.tool_name.startsWith('mcp__')) return undefined;
    const own = call.tool_name.startsWith('mcp__threadbear__');
    if (this.mode !== 'full' && !own) {
      let text: string;
      try {
        text = JSON.stringify(call.tool_input ?? null) ?? '';
      } catch {
        text = '.threadbear';
      }
      if (/\.threadbear/i.test(text)) return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: PATCH_FOLDER_REFUSED } };
      if (typeof call.tool_use_id === 'string') this.openEditWindow(call.tool_use_id);
    }
    // Outside content reached this thread with nobody watching: a call that
    // sends or posts asks Mike first, even on Auto, as a hook's ask comes
    // before Auto's classifier and allow rules (runner/outside.ts).
    // Threadbear's own that reach other threads too (outsideAsks).
    if (this.outside && outsideAsks(call.tool_name)) {
      if (typeof call.tool_use_id === 'string') {
        this.outsideSends.add(call.tool_use_id);
        while (this.outsideSends.size > 200) this.outsideSends.delete(this.outsideSends.values().next().value!);
      }
      return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: own ? OUTSIDE_TB_REASON : OUTSIDE_SEND_REASON } };
    }
    // Plan first changes nothing without Mike: an Always allow saved for a
    // threadbear tool that changes something, before the thread went into
    // it, doesn't count there. A hook's ask comes before allow rules
    // (Daybreak 232; tool-gate.ts for the other CLIs). After the outside
    // check, whose card says why it matters more (Gemini's sixth review).
    if (own && this.mode === 'plan' && !this.deps.neverAsk?.has(call.tool_name)) return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: PLAN_RULES_REASON } };
    return undefined;
  }

  private home(): string {
    return this.opts.env?.THREADBEAR_HOME ?? defaultHome();
  }

  // Auto mode's rules (auto-mode-rules.ts) from what's protected now, and
  // as the CLI was last told them. They go out with the session's start; a
  // refresh only matters when the protected list changes while this CLI
  // runs (an account added, the owner changing the email watcher's command).
  private rulesSent: string | undefined;
  private rulesNow(): AutoModeRules {
    return autoModeRules(this.home(), { followCheckout: this.opts.followCheckout });
  }
  // Best effort, and nothing waits for it: not a tool call, not a mode
  // switch, so it's unordered against either. Kicked by a call below Full
  // access, at most once every RULES_EVERY_MS (building them reads the
  // disk), and by a switch to Auto. One send at a time; if the rules
  // changed again meanwhile, they go once it settles. A send the CLI never
  // answers stops counting after RULES_SEND_TIMEOUT_MS, so it can't hold
  // up later ones, and as it may still have reached the CLI the next kick
  // sends again. A failure is logged, and the next kick tries again.
  // Nothing goes once the session is ending.
  private rulesCheckedAt = -Infinity;
  private rulesSending: { at: number; text: string } | undefined;
  private rulesAgain = false;
  private refreshRules(now = false): void {
    if (this.exited || this.input.isEnded || this.abort.signal.aborted) return;
    const t = Date.now();
    const timing = this.deps.rulesTiming ?? { everyMs: RULES_EVERY_MS, timeoutMs: RULES_SEND_TIMEOUT_MS };
    if (!now && t - this.rulesCheckedAt < timing.everyMs) return;
    this.rulesCheckedAt = t;
    let rules: AutoModeRules;
    try {
      rules = this.rulesNow();
    } catch (e) {
      this.deps.log.warn("couldn't work out Claude's auto mode rules", { threadId: this.opts.threadId, error: e instanceof Error ? e.message : String(e) });
      return;
    }
    const text = JSON.stringify(rules);
    const out = this.rulesSending;
    if (out && t - out.at < timing.timeoutMs) {
      // Whatever goes out now has to wait for that one: again once it
      // settles, unless these are what it's sending.
      this.rulesAgain = text !== out.text;
      return;
    }
    // A send that timed out may still have reached the CLI, so the last
    // rules it took aren't known: send these whatever they are.
    if (!out && text === this.rulesSent) return;
    const attempt = { at: t, text };
    this.rulesSending = attempt;
    this.rulesAgain = false;
    this.rulesSent = undefined;
    let sent: Promise<void>;
    try {
      sent = this.q.applyFlagSettings({ autoMode: rules } as Parameters<Query['applyFlagSettings']>[0]);
    } catch (e) {
      sent = Promise.reject(e);
    }
    sent.then(
      () => {
        if (this.rulesSending === attempt) this.rulesSent = text;
      },
      (e: unknown) => this.deps.log.warn("couldn't update Claude's auto mode rules; the next call tries again", { threadId: this.opts.threadId, error: e instanceof Error ? e.message : String(e) }),
    ).finally(() => {
      if (this.rulesSending !== attempt) return;
      this.rulesSending = undefined;
      if (this.rulesAgain) {
        this.rulesAgain = false;
        this.refreshRules(true);
      }
    }).catch(() => {});
  }

  // Edit calls below Full access whose result hasn't come: each a window
  // patch trust watches (onEditCall).
  private editWindows = new Map<string, () => void>();
  private editWindowStarts = new Map<string, number>();
  private openEditWindow(id: string): void {
    if (this.editWindows.has(id)) return;
    this.editWindows.set(id, exposure().begin());
    this.editWindowStarts.set(id, Date.now());
  }
  private closeEditWindow(id: string): void {
    this.editWindows.get(id)?.();
    this.editWindows.delete(id);
    this.editWindowStarts.delete(id);
  }
  private closeEditWindows(): void {
    for (const close of this.editWindows.values()) close();
    this.editWindows.clear();
    this.editWindowStarts.clear();
  }
  private closeStaleEditWindows(): void {
    const old = Date.now() - 60 * 60_000;
    for (const [id, at] of this.editWindowStarts) if (at < old) this.closeEditWindow(id);
  }

  // On Linux and Windows the whole time the session is below Full access is
  // a window patch trust watches; on a Mac only its edit calls are
  // (patch-exposure.ts, sessionExposed).
  private platform: NodeJS.Platform = process.platform;
  private started = false;
  private sessionWindow: (() => void) | undefined;
  private syncSessionWindow(): void {
    const open = this.started && !this.exited && this.mode !== 'full' && sessionExposed(this.platform);
    if (open && !this.sessionWindow) this.sessionWindow = exposure().begin();
    else if (!open && this.sessionWindow) {
      this.sessionWindow();
      this.sessionWindow = undefined;
    }
  }

  // Below Full access: Threadbear's own refusals of a tool call naming its
  // keys or data files (secrets-guard.ts, denySecrets), on every platform.
  // Not a sandbox: a shell can spell a path in ways no pattern sees. Each
  // call also kicks a check of auto mode's rules, which it doesn't wait for
  // (refreshRules).
  private async onSecretsCall(input: HookInput): Promise<{ hookSpecificOutput: { hookEventName: 'PreToolUse'; permissionDecision: 'deny'; permissionDecisionReason: string } } | undefined> {
    if (this.mode === 'full') return undefined;
    const call = input as { tool_name?: string; tool_input?: unknown; cwd?: string };
    if (typeof call.tool_name !== 'string' || !call.tool_input || typeof call.tool_input !== 'object') return undefined;
    this.refreshRules();
    const why = denySecrets(call.tool_name, call.tool_input as Record<string, unknown>, this.home(), typeof call.cwd === 'string' ? call.cwd : undefined);
    return why ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: why } } : undefined;
  }

  // A background shell that only waits (wait-loops.ts), in every mode: Full
  // is where it's most often started, and the reason says how to wait instead.
  private onWaitLoop(input: HookInput): { hookSpecificOutput: { hookEventName: 'PreToolUse'; permissionDecision: 'deny'; permissionDecisionReason: string } } | undefined {
    const call = input as { tool_name?: string; tool_input?: unknown };
    if (typeof call.tool_name !== 'string' || !call.tool_input || typeof call.tool_input !== 'object') return undefined;
    const why = denyWaitLoop(call.tool_name, call.tool_input as Record<string, unknown>);
    return why ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: why } } : undefined;
  }

  private onQueuedCall(input: HookInput): { hookSpecificOutput: { hookEventName: 'PreToolUse'; permissionDecision: 'deny'; permissionDecisionReason: string } } | undefined {
    const id = (input as { tool_use_id?: string }).tool_use_id;
    if (typeof id !== 'string') return undefined;
    this.callChecked(id);
    if (this.queuedAnswers.get(id)?.decision !== 'deny') return undefined;
    this.queuedAnswers.delete(id);
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: QUEUED_DENIED } };
  }

  // A call past the point a card's tick could stop it (Codex review: a
  // parallel MCP call an allow rule let through, listed on a card while it
  // ran). It's no longer listed, and comes off a waiting card.
  private callChecked(id: string): void {
    this.checkedCalls.add(id);
    while (this.checkedCalls.size > 500) this.checkedCalls.delete(this.checkedCalls.values().next().value!);
    for (const card of this.waitingCards) {
      if (!card.queued.some((c) => c.itemId === id)) continue;
      card.queued = card.queued.filter((c) => c.itemId !== id);
      this.sink.output({ kind: 'approvalQueue', toolUseId: card.toolUseId, calls: card.queued });
    }
  }

  // Why a threadbear call will be refused by its server for a name in its
  // arguments (tool-args.ts): it gets no card, of its own or on another's.
  private findMisnamed(name: string, input: Record<string, unknown>): string | undefined {
    return name.startsWith('mcp__threadbear__') ? findServerArgProblem(this.threadbearServer, name.slice('mcp__threadbear__'.length), input) : undefined;
  }

  // Whether a call would come to a card in this mode, roughly (ASKS_IN_ASK).
  private wouldAsk(name: string, input: Record<string, unknown>): boolean {
    if (name === 'AskUserQuestion' || name === 'ExitPlanMode' || this.findMisnamed(name, input)) return false;
    if (this.deps.alwaysAsk?.has(name) || (this.outside && outsideAsks(name))) return true;
    if (this.deps.neverAsk?.has(name)) return false;
    if (this.mode === 'full' || this.mode === 'plan') return false;
    if (this.askEvery) return true;
    const target = EDIT_TOOLS.has(name) ? this.editTarget(input) : undefined;
    if (target !== undefined && this.runsAsCode(target)) return true;
    // Auto's classifier lets the rest through, or asks about the odd one,
    // which then gets a card of its own.
    if (this.mode === 'auto') return false;
    return ASKS_IN_ASK.has(name) || name.startsWith('mcp__');
  }

  // The calls after `toolUseId` in its reply that will ask too, as their
  // own cards would show them, leaving out any already answered or too
  // long for a card (that one is refused when it comes up).
  // `shown`: calls already on the card, left as they were listed (Codex
  // review: listing one again could change what an allow covers, after
  // the card had shown it otherwise).
  private queueAfter(toolUseId: string, grants: Map<string, QueuedGrant>, shown?: Set<string>): QueuedCall[] {
    const out: QueuedCall[] = [];
    let after = false;
    for (const [id, call] of this.openCalls) {
      if (id === toolUseId) {
        after = true;
        continue;
      }
      if (!after || shown?.has(id) || this.queuedAnswers.has(id) || this.checkedCalls.has(id) || !this.wouldAsk(call.name, call.input)) continue;
      const target = EDIT_TOOLS.has(call.name) ? this.editTarget(call.input) : undefined;
      const code: CodeWrite = target !== undefined && this.runsAsCode(target);
      const card = cardInput(call.input, cardDecisive(call.name, code));
      if (card.tooLong) continue;
      const title = toolTitle(call.name, call.input, this.opts.cwd);
      grants.set(id, { name: call.name, input: JSON.stringify(call.input), code });
      out.push({ itemId: id, name: call.name, title: code ? `${title} (${codeWriteNote(code)})` : title, input: card.input });
    }
    return out;
  }

  // The agent's own tool_use blocks as the CLI sent them, whole (a
  // tool.call's input can be cut), and the queue on a waiting card grown
  // with any that came after its call.
  private noteCalls(msg: Record<string, unknown>): void {
    if (msg.type !== 'assistant' || msg.parent_tool_use_id) return;
    const content = (msg.message as { content?: unknown } | undefined)?.content;
    if (!Array.isArray(content)) return;
    let added = false;
    for (const b of content as { type?: string; id?: unknown; name?: unknown; input?: unknown }[]) {
      if (b?.type !== 'tool_use' || typeof b.id !== 'string' || typeof b.name !== 'string' || this.openCalls.has(b.id)) continue;
      this.openCalls.set(b.id, { name: b.name, input: b.input && typeof b.input === 'object' ? (b.input as Record<string, unknown>) : {} });
      added = true;
    }
    while (this.openCalls.size > 200) this.openCalls.delete(this.openCalls.keys().next().value!);
    if (!added) return;
    for (const card of this.waitingCards) {
      // Only new calls join; the ones already shown stay as they were.
      const more = this.queueAfter(card.toolUseId, card.grants, new Set(card.queued.map((c) => c.itemId)));
      if (!more.length) continue;
      card.queued = [...card.queued, ...more];
      this.sink.output({ kind: 'approvalQueue', toolUseId: card.toolUseId, calls: card.queued });
    }
  }

  // Keeps the strictest mode a call was seen on.
  private noteWriteMode(id: string, mode: PermissionMode): void {
    const was = this.writeModes.get(id);
    this.writeModes.set(id, was && was !== 'full' ? was : mode);
    // Calls whose result never came (a turn stopped mid-call) aren't kept
    // for ever.
    while (this.writeModes.size > 500) this.writeModes.delete(this.writeModes.keys().next().value!);
    while (this.codeWrites.size > 500) this.codeWrites.delete(this.codeWrites.values().next().value!);
  }

  private editTarget(input: unknown): string | undefined {
    const file = (input as { file_path?: unknown } | undefined)?.file_path;
    return typeof file === 'string' && file ? agentPath(this.opts.cwd, file) : undefined;
  }

  private runsAsCode(file: string): CodeWrite {
    return runsAsCodeByName(file) || (this.opts.runsAsCode?.(file) ?? false);
  }

  private stderr(line: string): void {
    if (!line.trim()) return;
    this.stderrTail.push(line);
    if (this.stderrTail.length > 20) this.stderrTail.shift();
    this.deps.log.debug('cli stderr', { threadId: this.opts.threadId, line: line.slice(0, 500) });
  }

  private async pump(): Promise<void> {
    let error: Error | undefined;
    try {
      for await (const msg of this.q) {
        // A turn stopped by hand reports its result with no Stop hook, and
        // its end_turn mustn't count for the next one. Not done on send():
        // a message sent during a turn lands before the Stop that turn still
        // has coming, and that sent a turn which had called end_turn back
        // to call it (1 Nov 2026, thread cdfccbc3).
        if ((msg as { type?: string }).type === 'result') {
          // Clear before publishing the result: the runner can synchronously
          // send the next queued message from its result handler.
          if (this.speed === 'fast') {
            this.speed = 'clearing';
            try {
              await this.q.applyFlagSettings({ fastMode: null });
            } catch (error) {
              this.kill();
              throw error;
            }
            this.speed = 'ordinary';
            const state = (msg as { fast_mode_state?: string }).fast_mode_state;
            if (state === 'off' || state === 'cooldown') this.sink.output({ kind: 'event', event: { type: 'system.note', text: 'Claude reported that Fast was unavailable for this reply.' } });
          }

          this.forgetEndTurn();
          this.wake.reset();
          this.owedReply = undefined;
          this.endTurnAsks.clear();
          this.endTurnInputs.clear();
          this.openCalls.clear();
          // Not every call's window: a background subagent's may still be
          // running. Only ones open long enough to be lost.
          this.closeStaleEditWindows();
          this.checkedCalls.clear();
        }
        this.noteLifecycle(msg as Record<string, unknown>);
        this.noteCalls(msg as Record<string, unknown>);
        // One frame the normaliser can't read (a tool input of a shape it
        // didn't expect) is left out, as Codex's and ACP's readers do, rather
        // than closing the CLI and failing the turn. Not a result: the turn
        // has to end.
        let outs: ReturnType<ClaudeNormalizer['handle']>;
        try {
          outs = this.normalizer.handle(msg as Record<string, unknown>);
        } catch (e) {
          if ((msg as { type?: string }).type === 'result') throw e;
          this.deps.log.warn('claude message left out: it could not be read', { threadId: this.opts.threadId, type: String((msg as { type?: unknown }).type), error: e instanceof Error ? e.message : String(e) });
          continue;
        }
        for (let out of outs) {
          // The mode the call went through on, recorded at the call.
          if (out.kind === 'wrote') {
            const mode = this.writeModes.get(out.itemId);
            out = { ...out, ...(mode ? { mode } : {}) };
          } else if (out.kind === 'event' && out.event.type === 'tool.result') {
            this.writeModes.delete(out.event.itemId);
            this.codeWrites.delete(out.event.itemId);
            this.closeEditWindow(out.event.itemId);
            this.openCalls.delete(out.event.itemId);
            this.queuedAnswers.delete(out.event.itemId);
            this.checkedCalls.delete(out.event.itemId);
          }
          this.sink.output(out);
          // Words after end_turn's result, by the events' own order: the
          // hook that sets endTurnTaken can run before the text written
          // ahead of the call comes through.
          if (out.kind === 'event') {
            const ev = out.event;
            if (this.wake.see(ev)) this.forgetEndTurn();
            if (ev.type === 'tool.call' && ev.name === END_TURN_FULL_NAME) {
              this.endTurnCall = ev.itemId;
              this.endTurnInputs.set(ev.itemId, ev.input);
              const asks = Array.isArray(ev.input.asks) ? (ev.input.asks as { question?: unknown; action?: unknown }[]) : [];
              this.endTurnAsks.set(ev.itemId, asks.map((a) => String(a?.question ?? a?.action ?? '')).filter(Boolean));
            }
            else if (ev.type === 'tool.result' && ev.itemId === this.endTurnCall && ev.ok) {
              this.pastEndTurn = true;
              this.messageStands = endTurnMessageStands(ev);
              // Only a call that asked for its reply next: after "Stop here"
              // the words that count were written before it. A repeat that
              // only added archive or snooze ("Added: ...") changes neither
              // the card nor the reply under it (from Codex's review: one
              // took the check away, and the thread was archived with its
              // question unanswered).
              if (endTurnWantsReply(ev)) {
                this.doneCard = (needsFromTool(this.endTurnInputs.get(ev.itemId))?.needs ?? 'nothing') === 'nothing';
                this.replyAfterEnd = '';
                this.replyBlocks.clear();
              } else if (this.messageStands) this.doneCard = false;
              // Only an accepted call's own card: a refused repeat's result
              // isn't ok, and its questions never showed.
              if (endTurnWantsReply(ev)) this.owedReply = this.endTurnAsks.get(ev.itemId) ?? [];
            }
            else if (ev.type === 'assistant.text' && !ev.itemId.includes('/') && ev.text.trim()) {
              if (this.pastEndTurn) {
                this.wroteAfterEnd = true;
                this.replyAfterEnd = ev.text;
                this.replyBlocks.set(ev.itemId, ev.text);
              }
              this.owedReply = undefined;
            }
          }
          if (out.kind === 'event' && out.event.type === 'tool.call') this.markToolSeen(out.event.itemId);
        }
      }
    } catch (e) {
      error = e instanceof Error ? e : new Error(String(e));
      const tail = this.stderrTail.filter((l) => !/enterprise policy/i.test(l)).slice(-5).join('\n');
      if (tail && !error.message.includes(tail)) error = new Error(`${error.message}\n${tail}`);
    } finally {
      this.exited = true;
      this.closeEditWindows();
      this.syncSessionWindow();
      for (const ws of this.toolWaiters.values()) ws.forEach((w) => w());
      this.toolWaiters.clear();
      this.resolveExit();
      this.sink.exited(error);
    }
  }

  // A message is the agent's to read from "started" (handed over with the
  // next request to the model); "completed" and "cancelled" end it too.
  // Only "queued" leaves it waiting. A turn's result names the messages it
  // answered, for a CLI that folded several into one and reported on one.
  private noteLifecycle(msg: Record<string, unknown>): void {
    if (msg.parent_tool_use_id) return;
    // A CLI that has sent no lifecycle frame yet: its agent writing (or a
    // result) is the first sign it has started on what it was sent. One
    // that never sends them (before 2.1.310) can't say about a message it
    // queues, so those aren't held for it (Gemini's fourth review).
    if (!this.lifecycle && (msg.type === 'assistant' || msg.type === 'result')) {
      this.notStarted.clear();
      return;
    }
    if (msg.type === 'result') {
      const answered = [msg.user_message_uuid, ...(Array.isArray(msg.user_message_uuids) ? msg.user_message_uuids : [])];
      for (const id of answered) if (typeof id === 'string') this.handedOver(id);
      return;
    }
    if (msg.type !== 'command_lifecycle') return;
    this.lifecycle = true;
    if (msg.state !== 'queued' && typeof msg.command_uuid === 'string') this.handedOver(msg.command_uuid);
  }

  private handedOver(uuid: string): void {
    this.notStarted.delete(uuid);
  }

  // Sent, and the CLI hasn't started on them: a mode change reaches the
  // CLI at once, so it would start on them at the new one
  // (Session.unstarted). From the first message, before any frame says.
  unstarted(): string[] {
    return [...this.notStarted.keys()];
  }

  // Full only once the CLI acked it (setPermissionMode sets it after), so a
  // raise it refused, or one a lower overtook, never reads as Full here
  // (Session.fullNow).
  fullNow(): boolean {
    return !this.exited && this.mode === 'full';
  }

  // Whether a message was sent that the agent can't have read: the call
  // end_turn is handling was written before the CLI handed it over. Not
  // known on a CLI that sends no lifecycle frames (before 2.1.310).
  unreadMessage(): boolean {
    if (!this.lifecycle) return false;
    let unread = false;
    for (const [id, refused] of this.notStarted) {
      if (refused >= UNREAD_REFUSALS) continue;
      this.notStarted.set(id, refused + 1);
      unread = true;
    }
    return unread;
  }

  private markToolSeen(id: string): void {
    this.seenTools.add(id);
    const ws = this.toolWaiters.get(id);
    if (ws) {
      this.toolWaiters.delete(id);
      ws.forEach((w) => w());
    }
  }

  // The SDK can call canUseTool before the assistant frame carrying the
  // tool_use has come out of the message iterator. Waiting for it keeps the
  // event order tool.call -> edit.diff -> approval.requested.
  private waitForTool(id: string | undefined, ms: number): Promise<void> {
    if (!id || this.seenTools.has(id) || this.exited) return Promise.resolve();
    return new Promise((resolve) => {
      const t = setTimeout(resolve, ms);
      const list = this.toolWaiters.get(id) ?? [];
      list.push(() => {
        clearTimeout(t);
        resolve();
      });
      this.toolWaiters.set(id, list);
    });
  }

  private async canUseTool(
    name: string,
    input: Record<string, unknown>,
    o: { signal: AbortSignal; suggestions?: PermissionUpdate[]; toolUseID: string; title?: string; suppressAlwaysAllowRule?: boolean; agentID?: string; decisionReason?: string; decisionReasonType?: string },
  ): Promise<PermissionResult> {
    // A subagent's tool calls stay inside its Agent call (the normaliser
    // drops them), so there's no tool.call to wait for or point at.
    const sub = Boolean(o.agentID);
    const itemId = sub ? undefined : o.toolUseID;
    if (!sub) await this.waitForTool(o.toolUseID, 2000);
    if (name === 'AskUserQuestion') {
      const questions = normaliseQuestions(input.questions);
      const ans = await this.sink.requestQuestion({ toolUseId: itemId, questions, signal: o.signal });
      if (ans.answers) return { behavior: 'allow', updatedInput: { ...input, answers: ans.answers }, toolUseID: o.toolUseID };
      // Stop stops whoever's asking, as with a tool's card below.
      if (ans.stopped) return { behavior: 'deny', message: ans.message || 'Interrupted.', interrupt: true, toolUseID: o.toolUseID };
      return { behavior: 'deny', message: ans.message || 'The user dismissed the question without answering.', toolUseID: o.toolUseID };
    }
    // Answered on an earlier card, with the call it was queued behind.
    const ruleHeld = this.ruleHeld.delete(o.toolUseID);
    const answered = sub ? undefined : this.queuedAnswers.get(o.toolUseID);
    const shell = (name === 'Bash' || name === 'Monitor') && typeof input.command === 'string' ? { command: input.command, cwd: this.shellCwds.get(o.toolUseID) ?? this.opts.cwd } : undefined;
    // A queued shell command naming a link now (an earlier call in the reply
    // may have made it) gets a card of its own.
    if (answered && (ruleHeld || (shell && this.mode !== 'full' && this.shellLinks(shell).size))) this.queuedAnswers.delete(o.toolUseID);
    else if (answered) {
      this.queuedAnswers.delete(o.toolUseID);
      if (answered.decision === 'deny') return { behavior: 'deny', message: QUEUED_DENIED, toolUseID: o.toolUseID, decisionClassification: 'user_reject' };
      // Allowed only as it was shown (Codex review): a hook that changed
      // its input, or an earlier call that made its file run as code (and
      // so need every line shown), and it gets a card of its own.
      const file = EDIT_TOOLS.has(name) ? this.editTarget(input) : undefined;
      const codeNow = (file !== undefined && this.runsAsCode(file)) || this.codeWrites.has(o.toolUseID);
      if (answered.name === name && answered.input === JSON.stringify(input) && (!codeNow || answered.code)) {
        if (EDIT_TOOLS.has(name)) this.noteWriteMode(o.toolUseID, this.mode);
        return { behavior: 'allow', updatedInput: input, toolUseID: o.toolUseID, decisionClassification: 'user_temporary' };
      }
    }
    // Sends after outside content, a subagent's too: Mike's to answer, said
    // why, never the reviewer's, never saved as a rule, and asked even on a
    // CLI still on Full (onMcpCall; Codex's review, 3 Dec 2026).
    // By the name too, for one the hook's list let go of (Gemini's review).
    const outsideSend = this.outsideSends.delete(o.toolUseID) || (this.outside && outsideAsks(name));
    if (!outsideSend && this.deps.neverAsk?.has(name) && !this.deps.alwaysAsk?.has(name)) return { behavior: 'allow', updatedInput: input, toolUseID: o.toolUseID };
    if (!outsideSend && this.mode === 'full' && !this.deps.alwaysAsk?.has(name)) return { behavior: 'allow', updatedInput: input, toolUseID: o.toolUseID };
    const misnamed = this.findMisnamed(name, input);
    if (misnamed) return { behavior: 'deny', message: misnamed, toolUseID: o.toolUseID };
    // "Plan first": the plan goes to Mike as a plan card, and this call
    // waits on it like any approval. Approving it answers with the mode to
    // leave plan mode for (setMode below), as the CLI's own prompt does.
    const plan = name === 'ExitPlanMode' && this.mode === 'plan' && !sub;
    if (plan) this.sink.output({ kind: 'planProposed', itemId: o.toolUseID, text: typeof input.plan === 'string' ? input.plan : '' });
    // Approved outside Full access, whatever the hook saw.
    if (EDIT_TOOLS.has(name)) this.noteWriteMode(o.toolUseID, this.mode);
    // An edit that writes code Threadbear runs: asked about every time, and
    // the card says why (code-writes.ts).
    const target = EDIT_TOOLS.has(name) ? this.editTarget(input) : undefined;
    const code: CodeWrite = (target !== undefined && this.runsAsCode(target)) || this.codeWrites.has(o.toolUseID);
    // The card shows the whole command, every argument of an MCP tool (what
    // it does elsewhere is in them), and all an edit writes; one too long
    // for that is refused rather than allowed from its start (tools.ts,
    // cardDecisive and cardInput).
    const card = cardInput(input, cardDecisive(name, code));
    if (card.tooLong) return { behavior: 'deny', message: tooLongForCard(card.tooLong), toolUseID: o.toolUseID };
    if (!sub) for (const out of this.normalizer.beforeApproval(o.toolUseID, name, input)) this.sink.output(out);
    const title = toolTitle(name, input, this.opts.cwd);
    // A code write's title already says why it asks.
    const reason = outsideSend ? (name.startsWith('mcp__threadbear__') ? OUTSIDE_TB_REASON : OUTSIDE_SEND_REASON) : code ? undefined : ruleHeld ? RULE_TARGETS_REASON : askReason(o.decisionReason, o.decisionReasonType);
    // The rest of the reply's calls that will ask, on the same card.
    let waiting: WaitingCard | undefined;
    if (!sub && !plan) {
      const grants = new Map<string, QueuedGrant>();
      waiting = { toolUseId: o.toolUseID, queued: this.queueAfter(o.toolUseID, grants), grants };
      this.waitingCards.add(waiting);
    }
    // "Always allow" would defeat a tool that's meant to ask every time.
    // Nor kept in Plan first, nor for a tool no hook could hold to Plan
    // first later (planOtherMatcher is fixed when the session starts).
    const offerAlways = !plan && !code && !outsideSend && !ruleHeld && !o.suppressAlwaysAllowRule && !this.deps.alwaysAsk?.has(name) && this.mode !== 'plan' && this.holdable(name);
    // A shell command whose words weren't links when the card went up and
    // are by the answer was approved as something else (Codex's and ACP's
    // cards do the same).
    const linkedBefore = shell ? this.shellLinks(shell) : undefined;
    let ans: Awaited<ReturnType<SessionSink['requestApproval']>>;
    try {
      ans = await this.sink.requestApproval({
        ...(reason ? { reason } : {}),
        toolUseId: itemId,
        name,
        title: code ? `${title} (${codeWriteNote(code)})` : title,
        input: card.input,
        wholeInput: input,
        canAlwaysAllow: offerAlways,
        // Full access (with no hold) lets everything through but a plan and
        // the tools that always ask, so picking it answers the rest.
        ...(name !== 'ExitPlanMode' && !this.deps.alwaysAsk?.has(name) ? { fullAllows: true } : {}),
        ...(outsideSend ? { noReview: true as const, outsideHold: true as const } : ruleHeld ? { noReview: true as const } : {}),
        signal: o.signal,
        ...(waiting?.queued.length ? { queued: waiting.queued } : {}),
      });
    } finally {
      if (waiting) this.waitingCards.delete(waiting);
    }
    if (waiting && ans.queued && (ans.decision === 'allow' || ans.decision === 'allowAlways' || ans.decision === 'deny')) this.keepQueuedAnswers(waiting, ans.queued);
    // A client that offers it anyway gets this once, never a rule; nor is
    // one saved in Plan first (Daybreak 232), or wherever the card didn't
    // offer one (Gemini's sixth review).
    const decision = (code || this.mode === 'plan' || !offerAlways) && ans.decision === 'allowAlways' ? 'allow' : ans.decision;
    if ((decision === 'allow' || decision === 'allowAlways') && shell && linkedBefore && this.mode !== 'full' && [...this.shellLinks(shell)].some((w) => !linkedBefore.has(w))) {
      return { behavior: 'deny', message: LINKED_WHILE_WAITING, toolUseID: o.toolUseID };
    }
    switch (decision) {
      case 'allow':
        if (plan && ans.mode) {
          this.mode = ans.mode;
          if (ans.mode === 'auto') this.refreshRules(true);
          return {
            behavior: 'allow',
            updatedInput: input,
            updatedPermissions: [{ type: 'setMode', mode: sdkPermissionMode(ans.mode), destination: 'session' }],
            toolUseID: o.toolUseID,
            decisionClassification: 'user_temporary',
          };
        }
        return { behavior: 'allow', updatedInput: input, toolUseID: o.toolUseID, decisionClassification: 'user_temporary' };
      case 'allowAlways': {
        // Only rules a hook can hold to Plan first later (the CLI's
        // suggestions can name other tools).
        const { updates, rules } = alwaysAllow(name, o.suggestions, input, (tool) => this.holdable(tool));
        for (const r of rules) this.savedRules.add(r);
        // A shell rule keeps the folder it was allowed in (RULE_CWD_TAG).
        const ran = this.shellCwds.get(o.toolUseID) ?? this.opts.cwd;
        let where: string | undefined;
        try {
          where = fs.realpathSync.native(ran);
        } catch {
          where = undefined;
        }
        const tagged = where ? rules.filter((r) => /^(?:Bash|Monitor|PowerShell)(?:\(|$)/.test(r)).map((r) => ruleCwdEntry(r, where)) : [];
        for (const r of rules) if (where && /^(?:Bash|Monitor|PowerShell)(?:\(|$)/.test(r)) this.ruleCwds.set(r, new Set([...(this.ruleCwds.get(r) ?? []), where]));
        if (rules.length) this.sink.output({ kind: 'allowRules', rules: [...rules, ...tagged] });
        return {
          behavior: 'allow',
          updatedInput: input,
          updatedPermissions: updates,
          toolUseID: o.toolUseID,
          decisionClassification: 'user_permanent',
        };
      }
      case 'expired':
        // `interrupt` makes the CLI say "The user doesn't want to proceed"
        // and "stopped by user", whatever message goes with it, and kill a
        // subagent. So it's only for Stop: anything else closing a card isn't
        // Mike's decision, and agents repeat those words to him as if it were.
        if (ans.stopped) return { behavior: 'deny', message: ans.message || 'Interrupted.', interrupt: true, toolUseID: o.toolUseID };
        return { behavior: 'deny', message: cardClosedMessage(ans.message), toolUseID: o.toolUseID };
      default:
        return {
          behavior: 'deny',
          message: [ans.message || 'The user denied this. Ask them how to proceed.', ans.reviewer].filter(Boolean).join(' '),
          toolUseID: o.toolUseID,
          decisionClassification: 'user_reject',
        };
    }
  }

  // The words of a shell call that go through a link, from where it runs in
  // the thread's folder (none from outside it, which a rule never covers).
  private shellLinks(shell: { command: string; cwd: string }): Set<string> {
    if (this.mode === 'full') return new Set();
    if (ruleTargetsBound('true', shell.cwd, this.opts.cwd) === 'link') return new Set(['.']);
    try {
      return linkedWords(shell.command, fs.realpathSync.native(shell.cwd));
    } catch {
      return new Set();
    }
  }

  // Only for calls that were on the card: an id it never listed is ignored.
  private keepQueuedAnswers(card: WaitingCard, answers: QueuedAnswers): void {
    for (const call of card.queued) {
      const a = answers[call.itemId];
      const shown = card.grants.get(call.itemId);
      if (shown && (a === 'allow' || a === 'deny')) this.queuedAnswers.set(call.itemId, { decision: a, ...shown });
    }
  }

  send(input: UserInput): void {
    this.normalizer.sent();
    // A new message takes over from a reply owed to the last one (onCompact).
    this.owedReply = undefined;
    // Each picture where its [Picture N] marker is in the words, or before
    // them when nothing places it (pictures.ts).
    const content: Record<string, unknown>[] = placePictures(input.text, input.images).map((part) => {
      if ('text' in part) return { type: 'text', text: part.text };
      const { data, mediaType } = prepareImageForModel(part.image, this.opts.tmpDir);
      return { type: 'image', source: { type: 'base64', media_type: mediaType, data: data.toString('base64') } };
    });
    if (content.length === 0) content.push({ type: 'text', text: input.text });
    const uuid = input.id ?? crypto.randomUUID();
    // Not the agent's to read until the CLI says it has started on it. A
    // frame that never comes mustn't keep them for ever.
    this.notStarted.set(uuid, 0);
    // Far more than a turn is sent, so a restricted one still waiting isn't
    // pushed out of unstarted() by those after it (Codex's third review).
    while (this.notStarted.size > PENDING_CAP) this.handedOver(this.notStarted.keys().next().value!);
    if (input.fastOnce) this.speed = 'enabling';
    this.input.push({
      type: 'user',
      message: { role: 'user', content: content.length === 1 && content[0].type === 'text' ? input.text : (content as never) },
      parent_tool_use_id: null,
      // The SDK treats a message with no origin as unattributed; this one
      // is Mike typing in the app, so say so.
      origin: { kind: 'human' },
      // With a uuid the CLI reports command_lifecycle frames for the
      // message, which is how its own turns are told apart from this one.
      uuid,
    } as SDKUserMessage, input.fastOnce ? () => this.enableFastOnce() : undefined);
  }

  // Await the overlay before handing off the prompt. It affects only
  // this CLI. Never let a refused or interrupted change reach another send.
  private async enableFastOnce(): Promise<boolean> {
    if (this.exited || this.input.isEnded || this.abort.signal.aborted) return false;
    try {
      await this.q.applyFlagSettings({ fastMode: true });
      this.speed = 'fast';
      return !this.exited && !this.abort.signal.aborted;
    } catch {
      this.kill();
      return false;
    }
  }

  // Stop means stop: a message pushed in while the turn ran and still
  // waiting in the CLI's queue is cancelled too, or the CLI would answer
  // it as a turn of its own straight after. (The SDK's types don't name
  // the option yet; the CLI advertises it as interrupt_cancel_queued_v1.)
  async interrupt(): Promise<void> {
    if (this.exited) return;
    if (this.speed === 'enabling') return this.kill();
    await (this.q.interrupt as (opts?: { cancelQueued?: boolean }) => Promise<unknown>)({ cancelQueued: true });
  }

  async commands(): Promise<SlashCommand[]> {
    if (this.exited) return [];
    return claudeCommands(await this.q.supportedCommands(), { cwd: this.opts.cwd, configDir: this.opts.account.configDir });
  }

  // The /context breakdown. 'full' counts each row with the token-count
  // API (about a second on a warm CLI, and no model turn), so the rows
  // match what the CLI itself would say.
  async contextUsage(): Promise<Omit<ContextUsage, 'at'> | undefined> {
    if (this.exited) return undefined;
    return claudeContextUsage(await this.q.getContextUsage({ detail: 'full' }));
  }

  async setModel(model: string | undefined): Promise<void> {
    if (this.exited) return;
    await this.q.setModel(model);
  }

  // Flag settings sit above the settings files for this session only, so
  // null puts the level back to the model's own without touching Mike's
  // settings.json.
  async setEffort(effort: EffortLevel | undefined): Promise<void> {
    if (this.exited) return;
    await this.q.applyFlagSettings({ effortLevel: claudeEffort(effort) ?? null });
  }

  // Leaving Full access counts at once and coming to it only once the CLI
  // has, so between the two the stricter mode is the one in force here.
  // Only the newest switch's ending sets it: a switch to Full finishing
  // after a later one away from it would bring Full back (Codex review).
  private modeSwitch = 0;
  askBeforeEveryTool(): void {
    this.askEvery = true;
  }

  setOutside(on: boolean): void {
    this.outside = on;
  }

  async setPermissionMode(mode: PermissionMode): Promise<void> {
    if (this.exited) return;
    const n = ++this.modeSwitch;
    if (mode !== 'full') this.mode = mode;
    // Auto's rules as they are now, best effort (refreshRules).
    if (mode === 'auto') this.refreshRules(true);
    await this.q.setPermissionMode(sdkPermissionMode(mode));
    if (n === this.modeSwitch) this.mode = mode;
  }

  async end(opts: { hard?: boolean } = {}): Promise<void> {
    if (opts.hard && !this.exited) {
      this.kill();
      await this.exitPromise;
      return;
    }
    if (!this.input.isEnded) this.input.end();
    const timeout = new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), 15_000).unref());
    if ((await Promise.race([this.exitPromise, timeout])) === 'timeout') {
      this.deps.log.warn('CLI did not exit after its input ended; killing it', { threadId: this.opts.threadId });
      this.kill();
      await this.exitPromise;
    }
  }

  kill(): void {
    try {
      this.q.close();
    } catch {
      // already closed
    }
    this.abort.abort();
  }
}

// getContextUsage's answer as the protocol's ContextUsage: the rows and
// totals, without the grid, per-file and per-tool lists (about 50 KB on a
// busy login) the popover doesn't show. A row that isn't a name and a
// number is left out rather than failing the lot.
export function claudeContextUsage(r: SDKControlGetContextUsageResponse): Omit<ContextUsage, 'at'> {
  const categories: ContextUsage['categories'] = [];
  for (const c of Array.isArray(r.categories) ? r.categories : []) {
    if (typeof c?.name !== 'string' || typeof c.tokens !== 'number' || !Number.isFinite(c.tokens)) continue;
    categories.push({ ...(typeof c.id === 'string' ? { id: c.id } : {}), name: c.name, tokens: c.tokens, kind: typeof c.kind === 'string' ? c.kind : c.isDeferred ? 'deferred' : 'used' });
  }
  return {
    ...(typeof r.model === 'string' ? { model: r.model } : {}),
    totalTokens: Number(r.totalTokens) || 0,
    maxTokens: Number(r.maxTokens) || 0,
    categories,
  };
}

// The SDK's list, as the picker's. Claude Code's own are marked builtin;
// the rest are Mike's or the folder's commands and skills. Rows can share
// a name, and a builtin one is what /name runs, so that one is kept.
export function claudeCommands(
  list: { name: string; description?: string; argumentHint?: string; builtin?: boolean; aliases?: string[] }[],
  where?: { cwd: string; configDir: string },
): SlashCommand[] {
  const byName = new Map<string, SlashCommand>();
  for (const c of list) {
    if (typeof c?.name !== 'string' || !c.name) continue;
    const name = c.name.replace(/^\//, '');
    if (byName.get(name)?.source === 'cli') continue;
    const out: SlashCommand = { name, source: c.builtin ? 'cli' : 'skill' };
    const { text, scope, plugin } = c.builtin ? { text: c.description, scope: 'system', plugin: undefined } : commandScope(c.description);
    if (text) out.description = text;
    if (c.argumentHint) out.argumentHint = c.argumentHint;
    const aliases = (c.aliases ?? []).filter((a) => typeof a === 'string' && a && a !== name);
    if (aliases.length) out.aliases = aliases;
    if (scope) out.scope = scope;
    if (plugin) out.plugin = plugin;
    const file = where && (scope === 'user' || scope === 'project') ? commandFile(name, scope === 'user' ? where.configDir : path.join(where.cwd, '.claude')) : undefined;
    if (file) out.path = file;
    if (file && userOnlyFile(file)) out.userOnly = true;
    byName.set(name, out);
  }
  return [...byName.values()];
}

// The CLI says where a command came from only as a tag at the end of its
// description: "(user)", "(project)", "(claude.ai sync)", or a plugin's
// name. The tag comes off the description, as the palette says it itself.
export function commandScope(description: string | undefined): { text?: string; scope?: string; plugin?: string } {
  const m = description ? /^([\s\S]*?)\s*\(([^()]+)\)\s*$/.exec(description) : null;
  if (!m) return { text: description };
  const tag = m[2].trim();
  const text = m[1] || undefined;
  if (tag === 'user' || tag === 'project') return { text, scope: tag };
  if (/^claude\.ai/.test(tag)) return { text, scope: 'claude.ai' };
  // A plugin's commands are tagged with its name, which never has a space;
  // words in brackets that end a sentence ("(see below)") stay put.
  if (/^[\w.@-]+(:[\w.@-]+)?$/.test(tag)) return { text, scope: 'plugin', plugin: tag.replace(/^plugin:/, '') };
  return { text: description };
}

// Why the CLI is asking, for the card: Auto's safety check handing the call
// to Mike, a rule or a hook that asks. Not the mode itself, which every card
// in Ask before edits would say. David, 8 Nov 2026: a deploy's card gave no
// reason, and he couldn't tell what the check had balked at.
function askReason(reason: string | undefined, type: string | undefined): string | undefined {
  const text = typeof reason === 'string' ? reason.trim().slice(0, 1000) : '';
  if (!text || type === 'mode') return undefined;
  return type === 'classifier' ? `Auto mode's safety check couldn't clear this: ${text}` : text;
}

// A skill or command whose frontmatter says `disable-model-invocation:
// true`: the agent can't run it, so it works only at the start of a
// message, not named partway through one (claude -p, 9 Nov 2026).
function userOnlyFile(file: string): boolean {
  try {
    const yaml = frontmatter(fs.readFileSync(file, 'utf8'));
    return yaml !== undefined && /^disable-model-invocation[ \t]*:[ \t]*["']?true["']?[ \t]*(#.*)?$/m.test(yaml);
  } catch {
    return false;
  }
}

// A user or project command's file: its skill, else its command (a ":"
// in the name is a folder, as the CLI reads them).
function commandFile(name: string, base: string): string | undefined {
  const tries = [path.join(base, 'skills', name, 'SKILL.md'), path.join(base, 'commands', ...name.split(':')) + '.md'];
  return tries.find((f) => fs.existsSync(f));
}

// "Always allow" keeps the CLI's suggested allow rules for this thread
// only. Suggestions can also switch the session's permission mode (to
// acceptEdits, say) or save rules in the project's .claude folder, which
// would change more than the user agreed to and outlive the thread, so
// those are dropped and every rule is session-scoped. The runner keeps the
// rules on the thread and passes them back as allowedTools after a resume.
//
// tb gets one rule for exactly the command that was allowed, and never the
// CLI's suggested prefix (docs/protocol/connection.md, "A thread's own key"): allowing
// `tb new --ask x` shouldn't allow `tb new --full y` the next time.
export function alwaysAllow(name: string, suggestions: PermissionUpdate[] | undefined, input?: Record<string, unknown>, keep: (tool: string) => boolean = () => true): { updates: PermissionUpdate[]; rules: string[] } {
  const updates: PermissionUpdate[] = [];
  const rules: string[] = [];
  const command = name === 'Bash' && typeof input?.command === 'string' ? input.command : undefined;
  const isTb = command !== undefined && mentionsTb(command);
  for (const s of suggestions ?? []) {
    if (s.type === 'addRules' && s.behavior === 'allow' && s.rules.length) {
      const kept = (isTb ? s.rules.filter((r) => r.toolName !== 'Bash') : s.rules).filter((r) => keep(r.toolName));
      if (kept.length) {
        updates.push({ ...s, rules: kept, destination: 'session' });
        rules.push(...kept.map(ruleString));
      }
    } else if (s.type === 'addDirectories') {
      updates.push({ ...s, destination: 'session' });
    }
  }
  if (name === 'Bash') {
    // Exact, or none: a `*` in a rule is a wildcard and a newline can't go
    // in one, so that command is allowed this once, like Codex's are.
    if (isTb || rules.length === 0) {
      if (command !== undefined && !/[*\n\r]/.test(command)) {
        const rule = { toolName: 'Bash', ruleContent: command };
        updates.push({ type: 'addRules', rules: [rule], behavior: 'allow', destination: 'session' });
        rules.push(ruleString(rule));
      }
    }
    return { updates, rules };
  }
  if (rules.length === 0) {
    updates.push({ type: 'addRules', rules: [{ toolName: name }], behavior: 'allow', destination: 'session' });
    rules.push(name);
  }
  return { updates, rules };
}

// Whether a shell command runs tb anywhere in it: alone, by path, quoted, or
// behind && or a pipe.
export function mentionsTb(command: string): boolean {
  // Quotes and backslashes don't change what runs: t'b', \\tb, t\\<newline>b.
  return /(^|[\s;&|()`$=/])tb(\s|$|[;&|)`])/.test(command.replace(/\\\n/g, '').replace(/[\\'"]/g, ''));
}

// A saved "Always allow" prefix rule for tb, from before they were exact.
export function isTbPrefixRule(rule: string): boolean {
  const m = /^Bash\((.*)\)$/s.exec(rule);
  return Boolean(m && /\*/.test(m[1]) && mentionsTb(m[1].replace(/\*/g, ' ').replace(/:/g, ' ')));
}

function ruleString(r: { toolName: string; ruleContent?: string }): string {
  return r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName;
}

function normaliseQuestions(raw: unknown): Question[] {
  if (!Array.isArray(raw)) return [];
  return (raw as Record<string, unknown>[]).map((q) => {
    const out: Question = {
      question: String(q.question ?? ''),
      multiSelect: Boolean(q.multiSelect),
      options: Array.isArray(q.options)
        ? (q.options as Record<string, unknown>[]).map((o) => {
            const opt: { label: string; description?: string } = { label: String(o.label ?? '') };
            if (typeof o.description === 'string') opt.description = o.description;
            return opt;
          })
        : [],
    };
    if (typeof q.header === 'string') out.header = q.header;
    return out;
  });
}

// Codex's 'ultra' and 'persistent' have no Claude equivalent. The runner
// drops them from Claude threads with a note before they get here; this keeps
// the SDK from seeing one if it slips through.
function claudeEffort(effort: EffortLevel | undefined): Exclude<EffortLevel, 'ultra' | 'persistent'> | undefined {
  return effort === 'ultra' || effort === 'persistent' ? undefined : effort;
}
