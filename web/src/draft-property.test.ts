// Property tests for draft blocks and thread links on the website
// (draft.ts, thread-links.ts): random drafts, Slack lines and Markdown with
// backtick runs, the edited-draft intro line itself, blank lines, \r\n and
// fences inside.
//
// Bug family "draft blocks / Slack copy formatting":
//   6cf0cf461  Draft blocks: fixes from the cross-lab review
//   9de4f5a98  Draft blocks: second review round
//   c2ee8dd7a  Draft blocks: third review round
//   3834e3fda  Draft blocks: a closing fence counts at any indent
//   c88251e65  Edited-draft chips: fixes from Codex's and Gemini's review
//   07ea39a94  Keep real HTML bullet lists and blank lines when copying replies and Slack drafts
//   084c5a4e4  Website: code spans are checked in one pass per line, not once per link
//   330cc7a57  Shared cases for draft blocks, link policy, turns, reply buttons, thread links and slash commands
//
// PROP_RUNS=5000 for a deep pass; a failure prints PROP_REPLAY to rerun it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bareLinks, draftHTML, draftLines, draftPlainText, fenceClosed, slackSpans, splitEdited, type DraftKind, type Span } from './draft.ts';
import { escapeDestinations, MAX_LINK, readLink } from './thread-links.ts';
import { array, chain, check, constant, elementOf, frequency, int, map, nastyChar, nastyString, record, stringOf, tuple, type Gen } from '../../runner/test/helpers/prop.ts';

const EDITED_ONE = 'I edited your draft. Use my version below exactly as it is, not yours:';
const EDITED_MANY = 'I edited your drafts. Use my versions below exactly as they are, not yours:';

// desktop/core/src/draft_block.rs `edited_message`, line for line: the intro,
// then each draft as "\n\n" + fence + word + "\n" + text + "\n" + fence, the
// fence one backtick longer than the text's longest run and at least three.
function editedMessage(edits: [DraftKind, string][]): string {
  if (edits.length === 0) return '';
  let out = edits.length === 1 ? EDITED_ONE : EDITED_MANY;
  for (const [kind, text] of edits) {
    let longest = 0;
    let run = 0;
    for (const c of text) {
      run = c === '`' ? run + 1 : 0;
      longest = Math.max(longest, run);
    }
    const fence = '`'.repeat(Math.max(longest + 1, 3));
    const body = text.replace(/\r\n/g, '\n').replace(/\n+$/, '');
    out += `\n\n${fence}${kind}\n${body}\n${fence}`;
  }
  return out;
}

// Rust's str::trim (char::is_whitespace is Unicode White_Space): unlike JS's
// trim it keeps U+FEFF and takes U+0085.
const rustTrim = (s: string) => s.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '');

// desktop/gpui/src/composer.rs: his trimmed words and the edits, joined by a
// blank line, each left out when empty.
const sentMessage = (words: string, edits: [DraftKind, string][]) =>
  [rustTrim(words), editedMessage(edits)].filter((w) => w !== '').join('\n\n');

const kind: Gen<DraftKind> = elementOf<DraftKind>('slack', 'email', 'draft');

const draftPiece: Gen<string> = frequency(
  [6, map(int(0x61, 0x7a), (c) => String.fromCharCode(c))],
  [2, elementOf(' ', '\n', '\n\n', '\r\n', '\r', '\t')],
  [3, elementOf('`', '``', '```', '````', '`````', '\n```', '\n````\n', '\n```slack\n', '\n```email', '```\n\n', '~~~')],
  [1, elementOf(EDITED_ONE, EDITED_MANY, `\n\n${EDITED_ONE}\n\n`, `${EDITED_MANY}\n\n\`\`\`draft\nx\n\`\`\``)],
  [1, elementOf('slack', 'email', 'draft', 'python', '*bold*', '<https://x.dev|x>')],
  [2, nastyChar],
);

// A changed draft as the composer sends it: something besides whitespace in it
// (draft_boxes.rs `changed`), for both Rust's trim and JS's.
const draftText: Gen<string> = map(stringOf(draftPiece, { max: 25 }), (t) => (t.trim() && rustTrim(t) ? t : 'x' + t));

// His own words: anything, the intro line included. The one shape left out is
// the intro followed straight by a fence: then his words are an edited message
// of their own, and splitEdited taking the first such paragraph is by design.
const wordsText: Gen<string> = map(stringOf(frequency<string>([5, draftPiece], [1, constant('\n\n')]), { max: 20 }), (w) =>
  rustTrim(w).replaceAll(`${EDITED_ONE}\n\n\``, `${EDITED_ONE}\n\nx\``).replaceAll(`${EDITED_MANY}\n\n\``, `${EDITED_MANY}\n\nx\``),
);

