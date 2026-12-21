// Session-only MCP sharing. The runner owns the service and never edits a CLI's
// config. A new session replaces that thread's grant, not its pending decisions.
import { RemotePanel, servePanel, type Held } from './shared-panel.ts';
import { providerAccess, remoteConnection, remoteAgent } from './shared-runners.ts';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { RunnerMcpServer } from './agent-plugins.ts';
import { atomicWriteFileSync } from './fsutil.ts';
import { makeLayout, type Layout } from './connector-engine/src/layout.ts';
import { loadConfig, type AgentConfig, type UpstreamConfig } from './connector-engine/src/config.ts';
import { loadSettings } from './connector-engine/src/settings.ts';
import { deleteTokens, oauthFilePath, redirectUrlFor, staticClientPath } from './connector-engine/src/oauth.ts';
import { writeSecretFile } from './connector-engine/src/secretFiles.ts';
import type { RunningServer } from './connector-engine/src/server.ts';
import type { ApprovalRecord } from './connector-engine/src/db.ts';
import { silentLogger } from './connector-engine/src/log.ts';

type Options = {
  home: string;
  canUse?: (threadId: string) => boolean;
  active?: (threadId: string) => boolean;
  ask?: (threadId: string, record: Held, signal: AbortSignal) => Promise<'allow' | 'deny' | 'expired'>;
  open?: (url: string) => Promise<void>;
  port?: number;
  // Starts the thread that walks the user through a service that needs an
  // app of their own (connector-setups/<id>.md).
  startSetup?: (p: { text: string; title: string }) => { id: string };
  // Where ask_secret writes answers (now, and where it did): the only files
  // saveClient reads.
  askedDirs?: () => string[];
  // The thread an answer (its file name) was for: a thread hands over only
  // its own.
  answerOwner?: (name: string) => string | undefined;
  // An answer was used up (and deleted).
  answerUsed?: (name: string) => void;
};
const preferences = z.object({
  replaceGateway: z.boolean().optional(),
  existingHost: z
    .string()
    .refine((v) => path.isAbsolute(v))
    .optional(),
  dismissed: z.boolean().default(false),
  services: z.array(z.string()).default([]),
  hidden: z.array(z.string()).default([]),
  // The thread Set up with an agent last started for each service: the
  // only thread that may save its keys.
  setups: z.record(z.string(), z.string()).default({}),
});
type Preferences = z.infer<typeof preferences>;
type Host =
  | { state: 'remote'; client: NonNullable<ReturnType<typeof remoteConnection>> }
  | { state: 'available' }
  | { state: 'starting' }
  | { state: 'running'; server: RunningServer; scope: ReturnType<typeof providerAccess> }
  | { state: 'error'; error: string };
type Match = { id: string; service: string; provider: string; action: string; evidence: string; login: string; address: string; checkedAt: number };
type Grant = { threadId: string; agent: AgentConfig; key: string };
export type ProbeCodex = (method: string, params: Record<string, unknown>) => Promise<unknown>;
const digest = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
// How long a reload waits for running calls other than long polls, which
// closing the host cuts short (a mail watcher always has one running).
const RELOAD_WAIT_MS = 30_000;
// A built-in service that works only through an app the user makes for
// themselves (Slack): its keys go in secrets/clients/<id>.json, and the
// guide in connector-setups/<id>.md walks a thread through making the app.
// Each fills in its guide's own placeholders beside {{id}} and {{redirect}}.
type OwnApp = {
  // The service's own MCP server: keys go only to a catalog entry for it.
  url: string;
  // What its client IDs look like, so a secret can't pass as one (an ID
  // goes in the sign-in page's address).
  clientId: RegExp;
  fill: (s: Extract<UpstreamConfig, { type: 'http' }>, redirect: string) => Record<string, string>;
};
const ownApps: Record<string, OwnApp> = {
  slack: {
    url: 'https://mcp.slack.com/mcp',
    clientId: /^\d{1,20}\.\d{1,20}$/,
    fill: (s, redirect) => ({
    // Slack's "Create an app" page, filled in from this manifest: the user
    // picks a workspace and clicks Create. Client ID and secret, not PKCE,
    // because Slack ends a PKCE app's sign-in after 30 days.
    createLink:
      'https://api.slack.com/apps?new_app=1&manifest_json=' +
      encodeURIComponent(
        JSON.stringify({
          display_information: { name: 'Threadbear' },
          oauth_config: { redirect_urls: [redirect], scopes: { user: s.scopes ?? [] }, pkce_enabled: false },
          settings: { org_deploy_enabled: false, socket_mode_enabled: false, is_mcp_enabled: true, token_rotation_enabled: false },
        }),
      ).replaceAll("'", '%27'),
    }),
  },
};
const setupGuide = (id: string) => path.join(import.meta.dirname, 'connector-setups', id + '.md');
const ownApp = (s: UpstreamConfig) =>
  s.type === 'http' &&
  s.auth.type === 'oauth' &&
  s.auth.client === 'static' &&
  Object.hasOwn(ownApps, s.id) &&
  s.url === ownApps[s.id].url &&
  fs.existsSync(setupGuide(s.id));
