// tb: a small command line client for testing and scripting the runner.
import { parseArgs } from 'node:util';
import { startedByFlags } from './started-by-flags.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, peekRunnerJson, runnerUrl, RunnerJsonError } from './config.ts';
import { connectTb, onDisk, ownerOnly } from './tb-connect.ts';
import { RpcClientError, RunnerClient } from './client.ts';
import { poolLine, sameEmailWarnings } from './pools.ts';
import { resetHintWords } from './reset-hint.ts';
import { resetTime } from './usage.ts';
import { providerName } from './providers.ts';
import type { Account, ImageRef, Pool, LibrarianStatus, PersistedEvent, Project, RunnerDefaults, Schedule, ThreadSummary } from './protocol.ts';
import type { Settings } from './settings.ts';
import { backgroundFlag } from './protocol.ts';
import { parseIsoTime, parseWhen as parseLater, relativeFuture } from './when.ts';
import { DEV_HELP, formatModels, logsCommand, runDev } from './tb-dev.ts';
import { findWorktreePatch, isInside } from './patches.ts';
import { patchCheckCommand } from './patch-check.ts';
import { pluginCommand } from './plugin-cli.ts';
import { TRUST_ALL } from './patch-trust.ts';
import { checkHostSet, checkoutTop, land, landTargetFromGit, preflightLand, realpath, type LandTarget } from './worktrees.ts';
import { isInsideMacSandbox } from './sandbox-ready.ts';
import { landRefusal, pushAfterLanding } from './follow-origin.ts';
import { refreshMainInstalls } from './main-installs.ts';
import { refreshMainHooks } from './main-hooks.ts';
import { gateCacheDir, gh } from './land-gate.ts';
import { sayRedOnLanding, sendParams, watchRed, type FixThreads } from './red-watch.ts';
import { WORKER_ENV, detachable, landInBackground, landWorker } from './land-detach.ts';
import { activityCommand } from './activity.ts';
import { runnerKeysCommand } from './runner-keys.ts';
import { pickRunner } from './moves.ts';
import { formatIndex, formatRecheck, type IndexStatus, type NoIndex } from './archive-progress.ts';
import { forTerminal } from './terminal-text.ts';
import { formatArchiveLimits, parseSize, type ArchiveLimits } from './archive-limits.ts';
import { buildExit, formatBuild, type BuildResult } from './archive-build.ts';
import { staleRelease, readRelease } from './release.ts';
import { recordLandedMain } from './main-vouch.ts';
import { untrustedGit } from './safe-git.ts';
import { COUNCIL_LABEL, COUNCIL_NO_LAND } from './council.ts';
import { folderCopiesRoot } from './folder-copy.ts';

// As the runner does (main.ts): on Windows a program named without a path
// is never taken from the folder tb runs in, as `tb land` runs git and gh in
// a repo's folder (Gemini's break-it review of 187/188, 28 Nov 2026).
if (process.platform === 'win32') process.env.NoDefaultCurrentDirectoryInExePath = '1';

const OPTIONS = {
  cwd: { type: 'string' },
  // tb move <id> --to <runner> --preview (moving a thread to another machine).
  preview: { type: 'boolean' },
  account: { type: 'string' },
  pool: { type: 'string' },
  model: { type: 'string' },
  effort: { type: 'string' },
  ask: { type: 'boolean' },
  // tb checkup --post / --skip (checkup.ts).
  post: { type: 'boolean' },
  skip: { type: 'boolean' },
  auto: { type: 'boolean' },
  plan: { type: 'boolean' },
  full: { type: 'boolean' },
  text: { type: 'string' },
  image: { type: 'string', multiple: true },
  wait: { type: 'boolean' },
  json: { type: 'boolean' },
  // tb unarchive --wrong-hide: the quiet inbox shouldn't have hidden it.
  'wrong-hide': { type: 'boolean' },
  snoozed: { type: 'boolean' },
  archived: { type: 'boolean' },
  all: { type: 'boolean' },
  from: { type: 'string' },
  why: { type: 'string' },
  icon: { type: 'string' },
  to: { type: 'string' },
  'until-done': { type: 'boolean' },
  at: { type: 'string' },
  cron: { type: 'string' },
  tz: { type: 'string' },
  title: { type: 'string' },
  labels: { type: 'string' },
  field: { type: 'string', multiple: true },
  system: { type: 'string' },
  remove: { type: 'boolean' },
  'dry-run': { type: 'boolean' },
  again: { type: 'boolean' },
  'despite-red': { type: 'boolean' },
  quiet: { type: 'boolean' },
  'allow-format': { type: 'string' },
  'expect-commit': { type: 'string' },
  'expect-base': { type: 'string' },
  // tb-dev.ts
  last: { type: 'string' },
  tools: { type: 'boolean' },
  out: { type: 'string' },
  // tb plugin preview
  panel: { type: 'string' },
  in: { type: 'string' },
  // tb archive build
  period: { type: 'string' },
  keep: { type: 'string' },
  upload: { type: 'boolean' },
  now: { type: 'boolean' },
  force: { type: 'boolean' },
  resume: { type: 'string' },
  'no-resume': { type: 'boolean' },
  cancel: { type: 'boolean' },
  reason: { type: 'string' },
  thread: { type: 'string' },
  'max-wait': { type: 'string' },
  // tb runner
  ssh: { type: 'string' },
  id: { type: 'string' },
  finish: { type: 'boolean' },
  replace: { type: 'boolean' },
  // tb runner audit (--remove is tb models' already)
  drop: { type: 'string', multiple: true },
  snapshot: { type: 'string' },
  'keys-checked': { type: 'boolean' },
  'lock-out': { type: 'string', multiple: true },
  purge: { type: 'boolean' },
  lines: { type: 'string', short: 'n' },
  follow: { type: 'boolean', short: 'f' },
  since: { type: 'string' },
  summary: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
} as const;

const HELP = `tb: talk to the Threadbear runner

  tb new "text" [--cwd DIR] [--pool ID | --account ID] [--model M] [--effort L] [--ask | --auto | --plan | --full] [--image FILE]... [--wait]
                [--from NAME] [--why WORDS] [--icon SYMBOL]
                                  --pool runs it on a pool (the login with room, moving when
                                  one runs dry); --account pins it to one login. With no mode
                                  it's runner.json's defaults.permissionMode, else full. --from says a
                                  tool started it, --why says why in a few words and --icon is
                                  an SF Symbol: the row shows them under the title
  tb send <threadId> "text" [--image FILE]... [--wait]
  tb list [--snoozed] [--archived] [--all] [--json]
  tb search "words" [--json]
  tb tail <threadId> [--from SEQ] [--json] [--until-done]
  tb events <threadId> [--from SEQ] [--to SEQ] [--json]
                                  each event with its seq first (Copy debug info's "events: 5-9")
  tb interrupt <threadId>
  tb approve <threadId> <approvalId> [allow|allowAlways|deny]
  tb answer <threadId> <approvalId> "answer"
  tb snooze <threadId> <ISO time or 30m, 2h, 1d, or restart>
  tb archive <threadId>      tb unarchive <threadId> [--wrong-hide]
  tb archive limits [<size>|default]  the archive's storage limit in Convex (the main Mac's to set, e.g. 10G)
  tb archive build [--period <date>] [--keep <dir>] [--upload]
                                  a build of the archive's index segments (every period with a change, or
                                  the one holding the date): sizes and timings, never the text. Without
                                  --upload nothing is uploaded, and --keep keeps the files in that folder;
                                  with it each period built is put into Convex, newest first
  tb move <threadId> <folder>
  tb move <threadId> --to <runner> [--cwd DIR] [--account ID] [--preview]
                                  moves the thread whole to another of your machines
                                  (asked of the main Mac's runner). --preview says where it would go and what
                                  stops it, without moving
  tb delete <threadId>
  tb accounts                     the Claude and Codex logins (* new threads start on it)
  tb accounts --json              every login with its usage (weekly %, resets) and resetHint as JSON
  tb accounts <account> [--json]  that account's models and its default
  tb pools [--json]               the pools, their logins and room (* new threads start on it)
  tb actions <threadId> [--json]  the thread's actions, panels and patches (from its folder)
  tb patch-check <file.ts>... [--json]  loads patch files now: each one's load error, or the ids it gives
  tb plugin new <folder>          starts a plugin there from a working example (docs/writing-plugins.md)
  tb plugin check <folder> [--json]  what it adds, what it can reach and what's wrong with it. Runs none of it
  tb plugin preview <folder> [--panel ID] [--in FOLDER] [--out FILE] [--json]
                                  runs a panel's script as Threadbear would, here, and draws its rows on a page
  tb untrust-patches <threadId> <patch file>  stops trusting the repo that patch is in: its patches wait in Patches again
  tb highlights <threadId> [--json]  what the thread made, shared and pinned, and the librarian's brief
  tb pr-watch on|off <threadId> <pr url>...  a PR's auto-fix wand, for that thread
  tb pr-watch list [--json]          the PRs whose auto-fix wand is on
  tb panel <threadId> <panelId> [--json]  draws an image panel or fills a list panel now
  tb show-panel <threadId> <panel> [--reload] [--json]  opens a panel when the user looks at that thread (--reload: its page afresh)
  tb run <threadId> <actionId>    run one: a command's output is printed and goes into the thread
  tb schedule "text" (--at WHEN | --cron "0 9 * * 1-5") [--tz ZONE] [--title T]
              [--thread ID | --cwd DIR [--account ID | --pool ID] [--model M] [--effort L] [--ask | --auto | --full]]
                                  sends the text later: once (--at 30m, 2h, 1d, tomorrow
                                  or an ISO time) or on a cron; to a thread with --thread,
                                  otherwise to a new thread each time
  tb schedules [--json]           tb schedules run|pause|resume|delete <scheduleId>
  tb schedules update <scheduleId> [--text T] [--title T] [--at WHEN | --cron C] [--tz ZONE]
              [--cwd DIR] [--account ID | --pool ID] [--model M] [--effort L] [--ask | --auto | --full]
                                  changes a schedule; folder, account, model, effort and
                                  access only for one that starts a new thread
  tb projects [--archived] [--json]  the projects, their folders and thread counts
  tb projects show <project>      one project: goals, state, notes, threads
  tb projects add|remove <threadId> <project>   puts a thread in a project or takes it out, as the user would
  tb librarian [--json]           what the librarian is doing, its queue and what it did
  tb librarian run [<threadId>]   a look at a thread now; with none, at every recent thread it hasn't seen
  tb librarian pause|resume
  tb settings [--json]            what the Settings window shows
  tb settings full on|off         tool output to Convex too (from the next start)
  tb models [--json]              the small-model pool and private folders
  tb models pool <pool|off>       which pool's logins answer small jobs (off: none, so no titles or librarian)
  tb models try <job> "text" [--labels a,b] [--field name=description]... [--system S] [--cwd DIR]
                                  one call by hand: classify (--labels), extract (--field),
                                  summarize or generate. It spends like any other
  tb land [--dry-run] [--again] [--allow-format <id>] [--full]
                                  in a thread's own worktree: rebase its branch on main, run
                                  the repo's check, then move main to it (and push it, only in a
                                  repo listed in runner.json's pushAfterLanding);
                                  --dry-run stops before main moves. A GitHub workflow
                                  marked "# tb land: hold while red" that this sets off and is
                                  red on main gets a line saying so; it lands anyway. A branch changing a format command
                                  in .git-blame-ignore-revs or a config file one runs with lands
                                  only with the --allow-format id it shows for exactly those.
                                  --full runs every step, even those that passed before with
                                  the same files. A commit that already failed its check isn't
                                  checked again unchanged; --again does (a flaky test)
  tb red-watch [--quiet]          in a checkout: starts a thread to fix each workflow marked
                                  "# tb land: hold while red" gone red on main, and tells it
                                  when it fails again or passes (a schedule's check runs it
                                  with --quiet, which prints only when it couldn't)
  tb runner add <name> (--ssh <host> | --out <file>) [--id <runnerId>]
                                  on the main Mac: a backend key for another runner that acts
                                  as that runner alone, written over ssh into its
                                  secrets/convex-key (or a file); never printed
  tb runner list [--json]         tb runner revoke <runnerId> [--purge]  (--purge: and take out all it wrote)
  tb runner logins [<runnerId> <provider:email>... | none]
                                  on the main Mac: which logins a runner key's Mac gets this Mac's
                                  usage readings of (only your word counts, not what that Mac says)
  tb runner memory [<runnerId> on|off]
                                  on the main Mac: which other runners get this Mac's rules and
                                  memory notes (off: it gets none and removes its copy)
  tb runner check [--ssh <host>]  whether a Mac with a runner key also has a deploy key or
                                  Convex login (either can do anything to the deployment)
  tb runner rotate-owner [--finish] [--lock-out <runnerId,...>]
                                  on the main Mac: a new RUNNER_KEY with no gap (NEXT, restart, finish);
                                  not while Convex lists a deploy key made for another Mac
                                  (CONVEX_TEAM_TOKEN for the run lets it ask; else --keys-checked),
                                  nor while another runner is still on the main key (tb runner add
                                  it first, or --lock-out to cut it off)
  tb runner audit [--drop 2,5 --snapshot <hex>]
                                  what the old shared key could have left (tokens, keys,
                                  schedules, cards, messages, pictures), numbered; --drop
                                  takes out those rows, if the listing hasn't changed
  tb retitle [<threadId>...] [--dry-run] [--json]
                                  a model title for every thread still named by its first line,
                                  or for the ones given (never one named by hand)

Thread ids can be shortened to any unique prefix.
Uses THREADBEAR_HOME and THREADBEAR_PORT like the runner does.

${DEV_HELP}`;

