// Connecting a Fly account (src/fly-connect.ts) against a pretend Fly.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import net from 'node:net';
import { FakeClock } from '../../src/clock.ts';
import { cloudAppName, flyAuthorization, FlyConnect, type FlyState } from '../../src/fly-connect.ts';

const LOGIN = 'fm2_wholeaccount,fo1_older';
// As Fly gives it, and limited to app 9123456 (fly-key.test.ts).
const KEY = 'FlyV1 fm2_lJPEA2tpZMQQwhicsXmMuytjcooMh79jD8K1aHR0cHM6Ly9hcGkuZmx5LmlvL3YxkMQgP2BGMFmLEYU3St+WP83pLBL2D2BQkX84Ggk5w23VfoA=';
const LIMITED = 'FlyV1 fm2_lJPEA2tpZMQQwhicsXmMuytjcooMh79jD8K1aHR0cHM6Ly9hcGkuZmx5LmlvL3YxkgORgc4AizaAH8Qg6XdKo7ItCQNcsVXPr+l5RtI1E12u4+hY5iqEHHd6Lko=';
const URL_ = 'https://happy-otter-1.convex.cloud';
const orgs = [
  { id: 'o1', name: 'Personal', slug: 'personal', rawSlug: 'sam-1', type: 'PERSONAL', billable: true, isCreditCardSaved: true, billingStatus: 'CURRENT' },
  { id: 'o2', name: 'Personal', slug: 'personal-2', rawSlug: 'sam-2', type: 'SHARED', billable: false, isCreditCardSaved: false, billingStatus: 'CURRENT' },
];

function pretendFly(t: TestContext, over: { pkce?: boolean; page?: string; loseCreate?: boolean; key?: string; owner?: string; redeemStatus?: number; hold?: { on: string; until: Promise<void> }; stay?: boolean; loseRedeem?: boolean } = {}) {
  type Sent = { [k: string]: string } & { query?: string; variables: { name: string; input: Record<string, string> & { profileParams?: object } } };
  const seen: { path: string; auth: string | null; body: Sent }[] = [];
  const apps = new Map<string, string>();
  if (over.owner) apps.set(cloudAppName('o1', 'cloud', URL_), over.owner);
  let lose = over.loseCreate ?? false;
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  const fetch_ = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    const path = new URL(url).pathname;
    seen.push({ path, auth: new Headers(init.headers).get('authorization'), body });
    if (over.hold && (path + (body.query ?? '')).includes(over.hold.on)) await over.hold.until;
    if (path === '/api/v1/cli_sessions') return json(201, { id: 'sess1', pkce: over.pkce ?? true, auth_url: over.page ?? 'https://fly.io/app/auth/cli/sess1' });
    if (path.endsWith('/redeem') && over.loseRedeem) throw new TypeError('socket hang up');
    if (path.endsWith('/redeem')) return over.redeemStatus ? json(over.redeemStatus, { error: `bad ${body.code}` }) : json(200, { access_token: LOGIN });
    const q: string = body.query;
    if (q.includes('organizations')) return json(200, { data: { viewer: { email: 'sam@example.com' }, organizations: { nodes: orgs } } });
    if (q.includes('nearestRegion')) return json(200, { data: { nearestRegion: { code: 'syd' } } });
    if (q.includes('app(name')) return json(200, { data: { app: apps.has(body.variables.name) ? { internalNumericId: 9123456, organization: { id: apps.get(body.variables.name) } } : null } });
    if (q.includes('createApp')) {
      apps.set(body.variables.input.name, body.variables.input.organizationId);
      if (lose) { lose = false; throw new TypeError('socket hang up'); }
      return json(200, { data: { createApp: { app: { id: 'a' } } } });
    }
    if (q.includes('createLimitedAccessToken')) return json(200, { data: { createLimitedAccessToken: { limitedAccessToken: { tokenHeader: over.key ?? KEY } } } });
    if (q.includes('logOut')) return json(200, { data: { logOut: { ok: !over.stay } } });
    throw new Error(`unexpected ${q}`);
  }) as typeof fetch;
  const clock = new FakeClock();
  let wake = () => {};
  const fly = new FlyConnect({ fetch: fetch_, clock, changed: () => wake() });
  t.after(() => fly.cancel());
  const until = async (step: FlyState['step']) => {
    while (fly.state().step !== step) await new Promise<void>((r) => (wake = r));
    return fly.state();
  };
  const callback = (params: Record<string, string> = {}) => {
    const sent = seen.find((s) => s.path === '/api/v1/cli_sessions')!.body;
    return fetch(`http://127.0.0.1:${sent.redirect_port}/callback?${new URLSearchParams({ code: 'one-time', state: sent.state, ...params })}`);
  };
  const logOuts = () => seen.filter((s) => s.body.query?.includes('logOut'));
  return { fly, seen, apps, clock, until, callback, logOuts };
}

