// Which Claude logins are signed out and when each sign-in ends, from the
// CLI's own `claude auth status --json` (sign-in-state.ts), and what
// list_accounts says of them. Claude Code 2.1.325 ends a sign-in 28 days
// after it was made; claude-1 hit it on 14 Nov while list_accounts still
// showed it with room.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeClock } from '../../src/clock.ts';
import { nullLogger } from '../../src/log.ts';
import { ACCESS_OFF_HOLD_MS, ACCESS_OFF_TEXT, CHECK_MS, CODEX_TOKEN_SPENT_TEXT, ENDING_SOON_MS, REFUSALS_FILE, REFUSAL_HOLD_MS, SignInState, heldRefusals, parseAuthStatus, realExec, refusalHoldMs, signInWords, viewOf } from '../../src/sign-in-state.ts';
import { AUTH_TEXT } from '../../src/adapters/claude/normalize.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { backAt, loginOk, pickInPool, roomWord, standInFor } from '../../src/pools.ts';
import { readLoginProfile, readSettingsModel } from '../../src/accounts.ts';
import { pickAccount } from '../../src/usage.ts';
import type { Account } from '../../src/protocol.ts';

const NOW = Date.parse('2026-11-16T00:00:00.000Z');
const DAY = 24 * 3600_000;
const iso = (t: number) => new Date(t).toISOString();

const account = (id: string, extra: Partial<Account> = {}): Account => ({ id, provider: 'claude', title: `${id}@example.com`, configDir: `/tmp/${id}`, ...extra });

test('parses auth status: signed in with its end, signed out, and anything else', () => {
  assert.deepEqual(parseAuthStatus(JSON.stringify({ loggedIn: true, loginExpiresAt: '2026-12-10T08:22:36.854Z', email: 'x' })), { loggedIn: true, endsAt: Date.parse('2026-12-10T08:22:36.854Z') });
  assert.deepEqual(parseAuthStatus(JSON.stringify({ loggedIn: false, loginExpiresAt: null })), { loggedIn: false });
  // An older CLI with no end date.
  assert.deepEqual(parseAuthStatus(JSON.stringify({ loggedIn: true })), { loggedIn: true });
  assert.equal(parseAuthStatus('Not JSON'), undefined);
  assert.equal(parseAuthStatus(JSON.stringify({ email: 'x' })), undefined);
});

test('signed out when the CLI says so, once the end has passed (it still says loggedIn for hours), or after a refusal', () => {
  const r = (loggedIn: boolean, endsAt?: number) => ({ loggedIn, ...(endsAt !== undefined ? { endsAt } : {}), checkedAt: NOW });
  assert.deepEqual(viewOf(r(true, NOW + 9 * DAY), false, NOW), { loginEndsAt: iso(NOW + 9 * DAY) });
  assert.deepEqual(viewOf(r(false), false, NOW), { signedOut: true });
  // claude-2 on 16 Nov: loggedIn, its end 7 hours gone.
  assert.deepEqual(viewOf(r(true, NOW - 7 * 3600_000), false, NOW), { signedOut: true, loginEndsAt: iso(NOW - 7 * 3600_000) });
  assert.deepEqual(viewOf(r(true, NOW + DAY), true, NOW), { signedOut: true, loginEndsAt: iso(NOW + DAY) });
  assert.deepEqual(viewOf(undefined, false, NOW), {});
});

