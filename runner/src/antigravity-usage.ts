// Antigravity exposes its actual quota buckets through the authenticated
// CLI's /usage command. The command reports zero model tokens consumed.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { Clock, TimerHandle } from './clock.ts';
import type { Logger } from './log.ts';
import type { UsageReading } from './usage.ts';
import type { UsageWindow } from './protocol.ts';

const exec = promisify(execFile);
export const ANTIGRAVITY_POLL_MS = 2 * 60_000;
const RETRY_MS = 5 * 60_000;

// Check only whether the default CLI profile exists (never open it).
// Running `agy -p /usage` against an unauthenticated HOME opens a browser
// OAuth tab on macOS (even with NO_BROWSER=1).
export function hasAntigravityState(home = os.homedir()): boolean {
  return fs.existsSync(path.join(home, '.gemini', 'antigravity-cli', 'jetski_state.pbtxt'));
}

export function parseAntigravityUsage(raw: unknown): UsageReading | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const response = raw as Record<string, unknown>;
  if (response.status !== 'SUCCESS' || !response.command || typeof response.command !== 'object') return undefined;
  const command = response.command as Record<string, unknown>;
  if (command.name !== 'usage' || !command.data || typeof command.data !== 'object') return undefined;
  const groups = (command.data as Record<string, unknown>).groups;
  if (!Array.isArray(groups)) return undefined;

  const windows: UsageWindow[] = [];
  for (const group of groups) {
    if (!group || typeof group !== 'object') return undefined;
    const name = (group as Record<string, unknown>).name;
    const buckets = (group as Record<string, unknown>).buckets;
    if (typeof name !== 'string' || !name.trim() || !Array.isArray(buckets)) return undefined;
    let recognized = 0;
    for (const bucket of buckets) {
      if (!bucket || typeof bucket !== 'object') return undefined;
      const value = bucket as Record<string, unknown>;
      if (value.window !== '5h' && value.window !== 'weekly') continue;
      const remaining = value.remaining_fraction;
      if (typeof remaining !== 'number' || !Number.isFinite(remaining)) return undefined;
      const weekly = value.window === 'weekly';
      const window: UsageWindow = {
        kind: weekly ? 'model_weekly' : 'model_five_hour',
        title: `${name.trim()} · ${weekly ? 'week' : '5h'}`,
        remainingPercent: Math.max(0, Math.min(100, remaining * 100)),
      };
      if (typeof value.reset_time === 'string' && Number.isFinite(Date.parse(value.reset_time))) {
        window.resetsAt = value.reset_time;
      }
      windows.push(window);
      recognized++;
    }
    if (!recognized) return undefined;
  }
  // A partial or malformed response must not erase the last good quotas.
  return windows.length ? { windows, blocked: false, replaceWindows: true } : undefined;
}

export class AntigravityUsagePoller {
  private running = false;
  private timer?: TimerHandle;
  private readonly options: {
    binary: () => string | undefined;
    enabled: () => boolean;
    record: (reading: UsageReading) => void;
    clock: Clock;
    log: Logger;
    fetch?: (binary: string) => Promise<unknown>;
  };

  constructor(options: {
    binary: () => string | undefined;
    enabled: () => boolean;
    record: (reading: UsageReading) => void;
    clock: Clock;
    log: Logger;
    fetch?: (binary: string) => Promise<unknown>;
  }) {
    this.options = options;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    void this.poll();
  }

  stop(): void {
    this.running = false;
    this.timer?.cancel();
    this.timer = undefined;
  }

  private async poll(): Promise<void> {
    let delay = ANTIGRAVITY_POLL_MS;
    const binary = this.options.binary();
    if (binary && this.options.enabled()) {
      try {
        const raw = this.options.fetch
          ? await this.options.fetch(binary)
          : JSON.parse((await exec(binary, ['-p', '/usage', '--output-format', 'json'], {
              timeout: 20_000, maxBuffer: 256 * 1024, env: { ...process.env, NO_BROWSER: '1', BROWSER: 'false' },
            })).stdout);
        const reading = parseAntigravityUsage(raw);
        if (!reading) throw new Error('unrecognized /usage response');
        if (this.running) this.options.record(reading);
      } catch (error) {
        this.options.log.warn('antigravity: could not refresh usage', { error: String(error) });
        delay = RETRY_MS;
      }
    }
    if (this.running) this.timer = this.options.clock.setTimeout(() => void this.poll(), delay);
  }
}