test('signs in, lists who can pay, and ends with a key for one app and no account login', async (t) => {
  const f = pretendFly(t);
  const { url } = await f.fly.start();
  assert.equal(url, 'https://fly.io/app/auth/cli/sess1?auto_redirect=1');
  assert.deepEqual(await f.fly.start(), { url }, 'asked twice, one sign-in');
  const both = pretendFly(t);
  await Promise.all([both.fly.start(), both.fly.start()]);
  assert.equal(both.seen.length, 1, 'even at once');
  assert.equal((await f.callback()).status, 200);
  assert.deepEqual(await f.until('choose'), {
    step: 'choose', email: 'sam@example.com',
    orgs: [{ id: 'o1', name: 'Personal', slug: 'sam-1', personal: true, canPay: true }, { id: 'o2', name: 'Personal', slug: 'sam-2', personal: false, canPay: false }],
  });
  const redeem = f.seen.find((s) => s.path.endsWith('/redeem'))!.body;
  assert.equal(crypto.createHash('sha256').update(redeem.code_verifier).digest('base64url'), f.seen[0]!.body.code_challenge);
  await assert.rejects(f.fly.createApp('o2', 'cloud', URL_), /no way to pay/);
  const made = await f.fly.createApp('o1', 'cloud', URL_);
  assert.equal(made.key, LIMITED);
  assert.deepEqual([made.revoked, made.region], [true, 'syd']);
  const input = f.seen.find((s) => s.body.query?.includes('createLimitedAccessToken'))!.body.variables.input;
  assert.deepEqual([input.profile, input.profileParams, input.organizationId], ['deploy', { app_id: made.app }, 'o1']);
  assert.equal(f.logOuts().length, 1);
  await assert.rejects(f.fly.createApp('o1', 'cloud', URL_), /Sign in to Fly first/);
});

test('a callback nobody asked for gets nowhere, and the real one still works', async (t) => {
  const f = pretendFly(t);
  await f.fly.start();
  for (const p of [{ state: 'x' }, { code: '' }] as Record<string, string>[]) assert.equal((await f.callback(p)).status, 400);
  assert.equal(f.seen.length, 1);
  await f.callback();
  await f.until('choose');
});

