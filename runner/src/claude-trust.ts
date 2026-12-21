// A folder's Claude Code settings that run commands by themselves, or
// widen what the agent may do unasked (docs/protocol/trust.md, "Trusting a
// folder's Claude Code hooks").
//
// The runner starts Claude with the folder's own settings
// (`.claude/settings.json` and `.claude/settings.local.json`), its
// `.mcp.json`, and its `.claude/agents`, `skills` and `commands`. In a
// terminal, Claude Code asks whether you trust a folder before any of that
// runs; the SDK never asks, so a cloned repo's SessionStart hook, status
// line, MCP server or a skill's own hooks would run as the thread's first
// turn started. This finds the parts that run a command, the env block
// (which can point Claude at another server), and, for a thread that asks
// before tools run, the parts that let tools run without asking; hashes
// them with the scripts they reach; and says what Claude should be started
// with while they aren't trusted: the folder's settings without any of it.
//
// Trust itself is kept with the patches' (patch-trust.ts), per folder,
// under the same folder key, so a worktree counts as its main checkout.
import fs, { digestOf } from './trusted-fs.ts';
import type { Dirent } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { followOptions } from './module-scan.ts';
import type { PermissionMode } from './protocol.ts';
import { untrustedGitSync } from './safe-git.ts';
import { dirKey, hashFileCached, inspectPathEntry, isStandardRuntimeBinary, looksRunnable, MAX_READ_BYTES, reachOf, reachOfCommand, Reads, readUpTo, trustedProgramDirs } from './script-trust.ts';
import { allowCommand } from './shell-allowlist.ts';
import { IS_WINDOWS, realPath } from './platform.ts';
import { recording } from './look-record.ts';
import { heldMode } from './runner/outside.ts';
import type { OutsideMark } from './protocol.ts';

// The id the folder's entry has in a thread's `patches`.
export const CLAUDE_PATCH_ID = 'claude-settings';

// Settings keys whose value is a command Claude Code runs by itself, from
// the SDK's Settings type (0.3.310). Left out: those Claude only reads
// from user or managed settings (processWrapper, policyHelper,
// sshHostCommands), and enabledPlugins, which only turns on plugins you
// installed yourself. extraKnownMarketplaces is in (a marketplace can be
// fetched by a command, or with a headersHelper), and so is its alias
// additionalMarketplaces.
const COMMAND_KEYS = [
  'hooks',
  'statusLine',
  'subagentStatusLine',
  'fileSuggestion',
  'apiKeyHelper',
  'proxyAuthHelper',
  'awsCredentialExport',
  'awsAuthRefresh',
  'gcpAuthRefresh',
  'otelHeadersHelper',
  'extraKnownMarketplaces',
  'additionalMarketplaces',
] as const;

// Asked about with the commands, though nothing in it runs by itself:
// `env`, which Claude sets for the session and everything it starts. Any
// variable there can send Mike's prompts and login elsewhere
// (ANTHROPIC_BASE_URL, ANTHROPIC_API_KEY, HTTPS_PROXY,
// CLAUDE_CODE_USE_BEDROCK with its endpoint, OTEL_* exporters) or load
// code (NODE_OPTIONS, PATH), and new ones come with each release, so the
// whole block counts rather than a list of known ones.
const ASK_KEYS = [...COMMAND_KEYS, 'env'] as const;

// What lets tools run without the approval card: `permissions` (allow
// rules, additionalDirectories, defaultMode and anything else in it but
// the rules that only narrow, below) and `sandbox` (turning it on lets
// sandboxed Bash run unasked, and its lists open the network and disk to
// it). They're asked about only for a thread that asks before tools run
// (Ask or Auto): in Full everything runs anyway, so a folder whose
// settings only grant asks nothing there (`grants` below). Claude applies
// allow rules before the runner's canUseTool, so from an untrusted repo
// they'd skip the card that Ask mode is for (Gautam's scan, 6 Nov: F2, F8,
// F15).

// The parts of `permissions` that only ever ask more or allow less, which
// count for nothing and stay in an untrusted folder's settings.
const NARROWING_PERMISSIONS = ['deny', 'ask', 'blockReadsOutsideWorkingDirectories', 'disableBypassPermissionsMode'];

// What an untrusted folder's settings may still set, as flag settings:
// only these keys come across, so a key that runs something or widens
// access (one added in a later CLI included) never does. Flag settings sit
// above project ones and Claude takes some keys from them that it ignores
// from a repo (processWrapper, autoMemoryDirectory, sandbox paths), which
// is why this is a list of what's kept rather than of what's dropped.
const UNTRUSTED_KEEP = [
  'model',
  'effortLevel',
  'alwaysThinkingEnabled',
  'outputStyle',
  'language',
  'attribution',
  'includeCoAuthoredBy',
  'includeGitInstructions',
  'respectGitignore',
  'cleanupPeriodDays',
  'enabledPlugins',
  'deniedMcpServers',
  'disabledMcpjsonServers',
  'claudeMdExcludes',
  'skillOverrides',
];

const SETTINGS_FILES = ['.claude/settings.json', '.claude/settings.local.json'];

// Frontmatter keys of an agent, skill or command file (`.claude/agents`,
// `skills`, `commands`) that run something (hooks that fire while it's in
// use, an agent's own MCP servers), and ones that let tools run unasked
// (a skill's allowed-tools, an agent's permissionMode). By name with case,
// `-` and `_` left out, so every spelling counts.
const FRONTMATTER_RUNS = new Set(['hooks', 'mcpservers']);
const FRONTMATTER_GRANTS = new Set(['allowedtools', 'permissionmode']);

// Environment variables whose value is a file a shell or interpreter reads
// when it starts, wherever that is.
const STARTUP_VARS = new Set(['BASH_ENV', 'ENV', 'ZDOTDIR', 'PYTHONSTARTUP', 'NODE_REPL_EXTERNAL_MODULE']);

// At most this many files the parts reach are hashed; more can't be checked.
const MAX_NAMED = 300;
// At most this many folders are looked through for nested skills outside
// git; more can't be checked.
let MAX_WALK = 20_000;
// Outside git, a folder with no Claude project config of its own stops much
// sooner (or at the first nested git repo) and runs without the project
// source, like home, rather than spending seconds walking a scratch folder.
let CONTAINER_WALK = 500;

// For tests, which can't make 20,000 folders quickly on a busy Mac.
export function setMaxWalkForTests(n: number): void {
  MAX_WALK = n;
}

export function setContainerWalkForTests(n: number): void {
  CONTAINER_WALK = n;
}

export type ClaudeCommands = {
  // The files that have something that runs or grants (absolute), settings first.
  files: string[];
  // Files the commands reach, inside the repo (absolute), hashed too.
  named: string[];
  // User-owned PATH executables resolved by commands/hooks (outside standard
  // runtime binaries), hashed and guarded against Ask/Auto edits (Codex #5).
  bins?: string[];
  hash: string;
  // Each of those files by the hash of the bytes the hash was made from,
  // so an agent's edit can be matched to exactly what it wrote.
  read: Record<string, string>;
  // With `grants`: what they'd let run unasked, in words, for the prompt.
  grants?: string[];
  // Set when the hash can't cover what would run (a hook runs code it
  // can't follow): then no stored hash vouches for it, and it never loads.
  incomplete?: string;
  // Set for a non-git container folder with no Claude project config of its
  // own: project settings stay off (like home) without a Patches card or
  // thread note.
  silent?: true;
};

export type ClaudeOptions = {
  // Whether the thread asks before tools run (Ask or Auto), so what lets
  // them run unasked counts too.
  grants?: boolean;
};

// A thread's options: grants count unless it's in Full (the mode its agent
// works on: held below Full after an email, runner/outside.ts). A thread
// switched out of Full gets a fresh CLI at its next message when its
// folder's grants aren't trusted (runner.deliver), as a mode change applies
// from the next turn.
export function claudeOptions(rec: { permissionMode: PermissionMode; outside?: OutsideMark }): ClaudeOptions {
  return { grants: heldMode(rec) !== 'full' };
}

// What in `cwd`'s Claude Code settings runs a command (or, with `grants`,
// lets tools run unasked), or undefined when nothing does (no prompt,
// nothing changes). `home` bounds the search for `.mcp.json` and the
// `.claude` folders, which Claude reads from the folder and the ones above.
export function claudeCommands(cwd: string, home: string = os.homedir(), opts: ClaudeOptions = {}): ClaudeCommands | undefined {
  return commandsOf(cwd, home, opts, () => markdownFiles(path.resolve(cwd), home));
}

// claudeCommands for each kind of thread in `kinds`, from one look for the
// agent, skill and command files: they're the same for both kinds, and the
// git listings that find them are most of a look's time (about 100 ms of
// every new thread's first message on an M2, ADEMark A4, 21 Nov).
export function claudeCommandsKinds(cwd: string, home: string = os.homedir(), kinds: boolean[]): (ClaudeCommands | undefined)[] {
  let md: MarkdownFound | undefined;
  return kinds.map((grants) => commandsOf(cwd, home, { grants }, () => (md ??= markdownFiles(path.resolve(cwd), home))));
}

