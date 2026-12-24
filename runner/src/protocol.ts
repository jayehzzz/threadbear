// Types for the runner protocol. docs/protocol.md is the contract; keep this
// file in step with it. Both sides ignore unknown fields, so extra internal
// fields never leak out: summaries are built explicitly by toSummary().

import type { WaitState } from './wait-state.ts';

export const PROTOCOL_VERSION = 1;

// The existing note row carries only text. The relay restores this one as an error.
export const MISSING_LOGIN_PREFIX = 'Login unavailable on ';

// Cursor, OpenCode, Grok and Antigravity run over ACP (adapters/acp/); each turns up as a
// login only where its CLI is installed and logged in (adapters/acp/agents.ts).
export type Provider = 'claude' | 'codex' | 'cursor' | 'opencode' | 'grok' | 'antigravity';
export const PROVIDERS: readonly Provider[] = ['claude', 'codex', 'cursor', 'opencode', 'grok', 'antigravity'];

// What a provider is called and can do (providers.ts holds the table). `id`
// is a plain string as a client can be sent one it has never heard of.
export type ProviderInfo = {
  id: string;
  name: string;
  cliName: string;
  loginCommand: string;
  effort: 'claude' | 'codex' | 'none';
  autoMode: 'classifier' | 'asks';
  rewind: boolean;
  smallJobs: boolean;
  usageReadings: boolean;
};

export function isProvider(v: unknown): v is Provider {
  return typeof v === 'string' && (PROVIDERS as readonly string[]).includes(v);
}

// auto is Claude Code's auto mode: a separate classifier model approves or
// blocks each action, and asks only when it can't decide. Codex has no such
// thing, so there it behaves like ask. plan is "Plan first": the agent
// reads and plans but changes nothing until Mike approves its plan
// (docs/protocol/threads.md, "Plan first").
export type PermissionMode = 'full' | 'ask' | 'auto' | 'plan';
const PERMISSION_MODES: readonly PermissionMode[] = ['full', 'ask', 'auto', 'plan'];

// Every place a mode crosses from one process to another checks it with
// this, so a mode added later can't be dropped by one hop's own list and
// leave the thread on the full-access default (Daybreak, 7 Nov 2026: Plan
// first sent to another Mac arrived as Full access).
export function isPermissionMode(v: unknown): v is PermissionMode {
  return typeof v === 'string' && (PERMISSION_MODES as readonly string[]).includes(v);
}

// A new thread's mode in a `create` command another runner takes through
// the backend (docs/protocol/runners.md, "Other runners' threads through the
// backend"). Plan first goes as Ask with `plan: true`: a runner or backend
// from before it knew Plan first drops the flag and starts the thread on
// Ask, never on the full access a missing mode means. Unknown modes are
// refused, not dropped.
export function remoteCreateMode(mode: unknown): Record<string, unknown> {
  if (mode === undefined || mode === null) return {};
  if (!isPermissionMode(mode)) throw new RpcError(ErrorCode.badParams, `permissionMode must be one of ${PERMISSION_MODES.join(', ')}`);
  return mode === 'plan' ? { permissionMode: 'ask', plan: true } : { permissionMode: mode };
}

// What the runner taking a `create` command starts the thread on: undefined
// (the default) only when the command names no mode at all.
export function remoteCreateModeOf(a: { permissionMode?: unknown; plan?: unknown }): PermissionMode | undefined {
  if (a.plan === true) return 'plan';
  if (a.permissionMode === undefined || a.permissionMode === null) return undefined;
  if (!isPermissionMode(a.permissionMode)) throw new Error(`Unknown permission mode ${JSON.stringify(a.permissionMode)}: the thread wasn't started.`);
  return a.permissionMode;
}
// 'ultra' is Codex's multi-agent level; Claude never offers it.
// 'persistent' is Codex's Persistent mode (GPT-6.3-Astra, Dec 2026): a turn
// that may run for hours, sent as turn/start's `effort`. Only a model whose
// model/list row lists it gets it (checkSettings), so never Claude's.
export type EffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | 'persistent';
export const EFFORT_LEVELS: readonly EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];
export const PERSISTENT_EFFORT = 'persistent' satisfies EffortLevel;

export function isEffortLevel(v: unknown): v is EffortLevel {
  return typeof v === 'string' && (EFFORT_LEVELS as readonly string[]).includes(v);
}

// One row of a CLI's model picker: `id` is what to send as a thread's model,
// `model` the full id it runs as.
export type ModelChoice = {
  supportsFastMode?: true;
  id: string;
  model: string;
  title: string;
  description?: string;
  effortLevels?: EffortLevel[];
  defaultEffort?: EffortLevel; // the model's own level, when the CLI says (Codex)
};

export type UsageWindowKind = 'five_hour' | 'weekly' | 'weekly_model' | 'model_five_hour' | 'model_weekly' | 'daily' | 'monthly' | 'allowance' | 'other';

export type UsageWindow = {
  kind: UsageWindowKind;
  title: string; // "5-hour", "Weekly", "Weekly Fable", "$250 allowance"
  remainingPercent: number; // 0 to 100, may be fractional
  resetsAt?: string;
  detail?: string; // "$132.79 left"
};

export type AccountUsage = {
  windows: UsageWindow[];
  readAt: string; // when the newest reading in it was taken
  // 'shared': another runner's reading of the same login (by email) was the
  // newest (docs/protocol/settings.md, Accounts, "Shared readings").
  source: 'tokenStats' | 'live' | 'shared';
  stale?: boolean; // Token Stats has gone quiet and there's no live reading since
  blocked?: boolean; // the provider says this login is at its limit
  spendLimitUntil?: string; // ISO time to retry this Claude login after a spend limit
  notice?: string; // Token Stats' own note
  // Codex: the usage-limit resets the login has left (docs/protocol/settings.md,
  // "Usage resets"), from its last account/rateLimits/read.
  resets?: UsageResets;
};

// A Codex login's free "Full reset" credits, each of which restores its
// 5-hour and weekly limits at once. nextExpiresAt: the soonest one to expire.
// readAt: when this count was read, on whichever runner read it, so the
// newest read wins wherever the login is signed in.
export type UsageResets = { available: number; nextExpiresAt?: string; readAt?: string };

// A usage reset worth using now (docs/protocol/settings.md, "Telling Mike
// about resets"), worked out by reset-hint.ts alone. out: the login is out
// of room. expiring: the soonest reset expires within 3 days and the week
// is used enough that a reset buys something back.
export type ResetHint = { why: 'out' | 'expiring'; available: number; nextExpiresAt?: string };

export type Account = {
  id: string;
  provider: Provider;
  // Codex titles start "Codex · " so an app that only shows title can tell
  // codex-main from a Claude login with the same email.
  title: string;
  configDir: string;
  // The full id a thread with no model runs on, once known (the account's
  // settings, corrected by the first turn seen); and the CLI's model list.
  defaultModel?: string;
  models?: ModelChoice[];
  defaultEffort?: EffortLevel; // the account's own level; absent: each model's
  email?: string;
  plan?: string;
  note?: string; // from runner.json's accountNotes ("Convex work only")
  usage?: AccountUsage;
  // Claude: the CLI says it's signed out, its sign-in has ended, or a turn
  // on it was refused since (sign-in-state.ts). Pools skip it.
  signedOut?: boolean;
  // Claude: when this sign-in ends and the CLI can't renew it (28 days
  // after signing in, from Claude Code 2.1.325).
  loginEndsAt?: string;
  // Claude: its paid plan has lapsed (the CLI's cached profile says the free
  // plan, which has no Claude Code: accounts.ts). Pools skip it, and nothing
  // offers to sign it in or promises a reset.
  planEnded?: boolean;
  // Claude: runs on a year-long token Mike made for it (year-token.ts),
  // not its 28-day sign-in. madeAt, when known, is when; loginEndsAt is
  // then a year on. The token itself never leaves the runner.
  yearToken?: { madeAt?: string };
  // A usage reset worth using now (reset-hint.ts); absent when there's
  // nothing to say.
  resetHint?: ResetHint;
};