// The flags each command reads. Any other is refused rather than ignored:
// `tb events <id> --from 3` used to print every event as if it had worked.
// Typed by OPTIONS, as one that isn't there is refused before it gets here.
type Flag = keyof typeof OPTIONS;
const COMMAND_FLAGS: Record<string, Flag[]> = {
  new: ['cwd', 'account', 'pool', 'model', 'effort', 'ask', 'auto', 'plan', 'full', 'image', 'wait', 'json', 'from', 'why', 'icon'],
  send: ['image', 'wait', 'json'],
  list: ['snoozed', 'archived', 'all', 'json'],
  search: ['json'],
  tail: ['from', 'json', 'until-done'],
  events: ['from', 'to', 'json'],
  interrupt: [],
  approve: [],
  answer: [],
  snooze: [],
  archive: ['period', 'keep'],
  unarchive: ['wrong-hide'],
  move: ['to', 'cwd', 'account', 'preview', 'json'],
  delete: [],
  accounts: ['json'],
  'patch-check': ['json'],
  plugin: ['json', 'panel', 'in', 'out'],
  'untrust-patches': [],
  pools: ['json'],
  schedule: ['at', 'cron', 'tz', 'title', 'thread', 'cwd', 'account', 'pool', 'model', 'effort', 'ask', 'auto', 'full', 'json'],
  schedules: ['json', 'text', 'title', 'at', 'cron', 'tz', 'cwd', 'account', 'pool', 'model', 'effort', 'ask', 'auto', 'full'],
  projects: ['json', 'archived'],
  librarian: ['json'],
  settings: ['json'],
  models: ['json', 'remove', 'labels', 'field', 'system', 'cwd'],
  status: ['json'],
  updates: ['json'],
  checkup: ['text', 'post', 'skip', 'json'],
  self: ['json'],
  restart: ['now', 'force', 'resume', 'no-resume', 'cancel', 'reason', 'thread', 'max-wait'],
  show: ['last', 'tools'],
  logs: ['lines', 'follow', 'thread'],
  activity: ['since', 'thread', 'summary', 'json'],
  export: ['out'],
  rpc: [],
  land: ['dry-run', 'again', 'despite-red', 'allow-format', 'full', 'expect-commit', 'expect-base'],
  'red-watch': ['quiet'],
  runner: ['ssh', 'out', 'id', 'json', 'finish', 'replace', 'drop', 'snapshot', 'keys-checked', 'lock-out', 'purge'],
};

// Read but never listed when a command refuses a flag: an agent that sees
// --force in "It takes ..." learns to cut every thread's work short (tb
// restart --now --force) or withdraw someone else's deploy.
// --despite-red did something until 24 Nov, when red stopped holding a
// landing: taken still, so a habit or an old script doesn't fail.
const HIDDEN_FLAGS = new Set(['force', 'despite-red', 'expect-commit', 'expect-base']);

// `tb show --help`: the help lines for that command (its usage line and
// the indented lines under it), or undefined for a command it doesn't know.
function commandHelp(cmd: string, help = HELP): string | undefined {
  const lines = help.split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const name = cmd.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (!new RegExp(`^\\s*tb ${name}(\\s|$)`).test(lines[i]) && !lines[i].includes(`tb ${cmd} <`)) continue;
    out.push(lines[i]);
    // The lines that carry on its description are indented past the usage.
    while (i + 1 < lines.length && /^ {6,}\S/.test(lines[i + 1]) && !/^\s*tb /.test(lines[i + 1])) out.push(lines[++i]);
  }
  return out.length ? out.join('\n') : undefined;
}

async function main(argv: string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: OPTIONS });
  } catch (e) {
    // A typo or a flag with no value: say which, not a stack trace.
    console.error(`${(e as Error).message}\nSee tb --help.`);
    return 2;
  }
  const { values, positionals } = parsed;
  const [cmd, ...args] = positionals;
  if (!cmd || values.help) {
    console.log((cmd && commandHelp(cmd)) || HELP);
    return cmd ? 0 : 1;
  }
  const allowed = COMMAND_FLAGS[cmd];
  if (allowed) {
    const wrong = (Object.keys(values) as Flag[]).filter((k) => values[k] !== undefined && !allowed.includes(k));
    if (wrong.length) {
      const names = wrong.map((k) => `--${k}`).join(', ');
      const shown = allowed.filter((k) => !HIDDEN_FLAGS.has(k));
      console.error(`tb ${cmd} doesn't take ${names}.${shown.length ? ` It takes ${shown.map((k) => `--${k}`).join(', ')}.` : ''}\nSee tb ${cmd} --help.`);
      return 2;
    }
  }
  // A tb older or newer than the release this Mac runs (release.ts,
  // staleRelease). Not again from tb land's background worker, the same tb.
  const stale = process.env[WORKER_ENV] ? undefined : staleRelease();
  if (stale) {
    // Quoted, as the data dir's path has a space on a Mac (Application Support).
    const tb = process.platform === 'win32' ? `"${stale.tb}"` : `'${stale.tb.replace(/'/g, `'\\''`)}'`;
    console.error(`tb: this is release ${stale.mine}'s tb, but the runner's current release is ${stale.current}: run ${tb} instead. (A thread keeps the PATH it started with.)`);
  }
  let cfg: ReturnType<typeof loadConfig>;
  try {
    cfg = loadConfig();
  } catch (e) {
    // A broken runner.json: say what's wrong with it, not a stack trace.
    if (!(e instanceof RunnerJsonError)) throw e;
    console.error(e.message);
    // tb logs and tb activity only read files, and the log is where to
    // look while the runner won't start, so they still run.
    if (cmd !== 'logs' && cmd !== 'activity') return 1;
    cfg = loadConfig(process.env, { readOnly: true });
  }
  if (cmd === 'logs') return logsCommand(cfg, values);
  // Loads patch files here, not in the runner: no runner needed.
  if (cmd === 'patch-check') return patchCheckCommand(args, Boolean(values.json));
  if (cmd === 'plugin') return pluginCommand(args, values);
  // The app's activity log is files on this Mac: no runner needed.
  if (cmd === 'activity') return activityCommand(cfg, values);
  // Works with no runner too: from any thread/ worktree, by git alone.
  // In a process of its own, which a time limit stopping this tb can't
  // reach once its check has started (land-detach.ts).
  if (cmd === 'land') {
    // Never from a council seat's copy of a folder (runner/council.ts).
    if (isInside(realpath(process.cwd()), realpath(folderCopiesRoot(cfg.home)))) {
      console.error(COUNCIL_NO_LAND);
      return 1;
    }
    const dryRun = Boolean(values['dry-run']);
    const allowFormat = typeof values['allow-format'] === 'string' ? values['allow-format'] : undefined;
    const full = Boolean(values.full);
    const expectCommit = typeof values['expect-commit'] === 'string' ? values['expect-commit'] : undefined;
    const expectBase = typeof values['expect-base'] === 'string' ? values['expect-base'] : undefined;
    const worker = landWorker();
    if (!worker || isInsideMacSandbox() || Boolean(process.env.THREADBEAR_THREAD_KEY)) {
      const gated = await restrictedLand(cfg, dryRun, allowFormat, full);
      if (gated !== undefined) return gated;
    }
    if (!worker && detachable()) return landInBackground(argv);
    return landCommand(cfg, dryRun, worker?.onLocked, allowFormat, full, expectCommit, expectBase, Boolean(values.again));
  }
  // Checks GitHub first and only connects to the runner when a workflow
  // actually needs a fix thread started or told, so a busy or restarting
  // runner never breaks quiet 10-minute polls.
  if (cmd === 'updates' && args[0] === 'approve') {
    cfg = { ...cfg, home: onDisk(cfg.home) };
    const why = await ownerOnly(cfg);
    if (why) {
      console.error(why);
      return 1;
    }
    return approveUpdateCommand(cfg, args[1]);
  }
  if (cmd === 'red-watch') return redWatchCommand(cfg, Boolean(values.quiet));
  // tb runner uses this Mac's keys straight from disk, so the runner never
  // sees them to refuse them (tb-connect.ts).
  if (cmd === 'runner') {
    // The data dir as the disk has it now, once: the check and the command
    // both use this path, so a link swapped after the check can't send the
    // command to another folder's keys (Codex's fourth review).
    cfg = { ...cfg, home: onDisk(cfg.home) };
    const why = await ownerOnly(cfg);
    if (why) {
      console.error(why);
      return 1;
    }
  }
  // Straight to the backend with this Mac's key, so no runner needed either.
  if (cmd === 'runner') {
    const flags = { ...(typeof values.ssh === 'string' ? { ssh: values.ssh } : {}), ...(typeof values.out === 'string' ? { out: values.out } : {}), ...(typeof values.id === 'string' ? { id: values.id } : {}), json: Boolean(values.json), finish: Boolean(values.finish), replace: Boolean(values.replace), ...(Array.isArray(values.drop) ? { remove: values.drop as string[] } : {}), ...(typeof values.snapshot === 'string' ? { snapshot: values.snapshot } : {}), keysChecked: Boolean(values['keys-checked']), ...(Array.isArray(values['lock-out']) ? { lockOut: values['lock-out'] as string[] } : {}), purge: Boolean(values.purge) };
    // The audit asks this Mac's runner how far each of its threads goes.
    const heads = async () => {
      const client = await connectTb(cfg, undefined, { hello: true });
      try {
        const r = await client.call<{ threads: ThreadSummary[] }>('threads.list', { include: ['inbox', 'snoozed', 'archived'] });
        return r.threads.map((t) => ({ threadId: t.id, lastSeq: t.lastSeq }));
      } finally {
        client.close();
      }
    };
    return runnerKeysCommand(cfg, args, flags, { heads });
  }
  const url = runnerUrl(cfg);
  let client: RunnerClient;
  try {
    client = await connectTb(cfg, url, { hello: true });
  } catch (e) {
    console.error(`Couldn't reach the runner at ${url}: ${(e as Error).message}`);
    return 2;
  }
  try {
    return await run(client, cmd, args, values);
  } catch (e) {
    console.error((e as Error).message);
    return 1;
  } finally {
    client.close();
  }
}

