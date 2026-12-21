import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { extraUpdatesFrom, type ExtraUpdate } from './updates/extra.ts';
import crypto from 'node:crypto';
import { atomicWriteFileSync } from './fsutil.ts';
import { parseClaudeLogins, type ClaudeLogin } from './claude-logins.ts';
import { RELEASE } from './release.ts';
import { gatewayBase, gatewayUrlFrom } from './connectors.ts';
import type { MailWatchSettings } from './mail-watch.ts';
import type { ArchiveSettings } from './agent-archive.ts';
import { credentialUrlProblem, websiteUrl } from './secure-url.ts';
import { reviewerLists, type LabReviewer } from './lab-reviewers.ts';
import { dataDirFor, exeName, logFileFor, onPath } from './platform.ts';
import { PROVIDER_INFO } from './providers.ts';
import { CLI_POLICIES, isEffortLevel, isProvider, type CliPolicy, type EffortLevel, type PermissionMode, type Provider } from './protocol.ts';

// <package version>+<release id>, or +source when run from a checkout.
export const RUNNER_VERSION = RELEASE.version;
// Where a new thread starts when nothing says otherwise. Setup writes
// ~/ThreadbearThreads into runner.json (not the home folder, where agents set off
// macOS's Dropbox, Desktop and Documents prompts); anyone's own choice
// goes in their runner.json's defaults.cwd.
export const DEFAULT_CWD = '~';
export const DEFAULT_PORT = 8797;
const DEFAULT_MAX_LIVE = 6;

// Notes shown with an account in the app's account menu (runner.json
// accountNotes, e.g. { "claude-2": "Work only" }). None by
// default: they're one person's.
export const DEFAULT_ACCOUNT_NOTES: Record<string, string> = {};

// Folders whose new threads start on a built-in pool, by the login that
// pool is made from (pools.ts, defaultPools), from runner.json poolFolders
// (e.g. { "claude-2": ["~/dev/work"] }). None by default, as one
// person's folders would otherwise apply to anyone's second login. A runner.json `pools` list carries its own folders.
export const DEFAULT_POOL_FOLDERS: Record<string, string[]> = {};

type CliUpdatesConfig = {
  claude: CliPolicy;
  codex: CliPolicy;
  // The ACP agents: absent is off, as they have no version feed to notify from.
  cursor?: CliPolicy;
  opencode?: CliPolicy;
  grok?: CliPolicy;
  antigravity?: CliPolicy;
  checkMinutes: number;
  keepCodexVersions: number; // Codex copies kept under <home>/tools/codex
  // Other CLIs' update commands, run daily (updates/extra.ts). None by default.
  extra?: ExtraUpdate[];
};
const DEFAULT_CLI_UPDATES: CliUpdatesConfig = { claude: 'auto', codex: 'auto', checkMinutes: 60, keepCodexVersions: 2, extra: [] };