export type CliPolicy = 'auto' | 'notify' | 'off';
export const CLI_POLICIES: readonly CliPolicy[] = ['auto', 'notify', 'off'];

type CliUpdateState = 'waiting' | 'running' | 'succeeded' | 'unchanged' | 'failed';

export type CliStatus = {
  provider: Provider;
  path: string; // the binary new sessions start
  // Codex: Threadbear's own copies; Claude: its own installer; 'none' when
  // codexPath is set by hand and never updated.
  managedBy: 'threadbear' | 'cli' | 'none';
  installedVersion?: string;
  latestVersion?: string;
  status: 'current' | 'behind' | 'held' | 'unknown' | 'missing';
  policy: CliPolicy;
  inUse: { version: string; threadIds: string[] }[];
  previousVersion?: string; // Codex: the kept version "Go back" returns to
  // An agent with no version feed to compare against: its row offers an
  // update on demand (ACP agents).
  canUpdateNow?: boolean;
  checkedAt?: string;
  // threadId: the thread started to look into a protocol hold;
  // investigating: it's still open.
  hold?: { version: string; reason: string; missing?: string[]; threadId?: string; investigating?: boolean };
  update?: {
    state: CliUpdateState;
    targetVersion?: string;
    waitingFor?: string[];
    finishedAt?: string;
    message?: string;
  };
};

// A named, ordered list of logins of any provider (docs/protocol/settings.md,
// "Pools"). A thread in a pool runs each turn on whichever of its logins
// has room; the order of accountIds only decides which provider comes
// first.
export type Pool = {
  id: string; // "claude", "codex", "convex", or a slug Mike made
  title: string; // "Claude"
  accountIds: string[]; // in order; may mix providers
  backup?: Record<string, boolean>; // per-login overrides; Grok/OpenCode default to backup
  folders?: string[]; // ~ allowed; a new thread under one starts here
  keepThreads?: true; // with folders: their threads run on this pool's logins only
  icon?: string; // an SF Symbol name Mike picked ("leaf"); the app has a fallback
  builtIn?: boolean; // from the code default, not runner.json
};

// Set on a pool thread while every login in its pool is out of room; it
// carries on by itself at `until`. accountId is the login it's waiting on.
export type WaitingForRoom = { until: string; accountId?: string };

// hello's `defaults`. `model` is Claude's, kept for apps that predate
// `models`.
export type RunnerDefaults = {
  cwd: string;
  accountId: string;
  // The pool a new thread with nothing named starts on (folder-blind: the
  // app applies a pool's folders itself).
  poolId?: string;
  model?: string;
  models?: Partial<Record<Provider, string>>;
  efforts?: Partial<Record<Provider, EffortLevel>>;
  // The mode a threads.create with none starts on (runner.json's
  // defaults.permissionMode). Absent: full.
  permissionMode?: Exclude<PermissionMode, 'plan'>;
};

export type ThreadStatus = 'idle' | 'starting' | 'running' | 'waiting' | 'error' | 'stopped';

// Who archived a thread, and how Mike said it went (Who archived a thread).
export type ArchivedBy = 'mike' | 'agent' | 'threadbear';
// The last three were from the retired inboxGuess Archive menu (kept so older
// archived threads still decode and render their verdicts).
export type ArchiveVerdict = 'worked' | 'didntWork' | 'notNeeded' | 'didntNeedToSee' | 'gladISaw' | 'notSure';
export const ARCHIVE_VERDICTS: readonly ArchiveVerdict[] = ['worked', 'didntWork', 'notNeeded', 'didntNeedToSee', 'gladISaw', 'notSure'];
// Mike's word as he brings a thread back out of the archive: Quiet inbox
// archived it and he should have been shown it (runner/inbox-guess.ts,
// docs/protocol/threads.md "Inbox guess").
export type UnarchiveVerdict = 'shouldHaveShown';
export const UNARCHIVE_VERDICTS: readonly UnarchiveVerdict[] = ['shouldHaveShown'];

// What fills a thread's context, in Claude's own words (threads.contextUsage,
// docs/protocol/threads.md "Context breakdown"). Rows are the CLI's /context rows:
// `id` names a row (absent from a CLI that predates it, and a later CLI may
// add ids), `kind` says whether it counts: 'used' is in the window, 'buffer'
// the autocompact reserve, 'free' the rest, 'deferred' tool schemas kept out
// of the window until loaded.
export type ContextUsage = {
  at: string; // when Claude answered
  model?: string;
  totalTokens: number; // in the window now
  maxTokens: number; // the window it's measured against
  categories: { id?: string; name: string; tokens: number; kind: string }[];
};

// What started a thread's agent's work without Mike (ThreadSummary.outside).
// `savedMode` is set on the summary when the hold caps the thread below Mike's
// saved permissionMode (e.g. Full access held on Auto).
export type OutsideMark = { source: string; since: string; savedMode?: PermissionMode };

// Where a running council is up to (ThreadSummary.council): its stage
// (alone: the seats working on their own; measuring: a measurement being
// picked, written or run; attacks: the seats reading each other; chair: a
// fresh chair deciding), when it started (apps tick the time themselves),
// the attack round when there's a third, whether the user finished it
// early, whether Finish now still does anything, and a few runner-written
// words per model ("Codex answered", "Grok running Evidence 1").
type CouncilStage = 'alone' | 'measuring' | 'attacks' | 'chair';
export type CouncilProgress = {
  stage: CouncilStage;
  startedAt: string;
  round?: number;
  finishing?: true;
  canFinish?: true;
  models: { name: string; status: string; active?: true; out?: true }[];
};