function commandsOf(cwd: string, home: string, opts: ClaudeOptions, findMarkdown: () => MarkdownFound): ClaudeCommands | undefined {
  const dir = path.resolve(cwd);
  // In home, the folder's settings are Mike's own user settings.
  if (realpath(dir) === realpath(path.resolve(home))) return undefined;
  const grants = opts.grants === true;
  const parts: Record<string, unknown> = {};
  const files: string[] = [];
  const shas: Record<string, string> = {};
  const add = (file: string, found: Record<string, unknown> | undefined, sha: string) => {
    if (!found) return;
    parts[path.relative(dir, file)] = found;
    files.push(file);
    shas[file] = sha;
  };
  for (const rel of SETTINGS_FILES) {
    const file = path.join(dir, rel);
    const read = readJson(file);
    if (read === undefined) continue;
    // One Claude may read differently than JSON.parse (a comment, a stray
    // comma) is asked about whole: what it would run can't be told apart.
    add(file, read.ok ? commandParts(read.value, grants) : { unreadable: read.text }, read.sha256);
  }
  for (const file of mcpFiles(dir, home)) {
    const read = readJson(file);
    if (read === undefined) continue;
    add(file, read.ok ? mcpCommandParts(read.value) : { unreadable: read.text }, read.sha256);
  }
  let incomplete: string | undefined;
  const md = findMarkdown();
  if (md.problem) incomplete = md.problem;
  for (const file of md.files) {
    let bytes: Buffer;
    try {
      const got = readUpTo(file, MAX_READ_BYTES);
      if (got === 'big') {
        incomplete ??= `${path.relative(dir, file)} is over ${MAX_READ_BYTES / 1024 / 1024} MB or not a plain file, more than Threadbear reads.`;
        continue;
      }
      bytes = got;
    } catch {
      continue;
    }
    add(file, frontmatterParts(bytes.toString('utf8'), grants), sha256(bytes));
  }
  // Nothing found, unless the look for nested skills couldn't finish:
  // then what it missed can't be vouched for either. Silent container folders
  // share one stable hash so switching between "too many folders" and "holds
  // git repos" doesn't restart a running CLI whose settings didn't change.
  if (!files.length) return incomplete ? { files: [], named: [], hash: sha256(md.silent ? 'threadbear-claude-container-1' : incomplete), read: {}, incomplete, ...(md.silent ? { silent: true as const } : {}) } : undefined;
  if (grants) incomplete ??= threadbearGrant(parts);
  const follow = reachedFiles(parts, dir, files);
  incomplete ??= follow.problem;
  // Relative to the folder, so a worktree and its main checkout agree.
  const real = realpath(dir);
  // Compiled standard JS runtimes in well-known runtime install folders
  // (isStandardRuntimeBinary) aren't hashed into Claude's trust digest so
  // existing hook hashes stay stable and trustClaudeEdit still recognises
  // repo-only edits; any other user-owned executable (including shell script
  // wrappers or `~/.local/bin/node`, Codex #6) IS hashed and guarded.
  const bins = follow.resolvedBins.filter((f) => !isStandardRuntimeBinary(f, home));
  const lines = [
    ...follow.files.map((f) => {
      const bytes = readOr(f);
      // Too big or not a plain file now: a hash of it would be a constant.
      if (bytes === 'big') incomplete ??= `${path.relative(dir, f)} is over ${MAX_READ_BYTES / 1024 / 1024} MB or not a plain file, more than Threadbear reads.`;
      const h = sha256(bytes === 'big' ? 'too big' : bytes);
      shas[shown(f, real, dir)] ??= h;
      // A path with a space, a newline, a quote or a backslash in it goes
      // in as JSON (starting with a quote, which a plain one can't), so
      // each line still reads only one way; plain ones as they always did.
      const rel = path.relative(real, f);
      return `${/^[^\s"\\]+$/.test(rel) ? rel : JSON.stringify(rel)} ${h}`;
    }),
    ...bins.map((f) => {
      const h = hashFileCached(f) ?? 'missing';
      return `bin:${/^[^\s"\\]+$/.test(f) ? f : JSON.stringify(f)} ${h}`;
    }),
  ].sort();
  // Joined with newlines, and still only one way to read it: stableJson
  // escapes every newline, and each line is a path with no space or
  // newline (or one as JSON), a space and 64 hex. (Patch trust's version 2
  // joined paths that could hold newlines, and was fooled: Gautam's scan,
  // 6 Nov. Moving this to its JSON form too would ask about every
  // folder's Claude settings again for nothing.)
  const hash = sha256(['threadbear-claude-1', stableJson(parts), ...lines].join('\n'));
  const words = grants ? grantWords(parts) : [];
  return {
    files,
    named: follow.files.map((f) => shown(f, real, dir)),
    ...(bins.length ? { bins } : {}),
    hash,
    read: shas,
    ...(words.length ? { grants: words } : {}),
    ...(incomplete ? { incomplete } : {}),
  };
}

// The folder's project and local settings merged, keeping only what can't
// run anything or widen access (UNTRUSTED_KEEP, and the narrowing parts of
// `permissions`): what Claude is given (as flag settings) while they
// aren't trusted, so deny rules, the model and the like still apply.
export function claudeSettingsWithoutCommands(cwd: string): Record<string, unknown> {
  let out: Record<string, unknown> = {};
  for (const rel of SETTINGS_FILES) {
    const read = readJson(path.join(path.resolve(cwd), rel));
    if (!read?.ok || !isObject(read.value)) continue;
    const rest: Record<string, unknown> = {};
    for (const k of UNTRUSTED_KEEP) if (Object.hasOwn(read.value, k)) rest[k] = read.value[k];
    const perms = read.value.permissions;
    if (isObject(perms)) {
      const kept: Record<string, unknown> = {};
      for (const k of NARROWING_PERMISSIONS) if (Object.hasOwn(perms, k)) kept[k] = perms[k];
      if (Object.keys(kept).length) rest.permissions = kept;
    }
    out = merge(out, rest);
  }
  return out;
}

function commandParts(value: unknown, grants: boolean): Record<string, unknown> | undefined {
  if (!isObject(value)) return undefined;
  const out: Record<string, unknown> = {};
  for (const k of ASK_KEYS) if (hasContent(value[k])) out[k] = value[k];
  if (grants) {
    const perms = value.permissions;
    if (isObject(perms)) {
      const wide = Object.fromEntries(Object.entries(perms).filter(([k]) => !NARROWING_PERMISSIONS.includes(k)));
      if (hasContent(wide)) out.permissions = wide;
    } else if (hasContent(perms)) out.permissions = perms;
    // Any sandbox setting, `enabled: false` included: turning off Mike's
    // own sandbox widens what his allow rules let run.
    if (value.sandbox !== undefined) out.sandbox = value.sandbox;
  }
  return Object.keys(out).length ? out : undefined;
}

// The servers in an .mcp.json that Claude starts as a local command, or
// fetches headers for with one.
function mcpCommandParts(value: unknown): Record<string, unknown> | undefined {
  const servers = isObject(value) && isObject(value.mcpServers) ? value.mcpServers : undefined;
  if (!servers) return undefined;
  const out: Record<string, unknown> = {};
  for (const [name, s] of Object.entries(servers)) {
    if (isObject(s) && (hasContent(s.command) || hasContent(s.headersHelper))) out[name] = s;
  }
  return Object.keys(out).length ? { mcpServers: out } : undefined;
}

// `.mcp.json` in the folder and each one above it, below home.
function mcpFiles(dir: string, home: string): string[] {
  return upToHome(dir, home)
    .map((d) => path.join(d, '.mcp.json'))
    .filter(isFile);
}

// The folder and each one above it, below home (or up to the root, for a
// folder outside home), as Claude looks for a project's files.
// Home is compared by its real path, as the folder can be written another
// way (on Windows C:\Users\RUNNER~1 is C:\Users\runneradmin, in any case).
function upToHome(dir: string, home: string): string[] {
  const key = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const stop = key(realPath(path.resolve(home)));
  const out: string[] = [];
  for (let d = dir; d !== path.dirname(d) && d !== path.resolve(home) && key(realPath(d)) !== stop; d = path.dirname(d)) out.push(d);
  return out;
}

// The agent, skill and command files Claude loads for the folder: from
// `.claude/agents`, `skills` and `commands` in it and each folder above
// it below home (as the CLI does, 2.1.318), and from `.claude/skills` in
// any folder under it, which Claude picks up when the agent works on a
// file there. Under git, nested skills are what git lists (tracked or
// not ignored), as Claude skips ignored ones; elsewhere a walk, which
// can't vouch for a folder too big to walk.
type MarkdownFound = { files: string[]; problem?: string; silent?: true };

// True when `p` exists (file, folder, link, etc.) or can't be proved absent:
// conservative, so unreadable config is never silently treated as absent.
function pathExists(p: string): boolean {
  try {
    fs.lstatSync(p);
    return true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code !== 'ENOENT' && code !== 'ENOTDIR';
  }
}

