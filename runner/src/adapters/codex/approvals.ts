// The requests Codex sends to the runner: approvals, questions, MCP
// elicitations, Threadbear tool calls and the clock. This owns the pending
// map, the decision mapping, serverRequest/resolved and the "Always allow"
// rules. Every request gets an answer: a card, a rule, or a refusal at once.
import fs from 'node:fs';
import path from 'node:path';
import { agentPaths, canonicalPath, codeWriteNote, hasNamedStream, inPatchFolder, PATCH_FOLDER_REFUSED, type CodeWrite } from '../../code-writes.ts';
import type { Question } from '../../protocol.ts';
import type { Logger } from '../../log.ts';
import { IS_WINDOWS } from '../../platform.ts';
import { cardInput, displayPath, hasProtoKey, toolTitle, tooLongForCard } from '../../tools.ts';
import type { QuestionAnswer, QuestionRequest, ToolApprovalAnswer, ToolApprovalRequest } from '../types.ts';
import type {
  ApplyPatchApprovalParams,
  CommandExecutionRequestApprovalParams,
  DynamicToolCallParams,
  DynamicToolCallResponse,
  ExecCommandApprovalParams,
  FileChangeRequestApprovalParams,
  McpServerElicitationRequestParams,
  PermissionsRequestApprovalParams,
  RequestId,
  ToolRequestUserInputParams,
} from './types.ts';
import { firstLineSafely } from '../../safe-cut.ts';
import { targetsBound } from '../../command-targets.ts';
import { choicesFor, elicitedValue } from '../elicitation.ts';

// ---- Refusals, for a request no session is there to answer

export type Reply = { result: unknown } | { error: { code: number; message: string } };

export function refusal(method: string): Reply {
  switch (method) {
    case 'item/commandExecution/requestApproval':
    case 'item/fileChange/requestApproval':
      return { result: { decision: 'cancel' } };
    case 'execCommandApproval':
    case 'applyPatchApproval':
      return { result: { decision: 'abort' } };
    case 'item/permissions/requestApproval':
      return { result: { permissions: {}, scope: 'turn' } };
    case 'mcpServer/elicitation/request':
      return { result: { action: 'decline', content: null, _meta: null } };
    default:
      return { error: { code: -32601, message: `Threadbear doesn't handle ${method} here.` } };
  }
}

// ---- "Always allow" rules

// Codex offers no acceptForSession (on luna, on sol, for subagents: always
// ["accept", {acceptWithExecpolicyAmendment}, "cancel"]), and
// acceptWithExecpolicyAmendment saves a rule that outlives the thread. So
// the runner keeps its own rules in the thread's allowRules and answers
// matching requests itself:
//   codex:fileChange                       any edit in this thread
//   codex:command:<JSON {cwd, argv}>       exactly this command in this
//                                          folder, as the card showed it
// "Always allow" never makes a rule wider than the card. Until 6 Nov 2026 it
// saved Codex's proposedExecpolicyAmendment as a prefix (codex:prefix:), so
// ["npm","exec"] from a card for `npm exec -- prettier` went on to allow
// `npm exec --package=evil`; the card never showed the prefix, and no list
// of programs that run code can be complete. Those rules, and the older
// codex:command:<JSON argv> ones with no folder, are no longer honoured:
// such a command asks again.
export const FILE_CHANGE_RULE = 'codex:fileChange';
const COMMAND_RULE = 'codex:command:';

export function commandRule(argv: string[], cwd: string): string {
  return COMMAND_RULE + JSON.stringify({ cwd, argv });
}

function ruleCommand(rule: string): { cwd: string; argv: string[] } | null {
  if (!rule.startsWith(COMMAND_RULE)) return null;
  try {
    const v = JSON.parse(rule.slice(COMMAND_RULE.length)) as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
    const { cwd, argv } = v as { cwd?: unknown; argv?: unknown };
    if (typeof cwd !== 'string' || !cwd) return null;
    if (!Array.isArray(argv) || !argv.length || !argv.every((x) => typeof x === 'string')) return null;
    return { cwd, argv };
  } catch {
    return null;
  }
}

// The programs an exact "Always allow" can cover: ones whose effect is in
// their words, reading files only as data. Anything else (a shell, an
// interpreter, a package or build launcher like `npm test`, `make` or
// `cargo run`, a test runner, a program by a path in the repo) runs code a
// repo can change after the card, so the same words run something else
// next time: the card offers no Always allow and no rule matches it.
// An allowlist, as no list of programs that run code can be complete
// (Daybreak, 7 Nov 2026: npm, pnpm, yarn and cargo were missing from the
// list this replaced). Binding a rule to a hash of package.json or a
// Makefile wouldn't cover the tests and sources those run.
//
// Not ripgrep, sort or diff: each has an option that runs a program
// (`rg --pre` and `--hostname-bin`, `sort --compress-program`, GNU diff's
// helpers), and a list of such options is the same incomplete list again
// (Codex review, 7 Nov 2026, found `rg --hostname-bin`).
const PLAIN_PROGRAMS = new Set([
  'ls', 'cat', 'head', 'tail', 'wc', 'grep', 'egrep', 'fgrep', 'pwd', 'echo', 'printf', 'date', 'which',
  'whoami', 'id', 'uname', 'stat', 'file', 'du', 'df', 'tree', 'cmp', 'comm', 'uniq', 'cut',
  'tr', 'nl', 'basename', 'dirname', 'realpath', 'readlink', 'mkdir', 'touch', 'rm', 'rmdir', 'shasum',
  'sha256sum', 'sha1sum', 'md5', 'md5sum', 'cksum', 'base64', 'xxd', 'hexdump', 'od', 'strings', 'true',
  'false', 'sw_vers', 'uptime', 'ps', 'column', 'fold', 'rev', 'tac', 'seq', 'paste', 'sleep',
]);
// Where the file that really runs must be: folders only the system writes
// to. Not Homebrew's or /usr/local: the user's account (so an edit Mike once
// allowed) can change what's in those, and a link there can lead into a repo.
const SYSTEM_DIRS = ['/bin', '/usr/bin', '/sbin', '/usr/sbin'];
const inSystemDir = (file: string): boolean => SYSTEM_DIRS.some((d) => file.startsWith(`${d}/`));

// The file a program name runs, links followed, as a shell would find it
// on PATH, or undefined when that isn't certain (a relative PATH entry
// before it, which depends on the folder). The shell Codex runs commands in
// is a login shell, so its PATH can differ from the runner's: one that puts
// a folder of the user's first is theirs to have set up.
function programFile(program: string, searchPath: string): string | undefined {
  const real = (p: string): string | undefined => {
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return fs.statSync(p).isFile() ? fs.realpathSync(p) : undefined;
    } catch {
      return undefined;
    }
  };
  if (program.includes('/')) return path.isAbsolute(program) ? real(program) : undefined;
  for (const dir of searchPath.split(':')) {
    if (!path.isAbsolute(dir)) return undefined;
    const hit = real(path.join(dir, program));
    if (hit) return hit;
  }
  return undefined;
}

