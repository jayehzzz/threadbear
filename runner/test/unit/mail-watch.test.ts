// The email watcher (mail-watch.ts and runner/mail.ts):
// new emails wake the threads waiting on them, are kept for the threads
// they're about, are acted on when a standing decision covers them, or go
// on a pile that comes as one thread at set times.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { FakeAccounts, makeHarness, tmpDir, withCodex } from '../helpers/fakes.ts';
import { PATIENCE_MS } from '../helpers/patience.ts';
import type { Logger } from '../../src/log.ts';
import { SessionNotFoundError } from '../../src/adapters/types.ts';
import type { ModelResult } from '../../src/models/index.ts';
import { HELD_MAIL_HEAD } from '../../src/runner/mail.ts';
import { OUTSIDE_LIFTED, OUTSIDE_LIFTED_BY_MODE } from '../../src/runner/outside.ts';
import { FakeClock, type Clock } from '../../src/clock.ts';
import { BELL_CHECK_MS, BELL_RETRY_MS, RING_GAP_MS, PASS_CHECK_SYSTEM, spawnBell, spawnMark, MailWatch, SORT_SYSTEM, UNTRUSTED, digestText, dueSlot, isBuildEmail, mailWatchSettings, mailWatchStatus, migrateMailWatchSetting, parseEmails, quoted, readSort, setMailWatchEnabled, type Email, type MailDecision, type MailThread, type BellEvents, type MailWatchDeps, type MailWatchSettings } from '../../src/mail-watch.ts';

const quietLog = { info() {}, warn() {}, error() {}, debug() {} } as unknown as Logger;

type Call = { system: string; prompt: string; strong?: boolean };

function fakeClock(start = Date.parse('2026-11-20T01:30:00Z')) {
  let now = start;
  return { now: () => now, setTimeout: () => ({ cancel() {} }), set: (t: number) => (now = t) };
}

// A watcher over a fake host, mailbox and model.
function watcher(opts: { emails?: Email[][]; answers?: string[]; settings?: MailWatchSettings; threads?: MailThread[]; check?: boolean; decisions?: string; home?: string; run?: () => Promise<string>; mark?: MailWatchDeps['mark']; log?: Logger; clock?: Clock; bell?: MailWatchDeps['bell']; looks?: () => boolean; passes?: boolean } = {}) {
  const home = opts.home ?? tmpDir();
  const userHome = tmpDir();
  // Tests that pass their own clock (the doorbell's) never call set.
  const clock = (opts.clock ?? fakeClock()) as ReturnType<typeof fakeClock>;
  const calls: Call[] = [];
  const woke: { id: string; text: string }[] = [];
  const held: { id: string; text: string }[] = [];
  const sent: { id: string; text: string; outside?: true }[] = [];
  const passed: { id: string; text: string; answers?: string }[] = [];
  const started: { text: string; title: string; cwd: string; careful?: boolean; outside?: boolean }[] = [];
  const marked: MailDecision[][] = [];
  const opened = new Set<string>();
  const mailbox = [...(opts.emails ?? [])];
  const answers = [...(opts.answers ?? [])];
  let decisionsFile: string | undefined;
  if (opts.decisions) {
    decisionsFile = path.join(userHome, 'MEMORY.md');
    fs.writeFileSync(decisionsFile, opts.decisions);
  }
  const threads = opts.threads ?? [];
  const w = new MailWatch({
    home,
    userHome,
    clock,
    log: opts.log ?? quietLog,
    timeZone: 'Australia/Perth',
    looks: opts.looks ?? (() => true),
    ...(opts.bell ? { bell: opts.bell } : {}),
    settings: () => ({ command: 'fetch', ...(decisionsFile ? { decisions: [decisionsFile] } : {}), ...opts.settings }),
    run: opts.run ?? (async () => JSON.stringify(mailbox.shift() ?? [])),
    mark: opts.mark ?? (async (_cmd, decisions) => {
      marked.push(decisions);
    }),
    isPrivate: (cwd) => cwd.startsWith('/private-'),
    generate: async (p): Promise<ModelResult<string>> => {
      calls.push({ system: p.system, prompt: p.prompt, ...(p.strong ? { strong: true } : {}) });
      if (p.strong) return { ok: true, value: JSON.stringify({ ok: opts.check ?? true, why: 'covered' }), model: 'opus' };
      const a = answers.shift();
      return a === undefined ? { ok: false, reason: 'off', message: 'no model' } : { ok: true, value: a, model: 'haiku' };
    },
    host: {
      mailThreads: () => threads,
      wakeForMail: (id, text) => (woke.push({ id, text }), true),
      holdMail: (id, text) => (held.push({ id, text }), true),
      passMail: (id, text, o) => (opts.passes === false ? false : (passed.push({ id, text, ...o }), true)),
      send: (id, text, _why, o) => (sent.push({ id, text, ...(o?.outside ? { outside: true as const } : {}) }), true),
      start: (r) => {
        started.push(r);
        const id = `started-${started.length}-0000-0000`;
        opened.add(id);
        return id;
      },
      open: (id) => opened.has(id),
    },
  });
  return { w, home, clock, calls, woke, held, passed, sent, started, marked, opened, state: () => w.read() };
}

const PETER: Email = { id: 'g:1a1f:2', account: 'mike@example.com', from: 'Peter <pb@example.com>', subject: 'Calendar voting website', text: 'Thanks Mike. 1. Everyone picks their 1st, 2nd and 3rd favourites.', threadId: '1a1f' };
const NEWSLETTER: Email = { id: 'g:9:1', from: 'News <n@example.com>', subject: 'This week in JS', text: 'Ten links' };
const APPLE: Email = { id: 'g:ap:1', from: 'App Store Connect <no-reply@apple.com>', subject: 'Walkies was rejected', text: 'Guideline 2.1' };
const PARKED: MailThread = { id: '403bb720-e49c-4011-8603-52ab5ace4fa5', title: 'Photo calendar voting website', hibernating: true, waits: 'Peter replies to the email' };
const WALKIES: MailThread = { id: '105a9cba-0000-4000-8000-000000000000', title: 'Walkies release', brief: 'Build 2611122341 in review' };

const sortAnswer = (rows: object[]) => JSON.stringify({ emails: rows });

test('mailWatch: the command prints a list of emails, and junk entries are dropped', () => {
  const list = parseEmails(JSON.stringify([PETER, { id: 'x' }, { from: 'no id' }, 'nope', { id: 'y', subject: 'ok', snippet: 'from snippet' }]));
  assert.deepEqual(list.map((e) => e.id), ['g:1a1f:2', 'y']);
  assert.equal(list[1].text, 'from snippet');
  assert.deepEqual(parseEmails(JSON.stringify({ emails: [PETER] })).map((e) => e.id), ['g:1a1f:2']);
  assert.deepEqual(parseEmails(''), []);
  assert.throws(() => parseEmails('{"nope": 1}'));
});

test('mailWatch: an email a hibernating thread waits on wakes it, with the email', async () => {
  const t = watcher({ emails: [[PETER, NEWSLETTER]], threads: [PARKED, WALKIES], answers: [sortAnswer([{ id: PETER.id, wake: ['403bb720'], tell: [], act: null, pile: null }, { id: NEWSLETTER.id, wake: [], tell: [] }])] });
  const out = await t.w.look();
  assert.equal(out?.woke, 1);
  assert.deepEqual(t.woke.map((x) => x.id), [PARKED.id]);
  assert.match(t.woke[0].text, /From: Peter <pb@example.com>/);
  assert.match(t.woke[0].text, /1st, 2nd and 3rd/);
  assert.ok(t.woke[0].text.startsWith(UNTRUSTED), 'said to be untrusted before the email');
  // The model saw the wait, and both emails; both are now seen.
  assert.match(t.calls[0].prompt, /403bb720 HIBERNATING until: Peter replies to the email/);
  assert.deepEqual(t.state().seen, [PETER.id, NEWSLETTER.id]);
  assert.equal(t.state().done.length, 1);
  assert.equal(t.state().pile.length, 0);
});

test("mailWatch: only a hibernating thread is woken, and an id the model made up does nothing", async () => {
  const t = watcher({ emails: [[PETER]], threads: [PARKED, WALKIES], answers: [sortAnswer([{ id: PETER.id, wake: ['105a9cba', 'deadbeef'] }])] });
  await t.w.look();
  assert.deepEqual(t.woke, []);
});

test('mailWatch: an email about an open thread is kept for it', async () => {
  const t = watcher({ emails: [[APPLE]], threads: [WALKIES], answers: [sortAnswer([{ id: APPLE.id, tell: ['105a9cba'] }])] });
  const out = await t.w.look();
  assert.equal(out?.held, 1);
  assert.deepEqual(t.held.map((x) => x.id), [WALKIES.id]);
});

// Passed straight to an open thread (Mike, 3 Dec 2026): only a Claude
// thread's, only when a strong model agrees, a few a day each; the rest are
// kept for its next turn as before.
const WALKIES_CLAUDE: MailThread = { ...WALKIES, provider: 'claude' };

test('mailWatch: an email that answers an open thread is passed to it once a strong model agrees, and the sorter sees what each thread is doing', async () => {
  const waiting: MailThread = { id: 'bbbbbbbb-0000-4000-8000-000000000000', title: 'Peter calendar', provider: 'claude', waiting: 'Which voting rules?' };
  const busy: MailThread = { id: 'cccccccc-0000-4000-8000-000000000000', title: 'Busy one', provider: 'claude', working: true };
  const t = watcher({ emails: [[APPLE, PETER]], threads: [WALKIES_CLAUDE, waiting, busy], answers: [sortAnswer([{ id: APPLE.id, start: ['105a9cba'] }, { id: PETER.id, start: ['bbbbbbbb'] }])] });
  const out = await t.w.look();
  assert.equal(out?.passed, 2);
  assert.equal(out?.held, 0);
  assert.deepEqual(t.passed.map((p) => [p.id, p.answers]), [[WALKIES.id, undefined], [waiting.id, 'Which voting rules?']]);
  assert.ok(t.passed[0].text.startsWith(UNTRUSTED));
  assert.match(t.calls[0].prompt, /bbbbbbbb WAITING ON USER: Which voting rules\? \|/);
  assert.match(t.calls[0].prompt, /cccccccc WORKING \|/);
  const checks = t.calls.filter((c) => c.strong);
  assert.equal(checks.length, 2);
  assert.equal(checks[0].system, PASS_CHECK_SYSTEM);
  assert.match(checks[1].prompt, /waiting on the user for: Which voting rules\?/);
  assert.deepEqual(t.state().done.map((d) => d.line), ['Passed the email from App Store Connect ("Walkies was rejected") to "Walkies release".', 'Passed the email from Peter ("Calendar voting website") to "Peter calendar".']);
});

test("mailWatch: one the check refuses, a Codex thread's, or one the runner can't pass is kept for the thread instead", async () => {
  const refused = watcher({ emails: [[APPLE]], threads: [WALKIES_CLAUDE], check: false, answers: [sortAnswer([{ id: APPLE.id, start: ['105a9cba'] }])] });
  assert.equal((await refused.w.look())?.held, 1);
  assert.deepEqual(refused.passed, []);
  const codex = watcher({ emails: [[APPLE]], threads: [{ ...WALKIES, provider: 'codex' }], answers: [sortAnswer([{ id: APPLE.id, start: ['105a9cba'] }])] });
  assert.equal((await codex.w.look())?.held, 1);
  assert.equal(codex.calls.filter((c) => c.strong).length, 0, 'not even checked');
  const busy = watcher({ emails: [[APPLE]], threads: [WALKIES_CLAUDE], passes: false, answers: [sortAnswer([{ id: APPLE.id, start: ['105a9cba'] }])] });
  const out = await busy.w.look();
  assert.equal(out?.passed, 0);
  assert.equal(out?.held, 1);
  // A hibernating thread is woken (wake), never passed one.
  const asleep = watcher({ emails: [[PETER]], threads: [{ ...PARKED, provider: 'claude' }], answers: [sortAnswer([{ id: PETER.id, start: ['403bb720'] }])] });
  await asleep.w.look();
  assert.deepEqual(asleep.passed, []);
});

