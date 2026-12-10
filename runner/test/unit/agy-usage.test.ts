// Gemini's plan usage, read from antigravity-acp's own /usage answer
// (src/adapters/acp/agy-usage.ts). Mike's Gemini login showed in Usage with
// no figures (23 Nov 2026): its turns carry none, and the server's /usage
// is the only way in that doesn't read the login's token.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agyCliLimits, agyPlan, agyResetTime, isAgyAuthError, parseAgyCliUsage, parseAgyUsage } from '../../src/adapters/acp/agy-usage.ts';

// antigravity-acp 1.4.5's answer on Mike's Google AI Ultra plan, 23 Nov 2026.
const SAMPLE = `### Session Usage
- **Session total:** data not available yet

### Quota Limits
- **Gemini Models**
  *(Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Argon, Gemini 4 Hydrogen, Gemini 3.8 Flash)*
  - **Weekly Limit Remaining:** 55% remaining (resets Nov 28, 2026, 08:49 UTC)
  - **Five Hour Limit Remaining:** 91% remaining (resets Nov 23, 2026, 09:35 UTC)
- **Claude and GPT models**
  *(Models within this group: Claude Opus 5.5, Claude Sonnet 5.5, GPT-OSS 120B)*
  - **Weekly Limit Remaining:** 100% remaining (resets Nov 30, 2026, 05:08 UTC)
  - **Five Hour Limit Remaining:** 100% remaining (resets Nov 23, 2026, 10:08 UTC)
`;

test("the Gemini group's windows are the login's 5-hour and weekly, the others extra windows that never decide its room", () => {
  assert.deepEqual(parseAgyUsage(SAMPLE), {
    windows: [
      { kind: 'weekly', title: 'Weekly', remainingPercent: 55, resetsAt: '2026-11-28T08:49:00.000Z' },
      { kind: 'five_hour', title: '5-hour', remainingPercent: 91, resetsAt: '2026-11-23T09:35:00.000Z' },
      { kind: 'weekly_model', title: 'Weekly Claude and GPT', remainingPercent: 100, resetsAt: '2026-11-30T05:08:00.000Z' },
      { kind: 'other', title: '5-hour Claude and GPT', remainingPercent: 100, resetsAt: '2026-11-23T10:08:00.000Z' },
    ],
    blocked: false,
    // Shown, but never deciding its room or its block (Runner.recordReading, UsageStore.record).
    aside: ['Weekly Claude and GPT', '5-hour Claude and GPT'],
  });
});

test('a Gemini window at its limit says blocked; the other group at its limit does not', () => {
  const geminiOut = SAMPLE.replace('91% remaining', '0% remaining');
  assert.equal(parseAgyUsage(geminiOut)?.blocked, true);
  const otherOut = SAMPLE.replace('100% remaining (resets Nov 30', '0% remaining (resets Nov 30');
  assert.equal(parseAgyUsage(otherOut)?.blocked, false);
});

test('anything that does not read is no reading, not an error', () => {
  assert.equal(parseAgyUsage(''), undefined);
  assert.equal(parseAgyUsage('Usage is not available right now.'), undefined);
  assert.equal(parseAgyUsage(undefined as unknown as string), undefined);
  // No Gemini group, or two: which decides the room isn't clear.
  assert.equal(parseAgyUsage(SAMPLE.replace('**Gemini Models**', '**Fast Models**')), undefined);
  assert.equal(parseAgyUsage(SAMPLE.replace('**Claude and GPT models**', '**Gemini Pro models**')), undefined);
  // A Gemini group with no windows that read.
  assert.equal(parseAgyUsage('- **Gemini Models**\n  - **Weekly Limit Remaining:** lots remaining\n'), undefined);
});

