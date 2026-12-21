// Year-long tokens (docs/protocol/settings.md, Accounts, "Year-long tokens"). A
// Claude sign-in lasts about 28 days from Claude Code 2.1.318; a token from
// `claude setup-token` lasts a year. Mike opts a login in with Year-long
// token… on its row in Usage: the app runs `claude setup-token` in Terminal
// and writes a file for that login under the runner's secrets/ (0600):
// { token, madeAt }. The runner passes the token to that login's CLI as
// CLAUDE_CODE_OAUTH_TOKEN (cliEnv), which takes over from its Keychain
// sign-in, and nowhere else: not to the app, the log, Convex or another
// login. Claude Code keeps it out of the shells its tools run.
//
// Not settings.json's env: Mike's logins share one settings.json through
// symlinks, so a token there would make every login the same account.
import { createHash } from 'node:crypto';
import { atomicWriteFileSync, pidAlive } from './fsutil.ts';
import type { Config } from './config.ts';
import fs from 'node:fs';
import path from 'node:path';

export const TOKEN_FILE = 'threadbear-token.json';
// What `claude setup-token` makes: "a one-year OAuth token" (Claude Code's
// authentication docs). The CLI can't say when one ends (`auth status`
// shows any token as signed in, with no end), so the runner counts it.
export const TOKEN_LIFETIME_MS = 365 * 24 * 3600_000;

export type YearToken = { token: string; madeAt?: string };

// Every token read, for the scrubber's known values (main.ts): a thread's
// command could print one, or a changed form of one no shape rule knows
// (Codex's review, 17 Nov). A listener added late is told those already
// read.
const seen = new Set<string>();
const listeners = new Set<(token: string) => void>();
export function onYearToken(fn: (token: string) => void): () => void {
  listeners.add(fn);
  for (const t of seen) fn(t);
  return () => listeners.delete(fn);
}
/** A token read or made anywhere else (a cloud token, virtual-runners.ts): the scrubber knows it at once. */
export function rememberToken(token: string): void {
  noteRead(token);
}
function noteRead(token: string): void {
  if (seen.has(token)) return;
  seen.add(token);
  for (const fn of listeners) fn(token);
}

type TokenLayout = Pick<Config, 'home'> & Partial<Pick<Config, 'claudeMainDir' | 'tokenStatsAccountsDir' | 'accountsDir' | 'claudeLogins'>>;
let layout: TokenLayout | undefined;
let migrate = false;
const legacy = new Set<string>();

// Set once after the runner owns its private data folder, before any CLI
// starts. A dev runner must never take another runner's logins.
export function useYearTokenHome(cfg: TokenLayout | undefined, migrateExisting = true): void {
  layout = cfg;
  migrate = migrateExisting;
  legacy.clear();
  if (!cfg) return;
  const dirs = new Set((cfg.claudeLogins ?? []).map((l) => l.dir));
  if (cfg.claudeMainDir) dirs.add(cfg.claudeMainDir);
  // Include hidden logins and both copies of a duplicate id.
  for (const root of [cfg.accountsDir, cfg.tokenStatsAccountsDir]) {
    if (!root) continue;
    let names: string[];
    try { names = fs.readdirSync(root); } catch { continue; }
    for (const name of names) {
      if (/^claude-\d+$/.test(name)) dirs.add(path.join(root, name));
      if (root !== cfg.accountsDir) continue;
      // Shared logins left mid-add or mid-removal have no active account.
      // Protect the whole folder until login-share cleans it up.
      if (name === '.removed' || /^\.claude-\d+\.partial-/.test(name)) legacy.add(path.join(root, name));
    }
  }
  for (const dir of dirs) {
    legacy.add(path.join(dir, TOKEN_FILE));
    if (migrate) readYearToken(dir);
    protectPendingYearTokens(dir);
  }
}

