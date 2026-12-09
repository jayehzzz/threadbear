// A thread's wait for the network as a machine (src/net-wait.ts): every
// state and event, and that nothing else in runner/src writes its fields.
// How the runner drives it is runner-network.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { NET_WAIT_FIELDS, moveNetWait, moveNetWaitRecord, netWaitOf, reachedApi, type NetWait, type NetWaitEvent } from '../../src/net-wait.ts';
import { NET_CARRY_ON_MAX, NET_WAIT_MAX_MS } from '../../src/runner/carry-on.ts';
import type { ThreadRecord } from '../../src/store.ts';

const T0 = Date.parse('2026-12-07T01:23:25.000Z');
const SINCE = new Date(T0).toISOString();
const NONE: NetWait = { kind: 'none' };
const WAITING: NetWait = { kind: 'waiting', since: SINCE, tries: 1 };
const CARRYING: NetWait = { kind: 'carrying', turnId: 'c', since: SINCE, tries: 2 };
const idleUp = { kind: 'up', now: T0 + 60_000, busy: false, movedOn: false, helperDone: false } as const;

const cases: [string, NetWait, NetWaitEvent, NetWait, string[]][] = [
  // lost
  ['a new outage', NONE, { kind: 'lost', turnId: 't', now: T0, canWait: true }, { kind: 'waiting', since: SINCE, tries: 0 }, ['note:lost']],
  ['the same outage, from a turn the CLI opened', WAITING, { kind: 'lost', turnId: 't', now: T0 + 1, canWait: true }, WAITING, []],
  ["the carry-on's turn lost it too", CARRYING, { kind: 'lost', turnId: 'c', now: T0 + 1, canWait: true }, { kind: 'waiting', since: SINCE, tries: 2 }, []],
  ['another turn after a carry-on that went through: a new outage', CARRYING, { kind: 'lost', turnId: 'x', now: T0 + 5, canWait: true }, { kind: 'waiting', since: new Date(T0 + 5).toISOString(), tries: 0 }, ['note:lost']],
  ['out of tries', { ...CARRYING, tries: NET_CARRY_ON_MAX }, { kind: 'lost', turnId: 'c', now: T0 + 1, canWait: true }, NONE, ['note:gaveUp']],
  ['out of time', WAITING, { kind: 'lost', turnId: 't', now: T0 + NET_WAIT_MAX_MS + 1, canWait: true }, NONE, ['note:gaveUp']],
  ['something else goes next', WAITING, { kind: 'lost', turnId: 't', now: T0, canWait: false }, NONE, []],
  // turnStarted
  ['a message ends the wait', WAITING, { kind: 'turnStarted', turnId: 'm' }, NONE, []],
  ["the carry-on's own turn", CARRYING, { kind: 'turnStarted', turnId: 'c' }, CARRYING, []],
  ['a later message ends the count', CARRYING, { kind: 'turnStarted', turnId: 'm' }, NONE, []],
  ['nothing waiting', NONE, { kind: 'turnStarted', turnId: 'm' }, NONE, []],
  // turnEnded
  ['a turn that reached the API', WAITING, { kind: 'turnEnded', turnId: 'o', outcome: 'completed', reached: true, stopped: false }, NONE, []],
  ['a no-token "completed" turn (7 Dec, 96dea95b)', WAITING, { kind: 'turnEnded', turnId: 'o', outcome: 'completed', reached: false, stopped: false }, WAITING, []],
  ['Stop racing a no-token "completed"', WAITING, { kind: 'turnEnded', turnId: 'o', outcome: 'completed', reached: false, stopped: true }, NONE, []],
  ['a turn someone stopped', WAITING, { kind: 'turnEnded', turnId: 'o', outcome: 'interrupted', reached: false, stopped: true }, NONE, []],
  ['a CLI aborting its own turn as it closes', WAITING, { kind: 'turnEnded', turnId: 'o', outcome: 'interrupted', reached: true, stopped: false }, WAITING, []],
  ['a CLI that died', WAITING, { kind: 'turnEnded', turnId: 'o', outcome: 'failed', reached: false, stopped: false, crashed: true }, WAITING, []],
  ['a limit, even from a CLI that died', WAITING, { kind: 'turnEnded', turnId: 'o', outcome: 'failed', reached: false, stopped: false, crashed: true, errorKind: 'usageLimit' }, NONE, []],
  ['a refused login with no tokens', WAITING, { kind: 'turnEnded', turnId: 'o', outcome: 'failed', reached: false, stopped: false, errorKind: 'auth' }, NONE, []],
  ['an error the API sent', WAITING, { kind: 'turnEnded', turnId: 'o', outcome: 'failed', reached: false, stopped: false }, NONE, []],
  ['the carry-on ended', CARRYING, { kind: 'turnEnded', turnId: 'c', outcome: 'completed', reached: true, stopped: false }, NONE, []],
  ['another turn ended during the carry-on', CARRYING, { kind: 'turnEnded', turnId: 'o', outcome: 'completed', reached: true, stopped: false }, CARRYING, []],
  // up
  ['back, idle: carry on', WAITING, idleUp, NONE, ['carryOn:1']],
  ['back, a turn running: wait on', WAITING, { ...idleUp, busy: true }, WAITING, []],
  ['back, moved on', WAITING, { ...idleUp, movedOn: true }, NONE, []],
  ["back, a helper's run is over", WAITING, { ...idleUp, helperDone: true }, NONE, []],
  ['back, too late', WAITING, { ...idleUp, now: T0 + NET_WAIT_MAX_MS + 1 }, NONE, ['note:gaveUp']],
  ['back, nothing waiting', CARRYING, idleUp, CARRYING, []],
  // carriedOn, tick, reset
  ['the carry-on sent', NONE, { kind: 'carriedOn', turnId: 'c', since: SINCE, tries: 2 }, CARRYING, []],
  ['a carry-on over another wait', WAITING, { kind: 'carriedOn', turnId: 'c', since: SINCE, tries: 2 }, WAITING, []],
  ['a probe round in time', WAITING, { kind: 'tick', now: T0 + 1 }, WAITING, []],
  ['a probe round too late', WAITING, { kind: 'tick', now: T0 + NET_WAIT_MAX_MS + 1 }, NONE, ['note:gaveUp']],
  ['reset', CARRYING, { kind: 'reset' }, NONE, []],
  // withheld: the carry-on held back as it left the queue (thread 60a6fb86)
  ['the carry-on held back as it leaves the queue', CARRYING, { kind: 'withheld', turnId: 'c' }, NONE, []],
  ['another message held back', CARRYING, { kind: 'withheld', turnId: 'x' }, CARRYING, []],
  ['a message held back during a wait', WAITING, { kind: 'withheld', turnId: 'c' }, WAITING, []],
];

