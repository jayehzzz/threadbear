// Property tests for cutting text short (src/safe-cut.ts): random texts with
// secrets and emoji planted at random places, cut at random lengths.
//
// Bug family "a cut leaks what the scrub would have taken": the cut lands
// inside a secret and the half left behind no longer matches a rule.
//   e41a88c30  Sync: no secret cut in two (Daybreak, 6 Nov: a wake note cut
//              through postgres://alice:password@host kept the password)
//   7750a6c4a, 32bf2ad61, a73cff653  Codex's review rounds: more cuts, reads
//              that stop part way
//   4e3d02a49  output read part way is cut where safeEnd says (8 Nov)
//   908965de6  never send half an emoji (14 Nov: a tool title cut through 🧵
//              made every transcript page with it unreadable)
//   2ab62cf57  safeTransform's commutativity guard
//
// PROP_RUNS=5000 for a deep pass; a failure prints PROP_REPLAY to rerun it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scrubText } from '../../src/redaction.ts';
import { cutSafely, firstLineSafely, isSafeSlice, safeEnd, safeEndOfPartial, safeStart, safeStartOfPartial, tailSafely } from '../../src/safe-cut.ts';
import { array, chain, check, constant, elementOf, frequency, int, map, record, stringOf, tuple, type Gen } from '../helpers/prop.ts';

// Secret values use only upper case and digits; the filler around them is
// lower case, so a run of 6 of a secret's characters in the output is a leak,
// never chance.
const SECRET_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const secretValue = (min: number, max: number): Gen<string> => stringOf(map(int(0, SECRET_CHARS.length - 1), (i) => SECRET_CHARS[i]!), { min, max });

type Piece = { text: string; secret?: string };

const secretPiece: Gen<Piece> = frequency<Piece>(
  [3, map(secretValue(8, 24), (p) => ({ text: `postgres://alice:${p}@db.example/app`, secret: p }))],
  [2, map(secretValue(20, 40), (p) => ({ text: `ghp_${p}`, secret: p }))],
  [2, map(secretValue(12, 30), (p) => ({ text: `"password": "${p}"`, secret: p }))],
  [2, map(secretValue(12, 30), (p) => ({ text: `API_KEY=${p}`, secret: p }))],
  [1, map(secretValue(16, 30), (p) => ({ text: `sk-${p}`, secret: p }))],
  [1, map(secretValue(20, 30), (p) => ({ text: `Bearer ${p}`, secret: p }))],
  [1, map(secretValue(12, 30), (p) => ({ text: `export DB_PASSWORD='${p}'`, secret: p }))],
);

const fillerPiece: Gen<Piece> = map(
  frequency<string>(
    [6, stringOf(elementOf(...'abcdefghijklmnopqrstuvwxyz'), { min: 1, max: 8 })],
    [4, elementOf(' ', ' ', '  ', '\n', '\t', ', ', '. ', ': ', '=', '"', "'", '/', '@', ';')],
    [2, elementOf('🧵', '😀', '👍🏽', '👨‍👩‍👧', '𝔸', 'é', '中', '—')],
  ),
  (text) => ({ text }),
);

const pieces: Gen<Piece[]> = array(frequency<Piece>([5, fillerPiece], [2, secretPiece]), { max: 30 });

// Secrets the scrub takes out of the whole text: only these must not leak
// from a part of it (a secret its rule doesn't see in this context isn't
// one the cut can leak).
// Each is a run of 6 of a taken secret's characters that the scrubbed whole
// text doesn't hold anywhere (shrinking makes secrets alike, and one the rule
// didn't take may share a run with one it did).
function scrubbedSecrets(ps: Piece[]): string[] {
  const whole = scrubText(ps.map((p) => p.text).join(''));
  const runs = new Set<string>();
  for (const p of ps) {
    if (!p.secret || whole.includes(p.secret)) continue;
    for (let i = 0; i + 6 <= p.secret.length; i++) if (!whole.includes(p.secret.slice(i, i + 6))) runs.add(p.secret.slice(i, i + 6));
  }
  return [...runs];
}

function leaked(out: string, runs: string[]): string | undefined {
  const clean = scrubText(out);
  return runs.find((r) => clean.includes(r));
}

const splitsPairAt = (t: string, at: number) =>
  at > 0 && at < t.length && /[\ud800-\udbff]/.test(t[at - 1]!) && /[\udc00-\udfff]/.test(t[at]!);

const cutCase = chain(pieces, (ps) => {
  const len = ps.reduce((n, p) => n + p.text.length, 0);
  return record({ ps: constant(ps), max: int(0, len + 2), mark: elementOf('', '…', '...') });
});