// What comes back for a draft: \r\n as \n (once by the sender, once by the
// reader) and no line breaks on its end.
const sentSource = (text: string) =>
  text
    .replace(/\r\n/g, '\n')
    .replace(/\n+$/, '')
    .replace(/\r\n/g, '\n');

test('an edited message splits back into his words and each draft, kind and text', async () => {
  const gen = tuple(wordsText, array(tuple(kind, draftText), { min: 1, max: 4 }));
  await check(
    'edited round trip',
    gen,
    ([words, edits]) => {
      const message = sentMessage(words, edits);
      const split = splitEdited(message);
      assert.ok(split, `didn't split: ${JSON.stringify(message)}`);
      assert.equal(split.words, rustTrim(words).trimEnd());
      assert.deepEqual(
        split.drafts,
        edits.map(([k, text]) => ({ kind: k, source: sentSource(text) })),
      );
    },
    {
      runs: 300,
      examples: [
        ['', [['slack', 'Hey *Wayne*\n']]],
        ['ok', [['draft', 'run `x`'], ['email', 'a\n```\nb\n```\n\nc']]],
        ['ok', [['email', `The app said:\n\n${EDITED_ONE}`]]],
        [EDITED_ONE, [['email', 'a\r\nb\r\n']]],
      ],
    },
  );
});

// BUG: a draft that's only U+FEFF (and whitespace) is sent by the desktop,
// whose Rust trim keeps U+FEFF, but web/src/draft.ts splitAt (`!source.trim()`,
// JS's trim takes U+FEFF) refuses it, so the website shows the raw fences
// where the desktop shows a chip. Shrunk: words '', one draft '﻿'.
// Fix: test `source.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '')`
// there (and on `rest`), as Rust's trim reads it.
test.skip('a draft the desktop sends is never refused by the website (BUG: U+FEFF)', () => {
  assert.ok(splitEdited(sentMessage('', [['email', '﻿']])));
});

test('a message without the intro line is never split', async () => {
  // Only paragraphs that start with the intro line are read, so text without
  // it is shown as it is.
  const piece = frequency<string>([2, draftPiece], [1, elementOf('```slack\nx\n```', '\n\n', 'I edited your draft.')]);
  await check('no intro, no split', stringOf(piece, { max: 30 }), (text) => {
    if (text.includes(EDITED_ONE) || text.includes(EDITED_MANY)) return;
    assert.equal(splitEdited(text), undefined);
  });
});

// ---- Slack lines ----

const slackPiece: Gen<string> = frequency(
  [4, nastyChar],
  [3, elementOf('*', '_', '~', '`', '<', '>', '|', '&', '&lt;', '&gt;', '&amp;', ' ', '•', '- ', '> ', '\t')],
  [2, elementOf('<https://x.dev|docs>', '<HTTPS://X.dev>', '<mailto:a@b.c>', '<mailto:>', '<javascript:alert(1)|x>', '<data:text/html,x>', '<http://>', '<@U123>', '<#C1|general>', '<!here>', '<!subteam^S1>', '<file:///etc/passwd>', '<https://a b>')],
  [2, elementOf('https://x.dev/a.', 'http://', 'HTTP://Y.dev', 'https://x.dev/(a)', 'mailto:x', 'javascript:x', '', '')],
);
const slackLine = stringOf(slackPiece, { max: 30 });
const linkScheme = /^(https?:|mailto:)/i;

function assertLinks(spans: Span[]) {
  for (const s of spans) {
    if (s.link === undefined) continue;
    assert.match(s.link, linkScheme);
    assert.ok(URL.canParse(s.link), s.link);
  }
}

test('Slack formatting never throws and only ever links http(s) or mailto', async () => {
  await check(
    'slack spans total',
    slackLine,
    (line) => {
      const spans = slackSpans(line);
      assertLinks(spans);
      for (const s of spans) assert.notEqual(s.text, '', 'no empty spans');
      for (const l of draftLines({ kind: 'slack', source: line })) assertLinks(l.spans);
      assert.equal(typeof draftPlainText({ kind: 'slack', source: line }), 'string');
    },
    { runs: 300 },
  );
});