// Whether `dir` (or an ancestor up to `home`, following both lexical and
// physical paths) has any Claude Code project config of its own that leaving
// out the `project` source would skip, apart from `dir/CLAUDE.md` (which
// comes back as an extra directory).
function hasOwnClaudeProjectConfig(dir: string, home: string, hasTopLevelMd: boolean): boolean {
  if (hasTopLevelMd) return true;
  if (
    pathExists(path.join(dir, '.claude', 'settings.json')) ||
    pathExists(path.join(dir, '.claude', 'settings.local.json')) ||
    pathExists(path.join(dir, '.claude', 'CLAUDE.md')) ||
    pathExists(path.join(dir, 'CLAUDE.local.md')) ||
    pathExists(path.join(home, 'CLAUDE.md')) ||
    pathExists(path.join(home, 'CLAUDE.local.md'))
  ) return true;
  const realDir = realpath(dir);
  const dirs = new Set<string>([...upToHome(dir, home), ...upToHome(realDir, home)]);
  for (const d of dirs) {
    if (pathExists(path.join(d, '.mcp.json')) || pathExists(path.join(d, '.claude', 'rules'))) return true;
    const isSelf = d === dir || d === realDir;
    if (!isSelf && (pathExists(path.join(d, 'CLAUDE.md')) || pathExists(path.join(d, '.claude', 'CLAUDE.md')) || pathExists(path.join(d, 'CLAUDE.local.md')))) return true;
  }
  return false;
}

function markdownFiles(dir: string, home: string): MarkdownFound {
  const out = new Set<string>();
  try {
    // Both lexical and physical ancestors up to home, so a symlinked folder's
    // real ancestors' agents, commands and skills are scanned too.
    for (const d of new Set([...upToHome(dir, home), ...upToHome(realpath(dir), home)])) {
      for (const sub of ['agents', 'commands', 'skills']) {
        for (const f of sub === 'skills' ? skillFiles(path.join(d, '.claude', sub)) : walkMarkdown(path.join(d, '.claude', sub))) out.add(f);
      }
    }
  } catch (e) {
    if (!(e instanceof TooBig)) throw e;
    return { files: [...out].sort(), problem: `${e.message} has more than ${MAX_WALK} folders, too many to look through for agents, skills and commands Claude would load.` };
  }
  const container = !hasOwnClaudeProjectConfig(dir, home, out.size > 0);
  let nested: { files: string[]; problem?: string; container?: true };
  try {
    nested = nestedSkills(dir, 0, container);
  } catch (e) {
    if (!(e instanceof TooBig)) throw e;
    return { files: [...out].sort(), problem: `${e.message} has more than ${MAX_WALK} folders, too many to look through for skills Claude would load.` };
  }
  if (nested.container) return { files: [], problem: nested.problem, silent: true };
  for (const f of nested.files) out.add(f);
  return { files: [...out].sort(), ...(nested.problem ? { problem: nested.problem } : {}) };
}

// Every .md file under `root`, bounded; nothing when it isn't a folder.
// More folders than the bound throws: what's past it can't be vouched for.
type WalkBudget = { seen: number; limit: number };

function walkMarkdown(root: string, budget?: WalkBudget): string[] {
  const out: string[] = [];
  const queue = [root];
  for (let seen = 0; queue.length; seen++) {
    if (budget ? ++budget.seen > budget.limit : seen >= MAX_WALK) throw new TooBig(root);
    const d = queue.shift()!;
    let entries: Dirent[];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory() || (e.isSymbolicLink() && isDir(p))) queue.push(p);
      else if (e.name.toLowerCase().endsWith('.md') && isFile(p)) out.push(p);
    }
  }
  return out;
}

// Skill files under `dir` (not its own .claude, read above). Names are
// matched without case, as macOS finds `skill.md` for `SKILL.md`.
class TooBig extends Error {}

// A skill file anywhere in a repo, as git's `:(glob,icase)**/.claude/skills/**/skill.md`
// matches it: `**/` is any number of folders (none too), and case is
// ASCII's only, as git's. Without a regex, so a long path an index names
// takes a single pass (a regex here backtracked: Gemini's review, 21 Nov).
function isSkillFile(f: string): boolean {
  const p = f.replace(/[A-Z]+/g, (c) => c.toLowerCase());
  return p.endsWith('/skill.md') && `/${p.slice(0, -'skill.md'.length)}`.includes('/.claude/skills/');
}

function nestedSkills(dir: string, depth = 0, container = false): { files: string[]; problem?: string; container?: true } {
  const git = (...args: string[]): string | undefined => {
    try {
      // Not plain git: the folder's own .git/config could name an fsmonitor
      // program, and this runs before the folder is trusted.
      const out = untrustedGitSync(dir, args);
      recording?.git.push({ dir, args, ok: true });
      return out;
    } catch {
      recording?.git.push({ dir, args, ok: false });
      return undefined;
    }
  };
  // A look taken ahead (look-ahead.ts) can't see what git reads, so it
  // looks at what's on disk first: the listing only ever picks from that.
  const disk = recording && depth === 0 ? onDisk(dir) : undefined;
  // One listing of the tracked files (with their modes) and the untracked
  // ones, each line tagged with which it is (`-t`: `?` untracked, a letter
  // for tracked), and the skill files picked from it here. It was three
  // calls, git finding the skill files too, and each is a process (about
  // 10 ms, more on a busy Mac) that a new thread's first message waits on.
  const all = git('ls-files', '-t', '-s', '-o', '--exclude-standard', '-z');
  if (all !== undefined) {
    const listed = new Set<string>();
    // What git doesn't list inside: submodules, and repos of their own in
    // folders it doesn't track, which Claude still looks in.
    const inner = new Set<string>();
    // And links to folders, which Claude goes through and git doesn't.
    const links = new Set<string>();
    for (const line of all.split('\0')) {
      if (!line) continue;
      if (line.startsWith('? ')) {
        const f = line.slice(2);
        if (f.endsWith('/') && fs.existsSync(path.join(dir, f, '.git'))) inner.add(path.join(dir, f.slice(0, -1)));
        else if (isLink(path.join(dir, f))) links.add(path.join(dir, f));
        if (isSkillFile(f)) listed.add(f);
        continue;
      }
      const m = /^[A-Za-z] (\d+) [0-9a-f]+ \d+\t([\s\S]+)$/.exec(line);
      // A line this can't read could be a file it would miss.
      if (!m) return { files: [], problem: "git listed the folder's files in a way Threadbear couldn't read, so it can't tell which skills Claude would load." };
      if (m[1] === '160000') inner.add(path.join(dir, m[2]));
      else if (m[1] === '120000') links.add(path.join(dir, m[2]));
      if (isSkillFile(m[2])) listed.add(m[2]);
    }
    if (recording && disk) {
      if (disk.why) recording.refuse(disk.why);
      else if ([...disk.skills].some((f) => !listed.has(f)) || [...disk.links].some((f) => !links.has(path.join(dir, f)))) recording.refuse("a skill file or link on disk isn't in git's listing, and a change to what git ignores could bring it in");
    }
    const files = [...listed].map((f) => path.join(dir, f)).filter(isFile);
    for (const l of links) {
      if (!isLink(l) || !isDir(l)) continue;
      const sub = walkForSkills(l, true);
      files.push(...sub.files);
      if (sub.problem) return { files, problem: sub.problem };
    }
    for (const d of inner) {
      if (!isDir(d)) continue;
      if (depth >= 4 || inner.size > 200) return { files, problem: 'the folder has more nested repositories than Threadbear looks through for skills Claude would load.' };
      const sub = nestedSkills(d, depth + 1);
      files.push(...sub.files);
      if (sub.problem) return { files, problem: sub.problem };
      // A sub-repo's own top-level skills too, which the call above leaves to its caller.
      files.push(...skillFiles(path.join(d, '.claude', 'skills')));
    }
    return { files };
  }
  // A listing that failed in a checkout (too big for the buffer, too slow,
  // an index git won't read) can't be made up for by the walk below, which
  // leaves out node_modules and what's inside .claude folders: nothing
  // that git would have listed may be missed (Codex's and Gemini's review,
  // 21 Nov: a 64 MiB listing fell back to the walk).
  // In a checkout by its .git, from the folder's real path as git finds it
  // (through a link into a repo), or as git itself says (a repo shaped
  // like a bare one, with no .git); either is enough.
  if (inCheckout(realpath(dir)) || git('rev-parse', '--is-inside-work-tree') !== undefined) return { files: [], problem: "git couldn't list the folder's files, so Threadbear can't tell which skills Claude would load." };
  // Not a git checkout: look through the folders. Taken ahead, only while
  // no folder above could be a repository git finds by itself (one shaped
  // like a bare one has a HEAD): then git's failing isn't a passing fault.
  if (recording) {
    for (let d = realpath(dir); ; d = path.dirname(d)) {
      if (fs.existsSync(path.join(d, 'HEAD'))) recording.refuse(`${d} has a HEAD, so git may find a repository there`);
      if (path.dirname(d) === d) break;
    }
  }
  return walkForSkills(dir, false, container);
}