type Flags = Record<string, string | boolean | string[] | undefined>;

// `tb land` (docs/thread-worktrees.md, worktrees.ts). The checkout this
// runs in, if that's on a thread/ branch; inside a thread
// (THREADBEAR_THREAD_ID), the runner's record of the thread's worktree when
// this runs in that worktree, its repo's main checkout or no checkout at
// all. Anywhere else, the folder wins: a thread's sub-agents work in
// worktrees of their own with its THREADBEAR_THREAD_ID, and went for the
// parent's (GPUI port thread, 11 Nov). The check is the one in that
// worktree's own patch, so a branch that changes it lands under its own.
async function resolveLandTarget(
  cfg: ReturnType<typeof loadConfig>,
  here: string,
  threadId: string | undefined,
  threadSummary?: ThreadSummary,
): Promise<{ target: Omit<LandTarget, 'check'>; from: string; ownWorktree: boolean } | { error: string }> {
  let target: Omit<LandTarget, 'check'> | undefined;
  let from = here;
  let ownWorktree = false;
  let notThreads = '';
  if (threadId) {
    const t = threadSummary ?? (await threadFromRunner(cfg, threadId));
    // A council's seat or chair, wherever it has wandered to.
    if (t?.startedBy?.kind === 'thread' && t.startedBy.label === COUNCIL_LABEL) return { error: COUNCIL_NO_LAND };
    if (t?.worktree) {
      const top = await checkoutTop(here);
      // Git finding no checkout where a folder above has a .git (unreadable,
      // or GIT_CEILING_DIRECTORIES) isn't "outside git": that folder may be
      // a sub-agent's, so don't fall back to the thread's (Codex, 11 Nov).
      const dotGit = top ? undefined : nearestDotGit(here);
      if (dotGit && !sameDir(dotGit, t.worktree.path) && !sameDir(dotGit, t.worktree.mainCheckout)) {
        return { error: `Git couldn't read the checkout at ${dotGit}, so nothing landed. It didn't land this thread's worktree, ${t.worktree.path}, either: run tb land in that folder to land it.` };
      }
      const own = !top || sameDir(top, t.worktree.path) || sameDir(top, t.worktree.mainCheckout);
      if (own) {
        target = t.worktree;
        ownWorktree = true;
        if (!top || !sameDir(top, t.worktree.path)) from = isInside(t.cwd, t.worktree.path) ? t.cwd : t.worktree.path;
      } else {
        notThreads = ` (It didn't land this thread's worktree, ${t.worktree.path}, as you're in another checkout: run tb land in that folder to land it.)`;
      }
    }
  }
  if (!target) {
    const found = await landTargetFromGit(here, threadId);
    if (!found.target) return { error: found.reason + notThreads };
    target = found.target;
  }
  const refused = landRefusal(cfg.home, target.mainCheckout);
  if (refused) return { error: refused };
  return { target, from, ownWorktree };
}

// Below Full access, `tb land` doesn't run landing checks in the agent's
// shell, and inside a macOS Seatbelt sandbox (Codex's, or one the user
// turned on in Claude's settings) it can't. For a limited thread's own
// worktree, rebase/preflight locally and ask the runner via a commit-pinned
// approval card (`threads.land`) to land it. Returns an exit code when
// handled, or undefined to continue with an ordinary landing.
async function restrictedLand(cfg: ReturnType<typeof loadConfig>, dryRun: boolean, allowFormat?: string, full = false): Promise<number | undefined> {
  const threadId = process.env.THREADBEAR_THREAD_ID;
  const hasThreadKey = Boolean(process.env.THREADBEAR_THREAD_KEY);
  const sandboxed = isInsideMacSandbox();
  if (!threadId && !hasThreadKey) {
    if (!sandboxed) return undefined;
    console.error("tb land cannot run landing checks inside a macOS sandbox (nested sandbox-exec, ps and ditto are blocked). Click Land in Threadbear or run tb land outside the sandbox.");
    return 1;
  }
  let client: RunnerClient | undefined;
  try {
    client = await connectTb(cfg, undefined, { hello: true, retryMs: 12_000 });
  } catch {
    if (sandboxed) {
      console.error("tb land cannot run landing checks inside a macOS sandbox, and couldn't reach the runner to ask for approval. Click Land in Threadbear or run tb land outside the sandbox.");
      return 1;
    }
    if (hasThreadKey) {
      console.error("Couldn't reach the runner to check this thread's access, so tb land stopped. Click Land in Threadbear or run tb land from a terminal.");
      return 1;
    }
    return undefined;
  }
  try {
    let whoami: { threadId?: string; mode?: string; limited?: boolean } = {};
    try {
      whoami = await client.call<{ threadId?: string; mode?: string; limited?: boolean }>('auth.whoami');
    } catch {
      if (hasThreadKey && sandboxed) {
        console.error("This runner is too old for landing approval cards, and tb land cannot run checks inside a macOS sandbox. Click Land in Threadbear or switch to Full access.");
        return 1;
      }
    }
    if (!whoami.limited) {
      if (!sandboxed) return undefined;
      console.error("tb land cannot run landing checks inside this macOS sandbox: Claude Code's own, if it's on in your Claude settings, or a Codex turn's, which it keeps until the next turn after a switch to Full access. Click Land in Threadbear, turn Claude Code's sandbox off, or on Codex send a new message.");
      return 1;
    }
    if (dryRun) {
      console.error("tb land --dry-run cannot run landing checks from a thread below Full access. Run tb land (which asks on a card to land it), click Land, or switch to Full access.");
      return 1;
    }
    const callerId = whoami.threadId ?? threadId;
    if (!callerId) {
      console.error("Couldn't identify this thread for landing approval. Click Land in Threadbear or switch to Full access.");
      return 1;
    }
    const listed = await client.call<{ threads: ThreadSummary[] }>('threads.list', { include: ['inbox', 'snoozed', 'archived'] });
    const summary = listed.threads.find((t) => t.id === callerId);
    const resolved = await resolveLandTarget(cfg, process.cwd(), callerId, summary);
    if ('error' in resolved) {
      console.error(resolved.error);
      return 1;
    }
    if (!resolved.ownWorktree) {
      console.error(`This thread is on ${whoami.mode ?? 'restricted access'}, so tb land cannot run landing checks for another checkout (${resolved.target.path}). Switch to Full access or run tb land from a terminal.`);
      return 1;
    }
    const prep = await preflightLand(resolved.target, {
      ...(allowFormat ? { allowFormat } : {}),
    });
    if (prep.status === 'upToDate') return 0;
    if (prep.status === 'error') return prep.code;

    console.log(`Waiting for approval in Threadbear to land ${resolved.target.branch} (${prep.commit.slice(0, 9)})...`);
    const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
    const onStop = (s: NodeJS.Signals) => {
      client?.close();
      process.exit(128 + (os.constants.signals[s] ?? 15));
    };
    for (const s of signals) process.once(s, onStop);
    try {
      const res = await client.call<{ ok: boolean; exitCode?: number; text?: string; denied?: boolean }>('threads.land', {
        threadId: callerId,
        commit: prep.commit,
        ...(full ? { full: true } : {}),
        ...(allowFormat ? { allowFormat } : {}),
      });
      if (res.text) {
        if (res.ok) process.stdout.write(res.text.endsWith('\n') ? res.text : res.text + '\n');
        else process.stderr.write(res.text.endsWith('\n') ? res.text : res.text + '\n');
      }
      return res.ok ? 0 : (res.exitCode ?? 1);
    } catch (e) {
      if (e instanceof RpcClientError && (e.code === -32601 || (e.code === -32060 && /calling threads\.land/i.test(e.message)))) {
        console.error('This runner is too old for landing approval cards. Click Land in Threadbear or switch this thread to Full access.');
        return 1;
      }
      console.error((e as Error).message);
      return 1;
    } finally {
      for (const s of signals) process.removeListener(s, onStop);
    }
  } finally {
    client.close();
  }
}