test('asks each Claude login in its own environment, tells listeners of a change, and asks again on a timer', async () => {
  const clock = new FakeClock(NOW);
  const answers: Record<string, object> = {
    'claude-main': { loggedIn: true, loginExpiresAt: iso(NOW + 2 * DAY) },
    'claude-1': { loggedIn: false, loginExpiresAt: null },
  };
  const asked: string[] = [];
  const accounts = [account('claude-main'), account('claude-1'), { ...account('codex-main'), provider: 'codex' as const }];
  const state = new SignInState({
    claudePath: '/bin/claude',
    accounts: () => accounts,
    env: (a) => ({ WHO: a.id }),
    clock,
    log: nullLogger,
    exec: async (file, args, env) => {
      assert.equal(file, '/bin/claude');
      assert.deepEqual(args, ['auth', 'status', '--json']);
      asked.push(env.WHO!);
      return JSON.stringify(answers[env.WHO!]);
    },
  });
  let changes = 0;
  state.onChange(() => changes++);
  await state.checkAll();
  assert.deepEqual(asked, ['claude-main', 'claude-1'], 'never Codex');
  assert.equal(changes, 1);
  assert.deepEqual(state.view(accounts[0]), { loginEndsAt: iso(NOW + 2 * DAY) });
  assert.deepEqual(state.view(accounts[1]), { signedOut: true });
  assert.deepEqual(state.view(accounts[2]), {});
  // Mike signs claude-1 back in; the next sweep sees it.
  answers['claude-1'] = { loggedIn: true, loginExpiresAt: iso(NOW + 28 * DAY) };
  clock.advance(10 * 60_000);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(asked, ['claude-main', 'claude-1', 'claude-main', 'claude-1']);
  assert.deepEqual(state.view(accounts[1]), { loginEndsAt: iso(NOW + 28 * DAY) });
  assert.equal(changes, 2);
  state.stop();
});

test('a refusal holds until a new sign-in (another end date) or a turn that works', async () => {
  const clock = new FakeClock(NOW);
  let answer: object = { loggedIn: true, loginExpiresAt: iso(NOW + 5 * DAY) };
  const accounts = [account('claude-1')];
  const state = new SignInState({ claudePath: 'c', accounts: () => accounts, env: () => ({}), clock, log: nullLogger, exec: async () => JSON.stringify(answer) });
  await state.checkAll();
  state.noteRefused('claude-1');
  assert.equal(state.view(accounts[0]).signedOut, true);
  // Asked again at once: the same sign-in, so it stays signed out.
  await new Promise((r) => setImmediate(r));
  assert.equal(state.view(accounts[0]).signedOut, true);
  answer = { loggedIn: true, loginExpiresAt: iso(NOW + 28 * DAY) };
  await state.checkAll();
  assert.equal(state.view(accounts[0]).signedOut, undefined, 'a new sign-in');
  state.noteRefused('claude-1');
  state.noteWorked('claude-1');
  assert.equal(state.view(accounts[0]).signedOut, undefined);
  // A one-off refusal on a login the CLI still calls signed in, with its
  // end ahead, holds it out for an hour, not until that end.
  state.noteRefused('claude-1');
  await new Promise((r) => setImmediate(r));
  assert.equal(state.view(accounts[0]).signedOut, true);
  clock.advance(REFUSAL_HOLD_MS);
  assert.equal(state.view(accounts[0]).signedOut, undefined);
  state.stop();
});

test('a CLI that fails or prints something else changes nothing', async () => {
  const clock = new FakeClock(NOW);
  const accounts = [account('claude-1')];
  const state = new SignInState({ claudePath: 'c', accounts: () => accounts, env: () => ({}), clock, log: nullLogger, exec: async () => { throw new Error('ENOENT'); } });
  await state.checkAll();
  assert.deepEqual(state.view(accounts[0]), {});
  state.stop();
});

test('pools and new threads skip a signed-out login, whatever its room', () => {
  const usage: Account['usage'] = { windows: [{ kind: 'weekly', title: 'Weekly', remainingPercent: 71 }], readAt: iso(NOW), source: 'live' };
  const out = account('claude-1', { usage, signedOut: true });
  const ok = account('claude-3', { usage: { ...usage, windows: [{ kind: 'weekly', title: 'Weekly', remainingPercent: 20 }] } });
  assert.equal(loginOk(out), false);
  assert.equal(roomWord(out, NOW), 'signed out');
  // Blocked with room still showing: the reading's reset is when it's back,
  // unless the block is a spend limit, which no window measures.
  const resets = iso(NOW + 3 * 3600_000);
  const refused: Account['usage'] = { windows: [{ kind: 'weekly', title: 'Weekly', remainingPercent: 71, resetsAt: resets }], readAt: iso(NOW), source: 'live', blocked: true };
  assert.match(roomWord(account('claude-4', { usage: refused }), NOW), /^out until /);
  assert.equal(roomWord(account('claude-4', { usage: { ...refused, notice: 'Individual spend limit reached' } }), NOW), 'out');
  const pool = { id: 'claude', title: 'Claude', accountIds: ['claude-1', 'claude-3'] };
  assert.equal(pickInPool(pool, [out, ok], { provider: 'claude', prefer: 'claude-1' }), 'claude-3');
  assert.equal(pickInPool(pool, [out, ok], { provider: 'claude', current: 'claude-1' }), 'claude-3');
  assert.equal(pickInPool({ ...pool, accountIds: ['claude-1'] }, [out], { provider: 'claude' }), undefined);
  assert.equal(pickAccount([out, ok], undefined), 'claude-3');
});

