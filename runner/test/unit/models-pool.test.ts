// Small-model calls on a Claude pool (models/claude-pool.ts and the pool
// routes in models/index.ts): which login answers, moving on when one is
// out of room, saying why when none can, and the CLI's own arguments and
// answers. The CLI is a fake: a function here, and a script standing in
// for the claude binary for askCli itself and for a CLI started ahead of
// its question (warmCli, Models.warm).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir } from '../helpers/tmp.ts';
import { testConfig } from '../helpers/test-config.ts';
import { FakeClock } from '../../src/clock.ts';
import { ensureHome, readRunnerJson } from '../../src/config.ts';
import { nullLogger } from '../../src/log.ts';
import { Models, WARM_IDLE_MS } from '../../src/models/index.ts';
import type { ModelSettings } from '../../src/models/index.ts';
import { askCli, cliArgs, readReply, warmCli, warmCliArgs } from '../../src/models/claude-pool.ts';
import { groupAlive } from '../../src/proc.ts';
import type { CliRequest, CliResponse } from '../../src/models/claude-pool.ts';
import { ledgerPath } from '../../src/models/ledger.ts';
import { SettingsService, settingsMethods } from '../../src/settings.ts';
import type { Account, Pool, Provider } from '../../src/protocol.ts';
import type { Asker, AskRequest } from '../../src/models/acp-oneshot.ts';
import { skipOnWindows } from '../helpers/platform.ts';

function acct(id: string, opts: { provider?: Provider; room?: number; blocked?: boolean } = {}): Account {
  const a: Account = { id, provider: opts.provider ?? 'claude', title: id, configDir: `/tmp/no-such/${id}` };
  if (opts.room !== undefined || opts.blocked) {
    a.usage = {
      windows: opts.room === undefined ? [] : [{ kind: 'five_hour', title: '5-hour', remainingPercent: opts.room }],
      readAt: new Date().toISOString(),
      source: 'live',
      ...(opts.blocked ? { blocked: true } : {}),
    };
  }
  return a;
}

type Reply = CliResponse | ((req: CliRequest) => CliResponse | Promise<CliResponse>);