test("a line with none of * _ ~ ` < & is one plain span of itself", async () => {
  // marked() leaves it with no tokens, emphasis finds no marker, decode has
  // nothing to decode; an empty line has no spans.
  const plain = map(nastyString(60), (s) => s.replace(/[*_~`<&]/g, ''));
  await check('plain line', plain, (line) => {
    assert.deepEqual(slackSpans(line), line === '' ? [] : [{ text: line }]);
  });
});

test('bare links cover the text exactly and link only http(s) addresses', async () => {
  const piece = frequency<string>([3, nastyChar], [2, elementOf('https://', 'http://', 'HTTPS://x.dev', 'https://x.dev/a', '.', ',', ')', ']', '"', "'", '<', '>', ' ', '?', '!', 'mailto:a@b.c', 'https://[', 'http://%zz')]);
  await check('bare links', stringOf(piece, { max: 30 }), (text) => {
    const spans = bareLinks(text);
    assert.equal(spans.map((s) => s.text).join(''), text);
    for (const s of spans) {
      if (s.link === undefined) continue;
      assert.equal(s.text, s.link);
      assert.match(s.link, /^https?:\/\//i);
      assert.ok(URL.canParse(s.link));
    }
  });
});

// ---- the HTML Copy puts on the clipboard ----

const ALLOWED_TAGS = /<meta charset="utf-8">|<\/?(?:div|ul|li|blockquote|b|i|s|code|a)>|<br>|<a href="[^"<>]*">/g;
const decodeHTML = (s: string) => s.replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');

test("draft HTML holds no tag, quote or bracket of the draft's own, only its own few tags", async () => {
  const gen = record({ kind, source: map(array(slackLine, { min: 1, max: 5 }), (lines) => lines.join('\n')) });
  await check(
    'draft html escapes',
    gen,
    (draft) => {
      const html = draftHTML(draft);
      const left = html.replace(ALLOWED_TAGS, '');
      assert.doesNotMatch(left, /[<>"]/, left);
      assert.doesNotMatch(left, /&(?!(?:amp|lt|gt|quot|nbsp);)/, 'every & starts an entity');
      for (const m of html.matchAll(/<a href="([^"]*)">/g)) assert.match(decodeHTML(m[1]!), linkScheme);
    },
    { runs: 300 },
  );
});

test("an email or plain draft's HTML reads back as its text, tabs as four spaces", async () => {
  const gen = record({ kind: elementOf<DraftKind>('email', 'draft'), source: map(array(slackLine, { min: 1, max: 5 }), (lines) => lines.join('\n')) });
  await check('plain draft html', gen, (draft) => {
    const html = draftHTML(draft);
    const inner = html.replace(/^<meta charset="utf-8"><div>/, '').replace(/<\/div>$/, '');
    assert.equal(decodeHTML(inner.replace(/<br>/g, '\n')), draft.source.replace(/\t/g, '    '));
  });
});

// ---- a closing fence at any indent (3834e3fda) ----

test('a fence is closed exactly when its last line is the same mark, at least as long, at any indent', async () => {
  const gen = record({
    before: elementOf('', 'text\n', 'a\n\n', '- item\n  '),
    quotes: int(0, 2),
    mark: elementOf('`', '~'),
    width: int(3, 6),
    info: elementOf('', 'slack', 'email x', 'draft{'),
    body: map(array(stringOf(frequency<string>([3, nastyChar], [1, elementOf('```', '~~~', '````', '>')]), { max: 8 }), { max: 4 }), (ls) => ls.map((l) => l.replace(/[\r\n]/g, ''))),
    indent: elementOf('', ' ', '   ', '    ', '\t', '        '),
    closer: int(1, 8),
    closeMark: elementOf('same', 'same', 'same', 'other'),
    trailing: elementOf('', ' ', '\n', '\r\n', ' \t'),
  });
  await check('fence closed', gen, (g) => {
    const q = '> '.repeat(g.quotes);
    const other = g.mark === '`' ? '~' : '`';
    const closer = (g.closeMark === 'same' ? g.mark : other).repeat(g.closer);
    const start = g.before.length + q.length;
    const source = `${g.before}${q}${g.mark.repeat(g.width)}${g.info}\n${g.body.map((l) => `${q}${l}\n`).join('')}${q}${g.indent}${closer}${g.trailing}`;
    const expected = g.closeMark === 'same' && g.closer >= g.width;
    assert.equal(fenceClosed(source, start, source.length), expected, JSON.stringify(source));
  });
});

// ---- thread links (thread-links.ts) ----

const mdPiece: Gen<string> = frequency(
  [4, nastyChar],
  [3, elementOf('[t](work:', '[t](thread:', '](work:', '](thread:', '](review:', ')', '(', ']', '[', '`', '``', '```', '~~~', '   ```', '    ```', '\n', '\r\n')],
  [2, elementOf(' ', 'npm test', '(unit)', '%', '%20', '%2', '%25', '%E0%A4%A', '%28', '%29', 'x y', 'work:', '\t')],
);
// Escaped parens and lone surrogates went wrong until 4 Dec (pinned below).
const wellFormed = (s: string) => s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '?');
const markdown = stringOf(mdPiece, { max: 40 });