// Everything that differs between the real install and a test lives here, so
// tests can point THREADBEAR_HOME and THREADBEAR_PORT somewhere harmless and
// never touch ~/Library/Application Support/Threadbear.
export type Config = {
  home: string; // data dir
  // Account discovery uses the environment loadConfig was given, which may
  // differ from this process's (a test or an embedded runner).
  userHome: string;
  pathEnv: string;
  port: number;
  host: string;
  logFile: string;
  claudePath: string;
  idleMs: number;
  // Most CLIs kept live at once. Each one is a claude process plus its own
  // copy of the account's MCP servers (about 400 MB), so past this the
  // longest-idle one is released early.
  maxLive: number;
  // model: what threads.create uses when it isn't given one (a dev runner
  // sets the cheapest, so a thread started from a debug app's composer
  // doesn't run on the account's default). Unset means the account's own.
  // models and efforts are the same per provider (models.claude wins over
  // model); unset means the account's own default or the model's own level.
  defaults: {
    cwd: string;
    accountId?: string;
    poolId?: string;
    model?: string;
    models?: Partial<Record<Provider, string>>;
    efforts?: Partial<Record<Provider, EffortLevel>>;
    // The mode a thread that names none starts on (the phone, the website,
    // tb new, a schedule without one) and the app's composer starts on.
    // Unset is full, so an install from before it changes nothing; setup
    // writes "auto" into a new install's runner.json (scripts/setup.mjs).
    permissionMode?: DefaultMode;
  };
  // Where accounts are discovered. Tests can narrow these.
  claudeMainDir: string;
  claudeMainJson: string;
  // Box mode (box-mode.ts): claude-main's email as the boot exchange gave
  // it, as a setup-token login writes no oauthAccount to .claude.json.
  claudeMainEmail?: string;
  tokenStatsAccountsDir: string;
  // <data dir>/accounts: more logins for anyone without Token Stats (the
  // guide's "Adding another login"), claude-N and codex-N as there.
  accountsDir?: string;
  // A Codex binary set by hand, used as is and never updated. Unset means
  // Threadbear's own copy (<home>/tools/codex/current), or until there is
  // one the codex next to the runner's Node; never ~/.local/bin/codex.
  codexPath?: string;
  // Used as is by the ACP agents (adapters/acp/agents.ts), else wherever
  // each is installed.
  cursorPath?: string;
  opencodePath?: string;
  grokPath?: string;
  // agy_acp_server.par, with localharness_external beside it.
  antigravityPath?: string;
  codexArgs: string[]; // extra `codex app-server` arguments
  codexMainDir: string; // codex-main's CODEX_HOME
  tokenStatsLimitsFile: string; // Token Stats' limits.json, read only
  cliUpdates: CliUpdatesConfig;
  // Reads the CLIs' transcripts for the Usage panel's token counts
  // (token-tally.ts). THREADBEAR_TOKEN_TALLY=off turns it off: a dev runner
  // would read every login's last 14 days (gigabytes) for nothing.
  tokenTally?: boolean;
  accountNotes: Record<string, string>;
  // Logins left out of the list altogether (runner.json hiddenLogins, e.g.
  // ["claude-main"]): ~/.claude is always found as claude-main, so this is
  // the only way to drop it once its plan has lapsed, rather than have its
  // Usage row (and its sign-in warning dot) sit there for good.
  hiddenLogins?: string[];
  // Claude config folders runner.json lists as logins of their own
  // (claude-logins.ts), each dir as written.
  claudeLogins?: ClaudeLogin[];
  poolFolders?: Record<string, string[]>;
  // The folders runner.json's `sandbox` named, from the sandboxed-threads
  // experiment Threadbear no longer has (taken out 16 Nov 2026). A thread
  // in one won't start, rather than run on the machine unconfined without
  // its owner knowing (Runner.retiredSandbox): taking the key out of
  // runner.json is the owner saying that's fine.
  retiredSandboxFolders?: string[];
  // runner.json's pools as written (pools.ts readPools checks each);
  // absent means the built-in ones. pools.save replaces it.
  pools?: unknown[];
  // A runner on a release builds and restarts onto main by itself
  // (src/update.ts). Off with followMain: false in runner.json or
  // THREADBEAR_FOLLOW_MAIN=0.
  followMain: boolean;
  // A turn's reply in the Mac app: end_turn's bullets, or (false) the
  // agent's own message, with the bullets only for previews.
  bulletReplies: boolean;
  // One reply (docs/protocol/needs-you.md, "One reply"): end_turn carries the card
  // and a headline, and the agent's message straight after it is the
  // turn's reply. Off by default while Mike tries it (1 Nov 2026).
  oneReply: boolean;
  // Review by another lab (runner/lab-review.ts): a turn that changed code
  // and needs nothing is reviewed on the other provider before it counts as
  // done. On unless runner.json has `labReview: false` (Settings > General);
  // an experiment from 6 Nov until Mike made it standard on 10 Nov 2026.
  labReview: boolean;
  // Who reviews, in Mike's order (runner.json `labReviewers`, Settings >
  // General > Code review): the first of another lab with a login that has room does it,
  // on its model and effort if it names them. Unset is Codex then Claude,
  // which is the other provider for either (lab-review.ts, reviewLogin).
  labReviewers?: LabReviewer[];
  // Who reviews a big or risky change, all at once (runner.json `labPanel`,
  // Settings > General > Code review > Big or risky changes;
  // lab-reviewers.ts). Unset is no panel: one reviewer, as for any change.
  labPanel?: LabReviewer[];
  // How many lines of code a change needs for the panel to review it all
  // at once (runner.json `labPanelLines`, 150 when
  // unset; lab-review.ts, panelChange). A change to auth, payments or
  // secrets gets the panel whatever its size.
  labPanelLines: number;
  // Keep the Mac out of idle sleep while threads work (keep-awake.ts). On
  // unless runner.json says `keepAwake: false` (Settings > General).
  keepAwake: boolean;
  // Mike's runner tags a signed release of main once a day for everyone
  // else's copy (src/upstream.ts): runner.json `releases`.
  releases?: { publish: boolean; signingKey?: string; signingProvider?: string; delegate?: boolean };
  // The runner's own model calls (src/models/): the pool whose logins answer
  // them (null: none, so no small jobs), optional custom provider order inside
  // that pool (unset: Claude, then Codex, then the rest in pool order), and
  // folders whose threads are never sent.
  models: { pool: string | null; privateFolders: string[]; providers?: Provider[] };
  // The Convex mirror (src/sync.ts): the project's URL, whether it's on,
  // the name the phone shows for this runner and its id (made once).
  // THREADBEAR_SYNC=off turns it off for tests and dev runners.
  // urlRefused: why the configured url isn't used (plain http off this
  // Mac, secure-url.ts), so sync is off and tb status says why.
  sync: { enabled: boolean; url?: string; urlRefused?: string; site?: string; siteRefused?: string; name?: string; runnerId?: string; icon?: string; pastedPictures?: boolean; full?: boolean; usageWarning?: boolean };
  // The silent on-device secret check (src/secret-check.ts): off unless asked.
  secretCheck?: boolean;
  // Mike's Connectors gateway's base URL (connectors.ts), for the app's
  // Settings > Connectors. Unset means there's none to watch.
  connectorsUrl?: string;
  // Why a configured gateway URL isn't used (plain http off this Mac,
  // secure-url.ts): Settings > Connectors' off state and the log say it.
  connectorsRefused?: string;
};

