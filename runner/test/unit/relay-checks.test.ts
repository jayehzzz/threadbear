// The push relay's /register calls the deployment it was given back
// (relay/convex/verify.ts deploymentVouches) to check the caller runs it.
// Codex Security, 21 Nov 2026 (finding 156): those call-backs were
// unmetered, so anyone could have the relay make outbound requests as fast
// and as many at once as they liked. Codex Security, 12 Dec 2026 (finding
// 251): the metering then let anyone hold a backend's registering up, with
// a no for a nonce it never made every 30 seconds, and let made-up names
// use up the hour's call-backs for new backends until the hour turned. Now
// each lane has hard caps on call-backs at once and in a UTC minute, a
// deployment can have two going at once, and nothing a call-back answers is
// kept (relay.ts startCheck). These play /register's steps (verify.ts
// checkRegistration, as http.ts wires them) against relay/convex/relay.ts
// on an in-memory database.
import { test, mock, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { call, load, memoryBackend, outcome, RELAY } from '../helpers/convex-memory.ts';
import { checkRegistration } from '../../../relay/convex/verify.ts';

const relay = load('relay', RELAY);
const http = load('http', RELAY).__default as { routes: { path: string; method: string; handler: (ctx: unknown, req: Request) => Promise<Response> }[] };
const { MAX_KNOWN_CHECKS_IN_FLIGHT, MAX_NEW_CHECKS_IN_FLIGHT, NEW_CHECKS_PER_MINUTE, KNOWN_CHECKS_PER_MINUTE, CHECKS_IN_FLIGHT_PER_DEPLOYMENT, CHECK_LEASE_MS, REGISTRATIONS_PER_DEPLOYMENT_PER_DAY, NEW_INSTALLS_PER_DAY, NEW_INSTALL_MS } = relay;

const T0 = Date.parse('2026-11-21T01:00:00Z');
let clock = T0;
mock.method(Date, 'now', () => clock);
afterEach(() => (clock = T0));

const site = (n: number | string) => `https://made-up-${n}.convex.site`;

// Convex runs each mutation as one serializable transaction; the
// in-memory database doesn't, so the steps here take turns.
let turn: Promise<unknown> = Promise.resolve();
const serial = (ctx: unknown, fn: unknown, args: Record<string, unknown>): ReturnType<typeof call> => {
  const next = turn.then(() => call(ctx, fn as never, args));
  turn = next.catch(() => {});
  return next;
};

type Answer = () => Promise<boolean>;
// A deployment that takes `ms` to answer.
const after =
  (ms: number, yes: boolean): Answer =>
  async () => {
    clock += ms;
    return yes;
  };
const quickNo = after(150, false);
const quickYes = after(150, true);
// A deployment someone runs to answer slowly, or a real one cold and far away.
const slowNo = after(4_000, false);

// /register's steps for `deployment`, with the call-back answered by
// `answer` (each call-back counted in `calls`), then registerVerified on a
// yes, as http.ts does.
function registrar(ctx: unknown) {
  const calls: string[] = [];
  const attempt = async (deployment: string, answer: Answer = quickNo) => {
    const r = await checkRegistration({
      mayRegister: () => serial(ctx, relay.mayRegister, { deployment }),
      startCheck: () => serial(ctx, relay.startCheck, { deployment }),
      endCheck: (check) => serial(ctx, relay.endCheck, { check }),
      vouches: () => {
        calls.push(deployment);
        return answer();
      },
    });
    if (r === 'yes') await serial(ctx, relay.registerVerified, { deployment });
    return r;
  };
  return { calls, attempt };
}

const settle = async (n = 300) => {
  for (let i = 0; i < n; i++) await new Promise((res) => setImmediate(res));
};
// Call-backs that hang until let go, as a deployment taking its time.
function held() {
  let release!: () => void;
  const p = new Promise<boolean>((res) => (release = () => res(false)));
  return { answer: (() => p) as Answer, release };
}
const going = (b: ReturnType<typeof memoryBackend>, known: boolean) => b.rows('checks').filter((c) => c.known === known).length;

async function establish(ctx: unknown, deployment: string) {
  return (await call(ctx, relay.registerVerified, { deployment })) as { installId: string; installKey: string };
}

// --- The finding's remediation tests (251) ---

test('251: an invalid nonce for a victim deployment does not block a later valid nonce', async () => {
  const b = memoryBackend(RELAY);
  const r = registrar(b.ctx);
  const victim = 'https://real-backend-1.convex.site';
  await establish(b.ctx, victim);
  clock += NEW_INSTALL_MS;
  // Someone sends nonces the victim never made, over and over, for an hour,
  // some answered quickly and some slowly (the victim cold or busy).
  for (let k = 0; k < 120; k++) {
    assert.equal(await r.attempt(victim, k % 2 ? quickNo : slowNo), 'no');
    // The victim's own registration, straight after any one of them.
    if (k % 30 === 1) assert.equal(await r.attempt(victim, quickYes), 'yes', `after ${k + 1} noes`);
    clock += 25_000;
  }
  assert.equal(await r.attempt(victim, after(4_000, true)), 'yes', 'a slow yes too');
  assert.equal(b.rows('checkHolds').length, 0, 'a no leaves nothing about the deployment behind');
  // A first-time deployment named the same way registers too.
  const fresh = 'https://first-time-1.convex.site';
  for (let k = 0; k < 10; k++) await r.attempt(fresh, slowNo);
  assert.equal(await r.attempt(fresh, quickYes), 'yes');
});

test('251: an invalid nonce for a victim deployment does not block a concurrent valid nonce', async () => {
  const b = memoryBackend(RELAY);
  const r = registrar(b.ctx);
  const victim = 'https://real-backend-1.convex.site';
  await establish(b.ctx, victim);
  clock += NEW_INSTALL_MS;
  // The attacker's call-back to the victim is still going (the victim slow
  // to answer it, say).
  const h = held();
  const theirs = r.attempt(victim, h.answer);
  await settle();
  assert.equal(r.calls.length, 1);
  // The victim's own registration at the same moment still goes.
  assert.equal(await r.attempt(victim, quickYes), 'yes');
  h.release();
  assert.equal(await theirs, 'no');
});

test('251: repeated fake deployment names cannot consume the capacity first-time registrations need', async () => {
  const b = memoryBackend(RELAY);
  const r = registrar(b.ctx);
  // An hour of made-up names with no deployment behind them (Convex answers
  // those at once with a 404, a no), just under the minute's cap: three
  // times the old hourly budget, which held new backends off until the
  // hour turned.
  const gap = 60_000 / (NEW_CHECKS_PER_MINUTE - 1);
  for (let n = 0; n < 60 * (NEW_CHECKS_PER_MINUTE - 1); n++) {
    const at = clock;
    assert.equal(await r.attempt(site(n), quickNo), 'no', `fake ${n}`);
    clock = at + gap;
  }
  // A first-time backend registering then gets through.
  assert.equal(await r.attempt('https://first-time-1.convex.site', quickYes), 'yes');
  // Only a flood past the minute's cap holds it up, and only until the minute turns.
  clock = Math.ceil(clock / 60_000) * 60_000;
  for (let n = 0; n < NEW_CHECKS_PER_MINUTE; n++) await r.attempt(site(`flood-${n}`), async () => false);
  assert.ok(clock % 60_000 < 1_000, 'all within the minute');
  assert.equal(await r.attempt('https://first-time-late.convex.site', quickYes), 'limited');
  clock += 60_000;
  assert.equal(await r.attempt('https://first-time-late.convex.site', quickYes), 'yes');
});

test('251: established deployments recover while every call-back for unestablished ones is taken', async () => {
  const b = memoryBackend(RELAY);
  const r = registrar(b.ctx);
  const real = 'https://real-backend-1.convex.site';
  const old = await establish(b.ctx, real);
  clock += NEW_INSTALL_MS;
  // Made-up names: every call-back at once taken, by ones still going...
  const h = held();
  const taking = Array.from({ length: MAX_NEW_CHECKS_IN_FLIGHT }, (_, n) => r.attempt(site(`hold-${n}`), h.answer));
  await settle();
  assert.equal(going(b, false), MAX_NEW_CHECKS_IN_FLIGHT);
  // ...and the minute's used up too.
  const row = b.rows('checkMinutes').find((m) => !m.known)!;
  await b.ctx.db.patch('checkMinutes', row._id, { checks: NEW_CHECKS_PER_MINUTE });
  assert.equal(await r.attempt(site('blocked'), quickYes), 'limited', 'made-up names are capped');
  // The established backend registers again, on its own lane, as the same install.
  assert.equal(await r.attempt(real, quickYes), 'yes');
  assert.equal(b.rows('installs').find((i) => i.deployment === real)!.installId, old.installId);
  h.release();
  await Promise.all(taking);
});

// /register itself (http.ts), with the call-back's answer faked, so the key is checked end to end.
function registerHttp(ctx: unknown) {
  const actx = {
    runQuery: (fn: unknown, args: Record<string, unknown>) => serial(ctx, relay[String(fn).split('.').at(-1)!], args),
    runMutation: (fn: unknown, args: Record<string, unknown>) => serial(ctx, relay[String(fn).split('.').at(-1)!], args),
    runAction: async () => ({ status: 200 }),
  };
  const route = (path: string) => http.routes.find((x) => x.path === path && x.method === 'POST')!;
  const register = async (deployment: string, answer: unknown) => {
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: string) => {
      const res = new Response(JSON.stringify(answer));
      Object.defineProperty(res, 'url', { value: String(url) });
      return res;
    }) as typeof fetch;
    try {
      const res = await route('/register').handler(actx, new Request('https://relay.example/register', { method: 'POST', body: JSON.stringify({ deployment, nonce: 'n'.repeat(48) }) }));
      return { status: res.status, body: (await res.json()) as Record<string, string> };
    } finally {
      globalThis.fetch = original;
    }
  };
  const send = async (i: { installId: string; installKey: string }) =>
    (
      await route('/send').handler(
        actx,
        new Request('https://relay.example/send', { method: 'POST', headers: { authorization: `Bearer ${i.installId}.${i.installKey}` }, body: JSON.stringify({ deviceToken: 'ab12', environment: 'production', threadId: 't1' }) }),
      )
    ).status;
  return { register, send };
}

