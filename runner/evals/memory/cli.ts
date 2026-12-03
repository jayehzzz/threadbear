// Runs one agent turn on the official claude or codex CLI for the memory
// eval, and reads back what it said, which files it opened and what it cost.
//
// Neither run copies a login's tokens (AGENTS.md): Claude runs with the
// login's environment as the runner gives its CLI (cliEnv), Codex under
// codex-main's own CODEX_HOME.
// Claude gets `--setting-sources ""`, so no hooks, plugins or CLAUDE.md of
// Mike's load; the eval puts the rules it wants into the prompt. Codex
// loads its home's AGENTS.md, which is the live rules (vault-rules.ts), as
// a real Codex thread does, with Codex's own memories, apps, plugins and
// hooks off and nothing written to its sessions.
import { spawn } from 'node:child_process';

export type ToolCall = { tool: string; input: unknown };

export type RunResult = {
  provider: 'claude' | 'codex';
  model: string;
  // The model that answered, when the CLI says ("claude-opus-5-5").
  resolvedModel?: string;
  text: string;
  toolCalls: ToolCall[];
  // Paths a read/grep/glob named, and `bash:<command>` for shell commands
  // (Codex reads files through its shell).
  filesRead: string[];
  tokensIn: number;
  tokensOut: number;
  tokensCacheRead: number;
  // What the turn would have cost on the API (Claude says; Codex doesn't).
  costUsd: number;
  durationS: number;
  error?: string;
};

type Spawned = { stdout: string; stderr: string; code: number | null; timedOut: boolean; durationS: number };

function run(cmd: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number }): Promise<Spawned> {
  const t0 = performance.now();
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString('utf8')));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString('utf8')));
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 5_000).unref();
    }, opts.timeoutMs);
    const done = (code: number | null) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, code, timedOut, durationS: Math.round((performance.now() - t0) / 10) / 100 });
    };
    child.on('error', (e) => {
      stderr += String(e);
      done(null);
    });
    child.on('close', done);
  });
}

// `base` without the calling thread's Threadbear variables (its thread id
// and key), so the child is a plain CLI run, plus `extra`.
export function childEnv(base: NodeJS.ProcessEnv, extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    if (/^THREADBEAR_/.test(k)) continue;
    env[k] = v;
  }
  return { ...env, ...extra };
}