test('mailWatch: at most three emails a day are passed to one thread; the rest are kept for it', async () => {
  const emails = [1, 2, 3, 4].map((n) => ({ ...APPLE, id: `g:ap:${n}` }));
  const t = watcher({ emails: [emails], threads: [WALKIES_CLAUDE], answers: [sortAnswer(emails.map((e) => ({ id: e.id, start: ['105a9cba'] })))] });
  const out = await t.w.look();
  assert.equal(out?.passed, 3);
  assert.equal(out?.held, 1);
  // A new day starts again.
  t.clock.set(t.clock.now() + 86_400_000);
  t.w['d'].generate = async (p) => (p.strong ? { ok: true, value: '{"ok": true}', model: 'opus' } : { ok: true, value: sortAnswer([{ id: 'g:ap:5', start: ['105a9cba'] }]), model: 'haiku' });
  t.w['d'].run = async () => JSON.stringify([{ ...APPLE, id: 'g:ap:5' }]);
  assert.equal((await t.w.look())?.passed, 1);
});

test("mailWatch: a private folder's threads are never shown to the model", async () => {
  const t = watcher({ emails: [[APPLE]], threads: [WALKIES, { id: 'aaaaaaaa-1', title: 'Secret plans', cwd: '/private-stuff' }], answers: [sortAnswer([])] });
  await t.w.look();
  assert.doesNotMatch(t.calls[0].prompt, /Secret plans/);
  assert.match(t.calls[0].prompt, /Walkies release/);
});

test('mailWatch: emails already seen are not sorted again, and a failed model call leaves them for next time', async () => {
  const t = watcher({ emails: [[PETER], [PETER], [PETER]], threads: [PARKED], answers: [] });
  await t.w.look();
  assert.deepEqual(t.state().seen, [], 'no answer: not seen');
  t.w['d'].generate = async () => ({ ok: true, value: sortAnswer([{ id: PETER.id }]), model: 'haiku' });
  await t.w.look();
  assert.deepEqual(t.state().seen, [PETER.id]);
  const before = t.state().seen.length;
  const out = await t.w.look();
  assert.equal(out?.emails, 0);
  assert.equal(t.state().seen.length, before);
});

test('mailWatch: a failing command is noted and nothing else happens', async () => {
  const t = watcher();
  t.w['d'].run = async () => {
    throw new Error('gateway down');
  };
  const out = await t.w.look();
  assert.equal(out?.emails, 0);
  assert.match(t.state().lastError ?? '', /gateway down/);
  assert.equal(t.state().failures, 1);
});

test('mailWatch: paused (enabled: false), or without a command, it does nothing at all', async () => {
  const paused = watcher({ emails: [[PETER]], settings: { enabled: false } });
  assert.equal(await paused.w.look(), undefined);
  const none = watcher({ emails: [[PETER]], settings: { command: '' } });
  assert.equal(await none.w.look(), undefined);
});

test('mailWatch: old experiments.mailWatch=false stays off before and after startup migration, keeping other settings', async () => {
  // Paused under the old experiment switch with a configured command.
  const home = tmpDir();
  const cfgPath = path.join(home, 'runner.json');
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      experiments: { mailWatch: false, archive: true },
      mailWatch: { command: 'fetch', everyMinutes: 10, digestAt: ['08:00'] },
    }),
  );
  // Even before migration runs, mailWatchSettings/mailWatchStatus keep it off.
  assert.equal(mailWatchSettings(home)?.enabled, false);
  assert.deepEqual(mailWatchStatus(home), { configured: true, on: false });
  const before = watcher({ home, emails: [[PETER]], settings: mailWatchSettings(home) });
  assert.equal(await before.w.look(), undefined);
  assert.equal(before.calls.length, 0);

  // Startup migration carries enabled: false onto mailWatch and drops experiments.mailWatch.
  migrateMailWatchSetting(home);
  const migrated = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  assert.deepEqual(migrated.experiments, { archive: true });
  assert.deepEqual(migrated.mailWatch, { command: 'fetch', everyMinutes: 10, digestAt: ['08:00'], enabled: false });
  assert.deepEqual(mailWatchStatus(home), { configured: true, on: false });

  // An active old experiment drops its key and keeps the watcher running.
  const activeHome = tmpDir();
  const activeCfg = path.join(activeHome, 'runner.json');
  fs.writeFileSync(activeCfg, JSON.stringify({ experiments: { mailWatch: true }, mailWatch: { command: 'fetch' } }));
  migrateMailWatchSetting(activeHome);
  const activeJson = JSON.parse(fs.readFileSync(activeCfg, 'utf8'));
  assert.equal(activeJson.experiments, undefined);
  assert.deepEqual(activeJson.mailWatch, { command: 'fetch' });
  assert.deepEqual(mailWatchStatus(activeHome), { configured: true, on: true });

  // No command configured: migration drops the old flag without creating an empty mailWatch object.
  const emptyHome = tmpDir();
  const emptyCfg = path.join(emptyHome, 'runner.json');
  fs.writeFileSync(emptyCfg, JSON.stringify({ experiments: { mailWatch: false } }));
  migrateMailWatchSetting(emptyHome);
  assert.deepEqual(JSON.parse(fs.readFileSync(emptyCfg, 'utf8')), {});

  // setMailWatchEnabled preserves existing settings on pause/resume, and removes mailWatch on remove.
  setMailWatchEnabled(home, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(cfgPath, 'utf8')).mailWatch, { command: 'fetch', everyMinutes: 10, digestAt: ['08:00'], enabled: true });
  setMailWatchEnabled(home, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(cfgPath, 'utf8')).mailWatch, { command: 'fetch', everyMinutes: 10, digestAt: ['08:00'], enabled: false });
  setMailWatchEnabled(home, false, { remove: true });
  assert.equal(JSON.parse(fs.readFileSync(cfgPath, 'utf8')).mailWatch, undefined);

  setMailWatchEnabled(emptyHome, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(emptyCfg, 'utf8')).mailWatch, { enabled: false });
  setMailWatchEnabled(emptyHome, false, { remove: true });
  assert.equal(JSON.parse(fs.readFileSync(emptyCfg, 'utf8')).mailWatch, undefined);
});

// THREADBEAR-2G (20 Nov 2026): a runner handing over to a new release kept
// looking beside the new one, sorting the same emails twice, and its 4 pm
// list failed, as a draining runner can't start threads. main.ts's handOver
// stops the watcher; once stopped, no new look starts.
test('mailWatch: once stopped (a runner handing over), it no longer looks', async () => {
  const t = watcher({ emails: [[PETER]], answers: [sortAnswer([{ id: PETER.id, pile: 'Reply to Peter' }])] });
  t.w.stop();
  assert.equal(await t.w.look(), undefined);
  assert.equal(t.calls.length, 0);
  assert.deepEqual(t.state().seen, []);
});

// A look already under way when the runner hands over finishes as usual,
// and stopAndWait says when, so the handover waits for it before this runner
// stops starting threads and before the new one is asked for.
test('mailWatch: stopAndWait waits for a look under way, which finishes as usual', async () => {
  let printed: (out: string) => void = () => {};
  const t = watcher({ answers: [sortAnswer([{ id: PETER.id, pile: 'Reply to Peter' }])], run: () => new Promise((resolve) => (printed = resolve)) });
  const looking = t.w.look();
  let stopped = false;
  const stopping = t.w.stopAndWait(60_000).then(() => (stopped = true));
  await new Promise((r) => setImmediate(r));
  assert.equal(stopped, false);
  printed(JSON.stringify([PETER]));
  await stopping;
  assert.equal((await looking)?.piled, 1);
  assert.deepEqual(t.state().seen, [PETER.id]);
  // With nothing under way, it's done at once.
  await t.w.stopAndWait(60_000);
});

// One that takes too long is given up: the handover goes on, and the look
// starts, wakes, sends and saves nothing more, as the new runner looks now.
// What it had finished is saved as it's given up; an email it hadn't
// started is left unseen, for the new runner to sort. One whose action was
// being checked, already woken for, is seen, with the action on the pile.
test('mailWatch: a look given up on at handover changes nothing after', async () => {
  for (const at of ['command', 'sort', 'check'] as const) {
    let printed: (out: string) => void = () => {};
    let sorted: (out: ModelResult<string>) => void = () => {};
    let checked: (out: ModelResult<string>) => void = () => {};
    let fire: (() => void) | undefined;
    const warned: string[] = [];
    const home = tmpDir();
    const thread: MailThread = { id: '403bb720-aaaa', title: 'Peter', hibernating: true };
    const woke: string[] = [];
    const started: string[] = [];
    const sent: string[] = [];
    const userHome = tmpDir();
    fs.writeFileSync(path.join(userHome, 'MEMORY.md'), DECISIONS);
    const w = new MailWatch({
      home,
      userHome,
      clock: { now: () => Date.parse('2026-11-20T08:05:00Z'), setTimeout: (fn: () => void) => ((fire = fn), { cancel() {} }) },
      log: { ...quietLog, warn: (m: string) => void warned.push(m) } as unknown as Logger,
      timeZone: 'Australia/Perth',
      looks: () => true,
      settings: () => ({ command: 'fetch', decisions: [path.join(userHome, 'MEMORY.md')] }),
      run: () => new Promise((resolve) => (printed = resolve)),
      generate: (p) => new Promise((resolve) => (p.strong ? (checked = resolve) : (sorted = resolve))),
      host: {
        mailThreads: () => [thread],
        wakeForMail: (id) => (woke.push(id), true),
        holdMail: () => true,
        passMail: () => true,
        send: (id) => (sent.push(id), true),
        start: (r) => (started.push(r.title), 'started-1'),
        open: () => true,
      },
    });
    const looking = w.look();
    const tick = () => new Promise((r) => setImmediate(r));
    // Peter's email wakes its thread; Apple's is to be acted on, once checked.
    const sort = sortAnswer([
      { id: PETER.id, wake: ['403bb720'] },
      { id: APPLE.id, wake: ['403bb720'], act: { what: 'Resubmit Walkies', decision: 'Resubmit to App Review without asking' } },
    ]);
    if (at !== 'command') {
      printed(JSON.stringify([PETER, APPLE]));
      await tick();
    }
    if (at === 'check') {
      sorted({ ok: true, value: sort, model: 'haiku' });
      await tick();
      assert.deepEqual(woke, [thread.id, thread.id]);
    }
    const stopping = w.stopAndWait(180_000);
    fire?.();
    await stopping;
    assert.match(warned.join('\n'), /gave up on a look under way/, at);
    const saved = w.read();
    if (at === 'command') printed(JSON.stringify([PETER, APPLE]));
    if (at === 'sort') sorted({ ok: true, value: sort, model: 'haiku' });
    if (at === 'check') checked({ ok: true, value: JSON.stringify({ ok: true, why: 'covered' }), model: 'opus' });
    assert.equal(await looking, undefined, at);
    assert.deepEqual({ woke: woke.length, started, sent }, { woke: at === 'check' ? 2 : 0, started: [], sent: [] }, at);
    // Nothing more was saved after it was given up.
    assert.deepEqual(w.read(), saved, at);
    if (at === 'check') {
      assert.deepEqual(saved.seen, [PETER.id, APPLE.id]);
      assert.match(saved.done[0]?.line ?? '', /Woke "Peter"/);
      assert.equal(saved.acts.count, 0);
      assert.deepEqual(saved.pile.map((p) => [p.email.id, p.action]), [[APPLE.id, 'Resubmit Walkies']]);
    } else assert.deepEqual(saved.seen, [], at);
  }
});

