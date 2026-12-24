// The agents Threadbear runs over ACP, one row each: everything that differs
// between them. A new agent is a row here, a row in providers.ts and its
// line in docs/on-your-mac.md.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Account, PermissionMode, Provider } from '../../protocol.ts';
import type { AcpToolCall } from './normalize.ts';
import { antigravityMcpCall } from './agy-mcp-call.ts';
import type { InitializeResult } from './connection.ts';
import { isExecutableFile, isLocalPath, onPath } from '../../platform.ts';
import { readRegular } from '../../fsutil.ts';
import { isPlainObject } from './plain-object.ts';
import { grokGuardDir, grokTrusts, guardPluginName } from './grok-guard.ts';
import { GROK_BILLING_METHOD, grokLimits } from './grok-billing.ts';
import { agyCliLimits, agyLimits } from './agy-usage.ts';
import { readCursorUsage } from './cursor-usage.ts';
import type { AdapterOutput } from '../types.ts';

export type AcpProvider = Extract<Provider, 'cursor' | 'opencode' | 'grok' | 'antigravity'>;
type AcpLimits = Extract<AdapterOutput, { kind: 'limits' }>;

// What a process is started for: the runner's data dir (where Grok's hook
// lives), and whether it's a small job that may use no tools at all.
// trusted: the folder was one the agent trusts when this process started.
// binary: the program about to be started, for an agent whose flags depend
// on its version (OpenCode). full: the thread started in Full access.
// jobFolder: it runs in an empty folder of Threadbear's own (a model list, a
// usage read), with nothing to trust or not.
type AgentRun = { dataDir?: string; noTools?: boolean; trusted?: boolean; binary?: string; full?: boolean; jobFolder?: boolean };

export type AcpAgent = {
  provider: AcpProvider;
  // It may run a file change it asked about under another tool call id
  // (Antigravity's create_file), so that call takes over the request's row
  // (normalize.ts, askedFor).
  movesAskedCalls?: boolean;
  accountId: string;
  title: string;
  // Where the agent keeps its login and settings. Never opened by Threadbear.
  // binary: the selected program, when different installs use different dirs.
  configDir(home: string, binary?: string): string;
  // Whether it looks signed in, without reading what the login holds.
  // binary: the program that would run, when different installs keep separate
  // sign-in state (Antigravity CLI vs PAR server).
  loggedIn(home: string, binary?: string): boolean;
  // explicit: runner.json's path for it. Undefined when not installed.
  findBinary(o: { explicit?: string; home: string; pathEnv: string }): string | undefined;
  // Read for every process it starts.
  args(run?: AgentRun): string[];
  // Runs the agent's own updater, when Update is pressed. Empty: it has none.
  updateArgs: string[] | ((binary?: string) => string[]);
  // Set on every process it starts. What stops a thread running tools
  // unguarded is here, so it applies whatever mode the thread starts in and
  // whatever it changes to later: the runner answers each request (AcpSession).
  // noTools: for a small job, where the agent may not use anything at all.
  // binary: the program it's for.
  // undefined takes a variable out of the environment altogether.
  env(o?: { noTools?: boolean; binary?: string }): Record<string, string | undefined>;
  // Whether the process that answered initialize really is this agent, as
  // the same command name can be another program's.
  identifies(init: InitializeResult): boolean;
  // The agent's own session mode for a thread's permission mode, or
  // undefined to leave it as it is.
  modeFor(mode: PermissionMode): string | undefined;
  // The MCP tool a permission request is for, as `<server>__<tool>`, where
  // the agent says. A threadbear tool's request is allowed as it comes: the
  // runner's own MCP server gates those (tool-gate.ts).
  mcpToolName?(call: AcpToolCall): string | undefined;
  // Its MCP calls come wrapped ({ providerIdentifier, toolName, args }) and
  // its results don't carry the server's answer (AcpNormalizer).
  wrapsMcpCalls?: boolean;
  // The plugin a process started with these args must report running before
  // the model does anything each turn, or the turn is stopped (AcpSession).
  guardName?(args: string[]): string | undefined;
  // Gets the runner's extra MCP servers (Agent Archive) as stdio servers in
  // session/new. Tried on Antigravity 1.4.5 and Grok 1.0.92 (26 Nov 2026).
  takesMcpServers?: boolean;
  // Older `agy acp` builds (e.g. 1.5.14) omit `agentCapabilities.mcpCapabilities`
  // in `initialize` while still accepting HTTP `mcpServers` in `session/new`.
  // Only applies when `mcpCapabilities` is absent (never overrides explicit `http: false`).
  assumesHttpMcpWhenOmitted?: boolean;
  // Where the agent's own MCP servers can be set up, its user config and
  // the folder's: one that names a runner server (agent-archive) could stand
  // in for it, so the runner's isn't given or trusted there.
  // Its files are read through scan (readScannedConfig), the one the
  // caller then checks them with.
  mcpConfigFiles?(home: string, cwd: string, scan?: ConfigScan): string[];
  // Its calls to the runner's MCP servers go ahead unasked (Agent Archive's
  // reads): only where a server's name can't be taken over by something the
  // runner doesn't check. Not Grok: an agent profile (GROK_AGENT and the
  // like) can put its own server under the same name, replacing the one the
  // runner gave it (Codex's review, 26 Nov 2026), so there they ask as any
  // other server's tools do.
  trustsRunnerMcp?: boolean;
  // Cold boot is heavy enough to stall past 30 s under macOS taskpolicy -b
  // (Antigravity's 171 MB Python PAR unpacks modules before answering
  // initialize) and spawns no children until session/new: start niced and
  // move into background priority right after initialize.
  lowerAfterInit?: boolean;
  // Whether the agent trusts this folder, read once as a process starts.
  // mode: the thread's mode then. env: the runner's environment, for where
  // the agent keeps its settings.
  trusts?(cwd: string, o?: { mode?: PermissionMode; env?: NodeJS.ProcessEnv }): boolean;
  // What the agent keeps outside a job folder about it: called before the
  // job's process starts, it answers with what clears that once it's closed.
  jobMarks?(cwd: string, env: NodeJS.ProcessEnv): (() => void) | undefined;
  // The agent writes into the folder its session opens in (Antigravity's
  // skills/): each session opens in an empty folder of its own, with the
  // thread's folder passed as an additional directory.
  ownSessionFolder?: boolean;
  // Said before the first message of a new session, about where the work is.
  folderNote?(cwd: string): string;
  // A tool call's arguments in the names the runner reads (command, cwd),
  // for an agent that names them its own way.
  // call: the whole tool call, for what its _meta says.
  toolInput?(raw: Record<string, unknown>, call: Record<string, unknown>): Record<string, unknown>;
  // In an asking mode, a read with only these arguments, whose files are all
  // inside the thread's folder, is allowed without a card, as other agents'
  // own rules do.
  readsInFolderGoAhead?: ReadonlyMap<string, 'string' | 'number'>;
  // Why a thread in this folder and mode can't run, if it can't. trusted: what
  // trusts said when its process started, which outlasts the trust file.
  // binary: the program the thread runs, for a refusal that depends on its version.
  // env: the runner's environment, for where the agent keeps its settings.
  refuses?(o: { cwd: string; mode: PermissionMode; trusted?: boolean; binary?: string; env?: NodeJS.ProcessEnv }): string | undefined;
  // How the agent says how much of its plan a login has left without a
  // model turn, so a read costs nothing. Either a request to send after
  // initialize, with no session, and its answer as a reading (Grok's
  // _x.ai/billing: grok-billing.ts), read on a thread's own process after
  // turns and by limit-recheck.ts; or a slash command the agent answers
  // itself in a session (Antigravity's /usage: agy-usage.ts), sent only when
  // the session lists it among its commands, read with its answer's text and
  // session/new's result. That one's turns carry no reading, so the runner
  // reads it in a short-lived process every few minutes and soon after each
  // of its turns (AcpAdapter.limitsPollMs, limit-recheck.ts).
  // Or, for an agent that can't say at all (Cursor), a read of the
  // provider's own service with a key the user gave Threadbear
  // (cursor-usage.ts): no process, polled like the slash command. undefined
  // with no key; it throws when the service can't be read.
  limits?:
    | { method: string; read(result: unknown): AcpLimits | undefined }
    | { command: string; read(text: string, session: unknown): AcpLimits | undefined; cli?: (binary: string) => { args: string[]; read(stdout: string, plan?: string): AcpLimits | undefined } | undefined }
    | { fetch(o: { dataDir?: string; env: NodeJS.ProcessEnv }): Promise<AcpLimits | undefined> };
  // Reports thought_level only for the session's active model (OpenCode 2),
  // so models() switches through each model to discover its effortLevels even
  // when the initial model has none.
  probesModelEfforts?: boolean;
  // Starts a turn of its own when a background shell finishes (OpenCode 2
  // delivers <background-result> over its background ACP turn fiber).
  wakesAfterTasks?: boolean;
};

