// A message from a schedule or another thread's agent, folded to one line
// until it's clicked open, as on the Mac (desktop/core/src/reducer/row.rs
// `UserMessage::folds` and `gist`, rows/folded_message.rs): the clock and the
// schedule's name, or the sending thread, then the gist. A move's note, the
// runner's own messages and Mike's don't fold, nor does the message a thread
// opens with (App.tsx, as `Model::opening_message`).
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';

export type Folded = { kind: 'schedule'; title: string; gist: string } | { kind: 'agent'; title: string; threadId: string; gist: string };

export function foldedMessage(m: { role: string; origin?: string; text: string }): Folded | undefined {
  if (m.role !== 'user') return undefined;
  const nl = m.text.indexOf('\n');
  const first = (nl < 0 ? m.text : m.text.slice(0, nl)).trim();
  const rest = nl < 0 ? '' : m.text.slice(nl + 1).replace(/^\n+|\n+$/g, '');
  if (m.origin === 'schedule') {
    const lead = '[Scheduled: "';
    const split = first.lastIndexOf('", ');
    if (first.startsWith(lead) && first.endsWith(']') && split >= lead.length) return { kind: 'schedule', title: first.slice(lead.length, split) || 'Untitled', gist: gist(rest) };
    return { kind: 'schedule', title: '', gist: gist(m.text) };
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
export function gist(body: string): string {
  const found = 'Its check found this:';
  const at = body.lastIndexOf(found);
  if (at >= 0) {
    const line = firstLine(markdownWords(body.slice(at + found.length)));
    return line ? clip(line) : firstSentence(body.slice(0, at));
  }
  return firstSentence(body);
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
export function markdownWords(text: string): string {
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
