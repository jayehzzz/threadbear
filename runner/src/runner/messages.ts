// Small helpers for the messages a thread is sent and the titles it gets.
// Split out of runner.ts (24 Nov 2026) so its parts under runner/ can use them
// without importing runner.ts back (mikecann-lint's no-import-cycle).
import fs from 'node:fs';
import crypto from 'node:crypto';
import type { DesignReview, EventBody, ImageRef, MessageOrigin, Question, ReviewDraft } from '../protocol.ts';
import { ErrorCode, LIMITS, RpcError, sentByAgent } from '../protocol.ts';
import type { QueuedSend } from '../store.ts';
import type { SendOptions } from '../runner.ts';
import { cutSafely, firstLineSafely, isSafeSlice, safeTransform } from '../safe-cut.ts';

export function isAutomaticInput(q: Pick<QueuedSend, 'origin' | 'retryAfterInterrupt'>): boolean {
  return q.origin === 'schedule' || q.origin === 'runner' || q.retryAfterInterrupt === true;
}

// A UUID-shaped id in the existing message/turn field, so it survives every
// runner handover and crash without adding metadata for clients to mirror.
export function scheduledMessageId(threadId: string, scheduleId: string, run: string): string {
  const hex = crypto.createHash('sha256').update(JSON.stringify([threadId, scheduleId, run])).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

// Typed by Mike, at the Mac or on his phone: not the runner's, a
// schedule's or an agent's (another thread's, or this one's own `then`
// from move_thread, which once stopped the turn that sent it on a move to
// another login). Never one carrying outside content (runner/outside.ts),
// which a thread's own key can send with no origin (Gemini's review, 3 Dec
// 2026: it could steer into a compacting turn as his would). Nor one sent
// with a thread's key (notOwner, rpc-gate.ts), which drops any origin it
// gave: tb red-watch's "failed on main again" note, run with one, revived a
// hibernated fix thread as if he had picked it back up (4 Dec 2026).
export function fromMike(text: string, opts: Pick<SendOptions, 'origin' | 'outside' | 'notOwner'>): boolean {
  if (opts.outside || opts.notOwner) return false;
  if (opts.origin && opts.origin !== 'phone') return false;
  return !sentByAgent(text);
}

export function userMessage(msg: QueuedSend): EventBody {
  return {
    type: 'user.message',
    text: msg.text,
    images: msg.images,
    ...(msg.videos?.length ? { videos: msg.videos } : {}),
    ...(msg.origin ? { origin: msg.origin } : {}),
    ...(msg.notOwner ? { notOwner: true as const } : {}),
    ...(msg.wakeReason ? { wakeReason: msg.wakeReason } : {}),
    ...(msg.reply ? { reply: msg.reply } : {}),
    ...(msg.scheduleId ? { scheduleId: msg.scheduleId } : {}),
    ...(msg.reviewId ? { reviewId: msg.reviewId, reviewResponse: msg.reviewResponse } : {}),
    ...(msg.answers?.length ? { answers: msg.answers } : {}),
    ...(msg.editOf ? { editOf: msg.editOf } : {}),
  };
}

export function checkImages(images: ImageRef[]): void {
  for (const img of images) {
    if (!img || typeof img.path !== 'string' || !fs.existsSync(img.path)) {
      throw new RpcError(ErrorCode.badParams, `Image not found: ${img?.path}`);
    }
  }
}

export function checkVideos(videos: { path: string }[]): void {
  for (const video of videos) {
    if (!video || typeof video.path !== 'string' || !fs.existsSync(video.path)) {
      throw new RpcError(ErrorCode.badParams, `Video not found: ${video?.path}`);
    }
  }
}

const INLINE_MEDIA = /\[(Picture|Video) ([1-9]\d{0,2})\]/g;
const LEADING_INLINE_MEDIA = /^(?:\s*\[(?:Picture|Video) [1-9]\d{0,2}\])+\s*/;
const MAX_CHIP_REWRITES = 64;

function isSpaceChar(ch: number): boolean {
  return (
    (ch >= 0x09 && ch <= 0x0d) ||
    ch === 0x20 ||
    ch === 0x85 ||
    ch === 0xa0 ||
    ch === 0x1680 ||
    (ch >= 0x2000 && ch <= 0x200a) ||
    ch === 0x2028 ||
    ch === 0x2029 ||
    ch === 0x202f ||
    ch === 0x205f ||
    ch === 0x3000
  );
}

function isLineBreakChar(ch: number): boolean {
  return ch === 0x0a || ch === 0x0b || ch === 0x0c || ch === 0x0d || ch === 0x85 || ch === 0x2028 || ch === 0x2029;
}

function isIdChar(ch: number): boolean {
  return (ch >= 0x30 && ch <= 0x39) || (ch >= 0x41 && ch <= 0x5a) || (ch >= 0x61 && ch <= 0x7a) || ch === 0x5f || ch === 0x2d;
}

function isHostChar(ch: number): boolean {
  return (ch >= 0x30 && ch <= 0x39) || (ch >= 0x41 && ch <= 0x5a) || (ch >= 0x61 && ch <= 0x7a) || ch === 0x2d || ch === 0x2e;
}

function isNotionHost(host: string): boolean {
  for (const top of ['notion.so', 'notion.site', 'notion.com']) {
    if (host === top) return true;
    if (host.endsWith(`.${top}`)) {
      const labels = host.slice(0, -(top.length + 1));
      if (labels.length > 0 && labels.split('.').every((part) => part.length > 0)) return true;
    }
  }
  return false;
}

// `(https://…notion.so/…)` or `(thread:<id>)` at `at`: index just past `)`,
// or -1. Mirrors desktop/core/src/chips.rs's linear-time scanner.
function mentionDestinationEnd(text: string, at: number, stop?: Int32Array): number {
  const n = text.length;
  if (at >= n || text.charCodeAt(at) !== 0x28 /* ( */) return -1;
  const begin = at + 1;
  let k: number;
  if (text.startsWith('thread:', begin)) {
    k = begin + 7;
    const idStart = k;
    while (k < n && isIdChar(text.charCodeAt(k))) k++;
    if (k === idStart) return -1;
  } else if (text.startsWith('https://', begin) && stop) {
    const hostStart = begin + 8;
    k = hostStart;
    while (k < n && isHostChar(text.charCodeAt(k))) k++;
    if (k >= n || text.charCodeAt(k) !== 0x2f /* / */ || !isNotionHost(text.slice(hostStart, k))) return -1;
    k = stop[k]!;
  } else {
    return -1;
  }
  return k < n && text.charCodeAt(k) === 0x29 /* ) */ ? k + 1 : -1;
}

function unescapeMentionLabel(raw: string): string {
  if (!raw.includes('\\[') && !raw.includes('\\]')) return raw;
  return raw.replace(/\\([[\]])/g, '$1');
}

// Unwraps `[title](thread:<id>)` and `[title](https://…notion.so/…)` mention
// chips to their unescaped title, in O(n) time.
function unwrapMentions(text: string, maxChars?: number): string {
  const hasNotion = text.includes('notion.');
  if (!hasNotion && !text.includes('](thread:')) return text;
  const n = text.length;
  let stop: Int32Array | undefined;
  if (hasNotion) {
    stop = new Int32Array(n + 1);
    stop[n] = n;
    for (let k = n - 1; k >= 0; k--) {
      const ch = text.charCodeAt(k);
      stop[k] = ch === 0x29 /* ) */ || isSpaceChar(ch) ? k : stop[k + 1]!;
    }
  }
  const budget = maxChars !== undefined ? maxChars + 200 : undefined;
  let out = '';
  let cursor = 0;
  let i = 0;
  let rewrites = 0;
  let seenNonSpace = 0;
  while (i < n) {
    if (rewrites >= MAX_CHIP_REWRITES || (budget !== undefined && seenNonSpace > budget)) break;
    const ch0 = text.charCodeAt(i);
    if (ch0 !== 0x5b /* [ */) {
      if (!isSpaceChar(ch0)) seenNonSpace++;
      i++;
      continue;
    }
    let k = i + 1;
    let end = -1;
    while (k < n) {
      const ch = text.charCodeAt(k);
      if (ch === 0x5d /* ] */) {
        end = k;
        break;
      }
      if (isLineBreakChar(ch)) break;
      if (ch === 0x5c /* \ */) {
        if (k + 1 >= n || isLineBreakChar(text.charCodeAt(k + 1))) break;
        k += 2;
      } else {
        k++;
      }
    }
    if (end < 0) {
      const next = Math.max(k, i + 1);
      for (let p = i; p < next; p++) if (!isSpaceChar(text.charCodeAt(p))) seenNonSpace++;
      i = next;
      continue;
    }
    let start = -1;
    for (let j = i; j < end - 1; j++) {
      if (text.charCodeAt(j) === 0x5b /* [ */ && (j === 0 || text.charCodeAt(j - 1) !== 0x21 /* ! */)) {
        start = j;
        break;
      }
    }
    const after = start >= 0 ? mentionDestinationEnd(text, end + 1, stop) : -1;
    if (start >= 0 && after > 0) {
      const label = unescapeMentionLabel(text.slice(start + 1, end));
      out += text.slice(cursor, start) + label;
      for (let p = i; p < start; p++) if (!isSpaceChar(text.charCodeAt(p))) seenNonSpace++;
      for (let p = 0; p < label.length; p++) if (!isSpaceChar(label.charCodeAt(p))) seenNonSpace++;
      cursor = after;
      i = after;
      rewrites++;
    } else {
      for (let p = i; p <= end; p++) if (!isSpaceChar(text.charCodeAt(p))) seenNonSpace++;
      i = end + 1;
    }
  }
  return cursor === 0 ? text : out + text.slice(cursor);
}

function stripLeadingMedia(s: string): string {
  if (!s.includes('[Picture ') && !s.includes('[Video ')) return s;
  const leading = LEADING_INLINE_MEDIA.exec(s);
  return leading && leading[0].length > 0 ? s.slice(leading[0].length) : s;
}

// Strips Threadbear's wire chip syntax from user text for titles and one-line
// previews: drops leading `[Picture N]` / `[Video N]` markers (before and after
// unwrapping mentions so leading media never consumes the mention budget and a
// referenced thread's leading `[Picture N]` goes too), unwraps thread/Notion
// mention links, and turns mid-sentence markers into `Picture N` / `Video N`.
// Run through safeTransform so no rewrite can ever expose a secret.
function stripInlineChips(text: string, maxChars?: number): string {
  let s = stripLeadingMedia(unwrapMentions(stripLeadingMedia(text), maxChars));
  if (s.includes('[Picture ') || s.includes('[Video ')) {
    const budget = maxChars !== undefined ? maxChars + 200 : undefined;
    let out = '';
    let cursor = 0;
    let rewrites = 0;
    INLINE_MEDIA.lastIndex = 0;
    for (let m = INLINE_MEDIA.exec(s); m; m = INLINE_MEDIA.exec(s)) {
      if (rewrites >= MAX_CHIP_REWRITES || (budget !== undefined && out.length + (m.index - cursor) > budget)) break;
      const end = m.index + m[0].length;
      out += s.slice(cursor, m.index) + `${m[1]} ${m[2]}`;
      cursor = end;
      rewrites++;
    }
    if (cursor > 0) s = out + s.slice(cursor);
  }
  return s;
}

export function plainMessageText(text: string, maxChars?: number): string {
  return safeTransform(text ?? '', (s) => stripInlineChips(s, maxChars));
}

export function titleFrom(text: string, fallback = 'Image'): string {
  const trimmed = (text ?? '').trim();
  if (!trimmed) return fallback;
  if (/^(?:`[^`\n]+\.(?:mp4|mov|m4v)`\s*)+$/i.test(trimmed)) return 'Video';
  const cleaned = plainMessageText(text, LIMITS.titleChars);
  const cleanedTrimmed = cleaned.trim();
  if (!cleanedTrimmed) {
    const onlyVideo = !trimmed.includes('[Picture ') && trimmed.includes('[Video ');
    return onlyVideo ? 'Video' : fallback;
  }
  if (/^(?:`[^`\n]+\.(?:mp4|mov|m4v)`\s*)+$/i.test(cleanedTrimmed)) return 'Video';
  return firstLineSafely(cleaned, LIMITS.titleChars);
}

// What the runner asks a small model for a thread's title. The examples
// do more than the rules: without them Haiku drifts into Title Case and
// sometimes describes the naming job itself.
export const TITLE_PROMPT = [
  'You name threads in Threadbear, an app for running AI agents, mostly for coding.',
  'Reply with the title only: 2 to 6 words saying what the thread is about.',
  'Sentence case: a capital for the first word and for names only. No quotes, no full stop, no dashes, no emoji.',
  'Never mention titles, threads or the person asking.',
  '',
  'Message: can you look at why the upload test keeps failing on CI',
  'Title: Fix the flaky upload test on CI',
  '',
  'Message: Hey, does the runner keep running even if we restart the UI?',
  'Title: Does the runner outlive the app',
  '',
  'Message: hello there',
  'Title: Hello',
].join('\n');

// Label prefixes small models sometimes copy from TITLE_PROMPT's "Title:"
// examples (e.g. "Thread title: ...", "Slack thread title: ...",
// "Threadbear title: ...", "Screenshot title: ..."). Only known label
// modifiers, so legitimate titles like "Fix thread title: wrap long lines"
// or "Thread title UI: rename and project icons" pass untouched.
const TITLE_LABEL_RE =
  /^\*{0,2}(?:(?:suggested|proposed|short|new|slack|threadbear|chat|conversation|message|screenshot|email)\s+){0,2}(?:thread\s+)?title\*{0,2}:\*{0,2}\s*/i;

// Prompt echoes and meta-responses where a small model parrots TITLE_PROMPT
// or describes the naming job instead of naming the thread (e.g. "Reply with
// the title only, for the first message", 3 Dec 2026). Kept narrow so real
// titles about threads or titles ("Fix garbled thread titles from inline
// chips", "Thread title UI: rename and project icons", "Reply with a title
// when saving drafts", "Limit summaries to 2 to 6 words") are never dropped.
const META_TITLE_RES: readonly RegExp[] = [
  /^(?:reply|respond|answer)\s+with\s+(?:only\s+)?(?:the|a)\s+(?:short\s+|thread\s+)?title(?:\s+only\b|\s+for\s+(?:the|this)\b|[,:]|$)/i,
  /^(?:reply|respond|answer|return|output|write|give|provide)\s+(?:with\s+)?(?:only\s+)?(?:the\s+|a\s+)?title\s+only\b/i,
  /^(?:only|just)\s+(?:reply|respond|answer|return|output|write|give|provide)\s+(?:with\s+)?(?:the|a)\s+(?:short\s+|thread\s+)?title\b/i,
  /^(?:just\s+|only\s+)?(?:the\s+|a\s+)?title\s+only\b/i,
  /^(?:just|only)\s+(?:the|a)\s+(?:short\s+|thread\s+)?title\b/i,
  /\byou\s+name\s+threads\b/i,
  /\bwhat\s+(?:the|this)\s+thread\s+is\s+about\b/i,
  /^(?:(?:(?:a|the)\s+)?(?:short\s+|thread\s+)?title\s*(?:in|of|:)?\s*)?(?:2|two)\s+to\s+(?:6|six)\s+words\b/i,
  /\bnever\s+mention\s+titles\b/i,
  /\bno\s+quotes,\s*no\s+full\s+stop\b/i,
  /\ba\s+capital\s+for\s+the\s+first\s+word\b/i,
  /^(?:(?:sure|certainly|okay|ok)[,!.]?\s+)?here(?:['’]s|\s+is)\s+(?:the|a|your)\s+(?:(?:suggested|proposed|short|new|thread|threadbear|slack)\s+){0,2}title\b/i,
  /^(?:(?:a|the)\s+)?(?:(?:suggested|proposed|short|new|thread|threadbear|slack)\s+){0,2}title\s+(?:for|of)\s+(?:the|this)\s+(?:first\s+message|message|thread|conversation|chat)\b/i,
  /^(?:(?:suggested|proposed|short|new|slack|threadbear|chat|conversation|message|screenshot|email)\s+){0,2}(?:thread\s+)?title$/i,
  /^(?:no\s+title(?:\s+(?:needed|provided|available|possible|given|found|yet))?|untitled(?:\s+thread)?|n\/a|none)$/i,
  /^(?:i\s+)?(?:cannot|can['’]t|couldn['’]t|unable\s+to)\s+(?:generate|create|provide|write|give|suggest|determine|come\s+up\s+with)\s+(?:a\s+)?(?:short\s+|thread\s+)?title\b/i,
  /^(?:i\s+)?(?:cannot|can['’]t|couldn['’]t|unable\s+to)\s+name\s+(?:this|the)\s+thread\b/i,
  /^(?:please\s+provide\s+(?:a|the)\s+(?:message|text|prompt|thread)|no\s+message\s+(?:provided|given|found)|empty\s+message)\b/i,
];

function isMetaTitle(title: string): boolean {
  return META_TITLE_RES.some((re) => re.test(title));
}

function isSpace(ch: string): boolean {
  return ch.trim() === '';
}

function isWrapQuote(ch: string): boolean {
  return ch === '"' || ch === "'" || ch === '`';
}

// A model's title, tidied: first line, no label prefix, no wrapping quotes or
// full stop, nothing after a dash. One that runs long (rambling, or cut off by
// the token limit) or echoes the prompt is no title at all, so the first line
// stays. Offsets in `raw` are tracked through every step so isSafeSlice checks
// the exact surviving slice (not an earlier duplicate inside a stripped label).
export function cleanTitle(text: string): string {
  const raw = text ?? '';
  let start = 0;
  let end = 0;
  for (let i = 0; i <= raw.length; ) {
    const nl = raw.indexOf('\n', i);
    const lineEnd = nl < 0 ? raw.length : nl;
    let s = i;
    let e = lineEnd;
    while (s < e && isSpace(raw[s]!)) s++;
    while (e > s && isSpace(raw[e - 1]!)) e--;
    if (s < e) {
      start = s;
      end = e;
      break;
    }
    if (nl < 0) break;
    i = nl + 1;
  }
  if (start >= end) return '';

  const trimSpan = (): void => {
    while (start < end && isSpace(raw[start]!)) start++;
    while (end > start && isSpace(raw[end - 1]!)) end--;
  };
  const stripStars = (): void => {
    while (start < end && raw[start] === '*') start++;
    while (end > start && raw[end - 1] === '*') end--;
    trimSpan();
  };
  const unwrapQuotes = (): void => {
    // Quotes only when they wrap the whole title; ones inside it stay.
    if (end - start >= 2 && isWrapQuote(raw[start]!) && raw[end - 1] === raw[start]) {
      start++;
      end--;
      trimSpan();
    }
  };

  stripStars();
  unwrapQuotes();
  const label = TITLE_LABEL_RE.exec(raw.slice(start, end));
  if (label) {
    start += label[0].length;
    trimSpan();
  }
  const dash = /\s[—–-]\s/.exec(raw.slice(start, end));
  if (dash) {
    end = start + dash.index;
    trimSpan();
  }
  stripStars();
  unwrapQuotes();
  if (end > start && raw[end - 1] === '.') {
    end--;
    trimSpan();
  }
  const t = raw.slice(start, end);
  if (!t || t.length > LIMITS.titleChars || t.split(/\s+/).length > 10) return '';
  if (isMetaTitle(t)) return '';
  // Each tidy-up (its first line, before a dash, without quotes or a full
  // stop) is a cut of the model's text: one through a secret is no title
  // (safe-cut.ts), and the thread keeps the one titleFrom made.
  if (!isSafeSlice(raw, start, end)) return '';
  return t;
}

// The sidebar's "You: ..." line: what Mike last said to a thread, in one
// line. Not the runner's, a schedule's or another agent's messages, which
// he didn't write. A design review's reply is his words (reply, then
// notes), or which ones he picked, without the "Review: <title> (<id>)" heading.
export function askedLine(m: { text: string; origin?: MessageOrigin; reviewId?: string; reviewResponse?: ReviewDraft }, reviews?: DesignReview[], max = LIMITS.previewChars): string | undefined {
  if (!fromMike(m.text, m)) return undefined;
  let text = m.text;
  if (m.reviewId && m.reviewResponse) {
    const r = m.reviewResponse;
    const words = [r.reply, ...Object.values(r.notes)].filter(Boolean);
    const options = reviews?.find(v => v.id === m.reviewId)?.options ?? [];
    const picked = (r.pickedIds ?? (r.pickedId ? [r.pickedId] : [])).map(id => options.find(o => o.id === id)?.title).filter(Boolean);
    const marks = Array.isArray(r.marks) ? r.marks.length : 0;
    text = words.length ? words.join(' ') : picked.length ? `Picked ${picked.join(' + ')}` : r.none ? 'None of them' : marks ? `Marked ${marks === 1 ? 'a part' : `${marks} parts`}` : '';
  }
  return oneLine(plainMessageText(text, max), max) || undefined;
}

export function oneLine(text: string, max: number): string {
  const s = text.replace(/\s+/g, ' ').trim();
  // Never through a secret: these lines go to Convex (safe-cut.ts).
  return cutSafely(s, max, '…');
}

// Maps answers keyed by question text, header or index to question text,
// which is what the CLI's AskUserQuestion expects.
export function matchAnswers(questions: Question[], answers: Record<string, string>): Record<string, string> | null {
  const out: Record<string, string> = {};
  questions.forEach((q, i) => {
    const v = answers[q.question] ?? (q.header ? answers[q.header] : undefined) ?? answers[String(i)];
    if (typeof v === 'string') out[q.question] = v;
  });
  if (questions.length && Object.keys(out).length === 0) return null;
  return out;
}
