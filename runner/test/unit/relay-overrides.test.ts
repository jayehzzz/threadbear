import test from 'node:test';
import assert from 'node:assert/strict';
import { CHANGED_MS, FLIP_GRACE_MS, PUT_AWAY, RelayOverrides, UNTIL_RESTART } from '../../src/relay-overrides.ts';

const T = 't-remote-1';

test('normal archive lifecycle: idle -> pending -> settling -> idle with zero flicker', () => {
  const o = new RelayOverrides();
  const tok = o.begin(T, 'archivedAt', '2026-11-30T01:00:00Z', 1000);
  assert.equal(o.stateOf(T, 'archivedAt')?.phase, 'pending');

  // Stale row arriving WHILE the command is in flight cannot clear or overwrite pending.
  const during = o.apply(T, { title: 'Hi', waitState: 'done' }, true, false, 1500);
  assert.equal(during.out.archivedAt, '2026-11-30T01:00:00Z');
  assert.equal(during.activeNonEffort, true);
  assert.equal(o.stateOf(T, 'archivedAt')?.phase, 'pending');

  // Command finishes while backend row is still unarchived -> transitions to settling.
  assert.equal(o.confirm(T, 'archivedAt', tok, '2026-11-30T01:00:00Z', 2000, { hasRow: true, rowValue: undefined }), true);
  assert.equal(o.stateOf(T, 'archivedAt')?.phase, 'settling');

  // Stale row during settling stays overlaid.
  const stale = o.apply(T, { title: 'Hi', waitState: 'done' }, true, false, 2500);
  assert.equal(stale.out.archivedAt, '2026-11-30T01:00:00Z');
  assert.equal(stale.activeNonEffort, true);

  // Remote runner's ThreadIndex flushes archivedAt (with its own timestamp) -> converges to idle.
  const caughtUp = o.apply(T, { title: 'Hi', archivedAt: '2026-11-30T01:00:02Z', waitState: 'archived' }, true, false, 3000);
  assert.equal(caughtUp.out.archivedAt, '2026-11-30T01:00:02Z');
  assert.equal(caughtUp.activeNonEffort, false);
  assert.equal(o.stateOf(T, 'archivedAt'), undefined);
  assert.equal(o.size, 0);

  // Subsequent phone unarchive wins immediately.
  const phoneUnarchived = o.apply(T, { title: 'Hi', waitState: 'done' }, true, false, 3500);
  assert.equal(phoneUnarchived.out.archivedAt, undefined);
});

test('failed command transitions pending -> idle without leaking override', () => {
  const o = new RelayOverrides();
  const tok = o.begin(T, 'archivedAt', '2026-11-30T01:00:00Z', 1000);
  assert.equal(o.apply(T, { title: 'Hi' }, true, false, 1200).out.archivedAt, '2026-11-30T01:00:00Z');

  assert.equal(o.cancel(T, 'archivedAt', tok), true);
  assert.equal(o.stateOf(T, 'archivedAt'), undefined);
  assert.equal(o.apply(T, { title: 'Hi' }, true, false, 1300).out.archivedAt, undefined);
});

test('rapid Archive -> Undo: superseded Archive cannot clobber Undo, and delayed Archive row does not flicker', () => {
  const o = new RelayOverrides();
  // 1. Archive starts (token 1)
  const tokArchive = o.begin(T, 'archivedAt', '2026-11-30T01:00:00Z', 1000);
  // 2. Undo starts before Archive finishes (token 2, supersedes token 1)
  const tokUndo = o.begin(T, 'archivedAt', undefined, 1200);
  assert.equal(o.stateOf(T, 'archivedAt')?.phase, 'pending');
  assert.equal(o.stateOf(T, 'archivedAt')?.token, tokUndo);

  // 3. Archive (token 1) finishes late: ignored because token 2 is current.
  assert.equal(o.confirm(T, 'archivedAt', tokArchive, '2026-11-30T01:00:00Z', 1400, { hasRow: true, rowValue: undefined }), false);
  assert.equal(o.apply(T, { archivedAt: '2026-11-30T01:00:00Z' }, true, false, 1450).out.archivedAt, undefined);

  // 4. Undo (token 2) finishes while Convex row is STILL unarchived (pre-Archive):
  // must stay settling (sawDifferent: false) so a delayed Archive flush cannot flicker!
  assert.equal(o.confirm(T, 'archivedAt', tokUndo, undefined, 1600, { hasRow: true, rowValue: undefined }), true);
  const st = o.stateOf(T, 'archivedAt');
  assert.equal(st?.phase, 'settling');
  assert.equal(st?.sawDifferent, false);

  // Pre-Archive unarchived row arrives: does NOT prematurely clear settling.
  assert.equal(o.apply(T, { title: 'Hi' }, true, false, 1700).out.archivedAt, undefined);
  assert.equal(o.stateOf(T, 'archivedAt')?.phase, 'settling');

  // 5. Delayed Archive flush from token 1 arrives: overlaid as unarchived (NO FLICKER!), flips sawDifferent = true.
  const mid = o.apply(T, { title: 'Hi', archivedAt: '2026-11-30T01:00:00Z' }, true, false, 2000);
  assert.equal(mid.out.archivedAt, undefined);
  assert.equal(o.stateOf(T, 'archivedAt')?.phase, 'settling');
  assert.equal((o.stateOf(T, 'archivedAt') as { sawDifferent?: boolean }).sawDifferent, true);

  // 6. Final Undo flush from token 2 arrives: now sawDifferent is true -> converges to idle!
  const done = o.apply(T, { title: 'Hi' }, true, false, 3000);
  assert.equal(done.out.archivedAt, undefined);
  assert.equal(o.stateOf(T, 'archivedAt'), undefined);
});