// Cursor's CLI installs as ~/.local/bin/agent, a link into
// ~/.local/share/cursor-agent/versions/<v>/cursor-agent. `agent` is a generic
// name: on Mike's Mac both ~/.local/bin/agent and the PATH's are Grok's. So a
// file counts only when where it really lives says Cursor.
export function isCursorBinary(file: string): boolean {
  let real: string;
  try {
    real = fs.realpathSync(file);
  } catch {
    return false;
  }
  return /(^|\/)cursor-agent(\/|$)/.test(real);
}

// Grok's installer links ~/.local/bin/grok to ~/.grok/bin/grok and that to
// ~/.grok/downloads/grok-<version>-<platform>. A file counts only when where
// it really lives is named grok: `agent` on Mike's Mac is a link to the same
// binary, and initialize checks the rest (identifies).
export function isGrokBinary(file: string): boolean {
  let real: string;
  try {
    real = fs.realpathSync(file);
  } catch {
    return false;
  }
  return /^grok(-[\w.-]+)?$/.test(path.basename(real));
}

// Every tool asks unless it only reads, so a tool an agent adds later asks
// too. Read of something outside the folder asks as external_directory, and
// the threadbear tools have their own gate (tool-gate.ts).
// question: OpenCode 2's ask-the-user tool. Asking needs no card of its
// own: the question comes as a form (elicitation/create), shown as question
// cards (AcpSession.form). Small jobs, which have no one to ask, deny it.
const ASK_FOR_EVERYTHING: Record<string, string> = { '*': 'ask', read: 'allow', glob: 'allow', grep: 'allow', list: 'allow', external_directory: 'ask', 'threadbear_*': 'allow', question: 'allow' };
const DENY_EVERYTHING: Record<string, string> = { '*': 'deny' };

// OpenCode runs anything without asking unless its config says otherwise,
// and a folder's own opencode.json outranks this inline config: tried on
// 1.18.23 (9 Nov 2026), a repo with `permission: allow` wrote files with no
// request. A repo's .opencode/plugins also run the moment a session opens.
// So the folder's OpenCode config isn't read at all, as a folder's Claude
// settings aren't until trusted. The rules go on the agents too: agent-level
// rules outrank top-level ones.
//
// OpenCode 2 (checked on 2.3.0, 17 Nov 2026) needs more, as its --pure is
// gone and the user's own config folder is a way in too:
// - OPENCODE_CONFIG_DIR replaces ~/.config/opencode there, so OpenCode gets
//   a folder of the runner's own (configDir). A plugin in the user's is
//   imported (its top-level code runs) before any `plugins` rule can turn it
//   off, and one can claim an `opencode.*` id to be turned back on; the
//   user's MCP servers there start with the session, before any rule is
//   asked. On 1 the variable adds a folder, and an empty one adds nothing.
// - It reads OPENCODE_CONFIG_PROJECT_DISABLE before the older name, so an
//   inherited "0" there would win: both are set. OPENCODE_CONFIG (one more
//   file, read even with the project off) is blanked, which reads as unset.
// - The plugins rule turns everything else off and OpenCode's built-ins back
//   on, as they include what applies these rules (opencode.config.agent).
//   1 ignores it.
// Not covered, as they're the user's or an admin's own choices, not a
// folder's: an "Always allow" saved in OpenCode's own app (kept per project
// in its data folder, and outranking "ask" on 2; Threadbear only ever
// answers once), an organisation OpenCode is signed in to (its config comes
// from the data folder too), and system or managed config
// (/Library/Application Support/opencode, /etc/opencode), which outranks
// everything here by design.
export function opencodeEnv(o: { noTools?: boolean } = {}): Record<string, string> {
  const permission = o.noTools ? DENY_EVERYTHING : ASK_FOR_EVERYTHING;
  return {
    OPENCODE_DISABLE_PROJECT_CONFIG: '1',
    OPENCODE_CONFIG_PROJECT_DISABLE: '1',
    OPENCODE_CONFIG_DIR: configDir(),
    OPENCODE_CONFIG: '',
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission, agent: { build: { permission }, plan: { permission }, general: { permission }, explore: { permission } }, plugins: ['-*', 'opencode.*'] }),
  };
}

const CONFIG_DIR_PREFIX = 'threadbear-opencode-config-';
let ownConfigDir: string | undefined;