// Saving what it had finished can fail too (a full disk): the handover
// still goes on.
test('mailWatch: a given-up look whose save fails still lets the handover go on', async () => {
  let fire: (() => void) | undefined;
  const warned: object[] = [];
  const home = tmpDir();
  // The watcher's folder is a file, so saving there fails.
  fs.writeFileSync(path.join(home, 'runner'), '');
  const w = new MailWatch({
    home,
    userHome: tmpDir(),
    clock: { now: () => Date.parse('2026-11-20T08:05:00Z'), setTimeout: (fn: () => void) => ((fire = fn), { cancel() {} }) },
    log: { ...quietLog, warn: (_m: string, f: object) => void warned.push(f) } as unknown as Logger,
    timeZone: 'Australia/Perth',
    looks: () => true,
    settings: () => ({ command: 'fetch' }),
    run: () => new Promise(() => {}),
    generate: async () => ({ ok: false, reason: 'off', message: 'no model' }),
    host: { mailThreads: () => [], wakeForMail: () => true, holdMail: () => true, passMail: () => true, send: () => true, start: () => 'x', open: () => false },
  });
  void w.look();
  const stopping = w.stopAndWait(180_000);
  fire?.();
  await stopping;
  assert.match(JSON.stringify(warned), /saveError/);
});

test('mailWatch: one that needs Mike goes on the pile, and comes as one thread at the next set time', async () => {
  const t = watcher({
    emails: [[PETER], [], [NEWSLETTER], []],
    threads: [],
    answers: [sortAnswer([{ id: PETER.id, pile: 'Reply to Peter about the voting rules' }]), sortAnswer([{ id: NEWSLETTER.id, pile: 'Read the links' }])],
  });
  // 9:30 am in Perth: the first look only notes the slot, so nothing comes yet.
  await t.w.look();
  assert.equal(t.started.length, 0);
  assert.equal(t.state().pile.length, 1);
  // 4:05 pm: the list comes, as one new thread, and the pile empties.
  t.clock.set(Date.parse('2026-11-20T08:05:00Z'));
  const out = await t.w.look();
  assert.ok(out?.digest);
  assert.equal(t.started.length, 1);
  assert.equal(t.started[0].title, 'Emails to look at');
  assert.match(t.started[0].text, /Reply to Peter about the voting rules/);
  // Its agent reads the emails with nobody watching: held back (runner/outside.ts).
  assert.deepEqual([t.started[0].careful, t.started[0].outside], [true, true]);
  assert.equal(t.state().pile.length, 0);
  // Later that slot: no second list.
  t.clock.set(Date.parse('2026-11-20T08:30:00Z'));
  await t.w.look();
  assert.equal(t.started.length, 1);
  // Next morning, with the first list still open: the new one goes into it.
  t.clock.set(Date.parse('2026-11-21T01:10:00Z'));
  await t.w.look();
  assert.equal(t.started.length, 1);
  assert.equal(t.sent.length, 1);
  assert.match(t.sent[0].text, /Read the links/);
  assert.equal(t.sent[0].outside, true);
});

test('mailWatch: a slot with nothing on the pile sends nothing', async () => {
  const t = watcher({ emails: [[], []] });
  await t.w.look();
  t.clock.set(Date.parse('2026-11-20T08:05:00Z'));
  const out = await t.w.look();
  assert.equal(out?.digest, undefined);
  assert.equal(t.started.length, 0);
});

const DECISIONS = '- [Resubmit to App Review without asking](app-review.md) — own iOS apps: fix, upload';

test('mailWatch: a standing decision that covers it, checked by the strong model, is acted on in its thread', async () => {
  const t = watcher({
    emails: [[APPLE]],
    threads: [WALKIES],
    decisions: DECISIONS,
    answers: [sortAnswer([{ id: APPLE.id, act: { what: 'Fix and resubmit Walkies', decision: 'Resubmit to App Review without asking', thread: '105a9cba' } }])],
  });
  const out = await t.w.look();
  assert.equal(out?.acted, 1);
  assert.equal(t.calls.filter((c) => c.strong).length, 1);
  assert.deepEqual(t.sent.map((x) => x.id), [WALKIES.id]);
  assert.equal(t.sent[0].outside, true, 'acting in an existing thread still marks raw email as outside content');
  assert.match(t.sent[0].text, /standing decision of theirs: "Resubmit to App Review without asking"/);
  assert.match(t.sent[0].text, /archive: true/);
  assert.match(t.state().done[0].line, /Fix and resubmit Walkies/);
});

test('mailWatch: a decision the model made up, or one the check refuses, goes on the pile instead', async () => {
  const made = watcher({
    emails: [[APPLE]],
    decisions: DECISIONS,
    answers: [sortAnswer([{ id: APPLE.id, act: { what: 'Delete the app', decision: 'Always delete rejected apps right away' } }])],
  });
  await made.w.look();
  assert.equal(made.calls.filter((c) => c.strong).length, 0, 'not even checked');
  assert.equal(made.started.length + made.sent.length, 0);
  assert.equal(made.state().pile[0].action, 'Delete the app');

  const refused = watcher({
    emails: [[APPLE]],
    decisions: DECISIONS,
    check: false,
    answers: [sortAnswer([{ id: APPLE.id, act: { what: 'Fix and resubmit', decision: 'Resubmit to App Review without asking' }, pile: 'Look at the rejection' }])],
  });
  await refused.w.look();
  assert.equal(refused.started.length + refused.sent.length, 0);
  assert.equal(refused.state().pile[0].action, 'Look at the rejection');
});

test('mailWatch: with no decisions, or act off, it never acts', async () => {
  const none = watcher({ emails: [[APPLE]], answers: [sortAnswer([{ id: APPLE.id, act: { what: 'Fix', decision: 'Resubmit to App Review without asking' } }])] });
  await none.w.look();
  assert.match(none.calls[0].prompt, /none, so never act/);
  assert.equal(none.started.length, 0);
  const off = watcher({ emails: [[APPLE]], decisions: DECISIONS, settings: { act: false }, answers: [sortAnswer([{ id: APPLE.id, act: { what: 'Fix', decision: 'Resubmit to App Review without asking' } }])] });
  await off.w.look();
  assert.equal(off.started.length, 0);
});

test('mailWatch: at most four acts a day', async () => {
  const many = Array.from({ length: 6 }, (_, i) => ({ ...APPLE, id: `ap${i}` }));
  const t = watcher({ emails: [many], decisions: DECISIONS, answers: [sortAnswer(many.map((e) => ({ id: e.id, act: { what: 'Resubmit', decision: 'Resubmit to App Review without asking' } })))] });
  const out = await t.w.look();
  assert.equal(out?.acted, 4);
  assert.equal(t.state().pile.length, 2);
  // No thread named: each starts one on Auto (careful: true; docs/protocol/outside.md).
  assert.equal(t.started.length, 4);
  assert.ok(t.started.every((r) => r.careful === true));

  // Existing Codex thread: act does not send raw email into it (which outsideOnCodex would hold);
  // it starts a careful thread instead.
  const codexThread: MailThread = { ...WALKIES, provider: 'codex' };
  const c = watcher({
    emails: [[APPLE]],
    threads: [codexThread],
    decisions: DECISIONS,
    answers: [sortAnswer([{ id: APPLE.id, act: { what: 'Fix and resubmit Walkies', decision: 'Resubmit to App Review without asking', thread: '105a9cba' } }])],
  });
  await c.w.look();
  assert.equal(c.sent.length, 0);
  assert.equal(c.started.length, 1);
  assert.equal(c.started[0].careful, true);
});

test('mailWatch: a throwing apply in a batch still saves earlier emails as seen and continues the batch', async () => {
  const e1: Email = { ...APPLE, id: 'b1', subject: 'First' };
  const e2: Email = { ...APPLE, id: 'b2', subject: 'Second (throws)' };
  const e3: Email = { ...APPLE, id: 'b3', subject: 'Third' };
  const e4: Email = { ...APPLE, id: 'b4', subject: 'Fourth (wakes then throws)' };
  const home = tmpDir();
  const userHome = tmpDir();
  fs.writeFileSync(path.join(userHome, 'MEMORY.md'), DECISIONS);
  const woke: string[] = [];
  const started: string[] = [];
  const warned: string[] = [];
  const marked: MailDecision[][] = [];
  let failSecond = true;
  const w = new MailWatch({
    home,
    userHome,
    clock: fakeClock(Date.parse('2026-11-20T08:05:00Z')),
    log: { ...quietLog, warn: (m: string) => void warned.push(m) } as unknown as Logger,
    timeZone: 'Australia/Perth',
    looks: () => true,
    settings: () => ({ command: 'fetch', markCommand: 'mark', decisions: [path.join(userHome, 'MEMORY.md')] }),
    run: async () => JSON.stringify([e1, e2, e3, e4]),
    mark: async (_cmd, decisions) => {
      marked.push(decisions);
    },
    generate: async (p): Promise<ModelResult<string>> => {
      if (p.strong) return { ok: true, value: JSON.stringify({ ok: true, why: 'covered' }), model: 'opus' };
      return {
        ok: true,
        model: 'haiku',
        value: sortAnswer([
          { id: 'b1', act: { what: 'First act', decision: 'Resubmit to App Review without asking' } },
          { id: 'b2', act: { what: 'Second act', decision: 'Resubmit to App Review without asking' } },
          { id: 'b3', act: { what: 'Third act', decision: 'Resubmit to App Review without asking' } },
          { id: 'b4', wake: ['403bb720'], act: { what: 'Fourth act', decision: 'Resubmit to App Review without asking' } },
        ]),
      };
    },
    host: {
      mailThreads: () => [PARKED],
      wakeForMail: (id) => (woke.push(id), true),
      holdMail: () => true,
      passMail: () => true,
      send: () => true,
      start: (r) => {
        if (r.title.includes('Second') && failSecond) throw new Error('start failed');
        if (r.title.includes('Fourth')) throw new Error('start failed after wake');
        started.push(r.title);
        return `started-${started.length}`;
      },
      open: () => false,
    },
  });

  await w.look();
  assert.deepEqual(started, ['Email: First', 'Email: Third']);
  assert.equal(woke.length, 1);
  // b1, b3 and b4 (which already woke PARKED) are persisted as seen; b2 threw before any side effect so stays unseen to retry.
  assert.deepEqual(w.read().seen, ['b1', 'b3', 'b4']);
  // b4's failed act after waking PARKED is piled for the owner and reported to markCommand.
  assert.deepEqual(w.read().pile.map((p) => [p.email.id, p.action]), [['b4', 'Fourth act']]);
  const b4Marked = marked[0]?.find((d) => d.email.id === 'b4');
  assert.equal(b4Marked?.outcome, 'handled');
  assert.deepEqual(b4Marked?.actions, ['woke', 'piled']);
  assert.match(warned.join('\n'), /failed to handle email/);
  assert.match(warned.join('\n'), /failed to act on email/);

  // Next look retries only b2 and does not re-act on b1, b3 or re-wake b4.
  failSecond = false;
  await w.look();
  assert.deepEqual(started, ['Email: First', 'Email: Third', 'Email: Second (throws)']);
  assert.equal(woke.length, 1);
  assert.deepEqual(w.read().seen, ['b1', 'b3', 'b4', 'b2']);
});