// Client IDs and secrets are printable ASCII without spaces.
const KEY = /^[\x21-\x7e]{1,200}$/;
const ASKED_FILE = /^[0-9a-f]{32}$/;

function signedIn(layout: Layout, id: string) {
  const file = oauthFilePath(layout, id);
  if (!fs.existsSync(file)) return false;
  try {
    const tokens = z.object({ tokens: z.record(z.string(), z.unknown()).optional() }).parse(JSON.parse(fs.readFileSync(file, 'utf8'))).tokens;
    return !!tokens && Object.keys(tokens).length > 0;
  } catch {
    // Unreadable: treat as signed in, so only the user replaces its app.
    return true;
  }
}

const labelsSchema = z.array(z.object({ id: z.string().min(1), name: z.string().min(1), type: z.string().optional() }));

export function findLabelMatch(a: unknown, b: unknown): number | undefined {
  const normalized = (labels: unknown) => {
    const parsed = labelsSchema.safeParse(labels);
    if (
      !parsed.success ||
      parsed.data.filter((l) => l.type === 'user').length < 3 ||
      new Set(parsed.data.map((l) => l.id)).size !== parsed.data.length
    )
      return;
    return parsed.data.map((l) => JSON.stringify([l.id, l.name, l.type])).sort();
  };
  const x = normalized(a),
    y = normalized(b);
  return x && y && x.length === y.length && x.every((v, i) => v === y[i]) ? x.length : undefined;
}

function readResult(r: unknown): Record<string, unknown> {
  const result = z
    .object({ isError: z.boolean().nullish(), structuredContent: z.unknown().optional(), content: z.array(z.unknown()).optional() })
    .parse(r);
  if (result.isError) throw new Error('The provider could not check this action.');
  const text = z.object({ text: z.string() }).safeParse(result.content?.[0]);
  return z.record(z.string(), z.unknown()).parse(result.structuredContent ?? (text.success ? JSON.parse(text.data.text) : {}));
}

export class SharedConnectors {
  private opts: Options;
  private root: string;
  private file: string;
  private host: Host = { state: 'available' };
  private prefs: Preferences;
  private remote?: RemotePanel;
  private grants = new Map<string, Grant>();
  private byThread = new Map<string, Grant>();
  private showing = new Map<string, AbortController>();
  private matches = new Map<string, Match>();
  private checking = new Set<string>();
  private changing = false;
  private stopped = false;
  // choices.json couldn't be read at start (a managed host's among what was
  // lost), until a reload reads it: no service setup meanwhile.
  private unreadable = false;

  constructor(opts: Options) {
    this.opts = opts;
    this.root = path.join(opts.home, 'secrets', 'shared-connectors');
    this.file = path.join(this.root, 'choices.json');
    try {
      this.prefs = this.readPreferences();
    } catch {
      this.prefs = preferences.parse({ dismissed: true });
      this.unreadable = true;
      this.host = { state: 'error', error: 'Could not read shared connector choices.' };
    }
  }

