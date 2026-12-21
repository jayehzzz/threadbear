// One small-model call on a Claude login (docs/protocol/settings.md, "Settings and
// models"): the official CLI in print mode, stripped down to the model
// alone. Nothing of Mike's setup loads (no tools, MCP servers, settings,
// hooks, CLAUDE.md or skills), so a title costs a few hundred tokens of
// context rather than tens of thousands, and nothing is saved as a session,
// so the Agent Archive never sees these calls as threads. Never throws; the
// caller (models/index.ts) decides whether to try another login or move on.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { Account } from '../protocol.ts';
import { cliEnv } from '../adapters/claude/adapter.ts';
import { AUTH_TEXT, USAGE_LIMIT_TEXT } from '../adapters/claude/normalize.ts';
import { followUpKillDue, hasExited, killGroup } from '../proc.ts';

export type CliRequest = {
  claudePath: string;
  account: Account;
  model: string;
  system?: string;
  user: string;
  // Structured output through --json-schema (classify and extract).
  jsonSchema?: Record<string, unknown>;
  // An empty folder for the CLI to run in.
  cwd: string;
  timeoutMs: number;
  // The runner's process registry, so a CLI never outlives the runner.
  registry?: { add(pid: number, command: string): void; remove(pid: number): void };
};

export type CliResponse =
  | { ok: true; text: string; model?: string; inputTokens?: number; outputTokens?: number; notionalUsd?: number }
  // limit: the login said it's out of room, so another one may answer.
  // auth: the login was refused as signed out/expired, so mark it signed out and try another.
  | { ok: false; timedOut: boolean; limit: boolean; auth?: boolean; message: string };

export type AskCli = (req: CliRequest) => Promise<CliResponse>;

// Without a system prompt of its own the CLI would use Claude Code's, which
// is long and all about being a coding agent.
const DEFAULT_SYSTEM = 'Answer the message. Plain text, no preamble.';

// What every pool call starts claude with, whatever shape its answer comes in.
function lockedArgs(req: Pick<CliRequest, 'model' | 'system'>, format: string[]): string[] {
  return [
    '-p',
    '--model',
    req.model,
    // Each of these keeps something of Mike's setup out. --bare would do it
    // in one, but it also skips the keychain, and the login lives there.
    '--no-session-persistence',
    '--strict-mcp-config',
    '--mcp-config',
    '{"mcpServers":{}}',
    '--tools',
    '',
    '--setting-sources',
    '',
    '--disable-slash-commands',
    // Haiku thinks less at low effort: a title is 15 output tokens, not 135.
    '--effort',
    'low',
    ...format,
    '--system-prompt',
    req.system?.trim() || DEFAULT_SYSTEM,
  ];
}

export function cliArgs(req: Pick<CliRequest, 'model' | 'system' | 'jsonSchema'>): string[] {
  const args = lockedArgs(req, ['--output-format', 'json']);
  if (req.jsonSchema) args.push('--json-schema', JSON.stringify(req.jsonSchema));
  return args;
}

// A CLI started ahead of its question (warmCli): the same lock-down, with
// the question arriving later as a line on stdin and the answer as lines.
// The system prompt is fixed here, so whatever varies goes in the question.
export function warmCliArgs(req: Pick<CliRequest, 'model' | 'system'>): string[] {
  return lockedArgs(req, ['--output-format', 'stream-json', '--input-format', 'stream-json', '--verbose']);
}