test('the format drifting a little still reads; a reset it cannot place is left out, not guessed', () => {
  const drifted = `## Quota
* **Gemini models**
    * **Weekly limit:** 45.5% used (resets Dec 1, 2026, 8:05 UTC)
    * **5-hour limit remaining:** 12% left (resets tomorrow)
`;
  assert.deepEqual(parseAgyUsage(drifted)?.windows, [
    { kind: 'weekly', title: 'Weekly', remainingPercent: 54.5, resetsAt: '2026-12-01T08:05:00.000Z' },
    { kind: 'five_hour', title: '5-hour', remainingPercent: 12 },
  ]);
  // A percentage past 100 is nonsense: that window is dropped.
  assert.deepEqual(parseAgyUsage(SAMPLE.replace('55% remaining', '155% remaining'))?.windows.map((w) => w.kind), ['five_hour', 'weekly_model', 'other']);
  // Lines under Session Usage belong to no group.
  assert.equal(parseAgyUsage('### Session Usage\n- **Weekly Limit Remaining:** 5% remaining\n'), undefined);
});

test('reset times: only ones that say UTC, and only real dates', () => {
  assert.equal(agyResetTime('Nov 28, 2026, 08:49 UTC'), '2026-11-28T08:49:00.000Z');
  assert.equal(agyResetTime('November 3, 2026, 23:00:30 GMT'), '2026-11-03T23:00:30.000Z');
  assert.equal(agyResetTime('Nov 28, 2026, 08:49'), undefined);
  assert.equal(agyResetTime('Nov 28, 2026, 08:49 PST'), undefined);
  assert.equal(agyResetTime('Nov 31, 2026, 08:49 UTC'), undefined);
  assert.equal(agyResetTime('Foo 3, 2026, 08:49 UTC'), undefined);
});

test("the plan's name comes from session/new's _meta", () => {
  assert.equal(agyPlan({ _meta: { antigravity: { tier: { name: 'Google AI Ultra', id: 'g1-ultra-lite-tier' } } } }), 'Google AI Ultra');
  assert.equal(agyPlan({ _meta: {} }), undefined);
  assert.equal(agyPlan(null), undefined);
  assert.equal(agyPlan({ _meta: { antigravity: { tier: { name: 7 } } } }), undefined);
});

// From Gemini's review of this change (23 Nov 2026).

test("with one Gemini window unread, a reading with room doesn't say unblocked; one at its limit still says blocked", () => {
  const oneUnread = SAMPLE.replace('91% remaining', 'Exhausted');
  assert.equal(parseAgyUsage(oneUnread)?.blocked, undefined);
  assert.equal(parseAgyUsage(oneUnread.replace('55% remaining', '0% remaining'))?.blocked, true);
});

test("a group header with a colon still starts its group, so its windows never land in Gemini's", () => {
  const text = `- **Gemini Models**
  - **Weekly Limit Remaining:** 55% remaining (resets Nov 28, 2026, 08:49 UTC)
- **Claude and GPT models:**
  - **Five Hour Limit Remaining:** 100% remaining (resets Nov 23, 2026, 10:08 UTC)
`;
  assert.deepEqual(parseAgyUsage(text)?.windows.map((w) => [w.kind, w.title]), [['weekly', 'Weekly'], ['other', '5-hour Claude and GPT']]);
  // A top-level bullet that isn't a header ends the group before it.
  const unknown = text.replace('- **Claude and GPT models:**', '- Claude and GPT models (preview)');
  assert.deepEqual(parseAgyUsage(unknown)?.windows.map((w) => w.kind), ['weekly']);
});

test('an indented bold line with a colon is a line inside its group, not a new group', () => {
  const text = SAMPLE.replace('  - **Five Hour Limit Remaining:** 91%', '  - **Note:**\n  - **Five Hour Limit Remaining:** 91%');
  assert.deepEqual(parseAgyUsage(text)?.windows.slice(0, 2).map((w) => w.kind), ['weekly', 'five_hour']);
});

