// node --test web/src/transcript-meta.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fold, type TurnMessage } from './turns.ts';
import { mapTurnAnchorIds, mapTurnMeta } from './transcript-meta.ts';

const at = (s: number) => new Date(Date.UTC(2026, 11, 10, 9, 0, s)).toISOString();

test('mapTurnAnchorIds preserves #turn-N numbering matching splitTurns', () => {
  const rows: TurnMessage[] = [
    { seq: 1, role: 'user', text: 'First', at: at(0) },
    { seq: 2, role: 'tool', text: 'Read a.ts', at: at(2) },
    { seq: 3, role: 'user', text: 'Second', at: at(10) },
    { seq: 4, role: 'assistant', text: 'Answer 2', at: at(14) },
    { seq: 5, role: 'user', text: 'Third', at: at(20) },
    { seq: 6, role: 'assistant', text: 'Answer 3', at: at(25) },
  ];
  const items = fold(rows, false);
  const anchors = mapTurnAnchorIds(items);
  assert.deepEqual([...anchors.entries()], [
    [0, 'turn-1'],
    [2, 'turn-2'],
    [4, 'turn-3'],
  ]);
});

test('mapTurnAnchorIds gives a leading partial turn turn-1', () => {
  const rows: TurnMessage[] = [
    { seq: 10, role: 'assistant', text: 'Partial tail', at: at(0) },
    { seq: 11, role: 'user', text: 'Follow-up', at: at(5) },
    { seq: 12, role: 'assistant', text: 'Reply', at: at(8) },
  ];
  const items = fold(rows, false);
  const anchors = mapTurnAnchorIds(items);
  assert.deepEqual([...anchors.entries()], [
    [0, 'turn-1'],
    [1, 'turn-2'],
  ]);
});

test('mapTurnMeta tracks surfaced work pictures so opening a fold never duplicates them', () => {
  const rows: TurnMessage[] = [
    { seq: 1, role: 'user', text: 'Check screenshot', at: at(0) },
    { seq: 2, role: 'assistant', text: 'Intermediate update', at: at(3) },
    { seq: 3, role: 'tool', text: 'Capture screen', at: at(5) },
    { seq: 4, role: 'assistant', text: 'Final answer', at: at(12) },
  ];
  const items = fold(rows, false);
  const after = new Map<number, string[]>([[2, ['shot-a.png']], [3, ['shot-b.png']]]);
  const meta = mapTurnMeta(items, after);
  assert.deepEqual(meta.workPics.get(4), ['shot-a.png', 'shot-b.png']);
  assert.equal(meta.surfacedSeqs.has(2), true);
  assert.equal(meta.surfacedSeqs.has(3), true);
  assert.equal(meta.durations.get(4), 12_000);
});