test('pools and new threads skip a login whose paid plan has ended, and nothing promises it back', () => {
  const usage: Account['usage'] = { windows: [{ kind: 'weekly', title: 'Weekly', remainingPercent: 71, resetsAt: iso(NOW + DAY) }], readAt: iso(NOW), source: 'live' };
  const ended = account('claude-main', { usage, planEnded: true });
  const ok = account('claude-3', { usage: { ...usage, windows: [{ kind: 'weekly', title: 'Weekly', remainingPercent: 20 }] } });
  assert.equal(loginOk(ended), false);
  assert.equal(roomWord(ended, NOW), 'plan ended');
  assert.equal(backAt(ended, NOW), undefined);
  const pool = { id: 'claude', title: 'Claude', accountIds: ['claude-main', 'claude-3'] };
  assert.equal(pickInPool(pool, [ended, ok], { provider: 'claude', prefer: 'claude-main' }), 'claude-3');
  assert.equal(pickAccount([ended, ok], 'claude-main'), 'claude-3');
  // With no reading anywhere, the last-used login used to win by default.
  const unread = account('claude-3', {});
  assert.equal(pickAccount([account('claude-main', { planEnded: true }), unread], 'claude-main'), 'claude-3');
  // A schedule pinned to it stands in on the pool, as for a signed-out one.
  assert.deepEqual(standInFor([pool], [ended, ok], 'claude-main', '/tmp'), { poolId: 'claude', accountId: 'claude-3' });
  assert.match(signInWords({ planEnded: true, signedOut: true, loginEndsAt: iso(NOW + DAY) }, NOW, (s) => s), /^its paid plan has ended/);
});