export type CloudStartStep = 'setup' | 'starting' | 'github' | 'failed';
export type ThreadSummary = {
  id: string;
  title: string;
  cwd: string;
  accountId: string;
  poolId?: string; // absent: pinned to accountId
  waitingForRoom?: WaitingForRoom;
  keptPoolId?: string; // the pool its folder keeps its threads on, as last seen
  // Off: a turn that hits its login's limit doesn't wait for room and
  // carry on by itself (Mike turned it off on the limit box). Absent: on.
  carryOnAtReset?: false;
  // Its last turn couldn't reach the API; it carries on by itself once
  // the runner reaches it again (Runner.onNetworkLost).
  waitingForNetwork?: { since: string };
  // Waiting here to start on Cloud (docs/protocol/cloud-start.md).
  cloudStart?: { step: CloudStartStep; message?: string; repo?: string };
  provider: Provider;
  model?: string;
  effort?: EffortLevel;
  modelInUse?: string;
  effortInUse?: EffortLevel;
  permissionMode: PermissionMode;
  status: ThreadStatus;
  live: boolean;
  needsYou: boolean;
  // What the last completed turn said it needs from Mike, and its open
  // asks (docs/protocol/needs-you.md, "Needs you").
  needs?: NeedsWho;
  asks?: OpenAsk[];
  asksSeq?: number;
  // The agent said those asks wait until its own shell jobs end (end_turn's
  // askWhen "jobsEnd"): while one runs the thread isn't waiting on Mike.
  asksAfterJobs?: true;
  pendingReviews?: number;
  createdAt: string;
  updatedAt: string;
  lastActivityAt: string;
  // When the turn under way started: what a working row's timer counts from.
  // lastActivityAt also moves with each message sent into the turn.
  turnStartedAt?: string;
  snoozedUntil?: string;
  snoozedUntilRestart?: boolean; // hibernating until the runner next starts
  snoozedUntilRelease?: true; // with snoozedUntilRestart: until it starts on a new release
  wakeOnEmptyInbox?: true; // with snoozedUntil: or until the Inbox empties, if that comes first
  // Hibernated in Mike's words ("Hibernate in words"): what he said, the
  // topic it waits for, and pending while the time is worked out.
  // `watched`: an email or direct message can wake it.
  wakeWhen?: { said: string; topic?: string; person?: string; watched?: true; pending?: true; agent?: true };
  waitingOn?: { threadId: string; title: string; until?: string; done?: true }[]; // hibernating until these finish (or do `until`)
  awaitingAppRestart?: true; // hibernating until the Mac app restarts onto what this thread landed
  // Its own work outside its CLI, that a schedule it booked watches
  // (Schedule.waitingFor): what, and a line on when it's next looked at.
  waitingForWork?: { what: string; line: string };
  awaitingRuns?: true; // hibernating until GitHub workflow runs finish (end_turn's waitForRuns)
  awaitingApp?: { commit?: string; short?: string }; // waiting to hear the app restarted onto this commit (wait_for_app_restart), for the Updates panel
  woke?: { at: string; since?: string }; // woke from hibernating by itself, not looked at yet
  keepWaiting?: { id: string; from: string; app?: string }; // whose message (its MailReply.id) woke it from a wait in words that threads.keepWaiting can put back
  onOldRunner?: boolean; // finishing a turn on a runner that handed over (Handovers)
  // What it's waiting on, worked out by the runner for every app to draw
  // (docs/protocol/needs-you.md, "Wait state"; runner/src/wait-state.ts).
  // Absent from runners before 23 Nov: apps fall back to their own rule.
  waitState?: WaitState;
  // A council under way in this thread (docs/protocol/threads.md, "A
  // council"), for the stage bar every app draws while it runs: absent
  // otherwise. The thread is parked idle meanwhile, so apps show the bar on
  // this, not on the thread being busy.
  council?: CouncilProgress;
  archivedAt?: string;
  // Who archived it and, from the done card's Archive menu, the user's word
  // on how it went; only while archivedAt is set (Who archived a thread).
  archivedBy?: ArchivedBy;
  archiveVerdict?: ArchiveVerdict;
  // Archived by Quiet inbox (Settings.quietInbox), as a strong model guessed
  // you didn't need to see it: when, and the model's one-line why. Only while
  // it's still archived by Threadbear (docs/protocol/threads.md, "Inbox guess").
  quietlyArchived?: { at: string; why: string };
  starredAt?: string; // in the Starred section above the Inbox, unless archived
  preview: string;
  lastSeq: number;
  lastSeenSeq: number;
  nativeSessionId?: string;
  contextTokens?: number;
  contextWindow?: number; // the model's window, when the CLI reports it
  costUsd?: number;
  panels?: Panel[]; // absent when the folder has none
  actions?: Action[]; // likewise
  hooks?: Hook[]; // likewise
  patches?: PatchInfo[]; // the patches that apply to the folder, built in and the project's; absent when none
  // Background sub-agents and shell jobs the live CLI is still running
  // (and ones just finished whose result it's about to read). Absent when
  // there's none.
  background?: BackgroundTask[];
  // The sub-agents the agent has started, newest 20, oldest first. Absent
  // when it has started none.
  subagents?: Subagent[];
  // The projects the thread is in, oldest first. Absent when none.
  projects?: ThreadProject[];
  // When its highlights last changed other than by a new event (a pin, a
  // removal, the librarian's brief): a client fetches threads.highlights
  // again when this or lastSeq moves.
  highlightsAt?: string;
  // Its own git worktree (docs/thread-worktrees.md). Absent when it has
  // none, or once that was removed.
  worktree?: ThreadWorktree;
  // The schedule that started it (docs/protocol/projects.md, "Schedules"). Absent
  // for a thread a person or an agent started.
  schedule?: ThreadSchedule;
  // Who started it, when that wasn't Mike (docs/protocol/threads.md, "Who started
  // a thread"). Absent for his own threads.
  startedBy?: ThreadStartedBy;
  // Outside content (an email) started its agent's work without Mike since
  // he last wrote: until he does, it runs on no more than Auto and asks
  // before sending (docs/protocol/outside.md, "Outside content").
  outside?: OutsideMark;
  // The last time outside content reached its agent without Mike: what it
  // saves to memory is an offer (memory-vault.ts, threadTaint).
  outsideAt?: string;
  // Started by another thread but kept out from under it in the sidebar
  // (docs/protocol/threads.md, "Nested threads").
  detached?: true;
  // Mike's last message to it, one line, for the sidebar's "You: ..."
  // (docs/protocol/threads.md, "What Mike last asked"). Absent until he's sent one.
  asked?: string;
  // The librarian's search words for it, space-separated (docs/protocol/threads.md,
  // "Search"): searches match them as well as the title and preview.
  keywords?: string;
  // A panel the agent asked to show Mike (show_panel), waiting for him to
  // look at the thread (docs/protocol/panels.md, "Showing panels").
  panelRequest?: PanelRequest;
  // Whether anyone with its link can read it on the website
  // (docs/protocol/runners.md, "Sharing"). Absent until it's first shared; "off"
  // keeps the link for when it's shared again.
  share?: ThreadShare;
  // Moving to another runner (docs/protocol/moves.md, "Moving a thread to another
  // runner"): while it goes, and for a minute after it fails, with why.
  moving?: { moveId: string; to: string; toName: string; state: string; note?: string };
  sample?: true; // one of the tour's sample threads (threads.samples): made up, never sent to
  // What's still open on the done card of its last turn (experiment
  // looseEnds; docs/protocol/threads.md, "Loose ends"): seq is that card's
  // turn.completed. ends empty: checked, and nothing's left. Absent: not
  // checked (the experiment's off, the last turn needs Mike, or it's
  // still being checked).
  looseEnds?: { seq: number; ends: LooseEnd[]; at: string };
};

// unlanded: commits on its branch that main lacks. uncommitted: files in
// its worktree. thread: one it started, still working or waiting on Mike.
// unmerged: work it pushed to a branch (an open PR) that isn't on the
// remote's default branch. scheduled: a schedule that will message it
// again (at: when), which doesn't stop an archive. Clients show any other
// kind as its text. An unmerged one naming an open PR also has url (the
// PR's address), label (the chip's words, "<repo> #59") and after (the
// words after the chip); text is still the whole line. Not sent to Convex.
type LooseEndKind = 'unlanded' | 'uncommitted' | 'unpushed' | 'unmerged' | 'thread' | 'running' | 'scheduled';
// `work`: the scheduled one watching the thread's own work, which its card says
// instead (ThreadSummary.waitingForWork). Not sent to Convex.
export type LooseEnd = { kind: LooseEndKind; text: string; threadId?: string; at?: string; url?: string; label?: string; after?: string; work?: true };