async function landCommand(cfg: ReturnType<typeof loadConfig>, dryRun: boolean, onLocked?: () => boolean, allowFormat?: string, full = false, expectCommit?: string, expectBase?: string, again = false): Promise<number> {
  const resolved = await resolveLandTarget(cfg, process.cwd(), process.env.THREADBEAR_THREAD_ID);
  if ('error' in resolved) {
    console.error(resolved.error);
    return 1;
  }
  const { target, from } = resolved;
  // Each red workflow is said once, though the landing asks twice.
  const saidRed = new Set<string>();
  const envCheckFrom = expectCommit ? process.env.THREADBEAR_LAND_CHECK_FROM : undefined;
  const safeEnvCheckFrom = envCheckFrom && !path.isAbsolute(envCheckFrom) && !envCheckFrom.includes('\0') && !envCheckFrom.split(/[\\/]/).includes('..')
    ? envCheckFrom
    : undefined;
  const checkFrom = safeEnvCheckFrom ?? path.relative(realpath(target.path), realpath(from));
  const checkSource = expectCommit ? (checkFrom ? path.join(target.mainCheckout, checkFrom) : target.mainCheckout) : from;
  const pinnedPatch = expectCommit ? await findWorktreePatch(checkSource, undefined, undefined, undefined, TRUST_ALL, true) : undefined;
  const sealedRoot = expectCommit ? path.join(cfg.home, 'runner', 'land-check') : undefined;
  const mainAt = async () => {
    const r = await untrustedGit(target.mainCheckout, ['rev-parse', '--verify', 'refs/heads/main']);
    return r.ok ? r.stdout.trim() : undefined;
  };
  const before = dryRun ? undefined : await mainAt();
  const code = await land(target, {
    dryRun,
    home: cfg.home,
    checkFrom,
    // Read after the landing lock and rebase: main may have changed the
    // check while we waited. For an approval-pinned landing (`expectCommit`),
    // read the patch's check command string from mainCheckout (preserving any
    // subfolder `checkFrom`), while executing that command inside a fresh
    // fsck-verified clone under `sealedRoot` (inside cfg.home, write-denied by
    // Seatbelt) on the branch's tree.
    readCheck: async () => (await findWorktreePatch(checkSource, undefined, undefined, undefined, TRUST_ALL, true))?.check,
    ...(allowFormat ? { allowFormat } : {}),
    ...(expectCommit ? { expectCommit, ...(expectBase ? { expectBase } : {}), sealedRoot, ...(pinnedPatch?.setup ? { setup: pinnedPatch.setup } : {}) } : {}),
    // The whole check, no step skipped for having passed before.
    full,
    again,
    // A workflow red on main that this sets off gets a line, and holds
    // nothing (red-watch.ts).
    hold: async (root, files) => {
      const dir = gateCacheDir(root);
      await sayRedOnLanding(root, files, (line) => console.log(line), gh, dir ? { dir } : undefined, saidRed);
      return undefined;
    },
    // No check host: the check runs here, one landing at a time.
    checkHere: !checkHostSet(process.env, peekRunnerJson(cfg.home)),
    // Main goes to GitHub once it has landed, on the owner's Mac only.
    push: !dryRun && pushAfterLanding(cfg.home, target.mainCheckout),
    // Stopped while it waits, it says it's out of the line, then exits.
    sayWhenStopped: true,
    ...(onLocked ? { onLocked } : {}),
  });
  // Main moved: each install in the main checkout that worktrees link to
  // catches up to its package-lock.json where it's behind (main-installs.ts),
  // whether this landing moved the lock or something before it did (a sync
  // with GitHub's main no landing vouched for). Looking costs a hash of each
  // lock. Never a reason to fail the landing.
  const after = before && code === 0 ? await mainAt() : undefined;
  if (before && after && after !== before) {
    await refreshMainInstalls(target.mainCheckout, { onlyLinked: true, home: cfg.home, log: (line) => console.log(line) }).catch((e: unknown) => {
      console.log(`Landed, but the main checkout's node_modules couldn't be brought up to its lock: ${(e as Error).message}`);
    });
    // And the repo's shared git hooks to main's copies (main-hooks.ts), so
    // a landed hook change is in place now, not at the next setup.
    await refreshMainHooks(target.mainCheckout, { log: (line) => console.log(line) }).catch((e: unknown) => {
      console.log(`Landed, but the repo's git hooks couldn't be brought up to main's: ${(e as Error).message}`);
    });
  }
  return code;
}

// `tb updates approve <commit>` (owner-only, from a terminal): vouches for the
// current `refs/heads/main` commit of Threadbear's followed checkout when
// `RunnerUpdater` paused because `main` moved during a restricted thread window.
async function approveUpdateCommand(cfg: ReturnType<typeof loadConfig>, commitArg?: string): Promise<number> {
  if (!commitArg || !/^[0-9a-f]{7,64}$/i.test(commitArg)) {
    console.error('Usage: tb updates approve <commit>');
    return 2;
  }
  const checkout = readRelease()?.checkout;
  if (!checkout) {
    console.error("This release doesn't record a followed checkout, so there is nothing to approve.");
    return 1;
  }
  const r = await untrustedGit(checkout, ['rev-parse', '--verify', 'refs/heads/main']);
  const head = r.ok ? r.stdout.trim() : '';
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head)) {
    console.error(`Couldn't read refs/heads/main in ${checkout}.`);
    return 1;
  }
  if (!head.toLowerCase().startsWith(commitArg.toLowerCase())) {
    console.error(`refs/heads/main in ${checkout} is at ${head.slice(0, 9)}, not ${commitArg}. Check git log there first.`);
    return 1;
  }
  if (!recordLandedMain(cfg.home, checkout, head, 'owner')) {
    console.error(`Couldn't write approval record under ${cfg.home}.`);
    return 1;
  }
  console.log(`Approved ${head.slice(0, 9)} on main in ${checkout} for automatic self-update.`);
  return 0;
}

const sameDir = (a: string, b: string): boolean => realpath(a) === realpath(b);

// The nearest folder at or above `dir` with a .git in it, by the files alone.
function nearestDotGit(dir: string): string | undefined {
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, '.git'))) return d;
    if (path.dirname(d) === d) return undefined;
  }
}

// The thread's summary, or undefined when the runner can't be reached or
// doesn't know it (tb land then goes by git alone).
async function threadFromRunner(cfg: ReturnType<typeof loadConfig>, threadId: string): Promise<ThreadSummary | undefined> {
  let client: RunnerClient;
  try {
    client = await connectTb(cfg, undefined, { hello: true, retryMs: 12_000 });
  } catch {
    return undefined;
  }
  try {
    const r = await client.call<{ threads: ThreadSummary[] }>('threads.list', { include: ['inbox', 'snoozed', 'archived'] });
    return r.threads.find((t) => t.id === threadId);
  } catch {
    return undefined;
  } finally {
    client.close();
  }
}

// The threads tb red-watch starts and tells (red-watch.ts), as `tb new
// --from GitHub` would start one; it tells one with the runner's note
// (origin "runner"), as `tb send` would put words in Mike's mouth.
function fixThreads(getClient: () => Promise<RunnerClient>): FixThreads {
  let all: Promise<ThreadSummary[]> | undefined;
  const list = () => (all ??= getClient().then((c) => c.call<{ threads: ThreadSummary[] }>('threads.list', { include: ['inbox', 'snoozed', 'archived'] })).then((r) => r.threads));
  return {
    state: async (id) => {
      const t = (await list()).find((x) => x.id === id);
      return !t ? 'gone' : t.archivedAt ? 'archived' : 'open';
    },
    findOpen: async ({ why, title, cwd }) =>
      (await list()).find((t) => !t.archivedAt && t.startedBy?.label === 'GitHub' && (t.startedBy.why === why || t.title === title) && [t.cwd, t.worktree?.mainCheckout].some((d) => d !== undefined && sameDir(d, cwd)))?.id,
    start: async ({ text, why, title, cwd }) => {
      const client = await getClient();
      const startedBy = startedByFlags({ from: 'GitHub', why, icon: 'wrench.and.screwdriver' }, process.env.THREADBEAR_THREAD_ID);
      // Not under the thread that ran tb red-watch, if one did.
      const r = await client.call<{ thread: ThreadSummary }>('threads.create', { text, cwd, title, images: [], detached: true, ...(startedBy ? { startedBy } : {}) });
      return r.thread.id;
    },
    send: async (threadId, text, why) => {
      const client = await getClient();
      await client.call('threads.send', sendParams(threadId, text, why));
    },
  };
}

async function redWatchCommand(cfg: ReturnType<typeof loadConfig>, quiet: boolean): Promise<number> {
  const root = await checkoutTop(process.cwd());
  if (!root) {
    console.error('tb red-watch runs in a checkout of the repo whose workflows it watches.');
    return 1;
  }
  const url = runnerUrl(cfg);
  let opened: Promise<RunnerClient> | undefined;
  let connectFailed = false;
  const getClient = () =>
    (opened ??= connectTb(cfg, url, { hello: true }).catch((e) => {
      connectFailed = true;
      throw new Error(`Couldn't reach the runner at ${url}: ${(e as Error).message}`);
    }));
  try {
    const did = await watchRed(root, { gh, threads: fixThreads(getClient) });
    if (!quiet) for (const line of did) console.log(line);
    return 0;
  } catch (e) {
    console.error((e as Error).message);
    return connectFailed ? 2 : 1;
  } finally {
    await opened?.then((c) => c.close(), () => {});
  }
}

