// Agent Plugins v1.0.0 support (https://agent-plugins.org/specification). Loads portable plugin directories (`plugin.json`,
// `skills/<name>/SKILL.md`, `mcp.json`), validates them strictly per spec, gates
// MCP servers on explicit user trust of the whole folder (re-asking whenever any
// file in it changes, or the program a bare command finds on PATH), starts them
// from a read-only snapshot of what was trusted, and bridges skills + MCP
// servers into Claude Code, Codex and ACP harnesses.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expandHome } from './config.ts';
import { atomicWriteFileSync, readJsonSync } from './fsutil.ts';
import { startupEnv } from './startup-env.ts';
import type { Logger } from './log.ts';
import { ErrorCode, RpcError } from './protocol.ts';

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
const RESERVED_SERVER_NAMES = new Set(['threadbear', 'agent-archive']);

const STDIO_LAUNCHER = path.join(import.meta.dirname, 'agent-plugin-stdio.mjs');

export type RunnerMcpServer =
  | { kind: 'stdio'; command: string; args: string[]; cwd?: string; env?: Record<string, string> }
  | { kind: 'http'; url: string; headers?: Record<string, string> }
  | { kind: 'sse'; url: string; headers?: Record<string, string> };

export type PluginSkillSummary = {
  name: string;
  description: string;
  dir: string;
};

export type PluginMcpSummary = {
  name: string;
  type: 'stdio' | 'streamable-http' | 'sse';
  detail: string;
};

export type PluginTrustState = 'not-needed' | 'untrusted' | 'changed' | 'trusted';

export type LoadedPlugin = {
  valid: boolean;
  rootReal?: string;
  name?: string;
  version?: string;
  description?: string;
  skills: PluginSkillSummary[];
  mcpServers: Record<string, RunnerMcpServer>;
  mcpSummaries: PluginMcpSummary[];
  /** Digest of the whole folder and the programs its servers find on PATH (see pluginTreeDigest). */
  mcpDigest?: string;
  /** Why its MCP servers can't be trusted (and so were dropped), if so. */
  trustError?: string;
  mcpCommands: string[];
  ignoredExtensions: string[];
  warnings: string[];
  errors: string[];
};

export type StoredPlugin = {
  id: string;
  dir: string;
  enabled: boolean;
  trustedDigest?: string;
  addedAt: number;
};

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
};

