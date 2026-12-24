// The email or message that woke a thread (`reply`, docs/protocol/hibernation.md,
// "The reply that woke it"), as the Mac draws it (desktop/core's
// person_wait.rs, WokenBy). A stranger wrote it: its words are only ever
// plain text, and its link is one of two kinds or none. The apps' copies run
// the same cases (shared/cases/woken-by.json).
import { MAX_ASK_CHARS } from './link-policy.ts';

export type MailReply = { id: string; from: string; app?: string; subject?: string; text?: string; at?: string; url?: string };

export type WokenBy = {
  from: string;
  // Up to two letters for the face, and its colour in degrees: the same
  // person keeps the same one.
  initials: string;
  hue: number;
  subject?: string;
  text?: string;
  app?: string;
  // Its link and what that says: "Open in Slack", "Open the email".
  link?: { url: string; label: string };
};

// For a message that's only a picture, a file or a link.
export const NO_WORDS = 'No words in this one, only a file, picture or link.';

export function wokenBy(reply: MailReply | undefined): WokenBy | undefined {
  const from = oneLine(reply?.from, 60);
  if (!reply || !from) return undefined;
  const app = oneLine(reply.app, 24);
  const subject = oneLine(reply.subject, 200);
  const text = typeof reply.text === 'string' ? [...shown(reply.text)].slice(0, TEXT_CHARS).join('').trim() : '';
  const host = linkHost(reply.url);
  return {
    from,
    initials: initials(from),
    hue: new TextEncoder().encode(from).reduce((h, b) => (Math.imul(h, 31) + b) >>> 0, 7) % 360,
    ...(subject ? { subject } : {}),
    ...(text ? { text } : {}),
    ...(app ? { app } : {}),
    ...(host !== undefined ? { link: { url: reply.url!, label: openLabel(app, host) } } : {}),
  };
}

// The runner sends about 2,000 of a message; more than this isn't drawn.
const TEXT_CHARS = 4000;

// Without what hides or reorders the words around it (controls, bidi
// overrides, zero-width characters). The joiners stay: some emoji and
// scripts need them.
function shown(s: string): string {
  return s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (c) => ('\n\t\u200c\u200d'.includes(c) ? c : ''));
}

// One line, trimmed and capped.
function oneLine(s: unknown, max: number): string {
  if (typeof s !== 'string') return '';
  const words = shown(s.trim().replace(/[\s\u0085]+/g, ' ')).trim();
  const chars = [...words];
  return chars.length <= max ? words : `${chars.slice(0, max).join('').trimEnd()}…`;
}

function initials(from: string): string {
  const letters = from.split(' ').flatMap((w) => /[\p{L}\p{N}]/u.exec(w)?.[0] ?? []);
  const picked = letters.length > 1 ? [letters[0]!, letters.at(-1)!] : letters;
  return picked.join('').toUpperCase() || '?';
}

const SLACK_APP = 'slack:';

// Where the link goes: an https:// one to a plain host (no name or password
// before it, which can pass for one), or a slack:// one. None for the rest.
function linkHost(url: string | undefined): string | undefined {
  if (typeof url !== 'string' || url.length > 2048 || !/^[\x21-\x7e]+$/.test(url) || url.includes('\\')) return undefined;
  // One that asks first is opened only up to its own cap.
  if (/^slack:\/\//i.test(url)) return url.length <= MAX_ASK_CHARS ? SLACK_APP : undefined;
  const to = /^https:\/\/([a-z0-9-]+(?:\.[a-z0-9-]+)*)(?::(\d{1,5}))?(?:[/?#]|$)/i.exec(url);
  const port = Number(to?.[2] ?? 443);
  return port > 0 && port <= 65535 ? to?.[1]?.toLowerCase() : undefined;
}

const OWN: Record<string, string[]> = {
  '': ['mail.google.com', 'outlook.live.com', 'outlook.cloud.microsoft', 'outlook.office.com', 'outlook.office365.com', 'mail.yahoo.com', 'app.fastmail.com', 'www.icloud.com'],
  slack: ['slack.com'],
  messenger: ['messenger.com', 'facebook.com'],
  whatsapp: ['whatsapp.com', 'wa.me'],
  instagram: ['instagram.com'],
  telegram: ['telegram.org', 't.me'],
  discord: ['discord.com'],
};

// The site's name when it isn't that app's own, so the words never say one
// place and open another.
function openLabel(app: string, host: string): string {
  if (host === SLACK_APP) return 'Open in Slack';
  const key = app.toLowerCase();
  const own = Object.hasOwn(OWN, key) ? OWN[key]! : [];
  if (!own.some((o) => host === o || host.endsWith(`.${o}`))) return `Open on ${host}`;
  return app ? `Open in ${app}` : 'Open the email';
}