async function run(client: RunnerClient, cmd: string, args: string[], f: Flags): Promise<number> {
  const images = async (): Promise<ImageRef[]> => {
    const out: ImageRef[] = [];
    for (const p of (f.image as string[] | undefined) ?? []) {
      const r = await client.call<{ image: ImageRef }>('media.import', { path: path.resolve(p) });
      out.push(r.image);
    }
    return out;
  };
  switch (cmd) {
    case 'new': {
      const params: Record<string, unknown> = { text: args[0] ?? '', images: await images() };
      if (f.cwd) params.cwd = path.resolve(String(f.cwd));
      if (f.account) params.accountId = f.account;
      if (f.pool) params.poolId = f.pool;
      if (f.model) params.model = f.model;
      if (f.effort) params.effort = f.effort;
      if ([f.ask, f.auto, f.plan, f.full].filter(Boolean).length > 1) throw new Error('Give one of --ask, --auto, --plan and --full.');
      if (f.ask) params.permissionMode = 'ask';
      else if (f.auto) params.permissionMode = 'auto';
      else if (f.plan) params.permissionMode = 'plan';
      // With none the runner's default, which may not be full.
      else if (f.full) params.permissionMode = 'full';
      const startedBy = startedByFlags(f, process.env.THREADBEAR_THREAD_ID);
      if (startedBy) params.startedBy = startedBy;
      const r = await client.call<{ thread: ThreadSummary; turnId: string }>('threads.create', params);
      console.log(r.thread.id);
      if (f.wait) return tail(client, r.thread.id, { from: 0, json: Boolean(f.json), untilTurn: r.turnId });
      return 0;
    }
    case 'send': {
      const id = await resolveId(client, args[0]);
      // The newest seq before sending, so the tail starts with this message.
      // (threads.events, not markSeen, which would mark the thread read.)
      const before = f.wait ? (await client.call<{ lastSeq: number }>('threads.events', { threadId: id, limit: 1 })).lastSeq : 0;
      const r = await client.call<{ turnId: string }>('threads.send', { threadId: id, text: args[1] ?? '', images: await images() });
      if (f.wait) return tail(client, id, { from: before, json: Boolean(f.json), untilTurn: r.turnId });
      console.log(r.turnId);
      return 0;
    }
    case 'list': {
      const include = f.all ? ['inbox', 'snoozed', 'archived'] : f.archived ? ['archived'] : f.snoozed ? ['snoozed'] : ['inbox'];
      const r = await client.call<{ threads: ThreadSummary[] }>('threads.list', { include });
      printThreads(r.threads, Boolean(f.json));
      return 0;
    }
    case 'search': {
      const r = await client.call<{ threads: ThreadSummary[] }>('threads.search', { query: args.join(' ') });
      printThreads(r.threads, Boolean(f.json));
      return 0;
    }
    case 'tail': {
      const id = await resolveId(client, args[0]);
      return tail(client, id, { from: f.from !== undefined ? Number(f.from) : undefined, json: Boolean(f.json), untilDone: Boolean(f['until-done']) });
    }
    case 'events': {
      const id = await resolveId(client, args[0]);
      const from = seqFlag(f.from, '--from');
      const to = seqFlag(f.to, '--to');
      if (from !== undefined && to !== undefined && to < from) throw new Error('--to is before --from');
      const params: Record<string, unknown> = { threadId: id, limit: 10_000 };
      if (from !== undefined) params.afterSeq = from - 1;
      if (to !== undefined) params.beforeSeq = to + 1;
      const r = await client.call<{ events: PersistedEvent[] }>('threads.events', params);
      // Each line starts with its seq, so the seqs in Copy debug info and
      // an export's events.ndjson can be matched up.
      for (const e of r.events) printEvent(e, Boolean(f.json), f.json ? '' : `${String(e.seq).padStart(5)}  `);
      return 0;
    }
    case 'interrupt': {
      const id = notSelf(await resolveId(client, args[0]), "That's the thread this runs in. Just end the turn.");
      await client.call('threads.interrupt', { threadId: id });
      return 0;
    }
    case 'approve':
    case 'answer': {
      // Its own cards are Mike's to answer: delete_thread always asks him,
      // and an edit in an ask-before-edits thread waits for him.
      const threadId = notSelf(await resolveId(client, args[0]), "That's this thread's own card; the user answers it.");
      const params: Record<string, unknown> = { threadId, approvalId: await resolveApproval(client, threadId, args[1]) };
      if (cmd === 'approve') params.decision = args[2] ?? 'allow';
      else Object.assign(params, { decision: 'answered', answers: { '0': args[2] ?? '' } });
      await client.call('approvals.respond', params);
      return 0;
    }
    case 'move': {
      const id = await resolveId(client, args[0]);
      if (typeof f.to === 'string') return moveToRunner(client, id, f);
      if (!args[1]) throw new Error('folder required');
      const r = await client.call<{ thread: ThreadSummary }>('threads.update', { threadId: id, cwd: path.resolve(args[1]) });
      console.log(`moved to ${r.thread.cwd} (from the next message)`);
      return 0;
    }
    case 'untrust-patches': {
      if (!args[1]) throw new Error('usage: tb untrust-patches <threadId> <patch file>');
      const id = await resolveId(client, args[0]);
      const r = await client.call<{ untrusted: boolean }>('patches.untrust', { threadId: id, file: path.resolve(args[1]) });
      console.log(r.untrusted ? `stopped trusting the repo ${args[1]} is in: its patches wait in Patches again` : `${args[1]}'s repo wasn't trusted (or is always trusted)`);
      return 0;
    }
    case 'delete': {
      const id = notSelf(await resolveId(client, args[0]), "A thread can't delete itself. Ask the user to.");
      await client.call('threads.delete', { threadId: id });
      console.log(`deleted ${id}`);
      return 0;
    }
    case 'snooze': {
      const id = notSelf(await resolveId(client, args[0]), STOPS_SELF);
      // "restart": until the runner next starts; "release": until it starts on a new release.
      const word = args[1]?.toLowerCase();
      const until = word === 'restart' || word === 'release' ? word : parseWhen(args[1] ?? '1h');
      const r = await client.call<{ thread: ThreadSummary }>('threads.update', { threadId: id, snoozedUntil: until, ...(process.env.THREADBEAR_THREAD_ID ? { byAgent: true } : {}) });
      console.log(`snoozed until ${r.thread.snoozedUntilRelease ? 'a new release' : r.thread.snoozedUntilRestart ? 'the runner restarts' : r.thread.snoozedUntil}`);
      return 0;
    }
    case 'archive':
    case 'unarchive': {
      // tb archive limits [size|default]: the archive's storage limit in Convex (the owner's; API 152).
      if (cmd === 'archive' && args[0] === 'limits') {
        const v = args[1];
        const text = v === undefined ? undefined : /^default$/i.test(v) ? null : parseSize(v);
        if (text === undefined && v !== undefined) throw new Error('usage: tb archive limits [<size>|default], a size such as 450M or 10G');
        const r = await client.call<{ limits: ArchiveLimits; index?: IndexStatus | NoIndex }>('archive.limits', text === undefined ? {} : { text });
        console.log(formatArchiveLimits(r.limits));
        if (r.index) console.log(forTerminal(text === undefined ? formatIndex(r.index) : formatRecheck(r.index)));
        return 0;
      }
      if (cmd === 'archive' && args[0] === 'build') {
        const at = typeof f.period === 'string' ? Date.parse(f.period) : undefined;
        if (args[1] !== undefined || (at !== undefined && !Number.isFinite(at)) || (f.upload && f.keep !== undefined)) throw new Error('usage: tb archive build [--period <date, e.g. 2026-11-03>] [--keep <dir> | --upload]');
        const keep = typeof f.keep === 'string' ? path.resolve(f.keep) : undefined;
        const r = await client.call<{ build: BuildResult }>('archive.build', { ...(at !== undefined ? { at } : {}), ...(keep ? { keep } : {}), ...(f.upload ? { upload: true } : {}) });
        console.log(formatBuild(r.build));
        return buildExit(r.build);
      }
      if ((f.period !== undefined || f.keep !== undefined || f.upload !== undefined) && cmd === 'archive') throw new Error('--period, --keep and --upload go with tb archive build');
      const id = await resolveId(client, args[0]);
      if (cmd === 'archive') notSelf(id, STOPS_SELF);
      // Run from a thread (its agent), it's the agent archiving or bringing
      // it back, not Mike: the line in the thread says who (place-notes.ts).
      const by = !process.env.THREADBEAR_THREAD_ID ? {} : cmd === 'archive' ? { archivedBy: 'agent' } : { byAgent: true };
      // Mike saying the quiet inbox shouldn't have hidden it (its daily
      // review thread asks him): brought back, written down as a wrong hide.
      const wrong = cmd === 'unarchive' && f['wrong-hide'] ? { verdict: 'shouldHaveShown' } : {};
      await client.call('threads.update', { threadId: id, archived: cmd === 'archive', ...by, ...wrong });
      return 0;
    }
    case 'pr-watch': {
      if (args[0] === 'list') {
        const r = await client.call<{ watches: { url: string; threadId: string; since: string; sentAt?: string; error?: string }[] }>('prWatch.list', {});
        if (f.json) console.log(JSON.stringify(r));
        else for (const w of r.watches) console.log(`${w.url}  ${w.threadId.slice(0, 8)}${w.error ? `  error: ${w.error}` : ''}`);
        return 0;
      }
      if (args[0] !== 'on' && args[0] !== 'off') throw new Error('usage: tb pr-watch on|off <threadId> <pr url>... | tb pr-watch list [--json]');
      const id = await resolveId(client, args[1]);
      const urls = args.slice(2);
      if (!urls.length) throw new Error('give one or more PR links');
      const r = await client.call<{ watched: string[] }>('prWatch.set', { threadId: id, urls, on: args[0] === 'on' });
      console.log(`${r.watched.length} PR${r.watched.length === 1 ? '' : 's'} watched`);
      return 0;
    }
    case 'highlights': {
      const id = await resolveId(client, args[0]);
      const h = await client.call<{ highlights: { id: string; kind: string; title: string; how: string; note?: string; url?: string; path?: string; branch?: string; pushed?: true }[]; edited: string[]; brief?: { text: string } }>('threads.highlights', { threadId: id });
      if (f.json) {
        console.log(JSON.stringify(h, null, 2));
        return 0;
      }
      if (h.brief) console.log(`${h.brief.text}\n`);
      if (!h.highlights.length) console.log('Nothing found or pinned yet.');
      for (const x of h.highlights) {
        const where = x.url ?? (x.path ? tildePath(x.path) : x.branch ? `${x.branch}${x.pushed ? ', pushed' : ''}` : '');
        console.log(`  ${x.how.padEnd(10)} ${x.kind.padEnd(7)} ${x.title}${where && where !== x.title ? `  ${where}` : ''}${x.note ? `\n             ${x.note}` : ''}`);
      }
      if (h.edited.length) console.log(`\n${h.edited.length} ${h.edited.length === 1 ? 'file' : 'files'} edited`);
      return 0;
    }
    case 'show-panel': {
      const id = await resolveId(client, args[0]);
      if (!args[1]) throw new Error('Name a panel, such as browser or highlights.');
      const result = await client.call<{ available: boolean; shown?: boolean }>('threads.showPanel', { threadId: id, panel: args[1], ...(f.reload ? { reload: true } : {}) });
      if (f.json) console.log(JSON.stringify(result));
      else console.log(!result.available ? 'The Threadbear Mac app is not connected.' : result.shown ? 'The panel is open.' : 'The panel will open when the user next opens that thread.');
      return result.available ? 0 : 1;
    }
    case 'panel': {
      const id = await resolveId(client, args[0]);
      if (!args[1]) throw new Error('Which panel? tb actions <threadId> lists them.');
      const r = await client.call<{ image?: { path: string }; items?: { title: string; detail?: string; tone?: string }[]; note?: string }>('panels.render', { threadId: id, panelId: args[1] });
      if (f.json) {
        console.log(JSON.stringify(r, null, 2));
        return 0;
      }
      if (r.note) console.log(r.note);
      if (r.image) console.log(r.image.path);
      for (const item of r.items ?? []) console.log(`  ${item.tone === 'done' ? '✓' : item.tone === 'failed' ? '✗' : item.tone === 'attention' ? '!' : item.tone === 'warning' ? '▲' : item.tone === 'working' ? '…' : '·'} ${item.title}${item.detail ? `  ${item.detail}` : ''}`);
      return 0;
    }
    case 'actions': {
      const id = await resolveId(client, args[0]);
      const thread = (await client.call<{ threads: ThreadSummary[] }>('threads.list', { include: ['inbox', 'snoozed', 'archived'] })).threads.find((x) => x.id === id);
      if (!thread) throw new Error(`No thread ${id}`);
      if (f.json) {
        console.log(JSON.stringify({ actions: thread.actions ?? [], panels: thread.panels ?? [], hooks: thread.hooks ?? [], patches: thread.patches ?? [] }, null, 2));
        return 0;
      }
      const actions = thread.actions ?? [];
      const panels = thread.panels ?? [];
      const hooks = thread.hooks ?? [];
      const patches = thread.patches ?? [];
      if (!actions.length && !panels.length && !hooks.length && !patches.length) {
        console.log(`No patches apply to ${thread.cwd}. Add .threadbear/patches/<name>.ts there (see docs/protocol.md, Patches).`);
        return 0;
      }
      if (actions.length) {
        console.log('Actions:');
        for (const a of actions) console.log(`  ${a.id.padEnd(32)} ${a.title}${a.kind === 'prompt' ? '  (prompt)' : a.kind === 'url' ? `  ${a.url}` : `  $ ${a.command}`}`);
      }
      if (panels.length) {
        console.log('Panels:');
        for (const p of panels) console.log(`  ${p.id.padEnd(32)} ${p.title}${p.url ? `  ${p.url}` : `  (${p.kind})`}${p.note ? `  ${p.note}` : ''}`);
      }
      if (hooks.length) {
        console.log('Hooks:');
        for (const h of hooks) console.log(`  ${h.id.padEnd(32)} ${h.title}  after a turn${h.edited ? ` that edited ${h.edited}` : ''}  $ ${h.command}  (tell ${h.tell})`);
      }
      console.log('Patches:');
      for (const p of patches) console.log(`  ${p.id.padEnd(32)} ${p.source}${p.file ? `  ${p.file}` : ''}${p.error ? `  ERROR ${p.error}` : ''}`);
      return 0;
    }
    case 'run': {
      const id = await resolveId(client, args[0]);
      if (!args[1]) throw new Error('Which action? tb actions <threadId> lists them.');
      const before = (await client.call<{ lastSeq: number }>('threads.events', { threadId: id, limit: 1 })).lastSeq;
      // No client-side timeout: the runner stops a command after its own limit.
      const r = await client.call<{ turnId?: string; ok?: boolean; exitCode?: number; durationMs?: number; seq?: number }>('actions.run', { threadId: id, actionId: args[1] });
      if (r.turnId) {
        console.log(`Sent as a message; turn ${r.turnId}.`);
        return 0;
      }
      if (r.seq !== undefined) {
        const page = await client.call<{ events: { seq: number; type: string; text?: string }[] }>('threads.events', { threadId: id, afterSeq: Math.max(before, r.seq - 1), limit: 1 });
        const ev = page.events.find((e) => e.seq === r.seq);
        if (ev?.text) console.log(ev.text.trimEnd());
      }
      console.log(`(${r.ok ? 'ok' : 'failed'}${r.exitCode !== undefined ? `, exit ${r.exitCode}` : ''}, ${((r.durationMs ?? 0) / 1000).toFixed(1)}s)`);
      return r.ok ? 0 : 1;
    }
    case 'accounts': {
      const r = await client.call<{ accounts: Account[]; defaults: RunnerDefaults }>('hello', { client: 'tb', version: '1' });
      // With an account, its models (tb models is the runner's own small jobs).
      if (args[0]) {
        const a = r.accounts.find((x) => x.id === args[0]) ?? r.accounts.find((x) => x.email === args[0] || x.title === args[0]);
        if (!a) throw new Error(`No account ${args[0]}. Accounts: ${r.accounts.map((x) => x.id).join(', ')}`);
        if (f.json) {
          console.log(JSON.stringify({ accountId: a.id, provider: a.provider, defaultModel: a.defaultModel, defaultEffort: a.defaultEffort, models: a.models ?? [] }, null, 2));
          return 0;
        }
        console.log(formatModels(a, r.defaults));
        return 0;
      }
      if (f.json) {
        // Every login with the runner's merged usage (this runner's turns,
        // Token Stats' limits.json and other runners' shared readings), the
        // same view list_accounts and the apps get, for scripts that check
        // room left: usage.json alone is only this runner's own readings.
        const accounts = r.accounts.map((a) => ({
          id: a.id,
          provider: a.provider,
          title: a.title,
          email: a.email,
          note: a.note,
          isDefault: a.id === r.defaults.accountId,
          signedOut: a.signedOut,
          planEnded: a.planEnded,
          usage: a.usage,
          // A usage reset worth using now (reset-hint.ts), for agents to mention.
          resetHint: a.resetHint,
        }));
        console.log(JSON.stringify({ accounts, defaultAccountId: r.defaults.accountId }, null, 2));
        return 0;
      }
      for (const a of r.accounts) {
        const note = a.note ? `  (${a.note})` : '';
        // The provider has its own column, so not "Codex · " again.
        const who = a.email ?? a.title.replace(/^Codex · /, '');
        console.log(`${a.id === r.defaults.accountId ? '*' : ' '} ${a.id.padEnd(12)} ${providerName(a.provider).padEnd(9)}${who}${note}`);
        if (a.resetHint) console.log(`  ${''.padEnd(12)} ${''.padEnd(9)}${resetHintWords(a.resetHint, (iso) => resetTime(iso, Date.now()))}`);
      }
      // Two config folders signed in to one account (issue 18).
      for (const line of sameEmailWarnings(r.accounts)) console.log(`\n${line}`);
      return 0;
    }
    case 'pools': {
      const r = await client.call<{ accounts: Account[]; pools?: Pool[]; defaults: RunnerDefaults }>('hello', { client: 'tb', version: '1' });
      if (!r.pools) throw new Error('This runner is older than pools.');
      if (f.json) {
        console.log(JSON.stringify({ pools: r.pools, defaultPoolId: r.defaults.poolId }, null, 2));
        return 0;
      }
      for (const p of r.pools) {
        const folders = p.folders?.length ? `  (folders: ${p.folders.join(', ')})` : '';
        console.log(`${p.id === r.defaults.poolId ? '*' : ' '} ${p.id.padEnd(12)} ${p.title.padEnd(10)} ${poolLine(p, r.accounts, Date.now())}${folders}`);
      }
      return 0;
    }
    case 'schedule': {
      if (!args[0]) throw new Error('What should it send? tb schedule "text" --at 30m');
      if (Boolean(f.at) === Boolean(f.cron)) throw new Error('Give --at (once) or --cron (repeating).');
      const params: Record<string, unknown> = { text: args[0] };
      if (f.at) params.at = parseLater(String(f.at), Date.now());
      if (f.cron) params.cron = f.cron;
      if (f.tz) params.timezone = f.tz;
      if (f.title) params.title = f.title;
      if (f.thread) params.threadId = await resolveId(client, String(f.thread));
      else {
        if (f.cwd) params.cwd = path.resolve(String(f.cwd));
        if (f.account) params.accountId = f.account;
        if (f.pool) params.poolId = f.pool;
        if (f.model) params.model = f.model;
        if (f.effort) params.effort = f.effort;
        if ([f.ask, f.auto, f.full].filter(Boolean).length > 1) throw new Error('Give one of --ask, --auto and --full.');
        if (f.ask) params.permissionMode = 'ask';
        else if (f.auto) params.permissionMode = 'auto';
        else if (f.full) params.permissionMode = 'full';
      }
      // A schedule an agent makes from a thread says which one.
      if (process.env.THREADBEAR_THREAD_ID) params.createdBy = process.env.THREADBEAR_THREAD_ID;
      const r = await client.call<{ schedule: Schedule }>('schedules.create', params);
      if (f.json) console.log(JSON.stringify(r.schedule));
      else printSchedules([r.schedule]);
      return 0;
    }
    case 'schedules': {
      const [action, id] = args;
      if (!action) {
        const r = await client.call<{ schedules: Schedule[] }>('schedules.list', {});
        if (f.json) console.log(JSON.stringify(r.schedules, null, 2));
        else if (!r.schedules.length) console.log('No schedules.');
        else printSchedules(r.schedules);
        return 0;
      }
      if (!id) throw new Error(`tb schedules ${action} <scheduleId>`);
      if (action === 'delete') {
        await client.call('schedules.delete', { scheduleId: id });
        console.log('deleted');
        return 0;
      }
      if (action === 'run') {
        const r = await client.call<{ threadId: string }>('schedules.run', { scheduleId: id });
        console.log(`sent to ${r.threadId}`);
        return 0;
      }
      if (action === 'update') {
        const params: Record<string, unknown> = { scheduleId: id };
        if (f.text !== undefined) params.text = f.text;
        if (f.title !== undefined) params.title = f.title;
        if (f.at) params.at = parseLater(String(f.at), Date.now());
        if (f.cron) params.cron = f.cron;
        if (f.tz !== undefined) params.timezone = f.tz || null;
        if (f.cwd) params.cwd = path.resolve(String(f.cwd));
        if (f.account) params.accountId = f.account;
        // --pool "" takes it out of its pool.
        if (f.pool !== undefined) params.poolId = f.pool || null;
        if (f.model !== undefined) params.model = f.model || null;
        if (f.effort !== undefined) params.effort = f.effort || null;
        if ([f.ask, f.auto, f.full].filter(Boolean).length > 1) throw new Error('Give one of --ask, --auto and --full.');
        if (f.ask) params.permissionMode = 'ask';
        else if (f.auto) params.permissionMode = 'auto';
        else if (f.full) params.permissionMode = 'full';
        if (Object.keys(params).length === 1) throw new Error('Nothing to change. tb schedules update <scheduleId> --account claude-2 (tb --help lists the rest)');
        const r = await client.call<{ schedule: Schedule }>('schedules.update', params);
        if (f.json) console.log(JSON.stringify(r.schedule));
        else printSchedules([r.schedule]);
        return 0;
      }
      if (action !== 'pause' && action !== 'resume') throw new Error(`Unknown: tb schedules ${action}. It's update, run, pause, resume or delete.`);
      const r = await client.call<{ schedule: Schedule }>('schedules.update', { scheduleId: id, paused: action === 'pause' });
      printSchedules([r.schedule]);
      return 0;
    }
    case 'projects': {
      const [action, a, b] = args;
      if (!action) {
        const r = await client.call<{ projects: Project[] }>('projects.list', { archived: Boolean(f.archived) });
        if (f.json) console.log(JSON.stringify(r.projects, null, 2));
        else if (!r.projects.length) console.log('No projects yet.');
        else for (const p of r.projects) console.log(projectLine(p));
        return 0;
      }
      if (action === 'show') {
        if (!a) throw new Error('tb projects show <project>');
        const r = await client.call<{ project: Project; threadIds: string[] }>('projects.get', { projectId: await projectId(client, a) });
        if (f.json) console.log(JSON.stringify(r, null, 2));
        else printProject(r.project, r.threadIds);
        return 0;
      }
      if (action === 'add' || action === 'remove') {
        if (!a || !b) throw new Error(`tb projects ${action} <threadId> <project>`);
        const pid = await projectId(client, b);
        const r = await client.call<{ thread: ThreadSummary }>('threads.setProjects', { threadId: a, [action]: [pid] });
        console.log(`${r.thread.title}: ${(r.thread.projects ?? []).map((p) => p.title).join(', ') || 'in no project'}`);
        return 0;
      }
      throw new Error(`Unknown: tb projects ${action}. It's show, add or remove.`);
    }
    case 'librarian': {
      const [action, id] = args;
      let r: { librarian: LibrarianStatus };
      if (!action) r = await client.call('librarian.status', {});
      else if (action === 'run') r = await client.call('librarian.run', id ? { threadId: id } : {});
      else if (action === 'pause' || action === 'resume') r = await client.call('librarian.update', { paused: action === 'pause' });
      else throw new Error(`Unknown: tb librarian ${action}. It's run, pause or resume.`);
      if (f.json) console.log(JSON.stringify(r.librarian, null, 2));
      else printLibrarian(r.librarian);
      return 0;
    }
    case 'settings': {
      // tb settings full on|off: full sync (docs/convex-backend.md, "Full sync").
      if (args[0] === 'full') {
        const v = args[1];
        if (v !== 'on' && v !== 'off') {
          console.error('Usage: tb settings full on|off');
          return 2;
        }
        const r = await client.call<{ settings: Settings }>('settings.update', { fullSync: v === 'on' });
        // A runner from before this setting answers without saving it.
        if (r.settings.fullSync !== (v === 'on')) {
          console.error("This runner is too old to change full sync from here. Set \"sync\": { \"full\": " + (v === 'on') + " } in runner.json, then restart it.");
          return 1;
        }
        console.log(`Full sync ${v === 'on' ? 'on' : 'off'}: saved in runner.json, and it takes effect when the runner next starts.`);
        return 0;
      }
      const r = await client.call<{ settings: Settings }>('settings.get', {});
      if (f.json) console.log(JSON.stringify(r.settings, null, 2));
      else printSettings(r.settings);
      return 0;
    }
    case 'models':
      return modelsCommand(client, args, f);
    case 'retitle': {
      const dryRun = Boolean(f['dry-run']);
      const threadIds = args.length ? await Promise.all(args.map((a) => resolveId(client, a))) : undefined;
      const r = await client.call<{ threads: { threadId: string; from: string; to?: string; reason?: string }[] }>('threads.retitle', { dryRun, threadIds });
      if (f.json) {
        console.log(JSON.stringify(r.threads, null, 2));
        return 0;
      }
      if (!r.threads.length) console.log('Every thread already has a name.');
      for (const t of r.threads) {
        const what = dryRun ? '' : t.to ? `  ->  ${t.to}` : `  (kept: ${t.reason})`;
        console.log(`${t.threadId.slice(0, 8)}  ${t.from}${what}`);
      }
      const named = r.threads.filter((t) => t.to).length;
      if (r.threads.length) console.log(dryRun ? `\n${r.threads.length} to name. Run tb retitle to name them.` : `\nNamed ${named} of ${r.threads.length}.`);
      return named === r.threads.length || dryRun ? 0 : 1;
    }
    default: {
      const code = await runDev(client, cmd, args, f, (prefix) => resolveId(client, prefix));
      if (code !== undefined) return code;
      console.error(`Unknown command: ${cmd}\n\n${HELP}`);
      return 1;
    }
  }
}

