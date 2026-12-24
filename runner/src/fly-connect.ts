// Connecting a Fly account for a personal cloud runner, with no terminal
// (docs/cloud-runner.md, "Connect from the app"). The same browser sign-in
// flyctl does (superfly/flyctl webauth, PKCE): the person approves on fly.io
// and the browser hands a one-time code to a listener on this machine.
//
// What comes back is a login for their whole Fly account, so it's held in
// memory only, for as long as it takes them to pick who pays. It makes one
// app and a key that reaches that app alone, then it's revoked. Only the
// app's key leaves here. No token or code is ever in a log line or an error.
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Clock, TimerHandle } from './clock.ts';
import { realClock } from './clock.ts';
import { onlyForApp } from './fly-key.ts';

const API = 'https://api.fly.io';
/** How long Fly keeps a sign-in open. */
const SIGN_IN_MS = 15 * 60_000;
/** The app's key lasts a year, as the box image's does; a new sign-in makes another. */
const APP_KEY_HOURS = 8760;

type FlyOrg = { id: string; name: string; slug: string; personal: boolean; canPay: boolean };
export type FlyState =
  | { step: 'idle' }
  | { step: 'signIn'; url: string }
  | { step: 'choose'; email: string; orgs: FlyOrg[] }
  | { step: 'failed'; message: string };
/** `revoked` false: Fly still has the account login, for the person to remove themselves. */
export type FlyApp = { app: string; org: FlyOrg; region: string; key: string; keyExpiresAt: number; revoked: boolean };

type Deps = { fetch?: typeof fetch; clock?: Clock; changed?: () => void };
type Going = { url: string; server: http.Server; timer: TimerHandle };