test('a login is plan-ended when its cached profile says the free plan, or a personal plan with no billing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-'));
  const file = path.join(dir, '.claude.json');
  const write = (o: object) => fs.writeFileSync(file, JSON.stringify({ oauthAccount: { emailAddress: 'a@example.com', ...o } }));
  write({ organizationType: 'claude_free', billingType: 'none' });
  assert.deepEqual(readLoginProfile(file), { email: 'a@example.com', planEnded: true });
  write({ organizationType: 'claude_max' });
  assert.deepEqual(readLoginProfile(file), { email: 'a@example.com' });
  // claude-main on 16 Nov 2026: refetched after the lapse, still claude_max.
  write({ organizationType: 'claude_max', billingType: 'none' });
  assert.deepEqual(readLoginProfile(file), { email: 'a@example.com', planEnded: true });
  write({ organizationType: 'claude_pro', billingType: 'none' });
  assert.deepEqual(readLoginProfile(file), { email: 'a@example.com', planEnded: true });
  write({ organizationType: 'claude_max', billingType: 'stripe_subscription' });
  assert.deepEqual(readLoginProfile(file), { email: 'a@example.com' });
  write({ organizationType: 'claude_max', billingType: 'apple_subscription' });
  assert.deepEqual(readLoginProfile(file), { email: 'a@example.com' });
  write({ organizationType: 'claude_team', billingType: 'none' });
  assert.deepEqual(readLoginProfile(file), { email: 'a@example.com' });
  write({});
  assert.deepEqual(readLoginProfile(file), { email: 'a@example.com' });
  assert.equal(readLoginProfile(path.join(dir, 'none.json')), undefined);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a login profile is parsed again only once its file changes', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-memo-'));
  const file = path.join(dir, '.claude.json');
  const write = (email: string) => fs.writeFileSync(file, JSON.stringify({ oauthAccount: { emailAddress: email } }));
  write('a@example.com');
  const reads = t.mock.method(fs, 'readFileSync');
  try {
    // Just written: read every time, never kept.
    assert.deepEqual(readLoginProfile(file), { email: 'a@example.com' });
    assert.deepEqual(readLoginProfile(file), { email: 'a@example.com' });
    assert.equal(reads.mock.callCount(), 2);
    // An hour on, the file has settled: read once more, then kept.
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 3_600_000 });
    assert.deepEqual(readLoginProfile(file), { email: 'a@example.com' });
    assert.deepEqual(readLoginProfile(file), { email: 'a@example.com' });
    assert.equal(reads.mock.callCount(), 3);
    // What it hands back is a copy: changing it changes nothing kept.
    readLoginProfile(file)!.email = 'changed@example.com';
    assert.deepEqual(readLoginProfile(file), { email: 'a@example.com' });
    // The same path read as settings is kept apart from the profile.
    assert.equal(readSettingsModel(file), undefined);
    // Written again: its size and times moved, so it's read again.
    write('bb@example.com');
    assert.deepEqual(readLoginProfile(file), { email: 'bb@example.com' });
    // A read that fails isn't kept: the next one tries again.
    write('ccc@example.com');
    reads.mock.mockImplementationOnce(() => {
      throw Object.assign(new Error('too many open files'), { code: 'EMFILE' });
    }, reads.mock.callCount());
    assert.equal(readLoginProfile(file), undefined);
    assert.deepEqual(readLoginProfile(file), { email: 'ccc@example.com' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("list_accounts' words: signed out, ending within three days, or nothing", () => {
  const when = (s: string) => s.slice(0, 10);
  assert.match(signInWords({ signedOut: true }, NOW, when), /^signed out/);
  assert.equal(signInWords({ loginEndsAt: iso(NOW + 2 * DAY) }, NOW, when), 'sign-in ends 2026-11-18, then it needs the user to sign in again');
  assert.equal(signInWords({ loginEndsAt: iso(NOW + ENDING_SOON_MS + 1) }, NOW, when), '');
  assert.equal(signInWords({}, NOW, when), '');
});

test('a refusal with no reading yet holds its hour even when the first reading says signed in', async () => {
  const clock = new FakeClock(NOW);
  const accounts = [account('claude-1')];
  const state = new SignInState({ claudePath: 'c', accounts: () => accounts, env: () => ({}), clock, log: nullLogger, exec: async () => JSON.stringify({ loggedIn: true, loginExpiresAt: iso(NOW + 5 * DAY) }) });
  state.noteRefused('claude-1');
  await new Promise((r) => setImmediate(r));
  assert.equal(state.view(accounts[0]).signedOut, true);
  state.stop();
});

test('checkNow asks about one login straight away, without waiting for the sweep, and tells listeners', async () => {
  const clock = new FakeClock(NOW);
  const answers: Record<string, object> = { 'claude-main': { loggedIn: false }, 'claude-1': { loggedIn: false } };
  const asked: string[] = [];
  const accounts = [account('claude-main'), account('claude-1')];
  const state = new SignInState({ claudePath: 'c', accounts: () => accounts, env: (a) => ({ WHO: a.id }), clock, log: nullLogger, exec: async (_f, _a, env) => (asked.push(env.WHO!), JSON.stringify(answers[env.WHO!])) });
  await state.checkAll();
  let changes = 0;
  state.onChange(() => changes++);
  // The setup card's Sign in… finished in Terminal a moment ago.
  answers['claude-main'] = { loggedIn: true, loginExpiresAt: iso(NOW + 28 * DAY) };
  asked.length = 0;
  await state.checkNow('claude-main');
  assert.deepEqual(asked, ['claude-main'], 'only that login');
  assert.equal(state.view(accounts[0]).signedOut, undefined);
  assert.equal(changes, 1);
  asked.length = 0;
  await state.checkNow();
  assert.deepEqual(asked, ['claude-main', 'claude-1'], 'every Claude login without an id');
  state.stop();
});

// claude-1 on 26 Nov 2026: signed in, Max paid, and every turn failed at
// once with this. Nothing in its profile or `auth status` says so: only a
// turn does. It counts as signed out for a day, kept across restarts, so
// pools and the dev runner's login (test-login.ts) move off it.
const ACCESS_OFF = 'Your organization has disabled Claude subscription access for Claude Code · Use an Anthropic API key instead, or ask your admin to enable access';
const PAST_DUE = "Claude Code can't use your Claude subscription, usually because a payment is past due · Pay or renew at https://claude.ai/settings/billing (if you just paid, try again shortly), or use an Anthropic API key instead";

test('a turn refused because the org turned Claude Code off or payment is past due is an auth failure', () => {
  assert.ok(AUTH_TEXT.test(ACCESS_OFF));
  assert.ok(ACCESS_OFF_TEXT.test(ACCESS_OFF));
  assert.ok(AUTH_TEXT.test(PAST_DUE));
  assert.ok(ACCESS_OFF_TEXT.test(PAST_DUE));
  assert.equal(ACCESS_OFF_TEXT.test('Failed to authenticate. API Error: 401'), false);
});

test('an access-off refusal holds a day, not an hour, and is kept in the data dir across restarts', () => {
  const clock = new FakeClock(NOW);
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tb-refusals-')), REFUSALS_FILE);
  const accounts = [account('claude-1'), account('claude-2')];
  const make = () => new SignInState({ claudePath: '/bin/claude', accounts: () => accounts, env: () => ({}), clock, log: nullLogger, exec: async () => JSON.stringify({ loggedIn: true, loginExpiresAt: iso(NOW + 9 * DAY) }), file });
  const state = make();
  state.noteRefused('claude-1', ACCESS_OFF_HOLD_MS);
  state.noteRefused('claude-2');
  clock.advance(REFUSAL_HOLD_MS + 1);
  const again = make();
  assert.equal(again.view(accounts[0]!).signedOut, true);
  assert.equal(again.view(accounts[1]!).signedOut, undefined);
  assert.deepEqual([...heldRefusals(file, clock.now())], ['claude-1']);
  clock.advance(ACCESS_OFF_HOLD_MS);
  assert.equal(again.view(accounts[0]!).signedOut, undefined);
  assert.deepEqual([...heldRefusals(file, clock.now())], []);
  // A turn that went through clears it from the file too.
  again.noteRefused('claude-1', ACCESS_OFF_HOLD_MS);
  again.noteWorked('claude-1');
  assert.deepEqual([...heldRefusals(file, clock.now())], []);
  assert.deepEqual([...heldRefusals(path.join(path.dirname(file), 'none.json'), NOW)], []);
});

test('Codex refusals are tracked as signedOut, clear when auth.json mtime updates or noteWorked fires, and stay signed out if auth.json is deleted', async () => {
  const clock = new FakeClock(NOW);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-codex-signin-'));
  const codexDir = path.join(root, 'codex-main');
  const keychainDir = path.join(root, 'codex-keychain');
  fs.mkdirSync(codexDir, { recursive: true });
  fs.mkdirSync(keychainDir, { recursive: true });
  const authFile = path.join(codexDir, 'auth.json');
  fs.writeFileSync(authFile, '{}');
  fs.utimesSync(authFile, new Date(NOW - 60_000), new Date(NOW - 60_000));
  const file = path.join(root, REFUSALS_FILE);

  const codexMain: Account = { id: 'codex-main', provider: 'codex', title: 'Codex · main', configDir: codexDir };
  const codexKeychain: Account = { id: 'codex-keychain', provider: 'codex', title: 'Codex · kc', configDir: keychainDir };
  const accounts = [codexMain, codexKeychain];
  let claudeRuns = 0;
  const make = () =>
    new SignInState({
      claudePath: '/bin/claude',
      accounts: () => accounts,
      env: () => ({}),
      clock,
      log: nullLogger,
      exec: async () => {
        claudeRuns++;
        return JSON.stringify({ loggedIn: true });
      },
      file,
    });

  const spentMsg = 'Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.';
  assert.ok(CODEX_TOKEN_SPENT_TEXT.test(spentMsg));
  assert.equal(refusalHoldMs(spentMsg), ACCESS_OFF_HOLD_MS);

  const state = make();
  let changes = 0;
  state.onChange(() => changes++);

  state.noteRefused('codex-main', refusalHoldMs(spentMsg));
  assert.equal(claudeRuns, 0, 'never runs claude auth status for Codex');
  assert.equal(state.view(codexMain).signedOut, true);
  assert.equal(changes, 1);

  // Persists across runner restarts while auth.json is unchanged (holds 24h for spent refresh token).
  clock.advance(REFUSAL_HOLD_MS + 1);
  const restarted = make();
  assert.equal(restarted.view(codexMain).signedOut, true);

  // Deleting auth.json (codex logout) must NOT clear signedOut.
  fs.unlinkSync(authFile);
  assert.equal(restarted.view(codexMain).signedOut, true);

  // Rewriting auth.json (codex login) clears signedOut immediately without waiting for the 24h hold.
  fs.writeFileSync(authFile, '{}');
  fs.utimesSync(authFile, new Date(NOW + 120_000), new Date(NOW + 120_000));
  assert.equal(restarted.view(codexMain).signedOut, undefined);
  let restartedChanges = 0;
  restarted.onChange(() => restartedChanges++);
  await restarted.checkNow('codex-main');
  assert.equal(restartedChanges, 1);
  assert.deepEqual([...heldRefusals(file, clock.now())], []);

  // Keychain-backed Codex login (no auth.json) caps the hold at REFUSAL_HOLD_MS and clears on noteWorked.
  restarted.noteRefused('codex-keychain', ACCESS_OFF_HOLD_MS);
  assert.equal(restarted.view(codexKeychain).signedOut, true);
  clock.advance(REFUSAL_HOLD_MS + 1);
  assert.equal(restarted.view(codexKeychain).signedOut, undefined);
  restarted.noteRefused('codex-keychain');
  assert.equal(restarted.view(codexKeychain).signedOut, true);
  restarted.noteWorked('codex-keychain');
  assert.equal(restarted.view(codexKeychain).signedOut, undefined);

  state.stop();
  restarted.stop();
  fs.rmSync(root, { recursive: true, force: true });
});

// THREADBEAR-3T: a limits read's 401 counts a Codex login signed out, but not
// when `codex login` wrote auth.json while that read was out.
test('a Codex refusal from a request that started before the latest sign-in is ignored', () => {
  const clock = new FakeClock(NOW);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-codex-since-'));
  const authFile = path.join(root, 'auth.json');
  fs.writeFileSync(authFile, '{}');
  fs.utimesSync(authFile, new Date(NOW - 10_000), new Date(NOW - 10_000));
  const codexMain: Account = { id: 'codex-main', provider: 'codex', title: 'Codex · main', configDir: root };
  const state = new SignInState({ claudePath: '/bin/claude', accounts: () => [codexMain], env: () => ({}), clock, log: nullLogger, exec: async () => '{}' });
  assert.equal(state.noteRefused('codex-main', undefined, NOW - 20_000), false);
  assert.equal(state.view(codexMain).signedOut, undefined, 'signed in after the read started');
  assert.equal(state.noteRefused('codex-main', undefined, NOW - 5_000), true);
  assert.equal(state.view(codexMain).signedOut, true, 'the sign-in is older than the read');
  state.stop();
  fs.rmSync(root, { recursive: true, force: true });
});

test('stop cancels recurring check timer and blocks later queued checks', async () => {
  const clock = new FakeClock(NOW);
  const accounts = [account('claude-1')];
  let checks = 0;
  const state = new SignInState({
    claudePath: 'c',
    accounts: () => accounts,
    env: () => ({}),
    clock,
    log: nullLogger,
    exec: async () => {
      checks++;
      return JSON.stringify({ loggedIn: true });
    },
  });
  await state.checkAll();
  assert.equal(checks, 1);
  assert.equal(clock.pending(), 1, 'timer was scheduled for next check');
  state.stop();
  assert.equal(clock.pending(), 0, 'timer was cancelled on stop');
  clock.advance(CHECK_MS * 2);
  state.noteRefused('claude-1');
  await new Promise((r) => setImmediate(r));
  assert.equal(checks, 1);
});

// Windows refuses to delete a process's working directory (EBUSY), so a deleted cwd can't happen there.
const cwdDeletable = { skip: process.platform === 'win32' && 'Windows cannot delete the working directory' };

test('realExec succeeds even when the process working directory was deleted', cwdDeletable, async () => {
  const prev = process.cwd();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-missing-cwd-'));
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-run-cwd-'));
  try {
    process.chdir(dir);
    fs.rmdirSync(dir);
    const out = await realExec(process.execPath, ['-e', 'process.stdout.write(JSON.stringify({ cwd: process.cwd() }))'], {}, runDir);
    assert.equal(fs.realpathSync(JSON.parse(out).cwd), fs.realpathSync(runDir));
    const fallback = await realExec(process.execPath, ['-e', 'process.stdout.write(JSON.stringify({ cwd: process.cwd() }))'], {});
    assert.equal(fs.realpathSync(JSON.parse(fallback).cwd), fs.realpathSync(os.homedir()));
  } finally {
    process.chdir(prev);
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test('SignInState resolves a relative claudePath at startup before cwd can be deleted', cwdDeletable, async () => {
  const prev = process.cwd();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-rel-cli-'));
  const work = path.join(root, 'work');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(work);
  fs.mkdirSync(bin);
  const link = path.join(bin, path.basename(process.execPath));
  fs.symlinkSync(process.execPath, link);
  const seen: { file: string; cwd?: string }[] = [];
  try {
    process.chdir(work);
    const clock = new FakeClock(NOW);
    const accounts = [account('claude-1')];
    const state = new SignInState({
      claudePath: `../bin/${path.basename(process.execPath)}`,
      accounts: () => accounts,
      env: () => ({}),
      clock,
      log: nullLogger,
      cwd: root,
      exec: async (file, _args, _env, cwd) => {
        seen.push({ file, cwd });
        const out = await realExec(file, ['-e', 'process.stdout.write(JSON.stringify({ loggedIn: true }))'], {}, cwd);
        return out;
      },
    });
    fs.rmdirSync(work);
    await state.checkAll();
    assert.equal(seen.length, 1);
    assert.equal(fs.realpathSync(seen[0]!.file), fs.realpathSync(link));
    assert.equal(seen[0]!.cwd, root);
    assert.equal(state.view(accounts[0]!).signedOut, undefined);
    state.stop();
  } finally {
    process.chdir(prev);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('realExec never resolves a bare binary name from cwd even when PATH includes "."', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-decoy-cwd-'));
  const decoy = path.join(dir, 'tb-decoy-claude');
  fs.writeFileSync(decoy, '#!/bin/sh\necho "{\\"loggedIn\\":true}"\n', { mode: 0o755 });
  try {
    await assert.rejects(
      realExec('tb-decoy-claude', ['auth', 'status', '--json'], { PATH: `.:${dir.slice(1)}` }, dir),
      (err: NodeJS.ErrnoException) => err.code === 'ENOENT',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('antigravity refusals mark the login signedOut until noteWorked, checkNow, or hold expiry', async () => {
  const clock = new FakeClock(NOW);
  const agy: Account = { id: 'antigravity-main', provider: 'antigravity', title: 'Gemini', configDir: '/tmp/agy' };
  const state = new SignInState({ claudePath: 'c', accounts: () => [agy], env: () => ({}), clock, log: nullLogger });
  assert.equal(state.view(agy).signedOut, undefined);

  state.noteRefused(agy.id);
  assert.equal(state.view(agy).signedOut, true, 'auth refusal marks antigravity signedOut');

  await state.checkNow(agy.id);
  assert.equal(state.view(agy).signedOut, undefined, 'explicit recheck clears antigravity refusal');

  state.noteRefused(agy.id);
  assert.equal(state.view(agy).signedOut, true);
  state.noteWorked(agy.id);
  assert.equal(state.view(agy).signedOut, undefined, 'successful turn or limit probe clears refusal');

  state.noteRefused(agy.id);
  clock.advance(REFUSAL_HOLD_MS + 1);
  assert.equal(state.view(agy).signedOut, undefined, 'hold expires after REFUSAL_HOLD_MS');
  state.stop();
});
