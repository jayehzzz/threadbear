// Agent Plugins v1.0.0 support (https://agent-plugins.org/specification). Loads portable plugin directories (`plugin.json`,
// `skills/<name>/SKILL.md`, `mcp.json`), validates them strictly per spec, gates
// skills and MCP servers on explicit user trust of the whole folder (re-asking
// whenever any file in it changes, or the program a bare command finds on
// PATH), links skills to and starts servers from a read-only snapshot of what
// was trusted, and bridges both into Claude Code, Codex and ACP harnesses.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { linkTargetInside, sameLinkTarget } from './codex-home-share.ts';
import { expandHome } from './config.ts';
import { atomicWriteFileSync, readJsonSync } from './fsutil.ts';
import { startupEnv } from './startup-env.ts';
import type { Logger } from './log.ts';
import { ErrorCode, RpcError } from './protocol.ts';
import { LIVE_MIN_MS, PLUGIN_NAMESPACE, SCRIPT_RE, afterWhat, commandsOf, namesOwnFile, needsProject, newReach, parsePluginUi, portIsRead, shownLine, whereAdded, type PluginContribution, type PluginReach, type PluginUi } from './plugin-ui.ts';
import { readPluginPage, type PluginPage } from './plugin-page.ts';
import { mainProject, projectHas } from './plugin-projects.ts';
import { readSuggestions } from './plugin-suggestions.ts';

export const PLUGIN_SCHEMA_V1 = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json';
export const MCP_SCHEMA_V1 = 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json';

const PLUGIN_NAME_RE = /^(?!.*(?:--|\.\.))[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
const SKILL_NAME_RE = /^(?!.*--)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const CWD_PATTERN = /^(?:\.\/|\$\{PLUGIN_ROOT\}(?:\/|$)|\$\{PLUGIN_DATA\}(?:\/|$))/;

const ALLOWED_PLUGIN_KEYS = new Set([
  '$schema', 'name', 'version', 'description', 'author',
  'homepage', 'repository', 'license', 'keywords', 'extensions',
]);
const ALLOWED_AUTHOR_KEYS = new Set(['name', 'email', 'url']);
const ALLOWED_MCP_ROOT_KEYS = new Set(['$schema', 'mcpServers']);
const ALLOWED_STDIO_KEYS = new Set(['type', 'command', 'args', 'env', 'cwd']);
const ALLOWED_REMOTE_KEYS = new Set(['type', 'url', 'headers']);
const RESERVED_ENV_KEYS = new Set(['PLUGIN_ROOT', 'PLUGIN_DATA']);
const RESERVED_SERVER_NAMES = new Set(['threadbear', 'agent-archive', 'threadbear_shared']);

const STDIO_LAUNCHER = path.join(import.meta.dirname, 'agent-plugin-stdio.mjs');

export type RunnerMcpServer =
  | { kind: 'stdio'; command: string; args: string[]; cwd?: string; env?: Record<string, string> }
  | { kind: 'http'; url: string; headers?: Record<string, string> }
  | { kind: 'sse'; url: string; headers?: Record<string, string> };

type PluginSkillSummary = {
  name: string;
  description: string;
  dir: string;
};

type PluginMcpSummary = {
  name: string;
  type: 'stdio' | 'streamable-http' | 'sse';
  detail: string;
};

export type PluginTrustState = 'not-needed' | 'untrusted' | 'changed' | 'trusted';

export type LoadedPlugin = {
  valid: boolean;
  rootReal?: string;
  name?: string;
  /** What our section calls it: its own words, cleaned (shownLine). */
  title?: string;
  version?: string;
  description?: string;
  skills: PluginSkillSummary[];
  mcpServers: Record<string, RunnerMcpServer>;
  mcpSummaries: PluginMcpSummary[];
  /**
   * What trusting it binds, when it has skills or MCP servers to trust: the
   * whole folder and the programs its servers find on PATH (see pluginTreeDigest).
   */
  digest?: string;
  /** Why it can't be trusted (and so its skills and MCP servers were dropped), if so. */
  trustError?: string;
  mcpCommands: string[];
  ignoredExtensions: string[];
  /** What it adds that you can see, from our own section (plugin-ui.ts). */
  ui?: PluginUi;
  /** It holds nothing but that: no skills folder and no mcp.json, used or not. */
  uiOnly?: boolean;
  /** What its author says about it, for its page (plugin-page.ts). Never what it's approved by. */
  page?: PluginPage;
  /** What's wrong with that, for `tb plugin check`. */
  pageProblems?: string[];
  warnings: string[];
  errors: string[];
};

/** A version that ran here, kept to go back to. */
type StoredVersion = { digest: string; version?: string; at: number; how: 'you' | 'itself' | 'back' };

/**
 * What you allowed of a plugin that adds things you see (docs/protocol/plugins.md,
 * "Limited and Full access"). `allowed`: the keys of everything it may reach,
 * which only ever grows by your click. `held`: the folder's version you went
 * back from, left alone until the folder changes again.
 */
type StoredUi = { allowed: string[]; projects: string[]; everywhere?: boolean; versions: StoredVersion[]; held?: { digest: string; version?: string }; full?: boolean };

export type StoredPlugin = {
  id: string;
  dir: string;
  enabled: boolean;
  trustedDigest?: string;
  addedAt: number;
  ui?: StoredUi;
  /** The digest of a waiting version you said not now to: it still waits, without the dot. */
  later?: string;
};

/**
 * Where a click turns a plugin on, and `seen`, the keys of what it reaches
 * that were on the screen the click came from. Anything new that isn't among
 * them is refused, so no screen that doesn't show it can allow it.
 */
type TrustWhere = { folder?: string; projects?: string[]; everywhere?: boolean; seen?: string[] };

type PluginAdds = { id: string; kind: PluginContribution['kind']; title: string; detail: string; off?: string };

/** A plugin a repo suggests, as looked at: nothing of it has run. */
export type SuggestedPlugin = {
  /** The repo that suggests it, or with `own` the project your own is for. */
  repo: string;
  repoName: string;
  own?: true;
  /** Yours, for more than one: all of them, `repo` the first. */
  projects?: string[];
  /** Yours, for every project. */
  everywhere?: true;
  path: string;
  dir: string;
  why?: string;
  name: string;
  title?: string;
  version?: string;
  description?: string;
  access: 'limited' | 'full';
  fullWhy?: string[];
  /** What a Full access one starts and tells your agents, as in PluginView. */
  skills?: { name: string; description: string }[];
  mcpCommands?: string[];
  adds: PluginAdds[];
  reach: PluginReach[];
  page?: PluginPage;
  digest?: string;
  problem?: string;
};

/** A plugin's version that may show things now, and where (activeUi). */
const EACH_PROJECT = "It runs a project's commands by itself, so it can't be on everywhere.";

export type ActivePluginUi = { id: string; name: string; dir: string; digest: string; root: string; ui: PluginUi; scripts: Map<string, string>; projects: string[]; everywhere: boolean };

export type PluginView = {
  id: string;
  dir: string;
  name: string;
  version?: string;
  description?: string;
  enabled: boolean;
  valid: boolean;
  trustState: PluginTrustState;
  /** What trusting it now would bind (see pluginTreeDigest); sent back with plugins.trust. */
  digest?: string;
  mcpCommands: string[];
  skills: { name: string; description: string }[];
  mcpServers: PluginMcpSummary[];
  ignoredExtensions: string[];
  warnings: string[];
  errors: string[];
  // Only for a plugin with our section, while the `plugins` experiment is on
  // (docs/protocol/plugins.md, "Requests").
  access?: 'limited' | 'full';
  title?: string;
  fullWhy?: string[];
  adds?: PluginAdds[];
  page?: PluginPage;
  uiProblem?: string;
  reach?: PluginReach[];
  more?: PluginReach[];
  needsProject?: boolean;
  projects?: string[];
  everywhere?: boolean;
  running?: { digest: string; version?: string; at: number };
  waiting?: { digest: string; version?: string; later?: boolean };
  held?: { digest: string; version?: string };
  versions?: (StoredVersion & { running?: boolean; gone?: boolean })[];
  readProblem?: string;
};

export type PluginsListResponse = {
  enabled: boolean;
  plugins: PluginView[];
  /** The `plugins` experiment is on: the app has a Plugins page. */
  ui?: true;
  suggested?: SuggestedPlugin[];
};

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function staysWithin(rootReal: string, candidate: string): boolean {
  const rel = path.relative(rootReal, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function resolveContained(rootReal: string, relOrAbs: string, mustExist = true): string | null {
  const joined = path.isAbsolute(relOrAbs) ? path.resolve(relOrAbs) : path.resolve(rootReal, relOrAbs);
  if (!staysWithin(rootReal, joined)) return null;
  if (!fs.existsSync(joined)) return mustExist ? null : joined;
  try {
    const real = fs.realpathSync(joined);
    return staysWithin(rootReal, real) ? real : null;
  } catch {
    return null;
  }
}

/** Single-pass, non-recursive replacement of ${PLUGIN_ROOT} and ${PLUGIN_DATA} (§9.2). */
export function expandPluginPlaceholders(value: string, pluginRoot: string, pluginData: string): string {
  return value.replace(/\$\{(PLUGIN_ROOT|PLUGIN_DATA)\}/g, (_, key: string) => (key === 'PLUGIN_ROOT' ? pluginRoot : pluginData));
}

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h === '::1' || /^127(?:\.\d{1,3}){3}$/.test(h);
}

function validHeaderName(name: string): boolean {
  return /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name);
}

function validHeaderValue(value: string): boolean {
  return !/[\r\n\0]/.test(value);
}

/** Minimal flat YAML frontmatter parser for SKILL.md (`name`, `description`). */
function parseSkillFrontmatter(text: string): Record<string, string> | null {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!m) return null;
  const out: Record<string, string> = {};
  const lines = m[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const kv = line.match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1];
    let val = kv[2].trim();
    // Folded or literal YAML block scalar (> or |)
    if (val === '>' || val === '|' || val === '>-' || val === '|-') {
      const folded = val.startsWith('>');
      const parts: string[] = [];
      while (i + 1 < lines.length && (/^\s+/.test(lines[i + 1]) || lines[i + 1].trim() === '')) {
        i++;
        parts.push(lines[i].trim());
      }
      val = (folded ? parts.join(' ') : parts.join('\n')).trim();
    } else if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
      try {
        val = JSON.parse(val) as string;
      } catch {
        val = val.slice(1, -1);
      }
    } else if (val.startsWith("'") && val.endsWith("'") && val.length >= 2) {
      val = val.slice(1, -1).replace(/''/g, "'");
    }
    out[key] = val;
  }
  return out;
}

// What trusting a plugin binds (Daybreak 246). A server's code loads more
// than mcp.json names (an import, its node_modules), so trust covers every
// file in the plugin folder: its path, kind, exec bit, size and SHA-256, and
// each link's target, which must stay inside the folder. Trusting copies the
// folder into a read-only snapshot in the data dir named by that digest, and
// MCP servers start only from the snapshot, so a file swapped in after the
// check never runs. Skills are the same (Daybreak 249): a skill is
// instructions an agent follows with the thread's access, so a skills-only
// plugin waits for trust too, and the harnesses' skill folders link to the
// snapshot's copy, never the plugin folder an agent or contributor may
// change. The folder and the snapshot are both checked again at each
// session's start: any change stops the plugin's MCP servers and unlinks its
// skills until it's trusted again. Too big a folder, a link out of it or a
// special file can't be bound, so it can't be trusted either. `.git` and
// `.DS_Store` aren't copied (nothing can run from what isn't in the snapshot).
const TREE_MAX_ENTRIES = 10_000;
const TREE_MAX_BYTES = 100 * 1024 * 1024;
const TREE_LIMIT = { entries: TREE_MAX_ENTRIES, bytes: TREE_MAX_BYTES };
// One that only adds buttons and panels, which is read again every few
// seconds, and one that's only suggested, which anybody could have written:
// reading either mustn't hold the runner up.
const SMALL_TREE = { entries: 1000, bytes: 10 * 1024 * 1024 };
const TREE_SKIP_LOWER = new Set(['.git', '.ds_store']);
// Any case, as macOS and Windows disks find `.GIT` as `.git`.
const skipped = (name: string) => TREE_SKIP_LOWER.has(name.toLowerCase());

// Commands whose job is fetching code at run time: what they run isn't in the
// folder and a version pin doesn't fix its dependencies, so a server naming
// one is refused (bundle the package into the plugin folder instead). Also
// wrappers that look a program up on PATH again after Threadbear has (`env`,
// `nice`, `timeout` and the like). A list, so not every way there: what a
// trusted program does once it runs is the program's own behaviour.
const PACKAGE_RUNNERS = new Set([
  'npx', 'npm', 'pnpm', 'pnpx', 'yarn', 'yarnpkg', 'bun', 'bunx', 'deno', 'corepack', 'npm-exec',
  'uv', 'uvx', 'uv-tool', 'pip', 'pipx', 'poetry', 'pdm', 'hatch', 'rye', 'pixi', 'pkgx', 'conda', 'mamba', 'micromamba',
  'docker', 'podman', 'nerdctl', 'go', 'cargo', 'gem', 'bundle', 'bundler', 'dotnet', 'dnx',
  'mise', 'asdf', 'volta', 'nix', 'nix-shell', 'nix-env', 'brew',
  'env', 'genv', 'nice', 'gnice', 'nohup', 'gnohup', 'timeout', 'gtimeout', 'stdbuf', 'gstdbuf', 'arch', 'caffeinate', 'xargs', 'gxargs',
  'sudo', 'doas', 'su', 'runuser', 'time', 'gtime', 'command', 'exec', 'coreutils', 'busybox', 'toybox', 'script', 'sandbox-exec', 'setsid', 'flock',
  'chrt', 'ionice', 'taskset', 'unshare', 'nsenter', 'prlimit', 'setarch', 'linux32', 'linux64', 'chroot', 'systemd-run', 'firejail', 'bwrap',
]);

