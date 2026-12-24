#!/usr/bin/env node
// A stand-in runner for building and testing the app without the real one.
// It speaks docs/protocol.md over a WebSocket, serves fixture threads, fakes
// turns when you send a message, and can replay a 30 Hz stream on request.
//
// Usage:
//   node server.mjs --data-dir /tmp/tb-mock [--port 0] [--fixtures dir]... [--filler 16]
//                   [--ready-file FILE] [--exit-with-pid-file FILE] [--quiet]
//
// --exit-with-pid-file names a file holding the pid of the app it serves
// (Tools/dev-app.sh writes it): the mock exits once that app has quit, or
// once the file has been missing for two minutes (the instance was deleted
// or never started), so a debug app that's never stopped doesn't leave a
// mock behind.
//
// It writes <data-dir>/runner.json ({ port }) and <data-dir>/secrets/runner-token
// (random, 0600) so the app can point at it with --data-dir. Nothing touches
// the real runner's data folder unless you pass it, so don't.

import { WebSocketServer } from 'ws';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// The tour's sample threads, the runner's own (it runs TypeScript as it is).
import { SAMPLE_THREADS } from '../runner/src/samples.ts';
import { fileURLToPath } from 'node:url';
import { reviewDraft, reviewReply, sameDraft } from '../runner/src/reviews.ts';
import { authProof, isNonce, newNonce } from '../runner/src/rpc-auth.ts';
import { PROVIDER_INFO } from '../runner/src/providers.ts';
import { wellFormedJson } from '../runner/src/well-formed-json.ts';

// Outgoing JSON must have no lone UTF-16 surrogates (serde_json drops the
// whole WebSocket message), and text cuts / streaming deltas shouldn't split
// a surrogate pair either (runner/src/well-formed-json.ts, safe-cut.ts).
function wsJson(obj) {
  return wellFormedJson(JSON.stringify(obj));
}

function splitsPair(text, at) {
  if (at <= 0 || at >= text.length) return false;
  const before = text.charCodeAt(at - 1);
  const after = text.charCodeAt(at);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

function safeSlice(text, start, end = text.length) {
  const from = splitsPair(text, start) ? start + 1 : start;
  const to = splitsPair(text, end) ? end - 1 : end;
  return to <= from ? '' : text.slice(from, to);
}

// What a waiting (untrusted) demo patch gives once it's trusted, by file.
const waitingPatchGives = new Map();

const here = path.dirname(fileURLToPath(import.meta.url));
// What ps and Activity Monitor call it, so anyone finding it running sees
// it's the test stand-in, not their own runner. Its arguments stay, as the
// dev-app scripts know their mock by its --data-dir.
process.title = ['threadbear-test-mock-runner', ...process.argv.slice(2)].join(' ');
const args = parseArgs(process.argv.slice(2));
const dataDir = args['data-dir'];
if (!dataDir) {
  console.error('mock-runner: --data-dir is required (use a temp folder)');
  process.exit(2);
}
const realDataDir = path.join(process.env.HOME ?? '', 'Library/Application Support/Threadbear');
if (path.resolve(dataDir) === path.resolve(realDataDir)) {
  console.error('mock-runner: refusing to use the real runner data folder');
  process.exit(2);
}
// Resolved to absolute paths: image paths in events are built from these and
// the app reads them from its own working folder.
const fixtureDirs = (args.fixtures.length ? args.fixtures : defaultFixtureDirs()).map((dir) => path.resolve(dir));
const fillerCount = Number(args.filler ?? 0);
const quiet = Boolean(args.quiet);

// The model list a real runner learns from each account's CLI, and the
// default its settings name.
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const models = [
  { id: 'opus', model: 'claude-opus-5-5', supportsFastMode: true, title: 'Opus 5.5', description: 'For complex work and everyday tasks', effortLevels: EFFORTS },
  { id: 'claude-fable-5-1[1m]', model: 'claude-fable-5-1', title: 'Fable 5.1', description: 'For your toughest challenges', effortLevels: EFFORTS },
  { id: 'sonnet', model: 'claude-sonnet-5-5', title: 'Sonnet 5.5', description: 'Most efficient for simpler tasks', effortLevels: EFFORTS },
  { id: 'haiku', model: 'claude-haiku-5-5', title: 'Haiku 5.5', description: 'Fastest for quick answers', effortLevels: EFFORTS },
  { id: 'claude-haiku-4-5-20251001', model: 'claude-haiku-4-5-20251001', title: 'Haiku 4.5', description: 'Fastest for quick answers' },
  { id: 'claude-opus-5', model: 'claude-opus-5', title: 'Opus 5', description: 'Best for everyday, complex tasks', effortLevels: EFFORTS },
];
// Codex's list, as its model/list gives it: its own levels (up to ultra;
// the luna models stop at max) and a default level per model.
const CODEX_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
let nextPickerModels;
const codexModels = [
  { id: 'gpt-6.1-sol', model: 'gpt-6.1-sol', title: 'GPT-6.1-Sol', description: 'Frontier model for complex work', effortLevels: CODEX_EFFORTS, defaultEffort: 'low' },
  { id: 'gpt-6-luna', model: 'gpt-6-luna', title: 'GPT-6-Luna', description: 'Fast and affordable', effortLevels: CODEX_EFFORTS.slice(0, 5), defaultEffort: 'medium' },
  // Codex lists Persistent mode as a level of its own for the models that have it.
  { id: 'gpt-6.3-astra', supportsFastMode: true, model: 'gpt-6.3-astra', title: 'GPT-6.3-Astra', description: 'Our most capable and intuitive model', effortLevels: [...CODEX_EFFORTS, 'persistent'], defaultEffort: 'medium' },
];
// Usage as the runner reports it from Token Stats' limits.json and live
// readings, relative to now so reset times stay in the future. `extra`
// overrides any field: `windows` replaces both windows, `more` adds
// smaller ones after them, `readAgoMinutes` dates the reading.
const hoursFromNow = (h) => new Date(Date.now() + h * 3_600_000).toISOString();
function usage(fiveHour, weekly, { more = [], readAgoMinutes = 0, ...extra } = {}) {
  return {
    windows: [
      { kind: 'five_hour', title: '5-hour', remainingPercent: fiveHour, resetsAt: hoursFromNow(2) },
      { kind: 'weekly', title: 'Weekly', remainingPercent: weekly, resetsAt: hoursFromNow(70) },
      ...more,
    ],
    readAt: new Date(Date.now() - readAgoMinutes * 60_000).toISOString(),
    source: 'tokenStats',
    ...extra,
  };
}
// Mike's logins as the real runner lists them: the main one, claude-2 with
// his note (it's for work, so never picked for a new thread), a stale
// Token Stats reading, one at its limit, and Codex (Pro Lite has only a
// weekly window).
const tokenStatsAccounts = '~/.claude-logins';
// What Token Stats writes under every account when its last check failed:
// the app says it once, not under each one.
const couldntCheck = "Couldn't check usage just now, so these are its last numbers.";
let accounts = [
  {
    id: 'claude-main', provider: 'claude', title: 'alex@example.com', configDir: '~/.claude', defaultModel: 'claude-fable-5-1', models,
    email: 'alex@example.com', plan: 'Max',
    // Max plans lost the 5-hour window at the end of Oct 2026; Team and
    // Pro (below) still have it.
    usage: usage(0, 78, {
      windows: [
        { kind: 'weekly', title: 'Weekly', remainingPercent: 78, resetsAt: hoursFromNow(70) },
        { kind: 'weekly_model', title: 'Weekly Fable', remainingPercent: 71, resetsAt: hoursFromNow(70) },
      ],
      notice: `${couldntCheck} · $48.85 extra usage spent`,
    }),
  },
  {
    id: 'claude-2', provider: 'claude', title: 'work@example.com', configDir: `${tokenStatsAccounts}/claude-2`,
    defaultModel: 'claude-fable-5-1', models, email: 'work@example.com', plan: 'Team', note: 'Work only',
    // A week not started since its reset: full, and no reset time until
    // it's used. The chart still shows the week before.
    usage: usage(95, 100, {
      notice: couldntCheck,
      windows: [
        { kind: 'five_hour', title: '5-hour', remainingPercent: 95, resetsAt: hoursFromNow(2) },
        { kind: 'weekly', title: 'Weekly', remainingPercent: 100 },
        { kind: 'weekly_model', title: 'Weekly Fable', remainingPercent: 97, resetsAt: hoursFromNow(70) },
      ],
    }),
  },
  {
    id: 'claude-3', provider: 'claude', title: 'alex+3@example.com', configDir: `${tokenStatsAccounts}/claude-3`,
    defaultModel: 'claude-fable-5-1', models, email: 'alex+3@example.com', plan: 'Team',
    usage: usage(12, 40, { stale: true, readAgoMinutes: 75, notice: couldntCheck }),
  },
  {
    id: 'claude-4', provider: 'claude', title: 'alex+4@example.com', configDir: `${tokenStatsAccounts}/claude-4`,
    defaultModel: 'claude-fable-5-1', models, email: 'alex+4@example.com', plan: 'Pro',
    usage: usage(0, 31, {
      blocked: true,
      windows: [
        { kind: 'five_hour', title: '5-hour', remainingPercent: 0, resetsAt: hoursFromNow(1.5) },
        { kind: 'weekly', title: 'Weekly', remainingPercent: 31, resetsAt: hoursFromNow(52) },
      ],
    }),
  },
  {
    id: 'codex-main', provider: 'codex', title: 'Codex · alex@example.com', configDir: '~/.codex', defaultModel: 'gpt-6.1-sol',
    defaultEffort: 'high', models: codexModels, email: 'alex@example.com', plan: 'Pro Lite',
    usage: usage(0, 0, {
      source: 'live', notice: '64,390 credits · 2 limit resets available',
      windows: [
        // The credits are in the notice too: the app shows them once.
        { kind: 'weekly', title: 'Weekly', remainingPercent: 64, resetsAt: hoursFromNow(96), detail: '64,390 credits' },
        { kind: 'other', title: 'GPT-6.1-Sol', remainingPercent: 82, resetsAt: hoursFromNow(96) },
      ],
    }),
  },
];
// An optional third provider for the model-picker behaviour spec.
if (process.env.TB_MOCK_ANTIGRAVITY) accounts.push({ id: 'antigravity-main', provider: 'antigravity', title: 'Gemini', configDir: '~/.gemini/antigravity-acp', models: [{ id: 'gemini-flash', model: 'gemini-flash', title: 'Gemini Flash' }] });
// TB_MOCK_REVIEWERS: Grok and OpenCode logins too, and Code review's two
// lists as Mike has them (19 Nov), for pictures of Settings › General ›
// Code review. Off by default so the design set stays as it was.
if (process.env.TB_MOCK_REVIEWERS) {
  accounts = [
    ...accounts,
    { id: 'grok-main', provider: 'grok', title: 'Grok · alex@example.com', configDir: '~/.grok', models: [{ id: 'grok-4.7', model: 'grok-4.7', title: 'grok-4.7', effortLevels: ['low', 'medium', 'high'] }] },
  ];
}
// The spend spec uses the same OpenCode login, without adding it to a pool.
if (process.env.TB_MOCK_REVIEWERS || process.env.TB_MOCK_OPENCODE_SPEND) {
  accounts.push({ id: 'opencode-main', provider: 'opencode', title: 'OpenCode', configDir: '~/.config/opencode', models: [{ id: 'google/gemini-4-neon', model: 'google/gemini-4-neon', title: 'google/gemini-4-neon', effortLevels: ['low', 'medium', 'high'] }, { id: 'zai/glm-5', model: 'zai/glm-5', title: 'zai/glm-5' }] });
}
// TB_MOCK_GROK_OUT: a Grok login with the reading Grok's _x.ai/billing gave
// Mike's on 24 Nov 2026 (the week's share used up, back when it resets), for
// pictures of the Usage panel's Grok row. Off by default so the design set
// stays as it was.
if (process.env.TB_MOCK_GROK_OUT) {
  const grokOut = {
    id: 'grok-main', provider: 'grok', title: 'Grok', configDir: '~/.grok', plan: 'X Premium+',
    models: [{ id: 'grok-4.7', model: 'grok-4.7', title: 'Grok 4.7', effortLevels: ['low', 'medium', 'high', 'xhigh'] }],
    usage: { windows: [{ kind: 'weekly', title: 'Weekly', remainingPercent: 0, resetsAt: hoursFromNow(23) }], readAt: new Date().toISOString(), source: 'live', blocked: true },
  };
  accounts = [...accounts.filter((a) => a.id !== 'grok-main'), grokOut];
}
// TB_MOCK_SIGN_INS: claude-4 signed out and claude-3's sign-in ending in two
// days, for pictures of the Usage panel's sign-in lines (docs/protocol/settings.md,
// Pools, "Signed out"). Off by default so the design set stays as it was.
if (process.env.TB_MOCK_SIGN_INS) {
  accounts = accounts.map((a) => (a.id === 'claude-4' ? { ...a, signedOut: true } : a.id === 'claude-3' ? { ...a, loginEndsAt: hoursFromNow(50) } : a.provider === 'claude' ? { ...a, loginEndsAt: hoursFromNow(24 * 20) } : a));
}
// usage.stats (docs/protocol/settings.md, "Usage history"), made up but steady: the
// same seed every time, so screenshots only change when the code does.
// Each login works the hours of a day (busier in the afternoon, quiet at
// night), at its own pace; its weekly and 5-hour readings go down with its
// tokens and come back at its resets, ending on what `accounts` says now.
const tokenPace = { 'claude-main': 1.0, 'claude-2': 0.08, 'claude-3': 0.45, 'claude-4': 0.7, 'codex-main': 0.25 };
function seeded(seed) {
  let x = seed >>> 0;
  return () => ((x = (x * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}
function mockUsageStats(days) {
  const HOUR = 3_600_000;
  const now = Date.now();
  const since = now - days * 24 * HOUR;
  const firstHour = Math.floor(since / HOUR) * HOUR;
  const tokens = [];
  const models = [];
  const limits = [];
  const spend = [];
  for (const [i, a] of accounts.entries()) {
    const pace = tokenPace[a.id] ?? 0.2;
    const rand = seeded(17 + i * 101);
    const hours = [];
    const byModel = new Map();
    const modelNames = a.provider === 'codex'
      ? ['gpt-6.1-sol', 'gpt-6.2-sol', 'chatgpt-web/gpt-6-sol']
      : a.provider === 'antigravity'
        ? ['gemini-4-neon-high', 'gemini-4-argon-medium', 'gemini-flash-worker-agy']
        : a.provider === 'claude'
          ? ['claude-opus-5-5', 'claude-sonnet-5-5']
          : [];
    if (modelNames.length) {
      for (let h = firstHour; h <= now; h += HOUR) {
        const local = new Date(h).getHours();
        // A working day: nothing from 1am to 7am, building to mid-afternoon.
        const shape = local < 7 && local >= 1 ? 0 : Math.max(0, Math.sin(((local - 7 + 24) % 24) / 18 * Math.PI));
        const busy = shape * pace * (0.4 + rand() * 1.2);
        if (busy < 0.02) continue;
        const total = Math.round(busy * 28_000_000);
        // Mostly cache reads, as real Claude and Codex turns are.
        const cacheRead = Math.round(total * 0.94);
        const cacheWrite = a.provider === 'codex' ? 0 : Math.round(total * 0.04);
        const output = Math.round(total * 0.006);
        const row = [h, total - cacheRead - cacheWrite - output, output, cacheRead, cacheWrite];
        hours.push(row);
        const pick = modelNames[Math.floor(rand() * modelNames.length)];
        if (!byModel.has(pick)) byModel.set(pick, []);
        byModel.get(pick).push(row);
      }
      tokens.push({ accountId: a.id, hours });
      for (const [model, mhours] of byModel) models.push({ accountId: a.id, model, hours: mhours });
    }
    if (a.provider === 'opencode') {
      const curHour = Math.floor(now / HOUR) * HOUR;
      const threeDaysAgo = curHour - 3 * 24 * HOUR;
      const spendHours = [
        [threeDaysAgo, 'opencode', 'grok-4.7', 13.51, 18_000_000],
        [curHour, 'google', 'gemini-4-neon', 36.52, 72_000_000],
        [curHour, 'opencode', 'seaglass-alpha-free', 0, 8_900_000],
      ].filter((r) => r[0] + HOUR > since);
      if (spendHours.length) spend.push({ accountId: a.id, hours: spendHours });
    }
    // A model's own week ("Weekly Fable") and Antigravity buckets are charted too.
    const charted = (a.usage?.windows ?? []).filter((x) => ['weekly', 'five_hour', 'weekly_model', 'model_five_hour', 'model_weekly'].includes(x.kind));
    for (const w of charted) {
      const kind = w.kind;
      const week = kind !== 'five_hour' && kind !== 'model_five_hour';
      // A week with no reset time yet reset 20 hours ago and hasn't been used.
      if (!w?.resetsAt && !week) continue;
      const length = (week ? 168 : 5) * HOUR;
      const reset = w.resetsAt ? Date.parse(w.resetsAt) : now - 20 * HOUR + length;
      // Walk back from now, one window at a time: each goes from 100 down
      // to where it ended, the current one to what it says now.
      const samples = [];
      let end = now;
      let endPct = w.remainingPercent;
      for (let start = reset - length; end > since; start -= length) {
        const from = Math.max(start, since);
        const steps = Math.max(2, Math.round((end - from) / (week ? 3 * HOUR : 20 * 60_000)));
        const run = [];
        for (let k = 0; k <= steps; k++) {
          const t = from + ((end - from) * k) / steps;
          const done = (t - start) / (end - start);
          run.push([Math.round(t), Math.round((100 - (100 - endPct) * Math.pow(done, 1.1)) * 10) / 10]);
        }
        samples.unshift(...run);
        end = start - 1;
        endPct = week ? 20 + rand() * 40 : 10 + rand() * 60;
        // Only today's 5-hour windows: older ones say nothing more.
        if (!week && end < now - 15 * HOUR) break;
      }
      const perModel = ['weekly_model', 'model_five_hour', 'model_weekly'].includes(kind);
      limits.push({ accountId: a.id, kind, ...(perModel ? { title: w.title } : {}), samples });
    }
  }
  return { generatedAt: iso(), ready: true, tokens, models, limits, ...(spend.length ? { spend } : {}) };
}
// The user's synced preferences (userPrefs.*): off, as a runner without
// Convex, until mock.userPrefs plays another device saving some, from when
// this runner carries every field as one on a backend of API 158 does.
let userPrefs = null;
const userPrefsEnvelope = () => (userPrefs
  ? { prefs: userPrefs, synced: true, fields: ['recentSlash', 'lastPicker', 'accent', 'dictationWords', 'taskViews'], pending: false }
  : { prefs: null, synced: false, fields: [], pending: false });
function saveUserPrefs(patch, onlyIfUnset) {
  const next = { ...(userPrefs ?? {}), revs: { ...(userPrefs?.revs ?? {}) } };
  for (const [k, v] of Object.entries(patch)) {
    if (onlyIfUnset && next.revs[k] > 0) continue;
    next[k] = v;
    next.revs[k] = (next.revs[k] ?? 0) + 1;
  }
  userPrefs = next;
  broadcast('userPrefs.updated', userPrefsEnvelope());
  return userPrefsEnvelope();
}
// mock.accounts {old: true}: acts like a runner from before step 4, with
// no Codex accounts, no usage, notes or plans on the rest, and no clis.*
// requests.
let oldRunner = false;
const publicAccounts = () => (oldRunner
  ? accounts.filter((a) => a.provider !== 'codex').map(({ usage: _u, note: _n, plan: _p, email: _e, defaultEffort: _d, ...rest }) => rest)
  : accounts);
const providerOf = (accountId) => accounts.find((a) => a.id === accountId)?.provider ?? 'claude';
// The synthetic fixtures live under a made-up /Users/alex, so the default
// folder does too: the app only shows a folder chip away from the default.
const defaults = {
  cwd: '/Users/alex/code/misc', accountId: 'claude-main',
  models: { codex: 'gpt-6-luna' }, efforts: { codex: 'low' }, poolId: 'claude',
};
// Pools (docs/archive/pools-plan.md). The built-in ones as the runner works them
// out from these logins (one per provider of the logins with no note, one
// per noted login titled from its note), then two of Mike's own: a mixed
// one, Codex first, and one whose only login is at its limit, so a thread
// in it waits for room. mock.accounts {old: true} hides them all.
let pools = [
  { id: 'claude', title: 'Claude', accountIds: ['claude-main', 'claude-3', 'claude-4'], builtIn: true },
  { id: 'work', title: 'Work', accountIds: ['claude-2'], folders: ['~/dev/work'], builtIn: true },
  { id: 'codex', title: 'Codex', accountIds: ['codex-main'], builtIn: true },
  { id: 'personal', title: 'Personal', accountIds: ['codex-main', 'claude-3'], icon: 'hammer' },
  { id: 'weekends', title: 'Weekends', accountIds: ['claude-4'], icon: 'moon' },
];
// TB_MOCK_REVIEWERS's Grok and OpenCode logins get their built-in pools too,
// one per provider, as the runner works them out.
if (process.env.TB_MOCK_REVIEWERS) {
  pools.splice(3, 0,
    { id: 'grok', title: 'Grok', accountIds: ['grok-main'], builtIn: true },
    { id: 'opencode', title: 'OpenCode', accountIds: ['opencode-main'], builtIn: true });
}
const poolOf = (id) => pools.find((pool) => pool.id === id);
if (process.env.TB_MOCK_ANTIGRAVITY) pools.push({ id: 'antigravity', title: 'Gemini', accountIds: ['antigravity-main'], builtIn: true });
// The room a login has: the tighter of its 5-hour and weekly windows; none
// when it's blocked. Unknown usage counts as room.
function roomOf(account) {
  if (account.usage?.blocked) return -1;
  const main = (account.usage?.windows ?? []).filter((w) => w.kind === 'five_hour' || w.kind === 'weekly');
  return main.length ? Math.min(...main.map((w) => w.remainingPercent)) : 50;
}
// A login in the pool on `provider` (the pool's first provider without
// one): the current one while it has room, else the one with the most.
function pickInPool(pool, provider, current) {
  const own = pool.accountIds.map((id) => accounts.find((a) => a.id === id)).filter(Boolean);
  const want = provider ?? own[0]?.provider;
  const candidates = own.filter((a) => a.provider === want);
  const cur = candidates.find((a) => a.id === current);
  if (cur && roomOf(cur) >= 1) return cur.id; // the runner's MIN_ROOM_PERCENT
  return [...candidates].sort((a, b) => roomOf(b) - roomOf(a))[0]?.id;
}
// The provider whose account lists a model id, if any does.
const providerOfModel = (model) => model && accounts.find((a) => (a.models ?? []).some((m) => m.id === model || m.model === model))?.provider;
function validatePools(list) {
  if (!Array.isArray(list) || list.length === 0) throw rpcError(-32602, 'pools must be a non-empty list');
  const seen = new Set();
  for (const pool of list) {
    if (!pool?.id || seen.has(pool.id)) throw rpcError(-32602, `duplicate or missing pool id ${pool?.id ?? ''}`);
    seen.add(pool.id);
    if (!Array.isArray(pool.accountIds) || pool.accountIds.length === 0) throw rpcError(-32602, `${pool.title ?? pool.id} has no logins`);
    const unknown = pool.accountIds.find((id) => !accounts.some((a) => a.id === id));
    if (unknown) throw rpcError(-32602, `unknown account ${unknown}`);
  }
}
// What clis.list reports: Claude one version behind, Codex's update held
// back by the schema gate, both checked 20 minutes ago.
const minutesAgo = (m) => new Date(Date.now() - m * 60_000).toISOString();
const clis = [
  {
    provider: 'claude', path: '/Users/alex/.local/bin/claude', managedBy: 'cli', installedVersion: '2.1.311', latestVersion: '2.1.312',
    status: 'behind', policy: 'auto', inUse: [], checkedAt: minutesAgo(20),
  },
  {
    provider: 'codex', path: '/Users/alex/Library/Application Support/Threadbear/tools/codex/current', managedBy: 'threadbear',
    installedVersion: '0.164.0', latestVersion: '0.165.0', status: 'held', policy: 'auto', inUse: [], previousVersion: '0.163.0',
    checkedAt: minutesAgo(20),
    hold: { version: '0.165.0', reason: 'the app-server protocol changed', missing: ['thread/backgroundTerminals/list'] },
  },
];
// The Settings window's settings, as a runner with a key set and a little
// spent would have them, so a shot of it has something in every row.
// The Convex panel's made-up deployments (mock.convexPanel): a local one is
// at this Mac's own address, as the runner sends it.
const MOCK_LOCAL_DEPLOYMENT = 'local-alex-walkies';
const mockDeploymentUrl = (deployment) => deployment === MOCK_LOCAL_DEPLOYMENT ? 'http://127.0.0.1:3210'
  : deployment === 'busy-bear-456' ? 'https://busy-bear-456.ap-southeast-2.convex.cloud' : `https://${deployment}.convex.cloud`;
// Settings › Phone & browser: what the demo shows as paired. The
// deployment and site are made up, so a demo pairing link opens nothing.
const DEMO_DEPLOYMENT = 'https://demo-bear-123.convex.cloud';
const DEMO_SITE = 'https://demo-bear-123.convex.site';
const devices = [
  { id: 'tok1', kind: 'phone', name: 'iPhone', createdAt: '2026-10-21T09:12:00.000Z', expiresAt: '2027-01-19T09:12:00.000Z', expired: false },
  { id: 'tok2', kind: 'browser', name: 'Chrome', createdAt: '2026-10-22T14:30:00.000Z', expiresAt: '2027-01-20T14:30:00.000Z', expired: false },
  { id: 'tok3', kind: 'browser', name: 'Safari', createdAt: '2026-07-01T08:00:00.000Z', expiresAt: '2026-09-29T08:00:00.000Z', expired: true },
];
let deviceSeq = devices.length;
// MOCK_LOCAL_ONLY=1: a backend on this Mac only (setup --self-hosted
// --local, docs/self-hosting.md), so Settings › Phone & browser can be seen
// saying why a phone can't pair.
const LOCAL_ONLY = process.env.MOCK_LOCAL_ONLY === '1';
// mock.devices: sync off, with the runner's reason (devices.list lists none
// and says why; pair and revoke refuse), and a pair or revoke the backend
// doesn't answer, for the specs of Settings › Phone & browser.
let devicesReason = null;
let devicesFailNext = false;
const deviceList = () => (devicesReason
  ? { devices: [], reason: devicesReason }
  : { devices: [...devices], site: LOCAL_ONLY ? 'http://127.0.0.1:13211' : DEMO_SITE });
const devicesRefusal = () => {
  if (devicesReason) return rpcError(-32000, devicesReason);
  if (!devicesFailNext) return null;
  devicesFailNext = false;
  return rpcError(-32000, "The backend didn't answer. Try again in a moment.");
};

let mockInstructions = { text: '' };
const settings = {
  defaultCwd: defaults.cwd, idleMinutes: 30, maxLiveCLIs: 6, followMain: true, bulletReplies: true, oneReply: true, labReview: true, labReviewers: [{ provider: 'codex', model: 'gpt-6.1-sol' }, { provider: 'claude', effort: 'xhigh' }], labPanel: [], labPanelLines: 150, keepAwake: true, fullSync: false, spareWeek: true, quietInbox: false, prAutoFix: true, prAutoFixAlso: [], prAutoFixNever: [], outsideHold: true,
  models: {
    pool: 'claude',
    privateFolders: ['~/dev/clients/acme'],
  },
};
if (process.env.TB_MOCK_REVIEWERS) {
  settings.labReviewers = [{ provider: 'codex', effort: 'high' }, { provider: 'grok', model: 'grok-4.7', effort: 'high' }, { provider: 'claude', effort: 'high' }];
  settings.labPanel = [{ provider: 'codex', effort: 'high' }, { provider: 'opencode', model: 'google/gemini-4-neon', effort: 'high' }];
}

/** threadId -> { summary, events: [], inProgress: Map(itemId -> {type,text}), timers: [] } */
const threads = new Map();
// A reconnect spec's deliberately unreadable list, without damaging its
// transcripts or real summaries. No live runner implements this method.
let summaryListOverride;
loadFixtures();
addFillers(fillerCount);
addDemoPanels();
addDemoPools();
/** threadId -> ThreadHighlights (docs/protocol/panels.md, "Highlights"). */
const highlights = new Map();
const sharedPreviews = new Map();
addDemoHighlights();
addDemoSubagents();
applyScriptedThreads();
/**
 * The runners a schedule can run on (runners.list, docs/protocol/projects.md,
 * "Schedules", "Runners"): this one first, and an online "mac-mini", as if
 * sync were on with a backend that has both. A runner played as old
 * (mock.accounts {old: true}) answers runners.list with -32601.
 */
const SELF_RUNNER = { id: 'runner_mock', name: 'laptop', icon: 'laptopcomputer', self: true };
const runners = [SELF_RUNNER, { id: 'runner_mini', name: 'mac-mini', icon: 'macmini', self: false }];
// The Mac mini's own threads (docs/protocol/runners.md, "Other runners' threads"). This
// mock plays mac-mini's side of the backend too: its threads sit in `threads`
// marked with `runnerId`, and a request about one is answered as mac-mini
// (`as`, in handle). A client of this runner hears of them through
// remoteThreads.list and remoteThreads.updated, as the real runner passes
// on what the backend has.
const BRUCE = 'runner_mini';
// Mike's runner order (backend API 58), every runner's id: set with
// runners.setOrder and said back in remoteThreads.updated, as the real
// runner passes on the backend's.
// MOCK_MORE_RUNNERS=1 adds two more, for a list worth rearranging (only for
// a look at Settings > Runners: the usual demo stays at two).
// What threads.movePreview says won't come; empty and Move to skips the sheet.
let moveLeftBehind = ['1 background job, which gets stopped'];
// Where threads.movePreview says the repo is cloned first ({ from, to }), and
// the last threads.move's params, for the specs (mock.moveClone, mock.lastMove).
let moveClone;
let lastMove;
let lastSendSpeed = {};
// The last archive's thread and verdict, for the specs (mock.lastArchive).
let lastArchive;
// The last follow-up started in a new thread, for the specs (mock.lastCarryOn).
let lastCarryOn;
let refuseCarryOn;
// While set, threads.carryOn waits for mock.releaseCarryOn.
let carryOnHold;
// The quiet inbox's "Should have shown me" (docs/protocol/threads.md, "Inbox
// guess"): the last one asked for, and whether the next is refused.
let lastWrongHide;
let refuseWrongHide = false;
// A look held until the spec says (mock.holdMovePreview, then
// mock.releaseMovePreview), as the real one over the relay can take a
// quarter of a minute (18 Nov 2026).
let moveHold;
// The same for the cloud token requests (mock.holdTokens, mock.releaseTokens),
// so the token card's in-progress state can be looked at.
let tokenHold;
// Every threads.moveCancel's params, for the specs (mock.moveCancels).
const moveCancels = [];
const MORE_RUNNERS = process.env.MOCK_MORE_RUNNERS ? [
  { id: 'runner_cloud', name: 'Cloud box', icon: 'cloud', online: true, lastSeenAt: new Date().toISOString() },
  { id: 'runner_pixel', name: 'Phone', icon: 'smartphone', online: true, lastSeenAt: new Date().toISOString() },
] : [];
let runnerOrder = ['runner_mock', BRUCE, ...MORE_RUNNERS.map((r) => r.id)];
// accounts.yearToken's one flow, for mac-mini's claude-main.
let yearTokenFlow;
// Use this Mac's Claude logins (runners.sharedLogins, runners.shareLogins):
// mac-mini's switch, and its send held by mock.holdShares until
// mock.releaseShares, so the spinner can be looked at.
let loginShare;
// Get this Mac's memory (runners.memoryAccess, runners.setMemoryAccess):
// mac-mini's switch, never chosen at first. Its set is held by
// mock.holdMemory until mock.releaseMemory, so the spinner can be looked at,
// and the one after mock.refuseMemory is refused, so the switch goes back.
let memoryAccess = 'unset';
let memoryHold;
let memoryRefuse = false;
// mock.revokeMemoryRunner: its key was revoked elsewhere, so it has no switch
// any more: it's no longer listed, and a set for it is refused.
let memoryRevoked = false;
let shareHold;
// Files on mac-mini's Mac that its threads name (docs/protocol/runners.md, "Other
// runners' threads"): the picture is a real PNG, the rest text. None of
// these paths exist on this Mac.
const BRUCE_FILES = {
  picture: '/Users/alex/Library/Application Support/Threadbear/media/backblaze.png',
  list: '/Volumes/Media/duplicates.txt',
  blob: '/Users/alex/Library/Application Support/Threadbear/threads/mini_media/blobs/mini_media_c0_0.txt',
};
const bruceModifiedAt = new Date(Date.now() - 3600_000).toISOString();
// Whether mac-mini's pasted pictures are up for this Mac to get (mock.remotePictures).
let remotePicturesUp = true;
// A picture pasted into a message of one of `runnerId`'s threads.
const pastedOn = (runnerId, file) => [...threads.values()].some((t) => t.runnerId === runnerId && t.events.some((e) => e.type === 'user.message' && e.images?.some((i) => i.path === file)));
if (!process.env.TB_MOCK_NO_REMOTE) addRemoteDemo();
// Virtual runners (docs/virtual-runners.md, docs/protocol/keys.md "Virtual
// runners"), with MOCK_VIRTUAL_RUNNERS=1 only, so the usual demo stays as it
// is: one virtual runner, "Cloud (Fly)", and a thread on a box of it in each
// state worth seeing. `boxes` is each box's runner's `box` as the backend
// says it; `cloudTokens` the logins with a token, and whether Claude
// refused it.
const VIRTUAL = Boolean(process.env.MOCK_VIRTUAL_RUNNERS);
const SERVICES = VIRTUAL ? [{ id: 'svc_fly', name: 'Cloud (Fly)', provider: 'fly' }] : [];
const boxes = new Map();
const cloudTokens = new Map([
  ['work@example.com', { state: 'dead', madeAt: Date.now() - 200 * 86_400_000, setAt: Date.now() - 200 * 86_400_000 }],
  ['alex+4@example.com', { state: 'valid', madeAt: Date.now() - 20 * 86_400_000, setAt: Date.now() - 20 * 86_400_000 }],
]);
if (VIRTUAL) addVirtualDemo();
// The owner's cloud runner (docs/protocol/cloud-start.md), with MOCK_CLOUD:
// not set up at first. Nothing moves on by itself, so each step can be looked
// at: mock.cloud says how it is now, mock.cloudStart where the waiting threads
// are, mock.cloudArrive puts them there, and mock.holdCloud holds answers.
const CLOUD_ORGS = [
  { id: 'org_personal', name: 'Personal', slug: 'sam-lee', personal: true, canPay: true },
  { id: 'org_acme', name: 'Acme', slug: 'acme', personal: false, canPay: false },
  { id: 'org_old', name: 'Personal', slug: 'sam-old', personal: true, canPay: true },
];
const cloud = {
  on: Boolean(process.env.MOCK_CLOUD),
  state: { fly: { step: 'idle' }, logins: ['sam@example.com', 'sam@work.example'], sharing: false },
  calls: [],
  hold: undefined,
};
/** The schedules (docs/protocol/projects.md, "Schedules"), soonest first. */
let schedules = [];
addDemoSchedules();
/** The projects (docs/protocol/projects.md, "Projects"), and the librarian's status. */
let projects = [];
let librarian;
const MOCK_GATEWAY = 'https://mac-mini.example.ts.net:8443';
let sharedConnectors;
let connectors = {
  state: 'ok',
  url: MOCK_GATEWAY,
  version: '0.2.0',
  checkedAt: new Date().toISOString(),
  services: [
    { id: 'notion', title: 'Notion', state: 'connected' },
    { id: 'sentry', title: 'Sentry', state: 'signed_out', message: 'The sign-in expired.', connectUrl: `${MOCK_GATEWAY}/admin/connect/sentry` },
    { id: 'cloudflare', title: 'Cloudflare', state: 'connected' },
    { id: 'deepwiki', title: 'DeepWiki', state: 'connected' },
  ],
};
addDemoProjects();
if (process.env.TB_MOCK_LIVE_PAGES) addLivePageDemo(process.env.TB_MOCK_LIVE_PAGES);
// The experiments the mock's hello says are on: nested threads with
// TB_MOCK_NESTED, etc.
function mockExperiments() {
  return [
    // TB_MOCK_NESTED_OFF keeps its demo threads with the experiment off.
    ...(process.env.TB_MOCK_NESTED && !process.env.TB_MOCK_NESTED_OFF ? ['nestedThreads'] : []),
    // Agent Archive in the sidebar's search, with TB_MOCK_ARCHIVE (ARCHIVE_SESSIONS).
    ...(process.env.TB_MOCK_ARCHIVE ? ['archive'] : []),
  ];
}

// TB_MOCK_ARCHIVE: made-up Agent Archive sessions for the sidebar's search
// (docs/protocol/threads.md, "Searching Agent Archive"). Two belong to demo
// threads: "Compare SQLite and plain files" is in a search for "sqlite" among
// the app's own results, so its session is left out there, and "Make uploads
// resume" isn't, so its hit opens that thread. A search for "offline" fails
// as an unreachable archive does; TB_MOCK_ARCHIVE_MS slows every answer.
const ARCHIVE_SESSIONS = [
  {
    threadId: 'k57a2mq9x4rd8vbn3hcw6tzy1pejf0su', title: 'Keep the upload queue in SQLite', agent: 'claude',
    folder: '/Users/alex/dev/photo-sync', machine: 'mac', createdAt: Date.parse('2026-10-23T08:10:00Z'), updatedAt: Date.parse('2026-10-25T09:12:00Z'),
    match: 14,
    items: [
      [0, 'user', 'The upload queue is a JSON file and it got corrupted when the Mac crashed mid-write. Can we make it survive that?'],
      [3, 'assistant', 'It can. The JSON file is rewritten whole on every change, so a crash halfway through leaves half a file. Two ways out: write to a temp file and rename it over the old one, or move the queue into a database that does this for us.'],
      [6, 'user', 'Which would you pick?'],
      [14, 'assistant', "SQLite. It's one file beside the photos, needs no server, and every change is a transaction, so the queue lives in SQLite, one row per file, and a crash only loses the file in flight.\n\n- `queue.db` next to the library\n- one table, `uploads`, with each file's path, size and how far it got\n- the old JSON read once on first start, then renamed"],
      [15, 'user', 'Do it'],
      [22, 'assistant', "Done. The queue's in `queue.db` now, and I stopped the app halfway through a 2 GB upload three times: each time it picked up from the last finished chunk."],
    ],
  },
  {
    threadId: 'p3x8wq2n7m5kd4c9vb6tzh1rjy0aesfg', title: 'Is SQLite fast enough for 50,000 photos?', agent: 'codex',
    folder: '/Users/alex/code/misc', machine: 'mac', createdAt: Date.parse('2026-10-23T02:00:00Z'), updatedAt: Date.parse('2026-10-23T02:40:00Z'),
    match: 4,
    items: [
      [0, 'user', 'Before we move to SQLite: will it stay quick with 50,000 photos?'],
      [4, 'assistant', 'Yes. SQLite handles 50,000 rows in a few milliseconds with an index on the date. I timed it on a copy of the library: listing a month takes 3 ms, and the whole library 41 ms.'],
    ],
  },
  {
    threadId: 'r9d2kf7x3n8qw5m1vb4tzc6hyj0pesla', title: 'Compare SQLite and plain files for the runner', agent: 'claude',
    folder: '/Users/alex/code/misc', machine: 'mac', updatedAt: Date.parse('2026-11-02T04:00:00Z'), match: 8,
    threadbear: { threadId: 'demo_sqlite_vs_files', title: 'Compare SQLite and plain files for the runner' },
    items: [
      [0, 'user', 'Should the runner keep its threads in SQLite or in plain files?'],
      [8, 'assistant', 'Plain files for now: SQLite would mean a native module in every install.'],
    ],
  },
  {
    threadId: 'm4n8b2v6c1x9z3l7k5j0h2g8f4d6s1aq', title: 'Make uploads resume after a crash', agent: 'claude',
    folder: '/Users/alex/dev/photo-sync', machine: 'mac', updatedAt: Date.parse('2026-11-10T05:00:00Z'), match: 30,
    threadbear: { threadId: 'demo_upload_resume', title: 'Make uploads resume after a crash' },
    items: [
      [0, 'user', 'Uploads start again from zero after a crash.'],
      [30, 'assistant', 'The resume point is kept in SQLite with the rest of the queue, so a restart carries on from the last chunk.'],
    ],
  },
  {
    threadId: 'q1w2e3r4t5y6u7i8o9p0a1s2d3f4g5hj', title: 'Back up the SQLite file every night', agent: 'grok',
    folder: '/Users/alex/code/misc', machine: 'studio', updatedAt: Date.parse('2026-09-28T21:00:00Z'), match: 2,
    items: [
      [0, 'user', 'How should I back up the queue database every night?'],
      [2, 'assistant', "Use SQLite's own backup command rather than copying the file while it's open: `sqlite3 queue.db \".backup nightly.db\"`, from a launchd job at 3 am."],
    ],
  },
];

function archiveText(session) {
  return [session.title, ...session.items.map((i) => i[2])].join(' ').toLowerCase();
}

function archiveSnippet(session, words) {
  const item = session.items.find((i) => i[0] === session.match) ?? session.items[0];
  const text = item[2].replace(/\s+/g, ' ');
  const lower = text.toLowerCase();
  const at = Math.max(0, Math.min(...words.map((w) => lower.indexOf(w)).filter((i) => i >= 0), text.length) - 60);
  const cut = safeSlice(text, at, at + 240);
  return `${at > 0 ? '…' : ''}${cut}${at + 240 < text.length ? '…' : ''}`;
}

async function archiveRequest(method, p) {
  if (oldRunner) throw rpcError(-32601, `Unknown method ${method}`);
  await sleep(Number(process.env.TB_MOCK_ARCHIVE_MS ?? 150));
  if (!process.env.TB_MOCK_ARCHIVE) {
    if (method === 'archive.search') return { hits: [], off: 'experiment' };
    throw rpcError(-32000, 'Agent Archive is off on this runner.');
  }
  if (method === 'archive.search') {
    const query = String(p.query ?? '').toLowerCase();
    if (query.includes('offline')) throw rpcError(-32000, "Couldn't reach Agent Archive: its server didn't answer in 20 seconds.");
    const words = query.split(/\s+/).filter(Boolean);
    const found = ARCHIVE_SESSIONS.filter((s) => words.every((w) => archiveText(s).includes(w)))
      .sort((a, b) => b.updatedAt - a.updatedAt);
    const limit = Math.min(Number(p.limit ?? 20), 50);
    return {
      hits: found.slice(0, limit).map((s) => ({
        threadId: s.threadId, title: s.title, agent: s.agent, folder: s.folder, machine: s.machine, updatedAt: s.updatedAt,
        sequence: s.match, snippet: archiveSnippet(s, words), ...(s.threadbear ? { threadbear: s.threadbear } : {}),
      })),
      more: found.length > limit,
    };
  }
  const session = ARCHIVE_SESSIONS.find((s) => s.threadId === p.threadId);
  if (!session) throw rpcError(-32602, `not_found: no archived thread ${p.threadId}`);
  return {
    thread: {
      threadId: session.threadId, title: session.title, agent: session.agent, folder: session.folder, machine: session.machine,
      ...(session.createdAt ? { createdAt: session.createdAt } : {}), updatedAt: session.updatedAt,
      messages: session.items.length, url: `https://archive.example.test/?thread=${session.threadId}`,
      ...(session.threadbear ? { threadbear: session.threadbear } : {}),
    },
    items: session.items.map(([sequence, role, text]) => ({ sequence, role, text })),
  };
}

// TB_MOCK_ASK: a model to ask for a thread (docs/protocol/threads.md, "Asking
// for a thread"); without it the mock has none. No model here either way, so the librarian's answers are canned, by a word
// in what was typed: the first of these whose word it has. The upload one's
// first hit is sure, with a hit for a thread the app hasn't got (left out
// there) and a maybe after it; the poster is a maybe alone; "offline" fails
// as a model that didn't answer does; anything else finds nothing.
// TB_MOCK_ASK_MS slows every answer, for the Looking row. `mock.asked` says
// how often it was warmed and what it was asked, with no model too, where
// an app that asks after hearing so is the bug.
const ASK_ANSWERS = [
  {
    words: ['upload', 'crash'],
    hits: [
      { threadId: 'demo_upload_resume', sure: true, brief: 'Uploads pick up from the last finished chunk. Waiting on you to try a forced quit.' },
      { threadId: 'th_on_another_runner', sure: false, brief: 'Not one of the app\'s threads.' },
      { threadId: 'demo_release_notes', sure: false, brief: 'The 0.4 notes are drafted, with uploads resuming at the top.' },
    ],
  },
  {
    words: ['poster', 'flyer'],
    hits: [{ threadId: 'demo_codex_poster', sure: false, brief: 'Stopped at the usage limit before the poster was drawn.' }],
  },
];
const asked = { warms: 0, texts: [] };

async function askRequest(method, p) {
  if (oldRunner) throw rpcError(-32601, `Unknown method ${method}`);
  const text = String(p.text ?? '').slice(0, 500).toLowerCase();
  if (method === 'ask.warm') asked.warms += 1;
  else asked.texts.push(text);
  if (!process.env.TB_MOCK_ASK) return method === 'ask.warm' ? { off: 'no_model' } : { hits: [], off: 'no_model' };
  if (method === 'ask.warm') return {};
  await sleep(Number(process.env.TB_MOCK_ASK_MS ?? 150));
  if (text.includes('offline')) throw rpcError(-32000, "The librarian's model didn't answer in 20 seconds.");
  const answer = ASK_ANSWERS.find((a) => a.words.some((w) => text.includes(w)));
  return { hits: answer ? answer.hits.slice(0, 3) : [] };
}

// TB_MOCK_RECIPES: seeds sample recipes in every state (and their demo runs)
// (docs/protocol/projects.md, "Recipes"): three on with a month of made-up runs, one
// off, the rest not added. The ones that come with Threadbear use their
// header pictures from runner/src/recipes; the rest have colours only.
const RECIPES_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '../runner/src/recipes');
const recipes = new Map();
function addRecipesDemo() {
  const day = 86_400_000;
  const header = (id) => {
    const file = path.join(RECIPES_DIR, id, 'header.jpg');
    return fs.existsSync(file) ? { header: file } : {};
  };
  const at = (daysAgo, h, m) => {
    const d = new Date(Date.now() - daysAgo * day);
    d.setHours(h, m, 0, 0);
    return d.getTime();
  };
  // A run: an archived thread its schedule started, so Open opens it.
  const run = (recipe, daysAgo, h, m, headline, needsYou, seen) => {
    const id = `th_recipe_${recipe.id}_${daysAgo}`;
    const when = new Date(at(daysAgo, h, m)).toISOString();
    threads.set(id, { summary: {
      id, title: recipe.name, cwd: `${os.homedir()}/ThreadbearThreads/recipes/${recipe.id}`, accountId: defaults.accountId, provider: 'claude',
      permissionMode: 'full', status: 'idle', live: false, needsYou: false, createdAt: when, updatedAt: when, lastActivityAt: when,
      archivedAt: when, preview: headline, lastSeq: 2, lastSeenSeq: seen ? 2 : 0, schedule: { id: `sch_${recipe.id}`, title: recipe.name },
      startedBy: { kind: 'schedule', label: 'Schedule' },
    }, events: [], inProgress: new Map(), timers: [] });
    return { threadId: id, title: recipe.name, at: when, headline, needsYou, seen, archived: true };
  };
  const make = (r) => recipes.set(r.id, { source: 'builtin', by: 'Mike', schedules: [], runs: [], ...header(r.id), ...r });
  make({ id: 'daily-brief', name: 'Daily brief', icon: '☀️', color: '#e8894a', when: 'Every day at 6:30',
    description: "A short note each morning: today's calendar, the emails that need you, threads waiting on you and a few headlines.",
    about: 'A very short note each morning so you start the day knowing what needs you. It reads your calendar and the last day of email, lists only what needs you today, then any thread that is waiting on you, then a few headlines. A section with nothing in it is left out, and it stays under ten lines.',
    example: '**Today**\n- 10:00 dentist, 14:30 call with Sam\n\n**Needs you**\n- Ana asked for the invoice by Friday\n- The flight change wants confirming today\n\n**Waiting on you**\n- "Pick a colour for the Share button" since Wed',
    examples: [
      { title: 'Daily brief', reply: '**Today**\n- 10:00 dentist, 14:30 call with Sam\n\n**Needs you**\n- Ana asked for the invoice by Friday\n- The flight change wants confirming today\n\n**Waiting on you**\n- "Pick a colour for the Share button" since Wed\n\n**Headlines**\n- Rates held for another month\n- The new bridge opens to bikes on Saturday', card: { headline: '2 emails need you today', options: ['Done', 'Remind me at 2'] } },
      { title: 'Daily brief', reply: '**Today**\n- Nothing in the calendar\n\nNo emails need you and no thread is waiting on you. A quiet one.' },
      { title: 'Daily brief', reply: '**Today**\n- 9:00 school assembly\n- 13:00 lunch with Jo\n\n**Needs you**\n- The plumber can come Thursday or Friday: pick one', card: { headline: 'The plumber wants a day', options: ['Thursday', 'Friday', 'Neither'] } },
    ],
    state: 'on', schedules: [{ id: 'sch_daily-brief', title: 'Daily brief', paused: false, nextRunAt: new Date(at(-1, 6, 30)).toISOString(), whenText: 'Every day at 6:30' }] });
  make({ id: 'email-watcher', name: 'Email watcher', icon: '✉️', color: '#4a7bd8', feature: 'mailWatch', when: 'Every 5 minutes',
    description: "New emails wake the threads waiting on them, reach the threads they're about, or wait on a twice-daily list.",
    about: 'Every few minutes the runner looks at your new emails and a small model sorts them against your threads. A reply a thread was waiting on wakes it; an email about a thread\'s work is kept for it; anything else that needs you goes on a list that comes twice a day.',
    example: '**4 pm list**\n- Ana: invoice for October, wants it by Friday. *Suggest: reply with the PDF.*\n- GitHub: a security advisory on a package you use. *Suggest: start a thread to update it.*',
    state: 'on' });
  make({ id: 'nightly-retro', name: 'Nightly retro', icon: '🌙', color: '#3b2f6b', when: 'Every night at 21:30',
    description: 'Reads what you typed today, finds what you had to correct or repeat, and fixes the instruction that should have caught it.',
    about: 'Each night it reads the messages you typed to your threads that day, finds where you had to correct an agent, say something twice, or work around a tool, and fixes the memory or instruction that should have caught it. A real bug gets a fix thread of its own.',
    example: '**Fixed**\n- Agents kept asking you to run builds yourself: added a line to your instructions.\n\n**Started**\n- A fix thread for the sidebar jumping when a reply arrives.',
    state: 'on', schedules: [{ id: 'sch_nightly-retro', title: 'Nightly retro', paused: false, nextRunAt: new Date(at(0, 21, 30)).toISOString(), whenText: 'Every day at 21:30' }] });
  make({ id: 'weekly-step-back', name: 'Weekly step back', icon: '🔭', color: '#2f7d6d', when: 'Sundays at 19:00', state: 'off',
    description: 'Looks across the whole week on a stronger model for friction patched twice and things that stopped earning their keep.',
    schedules: [{ id: 'sch_weekly-step-back', title: 'Weekly step back', paused: true, whenText: 'Sundays at 19:00' }] });
  make({ id: 'spare-tokens', name: 'Spare tokens', icon: '🪙', color: '#c9a23a', when: 'Before a login\'s week resets', state: 'add',
    description: "When a login's week is about to reset with lots unused, suggests work worth doing with it." });
  make({ id: 'repo-watch', name: 'Repo watch', icon: '🔎', color: '#59606e', when: 'Every morning', state: 'add',
    description: 'Each morning: new issues, PRs, commits on forks and error reports on a public repo. Takes small sure fixes, asks about the rest.' });
  make({ id: 'docs-freshness', name: 'Docs freshness', icon: '📚', color: '#8a5fc7', when: 'When main moves', state: 'add',
    description: "When main moves, checks the README, site and guide still say what's true and fixes what drifted." });
  make({ id: 'os-updates', name: 'OS updates', icon: '🛠️', color: '#5a8fb0', when: 'Daily, quiet most days', state: 'add',
    description: 'Keeps every Mac patched. Starts a thread only when an update is waiting, and installs at a safe moment.' });
  make({ id: 'stay-in-touch', name: 'Stay in touch', icon: '👋', color: '#d86a8c', when: 'Saturdays at 9:00', state: 'add', source: 'yours', by: undefined,
    description: "Once a week, picks a friend who's overdue and drafts a warm message with a photo. You send it." });
  // Only a habit: Add is its switch, and it starts no threads.
  const habit = "When the user is exploring something new, don't hand them one answer. Show about three options that really differ, say which you'd pick and why, and polish only the one they choose.";
  make({ id: 'show-a-few-options', name: 'Show a few options', icon: '🔀', color: '#7a5cc4', when: 'In every thread', state: 'add', instant: true,
    description: "When you're exploring something new, agents show you three directions that really differ and say which they'd pick.",
    about: "Ask an agent for a design, a name or an approach and it hands you one answer, polished. With this on, it shows about three rough options that go in different directions, says which it would pick and why, and polishes only the one you choose.",
    examples: [
      { title: 'Tidy the settings page', you: 'The settings page feels cluttered. Can you tidy it up?', reply: '**A. Group, don\'t hide.** Four headed groups, the rare settings folded shut.\n\n**B. Search first.** A search box on top, and the five settings you change most.\n\n**C. Split by who it\'s for.** "Just me" and "the whole team" as two pages.\n\nI\'d pick A: it fixes the clutter without anyone relearning where things are. Mockups of all three are in the review window.', card: { headline: 'Which direction for the settings page?', options: ['A. Group', 'B. Search first', 'C. Split'] } },
      { title: 'Name the new app', you: 'I need a name for the habit tracker.', reply: '**Streaky**: playful, says what it does.\n\n**Little Wins**: warmer, about the feeling rather than the streak.\n\n**Tally**: plain and short, room to grow past habits.\n\nI\'d pick Little Wins.', card: { headline: 'Which name?', options: ['Streaky', 'Little Wins', 'Tally'] } },
    ],
    habit: { text: habit, bytes: Buffer.byteLength(habit), given: false } });
  // A month of runs for the three that are on.
  const brief = recipes.get('daily-brief');
  for (let d = 0; d < 28; d++) {
    if (d === 3 || d === 11) continue;
    const needs = d % 3 === 0;
    brief.runs.push(run(brief, d, 6, 30, needs ? (d % 2 ? '2 emails need you' : '1 email needs you') : 'Nothing urgent', needs, d !== 1));
  }
  const retro = recipes.get('nightly-retro');
  for (let d = 1; d < 15; d++) retro.runs.push(run(retro, d, 21, 30, d % 4 === 0 ? 'Started 1 fix thread' : `Fixed ${(d % 3) + 1} instructions`, d % 4 === 0, true));
  const mail = recipes.get('email-watcher');
  mail.runs.push(run(mail, 0, 16, 0, '3 emails to look at', true, false), run(mail, 0, 9, 0, '1 email to look at', false, true), run(mail, 1, 16, 0, 'Nothing new', false, true));
}
if (process.env.TB_MOCK_RECIPES) addRecipesDemo();

function recipeSummary(r) {
  const since = Date.now() - 30 * 86_400_000;
  const runs = r.runs.filter((x) => Date.parse(x.at) >= since);
  const last = runs.reduce((a, b) => (!a || Date.parse(b.at) > Date.parse(a.at) ? b : a), undefined);
  const { about, example, examples, runs: _runs, ...rest } = r;
  return { ...rest, stats: { runs: runs.length, neededYou: runs.filter((x) => x.needsYou).length, seen: runs.filter((x) => x.seen).length, ...(last ? { lastRunAt: last.at, lastHeadline: last.headline } : {}) } };
}
function recipeOrder(a, b) {
  const rank = { on: 0, settingUp: 1, off: 2, add: 3 };
  return rank[a.state] - rank[b.state] || a.name.localeCompare(b.name);
}
function needRecipe(id) {
  const r = recipes.get(String(id ?? ''));
  if (!r) throw rpcError(-32602, `No recipe ${id}`);
  return r;
}
async function recipeRequest(client, method, p) {
  // A moment's wait, as a busy runner's, so the spinners show.
  await new Promise((r) => setTimeout(r, Number(process.env.TB_MOCK_RECIPES_MS ?? 400)));
  switch (method) {
    case 'recipes.list':
      return { recipes: [...recipes.values()].map(recipeSummary).sort(recipeOrder) };
    case 'recipes.get': {
      const r = needRecipe(p.id);
      const examples = r.examples ?? (r.example ? [{ reply: r.example }] : []);
      return { recipe: { ...recipeSummary(r), about: r.about ?? r.description, examples, ...(examples[0] ? { example: examples[0].reply } : {}), file: path.join(RECIPES_DIR, r.id, 'RECIPE.md'), runs: [...r.runs].sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, 60) } };
    }
    case 'recipes.setOn': {
      const r = needRecipe(p.id);
      if (process.env.TB_MOCK_RECIPES_REFUSE) throw rpcError(-32000, 'The runner could not reach your backend to pause its schedule.');
      if (r.state !== 'add' || r.instant) r.state = r.state === 'settingUp' && p.on ? 'settingUp' : p.on ? 'on' : 'off';
      if (r.habit) r.habit = { text: r.habit.text, bytes: r.habit.bytes, given: Boolean(p.on) };
      r.schedules = r.schedules.map((s) => ({ ...s, paused: !p.on }));
      broadcast('recipes.updated', {});
      return { recipe: recipeSummary(r) };
    }
    case 'recipes.add': {
      const r = needRecipe(p.id);
      if (r.instant) {
        r.state = 'on';
        r.habit = { ...r.habit, given: true };
        broadcast('recipes.updated', {});
        return { recipe: recipeSummary(r) };
      }
      const made = await dispatch(client, 'threads.create', { text: `Set up the recipe "${r.name}" with me.`, title: `Set up ${r.name}`, cwd: `${os.homedir()}/ThreadbearThreads/recipes/${r.id}` });
      r.state = 'settingUp';
      r.setupThreadId = made.thread.id;
      broadcast('recipes.updated', {});
      return { threadId: made.thread.id, thread: made.thread };
    }
    case 'recipes.create': {
      const edit = p.editId ? needRecipe(p.editId) : undefined;
      const text = edit ? `Change the recipe "${edit.name}" with me.` : p.text || 'Write a new recipe with me.';
      const made = await dispatch(client, 'threads.create', { text, title: edit ? `Change ${edit.name}` : 'A new recipe', cwd: `${os.homedir()}/ThreadbearThreads/recipes` });
      return { threadId: made.thread.id, thread: made.thread };
    }
    case 'recipes.remove': {
      const r = needRecipe(p.id);
      r.state = 'add';
      if (r.habit) r.habit = { text: r.habit.text, bytes: r.habit.bytes, given: false };
      r.schedules = [];
      delete r.setupThreadId;
      broadcast('recipes.updated', {});
      return { removed: true };
    }
  }
  throw rpcError(-32601, `Unknown method ${method}`);
}

// TB_MOCK_PAGES_LIST: seeds the Live pages list (docs/protocol/connection.md,
// `artifacts.list`) with seven made-up pages: two in Walkies and three in
// Threadbear, each from a demo thread of that project, and two in no project.
// Between them: a shared page that holds data, a private one, some not on the
// web, two opened only once (which the list's filter hides), one whose file
// has gone, and one that's only a web copy. The files are real ones in a temp
// folder, so the app's viewer can show them. Without the switch `artifacts.list`
// still answers `{ on: true, pages: [] }` (standard feature).
const livePages = new Map();
const pageSource = (file) => crypto.createHash('sha256').update(file).digest('hex');
function addLivePagesList() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-mock-live-pages-'));
  const minutes = (n) => Date.now() - n * 60_000;
  const make = ({ file, title, write = true, ...rest }) => {
    const full = path.join(dir, file);
    if (write) fs.writeFileSync(full, `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title><style>body{font:16px system-ui;margin:40px;background:#16181d;color:#e8e8ea}h1{font-size:28px}</style></head><body><h1>${title}</h1><p>A page the mock runner made for the Live pages list.</p></body></html>\n`);
    livePages.set(pageSource(full), { title, path: full, threads: [], opens: 2, ...rest });
  };
  make({ file: 'share-button-colours.html', title: 'Share button colours', threads: ['demo_button_colour'], url: 'https://pages.example.test/a/k3v9share', visibility: 'private', shownByAgent: true, opens: 3, at: minutes(12) });
  make({ file: 'settings-tabs.html', title: 'Settings tabs mockup', threads: ['demo_settings_tabs'], shownByAgent: true, opens: 1, at: minutes(40) });
  make({ file: 'release-notes.html', title: 'Release notes 0.4 preview', threads: ['demo_release_notes'], shownByAgent: true, opens: 4, at: minutes(60 * 3) });
  make({ file: 'scratch-chart.html', title: 'Scratch chart', opens: 1, at: minutes(60 * 26) });
  make({ file: 'walk-rsvp.html', title: 'Walk sharing RSVP', threads: ['demo_dark_mode', 'demo_button_colour'], url: 'https://pages.example.test/a/p7walkrsvp', visibility: 'public', hasTables: true, shownByAgent: true, opens: 6, at: minutes(60 * 24 * 2) });
  // Its file was deleted after it was shown.
  make({ file: 'storage-options.html', title: 'Storage options compared', write: false, threads: ['demo_sqlite_vs_files'], shownByAgent: true, at: minutes(60 * 24 * 5) });
  // A web copy made on another Mac: no file here to open.
  livePages.set(pageSource('/Users/alex/Desktop/launch-party.html'), { title: 'Launch party invite', threads: [], url: 'https://pages.example.test/a/q2launch', visibility: 'public', hasTables: true, opens: 0, at: minutes(60 * 24 * 9) });
}
if (process.env.TB_MOCK_PAGES_LIST) addLivePagesList();
// demo_live_page's reply shows its page, so the list has it under the reply's
// title, as the runner records a page an agent shows (runner/src/live-pages-store.ts).
if (process.env.TB_MOCK_LIVE_PAGES) {
  const page = process.env.TB_MOCK_LIVE_PAGES;
  livePages.set(pageSource(page), { title: 'Garden lights', path: page, threads: ['demo_live_page'], shownByAgent: true, opens: 0, at: Date.now() - 5 * 60_000 });
}

// `LivePage[]`, newest first: each page's threads and their projects are
// looked up as the list is read, as the runner's are.
function livePagesNow() {
  return [...livePages.entries()].map(([id, page]) => {
    const from = page.threads.map((t) => threads.get(t)?.summary).filter(Boolean);
    const seen = new Set();
    const inProjects = from.flatMap((t) => t.projects ?? []).filter((x) => !seen.has(x.id) && seen.add(x.id)).map((x) => ({ id: x.id, title: x.title }));
    const oneOff = page.opens <= 1 && page.visibility !== 'public' && !page.hasTables;
    return {
      id, title: page.title, ...(page.path ? { path: page.path } : {}), ...(page.path && !fs.existsSync(page.path) ? { missing: true } : {}),
      ...(page.url ? { url: page.url, visibility: page.visibility ?? 'private' } : {}), ...(page.url && page.hasTables ? { hasTables: true } : {}),
      threads: from.map((t) => ({ id: t.id, title: t.title })), projects: inProjects,
      ...(page.shownByAgent ? { shownByAgent: true } : {}), opens: page.opens, ...(oneOff ? { oneOff: true } : {}), at: page.at,
    };
  }).sort((a, b) => b.at - a.at);
}
function livePagesChanged() {
  if (process.env.TB_MOCK_PAGES_LIST_OFF) return;
  broadcast('artifacts.updated', { pages: livePagesNow() });
}
const SOURCE_RE = /^[0-9a-f]{64}$/;
function livePagesRequest(method, p) {
  if (oldRunner) throw rpcError(-32601, `Unknown method ${method}`);
  const off = Boolean(process.env.TB_MOCK_PAGES_LIST_OFF);
  switch (method) {
    case 'artifacts.preview': {
      if (off || typeof p.url !== 'string') throw rpcError(-32602, 'Choose a live page.');
      const page = livePagesNow().find((row) => row.url === p.url);
      if (!page) throw rpcError(-32602, 'Page no longer available.');
      return { html: `<!doctype html><style>body{background:#171d26;color:white;font:18px system-ui;margin:44px}</style><h1>${page.title}</h1><p>Saturday at six in the courtyard.</p><script>document.title = 'Party invite ready'</script>` };
    }
    case 'artifacts.list':
      return off ? { on: false, pages: [] } : { on: true, pages: livePagesNow() };
    case 'artifacts.recordOpen': {
      if (typeof p.path !== 'string' || !path.isAbsolute(p.path) || !/\.html?$/i.test(p.path) || p.path.length > 4096) throw rpcError(-32602, 'Choose a local HTML file.');
      if (off) return {};
      const id = pageSource(p.path);
      const page = livePages.get(id) ?? { title: path.basename(p.path), path: p.path, threads: [], opens: 0 };
      page.opens += 1;
      page.at = Date.now();
      if (typeof p.threadId === 'string' && threads.has(p.threadId)) page.threads = [p.threadId, ...page.threads.filter((t) => t !== p.threadId)];
      livePages.set(id, page);
      livePagesChanged();
      return {};
    }
    case 'artifacts.forget': {
      if (typeof p.id !== 'string' || !SOURCE_RE.test(p.id)) throw rpcError(-32602, 'Name the page to take off the list.');
      if (off) return { forgotten: false };
      const page = livePages.get(p.id);
      // A web copy still up stays listed, with no path.
      if (page?.url) delete page.path;
      else livePages.delete(p.id);
      if (page) livePagesChanged();
      return { forgotten: Boolean(page) && !page.url };
    }
  }
  throw rpcError(-32601, `Unknown method ${method}`);
}
// The quilt (docs/protocol/quilt.md): off unless TB_MOCK_QUILT is set or
// `mock.quilt { on: true }` asks. It has someone's 11 squares, all looked at but
// the 5,000 threads one, which the app hasn't celebrated yet (`celebrated: true`
// for one that has nothing waiting). `mock.quiltEarn { id }` earns another now.
const QUILT_AT = '2026-12-01T02:00:00.000Z';
const QUILT_SQUARES = [
  ['threads-100'], ['threads-1000'], ['threads-5000'], ['threads-10000', { have: 5000, of: 10000 }],
  ['days-30'], ['days-100', { have: 58, of: 100 }], ['day-100'], ['agents-5'],
  ['night'], ['away'], ['month'], ['max'], ['allowance'], ['plugin'], ['asleep'], ['inbox'],
].map(([name, progress]) => ({ id: `threadbear.${name}`, progress }));
const QUILT_UNEARNED = ['threads-10000', 'days-100', 'allowance', 'asleep', 'inbox'].map((name) => `threadbear.${name}`);
let mockQuilt = makeQuilt({ on: Boolean(process.env.TB_MOCK_QUILT) });
function makeQuilt({ on, celebrated = false }) {
  const earned = new Map(QUILT_SQUARES.filter((s) => !QUILT_UNEARNED.includes(s.id)).map((s) => [s.id, { at: QUILT_AT, shownAt: QUILT_AT, seenAt: QUILT_AT }]));
  if (!celebrated) earned.set('threadbear.threads-5000', { at: iso() });
  return { on, earned, threads: 5000 };
}
function quiltNow() {
  if (!mockQuilt.on) return { on: false };
  const squares = QUILT_SQUARES.map(({ id, progress }) => {
    const square = mockQuilt.earned.get(id);
    return { id, ...(square ?? (progress ? { progress } : {})) };
  });
  return { on: true, squares, stats: { threads: mockQuilt.threads, daysInARow: 58, mostInADay: 120, agents: 5 } };
}
function markQuilt(ids, fields) {
  if (!Array.isArray(ids)) throw rpcError(-32602, 'ids is the list of squares.');
  if (!mockQuilt.on) return quiltNow();
  let changed = false;
  for (const id of ids) {
    const square = mockQuilt.earned.get(id);
    if (!square || fields.every((f) => square[f])) continue;
    for (const f of fields) square[f] ??= iso();
    changed = true;
  }
  if (changed) broadcast('quilt.updated', quiltNow());
  return quiltNow();
}
// `artifacts.manage` with `source`, a row's id, in place of a path: a web
// copy with no file on this Mac is looked up, shared, made private or taken
// down by it.
function manageLivePage(p) {
  const validAction = p.action === 'status'
    || (p.action === 'unpublish' && typeof p.expected === 'string' && p.expected.length > 0)
    || (p.action === 'setVisibility' && (p.visibility === 'public' || p.visibility === 'private'));
  if (!validAction) throw rpcError(-32602, 'Open the HTML file to change its web copy.');
  if (!mockArtifacts && !process.env.TB_MOCK_PAGES_LIST) return { available: false };
  const page = livePages.get(p.source);
  const now = () => ({ available: true, url: page?.url ?? null, visibility: page?.url ? page.visibility ?? 'private' : null });
  if (p.action === 'status') return { ...now(), changed: false };
  if (!page?.url || (typeof p.expected === 'string' && p.expected !== page.url)) return { ...now(), changed: false };
  if (p.action === 'setVisibility') page.visibility = p.visibility;
  else {
    delete page.url;
    delete page.visibility;
    delete page.hasTables;
    // Nothing left of one that was only a web copy.
    if (!page.path) livePages.delete(p.source);
  }
  page.at = Date.now();
  livePagesChanged();
  return { ...now(), changed: true };
}

// TB_MOCK_PLUGINS: the Plugins page (docs/protocol/plugins.md) with made-up
// plugins. Walkies suggests two and Threadbear one with Full access. Added
// already: Rust checks, whose 1.4.0 wants to reach more; Worktrees, which
// updated itself; Tandem, with Full access; and Dev server, a folder that's
// never been allowed and has to be told its projects. `off` lists the added
// ones without `ui`, as a runner with the experiment off does. Without the
// switch there's no `plugins.list` at all, as on a runner from before it.
const pluginDigest = (name, version) => crypto.createHash('sha256').update(`${name} ${version}`).digest('hex');
const mockPlugins = process.env.TB_MOCK_PLUGINS ? pluginsDemo() : null;
function pluginsDemo() {
  const reach = (kind, text, code) => ({ key: `${kind}:${code ?? text}`, kind, text, ...(code ? { code } : {}) });
  const run = (command) => reach('run', 'Run, by itself,', command);
  const git = reach('git', 'Read git branches, history and worktrees, and which files have changed');
  const title = reach('thread', "See the thread's title");
  const links = (host) => reach('links', 'Show links to', host);
  const open = (name, url) => reach('open', `Open, when you press “${name}”,`, url);
  const day = 24 * 60 * 60_000;
  const at = (days) => Date.now() - days * day;
  const version = (name, v, days, how) => ({ digest: pluginDigest(name, v), version: v, at: at(days), how });
  const walkies = '/Users/alex/dev/walkies';
  const threadbear = '/Users/alex/code/threadbear';
  const files = {
    // What each folder holds now, and what it can reach.
    stats: {
      name: 'walkies-stats', title: 'Walkies stats', version: '1.2.0', description: 'Live numbers from production',
      adds: [
        { id: 'stats', kind: 'panel', title: 'Walkies stats', detail: 'reads by itself, at most every 5 minutes' },
        { id: 'site', kind: 'button', title: 'Website', detail: 'opens walkies.example' },
        { id: 'map', kind: 'other', title: 'Walk map', detail: '', off: "Needs a newer Threadbear: this one doesn't know a map contribution" },
      ],
      reach: [run('npx convex run --prod stats:overview'), title, open('Website', 'https://walkies.example/')],
      page: {
        icon: 'gauge.with.dots.needle.33percent', color: 'teal',
        about: 'See how Walkies is doing while you change it. The numbers come from production and refresh by themselves, so you notice a bad deploy before anyone writes in.',
        use: [
          { icon: 'sidebar.right', text: 'Open Walkies stats on the right of a Walkies thread' },
          { icon: 'bell', text: 'A marked number is worse than this time yesterday' },
          { icon: 'globe', text: 'Press Website to see the live site' },
        ],
        sample: [{ panel: 'stats', title: 'Walkies stats', summary: '128 walks on now', items: [
          { title: 'Walks started today', trailing: '1,204' },
          { title: 'New walkers', trailing: '86', tone: 'done' },
          { title: 'Failed payments', detail: '9 yesterday', trailing: '14', tone: 'attention' },
          { title: 'Average walk', trailing: '34 min' },
        ] }],
      },
    },
    storybook: {
      name: 'storybook', title: 'Storybook', version: '1.8.0', description: 'Your Storybook beside the thread',
      adds: [
        { id: 'book', kind: 'panel', title: 'Storybook', detail: 'shows localhost:6006' },
        { id: 'stories', kind: 'afterTurn', title: 'Story tests', detail: 'runs after a turn that changes “src/**/*.stories.tsx”' },
      ],
      reach: [reach('page', 'Show the page', 'http://localhost:6006'), reach('turn', 'Run “Story tests” after a turn that changes “src/**/*.stories.tsx”, and tell the agent if it fails:', 'npx test-storybook')],
      page: { icon: 'book', color: 'pink', about: "Shows this project's Storybook next to the conversation, so you can watch a component change as the agent works on it.", use: [{ icon: 'sidebar.right', text: 'Open Storybook on the right of the thread' }, { icon: 'arrow.clockwise', text: 'It redraws as the agent saves' }, { icon: 'arrow.uturn.backward', text: 'A story test that fails after a turn goes back to the agent' }] },
    },
    release: {
      name: 'release-tools', title: 'Release tools', version: '0.9.0', description: 'Cuts a release and writes its notes', access: 'full',
      adds: [], reach: [], fullWhy: ['It runs a program of its own as you, for your agents to use.', "It gives your agents instructions, which they follow with your threads' access."],
      // Too long for a line, its last word too long for one by itself: the
      // page has to wrap it, as a cut one could hide its end.
      mcpCommands: [`release: node ./server.mjs --repo threadbear --channel stable --notes ./notes/next.md --also ${'very-'.repeat(30)}long --then ./last-thing-it-does.sh`],
      skills: [{ name: 'Cut a release', description: 'Tags the version and writes the notes' }],
    },
    rust: {
      name: 'rust-checks', title: 'Rust checks', version: '1.4.0', description: 'Clippy warnings beside the thread',
      adds: [{ id: 'clippy', kind: 'panel', title: 'Clippy', detail: 'reads by itself, at most every 10 minutes' }],
      reach: [links('github.com'), run('cargo audit --json'), run('cargo clippy --message-format=json')],
    },
    worktrees: {
      name: 'worktrees', title: 'Worktrees', version: '2.0.2', description: 'Which worktrees have work left',
      adds: [{ id: 'trees', kind: 'panel', title: 'Worktrees', detail: 'reads by itself, at most every minute' }],
      reach: [git, title],
      page: {
        icon: 'arrow.triangle.branch', color: 'green', about: "When a few agents are working on the same repo, it's easy to lose track of what's finished. This lists every worktree beside your thread and marks the ones that still have work to land.",
        use: [{ icon: 'sidebar.right', text: 'Open Worktrees on the right of a thread' }, { icon: 'pencil', text: 'Marked ones have changes nobody has committed' }, { icon: 'arrow.triangle.merge', text: 'Ticked ones have nothing left to land' }],
        sample: [{ panel: 'trees', title: 'Worktrees', summary: '2 with work not on main', items: [
          { title: 'fix-login', detail: '3 ahead of main · 2 uncommitted', icon: 'folder', tone: 'attention' },
          { title: 'dark-mode', detail: '1 ahead of main', icon: 'folder' },
          { title: 'share-button', detail: 'nothing ahead of main', icon: 'folder', tone: 'done' },
          { title: 'new-icons', detail: 'nothing ahead of main', icon: 'folder', tone: 'done' },
        ] }],
      },
    },
    tandem: {
      name: 'tandem', title: 'Tandem', version: '3.1.0', description: 'Your turn, for video folders', access: 'full',
      adds: [{ id: 'turn', kind: 'button', title: 'Your turn', detail: 'sends a message' }], reach: [reach('prompt', 'Send this message when you press “Your turn”:', 'It is my turn in Tandem.')], fullWhy: ['It runs a program of its own as you, for your agents to use.'],
      mcpCommands: ['tandem: node ./server.mjs --folder ~/Movies'], skills: [],
    },
    dev: {
      name: 'dev-server', title: 'Dev server', version: '0.1.0', description: 'Starts the project and shows its page',
      adds: [
        { id: 'start', kind: 'button', title: 'Start', detail: 'runs a command' },
        { id: 'page', kind: 'panel', title: 'Page', detail: 'shows localhost:5173' },
        { id: 'log', kind: 'panel', title: 'Server log', detail: "reads while it's open" },
      ],
      // Its log runs one of the project's own commands by itself, so it's
      // turned on a project at a time.
      reach: [run('npm run --silent log'), reach('press', 'Run, when you press “Start”,', 'npm run dev'), reach('page', 'Show the page', 'http://localhost:5173')],
      page: { icon: 'play', color: 'blue', about: 'Starts this project and shows its page beside the thread, so you see each change as it lands.', use: [{ icon: 'play', text: 'Press Start over the message box' }, { icon: 'sidebar.right', text: 'Open Page on the right to see it' }] },
    },
  };
  for (const f of Object.values(files)) f.digest = pluginDigest(f.name, f.version);
  const allowed = (file, { without = [], versions, projects }) => ({
    allowed: file.reach.filter((r) => !without.includes(r.code)).map((r) => r.key), projects, everywhere: false, versions, runs: versions[0].digest,
  });
  return {
    files,
    suggested: [
      { repo: walkies, repoName: 'Walkies', path: 'tools/walkies-stats', why: 'How many walks are on right now', file: files.stats },
      { repo: threadbear, repoName: 'Threadbear', path: 'tools/storybook', why: 'Our component gallery', file: files.storybook },
      { repo: threadbear, repoName: 'Threadbear', path: 'tools/release', why: 'How we cut a release', file: files.release },
    ],
    added: [
      { id: 'rust-checks', dir: '/Users/alex/plugins/rust-checks', enabled: true, file: files.rust,
        mine: allowed(files.rust, { without: ['github.com', 'cargo audit --json'], projects: [threadbear], versions: [version('rust-checks', '1.3.0', 13, 'you')] }) },
      { id: 'worktrees', dir: '/Users/alex/plugins/worktrees', enabled: true, file: files.worktrees,
        mine: allowed(files.worktrees, { projects: [walkies, threadbear], versions: [version('worktrees', '2.0.2', 2, 'itself'), version('worktrees', '2.0.1', 13, 'you')] }) },
      { id: 'tandem', dir: '/Users/alex/plugins/tandem', enabled: true, file: files.tandem,
        mine: { ...allowed(files.tandem, { projects: [walkies], versions: [version('tandem', '3.1.0', 20, 'you')] }), full: true } },
      { id: 'dev-server', dir: '/Users/alex/plugins/dev-server', enabled: false, file: files.dev },
    ],
  };
}
const eachProject = (file) => file.reach.some((r) => r.kind === 'run');
function pluginsNow() {
  const off = process.env.TB_MOCK_PLUGINS === 'off';
  const plugins = mockPlugins.added.map(({ id, dir, enabled, file, mine, trusted, later }) => {
    // `trusted`: for its skills alone, with nothing it adds allowed.
    const full = file.access === 'full';
    const runs = trusted ?? mine?.runs;
    const base = {
      id, dir, name: file.name, ...(file.title ? { title: file.title } : {}), version: file.version, description: file.description, enabled, valid: true,
      trustState: !runs ? 'untrusted' : runs === file.digest ? 'trusted' : 'changed', digest: file.digest,
      mcpCommands: file.mcpCommands ?? [], skills: file.skills ?? [], mcpServers: [], ignoredExtensions: [], warnings: [], errors: [],
    };
    // One that adds nothing you see has none of the rest, but why it's Full access.
    if (off) return base;
    if (!file.adds.length) return { ...base, ...(full ? { fullWhy: file.fullWhy } : {}) };
    const running = mine?.versions.find((v) => v.digest === mine.runs);
    const more = mine || trusted ? file.reach.filter((r) => !mine?.allowed.includes(r.key)) : [];
    const held = mine?.held?.digest === file.digest ? mine.held : undefined;
    return {
      ...base, access: full ? 'full' : 'limited', ...(full ? { fullWhy: file.fullWhy } : {}), adds: file.adds, reach: file.reach, ...(file.page ? { page: file.page } : {}),
      ...(more.length ? { more } : {}), needsProject: eachProject(file), projects: mine?.projects ?? [], everywhere: mine?.everywhere ?? false,
      ...(running ? { running: { digest: running.digest, version: running.version, at: running.at } } : {}),
      ...((trusted && !mine) || (mine && mine.runs !== file.digest && !held) ? { waiting: { digest: file.digest, version: file.version, ...(later === file.digest ? { later: true } : {}) } } : {}),
      ...(held ? { held } : {}),
      versions: (mine?.versions ?? []).map((v) => ({ ...v, ...(v === running ? { running: true } : {}), ...(mine.full ? { gone: true } : {}) })),
    };
  });
  if (off) return { enabled: true, plugins };
  const suggested = mockPlugins.suggested.filter((s) => !mockPlugins.added.some((a) => a.dir === path.posix.join(s.repo, s.path))).map(({ file, ...s }) => ({
    ...s, dir: path.posix.join(s.repo, s.path), name: file.name, ...(file.title ? { title: file.title } : {}), version: file.version, description: file.description,
    access: file.access ?? 'limited', ...(file.fullWhy ? { fullWhy: file.fullWhy, skills: file.skills ?? [], mcpCommands: file.mcpCommands ?? [] } : {}),
    adds: file.adds, reach: file.reach, ...(file.page ? { page: file.page } : {}), digest: file.digest,
  }));
  return { enabled: true, plugins, ui: true, suggested };
}
function pluginsChanged() {
  broadcast('plugins.updated', {});
  return pluginsNow();
}
// The runner's own rules and words (runner/src/agent-plugins.ts), as far as
// the page can meet them.
async function pluginsRequest(method, p) {
  if (!mockPlugins || oldRunner) throw rpcError(-32601, `Unknown method ${method}`);
  // Long enough to see a button spin.
  if (method !== 'plugins.list') await sleep(150);
  const bad = (message) => rpcError(-32602, message);
  const now = Date.now();
  const allow = (entry, digest, folder, everywhere, seen, picked) => {
    const { file } = entry;
    const full = file.access === 'full';
    if (file.adds.length && digest === undefined) throw bad('Say which version was shown (digest).');
    if (digest !== undefined && digest !== file.digest) {
      broadcast('plugins.updated', {});
      throw bad('The plugin changed since it was shown. Look at it again, then trust it.');
    }
    if (full && !file.adds.length) {
      entry.trusted = file.digest;
      return;
    }
    if (file.reach.some((r) => !entry.mine?.allowed.includes(r.key) && !seen?.includes(r.key))) throw bad('It wants to do things that were not on the screen. Look at it in Plugins, on the left bar.');
    delete entry.trusted;
    const had = entry.mine;
    const projects = [...new Set(picked ?? [...(had?.projects ?? []), ...(folder ? [folder] : [])])];
    const all = everywhere ?? (folder || picked ? false : had?.everywhere ?? false);
    if (all && eachProject(file)) throw bad("It runs a project's commands by itself, so it can't be on everywhere. Pick the projects to turn it on for.");
    if (!full && !all && !projects.length) throw bad('Pick a project to turn it on for.');
    entry.mine = {
      allowed: [...new Set([...(had?.allowed ?? []), ...file.reach.map((r) => r.key)])], projects, everywhere: all, runs: digest, ...(full ? { full } : {}),
      versions: [{ digest, version: file.version, at: now, how: 'you' }, ...(had?.versions ?? []).filter((v) => v.digest !== digest)].slice(0, 10),
    };
  };
  const mustGet = () => {
    const entry = mockPlugins.added.find((a) => a.id === p.id);
    if (!entry) throw bad('No such plugin.');
    return entry;
  };
  switch (method) {
    case 'plugins.list':
    case 'plugins.reload':
      return pluginsNow();
    case 'plugins.add': {
      if (typeof p.dir !== 'string' || !path.posix.isAbsolute(p.dir)) throw bad('Pick a folder.');
      const suggested = mockPlugins.suggested.find((s) => path.posix.join(s.repo, s.path) === p.dir);
      if (!suggested && !p.dir.includes('plugin')) throw bad('No plugin.json in that folder.');
      let entry = mockPlugins.added.find((a) => a.dir === p.dir);
      if (!entry) {
        const id = path.posix.basename(p.dir);
        entry = { id, dir: p.dir, enabled: false, file: suggested?.file ?? { ...mockPlugins.files.storybook, name: id, title: undefined, digest: pluginDigest(id, '1.0.0'), version: '1.0.0' } };
        mockPlugins.added.push(entry);
      }
      const list = pluginsChanged();
      return { plugin: list.plugins.find((x) => x.id === entry.id), list };
    }
    case 'plugins.addSuggested': {
      const s = mockPlugins.suggested.find((x) => x.repo === p.repo && path.posix.join(x.repo, x.path) === p.dir);
      if (!s) throw bad("That repo doesn't suggest this plugin now. Look again.");
      if (p.digest !== s.file.digest) throw bad('The plugin changed since it was shown. Look at it again.');
      // The runner takes no notice of these. Here one is a request that isn't this plugin's.
      if (p.reach.some((k) => !s.file.reach.some((r) => r.key === k))) throw bad("It isn't on that plugin's list.");
      const entry = { id: path.posix.basename(s.path), dir: p.dir, enabled: false, file: s.file };
      // Full access is only added: it's trusted on its own page.
      if (s.file.access !== 'full') {
        allow(entry, p.digest, p.repo, p.everywhere, p.reach, p.projects);
        entry.enabled = true;
      }
      mockPlugins.added.push(entry);
      return pluginsChanged();
    }
    case 'plugins.trust': {
      const entry = mustGet();
      allow(entry, p.digest, p.folder, p.everywhere, p.reach, p.projects);
      if (p.enable !== false) entry.enabled = true;
      return pluginsChanged();
    }
    case 'plugins.setEnabled':
      mustGet().enabled = p.enabled === true;
      return pluginsChanged();
    case 'plugins.setProjects': {
      const entry = mustGet();
      if (!entry.mine) throw bad('Turn this plugin on first.');
      if (p.everywhere && eachProject(entry.file)) throw bad("It runs a project's commands by itself, so it can't be on everywhere.");
      entry.mine.projects = [...new Set(p.projects)];
      entry.mine.everywhere = p.everywhere === true;
      return pluginsChanged();
    }
    case 'plugins.later': {
      const entry = mustGet();
      if (pluginsNow().plugins.find((x) => x.id === entry.id)?.waiting?.digest !== p.digest) throw bad('The plugin changed since it was shown. Look at it again.');
      entry.later = p.digest;
      return pluginsChanged();
    }
    case 'plugins.goBack': {
      const entry = mustGet();
      const to = entry.mine?.versions.find((v) => v.digest === p.digest);
      if (entry.mine?.full) throw bad("A Full access plugin can't go back to an earlier version yet.");
      if (!to) throw bad("That version isn't kept any more.");
      const { file, mine } = entry;
      mine.versions = [{ ...to, at: now, how: 'back' }, ...mine.versions.filter((v) => v !== to)];
      mine.runs = to.digest;
      if (file.digest === to.digest) delete mine.held;
      else mine.held = { digest: file.digest, version: file.version };
      return pluginsChanged();
    }
    case 'plugins.remove': {
      const entry = mustGet();
      mockPlugins.added = mockPlugins.added.filter((a) => a !== entry);
      return pluginsChanged();
    }
    // Specs only: trusted with the experiment off, so what it adds to
    // threads has never been allowed.
    case 'mock.pluginUnseen': {
      const entry = mustGet();
      entry.trusted = entry.file.digest;
      delete entry.mine;
      pluginsChanged();
      return {};
    }
    // Specs only: the folder's files change, unannounced unless `tell`, as they
    // can between your reading what a plugin reaches and turning it on.
    case 'mock.pluginFilesChanged': {
      const file = Object.values(mockPlugins.files).find((f) => f.title === p.title);
      if (!file) throw bad('No such demo plugin.');
      file.digest = pluginDigest(file.name, `${file.version}+${now}`);
      if (p.long) {
        const code = Array.from({ length: 60 }, (_, i) => `${i + 1}. Look at one more component.`).join('\n');
        file.reach.push({ key: 'prompt:long', kind: 'prompt', text: 'Send this message when you press “Look”:', code });
      }
      if (p.tell) pluginsChanged();
      return {};
    }
  }
  throw rpcError(-32601, `Unknown method ${method}`);
}
// TB_MOCK_LIVE_PAGES=<an .html file>: demo_live_page, a thread whose reply
// shows that page as a live page.
function addLivePageDemo(page) {
  const id = 'demo_live_page';
  const at = new Date(Date.now() - 5 * 60_000).toISOString();
  const summary = {
    id, title: 'Show the garden lights', cwd: path.dirname(page), accountId: 'claude-main', provider: 'claude',
    permissionMode: 'full', status: 'idle', live: false, needsYou: false, createdAt: at, updatedAt: at, lastActivityAt: at,
    preview: 'Here it is with the effect running.', lastSeq: 3, lastSeenSeq: 3,
  };
  const events = [
    { seq: 1, ts: at, threadId: id, turnId: 't0', type: 'user.message', text: 'Can I see the stairs strings with an effect running?', images: [] },
    { seq: 2, ts: at, threadId: id, turnId: 't0', type: 'assistant.text', itemId: 'm1', text: `Here it is with the effect running. Drag to turn it, scroll to zoom.\n\n![Garden lights](${page})\n\nIt's one file, so your phone gets it too.` },
    { seq: 3, ts: at, threadId: id, turnId: 't0', type: 'turn.completed', outcome: 'completed', durationMs: 72000, needs: 'nothing' },
  ];
  threads.set(id, { summary, events, inProgress: new Map(), timers: [] });
}

// GitHub for the PR tab, made up: one open PR whose checks
// have a failure, which Close turns closed a moment later, as gh would.
const MOCK_PR_URL = 'https://github.com/acme/app/pull/72';
// One in each other state, for the pills in a reply: a state and title only.
const MOCK_OTHER_PRS = {
  'https://github.com/acme/app/pull/73': { state: 'draft', title: 'Tidy the imports' },
  'https://github.com/acme/app/pull/74': { state: 'merged', title: 'Faster search' },
  'https://github.com/acme/app/pull/75': { state: 'closed', title: 'Bring back the old sidebar' },
};
// TB_MOCK_PR_AVATARS: GitHub's own pictures for them (fetched from GitHub),
// for a screenshot; without it every one shows its letter, and no spec
// reaches out to GitHub.
function mockPrActivity() {
  const at = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
  const avatar = (path) => (process.env.TB_MOCK_PR_AVATARS ? { avatar: `https://avatars.githubusercontent.com/${path}?s=64&v=4` } : {});
  const bot = (author, path) => ({ author, bot: true, ...avatar(path) });
  const review = (minutes, files) => ({
    kind: 'review', review: 'commented', ...bot('review-bot', 'in/15368'), at: at(minutes),
    body: `**No issues found** across ${files} file${files === 1 ? '' : 's'}.\n\n<details>\n<summary>Prompt for agents</summary>\n\n\`\`\`\nCheck each finding is real before you fix it.\n\`\`\`\n\n</details>\n\n<sub>Reply to ask review-bot about it.</sub>`,
  });
  return [
    { kind: 'comment', ...bot('deploy-bot', 'u/9919'), at: at(300), body: '<!-- deploy-bot -->\n### Preview is ready\n\n| Project | Status | Preview |\n|---|---|---|\n| app | Ready | [Open it](https://example.com/preview) |\n\n<sub>Updated for the latest commit.</sub>' },
    review(280, 2),
    review(260, 3),
    review(240, 1),
    review(220, 2),
    { kind: 'comment', ...bot('ci-bot', 'in/15368'), at: at(200), body: '> [!IMPORTANT]\n> This PR changes a file other teams use, so one of them should look at it too.[^1]\n\n[^1]: The shared files are listed in `CODEOWNERS`.' },
    { kind: 'review', review: 'commented', ...bot('review-bot', 'in/15368'), at: at(150), body: '**1 issue found** in `runner/src/swift-changes.ts`: a commit touching only `desktop/` now returns `ported` before it checks for Swift files. A very long line so the row has to cut it short with an ellipsis at its end.' },
    { kind: 'comment', author: 'sam-acme', bot: false, ...(process.env.TB_MOCK_PR_AVATARS ? { avatar: 'https://avatars.githubusercontent.com/u/583231?s=64&v=4' } : {}), at: at(60), body: 'Good catch from the bot:\n\n> a commit touching only `desktop/` now returns `ported`\n\nFixed in the last push.' },
    { kind: 'comment', author: 'mikecann', at: at(30), body: 'Thanks, looking now.', mine: true },
    ...mockLineComments(at, bot),
  ].map((a, i) => (a.code ? a : { ...a, id: `${a.kind === 'review' ? 'PRR' : 'IC'}_mock${i}`, url: `${MOCK_PR_URL}#issuecomment-${i + 1}`, ...(a.author === 'sam-acme' ? { reactions: [{ content: 'HEART', count: 2, mine: false }] } : {}) })).sort((a, b) => a.at.localeCompare(b.at));
}
// Comments on lines of code: two of the reviewer bot's resolved, one it
// left open, and a person's with a reply.
function mockLineComments(at, bot) {
  const line = (n, who, minutes, body, code, replies = []) => ({
    kind: 'line', ...who, at: at(minutes), body, id: `PRRC_mock${n}`, url: `${MOCK_PR_URL}#discussion_r${n}`,
    code: { thread: `PRRT_mock${n}`, path: 'runner/src/swift-changes.ts', canReply: true, canResolve: true, ...code }, replies,
  });
  const hunk = mockHunk();
  const reviewer = bot('review-bot', 'in/15368');
  return [
    line(1, reviewer, 149, '**Nit:** this name says less than it could.', { line: 41, resolved: true, hunk: { ...hunk, lines: hunk.lines.slice(0, 1) } }),
    line(2, reviewer, 149, 'The type here is wider than it needs to be.', { line: 45, resolved: true, outdated: true }),
    line(3, reviewer, 149, "**A fork's own `desktop/` files count too.** Check the folder is the repo's before you call it ported.\n\n<details>\n<summary>Prompt for agents</summary>\n\nCheck the finding is real first.\n\n</details>", { line: 43, hunk: { ...hunk, lines: hunk.lines.slice(0, 4) } }),
    line(4, { author: 'priya', bot: false }, 50, 'Could this miss a file in a folder that only starts with `desktop`?', { startLine: 42, line: 43, hunk: { ...hunk, lines: hunk.lines.slice(0, 4) } }, [
      { kind: 'line', author: 'sam-acme', bot: false, at: at(40), body: 'The slash rules those out, but I can add a test for it.', id: 'PRRC_mock41', url: `${MOCK_PR_URL}#discussion_r41` },
    ]),
  ];
}
function mockHunk() {
  return { oldStart: 41, oldLines: 3, newStart: 41, newLines: 5, lines: ['   const touched = files.filter(isSwift)', "-  if (touched.length) return 'port'", "+  if (!touched.length) return 'none'", "+  if (files.some((f) => f.startsWith('desktop/'))) return 'ported'", "+  return 'port'"] };
}
// Set once a TB_MOCK_PR_DRAFT draft is marked ready, so it stays open.
let mockPrReadied = false;
// The PRs whose auto-fix wand is on (`prWatch.set`).
const mockPrWatched = new Set();
const mockPr = {
  url: MOCK_PR_URL, owner: 'acme', repo: 'app', number: 72, title: 'Fewer approvals when a fork brings in a release', author: 'sam-acme',
  state: 'open', head: 'approvals-fixes', base: 'main', additions: 33, deletions: 11, changedFiles: 2,
  body: 'Changes from a fork bringing in a release while switching to the new app.\n\n- A Swift commit that also changed `desktop/` now counts as ported.\n\n<details>\n<summary>How I tested it</summary>\n\nBrought a release into a fork with two Swift commits waiting, and checked each was marked ported.\n\n</details>',
  createdAt: new Date(Date.now() - 3600_000).toISOString(), review: '', mergeable: 'yes', canMerge: true, mergeMethods: ['rebase', 'squash'],
  // TB_MOCK_PR_OLD_GH: a gh from before it could take pictures.
  attach: !process.env.TB_MOCK_PR_OLD_GH,
  checks: [
    { name: 'Windows', state: 'failed', url: 'https://github.com/acme/app/actions/runs/1', seconds: 451 },
    { name: 'Quick check', state: 'passed', url: 'https://github.com/acme/app/actions/runs/2', seconds: 64 },
  ],
  // Made-up bots and people (the PR panel's Activity, pr_activity.rs): a
  // deploy bot, a reviewer bot's run of four, a CI bot's alert, the
  // reviewer again, then people.
  activity: mockPrActivity(),
  files: [{ path: 'runner/src/swift-changes.ts', additions: 3, deletions: 1, hunks: [mockHunk()] }],
};

// Nested threads (the nestedThreads experiment): a coordinator thread and the
// threads it started, as in mockup sub-A. Only when asked, as it adds rows
// other specs count.
if (process.env.TB_MOCK_NESTED) addDemoNested();
// A big set for timing the Projects view (TB_MOCK_PERF_PROJECTS=<threads>):
// that many threads over 80 projects, nearly all archived, the open ones
// partly waiting on a card of asks, and a third of the projects with a
// picture for an icon: the shape of Mike's install on 11 Nov (1,186
// threads, 1,151 archived, 83 projects).
if (process.env.TB_MOCK_PERF_PROJECTS) addPerfProjects(Number(process.env.TB_MOCK_PERF_PROJECTS));

const token = crypto.randomBytes(24).toString('hex');
fs.mkdirSync(path.join(dataDir, 'secrets'), { recursive: true });
fs.mkdirSync(path.join(dataDir, 'inbox'), { recursive: true });
fs.writeFileSync(path.join(dataDir, 'secrets/runner-token'), token + '\n', { mode: 0o600 });

// What `hello` and `runner.status` report. mock.restart bumps the version,
// as a deploy would, so the app's "Runner restarted" note has two to name.
let runnerVersion = '0.0.0-mock';
let restarts = 0;
let restartEpoch = 0;
// In-flight settings.update calls (may be waiting in jitter) so mock.* setup
// overrides wait for earlier client edits instead of being overwritten by them.
const pendingSettingsUpdates = new Set();
const startedAt = iso();
// A restart waiting for threads (mock.restartPending): { when, reason?,
// resumeThreadId?, requestedAt, waitingFor: string[] }.
let pendingRestart;
// A runner on a loaded Mac (mock.slow): `ms` holds threads.send,
// threads.create and threads.update that long before they're handled, as
// a stalled event loop does; `queueMs` answers threads.send at once but
// starts its turn (and its user.message) that much later, as a message
// queued behind a running turn is. closingMs delays a tick so an archive
// can finish before the tick arrives. All 0 by default.
let slow = { ms: 0, queueMs: 0, closingMs: 0 };
// A send to another runner whose confirmation Convex loses (mock.unconfirmed),
// answered as relay.ts does: 'arrives' shows it in the thread first, 'lost' doesn't.
let unconfirmed = '';
let unconfirmedAnswers = 0;
// The runner's own update (protocol "Runner updates"), set by mock.updates.
let updates = { state: 'idle', oldRunners: [] };

/** @type {Set<{ws: any, subs: Set<string>, authed: boolean}>} */
const clients = new Set();

let wss = listen(Number(args.port ?? 0));

// The WebSocket server, on its own so mock.restart can close it and listen
// again on the same port, the way the real runner goes away and comes back.
function listen(port) {
  // No `path`: onConnection turns away anything but /rpc itself.
  const server = new WebSocketServer({ host: '127.0.0.1', port, maxPayload: 64 * 1024 * 1024 });
  server.on('listening', () => {
    const { port } = server.address();
    // Renamed into place like the real runner's (atomicWriteFileSync): a
    // reader that caught it half written saw no port, fell back to 8797,
    // the live runner's, and was refused as unauthorized (testPools, 5 Nov).
    const config = path.join(dataDir, 'runner.json');
    fs.writeFileSync(`${config}.tmp`, JSON.stringify({ port, mock: true }, null, 2));
    fs.renameSync(`${config}.tmp`, config);
    log(`listening on ws://127.0.0.1:${port}/rpc with ${threads.size} threads`);
    // Written whole and renamed into place, so a reader never sees it empty.
    if (args['ready-file']) {
      fs.writeFileSync(`${args['ready-file']}.tmp`, String(port));
      fs.renameSync(`${args['ready-file']}.tmp`, args['ready-file']);
    }
  });
  server.on('connection', onConnection);
  return server;
}

function onConnection(ws, request) {
  const where = (request.url ?? '').split('?')[0];
  if (where !== '/rpc') return ws.close(4404, 'not found');
  const header = request.headers['authorization'] ?? '';
  // `as` is whose threads it sees: this runner's (null). handle() answers
  // a request about one of mac-mini's as mac-mini (BRUCE), as the backend would.
  const client = { ws, subs: new Set(), authed: header === `Bearer ${token}`, as: null };
  clients.add(client);
  ws.on('close', () => clients.delete(client));
  // The real runner's auth challenge (docs/protocol/connection.md, "Auth"), for a
  // client that didn't send the old bearer header.
  const challenge = client.authed ? null : newNonce();
  // Bound to its own listening port, as the real runner's are.
  const channel = { server: 'primary', port: request.socket.localPort };
  if (challenge) ws.send(wsJson({ jsonrpc: '2.0', method: 'auth.challenge', params: { version: 1, nonce: challenge, port: channel.port } }));
  ws.on('message', (raw) => {
    let message;
    try {
      message = JSON.parse(raw.toString());
    } catch {
      if (!client.authed) return ws.close(4401, 'unauthorized');
      return reply(client, null, null, { code: -32700, message: 'Parse error' });
    }
    if (!client.authed) {
      const p = message.params ?? {};
      if (message.method === 'auth.prove' && challenge && isNonce(p.nonce) && p.proof === authProof(token, 'client', challenge, p.nonce, channel)) {
        client.authed = true;
        return reply(client, message.id, { proof: authProof(token, 'runner', challenge, p.nonce, channel) });
      }
      if (message.method === 'auth' && p.token === token) {
        client.authed = true;
        return reply(client, message.id, {});
      }
      return ws.close(4401, 'unauthorized');
    }
    handle(client, message).catch((error) => {
      reply(client, message.id, null, { code: error.code ?? -32000, message: error.message, ...(error.data ? { data: error.data } : {}) });
    });
  });
}

// accounts.findWork's thread for each login.
const findWorkThreads = new Map();

async function handle(client, { id, method, params = {} }) {
  // Each runner knows only its own threads: asking this one about one of
  // mac-mini's (or mac-mini about this one's) is "Thread not found"...
  let caller = client;
  if (typeof params?.threadId === 'string' && threads.has(params.threadId) && ownerOf(params.threadId) !== client.as) {
    // ...except that this runner answers for mac-mini's threads through the
    // backend (docs/protocol/runners.md, "Other runners' threads through the
    // backend"), the app's default way in: here, that's mac-mini's own code
    // answering, on the same connection and with the same shapes. Events
    // come to whoever subscribed, whichever runner's connection they used.
    const owner = ownerOf(params.threadId);
    if (client.as !== null || !(runners.some((r) => !r.self && r.id === owner) || boxes.has(owner) || (owner && owner === cloud.state.runner?.runnerId))) {
      return reply(client, id, null, { code: -32004, message: 'Thread not found' });
    }
    caller = { ...client, as: ownerOf(params.threadId) };
  }
  if (method === 'threads.create' && params?.runnerId === BRUCE && client.as === null) {
    // A new thread on mac-mini through this runner, as the relay files it.
    caller = { ...client, as: BRUCE };
  }
  const epoch = restartEpoch;
  const run = async () => {
    // THREADBEAR_MOCK_JITTER_MS: every request answered after a random wait up
    // to this long, so answers can come back in a different order from the
    // asks, as a busy real runner's can (features/tools/stress.mjs).
    const jitter = Number(process.env.THREADBEAR_MOCK_JITTER_MS ?? 0);
    // Not the specs' own mock.* calls: they set up a scenario in order, and a
    // real runner never sees them.
    if (jitter > 0 && method !== 'hello' && !method.startsWith('mock.')) await new Promise((resolve) => setTimeout(resolve, Math.random() * jitter));
    if (slow.closingMs > 0 && method === 'tasks.update' && params?.closing === true) {
      await new Promise((resolve) => setTimeout(resolve, slow.closingMs));
    }
    if (slow.ms > 0 && ['threads.send', 'threads.create', 'threads.update'].includes(method)) {
      await new Promise((resolve) => setTimeout(resolve, slow.ms));
    }
    // If the client disconnected or the runner restarted while this delayed
    // request was waiting, drop it instead of mutating post-restart state or
    // replying to a dead socket.
    if (!method.startsWith('mock.') && (client.ws.readyState !== 1 || !clients.has(client) || restartEpoch !== epoch)) return;
    const result = await dispatch(caller, method, params);
    if (id !== undefined && id !== null) reply(client, id, result ?? {});
    // Like the real runner: a client that says hello hears about a restart
    // that's waiting, straight after the hello result.
    if (method === 'hello' && pendingRestart) {
      const onYou = pendingRestart.waitingFor.filter((id) => threads.get(id)?.summary.status === 'waiting').length;
      notice(client, 'info', pendingMessage(pendingRestart.waitingFor.length, onYou));
    }
  };
  if (method === 'settings.update') {
    const pending = run();
    pendingSettingsUpdates.add(pending);
    try {
      return await pending;
    } finally {
      pendingSettingsUpdates.delete(pending);
    }
  }
  return run();
}

let mockArtifacts;
let mockAccessRequests = [];

async function dispatch(client, method, p) {
  switch (method) {
    case 'mock.moveLivePage': {
      const file = [...livePages.values()].find((row) => row.title === 'Walk sharing RSVP')?.path;
      if (!file || !file.startsWith(path.join(os.tmpdir(), 'tb-mock-live-pages-')) || path.basename(file) !== 'walk-rsvp.html') throw rpcError(-32602, 'No demo file.');
      fs.renameSync(file, file + '.moved');
      return {};
    }
    case 'mock.artifacts':
      mockArtifacts = new Map();
      mockAccessRequests = [];
      broadcast('artifacts.accessRequests', { requests: [] });
      return {};
    case 'mock.accessRequest': {
      const req = {
        id: typeof p.id === 'string' ? p.id : `req_${mockAccessRequests.length + 1}`,
        slug: typeof p.slug === 'string' ? p.slug : 'mock-artifact',
        title: typeof p.title === 'string' ? p.title : 'Trip plan',
        ...(typeof p.requesterName === 'string' && p.requesterName ? { requesterName: p.requesterName } : {}),
        requestedAt: Date.now(),
      };
      mockAccessRequests = [req, ...mockAccessRequests.filter((r) => r.id !== req.id)];
      broadcast('artifacts.accessRequests', { requests: mockAccessRequests });
      return { request: req };
    }
    case 'artifacts.accessRequests':
      return { requests: mockAccessRequests };
    case 'artifacts.resolveAccessRequest': {
      const req = mockAccessRequests.find((r) => r.id === p.id);
      if (!req) return { ok: false, changed: false, error: 'Access request not found.' };
      if (p.action === 'makePublic') {
        mockAccessRequests = mockAccessRequests.filter((r) => r.slug !== req.slug);
        if (mockArtifacts) {
          for (const [k, entry] of mockArtifacts.entries()) {
            if (entry.url.endsWith(`/a/${req.slug}`)) {
              mockArtifacts.set(k, { ...entry, visibility: 'public' });
            }
          }
        }
        broadcast('artifacts.accessRequests', { requests: mockAccessRequests });
        broadcast('artifacts.visibilityChanged', { slug: req.slug, visibility: 'public' });
        return { ok: true, slug: req.slug, visibility: 'public', changed: true };
      }
      mockAccessRequests = mockAccessRequests.filter((r) => r.id !== req.id);
      broadcast('artifacts.accessRequests', { requests: mockAccessRequests });
      return { ok: true, slug: req.slug, changed: true };
    }
    case 'quilt.get':
    case 'quilt.shown':
    case 'quilt.seen':
      if (oldRunner) throw rpcError(-32601, `Unknown method ${method}`);
      if (method === 'quilt.shown') return markQuilt(p.ids, ['shownAt']);
      if (method === 'quilt.seen') return markQuilt(p.ids, ['shownAt', 'seenAt']);
      mockQuilt.threads = Math.max(mockQuilt.threads, p.threads ?? 0);
      return quiltNow();
    case 'mock.quilt':
      mockQuilt = makeQuilt({ on: p.on !== false, celebrated: p.celebrated === true });
      broadcast('quilt.updated', quiltNow());
      return quiltNow();
    case 'mock.quiltEarn':
      if (!QUILT_SQUARES.some((square) => square.id === p.id)) throw rpcError(-32602, 'No such square.');
      if (!mockQuilt.earned.has(p.id)) mockQuilt.earned.set(p.id, { at: iso() });
      broadcast('quilt.updated', quiltNow());
      return quiltNow();
    case 'artifacts.list':
    case 'artifacts.preview':
    case 'artifacts.recordOpen':
    case 'artifacts.forget':
      return livePagesRequest(method, p);
    case 'plugins.list':
    case 'plugins.reload':
    case 'plugins.add':
    case 'plugins.addSuggested':
    case 'plugins.trust':
    case 'plugins.setEnabled':
    case 'plugins.setProjects':
    case 'plugins.goBack':
    case 'plugins.later':
    case 'plugins.remove':
    case 'mock.pluginFilesChanged':
    case 'mock.pluginUnseen':
      return pluginsRequest(method, p);
    case 'artifacts.manage': {
      if (p.path === undefined && typeof p.source === 'string' && SOURCE_RE.test(p.source)) return manageLivePage(p);
      if (typeof p.path !== 'string' || !path.isAbsolute(p.path) || !/\.html?$/i.test(p.path) || p.path.length > 4096) {
        throw rpcError(-32602, 'Choose a local HTML file.');
      }
      if (!mockArtifacts) return { available: false };
      let entry = mockArtifacts.get(p.path) ?? null;
      if (p.action === 'status') {
        return {
          available: true,
          url: entry?.url ?? null,
          visibility: entry?.visibility ?? null,
          changed: false,
        };
      }
      if (p.action === 'sync') {
        const visibility = p.visibility === 'public' || p.visibility === 'private'
          ? p.visibility
          : entry?.visibility ?? 'private';
        const url = entry?.url ?? 'https://example.test/a/mock-artifact';
        entry = { url, visibility };
        mockArtifacts.set(p.path, entry);
        return { available: true, url: entry.url, visibility: entry.visibility, changed: true };
      }
      if (p.action === 'setVisibility') {
        if (!entry || (typeof p.expected === 'string' && p.expected !== entry.url)) {
          return { available: true, url: entry?.url ?? null, visibility: entry?.visibility ?? null, changed: false };
        }
        entry = { ...entry, visibility: p.visibility === 'public' ? 'public' : 'private' };
        mockArtifacts.set(p.path, entry);
        return { available: true, url: entry.url, visibility: entry.visibility, changed: true };
      }
      if (p.expected !== (entry?.url ?? null)) {
        return { available: true, url: entry?.url ?? null, visibility: entry?.visibility ?? null, changed: false };
      }
      if (p.action === 'publish') {
        const url = entry?.url ?? 'https://example.test/a/mock-artifact';
        entry = { url, visibility: 'public' };
        mockArtifacts.set(p.path, entry);
        return { available: true, url: entry.url, visibility: entry.visibility, changed: true };
      }
      mockArtifacts.delete(p.path);
      return { available: true, url: null, visibility: null, changed: true };
    }
    case 'hello':
      // The Mac mini has two logins of its own and no pools, as the real one does,
      // so the pickers on its threads plainly aren't this Mac's.
      if (client.as) {
        return { runnerVersion, protocol: 1, accounts: publicAccounts().filter((a) => a.id === 'claude-main' || a.id === 'codex-main'),
          // Its own home folder, so the composer's folder chip on a new
          // thread there shows a path on mac-mini.
          defaults: { ...defaults, poolId: undefined, accountId: 'claude-main', cwd: '/Users/alex/code/misc' }, clis, updates, pools: [] };
      }
      return {
        runnerVersion, protocol: 1, accounts: publicAccounts(),
        defaults: oldRunner ? { ...defaults, poolId: undefined } : defaults, ...(oldRunner ? {} : { providers: [PROVIDER_INFO.claude, PROVIDER_INFO.codex, ...(process.env.TB_MOCK_ANTIGRAVITY ? [PROVIDER_INFO.antigravity] : [])], clis, updates, pools, supportsPersistentOnce: true, experiments: mockExperiments() }),
      };
    // Moving a thread to another runner (docs/protocol.md): a guess from
    // "that runner", and a move that only marks the row, for the app's
    // Move to menu and sheet.
    case 'threads.movePreview': {
      await sleep(500);
      if (moveHold) await moveHold.promise;
      const runner = runners.concat(MORE_RUNNERS).find((r) => r.id === p.runnerId);
      const home = runner?.name === 'mac-mini' ? '/Users/alex' : '/home/alex';
      const problems = p.cwd && !String(p.cwd).startsWith(home) ? [`There's no folder ${p.cwd} on ${runner?.name ?? 'it'}.`] : [];
      return {
        cwd: p.cwd || `${home}/code/threadbear-threads/slot-4`,
        accountId: p.accountId || 'claude-main',
        accounts: [{ id: 'claude-main', provider: 'claude', title: 'Claude', email: 'alex@example.com' }, { id: 'claude-1', provider: 'claude', title: 'Claude', email: 'alex@work.example.com' }],
        leftBehind: moveLeftBehind,
        sourceChecked: true,
        problems,
        worktree: true,
        // The real runner's one-use id for a look that can go (Preview binding).
        ...(problems.length ? {} : { previewId: `mock-preview-${Date.now()}` }),
        ...(moveClone ? { clone: moveClone.to, cloneFrom: moveClone.from } : {}),
      };
    }
    case 'threads.move': {
      lastMove = p;
      const t = threads.get(p.threadId);
      const runner = runners.concat(MORE_RUNNERS).find((r) => r.id === p.runnerId);
      if (t) {
        t.summary.moving = { moveId: 'mock-move', to: p.runnerId, toName: runner?.name ?? p.runnerId, state: 'ready' };
        broadcastSummary(p.threadId);
      }
      return { moveId: 'mock-move' };
    }
    case 'threads.moveCancel': {
      moveCancels.push(p);
      const t = threads.get(p.threadId);
      if (t?.summary.moving) {
        t.summary.moving = { ...t.summary.moving, state: 'cancelled' };
        broadcastSummary(p.threadId);
      }
      return {};
    }
    case 'files.read':
      // Slow enough on mac-mini that the app's loading state shows.
      if (client.as) await sleep(400);
      // Another runner's file asked of this one, as the GPUI app asks for
      // mac-mini's pictures. One pasted into a message there comes, as the
      // real runner gets it from the backend (backend API 87, readFile in
      // runner/src/relay.ts), unless mock.remotePictures plays it as never
      // put up; anything else is refused as the real runner refuses it
      // (runner/src/rpc.ts), never this Mac's file at the same path.
      if (!client.as && typeof p.runnerId === 'string') {
        if (remotePicturesUp && p.runnerId === BRUCE && pastedOn(BRUCE, p.path)) {
          await sleep(400);
          return readFile({ as: BRUCE }, p);
        }
        throw rpcError(-32000, 'Files on another runner are kept there for now.');
      }
      return readFile(client, p);
    case 'files.previewShare': {
      const key = JSON.stringify([p.threadId, p.path]);
      if (p.action === 'read') return sharedPreviews.get(key) ?? null;
      if (p.action === 'remove') sharedPreviews.delete(key);
      if (p.action === 'share') {
        sharedPreviews.set(key, {
          path: p.path, size: Buffer.from(p.data, 'base64').length, data: p.data,
          mediaType: 'text/plain', modifiedAt: new Date().toISOString(), truncated: false,
        });
      }
      return {};
    }
    case 'files.list':
      if (client.as) await sleep(400);
      return listFolder(client, p);
    case 'pools.list':
      if (oldRunner) throw rpcError(-32601, 'Method not found');
      return { pools };
    case 'pools.save': {
      if (oldRunner) throw rpcError(-32601, 'Method not found');
      validatePools(p.pools);
      // Saved ones are runner.json's, not the code default's.
      pools = p.pools.map(({ id, title, accountIds, folders, keepThreads, icon, backup }) => ({ id, title: title || id, accountIds, ...(backup ? { backup } : {}), ...(folders?.length ? { folders } : {}), ...(keepThreads && folders?.length ? { keepThreads } : {}), ...(icon ? { icon } : {}) }));
      broadcast('pools.updated', { pools });
      return { pools };
    }
    case 'runner.status': {
      const all = [...threads.values()].filter((t) => !t.awaitingDestination && (t.runnerId ?? null) === client.as).map((t) => t.summary);
      const status = {
        version: runnerVersion, pid: process.pid, startedAt, home: dataDir, logFile: path.join(dataDir, 'runner.log'),
        liveClis: all.filter((s) => s.live).length,
        running: all.filter((s) => ['starting', 'running', 'waiting'].includes(s.status)).map((s) => s.id),
        background: all.filter((s) => s.background?.length).map((s) => ({ threadId: s.id, tasks: s.background.map((b) => b.description || b.kind) })),
      };
      if (pendingRestart) status.pendingRestart = pendingRestart;
      if (!oldRunner) status.clis = clis;
      // Sync on, to the made-up deployment, so the website's links and
      // sharing show (their links open nothing).
      if (!oldRunner) status.sync = LOCAL_ONLY ? { state: 'ok', url: 'http://127.0.0.1:13210', site: 'http://127.0.0.1:13211', pushOff: true } : { state: 'ok', url: DEMO_DEPLOYMENT };
      return status;
    }
    // The CLI requests only report and pretend: nothing is checked or
    // installed. An update "runs" for a couple of seconds.
    case 'usage.stats': {
      if (oldRunner) throw rpcError(-32601, `Unknown method ${method}`);
      const days = p.days ?? 8;
      if (!Number.isInteger(days) || days < 1 || days > 92) throw rpcError(-32602, 'days must be a whole number from 1 to 92');
      return mockUsageStats(days);
    }
    // The Usage panel's refresh (docs/protocol/settings.md): a moment's wait
    // so the spinner shows, then Codex read again, a little lower each time.
    // The soft one, as the panel opens, takes as long as the real runner's
    // can (every login read again, up to 20 seconds), so the panel has to
    // draw what usage.stats already has rather than wait for it.
    case 'usage.refresh': {
      if (oldRunner) throw rpcError(-32601, `Unknown method ${method}`);
      const days = p.days ?? 8;
      if (!Number.isInteger(days) || days < 1 || days > 92) throw rpcError(-32602, 'days must be a whole number from 1 to 92');
      if (!p.force) await new Promise((r) => setTimeout(r, 20_000));
      if (p.force) {
        await new Promise((r) => setTimeout(r, 1200));
        const codex = accounts.find((a) => a.provider === 'codex' && a.usage);
        if (codex) {
          codex.usage = {
            ...codex.usage,
            readAt: new Date().toISOString(),
            windows: (codex.usage.windows ?? []).map((w) => ({ ...w, remainingPercent: Math.max(0, w.remainingPercent - 6) })),
          };
          broadcast('accounts.updated', { accounts: publicAccounts() });
        }
      }
      return mockUsageStats(days);
    }
    case 'clis.list':
    case 'clis.check':
    case 'clis.update':
    case 'clis.setPolicy': {
      if (oldRunner) throw rpcError(-32601, `Unknown method ${method}`);
      if (method === 'clis.list') return { clis };
      if (method === 'clis.check') {
        for (const cli of clis) if (!p.provider || cli.provider === p.provider) cli.checkedAt = iso();
        broadcastClis();
        return { clis };
      }
      const cli = clis.find((c) => c.provider === p.provider);
      if (!cli) throw rpcError(-32602, 'provider must be claude or codex');
      if (method === 'clis.setPolicy') {
        if (!['auto', 'notify', 'off'].includes(p.policy)) throw rpcError(-32602, 'policy must be auto, notify or off');
        cli.policy = p.policy;
        broadcastClis();
        return { clis };
      }
      fakeCliUpdate(cli, p);
      return { clis };
    }
    case 'threads.list': {
      if (summaryListOverride !== undefined && client.as === null) return summaryListOverride;
      // THREADBEAR_MOCK_LIST_DELAY_MS: answer late, to see the sidebar's
      // loading rows.
      const listDelay = Number(process.env.THREADBEAR_MOCK_LIST_DELAY_MS ?? 0);
      if (listDelay > 0) await new Promise((r) => setTimeout(r, listDelay));
      const include = new Set(p.include ?? ['inbox']);
      const now = Date.now();
      const list = [...threads.values()].filter((t) => !t.awaitingDestination && (t.runnerId ?? null) === client.as).map((t) => t.summary).filter((s) => {
        if (s.archivedAt) return include.has('archived');
        if (s.snoozedUntil && Date.parse(s.snoozedUntil) > now) return include.has('snoozed');
        return include.has('inbox');
      });
      return { threads: newestFirst(list) };
    }
    case 'threads.search': {
      const q = String(p.query ?? '').toLowerCase();
      const list = [...threads.values()].filter((t) => !t.awaitingDestination && (t.runnerId ?? null) === client.as).map((t) => t.summary)
        .filter((s) => s.title.toLowerCase().includes(q) || s.preview.toLowerCase().includes(q));
      return { threads: newestFirst(list).slice(0, p.limit ?? 50) };
    }
    case 'threads.samples': {
      // As the runner makes them (runner/src/samples.ts), each with the
      // Welcome folder's Roll a die chip, as the runner would read it from
      // the patch file the app wrote there.
      // As the runner does: any there are go, and fresh ones are made.
      for (const t of [...threads.values()].filter((t) => t.summary.sample)) {
        threads.delete(t.summary.id);
        broadcast('thread.deleted', { threadId: t.summary.id });
      }
      if (p.remove) return { threads: [] };
      const made = [];
      for (const sample of [...SAMPLE_THREADS].reverse()) {
        const threadId = 'th_sample_' + crypto.randomBytes(4).toString('hex');
        const now = iso();
        const provider = providerOf(defaults.accountId);
        const summary = {
          id: threadId, title: sample.title, cwd: p.cwd, accountId: defaults.accountId, provider,
          model: defaults.models[provider], permissionMode: 'full', status: 'idle', live: false, needsYou: false, sample: true,
          createdAt: now, updatedAt: now, lastActivityAt: now, preview: '', lastSeq: 0, lastSeenSeq: 0,
          actions: [{ id: 'welcome.roll-a-die', title: 'Roll a die', kind: 'command', command: 'echo "You rolled a $(( RANDOM % 6 + 1 ))."', patch: 'welcome', icon: 'dice' }],
          patches: [{ id: 'welcome', source: 'project', file: path.join(p.cwd, '.threadbear/patches/welcome.ts'), icon: 'dice' }],
        };
        threads.set(threadId, { summary, events: [], inProgress: new Map(), timers: [] });
        const turnId = 'turn_' + crypto.randomBytes(4).toString('hex');
        persist(threadId, { type: 'user.message', text: sample.question, images: [] }, turnId);
        persist(threadId, { type: 'turn.started' }, turnId);
        persist(threadId, { type: 'assistant.text', itemId: 'a_' + threadId, text: sample.answer }, turnId);
        persist(threadId, { type: 'turn.completed', outcome: 'completed', durationMs: 4000, needs: sample.needs, ...(sample.asks ? { asks: sample.asks } : {}) }, turnId);
        if (sample.needs === 'you') summary.needsYou = true;
        else if (!sample.unread) summary.lastSeenSeq = summary.lastSeq;
        broadcastSummary(threadId);
        made.push(summary);
      }
      return { threads: made.reverse() };
    }
    case 'threads.create': {
      if (!p.text) throw rpcError(-32602, 'text is required');
      // On a virtual runner (Virtual runners, "Starting from the Mac"): a box
      // of its own, waiting on a token if its login has none.
      if (typeof p.serviceId === 'string') {
        if (!SERVICES.some((s) => s.id === p.serviceId)) throw rpcError(-32602, 'No such virtual runner.');
        if (p.images?.length) throw rpcError(-32602, "Pictures can't go with a thread's first message on a virtual runner yet.");
        await sleep(400);
        const runnerId = 'box_' + crypto.randomBytes(6).toString('hex');
        const threadId = crypto.randomUUID();
        const accountId = p.accountId ?? defaults.accountId;
        const login = accounts.find((a) => a.id === accountId)?.email ?? accountId;
        const now = iso();
        const summary = {
          id: threadId, title: safeSlice(p.text.split('\n')[0], 0, 60), cwd: p.cwd ?? defaults.cwd, accountId, provider: 'claude',
          model: p.model ?? defaults.models.claude, permissionMode: p.permissionMode ?? 'full', status: 'starting', live: false, needsYou: false,
          createdAt: now, updatedAt: now, lastActivityAt: now, preview: safeSlice(p.text, 0, 140), lastSeq: 1, lastSeenSeq: 1,
        };
        threads.set(threadId, { summary, events: [{ seq: 1, ts: now, threadId, turnId: 'box_t0', type: 'user.message', text: p.text, images: [] }], inProgress: new Map(), timers: [], runnerId });
        const token = cloudTokens.get(login);
        boxes.set(runnerId, { state: token?.state === 'valid' ? 'creating' : 'needsToken', service: p.serviceId, login });
        if (token?.state === 'valid') bootBox(runnerId);
        broadcastRemote();
        return { thread: { ...summary, runnerId } };
      }
      // For Cloud: held here, its message in its queue and no turn, until
      // Cloud has it (cloud-start.md).
      if (p.cloud === true) {
        if (!cloud.on) throw rpcError(-32060, 'Cloud is an experiment that is off here.');
        if (p.runnerId || p.serviceId) throw rpcError(-32602, "cloud doesn't go with another runner.");
        const threadId = 'th_' + crypto.randomBytes(6).toString('hex');
        const accountId = p.accountId ?? defaults.accountId;
        const provider = providerOf(accountId);
        const now = iso();
        const summary = {
          ...(p.poolId ? { poolId: p.poolId } : {}),
          id: threadId, title: safeSlice(p.text.split('\n')[0], 0, 60), cwd: p.cwd ?? defaults.cwd, accountId, provider,
          model: p.model ?? defaults.models[provider], effort: p.effort ?? defaults.efforts[provider], permissionMode: p.permissionMode ?? 'full',
          status: 'idle', live: false, needsYou: false, createdAt: now, updatedAt: now, lastActivityAt: now, preview: safeSlice(p.text, 0, 140),
          lastSeq: 0, lastSeenSeq: 0,
          cloudStart: { step: cloud.state.runner?.state === 'ready' ? 'starting' : 'setup', repo: 'acme/website' },
        };
        threads.set(threadId, { summary, events: [], inProgress: new Map(), timers: [], held: { text: p.text, images: p.images ?? [] } });
        broadcastSummary(threadId);
        return { thread: summary };
      }
      // New Thread on a project's page: every project checked first, as the runner does.
      const startIn = (p.projectIds ?? []).map((id) => needProject(id));
      const threadId = 'th_' + crypto.randomBytes(6).toString('hex');
      const now = iso();
      // Like the runner: a login named pins the thread; otherwise a pool
      // (named, else the default) picks one, on the named model's provider.
      // The Mac mini has no pools: a thread made there is on the login named, or
      // its default.
      const pool = !oldRunner && !client.as && !p.accountId ? poolOf(p.poolId ?? defaults.poolId) : undefined;
      const accountId = p.accountId ?? (pool && pickInPool(pool, providerOfModel(p.model))) ?? defaults.accountId;
      const provider = providerOf(accountId);
      const summary = {
        ...(pool ? { poolId: pool.id } : {}),
        id: threadId, title: safeSlice(p.title ?? p.text.split('\n')[0], 0, 60), cwd: p.cwd ?? defaults.cwd,
        accountId, provider, model: p.model ?? defaults.models[provider], effort: p.effort ?? defaults.efforts[provider],
        permissionMode: p.permissionMode ?? 'full', status: 'starting', live: true, needsYou: false,
        createdAt: now, updatedAt: now, lastActivityAt: now, preview: '', lastSeq: 0, lastSeenSeq: 0,
      };
      // Made for mac-mini (threads.create with its runnerId), it's mac-mini's:
      // this runner's clients hear of it through remoteThreads.updated.
      // `fresh`: started this session, so the librarian files it after its first turn
      // (librarianFiles). The demo fixtures never are, so nothing they show changes.
      threads.set(threadId, { summary, events: [], inProgress: new Map(), timers: [], fresh: true, ...(client.as ? { runnerId: client.as } : {}) });
      for (const project of startIn) join(summary, project, 'mike', true);
      broadcastSummary(threadId);
      if (startIn.length) broadcastProjects();
      setTimeout(() => fakeTurn(threadId, p.text, p.images ?? []), 10);
      return { thread: summary };
    }
    // The done card's Start it in a new thread (protocol `threads.carryOn`):
    // a thread of Mike's from one of the open card's follow-ups, in the
    // source's folder and login, with a line pointing back; the source gets
    // a note naming it. A moment's wait, so the row's spinner shows.
    case 'threads.carryOn': {
      const src = need(p.threadId);
      const done = [...src.events].reverse().find((e) => e.type === 'turn.completed' || e.type === 'turn.started' || e.type === 'user.message');
      const next = done?.type === 'turn.completed' && done.needs === 'nothing' ? done.next ?? [] : [];
      if (!Number.isInteger(p.index) || p.index < 0 || next[p.index] !== p.text) throw rpcError(-32602, "That follow-up isn't on the card any more.");
      await sleep(300);
      await carryOnHold?.promise;
      if (refuseCarryOn) {
        const message = refuseCarryOn;
        refuseCarryOn = undefined;
        throw rpcError(-32602, message);
      }
      const s = src.summary;
      const text = `${p.text}\n\n(Carried on from "${s.title}", thread ${s.id.slice(0, 8)}. Use read_thread on it for the context.)`;
      const { thread } = await dispatch(client, 'threads.create', {
        text, title: safeSlice(p.text, 0, 60), cwd: s.cwd,
        ...(s.poolId ? { poolId: s.poolId, provider: s.provider } : { accountId: s.accountId }),
        model: s.model, effort: s.effort, permissionMode: s.permissionMode,
      });
      // Cut as the runner's cutSafely(text, 120, '...') does.
      const said = p.text.length <= 120 ? p.text : `${safeSlice(p.text, 0, 117).trimEnd()}...`;
      persist(s.id, { type: 'system.note', text: `Started a new thread from a follow-up: "${said}".`, startedThreadId: thread.id });
      lastCarryOn = { threadId: p.threadId, index: p.index, text: p.text, startedThreadId: thread.id };
      return { thread };
    }
    case 'mock.lastCarryOn':
      return { params: lastCarryOn ?? null };
    // The next threads.carryOn is refused with these words.
    case 'mock.refuseCarryOn':
      refuseCarryOn = p.message;
      return {};
    // The next threads.carryOn waits until mock.releaseCarryOn.
    case 'mock.holdCarryOn': {
      let release;
      const promise = new Promise((done) => (release = done));
      carryOnHold = { promise, release };
      return {};
    }
    case 'mock.releaseCarryOn':
      carryOnHold?.release();
      carryOnHold = undefined;
      return {};
    // The Usage panel's Find work for it (protocol `accounts.findWork`): a
    // thread pinned to that login, or the one already open for it. A moment's
    // wait, so the button's spinner shows.
    case 'mock.nextPickerModels':
      nextPickerModels = p;
      return {};
    case 'accounts.refreshModels': {
      if (nextPickerModels) {
        for (const login of accounts) {
          const model = nextPickerModels[login.provider];
          if (model) login.models = [model, ...(login.models ?? [])];
        }
        nextPickerModels = undefined;
        broadcast('accounts.updated', { accounts: publicAccounts() });
      }
      return {};
    }
    case 'accounts.findWork': {
      const accountId = p.accountId;
      if (!accounts.some((a) => a.id === accountId)) throw rpcError(-32010, `No login ${accountId} on this runner.`);
      await new Promise((r) => setTimeout(r, 600));
      const open = findWorkThreads.get(accountId);
      if (open && threads.has(open) && !threads.get(open).summary.archivedAt) return { threadId: open, started: false, thread: threads.get(open).summary };
      const email = accounts.find((a) => a.id === accountId)?.email ?? accountId;
      const { thread } = await dispatch(client, 'threads.create', { text: `I pressed Find work for it on ${email} in Usage. Its week will go partly unused, so suggest worthwhile work to spend it on.`, title: `Ideas for ${email}'s spare week`, accountId });
      findWorkThreads.set(accountId, thread.id);
      return { threadId: thread.id, started: true, thread };
    }
    // Update it (protocol "Runner updates"): running at once, and up to
    // date about 2 s later, as staging goes.
    case 'runner.reinstall': {
      if (!updates.launcherChanged) return { reinstall: null };
      updates.reinstall = { state: 'running', logFile: path.join(dataDir, 'runner', 'reinstall.log') };
      broadcast('runner.updates', { updates });
      setTimeout(() => {
        delete updates.reinstall;
        delete updates.launcherChanged;
        delete updates.launcherReason;
        delete updates.launcherStages;
        broadcast('runner.updates', { updates });
      }, 2000);
      return { reinstall: updates.reinstall };
    }
    // A fork's own Swift changes (protocol "Your changes to the old app"),
    // as mock.updates set them.
    case 'swiftChanges.list':
      return { swiftChanges: updates.swiftChanges ?? { state: 'off', changes: [] } };
    case 'swiftChanges.port':
    case 'swiftChanges.dismiss': {
      const sc = updates.swiftChanges ?? { state: 'off', changes: [] };
      const c = sc.changes.find((x) => typeof p.commit === 'string' && p.commit.length >= 7 && x.commit.startsWith(p.commit));
      if (!c) throw rpcError(-32602, "That change isn't on the list (it may be ported already).");
      let threadId = c.threadId;
      if (method === 'swiftChanges.dismiss') sc.changes = sc.changes.filter((x) => x !== c);
      else if (!threadId) {
        const made = await dispatch(client, 'threads.create', { text: `Rebuild ${c.commit} in the new app`, title: `Rebuild "${safeSlice(c.subject, 0, 60)}" in the new app`, cwd: sc.checkout });
        threadId = c.threadId = made.thread.id;
      }
      updates.swiftChanges = sc;
      if (!sc.changes.length) delete updates.swiftChanges;
      broadcast('runner.updates', { updates });
      return { swiftChanges: sc, ...(method === 'swiftChanges.port' ? { threadId, ...(threads.has(threadId) ? { thread: threads.get(threadId).summary } : {}) } : {}) };
    }
    case 'threads.send': {
      const t = need(p.threadId);
      if (unconfirmed) {
        if (unconfirmed === 'arrives') void fakeTurn(t.summary.id, p.text ?? '', p.images ?? []);
        await new Promise((resolve) => setTimeout(resolve, 1000));
        unconfirmedAnswers++;
        throw Object.assign(rpcError(-32000, "Convex didn't confirm that, so mac-mini may still get it: look there before trying again."), { data: { mayHaveArrived: true } });
      }
      lastSendSpeed = { text: p.text, speed: p.persistentOnce ? 'persistent' : p.fastOnce ?? 'ordinary' };
      // A message declines any secret card still open, first (docs/
      // protocol/threads.md, "Secrets"), as the real runner does.
      const resolved = new Set(t.events.filter((e) => e.type === 'approval.resolved').map((e) => e.approvalId));
      for (const card of t.events.filter((e) => e.type === 'secret.requested' && !resolved.has(e.approvalId))) {
        persist(t.summary.id, { type: 'approval.resolved', approvalId: card.approvalId, decision: 'deny' }, card.turnId);
        const waiter = t.approvalWaiters?.get(card.approvalId);
        t.approvalWaiters?.delete(card.approvalId);
        waiter?.({ decision: 'deny' });
      }
      const turnId = 'turn_' + crypto.randomBytes(4).toString('hex');
      // Answers from the card go on the user.message, as the runner keeps them.
      const extra = Array.isArray(p.answers) && p.answers.length ? { answers: p.answers } : {};
      // As the runner has it once the CLI starts a session (the app's
      // Finish setting up counts that as a login that works).
      t.summary.nativeSessionId ??= 'mock-session-' + t.summary.id;
      setTimeout(() => fakeTurn(t.summary.id, p.text ?? '', p.images ?? [], turnId, p.origin === 'phone' ? 'phone' : undefined, extra), 10 + slow.queueMs);
      wakeForTopics(t.summary.id, p.text ?? '');
      return { turnId };
    }
    case 'threads.edit': {
      // Editing a message (docs/protocol/threads.md, "Editing a message"): stop
      // the turn, cut back to the message with a thread.rewound, then the
      // edited text as a new turn. The files are made up.
      const t = need(p.threadId);
      const target = t.events.find((e) => e.seq === p.seq);
      if (!target || target.type !== 'user.message') throw rpcError(-32602, 'That message can\'t be edited.');
      if (!p.text && !(p.images ?? []).length) throw rpcError(-32602, 'text or images required');
      const bg = t.summary.background ?? [];
      if (bg.length && p.stopBackground !== true) throw rpcError(-32050, `Still running in the background: ${bg.map((b) => b.description).join('; ')}. Going back to an earlier message stops it.`);
      if (t.interrupt) t.interrupt();
      await new Promise((r) => setTimeout(r, 300));
      const files = { undone: ['src/settings/SettingsView.swift', 'src/settings/Tabs.swift'], failed: [], how: 'checkpoint' };
      const rewound = persist(t.summary.id, { type: 'thread.rewound', fromSeq: p.seq, toSeq: t.summary.lastSeq, files });
      setStatus(t.summary.id, 'idle');
      const turnId = 'turn_' + crypto.randomBytes(4).toString('hex');
      setTimeout(() => fakeTurn(t.summary.id, p.text ?? '', p.images ?? [], turnId, undefined, { editOf: p.seq }), 10);
      return { turnId, rewound: { seq: rewound.seq, fromSeq: rewound.fromSeq, toSeq: rewound.toSeq, files } };
    }
    case 'threads.delete': {
      const t = need(p.threadId);
      if (t.interrupt) t.interrupt();
      threads.delete(t.summary.id);
      broadcast('thread.deleted', { threadId: t.summary.id });
      return {};
    }
    case 'threads.interrupt': {
      const t = need(p.threadId);
      if (t.interrupt) t.interrupt();
      return {};
    }
    case 'mock.vanishOnUpdate':
      need(p.threadId).vanishOnUpdate = true;
      return {};
    case 'threads.update': {
      if (threads.get(p.threadId)?.vanishOnUpdate) threads.delete(p.threadId);
      const t = need(p.threadId);
      const s = t.summary;
      // Like the runner: an account of the other provider switches provider
      // and puts model and effort back to its defaults, unless set here.
      if (p.accountId !== undefined && providerOf(p.accountId) !== s.provider) {
        s.provider = providerOf(p.accountId);
        s.model = defaults.models[s.provider];
        s.effort = defaults.efforts[s.provider];
      }
      for (const key of ['title', 'cwd', 'accountId', 'permissionMode']) if (p[key] !== undefined) s[key] = p[key];
      if (p.permissionMode === 'full' && s.outside) {
        delete s.outside;
      } else if (p.permissionMode !== undefined && s.outside) {
        delete s.outside.savedMode;
      }
      // A login named pins the thread; null pins it where it is; a pool id
      // puts it in that pool, moving it onto one of the pool's logins if
      // its own isn't in it.
      // As the runner: pinned, a wait for the pool's room is over.
      if (p.accountId !== undefined || p.poolId === null) {
        delete s.poolId;
        delete s.waitingForRoom;
      }
      if (typeof p.poolId === 'string') {
        const pool = poolOf(p.poolId);
        if (!pool) throw rpcError(-32602, `no pool ${p.poolId}`);
        s.poolId = pool.id;
        const wantProvider = typeof p.provider === 'string' && p.provider ? p.provider : s.provider;
        if (!pool.accountIds.includes(s.accountId) || providerOf(s.accountId) !== wantProvider) {
          const sameProvider = pickInPool(pool, wantProvider);
          const next = sameProvider ?? pickInPool(pool);
          if (next) {
            if (providerOf(next) !== s.provider) {
              s.provider = providerOf(next);
              s.model = defaults.models[s.provider];
              s.effort = defaults.efforts[s.provider];
            }
            s.accountId = next;
          }
        }
      }
      if (s.poolId) delete s.waitingForRoom;
      // Nested threads: out from under its starter in the sidebar, or back.
      if (p.detached === true) s.detached = true;
      if (p.detached === false) delete s.detached;
      if (p.model !== undefined) s.model = p.model ?? undefined;
      if (p.effort !== undefined) s.effort = p.effort ?? undefined;
      if (p.snoozedUntil !== undefined) {
        // "restart": until the runner next starts, as the runner keeps it.
        const untilRestart = p.snoozedUntil === 'restart';
        s.snoozedUntil = untilRestart ? '9999-12-31T00:00:00.000Z' : p.snoozedUntil ?? undefined;
        s.snoozedUntilRestart = untilRestart || undefined;
        // Or until the Inbox empties, with a time (docs/protocol/hibernation.md, "Or if inbox empties").
        s.wakeOnEmptyInbox = (p.wakeOnEmptyInbox === true && !untilRestart && Boolean(s.snoozedUntil)) || undefined;
        delete s.wakeWhen;
        delete s.waitingOn;
        delete s.awaitingAppRestart;
        delete s.woke;
        if (s.snoozedUntil && !s.snoozedAt) s.snoozedAt = iso();
        if (!s.snoozedUntil) delete s.snoozedAt;
        if (s.snoozedUntil) { s.live = false; scheduleWake(s.id); }
      }
      if (p.archived === false && p.verdict === 'shouldHaveShown') {
        if (refuseWrongHide) throw rpcError(-32000, "Couldn't bring it back just now. Try again in a moment.");
        lastWrongHide = { threadId: s.id };
        persist(s.id, { type: 'system.note', text: `Brought back from the archive by ${p.byAgent ? 'an agent' : 'you'} on Wed 25 Nov, 9:40 am: ${p.byAgent ? 'you said ' : ''}Quiet inbox shouldn't have hidden it.` });
      }
      if (p.archived !== undefined) {
        s.archivedAt = p.archived ? iso() : undefined;
        // Like the runner: the quiet inbox's mark goes with any move out of
        // the archive, or Mike archiving it himself.
        delete s.quietlyArchived;
        if (!p.archived) delete s.archivedBy;
        if (p.archived) {
          s.live = false;
          // Like the runner: his pick from the done card's Archive menu is
          // kept with the archive, and a plain one clears it.
          if (p.verdict) s.archiveVerdict = p.verdict;
          else delete s.archiveVerdict;
          lastArchive = { threadId: s.id, verdict: p.verdict ?? null };
          // Like the runner: its done card's Close rows go, closing nothing.
          if (!p.byAgent && (p.archivedBy ?? 'mike') === 'mike') forgetTaskRowsWith(s.id);
        }
      }
      if (p.starred === true) s.starredAt ??= iso();
      else if (p.starred === false) delete s.starredAt;
      s.updatedAt = iso();
      broadcastSummary(s.id);
      return { thread: s };
    }
    case 'threads.events': {
      // THREADBEAR_MOCK_EVENTS_DELAY_MS: a runner slow to read a thread (one
      // busy handing over, a loaded Mac), for the spinner while a thread's
      // read and switching back to one kept loaded (switching-threads.feature).
      const eventsDelay = Number(process.env.THREADBEAR_MOCK_EVENTS_DELAY_MS ?? 0);
      if (eventsDelay > 0) await new Promise((r) => setTimeout(r, eventsDelay));
      const t = need(p.threadId);
      if (t.awaitingDestination) throw rpcError(-32000, 'The destination has not listed this thread yet.');
      const failing = failingEvents.get(t.summary.id) ?? 0;
      if (failing > 0) {
        failingEvents.set(t.summary.id, failing - 1);
        throw rpcError(-32000, "Couldn't read this thread's transcript.");
      }
      let events = t.events;
      if (p.afterSeq !== undefined) events = events.filter((e) => e.seq > p.afterSeq);
      if (p.beforeSeq !== undefined) events = events.filter((e) => e.seq < p.beforeSeq);
      const limit = p.limit ?? 500;
      events = p.afterSeq !== undefined ? events.slice(0, limit) : events.slice(-limit);
      const inProgress = [...t.inProgress.entries()].map(([itemId, v]) => ({ itemId, type: v.type, text: v.text }));
      return { events, firstSeq: events[0]?.seq ?? 0, lastSeq: t.summary.lastSeq, inProgress };
    }
    case 'threads.subscribe': {
      const t = need(p.threadId);
      client.subs.add(t.summary.id);
      const after = p.afterSeq ?? t.summary.lastSeq;
      const inProgress = [...t.inProgress.entries()].map(([itemId, v]) => ({ itemId, type: v.type, text: v.text }));
      return { events: t.events.filter((e) => e.seq > after), inProgress };
    }
    case 'threads.subagent': {
      const t = need(p.threadId);
      const subagent = (t.summary.subagents ?? []).find((s) => s.id === p.subagentId);
      const events = t.subagentEvents?.get(p.subagentId);
      if (!events) throw rpcError(-32006, 'No record of that sub-agent');
      return { ...(subagent ? { subagent } : {}), events: events.map((e) => ({ ...e, threadId: t.summary.id })) };
    }
    case 'threads.unsubscribe':
      client.subs.delete(p.threadId);
      return {};
    case 'threads.tickAsk': {
      // docs/protocol/needs-you.md, "Needs you": ticks one ask on the open card.
      const t = need(p.threadId);
      const s = t.summary;
      if (!s.asks || s.asksSeq !== p.asksSeq) throw rpcError(-32602, "That isn't the thread's open card of asks.");
      if (!Number.isInteger(p.index) || p.index < 0 || p.index >= s.asks.length) throw rpcError(-32602, 'No such ask.');
      const ask = { ...s.asks[p.index] };
      if (p.ticked) ask.ticked = true;
      else delete ask.ticked;
      s.asks = s.asks.map((a, i) => (i === p.index ? ask : a));
      const caughtUp = s.lastSeenSeq >= s.lastSeq;
      persist(s.id, { type: 'asks.ticked', asksSeq: s.asksSeq, ticked: s.asks.flatMap((a, i) => (a.ticked ? [i] : [])) });
      if (caughtUp) s.lastSeenSeq = s.lastSeq;
      broadcastSummary(s.id);
      return { thread: s };
    }
    case 'threads.share': {
      // docs/protocol/runners.md, "Sharing". The mock keeps it on the summary; no
      // website reads it.
      const t = need(p.threadId);
      if (p.access !== 'off' && p.access !== 'link') throw rpcError(-32602, 'access is "off" or "link"');
      const old = t.summary.share;
      const slug = !old || p.newLink ? crypto.randomBytes(16).toString('base64url') : old.slug;
      t.summary.share = { access: p.access, slug, updatedAt: new Date().toISOString() };
      broadcastSummary(t.summary.id);
      return { thread: t.summary };
    }
    case 'threads.markSeen': {
      const t = need(p.threadId);
      // Another runner's thread is marked read whole, as the relay does
      // (relay.ts, `update { markSeen: true }`): the app's seq for its row is
      // 1 (remote.rs), so taking it kept the row unread, and each
      // remoteThreads.updated brought another markSeen, a flood that froze
      // the app on Windows (remote-threads.feature, 24 Nov 2026).
      const seq = t.runnerId ? t.summary.lastSeq : (p.seq ?? 0);
      t.summary.lastSeenSeq = Math.max(t.summary.lastSeenSeq, seq);
      if (t.summary.status !== 'waiting') t.summary.needsYou = Boolean(t.summary.pendingReviews);
      delete t.summary.woke;
      broadcastSummary(t.summary.id);
      return { thread: t.summary };
    }
    case 'buttons.list': {
      // docs/protocol/events.md, "Reply buttons": every button the thread has.
      const t = need(p.threadId);
      return { buttons: [...(t.buttons?.values() ?? [])].map((button) => structuredClone(button)) };
    }
    case 'buttons.press': {
      // Starts the thread or sends the message once, like the runner. It
      // takes a moment (longer under mock.slow), and a button whose folder
      // is "/gone" fails, so the app's pressing and failed pills can be seen.
      const t = need(p.threadId);
      const button = t.buttons?.get(p.buttonId);
      if (!button) throw rpcError(-32602, `Button not found: ${p.buttonId}`);
      if (button.pressed) return { button: structuredClone(button) };
      await new Promise((resolve) => setTimeout(resolve, 600 + slow.queueMs));
      const from = `[Sent by the agent in the thread "${t.summary.title}" (${t.summary.id.slice(0, 8)})]\n\n`;
      let next;
      try {
        if (button.start?.cwd === '/gone') throw rpcError(-32602, 'Folder not found: /gone');
        if (button.start) {
          const made = await dispatch(client, 'threads.create', { text: from + button.start.text, title: button.start.title ?? button.title, cwd: button.start.cwd, permissionMode: button.start.permissionMode });
          next = { ...button, pressed: { at: iso(), threadId: made.thread.id } };
        } else {
          need(button.send.threadId);
          await dispatch(client, 'threads.send', { threadId: button.send.threadId, text: from + button.send.text });
          next = { ...button, pressed: { at: iso(), threadId: button.send.threadId } };
        }
        delete next.failed;
      } catch (e) {
        const failed = { ...button, failed: { at: iso(), error: safeSlice(String(e.message ?? e), 0, 300) } };
        t.buttons.set(failed.id, failed);
        persist(t.summary.id, { type: 'button.updated', button: failed });
        throw e;
      }
      t.buttons.set(next.id, next);
      persist(t.summary.id, { type: 'button.updated', button: next });
      return { button: structuredClone(next) };
    }
    case 'reviews.list': {
      const t = need(p.threadId);
      return { reviews: [...(t.reviews?.values() ?? [])].filter((review) => review.status === 'pending').sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)).map((review) => structuredClone(review)) };
    }
    case 'reviews.get': {
      const t = need(p.threadId);
      return { review: structuredClone(needReview(t, p.reviewId)) };
    }
    case 'reviews.save':
    case 'reviews.respond':
    case 'reviews.cancel': {
      const t = need(p.threadId);
      const review = needReview(t, p.reviewId);
      const draft = method === 'reviews.cancel' ? review.draft : reviewDraft(review, p.draft, method === 'reviews.respond');
      if (method === 'reviews.respond' && review.status === 'answered' && sameDraft(review.response, draft)) return { review, turnId: review.replyTurnId };
      if (review.status !== 'pending') throw rpcError(-32602, `This review is ${review.status}.`);
      if (p.revision !== review.revision) throw rpcError(-32602, 'This review changed. Reload it before saving or sending your answer.');
      const next = { ...review, draft, revision: review.revision + 1, updatedAt: iso() };
      if (method === 'reviews.cancel') next.status = 'cancelled';
      if (method === 'reviews.respond') {
        next.status = 'answered';
        next.response = draft;
        next.replyTurnId = 'turn_' + crypto.randomBytes(4).toString('hex');
      }
      t.reviews.set(next.id, next);
      updateReviewCount(t);
      persist(t.summary.id, { type: 'review.updated', review: next });
      if (method === 'reviews.respond') {
        // Receipt of the reply is a fake turn, without a CLI or model.
        const text = reviewReply(next, draft);
        persist(t.summary.id, { type: 'user.message', text, images: draft.images ?? [], reviewId: next.id, reviewResponse: draft }, next.replyTurnId);
        persist(t.summary.id, { type: 'turn.started', turnId: next.replyTurnId }, next.replyTurnId);
        persist(t.summary.id, { type: 'assistant.text', itemId: 'review_reply_' + next.id, text: 'I received your review. This is the mock runner, so no code was changed.' }, next.replyTurnId);
        persist(t.summary.id, { type: 'turn.completed', turnId: next.replyTurnId, outcome: 'completed', durationMs: 0 }, next.replyTurnId);
        setStatus(t.summary.id, 'idle', true);
      }
      return { review: structuredClone(next), ...(next.replyTurnId ? { turnId: next.replyTurnId } : {}) };
    }
    case 'approvals.respond': {
      const t = need(p.threadId);
      const waiter = t.approvalWaiters?.get(p.approvalId);
      // The card's own turn, so finishing it ends that turn's working row
      // rather than a made-up one, which left "Working" under an idle thread
      // (found by the fuzz experiment, 18 Nov).
      const card = t.events.find((e) => (e.type === 'approval.requested' || e.type === 'question.requested') && e.approvalId === p.approvalId);
      persist(t.summary.id, { type: 'approval.resolved', approvalId: p.approvalId, decision: p.decision, message: p.message }, card?.turnId);
      if (waiter) {
        t.approvalWaiters.delete(p.approvalId);
        waiter(p);
      } else if (p.decision === 'answered' && scriptedTurns().some((x) => x.answer && new RegExp(x.answer, 'i').test(Object.values(p.answers ?? {}).join(' ')))) {
        // A made-up turn that carries on from the answer (MOCK_SCRIPTED_TURNS, `answer`).
        const turn = scriptedTurns().find((x) => x.answer && new RegExp(x.answer, 'i').test(Object.values(p.answers ?? {}).join(' ')));
        // A fresh turn, so the working line counts from the answer rather than from a
        // fixture's question asked days ago ("Bear with me · 63h" in a clip).
        const turnId = 'turn_answer_' + crypto.randomBytes(3).toString('hex');
        persist(t.summary.id, { type: 'turn.started', turnId }, turnId);
        setStatus(t.summary.id, 'running', false);
        playScripted(t.summary.id, turnId, Date.now(), turn, () => false);
      } else {
        // A fixture's approval with no fake turn behind it: finish the turn.
        const text = p.decision === 'deny' ? 'OK, I left it alone.' : p.decision === 'answered' ? `Going with ${Object.values(p.answers ?? {}).join(', ') || 'that'}.` : 'Done.';
        persist(t.summary.id, { type: 'assistant.text', itemId: 'm_' + crypto.randomBytes(4).toString('hex'), text }, card?.turnId);
        persist(t.summary.id, { type: 'turn.completed', turnId: card?.turnId ?? 'turn_resolved', outcome: 'completed', durationMs: 1200 }, card?.turnId);
        t.summary.needsYou = true;
        setStatus(t.summary.id, 'idle');
      }
      return {};
    }
    case 'secrets.answer': {
      // docs/protocol/threads.md, "Secrets". The mock keeps nothing: it checks the
      // answer's shape, never writes or logs the value, and closes the card
      // with approval.resolved (never a message).
      const t = need(p.threadId);
      const card = t.events.find((e) => e.type === 'secret.requested' && e.approvalId === p.approvalId);
      if (!card) throw rpcError(-32602, 'No secret card with that approvalId');
      if (t.events.some((e) => e.type === 'approval.resolved' && e.approvalId === p.approvalId)) throw rpcError(-32602, 'That card has already been answered');
      const decline = p.decline === true;
      if (!decline && (typeof p.secret !== 'string' || !p.secret.trim())) throw rpcError(-32602, 'Give the secret or decline');
      // For seeing the card's error line: the real runner fails like this
      // when it can't write the file, and leaves the card open.
      if (!decline && p.secret === 'mock-fail') throw rpcError(-32000, 'Couldn\'t write the secret file (disk full). The card is still open.');
      const decision = decline ? 'deny' : 'answered';
      persist(t.summary.id, { type: 'approval.resolved', approvalId: p.approvalId, decision }, card.turnId);
      const waiter = t.approvalWaiters?.get(p.approvalId);
      if (waiter) {
        t.approvalWaiters.delete(p.approvalId);
        waiter({ decision });
      } else {
        // A fixture's card with no fake turn behind it: finish the turn.
        const text = decline ? 'OK, I left it as it is. Keep Awake will still ask each time.'
          : 'Saved. The rule is in /etc/sudoers.d/keep-awake and allows only the two pmset commands, so the Raycast toggles no longer ask.';
        persist(t.summary.id, { type: 'assistant.text', itemId: 'm_' + crypto.randomBytes(4).toString('hex'), text }, card.turnId);
        persist(t.summary.id, { type: 'turn.completed', turnId: card.turnId ?? 'turn_resolved', outcome: 'completed', durationMs: 2400 }, card.turnId);
        t.summary.needsYou = true;
        setStatus(t.summary.id, 'idle');
      }
      return {};
    }
    case 'actions.run': {
      // A command action "runs" for a moment and its output lands in the
      // transcript; a prompt action is a message, as in the real runner.
      const t = need(p.threadId);
      const action = (t.summary.actions ?? []).find((x) => x.id === p.actionId);
      if (!action) throw rpcError(-32602, `This thread has no action called ${p.actionId}`);
      if (action.kind === 'prompt') return dispatch(client, 'threads.send', { threadId: t.summary.id, text: action.prompt });
      await new Promise((r) => setTimeout(r, 900));
      const ok = action.id !== 'tools.typecheck';
      const text = action.patch === 'welcome'
        ? `You rolled a ${1 + Math.floor(Math.random() * 6)}.\n`
        : ok
        ? `$ ${action.command}\nDone in 2.1s.\n`
        : 'src/dashboard/UsageCard.tsx(42,7): error TS2322: Type \'string\' is not assignable to type \'number\'.\n\nFound 1 error in src/dashboard/UsageCard.tsx:42\n';
      const event = persist(t.summary.id, {
        type: 'action.run', actionId: action.id, patch: action.patch, title: action.title, command: action.command,
        ok, exitCode: ok ? 0 : 2, text, truncated: false, durationMs: 2100,
      });
      return { ok, exitCode: ok ? 0 : 2, durationMs: 2100, seq: event.seq };
    }
    case 'patches.trust': {
      // As the real runner: the waiting files load, and give what they give.
      const t = need(p.threadId);
      for (const { file, hash } of p.files ?? []) {
        const patch = (t.summary.patches ?? []).find((x) => x.file === file && x.untrusted);
        if (!patch || patch.hash !== hash) throw rpcError(-32602, `${file} isn't one of this thread's patches waiting to be trusted`);
        delete patch.untrusted;
        delete patch.hash;
        t.summary.actions = [...(t.summary.actions ?? []), ...(waitingPatchGives.get(file) ?? [])];
      }
      broadcastSummary(t.summary.id);
      return { trusted: (p.files ?? []).map((f) => f.file) };
    }
    case 'mock.convexPanel': {
      // `key` says how panels.convexKey answers: "none" (the default, the
      // CLI's own error), "ok" (a made-up key), "signedOut" (-32040, until a
      // sign-in through panels.convexLogin) or "noAccess" (-32041).
      // `local`: the project is on a local deployment (convex dev's own, on
      // this Mac), with the cloud ones still in its menu.
      const t = need(p.threadId);
      const deployment = p.local ? MOCK_LOCAL_DEPLOYMENT : 'happy-otter-123';
      t.summary.panels = [{ id: 'convex.dashboard', title: 'Convex', kind: 'url', patch: 'convex',
        url: `https://dashboard.convex.dev/d/${deployment}`,
        convex: { deployment, deploymentUrl: mockDeploymentUrl(deployment), team: 'alex', project: 'walkies' } }];
      t.convexLocal = p.local === true;
      t.convexKeyRequests ??= [];
      t.convexKeyMode = p.key ?? 'none';
      broadcastSummary(t.summary.id);
      return { keyRequests: t.convexKeyRequests };
    }
    case 'mock.taskByTitle':
      return { task: tasksOf().find((task) => task.title === p.title) };
    // What the app last sent tasks.parseView: its sentence and `current`.
    case 'mock.lastParseView':
      return { request: lastParseView };
    case 'mock.taskTouched': {
      // Nobody has changed this task for `daysAgo` days.
      const task = tasksOf().find((x) => x.title === p.title);
      if (!task) throw rpcError(-32602, `No task ${p.title}.`);
      task.updatedAt = iso(-p.daysAgo * 86400000);
      broadcast('tasks.updated', { projectId: task.projectId, tasks: tasksOf(task.projectId) });
      return { task };
    }
    case 'mock.taskAutoFilled': {
      // The small model filled these fields from what was typed, as the
      // real runner's task-autofill.ts does after a save.
      const task = tasksOf().find((x) => x.title === p.title);
      if (!task) throw rpcError(-32602, `No task ${p.title}.`);
      Object.assign(task, p.fields);
      task.autoFilled = Object.keys(p.fields).map((k) => (k === 'projectIds' ? 'projects' : k));
      broadcast('tasks.updated', { projectId: task.projectId, tasks: tasksOf(task.projectId) });
      return { task };
    }
    case 'mock.taskAutoFilling': {
      // The model is still filling these fields in (`autoFilling`), as the
      // real runner says from the save until it answers; [] says it has.
      const task = tasksOf().find((x) => x.title === p.title);
      if (!task) throw rpcError(-32602, `No task ${p.title}.`);
      if (Array.isArray(p.fields) && p.fields.length) task.autoFilling = [...p.fields];
      else delete task.autoFilling;
      broadcast('tasks.updated', { projectId: task.projectId, tasks: tasksOf(task.projectId) });
      return { task };
    }
    case 'mock.taskClosing': {
      // An agent in `threadId` finished this task of the user's: it waits,
      // unticked, on that thread's done card for them to close.
      const task = tasksOf().find((x) => x.title === p.title);
      if (!task) throw rpcError(-32602, `No task ${p.title}.`);
      task.closing = { threadId: p.threadId, on: false };
      broadcast('tasks.updated', { projectId: task.projectId, tasks: tasksOf(task.projectId) });
      return { task };
    }
    // What a thread has been sent, one started in the background and never
    // opened included.
    case 'mock.threadEvents':
      return { events: need(p.threadId).events };
    case 'mock.taskActivity':
      return listTaskActivity(p);
    case 'mock.threadByTitle': {
      // A thread's summary as the mock runner has it, found by title. Not
      // `mock.thread`, which makes one (further down): a second case of that
      // name never ran, and this one shadowed it (3 Dec).
      const t = [...threads.values()].find((x) => x.summary.title === p.title);
      if (!t) throw rpcError(-32602, `no thread called ${p.title}`);
      return { thread: t.summary };
    }
    case 'mock.convexKeyRequests': {
      // What the app has asked panels.convexKey for so far.
      return { keyRequests: need(p.threadId).convexKeyRequests ?? [] };
    }
    case 'mock.urlPanel': {
      // A patch's url panel showing any page (a local server playing media,
      // say), for its links and its closing to be tried.
      const t = need(p.threadId);
      t.summary.panels = [{ id: 'mock.page', title: p.title ?? 'Page', kind: 'url', patch: 'mock', url: p.url }];
      broadcastSummary(t.summary.id);
      return { panels: t.summary.panels };
    }
    case 'panels.convexDeployments': {
      const t = need(p.threadId);
      return { deployments: [
        ...(t.convexLocal ? [{ deployment: MOCK_LOCAL_DEPLOYMENT, deploymentUrl: mockDeploymentUrl(MOCK_LOCAL_DEPLOYMENT), label: 'Local' }] : []),
        { deployment: 'happy-otter-123', deploymentUrl: mockDeploymentUrl('happy-otter-123'), label: 'Development' },
        { deployment: 'busy-bear-456', deploymentUrl: mockDeploymentUrl('busy-bear-456'), label: 'Production' },
      ] };
    }
    case 'panels.convexKey': {
      const t = need(p.threadId);
      (t.convexKeyRequests ??= []).push({ deployment: p.deployment, renew: p.renew === true });
      const deployment = p.deployment ?? (t.convexLocal ? MOCK_LOCAL_DEPLOYMENT : 'happy-otter-123');
      if (t.convexKeyMode === 'ok') {
        return { deployment, deploymentUrl: mockDeploymentUrl(deployment), adminKey: `mock-admin-key|${deployment}` };
      }
      if (t.convexKeyMode === 'signedOut') throw rpcError(-32040, "The runner's Convex CLI isn't signed in.");
      if (t.convexKeyMode === 'noAccess') throw rpcError(-32041, "The runner's Convex login can't reach this deployment.");
      throw rpcError(-32000, 'The demo runner has no Convex deploy keys.');
    }
    case 'panels.convexLogin': {
      // A sign-in that's approved by the second look: waiting with Convex's
      // device page and a code, then done, and the keys come after it.
      const t = need(p.threadId);
      if (!p.check) t.convexLoginChecks = 0;
      else t.convexLoginChecks = (t.convexLoginChecks ?? 0) + 1;
      if (p.check && t.convexLoginChecks >= 2) {
        t.convexKeyMode = 'ok';
        return { state: 'done' };
      }
      return { state: 'waiting', url: 'https://auth.convex.dev/device', code: 'MOCK-1234' };
    }
    case 'panels.render': {
      // The Simulator panel's picture: a fixture image, as if simctl took it.
      const t = need(p.threadId);
      const panel = (t.summary.panels ?? []).find((x) => x.id === p.panelId);
      if (!panel) throw rpcError(-32602, `This thread has no panel called ${p.panelId}`);
      if (panel.kind === 'list') {
        await new Promise((r) => setTimeout(r, 200));
        return { items: panel.mockItems ?? [] };
      }
      if (panel.kind !== 'image') return { note: 'This panel has nothing to render.' };
      const file = path.join(here, 'fixtures/demo-upload-resume/media/progress-after.png');
      await new Promise((r) => setTimeout(r, 300));
      return { image: { path: file, mediaType: 'image/png', ...imageSize(file) } };
    }
    case 'panels.toggle': {
      // A list row's switch: a moment's wait, as a patch's function takes,
      // then the rows again. The Docs preview has nothing to watch.
      const t = need(p.threadId);
      const panel = (t.summary.panels ?? []).find((x) => x.id === p.panelId && x.kind === 'list');
      const item = panel?.mockItems?.find((i) => i.toggle?.id === p.toggleId);
      if (!item) throw rpcError(-32602, 'This panel has no switches.');
      await new Promise((r) => setTimeout(r, 1500));
      if (p.toggleId === 'docs') throw rpcError(-32000, "Couldn't switch it: the Docs build has no preview to watch");
      item.toggle = { ...item.toggle, on: p.on === true };
      return { items: panel.mockItems };
    }
    case 'threads.hibernateWhen': {
      // Away at once, then a canned answer a moment later, as the real
      // runner does after Opus answers: "talk about X" or "mention X" is a
      // topic (woken when a message in another thread says it,
      // wakeForTopics), anything else two days on.
      const t = need(p.threadId);
      const s = t.summary;
      const said = String(p.said ?? '').trim();
      s.snoozedUntil = '9999-12-31T00:00:00.000Z';
      s.wakeWhen = { said, pending: true };
      s.live = false;
      broadcastSummary(s.id);
      await new Promise((r) => setTimeout(r, 1500));
      const topic = /(?:talk about|mention)\s+(.+?)\.?$/i.exec(said)?.[1];
      s.wakeWhen = topic ? { said, topic } : { said };
      if (!topic) s.snoozedUntil = new Date(Date.now() + 2 * 86_400_000).toISOString();
      scheduleWake(s.id);
      broadcastSummary(s.id);
      return { thread: s };
    }
    // "Not it, keep waiting": its turn on the message stops and the wait
    // goes back as it was.
    case 'threads.keepWaiting': {
      const t = need(p.threadId);
      if (!t.lastWait || t.summary.keepWaiting?.id !== p.id) throw rpcError(-32000, "That message isn't the one that woke this thread any more.");
      if (t.interrupt) t.interrupt();
      await new Promise((r) => setTimeout(r, 400));
      waitForPerson(t.summary, t.lastWait.wakeWhen, t.lastWait.until);
      persist(t.summary.id, { type: 'system.note', text: `Back to waiting for ${t.summary.wakeWhen.person}.` });
      broadcastSummary(t.summary.id);
      return { thread: t.summary };
    }
    case 'threads.explain': {
      // A canned answer after a moment, like the small model's few seconds.
      need(p.threadId);
      await new Promise((r) => setTimeout(r, 600));
      const sel = safeSlice(String(p.selection ?? ''), 0, 60);
      if (p.question) return { answer: `About "${sel}": ${p.question} That's the mock runner's answer to a follow-up.`, model: 'mock' };
      return { answer: `**${sel}** is what the agent called this step. It means the smallest piece to move first, so the rest can follow.\n\n- It's in \`runner/src/explain.ts\`\n- Nothing here goes into the thread`, model: 'mock' };
    }
    case 'threads.contextUsage': {
      // What fills the context (docs/protocol/threads.md, "Context breakdown"), the
      // rows Ghostex showed on 9 Nov, scaled to the thread's own total. A
      // moment's wait, like the CLI's count; Codex threads have none.
      const t = need(p.threadId);
      if (t.summary.provider === 'codex' || !t.summary.contextTokens) return { live: false };
      await new Promise((r) => setTimeout(r, 700));
      const max = t.summary.contextWindow ?? 1_000_000;
      const fixed = { system_prompt: 4_500, system_tools: 2_300, mcp_instructions: 596, mcp_tools: 1_700, memory_files: 15_000, skills: 8_100 };
      const messages = Math.max(0, t.summary.contextTokens - Object.values(fixed).reduce((a, b) => a + b, 0));
      const buffer = 33_000;
      const used = messages + Object.values(fixed).reduce((a, b) => a + b, 0);
      const row = (id, name, tokens, kind = 'used') => ({ id, name, tokens, kind });
      return {
        live: true,
        usage: {
          at: new Date().toISOString(),
          model: 'claude-opus-5-5',
          totalTokens: used,
          maxTokens: max,
          categories: [
            row('system_prompt', 'System prompt', fixed.system_prompt),
            row('system_tools', 'System tools', fixed.system_tools),
            row('mcp_instructions', 'MCP server instructions', fixed.mcp_instructions),
            row('mcp_tools', 'MCP tools', fixed.mcp_tools),
            row('mcp_tools_deferred', 'MCP tools (deferred)', 173_000, 'deferred'),
            row('system_tools_deferred', 'System tools (deferred)', 16_000, 'deferred'),
            row('memory_files', 'Memory files', fixed.memory_files),
            row('skills', 'Skills', fixed.skills),
            row('messages', 'Messages', messages),
            row('autocompact_buffer', 'Autocompact buffer', buffer, 'buffer'),
            row('free_space', 'Free space', Math.max(0, max - used - buffer), 'free'),
          ],
        },
      };
    }
    case 'folders.commands':
    case 'threads.commands': {
      // The palette's list (docs/protocol/threads.md, "Slash commands"): Threadbear's
      // own, the CLI's, then skills, as a real Claude thread lists them.
      // folders.commands is a new thread's box asking before there's a
      // thread: the same list for the folder it would start in.
      const t = method === 'folders.commands' ? { summary: { provider: 'claude', cwd: p.cwd ?? os.homedir() } } : need(p.threadId);
      const codex = t.summary.provider === 'codex';
      const own = [
        { name: 'model', description: "Switch this thread's model", argumentHint: '[model]', source: 'threadbear' },
        { name: 'effort', description: "Set this thread's effort level", argumentHint: '[low|medium|high|xhigh|max]', source: 'threadbear' },
      ];
      const cli = codex
        ? [
            { name: 'compact', description: 'Summarise the conversation so far to free up context', source: 'cli' },
            { name: 'review', description: 'Review the uncommitted changes, or what you describe', argumentHint: '[instructions]', source: 'cli' },
            { name: 'clear', description: 'Start a fresh session in this thread (the transcript stays)', source: 'threadbear' },
            { name: 'status', description: "The model, effort, context used and the login's limits", source: 'threadbear' },
          ]
        : [
            { name: 'clear', description: 'Clear conversation history and free up context', source: 'cli' },
            { name: 'compact', description: 'Clear conversation history but keep a summary in context', argumentHint: '<optional custom summarization instructions>', source: 'cli' },
            { name: 'context', description: 'Show current context usage', source: 'cli' },
            { name: 'cost', description: 'Show the total cost and duration of the current session', source: 'cli', scope: 'system', aliases: ['usage', 'stats'] },
            { name: 'config', description: 'Open config panel', source: 'cli' },
            { name: 'init', description: 'Initialize a new CLAUDE.md file with codebase documentation', source: 'cli' },
          ];
      const skills = [
        { name: 'code-review', description: 'Review the current diff, or a PR number, branch or path, for correctness bugs, at the effort level given first.', argumentHint: '[low|medium|high] [target]', source: 'skill', scope: 'user', path: `${os.homedir()}/.claude/skills/code-review/SKILL.md` },
        { name: 'computercub', description: "Drive Mac apps and the parts of Chrome extensions can't reach, with the `computercub` command.", source: 'skill' },
        { name: 'cloudflare', description: 'Cloudflare platform: Workers, Pages, KV, D1, R2 and the rest.', source: 'skill' },
        { name: 'claude-api', description: 'Model ids, pricing, params and the Anthropic SDK.', source: 'skill' },
        { name: 'deslop', description: 'A second-pass cleanup over AI-written code using the repo style guide.', source: 'skill', scope: 'project', path: `${t.summary.cwd}/.claude/skills/deslop/SKILL.md` },
        { name: 'delegate', description: 'Get answers from other labs and models, and run consensus panels.', source: 'skill' },
        { name: 'ship', description: 'Drive a branch to merge-ready: PR, checks, bot comments.', source: 'skill' },
      ];
      return { commands: [...own, ...cli, ...skills] };
    }
    case 'threads.highlights': {
      const t = need(p.threadId);
      const delay = Number(process.env.THREADBEAR_MOCK_HIGHLIGHTS_DELAY_MS ?? 0);
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
      if (t.highlightsFailures > 0) {
        t.highlightsFailures -= 1;
        t.highlightsFailed = (t.highlightsFailed ?? 0) + 1;
        throw rpcError(-32000, 'Highlights are temporarily unavailable');
      }
      const list = highlights.get(t.summary.id) ?? t.fixtureHighlights ?? { highlights: [], edited: [] };
      // TB_MOCK_PR_ROW: the mock's PR as a link the thread mentioned, so its
      // row and its tab have an auto-fix wand. Each PR row says whether its
      // wand is on, as the runner's does on the way out.
      const rows = process.env.TB_MOCK_PR_ROW && !list.highlights.some((h) => h.url === MOCK_PR_URL)
        ? [...list.highlights, { id: `pr:${MOCK_PR_URL}`, kind: 'pr', title: 'acme/app#72', url: MOCK_PR_URL, how: 'mentioned', seq: 1, lastSeq: 1, at: iso() }]
        : list.highlights;
      return { ...list, highlights: rows.map((h) => (h.kind === 'pr' && mockPrWatched.has(h.url) ? { ...h, watched: true } : h)) };
    }
    case 'prWatch.set': {
      need(p.threadId);
      for (const url of p.urls ?? []) {
        if (p.on) mockPrWatched.add(url);
        else mockPrWatched.delete(url);
      }
      return { watched: [...mockPrWatched] };
    }
    case 'threads.removeHighlight':
    case 'mock.unpin': {
      const t = need(p.threadId);
      const list = highlights.get(t.summary.id);
      if (!list?.highlights.some((h) => h.id === p.highlightId)) throw rpcError(-32602, `This thread has no highlight ${p.highlightId}`);
      list.highlights = list.highlights.filter((h) => h.id !== p.highlightId);
      t.summary.highlightsAt = iso();
      broadcastSummary(t.summary.id);
      return { thread: t.summary };
    }
    case 'mock.pin': {
      // As the agent's `pin` tool would: {threadId, path | url, title?, note?, show?}.
      // For trying the pane opening a pin by itself.
      const t = need(p.threadId);
      const list = highlights.get(t.summary.id) ?? { highlights: [], edited: [] };
      highlights.set(t.summary.id, list);
      const kind = p.path ? 'file' : 'link';
      const id = `${kind}:${p.path ?? p.url}`;
      list.highlights = list.highlights.filter((h) => h.id !== id);
      list.highlights.unshift({
        id, kind, title: p.title ?? (p.path ? path.basename(p.path) : p.url), path: p.path, url: p.url, how: 'pinned',
        note: p.note, seq: t.summary.lastSeq, lastSeq: t.summary.lastSeq, at: iso(),
      });
      t.summary.highlightsAt = iso();
      // show is a panel request naming the pin, as the runner's (docs/protocol/panels.md, "Highlights").
      if (p.show) t.summary.panelRequest = { id: 'pr_' + crypto.randomBytes(4).toString('hex'), panel: 'highlights', title: list.highlights[0].title, highlight: id, at: iso() };
      broadcastSummary(t.summary.id);
      return { highlight: list.highlights[0] };
    }
    case 'mock.showPanel': {
      // As the agent's show_panel tool would: {threadId, panel, where?, reload?}
      // (docs/protocol/panels.md, "Showing panels"). The panel isn't checked.
      const t = need(p.threadId);
      const named = { highlights: 'Highlights', patches: 'Patches', usage: 'Usage', updates: 'Updates' };
      const title = named[p.panel] ?? t.summary.panels?.find((x) => x.id === p.panel)?.title ?? String(p.panel);
      t.summary.panelRequest = { id: 'pr_' + crypto.randomBytes(4).toString('hex'), panel: String(p.panel), title, ...(p.where ? { where: p.where } : {}), ...(p.reload ? { reload: true } : {}), at: iso() };
      broadcastSummary(t.summary.id);
      return { request: t.summary.panelRequest };
    }
    // mac-mini's pasted pictures as an older runner's, never put up: the
    // app's tile says it couldn't get them.
    case 'mock.remotePictures': {
      remotePicturesUp = p.up !== false;
      return {};
    }
    case 'mock.failHighlights': {
      need(p.threadId).highlightsFailures = Number(p.count ?? 1);
      return {};
    }
    case 'mock.panelState': {
      // What's waiting on the thread and what the app has said it showed.
      const t = need(p.threadId);
      return { request: t.summary.panelRequest ?? null, shown: t.panelsShown ?? [], highlightsFailed: t.highlightsFailed ?? 0 };
    }
    case 'threads.panelShown': {
      const t = need(p.threadId);
      if (typeof p.requestId !== 'string') throw rpcError(-32602, 'requestId must be a string');
      if (t.summary.panelRequest?.id === p.requestId) {
        delete t.summary.panelRequest;
        (t.panelsShown ??= []).push(p.requestId);
        broadcastSummary(t.summary.id);
      }
      return { thread: t.summary };
    }
    case 'media.import': {
      const source = String(p.path ?? '');
      if (!fs.existsSync(source)) throw rpcError(-32602, `No file at ${source}`);
      const ext = path.extname(source).toLowerCase() || '.png';
      const dest = path.join(dataDir, 'inbox', crypto.randomBytes(8).toString('hex') + ext);
      fs.copyFileSync(source, dest);
      const size = imageSize(dest);
      return { image: { path: dest, mediaType: mediaType(ext), ...size } };
    }
    case 'schedules.history': {
      const last = schedules.find((x) => x.id === p.scheduleId)?.lastRun;
      const runs = last ? [last] : [];
      if (p.scheduleId === 'sc_demo_deps' && last) {
        const earlier = (weeks) => new Date(Date.parse(last.at) - weeks * 7 * 86400000).toISOString();
        runs.push({ at: earlier(1), outcome: 'failed', note: 'The project folder was unavailable.' },
          { at: earlier(2), outcome: 'sent', threadId: 'demo_ci_slow' });
      }
      return { runs };
    }
    case 'schedules.list': {
      const list = sortedSchedules();
      return { schedules: p.threadId ? list.filter((x) => x.threadId === p.threadId || x.createdBy === p.threadId) : list };
    }
    case 'remoteThreads.list':
      if (oldRunner) throw rpcError(-32601, `Unknown method ${method}`);
      return remoteThreads(client);
    // A virtual runner's cloud tokens (docs/protocol/keys.md, "Cloud tokens on
    // the Mac"): Make one takes a few seconds here, as if Mike approved it on
    // claude.ai straight away; mock.holdTokens holds it until released.
    case 'cloudTokens.make':
    case 'cloudTokens.set':
    case 'cloudTokens.useMac': {
      if (!VIRTUAL) throw rpcError(-32602, 'Virtual runners are an experiment that is off here.');
      const login = String(p.login ?? '');
      if (!login) throw rpcError(-32602, 'login is required');
      if (method === 'cloudTokens.set' && !/^sk-ant-oat01-[A-Za-z0-9_-]{40,}$/.test(String(p.token ?? '').trim())) throw rpcError(-32602, "That doesn't look like a token from claude setup-token (sk-ant-oat01-…).");
      if (method === 'cloudTokens.useMac' && !accounts.some((a) => a.email === login && a.yearToken)) throw rpcError(-32602, `${login} has no year-long token on this Mac.`);
      if (method !== 'cloudTokens.make' && !accounts.some((a) => a.email === login)) throw rpcError(-32010, `No login ${login} on this Mac.`);
      await sleep(method === 'cloudTokens.make' ? 3000 : 700);
      if (tokenHold) await tokenHold.promise;
      tokenSet(login);
      return {};
    }
    case 'cloudTokens.list':
      return { tokens: [...cloudTokens].map(([login, t]) => ({ login, madeAt: t.madeAt, setAt: t.setAt, state: t.state })) };
    case 'remoteThreads.logins': {
      // That runner's logins through this one, from the backend (no pools,
      // and its default folder), as mac-mini's own hello has them.
      if (oldRunner) throw rpcError(-32601, `Unknown method ${method}`);
      if (p.runnerId !== BRUCE) throw rpcError(-32000, `No logins known for ${p.runnerId}`);
      return { accounts: publicAccounts().filter((a) => a.id === 'claude-main' || a.id === 'codex-main'), pools: [], defaults: { ...defaults, poolId: undefined, accountId: 'claude-main', cwd: '/Users/alex/code/misc' } };
    }
    // Use a reset (protocol `accounts.useReset`): a moment's wait so the
    // spinner shows, then the login with its room back, one reset fewer and
    // no hint, as the runner's reading after it has it. Nothing left is
    // Codex's noCredit.
    case 'accounts.useReset': {
      const a = accounts.find((x) => x.id === p.accountId);
      if (!a) throw rpcError(-32010, `No login ${p.accountId} on this runner.`);
      if (a.provider !== 'codex') throw rpcError(-32602, 'Only Codex logins have usage resets.');
      await new Promise((r) => setTimeout(r, 600));
      const left = a.usage?.resets?.available ?? 0;
      if (left < 1) return { outcome: 'noCredit' };
      a.usage = {
        ...a.usage,
        readAt: new Date().toISOString(),
        blocked: false,
        windows: (a.usage.windows ?? []).map((w) => (w.kind === 'five_hour' || w.kind === 'weekly' ? { ...w, remainingPercent: 100 } : w)),
        resets: { ...a.usage.resets, available: left - 1, readAt: new Date().toISOString() },
      };
      delete a.usage.blocked;
      delete a.resetHint;
      broadcast('accounts.updated', { accounts: publicAccounts() });
      return { outcome: 'reset', account: publicAccounts().find((x) => x.id === a.id) };
    }
    case 'accounts.yearToken': {
      // Year-long token… for mac-mini's login (docs/protocol.md): starting,
      // then its page at the next look; a code with the page's state is
      // checked, then done. No real setup-token, and no token anywhere.
      if (oldRunner) throw rpcError(-32601, `Unknown method ${method}`);
      if (p.runnerId !== BRUCE) throw rpcError(-32000, `No logins known for ${p.runnerId}`);
      if (p.accountId !== 'claude-main') throw rpcError(-32010, `No login ${p.accountId} on that runner.`);
      const page = 'https://claude.com/cai/oauth/authorize?code=true&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&state=MockState0123456789abcdef';
      const t = (yearTokenFlow ??= { state: 'idle' });
      if (p.cancel) { yearTokenFlow = { state: 'idle' }; return { state: 'idle' }; }
      if (typeof p.code === 'string') {
        if (t.state !== 'waiting') throw rpcError(-32000, 'Nothing is waiting for a code.');
        if (!/^[A-Za-z0-9_-]+#MockState0123456789abcdef$/.test(p.code)) throw rpcError(-32602, "That code isn't for this sign-in page.");
        Object.assign(t, { state: 'checking', polls: 0 });
        return { state: 'checking', url: page };
      }
      if (p.check) {
        if (t.state === 'starting') Object.assign(t, { state: 'waiting' });
        else if (t.state === 'checking') Object.assign(t, { state: 'done', madeAt: iso() });
        return { state: t.state, ...(t.state === 'waiting' || t.state === 'checking' ? { url: page } : {}), ...(t.madeAt ? { madeAt: t.madeAt } : {}) };
      }
      if (t.state !== 'waiting') yearTokenFlow = { state: 'starting' };
      return { state: yearTokenFlow.state, ...(yearTokenFlow.state === 'waiting' ? { url: page } : {}) };
    }
    case 'runners.sharedLogins':
      if (oldRunner) throw rpcError(-32601, `Unknown method ${method}`);
      return { runners: loginShare ? [loginShare] : [] };
    case 'runners.shareLogins': {
      // No tokens anywhere: what the main Mac's runner would answer once
      // mac-mini had set them up (docs/protocol/settings.md, "This Mac's
      // logins on another runner").
      if (oldRunner) throw rpcError(-32601, `Unknown method ${method}`);
      if (p.runnerId !== BRUCE) throw rpcError(-32602, "That isn't another of your runners.");
      if (shareHold) await shareHold.promise;
      loginShare = p.on
        ? { runnerId: BRUCE, on: true, state: 'ok', at: iso(), logins: [{ email: 'me@example.com', state: 'added', accountId: 'claude-1' }, { email: 'alex@example.com', state: 'here', accountId: 'claude-main' }] }
        : undefined;
      return loginShare ?? { runnerId: BRUCE, on: false, state: 'off' };
    }
    case 'runners.memoryAccess':
      if (oldRunner) throw rpcError(-32601, `Unknown method ${method}`);
      return { runners: memoryRevoked ? [] : [{ runnerId: BRUCE, access: memoryAccess }] };
    case 'runners.setMemoryAccess': {
      if (oldRunner) throw rpcError(-32601, `Unknown method ${method}`);
      if (p.runnerId !== BRUCE || typeof p.on !== 'boolean') throw rpcError(-32602, "That isn't another of your runners.");
      if (memoryHold) await memoryHold.promise;
      if (memoryRevoked) throw rpcError(-32602, "Runner runner_mini has no key of its own (tb runner list shows them), so there's no memory switch for it.");
      if (memoryRefuse) {
        memoryRefuse = false;
        throw rpcError(-32602, "Runner runner_mini hasn't connected yet: set this once it has.");
      }
      memoryAccess = p.on ? 'on' : 'off';
      return { runnerId: BRUCE, access: memoryAccess };
    }
    case 'runners.setOrder': {
      if (oldRunner) throw rpcError(-32601, `Unknown method ${method}`);
      if (!Array.isArray(p.runnerIds) || !p.runnerIds.every((x) => typeof x === 'string')) throw rpcError(-32602, 'runnerIds must be a list of runner ids');
      runnerOrder = [...new Set(p.runnerIds)];
      for (const c of clients) if (c.authed && c.as === null) send(c, 'remoteThreads.updated', remoteThreads(c));
      return {};
    }
    case 'starredModels.get': {
      if (oldRunner) throw rpcError(-32601, `Unknown method ${method}`);
      return { models: null, synced: false };
    }
    case 'starredModels.set': {
      if (oldRunner) throw rpcError(-32601, `Unknown method ${method}`);
      if (!Array.isArray(p.models) || !p.models.every((x) => typeof x === 'string')) throw rpcError(-32602, 'models must be a list of "<provider>:<id>" keys');
      return { models: [...new Set(p.models)], synced: false };
    }
    case 'userPrefs.get': {
      if (oldRunner) throw rpcError(-32601, `Unknown method ${method}`);
      return userPrefsEnvelope();
    }
    case 'userPrefs.set': {
      if (oldRunner) throw rpcError(-32601, `Unknown method ${method}`);
      const patch = p.patch && typeof p.patch === 'object' && !Array.isArray(p.patch) ? p.patch : {};
      if (userPrefs) return saveUserPrefs(patch, p.onlyIfUnset === true);
      return { prefs: { ...patch, revs: {} }, synced: false, fields: [], pending: false };
    }
    case 'mock.userPrefs': {
      // Another device saving these fields ({ taskViews: [...] }, say).
      const patch = p.patch && typeof p.patch === 'object' && !Array.isArray(p.patch) ? p.patch : {};
      return saveUserPrefs(patch, false);
    }
    case 'runners.list':
      if (oldRunner) throw rpcError(-32601, `Unknown method ${method}`);
      // With what each one's heartbeat says, for Settings > Runners: mac-mini
      // a release behind and up for a day.
      return {
        runners: runners.map((r) => ({
          id: r.id, name: r.name, icon: r.icon, online: true, lastSeenAt: iso(), self: r.self,
          ...(r.self
            ? { version: '0.1.0+20261105T064853Z-c4d90ca', release: '20261105T064853Z-c4d90ca', startedAt: iso(-16 * 60_000) }
            : { version: '0.1.0+20261104T221010Z-51ae514', release: '20261104T221010Z-51ae514', startedAt: iso(-26 * 3_600_000) }),
        })).concat(MORE_RUNNERS.map((r) => ({ id: r.id, name: r.name, icon: r.icon, online: true, lastSeenAt: iso(), self: false,
          version: '0.1.0+20261104T221010Z-51ae514', release: '20261104T221010Z-51ae514', startedAt: iso(-3 * 3_600_000) }))),
      };
    case 'runners.stats': {
      // Each runner's machine figures, a little different each ask.
      if (oldRunner) throw rpcError(-32601, `Unknown method ${method}`);
      const GB = 1024 ** 3;
      const wobble = () => Math.round(Math.random() * 8);
      return {
        stats: [
          { runnerId: SELF_RUNNER.id, at: iso(), cpuPercent: 31 + wobble(), cores: 10, memUsed: 17.4 * GB, memTotal: 24 * GB, diskFree: 212 * GB, diskTotal: 994 * GB, load1: 3.42, uptimeSec: 4 * 86400 + 3600, machine: 'Apple M5', os: 'macOS 27.2' },
          { runnerId: 'runner_mini', at: iso(), cpuPercent: 8 + wobble(), cores: 8, memUsed: 7.4 * GB, memTotal: 8 * GB, diskFree: 41 * GB, diskTotal: 228 * GB, load1: 1.1, uptimeSec: 19 * 86400, machine: 'Apple M1', os: 'macOS 27.1' },
        ],
      };
    }
    case 'schedules.create': {
      if (!p.text) throw rpcError(-32602, 'text is required');
      if (Boolean(p.at) === Boolean(p.cron)) throw rpcError(-32602, 'Give exactly one of at and cron');
      if (p.threadId) need(p.threadId);
      // An id or a name from runners.list, as the real runner takes it.
      const runner = p.runnerId ? runners.find((r) => r.id === p.runnerId || r.name === p.runnerId) : SELF_RUNNER;
      if (!runner) throw rpcError(-32602, `No runner "${p.runnerId}"; runners.list has ${runners.map((r) => r.name).join(', ')}`);
      const away = !runner.self;
      if (away && p.threadId) throw rpcError(-32602, "A schedule that sends to a thread runs on that thread's runner; leave runnerId out.");
      const when = readWhen(p);
      const now = iso();
      // Another runner's folder and account are its own, checked there
      // when it runs: kept as sent, and no folder means its default.
      const settings = away
        ? { ...(p.cwd?.trim() ? { cwd: p.cwd.trim() } : {}), accountId: p.accountId, model: p.model, effort: p.effort, permissionMode: p.permissionMode }
        : { cwd: p.cwd ?? defaults.cwd, ...(p.poolId ? { poolId: p.poolId, ...(p.provider ? { provider: p.provider } : {}) } : { accountId: p.accountId ?? defaults.accountId }), model: p.model, effort: p.effort, permissionMode: p.permissionMode ?? 'full' };
      const schedule = {
        id: 'sc_' + crypto.randomBytes(5).toString('hex'), title: p.title || safeSlice(p.text.split('\n')[0], 0, 60), text: p.text,
        ...(p.at ? { at: new Date(p.at).toISOString() } : { cron: p.cron }), whenText: when.whenText,
        ...(p.threadId ? { threadId: p.threadId } : { ...settings, ...(p.starThreads ? { starThreads: true } : {}) }),
        paused: Boolean(p.paused), createdAt: now, updatedAt: now, ...(p.createdBy ? { createdBy: p.createdBy } : {}), runs: 0,
        runnerId: runner.id, runnerName: runner.name, runnerIcon: runner.icon,
      };
      if (!schedule.paused) schedule.nextRunAt = when.runs[0];
      schedules.push(schedule);
      broadcastSchedules();
      return { schedule };
    }
    case 'schedules.update': {
      const schedule = needSchedule(p.scheduleId);
      for (const key of ['title', 'text', 'cwd', 'accountId', 'permissionMode']) if (p[key] !== undefined) schedule[key] = p[key];
      // Another runner's folder, emptied, is its default again.
      if (schedule.runnerId !== SELF_RUNNER.id && !schedule.cwd?.trim()) delete schedule.cwd;
      for (const key of ['model', 'effort', 'timezone', 'provider']) if (p[key] !== undefined) schedule[key] = p[key] ?? undefined;
      if (p.starThreads !== undefined && !schedule.threadId) schedule.starThreads = p.starThreads || undefined;
      if (p.at || p.cron) {
        const when = readWhen(p);
        if (p.at) { schedule.at = new Date(p.at).toISOString(); delete schedule.cron; delete schedule.finishedAt; }
        else { schedule.cron = p.cron; delete schedule.at; }
        schedule.whenText = when.whenText;
      }
      if (p.paused !== undefined) schedule.paused = Boolean(p.paused);
      schedule.nextRunAt = schedule.paused || schedule.finishedAt ? undefined : readWhen(schedule).runs[0];
      schedule.updatedAt = iso();
      broadcastSchedules();
      return { schedule };
    }
    case 'schedules.delete':
      needSchedule(p.scheduleId);
      schedules = schedules.filter((x) => x.id !== p.scheduleId);
      broadcastSchedules();
      return {};
    case 'schedules.run':
      return runSchedule(needSchedule(p.scheduleId));
    case 'schedules.preview': {
      const when = readWhen(p, Math.min(20, p.count ?? 5));
      return { whenText: when.whenText, runs: when.runs };
    }
    // Settings (docs/protocol/settings.md, "Settings and models"), kept in memory.
    // Like the real runner, the key itself is never kept or sent back:
    // only whether one is set and its last 4 characters.
    // Projects and the librarian (docs/protocol/projects.md, "Projects"). A runner
    // played as old (mock.accounts {old: true}) has none of them.
    case 'projects.list':
    case 'projects.get':
    case 'projects.create':
    case 'projects.update':
    case 'projects.setIcon':
    case 'projects.merge':
    case 'projects.delete':
    case 'threads.setProjects':
    case 'librarian.status':
    case 'librarian.run':
    case 'librarian.update':
      if (oldRunner) throw rpcError(-32601, `Unknown method ${method}`);
      return projectRequest(method, p);
    // Project tasks (docs/protocol/projects.md, "Tasks"): a canned list on the
    // Threadbear demo project, kept in memory.
    case 'tasks.activity':
    case 'tasks.list':
    case 'tasks.create':
    case 'tasks.update':
    case 'tasks.delete':
    case 'tasks.askWarm':
    case 'tasks.ask':
    case 'tasks.apply':
    case 'tasks.parseView':
      if (oldRunner) throw rpcError(-32601, `Unknown method ${method}`);
      return taskRequest(method, p);
    // The Connectors gateway (docs/protocol/panels.md, "Connectors"): a made-up
    // one, with a service signed out so the panel and its dot show.
    // mock.connectors changes it.
    case 'recipes.list':
    case 'recipes.get':
    case 'recipes.setOn':
    case 'recipes.add':
    case 'recipes.create':
    case 'recipes.remove':
      if (oldRunner) throw rpcError(-32601, `Unknown method ${method}`);
      return recipeRequest(client, method, p);
    // Agent Archive in the sidebar's search, with TB_MOCK_ARCHIVE.
    case 'archive.search':
    case 'archive.read':
      return archiveRequest(method, p);
    // Describing a thread to the librarian in Open Anything, with TB_MOCK_ASK.
    case 'ask.warm':
    case 'ask.threads':
      return askRequest(method, p);
    case 'connectors.shared':
    case 'connectors.configure':
      if (oldRunner) throw rpcError(-32601, 'Unknown method');
      if (sharedConnectors) {
        if (method === 'connectors.configure') {
          const service = sharedConnectors.services.find((s) => s.id === p.id);
          if (service && p.action === 'enable' && sharedConnectors.state !== 'remote') {
            sharedConnectors.state = 'running';
            Object.assign(service, { enabled: true, state: 'signed_out' });
          }
          if (service && p.action === 'open') service.state = 'connected';
          // Set up with an agent: a thread that makes the user's own app.
          if (service?.setup === 'agent' && p.action === 'setup') {
            const made = await dispatch(client, 'threads.create', { text: `Set up ${service.title} for my agents.`, title: `Set up ${service.title}` });
            return { ...sharedConnectors, threadId: made.thread.id, thread: made.thread };
          }
        }
        return sharedConnectors;
      }
      return {
        state: 'running', offered: false,
        services: [
          { id: 'gmail', title: 'Gmail · Personal', enabled: true, state: 'connected', message: 'Signed in' },
          { id: 'deepwiki', title: 'DeepWiki', enabled: false, state: 'disabled' },
        ],
        matches: [{id:'demo',service:'Gmail · Personal',provider:'Codex',action:'List labels',evidence:'Both connections found the same 34 labels.',applied:p.action==='apply'}],
      };
    case 'connectors.status':
      if (oldRunner) throw rpcError(-32601, `Unknown method ${method}`);
      if (p.refresh) connectors = { ...connectors, checkedAt: iso() };
      return { connectors };
    case 'github.pr':
      if (!String(p.url ?? '').startsWith(MOCK_PR_URL)) throw rpcError(-32000, 'GraphQL: Could not resolve to a PullRequest');
      // TB_MOCK_PR_MS: as slow as a busy runner's read, to see the tab's
      // skeleton, or a copy kept from an earlier run before GitHub's.
      await new Promise((resolve) => setTimeout(resolve, Number(process.env.TB_MOCK_PR_MS ?? 0)));
      // TB_MOCK_PR_DRAFT: a draft, until Ready for review opens it.
      if (process.env.TB_MOCK_PR_DRAFT && !mockPrReadied && mockPr.state === 'open') mockPr.state = 'draft';
      return p.files === false ? { ...mockPr, files: [], filesLater: true } : mockPr;
    case 'github.prFiles':
      if (!String(p.url ?? '').startsWith(MOCK_PR_URL)) throw rpcError(-32000, 'GraphQL: Could not resolve to a PullRequest');
      // Later than the rest, as a big PR's diff is, so a spec can see the
      // PR before its files.
      await new Promise((resolve) => setTimeout(resolve, Number(process.env.TB_MOCK_PR_FILES_MS ?? 0)));
      return { files: mockPr.files };
    case 'github.prStates':
      {
        const states = {};
        const titles = {};
        for (const url of p.urls ?? []) {
          const pr = url === MOCK_PR_URL ? mockPr : MOCK_OTHER_PRS[url];
          if (pr) [states[url], titles[url]] = [pr.state, pr.title];
        }
        return { states, titles };
      }
    case 'github.repoPrs': {
      const folders = Array.isArray(p.folders) ? p.folders : [];
      if (!folders.length) return { prs: [], repos: [] };
      const all = [
        {
          url: MOCK_PR_URL,
          owner: mockPr.owner,
          repo: mockPr.repo,
          number: mockPr.number,
          title: mockPr.title,
          author: mockPr.author,
          state: mockPr.state,
          head: mockPr.head,
          base: mockPr.base,
          additions: mockPr.additions,
          deletions: mockPr.deletions,
          review: mockPr.review,
          ci: 'passed',
          updatedAt: iso(),
        },
        {
          url: `https://github.com/${mockPr.owner}/${mockPr.repo}/pull/${mockPr.number - 1}`,
          owner: mockPr.owner,
          repo: mockPr.repo,
          number: mockPr.number - 1,
          title: 'Add Watch Tower board across projects',
          author: 'mikecann',
          state: 'merged',
          head: 'feat/watch-tower',
          base: 'main',
          additions: 214,
          deletions: 19,
          review: 'approved',
          ci: 'passed',
          updatedAt: iso(-3600_000),
        },
      ];
      const prs = p.state === 'all' ? all : all.filter((x) => x.state === 'open' || x.state === 'draft');
      return { prs, repos: [`${mockPr.owner}/${mockPr.repo}`] };
    }
    // Draft reply: made-up words, with a gap, after a moment.
    case 'github.prDraft': {
      await new Promise((resolve) => setTimeout(resolve, 600));
      return { text: 'Good catch, happy with that. [say whether you tried it] Cheers!', read: p.threadId ? 'thread' : 'pr' };
    }
    case 'github.prAct': {
      await new Promise((resolve) => setTimeout(resolve, 400));
      if (p.action === 'close') mockPr.state = 'closed';
      else if (p.action === 'reopen') mockPr.state = 'open';
      else if (p.action === 'ready') {
        mockPr.state = 'open';
        mockPrReadied = true;
      }
      else if (p.action === 'merge') mockPr.state = 'merged';
      else if (p.action === 'comment') {
        // "fail" in the words: GitHub says no, as it would.
        if (/\bfail\b/.test(String(p.body ?? ''))) throw rpcError(-32000, 'GitHub said no.');
        const pictures = (p.images ?? []).map((_, i) => `![Picture ${i + 1}](https://github.com/user-attachments/assets/mock-${i + 1})`);
        mockPr.activity = [...mockPr.activity, { kind: 'comment', author: 'mikecann', mine: true, id: `IC_mock${Date.now()}`, url: `${MOCK_PR_URL}#issuecomment-${Date.now()}`, body: [String(p.body ?? ''), ...pictures].filter(Boolean).join('\n\n'), at: iso() }];
      } else if (p.action === 'reply') {
        if (/\bfail\b/.test(String(p.body ?? ''))) throw rpcError(-32000, 'GitHub said no.');
        const reply = { kind: 'line', author: 'mikecann', bot: false, mine: true, id: `PRRC_mock${Date.now()}`, url: `${MOCK_PR_URL}#discussion_r${Date.now()}`, body: String(p.body ?? ''), at: iso() };
        mockPr.activity = mockPr.activity.map((a) => (a.code?.thread === p.thread ? { ...a, replies: [...a.replies, reply] } : a));
      } else if (p.action === 'resolve') mockPr.activity = mockPr.activity.map((a) => (a.code?.thread === p.thread ? { ...a, code: { ...a.code, resolved: p.on } } : a));
      else if (p.action === 'edit') mockPr.activity = mockPr.activity.map((a) => (a.id === p.id ? { ...a, body: String(p.body ?? '') } : a));
      else if (p.action === 'react')
        mockPr.activity = mockPr.activity.map((a) => {
          if (a.id !== p.id) return a;
          const was = (a.reactions ?? []).find((r) => r.content === p.content) ?? { content: p.content, count: 0, mine: false };
          const now = { ...was, mine: p.on, count: was.count + (p.on === was.mine ? 0 : p.on ? 1 : -1) };
          return { ...a, reactions: [...(a.reactions ?? []).filter((r) => r.content !== p.content), now].filter((r) => r.count > 0) };
        });
      return {};
    }
    case 'instructions.get':
      return { instructions: mockInstructions };
    case 'instructions.set':
      mockInstructions = { text: p.text.trim() ? p.text.trim() + '\n' : '' };
      broadcast('instructions.updated', { instructions: mockInstructions });
      return { instructions: mockInstructions };
    case 'settings.get':
      return { settings };
    case 'settings.update': {
      for (const [id, on] of Object.entries(p.experiments ?? {})) {
        const experiment = settings.experiments?.find((e) => e.id === id);
        if (!experiment || typeof on !== 'boolean') throw rpcError(-32602, 'Choose an existing experiment and an on or off value.');
        experiment.on = on;
      }
      if (p.defaultCwd !== undefined) {
        if (typeof p.defaultCwd !== 'string' || !p.defaultCwd.trim()) throw rpcError(-32602, 'defaultCwd must be a folder');
        settings.defaultCwd = p.defaultCwd;
        defaults.cwd = p.defaultCwd;
      }
      if (p.idleMinutes !== undefined) {
        if (!Number.isInteger(p.idleMinutes) || p.idleMinutes < 1) throw rpcError(-32602, 'idleMinutes must be a whole number of minutes, at least 1');
        settings.idleMinutes = p.idleMinutes;
      }
      if (p.maxLiveCLIs !== undefined) {
        if (!Number.isInteger(p.maxLiveCLIs) || p.maxLiveCLIs < 1 || p.maxLiveCLIs > 20) throw rpcError(-32602, 'maxLiveCLIs must be 1 to 20');
        settings.maxLiveCLIs = p.maxLiveCLIs;
      }
      if (p.followMain !== undefined) settings.followMain = Boolean(p.followMain);
      if (p.bulletReplies !== undefined) settings.bulletReplies = Boolean(p.bulletReplies);
      if (p.labReview !== undefined) settings.labReview = Boolean(p.labReview);
      if (p.labReviewers !== undefined) {
        if (!Array.isArray(p.labReviewers)) throw rpcError(-32602, 'labReviewers must be a list');
        settings.labReviewers = p.labReviewers;
      }
      if (p.labPanel !== undefined) {
        if (!Array.isArray(p.labPanel)) throw rpcError(-32602, 'labPanel must be a list');
        settings.labPanel = p.labPanel;
      }
      if (p.keepAwake !== undefined) settings.keepAwake = Boolean(p.keepAwake);
      if (p.fullSync !== undefined) settings.fullSync = Boolean(p.fullSync);
      if (p.spareWeek !== undefined) settings.spareWeek = Boolean(p.spareWeek);
      if (p.quietInbox !== undefined) settings.quietInbox = Boolean(p.quietInbox);
      if (p.prAutoFix !== undefined) settings.prAutoFix = Boolean(p.prAutoFix);
      for (const key of ['prAutoFixAlso', 'prAutoFixNever']) {
        if (p[key] === undefined) continue;
        // As the runner: owners (acme), repos (acme/api) or *.
        if (!Array.isArray(p[key]) || p[key].some((e) => typeof e !== 'string' || !/^(?:\*|[A-Za-z0-9_.][A-Za-z0-9_.-]*(?:\/(?:\*|[A-Za-z0-9_.][A-Za-z0-9_.-]*))?)$/.test(e))) {
          throw rpcError(-32602, `${key} must be a list of up to 100 owners (acme), repos (acme/api) or *`);
        }
        settings[key] = [...new Set(p[key])];
      }
      if (p.outsideHold !== undefined) settings.outsideHold = Boolean(p.outsideHold);
      const m = p.models ?? {};
      if (m.pool !== undefined) {
        if (m.pool !== null && !poolOf(m.pool)) throw rpcError(-32602, `No pool called ${m.pool}`);
        settings.models.pool = m.pool;
      }
      if (m.privateFolders !== undefined) {
        if (!Array.isArray(m.privateFolders) || m.privateFolders.some((f) => typeof f !== 'string')) throw rpcError(-32602, 'privateFolders must be a list of folders');
        settings.models.privateFolders = m.privateFolders;
      }
      broadcastSettings();
      return { settings };
    }
    // Phone & browser (docs/protocol/moves.md, "Devices"): the paired phones and
    // browsers, kept in memory, and a made-up link for each pair (the
    // demo deployment, a token that opens nothing).
    case 'devices.list':
      if (oldRunner) throw rpcError(-32601, `Unknown method ${method}`);
      return deviceList();
    case 'devices.pair': {
      if (oldRunner) throw rpcError(-32601, `Unknown method ${method}`);
      const refused = devicesRefusal();
      if (refused) throw refused;
      if (!['phone', 'browser'].includes(p.kind)) throw rpcError(-32602, 'kind must be one of phone, browser');
      if (LOCAL_ONLY && p.kind === 'phone') throw rpcError(-32000, "Your backend is on this Mac only (setup --self-hosted --local), so a phone can't reach it.");
      const name = typeof p.name === 'string' && p.name.trim() ? p.name.trim() : p.kind === 'phone' ? 'iPhone' : 'Browser';
      const days = p.days ?? 90;
      const device = { id: `tok${++deviceSeq}`, kind: p.kind, name, createdAt: iso(), expiresAt: new Date(Date.now() + days * 86_400_000).toISOString(), expired: false };
      devices.unshift(device);
      const code = 'tbp_demo' + deviceSeq.toString().padStart(4, '0');
      // As runner/src/devices.ts: a one-use code, never the token, for both.
      return p.kind === 'phone'
        ? { device, pairingLink: 'TBPAIR1_' + Buffer.from(`url=${encodeURIComponent(DEMO_DEPLOYMENT)}&code=${code}`).toString('base64url') }
        : { device, signInLink: `${DEMO_SITE}/#code=${code}` };
    }
    case 'devices.revoke': {
      if (oldRunner) throw rpcError(-32601, `Unknown method ${method}`);
      const refused = devicesRefusal();
      if (refused) throw refused;
      const i = devices.findIndex((d) => d.id === p.deviceId);
      if (i < 0) throw rpcError(-32602, `No phone or browser with id ${p.deviceId}`);
      devices.splice(i, 1);
      return deviceList();
    }
    // Mock-only helpers for perf runs, demos and screenshots.
    // Phone & browser's harder cases: {reason} plays sync off ("" or null
    // turns it back on), {failNext: true} makes the next pair or revoke fail.
    case 'mock.devices': {
      if (p.reason !== undefined) devicesReason = p.reason || null;
      if (typeof p.failNext === 'boolean') devicesFailNext = p.failNext;
      return deviceList();
    }
    case 'mock.checkIn': {
      // A check-in booked on a thread, as an agent's schedule_message leaves
      // one: a schedule that messages it in an hour (or `minutes`), for a
      // scenario about a thread waiting on its schedule.
      const entry = [...threads.values()].find((t) => t.summary.title === p.title);
      if (!entry) throw rpcError(-32602, `No thread called "${p.title}"`);
      const at = new Date(Date.now() + (p.minutes ?? 60) * 60_000).toISOString();
      return dispatch(client, 'schedules.create', { title: p.text ?? 'See how it went', text: p.text ?? 'See how it went.', at, threadId: entry.summary.id, createdBy: entry.summary.id });
    }
    // A thread whose agent ended its turn waiting on its own work, as
    // end_turn's waitFor leaves one: hibernating a day at most, waiting on
    // the thread called `on`, or for the app to restart onto what it landed
    // (`app: true`, as wait_for_app_restart does).
    case 'mock.waitOn': {
      const entry = [...threads.values()].find((t) => t.summary.title === p.title);
      if (!entry) throw rpcError(-32602, `No thread called "${p.title}"`);
      const s = entry.summary;
      s.needs = 'nothing';
      s.needsYou = false;
      // Its own work outside its CLI (`work`), as a schedule's waitingFor says.
      if (p.work) {
        Object.assign(s, { waitState: 'job', waitingForWork: { what: p.work, line: "Checked every 5 minutes. Carries on by itself once it's over." } });
        broadcastSummary(s.id);
        return { thread: s };
      }
      s.snoozedUntil = new Date(Date.now() + 86_400_000).toISOString();
      if (p.app) s.awaitingAppRestart = true;
      else {
        const other = [...threads.values()].find((t) => t.summary.title === p.on);
        if (!other) throw rpcError(-32602, `No thread called "${p.on}"`);
        s.waitingOn = [{ threadId: other.summary.id, title: other.summary.title }];
      }
      broadcastSummary(s.id);
      return { thread: s };
    }
    // A thread hibernating until a person writes (docs/protocol/
    // hibernation.md, "Waiting on a person"), as its agent's end_turn snooze
    // leaves one. `unwatched`: with the email watcher off.
    case 'mock.personWait': {
      const entry = [...threads.values()].find((t) => t.summary.title === p.title);
      if (!entry) throw rpcError(-32602, `No thread called "${p.title}"`);
      waitForPerson(entry.summary, { said: p.said ?? 'until Priya sends the test files, or Friday', person: p.person ?? 'Priya to send the test files', topic: p.topic ?? 'Priya has sent the test files', ...(p.unwatched ? {} : { watched: true }), agent: true }, p.until);
      persist(entry.summary.id, { type: 'system.note', text: `Hibernating until ${entry.summary.wakeWhen.topic}, or ${new Date(entry.summary.snoozedUntil).toDateString()} at the latest.` });
      broadcastSummary(entry.summary.id);
      return { thread: entry.summary };
    }
    // The message it waits for lands: its agent starts on it, or on a Codex
    // thread it's kept for his next message.
    case 'mock.personReplies': {
      const entry = [...threads.values()].find((t) => t.summary.title === p.title);
      const s = entry?.summary;
      if (!s?.wakeWhen?.person) throw rpcError(-32602, `"${p.title}" isn't waiting for anyone`);
      const reply = { id: 'mail_' + crypto.randomBytes(4).toString('hex'), from: p.from ?? 'Priya', ...(p.email ? {} : { app: p.app ?? 'Slack' }), ...(p.subject ? { subject: p.subject } : {}), text: p.text ?? 'Here are the test files, plus one more case I hit yesterday.', at: iso(), url: p.url ?? 'https://example.slack.com/archives/D0MOCK/p1' };
      const noun = reply.app ? `a ${reply.app} message` : 'an email';
      entry.lastWait = { wakeWhen: s.wakeWhen, until: s.snoozedUntil };
      delete s.wakeWhen;
      delete s.snoozedUntil;
      s.keepWaiting = { id: reply.id, from: reply.from, ...(reply.app ? { app: reply.app } : {}) };
      if (s.provider === 'codex') {
        persist(s.id, { type: 'system.note', text: `${noun[0].toUpperCase()}${noun.slice(1)} came in that looks like what this thread was waiting for. Its agent reads it with your next message.`, reply });
        broadcastSummary(s.id);
        return { thread: s };
      }
      persist(s.id, { type: 'system.note', text: `Woke up: ${noun} came in that looks like what it was waiting for.` });
      fakeTurn(s.id, `You hibernated this thread until: ${entry.lastWait.wakeWhen.said}\n\n${reply.text}`, [], undefined, 'runner', { wakeReason: `${noun[0].toUpperCase()}${noun.slice(1)} it was waiting for came in`, reply });
      return { thread: s };
    }
    // A sub-agent whose record the CLI has cleaned up: threads.subagent
    // answers -32006 for it, for the "no record" view.
    case 'mock.forgetSubagent': {
      const t = need(p.threadId);
      t.subagentEvents?.delete(p.subagentId);
      return { ok: true };
    }
    case 'mock.phoneOnlyPicture': {
      const t = need(p.threadId);
      const first = t.events.find((e) => e.type === 'user.message');
      if (!first?.images?.length) throw rpcError(-32602, 'This demo needs a picture.');
      first.text = '';
      first.origin = 'phone';
      return { ok: true };
    }
    case 'mock.finishSubagents': {
      const t = need(p.threadId);
      for (const sub of t.summary.subagents ?? []) {
        sub.status = 'completed';
        sub.endedAt = iso();
      }
      t.summary.status = 'idle';
      t.summary.background = [];
      // This demo also has a check-in. Without it finishing puts it under
      // Hibernating rather than Inbox, which isn't what this example tests.
      schedules = schedules.filter((s) => s.threadId !== t.summary.id);
      broadcastSchedules();
      broadcastSummary(t.summary.id);
      return { ok: true };
    }
    // The old runner's delete during a move arrives before the destination
    // lists the thread. Keep the destination's first row held until asked.
    case 'mock.moveAway': {
      const t = need(p.threadId);
      const destination = p.to === 'This Mac' ? null : p.to === 'cloud' ? 'runner_cloud' : BRUCE;
      if (destination === 'runner_cloud' && !runners.some((r) => r.id === destination)) {
        runners.push({ id: destination, name: 'cloud', icon: 'cloud', self: false });
      }
      const wasRemote = Boolean(t.runnerId);
      t.summary.moving = { moveId: 'demo-move', to: destination ?? SELF_RUNNER.id, toName: p.to ?? 'mac-mini', state: 'copying' };
      broadcastSummary(t.summary.id);
      t.movingDestination = destination;
      t.awaitingDestination = true;
      // The source stops serving before the destination lists it. Drop the
      // old subscription too: the destination must really be subscribed anew.
      for (const c of clients) c.subs.delete(t.summary.id);
      if (wasRemote) {
        for (const c of clients) if (c.authed && c.as === null) send(c, 'remoteThreads.updated', remoteThreads(c));
      } else broadcast('thread.deleted', { threadId: t.summary.id });
      if (p.staleIndex) {
        for (const c of clients) if (c.authed && c.as === null) {
          const index = remoteThreads(c);
          index.runners.push({ id: 'runner_old', name: 'the old Mac', online: true, lastSeenAt: iso() });
          index.threads.push({ ...t.summary, threadId: t.summary.id, runnerId: 'runner_old' });
          send(c, 'remoteThreads.updated', index);
        }
      }
      return { ok: true };
    }
    // The old runner puts its row back without the move finishing, as a
    // secondary runner can (Daybreak 113): the thread is still its own.
    case 'mock.moveSourceBack': {
      const t = need(p.threadId);
      delete t.awaitingDestination;
      for (const c of clients) if (c.authed && c.as === null) send(c, 'remoteThreads.updated', remoteThreads(c));
      return { ok: true };
    }
    case 'mock.moveIndexRestart': {
      const t = need(p.threadId);
      t.movingDestination = null;
      t.summary.moving = { moveId: 'demo-move', to: SELF_RUNNER.id, toName: 'This Mac', state: 'ready' };
      broadcastSummary(t.summary.id);
      for (const c of clients) if (c.authed && c.as === null) send(c, 'remoteThreads.updated', { runners: [], threads: [], ready: false });
      return { ok: true };
    }
    case 'mock.moveCancelAfterRestart': {
      const t = need(p.threadId);
      t.summary.moving = { ...t.summary.moving, state: 'cancelled' };
      broadcastSummary(t.summary.id);
      return { ok: true };
    }
    case 'mock.moveArrive': {
      const t = need(p.threadId);
      if (p.claimedFirst) {
        // The real destination clears its move overlay at claimed before
        // adopting locally, while the source still has its ordinary row.
        delete t.awaitingDestination;
        delete t.summary.moving;
        broadcastSummary(t.summary.id);
      }
      t.runnerId = t.movingDestination;
      delete t.awaitingDestination;
      delete t.movingDestination;
      delete t.summary.moving;
      broadcastSummary(t.summary.id);
      return { ok: true };
    }
    // The librarian's search words on a thread, by title, as it leaves
    // them after reading it: for searching by what a thread is about.
    case 'mock.keywords': {
      const entry = [...threads.values()].find((t) => t.summary.title === p.title);
      if (!entry) throw rpcError(-32602, `No thread called "${p.title}"`);
      entry.summary.keywords = String(p.keywords ?? '');
      broadcastSummary(entry.summary.id);
      return { ok: true };
    }
    // The runner's loose-ends check on a thread's done card, by title
    // (protocol "Loose ends"): `ends` as the summary's `looseEnds.ends`,
    // for its last turn.completed (or `seq`); no `ends` takes it away.
    // `quiet` leaves it unsent, as a check that finished while the app was
    // away is: the app hears of it only from threads.list on reconnecting.
    case 'mock.looseEnds': {
      const entry = [...threads.values()].find((t) => t.summary.title === p.title);
      if (!entry) throw rpcError(-32602, `No thread called "${p.title}"`);
      const seq = p.seq ?? entry.events.findLast((e) => e.type === 'turn.completed')?.seq;
      if (Array.isArray(p.ends) && seq != null) entry.summary.looseEnds = { seq, ends: p.ends, at: iso() };
      else delete entry.summary.looseEnds;
      if (!p.quiet) broadcastSummary(entry.summary.id);
      return { thread: entry.summary };
    }
    case 'mock.moveLeftBehind':
      moveLeftBehind = p.lines ?? [];
      return { lines: moveLeftBehind };
    case 'mock.moveClone':
      moveClone = p.to ? { from: p.from, to: p.to } : undefined;
      return { clone: moveClone ?? null };
    case 'mock.lastMove':
      return { params: lastMove ?? null };
    case 'mock.lastSendSpeed': return lastSendSpeed;
    case 'mock.lastArchive':
      return { params: lastArchive ?? null };
    case 'mock.asked':
      return asked;
    case 'mock.quietArchive': {
      // The quiet inbox archived these threads today, a minute apart, the
      // first newest (docs/protocol/threads.md, "Inbox guess"). `refuse`:
      // the runner turns down the next "Should have shown me".
      if (typeof p.refuse === 'boolean') refuseWrongHide = p.refuse;
      (p.titles ?? []).forEach((title, i) => {
        const entry = [...threads.values()].find((t) => t.summary.title === title);
        if (!entry) throw rpcError(-32602, `No thread called "${title}"`);
        const at = new Date(Date.now() - (i + 1) * 60_000).toISOString();
        const why = p.why ?? 'It only confirmed what was asked.';
        Object.assign(entry.summary, { archivedAt: at, archivedBy: 'threadbear', quietlyArchived: { at, why }, live: false });
        // The runner's line in the thread (place-notes.ts, quietArchivedNote).
        persist(entry.summary.id, { type: 'system.note', text: `Archived by Quiet inbox on Tue 24 Nov, 8:10 pm: it finished with nothing for you, and Opus judged you didn't need to see it. ${why}` });
        broadcastSummary(entry.summary.id);
      });
      return { ok: true };
    }
    case 'mock.lastWrongHide':
      return { params: lastWrongHide ?? null };
    case 'mock.holdMovePreview': {
      let release;
      const promise = new Promise((r) => { release = r; });
      moveHold = { promise, release };
      return { ok: true };
    }
    case 'mock.holdShares': {
      let release;
      const promise = new Promise((r) => { release = r; });
      shareHold = { promise, release };
      return { ok: true };
    }
    case 'mock.releaseShares':
      shareHold?.release();
      shareHold = undefined;
      return { ok: true };
    case 'mock.holdMemory': {
      let release;
      const promise = new Promise((r) => { release = r; });
      memoryHold = { promise, release };
      return { ok: true };
    }
    case 'mock.releaseMemory':
      memoryHold?.release();
      memoryHold = undefined;
      return { ok: true };
    case 'mock.refuseMemory':
      memoryRefuse = true;
      return { ok: true };
    case 'mock.revokeMemoryRunner':
      memoryRevoked = true;
      return { ok: true };
    // The owner's cloud runner (docs/protocol/connection.md, cloudRunner.*).
    case 'cloudRunner.state':
      if (!cloud.on) throw rpcError(-32060, 'A cloud runner is set up from the main Mac, with its experiment on.');
      return cloud.state;
    case 'cloudRunner.connect':
      await cloudAsk(method, p);
      setCloud({ fly: { step: 'signIn', url: 'https://fly.io/app/auth/cli/mock' } });
      return { url: 'https://fly.io/app/auth/cli/mock' };
    case 'cloudRunner.cancel':
      await cloudAsk(method, p);
      setCloud({ fly: { step: 'idle' } });
      return { flySignedOut: true };
    case 'cloudRunner.create': {
      await cloudAsk(method, p);
      const org = CLOUD_ORGS.find((o) => o.id === p.orgId);
      if (cloud.state.fly.step !== 'choose' || !org?.canPay) throw rpcError(-32602, 'Choose who pays first.');
      setCloud({ fly: { step: 'idle' }, runner: cloudRunner({ org: org.name }), sharing: p.shareLogins === true });
      return { flySignedOut: true };
    }
    case 'cloudRunner.remove': {
      await cloudAsk(method, p);
      const { runner } = cloud.state;
      if (runner?.runnerId !== p.runnerId) throw rpcError(-32602, 'That cloud runner has gone already.');
      setCloud({ runner: p.gone || runner.state === 'failed' ? undefined : { ...runner, state: 'removing' } });
      return {};
    }
    case 'threads.cloudStart': {
      await cloudAsk(method, p);
      const t = need(p.threadId);
      if (!t.held) throw rpcError(-32602, "That thread isn't waiting for Cloud.");
      if (p.action === 'here') {
        delete t.summary.cloudStart;
        const { text, images } = t.held;
        delete t.held;
        setTimeout(() => fakeTurn(p.threadId, text, images), 10);
      } else if (p.action === 'retry') t.summary.cloudStart = { step: 'starting', repo: 'acme/website' };
      // One code for every waiting thread, in Cloud's state only.
      else setCloud({ github: { code: 'WDJB-MJHT', url: 'https://github.com/login/device' } });
      broadcastSummary(p.threadId);
      return { thread: t.summary };
    }
    // `state` over how Cloud is now; `runner: { state }` makes one or moves it
    // on, null takes it away; `orgs: true` for the signed-in account's.
    case 'mock.cloud': {
      if (p.on !== undefined) cloud.on = p.on;
      if (p.refuse !== undefined) cloud.refuse = p.refuse;
      const next = {};
      if (p.fly) next.fly = p.fly.step === 'choose' ? { email: 'sam@example.com', orgs: CLOUD_ORGS, ...p.fly } : p.fly;
      if (p.logins) next.logins = p.logins;
      if (p.runner === null) next.runner = undefined;
      else if (p.runner) next.runner = { ...(cloud.state.runner ?? cloudRunner({})), ...p.runner };
      setCloud(next);
      return cloud.state;
    }
    case 'mock.cloudStart':
      for (const [id, t] of threads) {
        if (!t.held) continue;
        t.summary.cloudStart = { repo: 'acme/website', ...p };
        broadcastSummary(id);
      }
      return {};
    // The waiting threads have started on Cloud.
    case 'mock.cloudArrive': {
      const moved = {};
      for (const [id, t] of [...threads]) {
        if (!t.held) continue;
        const to = crypto.randomUUID();
        const { cloudStart: _, ...summary } = t.summary;
        threads.set(to, { summary: { ...summary, id: to, cwd: '/data/work/website' }, events: [], inProgress: new Map(), timers: [], runnerId: cloud.state.runner.runnerId });
        fakeTurn(to, t.held.text, t.held.images);
        broadcastRemote();
        threads.delete(id);
        broadcast('thread.deleted', { threadId: id, movedTo: to });
        moved[id] = to;
      }
      return moved;
    }
    case 'mock.cloudCalls':
      return { calls: cloud.calls };
    case 'mock.holdCloud': {
      let release;
      const promise = new Promise((r) => { release = r; });
      cloud.hold = { promise, release };
      return {};
    }
    case 'mock.releaseCloud':
      cloud.hold?.release();
      cloud.hold = undefined;
      return {};
    case 'mock.holdTokens': {
      let release;
      const promise = new Promise((r) => { release = r; });
      tokenHold = { promise, release };
      return { ok: true };
    }
    case 'mock.releaseTokens':
      tokenHold?.release();
      tokenHold = undefined;
      return { ok: true };
    case 'mock.moveCancels':
      return { cancels: moveCancels };
    case 'mock.releaseMovePreview':
      moveHold?.release();
      moveHold = undefined;
      return { ok: true };
    // The thread's row comes in again as it is, without the move the app
    // has only just asked for: another runner's list, or a thread.updated.
    case 'mock.relist': {
      need(p.threadId);
      broadcastSummary(p.threadId);
      return { ok: true };
    }
    case 'mock.slow': {
      slow = { ms: Math.max(0, Number(p.ms ?? 0)), queueMs: Math.max(0, Number(p.queueMs ?? 0)), closingMs: Math.max(0, Number(p.closingMs ?? 0)) };
      return slow;
    }
    case 'mock.unconfirmed': {
      if (p.how !== undefined) unconfirmed = p.how === 'arrives' || p.how === 'lost' ? p.how : '';
      return { how: unconfirmed, answers: unconfirmedAnswers };
    }
    case 'mock.restartPending': {
      // A restart waiting for threads, as `runner.restart` leaves one:
      // runner.status shows it and every client gets the notice. By default
      // it waits for the threads that are busy (as the real runner would);
      // `waitingFor` names them, `cancel: true` withdraws it.
      if (p.cancel) {
        pendingRestart = undefined;
        broadcastNotice('info', 'The pending runner restart was cancelled.');
        return { scheduled: false, waitingFor: [] };
      }
      const busy = [...threads.values()].filter((t) => !t.runnerId).map((t) => t.summary).filter((s) => ['starting', 'running', 'waiting'].includes(s.status)).map((s) => s.id);
      const waitingFor = Array.isArray(p.waitingFor) ? p.waitingFor.filter((id) => threads.has(id)) : busy;
      pendingRestart = { when: 'idle', requestedAt: iso(), waitingFor };
      if (p.reason) pendingRestart.reason = p.reason;
      if (p.resume?.threadId) pendingRestart.resumeThreadId = p.resume.threadId;
      const onYou = waitingFor.filter((id) => threads.get(id)?.summary.status === 'waiting').length;
      broadcastNotice('info', pendingMessage(waitingFor.length, onYou));
      return { scheduled: true, waitingFor };
    }
    case 'mock.connectors': {
      if (p.shared) sharedConnectors = p.shared;
      // { state?, error?, services? }: replaces what connectors.status
      // answers and sends connectors.updated.
      connectors = { ...connectors, state: p.state ?? 'ok', services: Array.isArray(p.services) ? p.services : connectors.services, checkedAt: iso() };
      if (typeof p.error === 'string') connectors.error = p.error;
      else delete connectors.error;
      if (connectors.state !== 'ok') connectors.services = [];
      broadcast('connectors.updated', { connectors });
      return { connectors };
    }
    case 'mock.updates': {
      // The runner's own update, as hello and runner.updates carry it:
      // { state, commit?, subject?, reason?, hostWait?, oldRunners?, launcherChanged?, launcherReason?, upstream? }.
      // Threads named in oldRunners get onOldRunner in their summaries, as
      // the real primary marks a draining runner's threads.
      updates = { state: p.state ?? 'idle', oldRunners: Array.isArray(p.oldRunners) ? p.oldRunners : [] };
      for (const k of ['commit', 'subject', 'reason', 'launcherReason', 'webRuntimeProblem', 'webRuntimeNote']) if (typeof p[k] === 'string') updates[k] = p[k];
      if (p.launcherChanged) updates.launcherChanged = true;
      // Like the real runner since 15 Nov: its update of the launcher stages.
      if (p.launcherChanged && p.launcherStages !== false) updates.launcherStages = true;
      if (p.reinstall && typeof p.reinstall === 'object') updates.reinstall = p.reinstall;
      // Main's build waiting for a check host (protocol hostWait), as given.
      if (p.hostWait && typeof p.hostWait === 'object') updates.hostWait = p.hostWait;
      // Mike's releases (protocol "Mike's releases"), as given.
      if (p.tour && typeof p.tour === 'object') updates.tour = p.tour;
      if (p.upstream && typeof p.upstream === 'object') updates.upstream = p.upstream;
      // A fork's own Swift changes (protocol "Your changes to the old app").
      if (p.swiftChanges && typeof p.swiftChanges === 'object') updates.swiftChanges = p.swiftChanges;
      const old = new Set(updates.oldRunners.flatMap((r) => r.threads ?? []));
      for (const t of threads.values()) {
        const was = Boolean(t.summary.onOldRunner);
        if (old.has(t.summary.id)) t.summary.onOldRunner = true;
        else delete t.summary.onOldRunner;
        if (was !== old.has(t.summary.id)) broadcastSummary(t.summary.id);
      }
      broadcast('runner.updates', { updates });
      return { updates };
    }
    case 'mock.fillArchived': {
      // More archived threads than the Archived section shows at first, for
      // its Show more row: `count` of them, each archived a minute apart.
      const count = Number(p.count) || 30;
      const now = Date.now();
      for (let i = 0; i < count; i++) {
        const id = `th_archived_${i}`;
        const ts = new Date(now - (i + 1) * 60_000 - 3_600_000).toISOString();
        const summary = {
          id, title: `Archived thread ${i + 1}`, cwd: defaults.cwd, accountId: 'claude-main', provider: 'claude',
          permissionMode: 'full', status: 'idle', live: false, needsYou: false, createdAt: ts, updatedAt: ts, lastActivityAt: ts,
          archivedAt: ts, preview: '', lastSeq: 0, lastSeenSeq: 0,
        };
        threads.set(id, { summary, events: [], inProgress: new Map(), timers: [] });
        broadcastSummary(id);
      }
      return { count };
    }
    case 'mock.terminal': {
      // A thread for the Terminal's specs: `cwd` makes its folder a real one
      // (a temp folder the spec made, as the demo threads' are Mike's), and
      // a finished turn after it with a reply holding a ```bash block of
      // `block`.
      const t = need(p.threadId);
      const id = t.summary.id;
      if (p.cwd) t.summary.cwd = p.cwd;
      if (p.block) {
        const turnId = 'turn_' + crypto.randomBytes(4).toString('hex');
        persist(id, { type: 'user.message', text: p.ask ?? 'What do I run?', images: [] }, turnId);
        persist(id, { type: 'turn.started', turnId }, turnId);
        persist(id, { type: 'assistant.text', itemId: 'term_' + crypto.randomBytes(4).toString('hex'), text: `Run this in the repo:\n\n\`\`\`bash\n${p.block}\n\`\`\`\n` }, turnId);
        persist(id, { type: 'turn.completed', turnId, outcome: 'completed', durationMs: 1200 }, turnId);
        setStatus(id, 'idle');
      } else {
        broadcastSummary(id);
      }
      return { thread: t.summary };
    }
    case 'mock.background': {
      // What a thread's CLI is running in the background, as the real
      // runner reports it between turns: `tasks` is the summary's
      // `background` list ([{ kind, description, finished? }]); empty or
      // missing clears it.
      const t = need(p.threadId);
      const tasks = Array.isArray(p.tasks) ? p.tasks.filter((b) => b && typeof b === 'object').map((b) => ({
        kind: ['agent', 'shell', 'monitor', 'other'].includes(b.kind) ? b.kind : 'other',
        description: String(b.description ?? ''),
        ...(b.finished ? { finished: true } : {}),
      })) : [];
      if (tasks.length) t.summary.background = tasks;
      else delete t.summary.background;
      t.summary.live = tasks.length > 0 || t.summary.live;
      broadcastSummary(t.summary.id);
      return { thread: t.summary };
    }
    case 'mock.pools': {
      if (Array.isArray(p.pools)) { validatePools(p.pools); pools = p.pools; }
      broadcast('pools.updated', { pools });
      return { pools };
    }
    case 'mock.accounts': {
      // Replaces the account list ({accounts}), optional pools ({pools}), or plays a runner from
      // before step 4 ({old: true}: no usage, no clis.*) until {old: false}.
      if (Array.isArray(p.accounts)) accounts = p.accounts;
      if (Array.isArray(p.pools)) pools = p.pools;
      if (typeof p.old === 'boolean') oldRunner = p.old;
      broadcast('accounts.updated', { accounts: publicAccounts() });
      if (!oldRunner) broadcast('pools.updated', { pools });
      return { accounts: publicAccounts(), pools, old: oldRunner };
    }
    case 'mock.summaryList':
      summaryListOverride = p.value;
      return { ok: true };
    case 'mock.restart':
      return restartNow(p);
    // The runner going away with no notice first (it crashed, or was
    // stopped): the apps say they can't reach it, rather than "restarting".
    case 'mock.goAway':
      return restartNow({ ...p, unannounced: true });
    // The next `times` reads of a thread's events fail, as a runner that
    // can't read its transcript would (the "Couldn't load this thread" view).
    case 'mock.failEvents': {
      const t = need(p.threadId);
      failingEvents.set(t.summary.id, Number(p.times ?? 1));
      return { ok: true };
    }
    case 'mock.clis': {
      if (p.wentBack) return wentBack();
      // { failed: { provider, message } }: that CLI's update failed, as the
      // runner reports one (the apps' banner says so until it's dismissed).
      const cli = p.failed && clis.find((c) => c.provider === p.failed.provider);
      if (cli) {
        cli.update = { state: 'failed', targetVersion: cli.latestVersion, finishedAt: iso(), message: String(p.failed.message ?? '') };
        broadcastClis();
      }
      return { clis };
    }
    // A runner.notice to every client, as the runner sends its warnings and
    // errors: { level: "info" | "warning" | "error", message }.
    case 'mock.notice':
      broadcastNotice(p.level ?? 'warning', String(p.message ?? ''));
      return { ok: true };
    // A final/corrected text event for an existing assistant item. Its
    // identity stays the same, so the app replaces the visible markdown
    // rather than appending a different reply (selection invalidation specs).
    case 'mock.replaceReply': {
      const thread = need(p.threadId);
      const before = [...thread.events].reverse().find(event => event.type === 'assistant.text');
      if (!before) throw { code: -32602, message: 'no reply to replace' };
      persist(thread.summary.id, { type: 'assistant.text', itemId: before.itemId, text: String(p.text ?? '') }, before.turnId);
      return { itemId: before.itemId };
    }
    case 'mock.stream':
      return startStream(need(p.threadId).summary.id, p);
    // A thread's state changed by itself, for the live marks before links to
    // it (thread_link_marks.rs): `status`, and `needsYou` and `needs` when given,
    // and `reviewed` for a waiting design review that's been answered.
    case 'mock.status': {
      const t = need(p.threadId);
      if (p.needs !== undefined) t.summary.needs = p.needs;
      if (p.reviewed) delete t.summary.pendingReviews;
      setStatus(t.summary.id, p.status ?? t.summary.status, p.needsYou);
      return { thread: t.summary };
    }
    case 'mock.outside': {
      const t = need(p.threadId);
      if (p.source) {
        const saved = t.summary.permissionMode || 'full';
        t.summary.outside = { source: String(p.source), since: iso(), ...(saved === 'full' ? { savedMode: 'full' } : {}) };
        if (saved === 'full') t.summary.permissionMode = 'auto';
      } else {
        const saved = t.summary.outside?.savedMode;
        delete t.summary.outside;
        if (saved) t.summary.permissionMode = saved;
      }
      broadcastSummary(t.summary.id);
      return { thread: t.summary };
    }
    // A thread with the id and title given, idle with nothing in it, for a
    // spec that needs one an agent can name by its id (a thread chip): the
    // demo threads' ids aren't the shape the runner's are.
    case 'mock.thread': {
      const threadId = typeof p.id === 'string' && p.id ? p.id : crypto.randomUUID();
      const now = iso();
      // A login and pool of its own when asked (a pool of several kinds).
      const accountId = typeof p.accountId === 'string' ? p.accountId : defaults.accountId;
      const provider = providerOf(accountId);
      const summary = {
        id: threadId, title: p.title ?? 'A thread', cwd: p.cwd ?? defaults.cwd, accountId, provider,
        ...(typeof p.poolId === 'string' && poolOf(p.poolId) ? { poolId: p.poolId } : {}),
        model: defaults.models[provider], effort: defaults.efforts[provider], permissionMode: 'full', status: 'idle', live: false,
        needsYou: false, createdAt: now, updatedAt: now, lastActivityAt: now, preview: '', lastSeq: 0, lastSeenSeq: 0,
      };
      threads.set(threadId, { summary, events: [], inProgress: new Map(), timers: [] });
      if (p.loginChange) {
        persist(threadId, { type: 'user.message', text: 'Why did my meeting appear twice?', images: [] });
        persist(threadId, { type: 'system.note', text: 'Login changed by an agent in thread 8a30a7b3 on Mon 21 Dec, 8:15 am: Claude 1 → Claude 2.', login: true });
      }
      // A usage limit's switch (runner/pools.ts moveLogin with what ran out):
      // the provider's banner, taken back as a usage.banner, then the pool's
      // one amber Out-of note.
      if (p.ranOut) {
        persist(threadId, { type: 'user.message', text: 'Write the intro', images: [] });
        persist(threadId, { type: 'usage.banner', itemId: 'banner-1', text: '⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 77h19m34s.' });
        persist(threadId, {
          type: 'system.note',
          text: "Out of Claude: now on Gemini Neon.\nYour Google login ran out of its Claude allowance (Google keeps it separate from Gemini's). The pool carried on with Gemini Neon on the same login.\nModel: Claude Opus 5.5 → Gemini Neon.\nClaude back: Thu 24 Dec, 2:36 pm.",
          login: true,
        });
      }
      // A pinned thread with Carry on by itself off, stopped at the quota:
      // the failed turn (its error in the adapter's own words), then the
      // amber note saying when it's back.
      if (p.ranOutStopped) {
        persist(threadId, { type: 'user.message', text: 'Write the intro', images: [] }, 'turn_stopped');
        persist(threadId, { type: 'usage.banner', itemId: 'banner-2', text: '⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 77h19m34s.' }, 'turn_stopped');
        const stoppedWhy = 'antigravity-main is out of its Claude and GPT quota on Antigravity, so Antigravity stopped partway through (it resets in 77h19m34s).';
        persist(threadId, { type: 'error', message: stoppedWhy }, 'turn_stopped');
        persist(threadId, { type: 'turn.completed', turnId: 'turn_stopped', outcome: 'failed', durationMs: 900, error: stoppedWhy, errorKind: 'usageLimit' }, 'turn_stopped');
        persist(threadId, {
          type: 'system.note',
          text: "Out of Claude: back Thu 2:36 pm.\nYour Google login ran out of its Claude allowance (Google keeps it separate from Gemini's). It won't carry on by itself: send a message once it's back, or move it.\nModel: Claude Opus 5.5.\nClaude back: Thu 24 Dec, 2:36 pm.",
          login: true,
        });
      }
      broadcastSummary(threadId);
      return { thread: summary };
    }
    case 'mock.wakes': {
      // Turns the agent started by itself as background jobs finished, for
      // the wait lines between them ("44s later · ... finished"): a reply,
      // then a turn woken by a long script path 44 s later, then one woken
      // 3 min later by a command with a commit message in it, each with the
      // runner's note on what finished. A shape from a real thread
      // (a92fcf9a), whose wait lines the GPUI app drew over the replies.
      // Back-dated, as the waits are worked out from the events' times.
      const t = need(p.threadId);
      const id = t.summary.id;
      const start = Date.now() - 10 * 60_000;
      const at = (seconds) => new Date(start + seconds * 1000).toISOString();
      const script = '/Users/alex/.delegate/runs/20261111-153921-review-the-landing-fix/run.sh';
      const commit = 'cd /Users/alex/code/threadbear-threads/slot-5 && git add runner/src/cli.ts runner/src/runner/worktrees.ts && git commit -qm "Land the folder it runs in, never the thread\'s own\n\nThe review: with an unreadable .git in a sub-agent\'s checkout, git finds\nno checkout here and the landing fell back to the thread\'s worktree.\nNow it stops and says why." && tb land';
      const turns = [
        { woke: null, reply: 'The fix is committed. The review is still reading it; I\'ll pick it up when it finishes.' },
        { woke: { at: 49, description: script }, note: `Background command "${script}" completed (exit code 0)`, reply: 'The review turned up two real gaps: the landing still falls back when git can\'t read the checkout, and the chip waits too long. Fixing both.' },
        { woke: { at: 49 + 5 + 180, description: commit }, note: `Background command "${commit.split('\n')[0]}" completed (exit code 0)\nIts output is in the task's file.`, reply: 'Landing now lands the checkout it runs from, not the thread\'s worktree, so a sub-agent\'s own landing takes its own work.' },
      ];
      let clock = 0;
      for (const [i, turn] of turns.entries()) {
        const turnId = `turn_wake_${i}`;
        if (turn.woke) clock = turn.woke.at;
        else persist(id, { type: 'user.message', text: p.ask ?? 'Fix the landing and have it reviewed', images: [], ts: at(clock) }, turnId);
        persist(id, { type: 'turn.started', turnId, ts: at(clock), ...(turn.woke ? { wokeBy: [{ kind: 'shell', description: turn.woke.description }] } : {}) }, turnId);
        if (turn.note) persist(id, { type: 'system.note', text: turn.note, ts: at(clock) }, turnId);
        persist(id, { type: 'assistant.text', itemId: `wake_${i}`, text: turn.reply, ts: at(clock + 3) }, turnId);
        persist(id, { type: 'turn.completed', turnId, outcome: 'completed', durationMs: 5000, ts: at(clock + 5) }, turnId);
      }
      setStatus(id, 'idle');
      return { thread: t.summary };
    }
    case 'mock.scheduleWake': {
      // A thread its agent put to sleep until its PR watch ran, then woken
      // by the watch's message, whose check printed tab-separated fields
      // (thread 9390dd2c, 18 Dec 2026): the folded line drew the fields as
      // wide gaps and a commit's whole hash.
      const t = need(p.threadId);
      const id = t.summary.id;
      persist(id, { type: 'user.message', text: 'Watch the docs PR and tell me when Seth reviews it', images: [] }, 'turn_ask');
      persist(id, { type: 'turn.started' }, 'turn_ask');
      persist(id, { type: 'assistant.text', itemId: 'ask_m', text: 'Watching it every 30 minutes.', final: true }, 'turn_ask');
      persist(id, { type: 'turn.completed', outcome: 'completed', durationMs: 5000, needs: 'nothing' }, 'turn_ask');
      persist(id, { type: 'system.note', text: 'Hibernating until "Watch Cascade Delete docs PR #65178" runs, as the agent was asked to.' });
      persist(id, { type: 'user.message', text: '[Scheduled: "Watch Cascade Delete docs PR #65178", Every 30 minutes]\n\nLook at the PR again.\n\nIts check found this:\n\n```\nPR #65178 changed: OPEN\t2\t2\t893d05f92c81ec8bd996c5aa01\n```', images: [], origin: 'schedule' }, 'turn_watch');
      persist(id, { type: 'turn.started' }, 'turn_watch');
      persist(id, { type: 'assistant.text', itemId: 'watch_m', text: 'Seth approved it and it merged.', final: true }, 'turn_watch');
      persist(id, { type: 'turn.completed', outcome: 'completed', durationMs: 5000, needs: 'nothing' }, 'turn_watch');
      setStatus(id, 'idle');
      return { thread: t.summary };
    }
    case 'mock.cardAnswer': {
      // A daily brief's shape (thread 3fdaaeec, 12 Nov): a schedule's
      // message, a reply ending on a card, Mike's answer to it with his own
      // words under the pick, then, inside that answer's turn, a message
      // another thread's agent sent in (send_message) and the agent's reply.
      // His answer is the message to edit: the pencil by it did nothing.
      const t = need(p.threadId);
      const id = t.summary.id;
      const ask = 'How did yesterday feel?';
      persist(id, { type: 'user.message', text: '[Scheduled: "Daily brief", Every day at 6:30]\n\nWrite the daily brief.', images: [], origin: 'schedule' }, 'turn_brief');
      persist(id, { type: 'turn.started' }, 'turn_brief');
      persist(id, { type: 'assistant.text', itemId: 'brief_m', text: '# Morning brief\n\nA quiet day: two meetings and the lawn.', final: true }, 'turn_brief');
      persist(id, { type: 'turn.completed', outcome: 'completed', durationMs: 60000, needs: 'you', asks: [{ action: ask, options: ['Great', 'Good', 'Meh', 'Rough'] }] }, 'turn_brief');
      const words = p.words ?? 'It was good. I got a lot done.';
      persist(id, { type: 'user.message', text: `${ask}\nGood\n\n${words}`, images: [], answers: [{ action: ask, answer: 'Good' }] }, 'turn_felt');
      persist(id, { type: 'turn.started' }, 'turn_felt');
      persist(id, { type: 'system.note', text: 'Resumed session' }, 'turn_felt');
      persist(id, { type: 'user.message', text: '[Sent by the agent in the thread "Auth remaining work" (6888a556)]\n\nNot settled yet: hold the video.', images: [] }, 'turn_felt');
      persist(id, { type: 'assistant.text', itemId: 'felt_m', text: 'Good to hear. The Auth thread says to hold the video.', final: true }, 'turn_felt');
      persist(id, { type: 'turn.completed', outcome: 'completed', durationMs: 18000, needs: 'nothing' }, 'turn_felt');
      setStatus(id, 'idle');
      return { thread: t.summary };
    }
    case 'mock.review': {
      // As an agent's show_options would: {threadId, review: { id?, title,
      // note?, recommended?, options }}, the options as DesignReview has them
      // (shots, media, url). For a review the demo thread's hasn't the like
      // of: several shots an option, a page, a clip (features/review.feature).
      const t = need(p.threadId);
      const now = iso();
      const review = {
        id: p.review?.id ?? 'review_' + crypto.randomBytes(4).toString('hex'), title: p.review?.title ?? 'Design options',
        ...(p.review?.note ? { note: p.review.note } : {}), ...(p.review?.recommended ? { recommended: p.review.recommended } : {}),
        options: (p.review?.options ?? []).map((option) => ({ reference: false, ...option })),
        status: 'pending', revision: 0, createdAt: now, updatedAt: now, draft: { notes: {}, pickedIds: [] },
      };
      t.reviews ??= new Map();
      t.reviews.set(review.id, review);
      updateReviewCount(t);
      persist(t.summary.id, { type: 'review.updated', review });
      return { review: structuredClone(review) };
    }
    case 'mock.approval': {
      const t = need(p.threadId);
      const approvalId = 'ap_' + crypto.randomBytes(4).toString('hex');
      persist(t.summary.id, { type: 'approval.requested', approvalId, name: 'Bash', title: p.title ?? 'rm -rf build/', input: { command: p.title ?? 'rm -rf build/' }, options: ['allow', 'allowAlways', 'deny'] });
      setStatus(t.summary.id, 'waiting', true);
      t.approvalWaiters ??= new Map();
      t.approvalWaiters.set(approvalId, () => setStatus(t.summary.id, 'idle', false));
      return { approvalId };
    }
    default:
      throw rpcError(-32601, `Unknown method ${method}`);
  }
}

// ---------------------------------------------------------------- turns

async function fakeTurn(threadId, text, images, turnId = 'turn_' + crypto.randomBytes(4).toString('hex'), origin, extra = {}) {
  const t = threads.get(threadId);
  if (!t) return;
  let interrupted = false;
  t.interrupt = () => { interrupted = true; };
  const started = Date.now();
  // Any other turn is him, or the thread, moving on from what woke it.
  if (!extra.reply) delete t.summary.keepWaiting;
  persist(threadId, { type: 'user.message', text, images, ...(origin ? { origin } : {}), ...extra }, turnId);
  persist(threadId, { type: 'turn.started', turnId }, turnId);
  setStatus(threadId, 'running');

  // A provider refusal for checking the recovery offer, without sending
  // anything to a real model. Codex's continuation runs normally.
  if (t.summary.provider !== 'codex' && /mock refusal/i.test(text)) {
    const error = "API Error: Opus 5.5's safeguards flagged this message. Claude Code can't respond to this message with Opus 5.5.\n\nTry rephrasing the request in a new session or change your model.\n\nDetails: [reasoning_extraction]";
    persist(threadId, { type: 'error', message: error }, turnId);
    persist(threadId, { type: 'turn.completed', turnId, outcome: 'failed', durationMs: 851, error }, turnId);
    t.interrupt = undefined;
    setStatus(threadId, 'error');
    return;
  }
  // Say "signed out" for a turn refused by the login, as Claude Code's
  // expired OAuth session does: the error row and errorKind auth, which
  // gets the thread its Sign in… line.
  if (/signed out/i.test(text)) {
    const error = 'Failed to authenticate: OAuth session expired and could not be refreshed';
    persist(threadId, { type: 'error', message: error }, turnId);
    persist(threadId, { type: 'turn.completed', turnId, outcome: 'failed', durationMs: 851, error, errorKind: 'auth' }, turnId);
    t.interrupt = undefined;
    setStatus(threadId, 'error');
    return;
  }
  // A made-up turn from MOCK_SCRIPTED_TURNS, for recording the site's clips (site/scripts/clips.mjs).
  const scripted = scriptedTurns().find((s) => s.match && new RegExp(s.match, 'i').test(text));
  if (scripted) return playScripted(threadId, turnId, started, scripted, () => interrupted);

  const thinkId = 'r_' + crypto.randomBytes(4).toString('hex');
  persist(threadId, { type: 'reasoning', itemId: thinkId, text: 'Checking what the message asks for before answering.' }, turnId);

  // "queued" in a message: an edit's card with the reply's other calls
  // queued on it (docs/protocol/threads.md, "Queued calls").
  if (/queued/i.test(text)) {
    const approvalId = 'ap_' + crypto.randomBytes(4).toString('hex');
    const root = t.summary.cwd || '/Users/alex/dev/photo-sync';
    const edit = (id, file, oldText, newText) => ({ itemId: id, name: 'Edit', title: `Edit ${file}`, input: { file_path: `${root}/${file}`, old_string: oldText, new_string: newText } });
    const head = edit('q1', 'Tests/PreviewTests.swift', '        let started = Date()\n        _ = Preview.references(in: text)\n        XCTAssertLessThan(Date().timeIntervalSince(started), 10)', '        let seconds = cpuSeconds {\n            _ = Preview.references(in: text)\n        }\n        XCTAssertLessThan(seconds, 30)');
    const calls = [
      edit('q2', 'Tests/DraftTests.swift', '        let start = Date()', '        let seconds = cpuSeconds {\n            _ = Draft.parse(text)\n        }'),
      { itemId: 'q3', name: 'Write', title: 'Write Tests/CPUTime.swift', input: { file_path: `${root}/Tests/CPUTime.swift`, content: 'import Darwin\n\n/// CPU time the block took, not wall time: a loaded machine\n/// doesn\'t fail the test.\nfunc cpuSeconds(_ body: () -> Void) -> Double {\n    let before = clock()\n    body()\n    return Double(clock() - before) / Double(CLOCKS_PER_SEC)\n}\n' } },
      { itemId: 'q4', name: 'Bash', title: 'swift test --filter PreviewTests', input: { command: 'swift test --filter PreviewTests' } },
    ];
    for (const c of [head, ...calls]) persist(threadId, { type: 'tool.call', itemId: c.itemId, name: c.name, kind: c.name === 'Bash' ? 'command' : 'edit', title: c.title, input: c.input }, turnId);
    persist(threadId, { type: 'approval.requested', approvalId, itemId: head.itemId, name: head.name, title: head.title, input: head.input, options: ['allow', 'allowAlways', 'deny'] }, turnId);
    persist(threadId, { type: 'approval.queued', approvalId, calls }, turnId);
    setStatus(threadId, 'waiting', true);
    t.approvalWaiters ??= new Map();
    const answer = await new Promise((resolve) => t.approvalWaiters.set(approvalId, resolve));
    setStatus(threadId, 'running', false);
    const answers = { [head.itemId]: answer.decision, ...(answer.queued ?? {}) };
    for (const c of [head, ...calls]) persist(threadId, { type: 'tool.result', itemId: c.itemId, ok: answers[c.itemId] === 'allow', text: answers[c.itemId] === 'allow' ? 'Done.' : 'The user denied this.', truncated: false, images: [] }, turnId);
    const allowed = Object.values(answers).filter((d) => d === 'allow').length;
    persist(threadId, { type: 'assistant.text', itemId: 'm_' + crypto.randomBytes(4).toString('hex'), text: `Allowed ${allowed} of ${calls.length + 1}.` }, turnId);
    return finishTurn(threadId, turnId, started, 'completed');
  }

  if (/approval|ask me/i.test(text) || t.summary.permissionMode === 'ask') {
    const approvalId = 'ap_' + crypto.randomBytes(4).toString('hex');
    persist(threadId, { type: 'approval.requested', approvalId, name: 'Bash', title: 'ls -la', input: { command: 'ls -la' }, options: ['allow', 'allowAlways', 'deny'] }, turnId);
    setStatus(threadId, 'waiting', true);
    t.approvalWaiters ??= new Map();
    const decision = await new Promise((resolve) => t.approvalWaiters.set(approvalId, resolve));
    setStatus(threadId, 'running', false);
    if (decision.decision === 'deny') {
      persist(threadId, { type: 'assistant.text', itemId: 'm_' + crypto.randomBytes(4).toString('hex'), text: 'OK, I left it alone.' }, turnId);
      return finishTurn(threadId, turnId, started, 'completed');
    }
  }
  // "password" or "secret" in a message: an ask_secret card first.
  if (/password|secret/i.test(text)) {
    const approvalId = 'sec_' + crypto.randomBytes(4).toString('hex');
    persist(threadId, { type: 'secret.requested', approvalId, label: 'Mac administrator password', reason: 'Install the Keep Awake rule that allows only the two fixed pmset sleep-toggle commands, so Raycast toggles work without repeated prompts.' }, turnId);
    setStatus(threadId, 'waiting', true);
    t.approvalWaiters ??= new Map();
    const answer = await new Promise((resolve) => t.approvalWaiters.set(approvalId, resolve));
    setStatus(threadId, 'running', false);
    if (answer.decision === 'deny') {
      persist(threadId, { type: 'assistant.text', itemId: 'm_' + crypto.randomBytes(4).toString('hex'), text: 'OK, I left it as it is.' }, turnId);
      return finishTurn(threadId, turnId, started, 'completed');
    }
  }
  if (/question/i.test(text)) {
    const approvalId = 'q_' + crypto.randomBytes(4).toString('hex');
    persist(threadId, { type: 'question.requested', approvalId, questions: [{ question: 'Which colour should the button be?', header: 'Colour', multiSelect: false, options: [{ label: 'Blue', description: 'Matches the sidebar' }, { label: 'Green' }, { label: 'Orange', description: 'Stands out more' }] }] }, turnId);
    setStatus(threadId, 'waiting', true);
    t.approvalWaiters ??= new Map();
    await new Promise((resolve) => t.approvalWaiters.set(approvalId, resolve));
    setStatus(threadId, 'running', false);
  }

  const toolId = 'c_' + crypto.randomBytes(4).toString('hex');
  persist(threadId, { type: 'tool.call', itemId: toolId, name: 'Bash', kind: 'command', title: 'ls ~/code/misc', input: { command: 'ls ~/code/misc' } }, turnId);
  await sleep(300);
  persist(threadId, { type: 'tool.result', itemId: toolId, ok: true, text: 'notes.md\nscratch.swift\ntodo.txt', truncated: false, images: [] }, turnId);

  const reply = `You said: "${safeSlice(text, 0, 80)}"${images.length ? ` with ${images.length} image${images.length > 1 ? 's' : ''}` : ''}.\n\nThis is the **mock runner**, so here is a canned answer:\n\n1. It streams in small pieces.\n2. Code blocks render in a monospaced box:\n\n\`\`\`swift\nlet greeting = "Hello"\nprint(greeting)\n\`\`\`\n\nThat's all.`;
  const itemId = 'm_' + crypto.randomBytes(4).toString('hex');
  t.inProgress.set(itemId, { type: 'assistant.text', text: '' });
  for (let i = 0; i < reply.length && !interrupted; ) {
    let end = Math.min(reply.length, i + 6);
    if (splitsPair(reply, end)) end += 1;
    const chunk = reply.slice(i, end);
    i = end;
    t.inProgress.get(itemId).text += chunk;
    transient(threadId, { type: 'assistant.text.delta', itemId, text: chunk }, turnId);
    await sleep(33);
  }
  const finalText = t.inProgress.get(itemId).text;
  t.inProgress.delete(itemId);
  persist(threadId, { type: 'assistant.text', itemId, text: finalText }, turnId);
  // Say "decisions" for a turn that ends with a card of asks to step
  // through (docs/protocol/needs-you.md, "Needs you", Answering).
  // "one decision" gives a single ask with no options, like a thread
  // started before end_turn had them. "follow-ups" ends done, with
  // end_turn's next under "Or carry on". "pick a design" asks with a link
  // to the demo review (review: links on a card, as show_options' are).
  const said = interrupted ? undefined
    : /follow-ups/i.test(text) ? { needs: 'nothing', next: ['Have the librarian tidy project notes when they get long', 'Add a size warning to the Notes panel'] }
    : /pick a design/i.test(text) ? { needs: 'you', asks: [{ action: 'Pick one of the account picker designs', links: [{ title: 'See the designs', url: 'review:review_account_picker' }] }] }
    : /decisions/i.test(text) ? { needs: 'you', asks: DEMO_ASKS }
    : /one decision/i.test(text) ? { needs: 'you', asks: [{ action: 'Say go for Short 2 (Thomas on AI being dumb), or name another' }] }
    : undefined;
  finishTurn(threadId, turnId, started, interrupted ? 'interrupted' : 'completed', said);
}

const DEMO_ASKS = [
  { action: 'Set the other 37 repos to collaborator-only pull requests?', why: "Anyone can open a PR on them today. Your own pushes and merges aren't affected.", options: ['Yes, all 37', 'Just the ones with Actions secrets', 'No, leave them'], suggested: 0, links: [{ title: 'See the list of repos', url: 'https://github.com/alex-example?tab=repositories' }] },
  { action: 'Close issues to collaborators too, with private vulnerability reporting on?', why: 'Turns off public issues on all 41 repos. People could still report security problems privately.', options: ['Yes, close them', 'Leave issues open'], suggested: 0 },
  { action: 'Sign in to GitHub in Chrome so I can check the settings took', where: 'github.com › Settings', why: "Then I'll tick off each repo in [the audit](~/code/misc/security-audit/REPORT.md).", options: ['Done', 'Can you do it?'], links: [{ title: 'Open GitHub sign-in', url: 'https://github.com/login' }, { title: 'See the audit', url: '~/code/misc/security-audit/REPORT.md' }] },
];

/**
 * MOCK_SCRIPTED_TURNS names a JSON file of made-up turns, each
 * { match (a regex for the message) or answer (one for a question's answer), thinking, tools: [{ name, kind, title, input, result, ms }],
 *   secret ({ label, reason, placeholder, at (the tool it comes before), declined, afterMs }: an ask_secret card the turn waits on),
 *   reply, chunk, chunkMs, end ({ needs, asks } or { needs, next }) }, played at a believable speed
 * instead of the canned answer. For recording the site's clips; nothing else sets it.
 */
// var, not let: applyScriptedThreads runs at startup, above this line.
var scriptedCache;
function scriptedFile() {
  if (scriptedCache) return scriptedCache;
  const file = process.env.MOCK_SCRIPTED_TURNS;
  const json = file ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  // An array is the turns alone; an object has `turns` and `threads`.
  scriptedCache = Array.isArray(json) ? { turns: json, threads: {} } : { turns: json.turns ?? [], threads: json.threads ?? {}, dir: file && path.dirname(file) };
  return scriptedCache;
}
function scriptedTurns() {
  return scriptedFile().turns;
}

/**
 * MOCK_SCRIPTED_TURNS's `threads`: { <thread id>: { title, preview, ask (its first message's text),
 * review ({ title, note, options: [{ id, title, note, image: { path, width, height } }] }, image
 * paths relative to the file), cwd (its folder), panels (added to the thread's), asks (its last turn's card) } }, so a
 * clip shows made-up content
 * of its own rather than the demo's.
 */
function applyScriptedThreads() {
  const { threads: overrides, dir } = scriptedFile();
  for (const [id, o] of Object.entries(overrides)) {
    const t = threads.get(id);
    if (!t) continue;
    if (o.title) t.summary.title = o.title;
    if (o.preview) t.summary.preview = o.preview;
    // A real folder on the filming Mac, so the Files pane has something to list.
    if (o.cwd) t.summary.cwd = o.cwd;
    if (o.ask) {
      const first = t.events.find((e) => e.type === 'user.message');
      if (first) first.text = o.ask;
      t.summary.asked = o.ask;
    }
    if (o.review) {
      for (const event of t.events) {
        if (event.type !== 'review.updated') continue;
        const options = o.review.options.map((option) => ({ reference: false, ...option,
          image: { mediaType: 'image/png', ...option.image, path: path.resolve(dir, option.image.path) } }));
        event.review = { ...event.review, title: o.review.title, note: o.review.note, options };
        t.reviews.set(event.review.id, event.review);
      }
      for (const event of t.events) {
        if (event.type === 'tool.call' && event.name?.endsWith('show_options')) { event.title = `Compare options: ${o.review.title}`; event.input = { title: o.review.title }; }
        if (event.type === 'assistant.text' && o.review.reply) event.text = o.review.reply;
      }
    }
    if (o.panels) t.summary.panels = [...(t.summary.panels ?? []), ...o.panels];
    // `asks`: the card of asks its last turn ended with (docs/protocol/needs-you.md, "Needs you").
    if (o.asks) {
      const done = t.events.findLast((e) => e.type === 'turn.completed');
      if (done) Object.assign(done, { needs: 'you', asks: o.asks });
      // The summary carries them too, and it's what the app draws the card from.
      t.summary.asks = o.asks;
      t.summary.needsYou = true;
    }
  }
}

async function playScripted(threadId, turnId, started, turn, interrupted) {
  const t = threads.get(threadId);
  if (turn.usage) scriptUsage(threadId, turn.usage);
  await sleep(turn.firstMs ?? 500);
  if (turn.thinking) persist(threadId, { type: 'reasoning', itemId: 'r_' + crypto.randomBytes(4).toString('hex'), text: turn.thinking }, turnId);
  const tools = turn.tools ?? [];
  for (let i = 0; i <= tools.length; i++) {
    if (interrupted()) break;
    // `secret: { label, reason, placeholder, at, declined }`: an ask_secret card before
    // tools[at] (0 if left out), and the turn waits for it. Declined, the turn ends with
    // `declined` (or a line saying so) as its reply.
    if (turn.secret && i === (turn.secret.at ?? 0)) {
      const { label, reason = '', placeholder } = turn.secret;
      const approvalId = 'sec_' + crypto.randomBytes(4).toString('hex');
      persist(threadId, { type: 'secret.requested', approvalId, label, reason, ...(placeholder ? { placeholder } : {}) }, turnId);
      setStatus(threadId, 'waiting', true);
      t.approvalWaiters ??= new Map();
      const answer = await new Promise((resolve) => t.approvalWaiters.set(approvalId, resolve));
      setStatus(threadId, 'running', false);
      if (answer.decision === 'deny') {
        persist(threadId, { type: 'assistant.text', itemId: 'm_' + crypto.randomBytes(4).toString('hex'), text: turn.secret.declined ?? "OK, I've left it without one." }, turnId);
        return finishTurn(threadId, turnId, started, 'completed');
      }
      await sleep(turn.secret.afterMs ?? 600);
    }
    const tool = tools[i];
    if (!tool) break;
    const toolId = 'c_' + crypto.randomBytes(4).toString('hex');
    persist(threadId, { type: 'tool.call', itemId: toolId, name: tool.name ?? 'Bash', kind: tool.kind ?? 'command', title: tool.title, input: tool.input ?? { command: tool.title } }, turnId);
    await sleep(tool.ms ?? 700);
    persist(threadId, { type: 'tool.result', itemId: toolId, ok: tool.ok ?? true, text: tool.result ?? '', truncated: false, images: [] }, turnId);
  }
  const itemId = 'm_' + crypto.randomBytes(4).toString('hex');
  t.inProgress.set(itemId, { type: 'assistant.text', text: '' });
  const size = turn.chunk ?? 5;
  for (let i = 0; i < turn.reply.length && !interrupted(); ) {
    let end = Math.min(turn.reply.length, i + size);
    if (splitsPair(turn.reply, end)) end += 1;
    const chunk = turn.reply.slice(i, end);
    i = end;
    t.inProgress.get(itemId).text += chunk;
    transient(threadId, { type: 'assistant.text.delta', itemId, text: chunk }, turnId);
    await sleep(turn.chunkMs ?? 30);
  }
  const finalText = t.inProgress.get(itemId).text;
  t.inProgress.delete(itemId);
  persist(threadId, { type: 'assistant.text', itemId, text: finalText }, turnId);
  if (turn.limit && !interrupted()) return limitHit(threadId, turnId, started, turn.limit);
  if (turn.labReview && !interrupted()) return labReviewStarts(threadId, turnId, started, turn.labReview);
  finishTurn(threadId, turnId, started, interrupted() ? 'interrupted' : 'completed', turn.end);
}

// A scripted turn's `usage`: [{ ms, left }] sets the room left on the
// thread's login (every window it has, as a percent) `ms` after the
// turn starts, as the runner's usage polls would see it spent, so a recording
// catches the activity bar's honey pot draining. A step back up to 95 or more
// is a reset, which the pot shows as a refill with a drip. Steps can land
// after the turn's over.
function scriptUsage(threadId, steps) {
  for (const { ms = 0, left } of steps) {
    setTimeout(() => {
      const s = threads.get(threadId)?.summary;
      const a = s && accounts.find((x) => x.id === s.accountId);
      if (!a?.usage) return;
      for (const w of a.usage.windows ?? []) w.remainingPercent = left;
      a.usage.blocked = left <= 0;
      broadcast('accounts.updated', { accounts: publicAccounts() });
    }, ms);
  }
}

// A scripted turn with `limit` stops partway at its login's usage limit, as
// the runner sees Claude's "You've hit your limit" (errorKind usageLimit),
// and the runner's pool move follows (moveLogin and carryOn in
// runner/src/runner/pools.ts): the login's marked out of room, the thread
// moves to another with the note the app keeps on show, and its own
// message carries the turn on there, a moment later so a recording catches
// each step. `limit: { to }` names the login it moves to (as if its pool
// held that one too: Codex, for the X series' clip); otherwise the pool's
// other login with the most room. `moveMs`: how long the limit's error
// shows before the move (1.5 s).
const CARRY_ON_MOVED = 'Your last login hit its usage limit partway through that turn, so this thread has moved to another one. Carry on from where you left off.';
function limitHit(threadId, turnId, started, limit) {
  const t = threads.get(threadId);
  const s = t.summary;
  const was = accounts.find((a) => a.id === s.accountId);
  const window = was?.usage?.windows?.find((w) => w.kind === 'weekly') ?? was?.usage?.windows?.[0];
  const back = window?.resetsAt ? new Date(window.resetsAt).toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit' }).replace(/:00/, '').replace(/ ([AP]M)$/, (_, m) => ` ${m.toLowerCase()}`) : undefined;
  const error = `You've hit your limit${back ? ` · resets ${back}` : ''}`;
  persist(threadId, { type: 'error', message: error }, turnId);
  persist(threadId, { type: 'turn.completed', turnId, outcome: 'failed', durationMs: Date.now() - started, error, errorKind: 'usageLimit' }, turnId);
  t.interrupt = undefined;
  setStatus(threadId, 'error');
  const pool = poolOf(s.poolId);
  const to = typeof limit === 'object' && limit.to
    ? accounts.find((a) => a.id === limit.to)
    : [...(pool?.accountIds ?? [])].filter((id) => id !== s.accountId).map((id) => accounts.find((a) => a.id === id)).filter((a) => a && roomOf(a) >= 1).sort((a, b) => roomOf(b) - roomOf(a))[0];
  if (!was || !to) return;
  if (was.usage) {
    was.usage.blocked = true;
    for (const w of was.usage.windows ?? []) if (w.kind === 'weekly' || w.kind === 'five_hour') w.remainingPercent = 0;
  }
  broadcast('accounts.updated', { accounts: publicAccounts() });
  const name = window?.kind === 'five_hour' ? '5-hour' : 'weekly';
  t.timers.push(setTimeout(() => {
    if (!threads.has(threadId) || s.archivedAt || t.interrupt) return;
    let note = `Moved to ${to.title}: ${was.title} hit its ${name} limit${back ? `, back at ${back}` : ''}.`;
    if (to.provider !== s.provider) {
      s.provider = to.provider;
      s.model = defaults.models[to.provider] ?? to.defaultModel;
      s.effort = defaults.efforts[to.provider];
      const model = (to.models ?? []).find((m) => m.id === s.model)?.title ?? s.model;
      note += ` It's on ${to.provider === 'codex' ? 'Codex' : 'Claude'} now, with ${model} and a summary of the thread so far.`;
    }
    s.accountId = to.id;
    if (pool && !pool.accountIds.includes(to.id)) delete s.poolId;
    persist(threadId, { type: 'system.note', text: note, login: true });
    broadcastSummary(threadId);
    t.timers.push(setTimeout(() => {
      if (threads.has(threadId) && !s.archivedAt && !t.interrupt) fakeTurn(threadId, CARRY_ON_MOVED, [], undefined, 'runner', { wakeReason: 'Moved to another login' });
    }, 1500));
  }, limit.moveMs ?? 1500));
}

// A scripted turn with `labReview` finishes into another lab's review, as the
// runner's startLabReview does (runner/src/runner/lab-review.ts): the note
// saying who reviews, the thread waiting on "Review: <title>", and `waitMs`
// later (6 s) the findings back as the runner's message (deliverReview in
// runner/src/runner/hibernation.ts). A scripted turn matching "reviewed the
// change you just made" answers them, with the ledger as its `end.review`.
// `labReview: { lab ("Codex"), login, findings: [{ severity, claim, where }], waitMs }`.
// For the X series' review clip; no review thread is made.
function labReviewStarts(threadId, turnId, started, review) {
  const t = threads.get(threadId);
  const s = t.summary;
  persist(threadId, { type: 'turn.completed', turnId, outcome: 'completed', durationMs: Date.now() - started, costUsd: 0.0123, needs: 'nothing' }, turnId);
  t.interrupt = undefined;
  const lab = review.lab ?? 'Codex';
  const login = review.login ?? accounts.find((a) => a.provider === lab.toLowerCase())?.title ?? `${lab.toLowerCase()}-1`;
  const id8 = crypto.randomBytes(4).toString('hex');
  persist(threadId, { type: 'system.note', text: `Another lab is reviewing this change before it's done: ${lab} (${login}), in thread ${id8}.` });
  s.waitingOn = [{ threadId: `review_${id8}`, title: `Review: ${s.title}`, review: true }];
  s.snoozedUntil = new Date(Date.now() + 86_400_000).toISOString();
  setStatus(threadId, 'idle', false);
  const findings = review.findings ?? [];
  const text = findings.length
    ? `${lab} reviewed the change you just made (thread ${id8}). Its findings, numbered:\n\n${findings.map((f, i) => `${i + 1}. [${f.severity ?? 'medium'}] ${f.claim}${f.where ? ` (${f.where})` : ''}`).join('\n')}\n\nAnswer each one by its number: fix it, dispute it and say why, or leave it for Mike to decide.`
    : `${lab} reviewed the change you just made (thread ${id8}) and found nothing that holds up.\n\nSay so in a line in your reply and finish as you were.`;
  t.timers.push(setTimeout(() => {
    if (!threads.has(threadId) || s.archivedAt) return;
    delete s.waitingOn;
    delete s.snoozedUntil;
    fakeTurn(threadId, text, [], undefined, 'runner', { wakeReason: `${lab} reviewed the change` });
  }, review.waitMs ?? 6000));
}

// Away until a person writes, or `until` (three days on, 9 am).
function waitForPerson(s, wakeWhen, until) {
  const day = new Date(Date.now() + 3 * 86_400_000);
  day.setHours(9, 0, 0, 0);
  s.wakeWhen = wakeWhen;
  s.snoozedUntil = until ?? day.toISOString();
  s.needs = 'nothing';
  s.needsYou = false;
  delete s.keepWaiting;
  setStatus(s.id, 'idle', false);
}

function finishTurn(threadId, turnId, started, outcome, said) {
  const t = threads.get(threadId);
  persist(threadId, { type: 'turn.completed', turnId, outcome, durationMs: Date.now() - started, costUsd: 0.0123, ...(said ?? {}) }, turnId);
  t.interrupt = undefined;
  t.summary.needsYou = true;
  setStatus(threadId, 'idle');
  if (t.fresh && t.events.filter((e) => e.type === 'turn.completed').length === 1) librarianFiles(threadId);
}

/**
 * The librarian's look after a new thread's first turn, as the real one does it: the thread
 * shows as the one it's looking at, then it's put in the project whose name it mentions
 * ("Why does the Walkies map jump…" goes in Walkies), with the transcript's note, the row's
 * project and a "Put it in Walkies" line in the Librarian view. A thread naming no project
 * is left out, as a one-off. Timed so a screen recording can catch each step.
 */
function librarianFiles(threadId) {
  const t = threads.get(threadId);
  const s = t.summary;
  if (s.projects?.length || s.archivedAt) return;
  const asked = t.events.find((e) => e.type === 'user.message')?.text ?? '';
  const words = `${s.title} ${asked}`.toLowerCase();
  const project = projects.find((x) => !x.archived && new RegExp(`\\b${x.title.toLowerCase().replace(/[^a-z0-9 ]/g, '')}\\b`).test(words));
  const before = librarian.current;
  t.timers.push(setTimeout(() => {
    librarian.current = { threadId, threadTitle: s.title, reason: 'first-turn', why: 'Its first turn ended', dueAt: iso(), startedAt: iso() };
    librarian.state = 'working';
    broadcastLibrarian();
  }, 800));
  t.timers.push(setTimeout(() => {
    if (!threads.has(threadId) || s.archivedAt) return;
    const entry = { id: 'l_' + crypto.randomBytes(3).toString('hex'), at: iso(), threadId, threadTitle: s.title, reason: 'first-turn', costUsd: 0.0022 };
    if (project) {
      join(s, project, 'librarian', false, iso(), `Asks about ${project.title}`);
      persist(threadId, { type: 'system.note', text: `Put in ${project.title}` });
      librarian.recent.unshift({ ...entry, outcome: 'joined', text: `Put it in ${project.title}`, projectIds: [project.id] });
      broadcastProjects();
    } else {
      librarian.recent.unshift({ ...entry, outcome: 'nothing', text: 'Left it out: a one-off errand' });
    }
    librarian.looksToday += 1;
    librarian.current = before;
    broadcastSummary(threadId);
    broadcastLibrarian();
  }, 2600));
}

/**
 * Streams `seconds` of deltas at `hz` into an assistant item, then persists
 * it. With `tools: true` it behaves more like a real turn: every 1.5 s the
 * text so far is persisted, a tool call and its result are persisted (each
 * persisted event also sends thread.updated), and a new text item starts.
 * With `text` it streams those words once, however long that takes, for a
 * spec that wants a reply of its own (a draft box, a thread chip).
 */
function startStream(threadId, p) {
  const t = threads.get(threadId);
  const hz = Number(p.hz ?? 30);
  const seconds = Number(p.seconds ?? 60);
  const tools = Boolean(p.tools);
  const turnId = 'turn_stream';
  const newItem = () => 'm_stream_' + crypto.randomBytes(3).toString('hex');
  let itemId = newItem();
  const given = typeof p.text === 'string' && p.text.length > 0 ? p.text : null;
  const source = given ?? streamText();
  let offset = 0;
  let ticks = 0;
  let toolCount = 0;
  // Given words end when they're all sent: as many ticks as the chunks take.
  let needed = 0;
  for (let sent = 0; given && sent < given.length; needed += 1) sent += 2 + (needed % 11);
  const total = given ? needed : Math.round(hz * seconds);
  const toolEvery = Math.max(1, Math.round(hz * 1.5));
  t.inProgress.set(itemId, { type: 'assistant.text', text: '' });
  setStatus(threadId, 'running');
  // Like a real turn, so the app shows it as running ("Working for 3s").
  persist(threadId, { type: 'turn.started', turnId }, turnId);
  // `read`: the turn reads that file first, so a reply can name it by
  // itself and the app find it among what the thread's tools touched.
  if (typeof p.read === 'string' && p.read) {
    const readId = 'c_read_' + crypto.randomBytes(2).toString('hex');
    persist(threadId, { type: 'tool.call', itemId: readId, name: 'Read', kind: 'read', title: `Read ${path.basename(p.read)}`, input: { file_path: p.read } }, turnId);
    persist(threadId, { type: 'tool.result', itemId: readId, ok: true, text: '', truncated: false, images: [] }, turnId);
  }
  const started = Date.now();
  const finishText = () => {
    const text = t.inProgress.get(itemId)?.text ?? '';
    t.inProgress.delete(itemId);
    if (text) persist(threadId, { type: 'assistant.text', itemId, text }, turnId);
  };
  const timer = setInterval(() => {
    // Roughly what Claude streams: 2 to 12 characters per delta.
    const size = 2 + (ticks % 11);
    // From the text twice over, so a chunk that runs past the end wraps
    // to the start instead of coming up short (which dropped letters and
    // started paragraphs mid-word: "re is how...").
    const src = given ?? source + source;
    const start = given ? offset : offset % source.length;
    let step = size;
    if (splitsPair(src, start + step)) step += 1;
    let chunk = src.slice(start, start + step);
    if (!chunk) chunk = ' ';
    offset += step;
    ticks += 1;
    t.inProgress.get(itemId).text += chunk;
    transient(threadId, { type: 'assistant.text.delta', itemId, text: chunk }, turnId);
    if (tools && ticks % toolEvery === 0 && ticks < total) {
      finishText();
      const toolId = `c_stream_${toolCount++}_` + crypto.randomBytes(2).toString('hex');
      persist(threadId, { type: 'tool.call', itemId: toolId, name: 'Bash', kind: 'command', title: 'npm test', input: { command: 'npm test' } }, turnId);
      persist(threadId, { type: 'tool.result', itemId: toolId, ok: true, text: 'PASS src/upload.test.ts\n  12 passed', truncated: false, images: [] }, turnId);
      itemId = newItem();
      t.inProgress.set(itemId, { type: 'assistant.text', text: '' });
    }
    if (ticks >= total) {
      clearInterval(timer);
      finishText();
      // `hold`: the reply's in and the turn goes on working, for a spec
      // that needs it to stay running (the GPUI app reads a reply's PRs
      // ahead as its turn ends).
      if (p.hold) return;
      // `completed`: more of what the turn ended with, as end_turn says it
      // (needs, next, asks, another lab's `review` ledger).
      persist(threadId, { type: 'turn.completed', turnId, outcome: 'completed', durationMs: Date.now() - started, ...(p.completed ?? {}) }, turnId);
      setStatus(threadId, 'idle');
    }
  }, 1000 / hz);
  return { itemId, ticks: total };
}

function streamText() {
  return [
    'Here is how the upload pipeline fits together, step by step.\n\n',
    '## Reading the file\n\nThe app reads the file in **64 KB chunks** so memory stays flat even for large videos. ',
    'Each chunk is hashed as it goes, which means the final checksum is ready the moment the last byte is read.\n\n',
    '```swift\nfor try await chunk in reader.chunks(of: 65_536) {\n    hasher.update(data: chunk)\n    try await upload.send(chunk)\n}\n```\n\n',
    '- Retries use exponential backoff starting at 250 ms.\n- A failed chunk is re-sent on its own, not the whole file.\n- Progress is reported per chunk.\n\n',
    'Then the server confirms the checksum and the upload is marked complete. `UploadStore` keeps the state so a crash mid-way resumes where it left off.\n\n',
  ].join('');
}

// ---------------------------------------------------------------- restarts

// The runner's sentences (pendingMessage in runner/src/restart.ts), which
// the app reads: onYou of the waiting threads wait on an answer from you.
function pendingMessage(waiting, onYou = 0) {
  if (waiting === 0) return 'The runner is restarting now.';
  const answer = Math.min(Math.max(0, onYou), waiting);
  const finishing = waiting - answer;
  const finish = finishing === 1 ? '1 thread finishes' : `${finishing} threads finish`;
  if (answer === 0) return `The runner will restart when ${finish}.`;
  if (finishing === 0) return `The runner will restart when you answer ${answer === 1 ? '1 thread' : `${answer} threads`}.`;
  return `The runner will restart when ${finish} and you answer ${answer}.`;
}

/**
 * Restarts the way the real runner does after `runner.restart`: the notice,
 * every connection dropped and the port closed for `downMs` (default 3 s),
 * then back on the same port with a new version. With `resume` (or a
 * resume given to mock.restartPending) that thread gets the "Runner
 * restarted" note and the resume text as a turn sent by the runner
 * (`origin: "runner"`). The reply goes out before anything closes.
 */
// Threads whose next reads of their events fail (mock.failEvents).
const failingEvents = new Map();

function restartNow(p) {
  const downMs = Number(p.downMs ?? 3000);
  const resumeId = p.resume?.threadId ?? pendingRestart?.resumeThreadId;
  if (resumeId) need(resumeId);
  restartEpoch += 1;
  const oldVersion = runnerVersion;
  const newVersion = `0.0.0-mock+r${restarts + 1}`;
  const text = p.resume?.text ?? 'The runner restarted on release 20261027T101500Z-abc1234. Check that your change works, then carry on.';
  // The real runner never restarts with a turn running: an idle restart
  // waits for the threads it named, and "now" stops them. A pending idle
  // restart's threads finish first here (as if they just had), anything
  // else busy is stopped. Before, the CI demo thread stayed Running through
  // the restart in the design shots.
  const waited = new Set(pendingRestart?.when === 'idle' ? pendingRestart.waitingFor : []);
  for (const [id, t] of threads) {
    const s = t.summary;
    if (!['starting', 'running', 'waiting'].includes(s.status)) continue;
    const turnId = t.events.findLast((e) => e.type === 'turn.started')?.turnId;
    const startedAt = Date.parse(t.events.findLast((e) => e.type === 'turn.started')?.ts ?? '') || Date.now();
    if (waited.has(id) && s.status !== 'waiting') {
      persist(id, { type: 'turn.completed', outcome: 'completed', durationMs: Date.now() - startedAt }, turnId);
      setStatus(id, 'idle', true);
    } else if (!waited.has(id)) {
      // Cards still open expire, as the real runner's do when it stops.
      const answered = new Set(t.events.filter((e) => e.type === 'approval.resolved').map((e) => e.approvalId));
      for (const e of t.events.filter((e) => ['approval.requested', 'question.requested', 'secret.requested'].includes(e.type) && !answered.has(e.approvalId))) {
        persist(id, { type: 'approval.resolved', approvalId: e.approvalId, decision: 'expired' }, turnId);
      }
      persist(id, { type: 'turn.completed', outcome: 'interrupted', durationMs: Date.now() - startedAt }, turnId);
      setStatus(id, 'stopped', false);
    }
  }
  if (!p.unannounced) {
    broadcastNotice('info', pendingMessage(0));
    pendingRestart = { when: 'now', requestedAt: iso(), waitingFor: [] };
  }
  setTimeout(() => {
    const port = wss.address()?.port;
    wss.close();
    for (const client of clients) client.ws.terminate();
    clients.clear();
    log(`restarting: down for ${downMs} ms`);
    setTimeout(() => {
      restarts += 1;
      runnerVersion = newVersion;
      pendingRestart = undefined;
      wss = listen(port);
      if (resumeId) {
        persist(resumeId, { type: 'system.note', text: `Runner restarted: ${oldVersion} to ${newVersion}` });
        setTimeout(() => fakeTurn(resumeId, text, [], undefined, 'runner'), 10);
      }
    }, downMs);
  }, 100);
  return { scheduled: true, waitingFor: [], version: newVersion };
}

function notice(client, level, message) {
  if (client.authed && client.ws.readyState === 1) {
    client.ws.send(wsJson({ jsonrpc: '2.0', method: 'runner.notice', params: { level, message } }));
  }
}

function broadcastNotice(level, message) {
  for (const client of clients) notice(client, level, message);
}

function broadcast(method, params) {
  const text = wsJson({ jsonrpc: '2.0', method, params });
  for (const c of clients) if (c.authed) c.ws.send(text);
}

function broadcastClis() {
  broadcast('clis.updated', { clis });
}

// clis.update: running straight away, done about 2.5 s later. A version
// that's the kept previous one is "Go back" (the two swap); otherwise it
// installs the latest, past a hold only with force or a version.
function fakeCliUpdate(cli, p) {
  const goingBack = p.version && p.version === cli.previousVersion;
  const target = p.version ?? cli.hold?.version ?? cli.latestVersion ?? cli.installedVersion;
  if (cli.hold && !p.force && !p.version && !goingBack) {
    cli.update = { state: 'failed', targetVersion: target, finishedAt: iso(), message: `${target} is held back: ${cli.hold.reason}` };
    broadcastClis();
    return;
  }
  cli.update = { state: 'running', targetVersion: target };
  broadcastClis();
  setTimeout(() => {
    const was = cli.installedVersion;
    cli.installedVersion = target;
    if (goingBack) cli.previousVersion = was;
    else if (cli.provider === 'codex') cli.previousVersion = was;
    // Like the runner: the version gone back from is held, so it isn't
    // installed again by itself (Update anyway still can).
    if (goingBack) cli.hold = { version: was, reason: 'you went back from it' };
    else delete cli.hold;
    cli.status = cli.hold ? 'held' : target === cli.latestVersion ? 'current' : 'behind';
    cli.checkedAt = iso();
    cli.update = { state: 'succeeded', targetVersion: target, finishedAt: iso() };
    broadcastClis();
  }, 2500);
}

/** mock.clis {wentBack: true}: Codex as it is after "Go back to 0.163.0"
 * from 0.164.0: on 0.163.0, 0.164.0 kept and held because Mike went back. */
function wentBack() {
  const codex = clis.find((c) => c.provider === 'codex');
  Object.assign(codex, {
    installedVersion: '0.163.0', previousVersion: '0.164.0', latestVersion: '0.165.0', status: 'held',
    hold: { version: '0.164.0', reason: 'you went back from it' }, checkedAt: iso(),
  });
  delete codex.update;
  broadcastClis();
  return { clis };
}

// Sample notes for the review board (TB_MOCK_REVIEW_NOTES): the
// agent's notes on the demo review's first picture, as show_options keeps
// them, on the option's one shot.
function addCanvasMarks(review) {
  const a = review.options.find((option) => option.id === 'A');
  if (!a) return;
  a.shots = [{ image: a.image, marks: [
    { kind: 'circle', box: [0.405, 0.135, 0.765, 0.232], note: 'auto picks the login with the most room' },
    { kind: 'underline', box: [0.39, 0.87, 0.455, 0.9], note: 'the chip just says Auto', ink: 'green' },
  ] }, {
    // A second page with a note of its own: the agent can mark any page.
    image: a.image, title: 'A login runs dry', marks: [
      { kind: 'highlight', box: [0.405, 0.3, 0.765, 0.36], note: 'a login out of room is skipped', ink: 'rose' },
    ],
  }];
}

function needReview(t, id) {
  const review = t.reviews?.get(id);
  if (!review) throw rpcError(-32602, `Review not found: ${id}`);
  return review;
}

function updateReviewCount(t) {
  const count = [...(t.reviews?.values() ?? [])].filter((review) => review.status === 'pending').length;
  if (count) { t.summary.pendingReviews = count; t.summary.needsYou = true; }
  else {
    const hadReview = Boolean(t.summary.pendingReviews);
    delete t.summary.pendingReviews;
    if (hadReview && t.summary.status !== 'waiting') t.summary.needsYou = false;
  }
}

// ---------------------------------------------------------------- events

function persist(threadId, fields, turnId) {
  const t = threads.get(threadId);
  const s = t.summary;
  const event = { seq: s.lastSeq + 1, ts: iso(), threadId, ...(turnId ? { turnId } : {}), ...fields };
  t.events.push(event);
  s.lastSeq = event.seq;
  // Like the real runner: activity is a message, or a turn starting or
  // ending, not every event. The app reads a running thread's
  // lastActivityAt as when its turn started.
  if (['user.message', 'turn.started', 'turn.completed'].includes(fields.type)) s.lastActivityAt = event.ts;
  s.updatedAt = event.ts;
  if (fields.type === 'assistant.text') s.preview = safeSlice(fields.text.replace(/\s+/g, ' '), 0, 140);
  s.asked = askedLine(fields) ?? s.asked;
  // Like the real runner's Needs you: a new turn closes the open card, and
  // a completed one that says it needs Mike opens the next.
  if (fields.type === 'turn.started') { delete s.needs; delete s.asks; delete s.asksSeq; }
  if (fields.type === 'turn.completed' && fields.needs) {
    s.needs = fields.needs;
    if (fields.asks) { s.asks = fields.asks; s.asksSeq = event.seq; }
  }
  sendEvent(threadId, event);
  broadcastSummary(threadId);
  return event;
}

function transient(threadId, fields, turnId) {
  const t = threads.get(threadId);
  const event = { seq: t.summary.lastSeq, ts: iso(), threadId, ...(turnId ? { turnId } : {}), ...fields };
  sendEvent(threadId, event);
}

function sendEvent(threadId, event) {
  const text = wsJson({ jsonrpc: '2.0', method: 'thread.event', params: { threadId, event } });
  for (const client of clients) if (client.authed && client.subs.has(threadId)) client.ws.send(text);
}

function setStatus(threadId, status, needsYou) {
  const s = threads.get(threadId).summary;
  s.status = status;
  s.live = true;
  if (needsYou !== undefined) s.needsYou = needsYou;
  broadcastSummary(threadId);
}

function broadcastSummary(threadId) {
  const t = threads.get(threadId);
  if (t.summary.pendingReviews) t.summary.needsYou = true;
  const owner = t.runnerId ?? null;
  const text = wsJson({ jsonrpc: '2.0', method: 'thread.updated', params: { thread: threads.get(threadId).summary } });
  for (const client of clients) if (client.authed && client.as === owner) client.ws.send(text);
  // This runner's clients hear about mac-mini's threads from the backend.
  if (owner) for (const client of clients) if (client.authed && client.as === null) send(client, 'remoteThreads.updated', remoteThreads(client));
}

function send(client, method, params) {
  if (client.ws.readyState === 1) client.ws.send(wsJson({ jsonrpc: '2.0', method, params }));
}

function ownerOf(threadId) {
  return threads.get(threadId)?.runnerId ?? null;
}

// What remoteThreads.list answers this runner's clients: mac-mini, online,
// and its threads as the backend's sidebar table has them.
function remoteThreads(client) {
  if (client.as) return { runners: [], threads: [] };
  const mini = runners.find((r) => r.id === BRUCE);
  const rows = [...threads.values()].filter((t) => t.runnerId && !t.awaitingDestination).map(({ summary: s, runnerId }) => ({
    runnerId, threadId: s.id, title: s.title, cwd: s.cwd, accountId: s.accountId, provider: s.provider,
    ...(s.model ? { model: s.model } : {}), status: s.status, needsYou: Boolean(s.needsYou), unread: s.lastSeq > s.lastSeenSeq,
    preview: s.preview, createdAt: s.createdAt, lastActivityAt: s.lastActivityAt,
    ...(s.snoozedUntil ? { snoozedUntil: s.snoozedUntil } : {}), ...(s.archivedAt ? { archivedAt: s.archivedAt } : {}),
    ...(s.startedBy ? { startedBy: s.startedBy } : {}),
    ...(s.moving ? { moving: s.moving } : {}),
    ...(s.asked ? { asked: s.asked } : {}),
  }));
  return {
    runners: [{
      id: BRUCE, name: mini.name, icon: mini.icon, online: true, lastSeenAt: iso(),
    }, ...MORE_RUNNERS, ...runners.filter((r) => !r.self && r.id !== BRUCE && !MORE_RUNNERS.some((m) => m.id === r.id)).map((r) => ({ ...r, online: true, lastSeenAt: iso() })),
    // The cloud runner, a machine like any other here.
    ...(cloud.state.runner && cloud.state.runner.state !== 'failed' ? [{ id: cloud.state.runner.runnerId, name: 'Cloud', icon: 'cloud', online: true, lastSeenAt: iso() }] : []),
    // A box's runner: named for its virtual runner, never heartbeating, and
    // online in every state a message reaches it in.
    ...[...boxes].map(([id, b]) => ({ id, name: SERVICES.find((s) => s.id === b.service)?.name ?? 'Cloud', online: true, lastSeenAt: new Date(0).toISOString(), box: boxView(b) }))],
    threads: rows,
    order: runnerOrder,
    ...(SERVICES.length ? { services: SERVICES } : {}),
  };
}


// A box as RemoteRunner.box has it: its login always, and its token's word
// only while its login has none or a refused one.
function boxView(b) {
  const token = cloudTokens.get(b.login);
  const need = !token ? 'none' : token.state === 'dead' ? 'dead' : undefined;
  return { state: b.state, service: b.service, ...(b.login ? { login: b.login } : {}), ...(need ? { token: need } : {}) };
}

function broadcastRemote() {
  for (const c of clients) if (c.authed && c.as === null) send(c, 'remoteThreads.updated', remoteThreads(c));
}

function cloudRunner(over) {
  return {
    runnerId: 'cloud-0a1b2c3d', name: 'Cloud', org: 'Personal', region: 'lhr', createdAt: Date.now(), keyExpiresAt: Date.now() + 365 * 86_400_000,
    app: 'threadbear-5f0c2a9b71de4c3aa812', state: 'creating', ...over,
  };
}

// A click on Cloud's: kept for the specs, held while mock.holdCloud is on, and
// refused with mock.cloud's `refuse` words, once.
async function cloudAsk(method, params) {
  if (!cloud.on && method !== 'cloudRunner.remove') throw rpcError(-32060, 'A cloud runner is set up from the main Mac, with its experiment on.');
  cloud.calls.push({ method, params });
  await sleep(150);
  await cloud.hold?.promise;
  const { refuse } = cloud;
  cloud.refuse = undefined;
  if (refuse) throw rpcError(-32602, refuse);
}

function setCloud(next) {
  cloud.state = { ...cloud.state, ...next };
  if (cloud.on) broadcast('cloudRunner.changed', { state: cloud.state });
  broadcastRemote();
}

// A box on its way up: up a few seconds later, its thread's first turn run.
function bootBox(runnerId) {
  const b = boxes.get(runnerId);
  b.state = 'starting';
  broadcastRemote();
  setTimeout(() => {
    if (b.state !== 'starting') return;
    b.state = 'awake';
    const t = [...threads.values()].find((x) => x.runnerId === runnerId);
    if (t) {
      t.summary.status = 'idle';
      broadcastSummary(t.summary.id);
    }
    broadcastRemote();
  }, 5000);
}

// A token set for a login: every box waiting on it goes, as the backend's
// TOKEN_SET does, and a refused one's thread carries on.
function tokenSet(login) {
  cloudTokens.set(login, { state: 'valid', madeAt: Date.now(), setAt: Date.now() });
  for (const [id, b] of boxes) if (b.login === login && b.state === 'needsToken') bootBox(id);
  broadcastRemote();
}

// One thread on a box in each state: booting, asleep, waking, waiting on a
// token for a login with a year-long token on this Mac and one without, and
// awake with its token refused.
function addVirtualDemo() {
  accounts.find((a) => a.id === 'claude-main').yearToken = { madeAt: new Date(Date.now() - 30 * 86_400_000).toISOString() };
  const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
  const make = (runnerId, id, title, state, login, minutes, ask) => {
    boxes.set(runnerId, { state, service: 'svc_fly', login });
    const summary = {
      id, title, cwd: '/Users/alex/code/threadbear', accountId: 'claude-main', provider: 'claude', model: 'claude-opus-5-5', permissionMode: 'full',
      status: state === 'starting' || state === 'needsToken' ? 'starting' : 'idle', live: false, needsYou: false,
      createdAt: ago(minutes + 5), updatedAt: ago(minutes), lastActivityAt: ago(minutes), preview: ask, lastSeq: 1, lastSeenSeq: 1,
    };
    const events = [{ seq: 1, ts: ago(minutes), threadId: id, turnId: `${id}_t0`, type: 'user.message', text: ask, images: [] }];
    threads.set(id, { summary, events, inProgress: new Map(), timers: [], runnerId });
  };
  make('box_start', 'box_starting', 'Tidy the sync retries', 'starting', 'alex+4@example.com', 1, 'Tidy up the retry loop in sync.ts and add a test for the backoff.');
  make('box_sleep', 'box_asleep', 'Port the usage chart', 'asleep', 'alex+4@example.com', 90, 'Port the usage chart to the GPUI app.');
  make('box_wake', 'box_waking', 'Check the landing page copy', 'waking', 'alex+4@example.com', 30, 'Read the landing page copy and tighten it.');
  make('box_mac', 'box_token_mac', 'Write the changelog entry', 'needsToken', 'alex@example.com', 2, 'Write the changelog entry for this week\'s release.');
  make('box_new', 'box_token_new', 'Fix the flaky move test', 'needsToken', 'alex+3@example.com', 3, 'The move test fails one run in ten. Find out why and fix it.');
  make('box_dead', 'box_token_dead', 'Bump Claude Code in the box image', 'awake', 'work@example.com', 5, 'Bump Claude Code in the box image to the latest.');
}

function bruceFile(file) {
  if (file === BRUCE_FILES.picture) return fs.readFileSync(path.join(here, 'fixtures/demo-upload-resume/media/upload-times.png'));
  if (file === BRUCE_FILES.list) {
    return Array.from({ length: 14 }, (_, i) => `/Volumes/Media/Footage/2025/clip-${String(i + 1).padStart(3, '0')}.mov  (copy in /Volumes/Media/Inbox)`).join('\n') + '\n';
  }
  if (file === BRUCE_FILES.blob) {
    return Array.from({ length: 400 }, (_, i) => `/Volumes/Media/Footage/2025/clip-${String((i % 14) + 1).padStart(3, '0')}.mov\n/Volumes/Media/Inbox/clip-${String((i % 14) + 1).padStart(3, '0')} (${i}).mov\n`).join('\n');
  }
  return undefined;
}

// files.read as the runner answers it (runner/src/files.ts): mac-mini's made-up
// files for mac-mini's clients, real ones on this Mac for this runner's.
function readFile(client, p) {
  if (typeof p.path !== 'string' || !path.isAbsolute(p.path)) throw rpcError(-32602, `path must be absolute: ${p.path}`);
  let bytes;
  let modifiedAt;
  if (client.as === BRUCE) {
    const content = bruceFile(p.path);
    if (content === undefined) {
      const isFolder = Object.values(BRUCE_FILES).some((f) => f.startsWith(`${p.path.replace(/\/$/, '')}/`));
      throw rpcError(-32602, `${isFolder ? 'Not a file' : 'No such file'}: ${p.path}`);
    }
    bytes = Buffer.isBuffer(content) ? content : Buffer.from(content);
    modifiedAt = bruceModifiedAt;
  } else {
    let stat;
    try { stat = fs.statSync(p.path); } catch { throw rpcError(-32602, `No such file: ${p.path}`); }
    if (!stat.isFile()) throw rpcError(-32602, `Not a file: ${p.path}`);
    bytes = fs.readFileSync(p.path);
    modifiedAt = stat.mtime.toISOString();
  }
  if (p.known && p.known.size === bytes.length && p.known.modifiedAt === modifiedAt) {
    return { path: p.path, unchanged: true, size: bytes.length, modifiedAt };
  }
  const max = Math.min(typeof p.maxBytes === 'number' && p.maxBytes > 0 ? p.maxBytes : 16 * 1024 * 1024, 48 * 1024 * 1024);
  const sent = bytes.subarray(0, max);
  const ext = path.extname(p.path).slice(1).toLowerCase();
  const mediaType = { png: 'image/png', txt: 'text/plain', md: 'text/markdown' }[ext] ?? 'application/octet-stream';
  return { path: p.path, size: bytes.length, modifiedAt, mediaType, data: sent.toString('base64'), truncated: bytes.length > sent.length };
}

// files.list as the runner answers it (runner/src/files.ts): a made-up
// folder for mac-mini's clients (each of mac-mini's files' folders holds it),
// the real one on this Mac for this runner's.
function listFolder(client, p) {
  if (typeof p.path !== 'string' || !path.isAbsolute(p.path)) throw rpcError(-32602, `path must be absolute: ${p.path}`);
  if (client.as === BRUCE) {
    const files = Object.values(BRUCE_FILES);
    const within = files.filter((f) => f.startsWith(`${p.path.replace(/\/$/, '')}/`)).map((f) => f.slice(p.path.replace(/\/$/, '').length + 1));
    if (!within.length) throw rpcError(-32602, `No such folder: ${p.path}`);
    const names = [...new Set(within.map((f) => f.split('/')[0]))];
    return {
      path: p.path, truncated: false,
      entries: names.map((name) => {
        const isFolder = !within.includes(name);
        return { name, isFolder, hidden: name.startsWith('.'), modifiedAt: bruceModifiedAt, ...(isFolder ? {} : { size: 4096 }) };
      }),
    };
  }
  let stat;
  try { stat = fs.statSync(p.path); } catch { throw rpcError(-32602, `No such folder: ${p.path}`); }
  if (!stat.isDirectory()) throw rpcError(-32602, `Not a folder: ${p.path}`);
  return {
    path: p.path, truncated: false,
    entries: fs.readdirSync(p.path).map((name) => {
      let s;
      try {
        s = fs.statSync(path.join(p.path, name));
      } catch {
        // A broken link, or one stat can't follow, still listed, as the
        // runner lists it (runner/src/files.ts): failing the whole folder
        // said "Couldn't read this folder" for / on GitHub's Macs (11 Nov).
        return { name, isFolder: false, hidden: name.startsWith('.') };
      }
      return { name, isFolder: s.isDirectory(), hidden: name.startsWith('.'), modifiedAt: s.mtime.toISOString(), ...(s.isDirectory() ? {} : { size: s.size }) };
    }),
  };
}

// Three of mac-mini's threads, one in each state worth seeing: finished and
// waiting on Mike, idle and read, and a turn running. Their folders and
// the picture are paths on mac-mini, so nothing here has them.
function addRemoteDemo() {
  const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
  const make = (id, title, cwd, minutes, status, turns, { unread = false, needsYou = false } = {}) => {
    const summary = {
      id, title, cwd, accountId: 'claude-main', provider: 'claude', model: 'claude-opus-5-5', permissionMode: 'full',
      status, live: status !== 'idle', needsYou, createdAt: ago(minutes + 90), updatedAt: ago(minutes), lastActivityAt: ago(minutes),
      preview: '', lastSeq: 0, lastSeenSeq: 0,
    };
    const events = [];
    const push = (fields, turnId) => events.push({ seq: events.length + 1, ts: ago(minutes), threadId: id, ...(turnId ? { turnId } : {}), ...fields });
    turns.forEach((turn, i) => {
      const turnId = `${id}_t${i}`;
      push({ type: 'user.message', text: turn.ask, images: turn.images ?? [], ...(turn.origin ? { origin: turn.origin } : {}) }, turnId);
      summary.asked = askedLine(events.at(-1)) ?? summary.asked;
      push({ type: 'turn.started' }, turnId);
      for (const [j, tool] of (turn.tools ?? []).entries()) {
        const itemId = `${id}_c${i}_${j}`;
        push({ type: 'tool.call', itemId, name: 'Bash', kind: 'command', title: tool.command, input: { command: tool.command } }, turnId);
        push({ type: 'tool.result', itemId, ok: true, text: tool.text, truncated: Boolean(tool.blobPath), ...(tool.blobPath ? { blobPath: tool.blobPath } : {}), images: [] }, turnId);
      }
      if (turn.answer) {
        push({ type: 'assistant.text', itemId: `${id}_m${i}`, text: turn.answer }, turnId);
        push({ type: 'turn.completed', outcome: 'completed', durationMs: 42_000, ...(turn.needs ? { needs: turn.needs } : {}) }, turnId);
        summary.preview = safeSlice(turn.answer.replace(/\s+/g, ' '), 0, 140);
      }
    });
    summary.lastSeq = events.length;
    summary.lastSeenSeq = unread ? Math.max(0, events.length - 2) : events.length;
    threads.set(id, { summary, events, inProgress: new Map(), timers: [], runnerId: BRUCE });
  };
  make('mini_backup', 'Check the photo library backup', '/Users/alex/code/misc', 12, 'idle', [{
    ask: 'Is last night\'s photo library backup complete? [Picture 1] is what Backblaze showed this morning.',
    images: [{ path: BRUCE_FILES.picture, mediaType: 'image/png', width: 760, height: 420 }],
    answer: 'The backup finished at 3:12 am: **48,210 files**, nothing skipped. The only warning is the external drive, which was asleep for the first pass and caught up on the second.\n\nWant me to keep the drive awake during backups?',
    needs: 'you',
  }], { unread: true, needsYou: true });
  make('mini_media', 'Tidy the media drive', '/Volumes/Media', 300, 'idle', [{
    ask: 'Find duplicate videos on the media drive.',
    // Sent from the phone app, so the transcript shows its phone mark.
    origin: 'phone',
    // Output past the runner's cut, kept whole in a blob on mac-mini.
    tools: [{ command: 'fdupes -r /Volumes/Media/Footage', text: bruceFile(BRUCE_FILES.blob).slice(0, 600), blobPath: BRUCE_FILES.blob }],
    answer: `Found 14 duplicates, 61 GB in all. I listed them in \`duplicates.txt\` and left the files alone.\n\nThe [full scan](<${BRUCE_FILES.blob}>) has every match.`,
    needs: 'nothing',
  }]);
  // Its Highlights: the list it wrote, a path on mac-mini.
  // Started by a tool on The Mac mini: its byline reaches this Mac's sidebar.
  threads.get('mini_backup').summary.startedBy = { kind: 'tool', label: 'Backup watch', icon: 'externaldrive', why: 'last backup 3 days old' };
  const media = threads.get('mini_media');
  highlights.set('mini_media', {
    highlights: [{ id: `file:${BRUCE_FILES.list}`, kind: 'file', title: 'duplicates.txt', path: BRUCE_FILES.list, how: 'written',
      seq: media.summary.lastSeq, lastSeq: media.summary.lastSeq, at: media.summary.lastActivityAt }],
    edited: [],
  });
  make('mini_render', 'Render the shed walkthrough', '/Users/alex/code/shed', 1, 'running', [{
    ask: 'Render the shed walkthrough at 1080p and tell me when it is done.',
  }]);
  // A turn under way: its clock started a little while ago.
  const render = threads.get('mini_render').summary;
  render.lastActivityAt = ago(3);
}

function scheduleWake(threadId) {
  const t = threads.get(threadId);
  const delay = Date.parse(t.summary.snoozedUntil) - Date.now();
  if (!(delay > 0) || delay > 2 ** 31 - 1) return;
  setTimeout(() => {
    const s = t.summary;
    if (s.snoozedUntil && Date.parse(s.snoozedUntil) <= Date.now()) {
      s.snoozedUntil = undefined;
      delete s.wakeWhen;
      s.needsYou = true;
      // As the runner does: a note in the thread, and "Woke up" on the row
      // until it's opened.
      persist(threadId, { type: 'system.note', text: 'Woke up from hibernating.' });
      s.woke = { at: iso(), ...(s.snoozedAt ? { since: s.snoozedAt } : {}) };
      delete s.snoozedAt;
      broadcastSummary(threadId);
    }
  }, delay + 50);
}

// A message that says a hibernating thread's topic wakes it, as the
// runner's librarian does (wakeForTopic in runner/src/runner/hibernation.ts),
// a moment later and with the same note. The librarian reads for meaning;
// this just looks for the words.
function wakeForTopics(inThreadId, text) {
  const where = threads.get(inThreadId)?.summary.title;
  const said = String(text).toLowerCase();
  for (const [id, t] of threads) {
    const s = t.summary;
    const topic = s.wakeWhen?.topic;
    if (!topic || id === inThreadId || !s.snoozedUntil || s.archivedAt || !said.includes(topic.toLowerCase())) continue;
    setTimeout(() => {
      if (s.wakeWhen?.topic !== topic || !s.snoozedUntil || s.archivedAt) return;
      s.snoozedUntil = undefined;
      delete s.wakeWhen;
      s.needsYou = true;
      persist(id, { type: 'system.note', text: `Woke up: you talked about ${topic}${where ? ` in "${where}"` : ' in another thread'}.` });
      s.woke = { at: iso(), ...(s.snoozedAt ? { since: s.snoozedAt } : {}) };
      delete s.snoozedAt;
      broadcastSummary(id);
    }, 2500);
  }
}

// ---------------------------------------------------------------- schedules

// The mock's cron is deliberately small: the five fields with *, lists,
// ranges and steps (no names, no @daily), stepped a minute at a time. The
// real runner's is the one to trust. (Constants inside the functions:
// addDemoSchedules runs while the module is still loading.)
function parseCron(cron) {
  const CRON_FIELDS = [['minute', 0, 59], ['hour', 0, 23], ['day of the month', 1, 31], ['month', 1, 12], ['day of the week', 0, 7]];
  const parts = String(cron).trim().split(/\s+/);
  if (parts.length !== 5) throw rpcError(-32602, `A cron has five fields (minute hour day month weekday); "${cron}" has ${parts.length}`);
  return parts.map((part, index) => {
    const [name, min, max] = CRON_FIELDS[index];
    const values = new Set();
    for (const piece of part.split(',')) {
      const match = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(piece);
      if (!match) throw rpcError(-32602, `Can't read the ${name} field: "${piece}"`);
      const from = match[1] === '*' ? min : Number(match[2]);
      const to = match[1] === '*' ? max : match[3] !== undefined ? Number(match[3]) : match[4] ? max : from;
      const step = Number(match[4] ?? 1);
      if (from < min || to > max || from > to || step < 1) throw rpcError(-32602, `The ${name} field "${piece}" is out of range (${min}-${max})`);
      for (let v = from; v <= to; v += step) values.add(index === 4 ? v % 7 : v);
    }
    return { values, any: part === '*' };
  });
}

function cronRuns(cron, count, after = new Date()) {
  const [minute, hour, dom, month, dow] = parseCron(cron);
  const runs = [];
  const t = new Date(after);
  t.setSeconds(0, 0);
  t.setMinutes(t.getMinutes() + 1);
  for (let i = 0; i < 400 * 24 * 60 && runs.length < count; i++, t.setMinutes(t.getMinutes() + 1)) {
    if (!minute.values.has(t.getMinutes()) || !hour.values.has(t.getHours()) || !month.values.has(t.getMonth() + 1)) continue;
    const domOk = dom.values.has(t.getDate());
    const dowOk = dow.values.has(t.getDay());
    // Both day fields restricted: either one is enough, as in cron.
    if (dom.any || dow.any ? domOk && dowOk : domOk || dowOk) runs.push(t.toISOString());
  }
  return runs;
}

function clock(h, m) {
  return `${h}:${String(m).padStart(2, '0')}`;
}

/** Canned words for the app's own presets; anything else is the cron itself. */
function cronWords(cron) {
  const DAYS = ['Sundays', 'Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays', 'Fridays', 'Saturdays'];
  const [m, h, dom, mon, dow] = String(cron).trim().split(/\s+/);
  if (m === '0' && h === '*' && dom === '*' && mon === '*' && dow === '*') return 'Every hour';
  if (!/^\d+$/.test(m) || !/^\d+$/.test(h) || mon !== '*') return `On the cron ${cron}`;
  const at = clock(Number(h), Number(m));
  if (dom === '*' && dow === '*') return `Every day at ${at}`;
  if (dom === '*' && dow === '1-5') return `Weekdays at ${at}`;
  if (dom === '*' && /^[0-7]$/.test(dow)) return `${DAYS[Number(dow) % 7]} at ${at}`;
  if (/^\d+$/.test(dom) && dow === '*') return `Every month on day ${dom} at ${at}`;
  return `On the cron ${cron}`;
}

function onceWords(date) {
  const d = new Date(date);
  return `Once, ${d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' }).replace(',', '')} at ${clock(d.getHours(), d.getMinutes())}`;
}

/** { whenText, runs } for { at } or { cron }. */
function readWhen(p, count = 5) {
  if (p.at) {
    const at = new Date(p.at);
    if (Number.isNaN(at.getTime())) throw rpcError(-32602, `Can't read the time "${p.at}"`);
    return { whenText: onceWords(at), runs: at > new Date() ? [at.toISOString()] : [] };
  }
  if (p.cron) return { whenText: cronWords(p.cron), runs: cronRuns(p.cron, count) };
  throw rpcError(-32602, 'Give at or cron');
}

function needSchedule(id) {
  const schedule = schedules.find((x) => x.id === id);
  if (!schedule) throw rpcError(-32005, 'Schedule not found');
  return schedule;
}

function sortedSchedules() {
  const rank = (x) => (x.nextRunAt ? Date.parse(x.nextRunAt) : Infinity);
  return [...schedules].sort((a, b) => rank(a) - rank(b));
}

function broadcastSettings() {
  const text = wsJson({ jsonrpc: '2.0', method: 'settings.updated', params: { settings } });
  for (const client of clients) if (client.authed) client.ws.send(text);
}

function broadcastSchedules() {
  const text = wsJson({ jsonrpc: '2.0', method: 'schedules.updated', params: { schedules: sortedSchedules() } });
  for (const client of clients) if (client.authed) client.ws.send(text);
}

/**
 * Sends the schedule's message now, to its thread or a new one. Another
 * runner's is only asked of it (queued, with runRequestedAt), and "mac-mini"
 * picks it up a few seconds later, so the row's waiting line comes and goes.
 */
function runSchedule(schedule) {
  if (schedule.runnerId && schedule.runnerId !== SELF_RUNNER.id) {
    const asked = iso();
    schedule.runRequestedAt = asked;
    schedule.updatedAt = asked;
    broadcastSchedules();
    setTimeout(() => {
      if (schedule.runRequestedAt !== asked || !schedules.includes(schedule)) return;
      delete schedule.runRequestedAt;
      schedule.runs += 1;
      schedule.lastRun = { at: iso(), outcome: 'sent' };
      if (!schedule.cron) { schedule.finishedAt = iso(); delete schedule.nextRunAt; }
      schedule.updatedAt = iso();
      broadcastSchedules();
    }, 6000);
    return { schedule, queued: true };
  }
  const text = `[Scheduled: "${schedule.title}", ${schedule.whenText}]\n${schedule.text}`;
  const turnId = 'turn_' + crypto.randomBytes(4).toString('hex');
  let threadId = schedule.threadId;
  if (!threadId) {
    threadId = 'th_' + crypto.randomBytes(6).toString('hex');
    const now = iso();
    threads.set(threadId, { summary: {
      id: threadId, title: schedule.title, cwd: schedule.cwd ?? defaults.cwd, accountId: schedule.accountId ?? defaults.accountId,
      provider: 'claude', model: schedule.model, effort: schedule.effort, permissionMode: schedule.permissionMode ?? 'full',
      status: 'starting', live: true, needsYou: false, createdAt: now, updatedAt: now, lastActivityAt: now, preview: '', lastSeq: 0, lastSeenSeq: 0,
      schedule: { id: schedule.id, title: schedule.title }, ...(schedule.starThreads ? { starredAt: now } : {}),
    }, events: [], inProgress: new Map(), timers: [] });
    broadcastSummary(threadId);
  }
  setTimeout(() => fakeTurn(threadId, text, [], turnId, 'schedule', { scheduleId: schedule.id }), 10);
  schedule.runs += 1;
  schedule.lastRun = { at: iso(), outcome: 'sent', threadId };
  if (!schedule.cron) { schedule.finishedAt = iso(); delete schedule.nextRunAt; }
  schedule.updatedAt = iso();
  broadcastSchedules();
  return { schedule, threadId, turnId };
}

// A few schedules for the demo threads, and one message a schedule sent
// already, so the Scheduled view, the line over a thread's composer and
// the transcript's note all have something to show. They don't fire by
// themselves; schedules.run sends one.
function addDemoSchedules() {
  const now = Date.now();
  const ago = (minutes) => new Date(now - minutes * 60_000).toISOString();
  const make = (fields) => {
    const when = readWhen(fields);
    const schedule = {
      createdAt: ago(60 * 24 * 3), updatedAt: ago(60 * 24), runs: 0, paused: false, whenText: when.whenText,
      runnerId: SELF_RUNNER.id, runnerName: SELF_RUNNER.name, runnerIcon: SELF_RUNNER.icon, ...fields,
    };
    if (!schedule.paused && !schedule.finishedAt) schedule.nextRunAt = when.runs[0];
    schedules.push(schedule);
    return schedule;
  };
  if (threads.has('demo_release_notes')) {
    make({ id: 'sc_demo_prs', title: 'Merged PRs into the notes', text: 'List the PRs merged since yesterday and add any that matter to the 0.4 notes.',
      cron: '0 9 * * 1-5', threadId: 'demo_release_notes', runs: 4, lastRun: { at: ago(60 * 5), outcome: 'sent', threadId: 'demo_release_notes' } });
  }
  if (threads.has('demo_ci_slow')) {
    make({ id: 'sc_demo_ci', title: 'Check the CI run again', text: 'Check whether the cache change made the CI build faster.',
      at: new Date(now + 40 * 60_000).toISOString(), threadId: 'demo_ci_slow', createdBy: 'demo_ci_slow' });
  }
  make({ id: 'sc_demo_deps', title: 'Weekly dependency check', text: 'Look for outdated npm and Swift packages in ~/code and list the ones worth updating.',
    cron: '0 10 * * 1', cwd: defaults.cwd, accountId: defaults.accountId, permissionMode: 'full', runs: 6,
    lastRun: { at: ago(60 * 24 * 6), outcome: 'skipped', note: 'the last thread it started was still running' } });
  // A schedule that starts a new thread each time, and the thread it
  // started last, so the sidebar and header show a scheduled thread.
  if (threads.has('demo_invoice_export')) {
    make({ id: 'sc_demo_invoices', title: 'Quarterly invoice export', text: 'Export last quarter\'s invoices as CSV for the accountant.',
      cron: '0 8 1 1,4,7,10 *', cwd: defaults.cwd, accountId: defaults.accountId, permissionMode: 'full', runs: 3,
      lastRun: { at: ago(60 * 26), outcome: 'sent', threadId: 'demo_invoice_export' } });
    threads.get('demo_invoice_export').summary.schedule = { id: 'sc_demo_invoices', title: 'Quarterly invoice export' };
  }
  // Two on mac-mini, the other Mac: one in a folder there, and one whose Run
  // now is waiting for mac-mini to hear about it.
  make({ id: 'sc_demo_mini_photos', title: 'Photo library check', text: 'Check the photo library on the external drive for files that failed to import.',
    cron: '30 6 * * *', cwd: '/Volumes/Media/Photos', permissionMode: 'full', runs: 12,
    runnerId: 'runner_mini', runnerName: 'mac-mini', runnerIcon: 'macmini', lastRun: { at: ago(60 * 8), outcome: 'sent' } });
  make({ id: 'sc_demo_mini_disk', title: 'Disk space report', text: 'Say how much space is left on each drive and what grew most this week.',
    cron: '0 8 * * 1', permissionMode: 'full', runs: 2, runnerId: 'runner_mini', runnerName: 'mac-mini', runnerIcon: 'macmini', runRequestedAt: ago(2) });
  make({ id: 'sc_demo_backup', title: 'Nightly backup report', text: 'Summarise last night\'s Backblaze log and say if anything failed.',
    cron: '0 2 * * *', cwd: '/Users/alex/dev/old-backups', accountId: defaults.accountId, paused: true, runs: 21,
    lastRun: { at: ago(60 * 30), outcome: 'failed', note: 'the folder /Users/alex/dev/old-backups is gone' } });
  // A one-off that has run, under Done in the Scheduled list.
  make({ id: 'sc_demo_renewal', title: 'Check the domain renewal went through', text: 'Look for the renewal receipt in the inbox and say if it charged the right card.',
    at: ago(60 * 20), cwd: defaults.cwd, accountId: defaults.accountId, permissionMode: 'full', runs: 1, finishedAt: ago(60 * 20),
    lastRun: { at: ago(60 * 20), outcome: 'sent' } });

  // What a schedule's message looks like once sent: at the end of the
  // release notes thread, without moving it in the sidebar.
  const t = threads.get('demo_release_notes');
  if (t) {
    let seq = t.summary.lastSeq;
    const ts = t.events.at(-1)?.ts ?? ago(5);
    const push = (fields) => t.events.push({ seq: ++seq, ts, threadId: t.summary.id, turnId: 'turn_sched', ...fields });
    push({ type: 'user.message', origin: 'schedule', scheduleId: 'sc_demo_prs', images: [],
      text: '[Scheduled: "Merged PRs into the notes", Weekdays at 9:00]\nList the PRs merged since yesterday and add any that matter to the 0.4 notes.' });
    push({ type: 'turn.started' });
    push({ type: 'assistant.text', itemId: 'm_sched', text: 'Two PRs merged since yesterday: **#212** (faster thread switching) and **#214** (fix for pasted images). I added both under *Improvements*.' });
    push({ type: 'turn.completed', outcome: 'completed', durationMs: 8400, costUsd: 0.02 });
    t.summary.lastSeq = seq;
    t.summary.lastSeenSeq = seq;
  }
}

// ---------------------------------------------------------------- project tasks

const taskComments = [];
function listTaskActivity(p) {
  const threadId = 'demo_sqlite_vs_files';
  const base = { threadId, taskId: 't_demo0006', by: 'agent', provider: 'claude', model: 'claude-opus-5-5', createdAt: threads.get(threadId)?.events.at(-1)?.ts ?? iso() };
  const items = [
    { ...base, id: 'comparison', kind: 'created', body: 'Created Compare SQLite and plain files' },
    { ...base, id: 'details', kind: 'updated', body: 'Changed description · Changed links' },
    { ...base, id: 'started', kind: 'updated', body: 'To do → In progress' },
    { ...base, id: 'finished', kind: 'updated', body: 'In progress → Done' },
    { ...base, id: 'reopened', kind: 'updated', body: 'Done → To do' },
    { ...base, id: 'files', kind: 'comment', body: 'Plain files keep one thread per file and are easier to inspect.' },
    ...taskComments,
  ];
  return { items: items.filter((item) => p.taskId ? item.taskId === p.taskId : item.threadId === p.threadId) };
}

// tasks.parseView (docs/protocol/task-workspace.md, "Saved views (desktop)"):
// a few fixed sentences in place of the runner's model, so specs know what
// comes back. Anything else reads as nothing, with the reason the runner
// gives then.
const PARSED_VIEWS = {
  'high priority with no due date': { view: { name: 'High, no date', filter: { all: [
    { field: 'priority', op: 'is', values: ['high'] },
    { field: 'due', op: 'is', values: ['none'] },
  ] } }, unused: [] },
  'backlog chores due by friday': { view: { name: 'Backlog chores', filter: { all: [
    { field: 'list', op: 'is', values: ['Backlog'] },
    { field: 'kind', op: 'is', values: ['chore'] },
  ] } }, unused: ['due by friday'] },
  'everything by project': { view: { name: 'By project', filter: { all: [] }, group: 'project' }, unused: [] },
};
// Parts a sentence joined by " or " can be made of, for an or-group.
const VIEW_PARTS = {
  'in the backlog': { field: 'list', value: 'Backlog' },
  'due today': { field: 'due', value: 'today' },
  'overdue': { field: 'due', value: 'overdue' },
  'urgent': { field: 'priority', value: 'urgent' },
  'high priority': { field: 'priority', value: 'high' },
};
// "in the backlog or due today": parts on one field are one clause, and
// two fields or more make a group, `{ any: [...] }`. Null when a part
// isn't known.
function parseOrView(said) {
  const parts = said.split(' or ').map((p) => VIEW_PARTS[p.trim()]);
  if (parts.length < 2 || parts.some((p) => !p)) return null;
  const clauses = [];
  for (const { field, value } of parts) {
    const same = clauses.find((c) => c.field === field);
    if (same) same.values.push(value);
    else clauses.push({ field, op: 'is', values: [value] });
  }
  const filter = { all: clauses.length > 1 ? [{ any: clauses }] : clauses };
  return { view: { name: said.charAt(0).toUpperCase() + said.slice(1), filter }, unused: [] };
}
// With `current`, a change to that view: a few fixed sentences, each
// answered with the whole view after it and `changed: true`, read or not.
// "old runner" answers as a runner from before changes did, with no
// `changed`, so a spec can see the app refuse it; "runner from before
// dates" refuses the view itself.
const VIEW_CHANGES = {
  // "also X": another choice beside the first condition.
  'also anything urgent': (filter) => addChoice(filter, { field: 'priority', op: 'is', values: ['urgent'] }),
  'not in the backlog': (filter) => filter.all.push({ field: 'list', op: 'isNot', values: ['Backlog'] }),
  'only ones with no due date': (filter) => filter.all.push({ field: 'due', op: 'is', values: ['none'] }),
};
function addChoice(filter, clause) {
  const first = filter.all[0];
  if (!first) filter.all.push(clause);
  else if (first.any) first.any.push(clause);
  else filter.all[0] = { any: [first, clause] };
}
function changeView(said, current) {
  const f = current && typeof current === 'object' ? current.filter : undefined;
  if (!f || typeof f !== 'object' || !(Array.isArray(f.all) || Array.isArray(f.any))) {
    throw rpcError(-32602, 'current must be a view: { name, filter: { all: [...] } or { any: [...] } }.');
  }
  const [key, unused] = said.endsWith(' by friday') ? [said.slice(0, -' by friday'.length), ['by friday']] : [said, []];
  if (key === 'old runner') return PARSED_VIEWS['high priority with no due date'];
  // As a runner from before the date ops refuses a view that has one.
  if (key === 'runner from before dates') throw rpcError(-32602, 'current.filter.all[0] is not a clause or group a view can hold.');
  const change = VIEW_CHANGES[key];
  if (!change) return { unused: [], reason: 'Nothing in that could be read as a change.', changed: true };
  const view = structuredClone({ name: current.name, filter: current.filter, sort: current.sort, group: current.group });
  // An "or" view: the change applies to the whole of it, as one group beside the new condition.
  if (Array.isArray(view.filter.any) && view.filter.any.length) view.filter = { all: [{ any: view.filter.any }] };
  if (!Array.isArray(view.filter.all)) view.filter.all = [];
  change(view.filter);
  return { view, unused, changed: true };
}
let lastParseView = null;
function parseView(text, current) {
  const said = typeof text === 'string' ? text.trim() : '';
  if (!said || said.length > 500) throw rpcError(-32602, 'Say what the view shows, in 1 to 500 characters.');
  const key = said.toLowerCase().replace(/[.!?]+$/, '');
  lastParseView = { text: said, current: current ?? null };
  if (current !== undefined) return structuredClone(changeView(key, current));
  const known = PARSED_VIEWS[key] ?? parseOrView(key);
  return known ? structuredClone(known) : { unused: [], reason: 'Nothing in that could be read as a filter.' };
}

// tasks.ask (docs/protocol/task-workspace.md, "Asking the librarian about a
// task"): a few fixed sentences in place of the runner's model. "put this in
// ideas" is done at once, "is this a duplicate" answers with a button, and
// anything else is only answered. one ending "no room" is refused as a runner with no
// allowance left refuses.
function askLibrarian(p) {
  const task = tasksOf().find((t) => t.id === p.taskId);
  if (!task) return { reason: "That task isn't here any more." };
  const said = String(p.text ?? '').trim().toLowerCase().replace(/[.!?]+$/, '');
  const chip = (t) => `[#${t.number} ${t.title}](task:${t.id})`;
  const change = (t, set) => ({ taskId: t.id, set, was: Object.fromEntries(Object.keys(set).map((k) => [k, t[k] ?? null])) });
  if (said.endsWith('no room')) return { reason: 'The librarian has no room right now. Try again in a while.' };
  if (said === 'put this in ideas') {
    const { undo } = applyTaskChanges([change(task, { list: 'Ideas' })]);
    return { say: 'Done. This is in Ideas now.', undo };
  }
  if (said === 'is this a duplicate') {
    const other = tasksOf(task.projectId).find((t) => t.id !== task.id && t.state === 'waiting');
    if (!other) return { say: 'No, nothing else open is the same.' };
    return {
      say: `It looks like the same thing as ${chip(other)}, which has been waiting longer.`,
      offers: [{ label: `Merge #${other.number} into this`, done: `Merged. ${chip(other)} is closed, and what was on it is on this one.`, changes: [change(other, { state: 'dropped' })] }],
    };
  }
  return { say: `You asked: ${p.text.trim()} (${(p.turns ?? []).length} earlier)` };
}
// tasks.apply: all or none, each field only if it's still what it was.
function applyTaskChanges(changes) {
  const undo = [];
  const pairs = changes.map((c) => [c, tasksOf().find((t) => t.id === c.taskId)]);
  for (const [c, t] of pairs) {
    if (!t) throw rpcError(-32602, `No task ${c.taskId}.`);
    for (const [k, was] of Object.entries(c.was)) {
      if (JSON.stringify(t[k] ?? null) !== JSON.stringify(was)) throw rpcError(-32000, `Task #${t.number} changed meanwhile.`);
    }
  }
  for (const [c, t] of pairs) {
    undo.unshift({ taskId: t.id, set: c.was, was: c.set });
    for (const [k, v] of Object.entries(c.set)) {
      if (v === null) delete t[k];
      else t[k] = v;
    }
    t.rev += 1;
    t.updatedAt = iso();
    if (c.set.state) t.closedAt = c.set.state === 'done' || c.set.state === 'dropped' ? iso() : undefined;
  }
  for (const projectId of new Set(pairs.map(([, t]) => t.projectId))) broadcast('tasks.updated', { projectId, tasks: tasksOf(projectId) });
  return { tasks: pairs.map(([, t]) => t), undo };
}

let projectTasks;
function demoTasks() {
  const t = (n, title, state, extra = {}) => ({
    id: `t_demo${String(n).padStart(4, '0')}`, number: n, projectId: 'p_3b1d9e20', type: 'task', title, state,
    // Added an hour apart, the highest number last, so newest-first has an order to show.
    threadIds: [], order: n, by: 'agent', rev: 1, createdAt: iso((n - 10) * 3600000), updatedAt: iso(), ...extra,
  });
  // A local date `days` from today, as the New task box saves one, for the
  // Tasks button's badge (overdue and due today).
  const day = (days) => {
    const d = new Date(Date.now() + days * 86400000);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  return [
    t(1, 'Pick a sidebar layout for tasks', 'todo', { type: 'question', by: 'librarian', list: 'Milestone 1', priority: 'high', options: [{ label: 'A' }, { label: 'B' }] }),
    t(2, 'Make uploads resume after a crash', 'doing', { list: 'Milestone 1', priority: 'high', kind: 'feature', details: 'Resume chunked uploads from the last acknowledged byte offset.', links: [{ title: 'Upload spec', url: 'https://example.com/upload-spec' }], threadIds: ['demo_upload_resume'] }),
    t(3, 'Resume from the last good chunk', 'done', { parentId: 't_demo0002', list: 'Milestone 1', closedAt: iso() }),
    t(4, 'Retry with backoff', 'todo', { parentId: 't_demo0002', list: 'Milestone 1', kind: 'bug', due: day(-1) }),
    t(5, 'Relay keys', 'waiting', { list: 'Backlog', priority: 'medium', kind: 'chore', owner: { kind: 'person', name: 'Wayne' } }),
    t(6, 'Compare SQLite and plain files', 'todo', { list: 'Backlog', priority: 'low', threadIds: ['demo_sqlite_vs_files'], due: day(0) }),
    t(7, 'Ship the release notes', 'done', { list: 'Milestone 1', closedAt: iso() }),
    ...(process.env.TB_MOCK_TASK_READY === '1' ? [
      t(8, 'Verify the watcher after Bruce switches hosts', 'todo', { threadIds: ['demo_sqlite_vs_files'], ready: { id: 'example-report', why: 'The migration thread confirmed the switch.', expiresAt: Date.now() + 3600000 } }),
      t(9, 'Message the tea room when on the bus', 'todo', { list: 'Backlog', ready: { id: 'example-chat', why: 'You mentioned you’re on the bus.', inlineThreadId: 'demo_sqlite_vs_files', expiresAt: Date.now() + 3600000 } }),
    ] : []),
  ];
}
// The Close rows on the done card of a thread the user archived: they go,
// and a task they didn't tick stays open, shelved, so Tasks still says an
// agent finished it.
function forgetTaskRowsWith(threadId) {
  const projects = new Set();
  for (const task of tasksOf()) {
    if (task.closing?.threadId !== threadId || task.closing.shelved) continue;
    if (task.closing.on || task.state === 'done' || task.state === 'dropped') delete task.closing;
    else task.closing = { threadId, on: false, shelved: true };
    projects.add(task.projectId);
  }
  for (const projectId of projects) broadcast('tasks.updated', { projectId, tasks: tasksOf(projectId) });
}
function tasksOf(projectId) {
  projectTasks ??= demoTasks();
  return projectTasks.filter((x) => !projectId || x.projectId === projectId);
}
// TB_MOCK_TASKS_OFF: the projectTasks experiment off, as a runner with it
// off answers (no list, and changes refused).
function taskRequest(method, p) {
  projectTasks ??= demoTasks();
  if (method === 'tasks.activity') {
    if (!process.env.TB_MOCK_TASK_WORKSPACE || process.env.TB_MOCK_TASKS_OFF) throw rpcError(-32602, 'Tasks is off here.');
    return listTaskActivity(p);
  }
  if (process.env.TB_MOCK_TASKS_OFF) {
    if (method === 'tasks.list') return { on: false, tasks: [] };
    throw rpcError(-32602, 'Project tasks are an experiment that is off here.');
  }
  const workspace = process.env.TB_MOCK_TASK_WORKSPACE === '1';
  if (method === 'tasks.list') return { on: true, workspace, tasks: tasksOf(p.projectId) };
  if (method === 'tasks.parseView') {
    if (!workspace) throw rpcError(-32601, 'Unknown method tasks.parseView');
    return parseView(p.text, p.current);
  }
  if (['tasks.askWarm', 'tasks.ask', 'tasks.apply'].includes(method)) {
    if (!workspace) throw rpcError(-32601, `Unknown method ${method}`);
    if (method === 'tasks.askWarm') return {};
    if (method === 'tasks.ask') return askLibrarian(p);
    return applyTaskChanges(p.changes);
  }
  // Gone for good, with everything under it (project-tasks-store.ts remove).
  if (method === 'tasks.delete') {
    const top = projectTasks.find((x) => x.id === p.taskId);
    if (!top) throw rpcError(-32602, `No task ${p.taskId}.`);
    const gone = new Set([top.id]);
    for (let grew = true; grew;) {
      grew = false;
      for (const x of projectTasks) if (x.parentId && gone.has(x.parentId) && !gone.has(x.id)) grew = gone.add(x.id) && true;
    }
    projectTasks = projectTasks.filter((x) => !gone.has(x.id));
    broadcast('tasks.updated', { projectId: top.projectId, tasks: tasksOf(top.projectId) });
    return { deleted: [...gone] };
  }
  let task;
  if (method === 'tasks.create') {
    if (workspace) p = { ...p, projectId: p.projectId ?? p.projectIds?.[0] ?? 'unfiled' };
    if (!workspace || p.projectId !== 'unfiled') needProject(p.projectId);
    const n = Math.max(0, ...tasksOf(p.projectId).map((x) => x.number)) + 1;
    task = { id: 't_' + crypto.randomBytes(5).toString('hex'), number: n, projectId: p.projectId, type: p.type ?? 'task', title: String(p.title ?? '').trim(), state: p.state ?? 'todo', threadIds: typeof p.threadId === 'string' && p.threadId ? [p.threadId] : [], order: n, by: 'you', rev: 1, createdAt: iso(), updatedAt: iso() };
    // autoTitle and autoFields are kept so a spec can see what was left on
    // automatic; the real runner fills those in the background instead
    // (task-autofill.ts).
    for (const key of ['owner', 'parentId', 'details', 'due', 'list', 'priority', 'kind', 'links', 'projectIds', 'tags', 'offer', 'autoTitle', 'autoFields']) {
      if (p[key] !== undefined && p[key] !== null) task[key] = p[key];
    }
    if (!task.title) throw rpcError(-32602, 'A task needs a title.');
    projectTasks.push(task);
  } else {
    task = projectTasks.find((x) => x.id === p.taskId);
    if (!task) throw rpcError(-32602, `No task ${p.taskId}.`);
    if (p.dismissReady && p.dismissReady === task.ready?.id) {
      delete task.ready;
      broadcast('tasks.updated', { projectId: task.projectId, tasks: tasksOf(task.projectId) });
      return { task };
    }
    if (typeof p.closing === 'boolean') {
      // Like the runner: a tick closes the task there and then, and an
      // untick opens it again as it was.
      if (!task.closing) throw rpcError(-32602, "That task isn't waiting on a thread's done card.");
      if (task.closing.on !== p.closing) {
        const { threadId, was } = task.closing;
        if (p.closing) {
          task.closing = { threadId, on: true, was: task.state };
          Object.assign(task, { state: 'done', closedAt: iso(), updatedAt: iso(), rev: task.rev + 1 });
        } else {
          task.closing = { threadId, on: false };
          Object.assign(task, { state: was ?? 'todo', updatedAt: iso(), rev: task.rev + 1 });
          delete task.closedAt;
        }
      }
      broadcast('tasks.updated', { projectId: task.projectId, tasks: tasksOf(task.projectId) });
      return { task };
    }
    if (p.state) {
      delete task.ready;
      delete task.closing;
    }
    if (p.rev !== undefined && p.rev !== task.rev) throw rpcError(-32000, `Task #${task.number} changed meanwhile. Load it again.`);
    for (const key of ['title', 'type', 'state', 'owner', 'parentId', 'details', 'answer', 'due', 'list', 'priority', 'kind', 'links', 'projectIds', 'tags']) {
      if (p[key] === null) delete task[key];
      else if (p[key] !== undefined) task[key] = p[key];
    }
    if (typeof p.addThread === 'string' && p.addThread && !task.threadIds.includes(p.addThread)) {
      task.threadIds.push(p.addThread);
    }
    if (workspace && p.removeThread) task.threadIds = task.threadIds.filter((id) => id !== p.removeThread);
    if (p.state) task.closedAt = p.state === 'done' || p.state === 'dropped' ? iso() : undefined;
    task.rev += 1;
    task.updatedAt = iso();
  }
  if (p.comment) taskComments.push({ id: crypto.randomUUID(), taskId: task.id, body: p.comment, createdAt: task.updatedAt, by: 'you', kind: 'comment' });
  broadcast('tasks.updated', { projectId: task.projectId, tasks: tasksOf(task.projectId) });
  return { task };
}

// ---------------------------------------------------------------- projects

function projectRequest(method, p) {
  switch (method) {
    case 'projects.list':
      return { projects: listedProjects(p.archived === true) };
    case 'projects.get': {
      const project = needProject(p.projectId);
      return { project: projectView(project), threadIds: newestFirst(membersOf(project.id)).map((s) => s.id) };
    }
    case 'projects.create': {
      const title = String(p.title ?? '').trim();
      if (!title) throw rpcError(-32602, 'title is required');
      const project = {
        id: 'p_' + crypto.randomBytes(4).toString('hex'), title, folders: p.folders ?? [], goals: p.goals ?? '', state: p.state ?? '',
        notes: p.notes ?? '', links: p.links ?? [], createdBy: 'mike', createdAt: iso(), updatedAt: iso(),
      };
      projects.push(project);
      for (const threadId of p.threadIds ?? []) join(need(threadId).summary, project, 'mike', true);
      broadcastProjects();
      return { project: projectView(project) };
    }
    case 'projects.update': {
      const project = needProject(p.projectId);
      for (const [key, value] of Object.entries(p.ifUnchanged ?? {})) {
        if (project[key] !== value) throw rpcError(-32602, 'The project changed while you were editing. Your text has not been saved.');
      }
      for (const key of ['title', 'folders', 'goals', 'notes', 'links']) if (p[key] !== undefined) project[key] = p[key];
      if (p.state !== undefined) { project.state = p.state; project.stateUpdatedAt = iso(); }
      if (p.archived !== undefined) project.archived = Boolean(p.archived) || undefined;
      project.updatedAt = iso();
      if (p.title !== undefined) for (const s of membersOf(project.id)) { renameIn(s, project); broadcastSummary(s.id); }
      broadcastProjects();
      return { project: projectView(project) };
    }
    case 'projects.setIcon': {
      const project = needProject(p.projectId);
      if (p.path) project.icon = { image: { path: p.path, mediaType: 'image/png' }, from: p.path, by: 'mike', updatedAt: iso() };
      else if (p.symbol) project.icon = { symbol: p.symbol, by: 'mike', updatedAt: iso() };
      else delete project.icon;
      broadcastProjects();
      return { project: projectView(project) };
    }
    case 'projects.merge': {
      const from = needProject(p.projectId);
      const into = needProject(p.intoId);
      if (from === into) throw rpcError(-32602, 'a project can\'t be merged into itself');
      into.folders = [...new Set([...into.folders, ...from.folders])];
      if (from.notes) into.notes = [into.notes, `## From ${from.title}\n\n${from.notes}`].filter(Boolean).join('\n\n');
      into.updatedAt = iso();
      for (const s of membersOf(from.id)) {
        const was = s.projects.find((x) => x.id === from.id);
        s.projects = s.projects.filter((x) => x.id !== from.id);
        if (!s.projects.some((x) => x.id === into.id)) join(s, into, was.by, was.pinned);
        if (!s.projects.length) delete s.projects;
        broadcastSummary(s.id);
      }
      projects = projects.filter((x) => x !== from);
      broadcastProjects();
      return { project: projectView(into) };
    }
    case 'projects.delete': {
      const project = needProject(p.projectId);
      for (const s of membersOf(project.id)) {
        s.projects = s.projects.filter((x) => x.id !== project.id);
        if (!s.projects.length) delete s.projects;
        broadcastSummary(s.id);
      }
      projects = projects.filter((x) => x !== project);
      broadcastProjects();
      return {};
    }
    case 'threads.setProjects': {
      const s = need(p.threadId).summary;
      for (const id of p.add ?? []) {
        const project = needProject(id);
        const already = s.projects?.find((x) => x.id === id);
        // Added by hand: pinned, and Mike's from then on.
        if (already) Object.assign(already, { pinned: true });
        else join(s, project, 'mike', true);
      }
      for (const id of p.remove ?? []) {
        needProject(id);
        s.projects = (s.projects ?? []).filter((x) => x.id !== id);
        if (!s.projects.length) delete s.projects;
      }
      s.updatedAt = iso();
      broadcastSummary(s.id);
      broadcastProjects();
      return { thread: s };
    }
    case 'librarian.status':
      return { librarian };
    case 'librarian.run': {
      const due = new Date(Date.now() + 10_000).toISOString();
      const ids = p.threadId ? [need(p.threadId).summary.id]
        : newestFirst([...threads.values()].filter((t) => !t.runnerId).map((t) => t.summary).filter((s) => !s.projects?.length && !s.archivedAt)).map((s) => s.id);
      for (const id of ids) {
        if (librarian.current?.threadId === id || librarian.queue.some((j) => j.threadId === id)) continue;
        librarian.queue.push({ threadId: id, threadTitle: threads.get(id).summary.title, reason: 'asked', why: 'Asked for', dueAt: due });
      }
      librarian.queue.sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt));
      broadcastLibrarian();
      return { librarian };
    }
    case 'librarian.update':
      if (p.paused !== undefined) {
        librarian.paused = Boolean(p.paused);
        // A paused librarian finishes nothing new: what was under way goes
        // back to the front of the queue.
        if (librarian.paused && librarian.current) {
          const { startedAt: _s, ...job } = librarian.current;
          librarian.queue.unshift(job);
          delete librarian.current;
        }
        librarian.state = librarian.paused ? 'paused' : librarian.queue.length ? 'working' : 'idle';
        if (!librarian.paused && librarian.queue.length && !librarian.current) {
          librarian.current = { ...librarian.queue.shift(), startedAt: iso() };
        }
      }
      broadcastLibrarian();
      return { librarian };
  }
}

/** A project as the protocol sends it: with its thread count and newest activity. */
function projectView(project) {
  const members = membersOf(project.id);
  const newest = Math.max(...members.map((s) => Date.parse(s.lastActivityAt)));
  return { ...project, threadCount: members.length, ...(Number.isFinite(newest) ? { lastActivityAt: new Date(newest).toISOString() } : {}) };
}

function listedProjects(archived) {
  const list = projects.filter((x) => archived || !x.archived).map(projectView);
  return list.sort((a, b) => Date.parse(b.lastActivityAt ?? b.updatedAt) - Date.parse(a.lastActivityAt ?? a.updatedAt));
}

function membersOf(projectId) {
  return [...threads.values()].map((t) => t.summary).filter((s) => s.projects?.some((x) => x.id === projectId));
}

/** Made-up patches, panels, actions and hooks of a real summary's size. */
function perfExtras(project, i) {
  const slug = project.title.toLowerCase().replace(/ /g, '-');
  const file = (id) => `/Users/alex/code/${slug}/.threadbear/patches/${id}.ts`;
  return {
    keywords: `${slug} task ${i + 1} build release fix tidy`,
    patches: [
      { id: 'convex', source: 'builtin' },
      { id: 'store', source: 'project', file: file('store'), icon: 'pawprint', liveError: 'node scripts/status.mjs failed (exit 1): "links" was not found' },
      { id: 'checks', source: 'project', file: file('checks'), icon: 'pawprint' },
      { id: 'worktree', source: 'builtin' },
    ],
    panels: [
      { id: 'convex.dashboard', title: 'Convex', kind: 'url', url: 'https://dashboard.convex.dev', icon: 'cylinder.split.1x2', patch: 'convex', note: 'No deployment in .env.local yet' },
      { id: 'checks.worktrees', title: 'Worktrees', kind: 'list', patch: 'checks', icon: 'arrow.triangle.branch' },
      { id: 'store.status', title: 'Store status', kind: 'url', url: `https://example.com/${slug}/status`, icon: 'app.badge', patch: 'store', summary: 'Waiting for review since Tuesday' },
    ],
    actions: [
      { id: 'store.website', title: 'Website', kind: 'url', patch: 'store', url: `https://example.com/${slug}/`, icon: 'safari' },
      { id: 'store.console', title: 'Console', kind: 'url', patch: 'store', url: `https://example.com/${slug}/console/distribution`, icon: 'app.badge' },
      { id: 'store.errors', title: 'Errors', kind: 'url', patch: 'store', url: `https://example.com/${slug}/issues/?project=${1000 + i}`, icon: 'exclamationmark.triangle' },
      { id: 'worktree.land', title: 'Land', kind: 'command', command: 'tb land', patch: 'worktree', icon: 'arrow.down.to.line' },
    ],
    hooks: [{ id: 'checks.typecheck', title: 'Typecheck', on: 'turn.end', command: 'npx tsc --noEmit -p .', tell: 'failures', patch: 'checks', edited: 'src/**/*.ts' }],
    startedBy: { kind: 'thread', threadId: `th_perf_${i + 1}`, title: `${project.title} task ${i + 2}` },
  };
}

function addPerfProjects(count) {
  const now = Date.now();
  const ago = (minutes) => new Date(now - minutes * 60_000).toISOString();
  const base = ['Garden planner', 'Walkies HQ', 'Recipe box', 'Bird log', 'Bike routes', 'Tutorial videos', 'Club site', 'Budget sheet'];
  const names = Array.from({ length: 80 }, (_, i) => `${base[i % base.length]}${i < base.length ? '' : ` ${Math.floor(i / base.length) + 1}`}`);
  const picture = fileURLToPath(new URL('../shared/icons/threadbear.png', import.meta.url));
  const made = names.map((title, i) => ({
    id: `p_perf_${i}`, title, folders: [`/Users/alex/code/${title.toLowerCase().replace(/ /g, '-')}`],
    goals: `Keep ${title} moving.`, state: `${title} is in progress; a few threads are waiting on decisions.`, notes: '', links: [],
    createdBy: 'librarian', createdAt: ago(60 * 24 * 20), updatedAt: ago(i * 7),
    icon: i % 3 === 0 ? { image: { path: picture, mediaType: 'image/png' }, by: 'librarian', updatedAt: ago(60) } : { symbol: 'folder', by: 'librarian', updatedAt: ago(60) },
  }));
  projects.push(...made);
  for (let i = 0; i < count; i++) {
    const id = `th_perf_${i}`;
    const at = ago(i * 17 + 3);
    const project = made[i % made.length];
    // About 3% open (the newest), a third of those asking.
    const open = i < Math.ceil(count * 0.03);
    const asking = open && i % 3 === 0;
    const asks = asking ? [{ action: `Ship change ${i} now, or wait for the next release?`, why: 'Both are fine; it only changes when people see it.',
      options: ['Ship it now', 'Wait'], optionNotes: ['Goes out tonight', 'Next Monday'], suggested: 0 }] : undefined;
    const summary = {
      id, title: `${project.title} task ${i + 1}`, cwd: project.folders[0], accountId: 'claude-main', provider: 'claude',
      permissionMode: 'full', status: 'idle', live: false, needsYou: asking, createdAt: at, updatedAt: at, lastActivityAt: at,
      preview: `Worked on ${project.title} task ${i + 1}.`, lastSeq: 2, lastSeenSeq: asking ? 1 : 2,
      recap: `Moves ${project.title} task ${i + 1} along.\n- Halfway there`,
      ...(open ? {} : { archivedAt: at }),
      ...(asking ? { needs: 'you', asks, asksSeq: 2 } : {}),
      // What a real summary carries besides (3.5 KB each on Mike's install,
      // 13 Nov): its folder's patches, panels, actions and hooks. The app
      // copies summaries about as it draws, so a light one hides that cost.
      ...perfExtras(project, i),
    };
    join(summary, project, 'librarian', false, at);
    if (i % 13 === 0) join(summary, made[(i + 1) % made.length], 'agent', false, at);
    const events = [
      { seq: 1, ts: at, threadId: id, turnId: 't0', type: 'user.message', text: `Do ${project.title} task ${i + 1}`, images: [] },
      { seq: 2, ts: at, threadId: id, turnId: 't0', type: 'turn.completed', outcome: 'completed', durationMs: 4000, ...(asking ? { needs: 'you', asks } : { needs: 'nothing' }) },
    ];
    threads.set(id, { summary, events, inProgress: new Map(), timers: [] });
  }
}

/**
 * TB_MOCK_NESTED: "GPUI Port Coordinator" and the threads it started
 * (docs/protocol/threads.md, "Nested threads"): one waiting on Mike with a question,
 * four working, one idle, two archived, one moved out from under it
 * (`detached`), and one started by a nested thread, which nests under the
 * coordinator too. All in the Threadbear project when it's there.
 */
function addDemoNested() {
  const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
  const tb = projects.find((p) => p.title === 'Threadbear');
  const cwd = '/Users/mike/dev/me/threadbear';
  const make = (id, title, minutes, status, { answer, needs, ask, startedBy, archived, detached, unread } = {}) => {
    const summary = {
      id, title, cwd, accountId: 'claude-main', provider: 'claude', model: 'claude-opus-5-5', permissionMode: 'full',
      status, live: status !== 'idle', needsYou: needs === 'you', createdAt: ago(minutes + 60), updatedAt: ago(minutes), lastActivityAt: ago(minutes),
      preview: answer ? safeSlice(answer.replace(/\s+/g, ' '), 0, 140) : '', lastSeq: 0, lastSeenSeq: 0,
      ...(needs ? { needs } : {}), ...(startedBy ? { startedBy } : {}), ...(archived ? { archivedAt: ago(archived), archivedBy: 'agent' } : {}),
      ...(detached ? { detached: true } : {}),
    };
    if (needs === 'you' && ask) summary.asks = [{ action: ask }];
    const events = [];
    const push = (fields, turnId) => events.push({ seq: events.length + 1, ts: ago(minutes), threadId: id, ...(turnId ? { turnId } : {}), ...fields });
    const turnId = `${id}_t0`;
    push({ type: 'user.message', text: `Take this on: ${title}.`, images: [] }, turnId);
    push({ type: 'turn.started' }, turnId);
    if (answer) {
      push({ type: 'assistant.text', itemId: `${id}_m0`, text: answer }, turnId);
      push({ type: 'turn.completed', outcome: 'completed', durationMs: 42_000, ...(needs ? { needs } : {}), ...(summary.asks ? { asks: summary.asks } : {}) }, turnId);
    }
    summary.lastSeq = events.length;
    summary.lastSeenSeq = unread ? Math.max(0, events.length - 2) : events.length;
    if (tb) join(summary, tb, 'agent', false, ago(minutes));
    threads.set(id, { summary, events, inProgress: new Map(), timers: [] });
    return summary;
  };
  const boss = make('nest_coordinator', 'GPUI Port Coordinator', 1, 'idle', {
    answer: 'Six threads are on the port. The Browser pane has a question for you; the rest are landing in turn.', needs: 'nothing',
  });
  const by = (why) => ({ kind: 'thread', label: 'Agent', threadId: boss.id, threadTitle: boss.title, why });
  make('nest_browser', 'GPUI: the Browser pane and sign-in handoff', 2, 'idle', {
    answer: 'The pane works. One thing to decide before I land it.\n\nShould the sign-in window come in front of yours?',
    needs: 'you', ask: 'Should the sign-in window come in front of yours?', startedBy: by('building the Browser pane'), unread: true,
  });
  make('nest_swift_point', 'Swift app: point people to the GPUI app', 4, 'running', { startedBy: by('Landing, 4th in the queue') });
  make('nest_open_anything', 'GPUI: land Open Anything (\u2318K)', 9, 'running', { startedBy: by('Landing, 6th in the queue') });
  make('nest_carry_swift', "Carry people's own Swift changes over", 3, 'running', { startedBy: by('Landing, 7th in the queue') });
  make('nest_pane_sections', 'GPUI: two pane sections side by side', 12, 'running', { startedBy: by('Landing, 9th in the queue') });
  make('nest_heic', 'GPUI: pictures from screenshots and HEIC', 40, 'idle', {
    answer: 'Screenshots and HEIC pictures now paste as pictures. Landed as 4c1e2a9.', needs: 'nothing', startedBy: by('landed, pictures paste from HEIC'),
  });
  // Started by one of the coordinator's threads: under the coordinator too.
  make('nest_heic_tests', 'HEIC: a test picture for each phone', 15, 'running', {
    startedBy: { kind: 'thread', label: 'Agent', threadId: 'nest_heic', threadTitle: 'GPUI: pictures from screenshots and HEIC', why: 'making test pictures' },
  });
  make('nest_done_menus', 'GPUI: window menu shortcuts', 60 * 5, 'idle', { answer: 'Landed.', needs: 'nothing', startedBy: by('landed'), archived: 60 * 4 });
  make('nest_done_tips', 'GPUI: tooltips on every control', 60 * 7, 'idle', { answer: 'Landed.', needs: 'nothing', startedBy: by('landed'), archived: 60 * 6 });
  // Moved out from under it: a row of its own, and Put Back Under in its menu.
  make('nest_detached', 'Fix the BrowserBear focus bug', 25, 'idle', {
    answer: 'Fixed in BrowserBear: the handoff window now takes focus.', needs: 'nothing', startedBy: by('a tooling fix'), detached: true, unread: true,
  });
}

function join(summary, project, by, pinned, at = iso(), why) {
  summary.projects = [...(summary.projects ?? []), { id: project.id, title: project.title, by, ...(pinned ? { pinned: true } : {}), at, ...(why ? { why } : {}) }];
}

function renameIn(summary, project) {
  for (const x of summary.projects ?? []) if (x.id === project.id) x.title = project.title;
}

function needProject(id) {
  const project = projects.find((x) => x.id === id);
  if (!project) throw rpcError(-32007, 'Project not found');
  return project;
}

function broadcastProjects() {
  broadcast('projects.updated', { projects: listedProjects(true) });
}

function broadcastLibrarian() {
  broadcast('librarian.updated', { librarian });
}

// Three projects over the demo threads: one thread in two of them, some in
// none, one the librarian has only just put somewhere (unpinned, with the
// transcript's note saying so), and Walkies giving the dark mode thread
// its Convex panel from another folder. The librarian is part way through
// a look with three more queued, and has done eight things today.
function addDemoProjects() {
  const now = Date.now();
  const ago = (minutes) => new Date(now - minutes * 60_000).toISOString();
  const soon = (seconds) => new Date(now + seconds * 1000).toISOString();
  const tb = {
    id: 'p_3b1d9e20', title: 'Threadbear', folders: ['/Users/alex/code/threadbear'],
    goals: 'An agent app: a runner that drives the Claude and Codex CLIs, and a native Mac app over it. Done is when it replaces T3 Code for everyday work.',
    state: 'Projects and the librarian are next: protocol written, runner and app being built in parallel. Settings tabs renamed; release notes for 0.4 drafted.',
    notes: '**Checks**: `./check.sh` runs everything, `--quick` for the runner only.\n\nNever restart the live runner from a thread; merge to main and it follows.\n\nThe protocol is the contract: change `docs/protocol.md` first.',
    links: [{ title: 'Website', url: 'https://threadbear.example.app/' }],
    createdBy: 'librarian', createdByThread: 'demo_release_notes', createdAt: ago(60 * 24 * 9), updatedAt: ago(3), stateUpdatedAt: ago(41),
    // The three kinds of icon: a picture (the app's own), a symbol, and
    // Walkies with none yet, which shows its letter.
    icon: { image: { path: fileURLToPath(new URL('../shared/icons/threadbear.png', import.meta.url)), mediaType: 'image/png' }, from: '/Users/alex/code/threadbear/app/icons/threadbear.png', by: 'librarian', updatedAt: ago(60) },
  };
  const photo = {
    id: 'p_7a2c41f0', title: 'Photo sync', folders: ['/Users/alex/dev/photo-sync'],
    goals: 'Back up the family photo library to B2 without babysitting it: resumable uploads, a nightly report, and builds that don\'t take fifteen minutes.',
    state: 'Uploads resume after a crash in testing; waiting on Alex to pick the chunk size. CI is slow because the lockfile change broke the cache key.',
    notes: '', links: [], createdBy: 'librarian', createdByThread: 'demo_upload_resume', createdAt: ago(60 * 24 * 4), updatedAt: ago(41), stateUpdatedAt: ago(41),
    icon: { symbol: 'photo', by: 'librarian', updatedAt: ago(60) },
  };
  const walkies = {
    id: 'p_c9e8d102', title: 'Walkies', folders: ['/Users/alex/dev/walkies', '/Users/alex/dev/walkies-backend'],
    goals: 'The dog walking app: iOS client and Convex backend. Next milestone is sharing a walk with a friend.',
    state: 'Share button colour being picked; dark mode for the dashboard done and waiting for review.',
    notes: '', createdBy: 'mike', createdAt: ago(60 * 24 * 20), updatedAt: ago(60 * 2),
    // Shown at the top of its threads' Highlights.
    links: [
      { title: 'Live site', url: 'https://walkies.example.app/' },
      { title: 'Admin', url: 'https://walkies.example.app/admin' },
      { title: 'App Store', url: 'https://apps.apple.com/app/walkies/id6700000000' },
    ],
  };
  projects = [tb, photo, walkies];
  // `why` is the librarian's reason, behind the project's ⓘ in Highlights.
  const put = (threadId, project, by, pinned, minutesAgo, why) => {
    const t = threads.get(threadId);
    if (t) join(t.summary, project, by, pinned, ago(minutesAgo), why);
  };
  put('demo_settings_tabs', tb, 'librarian', false, 3, 'Renames the Settings tabs in the Mac app');
  put('demo_sqlite_vs_files', tb, 'agent', true, 60 * 30);
  put('demo_release_notes', tb, 'mike', true, 60 * 24 * 9);
  put('demo_quick_ask_readme', tb, 'librarian', false, 60 * 24 * 6);
  put('demo_ci_slow', photo, 'agent', true, 60 * 3);
  put('demo_ci_slow', tb, 'librarian', false, 60 * 2, 'Mentions the runner\'s check script');
  put('demo_upload_resume', photo, 'librarian', true, 60 * 24 * 4, 'Makes uploads resume after a crash');
  put('demo_build_scripts', photo, 'librarian', false, 60 * 24 * 3);
  put('demo_button_colour', walkies, 'librarian', false, 18, 'Picks the share button colour for Walkies');
  put('demo_dark_mode', walkies, 'mike', true, 60 * 24 * 2);

  // Walkies' backend folder gives the dark mode thread (which is in misc)
  // its Convex panel, and a patch of its own.
  const dark = threads.get('demo_dark_mode');
  if (dark) {
    for (const panel of dark.summary.panels ?? []) if (panel.patch === 'convex') panel.projectId = walkies.id;
    dark.summary.actions = [
      ...(dark.summary.actions ?? []),
      { id: 'walkies.seed-walks', title: 'Seed walks', kind: 'command', command: 'npx convex run seed:walks', patch: 'walkies',
        folder: '/Users/alex/dev/walkies-backend', projectId: walkies.id },
    ];
    dark.summary.patches = [
      { id: 'tools', source: 'project', file: '/Users/alex/code/misc/.threadbear/patches/tools.ts', folder: '/Users/alex/code/misc' },
      { id: 'convex', source: 'builtin', folder: '/Users/alex/dev/walkies-backend', projectId: walkies.id },
      { id: 'walkies', source: 'project', file: '/Users/alex/dev/walkies-backend/.threadbear/patches/walkies.ts', folder: '/Users/alex/dev/walkies-backend', projectId: walkies.id },
    ];
  }

  // The librarian's note in the thread it has just put somewhere.
  const tabs = threads.get('demo_settings_tabs');
  if (tabs) {
    const seq = ++tabs.summary.lastSeq;
    tabs.summary.lastSeenSeq = seq;
    tabs.events.push({ seq, ts: ago(3), threadId: tabs.summary.id, type: 'system.note', text: 'Put in Threadbear' });
  }

  const title = (id) => threads.get(id)?.summary.title ?? id;
  librarian = {
    state: 'working', paused: false,
    current: { threadId: 'demo_landing_pages', threadTitle: title('demo_landing_pages'), reason: 'first-turn', why: 'Its first turn ended', dueAt: ago(0.2), startedAt: ago(0.1) },
    queue: [
      { threadId: 'demo_codex_poster', threadTitle: title('demo_codex_poster'), reason: 'new-folder', why: 'Edited files in ~/dev/meetup-site', dueAt: soon(40) },
      { threadId: 'demo_ci_slow', threadTitle: title('demo_ci_slow'), reason: 'catch-up', why: '4 turns since the last look', dueAt: soon(25 * 60) },
      { threadId: 'demo_upload_resume', threadTitle: title('demo_upload_resume'), reason: 'catch-up', why: '2 turns since the last look', dueAt: soon(52 * 60) },
    ],
    recent: [
      { id: 'l8', at: ago(3), threadId: 'demo_settings_tabs', threadTitle: title('demo_settings_tabs'), reason: 'first-turn', outcome: 'joined', text: 'Put it in Threadbear', projectIds: [tb.id], costUsd: 0.0021 },
      { id: 'l7', at: ago(18), threadId: 'demo_button_colour', threadTitle: title('demo_button_colour'), reason: 'new-folder', outcome: 'joined', text: 'Put it in Walkies', projectIds: [walkies.id], costUsd: 0.0024 },
      { id: 'l6', at: ago(41), threadId: 'demo_ci_slow', threadTitle: title('demo_ci_slow'), reason: 'catch-up', outcome: 'updated', text: 'Photo sync\'s state', projectIds: [photo.id], costUsd: 0.0031 },
      { id: 'l5', at: ago(70), threadId: 'demo_invoice_export', threadTitle: title('demo_invoice_export'), reason: 'first-turn', outcome: 'nothing', text: 'Left it out: a one-off errand', costUsd: 0.0017 },
      { id: 'l4', at: ago(60 * 2), threadId: 'demo_ci_slow', threadTitle: title('demo_ci_slow'), reason: 'new-folder', outcome: 'joined', text: 'Put it in Threadbear too', projectIds: [tb.id], costUsd: 0.0026 },
      { id: 'l3', at: ago(60 * 3), threadId: 'demo_tunnel', threadTitle: title('demo_tunnel'), reason: 'asked', outcome: 'skipped', text: 'Archived before its first look' },
      { id: 'l2', at: ago(60 * 4), threadId: 'demo_sqlite_vs_files', threadTitle: title('demo_sqlite_vs_files'), reason: 'catch-up', outcome: 'updated', text: 'Threadbear\'s state', projectIds: [tb.id], costUsd: 0.0029 },
      { id: 'l1', at: ago(60 * 5), threadId: 'demo_landing_pages', threadTitle: title('demo_landing_pages'), reason: 'first-turn', outcome: 'failed', text: 'Claude took too long to answer' },
    ],
    looksToday: 14, spentTodayUsd: 0, skippedToday: 3, tokensToday: 52_400, notionalTodayUsd: 0.011,
  };
}

// ---------------------------------------------------------------- fixtures

function defaultFixtureDirs() {
  const dirs = [path.join(here, 'fixtures')];
  const privateDir = path.resolve(here, '../.fixtures');
  if (fs.existsSync(privateDir)) dirs.push(privateDir);
  // Not .fixtures/threads, where `tb export` puts Mike's real threads: they'd
  // sort above the demo threads in every screenshot. Pass --fixtures for them.
  return dirs;
}

// The demo threads were made with times "n minutes ago" (make-synthetic.mjs,
// newest a minute old). Moved so that's true whenever the mock runs: fixed
// times aged every design shot by the hour, and the sidebar's truncation
// changed with them, so shots never matched their baseline. Real exports
// keep their times. (Functions, not module constants: loadFixtures runs
// while the module is still loading.)
function shiftToNow(loaded) {
  const TIME_FIELDS = ['createdAt', 'updatedAt', 'lastActivityAt', 'snoozedUntil', 'archivedAt'];
  const newest = Math.max(...loaded.map((t) => Date.parse(t.summary.lastActivityAt)).filter(Number.isFinite));
  if (!Number.isFinite(newest)) return;
  const by = Date.now() - 60_000 - newest;
  const move = (iso) => (typeof iso === 'string' && Number.isFinite(Date.parse(iso)) ? new Date(Date.parse(iso) + by).toISOString() : iso);
  for (const t of loaded) {
    for (const k of TIME_FIELDS) if (t.summary[k] !== undefined) t.summary[k] = move(t.summary[k]);
    for (const e of t.events) e.ts = move(e.ts);
  }
}

// Two demo threads get panels, as the real runner gives a thread in a
// Convex or Xcode project: a page (a small one of our own, so screenshots
// need no network or login) and the Simulator picture.
// Sub-agents for the running CI thread (docs/protocol.md, Subagent): one
// still going whose transcript grows every few seconds, one it started
// itself, one that has reported back and one that failed. Their
// transcripts are what threads.subagent answers with.
function addDemoSubagents() {
  const t = threads.get('demo_ci_slow');
  if (!t) return;
  const now = Date.now();
  const at = (secondsAgo) => new Date(now - secondsAgo * 1000).toISOString();
  t.summary.subagents = [
    { id: 'a_cache', itemId: 'agent_cache', description: 'Compare the cache keys', agentType: 'Explore', model: 'claude-haiku-5-5', effort: 'medium', status: 'completed', background: false,
      summary: 'The lockfile hash changed on 21 Oct, so every run since misses the cache.', toolUses: 4, startedAt: at(200), endedAt: at(150) },
    { id: 'a_bisect', itemId: 'agent_bisect', description: 'Find the commit that slowed the build', agentType: 'general-purpose', model: 'claude-opus-5-5', effort: 'high', status: 'running', background: true,
      activity: 'Running git bisect on the last 40 commits', toolUses: 2, startedAt: at(95) },
    { id: 'a_bisect_tests', parentId: 'a_bisect', description: 'Time the test step on each commit', agentType: 'fork', status: 'running', background: false,
      activity: 'Reading run-845.log', toolUses: 1, startedAt: at(40) },
    { id: 'a_docker', itemId: 'agent_docker', description: 'Check the Docker layer cache', agentType: 'Explore', status: 'failed', background: true,
      summary: 'Couldn\'t reach the registry.', toolUses: 1, startedAt: at(180), endedAt: at(170) },
  ];
  const ev = (list) => list.map((e, i) => ({ seq: i + 1, ts: at(90 - i * 5), ...e }));
  t.subagentEvents = new Map([
    ['a_cache', ev([
      { type: 'user.message', text: 'Compare the cache keys in run-812.log and run-845.log and say why the second one missed.', images: [] },
      { type: 'tool.call', itemId: 'c1', name: 'Bash', kind: 'command', title: 'grep "cache key" run-812.log run-845.log', input: { command: 'grep "cache key" run-812.log run-845.log' } },
      { type: 'tool.result', itemId: 'c1', ok: true, text: 'run-812.log: cache key node-modules-9f2c\nrun-845.log: cache key node-modules-41ab', truncated: false, images: [] },
      { type: 'tool.call', itemId: 'c2', name: 'Bash', kind: 'command', title: 'git log -p package-lock.json', input: { command: 'git log --since=2026-10-20 -p package-lock.json | head -40' } },
      { type: 'tool.result', itemId: 'c2', ok: true, text: 'commit 7d1e2a0 (21 Oct)\n    Bump sharp to 0.34', truncated: false, images: [] },
      { type: 'assistant.text', itemId: 'm1', text: 'The keys differ because **package-lock.json** changed on 21 Oct (`7d1e2a0`, the sharp bump). The cache is keyed on the lockfile hash, so every run since misses it and installs from scratch.' },
    ])],
    ['a_bisect', ev([
      { type: 'user.message', text: 'Find which commit made the CI build slow. Bisect the last 40 commits on main, timing `npm run build` on each.', images: [] },
      { type: 'reasoning', itemId: 'r1', text: 'Forty commits is about six steps of bisect. The test step looks like the slow part, so I\'ll have a fork time that in parallel.' },
      { type: 'tool.call', itemId: 'b1', name: 'Bash', kind: 'command', title: 'git bisect start main 7d1e2a0~5', input: { command: 'git bisect start main 7d1e2a0~5' } },
      { type: 'tool.result', itemId: 'b1', ok: true, text: 'Bisecting: 20 revisions left to test after this (roughly 4 steps)', truncated: false, images: [] },
      { type: 'tool.call', itemId: 'b2', name: 'Agent', kind: 'task', title: 'Time the test step on each commit', input: { description: 'Time the test step on each commit', subagent_type: 'fork' } },
    ])],
    ['a_bisect_tests', ev([
      { type: 'user.message', text: 'Time the test step on each commit the bisect stops at.', images: [] },
      { type: 'tool.call', itemId: 't1', name: 'Read', kind: 'read', title: 'Read run-845.log', input: { file_path: '/Users/alex/dev/photo-sync/run-845.log' } },
    ])],
    ['a_docker', ev([
      { type: 'user.message', text: 'Check whether the Docker layer cache is being used on CI.', images: [] },
      { type: 'tool.call', itemId: 'd1', name: 'Bash', kind: 'command', title: 'docker buildx du --builder ci', input: { command: 'docker buildx du --builder ci' } },
      { type: 'tool.result', itemId: 'd1', ok: false, text: 'error: dial tcp registry.internal:443: i/o timeout', truncated: false, images: [] },
      { type: 'assistant.text', itemId: 'm1', text: 'I couldn\'t reach the registry, so I can\'t say whether the layer cache is used.' },
    ])],
  ]);
  // The running one does a few more things, so an open transcript has
  // something to pick up.
  const steps = [
    { activity: 'Running npm run build on 3f9c2d1', call: { name: 'Bash', kind: 'command', title: 'npm run build', input: { command: 'npm run build' } }, result: 'Built in 4m 58s' },
    { activity: 'Marking 3f9c2d1 good', call: { name: 'Bash', kind: 'command', title: 'git bisect good', input: { command: 'git bisect good' } }, result: 'Bisecting: 10 revisions left to test after this (roughly 3 steps)' },
    { activity: 'Running npm run build on 7d1e2a0', call: { name: 'Bash', kind: 'command', title: 'npm run build', input: { command: 'npm run build' } }, result: 'Built in 13m 02s' },
  ];
  steps.forEach((step, i) => {
    const timer = setTimeout(() => {
      const list = t.subagentEvents.get('a_bisect');
      const itemId = `b${3 + i}`;
      list.push({ seq: list.length + 1, ts: iso(), type: 'tool.call', itemId, ...step.call });
      list.push({ seq: list.length + 1, ts: iso(), type: 'tool.result', itemId, ok: true, text: step.result, truncated: false, images: [] });
      const s = t.summary.subagents.find((x) => x.id === 'a_bisect');
      s.activity = step.activity;
      s.toolUses += 1;
      broadcastSummary(t.summary.id);
    }, 6000 * (i + 1));
    timer.unref?.();
    t.timers.push(timer);
  });
}

// Every demo thread is in the pool that has its login, as a new thread
// would be, except the SQLite one, which stays pinned to its login, and the
// release notes, which wait in Weekends for its one login to have room.
function addDemoPools() {
  for (const t of threads.values()) {
    const s = t.summary;
    if (s.id === 'demo_sqlite_vs_files') continue;
    if (s.id === 'demo_release_notes') {
      const login = accounts.find((a) => a.id === 'claude-4');
      const reset = login?.usage?.windows?.find((w) => w.kind === 'five_hour')?.resetsAt;
      Object.assign(s, { accountId: 'claude-4', poolId: 'weekends' });
      if (reset) s.waitingForRoom = { until: new Date(Date.parse(reset) + 60_000).toISOString(), accountId: 'claude-4' };
      continue;
    }
    s.poolId ??= pools.find((pool) => pool.accountIds.includes(s.accountId))?.id;
  }
}

function addDemoPanels() {
  const page = `<!doctype html><meta charset="utf-8"><title>Convex dashboard</title>
<style>body{margin:0;font:13px -apple-system,system-ui;background:#1b1b1d;color:#d8d8dc;display:flex;height:100vh}
nav{width:150px;border-right:1px solid #2b2b2e;padding:14px 0}nav div{padding:6px 16px;color:#9a9aa0}nav .on{background:#28282b;color:#e8e8ec;border-radius:6px;margin:0 8px;padding:6px 8px}
main{flex:1;padding:16px 18px}h1{font-size:14px;margin:0 0 12px;display:flex;gap:8px;align-items:center}
.tag{font-size:11px;color:#9a9aa0;border:1px solid #39393d;border-radius:10px;padding:1px 7px;font-weight:400}
table{border-collapse:collapse;font:12px ui-monospace,Menlo,monospace;color:#c8c8cc}td,th{text-align:left;padding:4px 10px 4px 0;border-bottom:1px solid #2b2b2e}th{color:#8a8a90;font-weight:500}
p{color:#8a8a90;font-size:12px;line-height:1.5;margin-top:18px}
@media (prefers-color-scheme: light){body{background:#fff;color:#222}nav{border-color:#e6e6e8}nav div{color:#666}nav .on{background:#f0f0f2;color:#111}table{color:#333}td,th{border-color:#ececef}th,p,.tag{color:#777}.tag{border-color:#ddd}}</style>
<nav><div>dashboard</div><div>notes</div><div>scratchpad</div><div>snapshots</div><div class="on">usage</div><div>videos</div></nav>
<main><h1>usage <span class="tag">dev</span><span class="tag">1 document</span></h1>
<table><tr><th>_id</th><th>month</th><th>spendUsd</th><th>limitUsd</th></tr><tr><td>j57c…9m2</td><td>"2026-10"</td><td>41.8</td><td>80</td></tr></table>
${process.env.MOCK_SCRIPTED_TURNS ? '' : "<p>The mock runner's stand-in for the Convex dashboard. A real thread in a Convex project gets dashboard.convex.dev for its deployment here.</p>"}</main>`;
  const convex = threads.get('demo_dark_mode');
  if (convex) {
    convex.summary.panels = [{
      id: 'convex.dashboard', title: 'Convex', kind: 'url', patch: 'convex',
      url: 'data:text/html;charset=utf-8,' + encodeURIComponent(page), note: 'happy-otter-123 (dev)',
    }];
    // As a project's .threadbear/patches/tools.ts would give it.
    convex.summary.actions = [
      { id: 'tools.typecheck', title: 'Typecheck', kind: 'command', command: 'npx tsc --noEmit', patch: 'tools' },
      { id: 'tools.open-logs', title: 'Open logs', kind: 'prompt', prompt: 'Tail the Convex logs and tell me about any errors.', patch: 'tools' },
      { id: 'tools.deploy-to-prod', title: 'Deploy to prod', kind: 'command', command: 'npx convex deploy', patch: 'tools', note: 'Asks nothing; be sure' },
      { id: 'tools.reseed-dev-db', title: 'Reseed dev DB', kind: 'command', command: 'npx convex run seed:reset && npx convex import --replace fixtures/dev.zip', patch: 'tools' },
    ];
    convex.summary.patches = [
      { id: 'convex', source: 'builtin' },
      { id: 'tools', source: 'project', file: '/Users/alex/code/misc/.threadbear/patches/tools.ts' },
    ];
  }
  const hooked = threads.get('demo_build_scripts');
  if (hooked) {
    // A repo whose own Claude Code settings run a hook, not trusted yet:
    // the runner started Claude without them (claude-trust.ts).
    hooked.summary.patches = [
      { id: 'claude-settings', source: 'claude', file: '/Users/alex/dev/photo-sync/.claude/settings.json',
        untrusted: 'new', hash: 'c'.repeat(64), helpers: ['/Users/alex/dev/photo-sync/.claude/hooks/session-start.mjs'] },
    ];
  }
  const ios = threads.get('demo_button_colour');
  if (ios) {
    // A patch that came with a pull, not trusted yet: listed, not loaded.
    ios.summary.patches = [
      { id: 'xcode', source: 'builtin' },
      { id: 'convex', source: 'builtin' },
      { id: 'release', source: 'project', file: '/Users/alex/dev/walkies/.threadbear/patches/release.ts', folder: '/Users/alex/dev/walkies',
        untrusted: 'new', hash: 'a'.repeat(64) },
      // One trusted before, asked about again after a merge changed the
      // package.json it runs from: it says what changed and where from.
      { id: 'stats', source: 'project', file: '/Users/alex/dev/walkies/.threadbear/patches/stats.ts', folder: '/Users/alex/dev/walkies',
        untrusted: 'changed', hash: 'b'.repeat(64), helpers: ['/Users/alex/dev/walkies/package.json'],
        changes: { since: '2026-11-18T01:33:17.000Z', files: [
          { path: 'package.json', was: 'changed', commits: [{ sha: '5c3fc77', subject: 'Upgrade fluent-convex to 0.15 (#57)' }],
            diff: '    "dependencies": {\n-     "fluent-convex": "^0.13.0",\n+     "fluent-convex": "^0.15.0",\n      "react": "^19.3.1"' },
        ] } },
    ];
    waitingPatchGives.set('/Users/alex/dev/walkies/.threadbear/patches/release.ts', [
      { id: 'release.upload-build', title: 'Upload build', kind: 'command', command: './scripts/upload.sh', patch: 'release' },
    ]);
    ios.summary.panels = [
      { id: 'xcode.simulator', title: 'Simulator', kind: 'image', patch: 'xcode', note: 'Walkies' },
      { id: 'convex.dashboard', title: 'Convex', kind: 'url', patch: 'convex', url: 'data:text/html;charset=utf-8,' + encodeURIComponent(page), note: 'walkies-dev (dev)' },
    ];
  }
}

// A second of a soft 440 Hz tone, 8 kHz mono 16-bit, as a WAV file: a sound
// file for the pane's player (file-previews.feature).
function toneWav() {
  const rate = 8000;
  const samples = rate;
  const data = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) data.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 3000), i * 2);
  const head = Buffer.alloc(44);
  head.write('RIFF', 0);
  head.writeUInt32LE(36 + data.length, 4);
  head.write('WAVEfmt ', 8);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36);
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

// A real PDF of one US Letter page with a line of text, made by hand so the
// mock needs no PDF library: each object's byte offset goes in the table at
// the end, which is what readers find the objects by. ASCII only, so a
// string's length is its bytes. The line is a link to `link`, so a click on
// it can be seen going through the app's open gate (file-previews.feature).
function onePagePdf(line, link) {
  const text = `BT /F1 24 Tf 72 700 Td (${line.replace(/[()\\]/g, '\\$&')}) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> /Annots [6 0 R] >>',
    `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Type /Annot /Subtype /Link /Rect [66 690 560 724] /Border [0 0 0] /A << /S /URI /URI (${link}) >> >>`,
  ];
  let out = '%PDF-1.4\n';
  const offsets = objects.map((body, i) => {
    const at = out.length;
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return at;
  });
  const table = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((n) => `${String(n).padStart(10, '0')} 00000 n \n`).join('')}`;
  return `${out}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${table}\n%%EOF\n`;
}

// The landing pages thread works in a real folder under the data dir, so its
// highlights are files the app can preview: a mockup it pinned, a doc it
// wrote, a screenshot it opened. Its other threads' highlights are only
// listed (their folders are made up).
function addDemoHighlights() {
  const site = threads.get('demo_landing_pages');
  if (site) {
    const root = path.join(path.resolve(dataDir), 'work', 'site');
    const file = (rel, text) => {
      const full = path.join(root, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      if (typeof text === 'string' || Buffer.isBuffer(text)) fs.writeFileSync(full, text); else fs.copyFileSync(text.copy, full);
      return full;
    };
    const home = file('mockups/home.html', homeMockup());
    const pricing = file('mockups/pricing.html', homeMockup('Pricing'));
    file('mockups/First use/preview.html', homeMockup('First use'));
    const review = file('docs/copy-review.md', `# Copy review: home, pricing, docs

The new hero is shorter, and every page now leads with what the app does.

## Home
- Headline: "Your agents, on a desk you can see." Nine words, down from twenty.
- The three cards say what you get, not how it works.

## Pricing
- Plan names stay as they are.
- The prices are placeholders until Alex sends the real ones.

## Docs
- Search moves to the top of the page.
`);
    const before = file('screens/pricing-before.png', { copy: path.join(here, 'fixtures/demo-upload-resume/media/progress-before.png') });
    // A real film (the site's inbox clip, 1600x1058 H.264), for a video in
    // the pane (features/file-previews.feature). Only listed in the folder.
    const clip = path.join(here, '../site/public/clips/inbox.mp4');
    if (fs.existsSync(clip)) file('screens/hero-walkthrough.mp4', { copy: clip });
    // A second of a quiet tone as a WAV, for a sound file in the pane.
    file('recordings/standup-note.wav', toneWav());
    // And a one-page PDF, for a PDF in the pane.
    file('docs/launch-brief.pdf', onePagePdf('Launch brief: the new hero ships Friday', 'https://example.com/launch-brief'));
    // A page that draws itself, for a local page in the pane whose scripts run
    // automatically while sealed (features/file-previews.feature): its
    // script says in the title what it could fetch. The logo it names may
    // be read; the picture beside it, which it doesn't name, and the dotfile
    // may not, and nothing goes out.
    file('mockups/drawn.html', `<!doctype html><meta charset="utf-8"><title>Drawn mockup</title>
<style>body{font:15px/1.5 -apple-system,system-ui;margin:28px}</style>
<img src="logo.png" width="48" height="48" alt="">
<p>A mockup that draws itself, so it has scripts.</p>
<script>
(async () => {
  const status = async (u) => { try { return String((await fetch(u)).status); } catch (e) { return 'blocked'; } };
  // A blank frame of its own is a fresh copy of the browser's objects: the
  // app's clipboard guard has to be in there too.
  const frame = document.body.appendChild(document.createElement('iframe'));
  const w = frame.contentWindow;
  const guarded = w.navigator.clipboard === undefined && Object.getOwnPropertyDescriptor(w.Document.prototype, 'execCommand').configurable === false;
  document.title = 'named ' + await status('logo.png') + ', unnamed ' + await status('notes.png') + ', dotfile ' + await status('.env') + ', away ' + await status('https://example.com/') + ', frame guarded ' + (guarded ? 'yes' : 'no') + ', webrtc ' + (typeof RTCPeerConnection === 'undefined' && typeof w.RTCPeerConnection === 'undefined' ? 'none' : 'there');
})();
</script>`);
    file('mockups/logo.png', { copy: path.join(here, 'fixtures/demo-upload-resume/media/progress-before.png') });
    file('mockups/notes.png', { copy: path.join(here, 'fixtures/demo-upload-resume/media/progress-before.png') });
    file('mockups/.env', 'SECRET=not for pages\n');
    file('logs/docs-build.txt', 'Error: Could not resolve image /docs/hero.png\n  at src/pages/docs.astro:12\nBuild failed in 14.2s.\n');
    file('src/hero.ts', '// The hero at the top of the home page.\nexport function hero(words: string): string {\n  return `<h1>${words}</h1>`;\n}\n');
    site.summary.cwd = root;
    const at = (seq) => site.events.find((e) => e.seq === seq)?.ts ?? iso();
    const h = (seq, fields) => ({ seq, lastSeq: seq, at: at(seq), ...fields });
    highlights.set(site.summary.id, {
      highlights: [
        h(9, { id: `file:${home}`, kind: 'file', title: 'home.html', path: home, how: 'pinned', show: true,
          note: 'The new hero with the three plan cards under it. Is the headline too long?' }),
        h(9, { id: 'pr:https://github.com/alex-example/site/pull/48', kind: 'pr', title: 'alex-example/site#48', url: 'https://github.com/alex-example/site/pull/48', how: 'created' }),
        // No branch: an agent's `git commit -q` then `git log --oneline -1`
        // prints none, which is most commits in real threads.
        h(8, { id: 'commit:4b7d0a8', kind: 'commit', title: 'Pricing cards from the new design', sha: '4b7d0a8', how: 'committed' }),
        h(7, { id: `file:${review}`, kind: 'file', title: 'copy-review.md', path: review, how: 'written' }),
        h(7, { id: `file:${pricing}`, kind: 'file', title: 'pricing.html', path: pricing, how: 'written' }),
        h(6, { id: 'link:http://localhost:4321/', kind: 'link', title: 'localhost:4321', url: 'http://localhost:4321/', how: 'opened' }),
        h(5, { id: 'commit:9f3c2e1', kind: 'commit', title: 'Rebuild the home page on the new hero', sha: '9f3c2e1', branch: 'landing-rebuild', pushed: true, how: 'committed' }),
        h(4, { id: `file:${before}`, kind: 'file', title: 'pricing-before.png', path: before, how: 'opened' }),
        h(3, { id: 'link:https://developer.apple.com/design/human-interface-guidelines/typography', kind: 'link', title: 'Typography',
          url: 'https://developer.apple.com/design/human-interface-guidelines/typography', how: 'mentioned' }),
      ],
      edited: ['src/components/PlanCard.astro', 'src/pages/pricing.astro', 'src/components/Hero.astro', 'src/pages/index.astro', 'src/styles/landing.css']
        .map((rel) => path.join(root, rel)),
      brief: { text: 'The home page is rebuilt and pushed. Pricing and docs are still with their sub-agents, and the plan prices are placeholders until Alex sends the real ones.', at: iso() },
    });
    // A list panel, as a project's patch with an `items` function gives one.
    site.summary.panels = [{
      id: 'deploys.previews', title: 'Previews', kind: 'list', icon: 'paperplane', patch: 'deploys', note: 'landing-rebuild',
      mockItems: [
        // Grouped under headings, with a date at the end of the line and a
        // sentence long enough to wrap onto its second line.
        { title: 'Home', detail: 'Ready, with the new hero, the three plan cards and the footer links all pointing at the rebuilt pages', url: 'https://site-git-landing-rebuild.vercel.app', icon: 'globe', tone: 'done', section: 'This branch', trailing: '4m' },
        // Pricing and Docs have a switch (`toggle`, panels.toggle): watch
        // the preview. Docs' press fails, so its switch goes back off.
        { title: 'Pricing', detail: 'Waiting on the plan prices', url: 'https://site-git-landing-rebuild.vercel.app/pricing', icon: 'globe', tone: 'attention', section: 'This branch', trailing: '12m', toggle: { id: 'pricing', on: false, icon: 'eye', title: 'Watch the Pricing preview' } },
        { title: 'Docs', detail: 'Build failed: no image at /docs/hero.png', path: path.join(root, 'logs/docs-build.txt'), icon: 'globe', tone: 'failed', section: 'This branch', trailing: '20m', toggle: { id: 'docs', on: false, icon: 'eye', title: 'Watch the Docs preview' } },
        { title: 'Local', detail: 'astro dev on port 4321', url: 'http://localhost:4321/', icon: 'laptopcomputer', section: 'Elsewhere' },
        { title: 'Production', detail: 'main, deployed 2 days ago', url: 'https://example.com', icon: 'globe', section: 'Elsewhere', trailing: '2d' },
        // One row of each tone with no icon of its own, so each shows its
        // tone's mark (issue #67: a shape per tone, not colour alone).
        { title: 'Preview sign-in', detail: 'Waiting for you to sign in', tone: 'attention', section: 'Checks' },
        { title: 'Lint', detail: '3 errors in convex/auth.ts', tone: 'failed', section: 'Checks', trailing: '12s' },
        { title: 'Bundle size', detail: '212 KB, over the 200 KB budget', tone: 'warning', section: 'Checks' },
        { title: 'Typecheck', tone: 'working', section: 'Checks', trailing: 'running' },
        { title: 'Deploy', tone: 'done', section: 'Checks', trailing: '5m' },
      ],
    }];
    site.summary.patches = [{ id: 'deploys', source: 'project', file: path.join(root, '.threadbear/patches/deploys.ts') }];
  }
  // The thread with open asks: Highlights lists them under Needs you.
  const beta = threads.get('demo_testflight_beta');
  if (beta) {
    const at = beta.events.at(-1)?.ts ?? iso();
    highlights.set(beta.summary.id, {
      highlights: [
        { id: 'link:https://appstoreconnect.apple.com/business', kind: 'link', title: 'App Store Connect', url: 'https://appstoreconnect.apple.com/business', how: 'mentioned', seq: beta.summary.lastSeq, lastSeq: beta.summary.lastSeq, at },
      ],
      edited: ['ios/App/Info.plist', 'ios/fastlane/Fastfile', 'ios/RELEASE_NOTES.md']
        .map((rel) => `/Users/alex/code/app/${rel}`),
    });
  }
  // Threads Mike didn't start (docs/protocol/threads.md, "Who started a thread").
  for (const [id, startedBy] of [
    ['demo_ci_slow', { kind: 'tool', label: 'Sentry', icon: 'ladybug', why: '1 event, 0 users' }],
    ['demo_settings_tabs', { kind: 'thread', label: 'Agent', threadId: 'demo_upload_resume', threadTitle: 'Uploads', why: 'fixing a hook it hit' }],
    ['demo_build_scripts', { kind: 'librarian', label: 'Librarian' }],
  ]) {
    const t = threads.get(id);
    if (t) t.summary.startedBy = startedBy;
  }
  const upload = threads.get('demo_upload_resume');
  if (upload) {
    const repo = upload.summary.cwd;
    const at = (seq) => upload.events.find((e) => e.seq === seq)?.ts ?? iso();
    const h = (seq, fields) => ({ seq, lastSeq: seq, at: at(seq), ...fields });
    highlights.set(upload.summary.id, {
      highlights: [
        h(20, { id: `file:${repo}/docs/resume-design.md`, kind: 'file', title: 'resume-design.md', path: `${repo}/docs/resume-design.md`, how: 'written' }),
        h(12, { id: 'link:https://developer.apple.com/documentation/foundation/urlsession', kind: 'link', title: 'URLSession', url: 'https://developer.apple.com/documentation/foundation/urlsession', how: 'mentioned' }),
      ],
      // The two files its transcript writes and edits, so Changes agrees
      // with what the thread shows (a made-up list misled the fuzz agent).
      edited: [`${repo}/Sources/Upload/UploadJournal.swift`, `${repo}/Sources/Upload/UploadTask.swift`],
    });
  }
}

/// A landing page mockup, light and dark, as an agent might write one.
function homeMockup(page = 'Home') {
  return `<!doctype html><meta charset="utf-8"><title>${page} mockup</title>
<style>
:root{--bg:#fbfaf7;--fg:#1d1c1a;--muted:#6d6a64;--card:#fff;--line:#e8e5de;--accent:#c46a2b}
@media (prefers-color-scheme: dark){:root{--bg:#1c1b1a;--fg:#ecebe8;--muted:#9c988f;--card:#252422;--line:#34322f;--accent:#e08a4a}}
body{margin:0;font:15px/1.5 -apple-system,system-ui;background:var(--bg);color:var(--fg)}
nav{display:flex;gap:18px;padding:16px 28px;font-size:13px;color:var(--muted)}nav b{color:var(--fg);margin-right:auto}
header{padding:36px 28px 24px}h1{font-size:30px;line-height:1.15;margin:0 0 10px;letter-spacing:-.01em}
header p{color:var(--muted);margin:0 0 18px;max-width:30em}
.cta{display:inline-block;background:var(--accent);color:#fff;border-radius:8px;padding:8px 14px;font-size:14px}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;padding:8px 28px 28px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px}.card h3{margin:0 0 4px;font-size:14px}
.card p{margin:0;color:var(--muted);font-size:13px}
</style>
<nav><b>Threadbear</b><span>${page === 'Home' ? 'Pricing' : 'Home'}</span><span>Docs</span></nav>
<header><h1>Your agents, on a desk you can see.</h1>
<p>Every thread, what it made and what it needs from you, in one quiet window.</p><span class="cta">Download for Mac</span></header>
<section class="cards">
<div class="card"><h3>Threads</h3><p>Claude and Codex side by side, on any of your accounts.</p></div>
<div class="card"><h3>Highlights</h3><p>Files, links and commits stay put while the transcript scrolls.</p></div>
<div class="card"><h3>Patches</h3><p>Buttons and panels your project gives its threads.</p></div>
</section>`;
}

// Like the real runner's askedLine, roughly: the sidebar's "You: ..." is
// Mike's own messages only (a review's reply goes in whole here).
function askedLine(e) {
  if (e.type !== 'user.message' || (e.origin && e.origin !== 'phone') || e.text.startsWith('[Sent by the agent')) return undefined;
  return safeSlice(e.text.replace(/\s+/g, ' ').trim(), 0, 140) || undefined;
}

function loadFixtures() {
  for (const root of fixtureDirs) {
    if (!fs.existsSync(root)) continue;
    const loaded = [];
    // A folder of fixtures, or one fixture itself (what `tb export` prints).
    const names = fs.existsSync(path.join(root, 'thread.json')) ? ['.'] : fs.readdirSync(root).sort();
    for (const name of names) {
      const dir = path.join(root, name);
      const threadFile = path.join(dir, 'thread.json');
      const eventsFile = path.join(dir, 'events.ndjson');
      if (!fs.existsSync(threadFile) || !fs.existsSync(eventsFile)) continue;
      const summary = JSON.parse(fs.readFileSync(threadFile, 'utf8'));
      // Media paths in fixtures are relative to the fixture folder.
      const fixPaths = (images) => (images ?? []).map((img) => ({ ...img, path: path.isAbsolute(img.path) ? img.path : path.join(dir, img.path) }));
      const events = fs.readFileSync(eventsFile, 'utf8').split('\n').filter(Boolean).map((line) => {
        const event = JSON.parse(line);
        event.threadId = summary.id;
        if (event.images) event.images = fixPaths(event.images);
        if (event.type === 'review.updated') event.review.options = event.review.options.map((option) => ({ ...option, image: fixPaths([option.image])[0] }));
        if (event.type === 'review.updated' && process.env.TB_MOCK_REVIEW_TABS) {
          for (const option of event.review.options) {
            option.question = ['A','B'].includes(option.id) ? 'Account' : 'Fallback';
            if (option.id === 'B' || option.id === 'C') option.suggested = true;
          }
          delete event.review.recommended;
        }
        if (event.type === 'review.updated' && process.env.TB_MOCK_REVIEW_NOTES) addCanvasMarks(event.review);
        return event;
      });
      summary.lastSeq = events.at(-1)?.seq ?? 0;
      summary.lastSeenSeq ??= summary.lastSeq;
      // As the real runner learns it for a thread from before it.
      summary.asked ??= events.map(askedLine).findLast(Boolean);
      const reviews = new Map();
      for (const event of events) if (event.type === 'review.updated') reviews.set(event.review.id, event.review);
      const buttons = new Map();
      for (const event of events) if (event.type === 'button.updated') buttons.set(event.button.id, event.button);
      const t = { summary, events, reviews, buttons, inProgress: new Map(), timers: [], dir };
      updateReviewCount(t);
      loaded.push(t);
      // Its Highlights, when the fixture has them: `tb highlights <id> --json
      // > highlights.json` beside an export shows a real thread's Files.
      const highlightsFile = path.join(dir, 'highlights.json');
      // (Kept on the thread: this runs before the highlights map exists.)
      if (fs.existsSync(highlightsFile)) t.fixtureHighlights = JSON.parse(fs.readFileSync(highlightsFile, 'utf8'));
    }
    // Real paths: /tmp is /private/tmp, and dev-app.sh passes the one,
    // the module's own path is the other.
    if (fs.realpathSync(root) === fs.realpathSync(path.join(here, 'fixtures'))) shiftToNow(loaded);
    for (const t of loaded) {
      const { summary, events } = t;
      // A fixture caught mid-turn: start its clock a few seconds ago, so the
      // app's "Working for" line reads like a live turn whenever it's run.
      if (summary.status === 'running') {
        const started = events.findLast((e) => e.type === 'turn.started');
        if (started) {
          started.ts = new Date(Date.now() - 14_000).toISOString();
          summary.lastActivityAt = started.ts;
        }
      }
      // Keep a fixture's waiting or running status so the sidebar has
      // something in every section; tb export makes real ones idle.
      summary.status ??= 'idle';
      summary.live = false;
      threads.set(summary.id, t);
    }
  }
}

function addFillers(count) {
  const now = Date.now();
  for (let i = 0; i < count; i++) {
    const id = `th_filler_${i}`;
    const ts = new Date(now - (i + 5) * 3_600_000).toISOString();
    const summary = {
      id, title: `Filler thread ${i + 1}`, cwd: defaults.cwd, accountId: 'claude-main', provider: 'claude',
      permissionMode: 'full', status: 'idle', live: false, needsYou: false, createdAt: ts, updatedAt: ts, lastActivityAt: ts,
      preview: 'A short synthetic thread for memory tests.', lastSeq: 0, lastSeenSeq: 0,
    };
    const events = [];
    let seq = 0;
    const push = (fields) => events.push({ seq: ++seq, ts, threadId: id, turnId: `t${Math.floor(seq / 12)}`, ...fields });
    for (let turn = 0; turn < 40; turn++) {
      push({ type: 'user.message', text: `Question ${turn + 1}: can you check the build log for warnings?`, images: [] });
      push({ type: 'tool.call', itemId: `c${turn}`, name: 'Bash', kind: 'command', title: 'swift build 2>&1 | grep warning', input: { command: 'swift build' } });
      push({ type: 'tool.result', itemId: `c${turn}`, ok: true, text: 'warning: unused variable `x`\n'.repeat(20), truncated: false, images: [] });
      push({ type: 'assistant.text', itemId: `m${turn}`, text: `There are **20 warnings**, all the same unused variable. Here's the fix:\n\n\`\`\`swift\n_ = compute()\n\`\`\`\n\nWant me to apply it?` });
      push({ type: 'turn.completed', turnId: `t${turn}`, outcome: 'completed', durationMs: 4200 + turn, costUsd: 0.01 });
    }
    summary.lastSeq = seq;
    summary.lastSeenSeq = seq;
    threads.set(id, { summary, events, inProgress: new Map(), timers: [] });
  }
}

// ---------------------------------------------------------------- helpers

function need(threadId) {
  const t = threads.get(threadId);
  if (!t) throw rpcError(-32004, 'Thread not found');
  return t;
}

function newestFirst(list) {
  return [...list].sort((a, b) => Date.parse(b.lastActivityAt) - Date.parse(a.lastActivityAt));
}

function reply(client, id, result, error) {
  if (client.ws.readyState !== 1) return;
  client.ws.send(wsJson(error ? { jsonrpc: '2.0', id, error } : { jsonrpc: '2.0', id, result }));
}

function rpcError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// Now, or `offset` ms from now.
function iso(offset = 0) {
  return new Date(Date.now() + offset).toISOString();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function mediaType(ext) {
  return { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' }[ext] ?? 'image/png';
}

function imageSize(file) {
  const b = fs.readFileSync(file).subarray(0, 64 * 1024);
  if (b[0] === 0x89 && b[1] === 0x50) return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  if (b[0] === 0x47 && b[1] === 0x49) return { width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
  if (b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) { i++; continue; }
      const marker = b[i + 1];
      const length = b.readUInt16BE(i + 2);
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return { width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5) };
      }
      i += 2 + length;
    }
  }
  return {};
}

function parseArgs(argv) {
  const out = { fixtures: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    const value = next && !next.startsWith('--') ? (i++, next) : true;
    if (key === 'fixtures') out.fixtures.push(value);
    else out[key] = value;
  }
  return out;
}

function log(message) {
  if (!quiet) console.log(`mock-runner: ${message}`);
}

if (typeof args['exit-with-pid-file'] === 'string') watchOwner(args['exit-with-pid-file']);

function watchOwner(file) {
  // A missing file is allowed for a while: the app isn't started yet, or
  // dev-app.sh rebuild is between quitting it and starting the new build.
  let missingSince = Date.now();
  const timer = setInterval(() => {
    let pid = NaN;
    try {
      pid = Number(fs.readFileSync(file, 'utf8').trim());
    } catch {
      if (!fs.existsSync(path.dirname(file)) || Date.now() - missingSince > 120_000) stop('its pid file is gone');
      return;
    }
    missingSince = Date.now();
    if (!Number.isInteger(pid) || pid <= 0) return;
    try {
      process.kill(pid, 0);
    } catch (e) {
      // EPERM means it's there but not ours to signal.
      if (e.code === 'ESRCH') stop(`the app (pid ${pid}) quit`);
    }
  }, 2000);
  timer.unref();
  function stop(why) {
    log(`exiting: ${why}`);
    wss.close();
    process.exit(0);
  }
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    wss.close();
    process.exit(0);
  });
}
