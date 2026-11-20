import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { AntigravityUsagePoller, ANTIGRAVITY_POLL_MS, hasAntigravityState, parseAntigravityUsage } from '../../src/antigravity-usage.ts';
import { FakeClock } from '../../src/clock.ts';
import { nullLogger } from '../../src/log.ts';
import { UsageStore } from '../../src/usage.ts';
import { UsageHistory } from '../../src/usage-history.ts';
import { tmpDir } from '../helpers/fakes.ts';

const response = {
  status: 'SUCCESS',
  command: {
    name: 'usage',
    data: {
      groups: [
        { name: 'Gemini Models', buckets: [
          { window: 'weekly', remaining_fraction: 0.8, reset_time: '2026-11-26T07:00:00Z' },
          { window: '5h', remaining_fraction: 0.95, reset_time: '2026-11-19T12:00:00Z' },
        ] },
        { name: 'Claude and GPT models', buckets: [
          { window: 'weekly', remaining_fraction: 1, reset_time: '2026-11-26T07:00:00Z' },
          { window: '5h', remaining_fraction: 0, reset_time: '2026-11-19T12:00:00Z' },
        ] },
        { name: 'Gemini 4 Argon', buckets: [
          { window: 'weekly', remaining_fraction: 0.99, reset_time: '2026-11-26T07:00:00Z' },
        ] },
      ],
    },
  },
};

test('Antigravity /usage exposes all five independent percent and reset windows', () => {
  const reading = parseAntigravityUsage(response)!;
  assert.equal(reading.blocked, false);
  assert.equal(reading.replaceWindows, true);
  assert.deepEqual(reading.windows.map((w) => [w.kind, w.title, w.remainingPercent]), [
    ['model_weekly', 'Gemini Models · week', 80],
    ['model_five_hour', 'Gemini Models · 5h', 95],
    ['model_weekly', 'Claude and GPT models · week', 100],
    ['model_five_hour', 'Claude and GPT models · 5h', 0],
    ['model_weekly', 'Gemini 4 Argon · week', 99],
  ]);
  assert.equal(reading.windows[1].resetsAt, '2026-11-19T12:00:00Z');
  assert.equal(parseAntigravityUsage({ status: 'ERROR', command: response.command }), undefined);
  assert.equal(parseAntigravityUsage({ status: 'SUCCESS', command: { name: 'chat', data: response.command.data } }), undefined);
  assert.equal(parseAntigravityUsage({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [] } } }), undefined);
});

test('Antigravity does not replace valid quotas with malformed partial responses', () => {
  const altered = structuredClone(response);
  altered.command.data.groups[1].buckets[0].remaining_fraction = Number.NaN;
  assert.equal(parseAntigravityUsage(altered), undefined);

  const missing = structuredClone(response);
  missing.command.data.groups[1].buckets = [];
  assert.equal(parseAntigravityUsage(missing), undefined);

  const extra = structuredClone(response);
  extra.command.data.groups[0].buckets.push({ window: 'daily', remaining_fraction: 0.9, reset_time: '2026-11-20T00:00:00Z' });
  assert.equal(parseAntigravityUsage(extra)?.windows.length, 5);
});

test('Antigravity poller reads immediately, retries failures, then stops cleanly', async () => {
  const clock = new FakeClock();
  const readings: string[][] = [];
  let calls = 0;
  let enabled = true;
  const poller = new AntigravityUsagePoller({
    binary: () => '/fake/agy', enabled: () => enabled, clock, log: nullLogger,
    fetch: async (binary) => {
      assert.equal(binary, '/fake/agy');
      calls++;
      if (calls === 2) throw new Error('temporary failure');
      return response;
    },
    record: (reading) => readings.push(reading.windows.map((w) => w.title)),
  });
  const flush = async () => { await Promise.resolve(); await Promise.resolve(); };
  poller.start();
  await flush();
  assert.equal(calls, 1);
  assert.equal(readings[0].length, 5);
  clock.advance(ANTIGRAVITY_POLL_MS);
  await flush();
  assert.equal(calls, 2);
  assert.equal(readings.length, 1);
  clock.advance(5 * 60_000);
  await flush();
  assert.equal(calls, 3);
  assert.equal(readings.length, 2);
  enabled = false;
  clock.advance(ANTIGRAVITY_POLL_MS);
  await flush();
  assert.equal(calls, 3, 'disabled accounts do not run the CLI');
  poller.stop();
  clock.advance(10 * ANTIGRAVITY_POLL_MS);
  await flush();
  assert.equal(calls, 3);
});

test('Antigravity quota refresh replaces removed buckets and records separate histories', () => {
  const root = tmpDir('tb-agy-usage-');
  const clock = new FakeClock(Date.parse('2026-11-19T07:00:00Z'));
  const history = new UsageHistory({ dataDir: root, clock, log: nullLogger });
  const store = new UsageStore({ limitsFile: path.join(root, 'missing.json'), dataDir: root, clock, log: nullLogger, history });
  const account = { id: 'antigravity-main', provider: 'antigravity' as const, configDir: path.join(root, 'antigravity') };
  store.usageFor(account);
  const reading = parseAntigravityUsage(response)!;
  store.record(account.id, reading);
  assert.equal(store.usageFor(account)?.windows.length, 5);
  assert.equal(history.rows(0).length, 5);
  clock.advance(60_000);
  store.record(account.id, {
    ...reading,
    windows: reading.windows.filter((w) => w.title !== 'Gemini 4 Argon · week').map((w) => ({ ...w, remainingPercent: w.remainingPercent - 2 })),
  });
  assert.equal(store.usageFor(account)?.windows.length, 4, 'removed group is not retained');
  const gemini = history.rows(0).find((r) => r.title === 'Gemini Models · week')!;
  const claude = history.rows(0).find((r) => r.title === 'Claude and GPT models · week')!;
  assert.deepEqual(gemini.samples.map((s) => s[1]), [80, 78]);
  assert.deepEqual(claude.samples.map((s) => s[1]), [100, 98]);
  history.flush();
  assert.equal(new UsageHistory({ dataDir: root, clock, log: nullLogger }).rows(0).length, 5);
});

test('hasAntigravityState checks for default CLI profile state before polling /usage', () => {
  const home = tmpDir('tb-agy-state-');
  assert.equal(hasAntigravityState(home), false);
  const stateFile = path.join(home, '.gemini', 'antigravity-cli', 'jetski_state.pbtxt');
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.writeFileSync(stateFile, '');
  assert.equal(hasAntigravityState(home), true);
});
