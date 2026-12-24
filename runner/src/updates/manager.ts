// Keeps the Claude and Codex CLIs up to date ("E. CLI updates" in
// docs/archive/step4-plan.md). It checks and installs by each provider's
// policy, never while a runner restart is pending, and reports everything
// through onChange so no RPC waits on an install.
//
// Updating is safe while turns run. Claude's installer keeps each version
// in its own file. Codex runs from Threadbear's own versioned copies
// (codex.ts), which nothing else touches. After an update the runner
// releases idle sessions on the old version (hooks.releaseIdle), and the
// rest move as their turns end; every new process starts the new version.
import fs from 'node:fs';
import path from 'node:path';
import { codexBeside, npmBeside } from '../platform.ts';
import type { Clock, TimerHandle } from '../clock.ts';
import type { Config } from '../config.ts';
import type { Logger } from '../log.ts';
import { paths } from '../config.ts';
import { AWAITING_CODEX } from '../adapters/codex/appserver.ts';
import type { CliPolicy, CliStatus, Provider } from '../protocol.ts';
import type { Provider as AnyProvider } from '../protocol.ts';
import { PROVIDERS } from '../protocol.ts';
import { cliName } from '../providers.ts';

// What this updates. An ACP agent's CLI isn't touched by Threadbear.
const MANAGED: readonly AnyProvider[] = ['claude', 'codex'];
import { claudeChannel, claudeInstalledVersion, claudeLatestVersion, runClaudeUpdate } from './claude.ts';
import { isStableCodexVersion } from './codex-provenance.ts';
import { CodexCopies, NPM_LATEST, codexPackageVersion, type CodexHold, type CodexResolver, type SurfaceCheck } from './codex.ts';
import { VERSION_RE, compareVersions, defaultExec, defaultFetchText, type Exec, type FetchText } from './exec.ts';
import { UpdateHistory, type ProviderState, type UpdatesFile } from './history.ts';

const FIRST_CHECK_MS = 60_000;
const CHECK_JITTER_MS = 5 * 60_000;
const LOOKUP_TIMEOUT_MS = 5_000;
const RUN_TIMEOUT_MS = 5 * 60_000;
const CLAUDE_LOCK_RETRY_MS = 10 * 60_000;
const CLAUDE_LOCK_TRIES = 3;
const RESTART_RETRY_MS = 60_000;

export type CliUpdatesHooks = {
  restartPending(): boolean;
  // Release sessions of that provider that are idle (no turn, approvals,
  // queued messages or background work) and not on keepVersion.
  releaseIdle(p: Provider, keepVersion: string): void;
  versionsInUse(p: Provider): { version: string; threadIds: string[] }[];
  // The real binary paths the runner's live Codex processes started.
  codexBinariesInUse(): string[];
  // A Codex version held back because its protocol lacks something the
  // runner uses: starts a thread that looks into it, and returns its id, so
  // Mike isn't left with an orange line and two buttons to guess between
  // (20 Nov 2026, 0.171.0 dropped currentTime/read). Undefined, or a
  // runner that can't land a fix (no checkout, or one that follows
  // GitHub's main), leaves the hold as it was.
  heldBack?(h: { version: string; current?: string; missing: string[]; added: string[] }): string | undefined;
  // Where that thread is: open, archived, or undefined once it's deleted.
  threadState?(threadId: string): 'open' | 'archived' | undefined;
};

export type CliUpdatesDeps = {
  cfg: Config;
  log: Logger;
  clock: Clock;
  hooks: CliUpdatesHooks;
  // From piece A (adapters/codex/appserver.ts and surface.ts): finding the
  // native binary in an install, the schema gate, and the version the
  // runner was tested against (installed when the latest fails the gate on
  // a first start).
  codex: { resolve: CodexResolver; checkSurface: SurfaceCheck; testedVersion: string; installArtifacts?: (folder: string, version: string) => Promise<void>; rememberChecks?: boolean };
  // A runner.notice warning (a version that keeps failing to start).
  notice?: (level: 'warning' | 'info', message: string) => void;
  exec?: Exec;
  fetchText?: FetchText;
  env?: NodeJS.ProcessEnv;
  execPath?: string; // the runner's Node: npm and the fallback codex sit next to it
  random?: () => number;
  // The ACP agents, with the experiment's switch.
  acp?: { providers: Provider[]; binary(p: Provider): string | undefined; updateArgs(p: Provider): string[] };
};

type UpdateOptions = { skipCandidate?: boolean; automatic?: boolean; version?: string; force?: boolean; bootstrap?: boolean };

const ACP_UPDATE_TIMEOUT_MS = 5 * 60_000;
// How long an ACP agent's "nothing newer" stands before Update is offered again.
export const ACP_CHECK_FRESH_MS = 24 * 60 * 60_000;

// An ACP agent's `--version`: OpenCode prints "1.18.23", Grok
// "grok 1.0.77 (50ca579fa996) [stable]". The first word that looks like a
// version (two numbers and a dot at least), else the whole output when
// it's one word. Antigravity's prints only build lines ("Built on Fri Oct
// 30 01:09:22 2026"), and until 24 Nov 2026 its row said "Antigravity 30".
export function acpVersion(stdout: string): string | undefined {
  const text = stdout.trim();
  return /(?:^|\s)v?(\d+\.\d[^\s]{0,57})/.exec(text)?.[1] ?? /^\S{1,60}$/.exec(text)?.[0];
}

