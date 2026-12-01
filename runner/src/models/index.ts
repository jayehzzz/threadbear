// The runner's own small-model calls (docs/protocol/settings.md, "Settings and
// models"): classify, extract, summarize and generate, on a supported
// login in a pool, through the official CLI. Features ask for a job, not
// a model; ROUTES says which model answers it. A call never throws: a
// failed one says why, and the feature falls back to what it did before
// there was a model to ask.
//
// There used to be OpenRouter too, with a key, a daily budget and a spend
// to show. Mike dropped it (29 Oct 2026): every feature is Haiku or Opus,
// which his subscription runs anyway, and a key was one more thing for
// anyone setting Threadbear up.
import path from 'node:path';
import type { Clock } from '../clock.ts';
import type { Logger } from '../log.ts';
import type { Account, Pool, Provider } from '../protocol.ts';
import type { Asker } from './acp-oneshot.ts';
import { expandHome } from '../config.ts';
import { pickInPool, poolProviders } from '../pools.ts';
import { providerInfo } from '../providers.ts';
import { askCli, cliDir } from './claude-pool.ts';
import type { AskCli, CliResponse } from './claude-pool.ts';
import { Ledger } from './ledger.ts';
import { outermostBraces } from '../linear-text.ts';
import type { UsageLine } from './ledger.ts';

export type ModelJob = 'classify' | 'extract' | 'summarize' | 'generate' | 'decide';

// Haiku for everything small; Opus for the few calls that need judgment
// more than speed (a generate with `strong`: Mike's words for when to wake
// a thread).
export const HAIKU = 'claude-haiku-5-5';
export const OPUS = 'claude-opus-5-5';
const CODEX_SMALL_JOB_MODEL = 'gpt-6-luna';

export const ROUTES: Record<ModelJob, string> = {
  classify: HAIKU,
  extract: HAIKU,
  summarize: HAIKU,
  generate: HAIKU,
  decide: OPUS,
};

// no-pool: no pool with a small-job login. off: this runner makes no
// model calls on the selected pool.
export type ModelFailure = 'no-pool' | 'off' | 'private' | 'no-room' | 'timeout' | 'provider';

export type ModelResult<T> =
  // tokens: in and out together, when the CLI said. notionalUsd: what the
  // call would have cost on the API, which isn't spent.
  | { ok: true; value: T; model: string; tokens?: number; notionalUsd?: number }
  | { ok: false; reason: ModelFailure; message: string };

// Every call names the feature asking (for the usage file) and, when it
// sends a thread's text, the thread's folder (for private folders).
type Common = { feature: string; cwd?: string };

export type ClassifyParams = Common & { text: string; labels: string[]; instructions?: string };
export type ExtractParams = Common & { text: string; fields: Record<string, string> };
export type SummarizeParams = Common & { text: string; maxWords?: number };
// strong: Opus (ROUTES.decide) rather than Haiku.
export type GenerateParams = Common & { prompt: string; system?: string; maxTokens?: number; strong?: boolean };

// pool: the pool whose logins answer; null for none (no small jobs).
// providers: custom provider order inside that pool; unset/null is Claude,
// then Codex, then the pool's remaining small-job providers in pool order.
export type ModelSettings = { privateFolders: string[]; pool?: string | null; providers?: Provider[] | null };

// What the Models layer needs of the runner.
export type PoolHost = {
  // The pool and its logins this runner can use, with their room as the
  // runner knows it; undefined when there's no pool by that id.
  pool(id: string): { pool: Pool; accounts: Account[] } | undefined;
  // A login that answered that it's out of room, as a turn would.
  ranDry(accountId: string, message?: string): void;
  // A login that was refused as signed out / expired, as a turn would.
  signedOut?(accountId: string, message?: string): void;
};

export type ModelsOptions = {
  home: string;
  clock: Clock;
  log: Logger;
  settings: () => ModelSettings;
  // The runner's pools and the claude binary. Without them every call says
  // no-pool or off.
  poolHost?: PoolHost;
  claudePath?: string;
  registry?: { add(pid: number, command: string): void; remove(pid: number): void };
  // Stands in for the CLI in tests.
  askCli?: AskCli;
  // Who answers on a login that isn't Claude's: Codex and ACP agents.
  askers?: Partial<Record<Provider, Asker>>;
  poolTimeoutMs?: number;
};

// A CLI takes 3 to 5 seconds to start and answer, and each is a whole
// process, so only a few at once.
const POOL_TIMEOUT_MS = 60_000;
const POOL_MAX_IN_FLIGHT = 2;
export const DEFAULT_POOL = 'claude';