const CLI_SAMPLE = JSON.stringify({
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          models: ['Gemini 4 Neon', 'Gemini 4 Carbon'],
          buckets: [
            { name: 'Weekly', window: 'weekly', remaining_fraction: 0.725, reset_time: '2026-12-14T08:00:00Z' },
            { name: '5h', window: '5h', remaining_fraction: 0.91, reset_time: '2026-12-08T15:00:00Z' },
          ],
        },
        {
          name: 'Claude and GPT models',
          models: ['Claude Opus 5.5', 'Claude Sonnet 5.5'],
          buckets: [
            { name: 'Weekly', window: 'weekly', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
            { name: '5h', window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
          ],
        },
      ],
    },
  },
});

test('agy usage --json maps groups and buckets to windows and omits epoch-0 reset times', () => {
  assert.deepEqual(parseAgyCliUsage(CLI_SAMPLE), {
    windows: [
      { kind: 'weekly', title: 'Weekly', remainingPercent: 72.5, resetsAt: '2026-12-14T08:00:00.000Z' },
      { kind: 'five_hour', title: '5-hour', remainingPercent: 91, resetsAt: '2026-12-08T15:00:00.000Z' },
      { kind: 'weekly_model', title: 'Weekly Claude and GPT', remainingPercent: 100 },
      { kind: 'other', title: '5-hour Claude and GPT', remainingPercent: 100 },
    ],
    blocked: false,
    aside: ['Weekly Claude and GPT', '5-hour Claude and GPT'],
  });
});

test('agyCliLimits blocks the whole login only when both Gemini and Claude/GPT groups are exhausted', () => {
  const withPlan = agyCliLimits(CLI_SAMPLE, 'Google AI Ultra');
  assert.equal(withPlan?.kind, 'limits');
  assert.equal(withPlan?.plan, 'Google AI Ultra');
  assert.equal(withPlan?.blocked, false);

  // Gemini exhausted while Claude and GPT still has room: login is NOT blocked as a whole.
  const geminiDry = CLI_SAMPLE.replace('"remaining_fraction":0.91', '"remaining_fraction":0');
  assert.equal(agyCliLimits(geminiDry)?.blocked, false);

  // Claude and GPT exhausted while Gemini still has room: login is NOT blocked as a whole.
  const claudeDry = CLI_SAMPLE.replace('"remaining_fraction":1,"reset_time":"1970-01-01T00:00:00Z"', '"remaining_fraction":0,"reset_time":"2026-12-14T08:00:00Z"');
  assert.equal(agyCliLimits(claudeDry)?.blocked, false);

  // Both groups exhausted: login IS blocked until the earlier group's reset (Gemini 5h at 15:00Z vs Claude weekly at Dec 14).
  const bothDry = geminiDry.replace('"remaining_fraction":1,"reset_time":"1970-01-01T00:00:00Z"', '"remaining_fraction":0,"reset_time":"2026-12-14T08:00:00Z"');
  const both = agyCliLimits(bothDry);
  assert.equal(both?.blocked, true);
  assert.equal(both?.blockedUntil, Date.parse('2026-12-08T15:00:00.000Z'));
});

test('parseAgyCliUsage rejects malformed, empty, or ambiguous JSON cleanly', () => {
  assert.equal(parseAgyCliUsage(''), undefined);
  assert.equal(parseAgyCliUsage('not json'), undefined);
  assert.equal(parseAgyCliUsage('{}'), undefined);
  assert.equal(parseAgyCliUsage(JSON.stringify({ command: { data: { groups: [] } } })), undefined);
  assert.equal(agyCliLimits('not json', 'Google AI Ultra'), undefined);
  // Out-of-range remaining_fraction is dropped; with Claude and GPT still open (both windows >= 1), login stays unblocked.
  const badFrac = CLI_SAMPLE.replace('"remaining_fraction":0.725', '"remaining_fraction":1.5');
  assert.deepEqual(parseAgyCliUsage(badFrac)?.windows.map((w) => w.kind), ['five_hour', 'weekly_model', 'other']);
  assert.equal(parseAgyCliUsage(badFrac)?.blocked, false);
  // When no group has both windows open and one group is incomplete, blocked is left undefined.
  const bothIncomplete = badFrac.replace('"remaining_fraction":1,"reset_time":"1970-01-01T00:00:00Z"', '"remaining_fraction":1.5,"reset_time":"1970-01-01T00:00:00Z"');
  assert.equal(parseAgyCliUsage(bothIncomplete)?.blocked, undefined);
});