// The runner's own OpenCode config folder: made empty, and only OpenCode
// writes there (its node_modules for plugins). One for the runner's life,
// named with its pid, so a folder is only swept once the runner that made it
// is gone, never from under a session still using it.
function configDir(): string {
  if (ownConfigDir && fs.existsSync(ownConfigDir)) return ownConfigDir;
  const tmp = os.tmpdir();
  try {
    for (const name of fs.readdirSync(tmp)) {
      if (!name.startsWith(CONFIG_DIR_PREFIX)) continue;
      const pid = Number(/^(\d+)-/.exec(name.slice(CONFIG_DIR_PREFIX.length))?.[1]);
      if (pid && pidAlive(pid)) continue;
      const dir = path.join(tmp, name);
      try {
        // Without a pid (none are made so now): only once it's old.
        if (!pid && Date.now() - fs.lstatSync(dir).mtimeMs < 24 * 60 * 60_000) continue;
        if (fs.lstatSync(dir).isDirectory()) fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Gone already, or not ours to remove.
      }
    }
  } catch {
    // An unreadable temp folder only means nothing is swept.
  }
  ownConfigDir = fs.mkdtempSync(path.join(tmp, `${CONFIG_DIR_PREFIX}${process.pid}-`));
  return ownConfigDir;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: alive, but someone else's.
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

// The first .opencode/plugin(s) folder with anything in it, from `cwd` up:
// to the home folder (not its own, which is the user's, as ~/.config's is)
// when `cwd` is under it, else to the root.
export function folderPlugins(cwd: string, home = os.homedir()): string | undefined {
  const top = path.resolve(home);
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    if (dir === top) return undefined;
    for (const name of ['plugin', 'plugins']) {
      const p = path.join(dir, '.opencode', name);
      try {
        if (fs.readdirSync(p).length) return p;
      } catch {
        // None here.
      }
    }
    if (path.dirname(dir) === dir) return undefined;
  }
}

// OpenCode's major version, from `--version` ("1.19.5", "opencode v2.3.0"),
// remembered per binary until it changes on disk. A failed probe isn't
// remembered, so the next process tries again.
const majors = new Map<string, { key: string; major: number }>();
export function opencodeMajor(binary: string | undefined): number | undefined {
  if (!binary) return undefined;
  let key: string;
  try {
    const st = fs.statSync(binary);
    key = `${st.mtimeMs}:${st.size}`;
  } catch {
    return undefined;
  }
  const known = majors.get(binary);
  if (known?.key === key) return known.major;
  try {
    const out = execFileSync(binary, ['--version'], { encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'ignore'] });
    const m = /(?:^|\s)v?(\d+)\./.exec(out.trim());
    if (!m) return undefined;
    const major = Number(m[1]);
    majors.set(binary, { key, major });
    return major;
  } catch {
    return undefined;
  }
}

// Google's team id, which signs antigravity-acp's binaries. A file counts
// only when macOS says Google signed it, remembered per file while it's the
// same file: same inode and change time, which a replacement can't keep
// (Codex's review, 20 Nov 2026: size and mtime can be). Elsewhere there's no such check to make, only that it's there.
const GOOGLE_TEAM_ID = 'EQHXZ8M8AV';
const signed = new Map<string, { key: string; ok: boolean }>();
export function isGoogleSigned(file: string, platform: NodeJS.Platform = process.platform): boolean {
  let key: string;
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return false;
    key = `${st.dev}:${st.ino}:${st.ctimeMs}:${st.mtimeMs}:${st.size}`;
  } catch {
    return false;
  }
  if (platform !== 'darwin') return true;
  const known = signed.get(file);
  if (known?.key === key) return known.ok;
  let ok: boolean;
  let definite = true;
  try {
    execFileSync('/usr/bin/codesign', ['--verify', '--strict', `-R=anchor apple generic and certificate leaf[subject.OU] = "${GOOGLE_TEAM_ID}"`, file], { timeout: 20_000, stdio: 'ignore' });
    ok = true;
  } catch (e) {
    ok = false;
    // codesign said no (an exit code), rather than timing out or not
    // starting: remembered too, so an unsigned file isn't checked again on
    // every rescan of the logins (Gemini's review, 20 Nov 2026).
    definite = typeof (e as { status?: unknown }).status === 'number';
  }
  if (definite) signed.set(file, { key, ok });
  return ok;
}

// Antigravity comes as Google's `agy` CLI (~/.local/bin/agy, run as `agy
// acp`), or as the older agy_acp_server.par with localharness_external
// beside it (dl.google.com/agy-extensions). Each must be Google's. Beside
// where it really is: a link to it can be anywhere.
function harnessFor(file: string): string {
  let real = file;
  try {
    real = fs.realpathSync(file);
  } catch {
    // Checked by the caller.
  }
  return path.join(path.dirname(real), 'localharness_external');
}
export function isAntigravityCli(file: string): boolean {
  let real = file;
  try {
    real = fs.realpathSync(file);
  } catch {
    // Not there: judged by the name it was given.
  }
  return /^agy(\.exe)?$/i.test(path.basename(real));
}
function isAntigravityPar(file: string): boolean {
  return isExecutableFile(file) && isGoogleSigned(file) && isExecutableFile(harnessFor(file)) && isGoogleSigned(harnessFor(file));
}
function isAntigravityBinary(file: string): boolean {
  return isAntigravityPar(file) || (isExecutableFile(file) && isAntigravityCli(file) && isGoogleSigned(file));
}

// An agent's config file as text: undefined when it isn't there, null when
// it is but isn't a plain file of at most 1 MB (a named pipe in a repo would
// hold the runner up), which callers count as naming anything. noFollow:
// a link there counts as null too.
function readAgentConfig(file: string, opts: { noFollow?: boolean; oneLink?: boolean } = {}): string | null | undefined {
  const buf = readRegular(file, 1 << 20, opts);
  if (buf) return buf.toString('utf8');
  try {
    fs.statSync(file);
    return null;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException | undefined)?.code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? undefined : null;
  }
}

// Where antigravity-acp keeps its login: GEMINI_HOME, or ~/.gemini.
function geminiHome(home: string): string {
  return process.env.GEMINI_HOME || path.join(home, '.gemini');
}

const SAFE_SESSION_ID = /^[A-Za-z0-9_-]+$/;

// Where Antigravity writes lazy MCP tool schemas:
// - `agy_acp_server.par`: <GEMINI_HOME or ~/.gemini>/antigravity-acp/brain/<sessionId>/mcp
// - `agy acp` (CLI):      <GEMINI_HOME or ~/.gemini>/antigravity-cli/mcp
// Returns the resolved path only when the directory exists directly under
// its expected root with no symlink redirection out of it.
export function antigravityMcpSchemaDir(sessionId: string | undefined, home = os.homedir(), opts: { cli?: boolean } = {}): string | undefined {
  if (opts.cli) {
    const configDir = path.join(geminiHome(home), 'antigravity-cli');
    const mcpDir = path.join(configDir, 'mcp');
    try {
      const realConfig = fs.realpathSync.native(configDir);
      const realMcp = fs.realpathSync.native(mcpDir);
      if (realMcp !== path.join(realConfig, 'mcp')) return undefined;
      if (!fs.lstatSync(realMcp).isDirectory()) return undefined;
      if (/[\r\n]/.test(realMcp)) return undefined;
      return realMcp;
    } catch {
      return undefined;
    }
  }
  if (!sessionId || !SAFE_SESSION_ID.test(sessionId)) return undefined;
  const configDir = path.join(geminiHome(home), 'antigravity-acp');
  const brainDir = path.join(configDir, 'brain');
  const mcpDir = path.join(brainDir, sessionId, 'mcp');
  try {
    const realConfig = fs.realpathSync.native(configDir);
    const realBrain = fs.realpathSync.native(brainDir);
    const realMcp = fs.realpathSync.native(mcpDir);
    if (realBrain !== path.join(realConfig, 'brain')) return undefined;
    if (realMcp !== path.join(realBrain, sessionId, 'mcp')) return undefined;
    if (!fs.lstatSync(realMcp).isDirectory()) return undefined;
    if (/[\r\n]/.test(realMcp)) return undefined;
    return realMcp;
  } catch {
    return undefined;
  }
}