// A folder in the list, or anywhere under one.
export function isPrivate(cwd: string, folders: string[]): boolean {
  const at = path.resolve(expandHome(cwd));
  return folders.some((f) => {
    const p = path.resolve(expandHome(f));
    return at === p || at.startsWith(p.endsWith(path.sep) ? p : p + path.sep);
  });
}

type Failure = { ok: false; reason: ModelFailure; message: string };

// What one call asks the model, and how to read its answer (undefined: it
// said something we can't use).
type Attempt<T> = {
  system?: string;
  user: string;
  maxTokens?: number;
  jsonSchema?: { name: string; schema: Record<string, unknown> };
  read: (text: string) => T | undefined;
};

export class Models {
  private opts: ModelsOptions;
  private ledger: Ledger;
  private poolInFlight = 0;
  private poolWaiting: (() => void)[] = [];
  // The login the last call ran on, kept while it has room so its prompt
  // cache stays warm.
  private lastLogin?: string;

  constructor(opts: ModelsOptions) {
    this.opts = opts;
    this.ledger = new Ledger(opts.home);
  }

  // The pool small jobs run on, from the settings.
  poolId(): string | null {
    const p = this.opts.settings().pool;
    return p === undefined ? DEFAULT_POOL : p;
  }

  // Why no call could go out at all, or undefined when one might: there's
  // a pool with a small-job login. Room isn't checked; a call finds that out.
  unavailable(): string | undefined {
    return this.poolLogins() ? undefined : 'Needs a pool to run on';
  }

  private poolLogins(): { pool: Pool; accounts: Account[] } | undefined {
    const id = this.poolId();
    if (id === null || !this.opts.poolHost) return undefined;
    const found = this.opts.poolHost.pool(id);
    if (!found) return undefined;
    const can = new Set<string>(['claude', ...Object.keys(this.opts.askers ?? {}).filter((p) => providerInfo(p).smallJobs)]);
    const configured = this.opts.settings().providers;
    const allowed = configured ? new Set<string>(configured) : undefined;
    const accounts = found.accounts.filter((a) => can.has(a.provider) && (!allowed || allowed.has(a.provider)) && found.pool.accountIds.includes(a.id));
    return accounts.length ? { pool: found.pool, accounts } : undefined;
  }

  // Picks one of `labels` for the text.
  classify(p: ClassifyParams): Promise<ModelResult<string>> {
    const labels = [...new Set(p.labels)];
    return this.run('classify', p, {
      system: `${p.instructions ? p.instructions.trim() + '\n\n' : ''}Answer with one of these labels: ${labels.join(', ')}.`,
      user: p.text,
      maxTokens: 50,
      jsonSchema: {
        name: 'label',
        schema: { type: 'object', properties: { label: { type: 'string', enum: labels } }, required: ['label'], additionalProperties: false },
      },
      read: (text) => {
        const label = (parseObject(text)?.label ?? text.trim()) as unknown;
        return typeof label === 'string' && labels.includes(label) ? label : undefined;
      },
    });
  }

  // Pulls named fields out of the text; `fields` maps each name to a plain
  // description of it. A field the text doesn't give is null.
  extract(p: ExtractParams): Promise<ModelResult<Record<string, string | null>>> {
    const names = Object.keys(p.fields);
    return this.run('extract', p, {
      system: `Extract these fields from the text. Use null for any the text doesn't give.\n${names.map((n) => `- ${n}: ${p.fields[n]}`).join('\n')}`,
      user: p.text,
      maxTokens: 1000,
      jsonSchema: {
        name: 'fields',
        schema: {
          type: 'object',
          properties: Object.fromEntries(names.map((n) => [n, { type: ['string', 'null'], description: p.fields[n] }])),
          required: names,
          additionalProperties: false,
        },
      },
      read: (text) => {
        const obj = parseObject(text);
        if (!obj) return undefined;
        const out: Record<string, string | null> = {};
        for (const n of names) {
          const v = obj[n];
          out[n] = v === undefined || v === null || v === '' ? null : Array.isArray(v) ? v.map(String).join('\n') : String(v);
        }
        return out;
      },
    });
  }

  summarize(p: SummarizeParams): Promise<ModelResult<string>> {
    const words = p.maxWords ?? 80;
    return this.run('summarize', p, {
      system: `Summarise the text in at most ${words} words. Plain text, no preamble.`,
      user: p.text,
      maxTokens: Math.ceil(words * 2) + 50,
      read: (text) => text.trim() || undefined,
    });
  }

