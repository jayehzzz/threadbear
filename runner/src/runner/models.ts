// A model's and an effort level's names, as a thread's chips show them.
// Split out of runner.ts (24 Nov 2026) so its parts under runner/ can use them
// without importing runner.ts back (mikecann-lint's no-import-cycle).
import type { Account, EffortLevel, ModelChoice, Provider, UsageWindow } from '../protocol.ts';
import { ErrorCode, RpcError } from '../protocol.ts';
import { stripModelSuffix } from '../accounts.ts';
import { MIN_ROOM_PERCENT } from '../usage.ts';
import { loginOk } from '../pools.ts';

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
function isClaudeModel(id: string): boolean {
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

export type AntigravityModelGroup = 'gemini' | 'claude_gpt';

// Which of Antigravity's two quota groups a model id or title is in:
// Gemini Models (Weekly / 5-hour) or Claude and GPT models (Weekly Claude and
// GPT / 5-hour Claude and GPT).
function groupOf(account: Account, model: string): AntigravityModelGroup | undefined {
  const row = modelRow(account, model);
  const id = stripModelSuffix(row?.model ?? model).toLowerCase();
  const title = (row?.title ?? '').toLowerCase();
  if (/^(?:claude|gpt)(?:$|-)/.test(id) || /\b(?:claude|gpt)\b/.test(title)) return 'claude_gpt';
  if (/^(?:gemini|orchestrator)(?:$|-)/.test(id) || /\b(?:gemini|orchestrator)\b/.test(title)) return 'gemini';
  return undefined;
}

// Whether this Antigravity login runs models from both groups: `agy` does;
// the older agy_acp_server.par only Gemini, though its usage lists both. Not
// known until its model list is, and until then it's taken as one group: a
// login held out whole, as before, rather than a Claude thread sent to a
// group nobody knows it has.
export function antigravityRunsBothGroups(account: Account): boolean {
  return account.provider === 'antigravity' && Boolean(account.models?.some((m) => groupOf(account, m.id) === 'claude_gpt'));
}

// The group a model's turns spend, on a login that runs both; undefined
// anywhere else, where the login's own windows are the model's.
export function antigravityModelGroup(account: Account, model: string | undefined): AntigravityModelGroup | undefined {
  return model && antigravityRunsBothGroups(account) ? groupOf(account, model) : undefined;
}

export function antigravityGroupWindows(account: Account, group: AntigravityModelGroup): UsageWindow[] {
  const windows = account.usage?.windows ?? [];
  if (group === 'gemini') return windows.filter((w) => w.kind === 'weekly' || w.kind === 'five_hour');
  return windows.filter((w) => /^(?:weekly|5-hour)\s+claude\b/i.test(w.title));
}

function windowExhaustedAt(w: UsageWindow, now: number): boolean {
  return w.remainingPercent < MIN_ROOM_PERCENT && !(w.resetsAt && Date.parse(w.resetsAt) <= now);
}

// The login as a turn on `model` sees it. On a login running both groups,
// that's its model's group's windows as the login's own weekly and 5-hour
// ones, so loginOk, backAt, roomWait and the pickers judge it, and say when
// it's back, by that group alone. A block stays: the reading says one only
// when every group is out, and a turn that ran the login dry holds it whole.
export function viewForModel(account: Account, model: string | undefined): Account {
  const group = antigravityModelGroup(account, model);
  if (!group || !account.usage) return account;
  const windows = antigravityGroupWindows(account, group).map((w): UsageWindow => ({ ...w, kind: w.kind === 'weekly' || w.kind === 'weekly_model' || /^weekly\b/i.test(w.title) ? 'weekly' : 'five_hour' }));
  return { ...account, usage: { ...account.usage, windows } };
}

// A reading's room on a login running both groups: the better group's, so
// either coming back counts the login back.
export function antigravityBestGroupRoom(windows: UsageWindow[]): number | undefined {
  const gemini = windows.filter((w) => w.kind === 'weekly' || w.kind === 'five_hour');
  const claude = windows.filter((w) => /^(?:weekly|5-hour)\s+claude\b/i.test(w.title));
  if (!gemini.length || !claude.length) return undefined;
  return Math.max(Math.min(...gemini.map((w) => w.remainingPercent)), Math.min(...claude.map((w) => w.remainingPercent)));
}

// Claude reports these separate weekly quotas by family, not by picker ID;
// an `agy` login, a weekly and a 5-hour one per group.
export function exhaustedModelWindow(account: Account, model: string, now: number): UsageWindow | undefined {
  const group = antigravityModelGroup(account, model);
  if (group) {
    const dry = antigravityGroupWindows(account, group).filter((w) => windowExhaustedAt(w, now));
    return dry.sort((a, b) => (Date.parse(b.resetsAt ?? '') || 0) - (Date.parse(a.resetsAt ?? '') || 0))[0];
  }
  if (account.provider !== 'claude') return undefined;
  const id = stripModelSuffix(modelRow(account, model)?.model ?? model).toLowerCase();
  const family = /^(?:claude-)?(fable|opus|sonnet|haiku|mythos)(?:$|-)/.exec(id)?.[1];
  if (!family) return undefined;
  return account.usage?.windows.find((w) => w.title.toLowerCase() === `weekly ${family}` && isExhaustedModelWindow(w, now));
}

// Whether a login can run a turn on `model` now: loginOk as that model's
// turns see it (viewForModel).
export function modelLoginOk(account: Account, model: string | undefined): boolean {
  return loginOk(viewForModel(account, model));
}

export function modelTitle(account: Account, model: string): string {
  return modelRow(account, model)?.title ?? model;
}

const EFFORT_TITLES: Record<EffortLevel, string> = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max', ultra: 'Ultra', persistent: 'Persistent' };

export function effortTitle(e: EffortLevel): string {
  return EFFORT_TITLES[e] ?? e;
}
