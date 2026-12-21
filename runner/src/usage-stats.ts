// usage.stats (docs/protocol/settings.md, "Usage history"): each login's tokens by
// the hour and its limit readings over time, for the Usage panel's charts.
import type { Clock } from './clock.ts';
import { ErrorCode, RpcError } from './protocol.ts';
import type { HourRow, ModelLifetime, ModelTokens, SpendRow, TokenTally } from './token-tally.ts';
import type { HistoryRow, UsageHistory } from './usage-history.ts';

const DEFAULT_DAYS = 8;
// The Usage panel's 90 days, from the start of the first day in the app's
// time zone.
const MAX_DAYS = 92;
const DEFAULT_REFRESH_WAIT_MS = 20_000;

type UsageStats = {
  generatedAt: string;
  ready: boolean;
  tokens: { accountId: string; hours: HourRow[] }[];
  models: ModelTokens[];
  lifetime: { since: number | null; models: ModelLifetime[] };
  limits: HistoryRow[];
  spend?: { accountId: string; hours: SpendRow[] }[];
};

function usageStats(tally: TokenTally, history: UsageHistory, now: number, days = DEFAULT_DAYS): UsageStats {
  const since = now - days * 24 * 3_600_000;
  const spend = tally.spendRows(since);
  return {
    generatedAt: new Date(now).toISOString(),
    ready: tally.isReady(),
    tokens: tally.rows(since),
    models: tally.modelRows(since),
    lifetime: tally.lifetimeRows(),
    limits: history.rows(since),
    ...(spend.length > 0 ? { spend } : {}),
  };
}

function parseDays(p: Record<string, unknown>): number {
  let days = DEFAULT_DAYS;
  if (p.days !== undefined && p.days !== null) {
    if (typeof p.days !== 'number' || !Number.isInteger(p.days) || p.days < 1 || p.days > MAX_DAYS) {
      throw new RpcError(ErrorCode.badParams, `days must be a whole number from 1 to ${MAX_DAYS}`);
    }
    days = p.days;
  }
  return days;
}

export function usageStatsMethods(o: {
  tally: TokenTally;
  history: UsageHistory;
  clock: Clock;
  refreshTokens?: () => Promise<void>;
  refreshLimits?: (opts?: { force?: boolean }) => Promise<void>;
  refreshWaitMs?: number;
}): Record<string, (p: Record<string, unknown>) => unknown> {
  const waitMs = o.refreshWaitMs ?? DEFAULT_REFRESH_WAIT_MS;
  return {
    'usage.stats': (p) => usageStats(o.tally, o.history, o.clock.now(), parseDays(p)),
    'usage.refresh': async (p) => {
      const days = parseDays(p);
      let force = false;
      if (p.force !== undefined && p.force !== null) {
        if (typeof p.force !== 'boolean') {
          throw new RpcError(ErrorCode.badParams, 'force must be a boolean');
        }
        force = p.force;
      }
      const work: Promise<unknown>[] = [];
      if (o.refreshTokens) work.push(o.refreshTokens().catch(() => undefined));
      if (o.refreshLimits) work.push(o.refreshLimits({ force }).catch(() => undefined));
      if (work.length) {
        let timer: ReturnType<Clock['setTimeout']> | undefined;
        await Promise.race([
          Promise.all(work),
          new Promise<void>((resolve) => {
            timer = o.clock.setTimeout(resolve, waitMs);
          }),
        ]);
        timer?.cancel();
      }
      return usageStats(o.tally, o.history, o.clock.now(), days);
    },
  };
}