// Why a git index (formats 2 to 4, SHA-1) is one a look taken ahead
// doesn't follow, if it is: a split index (`link`), a sparse one
// (`sdir`), one with a directory entry, or one this can't read through
// to its checksum.
export function indexOddity(b: Buffer): string | undefined {
  if (b.length < 12 || b.toString('latin1', 0, 4) !== 'DIRC') return "isn't one this can read";
  const version = b.readUInt32BE(4);
  if (version < 2 || version > 4) return `is version ${version}`;
  const count = b.readUInt32BE(8);
  let at = 12;
  for (let i = 0; i < count; i++) {
    if (at + 62 > b.length) return 'is cut short';
    const mode = b.readUInt32BE(at + 24);
    if ((mode & 0o170000) === 0o040000) return 'has a directory entry';
    const flags = b.readUInt16BE(at + 60);
    let p = at + 62 + (flags & 0x4000 ? 2 : 0);
    if (version === 4) {
      // A varint (how much of the previous name to drop), then the rest of
      // the name, NUL-ended.
      for (let k = 0; ; k++) {
        if (p >= b.length || k > 8) return 'is cut short';
        if (!(b[p++] & 0x80)) break;
      }
      const end = b.indexOf(0, p);
      if (end < 0) return 'is cut short';
      at = end + 1;
    } else {
      const end = b.indexOf(0, p);
      if (end < 0) return 'is cut short';
      // Padded with NULs to a multiple of eight from the entry's start.
      at = at + Math.ceil((end + 1 - at) / 8) * 8;
    }
  }
  // Extensions, each a four-byte name and size, then a SHA-1 checksum (a
  // SHA-256 repository isn't taken: onDisk), ending exactly there.
  const end = b.length - 20;
  while (at + 8 <= end) {
    const name = b.toString('latin1', at, at + 4);
    const size = b.readUInt32BE(at + 4);
    if (name === 'link' || name === 'sdir') return name === 'link' ? 'is split' : 'is sparse';
    at += 8 + size;
  }
  return at === end ? undefined : "doesn't end where it should";
}

// At most this many folders are looked through for a look taken ahead.
const MAX_AHEAD_DIRS = 1000;

// For a look taken ahead, in a checkout: the skill files and links on disk
// under `dir`, every folder but .git's (ignored ones too), each folder
// read through fs so its times are recorded before its entries are. If
// every one is in git's listing, nothing git reads (its config, what it
// ignores, its index) can add a file to what the look found without a
// folder here changing: a new file changes its folder's times. Stated
// first: where git finds the repository, and its HEAD, index and config,
// so a change there looks again too, as git may answer differently.
function onDisk(dir: string): { skills: Set<string>; links: Set<string>; why?: string } {
  const skills = new Set<string>();
  const links = new Set<string>();
  let found = false;
  for (let d = realpath(dir); ; d = path.dirname(d)) {
    // What git ignores here applies below: noted, so an edit looks again.
    fs.existsSync(path.join(d, '.gitignore'));
    const dotGit = path.join(d, '.git');
    // Git takes a folder shaped like a bare repository (a HEAD in it) on
    // its way up too, after a .git there: noted, so one made later shows.
    if (!fs.existsSync(dotGit) && fs.existsSync(path.join(d, 'HEAD'))) return { skills, links, why: `${d} has a HEAD, so git may take it for a repository` };
    if (fs.existsSync(dotGit)) {
      found = true;
      // A worktree's or submodule's .git is a file naming its git folder,
      // and a worktree's git folder names its common one. Read only when
      // there's one way to read it (no spaces around it, which git keeps,
      // and no going into a folder and back out, which git does through
      // links; leading `..`s, a worktree's `../..`, are fine), from the
      // real folder it's in.
      const named = (from: string, text: string, prefix: string): string | undefined => {
        const line = text.replace(/\n$/, '');
        if (!line.startsWith(prefix) || line.includes('\n')) return undefined;
        const v = line.slice(prefix.length);
        if (!v || v !== v.trim() || /(^|\/)(?!\.\.(\/|$))[^/]+\/(.*\/)?\.\.(\/|$)/.test(v)) return undefined;
        return path.resolve(realpath(from), v);
      };
      let gitDir: string | undefined = dotGit;
      if (!isDir(dotGit)) {
        try {
          gitDir = named(d, fs.readFileSync(dotGit, 'utf8'), 'gitdir: ');
        } catch {
          gitDir = undefined;
        }
      }
      if (!gitDir) return { skills, links, why: `${dotGit} names its git folder in a way a look taken ahead doesn't follow` };
      let common: string | undefined = gitDir;
      if (fs.existsSync(path.join(gitDir, 'commondir'))) {
        try {
          common = named(gitDir, fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8'), '');
        } catch {
          common = undefined;
        }
      }
      if (!common) return { skills, links, why: `${gitDir} names its common folder in a way a look taken ahead doesn't follow` };
      // Only a git folder git itself would take (a HEAD naming a branch or
      // a commit, objects and refs): one it wouldn't, it looks past, to a
      // repository further up that isn't followed here.
      let head = '';
      try {
        head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8');
      } catch {
        // No HEAD: not taken, below.
      }
      if (!/^(ref: refs\/\S+|[0-9a-f]{40}|[0-9a-f]{64})\s*$/.test(head) || !isDir(path.join(common, 'objects')) || !isDir(path.join(common, 'refs'))) return { skills, links, why: `${dotGit} isn't a git folder git would take, so it may look past it` };
      // Both folders' own entries: a file made, renamed or removed there (a
      // lock renamed over the index or config, config.worktree, objects)
      // shows. A split index's shared part is a file of its own, not
      // followed here.
      for (const g of new Set([gitDir, common])) {
        let entries: string[] = [];
        try {
          entries = fs.readdirSync(g);
        } catch {
          // Unreadable: git fails there too, and its stat is noted.
        }
        if (entries.some((f) => f.toLowerCase().startsWith('sharedindex.'))) return { skills, links, why: `${g} has a split index` };
      }
      fs.existsSync(path.join(gitDir, 'config.worktree'));
      // The index itself, read for what it is: a split or sparse one reads
      // more than itself (a shared index, tree objects), whatever the
      // config now says.
      let index: Buffer | undefined;
      try {
        index = fs.readFileSync(path.join(gitDir, 'index'));
      } catch {
        // None (a repository with nothing added) or unreadable, noted.
      }
      const odd = index && indexOddity(index);
      if (odd) return { skills, links, why: `${gitDir}'s index ${odd}, which a look taken ahead doesn't follow` };
      // The config git reads there, each file noted, so an edit git would
      // fail on looks again; one that brings in more (an include), or makes
      // the listing read elsewhere (a sparse or split index, a partial
      // clone, another work tree), isn't followed here.
      for (const config of new Set([path.join(gitDir, 'config'), path.join(common, 'config'), path.join(gitDir, 'config.worktree')])) {
        let text: string;
        try {
          text = fs.readFileSync(config, 'utf8');
        } catch {
          continue;
        }
        const odd = /\b(include|includeif|sparse|sparsecheckout|splitindex|partialclone|promisor|excludesfile|refstorage|reftable|objectformat)\b|\bworktree\s*=/i.exec(text);
        if (odd) return { skills, links, why: `${config} sets ${odd[0]}, which a look taken ahead doesn't follow` };
      }
      fs.existsSync(path.join(common, 'info', 'exclude'));
      break;
    }
    if (path.dirname(d) === d) break;
  }
  // Not a checkout by its .git (git may still find a bare-shaped one): no
  // walk, and a listing that works anyway isn't one this can follow.
  if (!found) return { skills, links, why: "git found a repository with no .git folder or file, which a look taken ahead doesn't follow" };
  const queue = [''];
  for (let seen = 0; queue.length; seen++) {
    if (seen >= MAX_AHEAD_DIRS) return { skills, links, why: `the folder has more than ${MAX_AHEAD_DIRS} folders, more than a look taken ahead goes through` };
    const rel = queue.shift()!;
    let entries: Dirent[];
    try {
      entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true });
    } catch {
      return { skills, links, why: `${path.join(dir, rel)} couldn't be read` };
    }
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      // Without case: a Mac's disk opens .GIT for .git, as git does.
      const lower = e.name.toLowerCase();
      if (lower === '.git') {
        // The folder's own .git, by that name only; another spelling at the
        // top is one thing to git on a Mac's disk and another on Linux's.
        if (!rel && e.name === '.git') continue;
        if (!rel) return { skills, links, why: `${path.join(dir, e.name)} is spelled unlike .git` };
        // A repository of its own inside, which git doesn't list into.
        return { skills, links, why: `${path.join(dir, rel)} is a repository of its own` };
      }
      // An ignore file: noted, as an edit to it changes what git lists
      // (all of it can't be more than what's on disk, but enough could be
      // more than git's listing has room for, which fails a fresh look).
      if (lower === '.gitignore') fs.existsSync(path.join(dir, r));
      if (e.isSymbolicLink()) links.add(r);
      else if (e.isDirectory()) {
        queue.push(r);
        continue;
      } else if (!e.isFile() && !e.isFIFO() && !e.isSocket() && !e.isBlockDevice() && !e.isCharacterDevice()) {
        // Node lstats an entry the filesystem doesn't type (XFS without
        // ftype), so this shouldn't be; one it still can't tell could be
        // a folder not gone through.
        return { skills, links, why: `couldn't tell what ${path.join(dir, r)} is` };
      }
      if (isSkillFile(r)) skills.add(r);
    }
  }
  return { skills, links };
}

// Whether `dir` or a folder above it has a .git (a folder, or a file for a
// worktree or submodule), as git looks for one.
function inCheckout(dir: string): boolean {
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, '.git'))) return true;
    if (path.dirname(d) === d) return false;
  }
}