export type RunnerJson = {
  port?: number;
  defaults?: {
    cwd?: string;
    accountId?: string;
    // New threads start on accountId (the last one used) as it is, rather
    // than on the account with the most room. A dev runner sets it so its
    // threads stay on claude-3.
    keepAccount?: boolean;
    // The pool a new thread with nothing named starts on: the last one
    // named in threads.create (Runner.rememberPool).
    poolId?: string;
    model?: string;
    models?: Partial<Record<Provider, string>>;
    efforts?: Partial<Record<Provider, EffortLevel>>;
    permissionMode?: DefaultMode;
  };
  claudePath?: string;
  idleMinutes?: number;
  maxLiveCLIs?: number;
  codexPath?: string;
  cursorPath?: string;
  opencodePath?: string;
  grokPath?: string;
  antigravityPath?: string;
  codexArgs?: string[];
  cliUpdates?: Partial<CliUpdatesConfig>;
  accountNotes?: Record<string, string>;
  hiddenLogins?: string[];
  claudeLogins?: unknown;
  poolFolders?: Record<string, string[]>;
  sandbox?: unknown;
  pools?: unknown[];
  followMain?: boolean;
  // This machine's main is GitHub's (follow-origin.ts): read by that file,
  // each time, so it needs no restart.
  followOrigin?: boolean;
  // Main checkouts whose main tb land pushes to origin after landing,
  // folding GitHub's in first when it has moved (follow-origin.ts).
  pushAfterLanding?: string[];
  // Schedules (by id) whose check hears the user's own voice: the words it
  // says he said count as his for update_tasks' asked (owner-said.ts). His
  // alone to list: read from the file each time, set by no tool or request.
  ownerVoiceSchedules?: string[];
  // The ssh host that ./check.sh sends the repo's checks to, so suites and
  // the app's test windows stay off this Mac (scripts/check-remote.sh), or
  // checkHosts, several tried in order, which wins (a check.sh from before
  // the list reads only checkHost). Trusted to run tests only: never to build
  // anything this Mac then runs (updateBuildHosts).
  checkHost?: string;
  checkHosts?: string[];
  // The ssh hosts the installed GPUI app's update is built on, tried in order
  // (desktop/scripts/stage-update.sh): what one sends back is what this Mac
  // runs next, so a host goes here only by the owner's choice, never because
  // it's a check host (Daybreak 108, 12 Nov 2026). With check hosts but none
  // of these the app builds nothing; with neither it builds on this Mac.
  updateBuildHosts?: string[];
  // How far below normal the builds and tests Threadbear starts itself run:
  // 'background', 'low' (the default) or 'normal' (background.ts). check.sh
  // reads it too, for its fallback when no check host answers.
  jobPriority?: string;
  bulletReplies?: boolean;
  oneReply?: boolean;
  labReview?: boolean;
  labReviewers?: unknown;
  labPanel?: unknown;
  labPanelLines?: unknown;
  keepAwake?: boolean;
  // spareWeek: false stops the runner starting a thread by itself when a
  // login's week is about to go unused (spare-week.ts). On when absent.
  spareWeek?: boolean;
  // quietInbox: true lets a strong model quietly archive your own finished
  // threads when you didn't need to read the reply (runner/inbox-guess.ts).
  // Off unless true.
  quietInbox?: boolean;
  // outsideHold: false lets a thread an email reaches with nobody watching
  // keep its own access: no Auto cap, no cards for sends (runner/outside.ts).
  // On unless false. Mike's alone to change (rpc-gate.ts).
  outsideHold?: boolean;
  // prAutoFix: false stops the runner watching a pull request a thread opens
  // as if its auto-fix wand had been clicked (runner/pr-watch.ts). On when
  // absent.
  prAutoFix?: boolean;
  // Where that happens by itself beyond the gh login's own repos, and where
  // it never does: owners ("acme"), repos ("acme/api") or "*".
  prAutoFixAlso?: string[];
  prAutoFixNever?: string[];
  // bringIn: how often a fork's runner starts a thread to bring in Mike's
  // releases (bring-in.ts): every so many days, 'important' or 'off'.
  // checkup: false stops that thread offering Mike a check-up (checkup.ts).
  releases?: { publish?: boolean; signingKey?: string; signingProvider?: string; delegate?: boolean; bringIn?: number | 'important' | 'off'; checkup?: boolean };
  models?: { pool?: string | null; privateFolders?: string[]; providers?: unknown };
  // icon: an SF Symbol for this runner in lists (machine.ts works one out).
  // An rpcUrl left from the direct link between Macs (gone 13 Nov 2026) is ignored.
  // full: true sends tool output to your Convex deployment as well, scrubbed first
  // (docs/convex-backend.md, "Full sync"). Off unless set. fullAsked, fullAskedThread and
  // fullAskedQuestion are left from the once-only offer (taken out 16 Nov 2026).
  // usageWarning: false hides tb status's warning near Convex's Free limits.
  // pastedPictures: false keeps pictures you paste off your Convex deployment
  // (docs/on-your-mac.md).
  sync?: { enabled?: boolean; url?: string; site?: string; name?: string; runnerId?: string; icon?: string; pastedPictures?: boolean; full?: boolean; fullAsked?: string; fullAskedThread?: string; fullAskedQuestion?: string; usageWarning?: boolean };
  secretCheck?: { enabled?: boolean };
  // Days after a thread is archived that housekeeping clears its pictures
  // (housekeeping.ts). Absent: they're kept. Mike's runners set 30.
  archivedMediaDays?: number;
  // Features still being tried out, each off unless it says (experiments.ts).
  experiments?: Record<string, boolean>;
  // The gateway, when it isn't the `connectors` MCP server in
  // ~/.claude.json; url "" or enabled: false turns the panel's polling off.
  connectors?: { url?: string; enabled?: boolean };
  // The email watcher (mail-watch.ts): the command that prints new emails,
  // whether it's enabled, how often, when the pile comes, and the decisions
  // it may act on.
  mailWatch?: MailWatchSettings;
  // Agent Archive through Threadbear (agent-archive.ts): its repo and the machines its sync is pushed to.
  archive?: ArchiveSettings;
  // The memory vault (experiment memoryVault, memory-vault.ts): renamed
  // repos, old path to new ({"~/dev/old-name": "~/dev/new-name"}), whose
  // memory under the old name is merged into the new one's.
  memoryVaultAliases?: Record<string, string>;
  // Recipes (recipes.ts): where the user's own recipes
  // and set-up recipes' working files go. Default ~/ThreadbearThreads/recipes.
  recipes?: { folder?: string };
  // Tasks (task-autofill.ts): alwaysDue: true gives every personal (unfiled)
  // task saved with its due date on automatic a date, the words' or the
  // coming weekend, except ideas. Off unless true; Mike's runners set it.
  tasks?: { alwaysDue?: boolean };
};