test('cutSafely never leaks part of a secret, never splits an emoji, and stays within max', async () => {
  await check('cutSafely', cutCase, ({ ps, max, mark }) => {
    const text = ps.map((p) => p.text).join('');
    const out = cutSafely(text, max, mark);
    const secrets = scrubbedSecrets(ps);
    assert.equal(leaked(out, secrets), undefined, `leaked from ${JSON.stringify(out)}`);
    assert.ok(out.length <= Math.max(max, mark.length), `length ${out.length} > max ${max}`);
    assert.ok(!/[\ud800-\udbff]$/.test(out.slice(0, out.length - (out.endsWith(mark) ? mark.length : 0))), 'ends in half an emoji');
    if (text.length <= max) assert.equal(out, text);
  });
});

// A tail's mark goes before it, so it joins onto what follows: an ASCII
// '...' there hid a secret from rules whose lookbehind refused a '.' (the
// connection URL rule and the key=value rule's name, until 4 Dec).
test('tailSafely never leaks part of a secret and never starts in half an emoji', async () => {
  await check('tailSafely', cutCase, ({ ps, max, mark }) => {
    const text = ps.map((p) => p.text).join('');
    const out = tailSafely(text, max, mark);
    assert.equal(leaked(out, scrubbedSecrets(ps)), undefined, `leaked from ${JSON.stringify(out)}`);
    assert.ok(out.length <= Math.max(max, mark.length));
    const body = out.slice(text.length <= max ? 0 : mark.length);
    assert.ok(text.endsWith(body), 'a tail of the text');
    assert.ok(!/^[\udc00-\udfff]/.test(body), 'starts in half an emoji');
  });
});

const placeCase = chain(pieces, (ps) => {
  const len = ps.reduce((n, p) => n + p.text.length, 0);
  return tuple(constant(ps), int(-2, len + 2));
});

test('safeEnd and safeStart give a place that is itself safe, on the right side of the asked one', async () => {
  await check('safe places', placeCase, ([ps, at]) => {
    const text = ps.map((p) => p.text).join('');
    const e = safeEnd(text, at);
    assert.ok(e >= 0 && e <= Math.max(0, Math.min(at, text.length)), `safeEnd ${e} for ${at}`);
    assert.equal(safeEnd(text, e), e, 'safeEnd of a safe end moves it again');
    assert.ok(!splitsPairAt(text, e));
    const s = safeStart(text, at);
    assert.ok(s <= text.length && s >= Math.min(Math.max(0, at), text.length), `safeStart ${s} for ${at}`);
    assert.equal(safeStart(text, s), s, 'safeStart of a safe start moves it again');
    assert.ok(!splitsPairAt(text, s));
    // A slice from a safe start to a safe end is safe: from this start to a
    // later safe end (the old check only ever tried an empty one: review
    // panel, 4 Dec), and the head and tail either side.
    assert.ok(e <= s, `safe end ${e} after safe start ${s}`);
    const later = safeEnd(text, Math.floor((s + text.length) / 2) + 1);
    if (later > s) assert.ok(isSafeSlice(text, s, later), `slice ${s}..${later}`);
    assert.ok(isSafeSlice(text, 0, e) && isSafeSlice(text, s, text.length));
    const secrets = scrubbedSecrets(ps);
    assert.equal(leaked(text.slice(0, e), secrets), undefined, 'head leaks');
    assert.equal(leaked(text.slice(s), secrets), undefined, 'tail leaks');
  });
});

test('partial reads: the edge run is never trusted, and nothing leaks either side', async () => {
  await check('partial reads', placeCase, ([ps, at]) => {
    const text = ps.map((p) => p.text).join('');
    const secrets = scrubbedSecrets(ps);
    const e = safeEndOfPartial(text, at);
    assert.ok(e <= Math.max(0, at));
    // The last word may go on past what was read: the head never takes it,
    // nor the tail the first ("alpha omega" kept whole passed before:
    // review panel, 4 Dec).
    const lastSpace = Math.max(...[...text.matchAll(/\s/g)].map((m) => m.index), -1);
    assert.ok(e <= lastSpace + 1, `head ${e} takes the last word (space at ${lastSpace})`);
    assert.equal(leaked(text.slice(0, e), secrets), undefined, 'head leaks');
    const s = safeStartOfPartial(text, at);
    assert.ok(s >= Math.min(at, text.length));
    const firstSpace = text.search(/\s/);
    assert.ok(s >= (firstSpace < 0 ? text.length : firstSpace), `tail ${s} takes the first word (space at ${firstSpace})`);
    assert.equal(leaked(text.slice(s), secrets), undefined, 'tail leaks');
  });
});

test('firstLineSafely: one line, no leak, within max', async () => {
  await check('firstLineSafely', cutCase, ({ ps, max, mark }) => {
    const text = ps.map((p) => p.text).join('');
    const out = firstLineSafely(text, max, mark);
    assert.ok(!out.includes('\n'), 'more than one line');
    assert.ok(out.length <= Math.max(max, mark.length));
    assert.equal(leaked(out, scrubbedSecrets(ps)), undefined, `leaked from ${JSON.stringify(out)}`);
  });
});