function printSettings(s: Settings): void {
  console.log(`Default folder   ${s.defaultCwd}`);
  console.log(`Idle minutes     ${s.idleMinutes}`);
  console.log(`Most live CLIs   ${s.maxLiveCLIs}`);
  console.log(`Follow main      ${s.followMain ? 'on' : 'off'}`);
  console.log(`Bullet replies   ${s.bulletReplies === false ? 'off' : 'on'}`);
  console.log(`One reply        ${s.oneReply ? 'on' : 'off'}`);
  console.log(`Lab review       ${s.labReview === false ? 'off' : 'on'}`);
  if (s.keepAwake !== undefined) console.log(`Keep Mac awake   ${s.keepAwake ? 'on' : 'off'}`);
  if (s.quietInbox !== undefined) console.log(`Quiet inbox      ${s.quietInbox ? 'on' : 'off'}`);
  if (s.outsideHold !== undefined) console.log(`Email hold       ${s.outsideHold ? 'on' : 'off'}`);
  if (s.prAutoFix !== undefined) {
    const where = [s.prAutoFixAlso?.length ? `also in ${s.prAutoFixAlso.join(', ')}` : '', s.prAutoFixNever?.length ? `never in ${s.prAutoFixNever.join(', ')}` : ''].filter(Boolean).join('; ');
    console.log(`PR auto-fix      ${s.prAutoFix ? `on, for PRs a thread opens in your own repos${where ? ` (${where})` : ''}` : 'off'}`);
  }
  if (s.fullSync !== undefined) console.log(`Full sync        ${s.fullSync ? 'on' : 'off'}`);
  printModels(s);
}