export type ShareAccess = 'off' | 'link';

export type ThreadShare = {
  access: ShareAccess;
  slug: string; // the link is <website>/s/<slug>
  updatedAt: string;
};

// Where show_panel opens a panel that's closed; absent is its usual place.
export type PanelPlace = 'tab' | 'left' | 'right' | 'top' | 'bottom' | 'window';

export type PanelRequest = {
  id: string;
  panel: string; // "highlights", "patches", "usage", "updates", "connectors", or one of the thread's panels' ids
  title: string; // "Highlights", "Convex"; with highlight, the pin's title
  where?: PanelPlace;
  // pin with show: the highlight to open in the pane, over Highlights. An
  // app that doesn't know this opens Highlights.
  highlight?: string;
  // A web panel's page is loaded afresh as it's shown (show_panel's reload).
  // An app that doesn't know this just shows it.
  reload?: true;
  at: string;
};

type ThreadWorktree = { branch: string; mainCheckout: string; path: string };

// The schedule's title as it was when it started the thread.
export type ThreadSchedule = { id: string; title: string };
type ThreadStartedByKind = 'tool' | 'thread' | 'schedule' | 'librarian' | 'runner';
export type ThreadStartedBy = {
  kind: ThreadStartedByKind;
  label: string; // "Sentry", "Agent", "Schedule"
  icon?: string; // an SF Symbol a tool asked for (tool only)
  threadId?: string; // the thread that started it (thread, librarian)
  threadTitle?: string; // that thread's title then
  // kind thread, started on this runner for a thread on the main Mac, whose
  // runner passes each reply back to it (far-reports.ts): a finished one is
  // put away as a nested helper is (quiet-inbox.ts), though it's detached.
  passedBack?: true;
  why?: string; // a few words: why it exists, then how it came out
  // kind schedule: the thread that made the schedule (its createdBy), absent
  // when Mike did, and the threads that changed what it sends, where or
  // when since (kept beside schedules.json, schedule-authors.json). Not
  // drawn; the memory vault's threadTaint follows them.
  scheduledBy?: string;
  editedBy?: string[];
};

// Projects (docs/protocol/projects.md, "Projects"): a grouping above folders that
// carries goals, state and notes forward, made by the librarian, agents or
// Mike.
export type ProjectMaker = 'mike' | 'agent' | 'librarian';

export type ThreadProject = {
  id: string;
  title: string;
  by: ProjectMaker;
  pinned?: boolean; // the librarian won't take it out
  at: string;
  // Why it's there, in a short line: the librarian's reason, or an
  // agent's. Highlights shows it behind the project's ⓘ, so a wrong guess
  // can be seen and undone.
  why?: string;
};

export type Project = {
  id: string;
  title: string;
  folders: string[];
  goals: string;
  state: string;
  notes: string;
  links: ProjectLink[];
  createdBy: ProjectMaker;
  createdByThread?: string;
  // Who last named it. The librarian renames one whose name has gone out of
  // date, never one Mike named. Absent on older projects: createdBy.
  titleBy?: ProjectMaker;
  createdAt: string;
  updatedAt: string;
  stateUpdatedAt?: string;
  archived?: boolean;
  icon?: ProjectIcon;
  threadCount: number;
  lastActivityAt?: string;
};

// A place Mike goes for a project: its live site, admin page, dashboard,
// store listing or repo. Shown at the top of its threads' Highlights.
export type ProjectLink = { title: string; url: string };

// What a project shows as its icon: a picture found in its folders (or
// chosen), else an SF Symbol. Absent until the librarian has found one.
export type ProjectIcon = {
  image?: ImageRef; // a copy in the runner's data dir, at most 256 px
  symbol?: string; // an SF Symbol name, when there's no picture
  from?: string; // the file the picture was copied from
  // librarian: found by itself and kept up to date; mike: chosen, and left
  // alone until set back to automatic; agent: the same until the repo gets
  // a new icon of its own (docs/protocol/projects.md, "Icons").
  by: ProjectMaker;
  updatedAt: string;
};

// 'notes': a project's notes got long and were tidied; the entry is the
// project's, with an empty threadId.
export type LibrarianReason = 'first-message' | 'first-turn' | 'new-folder' | 'moved' | 'catch-up' | 'asked' | 'notes' | 'waited-on' | 'tasks';

export type LibrarianJob = {
  threadId: string;
  threadTitle: string;
  reason: LibrarianReason;
  why: string;
  dueAt: string;
};

export type LibrarianOutcome = 'joined' | 'created' | 'updated' | 'left' | 'nothing' | 'skipped' | 'failed';

export type LibrarianEntry = {
  id: string;
  at: string;
  threadId: string;
  threadTitle: string;
  reason: LibrarianReason;
  outcome: LibrarianOutcome;
  text: string;
  projectIds?: string[];
  // Why it joined each project, by id, and the look's line overall. Only on
  // a look that filed the thread somewhere.
  reasons?: Record<string, string>;
  why?: string;
  costUsd?: number;
};

export type LibrarianStatus = {
  state: 'idle' | 'working' | 'paused' | 'off';
  reason?: string;
  paused: boolean;
  current?: LibrarianJob & { startedAt: string };
  queue: LibrarianJob[];
  recent: LibrarianEntry[];
  looksToday: number;
  spentTodayUsd: number;
  skippedToday?: number;
  tokensToday?: number;
  notionalTodayUsd?: number;
};

export type SubagentStatus = 'running' | 'completed' | 'failed' | 'stopped';

// A sub-agent the thread's agent started, followed from the CLI's task
// events. threads.subagent reads what it did from the CLI's own record.
export type Subagent = {
  id: string; // the CLI's task id, which also names its transcript
  itemId?: string; // the tool.call that started it
  parentId?: string; // the sub-agent that started this one
  description: string;
  agentType?: string;
  model?: string; // the model it runs on, from its own messages: "claude-opus-5-5"
  effort?: string; // its effort level, once its transcript has been read
  status: SubagentStatus;
  background: boolean;
  activity?: string; // while running: what it's doing now
  summary?: string; // once finished: what it reported, one line
  toolUses?: number;
  startedAt: string;
  endedAt?: string;
};

// An action a patch gives a thread: a chip above the composer that runs a
// command in the thread's folder (its output goes into the transcript as an
// action.run event), sends a canned prompt, or opens a web page on the
// device it was pressed on (no RPC, nothing in the transcript).
type ActionKind = 'command' | 'prompt' | 'url';
export type Action = {
  id: string; // "<patch>.<slug of the title>"
  title: string;
  kind: ActionKind;
  command?: string; // kind "command"
  prompt?: string; // kind "prompt"
  url?: string; // kind "url": an http or https page
  patch: string;
  folder?: string; // where the command runs (a project patch's: the folder holding its .threadbear/); absent: the thread's folder
  projectId?: string; // the project whose folder gave it
  note?: string;
  icon?: string; // an SF Symbol for the chip: the action's own, else its patch's
  iconFile?: string; // or a picture for it instead (absolute path: an image or a .app)
  badge?: number; // a count on the chip, from the patch's badge function
};