// An install kept in a folder named for its version
// (~/.delegate/agy-acp/1.4.5/agy_acp_server.par), for an agent whose
// `--version` doesn't say.
export function versionFromFolder(binary: string): string | undefined {
  let real = binary;
  try {
    real = fs.realpathSync(binary);
  } catch {
    // The path as given.
  }
  const dir = path.basename(path.dirname(real));
  return /^v?(\d+\.\d+(?:\.\d+)*)$/.exec(dir)?.[1];
}

export class CliUpdates {
  private d: CliUpdatesDeps;
  private cfg: Config;
  // Codex's copies being read ahead (CodexCopies.prepare), which never fails.
  private preparing: Promise<void> = Promise.resolve();
  private exec: Exec;
  private fetchText: FetchText;
  private env: NodeJS.ProcessEnv;
  private execPath: string;
  private history: UpdateHistory;
  private copies: CodexCopies;
  private st: UpdatesFile;
  private installed: Partial<Record<Provider, string>> = {};
  private running: Partial<Record<Provider, Promise<void>>> = {};
  private work = new Set<Promise<void>>();
  private timers = new Map<string, TimerHandle>();
  private listeners = new Set<(clis: CliStatus[]) => void>();
  private retryOptions: Partial<Record<Provider, UpdateOptions>> = {};
  private stopped = false;
  // The Claude version before the one installed now, for the "go back" hint:
  // from Threadbear's update, or seen changing under it.
  private lastClaude?: string;
  // Held Codex versions already put through the gate again since this
  // runner started (recheckHold).
  private regated = new Set<string>();
  private rechecking?: Promise<void>;
  // A Codex install finished this run without leaving a copy, and whether
  // connected apps have been told (once a run). It stays a warning through
  // retries until a copy lands: one connecting mid-retry would otherwise
  // hear info, and nothing more if that failed too (Gemini's review).
  private codexGaveUp = false;
  private toldNoCodex = false;
  // The hold thread's state as last sent, so only a change re-sends the list.
  // The hold's thread and where it was, as status() last read it and as
  // the last clis.updated sent it: a read in between (clis.list) mustn't
  // pass for telling the app.
  private readThread?: { id: string; state?: 'open' | 'archived' };
  private sentThread?: { id: string; state?: 'open' | 'archived' };

  constructor(d: CliUpdatesDeps) {
    this.d = d;
    this.cfg = d.cfg;
    this.exec = d.exec ?? defaultExec;
    this.fetchText = d.fetchText ?? defaultFetchText;
    this.env = d.env ?? process.env;
    this.execPath = d.execPath ?? process.execPath;
    this.history = new UpdateHistory(d.cfg.home);
    this.st = this.history.read();
    this.copies = new CodexCopies({
      dir: path.join(d.cfg.home, 'tools', 'codex'),
      exec: this.exec,
      npmPath: npmBeside(this.execPath),
      resolve: d.codex.resolve,
      checkSurface: d.codex.checkSurface,
      tmpDir: paths.run(d.cfg.home),
      env: this.env,
      now: () => d.clock.now(),
      installArtifacts: d.codex.installArtifacts,
      rememberChecks: d.codex.rememberChecks,
    });
    // Codex's archives read now, while the runner loads its threads, rather
    // than when the first Codex process starts. prepare never fails.
    // With updates off the Updates panel still shows the previous copy.
    if (this.managedCodex()) this.preparing = this.copies.prepare({ current: !this.configOff('codex') });
    // A previous update that was running when the runner stopped didn't
    // finish; say so rather than show it running forever.
    for (const p of PROVIDERS) {
      const u = this.st[p]?.update;
      if (u && (u.state === 'running' || u.state === 'waiting')) this.st[p]!.update = { ...u, state: 'failed', message: 'The runner stopped before this finished.' };
    }
  }

  start(): void {
    this.stopped = false;
    if (this.managedCodex() && this.copies.cleanPartials().length) this.d.log.info('cli updates: removed an unfinished Codex install');
    this.track('claude', this.refreshInstalled());
    for (const p of this.acpProviders()) this.track(p, this.refreshAcp(p));
    // No copy of its own yet (a first start): install one now rather than
    // after the first check, as Codex threads can't start until it's there.
    // The check a minute on finds it running (startUpdate) or there.
    if (this.installsFirstCodex() && !this.copies.currentVersion()) this.track('codex', this.runCheck('codex', false));
    this.schedule('check', FIRST_CHECK_MS);
    this.schedule('checkCodex', FIRST_CHECK_MS);
  }

  stop(): void {
    this.stopped = true;
    this.copies.stopPreparing();
    for (const t of this.timers.values()) t.cancel();
    this.timers.clear();
  }

  // Resolves once nothing is checking or installing (for tests and for a
  // clean shutdown).
  // Resolves once the read-ahead of Codex's copies is done (it never fails),
  // so the statuses taken first at a start don't wait on it synchronously.
  prepared(): Promise<void> {
    return this.preparing;
  }

  async settled(): Promise<void> {
    await this.preparing;
    while (this.work.size) await Promise.allSettled([...this.work]);
  }

  // What the next Codex process should start: the binary set by hand, else
  // Threadbear's own `current`, else (before the first copy is installed,
  // or with updates off, as in tests and dev runners) the codex next to the
  // runner's own Node. Never ~/.local/bin/codex.
  codexBinary(): string {
    if (this.cfg.codexPath) return this.cfg.codexPath;
    if (!this.configOff('codex') && this.copies.currentVersion()) return this.copies.currentLink;
    // With nonessential traffic off Threadbear installs nothing, so the codex
    // you installed beside the runner's Node is the one (missingCodexNotice).
    if (this.managedCodex() && this.policy('codex') !== 'off' && !this.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC) return path.join(this.copies.dir, AWAITING_CODEX);
    return this.fallbackCodex();
  }

