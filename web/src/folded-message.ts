// A message from a schedule or another thread's agent, folded to one line
// until it's clicked open, as on the Mac (desktop/core/src/reducer/row.rs
// `UserMessage::folds` and `gist`, rows/folded_message.rs): the sending
// thread, then the gist. A schedule's is a note's pill and box instead
// (note-card.ts `scheduleView`, since 19 Dec 2026), so it keeps what that
// needs too: when the schedule runs, what its check found and the message
// without its header. A move's note, the runner's own messages and Mike's
// don't fold, nor does the message a thread opens with (App.tsx, as
// `Model::opening_message`).
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';

export type Folded =
  | { kind: 'schedule'; title: string; when: string; found?: string; body: string; gist: string }
  | { kind: 'agent'; title: string; threadId: string; gist: string };

export function foldedMessage(m: { role: string; origin?: string; text: string }): Folded | undefined {
  if (m.role !== 'user') return undefined;
  const nl = m.text.indexOf('\n');
  const first = (nl < 0 ? m.text : m.text.slice(0, nl)).trim();
  const rest = nl < 0 ? '' : m.text.slice(nl + 1).replace(/^\n+|\n+$/g, '');
  if (m.origin === 'schedule') {
    const lead = '[Scheduled: "';
    const split = first.lastIndexOf('", ');
    if (first.startsWith(lead) && first.endsWith(']') && split >= lead.length) {
      return { kind: 'schedule', title: first.slice(lead.length, split), when: first.slice(split + 3, -1), found: checkFound(rest), body: rest, gist: gist(rest) };
    }
    const body = m.text.trim();
    return { kind: 'schedule', title: '', when: '', found: checkFound(body), body, gist: gist(body) };
  }
  const lead = '[Sent by the agent in the thread "';
  if (m.origin || !first.startsWith(lead) || !first.endsWith(')]')) return undefined;
  // The title may hold quotes and brackets; the id never holds `" (`.
  const inner = first.slice(lead.length, -2);
  const split = inner.lastIndexOf('" (');
  if (split < 0) return undefined;
  return { kind: 'agent', title: inner.slice(0, split), threadId: inner.slice(split + 3), gist: gist(rest) };
}

// The folded line's words: what a schedule's check found when it found
// something (the brief is the same every run), or else the message's first
// sentence, without its Markdown.
function gist(body: string): string {
  const at = body.lastIndexOf(FOUND);
  if (at >= 0) return checkFound(body) ?? firstSentence(body.slice(0, at));
  return firstSentence(body);
}

const FOUND = 'Its check found this:';

// What a schedule's check found, when it found something: the first line of
// words after "Its check found this:", clipped as the gist is (row.rs
// `check_found`).
function checkFound(body: string): string | undefined {
  const at = body.lastIndexOf(FOUND);
  if (at < 0) return undefined;
  const line = firstLine(markdownWords(body.slice(at + FOUND.length)));
  const words = line && foundWords(line);
  return words ? clip(words) : undefined;
}

// A check's line as words: what comes before its first tab (the fields
// after it, an id or a hash, stay in the opened message), with runs of
// spaces closed up. "PR #65178 changed: OPEN\t2\t2\t893d05f9" reads
// "PR #65178 changed: OPEN".
function foundWords(line: string): string {
  const tab = line.indexOf('\t');
  return (tab < 0 ? line : line.slice(0, tab)).replace(/ {2,}/g, ' ').trim();
}

// Its first line of words, up to the first full stop, question or
// exclamation mark followed by a space.
function firstSentence(markdown: string): string {
  const line = firstLine(markdownWords(markdown));
  if (!line) return '';
  const stops = ['. ', '? ', '! '].map((s) => line.indexOf(s)).filter((i) => i >= 0);
  return clip(stops.length ? line.slice(0, Math.min(...stops) + 1) : line);
}

function firstLine(words: string): string | undefined {
  return words
    .split('\n')
    .map((l) => l.trim())
    .find(Boolean);
}

// At most 300 characters: the line truncates long before that.
function clip(line: string): string {
  const chars = Array.from(line);
  return chars.length > 300 ? `${chars.slice(0, 300).join('')}…` : line;
}

type Node = { type: string; value?: string; children?: Node[] };

// The words of some Markdown, a block to a line, code blocks' contents
// included (thread_find.rs `markdown_words`).
function markdownWords(text: string): string {
  let tree: Node;
  try {
    tree = fromMarkdown(text, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] }) as Node;
  } catch {
    return text;
  }
  const out = { s: '' };
  collect(tree, out);
  return out.s.trimEnd();
}

const BLOCKS = new Set(['paragraph', 'heading', 'listItem', 'tableRow', 'blockquote', 'thematicBreak']);

function collect(node: Node, out: { s: string }) {
  switch (node.type) {
    case 'text':
    case 'inlineCode':
    case 'inlineMath':
      out.s += node.value ?? '';
      return;
    case 'code':
    case 'math':
      out.s += `${node.value ?? ''}\n`;
      return;
    case 'break':
      out.s += '\n';
      return;
    case 'html':
    case 'image':
    case 'definition':
      return;
  }
  for (const child of node.children ?? []) collect(child, out);
  if (BLOCKS.has(node.type)) {
    if (!out.s.endsWith('\n')) out.s += '\n';
  } else if (node.type === 'tableCell') out.s += '\t';
}