for (const [name, from, event, to, effects] of cases) {
  test(`net wait: ${name}`, () => {
    const m = moveNetWait(from, event);
    assert.deepEqual(m.state, to);
    assert.deepEqual(m.effects.map((e) => (e.kind === 'note' ? `note:${e.note}` : `carryOn:${e.tries}`)), effects);
  });
}

test('every state has a way out', () => {
  for (const s of [WAITING, CARRYING]) {
    const outs = cases.filter(([, from, , to]) => from.kind === s.kind && to.kind !== s.kind);
    assert.ok(outs.length > 0, s.kind);
  }
  // A wait always ends by time, whatever else happens.
  assert.equal(moveNetWait(WAITING, { kind: 'tick', now: T0 + NET_WAIT_MAX_MS + 1 }).state.kind, 'none');
});

test('the record keeps its fields as they were, written only by moveNetWaitRecord', () => {
  const rec = {} as ThreadRecord;
  assert.equal(moveNetWaitRecord(rec, { kind: 'lost', turnId: 't', now: T0, canWait: true }).changed, true);
  assert.deepEqual(rec.waitingForNetwork, { since: SINCE, tries: 0 });
  moveNetWaitRecord(rec, idleUp);
  assert.equal(rec.waitingForNetwork, undefined);
  moveNetWaitRecord(rec, { kind: 'carriedOn', turnId: 'c', since: SINCE, tries: 1 });
  assert.deepEqual(rec.netCarryOn, { turnId: 'c', since: SINCE, tries: 1 });
  assert.deepEqual(netWaitOf(rec), { kind: 'carrying', turnId: 'c', since: SINCE, tries: 1 });
  assert.equal(moveNetWaitRecord(rec, { kind: 'turnStarted', turnId: 'c' }).changed, false);
  moveNetWaitRecord(rec, { kind: 'reset' });
  assert.deepEqual(rec, {});
});

test('reachedApi: a usage of all zeroes never reached the model; none said is taken as reached', () => {
  assert.equal(reachedApi({ usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } }), false);
  assert.equal(reachedApi({ usage: { inputTokens: 18, outputTokens: 0 } }), true);
  assert.equal(reachedApi({}), true);
  assert.equal(reachedApi({ usage: {} }), true);
});

test('nothing in runner/src but net-wait.ts writes the wait fields', () => {
  const src = path.join(import.meta.dirname, '../../src');
  const fields = NET_WAIT_FIELDS.join('|');
  // Wire copies, not records: the summary (runner.ts `s`), the Convex doc
  // and its older-API trim (sync.ts `doc`, `out`). real-copy.ts deletes the
  // fields from a dev runner's copy by a list of names, not matched here.
  const notRecords: Record<string, string[]> = { 'runner.ts': ['s'], 'sync.ts': ['doc', 'out'] };
  const write = new RegExp(`(?:delete\\s+([\\w.!?]+)\\.(${fields})\\b)|(?:([\\w.!?]+)\\.(${fields})\\s*(?:=(?!=)|\\?\\?=))`, 'g');
  const bracket = new RegExp(`\\[['"\`](?:${fields})['"\`]\\]\\s*(?:=(?!=)|\\?\\?=)|delete\\s+[\\w.]+\\[['"\`](?:${fields})['"\`]\\]`, 'g');
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.ts') && e.name !== 'net-wait.ts') {
        const rel = path.relative(src, p);
        const text = fs.readFileSync(p, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
        for (const m of text.matchAll(bracket)) found.push(`${rel}: ${m[0]}`);
        for (const m of text.matchAll(write)) {
          const receiver = (m[1] ?? m[3]).split('.').at(-1)!;
          if (!(notRecords[rel] ?? []).includes(receiver)) found.push(`${rel}: ${m[0]}`);
        }
      }
    }
  };
  walk(src);
  assert.deepEqual(found, [], `A thread's wait for the network (${NET_WAIT_FIELDS.join(', ')}) is written only by moveNetWaitRecord in src/net-wait.ts ` +
    '(Runner.netWait). Send it an event (add one to NetWaitEvent and moveNetWait if none fits) rather than setting or deleting the field.');
});