function isPackageRunner(command: string): boolean {
  const base = path
    .basename(command)
    .toLowerCase()
    .replace(/[. ]+$/, '')
    .replace(/\.(?:exe|cmd|bat|ps1|com|js|cjs|mjs)$/, '')
    .replace(/-cli$/, '');
  return PACKAGE_RUNNERS.has(base) || /^pip\d/.test(base);
}

export type PluginLoadOptions = {
  /** PATH that bare commands are looked up on (defaults to the runner's). */
  pathEnv?: string;
  /** Loading a snapshot: the folder it was copied from, which no program may start from either. */
  sourceRoot?: string;
  platform?: NodeJS.Platform;
  /** Hold it to SMALL_TREE, looked at before anything in it is read. */
  small?: boolean;
  /** Handed each file's bytes as they're hashed for the digest. */
  onFile?: (rel: string, bytes: Buffer) => void;
};

/** A path that names one place: on Windows one with a drive letter (not `\dir`, on whichever drive is current, nor a `\\host` share). */
function absoluteProgramPath(p: string, platform: NodeJS.Platform): boolean {
  return platform === 'win32' ? /^[A-Za-z]:[\\/]/.test(p) : path.isAbsolute(p);
}

/** PATH from an environment, whatever its case on Windows (`Path`). */
function pathOf(env: Record<string, string | undefined>, platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform !== 'win32') return env.PATH;
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH');
  return key ? env[key] : undefined;
}

/**
 * Where a bare command is found on PATH, as an absolute path (not followed
 * through links, so a Homebrew upgrade behind /opt/homebrew/bin/node keeps it).
 * Relative PATH entries are skipped. On Windows only an .exe or .com is taken,
 * as a .cmd or .bat runs through cmd.exe.
 */
function findOnPath(name: string, pathEnv: string | undefined, platform: NodeJS.Platform = process.platform): string | undefined {
  if (!name || /[/\\:]/.test(name) || /[. ]$/.test(name)) return undefined;
  const exts = platform === 'win32' ? (/\.(?:exe|com)$/i.test(name) ? [''] : ['.exe', '.com']) : [''];
  for (const raw of (pathEnv ?? '').split(platform === 'win32' ? ';' : path.delimiter)) {
    const dir = platform === 'win32' ? raw.trim().replace(/^"(.*)"$/, '$1') : raw;
    if (!dir || !absoluteProgramPath(dir, platform)) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext);
      try {
        if (!fs.statSync(candidate).isFile()) continue;
        if (platform !== 'win32') fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        // not here
      }
    }
  }
  return undefined;
}

// Multi-call programs act as the name they're started by (/bin/sh is busybox on Alpine).
const MULTI_CALL = new Set(['busybox', 'coreutils', 'toybox']);

// One spelling of a path for comparing: the disk's own (realpath.native: its
// case, Windows' long names), and on macOS and Windows one Unicode form in
// lower case, as their disks match names that way.
function pathKey(p: string, platform: NodeJS.Platform): string {
  // The nearest part that's there, real, then the rest as written.
  let at = path.resolve(p);
  let rest = '';
  let real = at;
  for (;;) {
    try {
      real = path.join(fs.realpathSync.native(at), rest);
      break;
    } catch {
      const up = path.dirname(at);
      if (up === at) break;
      rest = path.join(path.basename(at), rest);
      at = up;
    }
  }
  return platform === 'win32' || platform === 'darwin' ? real.normalize('NFC').toLowerCase() : real;
}

function inFolder(root: string, p: string, platform: NodeJS.Platform): boolean {
  return staysWithin(pathKey(root, platform), pathKey(p, platform));
}

// Whether only root can change `p` or what's at its place: root owns it and
// the folder it's in, and neither is writable by group or others. Such a
// program (/bin/sh, /usr/bin/python3) is bound by path; anything else
// (Homebrew's, nvm's, ~/.local/bin) by its bytes too.
function rootOnly(p: string, platform: NodeJS.Platform): boolean {
  if (platform === 'win32') return false;
  try {
    const own = fs.lstatSync(p);
    const dir = fs.statSync(path.dirname(p));
    return own.uid === 0 && dir.uid === 0 && (own.isSymbolicLink() || (own.mode & 0o022) === 0) && (dir.mode & 0o022) === 0;
  } catch {
    return false;
  }
}