test('rapid Archive -> Undo coalesced on remote runner expires cleanly after FLIP_GRACE_MS', () => {
  const o = new RelayOverrides();
  o.begin(T, 'archivedAt', '2026-11-30T01:00:00Z', 1000);
  const tokUndo = o.begin(T, 'archivedAt', undefined, 1100);
  o.confirm(T, 'archivedAt', tokUndo, undefined, 1200, { hasRow: true, rowValue: undefined });
  assert.equal(o.stateOf(T, 'archivedAt')?.phase, 'settling');

  // Before FLIP_GRACE_MS, stays armed.
  o.sweep(1200 + FLIP_GRACE_MS - 1);
  assert.equal(o.stateOf(T, 'archivedAt')?.phase, 'settling');

  // At FLIP_GRACE_MS, expires to idle.
  o.sweep(1200 + FLIP_GRACE_MS);
  assert.equal(o.stateOf(T, 'archivedAt'), undefined);
});

test('sweep never expires an in-flight pending override, only settled ones past CHANGED_MS', () => {
  const o = new RelayOverrides();
  const tokPending = o.begin(T, 'snoozedUntil', PUT_AWAY, 1000);
  const tokSettling = o.begin(T, 'effort', 'low', 1000, { hadRow: true, was: 'medium' });
  o.confirm(T, 'effort', tokSettling, 'low', 1500, { hasRow: true, rowValue: 'medium', hadRow: true, was: 'medium' });

  // Advance past CHANGED_MS (e.g. hibernateWhen LLM taking 90s): pending stays, settling expires.
  const { expiredEffortThreads } = o.sweep(1500 + CHANGED_MS);
  assert.deepEqual(expiredEffortThreads, [T]);
  assert.equal(o.stateOf(T, 'effort'), undefined);
  assert.equal(o.stateOf(T, 'snoozedUntil')?.phase, 'pending');
  assert.equal(o.stateOf(T, 'snoozedUntil')?.token, tokPending);
});

test('PUT_AWAY on an already-snoozed thread only clears when a new snooze timestamp arrives', () => {
  const o = new RelayOverrides();
  const oldTime = '2026-12-01T00:00:00.000Z';
  const tok = o.begin(T, 'snoozedUntil', PUT_AWAY, 1000, { was: oldTime });
  o.confirm(T, 'snoozedUntil', tok, PUT_AWAY, 2000, { hasRow: true, rowValue: oldTime, was: oldTime });
  assert.equal(o.stateOf(T, 'snoozedUntil')?.phase, 'settling');

  // Old snooze time does not clear PUT_AWAY.
  const stale = o.apply(T, { snoozedUntil: oldTime }, true, false, 2500);
  assert.equal(stale.out.snoozedUntil, UNTIL_RESTART);
  assert.equal(o.stateOf(T, 'snoozedUntil')?.phase, 'settling');

  // New snooze time clears PUT_AWAY immediately.
  const fresh = o.apply(T, { snoozedUntil: '2026-12-05T09:00:00.000Z' }, true, false, 3000);
  assert.equal(fresh.out.snoozedUntil, '2026-12-05T09:00:00.000Z');
  assert.equal(o.stateOf(T, 'snoozedUntil'), undefined);
});