test('a lost answer to making the app finds that app, never a second', async (t) => {
  const f = pretendFly(t, { loseCreate: true });
  await f.fly.start();
  await f.callback();
  await f.until('choose');
  await assert.rejects(f.fly.createApp('o1', 'cloud', URL_), /Couldn't reach Fly/);
  assert.equal(f.logOuts().length, 0, 'still signed in to try again');
  await f.fly.createApp('o1', 'cloud', URL_);
  assert.equal(f.apps.size, 1);
  assert.equal(f.seen.filter((s) => s.body.query?.includes('createApp')).length, 1);
});

test("an app of that name in someone else's organization is never used", async (t) => {
  const f = pretendFly(t, { owner: 'stranger' });
  await f.fly.start();
  await f.callback();
  await f.until('choose');
  await assert.rejects(f.fly.createApp('o1', 'cloud', URL_), /couldn't make the app/);
  assert.ok(!f.seen.some((s) => s.body.query?.includes('createLimitedAccessToken')));
});

test('refuses a sign-in without PKCE, or a page that is not on fly.io', async (t) => {
  for (const over of [{ pkce: false }, { page: 'https://fly.io.example.com/x' }, { page: 'http://fly.io/x' }]) {
    const f = pretendFly(t, over);
    await assert.rejects(f.fly.start(), /didn't start a sign-in/);
    assert.deepEqual(f.fly.state(), { step: 'idle' });
  }
});

test('failing, running out of time and cancelling all end the listener and the login', async (t) => {
  const bad = pretendFly(t, { redeemStatus: 422 });
  await bad.fly.start();
  await bad.callback();
  const s = await bad.until('failed');
  assert.ok(s.step === 'failed' && !s.message.includes('one-time'), "Fly's words can quote the code");
  await assert.rejects(bad.callback(), 'nothing listening');

  const slow = pretendFly(t);
  await slow.fly.start();
  slow.clock.advance(15 * 60_000);
  assert.equal(slow.fly.state().step, 'failed');

  const off = pretendFly(t);
  await off.fly.start();
  await off.callback();
  await off.until('choose');
  await off.fly.cancel();
  assert.equal(off.logOuts().length, 1);
  assert.equal(off.logOuts()[0]!.auth, `FlyV1 ${LOGIN}`);
});

test('an answer that is not an app key is refused', async (t) => {
  const f = pretendFly(t, { key: LOGIN });
  await f.fly.start();
  await f.callback();
  await f.until('choose');
  await assert.rejects(f.fly.createApp('o1', 'cloud', URL_), /didn't give a key/);
  assert.equal(flyAuthorization('fo1_x'), 'Bearer fo1_x');
  assert.equal(flyAuthorization(KEY), KEY);
});

test("a picker left open ends the login, and so does cancelling while the app's key is being made", async (t) => {
  const left = pretendFly(t);
  await left.fly.start();
  await left.callback();
  await left.until('choose');
  left.clock.advance(15 * 60_000);
  assert.equal(left.fly.state().step, 'failed');
  assert.equal(left.logOuts().length, 1);

  const off = pretendFly(t);
  await off.fly.start();
  await off.callback();
  await off.until('choose');
  const making = off.fly.createApp('o1', 'cloud', URL_);
  assert.equal(await off.fly.cancel(), true);
  await assert.rejects(making, /cancelled/);
  assert.deepEqual(off.fly.state(), { step: 'idle' });
});

test('cancelled while Fly ends the login, no key comes out; while it trades the code, the answer waits for that login to end', async (t) => {
  let go = () => {};
  const late = pretendFly(t, { hold: { on: 'logOut', until: new Promise((r) => (go = r)) } });
  await late.fly.start();
  await late.callback();
  await late.until('choose');
  const making = late.fly.createApp('o1', 'cloud', URL_);
  while (!late.logOuts().length) await new Promise((r) => setImmediate(r));
  const cancelled = late.fly.cancel();
  go();
  await assert.rejects(making, /cancelled/);
  assert.equal(await cancelled, true);
  assert.equal(late.logOuts().length, 1, 'ended once');

  const early = pretendFly(t, { hold: { on: '/redeem', until: new Promise((r) => (go = r)) }, stay: true });
  await early.fly.start();
  await early.callback();
  const off = early.fly.cancel();
  go();
  assert.equal(await off, false, 'Fly still has a login that came too late');
  const tries = early.logOuts().length;
  assert.equal(await early.fly.cancel(), false, 'asked again, not forgotten');
  assert.ok(early.logOuts().length > tries);

  const lost = pretendFly(t, { hold: { on: '/redeem', until: new Promise((r) => (go = r)) }, loseRedeem: true });
  await lost.fly.start();
  await lost.callback();
  const unsure = lost.fly.cancel();
  go();
  assert.equal(await unsure, false, "no answer isn't a login that ended");
});

test('cancelled while Fly is still opening the sign-in: it never starts listening, and a new one can', async (t) => {
  let go = () => {};
  const f = pretendFly(t, { hold: { on: 'cli_sessions', until: new Promise((r) => (go = r)) } });
  const first = f.fly.start();
  while (!f.seen.length) await new Promise((r) => setImmediate(r));
  assert.equal(await f.fly.cancel(), true);
  const second = f.fly.start();
  go();
  await assert.rejects(first, /cancelled/);
  assert.ok((await second).url);
  assert.equal(f.fly.state().step, 'signIn');
  assert.equal(f.seen.length, 2);
});

test('cancelled while a new sign-in waits for the last login to end: nothing is opened', async (t) => {
  let go = () => {};
  const f = pretendFly(t, { hold: { on: 'logOut', until: new Promise((r) => (go = r)) } });
  await f.fly.start();
  await f.callback();
  await f.until('choose');
  const again = f.fly.start();
  while (!f.logOuts().length) await new Promise((r) => setImmediate(r));
  const off = f.fly.cancel();
  go();
  await assert.rejects(again, /cancelled/);
  assert.equal(await off, true);
  assert.equal(f.seen.filter((s) => s.path === '/api/v1/cli_sessions').length, 1);
});

test('cancelling while a login that ran out is being ended waits to hear', async (t) => {
  let go = () => {};
  const f = pretendFly(t, { hold: { on: 'logOut', until: new Promise((r) => (go = r)) }, stay: true });
  await f.fly.start();
  await f.callback();
  await f.until('choose');
  f.clock.advance(15 * 60_000);
  const off = f.fly.cancel();
  go();
  assert.equal(await off, false);
});

test('a request that is not even an address is refused, not thrown', async (t) => {
  const f = pretendFly(t);
  await f.fly.start();
  const answer = await new Promise<string>((resolve, reject) => {
    const c = net.connect(Number(f.seen[0]!.body.redirect_port), '127.0.0.1', () => c.end('GET http://[ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'));
    let got = '';
    c.on('data', (d) => (got += d)).on('end', () => resolve(got)).on('error', reject);
  });
  assert.match(answer, /^HTTP\/1\.1 400/);
  assert.equal(f.fly.state().step, 'signIn');
});