function printModels(s: Settings): void {
  const m = s.models;
  console.log(`Small jobs on    ${m.pool === null ? 'nothing: titles and the librarian are off' : `the ${m.pool} pool`}`);
  console.log(`Private folders  ${m.privateFolders.length ? m.privateFolders.join(', ') : 'none'}`);
}

async function modelsCommand(client: RunnerClient, args: string[], f: Flags): Promise<number> {
  const [action, ...rest] = args;
  if (!action) {
    const r = await client.call<{ settings: Settings }>('settings.get', {});
    if (f.json) console.log(JSON.stringify(r.settings.models, null, 2));
    else printModels(r.settings);
    return 0;
  }
  if (action === 'pool') {
    const [id] = rest;
    if (!id || rest.length > 1) throw new Error('tb models pool <pool|off>. tb pools lists them.');
    const r = await client.call<{ settings: Settings }>('settings.update', { models: { pool: id === 'off' ? null : id } });
    printModels(r.settings);
    return 0;
  }
  if (action === 'try') {
    const [job, text] = rest;
    if (!job || text === undefined) throw new Error('tb models try <classify|extract|summarize|generate> "text"');
    const params: Record<string, unknown> = { job, text };
    if (f.labels) params.labels = String(f.labels).split(',').map((l) => l.trim()).filter(Boolean);
    if (f.field) {
      const fields: Record<string, string> = {};
      for (const kv of f.field as string[]) {
        const i = kv.indexOf('=');
        if (i < 1) throw new Error(`--field takes name=description, not ${kv}`);
        fields[kv.slice(0, i).trim()] = kv.slice(i + 1).trim();
      }
      params.fields = fields;
    }
    if (f.system) params.system = f.system;
    if (f.cwd) params.cwd = path.resolve(String(f.cwd));
    const r = await client.call<{ ok: boolean; value?: unknown; model?: string; reason?: string; message?: string }>('models.run', params);
    if (f.json) console.log(JSON.stringify(r, null, 2));
    else if (!r.ok) console.error(`Not sent or no answer (${r.reason}): ${r.message}`);
    else {
      console.log(typeof r.value === 'string' ? r.value : JSON.stringify(r.value, null, 2));
      console.error(`(${r.model})`);
    }
    return r.ok ? 0 : 1;
  }
  throw new Error(`Unknown: tb models ${action}. It's pool or try.`);
}

// Inside a thread, tb won't stop the thread it runs in, as the threadbear
// MCP tools won't (threadbear-mcp.ts): it would end this very turn.
// THREADBEAR_THREAD_ID is only set in a thread's own CLI and what it runs.
const STOPS_SELF = "Can't snooze or archive the thread this runs in from inside its own turn. Do it once the turn is over by calling end_turn with needs \"nothing\" and archive: true, or snooze: and when to wake (30m, 2h, tomorrow, an ISO time, \"restart\", or words like \"when the phone arrives\"), again if you already have.";

function notSelf(id: string, message: string): string {
  if (id === process.env.THREADBEAR_THREAD_ID) throw new Error(message);
  return id;
}

function seqFlag(v: string | boolean | string[] | undefined, name: string): number | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new Error(`${name} takes a seq, a whole number from 1`);
  return n;
}

async function resolveId(client: RunnerClient, prefix: string | undefined): Promise<string> {
  if (!prefix) throw new Error('thread id required');
  const r = await client.call<{ threads: ThreadSummary[] }>('threads.list', { include: ['inbox', 'snoozed', 'archived'] });
  const hits = r.threads.filter((t) => t.id.startsWith(prefix));
  if (hits.length === 1) return hits[0].id;
  if (hits.length === 0) return prefix;
  throw new Error(`${prefix} matches ${hits.length} threads`);
}

// An approval id, or the start of one (tb show prints the first 8
// characters), among the thread's approvals that haven't been answered.
async function resolveApproval(client: RunnerClient, threadId: string, prefix: string | undefined): Promise<string> {
  if (!prefix) throw new Error('approval id required');
  const { events } = await client.call<{ events: PersistedEvent[] }>('threads.events', { threadId, limit: 10_000 });
  const resolved = new Set(events.flatMap((e) => (e.type === 'approval.resolved' ? [e.approvalId] : [])));
  const open = events.flatMap((e) => ((e.type === 'approval.requested' || e.type === 'question.requested') && !resolved.has(e.approvalId) ? [e.approvalId] : []));
  if (open.includes(prefix)) return prefix;
  const hits = open.filter((id) => id.startsWith(prefix));
  if (hits.length === 1) return hits[0];
  if (hits.length > 1) throw new Error(`${prefix} matches ${hits.length} open approvals`);
  return prefix;
}

// tb move --to: the runner by name or id (runners.list), then
// threads.movePreview or threads.move on this runner.
async function moveToRunner(client: RunnerClient, threadId: string, f: Flags): Promise<number> {
  const { runners } = await client.call<{ runners: { id: string; name: string; online: boolean; isSelf?: boolean }[] }>('runners.list', {});
  // Its id, its name, or a word of its name only it has ("cloud" for
  // "Hetzner Cloud"), and never a guess between two (moves.ts pickRunner).
  const runner = pickRunner(String(f.to), runners);
  if ('problem' in runner) throw new Error(runner.problem);
  const params: Record<string, unknown> = { threadId, runnerId: runner.id };
  if (typeof f.cwd === 'string') params.cwd = f.cwd;
  if (typeof f.account === 'string') params.accountId = f.account;
  if (f.preview) {
    const p = await client.call<{ cwd?: string; accountId?: string; leftBehind: string[]; problems: string[]; worktree?: boolean; clone?: string; cloneFrom?: string }>('threads.movePreview', params);
    if (f.json) console.log(JSON.stringify(p, null, 2));
    else {
      if (p.cwd) console.log(`${p.worktree ? 'A new worktree in' : 'In'} ${p.cwd}${p.clone ? ` (cloned${p.cloneFrom ? ` from ${p.cloneFrom}` : ''} to ${p.clone} first)` : ''}, on ${p.accountId}`);
      for (const l of p.leftBehind) console.log(`Won't come: ${l}`);
      for (const l of p.problems) console.log(`Can't move: ${l}`);
    }
    return p.problems.length ? 1 : 0;
  }
  const r = await client.call<{ moveId: string }>('threads.move', params);
  console.log(`moving to ${runner.name} (move ${r.moveId}); it goes once its turn ends`);
  return 0;
}

