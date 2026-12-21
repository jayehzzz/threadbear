// Chat clients read the outer document. Look only at the start of the
// uploaded HTML, without executing it or following any links it contains.
import { Parser } from 'htmlparser2';

const MAX_PREFIX = 128 * 1024;
const OMIT = new Set(['script', 'style', 'noscript', 'svg', 'template', 'textarea', 'iframe', 'canvas']);

function shortenText(raw: string, limit: number): string {
  const words = raw.replace(/[\p{Cc}\p{Cf}\uFFFD]+/gu, ' ').replace(/\s+/gu, ' ').trim();
  const chars = Array.from(words);
  return chars.length > limit ? chars.slice(0, limit - 1).join('').trimEnd() + '…' : words;
}

export async function readPreviewText(body: Blob | string, savedTitle: string): Promise<{ title: string; description: string }> {
  const fallback = { title: shortenText(savedTitle, 120) || 'Threadbear page', description: '' };
  const fields = new Map<string, string>();
  let depth = 0;
  let hidden = 0;
  let collecting = '';
  let content = '';
  try {
    const parser = new Parser({
      onopentag(tag, attrs) {
        if (++depth > 128) throw new Error('Deeply nested page');
        if (hidden) return;
        if (OMIT.has(tag) || 'hidden' in attrs || attrs['aria-hidden'] === 'true') {
          hidden = depth;
          return;
        }
        if (tag === 'meta') {
          const key = (attrs.property ?? attrs.name ?? '').toLowerCase();
          if (!['og:title', 'og:description', 'description'].includes(key) || fields.has(key)) return;
          const value = shortenText(attrs.content ?? '', key === 'og:title' ? 120 : 220);
          if (value) fields.set(key, value);
        }
        if (!collecting && ['title', 'h1', 'p'].includes(tag) && !fields.has(tag)) {
          collecting = tag;
          content = '';
        }
        if (tag === 'br' && collecting) content += ' ';
      },
      ontext(text) {
        if (collecting && !hidden && content.length < 4096) content += text.slice(0, 4096);
      },
      onclosetag(tag) {
        if (depth === hidden) hidden = 0;
        else if (!hidden && collecting === tag) {
          const value = shortenText(content, tag === 'p' ? 220 : 120);
          if (value && (tag !== 'p' || value.length >= 40)) fields.set(tag, value);
          collecting = '';
        }
        depth--;
      },
    });
    const prefix = body.slice(0, MAX_PREFIX);
    parser.end(typeof prefix === 'string' ? prefix : await prefix.text());
  } catch {
    // An unusual document must still open normally.
    return fallback;
  }
  return {
    title: fields.get('og:title') ?? fields.get('title') ?? fields.get('h1') ?? fallback.title,
    description: fields.get('og:description') ?? fields.get('description') ?? fields.get('p') ?? '',
  };
}