test('251: a failed proof cannot replace or rotate an existing install key', async () => {
  const b = memoryBackend(RELAY);
  const h = registerHttp(b.ctx);
  const real = 'https://real-backend-1.convex.site';
  const first = await h.register(real, { ok: true });
  assert.equal(first.status, 200);
  const key = b.rows('installs')[0]!.keyHash;
  for (const answer of [{ ok: false }, {}, { ok: 'true' }, { error: 'unknown nonce' }]) {
    assert.equal((await h.register(real, answer)).status, 403, JSON.stringify(answer));
  }
  assert.equal(b.rows('installs').length, 1);
  assert.equal(b.rows('installs')[0]!.keyHash, key, 'the key is untouched');
  assert.equal(b.rows('installs')[0]!.registeredToday, 1);
  assert.equal(await h.send(first.body as { installId: string; installKey: string }), 200, 'and still sends');
  // The real one registering again straight after does rotate it.
  const again = await h.register(real, { ok: true });
  assert.equal(again.status, 200);
  assert.equal(again.body.installId, first.body.installId);
  assert.notEqual(b.rows('installs')[0]!.keyHash, key);
  assert.equal(await h.send(first.body as { installId: string; installKey: string }), 401);
});

// --- The call-back budget (156) ---

test('a burst of made-up registrations at once: only so many call-backs go at a time', async () => {
  const b = memoryBackend(RELAY);
  const r = registrar(b.ctx);
  const h = held();
  const burst = Array.from({ length: 100 }, (_, n) => r.attempt(site(n), h.answer));
  await settle(600);
  assert.equal(r.calls.length, MAX_NEW_CHECKS_IN_FLIGHT, 'call-backs to unknown deployments at once');
  h.release();
  const results = await Promise.all(burst);
  assert.equal(results.filter((x) => x === 'limited').length, 100 - MAX_NEW_CHECKS_IN_FLIGHT);
  // Answered, they stop counting (the next minute, as this one's used up).
  assert.equal(b.rows('checks').length, 0);
  clock += 60_000;
  assert.equal(await r.attempt(site('later')), 'no');
});