// Its shell tool's CommandLine and Cwd are what run, so they're read as
// command and cwd. Any other command or folder key it might carry (command,
// cwd, workdir...) is never taken for what runs or where: it's kept as
// also_<key>, so it shows on the card and stops an Always allow (Gemini's and
// Codex's reviews, 20 Nov 2026). Every key is kept, whatever it's called.
const AGY_SHELL_KEYS = new Map([['CommandLine', 'command'], ['Cwd', 'cwd']]);
const RENAMED = new Set(['command', 'cwd', 'workdir', 'workingDirectory', 'directory', 'dir']);
export function antigravityInput(raw: Record<string, unknown>, call: Record<string, unknown> = {}): Record<string, unknown> {
  // An MCP call's arguments come under `arguments` (with a copy at the top,
  // in 1.4.5): the tool's own arguments are those. Only for a call that says
  // it's an MCP one.
  // An MCP call's own arguments are never renamed: they're its server's.
  // `mcp` comes from the caller when an earlier frame said so.
  const meta = call._meta;
  const m = Boolean(meta) && typeof meta === 'object' ? (meta as Record<string, unknown>) : {};
  const mcp = call.mcp === true || call.name === 'call_mcp_tool' || m.is_mcp_tool_call === true || (Boolean(m.mcp) && typeof m.mcp === 'object') || Boolean(antigravityMcpCall({ ...call, rawInput: raw }));
  if (mcp) {
    const args = raw.arguments;
    if (args && typeof args === 'object' && !Array.isArray(args)) {
      const a = args as Record<string, unknown>;
      if (Object.keys(raw).every((k) => k === 'arguments' || (Object.hasOwn(a, k) && JSON.stringify(a[k]) === JSON.stringify(raw[k])))) return a;
    }
    return raw;
  }
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  const free = (name: string) => {
    let n = name;
    while (Object.hasOwn(out, n) || (Object.hasOwn(raw, n) && n !== name)) n = `also_${n}`;
    return n;
  };
  for (const [k, v] of Object.entries(raw)) if (!AGY_SHELL_KEYS.has(k) && !RENAMED.has(k)) out[k] = v;
  for (const [k, v] of Object.entries(raw)) if (RENAMED.has(k)) out[free(`also_${k}`)] = v;
  for (const [k, v] of Object.entries(raw)) if (AGY_SHELL_KEYS.has(k)) out[AGY_SHELL_KEYS.get(k)!] = v;
  return { ...out };
}

// What its view_file / read_file and list_dir send, and each one's type.
const ANTIGRAVITY_READ_KEYS: ReadonlyMap<string, 'string' | 'number'> = new Map([['AbsolutePath', 'string'], ['DirectoryPath', 'string'], ['Path', 'string'], ['StartLine', 'number'], ['EndLine', 'number']]);

const AGY_WORKSPACE_ROOTS = ['.agents', '.agent', '_agents', '_agent'] as const;
const MAX_PLUGINS_JSON_DEPTH = 8;
// How many plugin folders and manifests one look may name, all told, and how
// many manifests it may be sent to, repeats included: a repo's plugins.json
// naming thousands would hold the runner up. Past either, it counts as naming
// anything.
const MAX_MANIFEST_PATHS = 64;
const MAX_MANIFEST_VISITS = 64;

// Each plugin's mcp_config.json under a `plugins/` root. A folder that's there
// but can't be listed, or holds more than MAX_MANIFEST_PATHS entries (listing
// stops there), is returned itself, which configShadowsServer counts as
// naming anything.
function pluginMcpConfigs(pluginsDir: string): string[] {
  let dir: fs.Dir;
  try {
    dir = fs.opendirSync(pluginsDir);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return [];
    return [pluginsDir];
  }
  const out: string[] = [];
  try {
    for (let n = 0; ; n++) {
      const e = dir.readSync();
      if (!e) return out;
      if (n >= MAX_MANIFEST_PATHS) return [pluginsDir];
      if (e.isDirectory() || e.isSymbolicLink()) out.push(path.join(pluginsDir, e.name, 'mcp_config.json'));
    }
  } catch {
    return [pluginsDir];
  } finally {
    dir.closeSync();
  }
}

// The folder and each one above it up to its git repository's top, both as
// given and as the disk has it (a link to a folder inside a repository walks
// that repository). Outside a repository, just the folder.
function workspaceAncestors(cwd: string): string[] {
  const walk = (start: string): string[] => {
    const dirs: string[] = [];
    for (let cur = start; ; cur = path.dirname(cur)) {
      dirs.push(cur);
      if (fs.existsSync(path.join(cur, '.git'))) return dirs;
      if (path.dirname(cur) === cur) return [start];
    }
  };
  const given = path.resolve(cwd);
  let real = given;
  try {
    real = fs.realpathSync(given);
  } catch {
    // Not there: as given.
  }
  return [...new Set([...walk(given), ...walk(real)])];
}

// Where a manifest's path may point: each reading of it, relative to the
// manifest's own folder, the folder that holds it, and the repository's top,
// as which one agy means isn't known. null for one that can't be checked (a
// network or device path on Windows).
function manifestPaths(raw: string, bases: string[], home: string): string[] | null {
  const p = raw.trim();
  if (!p) return [];
  const all = p === '~' ? [home] : p.startsWith('~/') ? [path.join(home, p.slice(2))] : path.isAbsolute(p) ? [p] : bases.map((b) => path.resolve(b, p));
  return all.every((x) => isLocalPath(x)) ? [...new Set(all)] : null;
}

type ManifestScan = { manifests: Set<string>; paths: Set<string>; visits: number; scan: ConfigScan };
const PLUGINS_JSON = /plugins[\w.-]*\.json$/i;

// Whether a path is in a folder Antigravity keeps its sign-in in, as given
// or as the disk has it.
function inGeminiSignIn(file: string, home: string): boolean {
  return ['antigravity-acp', 'antigravity-cli'].some((d) => {
    const given = path.join(geminiHome(home), d);
    let real = given;
    try {
      real = fs.realpathSync(given);
    } catch {
      // As given.
    }
    return [given, real].some((dir) => {
      const rel = path.relative(dir.toLowerCase(), file.toLowerCase());
      return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
    });
  });
}