export type PluginsListResponse = {
  enabled: boolean;
  plugins: PluginView[];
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
// check never runs. The folder and the snapshot are both checked again at each
// session's start: any change stops the plugin's MCP servers until it's
// trusted again. Too big a folder, a link out of it or a special file can't be
// bound, so it can't be trusted either. `.git` and `.DS_Store` aren't copied
// (nothing can run from what isn't in the snapshot).
const TREE_MAX_ENTRIES = 10_000;
const TREE_MAX_BYTES = 100 * 1024 * 1024;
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
function pluginTreeDigest(rootReal: string, sink?: TreeSink): { digest: string } | { error: string } {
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
      if (++entries > TREE_MAX_ENTRIES) return `it has more than ${TREE_MAX_ENTRIES} files`;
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
        const read = readTreeFile(abs, st, TREE_MAX_BYTES - bytes, Boolean(sink));
        if ('error' in read) return read.error === TOO_BIG ? `it holds more than ${Math.round(TREE_MAX_BYTES / 1024 / 1024)} MB` : `${rel} could not be read (${read.error})`;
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

/** The trust digest: the whole folder, plus the program each server finds on PATH. */
function computeMcpDigest(treeDigest: string, programs: string[]): string {
  const hash = crypto.createHash('sha256');
  hash.update('agent-plugin-trust/2\0');
  hash.update(treeDigest);
  for (const p of programs) hash.update(`\0program:${p}`);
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
    manifest = JSON.parse(fs.readFileSync(manifestReal, 'utf8'));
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
        ignoredExtensions.push(ns);
      }
    }
  }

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
          fm = parseSkillFrontmatter(fs.readFileSync(skillMdReal, 'utf8'));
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
  let mcpDigest: string | undefined;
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
        mcpDoc = JSON.parse(fs.readFileSync(mcpReal, 'utf8'));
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
              const program = launch.programs.length > 0 ? [resolvedCmd, ...leadArgs.map((a) => (staysWithin(rootReal, a) ? path.relative(rootReal, a) : a))].join(' ') : undefined;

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
          if (Object.keys(mcpServers).length > 0) {
            const tree = pluginTreeDigest(rootReal);
            if ('error' in tree) {
              // Nothing it can't bind runs: no servers, and nothing to trust.
              trustError = `This plugin can't be trusted to run MCP servers: ${tree.error}.`;
              warnings.push(trustError);
              for (const key of Object.keys(mcpServers)) delete mcpServers[key];
              mcpSummaries.length = 0;
              mcpCommands.length = 0;
            } else {
              mcpDigest = computeMcpDigest(tree.digest, programs.sort());
            }
          }
        }
      }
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
    mcpDigest,
    ...(trustError ? { trustError } : {}),
    mcpCommands,
    ignoredExtensions,
    warnings,
    errors,
  };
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
};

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
function lockTree(dir: string): void {
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    const st = fs.lstatSync(p);
    if (st.isDirectory()) lockTree(p);
    else if (st.isFile()) fs.chmodSync(p, st.mode & 0o111 ? 0o500 : 0o400);
  }
  fs.chmodSync(dir, 0o500);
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
  private cache = new Map<string, LoadedPlugin>();

  constructor(deps: AgentPluginsDeps) {
    this.deps = deps;
    this.storePath = path.join(deps.dataDir, 'agent-plugins.json');
    this.linksPath = path.join(deps.dataDir, 'agent-plugins-links.json');
    this.dataRoot = path.join(deps.dataDir, 'agent-plugins-data');
    this.snapshotRoot = path.join(deps.dataDir, 'agent-plugins-snapshots');
    this.stored = this.readStore();
    this.refreshCache();
    this.pruneSnapshots();
  }

  private loadOpts(): PluginLoadOptions {
    return { pathEnv: this.deps.pathEnv ? this.deps.pathEnv() : pathOf(startupEnv(), this.deps.platform), ...(this.deps.platform ? { platform: this.deps.platform } : {}) };
  }

  private load(dir: string, id: string, sourceRoot?: string): LoadedPlugin {
    return loadAgentPlugin(dir, this.pluginDataDir(id), { ...this.loadOpts(), ...(sourceRoot ? { sourceRoot } : {}) });
  }

  /** The read-only copy a trusted plugin's MCP servers start from. */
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
      if ('error' in tree) throw new RpcError(ErrorCode.badParams, `This plugin can't be trusted to run MCP servers: ${tree.error}.`);
      const copy = this.load(tmp, id, rootReal);
      if (!copy.valid || copy.mcpDigest !== expected) {
        throw new RpcError(ErrorCode.badParams, 'The plugin folder changed while it was being trusted. Reload and look again.');
      }
      const dest = this.snapshotDir(expected);
      this.brokenSnapshots.delete(expected);
      if (fs.existsSync(dest)) {
        const existing = this.load(dest, id, rootReal);
        if (existing.valid && existing.mcpDigest === expected) {
          lockTree(dest);
          removeTree(tmp);
          return expected;
        }
        removeTree(dest);
      }
      // Read-only before it's in place, so it's never there writable.
      lockTree(tmp);
      fs.renameSync(tmp, dest);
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
    const keep = new Set(this.stored.map((p) => p.trustedDigest).filter((d): d is string => Boolean(d)));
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
    );
  }

  private writeStore(): void {
    fs.mkdirSync(this.deps.dataDir, { recursive: true });
    atomicWriteFileSync(this.storePath, `${JSON.stringify({ plugins: this.stored }, null, 2)}\n`);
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
      if (digest && fs.existsSync(this.snapshotDir(digest)) && this.load(this.snapshotDir(digest), entry.id, entry.dir).mcpDigest !== digest) this.brokenSnapshots.add(digest);
    }
  }

  private trustStateOf(entry: StoredPlugin, loaded: LoadedPlugin): PluginTrustState {
    if (!loaded.valid || !loaded.mcpDigest) return 'not-needed';
    if (!entry.trustedDigest) return 'untrusted';
    // Trusted before snapshots (or its snapshot gone): trust it again to make one.
    return entry.trustedDigest === loaded.mcpDigest && !this.brokenSnapshots.has(entry.trustedDigest) && fs.existsSync(this.snapshotDir(entry.trustedDigest)) ? 'trusted' : 'changed';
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
      ...(loaded.mcpDigest ? { digest: loaded.mcpDigest } : {}),
      mcpCommands: loaded.mcpCommands,
      skills: loaded.skills.map((s) => ({ name: s.name, description: s.description })),
      mcpServers: loaded.mcpSummaries,
      ignoredExtensions: loaded.ignoredExtensions,
      warnings: loaded.warnings,
      errors: loaded.errors,
    };
  }

  list(): PluginsListResponse {
    return {
      // Always true since the experiment became standard (5 Dec 2026); kept for tolerance.
      enabled: true,
      plugins: this.stored.map((e) => this.viewOf(e)),
    };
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
    const needsTrust = Boolean(loaded.mcpDigest);
    const entry: StoredPlugin = {
      id,
      dir: realDir,
      // Skills-only plugins can turn on right away; MCP plugins wait for explicit user trust.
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
    this.stored.splice(idx, 1);
    this.cache.delete(id);
    this.writeStore();
    this.pruneSnapshots();
    this.syncSkills();
    const list = this.list();
    this.deps.publish?.(list);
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
      if (trust === 'untrusted' || trust === 'changed') {
        throw new RpcError(ErrorCode.badParams, 'Trust this plugin before turning it on because it runs MCP servers.');
      }
    }
    entry.enabled = enabled;
    this.writeStore();
    this.syncSkills();
    const list = this.list();
    this.deps.publish?.(list);
    return list;
  }

  /**
   * `shown`: the digest of the plugin as the user saw it (PluginView.digest);
   * if the folder has changed since, nothing is trusted.
   */
  trust(id: string, enable = true, shown?: string): PluginsListResponse {
    const entry = this.stored.find((p) => p.id === id);
    if (!entry) throw new RpcError(ErrorCode.badParams, `Unknown plugin "${id}".`);
    const loaded = this.load(entry.dir, entry.id);
    this.cache.set(entry.id, loaded);
    if (!loaded.valid) {
      throw new RpcError(ErrorCode.badParams, loaded.errors[0] ?? 'This plugin is not valid and cannot be trusted.');
    }
    if (loaded.trustError) throw new RpcError(ErrorCode.badParams, loaded.trustError);
    if (shown !== undefined && shown !== loaded.mcpDigest) {
      const list = this.list();
      this.deps.publish?.(list);
      throw new RpcError(ErrorCode.badParams, 'The plugin changed since it was shown. Look at it again, then trust it.');
    }
    if (loaded.mcpDigest && loaded.rootReal) entry.trustedDigest = this.snapshot(loaded.rootReal, entry.id, loaded.mcpDigest);
    if (enable) entry.enabled = true;
    this.writeStore();
    this.pruneSnapshots();
    this.syncSkills();
    const list = this.list();
    this.deps.publish?.(list);
    return list;
  }

  reload(): PluginsListResponse {
    this.refreshCache();
    this.syncSkills();
    const list = this.list();
    this.deps.publish?.(list);
    return list;
  }

  /**
   * Synchronizes managed skill symlinks into Claude, Codex and OpenCode skill folders.
   * Only symlinks recorded in agent-plugins-links.json are ever removed; user-owned
   * skills are never overwritten or deleted.
   */
  syncSkills(): void {
    const prev = readJsonSync<ManagedLinksFile>(this.linksPath)?.links ?? [];
    const desired = new Map<string, string>(); // linkPath -> targetSkillDir

    const roots = this.deps.skillRoots
      ? this.deps.skillRoots()
      : defaultSkillRoots(this.deps.claudeMainDir, this.deps.codexMainDir, this.deps.homeDir);

    for (const entry of this.stored) {
      if (!entry.enabled) continue;
      const loaded = this.cache.get(entry.id);
      if (!loaded || !loaded.valid) continue;
      // If anything trust binds changed since, keep the plugin halted until re-trusted.
      const trust = this.trustStateOf(entry, loaded);
      if (trust === 'untrusted' || trust === 'changed') continue;

      for (const skill of loaded.skills) {
        for (const root of roots) {
          const linkPath = path.join(root, skill.name);
          if (!desired.has(linkPath)) desired.set(linkPath, skill.dir);
        }
      }
    }

    const prevSet = new Set(prev);
    // Remove stale managed symlinks first
    for (const oldLink of prev) {
      const wantTarget = desired.get(oldLink);
      if (wantTarget) {
        try {
          if (isSymlink(oldLink) && fs.readlinkSync(oldLink) === wantTarget) continue;
        } catch {
          // recreate below
        }
      }
      if (isSymlink(oldLink)) {
        try {
          fs.unlinkSync(oldLink);
        } catch (e) {
          this.deps.log.warn('agent-plugins: failed removing stale skill link', { link: oldLink, error: (e as Error).message });
        }
      }
    }

    const activeLinks: string[] = [];
    const platform = this.deps.platform ?? process.platform;
    for (const [linkPath, targetDir] of desired.entries()) {
      if (isSymlink(linkPath)) {
        try {
          if (fs.readlinkSync(linkPath) === targetDir) {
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

    fs.mkdirSync(this.deps.dataDir, { recursive: true });
    atomicWriteFileSync(this.linksPath, `${JSON.stringify({ links: activeLinks.sort() }, null, 2)}\n`);
  }

  /**
   * Returns active, trusted MCP servers for new agent sessions, started from
   * each plugin's snapshot. Re-reads the plugin folder (and where PATH finds
   * its programs) first, so a change since it was trusted stops its servers
   * before any start (fail closed), and checks the snapshot is still the
   * trusted bytes.
   */
  mcpServers(): Record<string, RunnerMcpServer> {
    const out: Record<string, RunnerMcpServer> = {};
    for (const entry of this.stored) {
      if (!entry.enabled) continue;
      const dataDir = this.pluginDataDir(entry.id);
      const loaded = this.load(entry.dir, entry.id);
      this.cache.set(entry.id, loaded);
      if (!loaded.valid) continue;
      const trust = this.trustStateOf(entry, loaded);
      if (trust !== 'trusted' || !entry.trustedDigest) continue;
      const run = this.load(this.snapshotDir(entry.trustedDigest), entry.id, entry.dir);
      if (!run.valid || run.mcpDigest !== entry.trustedDigest) {
        this.brokenSnapshots.add(entry.trustedDigest);
        this.deps.log.warn('agent-plugins: snapshot no longer matches what was trusted; MCP servers not started', { id: entry.id });
        continue;
      }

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

export function agentPluginMethods(store: AgentPluginsStore): Record<string, (p: Record<string, unknown>) => unknown> {
  const needStr = (p: Record<string, unknown>, key: string): string => {
    const v = p[key];
    if (typeof v !== 'string' || !v.trim()) throw new RpcError(ErrorCode.badParams, `${key} is required`);
    return v;
  };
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
      return store.trust(id, enable, typeof p.digest === 'string' ? p.digest : undefined);
    },
    'plugins.reload': () => store.reload(),
  };
}
