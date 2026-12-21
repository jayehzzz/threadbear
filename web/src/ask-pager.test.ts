// The card of asks pages as the desktop does (composer_card.rs is_paged, composer.rs next_unanswered).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isPaged, nextUnanswered } from './ask-pager.ts';

test('one ask is never paged, however tall', () => {
  assert.equal(isPaged([{ action: 'x'.repeat(2000), options: ['a', 'b'] }]), false);
});

test('two older asks with a pair of answers each need room for the rows', () => {
  const ask = { action: 'Ship it?', options: ['Yes', 'No'] };
  assert.equal(isPaged([ask, ask]), true);
});

test('two short free answers fit and a third tips the card over 240', () => {
  const ask = { action: 'Which room?' };
  assert.equal(isPaged([ask, ask]), false);
  assert.equal(isPaged([ask, ask, ask]), true);
});

test('a long paragraph counts a line per 95 characters', () => {
  const short = { action: 'a'.repeat(50) };
  const long = { action: 'a'.repeat(300) };
  assert.equal(isPaged([short, short]), false);
  assert.equal(isPaged([long, short]), true);
});

test('the why joins the action, with a full stop when the action has none', () => {
  // Two asks of two lines each are 26 + 2 * (12 + 46 + 44) = 230, fits;
  // of three lines each, 276, pages. 40 + ". " + 148 is 190: two lines.
  const two = { action: 'a'.repeat(40), why: 'b'.repeat(148) };
  const three = { ...two, why: 'b'.repeat(149) };
  assert.equal(isPaged([two, two]), false);
  assert.equal(isPaged([three, three]), true);
  // An action that already ends a sentence takes no extra stop.
  const stopped = { action: `${'a'.repeat(39)}.`, why: 'b'.repeat(149) };
  assert.equal(isPaged([stopped, stopped]), false);
});

test('a description or a link adds a line to the card', () => {
  const short = { action: 'a'.repeat(96) };
  const ask = { action: 'Ship it?', options: ['Send'] };
  assert.equal(isPaged([short, ask]), false);
  assert.equal(isPaged([short, { ...ask, optionNotes: ['Send the release'] }]), true);
  assert.equal(isPaged([short, { ...ask, links: [{}] }]), true);
});

test('next unanswered wraps and counts this one last', () => {
  const by = { 0: 0, 2: 1 };
  assert.equal(nextUnanswered(0, 3, by, false), 1);
  assert.equal(nextUnanswered(1, 3, { 0: 0, 1: 0, 2: 0 }, true), null);
  assert.equal(nextUnanswered(1, 3, { 0: 0, 2: 0 }, true), 1);
  assert.equal(nextUnanswered(1, 3, { 0: 0, 2: 0 }, false), null);
  assert.equal(nextUnanswered(0, 0, {}, true), null);
});

test('a pick of -1 is unanswered', () => {
  assert.equal(nextUnanswered(0, 2, { 1: -1 }, false), 1);
});
