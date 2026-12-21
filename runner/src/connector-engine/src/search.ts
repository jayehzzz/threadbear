// One search across the services an agent can use, and reading one result:
// the work behind connectors__search and connectors__open. The gateway hands
// in the services (each call it makes goes through the policy and the call
// log there); this file knows how each kind of service is best asked and
// how its answers are ranked and cut down.
//
// Passing a question straight to each service's own search works badly:
// mail and calendars match literal words only, a calendar hides past events
// unless given a start date, and some searches return whole pages or twenty
// full messages. So a question becomes keywords, each service is asked the
// way it answers best, and the hits are ranked by keyword overlap.

import type { SearchConfig } from "./config.ts";

type CallResult = { text: string; isError: boolean };

/** Calls one of a service's tools by the service's own name for it. */
type ServiceCall = (tool: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<CallResult>;

/** Thrown by a service's call when the agent may not make it. The message is what the agent is told. */
export class NotAllowed extends Error {}

export type Service = {
  id: string;
  prefix: string;
  title: string;
  // The engine's own Gmail or Google Calendar.
  google?: "gmail" | "calendar";
  // The service's own tool names.
  tools: ReadonlySet<string>;
  call: ServiceCall;
};

type SearchOptions = {
  // The agent's name for connectors__open, for the last line of a search.
  openTool: string;
  settings?: SearchConfig;
  // Left out of keywords taken from the question: every question is about them.
  ownerName?: string;
  // Services that would be searched if they were up, and why they aren't.
  unavailable?: readonly { prefix: string; label: string; why: string }[];
  signal?: AbortSignal;
  sourceTimeoutMs?: number;
  // Tests set these; otherwise the clock and the host's own time zone.
  now?: number;
  timeZone?: string;
};

type OpenOptions = Pick<SearchOptions, "signal" | "timeZone">;

type Hit = {
  ref: string;
  title: string;
  who?: string;
  // When it happened, or for an all-day event just its day.
  at?: number;
  day?: string;
  snippet: string;
  score: number;
  // How many of the keywords it has.
  matches: number;
  similar?: number;
  also?: string[];
};

type Ctx = {
  query: string;
  kw: string[];
  now: number;
  since?: string;
  until?: string;
  sinceMs?: number;
  untilMs?: number;
  limit: number;
  /** Calls a tool and reads its JSON answer. Throws when the tool fails. */
  call: (tool: string, args: Record<string, unknown>) => Promise<unknown>;
};

// One heading in the answer. A service is usually one source.
type Source = {
  label: string;
  // Drop weak hits once enough strong ones are found. Not for a service that ranks its own.
  floor: boolean;
  // Sources of the same kind can hold the same item (an invite in two inboxes).
  twins?: string;
  search: (ctx: Ctx) => Promise<Hit[]>;
};

const DAY_MS = 86_400_000;
const SOURCE_TIMEOUT_MS = 12_000;
const DEFAULT_LIMIT = 4;
const MAX_LIMIT = 10;
const SNIPPET_CHARS = 220;
const DEFAULT_OPEN_CHARS = 6_000;
const MAX_OPEN_CHARS = 20_000;

// ---------------------------------------------------------------- reading

type Json = Record<string, unknown>;

function record(value: unknown): Json {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {};
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function str(value: unknown): string {
  return typeof value === "string" ? value : typeof value === "number" ? String(value) : "";
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

function numberArg(value: unknown): number | undefined {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  return Number.isFinite(n) ? Math.floor(n) : undefined;
}

/** A list of words from an argument: an array, or one string with commas. */
function wordsArg(value: unknown, max: number): string[] {
  const items = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
  return items
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim().slice(0, 80))
    .filter(Boolean)
    .slice(0, max);
}

// ------------------------------------------------------------------ times

const formats = new Map<string, Intl.DateTimeFormat>();

function hostZone(): string {
  return new Intl.DateTimeFormat().resolvedOptions().timeZone;
}

function clockParts(ms: number, timeZone: string): Record<string, string> {
  let format = formats.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formats.set(timeZone, format);
  }
  return Object.fromEntries(format.formatToParts(new Date(ms)).map((part) => [part.type, part.value]));
}

/** "2026-03-31 14:05" on the clock of that time zone. */
function localTime(ms: number, timeZone: string): string {
  const p = clockParts(ms, timeZone);
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}

/** How far that zone's clock is ahead of UTC at that moment. */
function zoneOffset(ms: number, timeZone: string): number {
  const p = clockParts(ms, timeZone);
  const shown = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second));
  return shown - Math.floor(ms / 1000) * 1000;
}

