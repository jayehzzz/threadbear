// node --test web/src/council-bar.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { command, marks, pendingWords, pressTaken, soFar, stageLabel, type CouncilBar } from './council-bar.ts';

const bar: CouncilBar = { stage: 'measuring', startedAt: '2026-12-20T10:00:00.000Z', canFinish: true, models: [{ name: 'Grok', status: 'Grok running Evidence 1', active: true }] };
const start = Date.parse(bar.startedAt);

test('the stage bar lights the stage it is at, and none it does not know', () => {
  assert.deepEqual(marks(bar), ['done', 'now', 'ahead', 'ahead']);
  assert.deepEqual(marks({ ...bar, stage: 'answer' }), ['ahead', 'ahead', 'ahead', 'ahead']);
  assert.equal(stageLabel(bar, 2), 'Attacks');
  assert.equal(stageLabel({ ...bar, round: 3 }, 2), 'Attacks (round 3)');
});

test('the minutes so far, and a press shown at once until it took', () => {
  assert.equal(soFar(bar, start + 5_000), '1 min so far');
  assert.equal(soFar(bar, start + 16 * 60_000), '16 min so far');
  assert.equal(soFar(bar, start + 75 * 60_000), '1 h 15 min so far');
  assert.equal(pendingWords(bar, 'stop'), 'Stopping…');
  assert.equal(pendingWords(bar), undefined);
  assert.equal(pendingWords({ ...bar, finishing: true }), 'Finishing early');
  assert.equal(pressTaken(bar, 'finish'), false);
  assert.equal(pressTaken({ ...bar, finishing: true }, 'finish'), true);
  assert.equal(pressTaken(undefined, 'stop'), true);
  assert.equal(command('finish'), '/council finish');
});
