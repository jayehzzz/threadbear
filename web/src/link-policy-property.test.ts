// Property tests for the website's one link rule (link-policy.ts
// classifyLink), seeded from the cases every app runs
// (shared/cases/link-policy.json) and mutated: hidden characters slipped in,
// schemes in other cases, look-alike addresses.
//
// Bug family "URL / link allow lists":
//   c3587b37e  Website and backend: one link rule, projects keyed by runner, no silent sign-in swap
//   0d1f27f71  Daybreak 166-168: budgets for moving pictures and local previews, whole links in questions
//   0c00749a5  Daybreak 166-168: what Codex's and Gemini's reviews found
//   ed4601f22  Daybreak 166-168: what the second reviews found
//
// PROP_RUNS=5000 for a deep pass; a failure prints PROP_REPLAY to rerun it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { classifyLink, MAX_ASK_CHARS, MAX_LINK_CHARS, type LinkTarget } from './link-policy.ts';
import { array, chain, check, elementOf, frequency, int, map, nastyChar, nastyString, stringOf, tuple, type Gen } from '../../runner/test/helpers/prop.ts';

const BASE = 'https://threadbear.example/t/abc';

const { cases } = JSON.parse(readFileSync(new URL('../../shared/cases/link-policy.json', import.meta.url), 'utf8')) as { cases: { input: string }[] };
const corpus = cases.map((c) => c.input);

// Every character the rule refuses before reading the scheme: C0 and C1
// controls, space, DEL, U+2028/9, and all of Unicode's Cf and Zs (as the
// code's own regex names them, found here by scanning every code point).
const hiding: string[] = [];
for (let cp = 0; cp <= 0x10ffff; cp++) {
  if (cp >= 0xd800 && cp <= 0xdfff) continue;
  if (cp <= 0x20 || (cp >= 0x7f && cp <= 0x9f) || cp === 0x2028 || cp === 0x2029) hiding.push(String.fromCodePoint(cp));
  else if (cp >= 0xa0 && /[\p{Cf}\p{Zs}]/u.test(String.fromCodePoint(cp))) hiding.push(String.fromCodePoint(cp));
}
const hidingChar: Gen<string> = frequency(
  [4, map(int(0, hiding.length - 1), (i) => hiding[i]!)],
  [1, map(int(0xd800, 0xdfff), (c) => String.fromCharCode(c))],
);

const scheme = elementOf('https', 'http', 'HTTPS', 'HtTp', 'javascript', 'JaVaScRiPt', 'data', 'mailto', 'slack', 'x-app', 'file', 'blob', 'about', 'view-source', 'intent', 'tel', 'ws', 'threadbear', 'x-apple.systempreferences');
const sep = elementOf('://', ':', ':/', ':///', ':\\\\', '//');
const host = elementOf('example.com', 'docs.example.com', 'localhost:5173', '127.0.0.1', '[::1]', 'xn--bcher-kva.de', 'bücher.de', '', '%2e', 'a@b.example', 'user:pw@x.example', 'x.example:99999', '0x7f.1', 'EXAMPLE.COM', '%41.example');
const tail = frequency<string>([3, map(nastyString(20), (s) => s)], [2, elementOf('', '/', '/a?b=1#c', '?q', '#frag', '/../..', '/%2e%2e/', '\\evil', '/a b', '/a%20b')]);

const composed: Gen<string> = map(tuple(scheme, sep, host, tail), (parts) => parts.join(''));
const fromCorpus: Gen<string> = map(int(0, corpus.length - 1), (i) => corpus[i]!);
const relative: Gen<string> = map(tuple(elementOf('/', '//', '', '#', '?', './', '../', '\\\\'), nastyString(20)), ([a, b]) => a + b);

// A corpus link with something put in: a nasty character or a scheme-ish piece.
const mutated: Gen<string> = chain(fromCorpus, (seed) =>
  map(tuple(int(0, seed.length), frequency<string>([3, nastyChar], [1, elementOf('javascript:', '//', ':', '@', '%00', '%2e', '\\', '#', 'https://')])), ([at, piece]) => seed.slice(0, at) + piece + seed.slice(at)),
);