// A hook a patch gives a thread: a command the runner runs by itself when
// something happens (for now, when a turn completes), posted into the
// transcript like an action, and told to the agent as a new message when
// `tell` says so.
type HookTrigger = 'turn.end';
type HookTell = 'failures' | 'always' | 'never';
export type Hook = {
  id: string; // "<patch>.<slug of the title>"
  title: string;
  on: HookTrigger;
  command: string;
  // What the runner hands the shell instead, for a patch trusted by its hash:
  // `command`'s script by its absolute path, every word quoted (patch-trust.ts,
  // automaticCommand). Clients show `command`.
  exec?: string;
  edited?: string; // only after a turn that edited a file matching this glob (relative to the folder)
  tell: HookTell; // when the result goes to the agent as a message
  patch: string;
  folder?: string; // as Action's; only edits inside it count
  projectId?: string;
  note?: string;
};

// A patch that applies to a thread's folder and where it came from.
// 'claude': the thread folder's Claude Code settings, listed while they run
// commands that aren't trusted (claude-trust.ts).
type PatchSource = 'builtin' | 'home' | 'project' | 'claude';
export type PatchInfo = {
  id: string;
  source: PatchSource;
  file?: string; // the module, for home and project patches
  folder?: string; // the folder it applies from
  projectId?: string; // set when it came from a project's folder
  error?: string; // set when the file couldn't be loaded; it then gives nothing
  matched?: string[]; // a tool patch (appliesTo): the paths that made it apply
  liveError?: string; // a when or badge function that threw or took too long
  // A patch that loads without a hash (home's) runs something Threadbear
  // can't follow, so threads that ask first ask before every file edit:
  // what, where, and what to change (docs/protocol/trust.md, "Agent writes that
  // run as code").
  editsAsk?: string;
  // A project's patch file that isn't trusted yet, so wasn't loaded and
  // gives nothing (docs/protocol/trust.md, "Trusting a repo's patches"): "new"
  // when nothing from its folder is trusted, "changed" when an earlier
  // version was. `hash` is the version patches.trust would trust.
  untrusted?: 'new' | 'changed';
  hash?: string;
  helpers?: string[]; // with untrusted: the local files it imports, which the hash covers too
  // With untrusted "changed": what differs from the version last trusted
  // there (docs/protocol/trust.md, "What changed"). Says only; trusts nothing.
  changes?: PatchChanges;
  grants?: string[]; // with untrusted, a folder's Claude settings in a thread that asks first: what they'd let run without asking, in words
  icon?: string; // the patch file's icon, an SF Symbol
  iconFile?: string; // or its picture (absolute path: an image or a .app)
};

// What changed in a waiting patch of a trusted repo: the scripts it runs
// by themselves since they were approved, or why its folder waits again
// (docs/protocol/trust.md, "What changed").
export type PatchChanges = {
  since?: string; // ISO time that version was trusted
  recheck?: true; // nothing on record, and all that was trusted there was before 6 Nov's change to how patches are checked
  note?: string; // why a trusted repo's patch folder waits for you again (written while a thread without Full access could have, or moved in from another Mac), in words
  files?: {
    path: string; // relative to the folder holding .threadbear/ (absolute outside it)
    was: 'changed' | 'added' | 'removed'; // added: now in the hash, not then (a new helper, or one Threadbear now follows)
    commits?: { sha: string; subject: string }[]; // commits since then that touched it, newest first
    moreCommits?: number;
    uncommitted?: true; // what's on disk isn't what HEAD has (or git doesn't track it)
    diff?: string; // `- `, `+ ` and `  ` lines, `…` between hunks; only when both sides could be checked against their hashes
  }[];
};

// A panel a patch gives a thread (docs/protocol/patches.md, "Patches"). The runner
// works them out from the thread's folder; nothing is persisted.
type PanelKind = 'url' | 'image' | 'list';
export type Panel = {
  id: string; // unique within the thread, e.g. "convex.dashboard"
  title: string; // the tab's label
  kind: PanelKind;
  url?: string; // kind "url": what the panel shows and what Open in browser opens
  icon?: string; // an SF Symbol name for its button on the app's right-hand rail: its own, else its patch's
  iconFile?: string; // or a picture instead (absolute path: an image or a .app), the tool's own icon
  patch: string; // the patch it came from: "convex", "xcode"
  projectId?: string;
  note?: string; // one line about it: the deployment name, the booted device
  badge?: number; // a count on its rail button, from the patch's badge function
  summary?: string; // a line or few for its card in Highlights, from the patch's summary function
  convex?: { deployment: string; deploymentUrl: string; team?: string; project?: string }; // the Convex panel's deployment (cloud, or a local one at http://127.0.0.1:<port>), for panels.convexKey
  from?: string; // a panel button's: the folder whose patch it is (Reply buttons)
};

// One row of a `list` panel, as its patch's `items` function returns it.
export type PanelItem = {
  title: string;
  detail?: string;
  url?: string;
  path?: string;
  icon?: string;
  tone?: 'attention' | 'failed' | 'warning' | 'working' | 'done';
  // A heading drawn over the row where it differs from the row before's.
  section?: string;
  // Short, faint, at the end of the title's line: a date or a count.
  trailing?: string;
  // A switch at the end of the title's line; a press sends panels.toggle
  // (docs/protocol/patches.md, Patches, "Row toggles").
  toggle?: { id: string; on: boolean; icon?: string; title?: string };
};

export type BackgroundKind = 'agent' | 'shell' | 'monitor' | 'other';

export type BackgroundTask = {
  kind: BackgroundKind;
  description: string;
  finished?: boolean;
};

// Agents are still working for this thread: sub-agents, or a workflow's
// (kind "other"), including ones just finished whose result is still to be
// read. What they find can change what the thread's agent asks Mike, so a
// card it left open isn't his to answer yet (docs/protocol/needs-you.md, "Needs you";
// Mike, 2 Nov). Shells and monitors don't count: one is often a watcher
// waiting for Mike to do what he was asked, as with the SD card on 1 Nov.
// A shell counts only when the agent said its asks wait for its jobs
// (`afterJobs`: end_turn's askWhen "jobsEnd", the summary's asksAfterJobs).
export function agentsStillWorking(tasks: BackgroundTask[] | undefined, afterJobs = false): boolean {
  return Boolean(tasks?.some((t) => t.kind === 'agent' || t.kind === 'other' || (afterJobs && t.kind === 'shell')));
}

// "2 sub-agents, 1 shell job in the background" for tb list's flags; '' with none.
export function backgroundFlag(tasks: BackgroundTask[] | undefined): string {
  if (!tasks?.length) return '';
  const running = tasks.filter((t) => !t.finished);
  const count = (kind: string, one: string, many: string): string => {
    const n = running.filter((t) => t.kind === kind).length;
    return n === 0 ? '' : n === 1 ? `1 ${one}` : `${n} ${many}`;
  };
  const parts = [count('agent', 'sub-agent', 'sub-agents'), count('shell', 'shell job', 'shell jobs'), count('monitor', 'monitor', 'monitors'), count('other', 'background task', 'background tasks')].filter(Boolean);
  const finished = tasks.length - running.length;
  if (finished) parts.push(`${finished} just finished`);
  return parts.join(', ') + (running.length ? ' in the background' : '');
}


export type ImageRef = {
  path: string;
  mediaType: string;
  width?: number;
  height?: number;
};

