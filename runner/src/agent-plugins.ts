// Agent Plugins v1.0.0 support (https://agent-plugins.org/specification), behind
// the `agentPlugins` experiment. Loads portable plugin directories (`plugin.json`,
// `skills/<name>/SKILL.md`, `mcp.json`), validates them strictly per spec, gates
// MCP servers on explicit user trust (re-asking whenever mcp.json or referenced
// plugin files change), and bridges skills + MCP servers into Claude Code, Codex
// and ACP harnesses.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expandHome } from './config.ts';
import { experimentOn } from './experiments.ts';
import { atomicWriteFileSync, readJsonSync } from './fsutil.ts';
import type { Logger } from './log.ts';
import { ErrorCode, RpcError } from './protocol.ts';

export const AGENT_PLUGINS_EXPERIMENT = 'agentPlugins';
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
  mcpDigest?: string;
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
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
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

function computeMcpDigest(rootReal: string, mcpRaw: Buffer, servers: Record<string, RunnerMcpServer>): string {
  const hash = crypto.createHash('sha256');
  hash.update('mcp.json\0');
  hash.update(mcpRaw);
  // Also hash any local files inside rootReal referenced by stdio command or args
  // so editing a bundled script invalidates prior trust.
  const localFiles = new Set<string>();
  for (const srv of Object.values(servers)) {
    if (srv.kind !== 'stdio') continue;
    const candidates = [srv.command, ...srv.args];
    for (const token of candidates) {
      const resolved = resolveContained(rootReal, token, true);
      if (resolved) {
        try {
          if (fs.statSync(resolved).isFile()) localFiles.add(resolved);
        } catch {
          // ignore
        }
      }
    }
  }
  for (const file of [...localFiles].sort()) {
    hash.update('\0file:');
    hash.update(path.relative(rootReal, file));
    hash.update('\0');
    try {
      hash.update(fs.readFileSync(file));
    } catch {
      hash.update('<unreadable>');
    }
  }
  return hash.digest('hex');
}

/**
 * Loads and validates an Agent Plugins v1.0.0 directory without starting any subprocess.
 */
