// What the eval runs on, read from Mike's setup as it is now: a Claude
// login from the runner's small-model pool with room (as the parity run's
// looks.ts picks one), codex-main's CODEX_HOME and the model and effort it
// runs, and the global rules as Threadbear last wrote them for the CLIs
// (~/.claude/CLAUDE.md and ~/.claude/rule-topics/, vault-rules.ts).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverAccounts } from '../../src/accounts.ts';
import { cliEnv } from '../../src/adapters/claude/adapter.ts';
import { loadConfig } from '../../src/config.ts';
import { HAIKU, OPUS } from '../../src/models/index.ts';
import { pickInPool } from '../../src/pools.ts';
import type { Account, Pool } from '../../src/protocol.ts';
import { useYearTokenHome } from '../../src/year-token.ts';
import { RULE_TOPICS, RULE_TOPICS_FOLDER, RULES_PATH, stripGenerated, type RuleTopic } from '../../src/vault-rules.ts';

const RUNNER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

// Threads run the `opus` alias (pools.ts); the eval does too, and records
// the model that answered. The Dreamer runs on Haiku (ROUTES.generate). The
// judge is pinned, so a new Sonnet can't pass for a memory regression.
export const MODELS = { claude: 'opus', claudeEffort: 'high', dreamer: HAIKU, judge: 'claude-sonnet-5-5', threadbearOpus: OPUS } as const;

export type ClaudeLab = { claudePath: string; account: Account; env: NodeJS.ProcessEnv };
export type CodexLab = { codexPath: string; home: string; model: string; effort?: string; pathEnv: string };

function tbJson(args: string[]): unknown {
  return JSON.parse(execFileSync(path.join(RUNNER, 'bin/tb'), [...args, '--json'], { encoding: 'utf8', timeout: 20_000 }));
}

/** A Claude login with room in the small-model pool, or `accountId` when given. */
export function claudeLab(accountId?: string, exclude: string[] = []): ClaudeLab | undefined {
  const cfg = loadConfig(process.env, { readOnly: true });
  // Where the runner keeps each login's year-long token (year-token.ts):
  // read there, moving nothing. Without it the CLI falls back to the
  // folder's own sign-in, which has usually run out.
  useYearTokenHome(cfg, false);
  let accounts = discoverAccounts(cfg);
  let pools: Pool[] = [];
  try {
    const usage = tbJson(['accounts']) as Account[] | { accounts?: Account[] };
    const byId = new Map<string, Account>((Array.isArray(usage) ? usage : usage.accounts ?? []).map((a) => [a.id, a]));
    accounts = accounts.map((a) => ({ ...byId.get(a.id), ...a, usage: byId.get(a.id)?.usage ?? a.usage }));
    pools = ((tbJson(['pools']) as { pools?: Pool[] }).pools ?? []);
  } catch {
    // No runner to ask: the logins in the order found, without their room.
  }
  let id = accountId;
  if (!id) {
    const poolId = cfg.models.pool;
    const pool = pools.find((p) => p.id === poolId) ?? { id: poolId ?? 'claude', title: 'claude', accountIds: accounts.map((a) => a.id) };
    id = pickInPool(pool, accounts, { provider: 'claude', exclude });
  }
  const account = accounts.find((a) => a.id === id && a.provider === 'claude');
  if (!account) return undefined;
  return { claudePath: cfg.claudePath, account, env: cliEnv(account) as NodeJS.ProcessEnv };
}

// The top-level `key = "value"` of a config.toml, before its first table.
export function tomlTop(text: string, key: string): string | undefined {
  for (const line of text.split('\n')) {
    if (/^\s*\[/.test(line)) break;
    const m = new RegExp(`^\\s*${key}\\s*=\\s*"([^"]*)"`).exec(line);
    if (m) return m[1];
  }
  return undefined;
}

function which(cmd: string): string | undefined {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    const p = path.join(dir, cmd);
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch {
      // next
    }
  }
  return undefined;
}

/** codex-main as Mike runs it: its home, and the model and effort in its config.toml. */
export function codexLab(): CodexLab | undefined {
  const cfg = loadConfig(process.env, { readOnly: true });
  const codexPath = cfg.codexPath ?? which('codex');
  if (!codexPath || !fs.existsSync(path.join(cfg.codexMainDir, 'auth.json'))) return undefined;
  let toml = '';
  try {
    toml = fs.readFileSync(path.join(cfg.codexMainDir, 'config.toml'), 'utf8');
  } catch {
    // Codex's own defaults
  }
  const real = fs.realpathSync(codexPath);
  // System tools, Codex and the node it runs on: nothing of Mike's own
  // (browserbear, slack-read, computercub) for a read-only run to reach.
  const pathEnv = [...new Set(['/usr/bin', '/bin', '/usr/sbin', '/sbin', path.dirname(codexPath), path.dirname(real), path.dirname(process.execPath)])].join(':');
  const effort = tomlTop(toml, 'model_reasoning_effort');
  return { codexPath, home: cfg.codexMainDir, model: tomlTop(toml, 'model') ?? 'gpt-6.1-sol', ...(effort ? { effort } : {}), pathEnv };
}

export type LiveRules = { core: string; topics: (RuleTopic & { name: string })[] };

/** The global rules the CLIs load now: Threadbear's written copies, its first line taken off. */
export function liveRules(home = os.homedir()): LiveRules {
  const claudeMd = path.join(home, '.claude', 'CLAUDE.md');
  const core = stripGenerated(RULES_PATH, fs.readFileSync(claudeMd, 'utf8')).trim();
  const dir = path.join(home, '.claude', RULE_TOPICS_FOLDER);
  const topics: LiveRules['topics'] = [];
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith('.md')).sort();
  } catch {
    // no topics
  }
  for (const name of names) {
    const body = stripGenerated(`${RULE_TOPICS}/${name}`, fs.readFileSync(path.join(dir, name), 'utf8')).trim();
    if (body) topics.push({ name, title: `~/.claude/${RULE_TOPICS_FOLDER}/${name}`, body });
  }
  return { core, topics };
}