export const askCli: AskCli = (req) =>
  new Promise((resolve) => {
    try {
      fs.mkdirSync(req.cwd, { recursive: true });
    } catch {
      // spawn says so below
    }
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(req.claudePath, cliArgs(req), {
        cwd: req.cwd,
        env: cliEnv(req.account) as NodeJS.ProcessEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
        // Its own process group, like a thread's CLI, so a timeout stops
        // anything it started too.
        detached: true,
      });
    } catch (e) {
      resolve({ ok: false, timedOut: false, limit: false, message: `Couldn't start claude: ${(e as Error).message}` });
      return;
    }
    const pid = child.pid;
    if (pid) req.registry?.add(pid, req.claudePath);
    let out = '';
    let err = '';
    let timedOut = false;
    let done = false;
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (d: string) => (out += d));
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (d: string) => (err = (err + d).slice(-2000)));
    const timer = setTimeout(() => {
      timedOut = true;
      if (!pid) return;
      killGroup(pid, 'SIGTERM');
      setTimeout(() => {
        if (followUpKillDue(pid, hasExited(child))) killGroup(pid, 'SIGKILL');
      }, 3000).unref();
    }, req.timeoutMs);
    timer.unref?.();
    const finish = (r: CliResponse) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (pid) req.registry?.remove(pid);
      resolve(r);
    };
    child.on('error', (e) => finish({ ok: false, timedOut: false, limit: false, message: `Couldn't start claude: ${e.message}` }));
    child.on('close', (code) => {
      if (timedOut) return finish({ ok: false, timedOut: true, limit: false, message: `Timed out after ${Math.round(req.timeoutMs / 1000)} s` });
      finish(readReply(out, err, code));
    });
    // The prompt goes in on stdin rather than as an argument: thread text
    // can be long, and it keeps it out of `ps`.
    child.stdin?.on('error', () => {});
    child.stdin?.end(req.user);
  });

// The CLI's --output-format json answer: one JSON object, the last line of
// stdout.
export function readReply(stdout: string, stderr: string, code: number | null): CliResponse {
  const line = stdout.trim().split('\n').reverse().find((l) => l.trim().startsWith('{'));
  let json: CliJson | undefined;
  try {
    json = line ? (JSON.parse(line) as CliJson) : undefined;
  } catch {
    // said below
  }
  if (!json) {
    const why = (stderr.trim() || stdout.trim()).split('\n').pop()?.slice(0, 200);
    const limit = USAGE_LIMIT_TEXT.test(stderr);
    const auth = !limit && AUTH_TEXT.test(stderr);
    return { ok: false, timedOut: false, limit, ...(auth ? { auth: true } : {}), message: `claude exited ${code ?? 'on a signal'} with no answer${why ? `: ${why}` : ''}` };
  }
  const result = typeof json.result === 'string' ? json.result : '';
  if (json.is_error || json.subtype !== 'success') {
    const limit = json.api_error_status === 429 || USAGE_LIMIT_TEXT.test(result);
    const auth = !limit && (json.api_error_status === 401 || AUTH_TEXT.test(result));
    return { ok: false, timedOut: false, limit, ...(auth ? { auth: true } : {}), message: `claude: ${result.slice(0, 200) || json.subtype || 'error'}` };
  }
  const text = json.structured_output !== undefined ? JSON.stringify(json.structured_output) : result;
  const u = json.usage;
  const input = u ? (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) : undefined;
  return {
    ok: true,
    text,
    ...(input !== undefined ? { inputTokens: input } : {}),
    ...(u?.output_tokens !== undefined ? { outputTokens: u.output_tokens } : {}),
    ...(typeof json.total_cost_usd === 'number' ? { notionalUsd: json.total_cost_usd } : {}),
  };
}

// The empty folder pool calls run in.
export function cliDir(home: string): string {
  return path.join(home, 'models', 'cli');
}

type CliJson = {
  subtype?: string;
  is_error?: boolean;
  result?: unknown;
  structured_output?: unknown;
  api_error_status?: number;
  total_cost_usd?: number;
  usage?: { input_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number; output_tokens?: number };
};

// ---- A CLI started ahead of its question ----
//
// For a call someone is waiting on (the Open Anything box's ask.threads,
// docs/protocol/threads.md, "Asking for a thread"). A print-mode call spends
// about half a second starting the CLI before its request goes out (10 Dec
// 2026 on CLI 2.1.345 with Haiku: 2.9 to 4.0 s cold, 1.5 to 2.2 s to one
// already started). Started with stdin left open, the CLI waits; the
// question goes in as one stream-json line and the answer is the line with
// `"type":"result"`, which has the fields print mode's one object has. The
// thinking that makes up half of what's left has no switch on Haiku
// (MAX_THINKING_TOKENS=0, alwaysThinkingEnabled and
// CLAUDE_CODE_DISABLE_THINKING=1 made no difference), so only --effort low.

type WarmCliRequest = Pick<CliRequest, 'claudePath' | 'account' | 'model' | 'system' | 'cwd' | 'registry'>;