  // What to tell the apps when the Codex binary new sessions would start
  // isn't there, or undefined. While Threadbear's own first copy is on its
  // way that's only a note (the apps keep info out of the error bar, and a
  // warning sat there after the copy landed, 14 Nov); a warning once an
  // install finished without one, or when nothing will put it there.
  missingCodexNotice(): { level: 'info' | 'warning'; message: string } | undefined {
    const start = this.codexBinary();
    if (path.basename(start) !== AWAITING_CODEX && fs.existsSync(this.d.codex.resolve(start).command)) return undefined;
    if (this.cfg.codexPath) return { level: 'warning', message: `The codex CLI isn't at ${this.cfg.codexPath} (codexPath in runner.json), so Codex threads can't start.` };
    if (this.policy('codex') === 'off') return { level: 'warning', message: `The codex CLI isn't at ${start}, so Codex threads can't start. Install @openai/codex next to the runner's Node, or set codexPath in runner.json.` };
    if (this.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC) return { level: 'warning', message: `The codex CLI isn't at ${start}, so Codex threads can't start. With CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC set, Threadbear doesn't install its own copy: install @openai/codex next to the runner's Node, or set codexPath in runner.json.` };
    if (!this.installsFirstCodex()) return { level: 'warning', message: `The codex CLI isn't at ${start}, so Codex threads can't start until Threadbear has installed its own copy: set Codex's updates to Automatic in Usage and it installs one.` };
    if (this.codexGaveUp) return { level: 'warning', message: `The codex CLI isn't at ${start}, so Codex threads can't start: installing Threadbear's own copy didn't work (Usage says why). It tries again at the next five-minute check.` };
    return { level: 'info', message: `The codex CLI isn't at ${start} yet, so Codex threads can't start until Threadbear has installed its own copy (Usage shows how that's going).` };
  }

  list(): CliStatus[] {
    return [...MANAGED.map((p) => this.status(p)), ...this.acpProviders().map((p) => this.acpStatus(p))];
  }

  check(p?: Provider): CliStatus[] {
    if (p && !MANAGED.includes(p)) {
      if (this.acpProviders().includes(p)) this.track(p, this.refreshAcp(p));
      return this.list();
    }
    for (const prov of p ? [p] : MANAGED) this.track(prov, this.runCheck(prov, true));
    if (!p) for (const prov of this.acpProviders()) this.track(prov, this.refreshAcp(prov));
    return this.list();
  }

  update(p: Provider, o: { version?: string; force?: boolean } = {}): CliStatus[] {
    if (!MANAGED.includes(p)) {
      if (this.acpProviders().includes(p) && !this.configOff(p)) this.track(p, this.updateAcp(p));
      return this.list();
    }
    if (p === 'codex') this.cancelCodexRetry();
    this.startUpdate(p, o);
    return this.list();
  }

  setPolicy(p: Provider, policy: CliPolicy): CliStatus[] {
    if (!MANAGED.includes(p)) return this.list();
    if (p === 'codex' && policy !== 'auto' && this.retryOptions.codex?.automatic) this.cancelCodexRetry();
    this.ps(p).policy = policy;
    this.save();
    this.changed();
    if (policy === 'auto') this.track(p, this.runCheck(p, false));
    return this.list();
  }