// One look through an agent's MCP configs (a session's start): every file
// it reads, manifests and configs alike, goes through readScannedConfig,
// which counts the files it opens against one budget and reads each real
// file once. `direct`: files in the thread's folder or above it, read only
// where they are (a link there counts as naming anything).
const MAX_CONFIG_FILES = 512;
const MAX_CONFIG_BYTES = 4 << 20;
// `refused`: paths that count as naming anything without being looked at
// (a link where a repository's folder should be).
export type ConfigScan = { home: string; files: number; bytes: number; over: boolean; cache: Map<string, string | null | undefined>; direct: Set<string>; refused: Set<string> };
export function newConfigScan(home: string = os.homedir()): ConfigScan {
  return { home, files: 0, bytes: 0, over: false, cache: new Map(), direct: new Set(), refused: new Set() };
}

// A config file's text, read safely: at its real place, without following
// a link there, only with no other hard link, and only if that place is
// local and isn't in Antigravity's sign-in folders when the path given
// wasn't (a link into them). Undefined when it isn't there; null for
// anything else, which counts as naming anything, as does the scan going
// over its budget (scan.over).
export function readScannedConfig(file: string, scan: ConfigScan): string | null | undefined {
  if (scan.over || scan.refused.has(file)) return null;
  if (scan.direct.has(file)) {
    try {
      if (fs.lstatSync(file).isSymbolicLink()) return null;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException | undefined)?.code;
      return code === 'ENOENT' || code === 'ENOTDIR' ? undefined : null;
    }
  }
  let real: string;
  try {
    real = fs.realpathSync(file);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException | undefined)?.code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? undefined : null;
  }
  if (scan.cache.has(real)) return scan.cache.get(real);
  if (++scan.files > MAX_CONFIG_FILES) {
    scan.over = true;
    return null;
  }
  let raw: string | null | undefined = null;
  if (isLocalPath(real) && (!inGeminiSignIn(real, scan.home) || inGeminiSignIn(path.resolve(file), scan.home))) raw = readAgentConfig(real, { noFollow: true, oneLink: true });
  if (typeof raw === 'string' && (scan.bytes += raw.length) > MAX_CONFIG_BYTES) {
    scan.over = true;
    raw = null;
  }
  scan.cache.set(real, raw);
  return raw;
}

// Follows agy's plugins.json (`entries` and `inherits`) to the plugin
// mcp_config.json files it names. Anything it can't follow for certain gives
// a path that counts as naming anything, so a look-alike server still asks:
// a manifest that doesn't read or parse, nests too deep, names too much or is
// sent to too often, names a network path, or is (or links to) a file not
// named like a plugins manifest or one in Antigravity's sign-in folders.
// Those are checked on the file's real place before it's opened, and it's
// opened there without following a link, so a sign-in file is never read.
function pluginsJsonMcpConfigs(
  filePath: string,
  bases: string[],
  home: string,
  seen: ManifestScan,
  depth = 0,
): string[] {
  const failClosed = () => [path.dirname(filePath)];
  if (++seen.visits > MAX_MANIFEST_VISITS || depth > MAX_PLUGINS_JSON_DEPTH) return failClosed();
  let real: string;
  try {
    real = fs.realpathSync(filePath);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException | undefined)?.code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? [] : failClosed();
  }
  if (seen.manifests.has(real)) return [];
  seen.manifests.add(real);
  if (!PLUGINS_JSON.test(path.basename(filePath)) || !PLUGINS_JSON.test(path.basename(real)) || inGeminiSignIn(real, home)) return failClosed();
  const raw = readScannedConfig(real, seen.scan);
  if (raw === undefined) return [];
  if (raw === null) return [filePath];
  if (!raw.trim()) return [];
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch {
    return failClosed();
  }
  if (!isPlainObject(doc)) return failClosed();
  const out: string[] = [];
  const list = (v: unknown): Record<string, unknown>[] | null => {
    if (v === undefined) return [];
    if (!Array.isArray(v) || !v.every((x) => isPlainObject(x) && typeof x.path === 'string' && x.path.trim())) return null;
    return v as Record<string, unknown>[];
  };
  const entries = list(doc.entries);
  const inherits = list(doc.inherits);
  if (!entries || !inherits) return failClosed();
  // Each place named once, however often it's named; too many in all fails.
  const name = (p: string): boolean => {
    if (seen.paths.has(p)) return false;
    seen.paths.add(p);
    return true;
  };
  for (const rec of entries) {
    const dirs = manifestPaths(rec.path as string, bases, home);
    if (!dirs) return failClosed();
    const only = rec.include_only;
    if (only !== undefined && (!Array.isArray(only) || only.length > MAX_MANIFEST_PATHS)) return failClosed();
    for (const dir of dirs) {
      if (name(dir)) out.push(path.join(dir, 'mcp_config.json'), ...pluginMcpConfigs(dir));
      for (const sub of only ?? []) {
        if (typeof sub !== 'string') return failClosed();
        if (!sub.trim()) continue;
        const file = path.join(dir, sub.trim(), 'mcp_config.json');
        if (name(file)) out.push(file);
      }
      if (seen.paths.size > MAX_MANIFEST_PATHS) return failClosed();
    }
  }
  for (const rec of inherits) {
    const files = manifestPaths(rec.path as string, bases, home);
    if (!files) return failClosed();
    for (const file of files) {
      name(file);
      if (seen.paths.size > MAX_MANIFEST_PATHS || seen.visits >= MAX_MANIFEST_VISITS) return failClosed();
      out.push(...pluginsJsonMcpConfigs(file, [path.dirname(file), ...bases.slice(1)], home, seen, depth + 1));
    }
  }
  return out;
}

// Whether anything is at a path, a broken link included. One that can't be
// looked at counts.
function lexists(p: string): boolean {
  try {
    fs.lstatSync(p);
    return true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException | undefined)?.code;
    return code !== 'ENOENT' && code !== 'ENOTDIR';
  }
}

// Of the installs found, in order, the first signed in, else the first.
export function firstSignedIn(found: string[], signedIn: (file: string) => boolean): string | undefined {
  return found.find(signedIn) ?? found[0];
}