test('one deployment gets only so many call-backs at once', async () => {
  const b = memoryBackend(RELAY);
  const r = registrar(b.ctx);
  const h = held();
  const burst = Array.from({ length: 20 }, () => r.attempt(site('mine'), h.answer));
  await settle();
  assert.equal(r.calls.length, CHECKS_IN_FLIGHT_PER_DEPLOYMENT);
  assert.ok(CHECKS_IN_FLIGHT_PER_DEPLOYMENT >= 2, "so someone else's call-back to it never stands in the way of its own");
  h.release();
  const results = await Promise.all(burst);
  assert.equal(results.filter((x) => x === 'limited').length, 20 - CHECKS_IN_FLIGHT_PER_DEPLOYMENT);
  // Nothing held over once they're answered.
  assert.equal(await r.attempt(site('mine'), quickYes), 'yes');
});

test('each lane gets only so many call-backs a minute, whatever they answer', async () => {
  const b = memoryBackend(RELAY);
  const r = registrar(b.ctx);
  for (let n = 0; n < NEW_CHECKS_PER_MINUTE; n++) assert.equal(await r.attempt(site(n), async () => false), 'no');
  assert.equal(await r.attempt(site('one-more'), async () => true), 'limited');
  assert.equal(r.calls.length, NEW_CHECKS_PER_MINUTE);
  assert.equal(b.rows('hours').length, 0, "never /send's hourly row");
  // The established lane, named over and over by someone who knows one.
  const known = 'https://known-1.convex.site';
  const other = 'https://known-2.convex.site';
  await establish(b.ctx, known);
  await establish(b.ctx, other);
  clock += NEW_INSTALL_MS;
  for (let n = 0; n < KNOWN_CHECKS_PER_MINUTE; n++) assert.equal(await r.attempt(known, async () => false), 'no');
  assert.equal(await r.attempt(other, async () => true), 'limited');
  assert.equal(await r.attempt(site('new-lane'), quickYes), 'yes', "the other lane's untouched");
  clock += 60_000;
  assert.equal(await r.attempt(site('one-more'), quickYes), 'yes');
  assert.equal(await r.attempt(other, quickYes), 'yes');
});

