// Daybreak, 7 Nov 2026: "Remote Plan first threads silently start with full
// access". Three hops each kept only ask, full and auto (relay.ts on the
// main Mac, convex/relay.ts, the other runner's sync.ts), and a create with
// no mode starts on full access. Each hop now keeps every mode and refuses
// one it doesn't know; Plan first goes as Ask with plan: true, so a hop from
// before it starts the thread on Ask, never full. relay.test.ts and
// sync.test.ts have the runner hops; this is the backend's.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { load } from '../helpers/convex-memory.ts';
import { remoteCreateMode, remoteCreateModeOf } from '../../src/protocol.ts';

const { commandArgs } = load('relay') as { commandArgs: (kind: string, a: unknown) => Record<string, unknown> };

test('the backend preserves agent attribution for Stop, snooze and wake while old unmarked commands stay valid', () => {
  assert.deepEqual(commandArgs('interrupt', { by: 'agent' }), { by: 'agent' });
  assert.deepEqual(commandArgs('interrupt', {}), {});
  for (const change of [{ snooze: { until: '2026-11-30T00:00:00Z' } }, { wake: true }]) {
    assert.equal(commandArgs('update', { ...change, by: 'agent' }).by, 'agent');
    assert.equal('by' in commandArgs('update', change), false);
  }
});

test('the backend keeps every mode of a create, Plan first included, and refuses an unknown one', () => {
  for (const mode of ['full', 'ask', 'auto', 'plan'] as const) assert.equal(commandArgs('create', { text: 'go', permissionMode: mode }).permissionMode, mode);
  assert.deepEqual(commandArgs('create', { text: 'go', ...remoteCreateMode('plan') }), { text: 'go', permissionMode: 'ask', plan: true });
  assert.equal('permissionMode' in commandArgs('create', { text: 'go' }), false);
  assert.throws(() => commandArgs('create', { text: 'go', permissionMode: 'yolo' }), /permissionMode must be one of/);
  // The flag only ever narrows Ask; it can't ride on another mode.
  assert.throws(() => commandArgs('create', { text: 'go', permissionMode: 'full', plan: true }), /plan: true goes with/);
  assert.throws(() => commandArgs('create', { text: 'go', permissionMode: 'ask', plan: 'yes' }), /plan: true goes with/);
  // Who asked comes too (API 136): an agent's thread on the main Mac, by its id.
  assert.deepEqual(commandArgs('create', { text: 'go', by: 'agent', starter: 'abc-123' }), { text: 'go', by: 'agent', starter: 'abc-123' });
  // One that names nobody is refused: it would start as the user's own.
  assert.throws(() => commandArgs('create', { text: 'go', by: 'agent', starter: 'a b' }), /names the thread that asked/);
  assert.throws(() => commandArgs('create', { text: 'go', by: 'agent' }), /names the thread that asked/);
  assert.deepEqual(commandArgs('create', { text: 'go', by: 'mike', starter: 'abc' }), { text: 'go' });
  // Its replies are passed back to that thread (API 138, far-reports.ts):
  // only with an agent's, and only ever true.
  assert.deepEqual(commandArgs('create', { text: 'go', by: 'agent', starter: 'abc', passedBack: true }), { text: 'go', by: 'agent', starter: 'abc', passedBack: true });
  assert.deepEqual(commandArgs('create', { text: 'go', by: 'agent', starter: 'abc', passedBack: 'yes' }), { text: 'go', by: 'agent', starter: 'abc' });
  assert.deepEqual(commandArgs('create', { text: 'go', passedBack: true }), { text: 'go' });
  // A note from Threadbear's own tools (API 138): that runner's, with why it
  // woke the thread and how far it reaches, never with answers.
  assert.deepEqual(commandArgs('send', { text: 'CI is red', by: 'runner', wakeReason: 'CI failed', ceiling: 'ask', outside: 'email', answers: [{ action: 'a', answer: 'b' }] }), { text: 'CI is red', by: 'runner', wakeReason: 'CI failed', ceiling: 'ask', outside: 'email' });
  assert.deepEqual(commandArgs('send', { text: 'hi', by: 'runner' }), { text: 'hi', by: 'runner' });
  assert.throws(() => commandArgs('send', { text: 'hi', by: 'runner', ceiling: 'root' }), /ceiling must be one of/);
});

test('the wire form round-trips every mode, and a receiver refuses one it cannot read', () => {
  for (const mode of ['full', 'ask', 'auto', 'plan'] as const) assert.equal(remoteCreateModeOf(remoteCreateMode(mode)), mode);
  assert.equal(remoteCreateModeOf({ permissionMode: 'plan' }), 'plan');
  assert.equal(remoteCreateModeOf({}), undefined);
  assert.throws(() => remoteCreateModeOf({ permissionMode: 'yolo' }), /Unknown permission mode/);
  assert.throws(() => remoteCreateMode('yolo'), /permissionMode must be one of/);
});
