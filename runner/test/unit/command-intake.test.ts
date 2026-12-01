import test from 'node:test';
import assert from 'node:assert/strict';
import { CommandIntake } from '../../src/command-intake.ts';

type Cmd = { commandId: string; threadId?: string; createdAt: number };

test('normal command lifecycle: absent -> taking -> running -> finishing -> absent', async () => {
  const intake = new CommandIntake<Cmd>();
  const c: Cmd = { commandId: 'c1', threadId: 't1', createdAt: 100 };

  assert.equal(intake.enter(c), true);
  assert.equal(intake.stateOf('c1')?.phase, 'taking');
  assert.equal(intake.enter(c), false, 'dedupes while taking');

  const attempt = intake.ensureAttempt('c1', () => 'att-1');
  assert.equal(attempt, 'att-1');

  intake.takeResolved('c1', true);
  assert.equal(intake.stateOf('c1')?.phase, 'running');
  assert.equal(intake.enter(c), false, 'dedupes while running');

  let sent = 0;
  await intake.runFinish('c1', { ok: true }, async () => { sent++; }, { maxTries: 3, isPermanent: () => false });
  assert.equal(sent, 1);
  assert.equal(intake.stateOf('c1'), undefined);
  assert.equal(intake.size, 0);
});

test('transient take failure keeps attempt UUID and blocks later commands on the same thread', () => {
  const intake = new CommandIntake<Cmd>();
  const c1: Cmd = { commandId: 'c1', threadId: 't1', createdAt: 100 };
  const c2: Cmd = { commandId: 'c2', threadId: 't1', createdAt: 200 };

  assert.equal(intake.enter(c1), true);
  assert.equal(intake.ensureAttempt('c1', () => 'att-1'), 'att-1');
  intake.takeFailed('c1', false);
  assert.equal(intake.stateOf('c1')?.phase, 'retryTake');

  assert.equal(intake.enter(c2), true);
  assert.equal(intake.hasEarlierRetryTake('t1', 'c2', 200), true);
  intake.deferTake('c2');
  assert.equal(intake.stateOf('c2')?.phase, 'retryTake');

  // Retry order is oldest-first and reuses c1's attempt UUID.
  assert.deepEqual(intake.retryableTakes().map((x) => x.commandId), ['c1', 'c2']);
  assert.equal(intake.enter(c1), true);
  assert.equal(intake.ensureAttempt('c1', () => 'att-2'), 'att-1', 'reuses original attempt UUID');

  // Permanent refusal drops c1 completely.
  intake.takeFailed('c1', true);
  assert.equal(intake.stateOf('c1'), undefined);
});

test('transient finish failure moves to retryFinish, prevents re-taking, and drops after maxTries', async () => {
  const intake = new CommandIntake<Cmd>();
  const c: Cmd = { commandId: 'c1', threadId: 't1', createdAt: 100 };
  intake.enter(c);
  intake.takeResolved('c1', true);

  const fail = async () => { throw new Error('network down'); };
  await intake.runFinish('c1', { ok: true }, fail, { maxTries: 2, isPermanent: () => false });
  assert.equal(intake.stateOf('c1')?.phase, 'retryFinish');
  assert.equal(intake.hasUnfinished('c1'), true);
  assert.equal(intake.enter(c), false, 'stale pendingCommands push cannot re-take a command in retryFinish');

  await intake.runFinish('c1', { ok: true }, fail, { retry: true, maxTries: 2, isPermanent: () => false });
  assert.equal(intake.stateOf('c1')?.phase, 'retryFinish');

  // Third failure exceeds maxTries (2) -> dropped to absent.
  await intake.runFinish('c1', { ok: true }, fail, { retry: true, maxTries: 2, isPermanent: () => false });
  assert.equal(intake.stateOf('c1'), undefined);
  assert.equal(intake.hasUnfinished('c1'), false);
});

