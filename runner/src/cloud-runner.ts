// Setting up the owner's cloud runner from the app (docs/cloud-runner.md):
// signing in to Fly (fly-connect.ts), then asking the backend for a machine
// in the app that made (convex/cloudHost.ts), and deleting it. Only the main
// Mac's runner does any of it, with the cloudRunner experiment on, and only
// for the person at the app: rpc-gate.ts refuses a thread's key.
//
// The app's Fly key goes to cloudHost:setUpCloud and nowhere else.
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import type { FlyConnect, FlyState } from './fly-connect.ts';
import { ErrorCode, RpcError } from './protocol.ts';
import { convexEnv, prodArgs, readConvexAdmin } from './convex-admin.ts';
import { CONVEX_BIN } from './convex-keys.ts';
import { convexScratchDir } from './runner-keys.ts';
import type { Clock, TimerHandle } from './clock.ts';

type Cloud = { runnerId: string; name: string; org: string; region: string; createdAt: number; keyExpiresAt: number; app: string; state: string; error?: string; refused?: true };
/** `logins`: this Mac's Claude logins it would get; `sharing`: whether it does (login-share.ts). */
export type CloudRunnerState = { fly: FlyState; runner?: Cloud; logins: string[]; sharing: boolean; github?: { code: string; url: string } };

export type CloudRunnerDeps = {
  // The experiment on, the owner key and a backend that has cloudHost.ts.
  on(): boolean;
  call(kind: 'action' | 'query' | 'mutation', fn: string, args: Record<string, unknown>): Promise<unknown>;
  fly: FlyConnect;
  runnerId: string;
  url: string;
  // The release this runner is, which the cloud one installs.
  commit(): string | undefined;
  setSealKey(): Promise<void>;
  logins: { emails(): string[]; on(runnerId: string): boolean; want(runnerId: string): void; forget(runnerId: string): void };
  // cloudRunner.changed, to the app and to threads waiting for it.
  changed(state: CloudRunnerState): void;
  // What to enter on GitHub so Cloud can fetch a repo (cloud-starts.ts).
  code(): { code: string; url: string } | undefined;
  clock: Clock;
  fetch?: typeof fetch;
};

const LOOK_MS = 3000;
const bad = (message: string) => new RpcError(ErrorCode.badParams, message);

type Cli = (args: string[], input?: string) => Promise<string>;

function convexCli(home: string, cwd: string): Cli {
  // Read once, so both calls go to the same deployment.
  const admin = readConvexAdmin(home);
  return (args, input = '') => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CONVEX_BIN, ...args, ...(args[0] === 'run' ? prodArgs(admin) : [])], { cwd, env: convexEnv(admin), stdio: ['pipe', 'pipe', 'ignore'], timeout: 60_000 });
    let out = '';
    child.stdout.setEncoding('utf8').on('data', (s: string) => (out += s));
    child.once('error', reject);
    child.once('close', (code) => (code === 0 ? resolve(out) : reject(new Error("Couldn't get your backend ready to keep the Fly key. Check this Mac can deploy to it."))));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

/**
 * BOX_SEAL_KEY, for a deployment without one: made here, given over stdin and
 * kept nowhere on this machine. The deployment this Mac deploys to is asked
 * who it is first: replacing another's key would lose everything it sealed.
 */
