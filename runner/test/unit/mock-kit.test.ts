// The mock kit (shared/mock-kit) reads the desktop app's look out of its Rust.
// These fail when a value it reads has moved or changed shape, so mockups
// can't quietly stop looking like the app.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { pageSize } from '../../src/review-media.ts';

const KIT = path.resolve(import.meta.dirname, '../../../shared/mock-kit');
const { build, icon } = (await import(pathToFileURL(path.join(KIT, 'mock.mjs')).href)) as { build: (source: string) => string; icon: (name: string) => string };
const tokens = (await import(pathToFileURL(path.join(KIT, 'tokens.mjs')).href)) as {
  colours: () => Record<string, [string, string]>;
  sizes: () => Record<string, number>;
  symbols: () => Record<string, string>;
  leftBar: () => { label: string; symbol: string; foot: boolean }[];
  usedIcons: () => string[];
};
const example = fs.readFileSync(path.join(KIT, 'example.html'), 'utf8');

test("every colour and size the kit uses is still in the app's source", () => {
  for (const [name, both] of Object.entries(tokens.colours())) {
    for (const colour of both) assert.match(colour, /^(#[\da-f]{6}|rgba\([\d., ]+\))$/i, name);
  }
  for (const [name, size] of Object.entries(tokens.sizes())) assert.ok(size > 0, name);
});

test('kit.css only uses values the kit has', () => {
  const page = build(example);
  const has = new Set([...page.matchAll(/(--tb-[\w-]+):/g)].map(([, name]) => name));
  const wants = [...page.matchAll(/var\((--tb-[\w-]+)\)/g)].map(([, name]) => name);
  assert.deepEqual([...new Set(wants)].filter((name) => !has.has(name)), []);
});

test("the left bar is the app's, and each of its icons draws", () => {
  const bar = tokens.leftBar();
  assert.equal(bar[0]?.label, 'Threads');
  assert.equal(bar.at(-1)?.label, 'Settings');
  assert.ok(bar.length >= 8);
  for (const button of bar) assert.match(icon(button.symbol), /<svg/);
});

test("icons.json has every icon the app draws (node shared/mock-kit/icons.mjs adds them)", () => {
  const have = new Set(Object.keys(JSON.parse(fs.readFileSync(path.join(KIT, 'icons.json'), 'utf8')) as object).map((name) => name.replaceAll('-', '')));
  assert.deepEqual(tokens.usedIcons().filter((name) => !have.has(name.toLowerCase())), []);
  assert.ok(Object.keys(tokens.symbols()).length > 100);
});

test('a built page stands alone, says its size and leaves no kit tags', () => {
  const page = build(example);
  assert.deepEqual(pageSize(page), { width: 1280, height: 800 });
  assert.doesNotMatch(page, /<\/?tb-/);
  assert.doesNotMatch(page, /(?:src|href)="(?!data:)/);
  assert.doesNotMatch(page, /url\((?!data:|#)/);
  assert.match(page, /tb-honey[\s\S]*Usage/, "Usage is its honey pot");
});

test('a mistake in a mockup is said, not drawn', () => {
  const mock = (inside: string) => () => build(`<tb-mock>${inside}</tb-mock>`);
  assert.throws(() => build('<p>Hi</p>'), /one <tb-mock/);
  assert.throws(mock('<tb-card></tb-card>'), /isn't a tag of the kit/);
  assert.throws(mock('<tb-icon name="no-such-icon">'), /No icon called "no-such-icon"/);
  assert.throws(mock('<tb-bar on="Inbox">'), /no Inbox\. It has Threads/);
  assert.throws(mock('<tb-icon name="clock" size="big">'), /number of points/);
  assert.match(build("<tb-mock theme='light' height=700></tb-mock>"), /height=700[\s\S]*color-scheme:light/, 'any quotes will do');
  assert.throws(() => build('<tb-mock width="90"></tb-mock>'), /whole number/);
  assert.match(mock('<tb-bar on="Plugins" add="Plugins:plug">')(), /tb-bar-button on" data-pick><span><svg[\s\S]*?<\/span>Plugins/);
});