function hashProgram(real: string): string | undefined {
  let fd: number;
  try {
    fd = fs.openSync(real, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
  } catch {
    return undefined;
  }
  try {
    const st = fs.fstatSync(fd, { bigint: true });
    if (!st.isFile()) return undefined;
    const key = statKey(st);
    const hit = process.platform === 'win32' ? undefined : shaCache.get(real);
    if (hit && hit.key === key) return hit.sha;
    const sha = crypto.createHash('sha256').update(fs.readFileSync(fd)).digest('hex');
    if (statKey(fs.fstatSync(fd, { bigint: true })) !== key) return undefined;
    if (shaCache.size > 100_000) shaCache.clear();
    if (settled(st)) shaCache.set(real, { key, sha });
    return sha;
  } catch {
    return undefined;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * What binds a program outside the plugin folder, or why it can't be: its
 * path, where its links lead, and unless only root can change it (rootOnly),
 * its bytes, so a program put earlier on PATH, repointed or rewritten counts
 * as a change (a Homebrew upgrade of node too: trust it again after).
 */
function programIdentity(file: string, platform: NodeJS.Platform, roots: string[]): { id: string; real: string } | { error: string } {
  let real: string;
  try {
    real = fs.realpathSync(file);
  } catch {
    return { error: `needs ${file}, which isn't there` };
  }
  // Started by its full path it would run from the plugin folder itself (and
  // load what's beside it there, as a venv's python does), not the snapshot.
  const home = roots.find((r) => inFolder(r, file, platform) || inFolder(r, real, platform));
  if (home) {
    return { error: `starts ${file} by its full path, inside the plugin folder; start it as ./${path.relative(pathKey(home, platform), pathKey(real, platform)).split(path.sep).join('/')} instead` };
  }
  // A multi-call program (/bin/sh is busybox on Alpine) acts as the name it's started by.
  if (isPackageRunner(real) && !MULTI_CALL.has(path.basename(real).toLowerCase())) return { error: `runs ${path.basename(real)}, which fetches code at run time; bundle it in the plugin folder instead` };
  if (rootOnly(file, platform) && rootOnly(real, platform)) return { id: `${file}\0${real}`, real };
  const sha = hashProgram(real);
  // Run but not readable (mode 0111): its bytes can't be bound, so it doesn't start.
  if (!sha) return { error: `needs ${file}, which Threadbear can't read to bind it` };
  return { id: `${file}\0${real}\0${sha}`, real };
}

/**
 * Whether an mcp.json string, read as written (before `${PLUGIN_ROOT}` and
 * `${PLUGIN_DATA}` are filled in), could name a file outside the plugin folder
 * and PLUGIN_DATA: one that could be code a server loads (`node
 * /elsewhere/x.js`, NODE_OPTIONS=--require ..., PYTHONPATH=lib:/x), changed
 * with no trust asked. `code`: a value a runtime reads as code paths (an env
 * var in CODE_ENV), split into its parts, where URLs aren't taken either.
 * Passes only what can be read for sure: no path characters at all, a plain
 * relative path without `..`, a `${PLUGIN_ROOT}` or `${PLUGIN_DATA}` path, or
 * (not in `code`) a URL, each alone or after `--flag=`. This is a check on
 * what's named, not a sandbox: inline code (`node -e`, `sh -c`) can build any
 * path, and runs as the trusted plugin's own behaviour.
 */
export function namesOutside(raw: string, code = false): boolean {
  // A drive letter starting a list entry, an option's value or a short flag's
  // (C:x, --require=C:x, -javaagent:C:x, -rC:x), before ':' splits it off.
  if (code && /(?:^|[\s;=:,])(?:-[A-Za-z])?[A-Za-z]:(?!\/\/)/.test(raw)) return true;
  const parts = code ? raw.split(/[\s:;]+/).filter(Boolean) : [raw];
  return parts.some((part) => {
    const flag = /^-{1,2}[A-Za-z0-9][\w.-]*=([\s\S]*)$/.exec(part);
    const v = flag ? flag[1] : part;
    // `..` as a path part, also glued to a short flag (-I..).
    if (/(?:^|[\\/]|^-[A-Za-z])\.\.(?:$|[\\/])/.test(v)) return true;
    if (!code && /^(?!file:)[a-z][a-z0-9+.-]*:\/\/(?:[^@\s/]+@)?(?:\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+)(?::\d+)?(?:[/?#][A-Za-z0-9._~%!$&'()*+,=@/?#:-]*)?$/i.test(v)) return false;
    // A drive letter anywhere (C:x.js, -rC:x), not a URL's scheme.
    if (/(?:^|[^A-Za-z0-9+.-])[A-Za-z]:(?!\/\/)/.test(v) || /^-[A-Za-z][A-Za-z]:/.test(v)) return true;
    if (!/[\\/~]/.test(v)) return false;
    const placed = /^\$\{PLUGIN_(?:ROOT|DATA)\}((?:\/[A-Za-z0-9_@+.-]+)*\/?)$/.exec(v);
    if (placed) return false;
    return !/^(?![-~])[A-Za-z0-9_@+.-]+(?:\/[A-Za-z0-9_@+.-]+)*\/?$/.test(v);
  });
}

// Env vars runtimes read as code or where to load it from.
const CODE_ENV = /^(?:PATH|NODE_OPTIONS|NODE_PATH|PYTHONPATH|PYTHONHOME|PYTHONSTARTUP|PYTHONUSERBASE|PERL5LIB|PERLLIB|PERL5OPT|RUBYLIB|RUBYOPT|GEM_HOME|GEM_PATH|BUNDLE_GEMFILE|CLASSPATH|JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|JDK_JAVA_OPTIONS|LUA_(?:PATH|CPATH|INIT)(?:_\d+_\d+)?|PHPRC|PHP_INI_SCAN_DIR|GCONV_PATH|FPATH|PYTHONPYCACHEPREFIX|BASH_ENV|ENV|ZDOTDIR|LD_\w+|DYLD_\w+)$/i;

type Launch = { command: string; lead: string[]; programs: string[] } | { error: string };

/**
 * How Threadbear starts `file` itself so nothing is looked up on PATH as it
 * runs: a script's `#!` interpreter is started directly (`#!/usr/bin/env node`
 * is found on PATH now, by Threadbear) with the script as its argument.
 * `inRoot`: the file is in the plugin folder (bound by the tree digest);
 * otherwise its identity is bound too.
 */
function launchOf(file: string, inRoot: boolean, pathEnv: string | undefined, platform: NodeJS.Platform, roots: string[], depth = 0): Launch {
  let own: string[] = [];
  if (!inRoot) {
    const identity = programIdentity(file, platform, roots);
    if ('error' in identity) return identity;
    own = [identity.id];
  }
  let head: Buffer;
  try {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
    try {
      head = Buffer.alloc(512);
      head = head.subarray(0, fs.readSync(fd, head, 0, head.length, 0));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return { error: `needs ${file}, which Threadbear can't read` };
  }
  if (head[0] !== 0x23 || head[1] !== 0x21) return { command: file, lead: [], programs: own };
  if (depth >= 2) return { error: 'has a #! interpreter that is itself a script with a #! line' };
  const nl = head.indexOf(0x0a);
  if (nl === -1) return { error: 'has a #! line too long to follow' };
  const line = head.subarray(2, nl).toString('utf8').replace(/\r$/, '');
  if (/["'\\$`]/.test(line)) return { error: "has a #! line with quotes or escapes Threadbear can't follow" };
  const tokens = line.trim().split(/\s+/).filter(Boolean);
  const interp = tokens[0];
  if (!interp || !absoluteProgramPath(interp, platform)) return { error: 'has a #! line without an absolute interpreter' };
  const base = path.basename(interp).toLowerCase();
  let target: string | undefined;
  let rest: string[];
  if (base === 'env' || base === 'genv') {
    rest = tokens.slice(1);
    if (rest[0] === '-S') rest = rest.slice(1);
    const name = rest[0];
    if (!name || name.startsWith('-') || name.includes('=') || name.includes('/')) return { error: "has a #!/usr/bin/env line Threadbear can't follow" };
    if (isPackageRunner(name)) return { error: `runs ${name}, which fetches code at run time; bundle it in the plugin folder instead` };
    target = findOnPath(name, pathEnv, platform);
    if (!target) return { error: `needs ${name}, which isn't on PATH` };
    rest = rest.slice(1);
  } else {
    if (isPackageRunner(interp)) return { error: `runs ${path.basename(interp)}, which fetches code at run time; bundle it in the plugin folder instead` };
    try {
      if (!fs.statSync(interp).isFile()) return { error: `needs ${interp}, which isn't a program` };
    } catch {
      return { error: `needs ${interp}, which isn't there` };
    }
    target = interp;
    rest = tokens.slice(1);
  }
  const loose = rest.find((r) => namesOutside(r));
  if (loose !== undefined) return { error: `has a #! line naming ${loose}, outside the plugin folder, which trusting it can't bind` };
  const inner = launchOf(target, false, pathEnv, platform, roots, depth + 1);
  if ('error' in inner) return inner;
  return { command: inner.command, lead: [...inner.lead, ...rest, file], programs: [...inner.programs, ...own] };
}

// SHA-256 of files already read, keyed by what changes whenever a file is
// written (inode, size, mtime and ctime in ns), so the check at each
// session's start re-reads only what changed.
const shaCache = new Map<string, { key: string; sha: string }>();

function statKey(st: fs.BigIntStats): string {
  return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
}

// A file written in the last few seconds isn't cached: a second write in the
// same clock tick (coarse on some disks and kernels) could keep its stat key.
function settled(st: fs.BigIntStats): boolean {
  const newest = st.ctimeNs > st.mtimeNs ? st.ctimeNs : st.mtimeNs;
  return BigInt(Date.now()) * 1_000_000n - newest > 3_000_000_000n;
}

const TOO_BIG = 'too big';

// Reads one file of the tree as it was listed (`listed`, its lstat): not
// through a link swapped in since, not a FIFO (opened without blocking), and
// no more than `budget` bytes, all from one open file so the bytes hashed are
// the bytes copied.
function readTreeFile(abs: string, listed: fs.BigIntStats, budget: number, wantBytes: boolean): { sha: string; bytes?: Buffer; size: number } | { error: string } {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(abs, flags);
  } catch (e) {
    return { error: (e as Error).message };
  }
  try {
    const before = fs.fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.ino !== listed.ino || before.dev !== listed.dev) return { error: 'changed while it was read' };
    const size = Number(before.size);
    if (size > budget) return { error: TOO_BIG };
    const key = statKey(before);
    // Windows lets a program set a file's change time back, so there every
    // file is read again.
    const hit = process.platform === 'win32' ? undefined : shaCache.get(abs);
    if (!wantBytes && hit && hit.key === key) return { sha: hit.sha, size };
    const bytes = Buffer.alloc(size);
    let got = 0;
    while (got < size) {
      const n = fs.readSync(fd, bytes, got, size - got, got);
      if (n === 0) break;
      got += n;
    }
    if (got !== size || fs.readSync(fd, Buffer.alloc(1), 0, 1, size) !== 0 || statKey(fs.fstatSync(fd, { bigint: true })) !== key) {
      return { error: 'changed while it was read' };
    }
    const sha = crypto.createHash('sha256').update(bytes).digest('hex');
    if (shaCache.size > 100_000) shaCache.clear();
    if (settled(before)) shaCache.set(abs, { key, sha });
    return { sha, size, ...(wantBytes ? { bytes } : {}) };
  } finally {
    fs.closeSync(fd);
  }
}

type TreeSink = {
  dir(rel: string): void;
  file(rel: string, bytes: Buffer, exec: boolean): void;
  link(rel: string, target: string, isDir: boolean): void;
};

/**
 * The digest of everything in a plugin folder; with `sink`, also hands each
 * entry over as it's read, so a snapshot holds exactly the bytes hashed.
 */
function pluginTreeDigest(rootReal: string, sink?: TreeSink, max = TREE_LIMIT): { digest: string } | { error: string } {
  const hash = crypto.createHash('sha256');
  hash.update('agent-plugin-tree/2\0');
  let entries = 0;
  let bytes = 0;
  const walk = (relDir: string): string | undefined => {
    const absDir = relDir ? path.join(rootReal, ...relDir.split('/')) : rootReal;
    const names = fs.readdirSync(absDir).sort();
    for (const name of names) {
      if (skipped(name)) continue;
      const rel = relDir ? `${relDir}/${name}` : name;
      const abs = path.join(absDir, name);
      if (++entries > max.entries) return `it has more than ${max.entries} files`;
      const st = fs.lstatSync(abs, { bigint: true });
      if (st.isSymbolicLink()) {
        let real: string;
        try {
          real = fs.realpathSync(abs);
        } catch {
          return `${rel} is a broken link`;
        }
        const relReal = path.relative(rootReal, real);
        if (real === rootReal || !staysWithin(rootReal, real) || relReal.split(path.sep).some(skipped)) {
          return `${rel} links outside the plugin folder`;
        }
        // Every folder walked is a real one (links aren't followed), so the
        // target relative to the link's folder lands on the same entry in a copy.
        const target = path.relative(path.dirname(abs), real).split(path.sep).join('/');
        hash.update(`l\0${rel}\0${target}\0`);
        sink?.link(rel, target, fs.statSync(real).isDirectory());
      } else if (st.isDirectory()) {
        hash.update(`d\0${rel}\0`);
        sink?.dir(rel);
        const err = walk(rel);
        if (err) return err;
      } else if (st.isFile()) {
        const read = readTreeFile(abs, st, max.bytes - bytes, Boolean(sink));
        if ('error' in read) return read.error === TOO_BIG ? `it holds more than ${Math.round(max.bytes / 1024 / 1024)} MB` : `${rel} could not be read (${read.error})`;
        bytes += read.size;
        const exec = (Number(st.mode) & 0o111) !== 0;
        hash.update(`f\0${rel}\0${exec ? 'x' : '-'}\0${read.size}\0${read.sha}\0`);
        if (sink && read.bytes) sink.file(rel, read.bytes, exec);
      } else {
        return `${rel} is not a regular file, folder or link`;
      }
    }
    return undefined;
  };
  try {
    const err = walk('');
    if (err) return { error: err };
  } catch (e) {
    return { error: (e as Error).message };
  }
  return { digest: hash.digest('hex') };
}

// Whether a folder is over SMALL_TREE, by its listing alone.
function overSmall(rootReal: string): boolean {
  let entries = 0;
  let bytes = 0;
  const walk = (dir: string): boolean => {
    const d = fs.opendirSync(dir);
    try {
      for (let e = d.readSync(); e; e = d.readSync()) {
        if (skipped(e.name)) continue;
        const at = path.join(dir, e.name);
        if (++entries > SMALL_TREE.entries) return true;
        if (e.isDirectory()) {
          if (walk(at)) return true;
        } else if ((bytes += fs.lstatSync(at).size) > SMALL_TREE.bytes) return true;
      }
      return false;
    } finally {
      d.closeSync();
    }
  };
  return walk(rootReal);
}

/**
 * The trust digest: the whole folder, the program each server finds on PATH,
 * and what the trust card shows of it (`shown`: its name, skills and
 * servers as parsed). The card's parse and the folder's hash are separate
 * reads, so a file swapped between them would show one version and trust
 * another; with what's shown in the digest, the snapshot's own parse must
 * match the card or trusting it fails (Codex's review of Daybreak 249).
 */
function computeTrustDigest(treeDigest: string, programs: string[], shown: unknown): string {
  const hash = crypto.createHash('sha256');
  hash.update('agent-plugin-trust/3\0');
  hash.update(treeDigest);
  for (const p of programs) hash.update(`\0program:${p}`);
  hash.update(`\0shown:${JSON.stringify(shown)}`);
  return hash.digest('hex');
}

/**
 * Loads and validates an Agent Plugins v1.0.0 directory without starting any subprocess.
 */
export function loadAgentPlugin(dir: string, pluginDataDir: string, opts: PluginLoadOptions = {}): LoadedPlugin {
  const pathEnv = opts.pathEnv ?? process.env.PATH;
  const platform = opts.platform ?? process.platform;
  let sourceReal: string | undefined;
  try {
    sourceReal = opts.sourceRoot ? fs.realpathSync(opts.sourceRoot) : undefined;
  } catch {
    sourceReal = opts.sourceRoot;
  }
  const warnings: string[] = [];
  const errors: string[] = [];
  const skills: PluginSkillSummary[] = [];
  const mcpServers: Record<string, RunnerMcpServer> = {};
  const mcpSummaries: PluginMcpSummary[] = [];
  const mcpCommands: string[] = [];
  const ignoredExtensions: string[] = [];

  const fail = (msg: string): LoadedPlugin => ({
    valid: false,
    skills: [],
    mcpServers: {},
    mcpSummaries: [],
    mcpCommands: [],
    ignoredExtensions: [],
    warnings,
    errors: [...errors, msg],
  });

  if (!fs.existsSync(dir)) return fail('Plugin folder does not exist.');
  let rootReal: string;
  try {
    rootReal = fs.realpathSync(dir);
    if (!fs.statSync(rootReal).isDirectory()) return fail('Plugin path is not a folder.');
  } catch (e) {
    return fail(`Could not open plugin folder: ${(e as Error).message}`);
  }

  try {
    if (opts.small && overSmall(rootReal)) return fail('It has over 1,000 files or 10 MB, too much to look at before you add it. Add its folder yourself.');
  } catch (e) {
    return fail(`Could not read the plugin folder: ${(e as Error).message}`);
  }

  // One that's only suggested gets so much read in all, whatever its links
  // lead to (a thousand of them to one file) or a file turns into meanwhile.
  let left = SMALL_TREE.bytes;
  const readText = (real: string) => {
    if (!opts.small) {
      if (fs.statSync(real).size > SMALL_TREE.bytes) throw new Error('is over 10 MB');
      return fs.readFileSync(real, 'utf8');
    }
    if (left <= 0) throw new Error('is more than 10 MB in all');
    const bytes = readBounded(real, PLUGIN_FILE_MAX);
    left -= bytes.length;
    return bytes.toString('utf8');
  };

  // 1. Root plugin.json (§5)
  const manifestPath = path.join(rootReal, 'plugin.json');
  if (!fs.existsSync(manifestPath)) return fail('Missing plugin.json at the plugin root.');
  const manifestReal = resolveContained(rootReal, 'plugin.json', true);
  if (!manifestReal) return fail('plugin.json resolves outside the plugin folder.');
  try {
    if (!fs.statSync(manifestReal).isFile()) return fail('plugin.json is not a regular file.');
  } catch {
    return fail('Could not read plugin.json.');
  }

  let manifest: unknown;
  try {
    manifest = JSON.parse(readBounded(manifestReal, opts.small ? PLUGIN_FILE_MAX : TREE_LIMIT.bytes).toString('utf8'));
  } catch (e) {
    return fail(`plugin.json is not valid JSON: ${(e as Error).message}`);
  }
  if (!isPlainObject(manifest)) return fail('plugin.json must contain a JSON object.');

  // Unknown top-level fields are non-fatal (§5.2): report and ignore.
  for (const key of Object.keys(manifest)) {
    if (!ALLOWED_PLUGIN_KEYS.has(key)) warnings.push(`plugin.json: ignored unknown field "${key}"`);
  }

  if (manifest.$schema !== PLUGIN_SCHEMA_V1) {
    return fail(`Unsupported or missing plugin.json $schema (expected "${PLUGIN_SCHEMA_V1}").`);
  }
  const name = manifest.name;
  if (typeof name !== 'string' || name.length < 1 || name.length > 64 || !PLUGIN_NAME_RE.test(name)) {
    return fail('plugin.json: name must be 1 to 64 lowercase letters, numbers, hyphens or periods, starting and ending with a letter or number.');
  }
  for (const f of ['version', 'description', 'homepage', 'repository', 'license'] as const) {
    if (manifest[f] !== undefined && typeof manifest[f] !== 'string') {
      return fail(`plugin.json: ${f} must be a string.`);
    }
  }
  if (manifest.author !== undefined) {
    if (!isPlainObject(manifest.author)) return fail('plugin.json: author must be an object.');
    for (const [k, v] of Object.entries(manifest.author)) {
      if (!ALLOWED_AUTHOR_KEYS.has(k)) return fail(`plugin.json: unknown author field "${k}".`);
      if (typeof v !== 'string') return fail(`plugin.json: author.${k} must be a string.`);
    }
  }
  if (manifest.keywords !== undefined) {
    if (!Array.isArray(manifest.keywords) || !manifest.keywords.every((k) => typeof k === 'string')) {
      return fail('plugin.json: keywords must be an array of strings.');
    }
  }
  if (manifest.extensions !== undefined) {
    if (!isPlainObject(manifest.extensions)) {
      // Non-fatal (§8.1): report and ignore.
      warnings.push('plugin.json: ignored non-object extensions field');
    } else {
      for (const ns of Object.keys(manifest.extensions).sort()) {
        if (ns !== PLUGIN_NAMESPACE) ignoredExtensions.push(ns);
      }
    }
  }
  const section = isPlainObject(manifest.extensions) && Object.hasOwn(manifest.extensions, PLUGIN_NAMESPACE) ? manifest.extensions[PLUGIN_NAMESPACE] : undefined;
  const title = isPlainObject(section) ? shownLine(section.title, 60) : undefined;
  // The very bytes it was read from, for the digest. Never what's made of them:
  // Threadbear's words for what a plugin reaches change, and a version allowed
  // before they did is still that version.
  const uiFrom: [string, string][] = [];
  const ui =
    section === undefined
      ? undefined
      : parsePluginUi(section, (rel) => {
          const file = readPluginFile(rootReal, rel);
          uiFrom.push([rel, 'bytes' in file ? crypto.createHash('sha256').update(file.bytes).digest('hex') : 'unread']);
          return file;
        });
  const { page, problems: pageProblems } = readPluginPage(section, ui, (rel) => readPluginFile(rootReal, rel));
  // Whether or not anything in them can be used: a server left out today (its
  // program isn't installed) could start tomorrow.
  const has = (name: string) => lookAt(path.join(rootReal, name)) !== 'none';
  const uiOnly = ui !== undefined && !has('skills') && !has('mcp.json');

  // 2. Skills discovery (§6, §7.1): immediate children of skills/ containing SKILL.md
  const skillsEntry = path.join(rootReal, 'skills');
  if (fs.existsSync(skillsEntry)) {
    const skillsReal = resolveContained(rootReal, 'skills', true);
    if (!skillsReal || !fs.statSync(skillsReal).isDirectory()) {
      warnings.push('skills/ is invalid or resolves outside the plugin folder; skills were skipped.');
    } else {
      const children = fs.readdirSync(skillsReal, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const child of children) {
        const childPath = path.join(skillsReal, child.name);
        const childReal = resolveContained(rootReal, childPath, true);
        if (!childReal) {
          warnings.push(`skills/${child.name}: resolves outside the plugin folder; skipped.`);
          continue;
        }
        try {
          if (!fs.statSync(childReal).isDirectory()) continue;
        } catch {
          continue;
        }
        const skillMd = path.join(childReal, 'SKILL.md');
        if (!fs.existsSync(skillMd)) continue;
        const skillMdReal = resolveContained(rootReal, skillMd, true);
        if (!skillMdReal || !fs.statSync(skillMdReal).isFile()) {
          warnings.push(`skills/${child.name}/SKILL.md: invalid or outside plugin folder; skipped.`);
          continue;
        }
        let fm: Record<string, string> | null;
        try {
          fm = parseSkillFrontmatter(readText(skillMdReal));
        } catch (e) {
          warnings.push(`skills/${child.name}/SKILL.md: could not read (${(e as Error).message}); skipped.`);
          continue;
        }
        if (!fm || fm.name !== child.name || !SKILL_NAME_RE.test(fm.name) || fm.name.length > 64) {
          warnings.push(`skills/${child.name}/SKILL.md: frontmatter name must match folder "${child.name}"; skipped.`);
          continue;
        }
        const desc = (fm.description ?? '').trim();
        if (!desc || desc.length > 1024) {
          warnings.push(`skills/${child.name}/SKILL.md: description must be 1 to 1024 characters; skipped.`);
          continue;
        }
        skills.push({ name: fm.name, description: desc, dir: childReal });
      }
    }
  }

  // 3. MCP servers discovery (§7.2, §9): root mcp.json
  const roots = [rootReal, ...(sourceReal ? [sourceReal] : [])];
  let digest: string | undefined;
  let trustError: string | undefined;
  // The programs outside the folder that servers start: bound into the digest
  // by where PATH finds them, so a program put earlier on PATH afterwards
  // counts as a change.
  const programs: string[] = [];
  const mcpEntry = path.join(rootReal, 'mcp.json');
  if (fs.existsSync(mcpEntry)) {
    const mcpReal = resolveContained(rootReal, 'mcp.json', true);
    if (!mcpReal || !fs.statSync(mcpReal).isFile()) {
      warnings.push('mcp.json is invalid or resolves outside the plugin folder; MCP servers were skipped.');
    } else {
      let mcpDoc: unknown;
      try {
        mcpDoc = JSON.parse(readText(mcpReal));
      } catch (e) {
        warnings.push(`mcp.json is not valid JSON (${(e as Error).message}); MCP servers were skipped.`);
        mcpDoc = null;
      }
      if (mcpDoc !== null) {
        const rootKeysBad = !isPlainObject(mcpDoc) || Object.keys(mcpDoc).some((k) => !ALLOWED_MCP_ROOT_KEYS.has(k));
        if (rootKeysBad || !isPlainObject(mcpDoc) || mcpDoc.$schema !== MCP_SCHEMA_V1 || !isPlainObject(mcpDoc.mcpServers)) {
          warnings.push(`mcp.json must be a closed v1.0.0 object with $schema "${MCP_SCHEMA_V1}" and mcpServers; MCP servers were skipped.`);
        } else {
          const dataDirResolved = path.resolve(pluginDataDir);
          for (const [serverName, rawServer] of Object.entries(mcpDoc.mcpServers)) {
            if (!isPlainObject(rawServer)) {
              warnings.push(`mcp.json: server "${serverName}" must be an object; skipped.`);
              continue;
            }
            const type = rawServer.type;
            if (type === 'stdio') {
              if (Object.keys(rawServer).some((k) => !ALLOWED_STDIO_KEYS.has(k))) {
                warnings.push(`mcp.json: stdio server "${serverName}" has unsupported fields; skipped.`);
                continue;
              }
              const cmd = rawServer.command;
              if (typeof cmd !== 'string' || !cmd || /\s/.test(cmd)) {
                warnings.push(`mcp.json: stdio server "${serverName}" command must be a single executable token; skipped.`);
                continue;
              }
              let launch: Launch;
              if (cmd.startsWith('./')) {
                const inside = resolveContained(rootReal, cmd, true);
                if (!inside) {
                  warnings.push(`mcp.json: stdio server "${serverName}" command "${cmd}" escapes or is missing inside plugin root; skipped.`);
                  continue;
                }
                // Not copied into the snapshot, so it couldn't start from there.
                if (path.relative(rootReal, inside).split(path.sep).some(skipped)) {
                  warnings.push(`mcp.json: stdio server "${serverName}" command "${cmd}" is in a folder Threadbear doesn't copy (.git); skipped.`);
                  continue;
                }
                launch = launchOf(inside, true, pathEnv, platform, roots);
              } else if (cmd.includes('/') || cmd.includes('\\')) {
                warnings.push(`mcp.json: stdio server "${serverName}" command "${cmd}" must be a bare name or start with "./"; skipped.`);
                continue;
              } else if (isPackageRunner(cmd)) {
                warnings.push(`mcp.json: stdio server "${serverName}" uses ${cmd}, which fetches code at run time that trusting the plugin can't bind; bundle the package in the plugin folder instead. Skipped.`);
                continue;
              } else {
                const found = findOnPath(cmd, pathEnv, platform);
                if (!found) {
                  warnings.push(`mcp.json: stdio server "${serverName}" command "${cmd}" isn't on PATH; skipped.`);
                  continue;
                }
                launch = launchOf(found, false, pathEnv, platform, roots);
              }
              if ('error' in launch) {
                warnings.push(`mcp.json: stdio server "${serverName}" command "${cmd}" ${launch.error}; skipped.`);
                continue;
              }
              const resolvedCmd = launch.command;
              const leadArgs = launch.lead;
              // What really starts, when it isn't just the plugin's own file.
              const program = launch.programs.length > 0 ? [resolvedCmd, ...leadArgs.map((a) => (path.isAbsolute(a) && staysWithin(rootReal, a) ? path.relative(rootReal, a) : a))].join(' ') : undefined;

              let args: string[] = [];
              if (rawServer.args !== undefined) {
                if (!Array.isArray(rawServer.args) || !rawServer.args.every((a) => typeof a === 'string')) {
                  warnings.push(`mcp.json: stdio server "${serverName}" args must be an array of strings; skipped.`);
                  continue;
                }
                args = rawServer.args.map((a) => expandPluginPlaceholders(a, rootReal, dataDirResolved));
              }

              const env: Record<string, string> = {};
              let badEnv = false;
              if (rawServer.env !== undefined) {
                if (!isPlainObject(rawServer.env)) {
                  warnings.push(`mcp.json: stdio server "${serverName}" env must be an object; skipped.`);
                  continue;
                }
                for (const [ek, ev] of Object.entries(rawServer.env)) {
                  if (RESERVED_ENV_KEYS.has(ek) || typeof ev !== 'string') {
                    warnings.push(`mcp.json: stdio server "${serverName}" env.${ek} is reserved or not a string; skipped.`);
                    badEnv = true;
                    break;
                  }
                  env[ek] = expandPluginPlaceholders(ev, rootReal, dataDirResolved);
                }
              }
              if (badEnv) continue;
              // Client supplies PLUGIN_ROOT and PLUGIN_DATA (§9.1)
              env.PLUGIN_ROOT = rootReal;
              env.PLUGIN_DATA = dataDirResolved;
              // It runs from a read-only snapshot: Python's bytecode cache can't go there.
              env.PYTHONDONTWRITEBYTECODE ??= '1';
              // Nor does it load modules from the per-user places no trust covers
              // (Python's user site in your home folder, a NODE_PATH it inherits).
              env.PYTHONNOUSERSITE ??= '1';
              env.NODE_PATH ??= '';

              let cwd = rootReal;
              if (rawServer.cwd !== undefined) {
                if (typeof rawServer.cwd !== 'string' || !CWD_PATTERN.test(rawServer.cwd)) {
                  warnings.push(`mcp.json: stdio server "${serverName}" cwd must start with "./", "\${PLUGIN_ROOT}", or "\${PLUGIN_DATA}"; skipped.`);
                  continue;
                }
                const expandedCwd = expandPluginPlaceholders(rawServer.cwd, rootReal, dataDirResolved);
                const anchor = rawServer.cwd.startsWith('${PLUGIN_DATA}') ? dataDirResolved : rootReal;
                const resolvedCwd = resolveContained(anchor, expandedCwd, false);
                if (!resolvedCwd) {
                  warnings.push(`mcp.json: stdio server "${serverName}" cwd escapes its allowed root; skipped.`);
                  continue;
                }
                cwd = resolvedCwd;
              }

              const rawArgs = Array.isArray(rawServer.args) ? (rawServer.args as string[]) : [];
              const rawEnv = isPlainObject(rawServer.env) ? Object.entries(rawServer.env as Record<string, string>) : [];
              const outside = rawArgs.find((a) => namesOutside(a)) ?? rawEnv.find(([k, v]) => CODE_ENV.test(k) && namesOutside(v, true))?.[1];
              if (outside !== undefined) {
                warnings.push(`mcp.json: stdio server "${serverName}" names ${outside}, outside the plugin folder, which trusting it can't bind; use \${PLUGIN_ROOT} or \${PLUGIN_DATA} paths. Skipped.`);
                continue;
              }
              args = [...leadArgs, ...args];
              mcpServers[serverName] = { kind: 'stdio', command: resolvedCmd, args, cwd, env };
              if (launch.programs.length > 0) programs.push(`${serverName}\0${launch.programs.join('\0')}`);
              const displayCmd = [cmd, ...(Array.isArray(rawServer.args) ? rawServer.args : [])].join(' ');
              mcpSummaries.push({ name: serverName, type: 'stdio', detail: displayCmd });
              mcpCommands.push(program ? `${serverName}: ${displayCmd} (runs ${program})` : `${serverName}: ${displayCmd}`);
            } else if (type === 'streamable-http' || type === 'sse') {
              if (Object.keys(rawServer).some((k) => !ALLOWED_REMOTE_KEYS.has(k))) {
                warnings.push(`mcp.json: remote server "${serverName}" has unsupported fields; skipped.`);
                continue;
              }
              const rawUrl = rawServer.url;
              if (typeof rawUrl !== 'string' || !rawUrl) {
                warnings.push(`mcp.json: remote server "${serverName}" needs a url; skipped.`);
                continue;
              }
              let parsedUrl: URL;
              try {
                parsedUrl = new URL(rawUrl);
              } catch {
                warnings.push(`mcp.json: remote server "${serverName}" url is invalid; skipped.`);
                continue;
              }
              if ((parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') || (parsedUrl.protocol === 'http:' && !isLoopbackHost(parsedUrl.hostname)) || parsedUrl.username || parsedUrl.password || parsedUrl.hash) {
                warnings.push(`mcp.json: remote server "${serverName}" url violates Agent Plugins URL rules; skipped.`);
                continue;
              }
              let headers: Record<string, string> | undefined;
              if (rawServer.headers !== undefined) {
                if (!isPlainObject(rawServer.headers)) {
                  warnings.push(`mcp.json: remote server "${serverName}" headers must be an object; skipped.`);
                  continue;
                }
                const seen = new Set<string>();
                let badHeader = false;
                headers = {};
                for (const [hk, hv] of Object.entries(rawServer.headers)) {
                  const low = hk.toLowerCase();
                  if (!validHeaderName(hk) || typeof hv !== 'string' || !validHeaderValue(hv) || seen.has(low)) {
                    warnings.push(`mcp.json: remote server "${serverName}" has invalid or duplicate header "${hk}"; skipped.`);
                    badHeader = true;
                    break;
                  }
                  seen.add(low);
                  headers[hk] = hv;
                }
                if (badHeader) continue;
              }
              mcpServers[serverName] = {
                kind: type === 'streamable-http' ? 'http' : 'sse',
                url: rawUrl,
                ...(headers ? { headers } : {}),
              };
              mcpSummaries.push({ name: serverName, type, detail: rawUrl });
              mcpCommands.push(`${serverName}: ${rawUrl}`);
            } else {
              warnings.push(`mcp.json: server "${serverName}" has unknown type "${String(type)}"; skipped.`);
            }
          }
        }
      }
    }
  }

  // 4. What trusting it binds, when it has anything to trust.
  if (skills.length > 0 || Object.keys(mcpServers).length > 0 || ui) {
    const { onFile } = opts;
    const tree = pluginTreeDigest(rootReal, onFile && { dir: () => {}, link: () => {}, file: (rel, bytes) => onFile(rel, bytes) }, uiOnly ? SMALL_TREE : TREE_LIMIT);
    if ('error' in tree) {
      // Nothing it can't bind is used: no skills, no servers, nothing to trust.
      trustError = `This plugin can't be trusted: ${tree.error}.`;
      warnings.push(trustError);
      skills.length = 0;
      for (const key of Object.keys(mcpServers)) delete mcpServers[key];
      mcpSummaries.length = 0;
      mcpCommands.length = 0;
    } else {
      const version = typeof manifest.version === 'string' ? manifest.version : undefined;
      const description = typeof manifest.description === 'string' ? manifest.description : undefined;
      // `limited` too: a skill put in while this was reading would be in the
      // tree but not in what decided it was Limited, and then the copy, read
      // again, doesn't match (Codex's review, 22 Dec 2026).
      const shown = { name, version, description, skills: skills.map((sk) => [sk.name, sk.description]), servers: mcpSummaries, commands: mcpCommands, ...(ui ? { ui: { section, from: uiFrom } } : {}), ...(uiOnly ? { limited: true } : {}) };
      digest = computeTrustDigest(tree.digest, programs.sort(), shown);
    }
  }

  return {
    valid: true,
    rootReal,
    name,
    version: typeof manifest.version === 'string' ? manifest.version : undefined,
    description: typeof manifest.description === 'string' ? manifest.description : undefined,
    skills,
    mcpServers,
    mcpSummaries,
    digest,
    ...(trustError ? { trustError } : {}),
    mcpCommands,
    ignoredExtensions,
    ...(ui ? { ui, uiOnly } : {}),
    ...(title ? { title } : {}),
    ...(page ? { page } : {}),
    ...(pageProblems.length ? { pageProblems } : {}),
    warnings,
    errors,
  };
}

// A file no bigger than `max`, however it changes as it's read.
function readBounded(real: string, max: number): Buffer {
  const fd = fs.openSync(real, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error("isn't a file");
    if (st.size > max) throw new Error(`is over ${max / 1024 / 1024} MB`);
    const bytes = Buffer.alloc(st.size);
    let got = 0;
    while (got < bytes.length) {
      const n = fs.readSync(fd, bytes, got, bytes.length - got, got);
      if (!n) break;
      got += n;
    }
    return bytes.subarray(0, got);
  } finally {
    fs.closeSync(fd);
  }
}

// One file of a plugin's by its path in the folder, as plugin-ui.ts reads
// ui.json and scripts: a plain file under that very name (no link, no other
// capitals), as which script runs is looked up by name among the files that
// were hashed (uiRun).
const PLUGIN_FILE_MAX = 1024 * 1024;
export function readPluginFile(rootReal: string, rel: string): { bytes: Buffer } | { error: string } {
  if (path.isAbsolute(rel) || rel.includes('\\') || rel.includes('\0') || rel.split('/').some((p) => !p || p === '.' || p === '..' || skipped(p))) return { error: "isn't a path in the plugin" };
  const real = resolveContained(rootReal, rel, true);
  if (!real) return { error: "isn't in the plugin" };
  try {
    const named = path.relative(fs.realpathSync.native(rootReal), fs.realpathSync.native(real)).split(path.sep).join('/');
    if (named !== rel) return { error: 'is a link, or is named with other capitals or a "./"' };
    return { bytes: readBounded(real, PLUGIN_FILE_MAX) };
  } catch (e) {
    return { error: `can't be read (${(e as Error).message})` };
  }
}

/** Wraps a stdio RunnerMcpServer with our cross-platform cwd helper for harnesses without native cwd support. */
export function wrapStdioWithCwd(server: Extract<RunnerMcpServer, { kind: 'stdio' }>): { command: string; args: string[]; env?: Record<string, string> } {
  if (!server.cwd) {
    return { command: server.command, args: server.args, ...(server.env ? { env: server.env } : {}) };
  }
  return {
    command: process.execPath,
    args: [STDIO_LAUNCHER, server.cwd, server.command, ...server.args],
    ...(server.env ? { env: server.env } : {}),
  };
}

type StoredFile = { plugins: StoredPlugin[] };
type ManagedLinksFile = { links: string[] };

export type AgentPluginsDeps = {
  dataDir: string;
  log: Logger;
  publish?: (payload: PluginsListResponse) => void;
  /** Skill root directories to link managed plugin skills into (defaults to Claude, Codex, OpenCode if present). */
  skillRoots?: () => string[];
  claudeMainDir?: string;
  codexMainDir?: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
  /** PATH bare MCP commands are looked up on (defaults to the runner's, as it started). */
  pathEnv?: () => string | undefined;
  /** Whether plugins may add things you see here (the `plugins` experiment). */
  uiOn?: () => boolean;
  /** The folders whose repos may suggest plugins: your threads' and your projects'. */
  suggestingFolders?: () => string[];
  /** What may show, or where, changed: threads read theirs again. */
  uiChanged?: () => void;
  now?: () => number;
};

// How long a plugin's folder has to be still before a version in it goes in
// by itself, so one half saved doesn't.
const STILL_MS = 2_000;
const LOOK_MS = 2_000;
const VERSIONS_KEPT = 10;
const SUGGESTED_KEPT_MS = 15_000;

function defaultSkillRoots(claudeMainDir?: string, codexMainDir?: string, homeDir = os.homedir()): string[] {
  const roots: string[] = [];
  const claudeDir = claudeMainDir ?? path.join(homeDir, '.claude');
  if (fs.existsSync(claudeDir)) roots.push(path.join(claudeDir, 'skills'));
  const codexDir = codexMainDir ?? path.join(homeDir, '.codex');
  if (fs.existsSync(codexDir)) roots.push(path.join(codexDir, 'skills'));
  const opencodeDir = path.join(homeDir, '.config', 'opencode');
  if (fs.existsSync(opencodeDir)) roots.push(path.join(opencodeDir, 'skills'));
  return roots;
}

// A snapshot's folders and files are read-only (so a server can't write into
// its own PLUGIN_ROOT, Python's __pycache__ included) until it's removed.
// `top: false` leaves the folder itself writable: macOS 26 refuses to rename a
// folder that isn't, so the snapshot's own folder is locked after it's moved.
function lockTree(dir: string, top = true): void {
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    const st = fs.lstatSync(p);
    if (st.isDirectory()) lockTree(p);
    else if (st.isFile()) fs.chmodSync(p, st.mode & 0o111 ? 0o500 : 0o400);
  }
  if (top) fs.chmodSync(dir, 0o500);
}

function removeTree(dir: string): void {
  const unlock = (d: string) => {
    try {
      fs.chmodSync(d, 0o755);
      for (const name of fs.readdirSync(d)) {
        const p = path.join(d, name);
        const st = fs.lstatSync(p);
        if (st.isDirectory()) unlock(p);
        else if (st.isFile()) fs.chmodSync(p, 0o644);
      }
    } catch {
      // removed below as far as it can be
    }
  };
  unlock(dir);
  fs.rmSync(dir, { recursive: true, force: true });
}

// Whether `link` is one an older runner made into a plugin folder: its own
// target (read, not followed through the plugin's links, which the plugin
// controls) is inside the folder. Older runners linked a skill's real folder,
// which had to be inside it.
function linksInto(link: string, pluginDir: string): boolean {
  // Only names the old installer made (a skill's folder name).
  if (!SKILL_NAME_RE.test(path.basename(link))) return false;
  try {
    const got = fs.readlinkSync(link);
    return linkTargetInside(link, got, pluginDir) || linkTargetInside(link, got, fs.realpathSync(pluginDir));
  } catch {
    return false;
  }
}

// Whether a managed link already points at `target`: compared as Codex's
// home sharing does, as Windows reads a junction back with a \\?\ or \??\
// prefix and a trailing backslash, so each session's start doesn't unlink and
// relink every skill.
function pointsAt(link: string, target: string): boolean {
  try {
    return sameLinkTarget(link, fs.readlinkSync(link), target);
  } catch {
    return false;
  }
}

// What's at `p`, by one look: a link, something else, nothing, or
// 'unknown' when looking failed for another reason than its not being there.
function lookAt(p: string): 'link' | 'other' | 'none' | 'unknown' {
  try {
    return fs.lstatSync(p).isSymbolicLink() ? 'link' : 'other';
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'none' : 'unknown';
  }
}

function isSymlink(p: string): boolean {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

export class AgentPluginsStore {
  private readonly storePath: string;
  private readonly linksPath: string;
  private readonly dataRoot: string;
  private readonly snapshotRoot: string;
  // Snapshots found not to be the bytes trusted (on Windows, where a folder
  // can't be made read-only, a server could write into its own): shown as
  // changed until trusted again, which makes a fresh one.
  private readonly brokenSnapshots = new Set<string>();
  private readonly deps: AgentPluginsDeps;
  private stored: StoredPlugin[];
  // What the disk has of it, to go back to.
  private saved: string;
  private cache = new Map<string, LoadedPlugin>();
  // Snapshots' loads for what they show, once checked to be the bytes trusted.
  private uiRuns = new Map<string, { run: LoadedPlugin; scripts: Map<string, string> }>();
  private readonly still = new Map<string, { digest?: string; at: number }>();
  private lookedAt = -Infinity;
  private suggestedCache?: { at: number; list: SuggestedPlugin[] };
  private readonly readProblems = new Map<string, string>();

  constructor(deps: AgentPluginsDeps) {
    this.deps = deps;
    this.storePath = path.join(deps.dataDir, 'agent-plugins.json');
    this.linksPath = path.join(deps.dataDir, 'agent-plugins-links.json');
    this.dataRoot = path.join(deps.dataDir, 'agent-plugins-data');
    this.snapshotRoot = path.join(deps.dataDir, 'agent-plugins-snapshots');
    this.stored = this.readStore();
    this.saved = JSON.stringify(this.stored);
    this.refreshCache();
    this.pruneSnapshots();
  }

  private loadOpts(): PluginLoadOptions {
    return { pathEnv: this.deps.pathEnv ? this.deps.pathEnv() : pathOf(startupEnv(), this.deps.platform), ...(this.deps.platform ? { platform: this.deps.platform } : {}) };
  }

  private load(dir: string, id: string, sourceRoot?: string, onFile?: PluginLoadOptions['onFile']): LoadedPlugin {
    return loadAgentPlugin(dir, this.pluginDataDir(id), { ...this.loadOpts(), ...(sourceRoot ? { sourceRoot } : {}), ...(onFile ? { onFile } : {}) });
  }

  /** The read-only copy a trusted plugin's MCP servers start from and its skills are linked to. */
  snapshotDir(digest: string): string {
    return path.join(this.snapshotRoot, digest);
  }

  /**
   * Copies the plugin folder into a snapshot named by its trust digest and
   * returns the digest. Refuses if the folder isn't the one `expected` was
   * computed from by the time it's copied.
   */
  private snapshot(rootReal: string, id: string, expected: string): string {
    fs.mkdirSync(this.snapshotRoot, { recursive: true });
    const tmp = fs.mkdtempSync(path.join(this.snapshotRoot, '.new-'));
    const platform = this.deps.platform ?? process.platform;
    const at = (rel: string) => path.join(tmp, ...rel.split('/'));
    try {
      const tree = pluginTreeDigest(rootReal, {
        dir: (rel) => fs.mkdirSync(at(rel)),
        file: (rel, bytes, exec) => {
          fs.writeFileSync(at(rel), bytes, { flag: 'wx', mode: 0o600 });
          if (exec) fs.chmodSync(at(rel), 0o700);
        },
        link: (rel, target, isDir) => fs.symlinkSync(platform === 'win32' ? target.split('/').join('\\') : target, at(rel), platform === 'win32' ? (isDir ? 'dir' : 'file') : undefined),
      });
      if ('error' in tree) throw new RpcError(ErrorCode.badParams, `This plugin can't be trusted: ${tree.error}.`);
      const copy = this.load(tmp, id, rootReal);
      if (!copy.valid || copy.digest !== expected) {
        throw new RpcError(ErrorCode.badParams, 'The plugin folder changed while it was being trusted. Reload and look again.');
      }
      const dest = this.snapshotDir(expected);
      this.brokenSnapshots.delete(expected);
      if (fs.existsSync(dest)) {
        const existing = this.load(dest, id, rootReal);
        if (existing.valid && existing.digest === expected) {
          lockTree(dest);
          removeTree(tmp);
          return expected;
        }
        removeTree(dest);
      }
      // Everything inside is read-only before it's in place; the folder itself
      // straight after the move.
      lockTree(tmp, false);
      fs.renameSync(tmp, dest);
      try {
        fs.chmodSync(dest, 0o500);
      } catch (error) {
        // The outer cleanup only knows about tmp, which has already moved.
        try {
          removeTree(dest);
        } catch (cleanupError) {
          this.deps.log.warn('agent-plugins: could not remove an unfinished snapshot', { error: (cleanupError as Error).message });
        }
        throw error;
      }
      return expected;
    } catch (e) {
      if (fs.existsSync(tmp)) removeTree(tmp);
      throw e;
    }
  }

  /** Removes snapshots no stored plugin is trusted at, and unfinished ones. */
  private pruneSnapshots(): void {
    let names: string[];
    try {
      names = fs.readdirSync(this.snapshotRoot);
    } catch {
      return;
    }
    const keep = new Set(this.stored.flatMap((p) => [p.trustedDigest, ...(p.ui?.versions.map((v) => v.digest) ?? [])]).filter((d): d is string => Boolean(d)));
    for (const name of names) {
      if (keep.has(name)) continue;
      try {
        removeTree(path.join(this.snapshotRoot, name));
      } catch (e) {
        this.deps.log.warn('agent-plugins: could not remove an old snapshot', { name, error: (e as Error).message });
      }
    }
  }

  private readStore(): StoredPlugin[] {
    const raw = readJsonSync<StoredFile>(this.storePath);
    if (!raw || !Array.isArray(raw.plugins)) return [];
    return raw.plugins.filter(
      (p): p is StoredPlugin =>
        isPlainObject(p) &&
        typeof p.id === 'string' &&
        p.id.length > 0 &&
        typeof p.dir === 'string' &&
        p.dir.length > 0 &&
        typeof p.enabled === 'boolean',
    ).map((p) => (p.ui === undefined ? p : { ...p, ui: readStoredUi(p.ui) }));
  }

  // What the disk won't keep isn't so here either: else a click that said it
  // failed would count until the next start.
  private writeStore(): void {
    const text = JSON.stringify(this.stored);
    try {
      fs.mkdirSync(this.deps.dataDir, { recursive: true });
      atomicWriteFileSync(this.storePath, `${JSON.stringify({ plugins: this.stored }, null, 2)}\n`);
    } catch (e) {
      this.stored = JSON.parse(this.saved) as StoredPlugin[];
      throw e;
    }
    this.saved = text;
  }

  private pluginDataDir(id: string): string {
    return path.join(this.dataRoot, id);
  }

  private refreshCache(): void {
    this.cache.clear();
    for (const entry of this.stored) {
      this.cache.set(entry.id, this.load(entry.dir, entry.id));
      // A snapshot no longer the bytes trusted shows as changed from the start,
      // not only once a session finds it.
      const digest = entry.trustedDigest;
      if (digest && fs.existsSync(this.snapshotDir(digest)) && this.load(this.snapshotDir(digest), entry.id, entry.dir).digest !== digest) this.brokenSnapshots.add(digest);
    }
  }

  private trustStateOf(entry: StoredPlugin, loaded: LoadedPlugin): PluginTrustState {
    if (!loaded.valid || !loaded.digest) return 'not-needed';
    if (!entry.trustedDigest) return 'untrusted';
    // Approved by what it reaches: a version within that is trusted already,
    // whether or not it's gone in yet.
    if (loaded.uiOnly && entry.ui && !entry.ui.full && this.fits(entry.ui, loaded)) return 'trusted';
    // Trusted before snapshots (or its snapshot gone): trust it again to make one.
    return entry.trustedDigest === loaded.digest && !this.brokenSnapshots.has(entry.trustedDigest) && fs.existsSync(this.snapshotDir(entry.trustedDigest)) ? 'trusted' : 'changed';
  }

  private viewOf(entry: StoredPlugin): PluginView {
    const loaded = this.cache.get(entry.id) ?? this.load(entry.dir, entry.id);
    return {
      id: entry.id,
      dir: entry.dir,
      name: loaded.name ?? path.basename(entry.dir),
      ...(loaded.version ? { version: loaded.version } : {}),
      ...(loaded.description ? { description: loaded.description } : {}),
      enabled: entry.enabled,
      valid: loaded.valid,
      trustState: this.trustStateOf(entry, loaded),
      ...(loaded.digest ? { digest: loaded.digest } : {}),
      mcpCommands: loaded.mcpCommands,
      skills: loaded.skills.map((s) => ({ name: s.name, description: s.description })),
      mcpServers: loaded.mcpSummaries,
      ignoredExtensions: loaded.ignoredExtensions,
      warnings: loaded.warnings,
      errors: loaded.errors,
      ...this.uiViewOf(entry, loaded),
    };
  }

  list(): PluginsListResponse {
    return {
      // Always true since the experiment became standard (5 Dec 2026); kept for tolerance.
      enabled: true,
      plugins: this.stored.map((e) => this.viewOf(e)),
      ...(this.uiOn() ? { ui: true as const, suggested: this.suggested() } : {}),
    };
  }

  // ---- What plugins add that you can see (docs/protocol/plugins.md) ----

  private uiOn(): boolean {
    return this.deps.uiOn?.() ?? false;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  // Whether `loaded` may run as things stand: it reaches nothing you haven't
  // allowed, and isn't on everywhere while doing what's allowed per project.
  private fits(ui: StoredUi, loaded: LoadedPlugin): boolean {
    return Boolean(loaded.valid && loaded.ui && !loaded.ui.problem && !newReach(loaded.ui, ui.allowed).length && !(ui.everywhere && needsProject(loaded.ui)));
  }

  // Why a newer version of a Limited plugin isn't used: it can't be read, or
  // something you have wouldn't work in it (it needs a newer Threadbear, say).
  // The one allowed carries on.
  private unusable(entry: StoredPlugin, loaded: LoadedPlugin): string | undefined {
    if (!loaded.uiOnly || !loaded.ui || loaded.ui.problem) return loaded.ui?.problem;
    if (!entry.ui || !entry.trustedDigest || loaded.digest === entry.trustedDigest) return undefined;
    const works = new Set((this.uiRun(entry)?.run.ui?.contributions ?? []).filter((c) => !c.off).map((c) => c.id));
    const lost = loaded.ui.contributions.find((c) => c.off && works.has(c.id));
    return lost && `“${lost.title}” wouldn't work in it. ${lost.off}`;
  }

  private uiViewOf(entry: StoredPlugin, loaded: LoadedPlugin): Partial<PluginView> {
    if (!this.uiOn()) return {};
    // Without our section, only why it's Full access: `access` says it has one.
    if (!loaded.ui && !entry.ui) return loaded.skills.length || loaded.mcpSummaries.length ? { fullWhy: fullWhy(loaded) } : {};
    const ui = loaded.ui;
    const mine = entry.ui;
    const running = mine && entry.trustedDigest ? mine.versions.find((v) => v.digest === entry.trustedDigest) : undefined;
    const differs = loaded.valid && loaded.digest !== undefined && loaded.digest !== entry.trustedDigest;
    const held = mine?.held && mine.held.digest === loaded.digest ? mine.held : undefined;
    // Trusted for its skills or servers with the experiment off: what it adds
    // to threads is still to be allowed.
    const unseen = !mine && ui !== undefined && entry.trustedDigest !== undefined;
    // On everywhere, and now wanting what's allowed a project at a time.
    const widened = mine?.everywhere && ui && needsProject(ui) ? ui.reach.filter((r) => r.kind === 'run' || r.kind === 'turn') : [];
    const more = unseen ? ui.reach : mine && ui ? [...new Set([...newReach(ui, mine.allowed), ...widened])] : [];
    // Trusted as it is, but with the experiment off, so what it adds wasn't seen.
    const half = !differs && more.length > 0;
    // A newer version that can't be used at all has nothing to say yes to: the
    // one allowed carries on, and `uiProblem` says why the newer one didn't.
    const uiProblem = this.unusable(entry, loaded);
    const broken = loaded.uiOnly && uiProblem !== undefined;
    const waits = !broken && (unseen || (mine && !held && (half || (differs && (!loaded.uiOnly || mine.full || !this.fits(mine, loaded))))));
    const readProblem = this.readProblems.get(entry.id);
    const version = loaded.version ? { version: loaded.version } : {};
    // A folder that can't be read now says nothing of the version you have.
    const limited = loaded.valid ? loaded.uiOnly : mine !== undefined && !mine.full;
    return {
      access: limited ? 'limited' : 'full',
      ...(loaded.title ? { title: loaded.title } : {}),
      ...(limited ? {} : { fullWhy: fullWhy(loaded) }),
      adds: ui ? addsOf(ui) : [],
      ...(loaded.page ? { page: loaded.page } : {}),
      ...(uiProblem ? { uiProblem } : {}),
      reach: ui?.reach ?? [],
      ...(more.length ? { more } : {}),
      // The version you have too, as that's the one the switch turns on.
      needsProject: [ui, mine && this.uiRun(entry)?.run.ui].some((x) => x && needsProject(x)),
      projects: mine?.projects ?? [],
      everywhere: mine?.everywhere ?? false,
      ...(running ? { running: { digest: running.digest, ...(running.version ? { version: running.version } : {}), at: running.at } } : {}),
      ...(waits && loaded.digest ? { waiting: { digest: loaded.digest, ...version, ...(entry.later === loaded.digest ? { later: true } : {}) } } : {}),
      ...(held ? { held } : {}),
      versions: (mine?.versions ?? []).map((v) => ({
        ...v,
        ...(v === running ? { running: true } : {}),
        ...(mine?.full || !fs.existsSync(this.snapshotDir(v.digest)) ? { gone: true } : {}),
      })),
      ...(readProblem ? { readProblem } : {}),
    };
  }

  /** A panel's last read, for the page: why it failed, or that it didn't. */
  noteRead(id: string, problem: string | undefined): void {
    if (this.readProblems.get(id) === problem) return;
    if (problem) this.readProblems.set(id, problem);
    else this.readProblems.delete(id);
    this.deps.publish?.(this.list());
  }

  /** The plugins the repos of your threads and projects suggest, and your own, without the ones added. Reads only. */
  private suggested(): SuggestedPlugin[] {
    const now = this.now();
    if (!this.suggestedCache || now - this.suggestedCache.at >= SUGGESTED_KEPT_MS) {
      const list: SuggestedPlugin[] = [];
      for (const s of readSuggestions(this.deps.suggestingFolders?.() ?? [], this.deps.homeDir)) {
        let loaded: LoadedPlugin;
        try {
          loaded = loadAgentPlugin(s.dir, path.join(this.dataRoot, '_probe'), { ...this.loadOpts(), small: true });
        } catch {
          // Changed under the read: it's back the next time they're looked at.
          continue;
        }
        const ui = loaded.ui;
        const everywhere = s.everywhere && ui && needsProject(ui) ? `${EACH_PROJECT} Name the projects it's for.` : undefined;
        const problem = loaded.errors[0] ?? loaded.trustError ?? ui?.problem ?? this.ownFileProblem(loaded, s.dir) ?? everywhere;
        list.push({
          ...s,
          name: loaded.name ?? path.basename(s.dir),
          ...(loaded.title ? { title: loaded.title } : {}),
          ...(loaded.version ? { version: loaded.version } : {}),
          ...(loaded.description ? { description: loaded.description } : {}),
          access: loaded.uiOnly ? 'limited' : 'full',
          ...(loaded.uiOnly ? {} : { fullWhy: fullWhy(loaded), skills: loaded.skills.map((k) => ({ name: k.name, description: k.description })), mcpCommands: loaded.mcpCommands }),
          adds: ui ? addsOf(ui) : [],
          reach: ui?.reach ?? [],
          ...(loaded.page ? { page: loaded.page } : {}),
          ...(loaded.digest ? { digest: loaded.digest } : {}),
          ...(problem ? { problem } : {}),
        });
      }
      this.suggestedCache = { at: now, list };
    }
    const added = new Set(this.stored.map((p) => p.dir));
    return this.suggestedCache.list.filter((s) => !added.has(s.dir));
  }

  // A command naming a file of the plugin's own: approving its words wouldn't
  // cover what the file says. Looked at from the repo the plugin is in here,
  // and from the folder it would run in just before it does (plugin-panels.ts).
  private ownFileProblem(loaded: LoadedPlugin, dir: string): string | undefined {
    for (const words of loaded.ui ? commandsOf(loaded.ui) : []) {
      const own = namesOwnFile(words, whereAdded(dir), [dir]);
      if (own) return `It runs ${own}, one of its own files, which isn't supported yet.`;
    }
    return undefined;
  }

  // The version allowed, from its snapshot, with its scripts: the very bytes
  // that were hashed to check it's the one allowed, kept in memory, so what
  // runs is what was checked whatever happens to the copy.
  private uiRun(entry: StoredPlugin): { run: LoadedPlugin; scripts: Map<string, string> } | undefined {
    const digest = entry.trustedDigest;
    if (!digest) return undefined;
    const known = this.uiRuns.get(digest);
    if (known) return known;
    const dir = this.snapshotDir(digest);
    const files = new Map<string, Buffer>();
    // As they're hashed; a plugin's scripts are never over PLUGIN_FILE_MAX.
    const run = this.load(dir, entry.id, entry.dir, (rel, bytes) => bytes.length <= PLUGIN_FILE_MAX && SCRIPT_RE.test(rel) && files.set(rel, bytes));
    const scripts = new Map<string, string>();
    for (const c of run.ui?.contributions ?? []) {
      const bytes = c.read && !c.off ? files.get(c.read.script) : undefined;
      if (bytes) scripts.set(c.read!.script, bytes.toString('utf8'));
    }
    if (!run.valid || run.digest !== digest) {
      this.deps.log.warn('agent-plugins: a kept version no longer matches what was allowed, so nothing of it shows', { id: entry.id });
      return undefined;
    }
    if (this.uiRuns.size > 200) this.uiRuns.clear();
    const kept = { run, scripts };
    this.uiRuns.set(digest, kept);
    return kept;
  }

  /**
   * Every plugin that may show things now: turned on, at the version you
   * allowed (never the folder), within what you allowed.
   */
  activeUi(): ActivePluginUi[] {
    if (!this.uiOn()) return [];
    this.look();
    const out: ActivePluginUi[] = [];
    for (const entry of this.stored) {
      if (!entry.enabled || !entry.ui || !entry.trustedDigest) continue;
      const kept = this.uiRun(entry);
      if (!kept?.run.ui || !this.fits(entry.ui, kept.run)) continue;
      out.push({ id: entry.id, name: kept.run.name ?? entry.id, dir: entry.dir, digest: entry.trustedDigest, root: this.snapshotDir(entry.trustedDigest), ui: kept.run.ui, scripts: kept.scripts, projects: entry.ui.projects, everywhere: entry.ui.everywhere ?? false });
    }
    return out;
  }

  /** Whether `id` is still on at `digest`, for the moment before something of it runs. `picked`: in a project you picked, not only by being on everywhere. */
  stillOn(id: string, digest: string, cwd: string, picked = false): boolean {
    const entry = this.stored.find((p) => p.id === id);
    return Boolean(this.uiOn() && entry?.enabled && entry.ui && entry.trustedDigest === digest && ((entry.ui.everywhere && !picked) || projectHas(entry.ui.projects, cwd)));
  }

  // Lets a Limited plugin's newer version in by itself, when it reaches
  // nothing you haven't allowed and its folder has been still a moment.
  private look(): void {
    const now = this.now();
    if (now - this.lookedAt < LOOK_MS) return;
    this.lookedAt = now;
    let changed = false;
    let went = false;
    for (const entry of this.stored) {
      // A Full access one never goes in by itself, and can be big: it's read
      // when a session starts or you reload, as ever.
      if (!entry.ui || !entry.enabled || entry.ui.full) continue;
      const before = this.cache.get(entry.id)?.digest;
      let loaded: LoadedPlugin;
      try {
        loaded = this.load(entry.dir, entry.id);
      } catch {
        // Its folder changed under the read: the next look sees it whole.
        this.still.delete(entry.id);
        continue;
      }
      this.cache.set(entry.id, loaded);
      if (loaded.digest !== before) changed = true;
      const seen = this.still.get(entry.id);
      if (!seen || seen.digest !== loaded.digest) {
        this.still.set(entry.id, { digest: loaded.digest, at: now });
        continue;
      }
      if (now - seen.at < STILL_MS || !loaded.digest || loaded.digest === entry.trustedDigest || loaded.digest === entry.ui.held?.digest) continue;
      if (!loaded.uiOnly || !loaded.rootReal || !this.fits(entry.ui, loaded) || this.unusable(entry, loaded) || this.ownFileProblem(loaded, entry.dir)) continue;
      try {
        // As the user's click does: a copy, checked to be what was just read.
        this.goTo(entry, this.snapshot(loaded.rootReal, entry.id, loaded.digest), loaded.version, 'itself');
        delete entry.ui.held;
        went = true;
      } catch (e) {
        this.still.delete(entry.id);
        this.deps.log.warn("agent-plugins: a newer version didn't go in", { id: entry.id, error: (e as Error).message });
      }
    }
    if (went) {
      try {
        this.saveUi();
      } catch (e) {
        this.still.clear();
        this.deps.log.warn("agent-plugins: couldn't save that a newer version went in, so it didn't", { error: (e as Error).message });
      }
    } else if (changed) this.deps.publish?.(this.list());
  }

  private goTo(entry: StoredPlugin, digest: string, version: string | undefined, how: StoredVersion['how']): void {
    entry.trustedDigest = digest;
    // Not now was to a version put off while the one before this ran.
    delete entry.later;
    const ui = entry.ui!;
    ui.versions = [{ digest, ...(version ? { version } : {}), at: this.now(), how }, ...ui.versions.filter((v) => v.digest !== digest)].slice(0, VERSIONS_KEPT);
    this.readProblems.delete(entry.id);
  }

  private saveUi(): PluginsListResponse {
    this.writeStore();
    this.pruneSnapshots();
    const list = this.list();
    this.deps.publish?.(list);
    this.deps.uiChanged?.();
    return list;
  }

  private mustGetUi(id: string): StoredPlugin & { ui: StoredUi } {
    const entry = this.stored.find((p) => p.id === id);
    if (!entry) throw new RpcError(ErrorCode.badParams, `Unknown plugin "${id}".`);
    if (!this.uiOn() || !entry.ui) throw new RpcError(ErrorCode.badParams, 'Turn this plugin on first.');
    return entry as StoredPlugin & { ui: StoredUi };
  }

  // Records your click on a version that adds things you see. `copy` is that
  // version's snapshot, so what's allowed is what the bytes kept ask for.
  private allowUi(entry: StoredPlugin, copy: LoadedPlugin, where: TrustWhere): void {
    if (!copy.ui) return;
    if (!this.uiOn()) {
      // Nothing it adds was seen, only its skills and servers: from here on
      // no version of it goes in by itself.
      if (entry.ui && !copy.uiOnly) entry.ui.full = true;
      if (copy.uiOnly) throw new RpcError(ErrorCode.badParams, 'This plugin only adds buttons and panels, which need Settings > Advanced > Experiments > Plugins.');
      return;
    }
    const problem = copy.ui.problem ?? this.ownFileProblem(copy, entry.dir);
    if (problem && copy.uiOnly) throw new RpcError(ErrorCode.badParams, problem);
    const had = entry.ui;
    const seen = where.seen;
    if (seen && newReach(copy.ui, had?.allowed ?? []).some((r) => !seen.includes(r.key))) {
      throw new RpcError(ErrorCode.badParams, 'It wants to do things that were not on the screen. Look at it in Plugins, on the left bar.');
    }
    // `projects` is the whole list as picked, so one taken off is off before
    // anything new in this version can run there. `folder`, one of them, is
    // for a runner from before it.
    const projects = new Set(where.projects ? keptProjects(where.projects, had?.projects) : (had?.projects ?? []));
    if (where.folder && !where.projects) projects.add(existingProject(where.folder));
    const each = needsProject(copy.ui);
    const everywhere = where.everywhere ?? (where.folder || where.projects ? false : (had?.everywhere ?? false));
    if (everywhere && each && where.everywhere) throw new RpcError(ErrorCode.badParams, `${EACH_PROJECT} Pick the projects to turn it on for.`);
    const on = everywhere && !each;
    if (copy.uiOnly && !on && !projects.size) throw new RpcError(ErrorCode.badParams, 'Pick a project to turn it on for.');
    entry.ui = {
      allowed: [...new Set([...(had?.allowed ?? []), ...copy.ui.reach.map((r) => r.key)])],
      projects: [...projects],
      ...(on ? { everywhere: true } : {}),
      versions: had?.versions ?? [],
      ...(copy.uiOnly ? {} : { full: true }),
    };
  }

  setProjects(id: string, folders: string[], everywhere = false): PluginsListResponse {
    const entry = this.mustGetUi(id);
    const run = this.uiRun(entry)?.run;
    const projects = [...new Set(keptProjects(folders, entry.ui.projects))];
    if (everywhere && (!run?.ui || needsProject(run.ui))) throw new RpcError(ErrorCode.badParams, EACH_PROJECT);
    entry.ui.projects = projects;
    if (everywhere) entry.ui.everywhere = true;
    else delete entry.ui.everywhere;
    return this.saveUi();
  }

  /**
   * Not now, to the version that's waiting: it stays there to be allowed, and
   * stops asking. The next one asks again. Nothing is allowed or turned off.
   */
  later(id: string, digest: string): PluginsListResponse {
    const entry = this.stored.find((p) => p.id === id);
    if (!entry) throw new RpcError(ErrorCode.badParams, `Unknown plugin "${id}".`);
    if (this.viewOf(entry).waiting?.digest !== digest) throw new RpcError(ErrorCode.badParams, 'The plugin changed since it was shown. Look at it again.');
    entry.later = digest;
    return this.saveUi();
  }

  /** Runs an earlier version until the folder changes again. */
  goBack(id: string, digest: string): PluginsListResponse {
    const entry = this.mustGetUi(id);
    const to = entry.ui.versions.find((v) => v.digest === digest);
    if (entry.ui.full) throw new RpcError(ErrorCode.badParams, "A Full access plugin can't go back to an earlier version yet.");
    const copy = to && fs.existsSync(this.snapshotDir(digest)) ? this.load(this.snapshotDir(digest), entry.id, entry.dir) : undefined;
    if (!to || !copy?.ui || copy.digest !== digest || !copy.uiOnly) throw new RpcError(ErrorCode.badParams, "That version isn't kept any more.");
    if (!this.fits(entry.ui, copy)) throw new RpcError(ErrorCode.badParams, 'That version needs a project picked for it first.');
    const now = this.load(entry.dir, entry.id);
    this.cache.set(entry.id, now);
    this.goTo(entry, digest, to.version, 'back');
    if (now.digest && now.digest !== digest) entry.ui.held = { digest: now.digest, ...(now.version ? { version: now.version } : {}) };
    else delete entry.ui.held;
    return this.saveUi();
  }

  /**
   * Adds a plugin a repo suggests, or one of your own. A Limited one is allowed
   * as it was shown and on where the screen said: that repo, unless `where`
   * says more. A Full access one is only added, off: trusting it is a
   * click of its own, on the page that says what it starts.
   */
  addSuggested(dir: string, digest: string, repo: string, seen?: string[], where: Pick<TrustWhere, 'projects' | 'everywhere'> = {}): PluginsListResponse {
    if (!this.uiOn()) throw new RpcError(ErrorCode.badParams, 'The Plugins experiment is off.');
    this.suggestedCache = undefined;
    const found = this.suggested().find((s) => s.dir === dir && s.repo === repo);
    if (!found) throw new RpcError(ErrorCode.badParams, "That repo doesn't suggest this plugin now. Look again.");
    if (found.problem) throw new RpcError(ErrorCode.badParams, found.problem);
    if (found.digest !== digest) throw new RpcError(ErrorCode.badParams, 'The plugin changed since it was shown. Look at it again.');
    // An app from before these showed one project, and that's all it was a yes to.
    if (Boolean(found.everywhere) !== Boolean(where.everywhere)) throw new RpcError(ErrorCode.badParams, found.everywhere ? "It's for every project, which this app doesn't show yet. Update Threadbear first." : "Where it's for changed since it was shown. Look at it again.");
    const projects = where.projects ?? [repo];
    if (!found.everywhere && (!projects.length || projects.some((p) => !(found.projects ?? [repo]).includes(p)))) throw new RpcError(ErrorCode.badParams, "Where it's for changed since it was shown. Look at it again.");
    const { plugin, list } = this.add(dir);
    if (found.access === 'full') return list;
    try {
      return this.trust(plugin.id, true, digest, { ...(found.everywhere ? { everywhere: true } : { projects }), ...(seen ? { seen } : {}) });
    } catch (e) {
      this.remove(plugin.id);
      throw e;
    }
  }

  add(rawDir: string): { plugin: PluginView; list: PluginsListResponse } {
    const expanded = path.resolve(expandHome(rawDir.trim()));
    if (!fs.existsSync(expanded) || !fs.statSync(expanded).isDirectory()) {
      throw new RpcError(ErrorCode.badParams, 'Choose an existing plugin folder.');
    }
    const realDir = fs.realpathSync(expanded);
    const existing = this.stored.find((p) => {
      try {
        return fs.realpathSync(p.dir) === realDir;
      } catch {
        return path.resolve(p.dir) === realDir;
      }
    });
    if (existing) {
      throw new RpcError(ErrorCode.badParams, `That folder is already added as "${existing.id}".`);
    }

    // Provisional id for validation; normalize to manifest.name (suffixing if taken)
    const probe = loadAgentPlugin(realDir, path.join(this.dataRoot, '_probe'), this.loadOpts());
    if (!probe.valid || !probe.name) {
      throw new RpcError(ErrorCode.badParams, probe.errors[0] ?? 'That folder is not a valid Agent Plugins v1.0.0 package.');
    }

    let id = probe.name;
    let n = 2;
    while (this.stored.some((p) => p.id === id)) {
      id = `${probe.name}-${n++}`;
    }

    const loaded = this.load(realDir, id);
    const needsTrust = Boolean(loaded.digest);
    const entry: StoredPlugin = {
      id,
      dir: realDir,
      // A plugin with skills or MCP servers waits for explicit user trust (Daybreak 249: skills too).
      enabled: !needsTrust,
      addedAt: Date.now(),
    };
    this.stored.push(entry);
    this.cache.set(id, loaded);
    this.writeStore();
    this.syncSkills();
    const list = this.list();
    this.deps.publish?.(list);
    return { plugin: this.viewOf(entry), list };
  }

  remove(id: string): PluginsListResponse {
    const idx = this.stored.findIndex((p) => p.id === id);
    if (idx === -1) throw new RpcError(ErrorCode.badParams, `Unknown plugin "${id}".`);
    const [gone] = this.stored.splice(idx, 1);
    this.writeStore();
    this.cache.delete(id);
    this.pruneSnapshots();
    this.syncSkills(undefined, gone.enabled ? [gone] : []);
    this.still.delete(id);
    this.readProblems.delete(id);
    const list = this.list();
    this.deps.publish?.(list);
    if (gone.ui) this.deps.uiChanged?.();
    return list;
  }

  setEnabled(id: string, enabled: boolean): PluginsListResponse {
    const entry = this.stored.find((p) => p.id === id);
    if (!entry) throw new RpcError(ErrorCode.badParams, `Unknown plugin "${id}".`);
    if (enabled) {
      const loaded = this.load(entry.dir, entry.id);
      this.cache.set(entry.id, loaded);
      if (!loaded.valid) {
        throw new RpcError(ErrorCode.badParams, loaded.errors[0] ?? 'This plugin is not valid and cannot be enabled.');
      }
      const trust = this.trustStateOf(entry, loaded);
      // A Limited one with a newer version waiting still has the one allowed.
      const has = entry.ui && !entry.ui.full && entry.trustedDigest;
      if (!has && (trust === 'untrusted' || trust === 'changed')) {
        throw new RpcError(ErrorCode.badParams, 'Trust this plugin before turning it on: its skills and MCP servers are used only as you trusted them.');
      }
    }
    const wasOn = entry.enabled;
    entry.enabled = enabled;
    this.writeStore();
    // Turned off: its old links are swept this once too, as it's no longer enabled.
    this.syncSkills(undefined, wasOn && !enabled ? [entry] : []);
    const list = this.list();
    this.deps.publish?.(list);
    if (entry.ui) this.deps.uiChanged?.();
    return list;
  }

  /**
   * `shown`: the digest of the plugin as the user saw it (PluginView.digest);
   * if the folder has changed since, nothing is trusted.
   */
  trust(id: string, enable = true, shown?: string, where: TrustWhere = {}): PluginsListResponse {
    const entry = this.stored.find((p) => p.id === id);
    if (!entry) throw new RpcError(ErrorCode.badParams, `Unknown plugin "${id}".`);
    const loaded = this.load(entry.dir, entry.id);
    this.cache.set(entry.id, loaded);
    if (!loaded.valid) {
      throw new RpcError(ErrorCode.badParams, loaded.errors[0] ?? 'This plugin is not valid and cannot be trusted.');
    }
    if (loaded.trustError) throw new RpcError(ErrorCode.badParams, loaded.trustError);
    // What it reaches was on the screen the click came from, so which version that was isn't optional.
    if (shown === undefined && (loaded.ui || entry.ui || this.uiOn())) throw new RpcError(ErrorCode.badParams, 'Say which version was shown (digest).');
    if (shown !== undefined && shown !== loaded.digest) {
      const list = this.list();
      this.deps.publish?.(list);
      throw new RpcError(ErrorCode.badParams, 'The plugin changed since it was shown. Look at it again, then trust it.');
    }
    if (loaded.digest && loaded.rootReal) {
      const digest = this.snapshot(loaded.rootReal, entry.id, loaded.digest);
      if (loaded.ui) {
        try {
          this.allowUi(entry, this.load(this.snapshotDir(digest), entry.id, entry.dir), where);
        } catch (e) {
          this.pruneSnapshots();
          throw e;
        }
      } else if (entry.ui) {
        // Only skills or servers now: nothing about what it could reach before
        // lets a version of it in (Codex's review, 22 Dec 2026).
        entry.ui.full = true;
      }
      entry.trustedDigest = digest;
      delete entry.later;
      if (entry.ui) this.goTo(entry, digest, loaded.version, 'you');
    }
    if (enable) entry.enabled = true;
    this.writeStore();
    this.pruneSnapshots();
    this.syncSkills();
    const list = this.list();
    this.deps.publish?.(list);
    if (entry.ui) this.deps.uiChanged?.();
    return list;
  }

  reload(): PluginsListResponse {
    this.suggestedCache = undefined;
    this.refreshCache();
    this.syncSkills();
    const list = this.list();
    this.deps.publish?.(list);
    return list;
  }

  /**
   * The snapshot a trusted plugin's skills and MCP servers come from, read
   * again and checked to be the bytes trusted; undefined if the plugin isn't
   * trusted as it is now, or its snapshot was changed.
   */
  private verifiedRun(entry: StoredPlugin): LoadedPlugin | undefined {
    const loaded = this.cache.get(entry.id);
    // A Limited plugin has no skills or servers to run.
    if (!loaded?.valid || loaded.uiOnly || !entry.trustedDigest || this.trustStateOf(entry, loaded) !== 'trusted') return undefined;
    const run = this.load(this.snapshotDir(entry.trustedDigest), entry.id, entry.dir);
    if (!run.valid || run.digest !== entry.trustedDigest) {
      this.brokenSnapshots.add(entry.trustedDigest);
      this.deps.log.warn('agent-plugins: snapshot no longer matches what was trusted; its skills and MCP servers are off', { id: entry.id });
      return undefined;
    }
    return run;
  }

  /**
   * Synchronizes managed skill symlinks into Claude, Codex and OpenCode skill
   * folders: each enabled, trusted plugin's skills, linked to its verified
   * snapshot (never the plugin folder, which can change after trust). Only
   * symlinks recorded in agent-plugins-links.json are ever removed, and links
   * straight into an enabled plugin's folder (an older Threadbear's, below);
   * user-owned skills are never overwritten or deleted. `runs`: the snapshots
   * freshen just checked, so they aren't read twice. `gone`: a plugin that
   * was enabled and was just removed or turned off, whose old links are
   * swept this once too.
   */
  syncSkills(runs?: Map<string, LoadedPlugin>, gone: StoredPlugin[] = []): void {
    const prev = readJsonSync<ManagedLinksFile>(this.linksPath)?.links ?? [];
    const desired = new Map<string, string>(); // linkPath -> targetSkillDir

    const roots = this.deps.skillRoots
      ? this.deps.skillRoots()
      : defaultSkillRoots(this.deps.claudeMainDir, this.deps.codexMainDir, this.deps.homeDir);

    for (const entry of this.stored) {
      if (!entry.enabled) continue;
      // If anything trust binds changed since, keep the plugin halted until re-trusted.
      const run = runs ? runs.get(entry.id) : this.verifiedRun(entry);
      if (!run) continue;
      for (const skill of run.skills) {
        for (const root of roots) {
          const linkPath = path.join(root, skill.name);
          if (!desired.has(linkPath)) desired.set(linkPath, skill.dir);
        }
      }
    }

    // A link an older runner made straight into a plugin folder is
    // Threadbear's too, even if its ledger never got it (a crash between the
    // two): it's live to whatever the folder says next, so it goes (Codex's
    // review of Daybreak 249). Older runners linked only enabled plugins, so
    // a folder added just to look at it leaves the user's own links alone.
    const legacy: string[] = [];
    const swept = [...this.stored.filter((entry) => entry.enabled), ...gone];
    for (const root of swept.length > 0 ? roots : []) {
      let names: string[];
      try {
        names = fs.readdirSync(root);
      } catch {
        continue;
      }
      for (const name of names) {
        const link = path.join(root, name);
        // One in `desired` too: the loop below keeps it only if it's already the snapshot's.
        if (prev.includes(link) || !isSymlink(link)) continue;
        const into = swept.find((entry) => linksInto(link, entry.dir));
        if (!into) continue;
        this.deps.log.warn('agent-plugins: removing a skill link straight into a plugin folder (from an older Threadbear)', { link, id: into.id });
        legacy.push(link);
      }
    }

    const prevSet = new Set(prev);
    // Remove stale managed symlinks first. One that can't be removed stays
    // in the ledger, so the next sync tries again.
    const stuck: string[] = [];
    for (const oldLink of [...prev, ...legacy]) {
      const at = lookAt(oldLink);
      // Can't be looked at just now (a permission, a lock): kept, to try again.
      if (at === 'unknown') {
        stuck.push(oldLink);
        continue;
      }
      if (at !== 'link') continue;
      const wantTarget = desired.get(oldLink);
      if (wantTarget && pointsAt(oldLink, wantTarget)) continue;
      try {
        fs.unlinkSync(oldLink);
      } catch (e) {
        stuck.push(oldLink);
        this.deps.log.warn('agent-plugins: failed removing stale skill link', { link: oldLink, error: (e as Error).message });
      }
    }

    const activeLinks: string[] = [...stuck];
    const platform = this.deps.platform ?? process.platform;
    for (const [linkPath, targetDir] of desired.entries()) {
      if (isSymlink(linkPath)) {
        try {
          if (pointsAt(linkPath, targetDir)) {
            activeLinks.push(linkPath);
            continue;
          }
          if (!prevSet.has(linkPath)) {
            this.deps.log.warn('agent-plugins: skipped skill link because another symlink already exists', { linkPath });
            continue;
          }
          fs.unlinkSync(linkPath);
        } catch {
          continue;
        }
      } else if (fs.existsSync(linkPath)) {
        // Never overwrite a user's own skill directory or file.
        this.deps.log.warn('agent-plugins: skipped skill link because a user file or folder already exists', { linkPath });
        continue;
      }
      try {
        fs.mkdirSync(path.dirname(linkPath), { recursive: true });
        fs.symlinkSync(targetDir, linkPath, platform === 'win32' ? 'junction' : undefined);
        activeLinks.push(linkPath);
      } catch (e) {
        this.deps.log.warn('agent-plugins: failed linking skill', { linkPath, targetDir, error: (e as Error).message });
      }
    }

    const ledger = [...new Set(activeLinks)].sort();
    // Each session's start comes here: write only when the links changed.
    if (ledger.length === prev.length && ledger.every((l, i) => l === prev[i]) && fs.existsSync(this.linksPath)) return;
    fs.mkdirSync(this.deps.dataDir, { recursive: true });
    atomicWriteFileSync(this.linksPath, `${JSON.stringify({ links: ledger }, null, 2)}\n`);
  }

  /**
   * Each session's start, before its harness runs: re-reads every enabled
   * plugin's folder (and where PATH finds its programs) and its snapshot,
   * and relinks skills from that, so a plugin changed since it was trusted
   * has its skills unlinked (and its MCP servers held back by mcpServers)
   * until it's trusted again. Returns the verified snapshots by plugin id.
   */
  private freshen(): Map<string, LoadedPlugin> {
    const runs = new Map<string, LoadedPlugin>();
    let changed = false;
    for (const entry of this.stored) {
      if (!entry.enabled) continue;
      const before = this.cache.get(entry.id);
      const wasTrusted = before ? this.trustStateOf(entry, before) : undefined;
      this.cache.set(entry.id, this.load(entry.dir, entry.id));
      const run = this.verifiedRun(entry);
      if (run) runs.set(entry.id, run);
      if (this.trustStateOf(entry, this.cache.get(entry.id)!) !== wasTrusted || before?.digest !== this.cache.get(entry.id)?.digest) changed = true;
    }
    this.syncSkills(runs);
    // An open Settings > Plugins shows it changed at once, not on the next Reload.
    if (changed) this.deps.publish?.(this.list());
    return runs;
  }

  /**
   * Every added plugin's folder, as the disk has it: what an agent writes
   * there is what a later session's skills say and its MCP servers run once
   * the owner trusts it again, so outside Full access such a write always
   * asks (writeRunsAsCode, Daybreak 249).
   */
  sourceDirs(): string[] {
    return this.stored.map((p) => p.dir);
  }

  /**
   * Returns active, trusted MCP servers for new agent sessions, started from
   * each plugin's snapshot. Re-reads the plugin folder (and where PATH finds
   * its programs) first, so a change since it was trusted stops its servers
   * and unlinks its skills before any start (fail closed), and checks the
   * snapshot is still the trusted bytes.
   */
  mcpServers(): Record<string, RunnerMcpServer> {
    const out: Record<string, RunnerMcpServer> = {};
    const runs = this.freshen();
    for (const entry of this.stored) {
      const run = runs.get(entry.id);
      if (!run) continue;
      const dataDir = this.pluginDataDir(entry.id);
      for (const [rawName, server] of Object.entries(run.mcpServers)) {
        let key = rawName;
        if (RESERVED_SERVER_NAMES.has(key) || key in out) {
          key = `${entry.id}__${rawName}`;
          if (RESERVED_SERVER_NAMES.has(key) || key in out) continue;
        }
        if (server.kind === 'stdio') {
          try {
            fs.mkdirSync(dataDir, { recursive: true });
          } catch (e) {
            this.deps.log.warn('agent-plugins: could not create PLUGIN_DATA directory', { id: entry.id, error: (e as Error).message });
            continue;
          }
        }
        out[key] = server;
      }
    }
    return out;
  }
}

// How a contribution comes to do anything, beside its title. Commands and
// addresses are whole in the list of what it reaches.
function detailOf(c: PluginContribution): string {
  const patches = [...new Set((c.replaces ?? []).map((r) => r.slice(0, r.indexOf('.'))))];
  const does = whatItDoes(c);
  return does && patches.length ? `${does}, in place of the ${patches.join(' and ')} patch's` : does;
}

function whatItDoes(c: PluginContribution): string {
  if (c.kind === 'afterTurn') return c.run ? `runs ${afterWhat(c)}` : '';
  const often = c.read?.live ? `at most every ${every(Math.max(LIVE_MIN_MS, c.read.cacheMs))}` : undefined;
  let does = '';
  if (c.url !== undefined && portIsRead(c.url)) return `shows a page from this computer, and looks for it ${often ?? 'as it opens'}`;
  if (c.url !== undefined) does = `${c.kind === 'panel' ? 'shows' : 'opens'} ${new URL(c.url).host}`;
  else if (c.prompt !== undefined) does = 'sends a message';
  else if (c.run) does = 'runs a command';
  else if (c.read) return often ? `reads by itself, ${often}` : "reads while it's open";
  if (!often) return does;
  return c.kind === 'button' ? `${does}, and checks whether to show ${often}` : `${does}, and counts ${often}`;
}

function every(ms: number): string {
  const secs = Math.round(ms / 1000);
  if (secs < 60) return `${secs} seconds`;
  const mins = Math.round(secs / 60);
  return mins === 1 ? 'minute' : mins === 60 ? 'hour' : `${mins} minutes`;
}

function addsOf(ui: PluginUi): PluginAdds[] {
  return ui.contributions.map((c) => ({
    id: c.id,
    kind: c.kind,
    title: c.title,
    detail: detailOf(c),
    ...(c.off ? { off: c.off } : {}),
  }));
}

function fullWhy(loaded: LoadedPlugin): string[] {
  const why: string[] = [];
  if (loaded.mcpCommands.length) why.push('It runs a program of its own as you, for your agents to use.');
  if (loaded.skills.length) why.push("It gives your agents instructions, which they follow with your threads' access.");
  if (!why.length) why.push('It has skills or MCP servers in it, even if none can be used now.');
  return why;
}

// Projects as picked: one it has stays, even if its folder has gone.
function keptProjects(folders: string[], had: string[] = []): string[] {
  return folders.slice(0, 200).map((f) => (had.includes(f) ? f : existingProject(f)));
}

function existingProject(folder: string): string {
  const at = path.resolve(expandHome(folder.trim()));
  if (!path.isAbsolute(at) || !fs.existsSync(at) || !fs.statSync(at).isDirectory()) throw new RpcError(ErrorCode.badParams, 'Pick a folder that exists.');
  return mainProject(at);
}

// What's saved, read as it might have been left: anything odd allows nothing.
function readStoredUi(v: unknown): StoredUi {
  const strings = (x: unknown) => (Array.isArray(x) ? x.filter((s): s is string => typeof s === 'string') : []);
  if (!isPlainObject(v)) return { allowed: [], projects: [], versions: [] };
  const versions = Array.isArray(v.versions) ? v.versions.filter((x): x is StoredVersion => isPlainObject(x) && typeof x.digest === 'string' && /^[0-9a-f]{64}$/.test(x.digest) && typeof x.at === 'number') : [];
  const held = isPlainObject(v.held) && typeof v.held.digest === 'string' ? { held: { digest: v.held.digest, ...(typeof v.held.version === 'string' ? { version: v.held.version } : {}) } } : {};
  return { allowed: strings(v.allowed), projects: strings(v.projects), ...(v.everywhere === true ? { everywhere: true } : {}), versions, ...held, ...(v.full === true ? { full: true } : {}) };
}

export function agentPluginMethods(store: AgentPluginsStore): Record<string, (p: Record<string, unknown>) => unknown> {
  const needStr = (p: Record<string, unknown>, key: string): string => {
    const v = p[key];
    if (typeof v !== 'string' || !v.trim()) throw new RpcError(ErrorCode.badParams, `${key} is required`);
    return v;
  };
  const whereIn = (p: Record<string, unknown>): Pick<TrustWhere, 'projects' | 'everywhere'> => ({
    ...(Array.isArray(p.projects) && p.projects.every((x) => typeof x === 'string') ? { projects: p.projects as string[] } : {}),
    ...(typeof p.everywhere === 'boolean' ? { everywhere: p.everywhere } : {}),
  });
  const seenIn = (p: Record<string, unknown>) => (Array.isArray(p.reach) ? p.reach.filter((k): k is string => typeof k === 'string') : []);
  return {
    'plugins.list': () => store.list(),
    'plugins.add': (p) => store.add(needStr(p, 'dir')),
    'plugins.remove': (p) => store.remove(needStr(p, 'id')),
    'plugins.setEnabled': (p) => {
      const id = needStr(p, 'id');
      if (typeof p.enabled !== 'boolean') throw new RpcError(ErrorCode.badParams, 'enabled must be true or false');
      return store.setEnabled(id, p.enabled);
    },
    'plugins.trust': (p) => {
      const id = needStr(p, 'id');
      const enable = typeof p.enable === 'boolean' ? p.enable : true;
      return store.trust(id, enable, typeof p.digest === 'string' ? p.digest : undefined, {
        ...(typeof p.folder === 'string' && p.folder ? { folder: p.folder } : {}),
        ...whereIn(p),
        seen: seenIn(p),
      });
    },
    'plugins.addSuggested': (p) => store.addSuggested(needStr(p, 'dir'), needStr(p, 'digest'), needStr(p, 'repo'), seenIn(p), whereIn(p)),
    'plugins.setProjects': (p) => {
      if (!Array.isArray(p.projects) || !p.projects.every((x) => typeof x === 'string')) throw new RpcError(ErrorCode.badParams, 'projects must be a list of folders');
      return store.setProjects(needStr(p, 'id'), p.projects as string[], p.everywhere === true);
    },
    'plugins.goBack': (p) => store.goBack(needStr(p, 'id'), needStr(p, 'digest')),
    'plugins.later': (p) => store.later(needStr(p, 'id'), needStr(p, 'digest')),
    'plugins.reload': () => store.reload(),
  };
}
