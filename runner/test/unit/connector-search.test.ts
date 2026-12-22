// connectors__search and connectors__open (runner/src/connector-engine/src/search.ts,
// wired in gateway.ts). Every fixture here is made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir } from '../helpers/tmp.ts';
import { agentCanUse } from '../../src/connector-engine/src/access.ts';
import { loadConfig, loadSearchConfig, type AgentConfig, type Policy } from '../../src/connector-engine/src/config.ts';
import { Store } from '../../src/connector-engine/src/db.ts';
import { Gateway, instructionsFor } from '../../src/connector-engine/src/gateway.ts';
import {
  NotAllowed,
  keywordsFrom,
  matchCount,
  runOpen,
  runSearch,
  snippetAround,
  splitMessageRef,
  type Service,
} from '../../src/connector-engine/src/search.ts';
import type { UpstreamManager } from '../../src/connector-engine/src/upstreams.ts';

const NOW = Date.UTC(2026, 11, 18, 4, 0, 0);
const PERTH = 'Australia/Perth'; // UTC+8, no daylight saving
const DAY = 86_400_000;

type Handler = (args: Record<string, unknown>, signal?: AbortSignal) => unknown;
type Fake = Service & { calls: { tool: string; args: Record<string, unknown> }[] };

// A service whose tools answer with JSON text, as the real ones do.
function service(prefix: string, tools: Record<string, Handler>, extra: Partial<Service> = {}): Fake {
  const calls: Fake['calls'] = [];
  return {
    id: prefix,
    prefix,
    title: prefix,
    tools: new Set(Object.keys(tools)),
    calls,
    async call(tool, args, signal) {
      calls.push({ tool, args });
      const value = await tools[tool](args, signal);
      return { text: typeof value === 'string' ? value : JSON.stringify(value), isError: false };
    },
    ...extra,
  };
}

const opts = { now: NOW, timeZone: PERTH, openTool: 'connectors__open' };
const search = async (args: Record<string, unknown>, services: Service[], more: Record<string, unknown> = {}) =>
  (await runSearch(args, services, { ...opts, ...more })).text;

const thread = (threadId: string, subject: string, from: string, snippet: string, date = 'Thu, 17 Dec 2026 09:30:00 +0800') => ({
  threadId,
  subject,
  from,
  date,
  messages: 1,
  unread: false,
  labels: [],
  snippet,
});
const gmail = (prefix: string, answer: Handler, title = 'Gmail') =>
  service(prefix, { search_threads: answer, get_thread: () => ({}) }, { google: 'gmail', title });

// ------------------------------------------------------------- pure parts

test('keywords come from the question: names, numbers and long words, in the order asked, without filler or the owner', () => {
  assert.deepEqual(keywordsFrom('What did Ana say about the studio budget for 2027?'), ['Ana', 'studio', 'budget', '2027']);
  assert.deepEqual(keywordsFrom("did Sam think Ana's invoice was late", 4, ['Sam']), ['Ana', 'invoice', 'late']);
  assert.deepEqual(keywordsFrom('the of and'), []);
  assert.equal(keywordsFrom('alpha bravo charlie delta echo foxtrot golf').length, 4);
});

test('keyword overlap counts by stem, and a snippet is cut around the first keyword', () => {
  assert.equal(matchCount('Ana booked the studios for recording', ['studio', 'record', 'budget']), 2);
  assert.equal(matchCount('nothing here', ['studio']), 0);
  // A short name isn't a longer one: a word counts as the start of another from five letters up.
  assert.equal(matchCount('Chat with Joan Lee', ['Joanna']), 0);
  assert.equal(matchCount('Joanna called', ['Joan']), 0);
  assert.equal(matchCount('two recordings of it', ['record']), 1);
  assert.equal(matchCount('the budgeting meeting', ['budget']), 1);
  const long = 'x'.repeat(400) + ' the studio is booked ' + 'y'.repeat(400);
  const cut = snippetAround(long, ['studio'], 220);
  assert.match(cut, /^….*studio.*…$/);
  assert.ok(cut.length <= 222);
  assert.equal(snippetAround('short  text\nhere', ['x']), 'short text here');
});

test('a snippet spends its room on words, not on link addresses', () => {
  const long = 'https://www.example.com/pages/studio-budget-2027-final-version-abc123?view=full';
  assert.equal(snippetAround(`[The plan](${long}) is ready, ![chart](https://example.com/c.png) attached`, []), 'The plan is ready, chart attached');
  assert.equal(snippetAround(`See <${long}|the budget doc> and <${long}> from <@U01|ana> in <#C01|studio>`, []), 'See the budget doc and from ana in studio');
  assert.equal(snippetAround(`Notes are at ${long} for you`, []), 'Notes are at example.com/… for you');
  assert.equal(snippetAround('Short ones stay: https://example.com/a', []), 'Short ones stay: https://example.com/a');
  // The keyword is found in what is left, so the cut lands on words.
  const cut = snippetAround(`${`[a](${long}) `.repeat(40)} the studio is booked ${'y'.repeat(300)}`, ['studio']);
  assert.match(cut, /^… ?(?:a )+the studio is booked y+…$/);
});

// ------------------------------------------------------------------ Gmail

test('Gmail: all the words, then each way of leaving one out, then any of them, and no more than five calls', async () => {
  const mail = gmail('gmail', () => ({ threads: [] }));
  const text = await search({ query: 'studio budget', keywords: ['Ana', 'studio', 'budget', '$200', '2026'], since: '2026-12-01', until: '2026-12-10' }, [mail]);
  // Local midnight in Perth is the day before in UTC, which is the date Gmail is given.
  const dates = ' after:2026/11/30 before:2026/12/11';
  assert.deepEqual(
    mail.calls.map((c) => c.args),
    ['Ana studio budget', 'Ana studio', 'Ana budget', 'studio budget', '{Ana studio budget}'].map((q) => ({ query: q + dates, maxResults: 10 })),
  );
  assert.match(text, /Nothing found in: Gmail\./);
});