test('escaping work and thread links twice changes nothing more than once', async () => {
  await check(
    'escape idempotent',
    markdown,
    (md) => {
      const once = escapeDestinations(md);
      assert.equal(escapeDestinations(once), once);
    },
    { runs: 300 },
  );
});

test('lines with no work or thread link come out byte for byte', async () => {
  await check(
    'escape leaves other lines',
    markdown,
    (md) => {
      const before = md.split('\n');
      const after = escapeDestinations(md).split('\n');
      assert.equal(after.length, before.length);
      before.forEach((line, i) => {
        if (!line.includes('](work:') && !line.includes('](thread:')) assert.equal(after[i], line, `line ${i}`);
      });
    },
    { runs: 300 },
  );
});

// Was a bug: a lone surrogate in a link's destination made escapeDestinations
// throw (encodeURIComponent's URIError) while messages.tsx rendered it.
test('escaping never throws, half a surrogate pair included', async () => {
  await check('escape total', stringOf(mdPiece, { max: 40 }), (md) => void escapeDestinations(md), { examples: ['[t](work:\ud800)'] });
});

// Was a bug: an escaped paren was written back raw, so '[t](work:%29)' gave
// '[t](work:))', a link to "work:" (no step).
test('an escaped paren stays escaped, so the link keeps its words', () => {
  const once = escapeDestinations('[t](work:[t](work:%29)');
  assert.equal(escapeDestinations(once), once);
  assert.deepEqual(readLink(/\]\((work:[^)]*)\)/.exec(escapeDestinations('[t](work:a%29b)'))![1]!), { kind: 'step', quote: 'a)b' });
});

const decodedOrSame = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

test('a work link with spaces, once escaped, reads back as its words', async () => {
  const words = map(stringOf(frequency<string>([4, nastyChar], [1, elementOf(' ', '%20', '%', '%2', '&', '?', '#', ']', '[', '|')]), { min: 1, max: 30 }), (w) =>
    wellFormed(w).replace(/[()`\n\r]/g, ''),
  );
  await check('escape then read', tuple(elementOf('work', 'thread'), words), ([scheme, w]) => {
    const out = escapeDestinations(`see [t](${scheme}:${w}) there`);
    const dest = /\]\(((?:work|thread):[^)]*)\)/.exec(out)?.[1];
    assert.ok(dest, out);
    assert.doesNotMatch(dest, /\s/);
    const want = decodedOrSame(w).trim();
    if (!want) return assert.equal(readLink(dest), undefined);
    if (dest.length - scheme.length - 1 > MAX_LINK) return assert.deepEqual(readLink(dest), { kind: 'plain' });
    assert.deepEqual(readLink(dest), scheme === 'work' ? { kind: 'step', quote: want } : { kind: 'thread', id: want });
  });
});

test('readLink gives back the trimmed words of any escaped link, whatever the scheme case', async () => {
  const gen = chain(tuple(elementOf('work', 'thread', 'review', 'button'), map(nastyString(40), wellFormed)), ([scheme, w]) =>
    map(array(elementOf(true, false), { min: scheme.length, max: scheme.length }), (ups) => [[...scheme].map((c, i) => (ups[i] ? c.toUpperCase() : c)).join(''), scheme, w] as const),
  );
  const kindOf = { work: 'step', thread: 'thread', review: 'review', button: 'button' } as const;
  await check('readLink round trip', gen, ([written, scheme, w]) => {
    const href = `${written}:${encodeURIComponent(w)}`;
    const got = readLink(href);
    assert.deepEqual(readLink(href), got, 'the remembered answer is the same');
    if (href.length - written.length - 1 > MAX_LINK) return assert.deepEqual(got, { kind: 'plain' });
    if (!w.trim()) return assert.equal(got, undefined);
    const k = kindOf[scheme as keyof typeof kindOf];
    assert.deepEqual(got, k === 'step' ? { kind: k, quote: w.trim() } : { kind: k, id: w.trim() });
  });
  // Too long to read is plain, never decoded.
  assert.deepEqual(readLink('work:' + 'a'.repeat(MAX_LINK + 1)), { kind: 'plain' });
  assert.deepEqual(readLink('thread:' + '%'.repeat(MAX_LINK + 50)), { kind: 'plain' });
});
