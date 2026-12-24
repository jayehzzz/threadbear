// Property tests for reading end_turn's arguments (src/needs.ts): whatever an
// agent sends, in today's form, the older one, or with fields nobody knows,
// the card comes out within its limits and means the same.
//
// Bug family "an end_turn call of an unexpected shape": a resumed session
// keeps the tool definition it first loaded and goes on calling the old form
// (docs/protocol/needs-you.md, "One reply"), and the card is drawn on three
// apps from what this reads.
//   165adb1af, fd94e14da  refuse ask fields written outside asks
//   2e17a3e84  a why that lists the options becomes their notes
//   dd235bcf4  "Nothing needed from you"
//   f1c3b4279  a CLI frame of an unexpected shape fails only itself
//
// PROP_RUNS=5000 for a deep pass; a failure prints PROP_REPLAY to rerun it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  archiveFromTool,
  askWhenFromTool,
  bylineFromTool,
  endTurnForm,
  MAX_ASKS,
  MAX_BYLINE,
  MAX_UNTIL,
  MAX_WAIT_FOR,
  needsFromText,
  needsFromTool,
  runsFromTool,
  snoozeFromTool,
  strayAskFields,
  summaryFromTool,
  waitForFromTool,
} from '../../src/needs.ts';
import { array, bool, chain, check, constant, elementOf, frequency, int, map, nastyString, oneOf, record, tuple, type Gen } from '../helpers/prop.ts';

type Json = string | number | boolean | null | undefined | Json[] | { [k: string]: Json };

// Strings an agent might put anywhere, short and long.
const text: Gen<string> = frequency<string>(
  [6, nastyString(30)],
  [2, elementOf('', ' ', 'Deploy it', '- one\n- two', 'https://example.com/x', '~/dev/x', 'review:abc', 'javascript:alert(1)', 'thread:not ok', 'nothing')],
  [1, map(int(100, 900), (n) => 'word '.repeat(n))],
);
const anyJson: Gen<Json> = (r, size) =>
  frequency<Json>(
    [5, text],
    [2, oneOf<Json>(int(-3, 12), constant(1.5), constant(true), constant(false), constant(null), constant(undefined))],
    [size > 2 ? 2 : 0, array((rr) => anyJson(rr, Math.floor(size / 2)), { max: 5 })],
    [size > 2 ? 2 : 0, map(array(tuple(elementOf('__proto__', 'constructor', 'label', 'url', 'x', 'question'), (rr: Parameters<Gen<Json>>[0]) => anyJson(rr, Math.floor(size / 2))), { max: 4 }), (kv) => Object.fromEntries(kv))],
  )(r, size);