test('deferredFinish stays held while box is saving and flushes once saving ends', async () => {
  const intake = new CommandIntake<Cmd>();
  const c: Cmd = { commandId: 'c1', threadId: 't1', createdAt: 100 };
  intake.enter(c);
  intake.takeResolved('c1', true);
  intake.deferFinishForSave('c1', { ok: true });

  assert.equal(intake.stateOf('c1')?.phase, 'deferredFinish');
  assert.equal(intake.nonDeferredRetryFinishes().length, 0, 'excluded from pre-save barrier');
  assert.equal(intake.retryableFinishes(true).length, 0, 'held while box saving');
  assert.equal(intake.retryableFinishes(false).length, 1, 'eligible once save ends');

  let sent = 0;
  await intake.runFinish('c1', { ok: true }, async () => { sent++; }, { retry: true, maxTries: 3, isPermanent: () => false });
  assert.equal(sent, 1);
  assert.equal(intake.stateOf('c1'), undefined);
});

test('concurrent retry waits on in-flight finish and skips duplicate send when first succeeds', async () => {
  const intake = new CommandIntake<Cmd>();
  const c: Cmd = { commandId: 'c1', threadId: 't1', createdAt: 100 };
  intake.enter(c);
  intake.takeResolved('c1', true);

  let resolveFirst!: () => void;
  let sends = 0;
  const first = intake.runFinish('c1', { ok: true }, () => new Promise<void>((r) => { sends++; resolveFirst = r; }), { maxTries: 3, isPermanent: () => false });
  assert.equal(intake.stateOf('c1')?.phase, 'finishing');

  // Pre-save barrier / heartbeat retry arrives while first finish is still in flight.
  const second = intake.runFinish('c1', { ok: true }, async () => { sends++; }, { retry: true, maxTries: 3, isPermanent: () => false });
  await Promise.resolve();
  resolveFirst();
  await Promise.all([first, second]);
  assert.equal(sends, 1, 'second retry sees first succeeded and skips duplicate send');
  assert.equal(intake.stateOf('c1'), undefined);
});

test('three+ overlapping finishes preserve tail and serialize retries with no microtask gap', async () => {
  const intake = new CommandIntake<Cmd>();
  const c: Cmd = { commandId: 'c1', threadId: 't1', createdAt: 100 };
  intake.enter(c);
  intake.takeResolved('c1', true);

  let rejectFirst!: (e: Error) => void;
  let sends = 0;
  const p1 = intake.runFinish('c1', { ok: true }, () => new Promise<void>((_, rej) => { sends++; rejectFirst = rej; }), { maxTries: 5, isPermanent: () => false });
  const p2 = intake.runFinish('c1', { ok: true }, async () => { sends++; throw new Error('still down'); }, { retry: true, maxTries: 5, isPermanent: () => false });
  const p3 = intake.runFinish('c1', { ok: true }, async () => { sends++; }, { retry: true, maxTries: 5, isPermanent: () => false });

  await Promise.resolve();
  // Active finish promise tracks the FULL tail (p3).
  assert.equal(intake.activeFinishPromises()[0], p3);
  rejectFirst(new Error('blip'));
  await Promise.all([p1, p2, p3]);
  assert.equal(sends, 3);
  assert.equal(intake.stateOf('c1'), undefined);
});

test('hasEarlierRetryTake still blocks a later command when the earlier command re-entered taking from retryTake', () => {
  const intake = new CommandIntake<Cmd>();
  const c1: Cmd = { commandId: 'c1', threadId: 't1', createdAt: 100 };
  const c2: Cmd = { commandId: 'c2', threadId: 't1', createdAt: 200 };

  intake.enter(c1);
  intake.takeFailed('c1', false);
  // c2 enters while c1 is in retryTake, then heartbeat re-enters c1 into taking.
  intake.enter(c2);
  intake.enter(c1);
  assert.equal(intake.stateOf('c1')?.phase, 'taking');
  assert.equal(intake.hasEarlierRetryTake('t1', 'c2', 200), true, 'c1 re-entered from retryTake still blocks c2');
});
