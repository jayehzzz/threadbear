// node --test web/src/picture-zoom.test.ts
// The same cases as desktop/core/src/picture_zoom.rs's tests, so the review
// pane zooms as the desktop viewer does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FITTED, MAX_ZOOM, STEP, actual, fitted, isZoomed, most, panBy, place, step, toggleAt, zoomAt, type Space } from './picture-zoom.ts';

/** A 2000 x 1000 picture in a 500 x 500 space: fitted 500 x 250. */
const big: Space = { natural: { w: 2000, h: 1000 }, view: { w: 500, h: 500 }, upscale: false };

test('fits centred, and only upscales a small one when asked', () => {
  assert.deepEqual(place(FITTED, big), { left: 0, top: 125, width: 500, height: 250 });
  const small = { ...big, natural: { w: 100, h: 50 } };
  assert.deepEqual(fitted(small), { w: 100, h: 50 });
  assert.equal(actual(small), 1);
  assert.deepEqual(fitted({ ...small, upscale: true }), { w: 500, h: 250 });
});

test('zooms about the point under the fingers', () => {
  const p = place(zoomAt(FITTED, big, 3, { x: 100, y: 200 }), big);
  assert.deepEqual(p, { left: 100 - 0.2 * 1500, top: 200 - 0.3 * 750, width: 1500, height: 750 });
});

test('clamps between fitted and eight times, or actual size', () => {
  assert.equal(zoomAt(FITTED, big, 0.2, { x: 250, y: 250 }).zoom, 1);
  assert.equal(zoomAt(FITTED, big, 100, { x: 250, y: 250 }).zoom, MAX_ZOOM);
  const huge = { ...big, natural: { w: 10_000, h: 5_000 } };
  assert.equal(most(huge), 20);
  assert.equal(zoomAt(FITTED, huge, 100, { x: 250, y: 250 }).zoom, 20);
});

test('pans only as far as the edges', () => {
  assert.deepEqual(panBy(FITTED, big, 30, 30), { zoom: 1, left: 0, top: 125 });
  let z = zoomAt(FITTED, big, 4, { x: 250, y: 250 });
  assert.deepEqual([place(z, big).left, place(z, big).top], [-750, -250]);
  z = panBy(z, big, 10_000, -10_000);
  assert.deepEqual([place(z, big).left, place(z, big).top], [0, -500]);
});

test('double-click goes to actual size and back', () => {
  const z = toggleAt(FITTED, big, { x: 0, y: 125 });
  assert.equal(z.zoom, 4);
  assert.deepEqual(toggleAt(z, big, { x: 0, y: 125 }), FITTED);
  assert.equal(toggleAt(FITTED, { ...big, natural: { w: 100, h: 50 } }, { x: 250, y: 250 }).zoom, 2);
});

test('keys fit and step', () => {
  let z = step(FITTED, big, 'closer');
  assert.equal(z.zoom, STEP);
  z = step(step(z, big, 'further'), big, 'further');
  assert.equal(z.zoom, 1);
  assert.equal(isZoomed(z), false);
  assert.equal(step(FITTED, big, 'actual').zoom, 4);
  assert.deepEqual(step(step(FITTED, big, 'actual'), big, 'fit'), FITTED);
});
