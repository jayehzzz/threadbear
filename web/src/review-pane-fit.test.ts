// node --test web/src/review-pane-fit.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FIT_FLOOR, fitWidth, PAGE_WIDTH, pageLayout } from './review-pane-fit.ts';

test('a shot that fits keeps the full width', () => {
  assert.equal(fitWidth(500, 600, 1), 500);
  assert.equal(fitWidth(500, 312.5, 1.6), 500);
});

test('a square shot taller than the room left narrows to fit it', () => {
  // The phone review: 1600 x 1600 stills in a 490 pt column with 450 pt left.
  assert.equal(fitWidth(490, 450, 1), 450);
  // A tall one keeps its shape.
  assert.equal(fitWidth(490, 400, 0.5), 200);
});

test('never shrinks past the floor: a cramped pane scrolls instead', () => {
  assert.equal(fitWidth(490, 120, 1), FIT_FLOOR);
  assert.equal(fitWidth(150, 120, 1), 150);
});

test('nothing measured yet leaves the full width', () => {
  assert.equal(fitWidth(0, 400, 1), 0);
  assert.equal(fitWidth(490, 0, 1), 490);
  assert.equal(fitWidth(490, 400, 0), 490);
});

test('a page is laid out at the size it says, or 1024 wide in its still\'s shape', () => {
  assert.deepEqual(pageLayout(1, 1280, 800), { width: 1280, height: 800, aspect: 1.6 });
  assert.deepEqual(pageLayout(1), { width: PAGE_WIDTH, height: 1024, aspect: 1 });
  assert.deepEqual(pageLayout(2, 1280), { width: PAGE_WIDTH, height: 512, aspect: 2 }, 'half a size is none');
});