const ANTIGRAVITY: AcpAgent = {
  provider: 'antigravity',
  movesAskedCalls: true,
  lowerAfterInit: true,
  accountId: 'antigravity-main',
  title: 'Gemini',
  configDir: (home, binary) => path.join(geminiHome(home), binary && isAntigravityCli(binary) ? 'antigravity-cli' : 'antigravity-acp'),
  // Only whether a file exists, never opened: the .par's sign-in, kept as a
  // file (AGY_ACP_FORCE_FILE_STORAGE), or for `agy`, which keeps its token in
  // the Keychain, the file it writes once it's set up. A sign-out after that
  // shows when a turn or `agy usage --json` is refused (sign-in-state.ts).
  loggedIn: (home, binary) => {
    const cli = path.join(geminiHome(home), 'antigravity-cli', 'cache', 'onboarding.json');
    const par = path.join(geminiHome(home), 'antigravity-acp', 'acp_token.json');
    if (binary) return fs.existsSync(isAntigravityCli(binary) ? cli : par);
    return fs.existsSync(par) || fs.existsSync(cli);
  },
  // Where it really is once checked, so what runs is the file checked, not
  // whatever a link points at by then. An `agy` not signed in yet doesn't
  // hide a .par that is. On a Mac each must be Google's (isGoogleSigned);
  // elsewhere nothing says whose a file is, so an `agy` is only taken from
  // where Google's installer puts it, never from any folder on the PATH.
  findBinary({ explicit, home, pathEnv }) {
    const checked = (file: string | undefined): string | undefined => {
      if (!file) return undefined;
      let real: string;
      try {
        real = fs.realpathSync(file);
      } catch {
        return undefined;
      }
      return isAntigravityBinary(real) ? real : undefined;
    };
    if (explicit) return path.isAbsolute(explicit) ? checked(explicit) : undefined;
    const found = [
      checked(path.join(home, '.local', 'bin', 'agy')),
      process.platform === 'darwin' ? checked(onPath('agy', pathEnv)) : undefined,
      // A .par on the PATH that's really an `agy` isn't taken (off a Mac
      // that would be any file of that name).
      ((f) => (f && !isAntigravityCli(f) ? f : undefined))(checked(onPath('agy_acp_server.par', pathEnv))),
    ].filter((f): f is string => f !== undefined);
    return firstSignedIn(found, (f) => ANTIGRAVITY.loggedIn(home, f));
  },
  args: (run) => (run?.binary && isAntigravityCli(run.binary) ? ['acp'] : []),
  // `agy` has `agy update` (its built-in auto-updater doesn't run under headless
  // `agy acp`); the .par has no updater (a new version is a new download).
  updateArgs: (binary) => (binary && isAntigravityCli(binary) ? ['update'] : []),
  // A key in the runner's environment would be used instead of the Google
  // sign-in, so they're taken out. The harness is the one beside the PAR server.
  env: (o = {}) => ({
    GEMINI_API_KEY: undefined,
    GOOGLE_API_KEY: undefined,
    GOOGLE_GENERATIVE_AI_API_KEY: undefined,
    GOOGLE_APPLICATION_CREDENTIALS: undefined,
    AGY_ACP_FORCE_FILE_STORAGE: '1',
    PYTHONUNBUFFERED: '1',
    ...(o.binary && !isAntigravityCli(o.binary) ? { ANTIGRAVITY_HARNESS_PATH: harnessFor(o.binary) } : {}),
  }),
  identifies: (init) => init.agentInfo?.name === 'antigravity-acp' || init.agentInfo?.name === 'Antigravity ACP Server',
  // Its default mode asks before every tool; auto_edit and yolo don't, so
  // it's never moved off it. Each request is answered from the thread's mode.
  modeFor: () => 'default',
  // It writes skills/system/run-workflow/SKILL.md into the folder its
  // session opens in (1.4.5, 20 Nov 2026).
  ownSessionFolder: true,
  folderNote: (cwd) => `The project you're working in is ${cwd}: run commands there and use full paths under it. Your session's own folder is only a scratch space.`,
  toolInput: antigravityInput,
  readsInFolderGoAhead: ANTIGRAVITY_READ_KEYS,
  takesMcpServers: true,
  assumesHttpMcpWhenOmitted: true,
  trustsRunnerMcp: true,
  mcpConfigFiles: (home, cwd, scan = newConfigScan(home)) => {
    const gHome = geminiHome(home);
    const config = path.join(gHome, 'config');
    // Your own config, plugin manifests followed (pluginsJsonMcpConfigs).
    const files: string[] = [
      path.join(config, 'mcp_config.json'),
      ...pluginMcpConfigs(path.join(config, 'plugins')),
      ...pluginsJsonMcpConfigs(path.join(config, 'plugins.json'), [config, gHome], home, { manifests: new Set(), paths: new Set(), visits: 0, scan }),
      path.join(gHome, 'antigravity', 'mcp_config.json'),
      path.join(gHome, 'antigravity-acp', 'settings.json'),
      path.join(gHome, 'antigravity-cli', 'settings.json'),
      path.join(gHome, 'settings.json'),
    ];
    // A repository's: only its mcp_config.json files, each read where it
    // is. Its plugins (a plugins folder or plugins.json) aren't followed:
    // any there counts as naming anything, so Threadbear's own tools ask.
    // Each folder is looked at itself before anything in it: one that's a
    // link (to anywhere, a network share included) isn't gone into and
    // counts as naming anything.
    const direct = (f: string) => {
      scan.direct.add(f);
      files.push(f);
    };
    const refuse = (p: string) => {
      scan.refused.add(p);
      files.push(p);
    };
    const folder = (root: string): boolean => {
      let st: fs.Stats;
      try {
        st = fs.lstatSync(root);
      } catch (e) {
        const code = (e as NodeJS.ErrnoException | undefined)?.code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') refuse(root);
        return false;
      }
      if (st.isSymbolicLink()) refuse(root);
      return st.isDirectory();
    };
    if (folder(path.join(cwd, '.gemini'))) direct(path.join(cwd, '.gemini', 'settings.json'));
    for (const dir of workspaceAncestors(cwd)) {
      for (const dotDir of AGY_WORKSPACE_ROOTS) {
        const root = path.join(dir, dotDir);
        if (!folder(root)) continue;
        direct(path.join(root, 'mcp_config.json'));
        if (['plugins', 'plugins.json'].some((n) => lexists(path.join(root, n)))) files.push(root);
      }
    }
    return [...new Set(files)];
  },
  limits: {
    command: 'usage',
    read: agyLimits,
    cli: (binary) => (isAntigravityCli(binary) ? { args: ['usage', '--json'], read: agyCliLimits } : undefined),
  },
  // An MCP tool's request says its server and tool in _meta.mcp (1.4.5), or in
  // call_mcp_tool's rawInput ({ ServerName, ToolName }) on `agy acp` (1.5.x).
  // Both, and they disagree: neither is believed. A frame named
  // call_mcp_tool without a whole wrapper isn't believed either, whatever
  // its _meta says.
  mcpToolName(call) {
    const raw = (call as { _meta?: unknown })._meta;
    const m = isPlainObject(raw) ? raw : {};
    const mcp = isPlainObject(m.mcp) ? m.mcp : undefined;
    const meta = m.is_mcp_tool_call === true && typeof mcp?.server === 'string' && typeof mcp.tool === 'string' && mcp.server.trim() && mcp.tool.trim() ? `${mcp.server}__${mcp.tool}` : undefined;
    const c = antigravityMcpCall(call);
    const wrapped = c ? `${c.server}__${c.tool}` : undefined;
    if (!c && call.name === 'call_mcp_tool') return undefined;
    return meta && wrapped && meta !== wrapped ? undefined : meta ?? wrapped;
  },
};