const lines = (s: string) => s.split('\n').filter((l) => l.startsWith('{'));
function json(line: string): Record<string, unknown> | undefined {
  try {
    const v: unknown = JSON.parse(line);
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}
const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

export function parseClaudeStream(stdout: string, model: string): Omit<RunResult, 'durationS'> {
  const toolCalls: ToolCall[] = [];
  const filesRead: string[] = [];
  let result: Record<string, unknown> | undefined;
  let resolvedModel: string | undefined;
  for (const line of lines(stdout)) {
    const ev = json(line);
    if (!ev) continue;
    if (ev.type === 'system' && ev.subtype === 'init' && typeof ev.model === 'string') resolvedModel = ev.model;
    if (ev.type === 'assistant') {
      const content = rec(ev.message).content;
      for (const c of Array.isArray(content) ? content : []) {
        const part = rec(c);
        if (part.type !== 'tool_use') continue;
        const name = String(part.name ?? '').toLowerCase();
        const input = rec(part.input);
        toolCalls.push({ tool: name, input });
        if (name === 'read' || name === 'grep' || name === 'glob') {
          const p = input.file_path ?? input.path ?? input.pattern;
          if (typeof p === 'string' && p) filesRead.push(p);
        } else if (name === 'bash') {
          filesRead.push(`bash:${String(input.command ?? '').slice(0, 600)}`);
        }
      }
    } else if (ev.type === 'result') {
      result = ev;
    }
  }
  const base = { provider: 'claude' as const, model, resolvedModel, toolCalls, filesRead };
  if (!result) return { ...base, text: '', tokensIn: 0, tokensOut: 0, tokensCacheRead: 0, costUsd: 0, error: 'no result event' };
  const usage = rec(result.usage);
  const modelUsage = Object.keys(rec(result.modelUsage));
  const err = result.is_error ? String(result.result ?? 'error').slice(0, 300) : undefined;
  return {
    ...base,
    resolvedModel: resolvedModel ?? modelUsage[0],
    text: err ? '' : String(result.result ?? ''),
    tokensIn: num(usage.input_tokens) + num(usage.cache_read_input_tokens) + num(usage.cache_creation_input_tokens),
    tokensOut: num(usage.output_tokens),
    tokensCacheRead: num(usage.cache_read_input_tokens),
    costUsd: num(result.total_cost_usd),
    ...(err ? { error: err } : {}),
  };
}

export function parseCodexStream(stdout: string, model: string): Omit<RunResult, 'durationS'> {
  const texts: string[] = [];
  const toolCalls: ToolCall[] = [];
  const filesRead: string[] = [];
  let tokensIn = 0;
  let tokensOut = 0;
  let tokensCacheRead = 0;
  let error: string | undefined;
  let turnCompleted = false;
  for (const line of lines(stdout)) {
    const ev = json(line);
    if (!ev) continue;
    const item = rec(ev.item);
    if (ev.type === 'item.completed') {
      if (item.type === 'agent_message') texts.push(String(item.text ?? ''));
      else if (item.type === 'command_execution') {
        const cmd = String(item.command ?? '');
        toolCalls.push({ tool: 'bash', input: { command: cmd } });
        filesRead.push(`bash:${cmd.slice(0, 600)}`);
      } else if (item.type === 'file_change') toolCalls.push({ tool: 'edit', input: item });
      else if (typeof item.type === 'string') toolCalls.push({ tool: item.type, input: {} });
    } else if (ev.type === 'turn.completed') {
      turnCompleted = true;
      const u = rec(ev.usage);
      tokensIn += num(u.input_tokens);
      tokensCacheRead += num(u.cached_input_tokens);
      tokensOut += num(u.output_tokens) + num(u.reasoning_output_tokens);
    } else if (ev.type === 'turn.failed' || ev.type === 'error') {
      error = JSON.stringify(ev).slice(0, 300);
    }
  }
  const text = texts.filter(Boolean).join('\n').trim();
  // An error Codex got past ("Reconnecting... 1/5") before finishing its turn
  // with an answer isn't a failed run (as codex-oneshot.ts reads it).
  if (turnCompleted && text) error = undefined;
  return { provider: 'codex', model, text, toolCalls, filesRead, tokensIn, tokensOut, tokensCacheRead, costUsd: 0, ...(error ? { error } : {}) };
}

export type ClaudeOpts = {
  cwd: string;
  model: string;
  prompt: string;
  claudePath: string;
  // The login's environment (cliEnv: its CLAUDE_CONFIG_DIR and token).
  env: NodeJS.ProcessEnv;
  // Comma-separated tool names; '' for none.
  tools?: string;
  effort?: string;
  system?: string;
  timeoutMs?: number;
};

export async function runClaude(o: ClaudeOpts): Promise<RunResult> {
  const args = ['-p', o.prompt, '--model', o.model, '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--setting-sources', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--disable-slash-commands', '--permission-mode', 'bypassPermissions'];
  if (o.tools !== undefined) args.push('--tools', o.tools);
  if (o.effort) args.push('--effort', o.effort);
  if (o.system !== undefined) args.push('--system-prompt', o.system);
  const env = childEnv(o.env, { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' });
  const r = await run(o.claudePath, args, { cwd: o.cwd, env, timeoutMs: o.timeoutMs ?? 240_000 });
  const parsed = parseClaudeStream(r.stdout, o.model);
  const error = r.timedOut ? `timeout after ${Math.round((o.timeoutMs ?? 240_000) / 1000)}s` : parsed.error ? `${parsed.error}${parsed.error === 'no result event' ? ` (exit ${r.code}): ${(r.stderr || r.stdout).slice(-200)}` : ''}` : undefined;
  return { ...parsed, durationS: r.durationS, ...(error ? { error } : {}) };
}

export type CodexOpts = {
  cwd: string;
  model: string;
  prompt: string;
  codexPath: string;
  codexHome: string;
  effort?: string;
  // PATH for the run: one without browserbear, slack-read and the like, so
  // a read-only Codex can't reach them through its shell.
  pathEnv?: string;
  timeoutMs?: number;
};

export const CODEX_OFF = ['memories', 'apps', 'plugins', 'hooks', 'multi_agent'];

export async function runCodex(o: CodexOpts): Promise<RunResult> {
  const args = ['exec', '--json', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check', '--sandbox', 'read-only', '--model', o.model];
  for (const f of CODEX_OFF) args.push('--disable', f);
  if (o.effort) args.push('-c', `model_reasoning_effort="${o.effort}"`);
  args.push(o.prompt);
  const env = childEnv(process.env, { CODEX_HOME: o.codexHome, ...(o.pathEnv ? { PATH: o.pathEnv } : {}) });
  const r = await run(o.codexPath, args, { cwd: o.cwd, env, timeoutMs: o.timeoutMs ?? 300_000 });
  const parsed = parseCodexStream(r.stdout, o.model);
  let error = parsed.error;
  if (r.timedOut) error = `timeout after ${Math.round((o.timeoutMs ?? 300_000) / 1000)}s`;
  else if (!error && r.code !== 0 && !parsed.text) error = (r.stderr || r.stdout).trim().slice(-300) || `exit ${r.code}`;
  return { ...parsed, durationS: r.durationS, ...(error ? { error } : {}) };
}