// end_turn calls, in either form, with every field sometimes wrong.
const option: Gen<Json> = frequency<Json>([3, text], [3, record({ label: text, does: oneOf<Json>(text, constant(undefined)) })], [1, anyJson]);
const link: Gen<Json> = frequency<Json>([4, record({ title: text, url: text })], [1, anyJson]);
const ask: Gen<Record<string, Json>> = record({
  action: frequency<Json>([2, text], [2, constant(undefined)], [1, anyJson]),
  question: frequency<Json>([2, text], [2, constant(undefined)]),
  why: frequency<Json>([1, text], [3, constant(undefined)]),
  where: frequency<Json>([1, text], [3, constant(undefined)]),
  options: frequency<Json>([3, array(option, { max: 9 })], [1, anyJson]),
  suggested: frequency<Json>([2, int(-1, 9)], [1, anyJson]),
  links: frequency<Json>([2, array(link, { max: 5 })], [1, anyJson]),
});
const call: Gen<Record<string, Json>> = record({
  needs: frequency<Json>([3, constant(undefined)], [2, constant('you')], [2, constant('nothing')], [1, anyJson]),
  asks: frequency<Json>([4, array(ask, { max: 14 })], [1, anyJson]),
  next: frequency<Json>([3, array(frequency<Json>([3, text], [1, elementOf('Same one', 'Same one ')]), { max: 7 })], [1, anyJson]),
  nextPick: frequency<Json>([2, constant(undefined)], [1, constant('one')], [1, anyJson]),
  nextSuggested: frequency<Json>([2, int(-1, 7)], [1, anyJson]),
  askWhen: elementOf<Json>(undefined, 'now', 'jobsEnd', 'later'),
  summary: frequency<Json>([3, constant(undefined)], [2, array(text, { max: 11 })], [1, anyJson]),
  archive: elementOf<Json>(undefined, true, false, 'true'),
  snooze: frequency<Json>([3, constant(undefined)], [1, elementOf('2h', 'off', ' ', 'tomorrow')], [1, anyJson]),
  waitFor: frequency<Json>([3, constant(undefined)], [2, array(frequency<Json>([2, elementOf('a', 'b', ' a ', '')], [2, record({ thread: elementOf<Json>('a', 'c', 7), until: text })]), { max: 8 })], [1, anyJson]),
  waitForRuns: frequency<Json>([3, constant(undefined)], [1, constant(true)], [1, array(elementOf<Json>('123', 'https://github.com/o/r/actions/runs/9', 'x', { run: 5, repo: 'o/r' }), { max: 7 })]),
  byline: frequency<Json>([3, constant(undefined)], [2, text]),
});
const strip = (o: Record<string, Json>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
const callGen = map(call, (c) => strip({ ...c, asks: Array.isArray(c.asks) ? c.asks.map((a) => (a && typeof a === 'object' && !Array.isArray(a) ? strip(a as Record<string, Json>) : a)) : c.asks }));

const LINK_URL = /^(?:https?:\/\/|file:\/\/|\/|~\/|(?:review|thread):[\w-]+$)/i;

// Whether every string in it is whole: a half the agent sent stays (the JSON
// repair takes it on the way out), but a cut must never make one.
const whole = (v: unknown): boolean => (typeof v === 'string' ? v.isWellFormed() : Array.isArray(v) ? v.every(whole) : v && typeof v === 'object' ? Object.values(v).every(whole) : true);

function within(n: ReturnType<typeof needsFromTool>, input: unknown): void {
  if (!n) return;
  assert.ok(n.needs === 'you' || n.needs === 'nothing');
  if (n.needs === 'nothing') assert.equal(n.asks, undefined);
  assert.ok((n.asks?.length ?? 0) <= MAX_ASKS, 'at most 10 asks');
  for (const a of n.asks ?? []) {
    assert.ok(a.action && a.action.length <= 500, 'an action, at most 500 characters');
    assert.equal(a.action, a.action.trim());
    if (whole(input)) assert.ok(whole(a), 'a cut made half a character');
    assert.ok((a.options?.length ?? 0) <= 6, 'at most 6 options');
    for (const o of a.options ?? []) assert.ok(o && o.length <= 200);
    if (a.optionNotes) assert.equal(a.optionNotes.length, a.options?.length, 'a note per option');
    if (a.suggested !== undefined) assert.ok(Number.isInteger(a.suggested) && a.suggested >= 0 && a.suggested < (a.options?.length ?? 0), 'suggested is an option');
    assert.ok((a.links?.length ?? 0) <= 3, 'at most 3 links');
    for (const l of a.links ?? []) assert.ok(l.title && LINK_URL.test(l.url), `a link that opens: ${l.url}`);
  }
  assert.ok((n.next?.length ?? 0) <= 3, 'at most 3 follow-ups');
  for (const x of n.next ?? []) assert.ok(x.length <= 1000);
  assert.equal(new Set(n.next ?? []).size, n.next?.length ?? 0, 'follow-ups once each');
  if (n.nextSuggested !== undefined) assert.ok(n.nextPick === 'one' && n.nextSuggested >= 0 && n.nextSuggested < n.next!.length);
}

test('reading any end_turn call never throws, and the card stays within its limits', async () => {
  await check('needs limits', frequency<Json>([4, callGen], [1, anyJson]), (input) => {
    const n = needsFromTool(input);
    within(n, input);
    const summary = summaryFromTool(input);
    assert.ok(!summary || (summary.length <= 8 && summary.every((b) => b && b.length <= 400)));
    const waits = waitForFromTool(input);
    assert.ok(!waits || (waits.length <= MAX_WAIT_FOR && new Set(waits.map((w) => w.id)).size === waits.length && waits.every((w) => w.id.trim() === w.id && (w.until?.length ?? 0) <= MAX_UNTIL)));
    const byline = bylineFromTool(input);
    assert.ok(byline === undefined || (byline.length <= MAX_BYLINE && !/\s\s|\n/.test(byline)));
    endTurnForm(input);
    askWhenFromTool(input);
    strayAskFields(input);
    // Put away only when nothing is needed: archive, snooze, waitFor, runs.
    if (archiveFromTool(input) || snoozeFromTool(input) !== undefined || waits || runsFromTool(input)) assert.equal(n?.needs, 'nothing', 'put away while asking');
  }, { runs: 150 });
});

test('the text fallback never throws and stays within the same limits', async () => {
  const reply = map(array(frequency<string>([3, nastyString(20)], [2, elementOf('\n', '\n\n', '**What I need from you**\n', '1. ', '- ', '1.', '** **', 'Nothing needed from you.', '## What I need from you:\n')]), { max: 30 }), (p) => p.join(''));
  await check('needs from text', reply, (t) => within(needsFromText(t), t));
});

// The same ask in One reply's form ({ question, options: [{ label }] }) and
// the one before it ({ action, options: [label] }).
const sameAsk = record({ words: text, labels: array(text, { max: 7 }), suggested: int(-1, 7), links: array(link, { max: 4 }) });

test('an ask in the older form reads the same as in today\'s', async () => {
  await check('old form = new form', array(sameAsk, { min: 1, max: 4 }), (asks) => {
    const older = needsFromTool({ asks: asks.map((a) => ({ action: a.words, options: a.labels, suggested: a.suggested, links: a.links })) });
    const today = needsFromTool({ asks: asks.map((a) => ({ question: a.words, options: a.labels.map((label) => ({ label })), suggested: a.suggested, links: a.links })) });
    assert.deepEqual(older, today);
  });
});

test('fields nobody knows, at the top or in an ask, change nothing', async () => {
  const extra = array(tuple(map(elementOf('mood', 'priority', 'v2', 'meta', 'zz'), (k) => `${k}_x`), anyJson), { max: 3 });
  await check('unknown fields', chain(callGen, (c) => tuple(constant(c), extra, extra)), ([c, top, inAsk]) => {
    const asks = Array.isArray(c.asks) ? c.asks.map((a) => (a && typeof a === 'object' && !Array.isArray(a) ? { ...a, ...Object.fromEntries(inAsk) } : a)) : c.asks;
    const more = { ...c, ...Object.fromEntries(top), ...(c.asks === undefined ? {} : { asks }) };
    assert.deepEqual(needsFromTool(more), needsFromTool(c));
    assert.deepEqual(waitForFromTool(more), waitForFromTool(c));
    assert.equal(snoozeFromTool(more), snoozeFromTool(c));
    assert.equal(archiveFromTool(more), archiveFromTool(c));
  });
});

test('needs left out comes from the asks: you with any, nothing without', async () => {
  await check('needs left out', callGen, (c) => {
    const { needs, ...rest } = c;
    if (needs !== undefined) return;
    const n = needsFromTool(rest);
    if (n?.asks?.length) assert.deepEqual(n, needsFromTool({ ...rest, needs: 'you' }));
    else assert.deepEqual(n, needsFromTool({ ...rest, needs: 'nothing' }));
  });
});

test('a call that says nothing is needed never carries asks, whatever else it has', async () => {
  await check('nothing has no asks', map(tuple(callGen, bool), ([c]) => ({ ...c, needs: 'nothing' })), (c) => {
    const n = needsFromTool(c);
    assert.equal(n?.needs, 'nothing');
    assert.equal(n?.asks, undefined);
  });
});

// Were bugs (cross-lab review, 4 Dec): an item with only a marker or only
// marks drew an empty or "1." card, and an empty "- " set the list's kind,
// so the numbered asks after it became one.
test('the text fallback: an item with no words is no ask, and sets nothing', () => {
  const h = '## What I need from you\n';
  assert.deepEqual(needsFromText(`${h}1.`), { needs: 'nothing' });
  assert.deepEqual(needsFromText(`${h}1. ** **`), { needs: 'nothing' });
  assert.deepEqual(needsFromText(`${h}** **`), { needs: 'nothing' });
  assert.deepEqual(needsFromText(`${h}- \n1. Do A\n2. Do B`), { needs: 'you', asks: [{ action: 'Do A' }, { action: 'Do B' }] });
  assert.deepEqual(needsFromText(`${h}- ** **\n1. Do A\n2. Do B`), { needs: 'you', asks: [{ action: 'Do A' }, { action: 'Do B' }] });
  assert.deepEqual(needsFromText(`${h}- ** **\n\nPlease approve the deploy.`), { needs: 'you', asks: [{ action: 'Please approve the deploy.' }] });
  assert.deepEqual(needsFromText(`${h}1. Approve it\n2. ** **`), { needs: 'you', asks: [{ action: 'Approve it' }] });
  // Review panel: an item's words on its next line, after a bare marker or
  // marks, with its own nested options.
  assert.deepEqual(needsFromText(`${h}1. \n Open Settings.\n2. Enter the code.`), { needs: 'you', asks: [{ action: 'Open Settings.' }, { action: 'Enter the code.' }] });
  assert.deepEqual(needsFromText(`${h}1.\n Open Settings.\n2. Enter the code.`), { needs: 'you', asks: [{ action: 'Open Settings.' }, { action: 'Enter the code.' }] });
  assert.deepEqual(
    needsFromText('**What I need from you**\n1. ** **\n   Approve the deploy\n   - Option A\n   - Option B\n2. Check logs')?.asks?.map((a) => a.action),
    ['Approve the deploy Option A Option B', 'Check logs'],
  );
  // Round 4: marks, then the item's words on the next line.
  assert.deepEqual(needsFromText(`${h}1. ** **\n   Open Settings.\n2. Enter the code.`), { needs: 'you', asks: [{ action: 'Open Settings.' }, { action: 'Enter the code.' }] });
});