// 'image' is image generation.
export type ToolKind = 'command' | 'read' | 'edit' | 'write' | 'search' | 'web' | 'mcp' | 'task' | 'todo' | 'image' | 'other';

export type Hunk = {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: string[];
};

export type PlanEntry = { text: string; status: 'pending' | 'in_progress' | 'completed' };

export type ApprovalOption = 'allow' | 'allowAlways' | 'deny';
export type ApprovalDecision = 'allow' | 'allowAlways' | 'deny' | 'answered' | 'expired';

// A call waiting behind an approval card, as its own card would show it.
export type QueuedCall = { itemId: string; name: string; title: string; input: Record<string, unknown> };
// How Mike answered each queued call, by itemId.
export type QueuedAnswers = Record<string, 'allow' | 'deny'>;

export type Question = {
  question: string;
  header?: string;
  multiSelect: boolean;
  options: { label: string; description?: string }[];
};

export type TurnOutcome = 'completed' | 'interrupted' | 'failed';

// Why a failed turn failed, when it's known, so a client can offer the fix
// (another account, a new thread, signing in) without reading `error`.
// network: the API couldn't be reached (DNS, no route, a dropped or refused
// connection), so the runner carries the turn on once it's back.
export type TurnErrorKind = 'usageLimit' | 'contextWindow' | 'auth' | 'network';

// Review by another lab's ledger (runner/lab-review.ts). Each finding has
// an id that stays the same across rounds; outcome is the reviewed
// agent's answer (end_turn's findings), absent until it gives one.
export type ReviewSeverity = 'high' | 'medium' | 'low';
// parked: true, but already there before the change, so not fixed here.
export type ReviewOutcome = 'fixed' | 'disputed' | 'left' | 'parked';
// by: which of a panel found it (its reviewer line), on a round several
// reviewed.
export type ReviewFinding = { id: number; round: number; severity: ReviewSeverity; claim: string; where?: string; case?: string; outcome?: ReviewOutcome; note?: string; by?: string };
// One of a review panel (runner/lab-review.ts): several reviewers at once
// on a big or risky change.
export type PanelReviewer = { reviewer: string; threadId: string; independent: boolean };
export type LabReviewLedger = {
  reviewer: string; // "Codex (codex-1)"; a panel's names, joined with ", "
  independent: boolean; // another lab, not a fresh session of the same one (a panel: any of it)
  rounds: number;
  threadId: string; // the latest round's review thread (a panel's first)
  // The latest round's panel, when several reviewed it at once.
  panel?: PanelReviewer[];
  // The latest round found nothing that holds up.
  passed: boolean;
  // A round whose reviewer gave no verdict in end_turn: its reply is all
  // there is, so it has no findings here.
  unstructured?: true;
  // Fixes made since the latest round that no review has looked at: the
  // rounds ran out.
  unchecked?: true;
  findings: ReviewFinding[];
};

// turn.completed's `usage`, per provider.
type ClaudeTurnUsage = { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number };
type CodexTurnUsage = {
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens?: number;
  outputTokens: number;
  reasoningTokens: number;
};

// pickedIds: every option picked, in the review's order, with pickedId the
// first of them for clients from before several could be picked (4 Nov).
// reply: Mike's own words on the whole review. none: none of them will do.
// images: pictures pasted into the reply, each placed by a [Picture N] marker
// in reply, as a message's are (Mike, 17 Nov: a picture pasted in the review
// window went in as its file path).
// marks: Mike's own marks on the pictures,
// each placed by a [Mark N] marker in reply.
export type ReviewDraft = { noneFor?: string[]; later?: string[]; pickedId?: string; pickedIds?: string[]; notes: Record<string, string>; reply?: string; images?: ImageRef[]; none?: true; marks?: ReviewUserMark[] };

// Marks on a picture (docs/protocol/events.md
// "Marks: the canvas"). box: x0, y0, x1, y1 as fractions of the picture
// from its top left. An agent's mark rides on its shot; Mike's on the draft,
// naming its option and shot (0-based), with the stroke he drew and a
// cut-out of the picture there (image), kept as reply pictures are.
export type MarkBox = [number, number, number, number];
type ReviewMarkKind = 'circle' | 'underline' | 'highlight' | 'arrow';
type ReviewMarkInk = 'yellow' | 'green' | 'rose';
export type AgentMark = { kind: ReviewMarkKind; box: MarkBox; note?: string; ink?: ReviewMarkInk };
type ReviewUserMarkKind = 'circle' | 'highlight' | 'pin';
export type ReviewUserMark = { n: number; kind: ReviewUserMarkKind; optionId: string; shot: number; box: MarkBox; path?: [number, number][]; image?: ImageRef };

// One picture of an option: its first, or another screen or state of it.
// media: a video (video/mp4, video/quicktime), sound (audio/mpeg, audio/mp4,
// audio/aac, audio/wav) or page (text/html) the window plays or shows in
// place of image, which is then its still (a sound's waveform).
// marks: the agent's marks on it.
// note: what the agent says about this one shot, markdown, where the option's
// note is about the option. Shown under the shot.
export type ReviewShot = { title?: string; note?: string; image: ImageRef; media?: ImageRef; marks?: AgentMark[] };

export type DesignReview = {
  id: string;
  title: string;
  note?: string;
  // The option id the agent would pick, marked with a star and "Recommended" in the window.
  recommended?: string;
  // image is the option's first shot, kept for clients that only show one.
  // shots, when given, is every shot in order, image included. url: the
  // option running live, to open beside the pictures.
  options: { id: string; title: string; question?: string; suggested?: boolean; note?: string; reference?: boolean; image: ImageRef; shots?: ReviewShot[]; url?: string }[];
  status: 'pending' | 'answered' | 'cancelled' | 'superseded';
  revision: number;
  createdAt: string;
  updatedAt: string;
  draft: ReviewDraft;
  response?: ReviewDraft;
  replyTurnId?: string;
};

// A button an agent put in its reply (docs/protocol/events.md, "Reply buttons"):
// pressing it starts a thread with the brief, sends a message to a
// thread, or opens another folder's patch panel beside this one. Exactly one
// of start, send and panel.
type ReplyButtonStart = {
  text: string;
  title?: string;
  cwd: string;
  accountId?: string;
  poolId?: string;
  model?: string;
  effort?: EffortLevel;
  permissionMode: PermissionMode;
  why?: string;
};
type ReplyButtonSend = { threadId: string; threadTitle: string; text: string };
// A web panel of another folder's patches (its id there and its title),
// shown beside the thread whose reply has the button.
type ReplyButtonPanel = { cwd: string; panelId: string; title: string };
export type ReplyButton = {
  id: string;
  title: string;
  createdAt: string;
  turnId?: string;
  start?: ReplyButtonStart;
  send?: ReplyButtonSend;
  panel?: ReplyButtonPanel;
  // A panel button's threadId is its own thread's: it can be pressed again.
  pressed?: { at: string; threadId: string };
  failed?: { at: string; error: string };
  // Made while outside content held its thread back (outside.md, "Outside
  // content"): what its press reaches is held back too.
  outside?: string;
};

// The email or direct message that woke a thread waiting for it, for the
// apps to draw (docs/protocol/hibernation.md, "The reply that woke it"):
// who sent it by name, never by address, and `app` for a chat's. `id` is the
// wake's own (KeptWait.id), which ThreadSummary.keepWaiting names.
export type MailReply = { id: string; from: string; app?: string; subject?: string; text?: string; at?: string; url?: string };

