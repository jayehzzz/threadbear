// node --test web/src/pr-name.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pillName, type PrName } from './pr-name.ts';
import { createPrFacts, readPrFacts, type PrFact } from './pr-facts.ts';

// The cases the desktop app and the iPhone run too.
test('a link is a PR pill, or stays a link, as the shared cases say', () => {
  type Case = { name: string; input: { words: string; url: string; title?: string }; expect: PrName | null; differs?: Record<string, string> };
  const { cases } = JSON.parse(readFileSync(new URL('../../shared/cases/pr-names.json', import.meta.url), 'utf8')) as { cases: Case[] };
  assert.ok(cases.length > 20);
  for (const c of cases.filter((x) => !x.differs?.web)) assert.deepEqual(pillName(c.input.words, c.input.url, c.input.title) ?? null, c.expect, c.name);
});

const url = (n: number) => `https://github.com/acme/app/pull/${n}`;
const settle = () => new Promise((r) => setTimeout(r, 5));

test('pills on one page are asked about together, once, until the answer is old', async () => {
  let now = 0;
  const asked: string[][] = [];
  const facts = createPrFacts(async (urls) => (asked.push(urls), urls.map((u): PrFact => ({ url: u, state: 'open', title: 'T' }))), () => now, 0);
  let told = 0;
  facts.subscribe(() => told++);
  for (const n of [1, 2, 1]) facts.want(url(n));
  await settle();
  facts.want(url(1));
  await settle();
  assert.deepEqual(asked, [[url(1), url(2)]]);
  assert.equal(facts.get(url(1))?.title, 'T');
  assert.equal(told, 1);
  now = 61_000;
  facts.want(url(1));
  await settle();
  assert.deepEqual(asked.at(-1), [url(1)]);
});

test('a Mac that cannot answer leaves what was known, and is not asked again at once', async () => {
  let now = 0;
  let calls = 0;
  const facts = createPrFacts(async (urls) => {
    if (++calls === 1) return urls.map((u): PrFact => ({ url: u, state: 'open' }));
    throw new Error('offline');
  }, () => now, 0);
  facts.want(url(1));
  await settle();
  now = 61_000;
  facts.want(url(1));
  await settle();
  facts.want(url(1));
  await settle();
  assert.equal(calls, 2);
  assert.equal(facts.get(url(1))?.state, 'open');
});

test('more than one ask takes goes in more than one', async () => {
  const sizes: number[] = [];
  const facts = createPrFacts(async (urls) => (sizes.push(urls.length), []), () => 0, 0);
  for (let n = 1; n <= 45; n++) facts.want(url(n));
  await settle();
  assert.deepEqual(sizes, [40, 5]);
});

test('only a list of known states is read', () => {
  assert.deepEqual(readPrFacts([{ url: url(1), state: 'merged', title: 'A' }, { url: url(2), state: 'odd' }, null, { state: 'open' }, { url: url(3), state: 'draft', title: 5 }]), [
    { url: url(1), state: 'merged', title: 'A' },
    { url: url(3), state: 'draft' },
  ]);
  assert.deepEqual(readPrFacts(undefined), []);
});