const same = (a: string, b: string) => {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
const b64 = (n: number) => crypto.randomBytes(n).toString('base64url');

/** Fly takes its newer tokens (fm…) and older ones under different schemes. */
export function flyAuthorization(token: string): string {
  const bare = token.replace(/^(?:FlyV1|Bearer)\s+/i, '');
  return (/(?:^|,)fm(?:1r|1a|2)_/.test(bare) ? 'FlyV1 ' : 'Bearer ') + bare;
}

/**
 * The app a runner of this backend has in an organization. Fly's names are
 * shared by everyone, so it's a hash; the same each time, so a setup cut
 * short finds the app it made instead of making a second.
 */
export function cloudAppName(orgId: string, runnerId: string, url: string): string {
  return 'threadbear-' + crypto.createHash('sha256').update(JSON.stringify([orgId, runnerId, url])).digest('hex').slice(0, 20);
}

export class FlyConnect {
  private now: FlyState = { step: 'idle' };
  private going?: Going;
  private login?: string;
  private picking?: TimerHandle;
  private starting?: Promise<{ url: string }>;
  // Counts cancels, so a sign-in Fly was still opening knows it's been given up on.
  private cancels = 0;
  // A code being traded for a login. False: one that came too late to use, and Fly didn't say it has ended.
  private redeeming?: Promise<boolean>;
  private ending?: { token: string; ended: Promise<boolean> };
  // A login Fly hasn't said it has ended: asked for again at the next cancel or sign-in.
  private left?: string;
  private deps: Deps;
  constructor(deps: Deps = {}) {
    this.deps = deps;
  }

  state(): FlyState {
    return this.now;
  }

  private set(s: FlyState): void {
    this.now = s;
    this.deps.changed?.();
  }

  private async send(path: string, body: object, token?: string): Promise<{ status: number; json: Record<string, unknown> }> {
    let r: Response;
    try {
      r = await (this.deps.fetch ?? fetch)(API + path, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30_000), body: JSON.stringify(body),
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: flyAuthorization(token) } : {}) },
      });
    } catch {
      throw new Error("Couldn't reach Fly. Check your connection and try again.");
    }
    return { status: r.status, json: ((await r.json().catch(() => null)) ?? {}) as Record<string, unknown> };
  }

  // Fly's own words can quote what it was sent, so only the kind of failure is passed on.
  private async graphql<T>(token: string, query: string, variables: object = {}): Promise<{ data?: T; codes: string[] }> {
    const { status, json } = await this.send('/graphql', { query, variables }, token);
    if (status === 401 || status === 403) throw new Error('Fly has signed you out. Sign in again.');
    if (status !== 200) throw new Error(`Fly answered ${status}. Try again in a minute.`);
    const errors = Array.isArray(json.errors) ? (json.errors as { extensions?: { code?: unknown } }[]) : [];
    return { ...(json.data ? { data: json.data as T } : {}), codes: errors.map((e) => String(e?.extensions?.code ?? 'UNKNOWN')) };
  }

  /** Starts a sign-in and gives the page to open. Asked again while one is open, it's the same page. */
  start(): Promise<{ url: string }> {
    if (this.starting) return this.starting;
    const mine: Promise<{ url: string }> = this.begin().finally(() => {
      if (this.starting === mine) this.starting = undefined;
    });
    return (this.starting = mine);
  }

  private async begin(): Promise<{ url: string }> {
    if (this.going) return { url: this.going.url };
    const cancels = this.cancels;
    await this.end();
    if (cancels !== this.cancels) throw new Error('The Fly sign-in was cancelled.');
    const [verifier, state] = [b64(32), b64(16)];
    let sessionId = '';
    let taken = false;
    const server = http.createServer((req, res) => {
      // Anything on this machine can call it, with any words: one that isn't an address is just refused.
      const u = URL.canParse(req.url ?? '/', 'http://127.0.0.1') ? new URL(req.url ?? '/', 'http://127.0.0.1') : new URL('http://127.0.0.1/');
      // Fly's page also fetches this from https, so the browser asks first.
      res.setHeader('Access-Control-Allow-Origin', 'https://fly.io');
      res.setHeader('Access-Control-Allow-Private-Network', 'true');
      res.setHeader('Connection', 'close');
      if (req.method === 'OPTIONS') return void res.writeHead(204).end();
      const code = u.searchParams.get('code') ?? '';
      // Only as fly.io's page was told to call it, never through another name for this machine.
      const here = req.headers.host === `127.0.0.1:${(server.address() as AddressInfo | null)?.port}`;
      if (!here || req.method !== 'GET' || u.pathname !== '/callback' || !code || !sessionId || !same(u.searchParams.get('state') ?? '', state)) {
        return void res.writeHead(400, { 'Content-Type': 'text/plain' }).end('Not a sign-in Threadbear is waiting for.');
      }
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Fly is connected. Go back to Threadbear to carry on.');
      if (taken) return;
      taken = true;
      this.redeeming = this.redeem(server, sessionId, code, verifier).catch((e: unknown) => {
        if (this.going?.server === server) this.fail(e instanceof Error ? e.message : 'The Fly sign-in failed. Try again.');
        return true;
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    try {
      const { status, json } = await this.send('/api/v1/cli_sessions', {
        name: 'Threadbear', signup: false, target: 'auth', state, redirect_port: (server.address() as AddressInfo).port,
        code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
      });
      const page = typeof json.auth_url === 'string' && URL.canParse(json.auth_url) ? new URL(json.auth_url) : undefined;
      // Without PKCE the login would go to anyone who asked with the session's id.
      if (status !== 201 || json.pkce !== true || typeof json.id !== 'string' || page?.protocol !== 'https:' || page.hostname !== 'fly.io') {
        throw new Error(`Fly didn't start a sign-in (${status}). Try again in a minute.`);
      }
      if (cancels !== this.cancels) throw new Error('The Fly sign-in was cancelled.');
      sessionId = json.id;
      page.searchParams.set('auto_redirect', '1');
      const timer = (this.deps.clock ?? realClock).setTimeout(() => this.fail('The Fly sign-in ran out of time. Try again.'), SIGN_IN_MS);
      this.going = { url: page.href, server, timer };
      this.set({ step: 'signIn', url: page.href });
      return { url: page.href };
    } catch (e) {
      server.close();
      throw e;
    }
  }

  private async redeem(server: http.Server, id: string, code: string, verifier: string): Promise<boolean> {
    const { status, json } = await this.send(`/api/v1/cli_sessions/${encodeURIComponent(id)}/redeem`, { code, code_verifier: verifier }).catch((e: unknown) => {
      // No answer, and nobody waiting for one: there may be a login nobody has.
      if (this.going?.server !== server) return { status: 0, json: {} as Record<string, unknown> };
      throw e;
    });
    if (status === 0) return false;
    if (status !== 200 || typeof json.access_token !== 'string' || !json.access_token) throw new Error("Fly didn't accept that sign-in. Try again.");
    const token = json.access_token;
    // Cancelled while Fly answered: this login has nobody to use it.
    if (this.going?.server !== server) return this.revoke(token);
    this.login = token;
    const { data } = await this.graphql<{ viewer?: { email?: string }; organizations?: { nodes?: Record<string, unknown>[] } }>(
      token, 'query { viewer { ... on User { email } } organizations { nodes { id name slug rawSlug type billable isCreditCardSaved billingStatus } } }');
    if (this.going?.server !== server) return true;
    const orgs = (data?.organizations?.nodes ?? []).map((o): FlyOrg => ({
      id: String(o.id), name: String(o.name), slug: String(o.rawSlug ?? o.slug), personal: o.type === 'PERSONAL',
      canPay: (o.billable === true || o.isCreditCardSaved === true) && o.billingStatus !== 'DELINQUENT',
    }));
    if (!orgs.length) throw new Error("Fly didn't list any organizations for that account.");
    this.stopListening();
    this.waitForPick();
    this.set({ step: 'choose', email: data?.viewer?.email ?? '', orgs });
    return true;
  }

  // Their whole account's login isn't kept for a picker left open.
  private waitForPick(): void {
    this.picking?.cancel();
    this.picking = (this.deps.clock ?? realClock).setTimeout(() => this.fail('The Fly sign-in ran out of time. Try again.'), SIGN_IN_MS);
  }

  /**
   * Makes (or finds) the runner's own app in the organization they picked,
   * on a private network of its own, with a key for that app alone. The
   * account login is revoked once the key is made; until then a failure
   * leaves it, so trying again doesn't mean signing in again.
   */
  async createApp(orgId: string, runnerId: string, url: string): Promise<FlyApp> {
    this.picking?.cancel();
    try {
      return await this.makeApp(orgId, runnerId, url);
    } finally {
      if (this.login) this.waitForPick();
    }
  }

  private async makeApp(orgId: string, runnerId: string, url: string): Promise<FlyApp> {
    const token = this.login;
    const org = this.now.step === 'choose' ? this.now.orgs.find((o) => o.id === orgId) : undefined;
    if (!token || !org) throw new Error('Sign in to Fly first.');
    if (!org.canPay) throw new Error(`${org.name} has no way to pay on Fly yet. Add a card there first.`);
    const name = cloudAppName(orgId, runnerId, url);
    const find = async () => (await this.graphql<{ app?: { internalNumericId?: number; organization?: { id?: string } } | null }>(token, 'query($name: String!) { app(name: $name) { internalNumericId organization { id } } }', { name })).data?.app;
    let app = await find();
    if (!app) {
      await this.graphql(token, 'mutation($input: CreateAppInput!) { createApp(input: $input) { app { id } } }', { input: { organizationId: orgId, name, network: name } });
      // Asked, not taken from the answer: one that got lost still made it.
      app = await find();
    }
    if (app?.organization?.id !== orgId) throw new Error(`Fly couldn't make the app in ${org.name}. Try again.`);
    // Fly's nearest to this machine, which is where its owner is.
    const near = (await this.graphql<{ nearestRegion?: { code?: string } }>(token, 'query { nearestRegion { code } }')).data?.nearestRegion?.code;
    const keyExpiresAt = (this.deps.clock ?? realClock).now() + APP_KEY_HOURS * 3600_000;
    const made = await this.graphql<{ createLimitedAccessToken?: { limitedAccessToken?: { tokenHeader?: string } } }>(
      token,
      'mutation($input: CreateLimitedAccessTokenInput!) { createLimitedAccessToken(input: $input) { limitedAccessToken { tokenHeader } } }',
      { input: { name: 'Threadbear cloud runner', organizationId: orgId, profile: 'deploy', profileParams: { app_id: name }, expiry: `${APP_KEY_HOURS}h` } });
    const key = made.data?.createLimitedAccessToken?.limitedAccessToken?.tokenHeader;
    if (typeof key !== 'string' || !/^FlyV1 fm2_\S+$/.test(key)) throw new Error("Fly didn't give a key for the app. Try again.");
    const limited = onlyForApp(key, Number(app.internalNumericId));
    // Cancelled meanwhile: nothing has the key, and the app is empty.
    if (this.login !== token) throw new Error('The Fly sign-in was cancelled.');
    const revoked = await this.revoke(token);
    // Or while Fly was ending the login: nobody wants a machine now.
    if (this.login !== token) throw new Error('The Fly sign-in was cancelled.');
    this.login = undefined;
    this.set({ step: 'idle' });
    return { app: name, org, region: near && /^[a-z0-9]{3}$/.test(near) ? near : 'iad', key: limited, keyExpiresAt, revoked };
  }

  // Whether Fly has ended it. Asked a second time, as a login left behind reaches the whole account.
  private revoke(token: string): Promise<boolean> {
    // Two who want the same one ended get the one answer.
    if (this.ending?.token !== token) {
      this.left = token;
      const ended = this.logOut(token).then((yes) => {
        if (this.ending?.ended === ended) this.ending = undefined;
        if (yes && this.left === token) this.left = undefined;
        return yes;
      });
      this.ending = { token, ended };
    }
    return this.ending.ended;
  }

  private async logOut(token: string): Promise<boolean> {
    for (let n = 0; n < 2; n++) {
      try {
        const { data } = await this.graphql<{ logOut?: { ok?: boolean } }>(token, 'mutation { logOut(input: {}) { ok } }');
        if (data?.logOut?.ok === true) return true;
      } catch {
        // Again, then the caller says so.
      }
    }
    return false;
  }

  private stopListening(): void {
    this.picking?.cancel();
    this.picking = undefined;
    this.going?.timer.cancel();
    this.going?.server.close();
    // The answer just given still goes: one with nothing left to send is dropped.
    this.going?.server.closeIdleConnections();
    this.going = undefined;
  }

  private fail(message: string): void {
    this.stopListening();
    const token = this.login;
    this.login = undefined;
    this.set({ step: 'failed', message });
    if (token) void this.revoke(token).then((ended) => {
      if (!ended && this.now.step === 'failed' && this.now.message === message) this.set({ step: 'failed', message: `${message} Fly didn't answer, so the sign-in may still be listed in your Fly account's tokens.` });
    });
  }

  /** Gives up on it, wherever it's got to. False: Fly didn't say the login has ended. */
  cancel(): Promise<boolean> {
    this.cancels++;
    this.starting = undefined;
    return this.end();
  }

  private async end(): Promise<boolean> {
    this.stopListening();
    const token = this.login ?? this.left;
    this.login = undefined;
    if (this.now.step !== 'idle') this.set({ step: 'idle' });
    const late = this.redeeming;
    const ended = await Promise.all([token ? this.revoke(token) : true, late ?? true]);
    if (this.redeeming === late) this.redeeming = undefined;
    return ended.every(Boolean);
  }
}