// Old helpers and atomic writes leave these names until rename. Protect
// an active writer, remove only abandoned scratch files (even incomplete).
export function protectPendingYearTokens(dir: string): void {
  if (!layout) return;
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const name of names) {
    const match = /^(?:threadbear-token\.json\.(\d+)|\.threadbear-token\.json\.(\d+)\.[a-f0-9]+\.tmp)$/.exec(name);
    if (!match) continue;
    const file = path.join(dir, name);
    legacy.add(file);
    if (!migrate || pidAlive(Number(match[1] ?? match[2]))) continue;
    try {
      if (fs.lstatSync(file).isFile()) fs.unlinkSync(file);
    } catch { /* Still guarded. */ }
  }
}

export function listLegacyTokenPaths(home: string): string[] {
  if (!layout) return [];
  if (path.resolve(home) === path.resolve(layout.home)) return [...legacy];
  try {
    if (fs.realpathSync.native(home) === fs.realpathSync.native(layout.home)) return [...legacy];
  } catch { /* A separate runner home. */ }
  return [];
}

// Same key as desktop/core/src/claude_token.py. A newly created folder
// reusing a login number must never inherit the previous login's token.
// A shared login is prepared in staging before its rename to configDir.
export function getYearTokenPath(configDir: string, staging = configDir, home = layout?.home): string {
  if (!home) throw new Error('The runner has no private token folder.');
  const st = fs.statSync(staging, { bigint: true });
  if (!st.isDirectory()) throw new Error('Missing login folder.');
  const real = fs.realpathSync.native(staging);
  const dir = staging === configDir ? real : path.join(fs.realpathSync.native(path.dirname(configDir)), path.basename(configDir));
  const key = createHash('sha256').update(`${dir.normalize('NFC')}:${st.dev}:${st.ino}`).digest('hex');
  return path.join(home, 'secrets', `claude-year-${key}.json`);
}

function findToken(file: string): YearToken | undefined {
  let v: unknown;
  try {
    const stat = fs.lstatSync(file, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || stat.size > 16384n) return undefined;
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const opened = fs.fstatSync(fd, { bigint: true });
      if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) return undefined;
      v = JSON.parse(fs.readFileSync(fd, 'utf8'));
    } finally { fs.closeSync(fd); }
  } catch {
    return undefined;
  }
  const o = v as { token?: unknown; madeAt?: unknown } | null;
  if (!o || typeof o.token !== 'string' || !/^sk-ant-oat01-[A-Za-z0-9_-]{40,}$/.test(o.token)) return undefined;
  noteRead(o.token);
  const made = typeof o.madeAt === 'string' && Number.isFinite(Date.parse(o.madeAt)) ? new Date(o.madeAt).toISOString() : undefined;
  return { token: o.token, ...(made ? { madeAt: made } : {}) };
}

// Older apps can still finish setup in the login folder. Keep the newer
// token on renewal, and only unlink a valid old file after a durable write.
export function readYearToken(configDir: string): YearToken | undefined {
  if (!configDir || !layout) return undefined;
  const old = path.join(configDir, TOKEN_FILE);
  legacy.add(old);
  let file: string;
  try { file = getYearTokenPath(configDir); } catch { return undefined; }
  let current = findToken(file);
  const previous = migrate ? findToken(old) : undefined;
  if (previous) {
    try {
      if (!current || (previous.madeAt ?? '') > (current.madeAt ?? '')) {
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        atomicWriteFileSync(file, JSON.stringify(previous) + '\n', 0o600);
        current = previous;
      }
      if (process.platform !== 'win32') {
        const fd = fs.openSync(path.dirname(file), 'r');
        try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      }
      if (findToken(old)?.token === previous.token) fs.unlinkSync(old);
    } catch {
      // Retry on the next account scan. Only a protected copy may be
      // used for authentication, even when the disk is full.
    }
  }
  return current;
}

// When a token made at `madeAt` ends.
export function yearTokenEnds(madeAt: string | undefined): number | undefined {
  const t = madeAt ? Date.parse(madeAt) : NaN;
  return Number.isFinite(t) ? t + TOKEN_LIFETIME_MS : undefined;
}