// Whether an exact rule may cover this argv: a program on PLAIN_PROGRAMS
// (lower-cased, as macOS finds /bin/LS for ls) whose name leads to the
// system's own file. Read each time a rule is made and matched, so a name
// that leads elsewhere later stops matching (Codex review, 7 Nov 2026: a
// `grep` or `/usr/local/bin/ls` that's a link into the repo).
export function ruleMayCover(argv: string[], searchPath: string = process.env.PATH ?? ''): boolean {
  const program = argv[0] ?? '';
  const name = (program.split('/').pop() ?? '').toLowerCase();
  if (!PLAIN_PROGRAMS.has(name)) return false;
  const named = program.includes('/') ? `${program.slice(0, program.lastIndexOf('/'))}/${name}` : name;
  if (program.includes('/') && !inSystemDir(named)) return false;
  const file = programFile(named, searchPath);
  return file !== undefined && inSystemDir(file);
}

// Codex wraps every command as `/bin/zsh -lc '<command>'`. Returns the inner
// command, or the string as it is when it isn't wrapped.
export function unwrapShell(command: string): string {
  // Only the system's shell by its whole path: a bare `bash` is whichever
  // PATH finds, which can be the repo's (Codex review, 7 Nov 2026).
  const m = /^\s*\/(?:usr\/)?bin\/(?:zsh|bash|sh)\s+-l?c\s+([\s\S]+)$/.exec(command);
  if (!m) return command;
  const words = shellWords(m[1]);
  return words && words.length === 1 ? words[0] : command;
}

// Characters zsh does something with outside quotes: run other commands
// (; & | < > newline, backticks, $(...), =(...), <(...)), expand ($var,
// ${...}, ~user, =cmd, !history), or glob (* ? [ ] and qualifiers in
// parentheses, # ^ ~ with extendedglob), or group ({ } ( )). = and %
// count at the start of a word (=cmd, =(...), job specs), where zsh expands
// them. A command with any of them unquoted never matches a rule: when in
// doubt, ask.
const UNQUOTED_SPECIAL = new Set([...';&|<>\n`$(){}*?[]!~#^']);
const WORD_START_SPECIAL = new Set(['=', '%']);

// Splits a command into words the way a shell would, or returns null if it
// isn't one plain command made only of literal words (see UNQUOTED_SPECIAL).
// Inside double quotes $, ` and ! still expand, so they count too; inside
// single quotes nothing does.
export function shellWords(s: string): string[] | null {
  const words: string[] = [];
  let cur = '';
  let inWord = false;
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === "'") {
      const end = s.indexOf("'", i + 1);
      if (end < 0) return null;
      cur += s.slice(i + 1, end);
      inWord = true;
      i = end + 1;
      continue;
    }
    if (c === '"') {
      i++;
      let closed = false;
      while (i < s.length) {
        const d = s[i];
        if (d === '"') {
          closed = true;
          i++;
          break;
        }
        if (d === '`' || d === '$' || d === '!') return null;
        if (d === '\\' && i + 1 < s.length && '"\\'.includes(s[i + 1])) {
          cur += s[i + 1];
          i += 2;
          continue;
        }
        if (d === '\\') return null; // \$, \` and the like: refuse rather than reason about it
        cur += d;
        i++;
      }
      if (!closed) return null;
      inWord = true;
      continue;
    }
    if (c === '\\') {
      // An escaped ordinary character is fine; anything else, ask.
      if (i + 1 >= s.length || !/[A-Za-z0-9 ._\/:,+@-]/.test(s[i + 1])) return null;
      cur += s[i + 1];
      inWord = true;
      i += 2;
      continue;
    }
    if (UNQUOTED_SPECIAL.has(c) || (!inWord && WORD_START_SPECIAL.has(c))) return null;
    if (c === ' ' || c === '\t') {
      if (inWord) words.push(cur);
      cur = '';
      inWord = false;
      i++;
      continue;
    }
    if (c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f) return null;
    cur += c;
    inWord = true;
    i++;
  }
  if (inWord) words.push(cur);
  return words;
}

// The plain argv of a command approval, or null when no rule may cover it:
// not a plain command, stdin to a running command, network access, or a
// program whose words don't say what it runs (ruleMayCover).
export function plainArgv(p: CommandExecutionRequestApprovalParams): string[] | null {
  if ((p.kind ?? 'command') !== 'command') return null;
  if (p.networkApprovalContext || (Array.isArray(p.proposedNetworkPolicyAmendments) && p.proposedNetworkPolicyAmendments.length)) return null;
  if ((p as Record<string, unknown>).additionalPermissions) return null;
  if (typeof p.command !== 'string') return null;
  const argv = shellWords(unwrapShell(p.command));
  if (!argv || !argv.length || !ruleMayCover(argv)) return null;
  return argv;
}

// The rule "Always allow" makes for a command: exactly the command the card
// showed, in the folder it showed. Codex's proposedExecpolicyAmendment is
// never used, as it can be shorter than the command (see above).
// `cwd` is the folder the card shows when the request names none.
// Only while every word of it names what it reads as (targetsBound): a
// command whose file or a folder on the way to it is a link (as a pull can
// make it) gets no rule now and isn't answered by one later (Daybreak 252).
export function ruleFor(p: CommandExecutionRequestApprovalParams, cwd: string): string | null {
  const argv = plainArgv(p);
  const where = p.cwd || cwd;
  if (!argv || targetsBound(argv, where) !== 'bound') return null;
  return commandRule(argv, where);
}

export function commandAllowed(p: CommandExecutionRequestApprovalParams, rules: Iterable<string>, cwd: string): boolean {
  return ruleMatch(p, rules, cwd) === 'allowed';
}

// 'allowed' when a saved rule answers the command; 'held' when one has its
// words and folder but a word of it now goes through a link the system
// didn't make or names a file with a second name (targetsBound): its card is
// Mike's alone, never Auto's reviewer, which sees only the same words. A
// rule whose command does more than its words show ('unknown') just doesn't
// answer.
function ruleMatch(p: CommandExecutionRequestApprovalParams, rules: Iterable<string>, cwd: string): 'allowed' | 'held' | undefined {
  const argv = plainArgv(p);
  if (!argv) return undefined;
  const where = p.cwd || cwd;
  for (const r of rules) {
    const rule = ruleCommand(r);
    if (!rule || rule.cwd !== where || rule.argv.length !== argv.length || !rule.argv.every((w, i) => argv[i] === w)) continue;
    const bound = targetsBound(argv, where);
    return bound === 'bound' ? 'allowed' : bound === 'link' ? 'held' : undefined;
  }
  return undefined;
}

const RULE_HELD_NOTE = (command: string) => `An Always allow rule covers "${command}", but a file or folder it names is now a link (or has a second name), so it asks again.`;

// ---- Handling requests

