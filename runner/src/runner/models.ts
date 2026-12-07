// A model's and an effort level's names, as a thread's chips show them.
// Split out of runner.ts (24 Nov 2026) so its parts under runner/ can use them
// without importing runner.ts back (mikecann-lint's no-import-cycle).
import type { Account, EffortLevel, ModelChoice, Provider, UsageWindow } from '../protocol.ts';
import { ErrorCode, RpcError } from '../protocol.ts';
import { stripModelSuffix } from '../accounts.ts';
import { MIN_ROOM_PERCENT } from '../usage.ts';

// Routing can stop before creating a thread so the caller can wait for
// just the catalogs it needs, then re-evaluate the pick.
export class ModelListsPending extends RpcError {
  readonly accountIds: string[];

  constructor(accounts: Account[]) {
    super(ErrorCode.busy, "Couldn't confirm which login offers that model while model lists are unavailable. Try again, or choose the default model.");
    this.name = 'ModelListsPending';
    this.accountIds = accounts.map((a) => a.id);
  }
}

// Claude's own ids: its aliases, and anything starting claude- (with or
// without a [1m] suffix).
export function isClaudeModel(id: string): boolean {
  const bare = stripModelSuffix(id).toLowerCase();
  return ['opus', 'sonnet', 'haiku', 'default', 'opusplan'].includes(bare) || bare.startsWith('claude-');
}

export function nativeModelProvider(id: string): Provider | undefined {
  if (isClaudeModel(id)) return 'claude';
  if (id.startsWith('gpt-') || codexSessionMode(id) === 'web') return 'codex';
  return undefined;
}

export function codexSessionMode(model: string | undefined): 'regular' | 'web' | undefined {
  return model ? (model.startsWith('chatgpt-web/') ? 'web' : 'regular') : undefined;
}

// The account's row for a model id, matched by picker id or full id.
export function modelRow(account: Account, model: string | undefined): ModelChoice | undefined {
  if (!model) return undefined;
  return pickerModelRow(account, model) ?? account.models?.find((m) => m.model === model);
}

export function pickerModelRow(account: Account, model: string): ModelChoice | undefined {
  return account.models?.find((m) => m.id === model);
}

export function explicitModelKind(account: Account, model: string): 'unresolved' | 'pickerId' | 'modelId' {
  if (account.models === undefined) return 'unresolved';
  return pickerModelRow(account, model) ? 'pickerId' : 'modelId';
}

// The pickers send the id, which can also be another row's resolved model.
export function modelAccounts(accounts: Account[], model: string): Account[] {
  const exact = accounts.filter((a) => pickerModelRow(a, model));
  return exact.length ? exact : accounts.filter((a) => modelRow(a, model));
}

export function isExhaustedModelWindow(window: UsageWindow, now: number): boolean {
  return window.kind === 'weekly_model' && window.remainingPercent < MIN_ROOM_PERCENT
    && !(window.resetsAt && Date.parse(window.resetsAt) <= now);
}

// Claude reports these separate weekly quotas by family, not by picker ID.
export function exhaustedModelWindow(account: Account, model: string, now: number): UsageWindow | undefined {
  if (account.provider !== 'claude') return undefined;
  const id = stripModelSuffix(modelRow(account, model)?.model ?? model).toLowerCase();
  const family = /^(?:claude-)?(fable|opus|sonnet)(?:$|-)/.exec(id)?.[1];
  if (!family) return undefined;
  return account.usage?.windows.find((w) => w.title.toLowerCase() === `weekly ${family}` && isExhaustedModelWindow(w, now));
}

export function modelTitle(account: Account, model: string): string {
  return modelRow(account, model)?.title ?? model;
}

const EFFORT_TITLES: Record<EffortLevel, string> = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max', ultra: 'Ultra' };

export function effortTitle(e: EffortLevel): string {
  return EFFORT_TITLES[e] ?? e;
}