// What defaults.permissionMode may be. Not Plan first: that waits for Mike
// to approve a plan, so a thread nobody's watching (a schedule, one from
// the phone) would only sit there.
type DefaultMode = Exclude<PermissionMode, 'plan'>;
// See Config.labPanelLines.
const LAB_PANEL_LINES = 150;


function defaultModeOf(v: unknown): DefaultMode | undefined {
  return v === 'full' || v === 'ask' || v === 'auto' ? v : undefined;
}

export function defaultHome(userHome = os.homedir()): string {
  return dataDirFor({ home: userHome });
}

// ~\ too on Windows, where a person types the separator they're used to.
export function expandHome(p: string, userHome = os.homedir()): string {
  if (p === '~') return userHome;
  if (p.startsWith('~/') || (path.sep === '\\' && p.startsWith('~\\'))) return path.join(userHome, p.slice(2));
  return p;
}

// Claude Code's native install (~/.local/bin/claude) first, then a claude on
// the runner's PATH, which is where npm and Homebrew put theirs. Kept as the
// link they made rather than where it points, so an update that moves the
// link is followed. With neither, the native path, which the runner's notice
// then says is missing. Only ~/.local/bin counted until 13 Nov 2026, though
// INSTALL.md said the PATH's would do (jayehzzz's fork).
function findClaude(pathEnv: string, userHome: string): string {
  const native = path.join(userHome, '.local', 'bin', exeName('claude'));
  if (onPath('claude', path.dirname(native))) return native;
  return onPath('claude', pathEnv) ?? native;
}

// A runner.json that's there but doesn't read as a JSON object: a hand edit
// with a trailing comma, a stray character, an empty file. Every write to
// runner.json reads it first and writes back what it read plus a change, so
// reading this as {} rewrote the file with almost nothing in it (accounts,
// pools, experiments gone) and a new runner id, which Convex then took for a
// new runner (9 Nov review). Now nothing writes it until it reads again,
// and the runner won't start (main.ts).
export class RunnerJsonError extends Error {
  readonly file: string;
  readonly problem: string;
  constructor(file: string, problem: string) {
    super(`${file} isn't valid JSON, so the runner won't start or change it until it is: ${problem}. Fix it by hand, or move it aside to start afresh.`);
    this.name = 'RunnerJsonError';
    this.file = file;
    this.problem = problem;
  }
}

// What's wrong with JSON that didn't parse, in words that never quote it:
// V8's message can carry a stretch of the file ("Unexpected token '}',
// "...secret..." is not valid JSON"), and this goes to the log, an RPC
// error and, through a logged warning, Sentry. Only its generic part and a
// line and column worked out here.
function jsonProblem(text: string, error: unknown): string {
  if (!text.trim()) return 'it is empty';
  const message = error instanceof Error ? error.message : '';
  const at = /^(.*?) in JSON at position (\d+)/.exec(message);
  if (at && !/["']/.test(at[1].replace(/'[,}\]:]'/g, ''))) {
    const position = Number(at[2]);
    const before = text.slice(0, position);
    const line = before.split('\n').length;
    const column = position - before.lastIndexOf('\n');
    return `${at[1].charAt(0).toLowerCase()}${at[1].slice(1)}, at line ${line}, column ${column}`;
  }
  if (message.startsWith('Unexpected end of JSON input')) return 'it ends partway through';
  return "it isn't valid JSON (a trailing comma, a missing quote or bracket?)";
}

// The text of the last runner.json each home read cleanly in this process,
// for the read-only lookups below while the file is broken mid-run. Text,
// parsed again for each caller, so none can change another's copy (and a
// structuredClone of a deeply nested file overflowed the stack).
const lastGoodRunnerJson = new Map<string, string>();

// A runner.json that's a link (to a dotfiles folder, say) is read through
// it, so the file it leads to is the settings, and nothing kept a thread
// below Full access from writing that file: only the data folder is denied
// (Codex's review of the email hold, 11 Dec 2026). The runner's own
// process (main.ts calls ownRunnerJson) therefore puts a plain copy of
// what it read in the link's place, as any write of runner.json already
// did (the rename in writeRunnerJson replaces the link), and from then on
// the settings are the file in the data folder. Only for the data folder
// it owns, once it holds that folder's lock (a second runner that finds it
// taken changes nothing); `tb` and tests leave a link alone. `told`: called
// for each link replaced.
const ownedHomes = new Map<string, () => void>();
export function ownRunnerJson(home: string, told: () => void = () => {}): void {
  ownedHomes.set(home, told);
}
export function disownRunnerJson(home: string): void {
  ownedHomes.delete(home);
}

function replaceLink(home: string, file: string, text: string): void {
  const told = ownedHomes.get(home);
  if (!told) return;
  try {
    if (!fs.lstatSync(file).isSymbolicLink()) return;
    atomicWriteFileSync(file, text);
  } catch {
    return; // can't be written here: it stays a link, read as before
  }
  told();
}

// runner.json, or {} when there's none yet. Throws RunnerJsonError when it's
// there but broken, so a caller that writes it back can't wipe it.
export function readRunnerJson(home: string): RunnerJson {
  const file = path.join(home, 'runner.json');
  let text: string;
  try {
    // TextDecoder skips the UTF-8 BOM some Windows editors write.
    text = new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(file));
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      // A link whose target has gone is a runner.json that's there, not a
      // first run: reading it as {} made a new runner id and replaced the
      // link with a plain file.
      let link = false;
      try {
        link = fs.lstatSync(file).isSymbolicLink();
      } catch {
        // no file and no link: a first run
      }
      if (link) throw new RunnerJsonError(file, "it's a link to a file that isn't there");
      return {};
    }
    if (code === 'ERR_ENCODING_INVALID_ENCODED_DATA') throw new RunnerJsonError(file, 'the file contains invalid UTF-8');
    throw new RunnerJsonError(file, `it can't be read (${code ?? 'error'})`);
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (e) {
    throw new RunnerJsonError(file, jsonProblem(text, e));
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) throw new RunnerJsonError(file, 'it holds JSON, but not an object in { }');
  lastGoodRunnerJson.set(home, text);
  replaceLink(home, file, text);
  return json as RunnerJson;
}