export function loadAgentPlugin(dir: string, pluginDataDir: string): LoadedPlugin {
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
  let mcpDigest: string | undefined;
  const mcpEntry = path.join(rootReal, 'mcp.json');
  if (fs.existsSync(mcpEntry)) {
    const mcpReal = resolveContained(rootReal, 'mcp.json', true);
    if (!mcpReal || !fs.statSync(mcpReal).isFile()) {
      warnings.push('mcp.json is invalid or resolves outside the plugin folder; MCP servers were skipped.');
    } else {
      let mcpRaw: Buffer;
      let mcpDoc: unknown;
      try {
        mcpRaw = fs.readFileSync(mcpReal);
        mcpDoc = JSON.parse(mcpRaw.toString('utf8'));
      } catch (e) {
        warnings.push(`mcp.json is not valid JSON (${(e as Error).message}); MCP servers were skipped.`);
        mcpRaw = Buffer.alloc(0);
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
              let resolvedCmd: string;
              if (cmd.startsWith('./')) {
                const inside = resolveContained(rootReal, cmd, true);
                if (!inside) {
                  warnings.push(`mcp.json: stdio server "${serverName}" command "${cmd}" escapes or is missing inside plugin root; skipped.`);
                  continue;
                }
                resolvedCmd = inside;
              } else if (cmd.includes('/') || cmd.includes('\\')) {
                warnings.push(`mcp.json: stdio server "${serverName}" command "${cmd}" must be a bare name or start with "./"; skipped.`);
                continue;
              } else {
                resolvedCmd = cmd;
              }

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

              mcpServers[serverName] = { kind: 'stdio', command: resolvedCmd, args, cwd, env };
              const displayCmd = [cmd, ...(Array.isArray(rawServer.args) ? rawServer.args : [])].join(' ');
              mcpSummaries.push({ name: serverName, type: 'stdio', detail: displayCmd });
              mcpCommands.push(`${serverName}: ${displayCmd}`);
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
            mcpDigest = computeMcpDigest(rootReal, mcpRaw, mcpServers);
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
  isEnabled?: () => boolean;
  publish?: (payload: PluginsListResponse) => void;
  /** Skill root directories to link managed plugin skills into (defaults to Claude, Codex, OpenCode if present). */
  skillRoots?: () => string[];
  claudeMainDir?: string;
  codexMainDir?: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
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
  private readonly deps: AgentPluginsDeps;
  private stored: StoredPlugin[];
  private cache = new Map<string, LoadedPlugin>();

  constructor(deps: AgentPluginsDeps) {
    this.deps = deps;
    this.storePath = path.join(deps.dataDir, 'agent-plugins.json');
    this.linksPath = path.join(deps.dataDir, 'agent-plugins-links.json');
    this.dataRoot = path.join(deps.dataDir, 'agent-plugins-data');
    this.stored = this.readStore();
    this.refreshCache();
  }

  private experimentEnabled(): boolean {
    return this.deps.isEnabled ? this.deps.isEnabled() : experimentOn(this.deps.dataDir, AGENT_PLUGINS_EXPERIMENT);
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
      this.cache.set(entry.id, loadAgentPlugin(entry.dir, this.pluginDataDir(entry.id)));
    }
  }

  private trustStateOf(entry: StoredPlugin, loaded: LoadedPlugin): PluginTrustState {
    if (!loaded.valid || !loaded.mcpDigest) return 'not-needed';
    if (!entry.trustedDigest) return 'untrusted';
    return entry.trustedDigest === loaded.mcpDigest ? 'trusted' : 'changed';
  }

  private viewOf(entry: StoredPlugin): PluginView {
    const loaded = this.cache.get(entry.id) ?? loadAgentPlugin(entry.dir, this.pluginDataDir(entry.id));
    return {
      id: entry.id,
      dir: entry.dir,
      name: loaded.name ?? path.basename(entry.dir),
      ...(loaded.version ? { version: loaded.version } : {}),
      ...(loaded.description ? { description: loaded.description } : {}),
      enabled: entry.enabled,
      valid: loaded.valid,
      trustState: this.trustStateOf(entry, loaded),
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
      enabled: this.experimentEnabled(),
      plugins: this.stored.map((e) => this.viewOf(e)),
    };
  }

  add(rawDir: string): { plugin: PluginView; list: PluginsListResponse } {
    if (!this.experimentEnabled()) {
      throw new RpcError(ErrorCode.badParams, 'Turn on the Agent plugins experiment in Settings > General first.');
    }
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
    const probe = loadAgentPlugin(realDir, path.join(this.dataRoot, '_probe'));
    if (!probe.valid || !probe.name) {
      throw new RpcError(ErrorCode.badParams, probe.errors[0] ?? 'That folder is not a valid Agent Plugins v1.0.0 package.');
    }

    let id = probe.name;
    let n = 2;
    while (this.stored.some((p) => p.id === id)) {
      id = `${probe.name}-${n++}`;
    }

    const loaded = loadAgentPlugin(realDir, this.pluginDataDir(id));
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
    this.syncSkills();
    const list = this.list();
    this.deps.publish?.(list);
    return list;
  }

  setEnabled(id: string, enabled: boolean): PluginsListResponse {
    const entry = this.stored.find((p) => p.id === id);
    if (!entry) throw new RpcError(ErrorCode.badParams, `Unknown plugin "${id}".`);
    if (enabled) {
      const loaded = loadAgentPlugin(entry.dir, this.pluginDataDir(entry.id));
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

  trust(id: string, enable = true): PluginsListResponse {
    const entry = this.stored.find((p) => p.id === id);
    if (!entry) throw new RpcError(ErrorCode.badParams, `Unknown plugin "${id}".`);
    const loaded = loadAgentPlugin(entry.dir, this.pluginDataDir(entry.id));
    this.cache.set(entry.id, loaded);
    if (!loaded.valid) {
      throw new RpcError(ErrorCode.badParams, loaded.errors[0] ?? 'This plugin is not valid and cannot be trusted.');
    }
    if (loaded.mcpDigest) entry.trustedDigest = loaded.mcpDigest;
    if (enable) entry.enabled = true;
    this.writeStore();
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

    if (this.experimentEnabled()) {
      const roots = this.deps.skillRoots
        ? this.deps.skillRoots()
        : defaultSkillRoots(this.deps.claudeMainDir, this.deps.codexMainDir, this.deps.homeDir);

      for (const entry of this.stored) {
        if (!entry.enabled) continue;
        const loaded = this.cache.get(entry.id);
        if (!loaded || !loaded.valid) continue;
        // If MCP changed on disk after trust, keep the plugin halted until re-trusted.
        const trust = this.trustStateOf(entry, loaded);
        if (trust === 'untrusted' || trust === 'changed') continue;

        for (const skill of loaded.skills) {
          for (const root of roots) {
            const linkPath = path.join(root, skill.name);
            if (!desired.has(linkPath)) desired.set(linkPath, skill.dir);
          }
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
   * Returns active, trusted MCP servers for new agent sessions.
   * Re-reads mcp.json / plugin files on disk so a post-trust edit is caught immediately
   * before any subprocess starts (fail closed).
   */
  mcpServers(): Record<string, RunnerMcpServer> {
    if (!this.experimentEnabled()) return {};
    const out: Record<string, RunnerMcpServer> = {};
    for (const entry of this.stored) {
      if (!entry.enabled) continue;
      const dataDir = this.pluginDataDir(entry.id);
      const loaded = loadAgentPlugin(entry.dir, dataDir);
      this.cache.set(entry.id, loaded);
      if (!loaded.valid) continue;
      const trust = this.trustStateOf(entry, loaded);
      if (trust !== 'trusted') continue;

      for (const [rawName, server] of Object.entries(loaded.mcpServers)) {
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
      return store.trust(id, enable);
    },
    'plugins.reload': () => store.reload(),
  };
}