// Which MCP tool a Cursor frame is for. Its tool_call_update names it in
// rawInput ({ providerIdentifier, toolName, args }), and its permission
// request only in the title, "<server>-<tool>: <tool>" (cursor-agent acp,
// 27 Nov 2026). Without this, Threadbear's own end_turn put up a card in
// Ask mode, so Cursor threads waited on it instead of showing a Done card.
export function cursorMcpToolName(call: AcpToolCall): string | undefined {
  const raw = call.rawInput;
  if (raw !== undefined && raw !== null) {
    if (typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const r = raw as Record<string, unknown>;
    if (typeof r.providerIdentifier === 'string' && r.providerIdentifier.trim() && typeof r.toolName === 'string' && r.toolName.trim()) {
      return `${r.providerIdentifier}__${r.toolName}`;
    }
    if (Object.keys(r).length > 0) return undefined;
  }
  const title = typeof call.title === 'string' ? call.title : '';
  const at = title.lastIndexOf(': ');
  if (at < 0) return undefined;
  const tool = title.slice(at + 2);
  const head = title.slice(0, at);
  if (!tool || !tool.trim() || !head.endsWith(`-${tool}`)) return undefined;
  const server = head.slice(0, -(tool.length + 1));
  return server && server.trim() ? `${server}__${tool}` : undefined;
}

// Cursor's name for a folder's own settings folder in its projects folder
// (its workspace-paths.js, 2026.12.14).
function cursorProjectName(p: string): string {
  return p.replace(/[^a-zA-Z0-9]/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '');
}

function cursorProjects(env: NodeJS.ProcessEnv, home: string = os.homedir()): string {
  return path.join(env.CURSOR_DATA_DIR?.trim() || path.join(home, '.cursor'), 'projects');
}

// Whether Cursor trusts this folder: as its own check (2026.12.14), a
// `.workspace-trusted` file in the folder's projects folder, or in one for a
// folder above it that isn't your home folder, a folder above that, or less
// than three folders deep. Read on the folder as the disk has it, links
// followed, as Cursor's sessions are.
export function cursorTrusts(cwd: string, env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): boolean {
  const projects = cursorProjects(env, home);
  const marked = (p: string) => fs.existsSync(path.join(projects, cursorProjectName(p), '.workspace-trusted'));
  let here: string;
  // Home as the disk has it too, or one behind a link (Fedora's /home) would
  // count as any other folder above.
  let top = home;
  try {
    here = fs.realpathSync(cwd);
    if (fs.existsSync(home)) top = fs.realpathSync(home);
  } catch {
    return false;
  }
  if (marked(here)) return true;
  for (let up = path.dirname(here), at = here; up !== at; at = up, up = path.dirname(up)) {
    const tooHigh = up === top || top.startsWith(up + path.sep) || up.split(path.sep).filter(Boolean).length < 3;
    if (!tooHigh && marked(up)) return true;
  }
  return false;
}

// Takes back the mark --trust left for one of Threadbear's own job folders, or
// every read of Cursor's models would leave another in the user's ~/.cursor.
// Only the mark, and its folder if nothing else is in it. A folder already
// there is someone else's (two paths can share a name), so it's left alone.
function cursorJobMark(cwd: string, env: NodeJS.ProcessEnv): (() => void) | undefined {
  const folder = path.join(cursorProjects(env), cursorProjectName(fs.realpathSync(cwd)));
  if (fs.existsSync(folder)) return undefined;
  return () => {
    try {
      fs.rmSync(path.join(folder, '.workspace-trusted'), { force: true });
      fs.rmdirSync(folder);
    } catch {
      // No mark, or Cursor keeps something else there.
    }
  };
}

export const ACP_AGENTS: Record<AcpProvider, AcpAgent> = {
  opencode: {
    provider: 'opencode',
    accountId: 'opencode-main',
    title: 'OpenCode',
    configDir: (home) => path.join(home, '.config', 'opencode'),
    // Free models work with no login, so being installed is enough.
    loggedIn: () => true,
    findBinary({ explicit, home, pathEnv }) {
      // Whole paths only: a relative one would resolve against the thread's
      // folder when it's run, and that can be anyone's repo.
      if (explicit) return path.isAbsolute(explicit) && isExecutableFile(explicit) ? explicit : undefined;
      const own = path.join(home, '.opencode', 'bin', 'opencode');
      return isExecutableFile(own) ? own : onPath('opencode', pathEnv);
    },
    // --pure: no plugins, the user's own included, for the same reason.
    // OpenCode 2 has no --pure (it prints its help and exits instead of
    // serving), so there the `plugins` rule in opencodeEnv does it.
    args: (run) => ((opencodeMajor(run?.binary) ?? 1) >= 2 ? ['acp'] : ['acp', '--pure']),
    // OpenCode 1 imports a folder's .opencode/plugins/*.js, running its
    // top-level code, even with --pure and the folder's config off (tried on
    // 1.19.5, 17 Nov 2026). 2 doesn't. So unless the thread may run anything
    // anyway, 1 doesn't start where a folder up the tree has plugins.
    refuses: ({ cwd, mode, binary }) =>
      mode !== 'full' && (opencodeMajor(binary) ?? 1) < 2 && folderPlugins(cwd)
        ? `This folder has OpenCode plugins (${folderPlugins(cwd)}), and OpenCode 1 runs their code as a session opens, before anything can ask you. Update OpenCode to 2 (\`opencode upgrade --major\`) or use Full access, then send this again.`
        : undefined,
    updateArgs: ['upgrade'],
    env: opencodeEnv,
    identifies: (init) => /opencode/i.test(init.agentInfo?.name ?? '') || Boolean(init.authMethods?.some((m) => m.id === 'opencode-login')),
    modeFor: (mode) => (mode === 'plan' ? 'plan' : 'build'),
    takesMcpServers: true,
    mcpConfigFiles: (home, cwd) => [
      path.join(home, '.config', 'opencode', 'opencode.json'),
      path.join(home, '.config', 'opencode', 'opencode.jsonc'),
      path.join(cwd, 'opencode.json'),
      path.join(cwd, 'opencode.jsonc'),
    ],
    mcpToolName(call) {
      const meta = (call as { _meta?: unknown })._meta;
      if (meta && typeof meta === 'object') {
        const m = meta as Record<string, unknown>;
        const mcp = m.mcp as Record<string, unknown> | undefined;
        if (mcp && typeof mcp.server === 'string' && typeof mcp.tool === 'string' && mcp.server.trim() && mcp.tool.trim()) {
          return `${mcp.server}__${mcp.tool}`;
        }
      }
      return undefined;
    },
    probesModelEfforts: true,
    wakesAfterTasks: true,
  },
  cursor: {
    provider: 'cursor',
    accountId: 'cursor-main',
    title: 'Cursor',
    configDir: (home) => path.join(home, '.cursor'),
    // Written once the CLI has been used; only whether it exists is read.
    loggedIn: (home) => fs.existsSync(path.join(home, '.cursor', 'cli-config.json')),
    findBinary({ explicit, home, pathEnv }) {
      if (explicit) return path.isAbsolute(explicit) && isExecutableFile(explicit) ? explicit : undefined;
      const candidates = [path.join(home, '.local', 'bin', 'cursor-agent'), onPath('cursor-agent', pathEnv), path.join(home, '.local', 'bin', 'agent'), onPath('agent', pathEnv)];
      return candidates.find((f): f is string => Boolean(f) && isExecutableFile(f!) && isCursorBinary(f!));
    },
    // Cursor 2026.12.14 won't open a session in a folder it hasn't been told
    // to trust. --trust trusts the process's folder and marks it trusted for
    // good, as answering Cursor's own question would. Only for a thread in
    // Full access, which lets Cursor do anything there anyway, and for
    // Threadbear's own empty job folders: not an asking thread's whose folder is
    // only trusted through one above it, which needs no mark of its own.
    args: (run) => (run?.full || run?.jobFolder ? ['acp', '--trust'] : ['acp']),
    // Full access starts it with --trust (args), so a Full thread's folder
    // counts as trusted for the life of its process, a mode lowered later too.
    trusts: (cwd, o) => o?.mode === 'full' || cursorTrusts(cwd, o?.env),
    jobMarks: (cwd, env) => cursorJobMark(cwd, env),
    // A trusted folder's own Cursor settings take effect before anything
    // asks, so an asking thread doesn't trust one on your behalf.
    refuses: ({ cwd, mode, trusted, env }) =>
      mode !== 'full' && !trusted && !cursorTrusts(cwd, env)
        ? "Cursor won't open this folder until you trust it, and Threadbear only trusts a folder for Cursor in Full access, as a trusted folder's own Cursor settings take effect before anything asks you. Switch this thread to Full access, or run `agent` in this folder in Terminal and pick Trust this workspace, then send this again."
        : undefined,
    updateArgs: ['update'],
    // Nothing to set: the mode does the job. See modeFor.
    env: () => ({}),
    identifies: (init) => Boolean(init.authMethods?.some((m) => m.id === 'cursor_login')) || /cursor/i.test(init.agentInfo?.name ?? ''),
    // Cursor's own allow-list and a folder's .cursor/cli.json can approve
    // things without a request, and the docs give no way to turn that off.
    // Its ask and plan modes are read-only, so a thread that has to ask
    // runs in one of those: it can't change anything, card or no card.
    modeFor: (mode) => (mode === 'full' ? 'agent' : mode === 'plan' ? 'plan' : 'ask'),
    // Its sessions offer no usage command, so the plan is read from Cursor's
    // dashboard with the user's own API key, when they've given one.
    limits: { fetch: readCursorUsage },
    // Where a server of the user's own named threadbear would be set up
    // (AcpSession, ownShadowed): its calls would look like ours.
    mcpConfigFiles: (home, cwd) => [path.join(home, '.cursor', 'mcp.json'), path.join(cwd, '.cursor', 'mcp.json')],
    mcpToolName: cursorMcpToolName,
    wrapsMcpCalls: true,
  },
  grok: {
    provider: 'grok',
    accountId: 'grok-main',
    title: 'Grok',
    configDir: (home) => path.join(home, '.grok'),
    takesMcpServers: true,
    mcpConfigFiles: (home, cwd) => [path.join(home, '.grok', 'config.toml'), path.join(cwd, '.grok', 'config.toml')],
    // Its login; only whether it exists is read, never what it holds.
    loggedIn: (home) => fs.existsSync(path.join(home, '.grok', 'auth.json')),
    findBinary({ explicit, home, pathEnv }) {
      if (explicit) return path.isAbsolute(explicit) && isExecutableFile(explicit) ? explicit : undefined;
      const candidates = [path.join(home, '.local', 'bin', 'grok'), path.join(home, '.grok', 'bin', 'grok'), onPath('grok', pathEnv)];
      return candidates.find((f): f is string => Boolean(f) && isExecutableFile(f!) && isGrokBinary(f!));
    },
    // Threadbear's hook as a plugin (grok-guard.ts), which is what makes
    // every tool ask: a new one, named at random, for every start. Grok
    // ignores --plugin-dir in its leader mode, so never that, whatever its
    // config says.
    args: (run = {}) => ['agent', '--no-leader', '--plugin-dir', grokGuardDir(run), 'stdio'],
    guardName: guardPluginName,
    // A folder Grok trusts runs its own hooks before anything can ask, and
    // can rewrite what a call does after the guard has looked.
    trusts: (cwd) => grokTrusts(cwd),
    refuses: ({ cwd, mode, trusted }) =>
      mode !== 'full' && (trusted || grokTrusts(cwd))
        ? "Grok trusts this folder, so its own hooks would run before anything could ask you. Use Full access, or take the folder out of Grok's trusted folders (`/hooks-untrust` in Grok there), then send this again."
        : undefined,
    updateArgs: ['update'],
    // A thread's own variables come before these (AcpAdapter.env), so it
    // can't turn Grok's folder trust off (which would load a folder's hooks
    // and rules unasked) or let a sandbox approve shell commands by itself.
    // Neither can get round the hook; they're belt and braces.
    env: () => ({ GROK_FOLDER_TRUST: '1', GROK_SANDBOX_AUTO_ALLOW_BASH: 'false' }),
    identifies: (init) => Boolean(init.authMethods?.some((m) => m.id === 'grok.com')) || init._meta?.grokShell === true,
    limits: { method: GROK_BILLING_METHOD, read: grokLimits },
    // Grok offers no session modes over ACP: the hook makes every mode ask,
    // and each request is answered from the thread's mode (AcpSession).
    modeFor: () => undefined,
    // An MCP tool is called through Grok's use_tool, naming it.
    mcpToolName(call) {
      const input = call.rawInput;
      if (input && typeof input === 'object' && !Array.isArray(input)) {
        const r = input as Record<string, unknown>;
        if (r.variant === 'UseTool' && typeof r.tool_name === 'string' && r.tool_name.trim()) return r.tool_name;
      }
      return undefined;
    },
  },
  antigravity: ANTIGRAVITY,
};

export const ACP_PROVIDERS = Object.keys(ACP_AGENTS) as AcpProvider[];

// The logins an ACP agent gives: at most one each, as these CLIs have one
// per machine.
export function acpAccounts(o: { paths?: Partial<Record<AcpProvider, string>>; home?: string; pathEnv?: string } = {}): Account[] {
  const home = o.home ?? os.homedir();
  const pathEnv = o.pathEnv ?? process.env.PATH ?? '';
  const out: Account[] = [];
  for (const p of ACP_PROVIDERS) {
    const agent = ACP_AGENTS[p];
    const binary = agent.findBinary({ explicit: o.paths?.[p], home, pathEnv });
    if (!binary || !agent.loggedIn(home, binary)) continue;
    out.push({ id: agent.accountId, provider: p, title: agent.title, configDir: agent.configDir(home, binary) });
  }
  return out;
}