// For lookups that only read (an experiment's switch, a default), so a file
// broken while the runner is up doesn't make each of them throw: the last
// copy that read cleanly, or {} if none has. Never write back what this
// returns; use readRunnerJson for that.
export function peekRunnerJson(home: string): RunnerJson {
  try {
    return readRunnerJson(home);
  } catch (e) {
    if (!(e instanceof RunnerJsonError)) throw e;
    const last = lastGoodRunnerJson.get(home);
    return last === undefined ? {} : (JSON.parse(last) as RunnerJson);
  }
}

export function writeRunnerJson(home: string, data: RunnerJson): void {
  // Throws on a broken file rather than writing over it, whatever the
  // caller read (or didn't) first. An edit that lands in the moment between
  // this read and the rename below can still be replaced; nothing short of
  // a lock every editor honours closes that.
  readRunnerJson(home);
  const text = JSON.stringify(data, null, 2) + '\n';
  atomicWriteFileSync(path.join(home, 'runner.json'), text);
  lastGoodRunnerJson.set(home, text);
}

// The app finds the runner through runner.json, so it always names the port
// the runner is actually listening on (THREADBEAR_PORT and port 0 included),
// and shows the default folder so it's easy to change.
export function recordListening(home: string, port: number, defaultCwd: string): void {
  const json = readRunnerJson(home);
  if (json.port === port && json.defaults?.cwd) return;
  json.port = port;
  json.defaults = { cwd: defaultCwd, ...json.defaults };
  writeRunnerJson(home, json);
}

// The app was called Threadbare until 27 Oct 2026, and its variables were
// THREADBARE_*. Threads, skills and launchd jobs from before then may still
// set the old names, so each one stands in for its new name when that
// isn't set. On import, so every entry point (the runner, tb) gets it.
export function adoptOldNames(env: NodeJS.ProcessEnv): void {
  for (const [k, v] of Object.entries(env)) {
    if (!k.startsWith('THREADBARE_') || v === undefined) continue;
    const name = 'THREADBEAR_' + k.slice('THREADBARE_'.length);
    if (env[name] === undefined) env[name] = v;
  }
}
adoptOldNames(process.env);