test('Gmail: stops asking once it has five threads, ranks by keyword overlap then subject, and folds repeated notices', async () => {
  const mail = gmail('gmail', () => ({
    threads: [
      thread('t1', 'Lunch on Friday', 'Kim <kim@example.com>', 'See you at the studio'),
      thread('t2', 'Studio budget for March', '"Ana Lee" <ana@example.com>', 'The <b>budget</b> is attached, it&#39;s final'),
      thread('t3', 'Invoice 1001 is due', 'Billing <billing@example.com>', 'Your studio invoice', 'Mon, 14 Dec 2026 09:00:00 +0800'),
      thread('t4', 'Invoice 1002 is due', 'Billing <billing@example.com>', 'Your studio invoice', 'Tue, 15 Dec 2026 09:00:00 +0800'),
      thread('t5', 'Notes', 'Sam <sam@example.com>', 'studio budget notes from Ana'),
    ],
  }));
  const text = await search({ query: 'studio budget', keywords: ['studio', 'budget', 'Ana'] }, [mail]);
  assert.equal(mail.calls.length, 1);
  const lines = text.split('\n').filter((l) => l.startsWith('- '));
  // Three keywords in t2 (two in the subject) and t5; one in the rest.
  assert.deepEqual(
    lines.map((l) => /\[(.*)\]$/.exec(l)?.[1]),
    ['gmail:t2', 'gmail:t5', 'gmail:t1', 'gmail:t4'],
  );
  assert.match(lines[0], /^- Studio budget for March · Ana Lee · 2026-12-17 09:30 \[gmail:t2\]$/);
  assert.match(lines[3], /Invoice 1002 is due · Billing · 2026-12-15 09:00 · \+1 similar/);
  assert.match(text, /The budget is attached, it's final/);
  assert.match(text, /Open a result with connectors__open/);
  assert.match(text, /\nNot here\? Search again with other words for it: most services match words, not meaning\.$/);
});

// --------------------------------------------------------------- Calendar

test('Calendar: one ask per keyword with dates, so past events show, and a repeating event shows once', async () => {
  const weekly = (eventId: string, start: string) => ({ eventId, summary: 'Studio sync', start, end: start, attendees: [{ email: 'ana@example.com' }, { email: 'sam@example.com' }] });
  const cal = service(
    'gcal',
    {
      list_events: (args) =>
        args.query === 'studio'
          ? { events: [weekly('e1', '2026-12-03T10:00:00+08:00'), weekly('e2', '2026-12-17T10:00:00+08:00'), { eventId: 'e3', summary: 'Studio open day', start: '2026-12-20', allDay: true, location: 'Example Hall' }] }
          : { events: [] },
      get_event: () => ({}),
    },
    { google: 'calendar', title: 'Calendar' },
  );
  const text = await search({ query: 'studio', keywords: ['studio', 'Ana', 'budget', 'lunch', 'fifth'] }, [cal]);
  assert.equal(cal.calls.length, 4);
  assert.deepEqual(cal.calls[0].args, {
    query: 'studio',
    timeMin: new Date(NOW - 90 * DAY).toISOString(),
    timeMax: new Date(NOW + 60 * DAY).toISOString(),
    maxResults: 25,
  });
  assert.match(text, /- Studio sync · 2026-12-17 10:00 · \+1 similar \[gcal:e2\]\n {2}2 guests/);
  assert.match(text, /- Studio open day · 2026-12-20 \[gcal:e3\]\n {2}at Example Hall/);

  cal.calls.length = 0;
  await search({ query: 'studio', keywords: ['studio'], since: '2026-01-05', until: '2026-01-06' }, [cal]);
  assert.deepEqual(cal.calls[0].args, { query: 'studio', timeMin: '2026-01-04T16:00:00.000Z', timeMax: '2026-01-07T15:59:59.000Z', maxResults: 25 });
  // Only an end date, long ago: the 90 days are counted back from it, not from today.
  cal.calls.length = 0;
  await search({ query: 'studio', keywords: ['studio'], until: '2026-01-06' }, [cal]);
  assert.equal(cal.calls[0].args.timeMin, new Date(Date.parse('2026-01-06T15:59:59.000Z') - 90 * DAY).toISOString());
});

// ----------------------------------------------------------------- Notion

const page = (id: string, title: string, highlight: string, parent?: string) => ({
  id,
  title,
  url: 'https://www.notion.so/' + id,
  type: 'page',
  highlight,
  timestamp: '2026-12-10T02:00:00.000Z',
  path: 'Studio / Notes',
  ...(parent ? { parent_data_source_url: parent } : {}),
});

test('Notion: keywords and the full question, merged, with a configured data source as its own source', async () => {
  const calls = 'collection://11111111-2222-3333-4444-555555555555';
  const notion = service(
    'notion',
    {
      'notion-search': (args) =>
        args.data_source_url
          ? { results: [page('aaaa-1111', 'Call with Ana', '**Ana** on the **studio** budget', calls)] }
          : {
              results: [
                page('aaaa-1111', 'Call with Ana', '**Ana** on the **studio** budget', calls),
                page('bbbb-2222', 'Studio plan', args.query === 'Ana studio' ? 'The **studio** plan' : 'Ana and the studio plan'),
              ],
            },
      'notion-fetch': () => ({}),
    },
    { title: 'Notion' },
  );
  const settings = { notionDataSources: [{ service: 'notion', url: calls, label: 'Recorded calls' }] };
  const text = await search({ query: 'What did Ana say about the studio?', keywords: ['Ana', 'studio'], since: '2026-12-01' }, [notion], { settings });
  const filters = { created_date_range: { start_date: '2026-11-30' } };
  const base = { page_size: 10, max_highlight_length: 200, filters };
  assert.deepEqual(notion.calls.map((c) => c.args), [
    { query: 'Ana studio', ...base, data_source_url: calls },
    { query: 'What did Ana say about the studio?', ...base, data_source_url: calls },
    { query: 'Ana studio', ...base },
    { query: 'What did Ana say about the studio?', ...base },
  ]);
  // The recorded call is under its own heading and left out of the general list.
  assert.match(text, /## Recorded calls\n- Call with Ana · Studio · 2026-12-10 10:00 \[notion:aaaa1111\]\n {2}Ana on the studio budget/);
  const general = text.slice(text.indexOf('## Notion'));
  assert.match(general, /- Studio plan · Studio · 2026-12-10 10:00 \[notion:bbbb2222\]/);
  assert.doesNotMatch(general, /Call with Ana/);

  // A question that is just the keywords is asked once.
  notion.calls.length = 0;
  await search({ query: 'ana studio', keywords: ['Ana', 'studio'] }, [notion]);
  assert.deepEqual(notion.calls.map((c) => c.args), [{ query: 'Ana studio', page_size: 10, max_highlight_length: 200 }]);
});

// ------------------------------------------------------------------ Slack

const slackBlock = (n: number, channel: string, id: string, from: string, ts: string, body: string) =>
  `### Result ${n} of 9\nChannel: #${channel} (ID: ${id})\nFrom: ${from} (ID: U0${n}) \nTime: 2026-12-10 10:00:00 AWST\nMessage_ts: ${ts}\nReply count: 0\n` +
  `Permalink: [link](https://example.com/archives/${id}/p1)\nText: \n${body
    .split('\n')
    .map((l) => '> ' + l)
    .join('\n')}\nContext after: \n- From: Sam (ID: U09) \n  Message_ts: 1.2\n  > not this\n\n---\n\n`;

test('Slack: the best two keywords together, then each alone, and its result blocks are read', async () => {
  const ts = String(Date.UTC(2026, 11, 10, 2, 0, 0) / 1000) + '.000100';
  const slack = service(
    'slack',
    {
      slack_search_public: (args) => {
        const words = (args.keywords as string[]).join(' ');
        if (words === 'studio') return { results: '# Search Results for: \n\n## Messages (1 results)\n' + slackBlock(1, 'studio', 'C01', 'Ana Lee', ts, 'The studio budget is\napproved'), pagination_info: '' };
        return { results: '# Search Results for: \n\nNo results', pagination_info: '' };
      },
      slack_read_thread: () => ({}),
    },
    { title: 'Slack' },
  );
  const text = await search({ query: 'studio budget', keywords: ['studio', 'March budget', 'Ana'], since: '2026-12-01', until: '2026-12-31' }, [slack]);
  assert.deepEqual(
    slack.calls.map((c) => c.args.keywords),
    [['studio', '"March budget"'], ['studio'], ['"March budget"'], ['Ana']],
  );
  assert.deepEqual(slack.calls[0].args, {
    keywords: ['studio', '"March budget"'],
    natural_language_query: 'studio budget',
    limit: 12,
    include_context: false,
    filters: 'after:2026-11-29 before:2027-01-01',
  });
  assert.match(text, /## Slack, public channels\n- #studio · Ana Lee · 2026-12-10 10:00 \[slack:C01\/\d+\.000100\]\n {2}The studio budget is approved/);
  assert.doesNotMatch(text, /not this/);
});

test('Slack: three results with two keywords are enough to stop asking', async () => {
  const slack = service('slack', {
    slack_search_public: () => ({
      results: [1, 2, 3].map((n) => slackBlock(n, 'studio', 'C0' + n, 'Ana', `176600000${n}.000100`, 'studio budget ' + n)).join(''),
    }),
    slack_read_thread: () => ({}),
  });
  await search({ query: 'studio budget', keywords: ['studio', 'budget', 'Ana'] }, [slack]);
  assert.equal(slack.calls.length, 1);
});

// --------------------------------------------------------------- Messages

const message = (chatId: string, chatTitle: string, sentAt: number, body: string, more: Record<string, unknown> = {}) => ({
  chatId,
  chatTitle,
  isGroup: false,
  network: 'whatsapp',
  message: { body, sentAt, senderName: chatTitle, isFromMe: false, attachments: [] },
  ...more,
});

test('Messages: one ask with the keywords joined, cut to the dates, one hit per exchange, and "@" kept in the ref', async () => {
  const at = Date.UTC(2026, 11, 10, 2, 0, 0);
  const chat = 'whatsapp:6100000001@lid';
  const messages = service(
    'chats',
    {
      search_messages: () => ({
        results: [
          message(chat, 'Ana', at, '[The studio](https://example.com/s/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa) budget is fine by me'),
          message(chat, 'Ana', at + 10 * 60_000, 'studio budget again'),
          message(chat, 'Ana', at + 3 * 3_600_000, 'About the studio'),
          message('signal:group-1', 'Studio crew', at - 40 * DAY, 'old studio budget chat', { isGroup: true }),
          { ...message(chat, 'Ana', at + 5 * 3_600_000, 'budget sent'), message: { body: 'budget sent', sentAt: at + 5 * 3_600_000, senderName: 'Sam', isFromMe: true } },
        ],
      }),
      read_chat: () => ({}),
    },
    { title: 'Messages' },
  );
  const text = await search({ query: 'studio budget', keywords: ['studio', 'budget'], since: '2026-12-01' }, [messages]);
  assert.deepEqual(messages.calls, [{ tool: 'search_messages', args: { query: 'studio budget', limit: 50 } }]);
  const lines = text.split('\n').filter((l) => l.startsWith('- '));
  assert.equal(lines[0], `- Chat with Ana (whatsapp) · Ana · 2026-12-10 10:00 · +1 similar [chats:${chat}@${at}]`);
  assert.match(text, /· me · 2026-12-10 15:00 \[/);
  assert.match(text, /\n {2}The studio budget is fine by me\n/);
  assert.equal(lines.length, 3);
  assert.doesNotMatch(text, /Studio crew/);
  assert.deepEqual(splitMessageRef(`${chat}@${at}`), { chat, at });
});

// --------------------------------------------------------------- Contract

test('a service with context_search joins the search, and context_open reads its results', async () => {
  const notes = service(
    'notes',
    {
      context_search: () => ({
        results: [
          { id: 'clip/7', title: 'Conversation', who: 'Ana', when: '2026-12-10T02:00:00Z', snippet: 'we said the studio opens in March' },
          { id: 42, title: 'Loose match', snippet: 'something else entirely' },
          { title: 'no id, so left out' },
          { id: 'two\nlines', title: 'an id that would break the list, so left out' },
        ],
      }),
      context_open: (args) => 'x'.repeat(50) + JSON.stringify(args),
    },
    { title: 'Voice notes' },
  );
  const text = await search({ query: 'When does the studio open?', keywords: ['studio', 'open'], until: '2026-12-31', limit: 3, somethingNew: true }, [notes]);
  assert.deepEqual(notes.calls[0], {
    tool: 'context_search',
    args: { query: 'When does the studio open?', keywords: ['studio', 'open'], until: '2026-12-31', limit: 3 },
  });
  // The service's own order stands: no keyword floor for a service that may match on meaning.
  assert.match(text, /## Voice notes\n- Conversation · Ana · 2026-12-10 10:00 \[notes:clip\/7\]\n {2}we said the studio opens in March\n- Loose match \[notes:42\]/);
  assert.doesNotMatch(text, /left out/);

  const opened = await runOpen({ ref: '[notes:clip/7]', find: 'March', offset: 5, maxChars: 300 }, [notes], opts);
  assert.equal(opened.isError, false);
  assert.deepEqual(notes.calls[1], { tool: 'context_open', args: { id: 'clip/7', find: 'March', offset: 5, maxChars: 300 } });
  const long = await runOpen({ ref: 'notes:clip/7', maxChars: 20_000 }, [service('notes', { context_search: () => ({}), context_open: () => 'y'.repeat(30_000) })], opts);
  assert.ok(long.text.length < 20_200);
  assert.match(long.text, /cut at 20000 of 30000 characters/);
});

// ------------------------------------------- the floor, duplicates, limits

test('the relevance floor drops one-keyword hits only once three hits match two keywords', async () => {
  const both = (n: number) => thread('b' + n, 'Studio budget ' + n, `Sender ${n} <s${n}@example.com>`, 'x');
  const one = thread('o1', 'Studio tour', 'Tours <t@example.com>', 'x');
  const lines = async (threads: unknown[]) =>
    (await search({ query: 'q', keywords: ['studio', 'budget'], limit: 10 }, [gmail('gmail', () => ({ threads }))])).split('\n').filter((l) => l.startsWith('- '));
  assert.equal((await lines([both(1), both(2), one])).length, 3);
  assert.equal((await lines([both(1), both(2), both(3), one])).length, 3);
  assert.doesNotMatch((await lines([both(1), both(2), both(3), one])).join('\n'), /tour/);
});

test('the same invite in two accounts shows once, marked as also in the other', async () => {
  const invite = (id: string) => thread(id, 'Invitation: Studio tour', 'Ana <ana@example.com>', 'studio tour invite');
  const personal = gmail('gmail', () => ({ threads: [invite('p1'), thread('p2', 'Studio keys', 'Sam <sam@example.com>', 'studio')] }), 'Gmail (home)');
  const work = gmail('mail2', () => ({ threads: [invite('w1')] }), 'Gmail (work)');
  const text = await search({ query: 'studio tour', keywords: ['studio'] }, [personal, work]);
  assert.match(text, /- Invitation: Studio tour · Ana · 2026-12-17 09:30 · also in Gmail \(work\) \[gmail:p1\]/);
  assert.doesNotMatch(text, /mail2:w1/);
  // Everything the work mailbox had is shown under the other one, so it isn't "nothing found".
  assert.doesNotMatch(text, /Nothing found in/);
  const quiet = gmail('mail3', () => ({ threads: [] }), 'Gmail (old)');
  assert.match(await search({ query: 'studio tour', keywords: ['studio'] }, [personal, work, quiet]), /Nothing found in: Gmail \(old\)\.\n/);
});

test('limit is per source, four by default and ten at most, and the heading says how many there were', async () => {
  const threads = Array.from({ length: 12 }, (_, n) => thread('t' + n, 'Studio ' + n, `S${n} <s${n}@example.com>`, 'x'));
  const count = async (limit?: unknown) => {
    const text = await search({ query: 'studio', keywords: ['studio'], ...(limit === undefined ? {} : { limit }) }, [gmail('gmail', () => ({ threads: threads.slice(0, 10) }))]);
    return [text.split('\n').filter((l) => l.startsWith('- ')).length, /## Gmail \(top \d+ of 10\)/.test(text) || /## Gmail\n/.test(text)];
  };
  assert.deepEqual(await count(), [4, true]);
  assert.deepEqual(await count(99), [10, true]);
  assert.deepEqual(await count('2'), [2, true]);
});

test('a slow source and a failing source each get one line, and the rest of the search still answers', async () => {
  let aborted = false;
  const slow = gmail(
    'gmail',
    (_args, signal) =>
      new Promise((_, reject) =>
        signal?.addEventListener('abort', () => {
          aborted = true;
          reject(new Error('cancelled'));
        }),
      ),
  );
  const broken = service('slack', { slack_search_public: () => Promise.reject(new Error('Slack failed: 503\nfrom upstream')), slack_read_thread: () => ({}) }, { title: 'Slack' });
  const fine = service('chats', { search_messages: () => ({ results: [message('signal:1', 'Ana', NOW - DAY, 'studio at noon')] }), read_chat: () => ({}) }, { title: 'Messages' });
  const text = await search({ query: 'studio', keywords: ['studio'] }, [slow, broken, fine], { sourceTimeoutMs: 30 });
  assert.match(text, /## Messages\n- Chat with Ana/);
  assert.match(text, /Couldn't search: Gmail \(no answer in 0\.03 s\); Slack, public channels \(Slack failed: 503 from upstream\)\./);
  assert.equal(aborted, true);
});

test('a source that may not be called says so, and a calendar that half answers still counts', async () => {
  const held = gmail('gmail', () => {
    throw new NotAllowed('search_threads needs approval');
  });
  const cal = service(
    'gcal',
    {
      list_events: (args) => {
        if (args.query === 'budget') throw new Error('rate limit');
        return { events: [{ eventId: 'e1', summary: 'Studio sync', start: '2026-12-17T10:00:00+08:00' }] };
      },
      get_event: () => ({}),
    },
    { google: 'calendar', title: 'Calendar' },
  );
  const text = await search({ query: 'studio budget', keywords: ['studio', 'budget'] }, [held, cal]);
  assert.match(text, /## Calendar\n- Studio sync/);
  assert.match(text, /Couldn't search: Gmail \(search_threads needs approval\)\./);
  assert.equal(held.calls.length, 1);
});

test('search arguments: a query is needed, dates are checked, sources narrow it, and services with no search are passed over', async () => {
  const mail = gmail('gmail', () => ({ threads: [] }));
  const other = service('sentry', { find_issues: () => ({}) }, { title: 'Sentry' });
  assert.equal((await runSearch({ keywords: ['x'] }, [mail], opts)).isError, true);
  assert.equal((await runSearch({ query: 'x', since: 'last week' }, [mail], opts)).isError, true);
  assert.equal((await runSearch({ query: 'x', until: '2026-02-30' }, [mail], opts)).isError, true);
  assert.equal((await runSearch({ query: 'x', since: '2026-03-02', until: '2026-03-01' }, [mail], opts)).isError, true);
  assert.equal(mail.calls.length, 0);
  assert.match(await search({ query: 'studio' }, [other]), /None of the services you can use here can be searched/);
  assert.match(await search({ query: 'studio', since: null, sources: null }, [mail, other]), /^Keywords: studio\nNothing found in: Gmail\.\n/);
  mail.calls.length = 0;
  const text = await search({ query: 'studio', sources: ['sentry', 'nope', 'GMAIL__'] }, [mail, other]);
  assert.equal(mail.calls.length, 1);
  assert.match(text, /Couldn't search: Sentry \(has no search here, use its own tools\); nope \(no service with that prefix here\)\./);
  assert.match(text, /Times are Australia\/Perth\./);
  // A service that is down is named when it was among those asked for, and only then.
  const unavailable = [{ prefix: 'gcal', label: 'Calendar', why: 'not signed in' }];
  assert.match(await search({ query: 'studio' }, [mail], { unavailable }), /Couldn't search: Calendar \(not signed in\)\./);
  assert.match(await search({ query: 'studio', sources: ['gcal'] }, [mail], { unavailable }), /^Keywords: studio\nCouldn't search: Calendar \(not signed in\)\.\n/);
  assert.doesNotMatch(await search({ query: 'studio', sources: ['gmail'] }, [mail], { unavailable }), /Calendar/);
});

test('times are shown in the host time zone it is given, not a fixed one', async () => {
  const mail = gmail('gmail', () => ({ threads: [thread('t1', 'Studio', 'Ana <ana@example.com>', 'x', 'Thu, 17 Dec 2026 01:30:00 +0000')] }));
  assert.match(await search({ query: 'studio' }, [mail]), /2026-12-17 09:30/);
  assert.match(await search({ query: 'studio' }, [mail], { timeZone: 'America/New_York' }), /2026-12-16 20:30/);
  // New York is behind UTC, so its local midnight is the same UTC date.
  mail.calls.length = 0;
  await search({ query: 'studio', since: '2026-12-01', until: '2026-12-10' }, [mail], { timeZone: 'America/New_York' });
  assert.equal(mail.calls[0].args.query, 'studio after:2026/12/01 before:2026/12/12');
});

// ------------------------------------------------------------------- open

test('open: a Notion page keeps the text of its content with link addresses taken out, from an offset', async () => {
  const body = '# Call with Ana · [Open recording](https://example.com/r/1#t=0)\n\n' + Array.from({ length: 400 }, (_, n) => `[00:${String(n % 60).padStart(2, '0')}](https://example.com/r/1#t=${n})  Line ${n} of the call`).join('\n\n');
  const notion = service('notion', {
    'notion-search': () => ({}),
    'notion-fetch': () => ({ title: 'Call with Ana', url: 'https://www.notion.so/abc', text: `Here is the result\n<page url="x">\n<properties>\n{"a":"b"}\n</properties>\n<content>\n${body}\n</content>\n</page>\n<schema>ignored</schema>` }),
  });
  const first = await runOpen({ ref: 'notion:abc123' }, [notion], opts);
  assert.deepEqual(notion.calls[0], { tool: 'notion-fetch', args: { id: 'abc123' } });
  const [header, , ...rest] = first.text.split('\n');
  const total = Number(/· (\d+) characters ·/.exec(header)?.[1]);
  assert.match(header, /^Call with Ana · \d+ characters · showing 0-6000, continue with offset 6000$/);
  assert.equal(rest.join('\n').length, 6000);
  assert.match(first.text, /# Call with Ana · Open recording\n\n00:00 {2}Line 0 of the call/);
  assert.doesNotMatch(first.text, /https:|properties|ignored/);

  const next = await runOpen({ ref: 'notion:abc123', offset: total - 100, maxChars: 500 }, [notion], opts);
  assert.match(next.text.split('\n')[0], new RegExp(`showing ${total - 100}-${total}, the end$`));
  assert.match(next.text, /Line 399 of the call$/);
});

test('open: find shows the places that match instead of the start, and says how to see the rest', async () => {
  const filler = (n: number) => `Line ${n} talks about other things entirely.\n`;
  const text = Array.from({ length: 2000 }, (_, n) => (n % 500 === 250 ? `Line ${n}: Ana said the studio budget is approved.\n` : filler(n))).join('');
  const notion = service('notion', { 'notion-search': () => ({}), 'notion-fetch': () => ({ title: 'Long call', text: `<content>${text}</content>` }) });
  const found = await runOpen({ ref: 'notion:abc', find: 'Studio Budget', maxChars: 1200 }, [notion], opts);
  const header = found.text.split('\n')[0];
  assert.match(header, /^Long call · \d+ characters · 4 matches for "Studio Budget", showing 3 places, more from offset \d+$/);
  assert.equal(found.text.match(/studio budget is approved/g)?.length, 3);
  assert.match(found.text, /\[at \d+\]\n/);
  const offset = Number(/more from offset (\d+)/.exec(header)?.[1]);
  const rest = await runOpen({ ref: 'notion:abc', find: 'Studio Budget', maxChars: 1200, offset }, [notion], opts);
  assert.match(rest.text.split('\n')[0], /1 match for "Studio Budget", showing 1 place$/);
  assert.match(rest.text, /Line 1750: Ana said/);
  // Words that aren't together still find the lines that have any of them.
  const words = await runOpen({ ref: 'notion:abc', find: 'approved zebra' }, [notion], opts);
  assert.match(words.text, /4 matches for "approved zebra"/);
  const none = await runOpen({ ref: 'notion:abc', find: 'zebra', maxChars: 300 }, [notion], opts);
  assert.match(none.text.split('\n')[0], /No match for "zebra", showing 0-300, continue with offset 300$/);
});

test('open: a mail thread shows each message once, without the quoted history', async () => {
  const mail = service(
    'mail2',
    {
      search_threads: () => ({}),
      get_thread: () => ({
        threadId: 't1',
        messages: [
          { messageId: 'm1', date: 'Thu, 17 Dec 2026 01:30:00 +0000', from: 'Ana Lee <ana@example.com>', to: 'sam@example.com', subject: 'Studio budget', body: 'Here is the budget.\r\nJoin: https://meet.example.com/abc-defg\t\r\nhttps://www.google.com/url?q=https%3A%2F%2Fmeet.example.com%2Fabc-defg&sa=D&ust=1\r\n\r\nAna', attachments: [{ filename: 'budget.pdf', mimeType: 'application/pdf', size: 10 }] },
          {
            messageId: 'm2',
            date: 'Thu, 17 Dec 2026 02:00:00 +0000',
            from: 'Sam <sam@example.com>',
            subject: 'Re: Studio budget',
            body: 'Looks right.\n> one inline question\nYes to that.\n\nOn Thu, 17 Dec 2026 at 09:30, Ana Lee <ana@example.com>\nwrote:\n\n> Here is the budget.\n>\n> Ana\n',
          },
        ],
      }),
    },
    { google: 'gmail', title: 'Gmail (work)' },
  );
  const opened = await runOpen({ ref: 'mail2:t1' }, [mail], opts);
  assert.deepEqual(mail.calls[0], { tool: 'get_thread', args: { threadId: 't1' } });
  assert.equal(
    opened.text.split('\n').slice(2).join('\n'),
    'Subject: Studio budget\n\n--- 2026-12-17 09:30 · Ana Lee <ana@example.com>\nHere is the budget.\nJoin: https://meet.example.com/abc-defg\n\nAna\nAttachments: budget.pdf\n\n--- 2026-12-17 10:00 · Sam <sam@example.com>\nLooks right.\nYes to that.',
  );
});

test('open: a calendar event is cut down to what it is, when, where and who', async () => {
  const cal = service(
    'gcal',
    {
      list_events: () => ({}),
      get_event: () => ({
        eventId: 'e1',
        summary: 'Studio sync',
        start: '2026-12-17T10:00:00+08:00',
        end: '2026-12-17T11:00:00+08:00',
        location: 'Example Hall',
        organizer: 'ana@example.com',
        attendees: [{ email: 'ana@example.com', responseStatus: 'accepted' }, { email: 'sam@example.com', responseStatus: 'needsAction', self: true }],
        description: 'Agenda:<br>1. Budget &amp; rooms<br><a href="https://example.com/doc">The doc</a>',
        htmlLink: 'https://example.com/calendar/e1',
        status: 'confirmed',
      }),
    },
    { google: 'calendar' },
  );
  const opened = await runOpen({ ref: 'gcal:e1' }, [cal], opts);
  assert.deepEqual(cal.calls[0], { tool: 'get_event', args: { eventId: 'e1' } });
  assert.equal(
    opened.text.split('\n').slice(2).join('\n'),
    'When: 2026-12-17 10:00 to 2026-12-17 11:00\nWhere: Example Hall\nOrganizer: ana@example.com\nGuests: ana@example.com (accepted), sam@example.com (needsAction)\n\nAgenda:\n1. Budget & rooms\nThe doc',
  );
  assert.match(opened.text, /^Studio sync · /);
});

test('open: a chat is read from ten minutes before the message, and an old message the window missed is said plainly', async () => {
  const at = Date.UTC(2026, 11, 10, 2, 0, 0);
  const chat = 'whatsapp:6100000001@lid';
  const line = (sentAt: number, body: string, isFromMe = false) => ({ body, sentAt, senderName: isFromMe ? 'Sam' : 'Ana', isFromMe });
  let reply: unknown = { chat: { chatId: chat, title: 'Ana' }, messages: [line(at + 60_000, 'Great', true), line(at - 60_000, 'Are you free? [Map](https://example.com/map)'), line(at, 'The studio budget is fine')] };
  const messages = service('chats', { search_messages: () => ({}), read_chat: () => reply });
  const opened = await runOpen({ ref: `chats:${chat}@${at}` }, [messages], opts);
  assert.deepEqual(messages.calls[0], { tool: 'read_chat', args: { chatId: chat, sinceMs: at - 600_000, limit: 100 } });
  assert.equal(
    opened.text.split('\n').slice(2).join('\n'),
    '2026-12-10 09:59 Ana: Are you free? Map\n2026-12-10 10:00 Ana: The studio budget is fine  <- this message\n2026-12-10 10:01 me: Great',
  );
  assert.match(opened.text, /^Chat with Ana · /);

  reply = { chat: { title: 'Ana' }, messages: Array.from({ length: 100 }, (_, n) => line(at + (n + 5) * DAY, 'later ' + n)) };
  const missed = await runOpen({ ref: `chats:${chat}@${at}` }, [messages], opts);
  assert.match(missed.text, /didn't reach the message from 2026-12-10 10:00/);
  assert.equal((await runOpen({ ref: 'chats:no-time' }, [messages], opts)).isError, true);
});

test('open: a Slack thread, and refs that lead nowhere', async () => {
  const slack = service('slack', { slack_search_public: () => ({}), slack_read_thread: () => ({ messages: 'Channel: #studio (C01)\n\n=== Thread ===\nFrom: Ana (U01)\n> The budget is approved', pagination_info: '' }) });
  const opened = await runOpen({ ref: 'slack:C01/1766000000.000100' }, [slack], opts);
  assert.deepEqual(slack.calls[0], { tool: 'slack_read_thread', args: { channel_id: 'C01', message_ts: '1766000000.000100' } });
  assert.match(opened.text, /^Slack thread · \d+ characters · showing 0-\d+, the end\n\nChannel: #studio/);
  for (const ref of ['', 'nothing', 'gmail:t1', 'slack:C01', 'sentry:1']) {
    const result = await runOpen({ ref }, [slack, service('sentry', { find_issues: () => ({}) })], opts);
    assert.equal(result.isError, true, ref);
  }
  const failing = service('slack', {
    slack_search_public: () => ({}),
    slack_read_thread: () => {
      throw new NotAllowed('slack_read_thread needs approval');
    },
  });
  const refused = await runOpen({ ref: 'slack:C01/1.2' }, [failing], opts);
  assert.equal(refused.isError, true);
  assert.match(refused.text, /slack_read_thread needs approval/);
});

// ----------------------------------------------------------- the gateway

type Tools = Record<string, Handler>;
function connection(id: string, tools: Tools, more: { google?: 'gmail' | 'calendar'; state?: string; title?: string } = {}) {
  const names = Object.keys(tools);
  const calls: { tool: string; args: Record<string, unknown> }[] = [];
  const naming = (separator: string) => id + separator;
  return {
    id,
    calls,
    state: more.state ?? 'ready',
    connectUrl: 'https://host.example.com/admin/connect/' + id,
    config: {
      id,
      prefix: id,
      title: more.title ?? id,
      enabled: true,
      tags: [],
      ...(more.google ? { type: 'google' as const, service: more.google, account: 'google' } : { type: 'http' as const, url: 'https://example.com/mcp', auth: { type: 'none' as const } }),
    },
    toolsFor: (separator: string) => names.map((name) => ({ name: naming(separator) + name, inputSchema: {} })),
    originalName: (exposed: string, separator = '__') => names.find((name) => naming(separator) + name === exposed),
    async callTool(tool: string, args: Record<string, unknown>, options: { signal?: AbortSignal } = {}) {
      calls.push({ tool, args });
      const value = await tools[tool](args, options.signal);
      return { content: [{ type: 'text', text: JSON.stringify(value) }] };
    },
  };
}

function gateway(connections: ReturnType<typeof connection>[], policy: Policy = { default: 'allow', rules: [] }, more: Record<string, unknown> = {}) {
  const store = new Store(':memory:');
  const manager = {
    all: () => connections,
    get: (id: string) => connections.find((c) => c.id === id),
    forAgent: (agent: AgentConfig) => connections.filter((c) => c.config.enabled && agentCanUse(agent, c.config)),
    resolve: (name: string, separator = '__') => {
      for (const c of connections) {
        const original = c.originalName(name, separator);
        if (original !== undefined) return { connection: c, original };
      }
      return undefined;
    },
    whenSettled: async () => {},
  } as unknown as UpstreamManager;
  const made = new Gateway({
    config: { upstreams: [], agents: [], policy },
    manager,
    store,
    ownerName: 'Sam',
    ...more,
  });
  return { gateway: made, store };
}

const agent = (upstreams: string[], toolSeparator: '__' | '_' = '__'): AgentConfig => ({ id: 'thread-abc', title: 'Claude in Threadbear', upstreams, toolSeparator });
const said = (result: { content: unknown[] }) => (result.content[0] as { text: string }).text;
const mailTools = (threads: unknown[] = [thread('t1', 'Studio budget', 'Ana <ana@example.com>', 'the studio budget')]): Tools => ({
  search_threads: () => ({ threads }),
  get_thread: () => ({ threadId: 't1', messages: [{ date: 'Thu, 17 Dec 2026 01:30:00 +0000', from: 'Ana <ana@example.com>', subject: 'Studio budget', body: 'Here it is.' }] }),
  send_message: () => ({ sent: true }),
});

test('gateway: search only reaches services the agent may use, and every call is in the call log under the agent', async () => {
  const mail = connection('gmail', mailTools(), { google: 'gmail', title: 'Gmail' });
  const work = connection('mail2', mailTools(), { google: 'gmail', title: 'Gmail (work)' });
  const { gateway: g, store } = gateway([mail, work]);
  const ctx = { agent: agent(['gmail']), tailscaleLogin: null };
  const result = await g.callTool(ctx, 'connectors__search', { query: 'studio budget', keywords: ['studio', 'budget'], sources: ['gmail', 'mail2'] });
  assert.equal(result.isError, undefined);
  assert.match(said(result), /## Gmail\n- Studio budget · Ana · .* \[gmail:t1\]/);
  // The other account is neither called nor told apart from one that doesn't exist.
  assert.equal(work.calls.length, 0);
  assert.match(said(result), /mail2 \(no service with that prefix here\)/);
  // Both ways of asking Gmail, each a row of the agent's own.
  const logged = store.calls({});
  assert.equal(logged.length, 2);
  for (const row of logged) {
    assert.deepEqual(
      { agent: row.agent, upstream: row.upstream, tool: row.tool, decision: row.decision, ok: row.ok },
      { agent: 'thread-abc', upstream: 'gmail', tool: 'gmail__search_threads', decision: 'allow', ok: 1 },
    );
    assert.match(row.argsJson ?? '', /studio budget/);
  }

  const opened = await g.callTool(ctx, 'connectors__open', { ref: 'gmail:t1' });
  assert.match(said(opened), /^Studio budget · .*\n\nSubject: Studio budget\n\n--- .* · Ana <ana@example.com>\nHere it is\./);
  assert.equal((await g.callTool(ctx, 'connectors__open', { ref: 'mail2:t1' })).isError, true);
  assert.equal(work.calls.length, 0);
  assert.deepEqual(store.calls({}).map((c) => c.tool).sort(), ['gmail__get_thread', 'gmail__search_threads', 'gmail__search_threads']);
});

test('gateway: a search tool the policy denies is skipped and its source is named', async () => {
  const mail = connection('gmail', mailTools(), { google: 'gmail', title: 'Gmail' });
  const cal = connection('gcal', { list_events: () => ({ events: [] }), get_event: () => ({ eventId: 'e1', summary: 'Studio sync' }) }, { google: 'calendar', title: 'Calendar' });
  const slack = connection('slack', { slack_search_public: () => ({ results: '' }), slack_read_thread: () => ({ messages: '' }) }, { title: 'Slack' });
  const policy: Policy = {
    default: 'allow',
    rules: [
      { tool: 'gmail__*', action: 'deny' },
      { tool: 'gcal__list_events', action: 'deny' },
      { tool: 'gcal__get_event', action: 'deny', ifArgs: ['eventId'] },
    ],
  };
  const { gateway: g, store } = gateway([mail, cal, slack], policy);
  const ctx = { agent: agent(['*']), tailscaleLogin: null };
  const text = said(await g.callTool(ctx, 'connectors__search', { query: 'studio', keywords: ['studio'] }));
  assert.match(text, /Nothing found in: Slack, public channels\./);
  assert.match(text, /Couldn't search: Gmail \(gmail__search_threads is blocked by policy\); Calendar \(gcal__list_events is blocked by policy\)\./);
  assert.equal(mail.calls.length + cal.calls.length, 0);
  // Each refusal is logged as a direct call's would be.
  assert.deepEqual(
    store.calls({}).map((c) => [c.tool, c.decision]).sort(),
    [['gcal__list_events', 'deny'], ['gmail__search_threads', 'deny'], ['slack__slack_search_public', 'allow']],
  );
  for (const ref of ['gmail:t1', 'gcal:e1']) {
    const opened = await g.callTool(ctx, 'connectors__open', { ref });
    assert.equal(opened.isError, true);
    assert.match(said(opened), /is blocked by policy/);
  }
  assert.equal(mail.calls.length + cal.calls.length, 0);
});

test('gateway: a whole search is one call against the limit, stops when the caller hangs up, and names signed-out mail', async () => {
  const waiting = Promise.withResolvers<void>();
  let cancelled = 0;
  const slowTools = (): Tools => ({
    ...mailTools(),
    search_threads: (_args, signal) =>
      new Promise((resolve, reject) => {
        signal?.addEventListener('abort', () => {
          cancelled++;
          reject(new Error('cancelled'));
        });
        waiting.promise.then(() => resolve({ threads: [] })).catch(() => {});
      }),
  });
  const mail = connection('gmail', slowTools(), { google: 'gmail', title: 'Gmail' });
  const work = connection('mail2', slowTools(), { google: 'gmail', title: 'Gmail (work)' });
  const cal = connection('gcal', {}, { google: 'calendar', title: 'Calendar', state: 'needs_sign_in' });
  const { gateway: g } = gateway([mail, work, cal], undefined, { maxCallsInFlightPerAgent: 1 });
  const hangUp = new AbortController();
  const ctx = { agent: agent(['*']), tailscaleLogin: null, signal: hangUp.signal };
  const running = g.callTool(ctx, 'connectors__search', { query: 'studio', keywords: ['studio', 'budget'] });
  await new Promise((resolve) => setImmediate(resolve));
  // Two services are being asked, but it is one call of the agent's.
  assert.equal(mail.calls.length + work.calls.length, 2);
  assert.equal(g.callsInFlight(), 1);
  const second = await g.callTool(ctx, 'connectors__search', { query: 'studio' });
  assert.match(said(second), /1 Connectors calls running at once/);
  hangUp.abort();
  await running;
  assert.equal(cancelled, 2);
  assert.equal(g.callsInFlight(), 0);
  // Each mailbox had a second way of asking left; neither is tried once the caller has gone.
  assert.equal(mail.calls.length + work.calls.length, 2);

  waiting.resolve();
  const text = said(await g.callTool({ agent: agent(['*']), tailscaleLogin: null }, 'connectors__search', { query: 'studio' }));
  assert.match(text, /Nothing found in: Gmail, Gmail \(work\)\.\nCouldn't search: Calendar \(not signed in\)\./);
});

test('gateway: both tools are listed and called in either naming, and only for an agent with a service', async () => {
  const mail = connection('gmail', mailTools(), { google: 'gmail', title: 'Gmail' });
  const { gateway: g } = gateway([mail]);
  const names = async (a: AgentConfig) => (await g.listTools(a)).map((tool) => tool.name);
  assert.deepEqual((await names(agent(['gmail']))).slice(0, 3), ['connectors__status', 'connectors__search', 'connectors__open']);
  assert.deepEqual((await names(agent(['gmail'], '_'))).slice(0, 3), ['connectors_status', 'connectors_search', 'connectors_open']);
  assert.deepEqual(await names(agent([])), ['connectors__status']);

  const grok = { agent: agent(['gmail'], '_'), tailscaleLogin: null };
  const text = said(await g.callTool(grok, 'connectors_search', { query: 'studio budget' }));
  assert.match(text, /\[gmail:t1\]/);
  assert.match(text, /Open a result with connectors_open/);
  assert.equal((await g.callTool(grok, 'connectors_open', { ref: 'gmail:t1', extra: 1 })).isError, undefined);
  // The other naming's tool is no tool of this agent's.
  assert.match(said(await g.callTool(grok, 'connectors__search', { query: 'studio' })), /Unknown tool/);

  const tools = await g.listTools(agent(['gmail']));
  const searchTool = tools.find((tool) => tool.name === 'connectors__search')!;
  assert.deepEqual(searchTool.inputSchema.required, ['query']);
  assert.notEqual(searchTool.inputSchema.additionalProperties, false);
  // What every session is handed: keep it short.
  const size = Buffer.byteLength(JSON.stringify(tools.filter((tool) => /^connectors__(search|open)$/.test(tool.name))));
  assert.ok(size < 1700, `search and open take ${size} bytes of every session's tool list`);
});

test('gateway: a policy.json that still says "ask" loads as deny, with one warning', async () => {
  const configDir = tmpDir();
  fs.writeFileSync(
    path.join(configDir, 'policy.json'),
    JSON.stringify({ default: 'ask', rules: [{ tool: 'gmail__send_message', action: 'ask' }, { tool: 'gmail__search_threads', action: 'allow' }] }),
  );
  const warnings: string[] = [];
  const log = { info() {}, warn: (message: string) => warnings.push(message), error() {} };
  const examplesDir = path.join(import.meta.dirname, '..', '..', 'src', 'connector-engine', 'config');
  const { policy } = loadConfig({ configDir, examplesDir }, { log });
  assert.deepEqual(policy, {
    default: 'deny',
    rules: [
      { tool: 'gmail__send_message', action: 'deny' },
      { tool: 'gmail__search_threads', action: 'allow' },
    ],
  });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /policy\.json still uses "ask".*Change each "ask" to "allow" or "deny"/);

  const mail = connection('gmail', mailTools(), { google: 'gmail', title: 'Gmail' });
  const { gateway: g, store } = gateway([mail], policy);
  const names = (await g.listTools(agent(['gmail']))).map((tool) => tool.name);
  assert.ok(names.includes('gmail__search_threads'));
  // Refused whatever the arguments, so not listed: the old ask rule and the old ask default.
  assert.ok(!names.includes('gmail__send_message'));
  assert.ok(!names.includes('gmail__get_thread'));
  const ctx = { agent: agent(['gmail']), tailscaleLogin: null };
  const sent = await g.callTool(ctx, 'gmail__send_message', { to: ['ana@example.com'], body: 'Hi' });
  assert.equal(sent.isError, true);
  assert.match(said(sent), /policy doesn't allow gmail__send_message/);
  assert.equal(mail.calls.length, 0);
  assert.deepEqual(store.calls({}).map((c) => [c.tool, c.decision]), [['gmail__send_message', 'deny']]);
});

test('gateway: await_approval, from a session that listed it before approvals went, says so and runs nothing', async () => {
  const mail = connection('gmail', mailTools(), { google: 'gmail', title: 'Gmail' });
  const { gateway: g, store } = gateway([mail]);
  for (const [name, separator] of [['connectors__await_approval', '__'], ['connectors_await_approval', '_'], ['connectors__await_approval', '_']] as const) {
    const result = await g.callTool({ agent: agent(['gmail'], separator), tailscaleLogin: null }, name, { id: 'ap_old' });
    assert.equal(result.isError, true);
    assert.match(said(result), /^Approvals were removed from Connectors, so there's nothing to wait for\. A call that was waiting didn't run/);
  }
  assert.equal(store.calls({}).length, 0);
  assert.equal(mail.calls.length, 0);
  assert.ok(!(await g.listTools(agent(['gmail']))).some((tool) => tool.name.includes('await_approval')));
});

test('the instructions name search and open in the agent\'s naming, only when it has services', () => {
  const owner = { name: 'Sam', Name: 'Sam', possessive: "Sam's" };
  const withServices = instructionsFor({ toolSeparator: '_' }, owner, ['Gmail: gmail_']);
  assert.match(withServices, /To find what Sam already said, heard or wrote about a topic across these services at once, call connectors_search, then connectors_open on a result\.$/);
  assert.doesNotMatch(instructionsFor({ toolSeparator: '__' }, owner, []), /connectors__search/);
  assert.doesNotMatch(withServices, /approv/i);
  const added = Buffer.byteLength(withServices) - Buffer.byteLength(instructionsFor({ toolSeparator: '_' }, owner, []));
  assert.ok(added - Buffer.byteLength(' (Gmail: gmail_)') < 160, `the search sentence adds ${added} bytes to every session`);
});

// ----------------------------------------------------------------- config

test('search.json is optional, and a bad one is reported instead of stopping the host', async () => {
  const configDir = tmpDir();
  assert.deepEqual(loadSearchConfig({ configDir }), { notionDataSources: [] });
  const file = path.join(configDir, 'search.json');
  const source = { service: 'notion', url: 'collection://11111111-2222-3333-4444-555555555555', label: 'Recorded calls' };
  fs.writeFileSync(file, JSON.stringify({ notionDataSources: [source] }));
  assert.deepEqual(loadSearchConfig({ configDir }), { notionDataSources: [source] });
  for (const bad of ['{not json', JSON.stringify({ notionDataSources: [{ service: 'notion' }] }), JSON.stringify({ notionDatasources: [] })]) {
    fs.writeFileSync(file, bad);
    const loaded = loadSearchConfig({ configDir });
    assert.deepEqual(loaded.notionDataSources, []);
    assert.match(loaded.error ?? '', /search\.json/);
  }
  // The search itself says so, where the owner's agent will see it.
  const notion = connection('notion', { 'notion-search': () => ({ results: [] }), 'notion-fetch': () => ({}) }, { title: 'Notion' });
  const { gateway: g } = gateway([notion], undefined, { search: loadSearchConfig({ configDir }) });
  const text = said(await g.callTool({ agent: agent(['*']), tailscaleLogin: null }, 'connectors__search', { query: 'studio' }));
  assert.match(text, /search\.json isn't valid, so its Notion data sources were left out/);
});
