// What an app shows of an email or direct message that woke a thread
// (docs/protocol/hibernation.md, "The reply that woke it"). Its words and its
// link are a stranger's, so the runner that takes it in and the backend that
// passes it on to another Mac clean it here, the same way. No imports: Convex
// loads this too (convex/sync.ts).

// The most of each part a card shows, in characters.
export const REPLY_MAX = { from: 120, app: 60, subject: 500, text: 2000 } as const;
const URL_MAX = 1000;

// Control characters, and marks that turn the text after them back to front
// or hide in it.
const HIDDEN = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

// Something other than spaces and characters with no width of their own.
const SEEN = /[^\s\u200b-\u200d\u2060\ufe0f\ufeff]/;

// `lines`: new lines are kept, for a message's own text.
export function shownWords(s: string, lines = false): string {
  const flat = lines ? s.replace(/\r\n?|[\u2028\u2029]/g, '\n').replace(/\t/g, ' ') : s.replace(/\s+/g, ' ');
  const seen = flat.replace(HIDDEN, '').trim();
  if (!SEEN.test(seen)) return '';
  return lines ? seen : seen.replace(/ +/g, ' ');
}

// A link a click may open: https: to a named host, or slack:, with no login
// in it, as the parser reads it. Read from the parsed address, as every
// JavaScript runtime writes that the same way.
function openableLink(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  let href: string;
  try {
    href = new URL(raw.trim()).href;
  } catch {
    return undefined;
  }
  const m = /^(https|slack):\/\/([^/?#@]+)(?:[/?#]|$)/.exec(href);
  if (!m || href.length > URL_MAX) return undefined;
  if (m[1] === 'https' && !/\.[a-z][a-z0-9-]*\.?(?::\d+)?$/.test(m[2]!)) return undefined;
  return href;
}

export type CleanReply = { from?: string; app?: string; subject?: string; text?: string; at?: string; url?: string };

// `cut`: how the caller shortens a part. A part with nothing left is dropped.
export function cleanReply(raw: Record<string, unknown>, cut: (text: string, part: keyof typeof REPLY_MAX) => string): CleanReply {
  const out: CleanReply = {};
  for (const part of ['from', 'app', 'subject', 'text'] as const) {
    const v = raw[part];
    const words = typeof v === 'string' ? cut(shownWords(v, part === 'text'), part) : '';
    if (words) out[part] = words;
  }
  const at = typeof raw.at === 'string' ? Date.parse(raw.at) : NaN;
  if (Number.isFinite(at)) out.at = new Date(at).toISOString();
  const url = openableLink(raw.url);
  if (url) out.url = url;
  return out;
}