const link: Gen<string> = frequency([3, fromCorpus], [4, mutated], [4, composed], [2, relative], [1, nastyString(40)]);

function classify(href: string): LinkTarget {
  return classifyLink(href, BASE);
}

test('the shared cases classify without throwing', () => {
  for (const href of corpus) assert.ok(['web', 'ask', 'never'].includes(classify(href).kind));
});

test('a web link with a hidden character slipped in anywhere is never a link', async () => {
  const webSeeds = [...corpus.filter((h) => classify(h).kind === 'web'), 'https://example.com/a?b#c', '/t/xyz', '//other.example/x'];
  assert.ok(webSeeds.length >= 7);
  // A web address, then a place in it and a character to put there.
  const web: Gen<string> = frequency(
    [1, map(int(0, webSeeds.length - 1), (i) => webSeeds[i]!)],
    [2, map(tuple(elementOf('https://', 'http://', 'HTTPS://', '//'), elementOf('example.com', 'localhost:3000', 'docs.example.com'), stringOf(elementOf('/', 'a', '?', '=', '#', '%20', '😀', 'é'), { max: 10 })), (p) => p.join(''))],
  );
  const gen = chain(web, (url) => map(tuple(int(0, url.length), hidingChar), ([at, c]) => [url, url.slice(0, at) + c + url.slice(at)] as const));
  await check(
    'hidden character refused',
    gen,
    ([url, bent]) => {
      if (classify(url).kind !== 'web') return;
      assert.deepEqual(classify(bent), { kind: 'never' }, JSON.stringify(bent));
    },
    { runs: 300 },
  );
});

test('a web result is always http or https with a host, and reads the same again', async () => {
  await check(
    'web is http(s) with a host',
    link,
    (href) => {
      const got = classify(href);
      if (got.kind !== 'web') return;
      const url = new URL(got.url);
      assert.ok(url.protocol === 'http:' || url.protocol === 'https:', got.url);
      assert.notEqual(url.hostname, '');
      assert.ok(got.url.length <= MAX_LINK_CHARS);
      assert.equal(url.href, got.url);
      assert.deepEqual(classify(got.url), got);
    },
    { runs: 300 },
  );
});

test("an ask is another app's printable address short enough to show whole", async () => {
  const never = ['javascript', 'data', 'vbscript', 'file', 'blob', 'about', 'filesystem', 'view-source', 'http', 'https'];
  await check(
    'ask is printable and short',
    link,
    (href) => {
      const got = classify(href);
      if (got.kind !== 'ask') return;
      assert.match(got.url, /^[\x21-\x7e]+$/);
      assert.ok(got.url.length <= MAX_ASK_CHARS);
      assert.ok(!never.includes(got.scheme), got.scheme);
      assert.equal(got.url.slice(0, got.scheme.length + 1), `${got.scheme}:`);
      assert.deepEqual(classify(got.url), got);
    },
    { runs: 300 },
  );
});

test("a scheme's letter case never changes what a link is", async () => {
  const gen = chain(link, (href) => map(array(elementOf(true, false), { min: 30, max: 30 }), (ups) => [href, ups] as const));
  await check(
    'scheme case',
    gen,
    ([href, ups]) => {
      const m = /^[a-z][a-z0-9+.-]*:/i.exec(href);
      if (!m) return;
      const flipped = [...m[0]].map((c, i) => (ups[i % ups.length] ? c.toUpperCase() : c.toLowerCase())).join('') + href.slice(m[0].length);
      assert.deepEqual(classify(flipped), classify(href), JSON.stringify(flipped));
    },
    { runs: 300 },
  );
});

test('classifying never throws, whatever the text', async () => {
  await check('total', frequency<string>([1, link], [1, stringOf(frequency<string>([3, nastyChar], [1, hidingChar]), { max: 60 })]), (href) => {
    assert.ok(['web', 'ask', 'never'].includes(classify(href).kind));
  });
  assert.equal(classify('https://example.com/' + 'a'.repeat(MAX_LINK_CHARS)).kind, 'never');
});