test("failed call-backs use only the relay's budget: a deployment's registrations and the day's new installs are untouched", async () => {
  const b = memoryBackend(RELAY);
  const r = registrar(b.ctx);
  const real = 'https://real-backend-1.convex.site';
  // Someone naming the real backend with nonces it never made.
  assert.equal(await r.attempt(real), 'no');
  for (let n = 0; n < 50; n++) {
    assert.equal(await r.attempt(site(n)), 'no');
    clock += 60_000 / NEW_CHECKS_PER_MINUTE;
  }
  assert.equal(b.rows('installs').length, 0);
  const day = b.rows('days')[0];
  assert.equal(day?.newInstalls ?? 0, 0);
  assert.equal(day?.registrations ?? 0, 0);
  // The real one registers straight away, and its own allowance is whole.
  assert.equal(await r.attempt(real, quickYes), 'yes');
  const row = b.rows('installs').find((i) => i.deployment === real)!;
  assert.equal(row.registeredToday, 1);
  assert.ok(REGISTRATIONS_PER_DEPLOYMENT_PER_DAY > 1 && NEW_INSTALLS_PER_DAY > 1);
});

test('a call-back whose action died stops counting after its lease, and expire clears it', async () => {
  const b = memoryBackend(RELAY);
  for (let k = 0; k < CHECKS_IN_FLIGHT_PER_DEPLOYMENT; k++) assert.equal(typeof (await call(b.ctx, relay.startCheck, { deployment: site('dead') })), 'object');
  assert.equal(await call(b.ctx, relay.startCheck, { deployment: site('dead') }), 'limited');
  clock += CHECK_LEASE_MS + 1;
  assert.equal(typeof (await call(b.ctx, relay.startCheck, { deployment: site('dead') })), 'object');
  clock += 3 * 86_400_000;
  await call(b.ctx, relay.expire, {});
  assert.equal(b.rows('checks').length, 0);
  assert.equal(b.rows('checkMinutes').length, 0);
});