  // Whether nothing from this folder may go to a model.
  isPrivateFolder(cwd: string): boolean {
    return isPrivate(cwd, this.opts.settings().privateFolders);
  }

  generate(p: GenerateParams): Promise<ModelResult<string>> {
    return this.run(p.strong ? 'decide' : 'generate', p, { system: p.system, user: p.prompt, maxTokens: p.maxTokens ?? 500, read: (t) => t.trim() || undefined });
  }

  private async run<T>(job: ModelJob, p: Common, a: Attempt<T>): Promise<ModelResult<T>> {
    const s = this.opts.settings();
    if (p.cwd && isPrivate(p.cwd, s.privateFolders)) return { ok: false, reason: 'private', message: `${p.cwd} is a private folder.` };
    const res = await this.viaPool(job, p, ROUTES[job], a);
    return 'skipped' in res ? res.skipped : res;
  }

  // One route: skipped with no pool or no login with room; else run on a
  // login in the configured provider order (default: Claude, then Codex, then
  // other small-job providers in the pool in pool order), moving on when one
  // is out of room or a provider fails.
  private async viaPool<T>(job: ModelJob, p: Common, model: string, a: Attempt<T>): Promise<ModelResult<T> | { ok: false; skipped: Failure }> {
    const initial = this.poolLogins();
    if (!initial) {
      const id = this.poolId();
      return skip('no-pool', id === null ? 'Small jobs are on no pool.' : `No pool called ${id} has a login that can run small jobs.`);
    }
    // Before taking a slot: a pool nothing can answer on says so at once.
    if (!this.providersToAsk(initial).some((provider) => this.askFor(provider))) return skip('off', 'Pool calls are off in this runner.');
    await this.acquirePool();
    try {
      const tried: string[] = [];
      const failedProviders = new Set<Provider>();
      let lastError: Failure | undefined;
      let title = '';
      for (;;) {
        // Read again each time round: the last call may have used up a login.
        const found = this.poolLogins();
        if (!found) return skip('no-pool', 'The pool has no login that can run small jobs.');
        title = found.pool.title;
        const picked = this.pickAccount(found, tried, failedProviders);
        if (!picked) break;
        const { provider, account, ask } = picked;
        tried.push(account.id);
        const started = this.opts.clock.now();
        let selectedModel: string | undefined;
        if (provider === 'claude') selectedModel = model;
        else if (provider === 'codex') {
          const cheapModel = account.models?.find((m) => m.id === CODEX_SMALL_JOB_MODEL)?.id;
          selectedModel = job === 'decide' ? account.defaultModel : cheapModel ?? account.defaultModel;
        }
        const res: CliResponse = await ask({
          account,
          model: selectedModel,
          system: a.system,
          user: a.user,
          jsonSchema: a.jsonSchema?.schema,
          cwd: cliDir(this.opts.home),
          timeoutMs: this.opts.poolTimeoutMs ?? POOL_TIMEOUT_MS,
        });
        const usedModel = (res.ok ? res.model : undefined) ?? selectedModel ?? `${provider} default`;
        const value = res.ok ? a.read(res.text) : undefined;
        const unreadable = res.ok && value === undefined ? 'unreadable answer' : undefined;
        this.record({
          job,
          feature: p.feature,
          model: usedModel,
          started,
          ok: res.ok && !unreadable,
          accountId: account.id,
          ...(res.ok ? { inputTokens: res.inputTokens, outputTokens: res.outputTokens, notionalUsd: res.notionalUsd } : {}),
          ...(!res.ok ? { error: res.message } : unreadable ? { error: unreadable } : {}),
        });
        if (res.ok && value !== undefined) {
          this.lastLogin = account.id;
          // Another provider's agent answers on its own default, not the
          // Claude model asked for, so its label says so: a caller acting
          // only on Opus's answer (the quiet inbox) can tell.
          return { ok: true, value, model: `${usedModel} on ${account.id}`, ...tokensOf(res), ...(res.notionalUsd !== undefined ? { notionalUsd: res.notionalUsd } : {}) };
        }
        if (!res.ok && res.limit) {
          this.opts.poolHost?.ranDry(account.id, res.message);
          if (this.lastLogin === account.id) this.lastLogin = undefined;
          continue;
        }
        if (!res.ok && res.auth) {
          this.opts.poolHost?.signedOut?.(account.id, res.message);
          if (this.lastLogin === account.id) this.lastLogin = undefined;
          lastError = { ok: false, reason: 'provider', message: res.message };
          continue;
        }
        if (!res.ok && res.timedOut) return { ok: false, reason: 'timeout', message: res.message };
        // Non-limit error (provider down, not signed in, unreadable answer):
        // skip the rest of this provider's logins for this call, but allow
        // spilling over to the next small-job provider in the pool.
        failedProviders.add(provider);
        if (this.lastLogin === account.id) this.lastLogin = undefined;
        lastError = { ok: false, reason: 'provider', message: res.ok ? "The model's answer couldn't be read." : res.message };
      }
      if (lastError) return lastError;
      return skip('no-room', `Every login in ${title || 'the pool'} is out of room.`);
    } finally {
      this.releasePool();
    }
  }