export async function setSealKey(home: string, url: string, cli?: Cli): Promise<void> {
  const cwd = convexScratchDir();
  try {
    const run = cli ?? convexCli(home, cwd);
    const at = JSON.parse(await run(['run', 'cloudHost:sealing', '{}'])) as { url: string; canSeal: boolean };
    if (at.url.replace(/\/$/, '') !== url.replace(/\/$/, '')) throw new Error("This Mac deploys to a different backend from the one it syncs with, so it can't set up a cloud runner.");
    if (!at.canSeal) await run(['env', 'set', 'BOX_SEAL_KEY'], crypto.randomBytes(32).toString('base64'));
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

export class CloudRunner {
  private deps: CloudRunnerDeps;
  private making = false;
  private said = '';
  private timer?: TimerHandle;
  private stopped = false;
  constructor(deps: CloudRunnerDeps) {
    this.deps = deps;
  }

  private mustBeOn(): void {
    if (!this.deps.on()) throw new RpcError(ErrorCode.notAllowed, "A cloud runner is set up from the main Mac, with its experiment on and your backend up to date.");
  }

  private async cloud(): Promise<{ canSeal: boolean; full: boolean; runner?: Cloud }> {
    return (await this.deps.call('query', 'cloudHost:cloud', {})) as { canSeal: boolean; full: boolean; runner?: Cloud };
  }

  async state(): Promise<CloudRunnerState> {
    this.mustBeOn();
    const { runner } = await this.cloud();
    const { logins } = this.deps;
    // It never got as far as having logins to keep: the next one is asked about them again.
    if (runner?.state === 'failed' && logins.on(runner.runnerId)) logins.forget(runner.runnerId);
    const github = this.deps.code();
    const state = { fly: this.deps.fly.state(), ...(runner ? { runner } : {}), logins: logins.emails(), sharing: Boolean(runner && logins.on(runner.runnerId)), ...(github ? { github } : {}) };
    // Being made or deleted, which the backend does by itself.
    if (runner && runner.state !== 'ready' && runner.state !== 'failed') this.again();
    const said = JSON.stringify(state);
    if (said !== this.said) {
      this.said = said;
      this.deps.changed(state);
    }
    return state;
  }

  /** Something may have changed: said to the app if it has. */
  look(): void {
    if (!this.stopped && this.deps.on()) void this.state().catch(() => this.again());
  }

  private again(): void {
    if (this.stopped) return;
    this.timer?.cancel();
    this.timer = this.deps.clock.setTimeout(() => this.look(), LOOK_MS);
  }

  /** The page on fly.io to open. */
  async connect(): Promise<{ url: string }> {
    this.mustBeOn();
    return this.deps.fly.start();
  }

  async cancel(): Promise<{ flySignedOut: boolean }> {
    this.mustBeOn();
    return { flySignedOut: await this.deps.fly.cancel() };
  }

  /** The runner is stopping: a Fly sign-in part way through is ended rather than left live, without holding the stop up for long. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.timer?.cancel();
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([this.deps.fly.cancel(), new Promise((resolve) => (timer = setTimeout(resolve, 5_000)))]);
    clearTimeout(timer);
  }

  /** Makes it, paid for by that organization. `flySignedOut` false: Fly still has the sign-in used, to remove there. */
  async create(orgId: string, shareLogins = false): Promise<{ flySignedOut: boolean }> {
    this.mustBeOn();
    if (this.making) throw bad('It is being set up already.');
    this.making = true;
    try {
      // Whatever can be known to fail is asked first: the Fly sign-in is spent on making the key.
      const { canSeal, full, runner } = await this.cloud();
      if (runner && runner.state !== 'failed') throw bad('There is a cloud runner already.');
      if (full) throw bad('You have as many other runners as there is room for. Remove one first (tb runner revoke).');
      if (!this.deps.url.startsWith('https://')) throw bad('A cloud runner needs a backend it can reach over https.');
      const commit = this.deps.commit();
      const there = commit && (await (this.deps.fetch ?? fetch)(`https://codeload.github.com/mikecann/threadbear/tar.gz/${commit}`, { method: 'HEAD', signal: AbortSignal.timeout(20_000) }).catch(() => undefined))?.ok;
      if (!there) throw bad("The cloud runner installs this Mac's release from GitHub, and it isn't there. Update Threadbear and try again.");
      if (!canSeal) await this.deps.setSealKey();
      const made = await this.deps.fly.createApp(orgId, this.deps.runnerId, this.deps.url);
      const runnerId = 'cloud-' + crypto.randomBytes(4).toString('hex');
      if (runner) this.deps.logins.forget(runner.runnerId);
      if (shareLogins) this.deps.logins.want(runnerId);
      const asked = this.deps.call('action', 'cloudHost:setUpCloud', {
        flyKey: made.key, keyExpiresAt: made.keyExpiresAt, app: made.app, org: made.org.name, region: made.region, commit,
        runnerId, name: 'Cloud', ownerRunnerId: this.deps.runnerId,
      });
      await asked.catch((e: unknown) => {
        this.deps.logins.forget(runnerId);
        // The only word they'd get that the sign-in is still there.
        throw made.revoked ? e : new Error(`${e instanceof Error ? e.message : 'It could not be set up.'} Fly also didn't end the sign-in, so remove it in your Fly account's tokens.`);
      });
      return { flySignedOut: made.revoked };
    } finally {
      this.making = false;
      this.look();
    }
  }

  /** `gone`: they say they've deleted its app on fly.io themselves, as Fly won't take its key any more. */
  async remove(runnerId: string, gone = false): Promise<Record<string, never>> {
    // With the experiment off too: one that's there is being paid for.
    if (!(await this.deps.call('mutation', 'cloudHost:removeCloud', { runnerId, ...(gone ? { gone: true } : {}) }))) throw bad('That cloud runner has gone already.');
    this.deps.logins.forget(runnerId);
    this.look();
    return {};
  }
}