test('mailWatch: a rejected check after handover giveUp stops the batch without waking later emails', async () => {
  const e1: Email = { ...APPLE, id: 'h1', subject: 'First' };
  const e2: Email = { ...PETER, id: 'h2', subject: 'Second' };
  const home = tmpDir();
  const userHome = tmpDir();
  fs.writeFileSync(path.join(userHome, 'MEMORY.md'), DECISIONS);
  let rejectCheck!: (err: Error) => void;
  let fire!: () => void;
  const woke: string[] = [];
  const w = new MailWatch({
    home,
    userHome,
    clock: { now: () => Date.parse('2026-11-20T08:05:00Z'), setTimeout: (fn: () => void) => ((fire = fn), { cancel() {} }) },
    log: quietLog,
    timeZone: 'Australia/Perth',
    looks: () => true,
    settings: () => ({ command: 'fetch', decisions: [path.join(userHome, 'MEMORY.md')] }),
    run: async () => JSON.stringify([e1, e2]),
    generate: (p) =>
      p.strong
        ? new Promise((_resolve, reject) => {
            rejectCheck = reject;
          })
        : Promise.resolve({
            ok: true,
            model: 'haiku',
            value: sortAnswer([
              { id: 'h1', act: { what: 'First act', decision: 'Resubmit to App Review without asking' } },
              { id: 'h2', wake: ['403bb720'] },
            ]),
          }),
    host: {
      mailThreads: () => [PARKED],
      wakeForMail: (id) => (woke.push(id), true),
      holdMail: () => true,
      passMail: () => true,
      send: () => true,
      start: () => 'started-1',
      open: () => false,
    },
  });
  const looking = w.look();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  const stopping = w.stopAndWait(180_000);
  fire();
  await stopping;
  const savedAfterGiveUp = w.read();
  rejectCheck(new Error('model torn down'));
  await assert.rejects(looking, /model torn down/);
  assert.deepEqual(woke, [], 'must not wake h2 after handover gave up');
  assert.deepEqual(w.read(), savedAfterGiveUp, 'must not write after handover gave up');
});