// claudePath: a stand-in program (fakeClaude) run for real, in place of the
// function; registry sees each one start and go.
function setup(o: { accounts?: Account[]; pools?: Pool[]; pool?: string | null; providers?: Provider[] | null; replies?: Reply[]; askers?: Partial<Record<Provider, Asker>>; claudePath?: string | null; registry?: { add(pid: number): void; remove(pid: number): void } } = {}) {
  const home = tmpDir();
  ensureHome(home);
  let accounts = o.accounts ?? [acct('claude-main', { room: 50 }), acct('claude-1', { room: 80 }), acct('claude-2', { room: 90 }), acct('codex-main', { provider: 'codex', room: 90 })];
  const pools = o.pools ?? [
    { id: 'claude', title: 'Claude', accountIds: ['claude-main', 'claude-1'] },
    { id: 'work', title: 'Work', accountIds: ['claude-2'] },
    { id: 'everything', title: 'Everything', accountIds: ['codex-main', 'claude-main'] },
  ];
  const settings: ModelSettings = { privateFolders: [], pool: o.pool === undefined ? 'claude' : o.pool, ...(o.providers !== undefined ? { providers: o.providers } : {}) };
  const cli: CliRequest[] = [];
  const ranDry: string[] = [];
  const signedOut: string[] = [];
  const replies = [...(o.replies ?? [])];
  const clock = new FakeClock();
  const models = new Models({
    home,
    clock,
    log: nullLogger,
    settings: () => settings,
    claudePath: o.claudePath === null ? undefined : (o.claudePath ?? '/fake/claude'),
    registry: o.registry,
    askers: o.askers,
    poolHost: {
      pool: (id) => {
        const pool = pools.find((p) => p.id === id);
        return pool ? { pool, accounts: pool.accountIds.map((x) => accounts.find((a) => a.id === x)).filter((a): a is Account => !!a) } : undefined;
      },
      ranDry: (id) => {
        ranDry.push(id);
        accounts = accounts.map((a) => (a.id === id ? { ...a, usage: { windows: [], readAt: '', source: 'live' as const, blocked: true } } : a));
      },
      signedOut: (id) => {
        signedOut.push(id);
        accounts = accounts.map((a) => (a.id === id ? { ...a, signedOut: true } : a));
      },
    },
    ...(o.claudePath
      ? {}
      : {
          askCli: async (req: CliRequest) => {
            cli.push(req);
            const r = replies.shift() ?? { ok: true, text: 'ok' };
            return typeof r === 'function' ? r(req) : r;
          },
        }),
  });
  const ledger = () => (fs.existsSync(ledgerPath(home)) ? fs.readFileSync(ledgerPath(home), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  return { home, settings, models, clock, cli, ranDry, signedOut, ledger, setAccounts: (a: Account[]) => (accounts = a) };
}

test('pool: a call runs on the pool login with the most room, and the usage file says which, without the text', async () => {
  const s = setup({ replies: [{ ok: true, text: ' Librarian picks a pool \n', inputTokens: 667, outputTokens: 15, notionalUsd: 0.00026 }] });
  const r = await s.models.generate({ feature: 'titles', prompt: 'secret words', system: 'Name it' });
  assert.ok(r.ok);
  assert.equal(r.value, 'Librarian picks a pool');
  assert.equal(r.model, 'claude-haiku-5-5 on claude-1');
  assert.equal(r.tokens, 682);
  assert.equal(r.notionalUsd, 0.00026);
  assert.equal(s.cli.length, 1);
  assert.equal(s.cli[0].account.id, 'claude-1');
  assert.equal(s.cli[0].model, 'claude-haiku-5-5');
  assert.equal(s.cli[0].system, 'Name it');
  assert.equal(s.cli[0].user, 'secret words');
  assert.equal(s.cli[0].cwd, path.join(s.home, 'models', 'cli'));
  const lines = s.ledger();
  assert.equal(lines.length, 1);
  assert.equal(lines[0].accountId, 'claude-1');
  assert.equal(lines[0].notionalUsd, 0.00026);
  assert.equal(lines[0].costUsd, undefined, 'not spent');
  assert.ok(!JSON.stringify(lines).includes('secret'));
});

test('pool: it stays on the login it used last while that has room, then moves', async () => {
  const s = setup();
  await s.models.generate({ feature: 'titles', prompt: 'a' });
  assert.equal(s.cli[0].account.id, 'claude-1');
  // claude-main now has more room, but claude-1 is still fine: stay.
  s.setAccounts([acct('claude-main', { room: 95 }), acct('claude-1', { room: 40 })]);
  await s.models.generate({ feature: 'titles', prompt: 'b' });
  assert.equal(s.cli[1].account.id, 'claude-1');
  // Under 1%: move.
  s.setAccounts([acct('claude-main', { room: 95 }), acct('claude-1', { room: 0.5 })]);
  await s.models.generate({ feature: 'titles', prompt: 'c' });
  assert.equal(s.cli[2].account.id, 'claude-main');
});

test('pool: a login that answers it is out of room counts as run dry, and the next one answers', async () => {
  const s = setup({ replies: [{ ok: false, timedOut: false, limit: true, message: "claude: You've hit your limit" }, { ok: true, text: 'Title' }] });
  const r = await s.models.generate({ feature: 'titles', prompt: 'a' });
  assert.ok(r.ok);
  assert.deepEqual(s.cli.map((c) => c.account.id), ['claude-1', 'claude-main']);
  assert.deepEqual(s.ranDry, ['claude-1']);
  const lines = s.ledger();
  assert.deepEqual(lines.map((l) => [l.accountId, l.ok]), [['claude-1', false], ['claude-main', true]]);
});

test('pool: with every login out of room it says no-room, though a pool is there', async () => {
  const s = setup({ accounts: [acct('claude-main', { room: 0.3 }), acct('claude-1', { blocked: true })] });
  const r = await s.models.generate({ feature: 'projects', prompt: 'a' });
  assert.equal(r.ok ? 'sent' : r.reason, 'no-room');
  assert.match(r.ok ? '' : r.message, /Every login in Claude is out of room/);
  assert.equal(s.cli.length, 0);
  assert.equal(s.models.unavailable(), undefined, 'a pool with a Claude login is there, just out of room');
});

test('pool: a login that fails some other way says so, and is not counted as run dry', async () => {
  const s = setup({ replies: [{ ok: false, timedOut: false, limit: false, message: 'claude: something broke' }] });
  const r = await s.models.generate({ feature: 'titles', prompt: 'a' });
  assert.equal(r.ok ? 'sent' : r.reason, 'provider');
  assert.match(r.ok ? '' : r.message, /something broke/);
  assert.equal(s.cli.length, 1);
  assert.equal(s.ranDry.length, 0);

  const slow = setup({ replies: [{ ok: false, timedOut: true, limit: false, message: 'claude: timed out' }] });
  const r2 = await slow.models.generate({ feature: 'titles', prompt: 'a' });
  assert.equal(r2.ok ? 'sent' : r2.reason, 'timeout');
});

test('pool: null, a pool that is gone or one with no small-job login says no-pool, and unavailable() says so', async () => {
  for (const pool of [null, 'nope', 'cursor-only']) {
    const s = setup({
      pool,
      accounts: [acct('claude-main', { room: 50 }), acct('cursor-main', { provider: 'cursor' })],
      pools: [{ id: 'claude', title: 'Claude', accountIds: ['claude-main'] }, { id: 'cursor-only', title: 'Cursor', accountIds: ['cursor-main'] }],
    });
    assert.equal(s.models.unavailable(), 'Needs a pool to run on', String(pool));
    const r = await s.models.generate({ feature: 'titles', prompt: 'a' });
    assert.equal(r.ok ? 'sent' : r.reason, 'no-pool', String(pool));
    assert.equal(s.cli.length, 0);
  }
  assert.equal(setup().models.unavailable(), undefined, 'a pool with a Claude login is enough');
});

test('pool: only the pool\'s Claude logins are used, never a noted login outside it or a Codex one', async () => {
  const s = setup({ pool: 'everything' });
  await s.models.generate({ feature: 'titles', prompt: 'a' });
  assert.deepEqual(s.cli.map((c) => c.account.id), ['claude-main']);
  const work = setup({ pool: 'work' });
  await work.models.generate({ feature: 'titles', prompt: 'a' });
  assert.deepEqual(work.cli.map((c) => c.account.id), ['claude-2'], 'only when Alex picks that pool');
});

test('pool: when Claude logins in a mixed pool are out of room, small jobs spill over in pool order and return to Claude once it has room', async () => {
  const grokSeen: string[] = [];
  const ocSeen: string[] = [];
  let grokReply: CliResponse = { ok: true, text: 'From Grok' };
  const s = setup({
    pool: 'main',
    pools: [
      { id: 'main', title: 'Main', accountIds: ['claude-1', 'claude-3', 'antigravity-main', 'grok-main', 'codex-main', 'opencode-main'] },
      // Separate pool (e.g. Work): must never be touched even when Main is dry.
      { id: 'work', title: 'Work', accountIds: ['claude-2'] },
    ],
    accounts: [
      acct('claude-1', { blocked: true }),
      acct('claude-3', { room: 0.4 }),
      acct('antigravity-main', { provider: 'antigravity', room: 50 }),
      acct('grok-main', { provider: 'grok', room: 100 }),
      acct('codex-main', { provider: 'codex', room: 80 }),
      acct('opencode-main', { provider: 'opencode' }),
      acct('claude-2', { room: 90 }),
    ],
    askers: {
      grok: async (req) => {
        grokSeen.push(req.account.id);
        return grokReply;
      },
      opencode: async (req) => {
        ocSeen.push(req.account.id);
        return { ok: true, text: 'From OpenCode' };
      },
      // Defense in depth: an asker for a smallJobs: false provider is never called.
      antigravity: async () => {
        throw new Error('antigravity must never take small jobs');
      },
    },
  });

  // 1. Both Claude logins are out of room -> spills to Grok (first small-job provider in Main after Claude).
  const r1 = await s.models.generate({ feature: 'wake-when', prompt: 'after Christmas', strong: true });
  assert.ok(r1.ok);
  assert.equal(r1.value, 'From Grok');
  assert.equal(r1.model, 'grok default on grok-main', 'non-Claude answer never claims OPUS');
  assert.equal(s.cli.length, 0);
  assert.deepEqual(grokSeen, ['grok-main']);
  assert.deepEqual(ocSeen, []);
  assert.equal(s.ledger().at(-1).model, 'grok default');

  // 2. Grok hits its limit -> marked ranDry and spills on to OpenCode in Main.
  grokReply = { ok: false, timedOut: false, limit: true, message: 'grok-main is out of Grok usage (402)' };
  const r2 = await s.models.generate({ feature: 'titles', prompt: 'hello' });
  assert.ok(r2.ok);
  assert.equal(r2.value, 'From OpenCode');
  assert.equal(r2.model, 'opencode default on opencode-main');
  assert.deepEqual(s.ranDry, ['grok-main']);
  assert.deepEqual(ocSeen, ['opencode-main']);
  assert.equal(s.ledger().at(-1).model, 'opencode default');

  // 3. Once a Claude login in Main has room again, small jobs return to Claude first.
  s.setAccounts([
    acct('claude-1', { room: 60 }),
    acct('claude-3', { room: 0.4 }),
    acct('grok-main', { provider: 'grok', room: 100 }),
    acct('opencode-main', { provider: 'opencode' }),
    acct('claude-2', { room: 90 }),
  ]);
  const r3 = await s.models.generate({ feature: 'titles', prompt: 'back on claude' });
  assert.ok(r3.ok);
  assert.equal(r3.model, 'claude-haiku-5-5 on claude-1');
  assert.deepEqual(s.cli.map((c) => c.account.id), ['claude-1']);
});

test('pool: a non-limit error on one provider spills to the next small-job provider in the pool, never into another pool', async () => {
  const ocSeen: string[] = [];
  const s = setup({
    pool: 'main',
    pools: [
      { id: 'main', title: 'Main', accountIds: ['claude-1', 'claude-3', 'grok-main', 'opencode-main'] },
      { id: 'work', title: 'Work', accountIds: ['claude-2'] },
    ],
    accounts: [
      acct('claude-1', { blocked: true }),
      acct('claude-3', { blocked: true }),
      acct('grok-main', { provider: 'grok', room: 100 }),
      acct('opencode-main', { provider: 'opencode' }),
      acct('claude-2', { room: 90 }),
    ],
    askers: {
      grok: async () => ({ ok: false, timedOut: false, limit: false, message: 'Grok needs a sign-in: grok login.' }),
      opencode: async (req) => {
        ocSeen.push(req.account.id);
        return { ok: true, text: 'Recovered on OpenCode' };
      },
    },
  });

  const r = await s.models.generate({ feature: 'titles', prompt: 'a' });
  assert.ok(r.ok);
  assert.equal(r.value, 'Recovered on OpenCode');
  assert.equal(r.model, 'opencode default on opencode-main');
  assert.deepEqual(s.ranDry, [], 'non-limit error does not mark login ranDry');
  assert.deepEqual(ocSeen, ['opencode-main']);
  assert.deepEqual(s.cli, [], 'work pool claude-2 was never touched');

  // If every small-job login in Main is out of room, it fails with no-room rather than touching Work.
  const dry = setup({
    pool: 'main',
    pools: [
      { id: 'main', title: 'Main', accountIds: ['claude-1', 'codex-main'] },
      { id: 'work', title: 'Work', accountIds: ['claude-2'] },
    ],
    accounts: [acct('claude-1', { blocked: true }), acct('codex-main', { provider: 'codex', room: 90 }), acct('claude-2', { room: 95 })],
  });
  const rDry = await dry.models.generate({ feature: 'titles', prompt: 'a' });
  assert.equal(rDry.ok ? 'sent' : rDry.reason, 'no-room');
  assert.match(rDry.ok ? '' : rDry.message, /Every login in Main is out of room/);
  assert.deepEqual(dry.cli, []);
});

test('pool: a Codex small-model auth error marks the login signed out, fails over to the next login, and skips it on later calls', async () => {
  const codexSeen: string[] = [];
  const s = setup({
    pool: 'main',
    pools: [{ id: 'main', title: 'Main', accountIds: ['codex-main', 'codex-2'] }],
    accounts: [acct('codex-main', { provider: 'codex', room: 90 }), acct('codex-2', { provider: 'codex', room: 50 })],
    askers: {
      codex: async (req) => {
        codexSeen.push(req.account.id);
        if (req.account.id === 'codex-main') {
          return { ok: false, timedOut: false, limit: false, auth: true, message: 'codex: Your access token could not be refreshed because your refresh token was already used.' };
        }
        return { ok: true, text: 'From codex-2' };
      },
    },
  });

  const r1 = await s.models.generate({ feature: 'titles', prompt: 'hello' });
  assert.ok(r1.ok);
  assert.equal(r1.value, 'From codex-2');
  assert.deepEqual(s.signedOut, ['codex-main']);
  assert.deepEqual(codexSeen, ['codex-main', 'codex-2']);

  // Subsequent calls skip codex-main straight away instead of hammering it.
  const r2 = await s.models.generate({ feature: 'titles', prompt: 'world' });
  assert.ok(r2.ok);
  assert.deepEqual(codexSeen, ['codex-main', 'codex-2', 'codex-2']);
});

test('pool: classify and extract ask for structured output and read it', async () => {
  const s = setup({ replies: [{ ok: true, text: '{"label":"bug"}' }, { ok: true, text: '{"name":"Walkies","owner":null}' }] });
  const c = await s.models.classify({ feature: 't', text: 'Fix the login bug', labels: ['bug', 'feature'] });
  assert.ok(c.ok);
  assert.equal(c.value, 'bug');
  assert.deepEqual((s.cli[0].jsonSchema as any).properties.label.enum, ['bug', 'feature']);
  const e = await s.models.extract({ feature: 't', text: 'Walkies', fields: { name: 'the app', owner: 'who owns it' } });
  assert.ok(e.ok);
  assert.deepEqual(e.value, { name: 'Walkies', owner: null });
  assert.deepEqual((s.cli[1].jsonSchema as any).required, ['name', 'owner']);
});

test('pool: private folders never reach the pool either', async () => {
  const s = setup();
  s.settings.privateFolders = ['/work/client'];
  const r = await s.models.generate({ feature: 'titles', prompt: 'a', cwd: '/work/client/app' });
  assert.equal(r.ok ? 'sent' : r.reason, 'private');
  assert.equal(s.cli.length, 0);
});

test('pool: at most 2 CLIs at once', async () => {
  let live = 0;
  let most = 0;
  const releases: (() => void)[] = [];
  const slow: Reply = () =>
    new Promise<CliResponse>((resolve) => {
      live++;
      most = Math.max(most, live);
      releases.push(() => {
        live--;
        resolve({ ok: true, text: 'x' });
      });
    });
  const s = setup({ replies: [slow, slow, slow, slow] });
  const calls = [1, 2, 3, 4].map((i) => s.models.generate({ feature: 't', prompt: String(i) }));
  for (let i = 0; i < 20 && releases.length < 4; i++) {
    await new Promise((r) => setImmediate(r));
    releases.splice(0).forEach((f) => f());
  }
  const results = await Promise.all(calls);
  assert.ok(results.every((r) => r.ok));
  assert.equal(most, 2);
});

test('pool: Codex answers after Claude by default even when listed later in the pool, and custom models.providers controls the exact order and inclusion', async () => {
  const seen: string[] = [];
  let codexReply: CliResponse = { ok: true, text: 'From Codex' };
  const s = setup({
    pool: 'main',
    pools: [{ id: 'main', title: 'Main', accountIds: ['claude-1', 'grok-main', 'codex-main', 'opencode-main'] }],
    accounts: [
      acct('claude-1', { blocked: true }),
      acct('grok-main', { provider: 'grok', room: 100 }),
      acct('codex-main', { provider: 'codex', room: 80 }),
      acct('opencode-main', { provider: 'opencode' }),
    ],
    askers: {
      codex: async (req) => {
        seen.push(`codex:${req.account.id}`);
        return codexReply;
      },
      grok: async (req) => {
        seen.push(`grok:${req.account.id}`);
        return { ok: true, text: 'From Grok' };
      },
      opencode: async (req) => {
        seen.push(`opencode:${req.account.id}`);
        return { ok: true, text: 'From OpenCode' };
      },
    },
  });

  // Default order: Claude -> Codex -> pool order (Grok, OpenCode).
  const r1 = await s.models.generate({ feature: 'titles', prompt: 'hello' });
  assert.ok(r1.ok);
  assert.equal(r1.value, 'From Codex');
  assert.equal(r1.model, 'codex default on codex-main');
  assert.deepEqual(seen, ['codex:codex-main']);

  // Custom order: Grok first, then Codex (omitting OpenCode and Claude).
  s.settings.providers = ['grok', 'codex'];
  s.setAccounts([
    acct('claude-1', { room: 90 }),
    acct('grok-main', { provider: 'grok', room: 100 }),
    acct('codex-main', { provider: 'codex', room: 80 }),
    acct('opencode-main', { provider: 'opencode' }),
  ]);
  const r2 = await s.models.generate({ feature: 'titles', prompt: 'custom first' });
  assert.ok(r2.ok);
  assert.equal(r2.value, 'From Grok');
  assert.equal(s.cli.length, 0, 'Claude was omitted from custom models.providers');

  // If both listed providers are dry, omitted providers (Claude, OpenCode) are not touched.
  s.setAccounts([
    acct('claude-1', { room: 90 }),
    acct('grok-main', { provider: 'grok', blocked: true }),
    acct('codex-main', { provider: 'codex', blocked: true }),
    acct('opencode-main', { provider: 'opencode' }),
  ]);
  const r3 = await s.models.generate({ feature: 'titles', prompt: 'all listed dry' });
  assert.equal(r3.ok ? 'sent' : r3.reason, 'no-room');
  assert.equal(s.cli.length, 0);

  // Explicit empty custom list reports no-pool.
  s.settings.providers = [];
  assert.equal(s.models.unavailable(), 'Needs a pool to run on');
  const r4 = await s.models.generate({ feature: 'titles', prompt: 'empty' });
  assert.equal(r4.ok ? 'sent' : r4.reason, 'no-pool');

  // Resetting to null restores default order (Claude first when it has room).
  s.settings.providers = null;
  codexReply = { ok: true, text: 'Unused' };
  const r5 = await s.models.generate({ feature: 'titles', prompt: 'reset' });
  assert.ok(r5.ok);
  assert.equal(r5.model, 'claude-haiku-5-5 on claude-1');
});

test('settings: models.pool is a pool id or null, and models.providers validates, deduplicates and resets', () => {
  const home = tmpDir();
  ensureHome(home);
  const cfg = testConfig(home);
  const svc = new SettingsService({ config: cfg, publish: () => {}, poolIds: () => ['claude', 'work'] });
  const m = settingsMethods(svc);
  assert.equal(svc.get().models.pool, 'claude');
  assert.equal(svc.get().models.providers, null);
  assert.throws(() => m['settings.update']({ models: { pool: 'nope' } }), /No pool called nope. Pools: claude, work/);
  assert.throws(() => m['settings.update']({ models: { pool: 3 } }), /pool id or null/);
  assert.throws(() => m['settings.update']({ models: { providers: 'codex' } }), /list of providers or null/);
  assert.throws(() => m['settings.update']({ models: { providers: ['cursor'] } }), /models\.providers entries must be one of/);
  assert.throws(() => m['settings.update']({ models: { providers: ['antigravity'] } }), /models\.providers entries must be one of/);
  m['settings.update']({ models: { pool: 'work', providers: ['codex', 'claude', 'codex', 'grok'] } });
  assert.equal(cfg.models.pool, 'work');
  assert.deepEqual(cfg.models.providers, ['codex', 'claude', 'grok']);
  assert.deepEqual(svc.get().models.providers, ['codex', 'claude', 'grok']);
  assert.equal(readRunnerJson(home).models?.pool, 'work');
  assert.deepEqual(readRunnerJson(home).models?.providers, ['codex', 'claude', 'grok']);
  m['settings.update']({ models: { pool: null, providers: null } });
  assert.equal(svc.get().models.pool, null);
  assert.equal(svc.get().models.providers, null);
  assert.equal(readRunnerJson(home).models?.pool, null);
  assert.equal(readRunnerJson(home).models?.providers, undefined);
});

test('cli: the arguments keep everything of Alex\'s setup out and never use --bare', () => {
  const args = cliArgs({ model: 'claude-haiku-5-5', system: 'Name it', jsonSchema: { type: 'object' } });
  for (const flag of ['-p', '--no-session-persistence', '--strict-mcp-config', '--disable-slash-commands']) assert.ok(args.includes(flag), flag);
  const after = (f: string) => args[args.indexOf(f) + 1];
  assert.equal(after('--model'), 'claude-haiku-5-5');
  assert.equal(after('--mcp-config'), '{"mcpServers":{}}');
  assert.equal(after('--tools'), '');
  assert.equal(after('--setting-sources'), '');
  assert.equal(after('--effort'), 'low');
  assert.equal(after('--output-format'), 'json');
  assert.equal(after('--system-prompt'), 'Name it');
  assert.equal(after('--json-schema'), '{"type":"object"}');
  assert.ok(!args.includes('--bare'), '--bare skips the keychain, where the login is');
  assert.notEqual(cliArgs({ model: 'm' })[cliArgs({ model: 'm' }).indexOf('--system-prompt') + 1], '', 'never the CLI\'s own long system prompt');
});

test('cli: readReply reads answers, structured output, limits and errors', () => {
  const ok = readReply('{"subtype":"success","is_error":false,"result":"Title","total_cost_usd":0.0003,"usage":{"input_tokens":2,"cache_read_input_tokens":665,"output_tokens":15}}\n', '', 0);
  assert.deepEqual(ok, { ok: true, text: 'Title', inputTokens: 667, outputTokens: 15, notionalUsd: 0.0003 });
  const structured = readReply('{"subtype":"success","is_error":false,"result":"{\\"label\\":\\"bug\\"}","structured_output":{"label":"bug"}}', '', 0);
  assert.equal(structured.ok && structured.text, '{"label":"bug"}');
  const limit = readReply('{"subtype":"success","is_error":true,"result":"You\'ve hit your limit · resets 5am"}', '', 1);
  assert.equal(!limit.ok && limit.limit, true);
  const shortLimit = readReply('{"subtype":"success","is_error":true,"result":"You\'ve hit your 5-hour limit"}', '', 1);
  assert.equal(!shortLimit.ok && shortLimit.limit, true);
  const status = readReply('{"subtype":"success","is_error":true,"result":"Rate limited","api_error_status":429}', '', 1);
  assert.equal(!status.ok && status.limit, true);
  const bad = readReply('[claude-code:unrecognized_model] {"model":"x"}\n{"subtype":"success","is_error":true,"result":"There\'s an issue with the selected model","api_error_status":404}', '', 0);
  assert.equal(!bad.ok && bad.limit, false);
  assert.match(!bad.ok ? bad.message : '', /issue with the selected model/);
  const garbage = readReply('', 'Error: not logged in\n', 1);
  assert.equal(garbage.ok, false);
  assert.match(!garbage.ok ? garbage.message : '', /exited 1 with no answer: Error: not logged in/);
});

// A stand-in for the claude binary: echoes what it was given as a CLI
// answer, or sleeps for ever when told to. Started to take its question
// later (--input-format stream-json), it answers each line on stdin with
// the lines the real one prints, the result last, and goes on running after
// stdin ends, as only being stopped should end it. It gives up by itself
// after a minute, so a failed test leaves nothing behind.
function fakeClaude(dir: string): string {
  const file = path.join(dir, 'claude');
  fs.writeFileSync(
    file,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
const result = (input) => ({ subtype: 'success', is_error: false, result: JSON.stringify({ input, args, pid: process.pid, configDir: process.env.CLAUDE_CONFIG_DIR ?? null, cwd: process.cwd() }), total_cost_usd: 0.0002, usage: { input_tokens: 1, output_tokens: 1 } });
const giveUp = setTimeout(() => process.exit(3), 60000);
if (args.includes('--input-format')) {
  let buf = '';
  process.stdin.on('data', (d) => {
    buf += d;
    for (let nl = buf.indexOf('\\n'); nl >= 0; nl = buf.indexOf('\\n')) {
      const said = JSON.parse(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
      const text = said.message.content;
      if (said.type !== 'user' || said.message.role !== 'user' || text === 'hang') continue;
      if (text === 'die') return process.stderr.write('Error: the model fell over\\n', () => process.exit(1));
      console.log(JSON.stringify({ type: 'system', subtype: 'init', tools: [] }));
      console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'not the "result" line' }] } }));
      // Split across two writes, as a long line can arrive.
      const line = JSON.stringify({ type: 'result', ...result(text) });
      process.stdout.write(line.slice(0, 20));
      setTimeout(() => process.stdout.write(line.slice(20) + '\\n'), 20);
    }
  });
} else {
  let input = '';
  process.stdin.on('data', (d) => (input += d));
  process.stdin.on('end', () => {
    if (input === 'hang') return;
    console.log(JSON.stringify(result(input)));
    clearTimeout(giveUp);
  });
}
`,
    { mode: 0o755 },
  );
  return file;
}

// Waits for something a stopped process does a moment later (its exit).
async function until(what: string, done: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !done(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(done(), what);
}

const NO_FAKE_CLAUDE_ON_WINDOWS = skipOnWindows('these start claude itself, and Windows cannot start a script as a program (the real one is claude.exe)');

test('cli: askCli sends the prompt on stdin, runs in the empty folder on the login\'s config dir, and times out', skipOnWindows('askCli starts claude itself, and Windows cannot start a script as a program (the real one is claude.exe)'), async () => {
  const dir = tmpDir();
  const claudePath = fakeClaude(dir);
  const added: number[] = [];
  const removed: number[] = [];
  const registry = { add: (pid: number) => added.push(pid), remove: (pid: number) => removed.push(pid) };
  const cwd = path.join(dir, 'models', 'cli');
  const account = { ...acct('claude-1'), configDir: path.join(dir, 'claude-1') };
  const r = await askCli({ claudePath, account, model: 'claude-haiku-5-5', system: 'S', user: 'a long thread\nwith lines', cwd, timeoutMs: 10_000, registry });
  assert.ok(r.ok, !r.ok ? r.message : '');
  const seen = JSON.parse(r.text);
  assert.equal(seen.input, 'a long thread\nwith lines');
  assert.ok(!seen.args.includes('a long thread\nwith lines'), 'the prompt is not an argument');
  assert.equal(seen.configDir, account.configDir);
  assert.equal(fs.realpathSync(seen.cwd), fs.realpathSync(cwd));
  assert.equal(added.length, 1);
  assert.deepEqual(removed, added);

  const hung = await askCli({ claudePath, account, model: 'm', user: 'hang', cwd, timeoutMs: 300, registry });
  assert.equal(!hung.ok && hung.timedOut, true);
  assert.equal(removed.length, 2);
});


test('Codex pool: titles, librarian JSON, summaries and strong decisions use GPT and record its actual model', async () => {
  const home = tmpDir();
  const calls: AskRequest[] = [];
  const accounts = [acct('codex-main', { provider: 'codex', room: 80 })];
  accounts[0].defaultModel = 'gpt-6.1-sol';
  accounts[0].models = [{ id: 'gpt-6-luna', title: 'Luna', model: 'gpt-6-luna' }];
  const settings: ModelSettings = { pool: 'codex', privateFolders: ['/private/client'] };
  const replies = ['A useful title', '{"project":"Threadbear"}', 'A short summary', 'Thursday'];
  const models = new Models({
    home, clock: new FakeClock(), log: nullLogger, settings: () => settings,
    poolHost: { pool: (id) => id === 'codex' ? { pool: { id, title: 'Codex', accountIds: accounts.map(a => a.id) }, accounts } : undefined, ranDry: () => {} },
    askers: { codex: async (req) => { calls.push(req); return { ok: true, text: replies.shift()!, model: req.model, inputTokens: 5, outputTokens: 2 }; } },
  });
  assert.equal(models.unavailable(), undefined);
  const title = await models.generate({ feature: 'titles', prompt: 'Name this thread' });
  assert.ok(title.ok && title.value === 'A useful title');
  assert.ok(title.ok && title.model === 'gpt-6-luna on codex-main');
  const librarian = await models.extract({ feature: 'librarian', text: 'Building Threadbear', fields: { project: 'the project' } });
  assert.ok(librarian.ok && librarian.value.project === 'Threadbear');
  await models.summarize({ feature: 'summary', text: 'Some text' });
  await models.generate({ feature: 'wake', prompt: 'When?', strong: true });
  assert.deepEqual(calls.map(c => c.model), ['gpt-6-luna', 'gpt-6-luna', 'gpt-6-luna', 'gpt-6.1-sol']);
  assert.ok(calls[1].jsonSchema);
  const lines = fs.readFileSync(ledgerPath(home), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(lines.map(l => l.model), calls.map(c => c.model));
  const privateCall = await models.generate({ feature: 'titles', prompt: 'secret', cwd: '/private/client/app' });
  assert.equal(!privateCall.ok && privateCall.reason, 'private');
  assert.equal(calls.length, 4);
});


test('Codex pool: a limited login retries within its pool and a missing Luna catalogue uses the login default', async () => {
  const home = tmpDir();
  const calls: string[] = [];
  const accounts = [acct('codex-1', { provider: 'codex', room: 90 }), acct('codex-2', { provider: 'codex', room: 70 })];
  accounts.forEach(a => { a.defaultModel = 'gpt-default'; });
  const dry: string[] = [];
  const models = new Models({ home, clock: new FakeClock(), log: nullLogger,
    settings: () => ({ pool: 'codex', privateFolders: [] }),
    poolHost: { pool: () => ({ pool: { id: 'codex', title: 'Codex', accountIds: accounts.map(a => a.id) }, accounts }), ranDry: id => { dry.push(id); } },
    askers: { codex: async req => {
      calls.push(req.account.id);
      assert.equal(req.model, 'gpt-default');
      return calls.length === 1 ? { ok: false, timedOut: false, limit: true, message: 'Usage limit' } : { ok: true, text: 'done', model: 'gpt-actual' };
    } },
  });
  const result = await models.summarize({ feature: 'summary', text: 'short text' });
  assert.ok(result.ok && result.model === 'gpt-actual on codex-2');
  assert.deepEqual(calls, ['codex-1', 'codex-2']);
  assert.deepEqual(dry, ['codex-1']);
});

test('cli: one started ahead has the same lock-down, takes its question as a line and gives its answer from the result line', () => {
  const args = warmCliArgs({ model: 'claude-haiku-5-5', system: 'Find it' });
  const cold = cliArgs({ model: 'claude-haiku-5-5', system: 'Find it' });
  const format = ['--output-format', 'stream-json', '--input-format', 'stream-json', '--verbose'];
  assert.deepEqual(args.filter((a) => !format.includes(a)), cold.filter((a) => a !== '--output-format' && a !== 'json'), 'everything else as a print-mode call has it');
  const after = (f: string) => args[args.indexOf(f) + 1];
  assert.equal(after('--output-format'), 'stream-json');
  assert.equal(after('--input-format'), 'stream-json');
  assert.ok(args.includes('--verbose'), 'the CLI refuses stream-json output in print mode without it');
  assert.equal(after('--effort'), 'low');
  assert.equal(after('--system-prompt'), 'Find it');
});

test('cli: a CLI started ahead answers one question and is stopped after it, an answer or not', NO_FAKE_CLAUDE_ON_WINDOWS, async () => {
  const dir = tmpDir();
  const claudePath = fakeClaude(dir);
  const added: number[] = [];
  const removed: number[] = [];
  const registry = { add: (pid: number) => added.push(pid), remove: (pid: number) => removed.push(pid) };
  const cwd = path.join(dir, 'models', 'cli');
  const account = { ...acct('claude-1'), configDir: path.join(dir, 'claude-1') };
  const start = () => warmCli({ claudePath, account, model: 'claude-haiku-5-5', system: 'S', cwd, registry });
  const gone = (pid: number | undefined) => until('its process is gone', () => removed.includes(pid!) && !groupAlive(pid!));

  const w = start();
  assert.ok(w.pid && w.ready());
  assert.deepEqual(added, [w.pid]);
  const r = await w.ask('which thread\nhas "the footage"?', 10_000);
  assert.ok(r.ok, !r.ok ? r.message : '');
  assert.deepEqual({ inputTokens: r.inputTokens, outputTokens: r.outputTokens, notionalUsd: r.notionalUsd }, { inputTokens: 1, outputTokens: 1, notionalUsd: 0.0002 });
  const seen = JSON.parse(r.text);
  assert.equal(seen.input, 'which thread\nhas "the footage"?');
  assert.equal(seen.pid, w.pid);
  assert.ok(!seen.args.some((a: string) => a.includes('footage')), 'the question is not an argument');
  assert.equal(seen.configDir, account.configDir);
  assert.equal(fs.realpathSync(seen.cwd), fs.realpathSync(cwd));
  assert.equal(w.ready(), false);
  await gone(w.pid);
  const again = await w.ask('another', 10_000);
  assert.equal(again.ok, false, 'one question each');

  const hung = start();
  const late = await hung.ask('hang', 300);
  assert.equal(!late.ok && late.timedOut, true);
  await gone(hung.pid);

  const dies = start();
  const dead = await dies.ask('die', 10_000);
  assert.match(!dead.ok ? dead.message : '', /exited 1 with no answer: Error: the model fell over/);
  await gone(dies.pid);

  const unasked = start();
  unasked.stop();
  unasked.stop();
  assert.equal(unasked.ready(), false);
  await gone(unasked.pid);
  assert.equal((await unasked.ask('too late', 10_000)).ok, false);

  const missing = warmCli({ claudePath: path.join(dir, 'no-such-claude'), account, model: 'm', system: 'S', cwd, registry });
  const none = await missing.ask('anyone?', 10_000);
  assert.match(!none.ok ? none.message : '', /Couldn't start claude/);
  assert.equal(missing.ready(), false);
  assert.deepEqual([...removed].sort(), [...added].sort(), 'every one that started is gone');
});

// The pool on the stand-in program, with each process it starts noted.
function warmSetup(o: Parameters<typeof setup>[0] = {}) {
  const added: number[] = [];
  const removed: number[] = [];
  const s = setup({ ...o, claudePath: fakeClaude(tmpDir()), registry: { add: (pid) => added.push(pid), remove: (pid) => removed.push(pid) } });
  const gone = (pid: number) => until(`process ${pid} is gone`, () => removed.includes(pid) && !groupAlive(pid));
  const allGone = () => until('every process started is gone', () => added.every((pid) => removed.includes(pid) && !groupAlive(pid)));
  return { ...s, added, removed, gone, allGone };
}

test('warm: a waiting call is answered by the CLI started ahead of it, on the login it would pick, and that CLI is gone after', NO_FAKE_CLAUDE_ON_WINDOWS, async () => {
  const s = warmSetup();
  assert.deepEqual(s.models.warm({ system: ' Find the thread ' }), { ok: true });
  assert.equal(s.models.isWarm(), true);
  assert.equal(s.added.length, 1);
  assert.deepEqual(s.ledger(), [], 'nothing has gone to the model');
  // Asked again while it waits: the same one.
  assert.deepEqual(s.models.warm({ system: 'Find the thread' }), { ok: true });
  assert.equal(s.added.length, 1);

  const r = await s.models.generate({ feature: 'ask', system: 'Find the thread', prompt: 'the footage one', waiting: true, timeoutMs: 10_000 });
  assert.ok(r.ok, !r.ok ? r.message : '');
  const seen = JSON.parse(r.value);
  assert.equal(seen.pid, s.added[0], 'the one started ahead answered');
  assert.equal(seen.input, 'the footage one');
  assert.equal(seen.configDir, '/tmp/no-such/claude-1', 'the login with the most room');
  assert.equal(seen.args[seen.args.indexOf('--system-prompt') + 1], 'Find the thread');
  assert.equal(seen.args[seen.args.indexOf('--model') + 1], 'claude-haiku-5-5');
  assert.equal(r.model, 'claude-haiku-5-5 on claude-1');
  assert.equal(s.added.length, 1, 'no second CLI');
  assert.equal(s.models.isWarm(), false);
  await s.gone(s.added[0]!);
  const lines = s.ledger();
  assert.equal(lines.length, 1);
  assert.deepEqual({ feature: lines[0].feature, job: lines[0].job, ok: lines[0].ok, accountId: lines[0].accountId, ahead: lines[0].ahead }, { feature: 'ask', job: 'generate', ok: true, accountId: 'claude-1', ahead: true });
  assert.ok(!JSON.stringify(lines).includes('footage'), 'never the text');
});

test('warm: a waiting call with none started ahead starts its own, and a call that is not waiting leaves the one ahead alone', NO_FAKE_CLAUDE_ON_WINDOWS, async () => {
  const s = warmSetup();
  const cold = await s.models.generate({ feature: 'ask', system: 'Find the thread', prompt: 'the footage one', waiting: true, timeoutMs: 10_000 });
  assert.ok(cold.ok, !cold.ok ? cold.message : '');
  const seen = JSON.parse(cold.value);
  assert.equal(seen.input, 'the footage one');
  assert.equal(seen.args[seen.args.indexOf('--output-format') + 1], 'json', 'a print-mode call');
  assert.equal(s.ledger()[0].ahead, undefined);
  await s.allGone();

  s.models.warm({ system: 'Find the thread' });
  const ahead = s.added.at(-1)!;
  const title = await s.models.generate({ feature: 'title', system: 'Find the thread', prompt: 'name it' });
  assert.ok(title.ok && JSON.parse(title.value).pid !== ahead);
  assert.equal(s.models.isWarm(), true, 'still there for the call it was started for');
  // Nor is it for a waiting call with another system prompt, which stops it.
  const other = await s.models.generate({ feature: 'ask', system: 'Something else', prompt: 'x', waiting: true, timeoutMs: 10_000 });
  assert.ok(other.ok && JSON.parse(other.value).pid !== ahead);
  assert.equal(s.models.isWarm(), false);
  await s.allGone();
});

test('warm: one nobody asks is stopped after 90 seconds, and when the runner stops', NO_FAKE_CLAUDE_ON_WINDOWS, async () => {
  const s = warmSetup();
  assert.equal(WARM_IDLE_MS, 90_000);
  s.models.warm({ system: 'Find the thread' });
  s.clock.advance(WARM_IDLE_MS - 1);
  assert.equal(s.models.isWarm(), true);
  // Asked for again meanwhile, it is the same one on the same clock.
  s.models.warm({ system: 'Find the thread' });
  s.clock.advance(1);
  assert.equal(s.models.isWarm(), false);
  await s.gone(s.added[0]!);
  assert.equal(s.clock.pending(), 0);

  // After that, the box asks for one again and gets a new one.
  s.models.warm({ system: 'Find the thread' });
  assert.equal(s.added.length, 2);
  assert.equal(s.models.isWarm(), true);
  s.models.stopWarm();
  assert.equal(s.models.isWarm(), false);
  assert.equal(s.clock.pending(), 0, 'its timer went with it');
  await s.allGone();
  s.models.stopWarm();
});

test('warm: a call that fails or times out leaves no CLI behind', NO_FAKE_CLAUDE_ON_WINDOWS, async () => {
  const s = warmSetup();
  s.models.warm({ system: 'Find the thread' });
  const failed = await s.models.generate({ feature: 'ask', system: 'Find the thread', prompt: 'die', waiting: true, timeoutMs: 10_000 });
  assert.equal(!failed.ok && failed.reason, 'provider');
  assert.match(!failed.ok ? failed.message : '', /exited 1 with no answer/);
  assert.equal(s.models.isWarm(), false);
  await s.allGone();

  s.models.warm({ system: 'Find the thread' });
  const late = await s.models.generate({ feature: 'ask', system: 'Find the thread', prompt: 'hang', waiting: true, timeoutMs: 300 });
  assert.equal(!late.ok && late.reason, 'timeout');
  assert.equal(s.models.isWarm(), false);
  await s.allGone();
  assert.equal(s.added.length, 2);
  assert.deepEqual(s.ledger().map((l) => [l.feature, l.ok, l.ahead]), [['ask', false, true], ['ask', false, true]]);
  assert.equal(s.clock.pending(), 0);
});

test('warm: one started for another call or login is replaced, and the call goes to the login the pool picks now', NO_FAKE_CLAUDE_ON_WINDOWS, async () => {
  const s = warmSetup();
  s.models.warm({ system: 'Find the thread' });
  s.models.warm({ system: 'Find the project' });
  assert.equal(s.added.length, 2, 'a new one for the new prompt');
  await s.gone(s.added[0]!);
  assert.equal(s.models.isWarm(), true);

  // claude-1 runs out of room before the question comes.
  s.setAccounts([acct('claude-main', { room: 50 }), acct('claude-1', { blocked: true })]);
  const r = await s.models.generate({ feature: 'ask', system: 'Find the project', prompt: 'which one', waiting: true, timeoutMs: 10_000 });
  assert.ok(r.ok, !r.ok ? r.message : '');
  assert.equal(r.model, 'claude-haiku-5-5 on claude-main');
  assert.notEqual(JSON.parse(r.value).pid, s.added[1], 'not the one started on the other login');
  assert.deepEqual([s.ledger()[0].accountId, s.ledger()[0].ahead], ['claude-main', undefined]);
  await s.allGone();
});

test('warm: no pool or no claude says so, and nothing is started for a pool another agent answers or with the CLI faked', NO_FAKE_CLAUDE_ON_WINDOWS, async () => {
  const none = warmSetup({ pool: null });
  const noPool = none.models.warm({ system: 'S' });
  assert.equal(!noPool.ok && noPool.reason, 'no-pool');
  const noClaude = setup({ claudePath: null }).models.warm({ system: 'S' });
  assert.equal(!noClaude.ok && noClaude.reason, 'off');

  const codexAsker: Asker = async () => ({ ok: true, text: 'codex says' });
  const codex = warmSetup({ pools: [{ id: 'claude', title: 'Codex only', accountIds: ['codex-main'] }], askers: { codex: codexAsker } });
  assert.deepEqual(codex.models.warm({ system: 'S' }), { ok: true });
  assert.equal(codex.models.isWarm(), false);
  const viaCodex = await codex.models.generate({ feature: 'ask', system: 'S', prompt: 'x', waiting: true, timeoutMs: 10_000 });
  assert.equal(viaCodex.ok && viaCodex.value, 'codex says');

  const faked = setup();
  assert.deepEqual(faked.models.warm({ system: 'S' }), { ok: true });
  assert.equal(faked.models.isWarm(), false);
  assert.deepEqual([...none.added, ...codex.added], []);
});

test('warm: a waiting call does not queue behind two background calls', async () => {
  let release: (() => void) | undefined;
  const held = new Promise<void>((r) => (release = r));
  // The background calls answer only once let go; the waiting one at once.
  const reply = async (req: CliRequest): Promise<CliResponse> => {
    if (req.user === 'c') return { ok: true, text: 'fast' };
    await held;
    return { ok: true, text: 'slow' };
  };
  const s = setup({ replies: [reply, reply, reply, reply] });
  const background = [s.models.generate({ feature: 'title', prompt: 'a' }), s.models.generate({ feature: 'title', prompt: 'b' })];
  // A third background call does wait for one of those two.
  const queued = s.models.generate({ feature: 'title', prompt: 'd' });
  const r = await s.models.generate({ feature: 'ask', prompt: 'c', waiting: true, timeoutMs: 20_000 });
  assert.equal(r.ok && r.value, 'fast');
  const sent = (user: string) => s.cli.find((c) => c.user === user);
  assert.equal(sent('c')!.timeoutMs, 20_000, 'with its own time limit');
  assert.equal(sent('a')!.timeoutMs, 60_000);
  assert.equal(sent('d'), undefined, 'still queued');
  release!();
  assert.deepEqual((await Promise.all([...background, queued])).map((x) => x.ok && x.value), ['slow', 'slow', 'slow']);
  // And the waiting call took no slot it then gave back: two at once still.
  assert.equal(s.cli.length, 4);
});