// Persisted event bodies, without the envelope.
export type EventBody =
  | { type: 'review.updated'; review: DesignReview }
  | { type: 'button.updated'; button: ReplyButton }
  // origin is set only on messages the runner sent by itself (the resume
  // after a restart).
  | { type: 'user.message'; text: string; images: ImageRef[]; videos?: ImageRef[]; origin?: MessageOrigin; notOwner?: true; wakeReason?: string; reply?: MailReply; scheduleId?: string; reviewId?: string; reviewResponse?: ReviewDraft; answers?: AskAnswer[]; editOf?: number; sentAs?: string }
  // summary: the turn's summary, written by the runner from end_turn
  // givesWay: the turn's summary, with bullet replies off: any message of
  // the turn is the reply over it, however short
  // narration: the provider sent only a summary of what the agent wrote
  // (Claude's narration blocks, normalize.ts); a later event with the
  // same itemId replaces it (docs/protocol.md, Transient events).
  // part: queued CLI part index (1, 2, …) after an earlier CLI part in this
  // runner turn finished with queued messages left to answer.
  | { type: 'assistant.text'; itemId: string; text: string; summary?: true; givesWay?: true; narration?: true; final?: true; part?: number }
  | { type: 'reasoning'; itemId: string; text: string }
  // The agent's harness saying in its reply that the login ran out (Antigravity's
  // "⚠ Third-party quota reached. ... Resets in 77h19m34s."), in place of the
  // assistant.text it streamed as: kept for debugging, never shown, as the
  // pool's note says it (docs/protocol/events.md).
  | { type: 'usage.banner'; itemId: string; text: string }
  | { type: 'tool.call'; itemId: string; name: string; kind: ToolKind; title: string; input: Record<string, unknown> }
  | {
      type: 'tool.result';
      itemId: string;
      ok: boolean;
      text: string;
      truncated: boolean;
      blobPath?: string;
      images: ImageRef[];
    }
  // One per file: a repeated path on the same itemId replaces that file's
  // diff, a new path adds one.
  // moved: it came with the thread from another runner, whose paths these
  // are: shown, but an edit of an earlier message never undoes it here.
  | { type: 'edit.diff'; itemId: string; path: string; hunks: Hunk[]; moved?: true }
  | {
      type: 'approval.requested';
      approvalId: string;
      itemId?: string;
      name: string;
      title: string;
      input: Record<string, unknown>;
      options: ApprovalOption[];
      // Why it's asking (Auto's safety check, a rule, a hook), when the CLI says.
      reason?: string;
    }
  // The agent's other calls from the same reply, waiting behind this card
  // (docs/protocol/threads.md, "Queued calls"). A later one replaces the list.
  | { type: 'approval.queued'; approvalId: string; calls: QueuedCall[] }
  | { type: 'question.requested'; approvalId: string; itemId?: string; questions: Question[] }
  // An agent's ask_secret (docs/protocol/threads.md, "Secrets"): never the value.
  | { type: 'secret.requested'; approvalId: string; itemId?: string; label: string; reason: string; placeholder?: string }
  | { type: 'approval.resolved'; approvalId: string; decision: ApprovalDecision; message?: string }
  | { type: 'plan.updated'; entries: PlanEntry[] }
  // "Plan first" (docs/protocol.md): the agent's plan, waiting for Mike,
  // and what became of it.
  | { type: 'plan.proposed'; itemId: string; text: string }
  | { type: 'plan.resolved'; itemId: string; decision: 'go' | 'revise' }
  // wokeBy: the background work that finished and started this turn (docs/protocol.md)
  | { type: 'turn.started'; turnId: string; wokeBy?: { kind: BackgroundKind; description: string }[] }
  | {
      type: 'turn.completed';
      turnId: string;
      outcome: TurnOutcome;
      durationMs: number;
      costUsd?: number; // Codex turns have none
      usage?: ClaudeTurnUsage | CodexTurnUsage | Record<string, unknown>;
      error?: string;
      errorKind?: TurnErrorKind;
      // "Not it, keep waiting" stopped it: the message (its turnId) the user
      // turned away, which no later session is told of (runner/pools.ts, handoffNote).
      turnedAway?: string;
      needs?: NeedsWho;
      asks?: OpenAsk[];
      // With needs "nothing": end_turn's suggested follow-ups.
      next?: string[];
      // "one" when the follow-ups are mutually exclusive directions to choose between; absent means "any" (multi-pick).
      nextPick?: 'one';
      // Index into `next` of the agent's recommendation when nextPick is "one".
      nextSuggested?: number;
      needsFrom?: 'tool' | 'text';
      // Review by another lab: what the reviewer found so far and what the
      // agent did about each, on the turn that answered them
      // (runner/lab-review.ts; docs/protocol/needs-you.md, "Review by another lab").
      review?: LabReviewLedger;
    }
  // The ticks on a card of asks, the whole set each time. Outside any turn.
  | { type: 'asks.ticked'; asksSeq: number; ticked: number[]; resolved?: number[] }
  // wake: a background task's notification that went into the running
  // turn, which opens a turn that's had its end_turn again (needs.ts,
  // takenEndTurn).
  // login: the thread's login ran out and it moved, is waiting for room,
  // or was told not to wait (runner/pools.ts). folder: its folder had gone,
  // so it moved to the default one (runner.ts leaveMissingFolder). Notes the
  // backend gets (sync.ts toMessageDoc), so another Mac, the phone and the
  // website can say what a thread did by itself. queuedUserInput: the note
  // recovery leaves for queued messages a restart stopped, true when any was
  // someone's own (restart.ts). startedThreadId: a follow-up on the done
  // card was started in this new thread (threads.carryOn), for the app to link.
  // reply: on the note a Codex thread gets for the message that woke it.
  // turnedAway: "Back to waiting", with the message as on turn.completed.
  | { type: 'system.note'; text: string; wake?: true; woke?: true; login?: true; folder?: true; savedMessage?: true; boxLost?: true; outside?: true; elsewhere?: true; supersededReminder?: string; queuedUserInput?: boolean; startedThreadId?: string; reply?: MailReply; turnedAway?: string }
  | { type: 'error'; message: string; loginNotice?: string }
  // A command action that ran (patches.ts): its output, truncated like a
  // tool result. Outside any turn.
  | {
      type: 'action.run';
      actionId: string;
      patch: string;
      title: string;
      command: string;
      ok: boolean;
      exitCode?: number;
      text: string;
      truncated: boolean;
      durationMs: number;
      trigger?: HookTrigger | 'worktree.setup' | 'worktree.teardown'; // set when a hook, a new worktree's setup or an archived one's teardown ran it, absent for a chip or tb run
    }
  // Mike edited the message at fromSeq (docs/protocol/threads.md, "Editing a
  // message"): fromSeq..toSeq are gone from the conversation. Outside any turn.
  | { type: 'thread.rewound'; fromSeq: number; toSeq: number; files: RewoundFiles };

// What an edit did to the files the agent had changed since the message.
// how: "checkpoint" when Claude's own file checkpoints put them back,
// "diffs" when the runner reversed the thread's edit.diff events, "none"
// when there was nothing to undo.
export type RewoundFiles = { undone: string[]; failed: { path: string; reason: string }[]; how: 'checkpoint' | 'diffs' | 'none' };

export type DeltaType = 'assistant.text.delta' | 'reasoning.delta' | 'tool.output.delta';
export type DeltaBody = { type: DeltaType; itemId: string; text: string };

