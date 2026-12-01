// Execution inputs are compared in the database transaction as well as at
// the receiving runner. Array order is part of protocol API 120.
const fields = ['id', 'updatedAt', 'threadId', 'runnerId', 'cwd', 'permissionMode', 'check', 'checkTimeoutSecs', 'text', 'title', 'at', 'cron', 'timezone', 'paused', 'accountId', 'poolId', 'provider', 'model', 'modelFallback', 'effort', 'starThreads'] as const;
export function storedScheduleAuthority(schedule: object): string {
  const row = schedule as Record<string, unknown>;
  return JSON.stringify(fields.map((field) => row[field] ?? null));
}
export function matchesScheduleAuthority(schedule: object, expected: string): boolean {
  try {
    const binding: unknown = JSON.parse(expected);
    return Array.isArray(binding) && binding.length === 4 && binding[0] === 1 && binding[1] === storedScheduleAuthority(schedule);
  } catch { return false; }
}

// Bind stored execution inputs and the live authority shown to the caller.
export function scheduleAuthority(s: object, targetMode?: string): string {
  return JSON.stringify([1, storedScheduleAuthority(s), (s as { defaultMode?: string }).defaultMode ?? null, targetMode ?? null]);
}
