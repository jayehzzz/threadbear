// Property tests for byte limits and half characters: the three byte cutters
// (the CLI's tool output, full sync, the backend) and the JSON repair for lone
// UTF-16 halves.
//
// Bug family "half a character goes out":
//   908965de6  never send half an emoji (14 Nov: a lone half escaped as
//              "\ud83e" made serde_json refuse every transcript page with it,
//              and the app waited out a 120 s timeout each try)
//   cd87cd7be  the mock runner's lone surrogates
//   8b18a30e3  full sync's byte cut for tool output and input
//   6404ea0e3  the CLI normalizer's byte cut for tool results
//
// PROP_RUNS=5000 for a deep pass; a failure prints PROP_REPLAY to rerun it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cutUtf8 as cutToolResult } from '../../src/adapters/claude/normalize.ts';
import { cutUtf8 as cutFullSync } from '../../src/full-sync.ts';
import { cutBytes as cutBackend } from '../../../convex/runnerAccess.ts';
import { wellFormedJson } from '../../src/well-formed-json.ts';
import { array, chain, check, constant, elementOf, frequency, int, map, nastyChar, nastyString, oneOf, record, stringOf, tuple, type Gen } from '../helpers/prop.ts';

const bytes = (s: string) => Buffer.byteLength(s, 'utf8');

// Whole characters only, with plenty of 2-, 3- and 4-byte ones, and the
// replacement character itself (what a decoder puts for a cut character).
const wholeChar: Gen<string> = frequency(
  [4, elementOf('a', 'z', ' ', '\n', '~')],
  [2, elementOf('é', 'ß', '—', '中', '�', '́', ' ')],
  [2, elementOf('😀', '🧵', '𝔸', '\u{10ffff}', '👍🏽', '👨‍👩‍👧')],
);
const wellFormed = stringOf(wholeChar, { max: 40 });

const cutCase = chain(wellFormed, (s) => tuple(constant(s), int(0, bytes(s) + 2)));

// The longest run of whole characters from the start that fits in max bytes.
function longestPrefix(s: string, max: number): string {
  let out = '';
  for (const ch of s) {
    if (bytes(out + ch) > max) break;
    out += ch;
  }
  return out;
}

for (const [name, cut] of [
  ['tool results (normalize.ts)', cutToolResult],
  ['full sync (full-sync.ts)', cutFullSync],
  ['the backend (runnerAccess.ts)', cutBackend],
] as const) {
  test(`byte cut for ${name}: the longest whole-character prefix within max`, async () => {
    await check(`cut ${name}`, cutCase, ([s, max]) => {
      const out = cut(s, max);
      assert.ok(bytes(out) <= max, `${bytes(out)} bytes > ${max}`);
      assert.ok(s.startsWith(out), 'not a prefix');
      assert.ok(out.isWellFormed(), 'half a character');
      assert.equal(out, longestPrefix(s, max));
    });
  });
}

test('byte cuts never grow past max, whatever halves the text holds', async () => {
  await check('cut lone halves', chain(nastyString(30), (s) => tuple(constant(s), int(0, bytes(s) + 2))), ([s, max]) => {
    for (const cut of [cutToolResult, cutFullSync, cutBackend]) assert.ok(bytes(cut(s, max)) <= max);
  });
});

// JSON values with strings (and keys) holding lone halves, backslashes and
// text that looks like an escape.
const trickyString = stringOf(
  frequency<string>([4, nastyChar], [2, elementOf('\\', '\\\\', '\\u', '\\ud83e', 'ud83e', '"', '\\"')], [1, elementOf('\ud83e', '\udd16', '\udfff')]),
  { max: 12 },
);
type Json = string | number | boolean | null | Json[] | { [k: string]: Json };
const json: Gen<Json> = (r, size) =>
  frequency<Json>(
    [4, trickyString],
    [1, oneOf<Json>(int(-5, 5), constant(true), constant(null))],
    [size > 2 ? 1 : 0, array((rr) => json(rr, Math.floor(size / 2)), { max: 4 })],
    [size > 2 ? 1 : 0, map(array(tuple(trickyString, (rr: Parameters<Gen<Json>>[0]) => json(rr, Math.floor(size / 2))), { max: 4 }), (kv) => Object.fromEntries(kv))],
  )(r, size);

function wellFormedDeep(v: Json): Json {
  if (typeof v === 'string') return v.toWellFormed();
  if (Array.isArray(v)) return v.map(wellFormedDeep);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k.toWellFormed(), wellFormedDeep(x)]));
  return v;
}

test('wellFormedJson turns exactly the lone halves into U+FFFD, and nothing else', async () => {
  await check('wellFormedJson', json, (v) => {
    const text = JSON.stringify(v);
    const out = wellFormedJson(text);
    // Written as the escape \ufffd, so compare what it reads as.
    assert.deepEqual(JSON.parse(out), wellFormedDeep(v));
    assert.ok(!/\\ud[89a-f]/.test(out.replace(/\\\\/g, '')), 'a lone half is left');
  });
});

test('wellFormedJson leaves JSON with no lone halves untouched', async () => {
  await check('wellFormedJson identity', record({ s: wellFormed, k: wellFormed }), ({ s, k }) => {
    const text = JSON.stringify({ [k]: [s, `\\${s}`, `\\ud83e${s}`] });
    assert.equal(wellFormedJson(text), text);
  });
});