test("endCheck for a check that's gone does nothing, and takes what an /register from before it hands over", async () => {
  const b = memoryBackend(RELAY);
  const started = await call(b.ctx, relay.startCheck, { deployment: site('gone') });
  await call(b.ctx, relay.endCheck, { check: started.check });
  assert.equal(await outcome(call(b.ctx, relay.endCheck, { check: started.check })), 'ok');
  const old = await call(b.ctx, relay.startCheck, { deployment: site('old') });
  assert.equal(await outcome(call(b.ctx, relay.endCheck, { check: old.check, vouched: false })), 'ok');
  assert.equal(b.rows('checks').length, 0);
  assert.equal(b.rows('checkHolds').length, 0);
});

// Gemini's review (156): an install made today counted as known, so
// deployments someone registered could take the slots kept for real backends.
test("an install under a week old shares the made-up names' lane", async () => {
  const b = memoryBackend(RELAY);
  const r = registrar(b.ctx);
  const young = 'https://registered-today.convex.site';
  await establish(b.ctx, young);
  const h = held();
  const taking = Array.from({ length: MAX_NEW_CHECKS_IN_FLIGHT }, (_, n) => r.attempt(site(n), h.answer));
  await settle(600);
  assert.equal(await r.attempt(young, quickYes), 'limited');
  h.release();
  await Promise.all(taking);
});

test('established backends have their own lane, apart from made-up names', async () => {
  const b = memoryBackend(RELAY);
  const r = registrar(b.ctx);
  const known = Array.from({ length: MAX_KNOWN_CHECKS_IN_FLIGHT + 1 }, (_, n) => `https://known-${n}.convex.site`);
  for (const d of known) await establish(b.ctx, d);
  clock += NEW_INSTALL_MS;
  const h = held();
  const taking = known.slice(0, -1).map((d) => r.attempt(d, h.answer));
  await settle(600);
  assert.equal(going(b, true), MAX_KNOWN_CHECKS_IN_FLIGHT);
  assert.equal(await r.attempt(known.at(-1)!, quickYes), 'limited');
  // Made-up names still get theirs, and use none of the established ones'.
  assert.equal(await r.attempt(site('x'), quickYes), 'yes');
  h.release();
  await Promise.all(taking);
  assert.equal(await r.attempt(known.at(-1)!, quickYes), 'yes');
  assert.ok(KNOWN_CHECKS_PER_MINUTE > 0);
});

// Codex's second review (156): an hourly pool shared by established
// backends let someone naming twenty of them lock every other one out
// until the hour turned.
test('naming many established backends for an hour holds none of them up', async () => {
  const b = memoryBackend(RELAY);
  const r = registrar(b.ctx);
  const named = Array.from({ length: 20 }, (_, n) => `https://named-${n}.convex.site`);
  const other = 'https://unrelated-backend.convex.site';
  for (const d of [...named, other]) await establish(b.ctx, d);
  clock += NEW_INSTALL_MS;
  const start = clock;
  while (clock < start + 3_000_000) {
    for (const d of named) await r.attempt(d);
    clock += 10_000;
  }
  assert.ok(r.calls.length >= 1_200, `${r.calls.length}`);
  assert.equal(await r.attempt(other, quickYes), 'yes');
  assert.equal(await r.attempt(named[0]!, quickYes), 'yes');
});