// agy 1.5.27's answer on Mike's Google AI Ultra plan, 8 Dec 2026: a bucket not
// used yet has no reset_time at all.
const CLI_REAL = JSON.stringify({
  conversation_id: '',
  status: 'SUCCESS',
  response: 'Gemini Models\tWeekly Limit Remaining\t14%\t2026-12-12T23:48:09Z\n',
  command: {
    name: 'usage',
    data: {
      description: 'Within each group, models share a weekly limit and a 5-hour limit.',
      groups: [
        {
          name: 'Gemini Models',
          description: 'Models within this group: Gemini 4 Neon, Gemini 4 Carbon',
          buckets: [
            { id: 'gemini-weekly', name: 'Weekly Limit Remaining', description: 'refreshes in 3 days', window: 'weekly', remaining_fraction: 0.13721588253974915, reset_time: '2026-12-12T23:48:09Z' },
            { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.8060195446014404, reset_time: '2026-12-09T02:05:07Z' },
          ],
        },
        {
          name: 'Claude and GPT models',
          description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
          buckets: [
            { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 1 },
            { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 1 },
          ],
        },
      ],
    },
  },
});

test("agy 1.5.27's own answer: no reset_time is no reset, and the login has room", () => {
  assert.deepEqual(agyCliLimits(CLI_REAL, 'Google AI Ultra'), {
    kind: 'limits',
    windows: [
      { kind: 'weekly', title: 'Weekly', remainingPercent: 13.7, resetsAt: '2026-12-12T23:48:09.000Z' },
      { kind: 'five_hour', title: '5-hour', remainingPercent: 80.6, resetsAt: '2026-12-09T02:05:07.000Z' },
      { kind: 'weekly_model', title: 'Weekly Claude and GPT', remainingPercent: 100 },
      { kind: 'other', title: '5-hour Claude and GPT', remainingPercent: 100 },
    ],
    blocked: false,
    plan: 'Google AI Ultra',
    aside: ['Weekly Claude and GPT', '5-hour Claude and GPT'],
  });
});

test("what a signed-out agy says reads as a sign-in error, and its usage doesn't", () => {
  assert.equal(isAgyAuthError('Error: agy usage: You are not logged into Antigravity.'), true);
  assert.equal(isAgyAuthError('Authentication required'), true);
  assert.equal(isAgyAuthError(CLI_REAL), false);
  assert.equal(isAgyAuthError('Error: spawn agy ENOENT'), false);
});

test('a fraction just under 1% reads under 1%, never rounded up past the floor a turn needs', () => {
  const tight = CLI_REAL.replace('"remaining_fraction":0.8060195446014404', '"remaining_fraction":0.0096');
  assert.equal(parseAgyCliUsage(tight)?.windows.find((w) => w.kind === 'five_hour')?.remainingPercent, 0.9);
});

test("both groups out, one with no reset time: the login is back at the other's reset, not never", () => {
  const both = CLI_REAL
    .replace('"remaining_fraction":0.13721588253974915,"reset_time":"2026-12-12T23:48:09Z"', '"remaining_fraction":0')
    .replace('{"id":"3p-5h","name":"Five Hour Limit Remaining","window":"5h","remaining_fraction":1}', '{"id":"3p-5h","name":"Five Hour Limit Remaining","window":"5h","remaining_fraction":0,"reset_time":"2026-12-08T20:00:00Z"}');
  const read = parseAgyCliUsage(both);
  assert.equal(read?.blocked, true);
  assert.equal(read?.blockedUntil, Date.parse('2026-12-08T20:00:00Z'));
});