test('rapid 3-way effort change (low -> high -> medium) ignores delayed intermediate high row', () => {
  const o = new RelayOverrides();
  // Baseline watched row has effort: 'low'.
  const tok1 = o.begin(T, 'effort', 'high', 1000, { hadRow: true, was: 'low' });
  const tok2 = o.begin(T, 'effort', 'medium', 1100, { hadRow: true, was: 'low' });
  assert.equal(o.confirm(T, 'effort', tok1, 'high', 1200, { hasRow: true, rowValue: 'low', hadRow: true, was: 'low' }), false);
  assert.equal(o.confirm(T, 'effort', tok2, 'medium', 1300, { hasRow: true, rowValue: 'low', hadRow: true, was: 'low' }), true);

  // Delayed 'high' row arrives: must NOT clear 'medium' even though 'high' !== 'low'!
  const mid = o.apply(T, { effort: 'high' }, true, true, 1500);
  assert.equal(mid.out.effort, 'medium');
  assert.equal(o.stateOf(T, 'effort')?.phase, 'settling');

  // Final 'medium' row arrives: converges cleanly to idle.
  const done = o.apply(T, { effort: 'medium' }, true, true, 1800);
  assert.equal(done.out.effort, 'medium');
  assert.equal(o.stateOf(T, 'effort'), undefined);
});

test('failed superseding Undo restores earlier confirmed Archive fallback into settling', () => {
  const o = new RelayOverrides();
  // Case 1: Archive confirms while Undo is in flight, then Undo fails.
  const tokArch = o.begin(T, 'archivedAt', '2026-11-30T01:00:00Z', 1000);
  const tokUndo = o.begin(T, 'archivedAt', undefined, 1100);
  assert.equal(o.confirm(T, 'archivedAt', tokArch, '2026-11-30T01:00:00Z', 1200, { hasRow: true, rowValue: undefined }), false);
  assert.equal(o.cancel(T, 'archivedAt', tokUndo, 1300), true);
  assert.equal(o.stateOf(T, 'archivedAt')?.phase, 'settling');
  assert.equal(o.apply(T, { title: 'Hi' }, true, false, 1400).out.archivedAt, '2026-11-30T01:00:00Z');

  // Case 2: Undo starts during Archive's settling state and fails -> Archive settling stays intact.
  const tokUndo2 = o.begin(T, 'archivedAt', undefined, 1500);
  assert.equal(o.cancel(T, 'archivedAt', tokUndo2, 1600), true);
  assert.equal(o.stateOf(T, 'archivedAt')?.phase, 'settling');
  assert.equal(o.apply(T, { title: 'Hi' }, true, false, 1700).out.archivedAt, '2026-11-30T01:00:00Z');
});

test('older opToken rememberConfirmed cannot overwrite newer settling override', () => {
  const o = new RelayOverrides();
  const tokLogin = o.allocToken();
  o.begin(T, 'accountId', 'B', 1000, undefined, tokLogin);
  const tokModel = o.allocToken();
  o.begin(T, 'model', 'opus', 1050, undefined, tokModel);

  // Newer model pick confirms first -> settling(token = tokModel).
  o.confirm(T, 'model', tokModel, 'opus', 1100, { hasRow: true, rowValue: 'sonnet' });
  // Older login switch finishes late with applied.model = 'sonnet': must NOT clobber 'opus'!
  o.rememberConfirmed(T, 'model', 'sonnet', 1200, { hasRow: true, rowValue: 'sonnet' }, tokLogin);
  assert.equal(o.apply(T, { model: 'sonnet' }, true, false, 1300).out.model, 'opus');
});

test('newer coupled confirmation supersedes an older still-pending override on that field', () => {
  const o = new RelayOverrides();
  // tok1 (older): sets effort = 'high' (still pending).
  const tokEffort = o.allocToken();
  o.begin(T, 'effort', 'high', 1000, { hadRow: true, was: 'low' }, tokEffort);
  // tok2 (newer): model change that clears unsupported effort to undefined; confirms FIRST!
  const tokModel = o.allocToken();
  o.begin(T, 'model', 'haiku', 1050, undefined, tokModel);
  o.rememberConfirmed(T, 'effort', undefined, 1100, { hasRow: true, rowValue: 'low', hadRow: true, was: 'low' }, tokModel);

  // Older tok1 confirms late with 'high': must be ignored as superseded!
  assert.equal(o.confirm(T, 'effort', tokEffort, 'high', 1150, { hasRow: true, rowValue: 'low', hadRow: true, was: 'low' }), false);
  assert.equal(o.apply(T, { effort: 'low' }, true, true, 1200).out.effort, undefined);
});