// `readOnly`: a broken runner.json reads as {} instead of throwing, for a
// tb command that only looks (tb logs, to see why the runner won't start).
// Nothing loaded that way may write runner.json.
export function loadConfig(env: NodeJS.ProcessEnv = process.env, opts: { readOnly?: boolean } = {}): Config {
  adoptOldNames(env);
  const userHome = env.HOME || os.homedir();
  const expand = (p: string) => expandHome(p, userHome);
  // THREADBEAR_DATA_DIR is the name the Mac app uses for the same override.
  const home = path.resolve(expand(env.THREADBEAR_HOME || env.THREADBEAR_DATA_DIR || defaultHome(userHome)));
  const json = opts.readOnly ? peekRunnerJson(home) : readRunnerJson(home);
  const port = Number(env.THREADBEAR_PORT || json.port || DEFAULT_PORT);
  const idleMs = env.THREADBEAR_IDLE_MS
    ? Number(env.THREADBEAR_IDLE_MS)
    : (json.idleMinutes ?? 30) * 60_000;
  const maxLive = Number(env.THREADBEAR_MAX_LIVE || json.maxLiveCLIs || DEFAULT_MAX_LIVE);
  const codexPath = nonEmpty(env.THREADBEAR_CODEX_PATH) ?? nonEmpty(json.codexPath);
  const models = providerMap(json.defaults?.models, nonEmpty);
  const efforts = providerMap(json.defaults?.efforts, (v) => (isEffortLevel(v) ? v : undefined));
  return {
    home,
    userHome,
    pathEnv: env.PATH ?? '',
    port,
    host: '127.0.0.1',
    maxLive: Number.isFinite(maxLive) && maxLive >= 1 ? Math.floor(maxLive) : DEFAULT_MAX_LIVE,
    logFile: expand(env.THREADBEAR_LOG || logFileFor({ home: userHome })),
    claudePath: expand(env.THREADBEAR_CLAUDE_PATH || json.claudePath || findClaude(env.PATH ?? '', userHome)),
    idleMs,
    defaults: {
      cwd: expand(json.defaults?.cwd || DEFAULT_CWD),
      accountId: json.defaults?.accountId,
      ...(nonEmpty(json.defaults?.poolId) ? { poolId: nonEmpty(json.defaults?.poolId) } : {}),
      model: nonEmpty(json.defaults?.model),
      ...(models ? { models } : {}),
      ...(efforts ? { efforts } : {}),
      ...((m) => (m ? { permissionMode: m } : {}))(defaultModeOf(json.defaults?.permissionMode)),
    },
    claudeMainDir: expand(env.THREADBEAR_CLAUDE_MAIN_DIR || '~/.claude'),
    claudeMainJson: expand(env.THREADBEAR_CLAUDE_MAIN_JSON || '~/.claude.json'),
    tokenStatsAccountsDir: expand(
      env.THREADBEAR_ACCOUNTS_DIR || '~/Library/Application Support/Token Stats/Accounts',
    ),
    accountsDir: path.join(home, 'accounts'),
    followMain: env.THREADBEAR_FOLLOW_MAIN ? env.THREADBEAR_FOLLOW_MAIN !== '0' : json.followMain !== false,
    bulletReplies: json.bulletReplies !== false,
    // On unless runner.json turns it off (2 Nov: Mike found it the right
    // balance, and it's no longer in Settings).
    oneReply: json.oneReply !== false,
    labReview: json.labReview !== false,
    ...reviewerLists(json.labReviewers, json.labPanel),
    labPanelLines: typeof json.labPanelLines === 'number' && Number.isFinite(json.labPanelLines) && json.labPanelLines >= 0 ? Math.floor(json.labPanelLines) : LAB_PANEL_LINES,
    // On for everyone since 10 Nov 2026, after a few days as an experiment
    // on Mike's Mac; Settings turns it off for anyone who'd rather.
    keepAwake: json.keepAwake !== false,
    ...(json.releases?.publish === true ? { releases: { publish: true, ...(typeof json.releases.signingKey === 'string' ? { signingKey: expand(json.releases.signingKey) } : {}), ...(typeof json.releases.signingProvider === 'string' ? { signingProvider: expand(json.releases.signingProvider) } : {}), ...(json.releases.delegate === true ? { delegate: true } : {}) } } : {}),
    models: modelSettingsFrom(json),
    ...(codexPath ? { codexPath: expand(codexPath) } : {}),
    ...((p) => (p ? { cursorPath: expand(p) } : {}))(nonEmpty(env.THREADBEAR_CURSOR_PATH) ?? nonEmpty(json.cursorPath)),
    ...((p) => (p ? { opencodePath: expand(p) } : {}))(nonEmpty(env.THREADBEAR_OPENCODE_PATH) ?? nonEmpty(json.opencodePath)),
    ...((p) => (p ? { antigravityPath: expand(p) } : {}))(nonEmpty(env.THREADBEAR_ANTIGRAVITY_PATH) ?? nonEmpty(json.antigravityPath)),
    ...((p) => (p ? { grokPath: expand(p) } : {}))(nonEmpty(env.THREADBEAR_GROK_PATH) ?? nonEmpty(json.grokPath)),
    codexArgs: Array.isArray(json.codexArgs) ? json.codexArgs.filter((a): a is string => typeof a === 'string') : [],
    codexMainDir: expand(env.THREADBEAR_CODEX_MAIN_DIR || '~/.codex'),
    tokenStatsLimitsFile: expand(
      env.THREADBEAR_TOKEN_STATS_LIMITS || '~/Library/Application Support/Token Stats/limits.json',
    ),
    cliUpdates: cliUpdatesConfig(json.cliUpdates, env.THREADBEAR_CLI_UPDATES),
    tokenTally: env.THREADBEAR_TOKEN_TALLY !== 'off',
    accountNotes: stringMap(json.accountNotes) ?? { ...DEFAULT_ACCOUNT_NOTES },
    ...((h) => (h.length ? { hiddenLogins: h } : {}))(
      Array.isArray(json.hiddenLogins) ? json.hiddenLogins.filter((x): x is string => typeof x === 'string' && x !== '') : [],
    ),
    ...((c) => {
      if (!opts.readOnly) for (const e of c.errors) console.warn('runner.json claudeLogins: ' + e);
      return c.logins.length ? { claudeLogins: c.logins } : {};
    })(parseClaudeLogins(json.claudeLogins, userHome)),
    poolFolders: folderMap(json.poolFolders) ?? { ...DEFAULT_POOL_FOLDERS },
    ...((f) => (f.length ? { retiredSandboxFolders: f } : {}))(retiredSandboxFolders(json.sandbox, expand)),
    ...(Array.isArray(json.pools) && json.pools.length ? { pools: json.pools } : {}),
    sync: syncConfig(json.sync, env),
    secretCheck: json.secretCheck?.enabled === true,
    ...connectorsConfig(json.connectors, env, expand(env.THREADBEAR_CLAUDE_MAIN_JSON || '~/.claude.json')),
  };
}

// THREADBEAR_CONNECTORS_URL wins (empty or "off" turns it off, for tests),
// then runner.json, then the main login's `connectors` MCP server. The
// gateway's calls carry its token, so a URL that isn't https (or plain
// http to this Mac) leaves it off rather than falling back on the next.
function connectorsConfig(raw: RunnerJson['connectors'], env: NodeJS.ProcessEnv, claudeJson: string): Pick<Config, 'connectorsUrl' | 'connectorsRefused'> {
  const fromEnv = env.THREADBEAR_CONNECTORS_URL;
  const found = fromEnv !== undefined ? (fromEnv.trim() && fromEnv.trim() !== 'off' ? { url: fromEnv.trim(), from: 'THREADBEAR_CONNECTORS_URL' } : undefined) : gatewayUrlFrom(raw, claudeJson);
  if (!found) return {};
  const problem = credentialUrlProblem(found.url);
  if (problem) return { connectorsRefused: `${found.from} ${problem}` };
  const url = gatewayBase(found.url);
  if (!url) return {};
  return { connectorsUrl: url };
}