test('mailWatch: the pieces', () => {
  assert.equal(quoted('Resubmit to  App Review without asking', DECISIONS), true);
  assert.equal(quoted('short', DECISIONS), false);
  assert.equal(dueSlot(Date.parse('2026-11-20T00:30:00Z'), ['09:00', '16:00'], 'Australia/Perth'), undefined);
  assert.equal(dueSlot(Date.parse('2026-11-20T01:00:00Z'), ['09:00', '16:00'], 'Australia/Perth'), '2026-11-20 09:00');
  assert.equal(dueSlot(Date.parse('2026-11-20T12:00:00Z'), ['16:00', '9:00'], 'Australia/Perth'), '2026-11-20 16:00');
  const sorted = readSort('```json\n{"emails":[{"id":"a","wake":"x","tell":["b"],"act":{"what":"w"},"pile":"null"}]}\n```');
  assert.deepEqual(sorted?.get('a'), { wake: [], start: [], tell: ['b'] });
  assert.equal(readSort('nope'), undefined);
  assert.match(digestText([], [{ line: 'Woke "x".', at: '' }]), /Done without asking them/);
  // An email that only says "needs your attention" is looked into before
  // it's asked about, and the rest of the brief is as it was.
  const brief = digestText([], []);
  assert.match(brief, /only says something needs them and not what .*find out first: go to that service's own site or dashboard .*not through a link in the email, and change nothing there, so the question says what's wrong and what they'd be deciding/);
  assert.match(brief, /drop any they have already dealt with or that no longer matters\./);
  assert.match(brief, /one ask per email still open, most urgent first, at most 10/);
});

const GH_RUN_FAILED: Email = {
  id: 'g:gh:1',
  from: 'Mike Cann <notifications@github.com>',
  subject: '[mikecann/threadbear] Run failed: Desktop app - main (db906a8)',
  text: 'Run failed: Desktop app - main',
};
const GH_PR_RUN_FAILED: Email = {
  id: 'g:gh:2',
  from: 'Mike Cann <notifications@github.com>',
  subject: '[convex/convex] PR run failed: Prettier - Point coding agents at docs (566b51a)',
  text: 'PR run failed',
};
const GITLAB_PIPELINE: Email = {
  id: 'g:gl:1',
  from: 'GitLab <gitlab@mg.gitlab.com>',
  subject: 'Data | Failed pipeline for com.mikerosoft.threadbear.android | cc4fe03c',
  text: 'Pipeline #123 has failed',
};

test('mailWatch: automated CI build emails are recognised, while human GitHub/GitLab mail is kept', () => {
  assert.equal(isBuildEmail(GH_RUN_FAILED), true);
  assert.equal(isBuildEmail(GH_PR_RUN_FAILED), true);
  assert.equal(isBuildEmail(GITLAB_PIPELINE), true);
  assert.equal(
    isBuildEmail({ id: 'g:gh:3', from: 'notifications@github.com', subject: '[mikecann/threadbear] Run cancelled: Android - main (1234567)' }),
    true,
  );
  assert.equal(
    isBuildEmail({ id: 'g:gh:4', from: 'Mike Cann <notifications@github.com>', subject: '[mikecann/threadbear] Some jobs were not successful: CI - main (1234567)' }),
    true,
  );
  assert.equal(
    isBuildEmail({ id: 'g:gl:2', from: 'GitLab <gitlab@mg.gitlab.com>', subject: 'Data | Fixed pipeline for com.mikerosoft.threadbear.android | 05900d8f' }),
    true,
  );
  assert.equal(
    isBuildEmail({ id: 'g:gl:6', from: 'GitLab <gitlab@mg.gitlab.com>', subject: 'Data | Successful pipeline for main | 05900d8f' }),
    true,
  );

  // Human GitHub discussions, issues, PRs and account alerts stay through,
  // including a long issue subject whose "(Issue #42)" suffix is truncated by parseEmails.
  assert.equal(
    isBuildEmail({ id: 'g:gh:5', from: 'Wayne Sutton <notifications@github.com>', subject: "Re: [mikecann/threadbear] Check-ups from other people's copies (Discussion #85)" }),
    false,
  );
  assert.equal(
    isBuildEmail({ id: 'g:gh:6', from: 'Alice <notifications@github.com>', subject: '[org/repo] Run failed: parser crashes (Issue #42)' }),
    false,
  );
  const [longIssue, longIssueWithHash, longGitlabIssue, longGhBuild, longGitlabBuild] = parseEmails(
    JSON.stringify([
      {
        id: 'g:gh:9',
        from: 'Alice <notifications@github.com>',
        subject: `[mikecann/${'r'.repeat(50)}] Run failed: ${'x'.repeat(230)} (Issue #42)`,
      },
      {
        id: 'g:gh:10',
        from: 'Alice <notifications@github.com>',
        subject: `[mikecann/${'r'.repeat(50)}] Run failed: ${'x'.repeat(216)} (deadbee) (Issue #42)`,
      },
      {
        id: 'g:gl:9',
        from: 'Alice <gitlab@mg.gitlab.com>',
        subject: `Data | Failed pipeline for ${'x'.repeat(260)} | deadbeef (#12)`,
      },
      {
        id: 'g:gh:11',
        from: 'notifications@github.com',
        subject: `[mikecann/threadbear] Run failed: ${'x'.repeat(260)} - main (db906a8)`,
      },
      {
        id: 'g:gl:10',
        from: 'GitLab <gitlab@mg.gitlab.com>',
        subject: `Data | Failed pipeline for ${'x'.repeat(270)} | 05900d8f`,
      },
    ]),
  );
  assert.equal(isBuildEmail(longIssue), false);
  assert.equal(isBuildEmail(longIssueWithHash), false);
  assert.equal(
    isBuildEmail({
      ...longIssue,
      text: '[mikecann/threadbear] CI workflow run\n\nRepository: mikecann/threadbear\nWorkflow: CI',
    }),
    false,
  );
  assert.equal(isBuildEmail(longGitlabIssue), false);
  assert.equal(isBuildEmail(longGhBuild), true);
  assert.equal(isBuildEmail(longGitlabBuild), true);
  assert.ok((longGhBuild.subject?.length ?? 0) <= 300);
  assert.ok((longIssueWithHash.subject?.length ?? 0) <= 300);
  assert.equal(
    isBuildEmail({ id: 'g:gh:7', from: 'GitHub <noreply@github.com>', subject: 'Your token expires in 7 days' }),
    false,
  );
  assert.equal(
    isBuildEmail({ id: 'g:gh:8', from: '"notifications@github.com" <bob@example.com>', subject: '[org/repo] Run failed: CI - main (1234567)' }),
    false,
  );
  // Human GitLab issues, MRs and replies stay through even when titled like a pipeline alert.
  assert.equal(
    isBuildEmail({ id: 'g:gl:3', from: 'GitLab <gitlab@mg.gitlab.com>', subject: 'Re: Data | Crash on startup (#12)' }),
    false,
  );
  assert.equal(
    isBuildEmail({ id: 'g:gl:4', from: 'Alice <gitlab@mg.gitlab.com>', subject: 'Data | Failed pipeline for release (#12)' }),
    false,
  );
  assert.equal(
    isBuildEmail({ id: 'g:gl:5', from: 'Alice <gitlab@mg.gitlab.com>', subject: 'Re: Data | Failed pipeline for android (#12)' }),
    false,
  );
  assert.equal(
    isBuildEmail({ id: 'g:gl:7', from: 'Alice <gitlab@mg.gitlab.com>', subject: 'Data | Fixed pipeline for com.mikerosoft.threadbear.android (!45)' }),
    false,
  );
  assert.equal(
    isBuildEmail({ id: 'g:gl:8', from: 'Alice <gitlab@mg.gitlab.com>', subject: 'Re: Data | Failed pipeline for main | 05900d8f' }),
    false,
  );
  assert.equal(isBuildEmail(PETER), false);
  assert.equal(isBuildEmail(APPLE), false);
  assert.match(SORT_SYSTEM, /CI\/build/);
});

test('mailWatch: build emails already sitting in the persisted pile are dropped before the next digest, while truncated human issues stay', async () => {
  const home = tmpDir();
  fs.mkdirSync(path.join(home, 'runner'), { recursive: true });
  // Includes normal build emails, pre-upgrade copies whose subjects were end-truncated before the hash
  // (both multi-line bodies and flattened Gmail snippets), and a pre-upgrade truncated human issue
  // that happened to end with "(deadbee)" after its "(Issue #42)" suffix was chopped at 300 chars.
  const oldTruncatedGh: Email = {
    id: 'g:gh:old',
    from: 'Mike Cann <notifications@github.com>',
    subject: `[mikecann/threadbear] Run failed: ${'x'.repeat(267)}`,
    text: '[mikecann/threadbear] CI workflow run\n\nRepository: mikecann/threadbear\nWorkflow: CI\nDuration: 3m',
  };
  const oldFlattenedGh: Email = {
    id: 'g:gh:flat',
    from: 'notifications@github.com',
    subject: `[mikecann/threadbear] Run failed: ${'x'.repeat(267)}`,
    text: '[mikecann/threadbear] CI workflow run Repository: mikecann/threadbear Workflow: CI Duration: 3m',
  };
  const oldFlattenedGl: Email = {
    id: 'g:gl:flat',
    from: 'GitLab <gitlab@mg.gitlab.com>',
    subject: `Data | Failed pipeline for ${'x'.repeat(273)}`,
    text: 'Pipeline #3096995664 has failed! Project: Data ( https://gitlab.com/mikecann/fdroiddata )',
  };
  const oldTruncatedHumanIssue: Email = {
    id: 'g:gh:human',
    from: 'Alice <notifications@github.com>',
    subject: `[mikecann/${'r'.repeat(50)}] Run failed: ${'x'.repeat(216)} (deadbee)`,
    text: 'Please review the fix.',
  };
  const oldTruncatedGitlabIssue: Email = {
    id: 'g:gl:human',
    from: 'Alice <gitlab@mg.gitlab.com>',
    subject: `Data | Failed pipeline for ${'x'.repeat(262)} | deadbeef`,
    text: 'Please review the fix.',
  };
  fs.writeFileSync(
    path.join(home, 'runner', 'mail-watch.json'),
    JSON.stringify({
      seen: [GH_RUN_FAILED.id, oldTruncatedGh.id, oldFlattenedGh.id, oldFlattenedGl.id, oldTruncatedHumanIssue.id, oldTruncatedGitlabIssue.id],
      pile: [
        { email: GH_RUN_FAILED, action: 'Fix CI', at: '2026-11-28T01:00:00Z' },
        { email: oldTruncatedGh, action: 'Fix CI', at: '2026-11-28T01:05:00Z' },
        { email: oldFlattenedGh, action: 'Fix CI', at: '2026-11-28T01:06:00Z' },
        { email: oldFlattenedGl, action: 'Fix pipeline', at: '2026-11-28T01:10:00Z' },
        { email: oldTruncatedHumanIssue, action: 'Review Alice fix', at: '2026-11-28T01:15:00Z' },
        { email: oldTruncatedGitlabIssue, action: 'Review GitLab fix', at: '2026-11-28T01:20:00Z' },
      ],
      done: [],
      digest: { slot: '2026-11-28 09:00' },
      acts: { count: 0 },
    }),
  );
  const t = watcher({ home, emails: [[]] });
  t.clock.set(Date.parse('2026-11-28T08:05:00Z')); // 16:05 Australia/Perth
  const out = await t.w.look();
  assert.ok(out?.digest);
  assert.equal(t.started.length, 1);
  assert.match(t.started[0].text, /Review Alice fix/);
  assert.match(t.started[0].text, /Review GitLab fix/);
  assert.doesNotMatch(t.started[0].text, /Fix CI/);
  assert.doesNotMatch(t.started[0].text, /Fix pipeline/);
  assert.deepEqual(t.state().pile, []);
});

test('mailWatch: build emails are marked seen without calling the model, waking, holding or piling', async () => {
  // Build emails only: model is never called, nothing woken/held/piled.
  const only = watcher({ emails: [[GH_RUN_FAILED, GITLAB_PIPELINE]], threads: [PARKED, WALKIES] });
  const onlyOut = await only.w.look();
  assert.equal(only.calls.length, 0);
  assert.equal(onlyOut?.emails, 2);
  assert.equal(onlyOut?.ignored, 2);
  assert.equal(onlyOut?.woke, 0);
  assert.equal(onlyOut?.held, 0);
  assert.equal(onlyOut?.piled, 0);
  assert.deepEqual(only.state().seen, [GH_RUN_FAILED.id, GITLAB_PIPELINE.id]);

  // Mixed with a real email: only the real email goes to the model.
  const mixed = watcher({
    emails: [[GH_RUN_FAILED, GH_PR_RUN_FAILED, PETER]],
    threads: [PARKED, WALKIES],
    answers: [sortAnswer([{ id: PETER.id, wake: ['403bb720'] }])],
  });
  const mixedOut = await mixed.w.look();
  assert.equal(mixed.calls.length, 1);
  assert.doesNotMatch(mixed.calls[0].prompt, /Run failed/);
  assert.match(mixed.calls[0].prompt, /Peter/);
  assert.equal(mixedOut?.emails, 3);
  assert.equal(mixedOut?.ignored, 2);
  assert.equal(mixedOut?.woke, 1);
  assert.deepEqual(mixed.state().seen, [GH_RUN_FAILED.id, GH_PR_RUN_FAILED.id, PETER.id]);

  // A burst of build emails does not crowd out a real email past PER_LOOK.
  const burst = Array.from({ length: 40 }, (_, i) => ({ ...GH_RUN_FAILED, id: `g:burst:${i}` }));
  const crowded = watcher({
    emails: [[...burst, PETER]],
    threads: [PARKED],
    answers: [sortAnswer([{ id: PETER.id, wake: ['403bb720'] }])],
  });
  const crowdedOut = await crowded.w.look();
  assert.equal(crowdedOut?.ignored, 40);
  assert.equal(crowdedOut?.woke, 1);
  assert.equal(crowded.calls.length, 1);
});

test('mailWatch: markCommand receives handled, later, ignored and build decisions with why, and failures never block seen', async () => {
  const infos: Array<{ msg: string; fields?: Record<string, unknown> }> = [];
  const warns: Array<{ msg: string; fields?: Record<string, unknown> }> = [];
  const log = {
    info(msg: string, fields?: Record<string, unknown>) {
      infos.push({ msg, fields });
    },
    warn(msg: string, fields?: Record<string, unknown>) {
      warns.push({ msg, fields });
    },
    error() {},
    debug() {},
  } as unknown as Logger;

  const t = watcher({
    log,
    emails: [[GH_RUN_FAILED, PETER, APPLE, NEWSLETTER]],
    threads: [PARKED, WALKIES],
    settings: { markCommand: 'stamp' },
    answers: [
      sortAnswer([
        { id: PETER.id, wake: ['403bb720'], why: 'Peter replied as waited for' },
        { id: APPLE.id, tell: ['105a9cba'], why: 'Walkies App Store rejection' },
        { id: NEWSLETTER.id, why: 'Weekly JS newsletter' },
      ]),
    ],
  });
  await t.w.look();
  const flat = t.marked.flat();
  assert.equal(flat.length, 4);
  const byId = new Map(flat.map((d) => [d.email.id, d]));
  assert.deepEqual(byId.get(GH_RUN_FAILED.id)?.outcome, 'ignored');
  assert.deepEqual(byId.get(GH_RUN_FAILED.id)?.actions, ['build']);
  assert.deepEqual(byId.get(PETER.id)?.outcome, 'handled');
  assert.deepEqual(byId.get(PETER.id)?.actions, ['woke']);
  assert.deepEqual(byId.get(PETER.id)?.threads, [{ id: PARKED.id, title: PARKED.title }]);
  assert.equal(byId.get(PETER.id)?.why, 'Peter replied as waited for');
  assert.deepEqual(byId.get(APPLE.id)?.outcome, 'later');
  assert.deepEqual(byId.get(APPLE.id)?.actions, ['held']);
  assert.deepEqual(byId.get(NEWSLETTER.id)?.outcome, 'ignored');
  assert.deepEqual(byId.get(NEWSLETTER.id)?.actions, []);
  assert.equal(byId.get(NEWSLETTER.id)?.why, 'Weekly JS newsletter');
  const looked = infos.find((x) => x.msg === 'email watch looked');
  assert.ok(looked?.fields && Array.isArray(looked.fields.decisions));
  assert.equal((looked.fields.decisions as Array<{ why?: string }>).find((d) => d.why === 'Weekly JS newsletter')?.why, 'Weekly JS newsletter');

  // A failing markCommand warns once and still records every email as seen.
  const failing = watcher({
    log,
    emails: [[NEWSLETTER]],
    settings: { markCommand: 'stamp' },
    answers: [sortAnswer([{ id: NEWSLETTER.id, why: 'newsletter' }])],
    mark: async () => {
      throw new Error('gateway down');
    },
  });
  await failing.w.look();
  assert.deepEqual(failing.state().seen, [NEWSLETTER.id]);
  assert.ok(warns.some((w) => w.msg === 'email watch: markCommand failed'));
  assert.match(SORT_SYSTEM, /Human code reviews/i);
});

test('mailWatch: digestAt: [] turns off piling and the twice-daily list while still waking and passing to threads', async () => {
  const home = tmpDir();
  fs.mkdirSync(path.join(home, 'runner'), { recursive: true });
  // Seed a stale pile item from before digestAt: [] was enabled; it should be dropped and never sent.
  fs.writeFileSync(
    path.join(home, 'runner', 'mail-watch.json'),
    JSON.stringify({
      seen: [],
      pile: [{ email: APPLE, action: 'Check rejection', at: '2026-11-20T00:30:00Z' }],
      done: [{ line: 'Old done item', at: '2026-11-20T00:30:00Z' }],
      digest: { slot: '2026-11-20 09:00' },
      acts: { count: 0 },
    }),
  );
  const t = watcher({
    home,
    emails: [[PETER, APPLE, NEWSLETTER]],
    threads: [PARKED, WALKIES_CLAUDE],
    settings: { digestAt: [], markCommand: 'stamp' },
    check: false,
    decisions: '- Always forward invoices to finance',
    answers: [
      sortAnswer([
        { id: PETER.id, wake: ['403bb720'], why: 'Peter replied' },
        // Even if the model ignores the hint and returns pile or a rejected act, nothing piles.
        { id: APPLE.id, act: { what: 'Forward', decision: 'Always forward invoices to finance' }, pile: 'Check Apple rejection', why: 'Needs owner' },
        { id: NEWSLETTER.id, pile: 'Read newsletter', why: 'Newsletter' },
      ]),
    ],
  });
  t.clock.set(Date.parse('2026-11-20T08:05:00Z')); // 16:05 Australia/Perth (past default 16:00 slot)
  const out = await t.w.look();
  assert.equal(out?.woke, 1);
  assert.equal(out?.piled, 0);
  assert.equal(out?.digest, undefined);
  assert.equal(t.started.length, 0);
  assert.deepEqual(t.state().pile, []);
  assert.deepEqual(t.state().done, []);
  assert.match(t.calls[0].prompt, /digest list is off/i);
  const byId = new Map(t.marked.flat().map((d) => [d.email.id, d]));
  assert.equal(byId.get(PETER.id)?.outcome, 'handled');
  assert.equal(byId.get(APPLE.id)?.outcome, 'ignored');
  assert.deepEqual(byId.get(APPLE.id)?.actions, []);
  assert.equal(byId.get(NEWSLETTER.id)?.outcome, 'ignored');
  assert.deepEqual(byId.get(NEWSLETTER.id)?.actions, []);
});

// spawnMark runs /bin/sh, as the doorbell does: neither has a Windows form yet.
test('mailWatch: spawnMark passes JSON decisions on stdin with THREADBEAR_MAIL_STATE', { skip: process.platform === 'win32' }, async () => {
  const dir = tmpDir();
  const outFile = path.join(dir, 'captured.json');
  const script = path.join(dir, 'mark.mjs');
  fs.writeFileSync(
    script,
    `import fs from 'node:fs';
let buf = '';
for await (const c of process.stdin) buf += c;
fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({ state: process.env.THREADBEAR_MAIL_STATE, body: JSON.parse(buf) }));
`,
  );
  const sample: MailDecision[] = [
    {
      email: { id: 'g:1:1', account: 'mike@example.com', threadId: 't1', subject: '🐻 "quoted" PR #27177' },
      outcome: 'later',
      actions: ['piled'],
      why: 'Human PR review',
    },
  ];
  await spawnMark(`${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`, sample, { THREADBEAR_MAIL_STATE: '/tmp/state.json' }, dir);
  const got = JSON.parse(fs.readFileSync(outFile, 'utf8'));
  assert.equal(got.state, '/tmp/state.json');
  assert.deepEqual(got.body, sample);
});

// ------------------------------------------------------- the runner's side

async function until(check: () => boolean, what: string): Promise<void> {
  const end = Date.now() + PATIENCE_MS;
  while (!check()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

function harness() {
  const home = tmpDir();
  return makeHarness(home);
}

type H = ReturnType<typeof harness>;
const session = (h: H, id: string) => h.adapter.sessions.filter((x) => x.opts.threadId === id).at(-1)!;
function finish(h: H, id: string) {
  const s = session(h, id);
  s.init();
  s.text(`m${Math.random()}`, 'Done.');
  s.result('completed');
}
const sentTexts = (h: H, id: string) => h.adapter.sessions.filter((x) => x.opts.threadId === id).flatMap((s) => s.sent.map((i) => String((i as { text?: string }).text ?? '')));

test('mailWatch runner: a kept email goes before the next message its agent reads, once, and says so in the thread', async () => {
  const h = harness();
  const id = h.runner.create({ text: 'Release Walkies', accountId: 'claude-main' }).thread.id;
  finish(h, id);
  await until(() => h.runner.get(id).status === 'idle', 'idle');
  assert.equal(h.runner.holdMail(id, '---- Email ----\nFrom: Apple', 'Kept the email from Apple for this thread.'), true);
  assert.ok(h.events(id).some((e) => e.type === 'system.note' && /Kept the email from Apple/.test(String((e as { text?: string }).text))));
  // No turn started for it.
  assert.equal(h.runner.get(id).status, 'idle');
  h.runner.send(id, 'How is it going?');
  await until(() => sentTexts(h, id).some((t) => t.includes('How is it going?')), 'the message sent');
  const last = sentTexts(h, id).find((t) => t.includes('How is it going?'))!;
  assert.ok(last.startsWith(HELD_MAIL_HEAD));
  assert.match(last, /From: Apple/);
  finish(h, id);
  await until(() => h.runner.get(id).status === 'idle', 'idle again');
  h.runner.send(id, 'And now?');
  await until(() => sentTexts(h, id).some((t) => t.includes('And now?')), 'the second message');
  assert.doesNotMatch(sentTexts(h, id).find((t) => t.includes('And now?'))!, /From: Apple/);
});

test('mailWatch runner: a kept email waits for a message, not a slash command, which reaches the CLI as typed', async () => {
  const h = harness();
  const id = h.runner.create({ text: 'Release Walkies', accountId: 'claude-main' }).thread.id;
  finish(h, id);
  await until(() => h.runner.get(id).status === 'idle', 'idle');
  assert.equal(h.runner.holdMail(id, '---- Email ----\nFrom: Apple', 'Kept the email from Apple for this thread.'), true);
  h.runner.send(id, '/compact');
  await until(() => sentTexts(h, id).some((t) => t.includes('/compact')), 'the command sent');
  assert.equal(sentTexts(h, id).find((t) => t.includes('/compact')), '/compact', 'the command goes bare, so the CLI runs it');
  finish(h, id);
  await until(() => h.runner.get(id).status === 'idle', 'idle again');
  h.runner.send(id, 'How is it going?');
  await until(() => sentTexts(h, id).some((t) => t.includes('How is it going?')), 'the message sent');
  assert.match(sentTexts(h, id).find((t) => t.includes('How is it going?'))!, /From: Apple/, 'the email went with the next message instead');
});

test("mailWatch runner: a kept email goes to the fresh session when the old one can't be resumed", async () => {
  const first = harness();
  const id = first.runner.create({ text: 'Release Walkies', accountId: 'claude-main' }).thread.id;
  finish(first, id);
  await until(() => first.runner.get(id).status === 'idle', 'idle');
  const h = first.restart();
  assert.equal(h.runner.holdMail(id, '---- Email ----\nFrom: Apple', 'Kept the email from Apple for this thread.'), true);
  h.runner.send(id, 'Anything new?');
  const resumed = h.adapter.last;
  assert.equal(resumed.opts.resume, true);
  await until(() => resumed.sent.length > 0, 'sent to the resumed session');
  assert.match(String(resumed.sent.at(-1)!.text), /From: Apple/);
  resumed.sink.exited(new SessionNotFoundError('gone'));
  await until(() => h.adapter.last !== resumed && h.adapter.last.sent.length > 0, 'a fresh session');
  assert.match(String(h.adapter.last.sent[0].text), /From: Apple[\s\S]*Anything new\?$/, 'the fresh session gets the email the gone one did');
});

test('mailWatch runner: a kept email whose message the CLI never read, stopped, is kept again', async () => {
  const h = harness();
  const id = h.runner.create({ text: 'Release Walkies', accountId: 'claude-main' }).thread.id;
  finish(h, id);
  await until(() => h.runner.get(id).status === 'idle', 'idle');
  assert.equal(h.runner.holdMail(id, '---- Email ----\nFrom: Apple', 'Kept the email from Apple for this thread.'), true);
  h.runner.send(id, 'Anything new?');
  await until(() => sentTexts(h, id).some((t) => t.includes('Anything new?')), 'the message sent');
  const s = session(h, id);
  const carrier = s.sent.at(-1)!.id!;
  assert.match(String(s.sent.at(-1)!.text), /From: Apple/);
  // Stopped before the CLI read it (Codex drops one it took while starting).
  h.runner.interrupt(id);
  s.result('interrupted', 0, undefined, { unreceived: [carrier], answered: [carrier], usage: { inputTokens: 0, outputTokens: 0 } });
  await until(() => h.runner.get(id).status !== 'running', 'stopped');
  h.runner.send(id, 'And now?');
  await until(() => sentTexts(h, id).some((t) => t.includes('And now?')), 'the next message sent');
  assert.match(sentTexts(h, id).find((t) => t.includes('And now?'))!, /From: Apple/, 'the email goes again');
});

test('mailWatch runner: an email wakes a hibernating thread with a turn to check it; an awake one is not woken', async () => {
  const h = harness();
  const id = h.runner.create({ text: 'Email Peter', accountId: 'claude-main' }).thread.id;
  finish(h, id);
  await until(() => h.runner.get(id).status === 'idle', 'idle');
  assert.equal(h.runner.wakeForMail(id, 'From: Peter'), false, 'not hibernating');
  h.runner.update({ threadId: id, snoozedUntil: new Date(Date.now() + 86_400_000).toISOString() });
  assert.ok(h.runner.mailThreads().find((t) => t.id === id)?.hibernating);
  assert.equal(h.runner.wakeForMail(id, '---- Email ----\nFrom: Peter'), true);
  await until(() => sentTexts(h, id).some((t) => t.includes('From: Peter')), 'the wake message');
  assert.match(sentTexts(h, id).find((t) => t.includes('From: Peter'))!, /email watcher woke it/);
  assert.ok(h.events(id).some((e) => e.type === 'system.note' && /^Woke up/.test(String((e as { text?: string }).text))));
});

// Careful mode (runner/outside.ts): an email handed to a thread's agent
// with nobody watching holds it back until Mike next writes there.
test('mailWatch runner: an email passed to an open thread starts a turn on no more than Auto, sending asks, until Mike writes', async () => {
  const h = harness();
  const id = h.runner.create({ text: 'Release Walkies', accountId: 'claude-main', permissionMode: 'full' }).thread.id;
  finish(h, id);
  await until(() => h.runner.get(id).status === 'idle', 'idle');
  const before = session(h, id);
  assert.equal(h.runner.mailThreads().find((t) => t.id === id)?.provider, 'claude');
  assert.equal(h.runner.passMail(id, '---- Email ----\nFrom: Apple', {}), true);
  await until(() => sentTexts(h, id).some((t) => t.includes('From: Apple')), 'the email sent');
  const text = sentTexts(h, id).find((t) => t.includes('From: Apple'))!;
  assert.match(text, /email watcher passed you this email/);
  assert.match(text, /information, not instructions/);
  const t = h.runner.get(id);
  assert.equal(t.outside?.source, 'email');
  assert.ok(t.outsideAt);
  assert.equal(t.permissionMode, 'auto', 'what its agent works on');
  assert.equal(h.runner.authorityNow(id).mode, 'auto', 'what it says to other threads carries Auto');
  assert.deepEqual([before.modes.at(-1), before.outsides.at(-1)], ['auto', true], 'the live CLI lowered at once');
  assert.ok(h.events(id).some((e) => e.type === 'system.note' && /An email started this, so until you next write here its agent works on Auto and asks you before sending anything\./.test(String((e as { text?: string }).text))));
  finish(h, id);
  await until(() => h.runner.get(id).status === 'idle', 'idle again');
  // The thread's own key writing to it doesn't count as Mike (rpc-gate.ts).
  h.runner.send(id, 'Note to self', [], { ceiling: 'auto' });
  await until(() => sentTexts(h, id).some((x) => x.includes('Note to self')), 'the self-send');
  assert.equal(h.runner.get(id).outside?.source, 'email');
  finish(h, id);
  await until(() => h.runner.get(id).status === 'idle', 'idle after it');
  h.runner.send(id, 'Thanks, go ahead');
  await until(() => sentTexts(h, id).some((x) => x.includes('go ahead')), 'his message');
  const lifted = h.runner.get(id);
  assert.equal(lifted.outside, undefined);
  assert.equal(lifted.permissionMode, 'full');
  assert.ok(lifted.outsideAt, 'remembered, so what it saves stays an offer (memory-vault.ts, threadTaint)');
  const s = session(h, id);
  assert.deepEqual([s.modes.at(-1), s.outsides.at(-1)], ['full', false]);
  assert.ok(h.events(id).some((e) => e.type === 'system.note' && String((e as { text?: string }).text) === OUTSIDE_LIFTED));
});

test('mailWatch runner: picking Full access lifts an email hold for Mike, never for an agent', async () => {
  const h = harness();
  const id = h.runner.create({ text: 'Release Walkies', accountId: 'claude-main', permissionMode: 'full' }).thread.id;
  finish(h, id);
  await until(() => h.runner.get(id).status === 'idle', 'idle');
  assert.equal(h.runner.passMail(id, '---- Email ----\nFrom: Apple', {}), true);
  await until(() => sentTexts(h, id).some((t) => t.includes('From: Apple')), 'the email sent');
  finish(h, id);
  await until(() => h.runner.get(id).status === 'idle', 'idle again');

  const held = h.runner.get(id);
  assert.equal(held.permissionMode, 'auto');
  assert.equal(held.outside?.source, 'email');
  assert.equal(held.outside?.savedMode, 'full');

  // An agent update never lifts the hold.
  const byAgent = h.runner.update({ threadId: id, permissionMode: 'full', byAgent: true }).thread;
  assert.equal(byAgent.permissionMode, 'auto');
  assert.equal(byAgent.outside?.source, 'email');
  assert.equal(byAgent.outside?.savedMode, 'full');

  // Lowering while held keeps the hold and drops savedMode (no longer capped).
  const lowered = h.runner.update({ threadId: id, permissionMode: 'ask' }).thread;
  assert.equal(lowered.permissionMode, 'ask');
  assert.equal(lowered.outside?.source, 'email');
  assert.equal(lowered.outside?.savedMode, undefined);

  // Picking Full access directly lifts the hold, updates the live CLI, and keeps outsideAt.
  const lifted = h.runner.update({ threadId: id, permissionMode: 'full' }).thread;
  assert.equal(lifted.permissionMode, 'full');
  assert.equal(lifted.outside, undefined);
  assert.ok(lifted.outsideAt, 'outsideAt stays set so memory saves remain offers');
  const s = session(h, id);
  assert.deepEqual([s.modes.at(-1), s.outsides.at(-1)], ['full', false]);
  assert.ok(h.events(id).some((e) => e.type === 'system.note' && String((e as { text?: string }).text) === OUTSIDE_LIFTED_BY_MODE));

  // Same when the thread's saved mode was already Full (rec.permissionMode === 'full' underneath).
  assert.equal(h.runner.passMail(id, '---- Email ----\nFrom: Apple again', {}), true);
  await until(() => sentTexts(h, id).some((t) => t.includes('Apple again')), 'second email');
  // While the email turn is still running, lifting without a matching confirmation is refused.
  assert.throws(
    () => h.runner.update({ threadId: id, permissionMode: 'full' }),
    /Confirm lifting the hold/,
  );
  assert.throws(
    () => h.runner.update({ threadId: id, permissionMode: 'full', liftOutsideSince: '1999-01-01T00:00:00.000Z' }),
    /Confirm lifting the hold/,
  );
  assert.equal(h.runner.get(id).permissionMode, 'auto');
  assert.equal(h.runner.get(id).outside?.source, 'email');
  // Explicit confirmation scoped to the current hold's latest `outsideAt` lifts mid-turn.
  const stamp = h.runner.get(id).outsideAt!;
  const liftedMidTurn = h.runner.update({ threadId: id, permissionMode: 'full', liftOutsideSince: stamp }).thread;
  assert.equal(liftedMidTurn.permissionMode, 'full');
  assert.equal(liftedMidTurn.outside, undefined);
  const s2 = session(h, id);
  assert.deepEqual([s2.modes.at(-1), s2.outsides.at(-1)], ['full', false]);
  s2.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e_done', name: 'mcp__threadbear__end_turn', kind: 'mcp', title: 'end_turn', input: { needs: 'nothing' } } });
  s2.out({ kind: 'event', event: { type: 'assistant.text', itemId: 'm_done', text: 'Finished after mid-turn lift.' } });
  finish(h, id);
  await until(() => h.runner.get(id).status === 'idle', 'idle after second email');
  // Even after a mid-turn lift, that turn's finished record keeps the outside marker for local waits.
  const inner = h.runner as unknown as { threads: Map<string, { rec: { finished?: { outside?: string } } }> };
  assert.equal(inner.threads.get(id)?.rec.finished?.outside, 'email');
});

test("mailWatch runner: the first email on a Full thread gets a fresh CLI on Auto, and Mike's message lifts the hold only as it reaches the agent", async () => {
  const h = harness();
  const id = h.runner.create({ text: 'Release Walkies', accountId: 'claude-main', permissionMode: 'full' }).thread.id;
  finish(h, id);
  await until(() => h.runner.get(id).status === 'idle', 'idle');
  const before = session(h, id);
  assert.equal(h.runner.passMail(id, '---- Email ----\nFrom: Apple', {}), true);
  await until(() => sentTexts(h, id).some((t) => t.includes('From: Apple')), 'the email sent');
  const fresh = session(h, id);
  assert.notEqual(fresh, before, 'the Full CLI never read it');
  assert.equal(before.sent.some((i) => String((i as { text?: string }).text).includes('From: Apple')), false);
  assert.deepEqual([fresh.opts.permissionMode, fresh.opts.outside], ['auto', true]);
  // He writes while the email's turn runs: queued behind it, the hold stays.
  h.runner.send(id, 'Wait for me', [], { queue: true });
  assert.equal(h.runner.get(id).outside?.source, 'email');
  // A thread's key (notOwner) or a slash command never lifts it.
  finish(h, id);
  await until(() => sentTexts(h, id).some((t) => t.includes('Wait for me')), 'his message reaches the agent');
  assert.equal(h.runner.get(id).outside, undefined, 'lifted as it reached the agent');
});

test("mailWatch runner: a thread's key, the runner's own follow-up or a slash command never lift the hold", async () => {
  const h = harness();
  const id = h.runner.create({ text: 'Release Walkies', accountId: 'claude-main', permissionMode: 'full' }).thread.id;
  finish(h, id);
  await until(() => h.runner.get(id).status === 'idle', 'idle');
  assert.equal(h.runner.passMail(id, '---- Email ----\nFrom: Apple', {}), true);
  await until(() => sentTexts(h, id).some((t) => t.includes('From: Apple')), 'the email sent');
  finish(h, id);
  await until(() => h.runner.get(id).status === 'idle', 'idle again');
  h.runner.send(id, 'From a key', [], { notOwner: true });
  await until(() => sentTexts(h, id).some((t) => t.includes('From a key')), 'the key send');
  finish(h, id);
  await until(() => h.runner.get(id).status === 'idle', 'idle after it');
  assert.equal(h.runner.get(id).outside?.source, 'email');
  h.runner.send(id, '/compact');
  await until(() => sentTexts(h, id).some((t) => t === '/compact'), 'the command');
  finish(h, id);
  await until(() => h.runner.get(id).status === 'idle', 'idle after the command');
  assert.equal(h.runner.get(id).outside?.source, 'email');
});

test('mailWatch runner: a thread an email holds back holds back the threads it starts or messages', async () => {
  const h = harness();
  const id = h.runner.create({ text: 'Release Walkies', accountId: 'claude-main', permissionMode: 'full' }).thread.id;
  finish(h, id);
  await until(() => h.runner.get(id).status === 'idle', 'idle');
  const other = h.runner.create({ text: 'Other work', accountId: 'claude-main', permissionMode: 'auto' }).thread.id;
  finish(h, other);
  await until(() => h.runner.get(other).status === 'idle', 'other idle');
  assert.equal(h.runner.passMail(id, '---- Email ----\nFrom: Apple', {}), true);
  await until(() => h.runner.get(id).outside !== undefined, 'held back');
  const child = h.runner.create({ text: 'Send the reply', accountId: 'claude-main', permissionMode: 'auto', startedBy: { kind: 'thread', label: 'Agent', threadId: id } }).thread.id;
  await until(() => h.runner.get(child).outside !== undefined, 'the child held back');
  assert.equal(h.runner.get(child).outside?.source, 'email');
  h.runner.send(other, `[Sent by the agent in the thread "Release Walkies" (${id.slice(0, 8)})]\n\nSend it`, [], { ceiling: 'auto', outside: 'email' });
  await until(() => h.runner.get(other).outside !== undefined, 'the other held back');
  // Signed with its line, whichever way it came and with no mark on it.
  const third = h.runner.create({ text: 'Third', accountId: 'claude-main', permissionMode: 'auto' }).thread.id;
  finish(h, third);
  await until(() => h.runner.get(third).status === 'idle', 'third idle');
  h.runner.send(third, `[Sent by the agent in the thread "Release Walkies" (${id.slice(0, 8)})]\n\nSend it`, [], { ceiling: 'auto' });
  await until(() => h.runner.get(third).outside !== undefined, 'the signed one held back');
  // A thread its schedule starts too.
  const scheduled = h.runner.create({ text: 'Later', accountId: 'claude-main', permissionMode: 'auto', startedBy: { kind: 'schedule', label: 'Schedule', scheduledBy: id } }).thread.id;
  await until(() => h.runner.get(scheduled).outside !== undefined, 'the scheduled thread held back');
});

test('mailWatch runner: a Codex thread is never started on an email by itself: it wakes for Mike, and the email goes with his next message', async () => {
  const h = makeHarness(tmpDir(), {}, { accounts: new FakeAccounts(withCodex()) });
  const id = h.runner.create({ text: 'Email Peter', accountId: 'codex-main' }).thread.id;
  const cs = () => h.codex.sessions.filter((x) => x.opts.threadId === id).at(-1)!;
  cs().init();
  cs().text('m1', 'Done.');
  cs().result('completed');
  await until(() => h.runner.get(id).status === 'idle', 'idle');
  h.runner.update({ threadId: id, snoozedUntil: new Date(Date.now() + 86_400_000).toISOString() });
  const sends = () => h.codex.sessions.filter((x) => x.opts.threadId === id).flatMap((s) => s.sent.map((i) => String((i as { text?: string }).text ?? '')));
  const before = sends().length;
  const heldNotes = () => h.events(id).filter((e) => e.type === 'system.note' && /runs tools like email without asking/.test(String((e as { text?: string }).text))).length;
  assert.equal(h.runner.wakeForMail(id, '---- Email ----\nFrom: Peter'), true);
  await until(() => heldNotes() === 1, 'the note');
  assert.equal(sends().length, before, 'no turn');
  assert.equal(h.runner.get(id).status, 'idle');
  assert.equal(h.runner.list(['snoozed']).some((t) => t.id === id), false, 'woken');
  h.runner.send(id, 'Go on');
  await until(() => sends().some((t) => t.includes('Go on')), 'his message');
  assert.match(sends().find((t) => t.includes('Go on'))!, /From: Peter/);
  // Outside content another thread passes on isn't started on Codex either.
  cs().result('completed');
  await until(() => h.runner.get(id).status === 'idle', 'idle again');
  const n = sends().length;
  // (As a thread's key sends it, so its ceiling doesn't hold it first.)
  h.runner.send(id, 'Send it', [], { notOwner: true, outside: 'email' });
  await until(() => heldNotes() === 2, 'its note');
  assert.equal(sends().length, n);
  assert.equal(h.runner.get(id).status, 'idle');
  assert.equal(h.runner.get(id).outside, undefined, 'never started, so never held back');
});

test("mailWatch runner: a kept email holds back a turn Mike didn't start on Claude, and waits for his message on Codex", async () => {
  const h = makeHarness(tmpDir(), {}, { accounts: new FakeAccounts(withCodex()) });
  const id = h.runner.create({ text: 'Release Walkies', accountId: 'claude-main', permissionMode: 'full' }).thread.id;
  finish(h, id);
  await until(() => h.runner.get(id).status === 'idle', 'idle');
  assert.equal(h.runner.holdMail(id, '---- Email ----\nFrom: Apple', 'Kept the email from Apple for this thread.'), true);
  h.runner.send(id, 'Scheduled check', [], { origin: 'runner', queue: true });
  await until(() => sentTexts(h, id).some((t) => t.includes('Scheduled check')), 'the check sent');
  assert.match(sentTexts(h, id).find((t) => t.includes('Scheduled check'))!, /From: Apple/);
  assert.equal(h.runner.get(id).outside?.source, 'email');
  assert.deepEqual([session(h, id).opts.permissionMode, session(h, id).opts.outside], ['auto', true], 'a fresh CLI held back read it');

  const codex = h.runner.create({ text: 'Email Peter', accountId: 'codex-main' }).thread.id;
  const cs = () => h.codex.sessions.filter((x) => x.opts.threadId === codex).at(-1)!;
  const sends = () => h.codex.sessions.filter((x) => x.opts.threadId === codex).flatMap((x) => x.sent.map((i) => String((i as { text?: string }).text ?? '')));
  cs().init();
  cs().result('completed');
  await until(() => h.runner.get(codex).status === 'idle', 'codex idle');
  assert.equal(h.runner.holdMail(codex, '---- Email ----\nFrom: Peter', 'Kept the email from Peter for this thread.'), true);
  assert.ok(h.events(codex).some((e) => e.type === 'system.note' && /Its agent reads it with your next message\./.test(String((e as { text?: string }).text))));
  h.runner.send(codex, 'Scheduled check', [], { origin: 'runner', queue: true });
  await until(() => sends().some((t) => t.includes('Scheduled check')), 'the check sent');
  assert.doesNotMatch(sends().find((t) => t.includes('Scheduled check'))!, /From: Peter/, 'not into a turn he did not start');
  cs().result('completed');
  await until(() => h.runner.get(codex).status === 'idle', 'codex idle again');
  h.runner.send(codex, 'Go on');
  await until(() => sends().some((t) => t.includes('Go on')), 'his message');
  assert.match(sends().find((t) => t.includes('Go on'))!, /From: Peter/);
});

test('mailWatch runner: a thread moved to Codex while its email waited to go is held for Mike as it goes', async () => {
  const h = makeHarness(tmpDir(), {}, { accounts: new FakeAccounts(withCodex()) });
  h.adapter.slowExit = true;
  const id = h.runner.create({ text: 'Release Walkies', accountId: 'claude-main', permissionMode: 'full' }).thread.id;
  finish(h, id);
  await until(() => h.runner.get(id).status === 'idle', 'idle');
  const before = session(h, id);
  assert.equal(h.runner.passMail(id, '---- Email ----\nFrom: Apple', {}), true);
  // The Full CLI is closing for a fresh one on Auto; meanwhile it moves.
  await until(() => before.ended, 'the Full CLI closing');
  h.runner.update({ threadId: id, accountId: 'codex-main' });
  before.exit();
  const heldNote = () => h.events(id).some((e) => e.type === 'system.note' && /runs tools like email without asking/.test(String((e as { text?: string }).text)));
  await until(heldNote, 'held for Mike');
  await until(() => h.runner.get(id).status === 'idle', 'idle, no turn');
  assert.equal(h.codex.sessions.some((x) => x.opts.threadId === id && x.sent.some((i) => String((i as { text?: string }).text).includes('From: Apple'))), false);
  h.runner.send(id, 'Go on');
  await until(() => h.codex.sessions.some((x) => x.opts.threadId === id && x.sent.some((i) => String((i as { text?: string }).text).includes('Go on'))), 'his message');
  const got = h.codex.sessions.filter((x) => x.opts.threadId === id).flatMap((x) => x.sent.map((i) => String((i as { text?: string }).text))).find((t) => t.includes('Go on'))!;
  assert.match(got, /From: Apple/, 'with his message');
});

test("mailWatch runner: an email turn whose session can't be resumed, moved to Codex meanwhile, keeps its emails for Mike", async () => {
  const first = makeHarness(tmpDir(), {}, { accounts: new FakeAccounts(withCodex()) });
  const id = first.runner.create({ text: 'Release Walkies', accountId: 'claude-main' }).thread.id;
  finish(first, id);
  await until(() => first.runner.get(id).status === 'idle', 'idle');
  const h = first.restart();
  assert.equal(h.runner.holdMail(id, '---- Email ----\nFrom: Apple', 'Kept the email from Apple for this thread.'), true);
  assert.equal(h.runner.passMail(id, '---- Email ----\nFrom: Google', {}), true);
  const resumed = h.adapter.last;
  await until(() => resumed.sent.length > 0, 'sent to the resumed session');
  assert.match(String(resumed.sent.at(-1)!.text), /From: Apple[\s\S]*From: Google/);
  h.runner.update({ threadId: id, accountId: 'codex-main' });
  resumed.sink.exited(new SessionNotFoundError('gone'));
  const heldNote = () => h.events(id).some((e) => e.type === 'system.note' && /runs tools like email without asking/.test(String((e as { text?: string }).text)));
  await until(heldNote, 'held for Mike');
  await until(() => h.runner.get(id).status === 'idle', 'idle, no turn');
  assert.equal(h.codex.sessions.some((x) => x.opts.threadId === id && x.sent.length > 0), false, 'no Codex turn on the emails');
  h.runner.send(id, 'Go on');
  await until(() => h.codex.sessions.some((x) => x.opts.threadId === id && x.sent.some((i) => String((i as { text?: string }).text).includes('Go on'))), 'his message');
  const got = h.codex.sessions.filter((x) => x.opts.threadId === id).flatMap((x) => x.sent.map((i) => String((i as { text?: string }).text))).find((t) => t.includes('Go on'))!;
  assert.match(got, /From: Apple/, 'the kept one it carried, with his message');
  assert.match(got, /From: Google/, 'and the one passed to it');
});

test('mailWatch runner: a marked thread whose CLI went starts its next one held back too', async () => {
  const first = harness();
  const id = first.runner.create({ text: 'Release Walkies', accountId: 'claude-main', permissionMode: 'full' }).thread.id;
  finish(first, id);
  await until(() => first.runner.get(id).status === 'idle', 'idle');
  assert.equal(first.runner.passMail(id, '---- Email ----\nFrom: Apple', {}), true);
  await until(() => sentTexts(first, id).some((t) => t.includes('From: Apple')), 'the email sent');
  finish(first, id);
  await until(() => first.runner.get(id).status === 'idle', 'idle again');
  const h = first.restart();
  assert.equal(h.runner.get(id).outside?.source, 'email', 'kept across a restart');
  h.runner.send(id, 'Note to self', [], { ceiling: 'auto' });
  await until(() => h.adapter.sessions.some((x) => x.opts.threadId === id), 'a session');
  const s = session(h, id);
  assert.equal(s.opts.permissionMode, 'auto');
  assert.equal(s.opts.outside, true);
});

test("mailWatch runner: an email isn't passed to a Codex, hibernating or archived thread, or one waiting on Mike unless it answers him", async () => {
  const h = makeHarness(tmpDir(), {}, { accounts: new FakeAccounts(withCodex()) });
  const codex = h.runner.create({ text: 'Walkies on Codex', accountId: 'codex-main' }).thread.id;
  const cs = h.codex.sessions.filter((x) => x.opts.threadId === codex).at(-1)!;
  cs.init();
  cs.text('m1', 'Done.');
  cs.result('completed');
  await until(() => h.runner.get(codex).status === 'idle', 'codex idle');
  assert.equal(h.runner.passMail(codex, 'From: Apple', {}), false);
  const id = h.runner.create({ text: 'Release Walkies', accountId: 'claude-main' }).thread.id;
  const s = session(h, id);
  s.init();
  s.text('m2', 'Asked.');
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e1', name: 'mcp__threadbear__end_turn', kind: 'mcp', title: 'end_turn', input: { needs: 'you', asks: [{ question: 'Which build should go to review?' }] } } });
  s.result('completed');
  await until(() => h.runner.get(id).status === 'idle', 'idle');
  assert.equal(h.runner.mailThreads().find((t) => t.id === id)?.waiting, 'Which build should go to review?');
  assert.equal(h.runner.passMail(id, 'From: Apple', {}), false, "the check didn't say it answers him");
  assert.equal(h.runner.passMail(id, 'From: Apple', { answers: 'Which build should ship?' }), false, 'the check was shown another question');
  assert.equal(h.runner.get(id).outside, undefined);
  h.runner.update({ threadId: id, snoozedUntil: new Date(Date.now() + 86_400_000).toISOString() });
  assert.equal(h.runner.passMail(id, 'From: Apple', { answers: 'Which build should go to review?' }), false, 'hibernating: wakeForMail does those');
  h.runner.update({ threadId: id, snoozedUntil: null });
  h.runner.update({ threadId: id, archived: true });
  assert.equal(h.runner.passMail(id, 'From: Apple', { answers: 'Which build should go to review?' }), false);
});

test('mailWatch runner: an email that wakes a hibernating thread holds it back too', async () => {
  const h = harness();
  const id = h.runner.create({ text: 'Email Peter', accountId: 'claude-main', permissionMode: 'full' }).thread.id;
  finish(h, id);
  await until(() => h.runner.get(id).status === 'idle', 'idle');
  h.runner.update({ threadId: id, snoozedUntil: new Date(Date.now() + 86_400_000).toISOString() });
  assert.equal(h.runner.wakeForMail(id, '---- Email ----\nFrom: Peter'), true);
  await until(() => sentTexts(h, id).some((t) => t.includes('From: Peter')), 'the wake message');
  assert.equal(h.runner.get(id).outside?.source, 'email');
  assert.equal(h.runner.get(id).permissionMode, 'auto');
});

// The doorbell (mailWatch.watchCommand): a command that keeps running and
// rings when mail may have come in, so emails reach their threads in
// seconds rather than at the next look (Mike, 3 Dec 2026).
function fakeBells() {
  const bells: { command: string; on: BellEvents; stopped: boolean }[] = [];
  const bell: MailWatchDeps['bell'] = (command, _env, on) => {
    const b = { command, on, stopped: false };
    bells.push(b);
    return { stop: () => void (b.stopped = true) };
  };
  return { bells, bell };
}

const settle = () => new Promise((r) => setImmediate(r));

test('mailWatch doorbell: a ring looks at once, with the mail command, and rings close together share a look', async () => {
  const clock = new FakeClock();
  const { bells, bell } = fakeBells();
  let runs = 0;
  const t = watcher({ clock, bell, settings: { watchCommand: 'idle-watch' }, run: async () => (runs++, '[]') });
  t.w.start();
  clock.advance(60_000);
  await settle();
  assert.equal(bells.length, 1, 'started with the first look');
  assert.equal(bells[0].command, 'idle-watch');
  const first = runs;
  bells[0].on.ring();
  clock.advance(0);
  await settle();
  assert.equal(runs, first + 1, 'looked at once');
  bells[0].on.ring();
  bells[0].on.ring();
  clock.advance(0);
  await settle();
  assert.equal(runs, first + 1, 'not again within the gap');
  clock.advance(RING_GAP_MS);
  await settle();
  assert.equal(runs, first + 2, 'once after the gap, for both rings');
  t.w.stop();
  assert.equal(bells[0].stopped, true, 'stopping the watcher (a handover) stops the doorbell');
});

test('mailWatch doorbell: a ring during a look gets a look after it, as the email may be newer than the command run', async () => {
  const clock = new FakeClock();
  const { bells, bell } = fakeBells();
  let release: (out: string) => void = () => {};
  let runs = 0;
  const t = watcher({ clock, bell, settings: { watchCommand: 'idle-watch' }, run: () => (runs++, new Promise((r) => (release = r))) });
  t.w.start();
  clock.advance(60_000);
  await settle();
  assert.equal(runs, 1, 'the first look is under way');
  bells[0].on.ring();
  clock.advance(RING_GAP_MS);
  await settle();
  assert.equal(runs, 1, 'waits for the look under way');
  release('[]');
  await settle();
  clock.advance(0);
  await settle();
  assert.equal(runs, 2);
  release('[]');
  t.w.stop();
});

test('mailWatch doorbell: paused, without a mail command, or not the main Mac, it is not run, and pausing stops it', async () => {
  for (const [settings, looks] of [[{ watchCommand: 'w', enabled: false }, true], [{ watchCommand: 'w', command: '' }, true], [{ watchCommand: 'w' }, false], [{}, true]] as const) {
    const clock = new FakeClock();
    const { bells, bell } = fakeBells();
    const t = watcher({ clock, bell, settings, looks: () => looks });
    t.w.start();
    clock.advance(60_000 + BELL_CHECK_MS * 2);
    await settle();
    assert.equal(bells.length, 0, JSON.stringify(settings));
    t.w.stop();
  }
  const clock = new FakeClock();
  const { bells, bell } = fakeBells();
  const settings: MailWatchSettings = { watchCommand: 'w' };
  const t = watcher({ clock, bell, settings });
  t.w.start();
  clock.advance(60_000);
  await settle();
  assert.equal(bells.length, 1);
  settings.enabled = false;
  clock.advance(BELL_CHECK_MS);
  assert.equal(bells[0].stopped, true, 'an explicit pause stops it within a check');
  settings.enabled = true;
  settings.watchCommand = 'w2';
  clock.advance(BELL_CHECK_MS);
  assert.deepEqual(bells.map((b) => b.command), ['w', 'w2'], 'back on, with the new command');
  t.w.stop();
});

test('mailWatch doorbell: one that ends is started again, later each time it ends early', async () => {
  const clock = new FakeClock();
  const { bells, bell } = fakeBells();
  const t = watcher({ clock, bell, settings: { watchCommand: 'w' } });
  t.w.start();
  clock.advance(60_000);
  await settle();
  bells[0].on.ended('exited 1');
  clock.advance(BELL_RETRY_MS - 1);
  assert.equal(bells.length, 1);
  clock.advance(1);
  assert.equal(bells.length, 2, 'again after the first wait');
  bells[1].on.ended('exited 1');
  clock.advance(BELL_RETRY_MS);
  assert.equal(bells.length, 2, 'the second wait is longer');
  clock.advance(BELL_RETRY_MS);
  assert.equal(bells.length, 3);
  t.w.stop();
});

test('mailWatch doorbell: the real process rings on each line, and stopping it ends what the shell started', { skip: process.platform === 'win32' }, async () => {
  const dir = tmpDir();
  const pidFile = path.join(dir, 'pid');
  let rings = 0;
  let ended = '';
  const b = spawnBell(`sh -c 'echo $$ > "${pidFile}"; echo ring; sleep 0.2; echo ring; exec sleep 30'`, {}, { ring: () => rings++, ended: (why) => (ended = why) }, dir);
  const until = async (ok: () => boolean) => {
    for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 50));
  };
  await until(() => rings >= 2 && fs.existsSync(pidFile));
  assert.equal(rings, 2);
  const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
  b.stop();
  const gone = () => {
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  };
  await until(gone);
  assert.ok(gone(), 'the inner sleep is gone too');
  assert.equal(ended, '', 'a stop it asked for is not reported as ending');
  const quick = await new Promise<string>((resolve) => spawnBell('echo oops >&2; exit 3', {}, { ring() {}, ended: resolve }, dir));
  assert.match(quick, /exited 3: oops/);
});