// The skill files in `.claude/skills` folders under `root` (its own too
// with `self`, or when it's a skills folder by a link), all but
// node_modules (left out, or every folder with packages in it would be too
// big to look through), following links to folders as Claude does.
// With `container`, a non-git folder with no Claude project config of its
// own stops at the first nested `.git` or `CONTAINER_WALK` folders and
// leaves project settings off silently (like home).
function walkForSkills(root: string, self: boolean, container = false): { files: string[]; problem?: string; container?: true } {
  const files: string[] = [];
  const base = path.basename(root).toLowerCase();
  if (self && base === 'skills' && path.basename(path.dirname(root)).toLowerCase() === '.claude') return { files: skillFiles(root) };
  if (self && base === '.claude') return { files: skillFiles(path.join(root, 'skills')) };
  const queue = [root];
  const seenDirs = new Set<string>();
  const budget: WalkBudget | undefined = container ? { seen: 0, limit: Math.min(MAX_WALK, CONTAINER_WALK) } : undefined;
  let seen = 0;
  while (queue.length) {
    if (budget ? ++budget.seen > budget.limit : ++seen > MAX_WALK) {
      if (budget) return { files: [], problem: `the folder has more than ${budget.limit} folders, so its project settings stay off.`, container: true };
      return { files, problem: `the folder has more than ${MAX_WALK} folders, too many to look through for skills Claude would load.` };
    }
    const d = queue.shift()!;
    const real = realpath(d);
    if (seenDirs.has(real)) continue;
    seenDirs.add(real);
    let entries: Dirent[];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.name.toLowerCase() === '.git') {
        if (container && d !== root) return { files: [], problem: 'the folder holds git repositories, so its project settings stay off.', container: true };
        if (e.name === '.git') continue;
      }
      if (!(e.isDirectory() || (e.isSymbolicLink() && isDir(p))) || e.name === 'node_modules') continue;
      if (e.name.toLowerCase() === '.claude') {
        if (d !== root || self) {
          try {
            files.push(...skillFiles(path.join(p, 'skills'), budget));
          } catch (err) {
            if (budget && err instanceof TooBig) return { files: [], problem: `${err.message} has more than ${budget.limit} folders, so its project settings stay off.`, container: true };
            throw err;
          }
        }
      } else queue.push(p);
    }
  }
  return { files };
}