// THREADBEAR_SYNC=off wins over runner.json; THREADBEAR_SYNC_URL points a
// test or dev runner at its own deployment. Every post carries the runner
// key and thread text, so a URL that isn't https (or plain http to this
// Mac, a local backend) isn't used: sync stays off and says why, rather
// than falling back on runner.json's.
function syncConfig(raw: RunnerJson['sync'], env: NodeJS.ProcessEnv): Config['sync'] {
  const fromEnv = nonEmpty(env.THREADBEAR_SYNC_URL);
  const url = fromEnv ?? nonEmpty(raw?.url);
  const out: Config['sync'] = { enabled: env.THREADBEAR_SYNC === 'off' ? false : raw?.enabled !== false };
  const problem = url ? credentialUrlProblem(url) : undefined;
  if (problem) out.urlRefused = `${fromEnv ? 'THREADBEAR_SYNC_URL' : 'sync.url in runner.json'} ${problem}`;
  else if (url) out.url = url;
  // Where the website is, for a self-hosted backend, which serves it on a
  // port of its own (docs/self-hosting.md). A cloud deployment leaves it
  // out: its site is the .convex.site twin of url.
  try {
    const site = websiteUrl(raw?.site);
    if (site) out.site = site;
  } catch (e) {
    out.siteRefused = (e as Error).message;
  }
  const name = nonEmpty(raw?.name);
  if (name) out.name = name;
  const runnerId = nonEmpty(raw?.runnerId);
  if (runnerId) out.runnerId = runnerId;
  const icon = nonEmpty(raw?.icon);
  if (icon) out.icon = icon;
  if (raw?.pastedPictures === false) out.pastedPictures = false;
  // Unset stays unset, which is off: an update never switches it on.
  if (raw?.full === true) out.full = true;
  else if (raw?.full === false) out.full = false;
  if (raw?.usageWarning === false) out.usageWarning = false;
  return out;
}

function nonEmpty(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

// { claude?, codex? } with only the providers that have a usable value;
// undefined when none has, so an unset map stays absent.
function providerMap<V>(raw: unknown, read: (v: unknown) => V | undefined): Partial<Record<Provider, V>> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Partial<Record<Provider, V>> = {};
  for (const [p, v] of Object.entries(raw)) {
    const value = read(v);
    if (isProvider(p) && value !== undefined) out[p] = value;
  }
  return Object.keys(out).length ? out : undefined;
}

// runner.json poolFolders: login id to folders. Anything else is ignored.
function folderMap(v: unknown): Record<string, string[]> | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const out: Record<string, string[]> = {};
  for (const [k, list] of Object.entries(v)) if (Array.isArray(list)) out[k] = list.filter((x): x is string => typeof x === 'string');
  return out;
}

function stringMap(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  return Object.fromEntries(Object.entries(raw).filter((e): e is [string, string] => typeof e[1] === 'string'));
}

// THREADBEAR_CLI_UPDATES=off turns both off whatever runner.json says: tests
// and dev runners must never install a CLI.
function cliUpdatesConfig(raw: Partial<CliUpdatesConfig> | undefined, envValue: string | undefined): CliUpdatesConfig {
  const policy = (v: unknown, fallback: CliPolicy): CliPolicy =>
    typeof v === 'string' && (CLI_POLICIES as readonly string[]).includes(v) ? (v as CliPolicy) : fallback;
  const count = (v: unknown, fallback: number, min: number): number =>
    typeof v === 'number' && Number.isFinite(v) && v >= min ? Math.floor(v) : fallback;
  const off = envValue === 'off';
  return {
    claude: off ? 'off' : policy(raw?.claude, DEFAULT_CLI_UPDATES.claude),
    codex: off ? 'off' : policy(raw?.codex, DEFAULT_CLI_UPDATES.codex),
    checkMinutes: count(raw?.checkMinutes, DEFAULT_CLI_UPDATES.checkMinutes, 1),
    // Fewer than 2 would leave nothing for "Go back".
    keepCodexVersions: count(raw?.keepCodexVersions, DEFAULT_CLI_UPDATES.keepCodexVersions, 2),
    extra: extraUpdatesFrom(raw?.extra, envValue),
  };
}

const DEFAULT_SMALL_MODEL_POOL = 'claude';

// Small-job providers in Mike's chosen order (runner.json `models.providers`).
// Lenient on disk: unknown or non-smallJobs entries are skipped, duplicates
// count once. Undefined for absent or null (default order); an explicit empty
// array is preserved.
export function parseSmallJobProviders(raw: unknown): Provider[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: Provider[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && isProvider(item) && PROVIDER_INFO[item].smallJobs && !out.includes(item)) {
      out.push(item);
    }
  }
  return out;
}

export function smallJobProviderProblem(raw: unknown): string | undefined {
  const allowed = (Object.keys(PROVIDER_INFO) as Provider[]).filter((p) => PROVIDER_INFO[p].smallJobs);
  if (typeof raw !== 'string' || !isProvider(raw) || !PROVIDER_INFO[raw].smallJobs) {
    return `models.providers entries must be one of ${allowed.join(', ')}`;
  }
  return undefined;
}

function modelSettingsFrom(json: RunnerJson): Config['models'] {
  const folders = json.models?.privateFolders;
  const pool = json.models?.pool;
  const providers = parseSmallJobProviders(json.models?.providers);
  return {
    // Absent or not a string: the Claude pool. null is Mike saying none.
    pool: pool === null ? null : typeof pool === 'string' && pool.trim() ? pool.trim() : DEFAULT_SMALL_MODEL_POOL,
    privateFolders: Array.isArray(folders) ? folders.filter((f): f is string => typeof f === 'string' && f.trim() !== '') : [],
    ...(providers !== undefined ? { providers } : {}),
  };
}

// Where a client (tb) finds the runner. THREADBEAR_PORT=0 tells a runner to
// take any free port, and the CLIs a dev or sandbox runner starts inherit
// it, so then the port it got, in runner.json, is the one to use.
export function runnerUrl(cfg: Config, env: NodeJS.ProcessEnv = process.env): string {
  if (env.THREADBEAR_URL) return env.THREADBEAR_URL;
  const port = cfg.port || readRunnerJson(cfg.home).port || DEFAULT_PORT;
  return `ws://127.0.0.1:${port}/rpc`;
}