/** The moment a clock in that zone shows this day and time. */
function zonedMs(day: string, hours: number, minutes: number, seconds: number, timeZone: string): number {
  const [y, m, d] = day.split("-").map(Number);
  const wall = Date.UTC(y!, m! - 1, d!, hours, minutes, seconds);
  const guess = wall - zoneOffset(wall, timeZone);
  return wall - zoneOffset(guess, timeZone);
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

function validDay(value: string): boolean {
  if (!DAY.test(value)) return false;
  const ms = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === value;
}

function ymd(ms: number, separator = "-"): string {
  return new Date(ms).toISOString().slice(0, 10).replaceAll("-", separator);
}

// --------------------------------------------------- keywords and ranking

const STOP = new Set(
  (
    "a an and are as at be been but by can could did do does for from had has have he her him his how i if in into is it its me my of on or our " +
    "she so some than that the their them then there these they this to up us was we were what when where which while who whom why will with would you your " +
    "about after again all also any before being between both each few more most much no not only other out over own same should such too very just " +
    "say said says talk talked tell told think thought get got go going went thing things happen happened someone something people still whether"
  ).split(" "),
);

/** The words of a question worth matching on: names, numbers and long words, in the order asked. */
export function keywordsFrom(query: string, max = 4, alsoSkip: readonly string[] = []): string[] {
  const words = query.match(/[\p{L}\p{N}][\p{L}\p{N}'’.-]*[\p{L}\p{N}]|[\p{L}\p{N}]/gu) ?? [];
  const seen = new Set<string>(alsoSkip.map((word) => word.toLowerCase()));
  const scored: { word: string; index: number; score: number }[] = [];
  words.forEach((raw, index) => {
    const word = raw.replace(/['’]s$/i, "");
    const lower = word.toLowerCase();
    if (lower.length < 2 || STOP.has(lower) || seen.has(lower)) return;
    seen.add(lower);
    const score = (/^\p{Lu}/u.test(word) && index > 0 ? 3 : 0) + (/\d/.test(word) ? 2 : 0) + Math.min(lower.length, 10) / 5;
    scored.push({ word, index, score });
  });
  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, max)
    .sort((a, b) => a.index - b.index)
    .map((entry) => entry.word);
}

function stem(word: string): string {
  const w = word.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  if (w.length <= 4) return w;
  return w.replace(/(ing|ed|es|s)$/u, "").slice(0, 7);
}

/** How many of the keywords appear in the text, by stem. */
export function matchCount(text: string, kw: readonly string[]): number {
  const stems = new Set((text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).map(stem));
  // One word as the start of another counts from five letters up: "stan" is not "stanley".
  const near = (part: string) => [...stems].some((s) => Math.min(s.length, part.length) >= 5 && (s.startsWith(part) || part.startsWith(s)));
  let count = 0;
  for (const keyword of kw) {
    const parts = (keyword.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).map(stem);
    if (parts.length && parts.every((part) => stems.has(part) || near(part))) count++;
  }
  return count;
}

/** Markdown links as their text: "[the plan](https://…)" becomes "the plan". */
function linkText(text: string): string {
  return text.replace(/!?\[([^\]\n]*)\]\([^)\s]*\)/g, "$1");
}

/** Text for a snippet, without the link addresses that would fill it. */
function withoutAddresses(text: string): string {
  return (
    linkText(text)
      // Slack's <https://…|label> and <@U123|name>, then a bare <https://…>.
      .replace(/<[^<>|\s]+\|([^<>]*)>/g, "$1")
      .replace(/<https?:\/\/[^<>\s]*>/g, "")
      // A long address left on its own keeps only where it leads.
      .replace(/https?:\/\/(?:www\.)?([^\s/?#]+)\S*/g, (url: string, host: string) => (url.length > 40 ? `${host}/…` : url))
  );
}

/** The text on one line, cut to about `width` characters around the first keyword in it. */
export function snippetAround(text: string, kw: readonly string[], width = SNIPPET_CHARS): string {
  const flat = withoutAddresses(text).replace(/\s+/g, " ").trim();
  if (flat.length <= width) return flat;
  const lower = flat.toLowerCase();
  let at = -1;
  for (const keyword of kw) {
    const found = lower.indexOf(stem(keyword));
    if (found >= 0 && (at < 0 || found < at)) at = found;
  }
  const start = at < 0 ? 0 : Math.max(0, at - Math.floor(width / 3));
  return (start > 0 ? "…" : "") + flat.slice(start, start + width) + (start + width < flat.length ? "…" : "");
}

/** 1 for today, a half for a month away, either side. */
function recency(ms: number | undefined, now: number): number {
  if (!ms || Number.isNaN(ms)) return 0;
  return 1 / (1 + Math.abs(now - ms) / DAY_MS / 30);
}

function inWindow(ms: number | undefined, ctx: Ctx): boolean {
  if (!ms) return true;
  if (ctx.sinceMs && ms < ctx.sinceMs) return false;
  if (ctx.untilMs && ms > ctx.untilMs) return false;
  return true;
}

function time(value: unknown): number | undefined {
  const ms = typeof value === "number" ? value : Date.parse(str(value));
  return Number.isNaN(ms) ? undefined : ms;
}

/** Mail snippets and event descriptions as plain text. */
function plain(text: string): string {
  return text
    .replace(/<br\s*\/?>|<\/p>|<\/div>|<\/li>/gi, "\n")
    .replace(/<[^>]{1,2000}>/g, "")
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

/**
 * Several asks of one source at once. One that fails is left out as long as
 * another answered; a call the agent may not make always stops the source.
 */
async function settle(asks: Promise<unknown>[]): Promise<unknown[]> {
  const done = await Promise.allSettled(asks);
  const refused = done.find((result) => result.status === "rejected" && result.reason instanceof NotAllowed);
  const failed = refused ?? (done.every((result) => result.status === "rejected") ? done[0] : undefined);
  if (failed?.status === "rejected") throw failed.reason;
  return done.map((result) => (result.status === "fulfilled" ? result.value : undefined));
}

// ------------------------------------------------------------------ Gmail

function gmailSource(service: Service): Source {
  const search = async (ctx: Ctx): Promise<Hit[]> => {
    const dates = (ctx.sinceMs ? ` after:${ymd(ctx.sinceMs, "/")}` : "") + (ctx.untilMs ? ` before:${ymd(ctx.untilMs + DAY_MS, "/")}` : "");
    // Gmail needs every word to match and doesn't stem, and symbols such as "$200" match nothing.
    const clean = ctx.kw.map((keyword) => keyword.replace(/[^\p{L}\p{N}.@_-]/gu, " ").trim()).filter((keyword) => keyword && !/^\d+$/.test(keyword));
    const queries = [clean.join(" ")];
    // Then every way of leaving one word out, then any of them.
    if (clean.length > 2) for (let skip = clean.length - 1; skip >= 0; skip--) queries.push(clean.filter((_, index) => index !== skip).join(" "));
    if (clean.length > 1) queries.push(`{${clean.join(" ")}}`);
    const threads = new Map<string, Json>();
    let asked = 0;
    for (const query of queries) {
      if (!query || asked >= 5) break;
      asked++;
      // Gmail has a per-minute quota, and each thread listed costs a read.
      const data = record(await ctx.call("search_threads", { query: query + dates, maxResults: 10 }));
      for (const item of list(data.threads)) {
        const thread = record(item);
        const id = str(thread.threadId);
        if (id && !threads.has(id)) threads.set(id, thread);
      }
      if (threads.size >= 5) break;
    }
    const hits: Hit[] = [];
    const notices = new Map<string, Hit>();
    for (const [id, thread] of threads) {
      const at = time(thread.date);
      const subject = str(thread.subject);
      const snippet = plain(str(thread.snippet));
      const from = str(thread.from);
      const matches = matchCount(`${subject} ${from} ${snippet}`, ctx.kw);
      const hit: Hit = {
        ref: `${service.prefix}:${id}`,
        title: subject || "(no subject)",
        who: from.replace(/\s*<[^>]*>/, "").replaceAll('"', ""),
        at,
        snippet: snippetAround(snippet, ctx.kw),
        matches,
        score: matches * 10 + matchCount(subject, ctx.kw) * 3 + recency(at, ctx.now),
      };
      // Repeated notices (reminders, receipts) fold into the best of them.
      const key = `${hit.who}|${hit.title.replace(/\d+/g, "#").toLowerCase()}`;
      const prior = notices.get(key);
      if (!prior) {
        notices.set(key, hit);
        hits.push(hit);
        continue;
      }
      const similar = (prior.similar ?? 0) + 1;
      if (hit.score > prior.score) Object.assign(prior, hit);
      prior.similar = similar;
    }
    return hits;
  };
  return { label: service.title, floor: true, twins: "gmail", search };
}

// --------------------------------------------------------------- Calendar

function calendarSource(service: Service): Source {
  const search = async (ctx: Ctx): Promise<Hit[]> => {
    // Without a start the calendar lists only what's still to come. With one
    // end of the dates given, the other is 90 days back or 60 ahead of now,
    // or of that end when it is further out.
    const timeMin = new Date(ctx.sinceMs ?? Math.min(ctx.now, ctx.untilMs ?? ctx.now) - 90 * DAY_MS).toISOString();
    const timeMax = new Date(ctx.untilMs ? ctx.untilMs + DAY_MS : Math.max(ctx.now, ctx.sinceMs ?? ctx.now) + 60 * DAY_MS).toISOString();
    // It matches literally, so ask one word at a time and count how many each event has.
    const lists = await settle(ctx.kw.slice(0, 4).map((keyword) => ctx.call("list_events", { query: keyword, timeMin, timeMax, maxResults: 25 })));
    const byTitle = new Map<string, Hit>();
    for (const data of lists) {
      for (const item of list(record(data).events)) {
        const event = record(item);
        const start = str(event.start);
        const at = time(start);
        const summary = str(event.summary);
        const location = str(event.location);
        const guests = list(event.attendees).length;
        const matches = matchCount(`${summary} ${location}`, ctx.kw);
        const hit: Hit = {
          ref: `${service.prefix}:${str(event.eventId)}`,
          title: summary || "(no title)",
          ...(DAY.test(start) ? { day: start } : { at }),
          snippet: [location ? `at ${withoutAddresses(location).slice(0, 80)}` : "", guests ? `${guests} guests` : ""].filter(Boolean).join(" · "),
          matches,
          score: matches * 10 + matchCount(summary, ctx.kw) * 3 + recency(at, ctx.now),
        };
        // A repeating event shows once, as the one nearest today.
        const key = hit.title.toLowerCase();
        const prior = byTitle.get(key);
        if (!prior) {
          byTitle.set(key, hit);
          continue;
        }
        const similar = (prior.similar ?? 0) + (prior.ref === hit.ref ? 0 : 1);
        if (hit.score > prior.score) {
          delete prior.at;
          delete prior.day;
          Object.assign(prior, hit);
        }
        if (similar) prior.similar = similar;
      }
    }
    return [...byTitle.values()];
  };
  return { label: service.title, floor: true, twins: "calendar", search };
}

// --------------------------------------------------------------- Messages

/** A message ref after its prefix: "<chatId>@<sentAt>". A chat id can itself contain "@". */
export function splitMessageRef(rest: string): { chat: string; at: number } {
  const cut = rest.lastIndexOf("@");
  return { chat: cut < 0 ? "" : rest.slice(0, cut), at: cut < 0 ? NaN : Number(rest.slice(cut + 1)) };
}

function messagesSource(service: Service): Source {
  const search = async (ctx: Ctx): Promise<Hit[]> => {
    // It matches any of the words.
    const data = record(await ctx.call("search_messages", { query: ctx.kw.join(" "), limit: 50 }));
    const results = list(data.results);
    const found: { hit: Hit; chat: string; at: number }[] = [];
    for (const item of results) {
      const result = record(item);
      const message = record(result.message);
      const at = typeof message.sentAt === "number" ? message.sentAt : undefined;
      if (!inWindow(at, ctx)) continue;
      const body = str(message.body);
      const chat = str(result.chatId);
      const chatTitle = str(result.chatTitle);
      const matches = matchCount(`${body} ${chatTitle} ${str(message.senderName)}`, ctx.kw);
      found.push({
        chat,
        at: at ?? NaN,
        hit: {
          ref: `${service.prefix}:${chat}@${at ?? ""}`,
          title: `${result.isGroup ? chatTitle : `Chat with ${chatTitle}`}${result.network ? ` (${str(result.network)})` : ""}`,
          who: message.isFromMe ? "me" : str(message.senderName) || undefined,
          at,
          snippet: snippetAround(body, ctx.kw),
          matches,
          score: matches * 10 + matchCount(body, ctx.kw) * 2 + recency(at, ctx.now) + (results.length - found.length) / 1000,
        },
      });
    }
    // One hit per exchange: the same chat within half an hour.
    found.sort((a, b) => b.hit.score - a.hit.score);
    const kept: typeof found = [];
    for (const entry of found) {
      const near = kept.find((other) => other.chat === entry.chat && Math.abs(entry.at - other.at) < 30 * 60_000);
      if (near) near.hit.similar = (near.hit.similar ?? 0) + 1;
      else kept.push(entry);
    }
    return kept.map((entry) => entry.hit);
  };
  return { label: service.title, floor: true, search };
}

// ----------------------------------------------------------------- Notion

function notionHits(prefix: string, data: unknown, ctx: Ctx, keep: (result: Json) => boolean): Hit[] {
  const hits: Hit[] = [];
  list(record(data).results).forEach((item, index) => {
    const result = record(item);
    if (!keep(result)) return;
    const highlight = str(result.highlight).replaceAll("**", "");
    const title = str(result.title);
    const at = time(result.timestamp);
    const matches = matchCount(`${title} ${highlight}`, ctx.kw);
    hits.push({
      ref: `${prefix}:${str(result.id).replaceAll("-", "")}`,
      title: title || "(untitled)",
      who: str(result.path).split(" / ")[0] || undefined,
      at,
      snippet: snippetAround(highlight, ctx.kw),
      matches,
      score: matches * 10 + matchCount(title, ctx.kw) * 3 + recency(at, ctx.now) - index / 100,
    });
  });
  return hits;
}

/** The keywords, and the whole question when it says more than they do. */
function notionAsks(ctx: Ctx, extra: Record<string, unknown>): Promise<unknown[]> {
  const range = {
    ...(ctx.sinceMs ? { start_date: ymd(ctx.sinceMs) } : {}),
    ...(ctx.untilMs ? { end_date: ymd(ctx.untilMs + DAY_MS) } : {}),
  };
  const filters = ctx.sinceMs || ctx.untilMs ? { filters: { created_date_range: range } } : {};
  const queries = [ctx.kw.join(" ")];
  if (ctx.query.toLowerCase() !== queries[0]!.toLowerCase()) queries.push(ctx.query);
  return settle(queries.map((query) => ctx.call("notion-search", { query, page_size: 10, max_highlight_length: 200, ...filters, ...extra })));
}

function mergeByRef(lists: Hit[][]): Hit[] {
  const byRef = new Map<string, Hit>();
  for (const hits of lists) {
    for (const hit of hits) {
      const prior = byRef.get(hit.ref);
      if (!prior) byRef.set(hit.ref, hit);
      // Found by both phrasings.
      else if (hit.score > prior.score) byRef.set(hit.ref, { ...hit, score: hit.score + 1 });
      else prior.score += 1;
    }
  }
  return [...byRef.values()];
}

function notionSources(service: Service, settings: SearchConfig | undefined): Source[] {
  // A data source the owner named (recorded calls, say) is asked for itself:
  // in a workspace search its pages are buried under everything else.
  const named = (settings?.notionDataSources ?? []).filter((source) => source.service === service.id);
  const urls = new Set(named.map((source) => source.url));
  const hits = (keep: (result: Json) => boolean, extra: Record<string, unknown>) => async (ctx: Ctx) =>
    mergeByRef((await notionAsks(ctx, extra)).map((data) => notionHits(service.prefix, data, ctx, keep)));
  return [
    ...named.map((source) => ({ label: source.label, floor: true, search: hits(() => true, { data_source_url: source.url }) })),
    { label: service.title, floor: true, search: hits((result) => !urls.has(str(result.parent_data_source_url)), {}) },
  ];
}

// ------------------------------------------------------------------ Slack

function slackSource(service: Service): Source {
  const search = async (ctx: Ctx): Promise<Hit[]> => {
    const filters = [ctx.sinceMs ? `after:${ymd(ctx.sinceMs - DAY_MS)}` : "", ctx.untilMs ? `before:${ymd(ctx.untilMs + DAY_MS)}` : ""].filter(Boolean).join(" ");
    // Slack wants every keyword in the message, so the best two together, then each alone.
    const attempts = [ctx.kw.slice(0, 2), ...ctx.kw.slice(0, 4).map((keyword) => [keyword])].filter(
      (attempt, index, all) => attempt.length && all.findIndex((other) => other.join() === attempt.join()) === index,
    );
    const byRef = new Map<string, Hit>();
    const enough = Math.min(2, ctx.kw.length);
    for (const keywords of attempts) {
      const data = record(
        await ctx.call("slack_search_public", {
          keywords: keywords.map((keyword) => (/\s/.test(keyword) ? `"${keyword}"` : keyword)),
          natural_language_query: ctx.query,
          limit: 12,
          include_context: false,
          ...(filters ? { filters } : {}),
        }),
      );
      for (const block of str(data.results).split(/^### Result \d+ of \d+$/m).slice(1)) {
        const field = (name: string) => new RegExp(`^${name}: (.*)$`, "m").exec(block)?.[1]?.trim() ?? "";
        const channel = field("Channel");
        const ts = field("Message_ts");
        const id = /\(ID: (\w+)\)/.exec(channel)?.[1];
        if (!id || !ts) continue;
        const ref = `${service.prefix}:${id}/${ts}`;
        if (byRef.has(ref)) continue;
        const body = (block.split(/^Text:\s*$/m)[1] ?? "")
          .split(/^Context (?:before|after):/m)[0]!
          .replace(/^> ?/gm, "")
          .replace(/^---\s*$/m, "")
          .trim();
        const at = Number(ts) * 1000;
        const matches = matchCount(body, ctx.kw);
        byRef.set(ref, {
          ref,
          title: channel.replace(/\s*\(ID: \w+\)/, ""),
          who: field("From").replace(/\s*\(ID: \w+\)/, "") || undefined,
          at: Number.isNaN(at) ? undefined : at,
          snippet: snippetAround(body, ctx.kw),
          matches,
          score: matches * 10 + recency(at, ctx.now) - byRef.size / 100,
        });
      }
      // One-word matches alone are weak: stop once three have two of the keywords.
      if ([...byRef.values()].filter((hit) => hit.matches >= enough).length >= 3) break;
    }
    return [...byRef.values()];
  };
  return { label: `${service.title}, public channels`, floor: true, search };
}

// --------------------------------------------------------------- Contract

// Any service with a context_search tool joins the search, and its
// context_open reads a result (docs/shared-connectors.md).
function contractSource(service: Service): Source {
  const search = async (ctx: Ctx): Promise<Hit[]> => {
    const data = record(
      await ctx.call("context_search", {
        query: ctx.query,
        keywords: ctx.kw,
        ...(ctx.since ? { since: ctx.since } : {}),
        ...(ctx.until ? { until: ctx.until } : {}),
        limit: ctx.limit,
      }),
    );
    const hits: Hit[] = [];
    for (const item of list(data.results).slice(0, 50)) {
      const result = record(item);
      const id = str(result.id);
      // The id goes into a ref on one line.
      if (!id || id.length > 300 || /[\r\n]/.test(id)) continue;
      const snippet = str(result.snippet);
      const title = str(result.title);
      hits.push({
        ref: `${service.prefix}:${id}`,
        title: title || "(untitled)",
        who: str(result.who) || undefined,
        at: result.when === undefined ? undefined : time(result.when),
        snippet: snippetAround(snippet, ctx.kw),
        matches: matchCount(`${title} ${snippet}`, ctx.kw),
        // Best first, as the service gave them.
        score: -hits.length,
      });
    }
    return hits;
  };
  return { label: service.title, floor: false, search };
}

// ------------------------------------------------------- picking adapters

type Kind = "gmail" | "calendar" | "contract" | "notion" | "slack" | "messages";

/** How a service is searched and opened, from what it is or which tools it has. */
function kindOf(service: Service): Kind | undefined {
  if (service.google) return service.google;
  const has = (...tools: string[]) => tools.every((tool) => service.tools.has(tool));
  if (has("context_search")) return "contract";
  if (has("notion-search", "notion-fetch")) return "notion";
  if (has("slack_search_public", "slack_read_thread")) return "slack";
  if (has("search_messages", "read_chat")) return "messages";
  return undefined;
}

function sourcesFor(service: Service, settings: SearchConfig | undefined): Source[] {
  switch (kindOf(service)) {
    case "gmail":
      return [gmailSource(service)];
    case "calendar":
      return [calendarSource(service)];
    case "contract":
      return [contractSource(service)];
    case "notion":
      return notionSources(service, settings);
    case "slack":
      return [slackSource(service)];
    case "messages":
      return [messagesSource(service)];
    case undefined:
      return [];
  }
}

// ----------------------------------------------------------------- search

class TooSlow extends Error {}

/** Runs the work with a time limit and the caller's own signal, and never waits past either. */
async function limited<T>(work: (signal: AbortSignal) => Promise<T>, ms: number, outer?: AbortSignal): Promise<T> {
  const controller = new AbortController();
  const hangUp = () => controller.abort(new Error("The caller went away."));
  if (outer?.aborted) hangUp();
  else outer?.addEventListener("abort", hangUp, { once: true });
  let timer: NodeJS.Timeout | undefined;
  const stopped = new Promise<never>((_, reject) => {
    controller.signal.addEventListener("abort", () => reject(controller.signal.reason as Error), { once: true });
    if (controller.signal.aborted) reject(controller.signal.reason as Error);
    timer = setTimeout(() => controller.abort(new TooSlow()), ms);
  });
  try {
    return await Promise.race([work(controller.signal), stopped]);
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener("abort", hangUp);
  }
}

function jsonCall(service: Service, signal: AbortSignal): Ctx["call"] {
  return async (tool, args) => {
    if (signal.aborted) throw signal.reason;
    const result = await service.call(tool, args, signal);
    if (result.isError) throw new Error(result.text);
    return parseJson(result.text);
  };
}

function fail(text: string): CallResult {
  return { text, isError: true };
}

function hitLines(hit: Hit, timeZone: string): string[] {
  const when = hit.at !== undefined ? localTime(hit.at, timeZone) : hit.day;
  const head = [
    oneLine(hit.title, 120),
    hit.who ? oneLine(hit.who, 60) : "",
    when ?? "",
    hit.similar ? `+${hit.similar} similar` : "",
    hit.also?.length ? `also in ${hit.also.join(", ")}` : "",
  ].filter(Boolean);
  return [`- ${head.join(" · ")} [${hit.ref}]`, ...(hit.snippet ? [`  ${hit.snippet}`] : [])];
}

export async function runSearch(rawArgs: unknown, services: readonly Service[], options: SearchOptions): Promise<CallResult> {
  const args = record(rawArgs);
  const query = typeof args.query === "string" ? args.query.trim().slice(0, 500) : "";
  if (!query) return fail("Pass query: the topic or question in plain words.");
  const timeZone = options.timeZone ?? hostZone();
  const days: { since?: string; until?: string } = {};
  for (const name of ["since", "until"] as const) {
    const value = args[name];
    if (value === undefined || value === null || value === "") continue;
    if (typeof value !== "string" || !validDay(value)) return fail(`${name} must be a date like 2026-03-31.`);
    days[name] = value;
  }
  if (days.since && days.until && days.since > days.until) return fail("since is after until.");
  const given = wordsArg(args.keywords, 5);
  const derived = given.length ? given : keywordsFrom(query, 4, options.ownerName?.split(/\s+/) ?? []);
  const limit = clamp(numberArg(args.limit) ?? DEFAULT_LIMIT, 1, MAX_LIMIT);
  const base = {
    query,
    kw: derived.length ? derived : [query],
    now: options.now ?? Date.now(),
    ...days,
    sinceMs: days.since ? zonedMs(days.since, 0, 0, 0, timeZone) : undefined,
    untilMs: days.until ? zonedMs(days.until, 23, 59, 59, timeZone) : undefined,
    limit,
  };

  // Prefixes, though an agent may write "gmail__" or the service's id.
  const wanted = wordsArg(args.sources, 20).map((source) => source.toLowerCase().replace(/_+$/, ""));
  const named = (service: Service) => wanted.includes(service.prefix) || wanted.includes(service.id);
  const sources: { source: Source; service: Service }[] = [];
  const failed: string[] = [];
  for (const service of services) {
    if (wanted.length && !named(service)) continue;
    const own = sourcesFor(service, options.settings);
    if (!own.length && wanted.length) failed.push(`${service.title} (has no search here, use its own tools)`);
    for (const source of own) sources.push({ source, service });
  }
  const unavailable = options.unavailable ?? [];
  for (const source of wanted) {
    const known = services.some((service) => service.prefix === source || service.id === source) || unavailable.some((down) => down.prefix === source);
    if (!known) failed.push(`${source} (no service with that prefix here)`);
  }
  for (const down of unavailable) {
    if (!wanted.length || wanted.includes(down.prefix)) failed.push(`${down.label} (${down.why})`);
  }
  if (!sources.length && !failed.length) return { text: "None of the services you can use here can be searched.", isError: false };

  const timeoutMs = options.sourceTimeoutMs ?? SOURCE_TIMEOUT_MS;
  const results = await Promise.all(
    sources.map(async ({ source, service }) => {
      try {
        const found = await limited((signal) => source.search({ ...base, call: jsonCall(service, signal) }), timeoutMs, options.signal);
        let hits = found.sort((a, b) => b.score - a.score);
        // Once three things match two keywords, one-keyword matches are noise.
        // (Dropping them as soon as one thing matched two lost things people were looking for.)
        if (source.floor && hits.filter((hit) => hit.matches >= 2).length >= 3) hits = hits.filter((hit) => hit.matches >= 2);
        return { source, hits, error: undefined };
      } catch (error) {
        const why = error instanceof TooSlow ? `no answer in ${timeoutMs / 1000} s` : oneLine(error instanceof Error ? error.message : String(error), 160);
        return { source, hits: [] as Hit[], error: why };
      }
    }),
  );

  // The same invite in two accounts (same title, same minute) shows once.
  // A source left with nothing that way isn't one where nothing was found.
  const shown = new Map<string, { hit: Hit; label: string }>();
  const folded = new Set<Source>();
  for (const result of results) {
    const { twins, label } = result.source;
    if (!twins || !result.hits.length) continue;
    const kept = result.hits.filter((hit) => {
      if (hit.at === undefined) return true;
      const key = `${twins}|${hit.title.trim().toLowerCase()}|${Math.floor(hit.at / 60_000)}`;
      const first = shown.get(key);
      if (!first) shown.set(key, { hit, label });
      else if (first.label !== label) first.hit.also = [...(first.hit.also ?? []), label];
      return !first || first.label === label;
    });
    if (!kept.length) folded.add(result.source);
    result.hits = kept;
  }

  const lines = [`Keywords: ${base.kw.join(", ")}`];
  const empty: string[] = [];
  for (const { source, hits, error } of results) {
    if (error !== undefined) failed.push(`${source.label} (${error})`);
    else if (!hits.length) {
      if (!folded.has(source)) empty.push(source.label);
    }
    else {
      lines.push(`## ${source.label}${hits.length > limit ? ` (top ${limit} of ${hits.length})` : ""}`);
      for (const hit of hits.slice(0, limit)) lines.push(...hitLines(hit, timeZone));
    }
  }
  if (empty.length) lines.push(`Nothing found in: ${empty.join(", ")}.`);
  if (failed.length) lines.push(`Couldn't search: ${failed.join("; ")}.`);
  if (options.settings?.error) lines.push(`${options.settings.error}`);
  lines.push(`Open a result with ${options.openTool} and the ref in its brackets. Times are ${timeZone}.`);
  // Most services match words, so a thing worded differently is missed. On
  // real data a second and third try with other words found 8 of 20 such
  // misses, and nothing here can tell that what was wanted is missing.
  lines.push(`Not here? Search again with other words for it: most services match words, not meaning.`);
  return { text: lines.join("\n"), isError: false };
}

// ------------------------------------------------------------------- open

type Opened = { title: string; text: string; note?: string };

/** A piece of a long text: from an offset, or the places that match `find`. */
function piece(text: string, find: string, start: number, max: number): { range: string; body: string } {
  const total = text.length;
  const offset = clamp(start, 0, total);
  let missed = "";
  if (find) {
    const lower = text.toLowerCase();
    const phrase = find.toLowerCase();
    // The words together if they are anywhere, otherwise any of them.
    const terms = lower.includes(phrase, offset) ? [phrase] : [...new Set(phrase.split(/\s+/).filter((word) => word.length > 1))];
    const spots: number[] = [];
    for (const term of terms) {
      for (let at = lower.indexOf(term, offset); at >= 0 && spots.length < 5_000; at = lower.indexOf(term, at + term.length)) spots.push(at);
    }
    spots.sort((a, b) => a - b);
    const span = clamp(Math.floor(max / 4), 200, 1_500);
    const places: { from: number; to: number }[] = [];
    for (const spot of spots) {
      const last = places.at(-1);
      if (last && spot < last.to) continue;
      const from = Math.max(offset, last?.to ?? 0, spot - Math.floor(span / 3));
      places.push({ from, to: Math.min(total, from + span) });
    }
    if (places.length) {
      const parts: string[] = [];
      let used = 0;
      let next: number | undefined;
      for (const place of places) {
        const part = `[at ${place.from}]\n${text.slice(place.from, place.to).trim()}`;
        if (parts.length && used + part.length + 2 > max) {
          next = place.from;
          break;
        }
        parts.push(part);
        used += part.length + 2;
      }
      const range =
        `${spots.length} ${spots.length === 1 ? "match" : "matches"} for "${find}", showing ${parts.length} ${parts.length === 1 ? "place" : "places"}` +
        (next === undefined ? "" : `, more from offset ${next}`);
      return { range, body: parts.join("\n\n") };
    }
    missed = `No match for "${find}", `;
  }
  const end = Math.min(total, offset + max);
  return { range: `${missed}showing ${offset}-${end}${end < total ? `, continue with offset ${end}` : ", the end"}`, body: text.slice(offset, end) };
}

/** A mail body without the history quoted under it; replies written between quoted lines stay. */
function withoutQuotes(body: string): string {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const quoteFollows = (from: number) => {
    const next = lines.slice(from).find((line) => line.trim());
    return next === undefined || next.startsWith(">");
  };
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.startsWith(">")) continue;
    // "On <date>, <someone> wrote:" above a quote, sometimes wrapped onto a second line.
    if (/^On\b.*\bwrote:\s*$/.test(line) && quoteFollows(i + 1)) continue;
    if (/^On\b/.test(line) && /^[^>].*\bwrote:\s*$|^wrote:\s*$/.test(lines[i + 1] ?? "") && quoteFollows(i + 2)) {
      i++;
      continue;
    }
    kept.push(line);
  }
  return kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

async function openGmail(call: Ctx["call"], id: string, timeZone: string): Promise<Opened> {
  const data = record(await call("get_thread", { threadId: id }));
  const messages = list(data.messages).map(record);
  const subject = str(messages[0]?.subject) || "(no subject)";
  const parts = messages.map((message) => {
    const at = time(message.date);
    const files = list(message.attachments).map((file) => str(record(file).filename)).filter(Boolean);
    // A calendar invitation repeats each link as a google.com/url redirect to it.
    const body = str(message.body).replace(/(https?:\/\/\S+)\s+<?https:\/\/www\.google\.com\/url\?q=[^\s>]*>?/g, "$1");
    return [
      `--- ${at === undefined ? str(message.date) : localTime(at, timeZone)} · ${str(message.from)}`,
      withoutQuotes(body),
      ...(files.length ? [`Attachments: ${files.join(", ")}`] : []),
    ].join("\n");
  });
  return { title: subject, text: [`Subject: ${subject}`, ...parts].join("\n\n") };
}

async function openEvent(call: Ctx["call"], id: string, timeZone: string): Promise<Opened> {
  const event = record(await call("get_event", { eventId: id }));
  const when = (value: unknown) => {
    const text = str(value);
    const at = time(text);
    return DAY.test(text) || at === undefined ? text : localTime(at, timeZone);
  };
  const guests = list(event.attendees).map((item) => {
    const guest = record(item);
    return `${str(guest.email)}${guest.responseStatus ? ` (${str(guest.responseStatus)})` : ""}`;
  });
  const facts = [
    `When: ${when(event.start)}${event.end ? ` to ${when(event.end)}` : ""}`,
    event.location ? `Where: ${str(event.location)}` : "",
    event.organizer ? `Organizer: ${str(event.organizer)}` : "",
    guests.length ? `Guests: ${guests.join(", ")}` : "",
  ].filter(Boolean);
  const description = plain(str(event.description)).trim();
  return { title: str(event.summary) || "(no title)", text: facts.join("\n") + (description ? `\n\n${description}` : "") };
}

async function openChat(call: Ctx["call"], rest: string, timeZone: string): Promise<Opened> {
  const { chat, at } = splitMessageRef(rest);
  if (!chat || !Number.isFinite(at)) throw new Error("That isn't a message ref. Use one from a search result.");
  const limit = 100;
  const data = record(await call("read_chat", { chatId: chat, sinceMs: at - 10 * 60_000, limit }));
  const messages = list(data.messages)
    .map(record)
    .sort((a, b) => Number(a.sentAt) - Number(b.sentAt));
  const lines = messages.map((message) => {
    const sent = typeof message.sentAt === "number" ? message.sentAt : undefined;
    const files = list(message.attachments).map((file) => str(record(file).fileName)).filter(Boolean);
    return (
      `${sent === undefined ? "" : `${localTime(sent, timeZone)} `}${message.isFromMe ? "me" : str(message.senderName) || "?"}: ${linkText(str(message.body))}` +
      (files.length ? ` [files: ${files.join(", ")}]` : "") +
      (sent === at ? "  <- this message" : "")
    );
  });
  const info = record(data.chat);
  const title = str(info.title) ? (info.isGroup ? str(info.title) : `Chat with ${str(info.title)}`) : "Chat";
  // The chat's tool gives the newest messages after a time, so a busy chat's old message can fall outside them.
  const earliest = typeof messages[0]?.sentAt === "number" ? messages[0].sentAt : undefined;
  const missed = messages.length >= limit && earliest !== undefined && earliest > at;
  return {
    title,
    text: lines.join("\n"),
    ...(missed ? { note: `The newest ${limit} messages since then didn't reach the message from ${localTime(at, timeZone)}: these start at ${localTime(earliest, timeZone)}.` } : {}),
  };
}

async function openNotion(call: Ctx["call"], id: string): Promise<Opened> {
  const data = record(await call("notion-fetch", { id }));
  const whole = str(data.text);
  const from = whole.indexOf("<content>");
  const to = whole.lastIndexOf("</content>");
  const content = from >= 0 && to > from ? whole.slice(from + "<content>".length, to) : whole;
  // A recorded call's transcript is mostly the address behind each line.
  const text = linkText(content).trim();
  return { title: str(data.title) || "Notion page", text };
}

async function openSlack(call: Ctx["call"], rest: string): Promise<Opened> {
  const cut = rest.indexOf("/");
  if (cut <= 0 || cut === rest.length - 1) throw new Error("That isn't a Slack ref. Use one from a search result.");
  const data = record(await call("slack_read_thread", { channel_id: rest.slice(0, cut), message_ts: rest.slice(cut + 1) }));
  return { title: "Slack thread", text: str(data.messages).trim() };
}

export async function runOpen(rawArgs: unknown, services: readonly Service[], options: OpenOptions = {}): Promise<CallResult> {
  const args = record(rawArgs);
  const ref = (typeof args.ref === "string" ? args.ref : "").trim().replace(/^\[(.*)\]$/, "$1");
  const split = ref.indexOf(":");
  const rest = ref.slice(split + 1);
  if (split <= 0 || !rest) return fail("Pass ref: the text in brackets at the end of a search result, like gmail:18c2f.");
  const service = services.find((candidate) => candidate.prefix === ref.slice(0, split));
  const kind = service && kindOf(service);
  // The same answer for a service that isn't there and one this agent can't use.
  if (!service || !kind) return fail(`Nothing here opens ${oneLine(ref, 80)}. Use a ref from a search result.`);
  const find = typeof args.find === "string" ? args.find.trim().slice(0, 200) : "";
  const offset = Math.max(0, numberArg(args.offset) ?? 0);
  const max = clamp(numberArg(args.maxChars) ?? DEFAULT_OPEN_CHARS, 200, MAX_OPEN_CHARS);
  const timeZone = options.timeZone ?? hostZone();
  const signal = options.signal ?? new AbortController().signal;
  try {
    if (kind === "contract") {
      // The service cuts its own text; this only holds it to the size asked for.
      const result = await service.call("context_open", { id: rest, ...(find ? { find } : {}), ...(offset ? { offset } : {}), maxChars: max }, signal);
      if (result.isError) return fail(oneLine(result.text, 300));
      const text = result.text;
      return { text: text.length > max ? `${text.slice(0, max)}\n(cut at ${max} of ${text.length} characters)` : text, isError: false };
    }
    const call = jsonCall(service, signal);
    const opened =
      kind === "gmail"
        ? await openGmail(call, rest, timeZone)
        : kind === "calendar"
          ? await openEvent(call, rest, timeZone)
          : kind === "messages"
            ? await openChat(call, rest, timeZone)
            : kind === "notion"
              ? await openNotion(call, rest)
              : await openSlack(call, rest);
    const { range, body } = piece(opened.text, find, offset, max);
    const header = `${oneLine(opened.title, 120)} · ${opened.text.length} characters · ${range}`;
    return { text: [header, ...(opened.note ? [opened.note] : []), "", body].join("\n"), isError: false };
  } catch (error) {
    return fail(`Couldn't open ${oneLine(ref, 80)}: ${oneLine(error instanceof Error ? error.message : String(error), 300)}`);
  }
}