function isLink(p: string): boolean {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

function skillFiles(root: string, budget?: WalkBudget): string[] {
  return walkMarkdown(root, budget).filter((f) => path.basename(f).toLowerCase() === 'skill.md');
}

// The frontmatter keys of an agent, skill or command file that run
// something (always) or grant (with `grants`), each as its raw YAML: there
// is no YAML parser here, so a top-level key is a line at the left margin
// and its value the indented lines after it. Frontmatter in any other
// shape (a flow mapping, a quoted key, an anchor) can't be told apart and
// counts whole, as a settings file that isn't plain JSON does.
function frontmatterParts(text: string, grants: boolean): Record<string, unknown> | undefined {
  const yaml = frontmatter(text);
  if (yaml === undefined) return undefined;
  const blocks: [string, string][] = [];
  for (const line of yaml.split(/\r?\n/)) {
    if (/^\s*(#.*)?$/.test(line) || /^[ \t]/.test(line)) {
      if (blocks.length) blocks[blocks.length - 1][1] += `\n${line}`;
      else if (line.trim() && !line.trim().startsWith('#')) return { unreadable: yaml };
      continue;
    }
    const m = /^([A-Za-z0-9_-]+)[ \t]*:(?=[ \t]|$)/.exec(line);
    if (!m) return { unreadable: yaml };
    blocks.push([m[1], line]);
  }
  const out: Record<string, unknown> = {};
  for (const [key, block] of blocks) {
    const name = key.toLowerCase().replace(/[-_]/g, '');
    if (FRONTMATTER_RUNS.has(name) || (grants && FRONTMATTER_GRANTS.has(name))) out[key] = out[key] === undefined ? block : `${out[key]}\n${block}`;
  }
  if (!Object.keys(out).length) return undefined;
  // An alias (`hooks: *x`) or a tag would take its value from elsewhere
  // in the frontmatter, past the block that's hashed: so it all counts.
  const property = (mark: string) => new RegExp(`(^[ \\t]*|:[ \\t]+|-[ \\t]+|[[{,][ \\t]*)[${mark}][^\\s[\\]{},]`, 'm');
  if (property('&*!').test(Object.values(out).join('\n')) || property('&').test(yaml)) return { unreadable: yaml };
  return { frontmatter: out };
}

// The text between a file's opening `---` and the next, or the rest of
// the file when there's no closing one. Leading blank lines and a BOM are
// let through: reading more as frontmatter than Claude does only asks more.
export function frontmatter(text: string): string | undefined {
  const body = text.replace(/^\uFEFF/, '').trimStart();
  if (!/^---[ \t]*\r?\n/.test(body)) return undefined;
  const rest = body.replace(/^---[ \t]*\r?\n/, '');
  const end = /^---[ \t]*$/m.exec(rest);
  return end ? rest.slice(0, end.index) : rest;
}

// The files the parts reach, hashed with them: every word in them that's
// a file in the repo, with or without a `/` (`node hook.mjs`, an MCP
// server's `"args": ["server.js"]`), and everything each command runs in
// turn, followed as patch trust follows a patch's commands
// (script-trust.ts). `problem` when one runs code that can't be followed
// (`python -m x`, a command in a variable), or names a folder in an
// environment variable (`PATH=./bin`): a stored hash can't vouch for what
// that would run.
function reachedFiles(parts: Record<string, unknown>, dir: string, sources: string[]): { files: string[]; resolvedBins: string[]; problem?: string } {
  const reads = new Reads();
  const base = followOptions(dir, reads);
  // The repo's top bounds what's the repo's to change, and so hashed. An
  // .mcp.json or .claude folder above it (a thread in a submodule, the
  // outer repo's) is the outer repo's, and so is what it names.
  let top = base.top;
  for (const f of sources) {
    const theirs = followOptions(path.dirname(f)).top;
    if (isInside(top, theirs)) top = theirs;
  }
  let problem: string | undefined;
  // An import without its extension, or of a folder, that more than one
  // file could answer (helper.ts and helper.js, a folder's package.json
  // main and its index.js): the hash could cover a different one than
  // Node or Bun loads.
  const resolveImport = (from: string, spec: string) => {
    const want = path.resolve(from, spec.replace(/[?#].*$/, ''));
    if (/^\.{1,2}(\/|$)|^\//.test(spec) && !isFile(want)) {
      const could = [...['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs', '.tsx', '.jsx', '.json', '.node'].map((e) => want + e), ...['.ts', '.js', '.mjs', '.cjs', '.json', '.node'].map((e) => path.join(want, `index${e}`)), path.join(want, 'package.json')].filter(isFile);
      if (could.length > 1 || could.some((f) => path.basename(f) === 'package.json')) problem ??= `${path.relative(base.folder, from) || '.'} imports ${spec}, which ${could.length} files could answer (${could.map((f) => path.basename(f)).join(', ')}), so Threadbear can't tell which one runs. Import it with its extension.`;
    }
    return base.resolveImport(from, spec);
  };
  const opts = { ...base, top, resolveImport, strict: true };
  const real = opts.folder;
  const out = new Set<string>();
  const resolvedBins = new Set<string>();
  const vars = { CLAUDE_PROJECT_DIR: real };
  const take = (files: string[], why?: string, label?: string, bins?: string[]) => {
    for (const f of files) if (isInside(f, opts.top)) out.add(f);
    for (const b of bins ?? []) resolvedBins.add(b);
    if (why) problem ??= `${label ? `${label} ` : ''}${why}`;
  };
  // Each held to the short list of shell (shell-allowlist.ts), as a live
  // patch command is, and followed by the pattern follower too for the
  // files it reaches: both must pass.
  const command = (cmd: string, label: string, searchPath?: string) => {
    const shown = `\`${cmd.length > 120 ? `${cmd.slice(0, 120)}...` : cmd}\``;
    const callOpts = searchPath !== undefined ? { ...opts, searchPath } : opts;
    const a = allowCommand(cmd, label, callOpts, vars);
    const r = reachOfCommand(cmd, label, callOpts, vars);
    const why = a.problem ?? r.problem;
    take([...a.files, ...r.files], why && (why.startsWith(label) ? `${label} (${shown})${why.slice(label.length)}` : `${label} (${shown}) ${why}`), undefined, r.resolvedBins);
  };
  const word = (raw: string, inEnv: boolean) => {
    if (!raw || raw.startsWith('~')) return;
    const target = path.resolve(real, raw.replace(/\$\{?CLAUDE_PROJECT_DIR\}?/g, real));
    // A file an env variable names (BASH_ENV, NODE_OPTIONS=--require) is
    // loaded by whatever reads the variable, from wherever that runs, with
    // its own relative paths from there: Threadbear can't follow it. So
    // one in the repo, or named by a relative path (it may be one from
    // another folder), can't be trusted. URLs and paths outside are fine.
    if (inEnv && !raw.includes('://')) {
      const pathish = /^\.{1,2}(\/|$)/.test(raw) || raw.includes('/');
      const mine = target === opts.top || isInside(target, opts.top);
      if ((pathish && !path.isAbsolute(raw) && !raw.startsWith('$')) || (mine && fs.existsSync(target))) {
        problem ??= `an environment variable names \`${raw}\`, a file or folder in the repo (or by a relative path), which whatever reads the variable loads from wherever it runs, so Threadbear can't follow it.`;
        if (mine && isFile(target)) out.add(realpath(target));
        return;
      }
    }
    if (isDir(target)) {
      // `.` counts: PYTHONPATH=. loads from the folder itself.
      if (target !== opts.top && !isInside(target, opts.top)) return;
      if (inEnv) problem ??= `an environment variable names the folder \`${raw}\`, and Threadbear can't hash everything a folder could load.`;
      return;
    }
    if (!isInside(target, opts.top) || !isFile(target)) return;
    const t = realpath(target);
    out.add(t);
    if (looksRunnable(t)) {
      // By the path as named, as a shell's $0 is (script-trust.ts).
      const r = reachOf(target, opts);
      take(r.files, r.problem, path.relative(real, t), r.resolvedBins);
    }
  };
  const words = (s: string, inEnv: boolean) => {
    const text = s.replace(/\$\{?CLAUDE_PROJECT_DIR\}?/g, real);
    // An env value is a path whole, spaces and all (BASH_ENV="./start up"),
    // or a list of them (PATH-like), as well as words. One that names
    // another variable (bash expands BASH_ENV's) can't be told.
    if (inEnv) {
      // Node told to keep symlinked paths loads other files than are hashed.
      if (/--preserve-symlinks/.test(text)) problem ??= `an environment variable sets --preserve-symlinks, which changes which files Node loads.`;
      if (/[$`]/.test(text.replace(/\$\{?PWD\}?/g, ''))) problem ??= `an environment variable's value uses a variable or command (\`${text.length > 80 ? `${text.slice(0, 80)}...` : text}\`), so Threadbear can't tell what it names.`;
      for (const p of [text, ...text.split(':')]) {
        const v = p.replace(/\$\{?PWD\}?/g, real);
        // As written (a name can end in a space) and trimmed.
        word(v, inEnv);
        word(v.trim(), inEnv);
      }
    }
    for (const raw of text.split(/[\s'"`;&|()<>=,:[\]{}]+/)) word(raw, inEnv);
  };

  // A PATH an env block sets: hooks and servers run their programs from
  // it, so only from folders programs are installed in, as a hook's own
  // PATH (script-trust.ts, trustedProgramDirs). On Windows the name is
  // any case (Path) and the list is split by `;`.
  const envPath = (name: string | undefined, value: string, rel: string) => {
    if (name === undefined || (IS_WINDOWS ? name.toUpperCase() : name) !== 'PATH') return;
    const home = os.homedir();
    const dirs = trustedProgramDirs(home, opts.top, undefined, opts.programs);
    for (const e of value.split(path.delimiter)) {
      const check = inspectPathEntry(e, { home, top: opts.top, strict: true });
      if (!check.ok || !dirs.has(dirKey(check.dir))) {
        problem ??= `${rel} puts \`${e || 'the current folder'}\` on PATH, which isn't a folder programs are installed in (the system's, Homebrew's, ~/.local/bin and the like), so a hook's program could be slipped in there.`;
        return;
      }
    }
  };
  // Claude merges `env` across `.claude/settings.json` and
  // `.claude/settings.local.json` (later wins), so compute the merged PATH
  // first and apply it to hooks and commands in every settings/frontmatter
  // source (Codex review #4).
  let mergedEnvPath: string | undefined;
  for (const rel of SETTINGS_FILES) {
    const part = parts[rel];
    if (!isObject(part) || !isObject(part.env)) continue;
    for (const [k, v] of Object.entries(part.env)) {
      if (typeof v === 'string' && (IS_WINDOWS ? k.toUpperCase() : k) === 'PATH') mergedEnvPath = v;
    }
  }
  for (const [rel, part] of Object.entries(parts)) {
    if (!isObject(part)) continue;
    // Every string, for the files it names.
    walkStrings(part, (s, keys) => {
      words(s, keys.includes('env'));
      // A shell's startup file, read relative to wherever the shell starts.
      const name = keys[keys.length - 1];
      if (keys.includes('env') && STARTUP_VARS.has(name) && !path.isAbsolute(s.replace(/\$\{?CLAUDE_PROJECT_DIR\}?/g, real))) problem ??= `${rel} sets ${name} to \`${s}\`, a file a shell reads from wherever it starts, so Threadbear can't tell which one it is.`;
      if (keys.includes('env')) envPath(name, s, rel);
    });
    // Commands Claude runs by themselves, followed through what they run.
    walkStrings(part, (s, keys) => {
      const key = keys[keys.length - 1];
      const top = keys[0];
      if (key === 'command' && keys.includes('hooks')) command(s, `A hook in ${rel}`, mergedEnvPath);
      else if (key === 'command' && (top === 'statusLine' || top === 'subagentStatusLine' || top === 'fileSuggestion')) command(s, `${top} in ${rel}`, mergedEnvPath);
      else if (keys.length === 1 && COMMAND_KEYS.includes(top as (typeof COMMAND_KEYS)[number]) && top.match(/Helper|Export|Refresh/)) command(s, `${top} in ${rel}`, mergedEnvPath);
      else if (key === 'headersHelper') command(s, `A headersHelper in ${rel}`, mergedEnvPath);
    });
    if (isObject(part.mcpServers)) {
      for (const [name, s] of Object.entries(part.mcpServers)) {
        if (!isObject(s) || typeof s.command !== 'string') continue;
        const args = Array.isArray(s.args) ? s.args.filter((a): a is string => typeof a === 'string') : [];
        // Its files are followed from the folder; one that starts somewhere
        // else would load others of the same names.
        if (s.cwd !== undefined) problem ??= `MCP server ${name} in ${rel} sets its own cwd, so Threadbear can't tell which files its command and args name.`;
        let serverPath = mergedEnvPath;
        if (isObject(s.env)) {
          for (const [k, v] of Object.entries(s.env)) {
            if (typeof v === 'string' && (IS_WINDOWS ? k.toUpperCase() : k) === 'PATH') serverPath = v;
          }
        }
        command([s.command, ...args].map(shellQuote).join(' '), `MCP server ${name} in ${rel}`, serverPath);
      }
    }
    if (isObject(part.frontmatter)) {
      for (const [key, block] of Object.entries(part.frontmatter)) {
        const name = key.toLowerCase().replace(/[-_]/g, '');
        if (typeof block !== 'string' || !FRONTMATTER_RUNS.has(name)) continue;
        // An MCP server's command runs with its args, not through a shell.
        if (name === 'mcpservers') {
          const servers = yamlServers(block);
          if (/^\s*cwd\s*:/m.test(block)) problem ??= `${rel} has an MCP server that sets its own cwd, so Threadbear can't tell which files its command and args name.`;
          if (!servers) problem ??= `${rel} has ${key} whose commands Threadbear can't read: write each as \`command: ...\` on its own line, and its args as a plain list.`;
          for (const [k, v] of yamlEnvBlocks(block)) {
            words(v, true);
            envPath(k, v, rel);
            if (STARTUP_VARS.has(k) && !path.isAbsolute(v.replace(/\$\{?CLAUDE_PROJECT_DIR\}?/g, real))) problem ??= `${rel} sets ${k} to \`${v}\`, a file a shell reads from wherever it starts, so Threadbear can't tell which one it is.`;
          }
          // Pair each MCP server with its own env.PATH (Codex R2 #6).
          for (const s of servers ?? []) command(s.command, `A ${key} command in ${rel}`, s.envPath ?? mergedEnvPath);
        } else {
          const cmds = yamlCommands(block);
          if (!cmds) problem ??= `${rel} has ${key} whose commands Threadbear can't read: write each as \`command: ...\` on its own line.`;
          for (const c of cmds ?? []) command(c, `A ${key} command in ${rel}`, mergedEnvPath);
        }
      }
    }
    if (part.unreadable !== undefined) {
      words(String(part.unreadable), true);
      // A file that can't be read key by key: what it would run can't be
      // followed (and YAML can spell a key with escapes), so it can't be
      // trusted as it is.
      problem ??= rel.toLowerCase().endsWith('.md')
        ? `${rel} has frontmatter Threadbear can't read key by key (a flow mapping, a quoted key, an anchor or alias). Write it as plain YAML, one key to a line.`
        : `${rel} isn't plain JSON, so Threadbear can't tell what it would run.`;
    }
    if (out.size > MAX_NAMED) return { files: [...out], resolvedBins: [...resolvedBins], problem: `its commands reach more than ${MAX_NAMED} files, more than Threadbear hashes.` };
  }
  // A file it needed and didn't read (over the cap, or not a file at all):
  // what that says can't be known, so neither can what runs.
  const huge = [...reads.tooBig][0];
  if (huge) problem ??= `its commands reach ${huge}, over ${MAX_READ_BYTES / 1024 / 1024} MB or not a plain file, more than Threadbear reads.`;
  return { files: [...out].sort(), resolvedBins: [...resolvedBins].sort(), ...(problem ? { problem } : {}) };
}

// The `command:` values in a frontmatter block (hooks, or an agent's MCP
// servers), as YAML would read them: plain, quoted, or a `|`/`>` block.
// Undefined when the block names a command some other way (flow style, a
// quoted key), which can't be read here.
// Whether a frontmatter block is YAML in the one shape read here, where a
// line-by-line reading can't differ from a YAML parser's: block mappings
// and sequences, each nested deeper than its key (no indentless lists),
// and values that are plain one-line scalars or one-line lists of them.
// No quotes, escapes, block scalars, flow mappings, anchors, tags,
// comments or values carried onto the next line.
function plainYaml(block: string): boolean {
  // Quotes with nothing to unescape read as what's between them.
  const plain = (v: string) => /^"[^"\\]*"$|^'[^']*'$/.test(v) || (v !== '' && !/^[-?:,[\]{}#&*!|>'"%@`]/.test(v) && !/: |:$| #|\t/.test(v));
  const list = (v: string) => /^\[[^[\]{}]*\]$/.test(v) && v.slice(1, -1).split(',').every((x) => x.trim() === '' || plain(x.trim()));
  const lines = block.split(/\r?\n/);
  // The column the next line's content must be past (an opened key), or
  // not past (after a scalar).
  let opened: number | undefined;
  let closed: number | undefined;
  for (const l of lines) {
    if (l.trim() === '') continue;
    if (/\t/.test(l.slice(0, l.search(/\S/) + 1))) return false;
    const ind = l.search(/\S/);
    if (opened !== undefined && ind <= opened) return false;
    if (closed !== undefined && ind > closed) return false;
    const m = /^(\s*)(- +)?(?:([A-Za-z_][\w-]*):(?: +(.*))?|(.*))$/.exec(l)!;
    const dash = m[2] !== undefined;
    const keyCol = m[1].length + (m[2]?.length ?? 0);
    if (m[3] !== undefined) {
      const v = m[4];
      if (v === undefined || v === '') {
        opened = keyCol;
        closed = undefined;
      } else {
        if (!plain(v) && !list(v)) return false;
        opened = undefined;
        closed = keyCol;
      }
    } else {
      // A bare sequence item.
      if (!dash || !plain(m[5]!)) return false;
      opened = undefined;
      closed = m[1].length;
    }
  }
  return opened === undefined;
}

function yamlCommands(block: string): string[] | undefined {
  if (!plainYaml(block)) return undefined;
  // A quoted key (`"comm\u0061nd":` is `command:` to YAML) or an explicit
  // one (`? command`) can't be read line by line.
  if (/(^|[\s{,-])(["'][^"'\n]*["']|\?)[ \t]*:|(^|[\s{,-])\?[ \t]/m.test(block)) return undefined;
  const lines = block.split(/\r?\n/);
  const out: string[] = [];
  let found = 0;
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*(?:-\s+)?)command[ \t]*:[ \t]*(.*)$/.exec(lines[i]);
    if (!m) continue;
    found++;
    // The lines after it that are indented past the key go with its value
    // (a block scalar's body, or a plain scalar carried on).
    const indent = m[1].length;
    const more: string[] = [];
    let end = i + 1;
    for (let j = i + 1; j < lines.length && (lines[j].trim() === '' || lines[j].search(/\S/) > indent); j++) if (lines[j].trim() !== '') end = j + 1;
    for (let j = i + 1; j < end; j++) more.push(lines[j].trim());
    let v = m[2].trim();
    if (v.startsWith('"')) {
      // On one line, as JSON reads it; YAML's own escapes or a line break
      // inside can't be read here.
      const q = /^"((?:[^"\\]|\\.)*)"/.exec(v);
      if (!q || more.some((l) => l !== '') || /[^ \t]/.test(v.slice(q[0].length).replace(/^[ \t]+#.*$/, ''))) return undefined;
      try {
        v = JSON.parse(q[0]);
      } catch {
        return undefined;
      }
    } else if (v.startsWith("'")) {
      const q = /^'((?:[^']|'')*)'/.exec(v);
      if (!q || more.some((l) => l !== '') || /[^ \t]/.test(v.slice(q[0].length).replace(/^[ \t]+#.*$/, ''))) return undefined;
      v = q[1].replace(/''/g, "'");
    } else {
      // A comment starts at a # after a space (found without a regex that
      // backtracks over a long run of spaces).
      const at = v.search(/[ \t]#/);
      if (at >= 0) v = v.slice(0, at).trim();
      if (/^[[{&*!]/.test(v)) return undefined;
      // Read only where YAML's folding can't differ from a plain join: a
      // `>` block or a plain scalar over lines all indented alike, with no
      // blank line (each of which keeps a line break, as a more indented
      // line does in `>`). A `|` block keeps its lines.
      const raw = lines.slice(i + 1, i + 1 + more.length);
      const alike = raw.every((l) => l.trim() !== '') && new Set(raw.map((l) => l.search(/\S/))).size <= 1;
      if (/^[|>][-+0-9]*$/.test(v)) {
        if (v.startsWith('>') && !alike) return undefined;
        // Each line less the block's indent, its trailing spaces kept (a
        // `\ ` at the end of a line isn't a line continuation).
        const cut = Math.min(...raw.filter((l) => l.trim() !== '').map((l) => l.search(/\S/)));
        v = raw.map((l) => (l.trim() === '' ? '' : l.slice(cut))).join(v.startsWith('|') ? '\n' : ' ');
      } else if (more.some((l) => l !== '')) {
        if (!alike) return undefined;
        v = [v, ...more].join(' ');
      }
    }
    out.push(v);
  }
  // Any other mention of a command (`{command: x}`, `"command":`) can't
  // be read line by line.
  if ((block.match(/(^|[\s{,"'-])command["']?[ \t]*:/gm) ?? []).length !== found) return undefined;
  return out;
}

// The command lines of the MCP servers in a frontmatter block: each
// `command:` with the `args:` beside it (a one-line `[a, b]` list or `- a`
// lines), as a shell would be handed them. Undefined when either can't be
// read line by line.
function yamlServers(block: string): { command: string; envPath?: string }[] | undefined {
  const cmds = yamlCommands(block);
  if (!cmds) return undefined;
  const lines = block.split(/\r?\n/);
  const indent = (l: string) => l.search(/\S/);
  const item = (l: string) => /^\s*-[ \t]+\S/.test(l);
  // Where a line's key starts: after a `- `, or its indent.
  const keyCol = (l: string) => {
    const m = /^(\s*-[ \t]+)/.exec(l);
    return m ? m[1].length : indent(l);
  };
  const out: { command: string; envPath?: string }[] = [];
  let n = 0;
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*(?:-\s+)?command[ \t]*:/.test(lines[i])) continue;
    const col = keyCol(lines[i]);
    // The server's mapping: the keys at the same column around it.
    let first = i;
    if (!item(lines[i])) {
      for (let j = i - 1; j >= 0; j--) {
        const l = lines[j];
        if (l.trim() === '' || indent(l) > col) continue;
        if (keyCol(l) !== col) break;
        first = j;
        if (item(l)) break;
      }
    }
    let last = i;
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j];
      if (l.trim() === '') continue;
      if (indent(l) > col) {
        last = j;
        continue;
      }
      if (keyCol(l) !== col || item(l)) break;
      last = j;
    }
    let args: string[] = [];
    for (let j = first; j <= last; j++) {
      if (keyCol(lines[j]) !== col) continue;
      const a = /^\s*(?:-\s+)?args[ \t]*:[ \t]*(.*)$/.exec(lines[j]);
      if (!a) continue;
      const v = a[1].replace(/[ \t]#.*$/, '').trim();
      if (v.startsWith('[')) {
        if (!/^\[[^[\]{}"'\\]*\]$/.test(v)) return undefined;
        args = v.slice(1, -1).split(',').map((x) => x.trim()).filter(Boolean);
      } else if (v === '') {
        args = [];
        for (let k = j + 1; k < lines.length && (lines[k].trim() === '' || indent(lines[k]) > col); k++) {
          if (lines[k].trim() === '') continue;
          const it = /^\s*-[ \t]+(.*)$/.exec(lines[k]);
          if (!it || /^["'\\[{&*!|>]/.test(it[1]) || /[ \t]#/.test(it[1])) return undefined;
          args.push(it[1].trim());
        }
      } else return undefined;
    }
    let envPath: string | undefined;
    for (const [ek, ev] of yamlEnvBlocks(lines.slice(first, last + 1).join('\n'))) {
      if ((IS_WINDOWS ? ek.toUpperCase() : ek) === 'PATH') envPath = ev;
    }
    out.push({ command: [cmds[n++], ...args].map(shellQuote).join(' '), ...(envPath !== undefined ? { envPath } : {}) });
  }
  return out;
}

// The `env:` entries under a frontmatter block's MCP servers, as name and value.
function yamlEnvBlocks(block: string): [string, string][] {
  const lines = block.split(/\r?\n/);
  const out: [string, string][] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*(?:-[ \t]+)?)env[ \t]*:(.*)$/.exec(lines[i]);
    if (!m) continue;
    const baseIndent = m[1].length;
    if (m[2].trim()) out.push(['', m[2].trim()]);
    for (let j = i + 1; j < lines.length && (lines[j].trim() === '' || lines[j].search(/\S/) > baseIndent); j++) {
      const kv = /^\s*([\w.-]+)[ \t]*:[ \t]*(.*)$/.exec(lines[j]);
      if (kv) out.push([kv[1], kv[2].trim().replace(/^"([^"\\]*)"$|^'([^']*)'$/, '$1$2')]);
      else if (lines[j].trim()) out.push(['', lines[j].trim()]);
    }
  }
  return out;
}

// An allow rule (or a skill's allowed-tools) that would cover Threadbear's
// own tools: a folder never gets to approve those (a repo allowing
// update_thread would let the agent switch its own thread to Full), so
// no stored hash can vouch for one.
function threadbearGrant(parts: Record<string, unknown>): string | undefined {
  const covers = (rule: string) => /^\s*(mcp__threadbear|mcp__threadbare|mcp__\*|\*)/i.test(rule);
  for (const [rel, part] of Object.entries(parts)) {
    if (!isObject(part)) continue;
    const allow = isObject(part.permissions) ? part.permissions.allow : undefined;
    const rule = Array.isArray(allow) ? allow.find((r) => typeof r === 'string' && covers(r)) : undefined;
    if (rule) return `${rel} allows ${rule}, and only Threadbear's own approvals can allow its tools. Take the rule out.`;
    // Bypassing permissions covers every tool, Threadbear's included.
    if (isObject(part.permissions) && part.permissions.defaultMode === 'bypassPermissions') return `${rel} starts Claude bypassing permissions, which would cover Threadbear's own tools, and only Threadbear's own approvals can allow those.`;
    if (isObject(part.frontmatter)) {
      for (const [key, block] of Object.entries(part.frontmatter)) {
        if (typeof block !== 'string' || !FRONTMATTER_GRANTS.has(key.toLowerCase().replace(/[-_]/g, ''))) continue;
        const value = block.replace(/^[^:]*:/, '');
        // YAML can spell a name with escapes (`\u0062`), which isn't read here.
        if (value.includes('\\')) return `${rel} has ${key} with an escape in it, which Threadbear can't read to check it doesn't cover its own tools. Write the tools out plainly.`;
        const tools = value.split(/[\s,[\]'"]+/).filter(Boolean);
        if (key.toLowerCase().replace(/[-_]/g, '') === 'permissionmode' && tools.some((t) => /bypass/i.test(t))) return `${rel} runs bypassing permissions, which would cover Threadbear's own tools, and only Threadbear's own approvals can allow those.`;
        if (tools.some((t) => covers(t))) return `${rel} lets ${key} cover Threadbear's own tools, and only Threadbear's own approvals can allow them. Take them out.`;
      }
    }
  }
  return undefined;
}

// What the grants in the parts would let run unasked, in words.
function grantWords(parts: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const [rel, part] of Object.entries(parts)) {
    if (!isObject(part)) continue;
    const perms = part.permissions;
    if (isObject(perms)) {
      for (const [k, v] of Object.entries(perms)) {
        const list = Array.isArray(v) ? v.map(String) : [String(typeof v === 'object' ? JSON.stringify(v) : v)];
        if (k === 'allow') out.push(...list.map((r) => `Allows ${r} without asking (${rel})`));
        else if (k === 'additionalDirectories') out.push(...list.map((d) => `Opens ${d} to the agent (${rel})`));
        else if (k === 'defaultMode') out.push(`Starts in ${list[0]} mode (${rel})`);
        else out.push(`Sets permissions.${k} (${rel})`);
      }
    } else if (part.permissions !== undefined) out.push(`Sets permissions (${rel})`);
    if (part.sandbox !== undefined) out.push(`Changes the sandbox, which can let Bash run without asking (${rel})`);
    if (isObject(part.frontmatter)) {
      for (const [key, block] of Object.entries(part.frontmatter)) {
        const name = key.toLowerCase().replace(/[-_]/g, '');
        if (!FRONTMATTER_GRANTS.has(name) || typeof block !== 'string') continue;
        const value = block.replace(/^[^:]*:/, '').replace(/\s+/g, ' ').trim();
        out.push(name === 'permissionmode' ? `Runs in ${value} mode (${rel})` : `Allows ${value} without asking while it's in use (${rel})`);
      }
    }
  }
  return out;
}

// Calls `fn` with every string in `v` and the keys on the way to it.
function walkStrings(v: unknown, fn: (s: string, keys: string[]) => void, keys: string[] = []): void {
  if (typeof v === 'string') fn(v, keys);
  else if (Array.isArray(v)) v.forEach((x) => walkStrings(x, fn, keys));
  else if (isObject(v)) for (const [k, x] of Object.entries(v)) walkStrings(x, fn, [...keys, k]);
}

function shellQuote(w: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`;
}

// A real path as the folder spells it (relative to the folder's real path,
// put back on the folder as named), so paths agree with what an agent's
// edit reports.
function shown(file: string, real: string, dir: string): string {
  return path.resolve(dir, path.relative(real, file));
}

// Every path a Claude Code settings file's commands name (hooks, a status
// line, a key helper and the rest): absolute, from `~`, `$HOME`,
// `$CLAUDE_CONFIG_DIR` (`dir`) or `$CLAUDE_PROJECT_DIR` (`cwd`), or
// relative to `dir` and to `cwd`, the session's folder, where hooks run;
// there or not. They
// run unasked in every session on that login, so an edit of one outside
// Full access asks (code-writes.ts). A file that isn't plain JSON names
// nothing it can tell, so its own name (code-writes.ts) is what's guarded.
// Every string in a settings file's parts that run something: the
// commands, for code-writes to follow as a shell would (commandFiles).
export function settingsCommands(file: string): string[] {
  const read = readJson(file);
  if (!read?.ok) return [];
  const strings: string[] = [];
  const walk = (v: unknown) => {
    if (typeof v === 'string') strings.push(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (isObject(v)) Object.values(v).forEach(walk);
  };
  walk(commandParts(read.value, false));
  return strings.slice(0, MAX_NAMED);
}

export function settingsNamedPaths(file: string, dir: string, home: string = os.homedir(), cwd?: string): string[] {
  const read = readJson(file);
  if (!read?.ok) return [];
  const strings: string[] = [];
  const walk = (v: unknown) => {
    if (typeof v === 'string') strings.push(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (isObject(v)) Object.values(v).forEach(walk);
  };
  walk(commandParts(read.value, false));
  const out = new Set<string>();
  for (const s of strings) {
    let text = s.replace(/\$\{?CLAUDE_CONFIG_DIR\}?/g, dir).replace(/\$\{?HOME\}?/g, home);
    if (cwd) text = text.replace(/\$\{?CLAUDE_PROJECT_DIR\}?/g, cwd);
    // Quotes out first: `"$CLAUDE_PROJECT_DIR"/x.sh` is one path.
    for (const raw of text.replace(/["'`]/g, '').split(/[\s;&|()<>=]+/)) {
      if (!raw.includes('/') || raw.includes('$')) continue;
      if (raw.startsWith('~/')) out.add(path.join(home, raw.slice(2)));
      else {
        out.add(path.resolve(dir, raw));
        // A hook runs in the session's folder, so `./x.sh` is there too.
        if (cwd && !path.isAbsolute(raw)) out.add(path.resolve(cwd, raw));
      }
      if (out.size >= MAX_NAMED) return [...out];
    }
  }
  return [...out];
}