  // The pool's small-job providers in the order we try them: Mike's custom
  // `models.providers` order when set, else Claude first (small jobs are
  // written for Haiku and Opus, and Quiet inbox acts on Opus or Codex), then
  // Codex, then any other small-job providers in the pool in pool order
  // (e.g. Grok, OpenCode). Never leaves the chosen pool, so separate pools
  // (e.g. work) stay isolated.
  private providersToAsk(found: { pool: Pool; accounts: Account[] }): Provider[] {
    const order = poolProviders(found.pool, found.accounts);
    const configured = this.opts.settings().providers;
    if (configured) return configured.filter((p) => order.includes(p));
    const preferred = (['claude', 'codex'] as const).filter((p) => order.includes(p));
    return [...preferred, ...order.filter((p) => !preferred.includes(p as (typeof preferred)[number]))];
  }

  private pickAccount(
    found: { pool: Pool; accounts: Account[] },
    tried: string[],
    failedProviders: ReadonlySet<Provider>,
  ): { provider: Provider; account: Account; ask: Asker } | undefined {
    const now = this.opts.clock.now();
    for (const provider of this.providersToAsk(found)) {
      if (failedProviders.has(provider)) continue;
      const ask = this.askFor(provider);
      if (!ask) continue;
      const id = pickInPool(found.pool, found.accounts, { provider, current: this.lastLogin, exclude: tried, now });
      const account = id ? found.accounts.find((x) => x.id === id) : undefined;
      if (account) return { provider, account, ask };
    }
    return undefined;
  }

  private askFor(provider: Provider): Asker | undefined {
    if (provider !== 'claude') {
      return this.opts.askers?.[provider];
    }
    const { claudePath, registry, askCli: fake } = this.opts;
    if (!claudePath) return undefined;
    return (req) => (fake ?? askCli)({ ...req, claudePath, model: req.model!, registry });
  }

  private record(r: { job: ModelJob; feature: string; model: string; started: number; ok: boolean } & Partial<Omit<UsageLine, 'ts' | 'ms'>>): void {
    const now = this.opts.clock.now();
    const { started, error, ...rest } = r;
    const line: UsageLine = {
      ts: new Date(now).toISOString(),
      ...rest,
      ms: now - started,
      ...(error ? { error: error.slice(0, 300) } : {}),
    };
    for (const k of Object.keys(line) as (keyof UsageLine)[]) if (line[k] === undefined) delete line[k];
    this.ledger.add(line);
    if (!line.ok) this.opts.log.warn('model call failed', { feature: r.feature, job: r.job, model: r.model, accountId: r.accountId, error: line.error });
  }

  private acquirePool(): Promise<void> {
    if (this.poolInFlight < POOL_MAX_IN_FLIGHT) {
      this.poolInFlight++;
      return Promise.resolve();
    }
    return new Promise((resolve) => this.poolWaiting.push(resolve));
  }

  private releasePool(): void {
    const next = this.poolWaiting.shift();
    if (next) next();
    else this.poolInFlight--;
  }

}

function skip(reason: ModelFailure, message: string): { ok: false; skipped: Failure } {
  return { ok: false, skipped: { ok: false, reason, message } };
}

function parseObject(text: string): Record<string, unknown> | undefined {
  // Models sometimes wrap JSON in a code fence. First "{" to last "}", by
  // indexOf: `/\{[\s\S]*\}/` was quadratic in a reply of "{"s.
  const json = outermostBraces(text);
  if (json === undefined) return undefined;
  try {
    const v = JSON.parse(json);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function tokensOf(res: { inputTokens?: number; outputTokens?: number }): { tokens?: number } {
  return res.inputTokens === undefined && res.outputTokens === undefined ? {} : { tokens: (res.inputTokens ?? 0) + (res.outputTokens ?? 0) };
}