function parseWhen(s: string): string {
  const m = /^(\d+)([mhd])$/.exec(s);
  if (m) {
    const ms = Number(m[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as 'm' | 'h' | 'd'];
    return new Date(Date.now() + ms).toISOString();
  }
  const t = parseIsoTime(s);
  if (t === undefined) throw new Error(`Can't read the time ${s}`);
  return new Date(t).toISOString();
}

function printSchedules(list: Schedule[]): void {
  for (const sc of list) {
    const state = sc.finishedAt ? 'done' : sc.paused ? 'paused' : sc.nextRunAt ? `next ${relativeFuture(sc.nextRunAt, Date.now())}` : 'no more runs';
    const on = [sc.accountId, sc.poolId && `${sc.poolId} pool`, sc.model, sc.effort].filter(Boolean).join(', ');
    const target = sc.threadId ? `thread ${sc.threadId.slice(0, 8)}` : `new thread in ${sc.cwd}${on ? ` (${on})` : ''}`;
    const last = sc.lastRun && sc.lastRun.outcome !== 'sent' ? `  (last run ${sc.lastRun.outcome}: ${sc.lastRun.note ?? ''})` : '';
    console.log(`${sc.id.slice(0, 8)}  ${sc.title}  [${sc.whenText}, ${state}]  ${target}${last}`);
  }
}

function printThreads(threads: ThreadSummary[], json: boolean): void {
  if (json) {
    console.log(JSON.stringify(threads, null, 2));
    return;
  }
  for (const t of threads) {
    const flags = [t.status, t.live ? 'live' : '', t.needsYou ? 'needs you' : '', backgroundFlag(t.background)].filter(Boolean).join(', ');
    console.log(`${t.id.slice(0, 8)}  ${t.title}  [${flags}]  ${t.accountId}`);
    if (t.preview) console.log(`          ${t.preview}`);
  }
}

let midLine = false;
const streamed = new Set<string>();

// prefix (tb events' seq) goes before the event's first line.
function printEvent(e: any, json: boolean, prefix = ''): void {
  if (json) {
    console.log(JSON.stringify(e));
    return;
  }
  const out = (s: string) => {
    if (midLine) process.stdout.write('\n');
    midLine = false;
    console.log(prefix ? prefix + s.replace(/^\n+/, '') : s);
  };
  switch (e.type) {
    case 'assistant.text.delta':
      process.stdout.write(e.text);
      streamed.add(e.itemId);
      midLine = true;
      return;
    case 'reasoning.delta':
    // A command's output as it runs (Codex streams it); its result follows.
    case 'tool.output.delta':
      return;
    case 'user.message':
      return out(`\n> ${e.text}${e.images?.length ? ` [${e.images.length} image(s)]` : ''}`);
    case 'assistant.text':
      // Already shown as it streamed.
      if (streamed.has(e.itemId)) {
        if (midLine) process.stdout.write('\n');
        midLine = false;
        return;
      }
      return out(e.text);
    case 'reasoning':
      return out(`(thinking) ${e.text.split('\n')[0]}`);
    case 'tool.call':
      return out(`- ${e.title}`);
    case 'tool.result':
      return out(`  ${e.ok ? 'ok' : 'failed'}: ${String(e.text).split('\n')[0].slice(0, 120)}${e.images?.length ? ` [${e.images.length} image(s)]` : ''}`);
    case 'edit.diff':
      return out(e.hunks.flatMap((h: { lines: string[] }) => h.lines).map((l: string) => `  ${l}`).join('\n'));
    case 'approval.requested':
      return out(`? approve ${e.title}: tb approve ${e.threadId.slice(0, 8)} ${e.approvalId} allow|deny`);
    case 'question.requested':
      return out(`? ${e.questions.map((q: { question: string }) => q.question).join(' / ')}: tb answer ${e.threadId.slice(0, 8)} ${e.approvalId} "..."`);
    case 'secret.requested':
      // No tb command answers it: an agent mustn't be able to type its own.
      return out(`? secret: ${e.label} (answer it in the app or on the phone)`);
    case 'approval.resolved':
      return out(`  (${e.decision})`);
    case 'plan.updated':
      return out(e.entries.map((x: { status: string; text: string }) => `  [${x.status === 'completed' ? 'x' : x.status === 'in_progress' ? '>' : ' '}] ${x.text}`).join('\n'));
    case 'plan.proposed':
      return out(`Plan, waiting for approval:\n${e.text}`);
    case 'plan.resolved':
      return out(e.decision === 'go' ? '(plan approved)' : '(plan sent back)');
    case 'turn.started':
      // tb events lists every event, so its seqs have no gaps.
      return prefix ? out('(turn started)') : undefined;
    case 'turn.completed':
      return out(`(${e.outcome}, ${(e.durationMs / 1000).toFixed(1)}s${e.costUsd !== undefined ? `, $${e.costUsd.toFixed(4)}` : ''}${e.error ? `: ${e.error}` : ''})`);
    case 'system.note':
      return out(`(${e.text})`);
    case 'action.run':
      return out(`- ${e.title} (${e.trigger === 'turn.end' ? 'hook, after the turn' : 'action'}, ${e.ok ? 'ok' : 'failed'}, ${(e.durationMs / 1000).toFixed(1)}s)${e.text ? `\n  ${String(e.text).split('\n')[0].slice(0, 120)}` : ''}`);
    case 'error':
      return out(`error: ${e.message}`);
    default:
      return out(`(${e.type})`);
  }
}

async function tail(
  client: RunnerClient,
  threadId: string,
  opts: { from?: number; json: boolean; untilTurn?: string; untilDone?: boolean },
): Promise<number> {
  return new Promise((resolve) => {
    const done = (code: number) => {
      if (midLine) process.stdout.write('\n');
      resolve(code);
    };
    // --until-done waits for the turn running now, so an old
    // turn.completed in the backlog doesn't end the tail; with no turn
    // running it stops after the backlog.
    let running: string | undefined;
    let backlogDone = false;
    let untilTurn = opts.untilTurn;
    const check = (e: any, live: boolean) => {
      if (e.type === 'turn.started') running = e.turnId;
      // The message waited in the queue, then went into the running turn
      // (sent during a cold compaction): that turn answers it.
      if (untilTurn && e.type === 'user.message' && e.sentAs === untilTurn && typeof e.turnId === 'string') untilTurn = e.turnId;
      if (e.type !== 'turn.completed') return;
      if (e.turnId === running) running = undefined;
      const end = untilTurn ? e.turnId === untilTurn : opts.untilDone && (live || backlogDone) && !running;
      if (end) done(e.outcome === 'failed' ? 1 : 0);
    };
    const held: any[] = [];
    client.onNotification((method, params) => {
      if (method !== 'thread.event' || params.threadId !== threadId) return;
      // Live events can land before the subscribe reply; keep them in order.
      if (!backlogDone) return void held.push(params.event);
      printEvent(params.event, opts.json);
      check(params.event, true);
    });
    client
      .call<{ events: PersistedEvent[] }>('threads.subscribe', { threadId, afterSeq: opts.from ?? 0 })
      .then(async (r) => {
        for (const e of r.events) {
          printEvent(e, opts.json);
          check(e, false);
        }
        const last = r.events.at(-1)?.seq ?? opts.from ?? 0;
        backlogDone = true;
        for (const e of held) {
          // Already in the backlog (a delta older than the backlog's last
          // event belongs to an item the backlog already holds).
          if (e.type.endsWith('.delta') ? e.seq < last : e.seq <= last) continue;
          printEvent(e, opts.json);
          check(e, true);
        }
        held.length = 0;
        if (opts.untilDone && !opts.untilTurn && !running) {
          // Nothing running: is the thread busy at all?
          const t = (await client.call<{ threads: ThreadSummary[] }>('threads.list', { include: ['inbox', 'snoozed', 'archived'] })).threads.find((x) => x.id === threadId);
          if (!t || !['starting', 'running', 'waiting'].includes(t.status)) done(0);
        }
      })
      .catch((e: Error) => {
        console.error(e.message);
        done(1);
      });
  });
}

// Exit only once stdout has drained: into a pipe Node writes it
// asynchronously, and exiting straight away cut `tb list --json | ...`
// off partway (at 64 or 128 KB).
// A failure in main is Node's own: it prints the stack and exits 1.
void main(process.argv.slice(2)).then((code) => process.stdout.write('', () => process.exit(code)));

// ------------------------------------------------------------- projects

// A project by id, prefix or title, as the runner's own lookup would.
async function projectId(client: RunnerClient, q: string): Promise<string> {
  const r = await client.call<{ projects: Project[] }>('projects.list', { archived: true });
  const hit =
    r.projects.find((p) => p.id === q) ??
    one(r.projects.filter((p) => p.id.startsWith(q))) ??
    one(r.projects.filter((p) => p.title.toLowerCase() === q.toLowerCase()));
  if (!hit) throw new Error(`No project ${q}. tb projects lists them.`);
  return hit.id;
}

function one<T>(xs: T[]): T | undefined {
  return xs.length === 1 ? xs[0] : undefined;
}

function projectLine(p: Project): string {
  const bits = [`${p.id}  ${p.title}${p.archived ? ' (archived)' : ''}`, `${p.threadCount} thread${p.threadCount === 1 ? '' : 's'}`];
  if (p.folders.length) bits.push(p.folders.map(tildePath).join(', '));
  bits.push(`by ${p.createdBy}`);
  return bits.join(' · ');
}

function printProject(p: Project, threadIds: string[]): void {
  console.log(projectLine(p));
  console.log(`Goals: ${p.goals || '(none)'}`);
  console.log(`State: ${p.state || '(none)'}${p.stateUpdatedAt ? ` (${p.stateUpdatedAt})` : ''}`);
  if (p.notes) console.log(`\n${p.notes}`);
  if (threadIds.length) console.log(`\nThreads: ${threadIds.map((t) => t.slice(0, 8)).join(' ')}`);
}

function printLibrarian(l: LibrarianStatus): void {
  const state = l.current ? `working on "${l.current.threadTitle}" (${l.current.why})` : l.state + (l.reason ? `: ${l.reason}` : '');
  console.log(`Librarian: ${state}. ${l.looksToday} look${l.looksToday === 1 ? '' : 's'} today, ${l.skippedToday ?? 0} skipped, ${l.tokensToday ?? 0} tokens ($${(l.notionalTodayUsd ?? 0).toFixed(4)} at API prices, on the pool's room).`);
  if (l.queue.length) {
    console.log('\nNext:');
    for (const j of l.queue.slice(0, 20)) console.log(`  ${j.dueAt}  ${j.threadId.slice(0, 8)} "${j.threadTitle}"  ${j.why}`);
    if (l.queue.length > 20) console.log(`  … and ${l.queue.length - 20} more`);
  }
  if (l.recent.length) {
    console.log('\nDone:');
    for (const e of l.recent.slice(0, 15)) console.log(`  ${e.at}  ${e.threadId.slice(0, 8)} "${e.threadTitle}"  ${e.outcome}: ${e.text}`);
  }
}

function tildePath(p: string): string {
  const home = process.env.HOME ?? '';
  return home && p.startsWith(home + '/') ? '~' + p.slice(home.length) : p;
}
