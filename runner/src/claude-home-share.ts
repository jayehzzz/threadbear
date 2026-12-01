// What every extra local Claude login shares with the main one (~/.claude).
// Each extra login (accounts/claude-1, claude-2, ...) is its own
// CLAUDE_CONFIG_DIR (accounts.ts), and Claude Code reads CLAUDE.md, skills/
// and projects/<slug>/memory/ from that folder alone. Without this, a fork
// user adding a second Claude login starts with none of their global rules,
// skills or project memories (Mike's Mac only had them via retired Token Stats
// symlinks).
//
// Mirrors codex-home-share.ts: links, never copies, so an edit in ~/.claude
// reaches every login at once. Never replaces a real file or folder a login
// owns itself, and leaves auth, .claude.json and session transcripts alone.
import fs from 'node:fs';
import path from 'node:path';
import { homeSlug } from './memory-sync.ts';

export type ClaudeShareReport = { changes: string[]; skipped: string[] };

// rules/: Claude Code's always-on rules, which the memory vault guards (vault-rules.ts).
const TOP_LEVEL = ['CLAUDE.md', 'skills', 'rules'] as const;

function realOr(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function isLink(p: string): boolean {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

export function sameClaudeHome(a: string, b: string): boolean {
  return realOr(a) === realOr(b);
}

function linkTo(target: string, link: string, report: ClaudeShareReport, platform: NodeJS.Platform): void {
  if (!fs.existsSync(target)) {
    if (isLink(link) && fs.readlinkSync(link) === target) {
      fs.unlinkSync(link);
      report.changes.push(`removed ${link} (${target} is gone)`);
    }
    return;
  }
  if (isLink(link)) {
    const dest = fs.readlinkSync(link);
    if (dest === target || realOr(link) === realOr(target)) return;
    if (fs.existsSync(link)) {
      report.skipped.push(`${link} points somewhere else`);
      return;
    }
    fs.unlinkSync(link);
  } else if (fs.existsSync(link)) {
    report.skipped.push(`${link} is the login's own, not a link to ${target}`);
    return;
  }
  try {
    fs.mkdirSync(path.dirname(link), { recursive: true });
    const folder = fs.statSync(target).isDirectory();
    const type = platform === 'win32' ? (folder ? 'junction' : 'file') : undefined;
    fs.symlinkSync(target, link, type);
    report.changes.push(`linked ${link} -> ${target}`);
  } catch (e) {
    report.skipped.push(`${link}: ${(e as Error).message}`);
  }
}

/**
 * Links CLAUDE.md, skills/, rules/ and (when `cwd` has a project memory dir in
 * `mainDir`) projects/<slug>/memory from `loginDir` back to `mainDir`.
 * Safe to call before every session start: once linked, it only checks.
 */
export function shareClaudeHome(
  mainDir: string,
  loginDir: string,
  opts: { cwd?: string; platform?: NodeJS.Platform } = {},
): ClaudeShareReport {
  const report: ClaudeShareReport = { changes: [], skipped: [] };
  if (!fs.existsSync(mainDir) || !fs.existsSync(loginDir) || sameClaudeHome(mainDir, loginDir)) return report;
  const platform = opts.platform ?? process.platform;
  const steps: (() => void)[] = TOP_LEVEL.map((name) => () => linkTo(path.join(mainDir, name), path.join(loginDir, name), report, platform));
  if (opts.cwd) {
    const slug = homeSlug(realOr(opts.cwd));
    const mainMem = path.join(mainDir, 'projects', slug, 'memory');
    const loginMem = path.join(loginDir, 'projects', slug, 'memory');
    steps.push(() => {
      if (fs.existsSync(mainMem)) linkTo(mainMem, loginMem, report, platform);
    });
  }
  for (const step of steps) {
    try {
      step();
    } catch (e) {
      report.skipped.push((e as Error).message);
    }
  }
  return report;
}