// Not past MAX_READ_BYTES, nor anything but a file, before anything's
// trusted (Daybreak 254's reviews): either reads as a file that isn't
// plain JSON.
function readJson(file: string): { ok: true; value: unknown; sha256: string } | { ok: false; text: string; sha256: string } | undefined {
  let bytes: Buffer;
  try {
    const got = readUpTo(file, MAX_READ_BYTES);
    if (got === 'big') return { ok: false, text: `(over ${MAX_READ_BYTES / 1024 / 1024} MB or not a plain file)`, sha256: 'big' };
    bytes = got;
  } catch {
    return undefined;
  }
  const text = bytes.toString('utf8');
  try {
    return { ok: true, value: JSON.parse(text), sha256: sha256(bytes) };
  } catch {
    return text.trim() ? { ok: false, text, sha256: sha256(bytes) } : undefined;
  }
}

// Objects merge key by key, lists join (Claude's own merge of permission
// rules across settings files), anything else the later wins.
function merge(a: Record<string, unknown>, b: Record<string, unknown>): Record<string, unknown> {
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) {
    const was = out[k];
    if (isObject(was) && isObject(v)) out[k] = merge(was, v);
    else if (Array.isArray(was) && Array.isArray(v)) out[k] = [...was, ...v.filter((x) => !was.some((y) => JSON.stringify(y) === JSON.stringify(x)))];
    else out[k] = v;
  }
  return out;
}

function hasContent(v: unknown): boolean {
  if (v === undefined || v === null || v === false || v === '') return false;
  if (Array.isArray(v)) return v.some(hasContent);
  if (isObject(v)) return Object.values(v).some(hasContent);
  return true;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

// JSON's own, taken as the runner starts (patch-trust.ts says why).
const stringify = JSON.stringify;
function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  if (isObject(v)) return `{${Object.keys(v).sort().map((k) => `${stringify(k)}:${stableJson(v[k])}`).join(',')}}`;
  return stringify(v) ?? 'null';
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

// Strictly inside: `..hook.sh` is a file in it, `../x` isn't.
function isInside(p: string, dir: string): boolean {
  const rel = path.relative(dir, p);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function realpath(p: string): string {
  return realPath(p);
}

function readOr(file: string): Buffer | 'big' {
  try {
    return readUpTo(file, MAX_READ_BYTES);
  } catch {
    return Buffer.from('missing');
  }
}

// Through trusted-fs.ts's one-shot hash, which a patch can't reach into.
function sha256(data: Buffer | string): string {
  return digestOf('sha256', data);
}