  onChange(fn: (clis: CliStatus[]) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  // The runner tells this whether a session on `version` got as far as the
  // CLI's init (Claude) or initialize (Codex). Two failures in a row on a
  // version it just moved to send a warning, once. The version can be
  // unknown (Antigravity's --version gives only its build date): that warns
  // too, by name.
  sessionStarted(p: Provider, version: string | undefined, ok: boolean): void {
    const s = this.ps(p);
    if (ok) {
      // One that got going can say a version the failures couldn't know.
      if (s.startFailures && (s.startFailures.version === undefined || s.startFailures.version === version)) {
        delete s.startFailures;
        this.save();
      }
      return;
    }
    const f = s.startFailures && s.startFailures.version === version ? s.startFailures : { version, count: 0 };
    f.count++;
    s.startFailures = f;
    if (f.count >= 2 && !f.warned) {
      f.warned = true;
      // Going back only to a version other than the broken one, and for
      // Codex only when Threadbear's own copy is what runs.
      const prev = p === 'codex' && this.codexBinary() === this.copies.currentLink ? this.copies.state().previous : undefined;
      const back = this.lastClaude && this.lastClaude !== version ? this.lastClaude : '<version>';
      const name = version ? `${cliName(p)} ${version}` : cliName(p);
      const message =
        p === 'claude'
          ? `${name} failed to start twice. To go back: claude install ${back}`
          : `${name} failed to start twice.${prev && prev !== version && this.copies.has(prev) ? ` Go back to ${prev} in Usage.` : ''}`;
      this.d.notice?.('warning', message);
      this.history.append({ at: this.iso(), provider: p, action: 'notice', ok: false, version, message });
    }
    this.save();
  }

  // ---- status

  // ---- The ACP agents (adapters/acp/): only what can be known without a
  // version feed. Never updated without being asked.

  private acpProviders(): Provider[] {
    const acp = this.d.acp;
    return acp ? acp.providers.filter((p) => acp.binary(p)) : [];
  }

  private acpStatus(p: Provider): CliStatus {
    const installedVersion = this.installed[p];
    const s = this.st[p] ?? {};
    // With no version feed, Update asking the agent's own updater is the
    // only check there is. When that found nothing newer (or just
    // installed it) in the last day, say it's up to date, as a feed would:
    // before 17 Nov the row kept its Update button and a press that found
    // nothing just spun and came back, saying nothing.
    const u = s.update;
    const fresh =
      !!installedVersion &&
      (u?.state === 'unchanged' || u?.state === 'succeeded') &&
      u.targetVersion === installedVersion &&
      !!u.finishedAt &&
      this.d.clock.now() - Date.parse(u.finishedAt) < ACP_CHECK_FRESH_MS;
    return {
      provider: p,
      path: this.d.acp!.binary(p) ?? '',
      managedBy: 'cli',
      status: fresh ? 'current' : 'unknown',
      policy: 'off',
      // An agent with no updater of its own (Antigravity) can't be updated here.
      canUpdateNow: (this.d.acp?.updateArgs(p).length ?? 0) > 0,
      inUse: this.d.hooks.versionsInUse(p),
      ...(installedVersion ? { installedVersion } : {}),
      ...(fresh ? { latestVersion: installedVersion, checkedAt: u!.finishedAt } : {}),
      ...(u ? { update: { ...u } } : {}),
    };
  }

  private async refreshAcp(p: Provider): Promise<void> {
    const binary = this.d.acp?.binary(p);
    if (!binary) return;
    const r = await this.exec(binary, ['--version'], { timeoutMs: LOOKUP_TIMEOUT_MS });
    const version = (r.code === 0 ? acpVersion(r.stdout) : undefined) ?? versionFromFolder(binary);
    if (version && this.installed[p] !== version) {
      this.installed[p] = version;
      this.changed();
    }
  }

  private async updateAcp(p: Provider): Promise<void> {
    const binary = this.d.acp?.binary(p);
    if (!binary || this.ps(p).update?.state === 'running') return;
    // One with no updater of its own (Antigravity): a new version is a new download.
    if (!this.d.acp!.updateArgs(p).length) return this.finish(p, { state: 'unchanged', message: `${cliName(p)} has no updater: download a new version yourself.` });
    this.setUpdate(p, { state: 'running', message: `Updating ${cliName(p)}` });
    await this.refreshAcp(p);
    const before = this.installed[p];
    const r = await this.exec(binary, this.d.acp!.updateArgs(p), { timeoutMs: ACP_UPDATE_TIMEOUT_MS });
    await this.refreshAcp(p);
    const now = this.installed[p];
    if (r.code !== 0) {
      this.history.append({ at: this.iso(), provider: p, action: 'update', ok: false, message: 'failed', output: r.stderr || r.stdout });
      return this.finish(p, { state: 'failed', message: failureLine(r.stderr || r.stdout) || `${cliName(p)} didn't update.` });
    }
    this.history.append({ at: this.iso(), provider: p, action: 'update', ok: true, ...(now ? { version: now } : {}), message: `from ${before ?? 'unknown'}` });
    this.finish(p, { state: now && now !== before ? 'succeeded' : 'unchanged', ...(now ? { targetVersion: now } : {}) });
    if (now && now !== before) this.d.hooks.releaseIdle(p, now);
  }

  private status(p: Provider): CliStatus {
    const s = this.st[p] ?? {};
    const installedVersion = this.installed[p];
    const latestVersion = s.latestVersion;
    const codexState = p === 'codex' && this.managedCodex() ? this.copies.state() : undefined;
    const hold = codexState?.hold;
    const binary = p === 'claude' ? this.cfg.claudePath : this.codexBinary();
    let status: CliStatus['status'];
    if (!installedVersion) status = fs.existsSync(binary) ? 'unknown' : 'missing';
    else if (hold && latestVersion === hold.version && compareVersions(installedVersion, hold.version) < 0) status = 'held';
    else if (!latestVersion) status = 'unknown';
    else status = compareVersions(installedVersion, latestVersion) < 0 ? 'behind' : 'current';
    const out: CliStatus = {
      provider: p,
      path: binary,
      managedBy: p === 'claude' ? 'cli' : this.cfg.codexPath ? 'none' : 'threadbear',
      status,
      policy: this.policy(p),
      inUse: this.d.hooks.versionsInUse(p),
    };
    if (installedVersion) out.installedVersion = installedVersion;
    if (latestVersion) out.latestVersion = latestVersion;
    if (codexState?.previous && this.copies.has(codexState.previous)) out.previousVersion = codexState.previous;
    if (s.checkedAt) out.checkedAt = s.checkedAt;
    if (hold) {
      const { added: _added, threadId, ...shown } = hold;
      out.hold = shown;
      // A deleted thread isn't linked; an archived one is, as what it found.
      const state = threadId ? this.d.hooks.threadState?.(threadId) : undefined;
      this.readThread = threadId ? { id: threadId, state } : undefined;
      if (threadId && state) out.hold.threadId = threadId;
      if (state === 'open') out.hold.investigating = true;
    } else if (p === 'codex') {
      this.readThread = undefined;
    }
    if (s.update) out.update = { ...s.update };
    return out;
  }

  // THREADBEAR_CLI_UPDATES=off (tests, dev runners) and runner.json's own
  // "off" can't be turned on from the app; a Codex binary set by hand is
  // never updated.
  private policy(p: Provider): CliPolicy {
    if (this.configOff(p)) return 'off';
    if (p === 'codex' && this.cfg.codexPath) return 'off';
    return this.st[p]?.policy ?? this.cfg.cliUpdates[p] ?? 'off';
  }

  private configOff(p: Provider): boolean {
    return this.env.THREADBEAR_CLI_UPDATES === 'off' || this.cfg.cliUpdates[p] === 'off';
  }

  private managedCodex(): boolean {
    return !this.cfg.codexPath;
  }

  // Whether a check installs Threadbear's own Codex when there's no copy
  // yet (runCheck): updates on auto, and version lookups allowed.
  private installsFirstCodex(): boolean {
    return this.managedCodex() && this.policy('codex') === 'auto' && !this.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC;
  }

  private fallbackCodex(): string {
    return codexBeside(this.execPath);
  }

  private async refreshInstalled(provider?: Provider): Promise<void> {
    const claude = provider === 'codex' ? this.installed.claude : await claudeInstalledVersion(this.cfg.claudePath, this.exec).catch(() => undefined);
    const bin = this.codexBinary();
    const codex = bin === this.copies.currentLink ? this.copies.currentVersion() : codexPackageVersion(bin);
    const changed = claude !== this.installed.claude || codex !== this.installed.codex;
    if (claude && this.installed.claude && claude !== this.installed.claude) this.lastClaude = this.installed.claude;
    this.installed = { ...this.installed, claude, codex };
    if (changed) this.changed();
  }

  // ---- checking

  private schedule(name: string, ms: number): void {
    if (this.stopped) return;
    this.timers.get(name)?.cancel();
    this.timers.set(
      name,
      this.d.clock.setTimeout(() => {
        this.timers.delete(name);
        if (name === 'check') {
          this.track('claude', this.runCheck('claude', false));
          const jitter = Math.floor((this.d.random ?? Math.random)() * CHECK_JITTER_MS);
          this.schedule('check', this.cfg.cliUpdates.checkMinutes * 60_000 + jitter);
        } else if (name === 'checkCodex') {
          this.track('codex', this.runCheck('codex', false));
          this.schedule(name, 5 * 60_000);
        } else if (name.startsWith('retry:')) {
          const [, p, attempt] = name.split(':') as [string, Provider, string];
          const o = this.retryOptions[p] ?? {};
          delete this.retryOptions[p];
          this.startUpdate(p, o, Number(attempt));
        }
      }, ms),
    );
  }

  private async runCheck(p: Provider, asked: boolean): Promise<void> {
    if (this.policy(p) === 'off' && !asked) return;
    await this.refreshInstalled(p);
    if (this.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC) return;
    try {
      const latest =
        p === 'claude'
          ? await claudeLatestVersion(this.fetchText, claudeChannel(this.cfg.claudeMainDir), LOOKUP_TIMEOUT_MS)
          : (JSON.parse(await this.fetchText(NPM_LATEST, LOOKUP_TIMEOUT_MS)) as { version?: unknown }).version;
      const s = this.ps(p);
      // npm supplies a candidate. install() requires independent proof before use.
      if (typeof latest === 'string' && (p === 'codex' && this.managedCodex() ? isStableCodexVersion(latest) : VERSION_RE.test(latest))) {
        if (latest !== s.latestVersion) this.history.append({ at: this.iso(), provider: p, action: 'check', ok: true, version: latest });
        s.latestVersion = latest;
      }
      s.checkedAt = this.iso();
      this.save();
      this.changed();
    } catch (e) {
      // The last known value stays.
      this.d.log.info('cli updates: version check failed', { provider: p, error: (e as Error).message });
    }
    // After the lookup, so a newer release can make the hold moot, but not
    // inside it: the kept copy needs no network.
    if (p === 'codex' && this.managedCodex() && this.policy(p) !== 'off') await this.recheckHold();
    if (this.policy(p) !== 'auto') return;
    const latest = this.st[p]?.latestVersion;
    if (p === 'codex' && !asked && latest) {
      // A successful fallback overwrites the displayed status, but the
      // install history remembers which candidate failed across restarts.
      const last = this.copies.state().installs.findLast((row) => row.version === latest);
      if (last?.result === 'failed' && this.d.clock.now() - Date.parse(last.at) < 30 * 60_000) {
        if (!this.copies.currentVersion()) this.startUpdate('codex', { automatic: true, bootstrap: true, skipCandidate: true });
        return;
      }
    }
    if (p === 'codex' && this.managedCodex() && !this.copies.currentVersion()) {
      // First start with updates on: install a copy of our own.
      this.startUpdate('codex', { bootstrap: true, automatic: true });
      return;
    }
    const installed = this.installed[p];
    if (!latest || !installed || compareVersions(installed, latest) >= 0) return;
    if (p === 'codex' && this.copies.state().hold?.version === latest) return;
    this.startUpdate(p, { automatic: true });
  }

  // A protocol hold goes through the gate again once per runner start: the
  // runner restarts on every landing, and that landing may be the fix that
  // takes what the new version dropped off the runner's lists. Through now,
  // the hold goes and the check carries on to install it like any update.
  // Still held, it gets a thread looking into it if it never had one (a
  // hold from before heldBack existed), unless a newer release has come
  // out, which the update goes to instead.
  //
  // One at a time, and never beside an install: updateCodex waits for it,
  // and it skips while one runs, so an "Update anyway" or "Go back" can't
  // have its hold cleared under it. Only a gate that answered counts: a
  // timeout leaves it to the next check.
  private recheckHold(): Promise<void> {
    this.rechecking ??= this.recheckHoldNow().finally(() => {
      this.rechecking = undefined;
    });
    return this.rechecking;
  }

  private async recheckHoldNow(): Promise<void> {
    const hold = this.copies.state().hold;
    if (!hold?.missing?.length || this.stopped) return;
    if (!this.regated.has(hold.version)) {
      if (this.running.codex || !this.copies.lock()) return;
      try {
        const r = await this.copies.regate(hold.version);
        const now = this.copies.state().hold;
        if (!r || this.stopped || !sameHold(now, hold)) return;
        this.regated.add(hold.version);
        if (!r.missing.length) {
          this.copies.clearHold(hold.version);
          this.history.append({ at: this.iso(), provider: 'codex', action: 'hold', ok: true, version: hold.version, message: 'cleared: the runner no longer needs what it lacked' });
          this.d.log.info('cli updates: a held Codex version passes the check now', { version: hold.version });
          this.changed();
          return;
        }
        if (r.missing.join('\n') !== hold.missing.join('\n')) {
          this.copies.updateHold(hold.version, { missing: r.missing, added: r.added.length ? r.added : undefined });
          this.changed();
        }
      } finally {
        this.copies.unlock();
      }
    }
    // An install asked for meanwhile (Update anyway, Go back) settles the
    // hold itself; a newer release is what the update goes to instead.
    const latest = this.st.codex?.latestVersion;
    if (this.running.codex || (latest && compareVersions(latest, hold.version) > 0)) return;
    this.investigate(hold.version);
  }

  // One thread per held version: archived without a fix, the hold stays
  // with Update anyway, and no second thread starts.
  private investigate(version: string): void {
    const hold = this.copies.state().hold;
    if (!this.d.hooks.heldBack || hold?.version !== version || !hold.missing?.length || hold.threadId) return;
    try {
      const threadId = this.d.hooks.heldBack({ version, current: this.copies.currentVersion(), missing: hold.missing, added: hold.added ?? [] });
      if (!threadId) return;
      this.copies.updateHold(version, { threadId });
      this.d.log.info('cli updates: started a thread on the held Codex version', { version, threadId });
      this.changed();
    } catch (e) {
      this.d.log.warn('cli updates: could not start a thread on the held Codex version', { version, error: (e as Error).message });
    }
  }

  // A thread was archived, brought back or deleted: when it's the one on
  // the hold, the row's "investigating" changes with it, and nothing else
  // would tell the app until the next check.
  // Every thread's every summary change comes through here, so it goes by
  // what status() last saw rather than reading state.json.
  threadChanged(threadId: string): void {
    if (threadId !== this.sentThread?.id) return;
    if (this.d.hooks.threadState?.(threadId) === this.sentThread.state) return;
    this.changed();
  }

  // ---- updating

  private cancelCodexRetry(): void {
    if (!this.retryOptions.codex) return;
    delete this.retryOptions.codex;
    const name = 'retry:codex:1';
    this.timers.get(name)?.cancel();
    this.timers.delete(name);
    this.setUpdate('codex', { state: 'unchanged', finishedAt: this.iso() });
  }

  private startUpdate(p: Provider, o: UpdateOptions, attempt = 1): void {
    if (this.running[p] || this.stopped) return;
    if (p === 'codex' && o.automatic && this.policy(p) !== 'auto') return;
    const target = o.version ?? this.st[p]?.latestVersion;
    if (this.d.hooks.restartPending()) {
      this.setUpdate(p, { state: 'waiting', targetVersion: target, waitingFor: ['the runner restart'] });
      this.retryOptions[p] = o;
      this.schedule(`retry:${p}:${attempt}`, RESTART_RETRY_MS);
      return;
    }
    this.setUpdate(p, { state: 'running', targetVersion: target });
    const promise = (p === 'claude' ? this.updateClaude(attempt) : this.updateCodex(o)).catch((e: Error) => {
      this.d.log.error('cli updates: update failed', { provider: p, error: e.message });
      this.finish(p, { state: 'failed', targetVersion: target, message: e.message });
    });
    this.running[p] = promise;
    this.track(
      p,
      promise.finally(() => {
        delete this.running[p];
      }),
    );
  }

  private async updateClaude(attempt: number): Promise<void> {
    const before = this.installed.claude;
    const r = await runClaudeUpdate({ claudePath: this.cfg.claudePath, cwd: paths.run(this.cfg.home), exec: this.exec, env: this.env, timeoutMs: RUN_TIMEOUT_MS });
    const target = this.st.claude?.latestVersion;
    if (r.kind === 'updated') {
      this.lastClaude = r.from ?? before;
      this.installed.claude = r.to;
      this.history.append({ at: this.iso(), provider: 'claude', action: 'update', ok: true, version: r.to, message: `from ${r.from ?? 'unknown'}`, output: r.output });
      this.finish('claude', { state: 'succeeded', targetVersion: r.to });
      this.d.hooks.releaseIdle('claude', r.to);
    } else if (r.kind === 'locked') {
      // Another Claude (T3, Token Stats, a terminal) holds the installer's
      // lock. Nothing happened; try again in a while.
      this.history.append({ at: this.iso(), provider: 'claude', action: 'update', ok: false, message: 'installer busy', output: r.output });
      if (attempt < CLAUDE_LOCK_TRIES) {
        this.setUpdate('claude', { state: 'waiting', targetVersion: target, waitingFor: ['another Claude Code process'], message: 'Another Claude Code process is installing. Trying again in 10 minutes.' });
        this.schedule(`retry:claude:${attempt + 1}`, CLAUDE_LOCK_RETRY_MS);
      } else this.finish('claude', { state: 'failed', targetVersion: target, message: `Another Claude Code process kept the installer busy ${CLAUDE_LOCK_TRIES} times.` });
    } else if (r.kind === 'unchanged') {
      this.history.append({ at: this.iso(), provider: 'claude', action: 'update', ok: true, version: r.version, message: 'unchanged', output: r.output });
      this.finish('claude', { state: 'unchanged', targetVersion: r.version });
    } else {
      this.history.append({ at: this.iso(), provider: 'claude', action: 'update', ok: false, message: r.message, output: r.output });
      this.finish('claude', { state: 'failed', targetVersion: target, message: r.message });
    }
    await this.refreshInstalled();
  }

  private async updateCodex(o: UpdateOptions): Promise<void> {
    if (!this.managedCodex()) {
      this.finish('codex', { state: 'failed', message: 'codexPath is set by hand, so Threadbear leaves that Codex alone.' });
      return;
    }
    // With no copy yet, a plain Update is a first install like a check's:
    // the newest built-in version when the latest isn't known (lookups off, or
    // pressed while the first install looks it up) or is held (reviews).
    if (!o.version && !o.force && !this.copies.currentVersion()) o = { ...o, bootstrap: true };
    const target = o.version ?? this.st.codex?.latestVersion ?? (o.bootstrap ? this.copies.newestPin() ?? this.d.codex.testedVersion : undefined);
    if (!target) {
      this.finish('codex', { state: 'failed', message: "The latest Codex version isn't known yet." });
      return;
    }
    // A recheck of a hold under way finishes first (recheckHold).
    await this.rechecking?.catch(() => undefined);
    if (!this.copies.lock()) {
      this.finish('codex', { state: 'failed', targetVersion: target, message: 'Another runner on this home is installing Codex.' });
      return;
    }
    try {
      if (o.skipCandidate) await this.installFallback(target, o);
      else await this.installCodex(target, o);
    } finally {
      this.copies.unlock();
    }
  }

  private async installFallback(target: string, o: UpdateOptions): Promise<void> {
    const pin = this.copies.newestPin();
    if (pin && compareVersions(pin, target) < 0) return this.installCodex(pin, o);
    return this.installCodex(this.d.codex.testedVersion, { ...o, bootstrap: false });
  }

  private async installCodex(target: string, o: UpdateOptions): Promise<void> {
    if (o.automatic && (this.stopped || this.policy('codex') !== 'auto')) return this.setUpdate('codex', { state: 'unchanged', finishedAt: this.iso() });
    const state = this.copies.state();
    // "Go back": an older version asked for by name. The one left behind
    // is held, or the next check would put it straight back from its kept
    // folder. A newer one still goes through the gate; force installs it.
    const from = this.copies.currentVersion();
    const wentBackFrom = o.version !== undefined && from && compareVersions(target, from) < 0 ? from : undefined;
    if (this.copies.currentVersion() === target) {
      this.finish('codex', { state: 'unchanged', targetVersion: target });
      return;
    }
    // Several kept versions may have failed the protocol check. Only the
    // newest hold is displayed, so recheck before reusing any other copy.
    const kept = this.copies.has(target);
    if (kept && o.force) {
      this.activateCodex(target, [], wentBackFrom);
      return;
    }
    if (kept && state.hold?.version === target) {
      // A first start whose latest was held and kept, and whose tested
      // version didn't install then: that's still the one to try.
      if (o.bootstrap && target !== this.d.codex.testedVersion && !this.copies.currentVersion()) return this.installFallback(target, o);
      this.finish('codex', { state: 'unchanged', targetVersion: target, message: `Codex ${target} is held back because ${state.hold.reason}.` });
      return;
    }
    this.setUpdate('codex', { state: 'running', targetVersion: target, message: `Installing Codex ${target}` });
    const r = kept ? await this.copies.checkKept(target) : await this.copies.install(target, { force: o.force });
    if (o.automatic && (this.stopped || this.policy('codex') !== 'auto')) return this.setUpdate('codex', { state: 'unchanged', finishedAt: this.iso() });
    if (r.kind === 'failed') {
      this.copies.cleanPartials();
      if (!unpublished(r.output, target)) this.copies.recordFailure(target, r.message);
      this.history.append({ at: this.iso(), provider: 'codex', action: 'install', ok: false, version: target, message: r.message, output: r.output });
      // On a first start, a latest that won't install still leaves the
      // tested version to try.
      if (o.bootstrap && target !== this.d.codex.testedVersion && !this.copies.currentVersion()) return this.installFallback(target, o);
      // npm's "latest" can name a release minutes before its download is
      // up (0.172.0 on 24 Nov). Not a failure: the next check tries again.
      if (unpublished(r.output, target)) {
        this.finish('codex', { state: 'unchanged', targetVersion: target, message: `Codex ${target} isn't ready to download yet; the next check tries again.` });
        return;
      }
      this.finish('codex', { state: 'failed', targetVersion: target, message: r.message });
      return;
    }
    this.history.append({ at: this.iso(), provider: 'codex', action: 'install', ok: true, version: target, output: r.output });
    if (r.kind === 'held') {
      // A fallback that also fails must not replace the newer hold.
      if (state.hold && compareVersions(state.hold.version, target) > 0) {
        if (o.bootstrap && target !== this.d.codex.testedVersion) return this.installFallback(target, o);
        return this.finish('codex', { state: 'unchanged', targetVersion: target, message: `Codex ${target} is incompatible` });
      }
      const reason = 'the app-server protocol changed';
      this.copies.setHold({ version: target, reason, missing: r.missing, ...(r.added.length ? { added: r.added } : {}) });
      this.regated.add(target);
      this.investigate(target);
      this.history.append({ at: this.iso(), provider: 'codex', action: 'hold', ok: false, version: target, message: reason, missing: r.missing, added: r.added });
      this.d.log.warn('cli updates: Codex held back', { version: target, missing: r.missing });
      if (o.bootstrap && target !== this.d.codex.testedVersion && !this.copies.currentVersion()) return this.installFallback(target, o);
      this.finish('codex', { state: 'unchanged', targetVersion: target, message: `Codex ${target} is held back because ${reason}.` });
      return;
    }
    this.activateCodex(target, r.added, wentBackFrom);
  }

  private activateCodex(version: string, added: string[], wentBackFrom?: string): void {
    const { previous } = this.copies.activate(version);
    if (wentBackFrom) {
      const reason = 'you went back from it';
      this.copies.setHold({ version: wentBackFrom, reason });
      this.history.append({ at: this.iso(), provider: 'codex', action: 'hold', ok: true, version: wentBackFrom, message: reason });
    }
    this.installed.codex = version;
    this.history.append({ at: this.iso(), provider: 'codex', action: 'activate', ok: true, version, message: previous ? `from ${previous}` : undefined, ...(added.length ? { added } : {}) });
    this.finish('codex', { state: 'succeeded', targetVersion: version });
    this.d.hooks.releaseIdle('codex', version);
    this.track('codex', this.cleanupCodex());
  }

  // Old versions go once nothing runs them; the next activation or start
  // tries again for one still in use.
  private async cleanupCodex(): Promise<void> {
    // Every process's command line: ps, or on Windows (no ps) PowerShell's
    // process table, which says the same, in UTF-8 (it writes the console's
    // code page otherwise, and C:\\Users\\José would come back garbled and
    // match nothing).
    const ps =
      process.platform === 'win32'
        ? await this.exec(path.join(this.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', '[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-CimInstance Win32_Process | ForEach-Object { $_.CommandLine }'], { timeoutMs: 30_000 })
        : await this.exec('/bin/ps', ['-axo', 'args='], { timeoutMs: 10_000 });
    if (ps.code !== 0) return; // without the process list, nothing is safe to delete
    const removed = this.copies.cleanup(this.cfg.cliUpdates.keepCodexVersions, this.d.hooks.codexBinariesInUse(), ps.stdout);
    if (removed.length) this.history.append({ at: this.iso(), provider: 'codex', action: 'cleanup', ok: true, message: `removed ${removed.join(', ')}` });
  }

  // ---- state

  private ps(p: Provider): ProviderState {
    return (this.st[p] ??= {});
  }

  private setUpdate(p: Provider, u: NonNullable<CliStatus['update']>): void {
    this.ps(p).update = stripUndefined(u);
    this.save();
    this.changed();
  }

  private finish(p: Provider, u: NonNullable<CliStatus['update']>): void {
    this.setUpdate(p, { ...u, finishedAt: this.iso() });
    if (p !== 'codex' || u.state === 'succeeded' || !this.managedCodex() || this.copies.currentVersion()) return;
    // Failed or held with no copy at all: the note apps got at hello turns
    // into a warning, said once to those already connected.
    this.codexGaveUp = true;
    const notice = this.missingCodexNotice();
    if (notice?.level === 'warning' && !this.toldNoCodex) {
      this.toldNoCodex = true;
      this.d.notice?.('warning', notice.message);
    }
  }

  private save(): void {
    try {
      this.history.write(this.st);
    } catch (e) {
      this.d.log.warn('cli updates: could not save updates.json', { error: (e as Error).message });
    }
  }

  private changed(): void {
    const clis = this.list();
    this.sentThread = this.readThread;
    for (const fn of this.listeners) {
      try {
        fn(clis);
      } catch (e) {
        this.d.log.error('cli updates: listener failed', { error: (e as Error).message });
      }
    }
  }

  private track(_p: Provider, promise: Promise<void>): void {
    const tracked = promise.catch((e: Error) => this.d.log.error('cli updates: failed', { error: e.message }));
    this.work.add(tracked);
    void tracked.finally(() => this.work.delete(tracked));
  }

  private iso(): string {
    return new Date(this.d.clock.now()).toISOString();
  }
}

// The line of an updater's output that says why it failed, as plain text.
// Updaters draw in colour and box characters (on Windows, letters such as
// "x" and "T" stand in for them, set off by two spaces), and often end on a
// bare "Failed" after the line with the reason.
function failureLine(output: string): string {
  const lines = output
    .replace(/\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g, '')
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '')
    .split('\n')
    .map((l) => l.replace(/^[^\p{L}\p{N}]+/u, '').replace(/^\S {2,}/, '').trim())
    .filter(Boolean);
  const line = lines.findLast((l) => /\s/.test(l)) ?? lines.at(-1) ?? '';
  return line.slice(0, 200);
}

function stripUndefined<T extends Record<string, unknown>>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}

// The same protocol hold: an install, "Update anyway" or "Go back" since
// replaces or clears it.
function sameHold(a: CodexHold | undefined, b: CodexHold): boolean {
  return a?.version === b.version && a.reason === b.reason && (a.missing ?? []).join('\n') === (b.missing ?? []).join('\n');
}

// npm's 404 for the release's own download, as against any other failure.
function unpublished(output: string, version: string): boolean {
  if (output === 'Codex provenance unavailable (HTTP 404)' || output === 'Codex archive download failed: HTTP 404') return true;
  return /\bE404\b/.test(output) && output.includes(`/codex-${version}.tgz`);
}