export type ApprovalsDeps = {
  log: Logger;
  label: string; // the thread id, for log lines
  reply(id: RequestId, result: unknown): void;
  replyError(id: RequestId, code: number, message: string): void;
  requestApproval(req: ToolApprovalRequest): Promise<ToolApprovalAnswer>;
  requestQuestion(req: QuestionRequest): Promise<QuestionAnswer>;
  rules(): Iterable<string>;
  addRules(rules: string[]): void; // kept for the thread (an allowRules output)
  // Plan first: saved Always allow rules don't apply and none are saved,
  // so every change waits on Mike (Daybreak 232).
  planFirst?(): boolean;
  note(text: string): void; // a system.note in the thread
  cwd(): string;
  // The folder Codex is executing the given turn in (undefined if no active
  // turn matches `turnId`). Prevents mid-turn `setCwd` from shifting relative
  // patch review and code-write classification onto the next turn's folder.
  turnCwd?(turnId?: string): string | undefined;
  activeTurnCwd?(): string | undefined;
  // What the session saw of an item on item/started: the paths a fileChange
  // touches, for the card's title.
  itemPaths(itemId: string): string[] | undefined;
  // Full fileChange diffs observed on item/started (and updated by
  // item/fileChange/patchUpdated) on this thread, so Auto's card reviewer can
  // inspect the exact patch before allowing an apply_patch card.
  itemChanges?(itemId: string): TrackedFileChange | undefined;
  // In-flight MCP tool calls from item/started on this thread, so Codex's
  // mcp_tool_call approval elicitation can attach its itemId and verify its
  // full arguments.
  openMcpCalls?(server: string, tool: string): OpenMcpCall[];
  // Whether a file (absolute) is one Threadbear runs as code
  // (code-writes.ts): a patch that changes one always asks.
  runsAsCode(file: string): CodeWrite;
  callTool(params: DynamicToolCallParams, o: { fromChild: boolean; signal: AbortSignal }): Promise<DynamicToolCallResponse>;
  now(): number;
  // Whether the thread is on Full access now. Codex still asks in Full when
  // the turn started before the switch to it (its policy is fixed per turn)
  // or a subagent's thread runs on config.toml's own policy: Full answers
  // those itself, as a Claude thread on Full never asks (Ian, 13 Nov: a
  // GPT-6.1-Sol thread on Full access showed Allow and Deny for a command).
  fullAccess?(): boolean;
  // A file change below Full access that made a folder writable for the
  // rest of the session (its grantRoot) was accepted.
  grantedRoot?(): void;
};

export type TrackedFileChange = { changes: unknown[]; version: number; valid: boolean; turnId?: string };

export type OpenMcpCall = { itemId: string; server: string; tool: string; arguments: unknown };

type Pending = { method: string; abort: AbortController; mcpItemId?: string };

export class CodexApprovals {
  private deps: ApprovalsDeps;
  private pending = new Map<string, Pending>();

  constructor(deps: ApprovalsDeps) {
    this.deps = deps;
  }