export type WarmCli = {
  pid: number | undefined;
  // Still there to be asked: running, and neither asked nor stopped yet.
  ready(): boolean;
  // Its one question. However it ends (an answer, an error, the time limit,
  // the CLI gone), the process has been stopped by the time this resolves.
  // Never throws.
  ask(user: string, timeoutMs: number): Promise<CliResponse>;
  // Ends it and anything it started. Safe to call again.
  stop(): void;
};

export type StartWarmCli = (req: WarmCliRequest) => WarmCli;

export const warmCli: StartWarmCli = (req) => {
  try {
    fs.mkdirSync(req.cwd, { recursive: true });
  } catch {
    // spawn says so below
  }
  let startError: string | undefined;
  let child: ReturnType<typeof spawn> | undefined;
  try {
    child = spawn(req.claudePath, warmCliArgs(req), {
      cwd: req.cwd,
      env: cliEnv(req.account) as NodeJS.ProcessEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      // Its own process group, as askCli's.
      detached: true,
    });
  } catch (e) {
    startError = (e as Error).message;
  }
  const pid = child?.pid;
  if (pid) req.registry?.add(pid, req.claudePath);
  let err = '';
  let buf = '';
  let code: number | null = null;
  let gone = !child;
  let asked = false;
  let stopped = false;
  // Set while a question waits for its answer.
  let onResult: ((line: string) => void) | undefined;
  let onGone: (() => void) | undefined;

  const isResult = (line: string): boolean => {
    if (!line.startsWith('{') || !line.includes('"result"')) return false;
    try {
      return (JSON.parse(line) as { type?: unknown }).type === 'result';
    } catch {
      return false;
    }
  };
  const read = (line: string) => {
    const l = line.trim();
    if (onResult && isResult(l)) onResult(l);
  };
  const left = () => {
    if (gone) return;
    gone = true;
    if (pid) req.registry?.remove(pid);
    // A last line with no newline after it.
    if (buf) read(buf);
    buf = '';
    onGone?.();
  };
  child?.stdout?.setEncoding('utf8');
  child?.stdout?.on('data', (d: string) => {
    buf += d;
    for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      read(line);
    }
  });
  child?.stderr?.setEncoding('utf8');
  child?.stderr?.on('data', (d: string) => (err = (err + d).slice(-2000)));
  child?.stdin?.on('error', () => {});
  child?.on('error', (e) => {
    startError = e.message;
    left();
  });
  child?.on('close', (c) => {
    code = c;
    left();
  });

  const stop = () => {
    if (stopped) return;
    stopped = true;
    child?.stdin?.end();
    if (!child || !pid || gone) return;
    killGroup(pid, 'SIGTERM');
    const c = child;
    setTimeout(() => {
      if (followUpKillDue(pid, hasExited(c))) killGroup(pid, 'SIGKILL');
    }, 3000).unref();
  };
  const noAnswer = (): CliResponse => (startError ? { ok: false, timedOut: false, limit: false, message: `Couldn't start claude: ${startError}` } : readReply('', err, code));

  return {
    pid,
    ready: () => !gone && !asked && !stopped,
    stop,
    ask: (user, timeoutMs) =>
      new Promise((resolve) => {
        if (asked || stopped || gone) {
          const r: CliResponse = gone ? noAnswer() : { ok: false, timedOut: false, limit: false, message: 'claude was already asked or stopped' };
          // Asked twice, the first question still has it.
          if (!asked) stop();
          resolve(r);
          return;
        }
        asked = true;
        let done = false;
        const finish = (r: CliResponse) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          onResult = onGone = undefined;
          stop();
          resolve(r);
        };
        const timer = setTimeout(() => finish({ ok: false, timedOut: true, limit: false, message: `Timed out after ${Math.round(timeoutMs / 1000)} s` }), timeoutMs);
        timer.unref?.();
        onResult = (line) => finish(readReply(line, err, null));
        onGone = () => finish(noAnswer());
        // On stdin, as askCli's prompt is: out of `ps`, and any length.
        child?.stdin?.write(JSON.stringify({ type: 'user', message: { role: 'user', content: user } }) + '\n');
      }),
  };
};