export const paths = {
  secrets: (home: string) => path.join(home, 'secrets'),
  // ask_secret's answers: a folder beside the data folder, not in it, so a
  // thread below Full access can use the one it was given. Inside, its path
  // would name the data folder, which the secrets guard refuses alongside
  // any wildcard (a `?` in a URL, a `[` test) for what it could reach; a
  // lexical exception for the answers was broken twice in review (17 Dec
  // 2026). `.asked-Threadbear`: no spelling of the data folder is part of it,
  // nor its path a prefix (`.threadbear-asked` beside `.threadbear` was:
  // Opus's review, 18 Dec 2026).
  // Beside the real folder, where the data folder is a link (one on another
  // volume keeps its answers there too), and without the name's own leading
  // dots (/data/.threadbear's is /data/.asked-threadbear). SecretStore falls
  // back to secrets/asked where this can't be its own folder.
  answers: (home: string) => {
    let real = path.resolve(home);
    try {
      real = process.platform === 'win32' ? fs.realpathSync.native(real) : fs.realpathSync(real);
    } catch {
      // not there yet: as written
    }
    return path.join(path.dirname(real), `.asked-${path.basename(real).replace(/^\.+/, '') || 'threadbear'}`);
  },
  token: (home: string) => path.join(home, 'secrets', 'runner-token'),
  threads: (home: string) => path.join(home, 'threads'),
  thread: (home: string, id: string) => path.join(home, 'threads', id),
  media: (home: string, id: string) => path.join(home, 'threads', id, 'media'),
  blobs: (home: string, id: string) => path.join(home, 'threads', id, 'blobs'),
  panels: (home: string, id: string) => path.join(home, 'threads', id, 'panels'),
  inbox: (home: string) => path.join(home, 'inbox'),
  run: (home: string) => path.join(home, 'run'),
};

// Creates the data dir layout and the bearer token (0600) if missing.
export function ensureHome(home: string): void {
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(paths.threads(home), { recursive: true });
  fs.mkdirSync(paths.inbox(home), { recursive: true });
  fs.mkdirSync(paths.run(home), { recursive: true });
  fs.mkdirSync(paths.secrets(home), { recursive: true, mode: 0o700 });
  fs.chmodSync(paths.secrets(home), 0o700);
  const tokenPath = paths.token(home);
  if (!fs.existsSync(tokenPath)) {
    fs.writeFileSync(tokenPath, crypto.randomBytes(32).toString('base64url') + '\n', { mode: 0o600 });
  }
  fs.chmodSync(tokenPath, 0o600);
}

// Separate from the RPC bearer: possession of that token must not let a
// caller forge another runner's in-memory process attribution.
export function readRegistryKey(home: string): string {
  const dir = paths.secrets(home);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'process-registry-key');
  const tmpPrefix = 'process-registry-key.';
  if (!fs.existsSync(file)) {
    // Written whole to a temporary name, then linked into place, so a
    // second runner starting at the same moment never reads a half-written
    // key: the link either lands or finds the other runner's.
    const tmp = path.join(dir, `${tmpPrefix}${process.pid}.${crypto.randomBytes(6).toString('hex')}`);
    fs.writeFileSync(tmp, crypto.randomBytes(32).toString('base64url') + '\n', { flag: 'wx', mode: 0o600 });
    try {
      fs.linkSync(tmp, file);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      // A filesystem without hard links: claim the name directly instead.
      if (code === 'EPERM' || code === 'ENOTSUP' || code === 'EOPNOTSUPP' || code === 'ENOSYS' || code === 'EINVAL') {
        try { fs.copyFileSync(tmp, file, fs.constants.COPYFILE_EXCL); } catch (c) { if ((c as NodeJS.ErrnoException).code !== 'EEXIST') throw c; }
      } else if (code !== 'EEXIST') throw e;
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }
  // Temporary names left by a runner that stopped mid-way (or another one
  // starting now) still count as links to the key: drop them. Removing
  // one another runner is about to remove itself is harmless.
  const key = fs.lstatSync(file, { bigint: true });
  for (const name of key.nlink > 1n && key.ino !== 0n ? fs.readdirSync(dir) : []) {
    if (!name.startsWith(tmpPrefix)) continue;
    try {
      const other = fs.lstatSync(path.join(dir, name), { bigint: true });
      if (other.ino === key.ino && other.dev === key.dev) fs.rmSync(path.join(dir, name), { force: true });
    } catch { /* gone already */ }
  }
  const stat = fs.lstatSync(file);
  // One link only: a hard link elsewhere would let whoever made it read or
  // replace the key from outside the secrets folder.
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 128) throw new Error('Invalid process registry signing-key file');
  fs.chmodSync(file, 0o600);
  const value = fs.readFileSync(file, 'utf8').trim();
  if (!/^[A-Za-z0-9_-]{43}$/.test(value)) throw new Error('Invalid process registry signing key');
  return value;
}

export function readToken(home: string): string {
  return fs.readFileSync(paths.token(home), 'utf8').trim();
}

// runner.json's old `sandbox: { folders: [...] }`, each folder absolute.
function retiredSandboxFolders(raw: unknown, expand: (p: string) => string): string[] {
  if (!raw || typeof raw !== 'object') return [];
  const folders = (raw as { folders?: unknown }).folders;
  return Array.isArray(folders) ? folders.filter((f): f is string => typeof f === 'string' && !!f.trim()).map((f) => path.resolve(expand(f.trim()))) : [];
}