type Envelope = {
  seq: number;
  ts: string;
  threadId: string;
  turnId?: string;
};

// What a finished turn needs from Mike (docs/protocol/needs-you.md, "Needs you").
export type NeedsWho = 'you' | 'nothing';
// One thing a turn needs from Mike (docs/protocol/needs-you.md, "Needs you"). With
// options it's a decision the app steps him through, the agent's pick
// (suggested, an index into options) marked; he can always write his own.
// optionNotes: with one reply, what each option does if Mike picks it, in
// the options' order ("" for none); the card draws them under the labels.
export type Ask = { action: string; where?: string; reply?: string; why?: string; options?: string[]; optionNotes?: string[]; suggested?: number; links?: AskLink[]; rule?: AskRule };
// A rule ask's change in parts (rule-cards.ts), for an app that draws it in
// a block of its own rather than as the ask's words, which say the same:
// the question, the rule line taken out and the lines put in. Each is drawn
// as plain text, never Markdown. Only the runner makes one. It goes to the
// backend too (API 150), for another Mac; the phone and the website still
// draw the words.
export type AskRule = { title: string; remove?: string[]; add?: string[] };
// Somewhere to go to do or judge an ask: a web page, or a file or folder
// on this Mac (an absolute or ~ path). The app shows each as a button.
export type AskLink = { title: string; url: string };
// Which of the open card's asks a message answers, and how, so the app
// can show the answers as answers rather than as text Mike wrote. The
// agent only ever sees the message's text.
// `rule`: the parts of a rule card the app drew in place of its words, as
// sent with the answer (threads.send), so the runner can check them against
// the proposal before the answer does anything. `extras`: the app drew more
// of the ask than its words (or parts) and buttons (a reason, a note under a
// button, a link), which a rule card has none of. Neither is stored with the message.
// `options`: the buttons it drew for the ask.
export type AskAnswer = { action: string; answer: string; options?: string[]; rule?: AskRule; extras?: true };
export type OpenAsk = Ask & { ticked?: true };

export type PersistedEvent = Envelope & EventBody;
type TransientEvent = Envelope & DeltaBody;
export type AnyEvent = PersistedEvent | TransientEvent;

export type InProgressItem = { itemId: string; type: 'assistant.text' | 'reasoning'; text: string };

// JSON-RPC error codes from docs/protocol.md.
// A message sent at a set time, once (at) or over and over (cron). See
// "Schedules" in docs/protocol.md.
export type Schedule = {
  id: string;
  title: string;
  text: string;
  at?: string;
  cron?: string;
  timezone?: string;
  whenText: string;
  threadId?: string;
  cwd?: string;
  accountId?: string;
  // A pool picks its login each run instead (docs/protocol.md, Pools).
  // Never set with accountId.
  poolId?: string;
  // With poolId only: the kind of login a pool of several kinds starts its
  // threads on, as the picker's heading had it (else the model's kind).
  provider?: Provider;
  model?: string;
  // With a named pool and model: use the rest of the pool if this model runs out.
  modelFallback?: boolean;
  effort?: EffortLevel;
  permissionMode?: PermissionMode;
  // Each thread it starts begins starred (the Starred section above the
  // Inbox). Only for one that starts a new thread each time.
  starThreads?: boolean;
  // Set by the runner when there's no permissionMode: the mode its runs start
  // with, this runner's default (runner.json's defaults.permissionMode, else
  // full). Absent for another runner's schedule, whose default isn't known
  // here. Raising a schedule's mode is checked against it (threadbear-mcp.ts,
  // scheduleModes); never stored.
  defaultMode?: PermissionMode;
  // A shell command run first, in its folder; a run whose check prints
  // nothing is skipped (schedule-check.ts).
  check?: string;
  // How long the check may take, in seconds (at most 300); absent, 60.
  checkTimeoutSecs?: number;
  // Only for one that messages the thread that booked it: the work that
  // thread started outside its CLI and is waiting on, in a few words ("the
  // YouTube upload"). The thread is under Running until then, not
  // Hibernating (docs/protocol/needs-you.md, "Wait state").
  waitingFor?: string;
  paused: boolean;
  createdAt: string;
  updatedAt: string;
  createdBy?: string;
  nextRunAt?: string;
  finishedAt?: string;
  runs: number;
  lastRun?: { at: string; outcome: 'sent' | 'skipped' | 'failed'; threadId?: string; note?: string };
  // Where it runs, once schedules live in the backend (Schedules, "Runners").
  runnerId?: string;
  runnerName?: string;
  runnerIcon?: string; // its SF Symbol (RunnerInfo.icon)
  runRequestedAt?: string;
  runRequestedAuthority?: string;
  runRequestedBy?: PermissionMode;
};

// Who sent a message when it wasn't a person or a client: the runner by
// itself (the resume after a restart), or a schedule (schedules.ts).
// How a message one thread's agent sends another starts (threadbear-mcp.ts).
// The app parses it into a card; the runner knows it isn't from Mike.
// The Done card's "Start it in a new thread" (threads.carryOn,
// docs/protocol/connection.md): the backend API that carries it to another
// runner (a `create` with `carryOn`, and phone:carryOn), its refusal when the
// row isn't on the card any more, and the longest row text a command takes.
export const CARRY_ON_API_VERSION = 166;
export const CARRY_ON_GONE = "That follow-up isn't on the card any more.";
// A follow-up's thread still on a draining runner: refused as `busy` until it
// has moved (round-two review, 21 Dec 2026), here, on a forward and from a phone.
export const CARRY_ON_MOVING = "This thread is moving to the updated runner. Try again in a moment.";
export const CARRY_ON_TEXT_MAX = 2000;

export const AGENT_MESSAGE_PREFIX = '[Sent by the agent in the thread ';
// How the `then` of a thread's own move_thread starts: the agent's note to
// itself for after the move, which the app also draws as a card.
export const MOVE_MESSAGE_PREFIX = '[Sent by the agent before moving to ';

// Written by an agent (another thread's, or this one's before a move), not
// typed by Mike, though the runner sends it with no origin.
export function sentByAgent(text: string): boolean {
  return text.startsWith(AGENT_MESSAGE_PREFIX) || text.startsWith(MOVE_MESSAGE_PREFIX);
}

export type MessageOrigin = 'runner' | 'schedule' | 'phone';

export const ErrorCode = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  badParams: -32602,
  threadNotFound: -32004,
  scheduleNotFound: -32005,
  subagentNotFound: -32006,
  projectNotFound: -32007,
  accountNotFound: -32010,
  busy: -32020,
  moved: -32030, // a draining runner has handed the thread over (Handovers)
  notShownThere: -32031, // threads.send or threads.edit with a runnerId the thread isn't on
  convexSignedOut: -32040, // the runner's Convex CLI isn't signed in ("The Convex panel")
  convexNoAccess: -32041, // its Convex login can't reach the deployment
  backgroundRunning: -32050, // threads.edit without stopBackground while background work runs
  notAllowed: -32060, // the calling thread doesn't have the access for this (A thread's own key)
  other: -32000,
} as const;

export class RpcError extends Error {
  code: number;
  data?: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

export const LIMITS = {
  toolInputString: 16 * 1024,
  toolResultText: 64 * 1024,
  previewChars: 140,
  titleChars: 60,
  defaultEventsLimit: 500,
};