  private readPreferences() {
    return preferences.parse(fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, 'utf8')) : {});
  }

  private layout() {
    const root = this.prefs.existingHost ?? this.root;
    const configDir = path.join(root, 'config');
    if (this.prefs.existingHost) {
      // A missing file must never silently select a bundled example when
      // upgrading an existing installation with independent clients.
      for (const name of ['settings', 'agents', 'policy', 'upstreams'])
        if (!fs.statSync(path.join(configDir, name + '.json')).isFile()) throw new Error('Incomplete connector profile.');
    }
    return makeLayout({ root, configDir });
  }

  private catalog() {
    const layout = this.layout();
    const config = loadConfig(layout);
    // Commands belong to the existing plugin trust flow. Hosts only add
    // HTTPS servers and the built-in Google helper here.
    if (config.upstreams.some((s) => s.type === 'stdio')) throw new Error('Use Settings › Plugins for local commands.');
    if (!fs.existsSync(path.join(layout.configDir, 'agents.json'))) config.agents = [];
    return config;
  }

  status() {
    const gmail = this.host.state === 'running' ? this.host.server.manager.get('gmail') : undefined;
    for (const [id, m] of this.matches) if (gmail?.state !== 'ready' || gmail.accountEmail?.toLowerCase() !== m.address) this.matches.delete(id);
    if (this.host.state === 'remote')
      return { state: 'remote', origin: this.host.client.origin, offered: false, services: [], matches: [], error: undefined };
    let services;
    try {
      const live = this.host.state === 'running' ? Object.values(this.host.server.manager.statuses()) : [];
      const layout = this.layout();
      services = this.catalog()
        .upstreams.filter((s) => !this.prefs.existingHost || s.enabled)
        .map((u) => {
          const { id, title } = u;
          const s = live.find((c) => c.id === id);
          // Needs an app of the user's own before it can be added.
          const setup = !this.prefs.existingHost && ownApp(u) && !fs.existsSync(staticClientPath(layout, id)) ? { setup: 'agent' as const } : {};
          return { id, title, state: s?.state ?? 'disabled', enabled: this.prefs.services.includes(id), message: s?.message, tools: s?.tools, ...setup };
        });
      // Keep Remove available even if the next start can't load provider rules.
      if (this.host.state !== 'running') providerAccess(this.root);
    } catch {
      return { state: 'error', error: 'Check the shared connector configuration.', services: services ?? [], matches: [], offered: false };
    }
    return {
      state: this.host.state,
      managed: !!this.prefs.existingHost,
      origin: this.host.state === 'running' && this.host.server.settings.mode === 'tailscale' ? this.host.server.settings.publicUrl : undefined,
      offered: !this.prefs.dismissed && !this.prefs.services.length,
      services,
      error: this.host.state === 'error' ? this.host.error : undefined,
      matches: [...this.matches.values()].map(({ id, service, provider, action, evidence }) => ({
        id,
        service,
        provider,
        action,
        evidence,
        applied: this.prefs.hidden.includes(id),
      })),
    };
  }

  approvalPage(id: string) {
    const origin =
      this.host.state === 'remote'
        ? this.host.client.origin
        : this.host.state === 'running' && this.host.server.settings.mode === 'tailscale'
          ? this.host.server.settings.publicUrl
          : undefined;
    return origin ? origin + '/approvals/' + encodeURIComponent(id) : undefined;
  }

  get replacingGateway() {
    return this.prefs.replaceGateway === true;
  }

  replacesGateway(origin?: string) {
    if (!origin || !this.prefs.replaceGateway) return false;
    if (this.host.state === 'remote') return this.host.client.origin === origin;
    return this.host.state === 'running' && this.host.server.settings.publicUrl === origin;
  }

  async fetchStatus() {
    if (this.host.state !== 'remote' || !this.remote) return this.status();
    const status = this.status();
    try {
      return { ...status, services: await this.remote.services() };
    } catch {
      return { ...status, error: 'Could not check the shared host. Check the connection and refresh.' };
    }
  }

  private save(next: Preferences) {
    atomicWriteFileSync(this.file, JSON.stringify(next) + '\n', 0o600);
    this.prefs = next;
  }

  async configure(p: Record<string, unknown>) {
    if (this.changing || this.host.state === 'starting' || this.stopped) throw new Error('Connectors are changing. Try again in a moment.');
    this.changing = true;
    try {
      if (p.action === 'reload') {
        const next = this.readPreferences();
        this.unreadable = false;
        if (this.host.state === 'running') await this.host.server.gateway.drain(RELOAD_WAIT_MS, { longPolls: false });
        if (this.stopped) throw new Error('Connectors are changing. Try again in a moment.');
        if (this.remote?.busy() || (this.host.state === 'running' && this.host.server.gateway.callsInFlight({ longPolls: false })))
          throw new Error('Finish pending connector calls before reloading.');
        if (this.host.state === 'remote') {
          const client = remoteConnection(this.root);
          if (client?.origin === this.host.client.origin && client.publicKey === this.host.client.publicKey) {
            // Preserve existing thread registrations between turns.
            this.prefs = next;
            this.host = { state: 'remote', client };
            return await this.fetchStatus();
          }
        }
        await this.closeHost();
        this.prefs = next;
        await this.start();
        return await this.fetchStatus();
      }
      const id = typeof p.id === 'string' ? p.id : '';
      if (this.host.state === 'remote') {
        if (p.action !== 'open' || !this.remote || !this.opts.open) throw new Error('Manage services on the shared host.');
        const status = await this.fetchStatus();
        if (!status.services.some((s) => s.id === id)) throw new Error('Refresh the shared connection first.');
        await this.opts.open(this.host.client.origin + '/admin/connect/' + encodeURIComponent(id));
        return status;
      }
      const current = this.prefs;
      switch (p.action) {
        case 'dismiss':
          this.save({ ...current, dismissed: true });
          break;
        case 'apply':
        case 'undo': {
          this.status();
          if (!this.matches.has(id) && !(p.action === 'undo' && current.hidden.includes(id)))
            throw new Error('Check this connection again before changing it.');
          const hidden = new Set(current.hidden);
          if (p.action === 'apply') hidden.add(id);
          else hidden.delete(id);
          this.save({ ...current, hidden: [...hidden] });
          break;
        }
        case 'open':
          await this.openSignIn(id);
          break;
        case 'setup': {
          // A thread that walks the user through making the service's app,
          // then saves its keys with connectors.saveClient.
          const s = this.ownAppService(id);
          if (!this.opts.startSetup) throw new Error('Setting up a service is unavailable on this runner.');
          const thread = this.opts.startSetup({ title: 'Set up ' + s.title, text: this.setupText(s) });
          this.save({ ...this.prefs, setups: { ...this.prefs.setups, [s.id]: thread.id } });
          return { ...this.status(), threadId: thread.id, thread };
        }
        case 'enable':
        case 'disable': {
          if (current.existingHost) throw new Error('This service is managed in the existing host profile.');
          const service = this.catalog().upstreams.find((s) => s.id === id);
          if (!service) throw new Error('Unknown service.');
          if (p.action === 'enable' && ownApp(service) && !fs.existsSync(staticClientPath(this.layout(), id)))
            throw new Error(service.title + ' needs an app of your own first: choose Set up with an agent.');
          if (p.action === 'enable') providerAccess(this.root);
          const services = new Set(current.services);
          if (p.action === 'enable') services.add(id);
          else services.delete(id);
          if (this.host.state === 'running' && this.host.server.gateway.callsInFlight({ longPolls: false }))
            throw new Error('Finish pending connector calls before changing services.');
          this.save({ ...current, dismissed: true, services: [...services], hidden: id === 'gmail' ? [] : current.hidden });
          await this.closeHost();
          await this.start();
          break;
        }
        default:
          throw new Error('Unknown connector action.');
      }
      return this.status();
    } finally {
      this.changing = false;
    }
  }

  private settings(layout: Layout) {
    return loadSettings(layout.settingsFile, {}, this.opts.port === undefined && fs.existsSync(layout.settingsFile) ? {} : { port: this.opts.port ?? 8796 });
  }

  private async openSignIn(id: string) {
    if (this.host.state !== 'running' || !this.prefs.services.includes(id) || !this.opts.open) throw new Error('Connect the service first.');
    const { server } = this.host;
    const next = '/admin/connect/' + encodeURIComponent(id);
    const url = new URL(next, server.settings.publicUrl);
    if (server.settings.mode === 'local') {
      const { AdminSessions } = await import('./connector-engine/src/http.ts');
      url.pathname = '/admin/login';
      url.searchParams.set('next', next);
      url.searchParams.set('code', AdminSessions.createCode(server.store));
    }
    try {
      await this.opts.open(url.href);
    } catch {
      throw new Error('Could not open the service in your browser.');
    }
  }

  private ownAppService(id: string) {
    let remote;
    try {
      remote = remoteConnection(this.root);
    } catch {
      remote = true;
    }
    if (this.host.state === 'remote' || this.prefs.existingHost || remote) throw new Error('Set up this service on the shared host.');
    // An error may have lost the choices (a managed host's among them).
    if (this.host.state === 'error' || this.unreadable) throw new Error('Fix shared connections in Settings › Connectors first.');
    const s = this.catalog().upstreams.find((u) => u.id === id);
    if (!s || s.type !== 'http' || !ownApp(s)) throw new Error('This service needs no app of your own.');
    return s;
  }

  private setupText(s: Extract<UpstreamConfig, { type: 'http' }>) {
    const redirect = redirectUrlFor(this.host.state === 'running' ? this.host.server.settings.publicUrl : this.settings(this.layout()).publicUrl);
    const values: Record<string, string> = { id: s.id, title: s.title, redirect, ...ownApps[s.id].fill(s, redirect) };
    return fs
      .readFileSync(setupGuide(s.id), 'utf8')
      .replace(/\{\{(\w+)\}\}/g, (m, k: string) => values[k] ?? m)
      .trim();
  }

  // An answer ask_secret wrote for this thread: read here so the value
  // never passes through the thread. Only those files, opened by name in
  // the answers folder (never the path as given, which could lead through
  // a link elsewhere), so this can't copy or delete anything else.
  private readAnswer(file: unknown, what: string, byThread: string | undefined) {
    const name = typeof file === 'string' ? path.basename(file) : '';
    const refuse = () => new Error('Pass the file ask_secret gave you for the ' + what + '.');
    const dir = (this.opts.askedDirs?.() ?? []).find((d) => typeof file === 'string' && path.resolve(file) === path.join(path.resolve(d), name));
    if (!dir || !ASKED_FILE.test(name)) throw refuse();
    if (byThread !== undefined && this.opts.answerOwner?.(name) !== byThread) throw refuse();
    const real = path.join(dir, name);
    let fd: number;
    try {
      // Not a link, where O_NOFOLLOW doesn't exist (Windows) too.
      if (!fs.lstatSync(dir).isDirectory() || !fs.lstatSync(real).isFile()) throw refuse();
      fd = fs.openSync(real, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    } catch {
      throw new Error('That ' + what + ' answer has gone: ask for it again.');
    }
    try {
      if (!fs.fstatSync(fd).isFile()) throw refuse();
      const buf = Buffer.alloc(4097);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      if (n > 4096) throw refuse();
      return { value: buf.subarray(0, n).toString('utf8').trim(), file: real };
    } finally {
      fs.closeSync(fd);
    }
  }

  // Saves the keys of a service's own app (a setup thread's ask_secret
  // answers) and adds the service. A thread (byThread, which only
  // rpc-gate.ts sets) may give keys to a service nobody has signed in to;
  // changing the app behind a signed-in one is the user's. Only the app or
  // tb outside a thread opens the sign-in: from a thread that would hand
  // the browser a connector admin session the user didn't ask for, so its
  // user clicks Connect in Settings › Connectors.
  async saveClient(p: Record<string, unknown>) {
    if (this.changing || this.host.state === 'starting' || this.stopped) throw new Error('Connectors are changing. Try again in a moment.');
    this.changing = true;
    try {
      const id = typeof p.id === 'string' ? p.id : '';
      const s = this.ownAppService(id);
      const layout = this.layout();
      const byThread = typeof p.byThread === 'string' ? p.byThread : undefined;
      const fromThread = p.byThread !== undefined;
      const already = () => new Error(s.title + ' is already signed in. To use a different app, the user first clicks Manage beside it in Settings › Connectors, then Disconnect.');
      if (fromThread && this.prefs.setups[id] !== byThread)
        throw new Error('Only the thread Set up with an agent started for ' + s.title + ' can save its keys. Start it again from Settings › Connectors.');
      if (fromThread && signedIn(layout, id)) throw already();
      const files: string[] = [];
      const answer = (key: string, what: string) => {
        const a = this.readAnswer(p[key], what, fromThread ? (byThread ?? '') : undefined);
        files.push(a.file);
        return a.value;
      };
      const clientId = p.clientIdFile !== undefined ? answer('clientIdFile', 'Client ID') : typeof p.clientId === 'string' ? p.clientId.trim() : '';
      // The app, or tb outside a thread, may pass the secret itself.
      const secret = !fromThread && typeof p.clientSecret === 'string' ? p.clientSecret.trim() : answer('secretFile', 'Client Secret');
      if (!ownApps[id].clientId.test(clientId)) throw new Error("That Client ID doesn't look right: copy it again from the app's Basic Information page.");
      if (!KEY.test(secret)) throw new Error("That Client Secret doesn't look right: copy it again from the app's Basic Information page.");
      providerAccess(this.root);
      if (this.host.state === 'running') {
        await this.host.server.gateway.drain(RELOAD_WAIT_MS, { longPolls: false });
        if (this.stopped) throw new Error('Connectors are changing. Try again in a moment.');
        if (this.host.state === 'running' && this.host.server.gateway.callsInFlight({ longPolls: false }))
          throw new Error('Finish pending connector calls, then try again.');
      }
      // Closed first, so no sign-in can finish while the keys change, and
      // started again however this ends.
      await this.closeHost();
      try {
        if (this.stopped) throw new Error('Connectors are changing. Try again in a moment.');
        // A sign-in, or a change to the service list, may have come in
        // while calls drained.
        this.ownAppService(id);
        if (fromThread && signedIn(layout, id)) throw already();
        // New keys need a new sign-in: tokens from another app don't carry
        // over. An unreadable sign-in file goes whole.
        try {
          deleteTokens(layout, id);
        } catch {
          fs.rmSync(oauthFilePath(layout, id), { force: true });
        }
        writeSecretFile(staticClientPath(layout, id), JSON.stringify({ client_id: clientId, client_secret: secret }) + '\n');
        for (const f of files) {
          for (const x of [f, f + '.askpass']) fs.rmSync(x, { force: true });
          this.opts.answerUsed?.(path.basename(f));
        }
        // Its setup thread is done: changing the app again is the user's,
        // or a new setup thread's.
        const { [id]: _done, ...setups } = this.prefs.setups;
        this.save({ ...this.prefs, dismissed: true, services: [...new Set([...this.prefs.services, id])], setups });
      } finally {
        await this.start();
      }
      const opened =
        !fromThread &&
        (await this.openSignIn(id).then(
          () => true,
          () => false,
        ));
      return { ...this.setupStatus(id), opened };
    } finally {
      this.changing = false;
    }
  }

  // Where a setup thread's service stands: connected once the user allowed it.
  setupStatus(id: unknown) {
    const row = this.status().services.find((x) => x.id === id);
    if (!row) throw new Error('Unknown service.');
    if (this.host.state === 'error') return { id: row.id, state: 'error', message: this.host.error };
    return { id: row.id, state: row.state, ...(row.message ? { message: row.message } : {}) };
  }

  async start() {
    if (this.stopped || this.host.state === 'running' || this.host.state === 'starting' || this.host.state === 'remote') return;
    this.host = { state: 'starting' };
    try {
      const client = remoteConnection(this.root);
      if (client) {
        if (this.prefs.existingHost) throw new Error('Select either a local profile or a remote host.');
        this.remote = new RemotePanel(client, this.opts);
        this.host = { state: 'remote', client };
        return;
      }
      if (!this.prefs.services.length && !this.prefs.existingHost) {
        this.host = { state: 'available' };
        return;
      }
      const { startServer } = await import('./connector-engine/src/server.ts');
      const layout = this.layout(),
        config = this.catalog();
      const scope = providerAccess(this.root);
      if (this.prefs.existingHost) {
        // Changing identities would skip rules for specific legacy agents.
        // This upgrade supports only policies shared by all agents.
        const enabled = config.upstreams.filter((s) => s.enabled).map((s) => s.id);
        if (
          !scope ||
          this.opts.port !== undefined ||
          config.policy.rules.some((rule) => rule.agents) ||
          !enabled.length ||
          enabled.some((id) => !this.prefs.services.includes(id)) ||
          this.prefs.services.some((id) => !enabled.includes(id))
        )
          throw new Error('Check the existing host and provider rules.');
      }
      config.upstreams = config.upstreams.filter((s) => this.prefs.services.includes(s.id)).map((s) => ({ ...s, enabled: true }));
      const settings = this.settings(layout);
      if (settings.mode === 'local' && settings.publicUrl !== new URL('http://' + settings.host + ':' + settings.port).origin)
        throw new Error('The local browser and the host must use the same address.');
      if (settings.mode === 'tailscale' && (!settings.publicUrl.startsWith('https://') || !settings.adminLogins.length))
        throw new Error('Set an HTTPS host and an administrator.');
      const server = await startServer({
        layout,
        config,
        settings,
        log: silentLogger,
        holdMs: 45_000,
        panel: servePanel(this.root, settings.publicUrl, scope),
        localAgent: (key) => {
          if (settings.mode === 'tailscale' && key.startsWith('tb1.')) return remoteAgent(this.root, settings.publicUrl, key, scope);
          const g = this.grants.get(key);
          return g && this.opts.canUse?.(g.threadId) !== false ? g.agent : undefined;
        },
        canResume: scope
          ? (agent, record) => {
              if (config.agents.includes(agent)) return true;
              const allows = (a: AgentConfig) => a.upstreams.includes('*') || a.upstreams.includes(record.upstream);
              if (!allows(agent)) return false;
              if (!agent.id.startsWith('thread-')) return true;
              // A local request may have started waiting before a provider change.
              const current = [...this.byThread.values()].find((g) => g.agent.id === agent.id);
              return !!current && this.opts.canUse?.(current.threadId) !== false && allows(current.agent);
            }
          : undefined,
        onHeld: (r) => this.offerApproval(r),
      });
      if (this.stopped) {
        await server.close();
        return;
      }
      this.host = { state: 'running', server, scope };
    } catch (e) {
      this.host = {
        state: 'error',
        error:
          (e as NodeJS.ErrnoException).code === 'EADDRINUSE'
            ? 'The connectors port is in use. Try again after the other host closes.'
            : 'Could not start shared connections. Check the host settings and try again.',
      };
    }
  }

  private offerApproval(record: ApprovalRecord) {
    if (this.host.state !== 'running' || this.showing.has(record.id) || !this.opts.ask) return;
    const g = [...this.byThread.values()].find((x) => x.agent.id === record.agent);
    if (!g || !this.host.server.manager.get(record.upstream)) return;
    const controller = new AbortController(),
      { server } = this.host;
    this.showing.set(record.id, controller);
    void this.opts
      .ask(g.threadId, record, controller.signal)
      .then((answer) => {
        if (controller.signal.aborted || answer === 'expired' || this.host.state !== 'running' || this.host.server !== server) return;
        server.approvals.decide(record.id, answer === 'allow' ? 'approved' : 'declined');
      })
      .catch(() => {})
      .finally(() => {
        if (this.showing.get(record.id) === controller) this.showing.delete(record.id);
      });
  }

  servers(threadId: string, provider: string, login?: string): Record<string, RunnerMcpServer> {
    if (this.stopped || !threadId || this.opts.canUse?.(threadId) === false) return {};
    if (this.host.state === 'remote') {
      const client = this.host.client;
      const thread = 'thread-' + digest(threadId).slice(0, 24);
      this.remote?.track(threadId, thread, provider);
      const key = client.sign(thread, provider === 'grok' ? '_' : '__', provider);
      return { threadbear_shared: { kind: 'http', url: client.origin + '/mcp', headers: { Authorization: 'Bearer ' + key } } };
    }
    if (this.host.state !== 'running') return {};
    // Discard unused local grants, including abandoned pre-warmed sessions.
    for (const [id, old] of this.byThread)
      if (this.opts.canUse?.(id) === false) {
        this.byThread.delete(id);
        this.grants.delete(old.key);
      }
    const previous = this.byThread.get(threadId);
    if (previous) this.grants.delete(previous.key);
    const agent: AgentConfig = {
      id: 'thread-' + digest(threadId).slice(0, 24),
      title: provider + ' in Threadbear',
      upstreams: this.host.scope?.(provider) ?? ['*'],
      toolSeparator: provider === 'grok' ? '_' : '__',
    };
    if (provider === 'codex' && login) {
      const gmail = this.host.server.manager.get('gmail');
      const match = [...this.matches.values()].find(
        (m) => m.login === login && Date.now() - m.checkedAt < 15 * 60_000 && this.prefs.hidden.includes(m.id),
      );
      if (match && gmail?.state === 'ready' && gmail.accountEmail?.toLowerCase() === match.address) agent.omitFromList = 'gmail__list_labels';
    }
    const key = crypto.randomBytes(32).toString('base64url');
    const grant = { threadId, agent, key };
    this.byThread.set(threadId, grant);
    this.grants.set(key, grant);
    return { threadbear_shared: { kind: 'http', url: this.host.server.url + '/mcp', headers: { Authorization: 'Bearer ' + key } } };
  }

  private async closeHost() {
    this.remote?.stop();
    this.remote = undefined;
    const prior = this.host;
    this.host = { state: 'available' };
    for (const c of this.showing.values()) c.abort();
    this.showing.clear();
    this.grants.clear();
    this.byThread.clear();
    this.matches.clear();
    if (prior.state === 'running') await prior.server.close();
  }

  async handover() {
    // Remote approvals still belong to the old runner's draining turns.
    if (this.host.state !== 'remote') await this.stop();
  }

  async stop() {
    this.stopped = true;
    await this.closeHost();
  }

  // Only compare the two read-only Gmail actions with the same result contract.
  // The native profile must identify the signed-in Google account as well.
  async checkCodex(login: string, request: ProbeCodex) {
    if (this.host.state !== 'running' || this.checking.has(login) || this.host.scope?.('codex', ['gmail']).length === 0) return;
    const { server } = this.host;
    const gmail = server.manager.get('gmail');
    if (
      !gmail ||
      gmail.config.type !== 'google' ||
      gmail.config.prefix !== 'gmail' ||
      gmail.config.service !== 'gmail' ||
      gmail.state !== 'ready' ||
      !gmail.accountEmail
    )
      return;
    // A recent proof can be reused within a burst of new threads. On a
    // stale or missing result both copies remain available.
    this.checking.add(login);
    try {
      const address = gmail.accountEmail.toLowerCase();
      for (const [id, m] of this.matches) if (m.login === login) this.matches.delete(id);
      const apps = z
        .object({ apps: z.array(z.object({ id: z.string(), runtimeName: z.string().nullish(), callable: z.boolean(), enabled: z.boolean() })) })
        .parse(await request('app/installed', {}));
      const candidates = apps.apps.filter(
        (a) => a.runtimeName?.toLowerCase() === 'gmail' && a.callable && a.enabled && /^[a-zA-Z0-9_-]+$/.test(a.id),
      );
      if (candidates.length !== 1) return;
      const app = candidates[0].id;
      const native = async (tool: string) => readResult(await request('mcpServer/tool/call', { server: 'codex_apps', tool, arguments: {} }));
      const profile = await native('gmail.get_profile');
      if (typeof profile.email !== 'string' || profile.email.toLowerCase() !== address) return;
      const labels = await native('gmail.list_labels');
      const shared = readResult(
        await server.gateway.callTool(
          { agent: { id: 'compare', title: 'Check duplicate tools', upstreams: ['gmail'], toolSeparator: '__' }, tailscaleLogin: null },
          'gmail__list_labels',
          {},
        ),
      );
      const count = findLabelMatch(shared.labels, labels.labels);
      if (!count || this.host.state !== 'running' || this.host.server !== server || gmail.accountEmail?.toLowerCase() !== address) return;
      const id = digest(JSON.stringify([login, app, address, 'list_labels']));
      this.matches.set(id, {
        id,
        service: 'Gmail · ' + address,
        provider: 'Codex',
        action: 'List labels',
        evidence: 'Both connections found the same ' + count + ' labels.',
        login,
        address,
        checkedAt: Date.now(),
      });
    } finally {
      this.checking.delete(login);
    }
  }
}