  private savedRules(): Iterable<string> {
    return this.deps.planFirst?.() ? [] : this.deps.rules();
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  // Codex reports a patch's paths as written, maybe relative to the folder.
  private runsAsCode(paths: string[], baseCwd = this.deps.cwd()): CodeWrite {
    const kinds = paths.map((f) => this.deps.runsAsCode(path.resolve(baseCwd, f)));
    return kinds.includes(true) || (kinds.includes('unsure') ? 'unsure' : false);
  }

  // `fromChild`: the request came from a subagent's thread. Its card goes to
  // this session with no itemId (there's no tool row for it here).
  handle(id: RequestId, method: string, params: unknown, o: { fromChild: boolean }): void {
    const p = (params ?? {}) as Record<string, unknown>;
    switch (method) {
      case 'item/commandExecution/requestApproval':
        return this.command(id, p as CommandExecutionRequestApprovalParams, o.fromChild);
      case 'item/fileChange/requestApproval':
        return this.fileChange(id, p as FileChangeRequestApprovalParams, o.fromChild);
      case 'item/permissions/requestApproval':
        return this.permissions(id, p as PermissionsRequestApprovalParams, o.fromChild);
      case 'item/tool/requestUserInput':
        return this.userInput(id, p as ToolRequestUserInputParams, o.fromChild);
      case 'mcpServer/elicitation/request':
        return this.elicitation(id, p as McpServerElicitationRequestParams, o.fromChild);
      case 'item/tool/call':
        return this.toolCall(id, p as DynamicToolCallParams, o.fromChild);
      case 'execCommandApproval':
        return this.legacyCommand(id, p as ExecCommandApprovalParams, o.fromChild);
      case 'applyPatchApproval':
        return this.legacyPatch(id, p as ApplyPatchApprovalParams, o.fromChild);
      case 'currentTime/read':
        return this.deps.reply(id, { currentTimeAt: Math.floor(this.deps.now() / 1000) });
      default:
        this.deps.log.info('refused an unknown codex request', { threadId: this.deps.label, method });
        return this.deps.replyError(id, -32601, `Threadbear doesn't handle ${method}.`);
    }
  }

  // serverRequest/resolved arrives for every request, including the ones
  // we've just answered (under 1 ms after our reply). The pending entry is
  // dropped when we reply, so only a request still waiting on Mike is
  // expired here: Codex settled it itself (an interrupt, a non-blocking
  // question that timed out).
  resolved(requestId: RequestId): void {
    const key = String(requestId);
    const p = this.pending.get(key);
    if (!p) return;
    this.pending.delete(key);
    p.abort.abort();
  }

  // The session is ending: every open card expires and nothing is replied.
  cancelAll(): void {
    for (const p of this.pending.values()) p.abort.abort();
    this.pending.clear();
  }

  private open(id: RequestId, method: string, mcpItemId?: string): Pending {
    const p: Pending = { method, abort: new AbortController(), ...(mcpItemId ? { mcpItemId } : {}) };
    this.pending.set(String(id), p);
    return p;
  }

  // Sends the reply unless Codex has already resolved the request itself.
  private settle(id: RequestId, result: unknown): void {
    const key = String(id);
    if (!this.pending.has(key)) return;
    this.pending.delete(key);
    this.deps.reply(id, result);
  }

  // Every card here is one Full access answers itself (fullAccess), so a
  // switch to Full while it shows allows it (ToolApprovalRequest.fullAllows).
  private ask(id: RequestId, method: string, req: Omit<ToolApprovalRequest, 'signal'>, answer: (a: ToolApprovalAnswer) => unknown, mcpItemId?: string): void {
    const p = this.open(id, method, mcpItemId);
    void this.deps
      .requestApproval({ ...req, signal: p.abort.signal, fullAllows: true })
      .catch((e: unknown): ToolApprovalAnswer => {
        this.deps.log.warn('approval request failed', { threadId: this.deps.label, method, error: String(e) });
        return { decision: 'expired' };
      })
      .then((a) => this.settle(id, answer(a)));
  }

  // A request whose card couldn't show all of what it allows (cardInput):
  // refused at once, and the thread says why.
  private tooLong(id: RequestId, where: string, refusal: unknown): void {
    this.deps.note(tooLongForCard(where));
    this.deps.reply(id, refusal);
  }

  private command(id: RequestId, p: CommandExecutionRequestApprovalParams, fromChild: boolean): void {
    const raw = typeof p.command === 'string' ? p.command : '';
    const inner = raw ? unwrapShell(raw) : (p.commandActions?.[0]?.command ?? '');
    const network = p.networkApprovalContext;
    const stdin = (p.kind ?? 'command') === 'writeStdin';
    const baseCwd = this.deps.cwd();
    const rawCwd = p.cwd || baseCwd;
    const resolvedCwd = resolveCommandCwd(rawCwd, baseCwd);
    const where = resolvedCwd ?? rawCwd;
    const withWhere = { ...p, cwd: where };
    if (this.deps.fullAccess?.()) {
      this.deps.reply(id, { decision: 'accept' });
      return;
    }
    const rule = stdin || network ? null : ruleFor(withWhere, where);
    const match = stdin || network ? undefined : ruleMatch(withWhere, this.savedRules(), where);
    if (match === 'allowed') {
      this.deps.reply(id, { decision: 'accept' });
      return;
    }
    const held = match === 'held';
    if (held) this.deps.note(RULE_HELD_NOTE(firstLine(inner, 80)));
    let title = firstLine(inner) || 'Run a command';
    if (stdin) title = `Send input to a running command${inner ? `: ${firstLine(inner)}` : ''}`;
    else if (network) title = `Allow network access to ${network.host}${inner ? ` for ${firstLine(inner)}` : ''}`;
    const extraPerms = (p as Record<string, unknown>).additionalPermissions;
    const input: Record<string, unknown> = { command: inner, cwd: where };
    if (resolvedCwd && resolvedCwd !== rawCwd) input['cwd as given'] = rawCwd;
    if (p.reason) input.reason = p.reason;
    if (network) input.network = network;
    if (extraPerms) input.additionalPermissions = extraPerms;
    const card = cardInput(input, ['command', 'cwd', 'cwd as given', 'network', 'additionalPermissions']);
    if (card.tooLong) return this.tooLong(id, card.tooLong, { decision: 'decline' });
    // writeStdin hides the bytes sent, a missing command string omits what runs,
    // an unresolvable/ambiguous cwd hides where it runs, and any extra
    // permissions field widens the grant past this one command.
    const opaque = held || (p.kind ?? 'command') !== 'command' || !raw.trim() || !resolvedCwd || Boolean((p as Record<string, unknown>).additionalPermissions);
    this.ask(
      id,
      'item/commandExecution/requestApproval',
      { toolUseId: fromChild ? undefined : p.itemId, name: 'shell', title, input: card.input, wholeInput: input, ...(opaque ? { noReview: true as const } : {}), canAlwaysAllow: Boolean(rule) && !this.deps.planFirst?.() },
      (a) => {
        const allow = a.decision === 'allow' || a.decision === 'allowAlways';
        if (allow && resolveCommandCwd(rawCwd, baseCwd) !== resolvedCwd) {
          this.deps.note(`The folder for "${firstLine(inner, 80) || 'this command'}" changed while it waited for an answer, so it wasn't run. The agent can ask again.`);
          return { decision: 'decline' };
        }
        // A word that named a plain file when the card showed it and is a
        // link now: what was allowed isn't what would run (Daybreak 252).
        if (allow && rule && !this.deps.fullAccess?.() && !ruleFor(withWhere, where)) {
          this.deps.note(`A file or folder "${firstLine(inner, 80) || 'this command'}" names changed while it waited for an answer, so it wasn't run. The agent can ask again.`);
          return { decision: 'decline' };
        }
        if (a.decision === 'allowAlways' && rule && !this.deps.planFirst?.()) this.deps.addRules([rule]);
        return { decision: commandDecision(a) };
      },
    );
  }

  private fileChange(id: RequestId, p: FileChangeRequestApprovalParams, fromChild: boolean): void {
    const tracked = !fromChild && p.itemId ? this.deps.itemChanges?.(p.itemId) : undefined;
    const turnMismatch = Boolean(tracked && (!p.turnId || !tracked.turnId || tracked.turnId !== p.turnId));
    const invalidated = Boolean(tracked && (!tracked.valid || turnMismatch));
    const known = !fromChild && !invalidated && p.itemId ? this.deps.itemPaths(p.itemId) : undefined;
    const paths = known ?? [];
    const boundCwd = this.deps.turnCwd ? this.deps.turnCwd(p.turnId) : this.deps.cwd();
    const baseCwd = boundCwd ?? this.deps.cwd();
    const classify = (): CodeWrite => {
      if (!boundCwd && paths.some((f) => !path.isAbsolute(f))) return 'unsure';
      return this.runsAsCode(paths, baseCwd);
    };
    // A patch folder (any `.threadbear`) is Full access's alone to write: a
    // trusted repo's patches load as they are (code-writes.ts).
    if (!this.deps.fullAccess?.() && [...paths, ...(p.grantRoot ? [p.grantRoot] : [])].some((f) => agentPaths(baseCwd, f).some((g) => inPatchFolder(g)))) {
      this.deps.note(PATCH_FOLDER_REFUSED);
      this.deps.reply(id, { decision: 'decline' });
      return;
    }
    const inFolder = !fromChild && !p.grantRoot && !invalidated && Boolean(known?.length) && Boolean(inFolderPatch(paths, boundCwd));
    // A patch to a file that runs as code asks every time, past an "Always
    // allow", as does one outside the turn's folder or whose files weren't seen
    // or were invalidated (code-writes.ts).
    const code = classify();
    if (this.deps.fullAccess?.() || (!code && inFolder && hasRule(this.savedRules(), FILE_CHANGE_RULE))) {
      this.deps.reply(id, { decision: 'accept' });
      return;
    }
    const input: Record<string, unknown> = { paths };
    if (p.reason) input.reason = p.reason;
    if (p.grantRoot) input.grantRoot = p.grantRoot;
    const title = editTitle(paths, baseCwd);
    const reviewed = boundCwd && !invalidated ? reviewableFileChange(tracked, known, boundCwd, p, fromChild) : undefined;
    const askedVersion = tracked?.version;
    const askedValid = Boolean(tracked?.valid && !turnMismatch);
    const askedChangesJson = tracked ? JSON.stringify(tracked.changes) : undefined;
    // For reviewed patches, initial safety + canonical destinations + lstat identity
    // were captured atomically in `reviewed.checks`. For manual/noReview cards with
    // known paths, still snapshot `patchPlaces` so symlink swaps while waiting decline.
    const askedManualPlaces = !reviewed && boundCwd && paths.length ? patchPlaces(paths, boundCwd) : undefined;
    const askedCodeRank = codeRank(code);
    this.ask(
      id,
      'item/fileChange/requestApproval',
      // When item/started delivered the full, verified, in-folder diff (no
      // grantRoot, symlinks, hard links or subagent ambiguity), hand wholeInput
      // to Auto's card reviewer; otherwise fail closed with noReview: true.
      {
        toolUseId: fromChild ? undefined : p.itemId,
        name: 'apply_patch',
        title: code ? `${title} (${codeWriteNote(code)})` : title,
        input,
        ...(reviewed ? { wholeInput: reviewed.wholeInput } : { noReview: true as const }),
        canAlwaysAllow: !code && inFolder && !this.deps.planFirst?.(),
      },
      (a) => {
        const allow = a.decision === 'allow' || a.decision === 'allowAlways';
        const fullAllow = Boolean(this.deps.fullAccess?.()) && a.decision === 'allow';
        const codeNow = classify();
        if (allow && !fullAllow) {
          const trackedNow = !fromChild && p.itemId ? this.deps.itemChanges?.(p.itemId) : undefined;
          const patchChanged =
            tracked !== undefined
              ? !trackedNow || (askedValid && !trackedNow.valid) || trackedNow.version !== askedVersion || JSON.stringify(trackedNow.changes) !== askedChangesJson
              : trackedNow !== undefined;
          const reviewedPlacesChanged = reviewed !== undefined && boundCwd !== undefined && !reviewedPlacesUnchanged(reviewed, boundCwd);
          const manualPlacesChanged = askedManualPlaces !== undefined && boundCwd !== undefined && patchPlaces(paths, boundCwd) !== askedManualPlaces;
          if (patchChanged || reviewedPlacesChanged || manualPlacesChanged || codeRank(codeNow) > askedCodeRank) {
            this.deps.note(`"${firstLine(title, 80)}" changed while it waited for an answer (what it edits, or where its files are), so it wasn't applied. The agent can ask again.`);
            return { decision: 'decline' };
          }
        }
        if (a.decision === 'allowAlways' && !code && !codeNow && inFolder && !this.deps.planFirst?.()) this.deps.addRules([FILE_CHANGE_RULE]);
        const decision = commandDecision(a);
        if (decision === 'accept' && p.grantRoot && !this.deps.fullAccess?.()) this.deps.grantedRoot?.();
        return { decision };
      },
    );
  }

  private permissions(id: RequestId, p: PermissionsRequestApprovalParams, fromChild: boolean): void {
    const requested: Record<string, unknown> = {};
    if (p.permissions?.network) requested.network = p.permissions.network;
    if (p.permissions?.fileSystem) requested.fileSystem = p.permissions.fileSystem;
    if (this.deps.fullAccess?.()) {
      this.deps.reply(id, { permissions: requested, scope: 'turn' });
      return;
    }
    const card = cardInput({ permissions: requested, cwd: p.cwd, reason: p.reason }, ['permissions', 'cwd']);
    if (card.tooLong) return this.tooLong(id, card.tooLong, { permissions: {}, scope: 'turn' });
    this.ask(
      id,
      'item/permissions/requestApproval',
      {
        toolUseId: fromChild ? undefined : p.itemId,
        name: 'permissions',
        title: firstLine(p.reason ?? '') || 'Allow extra permissions',
        input: card.input,
        // More filesystem or network access than the thread's sandbox gives
        // is raising access, which outside Full is one call's OK (SECURITY.md):
        // never "Always allow", and never the session scope that would hand
        // it to every later command in the thread (Daybreak, 7 Nov 2026).
        // A client that sends allowAlways anyway gets the one turn.
        // Turn-scoped permissions still last past one call, so never reviewed.
        noReview: true,
        canAlwaysAllow: false,
      },
      (a) => (a.decision === 'allow' || a.decision === 'allowAlways' ? { permissions: requested, scope: 'turn' } : { permissions: {}, scope: 'turn' }),
    );
  }

  private userInput(id: RequestId, p: ToolRequestUserInputParams, fromChild: boolean): void {
    const all = Array.isArray(p.questions) ? p.questions : [];
    const secret = all.filter((q) => q?.isSecret);
    for (const q of secret) this.deps.note(`Codex asked for something secret (${q.header || q.question}). It was declined, as the answer would go to Codex itself; the agent's ask_secret keeps it in a private file instead.`);
    const asked = all.filter((q) => q && !q.isSecret);
    if (!asked.length) {
      this.deps.reply(id, { answers: {} });
      return;
    }
    const questions: Question[] = asked.map((q) => {
      const out: Question = {
        question: q.question || q.header || 'Codex has a question',
        multiSelect: false,
        options: (q.options ?? []).map((o) => (o.description ? { label: o.label, description: o.description } : { label: o.label })),
      };
      if (q.header) out.header = q.header;
      return out;
    });
    const pending = this.open(id, 'item/tool/requestUserInput');
    void this.deps
      .requestQuestion({ toolUseId: fromChild ? undefined : p.itemId, questions, signal: pending.abort.signal })
      .catch((): QuestionAnswer => ({ answers: null }))
      .then((a) => {
        const answers: Record<string, { answers: string[] }> = {};
        if (a.answers) {
          asked.forEach((q, i) => {
            const v = a.answers![questions[i].question];
            if (typeof v === 'string' && v) answers[q.id] = { answers: [v] };
          });
        }
        this.settle(id, { answers });
      });
  }

  private elicitation(id: RequestId, p: McpServerElicitationRequestParams, fromChild: boolean): void {
    // Codex tunnels MCP tool-call permission prompts through form-mode
    // mcpServer/elicitation/request with an empty schema and privileged
    // _meta.codex_approval_kind === 'mcp_tool_call' (which Codex strips from
    // forwarded external MCP server elicitations). Route those through
    // requestApproval so Full access and Auto's card reviewer see them, while
    // genuine MCP form/URL elicitations stay on requestQuestion.
    const approvalMeta = mcpToolApprovalMeta(p);
    if (approvalMeta) return this.mcpToolApproval(id, p, approvalMeta, fromChild);
    const server = p.serverName || 'An MCP server';
    if (p.mode !== 'form') {
      const what = p.mode === 'url' && p.url ? `to open ${p.url}` : `for input Threadbear can't show (${p.mode})`;
      this.deps.note(`${server} asked ${what}${p.message ? `: ${firstLine(p.message)}` : ''}. Threadbear declined it.`);
      this.deps.reply(id, { action: 'decline', content: null, _meta: null });
      return;
    }
    const props = Object.entries(p.requestedSchema?.properties ?? {});
    const message = p.message || `${server} needs an answer`;
    const fields = props.map(([key, prop]) => ({ key, prop, choices: choicesFor(prop) }));
    const questions: Question[] = fields.length
      ? fields.map(({ key, prop, choices }, i) => {
          const label = prop.title || key;
          const detail = prop.description && prop.description !== label ? `${label}: ${prop.description}` : label;
          return {
            question: i === 0 ? `${message}\n\n${detail}` : detail,
            header: label.slice(0, 30),
            multiSelect: false,
            options: choices.map((c) => ({ label: c.label })),
          };
        })
      : [{ question: message, header: server.slice(0, 30), multiSelect: false, options: [{ label: 'Accept' }, { label: 'Decline' }] }];
    const pending = this.open(id, 'mcpServer/elicitation/request');
    void this.deps
      .requestQuestion({ questions, signal: pending.abort.signal })
      .catch((): QuestionAnswer => ({ answers: null }))
      .then((a) => {
        if (!a.answers) return this.settle(id, { action: 'decline', content: null, _meta: null });
        if (!fields.length) {
          const accept = a.answers[questions[0].question] === 'Accept';
          return this.settle(id, accept ? { action: 'accept', content: {}, _meta: null } : { action: 'decline', content: null, _meta: null });
        }
        const content: Record<string, unknown> = {};
        fields.forEach(({ key, prop, choices }, i) => {
          const v = a.answers![questions[i].question];
          if (typeof v !== 'string' || v === '') return;
          content[key] = elicitedValue(v, prop, choices);
        });
        this.settle(id, { action: 'accept', content, _meta: null });
      });
  }

  private mcpToolApproval(id: RequestId, p: McpServerElicitationRequestParams, meta: Record<string, unknown>, fromChild: boolean): void {
    const server = typeof p.serverName === 'string' ? p.serverName.trim() : '';
    const tool = typeof meta.tool_name === 'string' ? meta.tool_name.trim() : '';
    const hasIdentity = Boolean(server && tool);
    // Keep the mcp__ prefix even when identity is missing so cardDecisive and
    // remoteCardShowsAll treat it as an MCP tool (macOnly when opaque).
    const name = hasIdentity ? `mcp__${server}__${tool}` : 'mcp__unknown__tool';

    const hasMetaParams = Object.hasOwn(meta, 'tool_params');
    const metaParams = hasMetaParams ? meta.tool_params : undefined;
    const metaParamsObj = isPlainObject(metaParams) ? metaParams : undefined;

    const claimed = new Set<string>();
    for (const pending of this.pending.values()) if (pending.mcpItemId) claimed.add(pending.mcpItemId);
    const open = !fromChild && hasIdentity ? (this.deps.openMcpCalls?.(server, tool) ?? []).filter((c) => !claimed.has(c.itemId)) : [];
    const callObject = (args: unknown): Record<string, unknown> | undefined => (args === null || args === undefined ? {} : isPlainObject(args) ? args : undefined);

    let toolUseId: string | undefined;
    let rawInput: Record<string, unknown> | undefined;
    let opaque = !hasIdentity;

    if (open.length === 1) {
      const call = open[0];
      const callObj = callObject(call.arguments);
      if (hasMetaParams) {
        if (metaParamsObj && callObj && sameJson(metaParamsObj, callObj)) {
          toolUseId = call.itemId;
          rawInput = callObj;
        } else if (metaParams === null && callObj && Object.keys(callObj).length === 0) {
          toolUseId = call.itemId;
          rawInput = {};
        } else {
          opaque = true;
        }
      } else if (callObj !== undefined) {
        toolUseId = call.itemId;
        rawInput = callObj;
      } else {
        toolUseId = call.itemId;
        opaque = true;
      }
    } else if (open.length > 1) {
      if (metaParamsObj) {
        const matched = open.filter((c) => {
          const o = callObject(c.arguments);
          return o !== undefined && sameJson(o, metaParamsObj);
        });
        if (matched.length >= 1) {
          toolUseId = matched[0].itemId;
          rawInput = metaParamsObj;
        } else {
          opaque = true;
        }
      } else if (hasMetaParams && metaParams === null) {
        const matched = open.filter((c) => {
          const o = callObject(c.arguments);
          return o !== undefined && Object.keys(o).length === 0;
        });
        if (matched.length >= 1) {
          toolUseId = matched[0].itemId;
          rawInput = {};
        } else {
          opaque = true;
        }
      } else if (!hasMetaParams && open.every((c) => {
        const o = callObject(c.arguments);
        return o !== undefined && Object.keys(o).length === 0;
      })) {
        toolUseId = open[0].itemId;
        rawInput = {};
      } else {
        opaque = true;
      }
    } else if (metaParamsObj) {
      rawInput = metaParamsObj;
    } else {
      opaque = true;
    }

    if (this.deps.fullAccess?.()) {
      this.deps.reply(id, { action: 'accept', content: {}, _meta: null });
      return;
    }

    // Never leave `arguments` null/undefined/empty on an opaque card: remoteCardShowsAll
    // drops nullish values (and empty strings for mcp__threadbear__), which would leave
    // only `note` and allow the phone to approve a call whose real arguments are hidden.
    const opaqueArguments =
      metaParamsObj !== undefined
        ? metaParamsObj
        : hasMetaParams && metaParams !== undefined && metaParams !== null && metaParams !== ''
          ? metaParams
          : hasMetaParams && metaParams === null
            ? 'null (unverified)'
            : hasMetaParams && metaParams === ''
              ? '"" (unverified)'
              : 'unavailable';
    const cardData: Record<string, unknown> = opaque
      ? {
          arguments: opaqueArguments,
          note: p.message ? `${p.message} (tool arguments could not be verified in full)` : 'Tool arguments could not be verified in full.',
        }
      : rawInput!;
    const card = cardInput(cardData, 'all');
    if (card.tooLong) return this.tooLong(id, card.tooLong, { action: 'decline', content: null, _meta: null });
    const title = hasIdentity ? toolTitle(name, rawInput ?? {}, this.deps.cwd()) : firstLine(p.message || `${server || 'An MCP server'}: run a tool`);
    this.ask(
      id,
      'mcpServer/elicitation/request',
      {
        toolUseId,
        name,
        title,
        input: card.input,
        wholeInput: cardData,
        ...(p.message ? { reason: p.message } : {}),
        ...(opaque ? { noReview: true as const } : {}),
        // Never persist MCP tool approvals into Codex's session or config.toml
        // (rules outlive mode switches / threads and are wider than the card).
        canAlwaysAllow: false,
      },
      (a) => {
        if (a.decision === 'allow' || a.decision === 'allowAlways') return { action: 'accept', content: {}, _meta: null };
        if (a.decision === 'expired') return { action: 'cancel', content: null, _meta: null };
        return { action: 'decline', content: null, _meta: null };
      },
      toolUseId,
    );
  }

  private toolCall(id: RequestId, p: DynamicToolCallParams, fromChild: boolean): void {
    const pending = this.open(id, 'item/tool/call');
    void this.deps
      .callTool(p, { fromChild, signal: pending.abort.signal })
      .catch((e: unknown): DynamicToolCallResponse => ({ contentItems: [{ type: 'inputText', text: (e as Error)?.message ?? String(e) }], success: false }))
      .then((r) => this.settle(id, r));
  }

  private legacyCommand(id: RequestId, p: ExecCommandApprovalParams, fromChild: boolean): void {
    // Treated like the v2 request, with the legacy decision names.
    const rawArgv = Array.isArray(p.command) ? p.command : [];
    const allStrings = rawArgv.every((x) => typeof x === 'string');
    const argv = rawArgv.filter((x): x is string => typeof x === 'string');
    const baseCwd = this.deps.cwd();
    const rawCwd = p.cwd || baseCwd;
    const resolvedCwd = resolveCommandCwd(rawCwd, baseCwd);
    const where = resolvedCwd ?? rawCwd;
    const asV2: CommandExecutionRequestApprovalParams = {
      kind: 'command',
      threadId: p.conversationId,
      turnId: '',
      itemId: p.callId,
      // Only the system's shell comes off, as unwrapShell has it: a repo's own
      // `bin/bash`, or a bare `bash` PATH might find there, is the program
      // being run (Codex review, 7 Nov 2026).
      command: argv.length === 3 && /^\/(?:usr\/)?bin\/(?:zsh|bash|sh)$/.test(argv[0]) && /^-l?c$/.test(argv[1]) ? argv[2] : argv.map(quoteWord).join(' '),
      cwd: where,
      reason: p.reason,
    };
    if (this.deps.fullAccess?.()) {
      this.deps.reply(id, { decision: 'approved' });
      return;
    }
    const match = ruleMatch(asV2, this.savedRules(), where);
    if (match === 'allowed') {
      this.deps.reply(id, { decision: 'approved' });
      return;
    }
    const held = match === 'held';
    if (held) this.deps.note(RULE_HELD_NOTE(firstLine(asV2.command ?? '', 80)));
    const rule = ruleFor(asV2, where);
    const input: Record<string, unknown> = { command: asV2.command, cwd: where };
    if (resolvedCwd && resolvedCwd !== rawCwd) input['cwd as given'] = rawCwd;
    if (p.reason) input.reason = p.reason;
    const card = cardInput(input, ['command', 'cwd', 'cwd as given']);
    if (card.tooLong) return this.tooLong(id, card.tooLong, { decision: 'abort' });
    const opaque = held || !allStrings || argv.length === 0 || !(asV2.command ?? '').trim() || !resolvedCwd;
    this.ask(
      id,
      'execCommandApproval',
      { toolUseId: fromChild ? undefined : p.callId, name: 'shell', title: firstLine(asV2.command ?? '') || 'Run a command', input: card.input, wholeInput: input, ...(opaque ? { noReview: true as const } : {}), canAlwaysAllow: Boolean(rule) && !this.deps.planFirst?.() },
      (a) => {
        const allow = a.decision === 'allow' || a.decision === 'allowAlways';
        if (allow && resolveCommandCwd(rawCwd, baseCwd) !== resolvedCwd) {
          this.deps.note(`The folder for "${firstLine(asV2.command ?? '', 80) || 'this command'}" changed while it waited for an answer, so it wasn't run. The agent can ask again.`);
          return { decision: { denied: { rejection: 'The folder changed while waiting for approval.' } } };
        }
        if (allow && rule && !this.deps.fullAccess?.() && !ruleFor(asV2, where)) {
          this.deps.note(`A file or folder "${firstLine(asV2.command ?? '', 80) || 'this command'}" names changed while it waited for an answer, so it wasn't run. The agent can ask again.`);
          return { decision: { denied: { rejection: 'A file or folder the command names changed while waiting for approval.' } } };
        }
        if (a.decision === 'allowAlways' && rule && !this.deps.planFirst?.()) this.deps.addRules([rule]);
        return { decision: legacyDecision(a) };
      },
    );
  }

  private legacyPatch(id: RequestId, p: ApplyPatchApprovalParams, fromChild: boolean): void {
    // Each file and, for a rename, where it goes (`move_path`).
    const changes = Object.entries(p.fileChanges ?? {});
    const paths = changes.map(([f]) => f);
    const moves = changes.flatMap(([, c]) => [(c as { move_path?: unknown })?.move_path, (c as { kind?: { move_path?: unknown } })?.kind?.move_path]).filter((x): x is string => typeof x === 'string' && x !== '');
    const allPaths = [...paths, ...moves];
    const boundCwd = this.deps.activeTurnCwd ? this.deps.activeTurnCwd() : this.deps.cwd();
    const baseCwd = boundCwd ?? this.deps.cwd();
    const classify = (): CodeWrite => {
      if (!boundCwd && allPaths.some((f) => !path.isAbsolute(f))) return 'unsure';
      return this.runsAsCode(allPaths, baseCwd);
    };
    if (!this.deps.fullAccess?.() && allPaths.some((f) => agentPaths(baseCwd, f).some((g) => inPatchFolder(g)))) {
      this.deps.note(PATCH_FOLDER_REFUSED);
      this.deps.reply(id, { decision: { denied: { rejection: PATCH_FOLDER_REFUSED } } });
      return;
    }
    const code = classify();
    const inFolder = !fromChild && allPaths.length > 0 && Boolean(inFolderPatch(allPaths, boundCwd));
    if (this.deps.fullAccess?.() || (!code && inFolder && hasRule(this.savedRules(), FILE_CHANGE_RULE))) {
      this.deps.reply(id, { decision: 'approved' });
      return;
    }
    // Where a rename goes is part of what Allow allows, as the newer
    // fileChange's paths already are (adapter.ts itemPaths): a rename names
    // two files, so the phone can't show it all (Codex review, 9 Nov 2026).
    const input: Record<string, unknown> = { paths: allPaths };
    if (p.reason) input.reason = p.reason;
    const title = editTitle(paths, baseCwd);
    const askedPlaces = boundCwd && allPaths.length ? patchPlaces(allPaths, boundCwd) : undefined;
    const askedCodeRank = codeRank(code);
    this.ask(
      id,
      'applyPatchApproval',
      { toolUseId: fromChild ? undefined : p.callId, name: 'apply_patch', title: code ? `${title} (${codeWriteNote(code)})` : title, input, noReview: true, canAlwaysAllow: !code && inFolder && !this.deps.planFirst?.() },
      (a) => {
        const allow = a.decision === 'allow' || a.decision === 'allowAlways';
        const fullAllow = Boolean(this.deps.fullAccess?.()) && a.decision === 'allow';
        const codeNow = classify();
        if (allow && !fullAllow) {
          const placesChanged = askedPlaces !== undefined && boundCwd !== undefined && patchPlaces(allPaths, boundCwd) !== askedPlaces;
          if (placesChanged || codeRank(codeNow) > askedCodeRank) {
            this.deps.note(`"${firstLine(title, 80)}" changed while it waited for an answer (what it edits, or where its files are), so it wasn't applied. The agent can ask again.`);
            return { decision: { denied: { rejection: 'The patch targets changed while waiting for approval.' } } };
          }
        }
        if (a.decision === 'allowAlways' && !code && !codeNow && inFolder && !this.deps.planFirst?.()) this.deps.addRules([FILE_CHANGE_RULE]);
        return { decision: legacyDecision(a) };
      },
    );
  }
}

// Never acceptForSession (nothing advertises it) or
// acceptWithExecpolicyAmendment (it saves a rule that outlives the thread).
// decline works although availableDecisions never lists it.
function commandDecision(a: ToolApprovalAnswer): 'accept' | 'decline' | 'cancel' {
  if (a.decision === 'allow' || a.decision === 'allowAlways') return 'accept';
  if (a.decision === 'expired') return 'cancel';
  return 'decline';
}

function legacyDecision(a: ToolApprovalAnswer): unknown {
  if (a.decision === 'allow' || a.decision === 'allowAlways') return 'approved';
  if (a.decision === 'expired') return 'abort';
  return { denied: { rejection: [a.message || 'The user denied this.', a.reviewer].filter(Boolean).join(' ') } };
}

function hasRule(rules: Iterable<string>, rule: string): boolean {
  for (const r of rules) if (r === rule) return true;
  return false;
}

function editTitle(paths: string[], cwd: string): string {
  if (paths.length === 1) return `Edit ${displayPath(paths[0], cwd)}`;
  if (paths.length > 1) return `Edit ${paths.length} files`;
  return 'Edit files';
}

function firstLine(s: string, max = 200): string {
  return firstLineSafely(s, max, '…');
}

function quoteWord(w: string): string {
  return /^[A-Za-z0-9_./:=@%+,-]+$/.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`;
}

function realFolder(p: string): string | undefined {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return undefined;
  }
}

// Resolve a command's cwd on disk (links followed, and checked against the
// normalized path so link/.. ambiguity is caught). Undefined when the folder
// doesn't exist, uses ~, or resolves differently taken lexically vs by chdir.
function resolveCommandCwd(cwd: string, base: string): string | undefined {
  if (!cwd || cwd.startsWith('~')) return undefined;
  const joined = path.isAbsolute(cwd) ? cwd : `${base}/${cwd}`;
  const normalized = path.isAbsolute(cwd) ? path.resolve(cwd) : path.resolve(base, cwd);
  const disk = realFolder(joined);
  return disk !== undefined && disk === realFolder(normalized) ? disk : undefined;
}


function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function mcpToolApprovalMeta(p: McpServerElicitationRequestParams): Record<string, unknown> | undefined {
  if (p.mode !== 'form') return undefined;
  const props = p.requestedSchema?.properties;
  if (props && Object.keys(props).length > 0) return undefined;
  if ((p.requestedSchema?.required?.length ?? 0) > 0) return undefined;
  if (!isPlainObject(p._meta)) return undefined;
  if (p._meta.codex_approval_kind !== 'mcp_tool_call') return undefined;
  if (p._meta.codex_requires_user_input === true) return undefined;
  return p._meta;
}

function codeRank(c: CodeWrite): number {
  return c === true ? 2 : c === 'unsure' ? 1 : 0;
}

function isInsidePath(target: string, base: string): boolean {
  const rel = path.relative(base, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

type ValidatedPatchPath = { raw: string; canon: string; place: string };

function safePatchPath(raw: string, baseLex: string, baseReal: string): ValidatedPatchPath | undefined {
  if (!raw || !raw.trim() || raw.startsWith('~') || /[\u0000-\u001f\u007f]/.test(raw)) return undefined;
  if (raw.split(/[\\/]/).includes('..')) return undefined;
  if (IS_WINDOWS && hasNamedStream(raw)) return undefined;
  const abs = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(baseLex, raw);
  const canon = canonicalPath(abs);
  let expected: string;
  if (isInsidePath(abs, baseReal)) expected = abs;
  else if (isInsidePath(abs, baseLex)) expected = path.resolve(baseReal, path.relative(baseLex, abs));
  else return undefined;
  if (canon !== expected || !isInsidePath(canon, baseReal)) return undefined;
  let place = 'missing';
  try {
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink() || !st.isFile() || st.nlink > 1) return undefined;
    place = `${st.dev}:${st.ino}:${st.nlink}:${st.mode}`;
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') return undefined;
  }
  return { raw, canon, place };
}

function inFolderPatch(rawPaths: string[], baseCwd: string | undefined): { baseLex: string; baseReal: string } | undefined {
  if (!baseCwd || !rawPaths.length) return undefined;
  const baseReal = realFolder(baseCwd);
  if (!baseReal) return undefined;
  const baseLex = path.resolve(baseCwd);
  for (const f of rawPaths) if (!safePatchPath(f, baseLex, baseReal)) return undefined;
  return { baseLex, baseReal };
}

function patchPlaces(rawPaths: string[], baseCwd: string): string {
  const baseReal = realFolder(baseCwd) ?? null;
  const entries = rawPaths.map((raw) => {
    const abs = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(baseCwd, raw);
    const canon = canonicalPath(abs);
    let stat = 'missing';
    try {
      const st = fs.lstatSync(abs);
      stat = `${st.dev}:${st.ino}:${st.nlink}:${st.mode}`;
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') stat = 'error';
    }
    return [raw, canon, stat];
  });
  return JSON.stringify([baseReal, entries]);
}

type ReviewedFileChange = {
  wholeInput: Record<string, unknown>;
  baseReal: string;
  checks: ValidatedPatchPath[];
};

function reviewedPlacesUnchanged(reviewed: ReviewedFileChange, baseCwd: string): boolean {
  const baseReal = realFolder(baseCwd);
  if (!baseReal || baseReal !== reviewed.baseReal) return false;
  const baseLex = path.resolve(baseCwd);
  for (const prev of reviewed.checks) {
    const now = safePatchPath(prev.raw, baseLex, baseReal);
    if (!now || now.canon !== prev.canon || now.place !== prev.place) return false;
  }
  return true;
}

function reviewableFileChange(
  tracked: TrackedFileChange | undefined,
  knownPaths: string[] | undefined,
  baseCwd: string,
  p: FileChangeRequestApprovalParams,
  fromChild: boolean,
): ReviewedFileChange | undefined {
  if (fromChild || p.grantRoot || !tracked?.valid || !tracked.changes.length || !knownPaths?.length) return undefined;
  if (!p.turnId || !tracked.turnId || tracked.turnId !== p.turnId) return undefined;
  const baseReal = realFolder(baseCwd);
  if (!baseReal) return undefined;
  const baseLex = path.resolve(baseCwd);
  const normalized: Record<string, unknown>[] = [];
  const checks: ValidatedPatchPath[] = [];
  for (const raw of tracked.changes) {
    if (!isPlainObject(raw) || hasProtoKey(raw)) return undefined;
    if (!Object.keys(raw).every((k) => k === 'path' || k === 'kind' || k === 'diff')) return undefined;
    if (typeof raw.path !== 'string' || typeof raw.diff !== 'string' || !isPlainObject(raw.kind)) return undefined;
    const kindType = raw.kind.type;
    if (kindType !== 'add' && kindType !== 'delete' && kindType !== 'update') return undefined;
    let movePath: string | undefined;
    if (kindType === 'update') {
      if (!Object.keys(raw.kind).every((k) => k === 'type' || k === 'move_path')) return undefined;
      const mp = raw.kind.move_path;
      if (mp !== undefined && mp !== null) {
        if (typeof mp !== 'string' || !mp.trim()) return undefined;
        movePath = mp;
      }
      if (!movePath && raw.diff === '') return undefined;
    } else if (!Object.keys(raw.kind).every((k) => k === 'type')) {
      return undefined;
    }
    const checkedPath = safePatchPath(raw.path, baseLex, baseReal);
    if (!checkedPath) return undefined;
    checks.push(checkedPath);
    let checkedMove: ValidatedPatchPath | undefined;
    if (movePath !== undefined) {
      checkedMove = safePatchPath(movePath, baseLex, baseReal);
      if (!checkedMove) return undefined;
      checks.push(checkedMove);
    }
    normalized.push({
      path: checkedPath.canon,
      kind: kindType,
      ...(checkedMove ? { movePath: checkedMove.canon } : {}),
      diff: raw.diff,
    });
  }
  const expectedSet = new Set(checks.map((c) => c.raw));
  if (knownPaths.length !== checks.length || !knownPaths.every((f) => expectedSet.has(f))) return undefined;
  const wholeInput: Record<string, unknown> = { cwd: baseReal, changes: normalized };
  if (p.reason) wholeInput.reason = p.reason;
  if (hasProtoKey(wholeInput)) return undefined;
  return { wholeInput, baseReal, checks };
}

function sameJson(a: unknown, b: unknown, depth = 0): boolean {
  if (a === b) return true;
  if (depth > 32 || a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => sameJson(x, b[i], depth + 1));
  }
  const ak = Object.keys(a);
  const bk = Object.keys(b);
  if (ak.length !== bk.length) return false;
  for (const k of ak) {
    if (!Object.hasOwn(b, k)) return false;
    if (!sameJson((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], depth + 1)) return false;
  }
  return true;
}
