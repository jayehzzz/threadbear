import type { SpareWeek } from './spare-week.ts';
import { sameOwnerSaid } from './owner-said.ts';
import type { SharedPools } from './shared-pools.ts';
import { HELD_EXTRA } from './schedule-check.ts';
// The thread manager: owns threads, turns, the event log, approvals, idle
// release and snoozes. Providers plug in through AgentAdapter; the WebSocket
// server in rpc.ts is a thin layer over the public methods here.
import type { ReinstallStatus } from './reinstall.ts';
import { RELEASE, ownCheckout } from './release.ts';
import { Exposure } from './patch-exposure.ts';
import { mailPins } from './mail-pins.ts';
import type { StartSessionOptions, UserInput } from './adapters/types.ts';
import { INSTRUCTIONS_CLEARED, INSTRUCTIONS_REWOUND } from './instructions.ts';
import { reachable, type Reachable } from './net-probe.ts';
import type { UpstreamStatus } from './upstream.ts';
import type { SwiftChangesStatus } from './swift-changes.ts';
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import os from 'node:os';
import { rewritePictureMarkers } from './pictures.ts';
import { fitReview, keepPictureMarkers } from './reviews.ts';
import path from 'node:path';
import { ConvexKeys, type ConvexKeysOptions } from './convex-keys.ts';
import crypto from 'node:crypto';
import type {
  Account,
  ModelChoice,
  UsageWindow,
  AnyEvent,
  CliPolicy,
  CliStatus,
  DeltaBody,
  DeltaType,
  DesignReview,
  ReplyButton,
  EffortLevel,
  EventBody,
  ImageRef,
  InProgressItem,
  Ask,
  AskAnswer,
  MessageOrigin,
  ShareAccess,
  PermissionMode,
  PersistedEvent,
  Pool,
  Provider,
  ProviderInfo,
  Question,
  RunnerDefaults,
  Subagent,
  ThreadStatus,
  ThreadSummary,
  TurnOutcome,
} from './protocol.ts';
import { agentsStillWorking, ErrorCode, LIMITS, MISSING_LOGIN_PREFIX, PROTOCOL_VERSION, RpcError, sentByAgent } from './protocol.ts';
import { cliName, providerName, providersForHello } from './providers.ts';
import { unsupportedResetMessage } from './reset-hint.ts';
import { ceilingMode, leavesPlan, lowerMode, PLAN_EXIT_REFUSED, raises } from './access.ts';
import type { ArchivedBy, MailReply, ArchiveVerdict, UnarchiveVerdict, LibrarianStatus, LooseEnd, Project, Schedule } from './protocol.ts';
import type { ProjectTask } from './project-tasks-store.ts';
import { Projects } from './projects.ts';
import type { Settings } from './settings.ts';
import type {
  AgentAdapter,
  AgentSession,
  AdapterOutput,
  BackgroundTask,
  QuestionAnswer,
  SessionSink,
  SubagentUpdate,
  ToolApprovalAnswer,
  TurnResult,
} from './adapters/types.ts';
import { MODEL_LIST_REFRESH_MS, MODEL_LIST_RETRY_MS, MODEL_LIST_TIMEOUT_MS, SessionNetworkError, SessionNotFoundError, SessionUsageLimitError } from './adapters/types.ts';
import type { UseResetOutcome } from './adapters/types.ts';
import type { EventLog, HeldMail, ThreadRecord, ThreadStore, QueuedSend, SubagentRecord } from './store.ts';
import { cutOut, retiredHelper } from './store.ts';

// The presses a thread keeps for its agent to hear of (Runner.notePress).
const MAX_PRESS_NOTES = 20;
import type { Clock, TimerHandle } from './clock.ts';
import type { Logger } from './log.ts';
import { LimitRecheck } from './limit-recheck.ts';
import { threadEnv } from './restart.ts';
import { worktreeInstructions } from './worktrees.ts';
import { type AccountRegistry, type LearnedAccountInfo } from './accounts.ts';
import { refusalHoldMs, type SignInState } from './sign-in-state.ts';
import { isCodexAuthError } from './adapters/codex/normalize.ts';
import { isAgyAuthError } from './adapters/acp/agy-usage.ts';
import { decidingWindows, MIN_ROOM_PERCENT, pickAccount as pickByRoom, type UsageReading } from './usage.ts';
import { FUNDED_DETAIL } from './adapters/acp/grok-billing.ts';
import { outOfUsage } from './adapters/acp/connection.ts';
import { RUNNER_VERSION, expandHome, paths, peekRunnerJson, type Config } from './config.ts';
import { UNKNOWN_WAIT_MS, limitWhy, nextLogin, pickInPool, poolAccounts, type SpendLimitWait } from './pools.ts';
import { copyImageInto, copyVideoInto, imageRefFor, importImageInto, placeVideoPaths, type PhoneVideoInput } from './media.ts';
import { ImportQuota } from './media-quota.ts';
import { isDirectory } from './fsutil.ts';
import { commandFolders } from './tools.ts';
import { copySessionTranscript, subagentTranscriptPath } from './transcripts.ts';
import { readSubagentTranscript, SubagentTranscripts } from './adapters/claude/subagents.ts';
import { defaultOpencodeDb, OpencodeSubagentTranscripts } from './adapters/acp/opencode-subagents.ts';
import { fileContext } from './adapters/claude/normalize.ts';
import type { Models } from './models/index.ts';
import {
  formatActiveRelayMessage,
  formatAskSettledForAgent,
  formatAskSettledNote,
  formatSiblingNotesLead,
  isEligibleSiblingRecord,
  isFolderPrivate,
  LINK_BY_MESSAGE,
  linkKeys,
  matchLinkSiblings,
  matchTopicSiblings,
  MAX_KEPT_NOTES,
  MAX_SIBLING_NOTES,
  rankSiblingThreads,
  selectRelatedThreadsLead,
  tallyLinks,
  topicText,
  type OpenAskCard,
  type RelayAction,
  type RelayDeliveryOutcome,
  type SiblingCandidate,
  type SiblingStatus,
} from './cross-thread.ts';
import { LATE_CHECK_LOST, LATE_CHECK_QUEUED, LATE_NEWS_KEPT_MS, localWhen } from './wake-when.ts';
import { parseWhen } from './when.ts';
import { SERVER_NAME } from './threadbear-mcp.ts';
import { archiveFromTool, bylineFromTool, END_TURN_TOOL, endTurnRefusedUnreadNextPrompt, endTurnTaken, MAX_ASKS, needsFromText, openAskState, runsFromTool, snoozeFromTool, waitForFromTool, WakeRead } from './needs.ts';
import { dropsStream, replyTurn, turnNeeds, type ReplyEvent, type ReplyMove, type ReplyOut } from './reply-phase.ts';
import { cliHears, cliOf, cliRuntime, runningSession, STALE, type CliEvent, type CliMove } from './cli-session.ts';
import type { Needs } from './needs.ts';
import { asksForAppRestart, MAX_AGE_MS as APP_RESTART_MAX_AGE_MS } from './app-restarts.ts';
import type { ConnectorsStatus } from './connectors.ts';
import type { TrustOffThread } from './trust-off-thread.ts';
import { PatchTrust, type ClaudeLook, type ClaudeVerdict, type PatchTrustStore } from './patch-trust.ts';
import { claudeOptions, claudeSettingsWithoutCommands, type ClaudeOptions } from './claude-trust.ts';
import {
  EMPTY_PATCH_SET,
  runCommand,
  simctlScreenshot,
  type CommandOutcome,
  type PatchCache,
  type PatchSet,
  type Screenshot,
  webPage,
} from './patches.ts';
import { cutSafely } from './safe-cut.ts';
import { DRAIN_MAX_OLD_MS, DRAIN_SETTLE_MS, FOLDER_CACHE_MS, LIVE_POLL_MS, LIVE_SHARE_MS, NO_WAKE_TIME, SAVE_RETRY_MS, UNTIL_RESTART } from './runner/timings.ts';
export { DRAIN_MAX_OLD_MS, DRAIN_SETTLE_MS, LIVE_POLL_MS, LIVE_SHARE_MS, NO_WAKE_TIME, SAVE_RETRY_MS, UNTIL_RESTART };
import { CARRY_ON_BACK, CARRY_ON_MOVED, CARRY_ON_NETWORK, CARRY_ON_RESTART, CARRY_ON_SIGNED_OUT, CARRY_ON_TOKEN, SILENT_WAKE_CAP_NOTE, SILENT_WAKE_GAVE_UP_NOTE, SILENT_WAKE_MAX, SILENT_WAKE_MESSAGE, SILENT_WAKE_REASON, STOPPED_WORK_WAKES, UNREAD_SHELLS_WAKE, WROTE_INSTEAD, isCarryOn, isSilentWakeNudge, isUnreadShellsNudge, isWakeNudge, unreadShellsMessage } from './runner/carry-on.ts';
export { CARRY_ON_BACK, CARRY_ON_MOVED, CARRY_ON_NETWORK, CARRY_ON_RESTART, CARRY_ON_SIGNED_OUT, CARRY_ON_TOKEN, WROTE_INSTEAD };
import { askedLine, checkImages, checkVideos, cleanTitle, fromMike, isAutomaticInput, oneLine, scheduledMessageId, titleFrom, userMessage } from './runner/messages.ts';
export { askedLine, cleanTitle, oneLine, scheduledMessageId, titleFrom };
import { antigravityBestGroupRoom, antigravityRunsBothGroups, codexSessionMode, effortTitle, explicitModelKind, modelAccounts, modelLoginOk, modelRow, modelTitle, ModelListsPending, viewForModel, type AntigravityModelGroup } from './runner/models.ts';
import { newRuntime } from './runner/runtime.ts';
import { FolderCache } from './folder-cache.ts';
import { worktreesPart, type WorktreesPart } from './runner/worktrees.ts';
import { networkPart, type NetworkPart } from './runner/network.ts';
import { keptElsewhere, nowKept, poolsPart, type PoolsPart } from './runner/pools.ts';
import { handoversPart, type HandoversPart } from './runner/handovers.ts';
import { movesPart, type MovesPart } from './runner/moves.ts';
import { movingFreezes, movingPacked, PACKED_REFUSAL, type ThreadMoving } from './moves.ts';
import { stoppedWorkPart, type StoppedWorkPart } from './runner/stopped-work.ts';
import { projectsHostPart, type ProjectsHostPart } from './runner/projects-host.ts';
import { approvalsPart, settleDeclined, type ApprovalsPart, type SecretAnswer } from './runner/approvals.ts';
import type { RequestAnswer } from './cross-runner.ts';
import { SecretStore } from './secrets.ts';
import { reviewsPart, type ReviewsPart } from './runner/reviews.ts';
import { buttonsPart, MAX_BUTTONS, type ButtonsPart } from './runner/buttons.ts';
import { clisPart, type ClisPart } from './runner/clis.ts';
import { editingPart, type EditingPart } from './runner/editing.ts';
import { patchesPart, type PatchesPart } from './runner/patches.ts';
import { isInside, withThreadId } from './patches.ts';
import { highlightsPart, type HighlightsPart } from './runner/highlights.ts';
import { ciRunsPart, type CiRunsPart, type CiShell } from './runner/ci-runs.ts';
import { prWatchPart, type PrWatchPart } from './runner/pr-watch.ts';
import type { Looked, PrWatchState } from './pr-watch.ts';
import type { Gh } from './land-gate.ts';
import { titlesPart, type TitlesPart } from './runner/titles.ts';
import { commandsPart, type CommandsPart } from './runner/commands.ts';
import { contextUsagePart, type ContextUsageAnswer, type ContextUsagePart } from './runner/context-usage.ts';
import type { SlashCommand } from './slash-commands.ts';
import { hibernationPart, leastAuthority, type HibernationPart } from './runner/hibernation.ts';
import { NEW_WATCH, type InboxWatch } from './inbox-empty.ts';
import { newThreadsPart, type NewThreadsPart } from './runner/new-threads.ts';
import { warmStartPart, type WarmStartPart, type Spare } from './runner/warm-start.ts';
import { councilPart, type CouncilPart, type CouncilRun } from './runner/council.ts';
import { COUNCIL_PATCH, councilProgress } from './council.ts';
import { LAB_REVIEW_ROUNDS, isReviewReminder, applyAnswers, fixedSinceLastRound, labReviewPart, ledgerCard, openFindings, parseVerdict, type LabReviewPart } from './runner/lab-review.ts';
import { looseEndsPart, WAITING_TO_LAND_RECHECK_MS, type LooseEndsPart } from './runner/loose-ends.ts';
import { quietInboxPart, type QuietInboxPart } from './runner/quiet-inbox.ts';
import { earlierAnswer, GUESS_CATCH_UP_MS, inboxGuessPart, turnVisualOrPinWhy, unseenAnswerWhy, type InboxGuessPart } from './runner/inbox-guess.ts';
import { nestedPart, senderPrefix, type NestedPart } from './runner/nested.ts';
import { FAR_REPORT } from './far-reports.ts';
import { ceilingPart, type CeilingPart } from './runner/ceiling.ts';
import { HELD_MAIL_MAX, mailPart, splitNotice, type MailPart } from './runner/mail.ts';
import { heldMode, modeNewsLine, OUTSIDE_LIFTED_BY_MODE, outsidePart, type OutsidePart } from './runner/outside.ts';
import { coldCompactPart, compactionResult, type ColdCompactPart, type Precompact } from './runner/cold-compact.ts';
import { COPIED_REFUSAL, neutraliseCopied, realCopy } from './real-copy.ts';
import type { YearTokenAnswer, YearTokenParams } from './year-token-maker.ts';
import { placeBucket, placeOf, type PlaceEvent } from './place.ts';
import { reachedApi } from './net-wait.ts';
import { allowed as waitMoveAllowed, waitStateOf, type WaitState } from './wait-state.ts';
import { archivedNote, hibernatedNote, scheduledNote, shortWhen, unarchivedNote, unscheduledNote, wokenNote } from './place-notes.ts';
import { mainCheckoutPath, VAULT_VIEW_ACTIVE_MS, type RuleProposalNote, type VaultBrief } from './memory-vault.ts';
import { unliteral, partialNote, pickButton, ruleAsks, ruleAskSettled, ruleBinding, ruleBindingHolds, ruleCarded, ruleNewsLine, rulePick, sameAsk, settleRuleAsk, unclearNote, type AskViews, type RuleAsk, type RuleProposalHost } from './rule-cards.ts';

export type Notification =
  | { method: 'thread.updated'; params: { thread: ThreadSummary } }
  | { method: 'thread.event'; params: { threadId: string; event: AnyEvent } }
  // `movedTo`: it goes on as that one, on Cloud (cloud-starts.ts).
  | { method: 'thread.deleted'; params: { threadId: string; movedTo?: string } }
  | { method: 'cloudRunner.changed'; params: { state: import('./cloud-runner.ts').CloudRunnerState } }
  | { method: 'accounts.updated'; params: { accounts: Account[] } }
  | { method: 'pools.updated'; params: { pools: Pool[] } }
  | { method: 'runner.notice'; params: { level: 'info' | 'warning' | 'error'; message: string } }
  | { method: 'schedules.updated'; params: { schedules: Schedule[] } }
  // Other runners' threads, from the backend (thread-index.ts, step 6 part 2).
  | { method: 'remoteThreads.updated'; params: import('./thread-index.ts').RemoteThreads }
  | { method: 'clis.updated'; params: { clis: CliStatus[] } }
  | { method: 'settings.updated'; params: { settings: Settings } }
  | { method: 'starredModels.updated'; params: { models: string[] | null; rev?: number; synced: boolean } }
  | { method: 'userPrefs.updated'; params: import('./sync.ts').UserPrefsEnvelope }
  | { method: 'instructions.updated'; params: { instructions: import('./instructions.ts').StandingInstructions } }
  | { method: 'runner.updates'; params: { updates: RunnerUpdates } }
  | { method: 'projects.updated'; params: { projects: Project[] } }
  | { method: 'tasks.updated'; params: { projectId: string; tasks: ProjectTask[] } }
  | { method: 'librarian.updated'; params: { librarian: LibrarianStatus } }
  | { method: 'connectors.updated'; params: { connectors: ConnectorsStatus } }
  | { method: 'artifacts.dataChanged'; params: { path: string } }
  | { method: 'artifacts.accessRequests'; params: { requests: import('./sync.ts').ArtifactAccessRequest[] } }
  | { method: 'artifacts.visibilityChanged'; params: { slug: string; visibility: 'public' | 'private' } }
  | { method: 'artifacts.updated'; params: { pages: import('./live-pages-store.ts').LivePage[] } }
  | { method: 'quilt.updated'; params: import('./quilt.ts').QuiltAnswer }
  | { method: 'recipes.updated'; params: Record<string, never> }
  | { method: 'memoryVault.updated'; params: Record<string, never> }
  | { method: 'plugins.updated'; params: import('./agent-plugins.ts').PluginsListResponse }
  // Only from a draining runner, to the primary (handover.ts).
  | { method: 'drain.handedOver'; params: { threadId: string } }
  | { method: 'drain.usage'; params: { accountId: string; reading: UsageReading } };

// hello's `updates` and runner.updates (docs/protocol/updates.md, "Runner updates").
export type RunnerUpdates = {
  state: 'off' | 'idle' | 'checking' | 'building' | 'waiting' | 'failed';
  commit?: string;
  subject?: string;
  reason?: string;
  // idle while main's build waits for a check host (update.ts).
  hostWait?: { since: string; until: string; hosts: string[] };
  oldRunners: { version: string; threads: string[] }[];
  launcherChanged?: true;
  launcherReason?: string;
  // The checkout this runner follows (install-runner.sh's), and what's
  // being done about launcherChanged (reinstall.ts).
  checkout?: string;
  reinstall?: ReinstallStatus;
  // Its reinstall stages for the next login rather than stopping everything
  // (from 15 Nov 2026).
  launcherStages?: true;
  // Mike's releases, for a fork (upstream.ts); left out while off.
  upstream?: UpstreamStatus;
  tour?: import('./whats-new-tour.ts').ReleaseTour;
  // This machine isn't following GitHub's main properly (follow-origin.ts).
  followProblem?: string;
  webRuntimeProblem?: string;
  // Behind, with nothing to do yet (waiting on cef-rs): the panel only.
  webRuntimeNote?: string;
  // The other runners that say that of themselves, on the main Mac's runner.
  behindRunners?: { name: string; problem: string }[];
  // Someone's own changes to the old Swift app not yet rebuilt in the GPUI
  // one (swift-changes.ts); left out while there are none.
  swiftChanges?: SwiftChangesStatus;
};

// What the librarian (librarian.ts) hears about threads: a turn that ended,
// and a folder move.
export type ThreadActivity =
  | { kind: 'turn.start'; threadId: string }
  // Mike wrote in it (cross-thread sharing: asks his words settle on other
  // threads' cards, cross-thread.ts).
  | { kind: 'owner-message'; threadId: string }
  // A turn its CLI opened by itself (after a background job) completed: it
  // may have left a card, and gets no turn.end.
  | { kind: 'card'; threadId: string }
  // Any completed turn (its CLI's own too) in a thread another is waiting
  // on for something in particular, for the librarian to judge (met).
  | { kind: 'waited-on'; threadId: string }
  | { kind: 'turn.end'; threadId: string; outcome: TurnOutcome; edited: string[]; workedIn?: string[] }
  | { kind: 'moved'; threadId: string; from: string; to: string };

// The seams to D's and E's modules (usage.ts, updates/), as far as the
// runner uses them. They're structural so tests can pass small fakes.

// D's UsageStore, as the runner uses it: a session's `limits` output goes
// to record().
export type UsageSink = {
  record(accountId: string, reading: UsageReading): void;
  // When a live timed block expires, if still active (UsageStore.blockedUntil).
  blockedUntil?(accountId: string): number | undefined;
  sharedSpendRetryAt?(accountId: string): number | undefined;
  // Whether that block is a Claude spend limit's (UsageStore.spendLimitHeld).
  spendLimitHeld?(accountId: string): boolean;
  // Fired when what it knows changes enough to tell clients (UsageStore's
  // onChange). The runner then sends accounts.updated through its throttle.
  onChange?(fn: (accountIds: string[]) => void): () => void;
};

// E's CliUpdates, as the runner and rpc.ts use it.
export type CliControl = {
  list(): CliStatus[];
  check(p?: Provider): CliStatus[];
  update(p: Provider, o?: { version?: string; force?: boolean }): CliStatus[];
  setPolicy(p: Provider, policy: CliPolicy): CliStatus[];
  onChange(fn: (clis: CliStatus[]) => void): () => void;
  // Whether a session on `version` got going (its CLI reported a version)
  // or died before it did, for the "failed to start twice" warning.
  sessionStarted?(p: Provider, version: string | undefined, ok: boolean): void;
};

// What E's CliUpdates calls back into (its constructor's `hooks`).
export type CliHooks = {
  restartPending(): boolean;
  releaseIdle(p: Provider, keepVersion: string): void;
  versionsInUse(p: Provider): { version: string; threadIds: string[] }[];
  codexBinariesInUse(): string[];
};

// usage.ts's pickAccount: the account a thread made without one starts on.
export type AccountPicker = (accounts: Account[], lastUsedId: string | undefined) => string | undefined;

// AccountRegistry, plus the onChange D adds (fired when a rescan finds a
// different list).
export type AccountSource = Pick<AccountRegistry, 'list' | 'get' | 'learn'> & { onChange?(fn: () => void): () => void };
export type SignInSink = Pick<SignInState, 'noteRefused' | 'noteWorked' | 'onChange'> & Partial<Pick<SignInState, 'checkNow'>>;

// The Codex adapter reports the binaries its live processes run, so E only
// deletes version folders nothing uses. Not on AgentAdapter, since only
// Codex has it.
export type BinaryReporter = { binariesInUse?(): string[] };

// main: the card is for the agent's own tool call, so its CLI waits on it
// and reads nothing else until it's answered. A background subagent's card
// (no tool call of the agent's to point at) holds up only that subagent.
export type PendingApproval =
  // plan: the "Plan first" plan (its itemId) this approval is Claude's ExitPlanMode for.
  // macOnly: its whole input doesn't fit what the phone or another Mac's
  // view shows (tools.ts, remoteCardShowsAll), so only an allow from a
  // client that shows it all counts.
  // title: what it's asking, for telling the agent about a subagent's.
  // itemId and queued: the agent's call and the calls waiting behind it
  // on the same card (docs/protocol/threads.md, "Queued calls"), by itemId.
  // holdOnly: Full would have let it through only as Mike's own pick was
  // Full, the hold alone asking it.
  // holdPass: the tool it's for, on a card only outside content's hold asked
  // (ToolApprovalRequest.outsideHold): Mike's Allow lets that call's own card
  // through too (runner/outside.ts, holdPass).
  | { approvalId: string; kind: 'tool'; main: boolean; title?: string; plan?: string; macOnly?: boolean; itemId?: string; queued?: Set<string>; fullAllows?: boolean; holdOnly?: true; outsideHold?: true; holdPass?: string; resolve: (a: ToolApprovalAnswer) => void }
  | { approvalId: string; kind: 'question'; main: boolean; title?: string; questions: Question[]; resolve: (a: QuestionAnswer) => void }
  // An agent's ask_secret (docs/protocol/threads.md, "Secrets"). The value never
  // passes through here: secrets.answer writes the file and hands this the
  // paths.
  | { approvalId: string; kind: 'secret'; main: boolean; resolve: (a: SecretAnswer) => void }
  // create_thread asking for a thread on another runner (cross-runner.ts).
  // check reads the backend's answer, which is the only one it believes.
  | { approvalId: string; kind: 'request'; main: boolean; start: { phase: 'waiting' } | { phase: 'authorized'; claims: ReadonlySet<string> }; expiresAt: number; check: () => Promise<RequestAnswer>; resolve: (a: RequestAnswer) => void };

export type Turn = {
  turnId: string;
  // Retained only for a retry of this same turn on a missing session.
  persistentOnce?: true;
  // Links its agent's replies have already counted (tallyLinks).
  linksTallied?: Set<string>;
  startedAt: number;
  interruptRequested: boolean;
  // A slash command the runner answered itself (runner/commands.ts): no
  // CLI turn, and settings it changed apply from the next one.
  local?: boolean;
  // The card such a turn ends with, when the runner has one of its own to
  // give (a council's answer, runner/council.ts): with no agent in the
  // turn there is no end_turn to read it from.
  localCard?: Needs;
  // Started by a slash command the CLI runs. Its output (/cost's table,
  // /model's usage line) isn't a reply asking anything: without an
  // end_turn the turn leaves no card.
  command?: boolean;
  // A compaction or clear cannot schedule another compaction on this context.
  skipIdleCompaction?: boolean;
  // Only the runner's own /compact can carry a quiet result forward.
  idleCompaction?: true;
  // A compaction, review or clear: the CLI can't take words into it, so
  // they wait for the next turn. A skill's turn is an ordinary one.
  noSteer?: boolean;
  // A compaction sent ahead of the turn's message, which waits for it
  // (runner/cold-compact.ts).
  precompact?: Precompact;
  // The notice its message carried (noticeFor), told again to a fresh
  // session put in for one that couldn't be found (onExited), and the id
  // of the input that carried it, so only that input going unread brings
  // the notice back (saveInterruptedMessages).
  notice?: string;
  noticeCarrier?: string;
  // The emails its message carried (heldMailFor), told again to a fresh
  // session as the notice is, and put back on the record if that input
  // goes unread.
  mail?: HeldMail[];
  mailCarrier?: string;
  // Opened by the runner for work the CLI started itself (a background
  // shell or async subagent finished, or a background subagent asked for
  // approval). There's no user.message.
  auto?: boolean;
  // Shell jobs the CLI started during this turn, by id, so one it ends
  // without end_turn to wait for them stays unfinished (awaitedShells).
  shellsStarted?: Set<string>;
  // Rules its agent proposed with propose_rule, for the card it ends with
  // (rule-cards.ts). Only here: a turn that doesn't complete leaves them in
  // Librarian alone.
  ruleProposals?: RuleProposalNote[];
  // Snapshot of shellsStarted at each own end_turn call, by itemId, so an
  // accepted result still clears pre-call shells even if steer() cleared
  // endTurnCall before the result arrived (Codex's review, round 3).
  endTurnShells?: Map<string, Set<string>>;
  // Calls Mike allowed on a card outside content's hold put up, by itemId,
  // with the tool's name, till their results come (runner/outside.ts,
  // holdPass).
  holdPasses?: Map<string, string>;
  // A message in it was more than the runner carrying an earlier turn on
  // (isCarryOn): new work, from Mike, a schedule, another thread or the
  // runner's own reports (settleInstructionsNews).
  newWork?: true;
  // "Not it, keep waiting" is stopping it (runner/mail.ts, keepWaiting):
  // however it ends, nothing it said counts (endPutBack).
  putBack?: true;
  // Its message was held for a compaction and never went to the CLI
  // (runner/cold-compact.ts, keepHeldMessage).
  neverSent?: true;
  // It's about the email or message that woke the thread (KeptWait.id): the
  // turn that opened with it, or the runner carrying that one on.
  replyWake?: string;
  // A message in it was Mike's own: he's at the thread, so a check it does
  // or leaves owed needs no mark to tell him (completeTurn).
  byMike?: true;
  // Threads (short ids) that messaged it in this turn, other than ones it
  // started (their reports aren't news of its own work): end_turn's note on
  // archiving and the guard on it (completeTurn, threadMessages).
  fromThreads?: Set<string>;
  // One in it lifted outside content's hold (QueuedSend.byOwner): emails
  // kept for the thread may go with it (runner/outside.ts, mailMayGo).
  byOwner?: true;
  // Its first message carried outside content (QueuedSend.outside), for a
  // fresh session told it again (onExited).
  outside?: string;
  // Set whenever this turn started or became held back by outside content,
  // kept even if Mike lifts the hold mid-turn so a waited-on thread's finish
  // reply never loses its outside marker.
  hadOutside?: string;
  // Already reminded this non-Mike wake turn about pending carry-on items.
  nextReminded?: true;
  // It did the check a wake gave the thread (runner/hibernation.ts,
  // wakeToCheck), so how it ends says whether Mike is needed (completeTurn).
  wakeCheck?: true;
  cliStarted?: boolean; // the CLI is running a turn for it (not just an approval)
  // Evidence that this CLI-opened turn woke from a finished background job
  // (wokeBy, a cliTurn completion note, or withdrawing an unread-shells nudge).
  wokeFromJob?: boolean;
  // Accepted non-empty own assistant text emitted in this turn (preserved even
  // if a trailing whitespace-only block overwrites lastText).
  sawText?: boolean;
  // Started by the runner's one-time nudge for a wordless background wake.
  silentWakeNudge?: boolean;
  // Mike denied a main-turn approval card in this turn (do not auto-nudge after a denial).
  deniedApproval?: boolean;
  // A turn the CLI opened by itself while it was being released, ended
  // with it: not a Stop, so a wait for the network stays (net-wait.ts).
  released?: boolean;
  interruptTimer?: TimerHandle;
  // Ids of the messages the CLI has yet to answer for this turn: the one
  // that started it (none for a turn the CLI started itself), then any
  // sent while it ran, which go straight into the CLI. The turn ends when
  // the CLI has answered them all.
  messages: string[];
  modelOutput?: boolean;
  dispatched?: boolean;
  recoveredMessages?: number[];
  recoveryInput?: string;
  inputs?: Map<string, number>;
  // Each input's ceiling (runner/ceiling.ts), so one queued again after an
  // interrupted delivery keeps it.
  ceilings?: Map<string, PermissionMode>;
  // The lowest ceiling of the saved stopped messages an input brought with
  // it (withInterruptedMessages), kept apart from the input's own.
  mergedCeilings?: Map<string, PermissionMode>;
  // Started by new work from Mike or a Full sender, with nothing below
  // Full joining it since (noteTurnCeiling)...
  freshWork?: boolean;
  // ...and that work sent to its agent: its end, once the model has
  // started on it, ends carryCeiling too (runner/ceiling.ts, carryOnCeiling).
  clearsCarry?: boolean;
  // A slash command that only tends the session (/compact, /status).
  housekeeping?: boolean;
  // Mike raised the thread to Full while it ran, and then (fullSeen) its
  // model went on with the CLI at Full: its end ends carryCeiling too
  // (runner/ceiling.ts, raiseEndsCarry).
  raisedFull?: true;
  fullSeen?: true;
  deliveryKnown?: boolean;
  startedMessages?: Set<string>;
  cancelledMessages?: Set<string>;
  requeuedMessages?: Set<string>;
  foreignOutput?: boolean;
  // The most access the CLI has had in this turn (accessOf): a Codex turn
  // keeps the mode it started with when the thread is lowered mid-turn.
  access?: PermissionMode;
  // Files the turn edited, wrote or proposed to (edit.diff paths, Write
  // and Edit calls, denied ones too), for hooks that run only after a
  // change to certain files. Never trusted from: see 'wrote'.
  edited: Set<string>;
  // Folders its shell commands worked in (commandFolders), so the
  // librarian knows the repo a thread in a catch-all folder works on.
  workedIn?: Set<string>;
  // The reply phase, from endTurn to finalTexts: written only by
  // reply-phase.ts's replyTurn (Runner.reply), which says how they move.
  // The agent's own end_turn input and last text, for what the turn needs
  // from Mike (needs.ts). Never a sub-agent's.
  endTurn?: Record<string, unknown>;
  // The least access the thread had at any end_turn call this turn, for a
  // waitFor's `by` (hibernation.ts, mayHear): raised between the call and
  // the turn's end, it still asked with what it had (Codex's review of the
  // Daybreak fix, 12 Nov 2026).
  endTurnBy?: { mode: PermissionMode };
  // Where each thread an end_turn's waitFor waits on for something in
  // particular was as the call came in, by that call's waitFor list
  // (hibernation.ts, noteWaitSeqs): only what it says after counts.
  waitSeqs?: WeakMap<object, Map<string, number>>;
  // What endTurn was before the latest call, until that call's result says
  // whether it replaced it (a repeat doesn't).
  endTurnBefore?: Record<string, unknown>;
  // An end_turn of either form was taken (endTurnTaken): ended is only the
  // one-reply form's, and Codex's bullets form says "Noted. Now write".
  tookEndTurn?: boolean;
  lastText?: string;
  // The agent's latest end_turn call, and whether one was accepted since
  // Mike last wrote. Text after that is dropped: end_turn has already told
  // it to stop, yet an agent repeated its last line under it as a second
  // message (28 Oct 2026).
  endTurnCall?: string;
  // Its end_turn's summary is in the events as the turn's reply.
  summarized?: boolean;
  ended?: boolean;
  // The itemId of the agent's latest text when that was only a summary
  // (assistant.text with narration: a Claude narration block). The first
  // text after an accepted end_turn is then the real message, which
  // end_turn asked for (needs.ts, NARRATION_ONLY): it's kept, not dropped,
  // and takes the summary's itemId so it replaces it.
  narrationItem?: string;
  // The accepted end_turn brought bullets with no message since the last
  // step, and asked whether they stand for one not yet written (needs.ts,
  // BULLETS_ONLY): the first own text after it is that message, kept
  // rather than dropped (30 Oct 2026, thread 2a0a9c2c), when it says more
  // than the bullets, as the app takes it as the reply only then
  // (TranscriptReducer, reply(of:)): a "Done." under them is still a
  // repeat. The bullets' length, while it's owed.
  owedReply?: number;
  // One reply (docs/protocol/needs-you.md, "One reply"): the accepted end_turn said
  // the reply comes next, so the agent's text after it is kept, streamed
  // and marked `final`, the turn's reply. headline: end_turn gave one, and
  // it's the preview. replyNeeds: the reply ended in a "What I need from
  // you" section, which came off it and stands in for an end_turn with no
  // asks or follow-ups (needs.ts, splitReplySection).
  replyAfter?: boolean;
  headline?: boolean;
  replyNeeds?: Needs;
  // The Stop hook sent this turn back to call end_turn, so what it already
  // wrote is the reply (threadbear-mcp.ts, needs.ts oneReplyAlreadyWritten).
  endTurnNudged?: boolean;
  // ...or back for a card its reply asked for, after an end_turn it took:
  // the next end_turn is that card, not a repeat (needs.ts, REPLY_ASKS).
  cardReopened?: boolean;
  // The reply a one-reply turn wrote after its last end_turn (the texts
  // marked final, by item: a reply can come as several blocks), written
  // again under a reopened turn's card once it's taken (onOutput).
  finalTexts?: Map<string, string>;
  // ...for a reply that links files that aren't there (needs.ts,
  // missingLinksNudge): that end_turn asks for a whole new reply, which the
  // apps show in the first one's place, as they do after any later card.
  replyRewrite?: boolean;
  // An ACP end_turn was refused for a queued user message (nextPrompt):
  // closing yield text, thinking and deltas are dropped until rollover.
  yielding?: boolean;
  // Whether the agent has read a background task's notification that came
  // into the turn (needs.ts, WakeRead).
  wake?: WakeRead;
  // Event seq where an earlier CLI part of this turn ended with queued
  // messages still to answer: MCP's end_turn checks only events after this so
  // the earlier part's end_turn cannot trigger ALREADY_ENDED for the next.
  replyResetSeq?: number;
  // Queued CLI part index within this runner turn (incremented at each
  // queued-part rollover, stamped onto assistant.text as `part` when > 0 so
  // reducers split Part 1 and Part 2 cleanly without guessing).
  part?: number;
};

export type TurnHold = 'save' | 'setup' | 'broken' | 'token' | 'handover' | 'cloud';

export type Runtime = {
  // On its way to another runner (runner/moves.ts): no turn starts.
  moving?: ThreadMoving;
  // Box mode (runner/moves.ts holdTurns): no turn starts while any of these
  // holds it: 'save', a box's thread saved to sleep or be archived, until
  // the backend says it may run again (box-save.ts SaveHold); 'broken', a
  // box that can't use its folder (box-mode.ts, degraded);
  // the box is resumed or sent something; 'setup', a restored worktree's
  // setup still running; 'token', its cloud token refused, until a newer
  // one comes (holdForToken). Not box mode's: 'cloud', waiting to start on
  // the owner's cloud runner (cloud-starts.ts). Messages wait in the queue
  // meanwhile.
  holds?: Set<TurnHold>;
  // kickQueue couldn't start what's at the front of the queue (a receipt or
  // the turn's first event couldn't be written): only queueRetry tries it
  // again, so the thread isn't "starting" (queueStarts). Cleared only as
  // the next turn opens (startTurn), so a nested kickQueue's failure, set
  // after that, stays; and removing the failed message without a kick
  // (unqueue, dropScheduled) leaves it set, keeping the thread in the Inbox
  // (OpenCode's review, 1 Dec 2026).
  queueFailed?: true;
  // Already sent the failed-start notice for the current outage, so periodic
  // retries do not spam notices or Sentry.
  queueNoticed?: true;
  // Retries a queue whose start failed (retryQueueSoon) so a transient write
  // failure like ENOSPC recovers on its own without manual resends.
  queueRetry?: TimerHandle;
  // A restored worktree's setup running (setUpRestored): a writer a
  // stopping save waits for.
  restoreSetup?: Promise<void>;
  session?: AgentSession;
  // Silent-wake nudges sent since the last non-runner message (capped at
  // SILENT_WAKE_MAX, separate from stoppedWorkWakes), and whether the last
  // nudge itself came back wordless (so follow-up empty wakes do not loop).
  silentWakeNudges?: number;
  silentWakeGaveUp?: boolean;
  // A CLI started ahead of this new thread (runner/warm-start.ts), until
  // its first start takes it or finds it doesn't fit.
  spare?: Spare;
  generation: number;
  closing?: Promise<void>;
  // The last message that started or joined a turn here (net-wait's
  // turnStarted): a network carry-on never seen to is one no turn ran for.
  netStartedTurn?: string;
  releasedGen?: number; // generation of the session being released on purpose
  resumed: boolean; // the live session was started with resume
  retriedFresh: boolean;
  // News of the standing instructions went out in this turn (settleInstructionsNews).
  instructionsNewsSent?: boolean;
  // What the record said the session had of the vault before the last fresh
  // brief, for a fresh start that turns out to resume the old session
  // ("Session ID already in use", onExited).
  vaultBeforeFresh?: { told?: string[]; views?: string[]; newsAt?: number; inFlight?: true };
  // Where the live session's transcript was carried from, if it moved
  // folder; used only if resuming the copy fails.
  carried?: ThreadRecord['handoff'];
  // The provider the live CLI runs, which a move to another provider
  // changes on the record before this CLI has gone.
  sessionProvider?: Provider;
  // The login the live CLI runs on. Changing a thread's login (update, a
  // move) sets the record's at once while this CLI finishes its turn, so
  // a reading it gives is that login's, not the record's new one.
  sessionAccountId?: string;
  sessionModel?: string; // reported by this CLI, even if its account has no known default
  codexStartModel?: string; // requested at boot, before the CLI reports its resolved id
  codexSessionId?: string; // tracks the current CLI's session across a local /clear
  startingCodexHandoff?: ThreadRecord['handoff']; // kept until Codex accepts its input
  // The thread's model as its latest turn's prompt went to the CLI (deliver),
  // after any move beforeTurn made: a change after that applies from the
  // next turn, so a limit that turn hits is this model's.
  ranWith?: { model?: string };
  // The `agy` group a wait on this thread's own login was worked out
  // for (waitForOwnLogin): that group's hold ending shortens it, whatever
  // model the thread shows now.
  waitGroup?: string;
  // Logins refused as signed out during this thread's current failover chain,
  // preventing bounce loops even when SignInState isn't wired up.
  authRefused?: Set<string>;
  deleted?: boolean; // anything the old CLI still reports is dropped
  // Deleted by Mike or an agent (delete()), not let go to another runner
  // (letGo sets deleted too): only then is a worktree still being set up
  // removed when its setup ends.
  trashed?: boolean;
  turn?: Turn;
  // The links in its latest user message as typed or sent, before the
  // runner puts anything in front of it (same-link matching, cross-thread.ts).
  // In memory only: a restart before the first send just skips the match.
  typedLinks?: string[];
  // The start of its latest user message when the user wrote it, kept the
  // same way (same-topic matching, cross-thread.ts).
  typedText?: string;
  // When the live CLI last said anything, and whether it looks frozen
  // (frozen-cli.ts): the check's clock, and what an interrupt has to know.
  lastOutputAt?: number;
  frozen?: boolean;
  tasks: BackgroundTask[]; // background work the live CLI is running
  // The version of the CLI running the live session, from its cliVersion
  // output (Codex reports it; Claude doesn't yet).
  cliVersion?: string;
  // A CLI update came in while this session ran on the old version: it's
  // released the next time it's idle (no turn, approval, queued message,
  // background work or wake grace), and the next message resumes on the
  // new one. Background work is never stopped for it.
  versionMove?: boolean;
  // The live Claude session started without the folder's own Claude Code
  // settings, as they run commands that aren't trusted: the hash it
  // skipped (claude-trust.ts). `claudeNoted` is the last one said in the
  // thread, so a session restart doesn't say it again.
  claudeSkipped?: string;
  // True when `claudeSkipped` was a silent container skip (no note emitted).
  claudeSkippedSilent?: boolean;
  // A look at the folder's Claude Code settings on the trust worker for the
  // message at the front of the queue, before it starts a turn on the live
  // CLI (kickQueue). Taken before the turn exists, so the CLI's own turns
  // meanwhile (a background task waking it) go as they always did. `looks`
  // or `failed` once it's done; used only straight away, else dropped.
  // `front`, `cwd` and `grants`: the message, folder and kind it was for;
  // a look for anything else is dropped and taken again.
  preLook?: { token: object; front: string; cwd: string; grants: boolean; looks?: ClaudeLook[]; failed?: string };
  // Started in Full with the folder's settings, which hold permission
  // rules not trusted for a thread that asks first (StartSessionOptions.heldGrants).
  claudeHeldGrants?: boolean;
  claudeNoted?: string;
  // The last patch said to make every edit ask (noteEditsAsk), so it's said once.
  editsAskNoted?: string;
  // The installed version when the live session was started (what E says
  // new sessions start on), and whether it has got going since.
  startVersion?: string;
  started?: boolean;
  // Archived here while its CLI was live: archived in the CLI's own app
  // once that CLI has exited, so a second process never touches the thread
  // while the live one still has it loaded.
  archivePending?: boolean;
  // Its last save failed and it's waiting to be tried again (flush), and
  // whether nothing has changed since, so the retry tells nobody.
  saveFailed?: boolean;
  saveRetry?: boolean;
  // The archived thread's worktree cleanup while it runs: a handover waits
  // for it before saving the record, or its result is lost (THREADBEAR-16).
  cleaning?: Promise<void>;
  // A new thread's worktree being made and set up (prepareWorktree): a
  // turn started meanwhile (Stop, then a new message) waits for it, or its
  // CLI would start in the main checkout or before the setup is done; an
  // archive's or a delete's cleanup waits too, rather than remove the
  // folder from under the setup.
  preparing?: Promise<void>;
  // Background work that ended and whose result the CLI hasn't started a
  // turn to read yet. Shown as `finished` in the summary's background list
  // while wakeTimer runs; cleared when that turn starts or the grace ends.
  finished: BackgroundTask[];
  // Set when background work finished with no turn running: the CLI is
  // about to start a turn of its own to look at the result, and until it
  // does (or WAKE_GRACE_MS passes) the thread isn't idle.
  wakeTimer?: TimerHandle;
  // Background work finished while a turn was running. If the model was
  // already writing its last message, the CLI holds the notification and
  // starts a turn of its own after the result, so the wake grace starts
  // when the turn ends.
  taskEndedInTurn?: boolean;
  // Set when an intervening turn on a thread with pendingReview is stopped
  // (interrupted) so Stop never immediately restarts the thread with deferred
  // review findings, and later reconcileWaits passes respect the stop until
  // another turn starts or Mike writes.
  reviewPausedByStop?: boolean;
  // Shell jobs the last turn started and then ended without end_turn, on a
  // CLI that wakes when they end: the agent is waiting on them mid-work
  // (OpenCode's "end your response; you will be resumed"), so the thread
  // isn't Mike's yet while one runs or its result is about to be read.
  // A turn that took end_turn leaves none: a shell after its card is often
  // a dev server or a watcher for Mike (agentsStillWorking). Each stays
  // until it's read: a wake turn opening drops the ended ones, and so does
  // a wake grace running out with no turn going (pruneAwaited).
  awaitedShells?: string[];
  // A done card that would have finished the thread (markFinished, then
  // the quiet-inbox and inbox-guess steps) but for background work that
  // ended during or just before its turn: the turn the CLI may open to read
  // that result. Mid-turn the CLI usually folds the result into the turn
  // it's in and opens none, so once the wake grace passes with no turn
  // (or the CLI exits) it finishes after all (settlePendingFinish).
  finishPending?: { seq: number; turnId: string; lastText?: string; next: string[]; outside?: string; owed?: { turnId: string; seq?: number; reply?: string; outside?: string } };
  activeAt: number; // last turn start or end, for picking which CLI to release
  approvals: Map<string, PendingApproval>;
  // Calls the card reviewer is deciding on (runner/card-review.ts), which
  // have no card yet: Stop, the turn ending or Mike writing settles them as
  // it would a card. `main`: the agent's own call, not a subagent's.
  // `stale`: a subagent's, which Mike wrote during: its verdict was made
  // without his message, so it goes to him as a card.
  reviews?: Map<string, { main: boolean; fullAllows?: boolean; cancel: (a: ToolApprovalAnswer) => void; stale?: boolean; agentRaised?: boolean }>;
  idleTimer?: TimerHandle;
  releaseWhenIdle: boolean;
  inProgress: Map<string, InProgressItem>;
  pendingDeltas: Map<string, { type: DeltaType; text: string }>;
  deltaTimer?: TimerHandle;
  // When deltas last went out (flushDeltas), for addDelta's leading edge.
  deltaSentAt?: number;
  // What the folder's patches give the thread (patches.ts). Read again in
  // the background when the folder changes or PATCHES_TTL_MS has passed,
  // and a new summary goes out if anything differs, so a `convex dev` that
  // has just written .env.local, or a patch file the agent has just
  // written, shows up within seconds. Until the first read finishes the
  // built-in panels stand in.
  // `base` is the set as the files give it; `set` is that with live state
  // applied (applyLive), which is what the app sees. `live`: base has any.
  // `pressed`: each panel button's panel a press put in `set`, by the
  // `presses` count then, so a read that started before it keeps it.
  patches?: { cwd: string; key: string; at: number; base: PatchSet; set: PatchSet; refreshing: boolean; again?: boolean; read?: Promise<void>; loaded: boolean; live?: boolean; presses?: number; pressed?: Map<string, number> };
  runningActions?: Set<string>;
  // A threads.land approval card is open for this thread (requestLand).
  landApprovalPending?: boolean;
  // Exposure window while this thread's CLI runs below Full access (main-vouch.ts).
  restrictedWindow?: () => void;
  // Turns in a row that a hook's message started, per hook. A hook that
  // keeps failing stops being told to the agent after HOOK_TELL_LIMIT, so
  // two can't go round for ever; a message from anyone else resets it.
  hookTurns?: Map<string, number>;
  // Plugins' after-turn checks waiting for a press, by id (pluginChecks).
  waitingChecks?: ReadonlyMap<string, import('./plugin-panels.ts').PluginCheck>;
  // How often it's gone back to an earlier message: a check queued before that isn't run.
  rewinds?: number;
  // Turn-end hooks still running; a draining runner waits for them, since
  // one may tell the agent something and start a turn.
  hooksRunning?: number;
  // A show_panel call waiting to hear the app has shown its request
  // (threads.panelShown), for at most PANEL_ACK_WAIT_MS.
  panelWaiter?: { id: string; resolve: (shown: boolean) => void; timer: TimerHandle };
  // An edit of an earlier message is under way (editMessage): nothing
  // starts a turn until it has, and messages sent meanwhile wait.
  editing?: boolean;
  // Called when the running turn ends (endTurn), for an edit waiting on it.
  turnEndWaiters?: (() => void)[];
  // The done card's loose-ends check (runner/loose-ends.ts): which run is
  // the latest, so an older one finishing late is dropped, and when it began.
  looseEndsRun?: number;
  looseEndsAt?: number;
  // The wait state its last summary said (wait-state.ts), so a move the
  // table doesn't list is logged.
  waitState?: WaitState;
  // The work of its own its last summary said a schedule watches (Runner.workKey).
  workKey?: string;
  // A loose-ends check is running: opening the thread doesn't start another.
  looseEndsBusy?: boolean;
  // That check's look at git, while it's going (LooseEndsPart.checkLooseEnds).
  looseEndsGather?: Promise<LooseEnd[]>;
  // The card (its seq) of a finished helper that would have archived
  // itself but for threads it started still going: it looks again as each
  // of them finishes (runner/quiet-inbox.ts).
  quietOnceChildrenDone?: number;
  // The card whose last ask was just settled in another thread, and the
  // thread's last event then: Quiet inbox judges it while nothing more has
  // happened there (runner/inbox-guess.ts, clearedCard, threadTouched).
  settledCard?: { seq: number; lastSeq: number };
  // GitHub Actions runs (runner/ci-runs.ts): itemIds of push/workflow commands,
  // the next look timer, and whether a look is in flight.
  ciCalls?: Set<string>;
  ciTimer?: TimerHandle;
  ciChecking?: boolean;
  // `gh pr create` commands whose result is awaited, by itemId (runner/pr-watch.ts).
  prCalls?: Map<string, string>;
};

export type ThreadState = { rec: ThreadRecord; rt: Runtime };

export type Drain = {
  keep: Set<string>;
  going: Set<string>; // being let go
  gone: Set<string>; // let go: the new runner's now (mustGet)
  onHandedOver: (threadId: string) => void;
  // False once this runner's drain file has disappeared (another runner
  // already swept it and took its threads): stop without saving thread.json.
  stillDraining?: () => boolean;
  onAbandoned?: () => void;
  abandoned?: boolean;
  since: number;
  backgroundMs: number;
  agentMs: number;
  checkMs: number;
  checkQueued: boolean;
  ready: () => boolean;
  timer?: TimerHandle;
  // When this drain first saw each open card on a kept thread (lapseCards).
  cardsSince: Map<string, number>;
  // Threads whose cards lapsed, with their titles, told as they go across.
  lapsed: Map<string, string[]>;
  cardMs: number;
};

// What a session's vault brief covers (Runner.vaultScope, RunnerDeps.memoryBrief).
export type VaultBriefRequest = { projectIds: string[]; projectsOnly?: boolean };

// The snapshot views a thread's record names (ThreadRecord.vaultViews), with
// a new one: never fewer, as its conversation may still point at any of them
// (no cap: they're one per project joined and per brief told again, and a
// fresh session starts the list again). `whole`: a whole brief, which goes
// first, the folder the session now has everything in.
function withView(views: string[] | undefined, view: string | undefined, whole = false): string[] | undefined {
  const list = [...new Set(whole && view ? [view, ...(views ?? [])] : [...(views ?? []), ...(view ? [view] : [])])];
  return list.length ? list : undefined;
}

export type RunnerDeps = {
  // Box mode (src/box-mode.ts): the one thread this runner exists for
  // (Runner.boxThread), known before start loads anything from disk.
  boxThread?: string;
  // What holds that thread's turns from the moment it loads, before any
  // recovery or carry-on: 'setup', its restored worktree's setup still to
  // run (Runner.setUpRestored lets it go); 'broken', a box in its degraded
  // state (box-mode.ts).
  boxHolds?: TurnHold[];
  // A message that answers the thread's open card (`answers`, which only
  // the app, the phone and the website send: an agent's are taken out,
  // rpc-gate.ts), with that card's asks. For an answer the runner acts on
  // itself, like the full sync question's (main.ts).
  answered?: (threadId: string, answers: AskAnswer[], card: Ask[] | undefined) => void;
  // The memory vault's rule proposals, for the "Add this rule" card
  // (rule-cards.ts).
  ruleProposals?: RuleProposalHost;
  // The release it runs, when not this code's own (tests).
  release?: string;
  // A thread's RPC credential, for its CLI's environment (rpc-auth.ts).
  // Without it (tests), a thread's tb reads the token as before.
  threadKey?: (threadId: string) => string;
  config: Config;
  store: ThreadStore;
  adapters: Record<string, AgentAdapter>;
  accounts: AccountSource;
  // D's UsageStore: live readings go to it, and its changes reach clients.
  usage?: UsageSink;
  // Which logins are signed out (sign-in-state.ts): told of refused and
  // working turns, and its changes reach clients.
  signIn?: SignInSink;
  // Year-long token… asked from another Mac (year-token-maker.ts).
  tokenMaker?: { step(account: Account, p: YearTokenParams): Promise<YearTokenAnswer>; stopAll(): void };
  // Which account a thread made without one starts on; usage.ts's
  // pickAccount (the most room) unless a test swaps it.
  pickAccount?: AccountPicker;
  clock: Clock;
  log: Logger;
  // Coalesces summary saves and thread.updated; tests pass a synchronous one.
  defer?: (fn: () => void) => void;
  // Copies a Claude session's transcript to another folder (transcripts.ts);
  // tests swap it out.
  copyTranscript?: typeof copySessionTranscript;
  // Where a sub-agent's transcript is (transcripts.ts); tests point it at a fixture.
  subagentTranscript?: typeof subagentTranscriptPath;
  // Where OpenCode 2's SQLite DB is (opencode-subagents.ts); tests point it at a temp DB.
  opencodeDbPath?: string;
  // Takes the Simulator panel's screenshot (patches.ts); tests pass a fake.
  screenshot?: Screenshot;
  // Where patches stop being looked for up the folder tree (the home folder).
  panelsRoot?: string;
  // Which project patch files may load (patch-trust.ts). Tests that
  // don't exercise trust pass TRUST_ALL.
  patchTrust?: PatchTrustStore;
  // The trust worker (trust-off-thread.ts) for the slow parts of reading a
  // folder's patches; without one they run on the main thread (tests).
  offThread?: TrustOffThread;
  // The shell command actions run through, and how long they may take;
  // tests pass /bin/sh -c and a short limit.
  actionShell?: string[];
  actionTimeoutMs?: number;
  // Runs `tb land` for an approved threads.land request; tests pass a fake.
  landRun?: (command: string, opts: { cwd: string; env: Record<string, string | undefined>; timeoutMs: number }) => Promise<CommandOutcome>;
  // Threadbear's self-updating checkout (`readRelease()?.checkout`), write-denied
  // to restricted threads (`main-vouch.ts`).
  followCheckout?: string;
  // A worktree's setup and turn hooks run at background priority
  // (background.ts) unless this is false. Tests not about priority turn it
  // off, as a background shell can wait seconds for a core on a busy Mac.
  backgroundJobs?: boolean;
  // Opens a url action's page, for an app too old to open it itself
  // (runAction); tests pass a fake rather than starting a browser.
  openUrl?: (url: string) => Promise<void>;
  // Runs the Convex CLI for the Convex panel's deploy keys (convex-keys.ts);
  // tests pass a fake that writes the key file the CLI would.
  convexKeyRun?: (command: string, cwd: string) => Promise<CommandOutcome>;
  convexKeyOptions?: ConvexKeysOptions; // the CLI's login file, sign-in command and key check, for tests
  // The runner's own small-model calls (models/index.ts), for titles.
  // Absent in most tests, which then keep the first-line title.
  models?: Pick<Models, 'generate'> & { isPrivateFolder?(cwd: string): boolean };
  // Cross-thread sharing (cross-thread.ts).
  crossThreadOn?: () => boolean;
  // Projects (projects.ts): their folders' patches, the brief a session
  // starts with, and the summary's `projects`. Started by start().
  projects?: Projects;
  taskNews?: (threadId: string, text?: string) => string | undefined;
  /** Why a finished thread waits for Mike over a task: one of his an agent finished there, his to tick off (project-tasks-store.ts, waitingWhy). */
  taskWaitWhy?: (threadId: string) => string | undefined;
  /** Mike archived the thread (or, with `gone`, it was deleted): its done card's Close rows go with it, closing nothing (project-tasks-store.ts, forgetClosingWith). */
  forgetTaskRowsWith?: (threadId: string, gone?: boolean) => void;
  /** Mike's standing instructions for every session (instructions.ts); '' for none. */
  standingInstructions?: () => string;
  /**
   * Unified Memory Vault (memory-vault.ts): the brief for a session's memory
   * and the snapshot view it names, `{}` when there's none. Undefined when no
   * brief could be given (a vault that can't be set up), which leaves the
   * session owed the whole of it (vaultNews). `projectsOnly`: just these
   * projects, for a session given the rest when it started.
   */
  memoryBrief?: (rec: ThreadRecord, req: VaultBriefRequest) => Partial<VaultBrief> | undefined;
  /**
   * Whether a snapshot view a session was pointed at is still on disk, marking
   * it as just used (MemoryVault.useView).
   */
  memoryViewInUse?: (view: string) => boolean;
  // A completed turn asked Mike to Restart to Update, by end_turn or in its
  // closing "What I need from you" (app-restarts.ts signs the thread up).
  appRestartAsked?: (threadId: string) => void;
  // Whether the thread is waiting to hear the app restarted onto a new
  // build (wait_for_app_restart), so a done turn hibernates until it has.
  awaitingAppRestart?: (threadId: string) => boolean;
  // The commit it waits for the app to have (AppRestarts.waitingFor).
  appRestartWant?: (threadId: string) => { commit?: string; short?: string } | undefined;
  // Whether Mike is at this Mac, as presence last found it (presence.ts);
  // undefined when it hasn't been checked. Only read for phone messages.
  atMac?: () => boolean | undefined;
  // Whether this Mac's screen is locked or asleep (presence.ts screenLocked).
  screenLocked?: () => Promise<boolean>;
  // Whether a provider's API can be reached (net-probe.ts), for threads
  // whose turn failed because it couldn't be; tests pass a fake.
  reachable?: Reachable;
};

// The note Mike's pick from the done card's Archive menu leaves in the
// thread (threads.update's verdict).
const ARCHIVE_NOTES: Record<ArchiveVerdict, string> = {
  worked: 'Archived by you: it worked.',
  didntWork: "Archived by you: it didn't work.",
  notNeeded: 'Archived by you: not needed any more.',
  didntNeedToSee: "Archived by you: didn't need to see this.",
  gladISaw: 'Archived by you: glad to have seen this.',
  notSure: 'Archived by you: not sure you needed to see this.',
};

// At most ~30 delta flushes a second per thread. Leading and trailing: a
// delta after a quiet interval goes out at once (a reply's first word isn't
// held back 33 ms), and the ones after it inside the interval wait for its end.
const DELTA_INTERVAL_MS = 33;
// An interrupted turn that the CLI hasn't ended by then is ended anyway, so
// a CLI that never answers can't leave a thread stuck as running.
// The ACP adapter stops an agent that ignores Stop sooner than this
// (turn-watch.ts ACP_STOP_GRACE_MS), so its exit lands on the stopped turn.
const INTERRUPT_GRACE_MS = 10_000;
// How long notices from startup are shown to clients that connect later.
const STARTUP_NOTICE_MS = 10 * 60_000;
// How long a finished background task keeps the thread counted as busy
// while the CLI gets round to its own turn (usually well under a second).
const WAKE_GRACE_MS = 15_000;
// kickQueue's look for a turn on the live CLI, or why it couldn't look.
type LiveLook = ClaudeLook[] | { failed: string };

// The look of `looks` for this folder and kind of thread, if there is one.
function lookFor(looks: ClaudeLook[] | undefined, cwd: string, opts: ClaudeOptions): ClaudeLook | undefined {
  return looks?.find((l) => l.cwd === cwd && l.grants === (opts.grants === true));
}

// The kinds of thread (grants or not) a look must cover: the thread's own,
// and for a new CLI in Full the asking kind too (startSession's two checks).
function lookKinds(rec: ThreadRecord, forStart: boolean): boolean[] {
  return forStart && heldMode(rec) === 'full' ? [false, true] : [claudeOptions(rec).grants === true];
}

// Whether `looks` still answers for the thread as it is now: its folder and
// access may have changed while they were taken.
function looksCover(looks: ClaudeLook[] | undefined, rec: ThreadRecord, forStart: boolean): boolean {
  return lookKinds(rec, forStart).every((grants) => lookFor(looks, rec.cwd, { grants }) !== undefined);
}

// (and its models asked for) without a client asking.
const ACCOUNT_RESCAN_MS = 10_000;
// accounts.updated: the first change goes out at once, then at most one
// this often, always ending on the latest list.
const ACCOUNTS_THROTTLE_MS = 5_000;
// Only the runner's own missing-login message can travel as a login note.
// Other failures can include private output from a CLI.
class MissingLoginError extends Error {}

// Parts of the Runner that live in runner/ (see each file's top).
export interface Runner extends LooseEndsPart, QuietInboxPart, InboxGuessPart, NestedPart, CeilingPart, MailPart, OutsidePart, ColdCompactPart, LabReviewPart, NewThreadsPart, HibernationPart, TitlesPart, HighlightsPart, CiRunsPart, PrWatchPart, PatchesPart, EditingPart, ClisPart, ReviewsPart, ButtonsPart, ApprovalsPart, ProjectsHostPart, StoppedWorkPart, HandoversPart, PoolsPart, NetworkPart, WorktreesPart, CommandsPart, ContextUsagePart, MovesPart, WarmStartPart, CouncilPart {}
export class Runner {
  // While main.ts is still starting up: waking a thread for its waits
  // (reconcileWaits) would start a CLI whose tools aren't ready, so they
  // wait for main.ts's own reconcileWaits once it's listening.
  holdWaits = false;
  // The schedules that send to a thread (main.ts sets it from the
  // Scheduler), for the done card's loose ends.
  schedulesFor?: (threadId: string) => Schedule[];
  // The schedule checks this runner runs by itself, and where (main.ts sets
  // it from the Scheduler), for writeRunsAsCode.
  scheduleChecks?: () => { command: string; cwd: string }[] & { unknown?: boolean };
  // Every added agent plugin's folder (main.ts sets it from AgentPluginsStore),
  // for writeRunsAsCode: its skills and MCP servers are code (Daybreak 249).
  pluginFolders?: () => string[];
  // The buttons and panels plugins add (plugin-panels.ts; main.ts sets it, and a
  // test its own). Without it, none.
  pluginPanels?: import('./plugin-panels.ts').PluginPanels;
  // The release this runner runs (none from a source checkout), for
  // threads hibernating until a new one (snoozedUntil "release"). Tests set it.
  release: string | undefined = RELEASE.release;
  cfg: Config;
  store: ThreadStore;
  adapters: Record<string, AgentAdapter>;
  accounts: AccountSource;
  usage?: UsageSink;
  signIn?: SignInSink;
  private tokenMaker?: RunnerDeps['tokenMaker'];
  // Each login and folder's slash commands, for the picker (runner/commands.ts).
  commandCache = new Map<string, { at: number; commands: SlashCommand[] }>();
  // Councils going on here, by the thread that asked (runner/council.ts).
  councilRuns = new Map<string, CouncilRun>();
  // threads.contextUsage asks in flight, by thread, so two at once share one.
  contextAsks = new Map<string, Promise<ContextUsageAnswer>>();
  // PR auto-fix's watch (runner/pr-watch.ts): its state once read, the next
  // look, whether one is under way, and gh (tests set a fake).
  prWatch?: PrWatchState;
  prWatchTimer?: TimerHandle;
  prWatchBusy?: boolean;
  prWatchGh?: Gh;
  // When each watched PR was last looked at (pr-watch.ts, `due`), and the
  // login gh is signed in as, once a look has said: whose repos are "mine".
  prWatchLooked?: Looked;
  prWatchMe?: string;
  prWatchAsks?: number;
  prWatchAsking?: Set<string>;
  // Runs `gh` and `git` for GitHub Actions runs (runner/ci-runs.ts); tests
  // set a fake.
  ciShell?: CiShell;
  pickAccount: AccountPicker;
  clis?: CliControl;
  clock: Clock;
  log: Logger;
  defer: (fn: () => void) => void;
  copyTranscript: typeof copySessionTranscript;
  subagentTranscript: typeof subagentTranscriptPath;
  opencodeDbPath?: string;
  screenshot: Screenshot;
  panelsRoot?: string;
  actionShell?: string[];
  actionTimeoutMs?: number;
  landRun?: (command: string, opts: { cwd: string; env: Record<string, string | undefined>; timeoutMs: number }) => Promise<CommandOutcome>;
  followCheckout?: string;
  readonly restrictedExposure: Exposure;
  backgroundJobs: boolean;
  openUrl: (url: string) => Promise<void>;
  convexKeys: ConvexKeys;
  // Where answers to ask_secret go, and the key the phone seals them to.
  secrets: SecretStore;
  models?: Pick<Models, 'generate'> & { isPrivateFolder?(cwd: string): boolean };
  crossThreadOn?: () => boolean;
  projects?: Projects;
  taskNews?: (threadId: string, text?: string) => string | undefined;
  /** Why a finished thread waits for Mike over a task: one of his an agent finished there, his to tick off (project-tasks-store.ts, waitingWhy). */
  taskWaitWhy?: (threadId: string) => string | undefined;
  /** Mike archived the thread (or, with `gone`, it was deleted): its done card's Close rows go with it, closing nothing (project-tasks-store.ts, forgetClosingWith). */
  forgetTaskRowsWith?: (threadId: string, gone?: boolean) => void;
  standingInstructions?: () => string;
  memoryBrief?: (rec: ThreadRecord, req: VaultBriefRequest) => Partial<VaultBrief> | undefined;
  memoryViewInUse?: (view: string) => boolean;
  activity = new Set<(a: ThreadActivity) => void>();
  patchCache: PatchCache = new Map();
  patchTrust: PatchTrustStore;
  offThread?: TrustOffThread;
  folderCache: FolderCache;
  sharedPatchSets = new Map<string, { at: number; set: Promise<PatchSet> }>();
  patchReads = new Set<Promise<void>>();
  liveRuns = new Map<string, { doneAt?: number; out: Promise<CommandOutcome> }>();
  // Each folder's Claude settings verdict for its patch list, read again
  // as often as the folders are (claudePatchInfo).
  claudeChecks = new Map<string, { at: number; look?: ClaudeLook; verdict?: ClaudeVerdict }>();
  // Bumped by forgetFolders: a look begun before it isn't kept.
  claudeChecksGen = 0;
  threads = new Map<string, ThreadState>();
  // Other runners' names by id, for what a move says (main.ts sets it).
  runnerNames?: (runnerId: string) => string | undefined;
  // A login's week going unused (spare-week.ts; main.ts sets it).
  spareWeek?: SpareWeek;
  // Whether a Threadbear app of this runner's own is here or was lately
  // (app-seen.ts): without one, a card only it could allow is refused at
  // once rather than put up (approvals.ts). Left out (tests), there is one.
  appCanAllow?: () => boolean;
  // This runner's name, for what such a refusal says (main.ts sets it).
  ownName?: string;
  // Box mode (src/box-mode.ts): the one thread this runner exists for. Any
  // other new thread is refused (makeThread), and that one only under its id.
  boxThread?: string;
  boxHolds: TurnHold[] = [];
  // Box mode: told when a turn is refused with the box's cloud token, to say so
  // to the backend and watch for a newer one (main.ts, box-token.ts).
  onBoxTokenRefused?: (threadId: string) => void;
  // Box mode: the version of the cloud token on the box (box.json's tokenSetAt), which a refusal records.
  boxTokenSetAt?: () => number | undefined;
  listeners = new Set<(n: Notification) => void>();
  dirty = new Set<string>();
  summaryDirty = new Set<string>();
  flushScheduled = false;
  saveRetryTimer?: TimerHandle;
  snoozeTimer?: TimerHandle;
  // "Or if inbox empties" (inbox-empty.ts): the watch, its settle timer, and
  // how many of the other runners' threads are in the Inbox (main.ts, from
  // the backend's rows; undefined while they aren't in yet). Left unset, as
  // with no backend, only this runner's threads count.
  inboxWatch: InboxWatch = NEW_WATCH;
  inboxTimer?: TimerHandle;
  inboxElsewhere?: () => number | undefined;
  stopping = false;
  // Set while this runner drains after a handover (docs/protocol/updates.md,
  // "Handovers"): the threads it still keeps, and who hears when one goes.
  draining?: Drain;
  // The CLI started ahead of a new thread the app is writing
  // (runner/warm-start.ts).
  spare?: Spare;
  startingSpareId?: string;
  refusing?: string;
  startedAt = 0;
  startupNotices: { level: 'info' | 'warning' | 'error'; message: string }[] = [];
  // settleUnvouched has run: a handover's adopt can come before start.
  unvouchedSettled = false;
  // Accounts whose CLI has been asked for its models (or is being asked).
  probed = new Set<string>();
  // Per login, the install its model list was read from (binaryKey), and
  // when a list that couldn't be read is tried again (rescanAccounts).
  private probedWith = new Map<string, string | undefined>();
  private probeRetryAt = new Map<string, number>();
  // When each login's model list was last asked for (MODEL_LIST_REFRESH_MS).
  private probedAt = new Map<string, number>();
  private modelProbes = new Map<string, { done: Promise<void>; abort: AbortController }>();
  pendingEfforts = new Map<string, ReadonlySet<string>>();
  rescanTimer?: TimerHandle;
  landRecheckAt = 0;
  liveTimer?: TimerHandle;
  accountsTimer?: TimerHandle;
  accountsSentAt = -Infinity;
  accountsShown?: string; // the last list clients were sent (or got in hello's time)
  // An installed version, null for a missing CLI, undefined until the
  // first reading (which doesn't count as an upgrade).
  modelCliVersions: Partial<Record<Provider, string | null>> = {};
  // The version E last asked sessions to move to, per provider.
  wantedVersion: Partial<Record<Provider, string>> = {};
  unsubs: (() => void)[] = [];
  // Pools (docs/protocol/settings.md, "Pools"): the timer for threads waiting for
  // room, the list clients were last sent, and logins a turn found at
  // their limit, blocked here until the time given even when the usage
  // readings haven't caught up.
  roomTimer?: TimerHandle;
  armingRoom = false;
  poolsShown?: string;
  // Pools shared through the backend (shared-pools.ts); main.ts sets it
  // when sync is on. Without it, or until it has a list, the pools are
  // runner.json's or the built-in ones.
  sharedPools?: SharedPools;
  ranDry = new Map<string, number>();
  // Each login's last wait on a spend limit that named no reset, so the
  // next one in a row is longer (pools.ts nextSpendLimitWait).
  spendLimitWaits = new Map<string, SpendLimitWait>();
  // The `agy` groups turns ran out of, held at 0% until their reset or a
  // reading with more room in them (recordAntigravityGroupDry).
  groupDry = new Map<string, Map<AntigravityModelGroup, { window: UsageWindow; until: number; room: number; named?: true }>>();
  // Claude model-specific windows turns ran out of (e.g. Weekly Fable), held
  // at 0% until their reset or a reading with more room than refused at.
  claudeModelDry = new Map<string, Map<string, { window: UsageWindow; until: number; room: number }>>();
  // Logins limit-recheck.ts read back with room after a turn ran them dry
  // (recordReading). A pool thread waiting on its own one carries on there
  // (armRoomTimer); running dry again takes it out (markRanDry).
  readBack = new Set<string>();
  // The room each of those logins read as when it ran dry (markRanDry).
  dryRoom = new Map<string, number>();
  // The email signed into each login when it ran dry (markRanDry), so
  // switching emails in that folder clears the old email's block even if
  // limits.json already reflects the new email.
  dryEmail = new Map<string, string>();
  // Threads waiting for the API to be reachable again (waitingForNetwork):
  // one timer probes for all of them, backing off from NET_PROBE_FIRST_MS.
  netTimer?: TimerHandle;
  netProbes = 0;
  probing = false;
  reachable: Reachable;
  lastNetworkDisruptionAt?: number;
  checkClockJump?: () => void;
  onPinnedPage?: (threadId: string, page: { path: string; title?: string }) => void;
  appRestartAsked?: (threadId: string) => void;
  awaitingAppRestart?: (threadId: string) => boolean;
  appRestartWant?: (threadId: string) => { commit?: string; short?: string } | undefined;
  atMac?: () => boolean | undefined;
  private screenLocked?: () => Promise<boolean>;

  private threadKey?: (threadId: string) => string;
  private answered?: RunnerDeps['answered'];
  ruleProposals?: RuleProposalHost;
  // While Mike's Add or Skip goes through: the vault's news of it is his card's, not Librarian's.
  private settlingRules = false;
  constructor(deps: RunnerDeps) {
    if (deps.boxThread !== undefined) this.boxThread = deps.boxThread;
    this.boxHolds = deps.boxHolds ?? [];
    this.threadKey = deps.threadKey;
    this.answered = deps.answered;
    this.ruleProposals = deps.ruleProposals;
    if ('release' in deps) this.release = deps.release;
    this.cfg = deps.config;
    this.store = deps.store;
    this.copyTranscript = deps.copyTranscript ?? copySessionTranscript;
    this.subagentTranscript = deps.subagentTranscript ?? subagentTranscriptPath;
    this.opencodeDbPath = deps.opencodeDbPath;
    this.screenshot = deps.screenshot ?? simctlScreenshot;
    this.panelsRoot = deps.panelsRoot;
    // Older boxes recorded automatic approvals for their clones. Start a
    // separate store so those don't become user approvals on restart.
    const inBox = this.boxThread !== undefined;
    this.patchTrust = deps.patchTrust ?? new PatchTrust({
      file: path.join(deps.config.home, inBox ? 'box-patch-trust.json' : 'patch-trust.json'),
      always: inBox ? [] : [ownCheckout()],
      exactPatches: inBox,
      offThread: deps.offThread,
    });
    this.offThread = deps.offThread;
    this.actionShell = deps.actionShell;
    this.actionTimeoutMs = deps.actionTimeoutMs;
    this.landRun = deps.landRun;
    this.followCheckout = deps.followCheckout;
    this.restrictedExposure = new Exposure({ file: path.join(deps.config.home, 'runner', 'restricted-exposure.json') });
    this.backgroundJobs = deps.backgroundJobs ?? true;
    this.openUrl = deps.openUrl ?? openInBrowser;
    this.convexKeys = new ConvexKeys(
      path.join(paths.secrets(deps.config.home), 'convex-panels'),
      deps.convexKeyRun ?? ((command, cwd) => runCommand(command, { cwd, env: { ...process.env }, shell: this.actionShell, timeoutMs: 120_000 })),
      undefined,
      deps.convexKeyOptions,
    );
    this.secrets = new SecretStore(paths.secrets(deps.config.home), () => this.clock.now(), paths.answers(deps.config.home));
    this.models = deps.models;
    this.crossThreadOn = deps.crossThreadOn;
    this.projects = deps.projects;
    this.taskNews = deps.taskNews;
    this.taskWaitWhy = deps.taskWaitWhy;
    this.forgetTaskRowsWith = deps.forgetTaskRowsWith;
    this.standingInstructions = deps.standingInstructions;
    this.memoryBrief = deps.memoryBrief;
    this.memoryViewInUse = deps.memoryViewInUse;
    this.appRestartAsked = deps.appRestartAsked;
    this.awaitingAppRestart = deps.awaitingAppRestart;
    this.appRestartWant = deps.appRestartWant;
    this.atMac = deps.atMac;
    this.screenLocked = deps.screenLocked;
    this.adapters = deps.adapters;
    this.accounts = deps.accounts;
    this.usage = deps.usage;
    this.signIn = deps.signIn;
    this.tokenMaker = deps.tokenMaker;
    this.pickAccount = deps.pickAccount ?? pickByRoom;
    this.clock = deps.clock;
    this.folderCache = new FolderCache(FOLDER_CACHE_MS, () => this.clock.now());
    this.log = deps.log;
    this.defer = deps.defer ?? ((fn) => setImmediate(fn));
    this.reachable = deps.reachable ?? reachable;
  }

  // ---------------------------------------------------------------- startup

  // Threads on disk whose record couldn't be read at start: main.ts has Peers keep them as arriving.
  unread: string[] = [];

  // Loads threads from disk. Threads that were mid-turn when the runner
  // stopped become `stopped`; approvals they were waiting on expire.
  //
  // `skip` are threads a draining runner still has (a handover): they stay
  // on disk untouched until it hands them over and adopt() loads them.
  start(opts: { skip?: ReadonlySet<string>; deferBackground?: boolean } = {}): void {
    this.startedAt = this.clock.now();
    // A login that reads as out gets read again now and then, so a reset
    // made outside Threadbear lifts it (limit-recheck.ts).
    if (this.usage) {
      const usage = this.usage;
      this.limitRecheck = new LimitRecheck({ clock: this.clock, log: this.log, accounts: () => this.safeAccounts(), adapters: this.adapters, record: (id, r) => this.recordReading(usage, id, r), dry: (id) => (this.ranDry.get(id) ?? 0) > this.clock.now(),
        // Codex refused the read for its sign-in, after trying to renew it
        // (CodexAdapter.readLimits): counted as a refused turn is.
        refused: (account, error, since) => {
          // And Antigravity's `agy usage --json` when signed out (agy-usage.ts).
          if (!this.signIn) return false;
          if (!(account.provider === 'codex' && isCodexAuthError(error)) && !(account.provider === 'antigravity' && isAgyAuthError(error))) return false;
          return this.signIn.noteRefused(account.id, refusalHoldMs(error), since);
        },
      });
      this.limitRecheck.start();
    }
    let { records, broken, unread } = this.store.loadAll();
    // A box runs its one thread: any other record on disk is left alone
    // (not loaded, recovered, carried on or rebuilt), and said.
    if (this.boxThread !== undefined) {
      const mine = (id: string) => id === this.boxThread;
      const others = [...records.map((r) => r.id), ...broken, ...unread].filter((id) => !mine(id));
      if (others.length) this.log.warn("box: left alone thread records that aren't its own", { threads: others });
      records = records.filter((r) => mine(r.id));
      broken = broken.filter(mine);
      unread = unread.filter(mine);
    }
    // Which worktrees the always-trust doesn't reach, before anything below
    // can read a patch or start a CLI (runner/moves.ts): every thread on
    // disk, a draining runner's included, and before a record that can't be
    // read is rebuilt without its worktree.
    this.settleUnvouched(records, [...broken, ...unread]);
    // Left as they are, never rebuilt: what only thread.json holds (its
    // folder, that it's private) would be lost. Peers tries them again
    // for a few minutes (keepArriving), then the next start does.
    this.unread = unread.filter((id) => !opts.skip?.has(id));
    if (this.unread.length) this.log.error("some threads' records couldn't be read, so they're left for now and tried again", { threads: this.unread });
    for (const id of broken) {
      if (opts.skip?.has(id)) continue;
      // One at a time too: a log that can't be rebuilt from stays as it is.
      try {
        const rec = this.rebuild(id);
        if (rec) records.push(rec);
      } catch (e) {
        this.log.error("couldn't rebuild a thread's record", { threadId: id, error: String(e) });
      }
    }
    // Left on disk, not loaded (store.ts, retiredHelper).
    records = records.filter((rec) => !retiredHelper(rec));
    // A dev runner on a copy of the real data dir: its threads name real
    // sessions and folders, so none of them may run (real-copy.ts).
    const copy = realCopy(this.store.home);
    if (copy) for (const rec of records) this.store.save(neutraliseCopied(rec, copy.work));
    let stopped = 0;
    for (const rec of records) {
      if (opts.skip?.has(rec.id)) continue;
      // thread.json is saved a moment after the event it follows; the log
      // is the truth for seq. Quiet archived threads keep their saved seq
      // until opened so startup doesn't open thousands of archived logs.
      const archivedQuiet =
        Boolean(rec.archivedAt) &&
        rec.status !== 'running' &&
        rec.status !== 'starting' &&
        rec.status !== 'waiting' &&
        rec.queue.length === 0 &&
        rec.pendingApprovals.length === 0 &&
        !rec.stoppedMidTurn &&
        !rec.stoppedWork &&
        !rec.reviews?.some((r) => r.status === 'pending') &&
        typeof rec.lastSeq === 'number' &&
        Number.isInteger(rec.lastSeq) &&
        rec.lastSeq >= 0;
      if (!archivedQuiet) rec.lastSeq = this.store.log(rec.id).lastSeq;
      const st: ThreadState = { rec, rt: newRuntime(Date.parse(rec.lastActivityAt) || 0) };
      if (movingFreezes(rec.moving)) st.rt.moving = { ...rec.moving! };
      // A box's restored thread: nothing starts (recovery, a carry-on, a
      // wake) until its worktree's setup has run (setUpRestored).
      if (this.boxHolds.length && rec.id === this.boxThread) st.rt.holds = new Set(this.boxHolds);
      // A box's thread still waiting for a cloud token when it stopped waits again.
      if (rec.waitingForToken && rec.id === this.boxThread) (st.rt.holds ??= new Set()).add('token');
      if (rec.cloudStart) (st.rt.holds ??= new Set()).add('cloud');
      this.threads.set(rec.id, st);
      this.promoteLegacyReview(st);
      // One thread's record that trips something here (a field another
      // runner wrote wrong: a moved thread's `presses: {}` stopped every
      // start, security review 11 Nov 2026) costs that thread its
      // recovery, not the runner.
      try {
        if (rec.asked === undefined && !rec.archivedAt) this.backfillAsked(rec);
        this.recoverReviews(st);
        if (this.recover(st)) stopped++;
      } catch (e) {
        this.recoveryFailed(st, e);
      }
    }
    // carryOnStopped (main.ts, once listening) carries most of them on and
    // says so; this notice is for a runner that never gets that far.
    if (stopped) this.startupNotice('info', `${stopped === 1 ? 'A thread was' : `${stopped} threads were`} mid-turn when the runner stopped.`);
    // Hibernating until the runner restarts: this is the restart. Before
    // the restart's resume (main.ts), so a thread put away while its own
    // restart waited still gets carried on.
    // A wake-when still being worked out lost its answer with the old
    // runner, so it comes back too.
    this.bindOldWakeCeilings();
    for (const st of this.threads.values()) {
      try {
        if (this.wakesOnStart(st.rec)) this.wake(st, 'restart');
      } catch (e) {
        this.recoveryFailed(st, e);
      }
    }
    // Before anything reads a thread's patches. Every thread on disk,
    // including ones a draining runner still has.
    this.seedPatchTrust(records.map((r) => r.cwd));
    this.flush();
    void this.settleLostCleanups();
    // A guess the last runner was still making when it stopped or let a
    // thread go (runner/inbox-guess.ts); it catches its own errors.
    for (const st of this.threads.values()) this.catchUpInboxGuess(st, GUESS_CATCH_UP_MS);
    for (const st of this.threads.values()) {
      try {
        if (st.rec.queue.some(q => q.reviewId || q.waitForRoom || isSilentWakeNudge(q) || isReviewReminder(q)) && this.bucket(st.rec) === 'inbox') this.kickQueue(st);
      } catch (e) {
        this.recoveryFailed(st, e);
      }
    }
    this.armSnoozeTimer();
    // PRs whose auto-fix wand is on (runner/pr-watch.ts).
    this.armPrWatch();
    // Threads hibernating until GitHub workflow runs finish (runner/ci-runs.ts).
    this.resumeRunsWaits();
    // Connect the saved spend deadlines to local login ids before the
    // first check of waits restored from thread.json.
    this.accountsShown = accountsKey(this.safeAccounts());
    this.armRoomTimer();
    // So are waits for the network.
    this.armNetTimer(true);
    // Rule cards whose proposals went another way while it was down (rule-cards.ts).
    try {
      this.syncRuleAsks();
    } catch (e) {
      this.log.warn('could not look over the rule cards', { error: String((e as Error)?.message ?? e) });
    }
    this.log.info('runner loaded threads', { count: this.threads.size });
    this.poolsShown = JSON.stringify(this.pools());
    if (!opts.deferBackground) this.startBackground();
  }

  // Background probes and watches started once the runner is listening (or at
  // the end of start() when deferBackground is not set).
  startBackground(): void {
    void this.probeModels();
    // Usage readings and a rescan that finds another list both reach
    // clients through the same throttle as what the probes learn.
    if (this.usage?.onChange) this.unsubs.push(this.usage.onChange(() => this.accountsChanged()));
    if (this.accounts.onChange) this.unsubs.push(this.accounts.onChange(() => this.accountsChanged()));
    if (this.signIn) this.unsubs.push(this.signIn.onChange(() => {
      this.accountsChanged();
      // A login signed back in can carry on threads waiting for room.
      this.armRoomTimer();
    }));
    this.armRescan();
  }

  // Keep the current choices available while a picker is open. A new CLI
  // bypasses the cooldown through clisChanged, even during an older read.
  refreshPickerModels(): void {
    const now = this.clock.now();
    void this.probeModels((a) =>
      (a.provider === 'codex' || a.provider === 'claude' || a.provider === 'opencode') &&
      now - (this.probedAt.get(a.id) ?? -Infinity) >= 60_000,
    );
  }

  // Each login has an independent, bounded read. Concurrent callers
  // share the same in-flight read for that login.
  async probeModels(only?: (a: Account) => boolean, refresh = false): Promise<void> {
    const targets = this.safeAccounts().filter((a) => !only || only(a));
    await Promise.all(targets.map(async (account) => {
      // A CLI upgrade still needs a fresh read if its old CLI was probing.
      const previous = this.modelProbes.get(account.id);
      if (refresh && previous) {
        previous.abort.abort();
        await previous.done;
        const latest = this.accounts.get(account.id);
        if (latest) await this.probeModel(latest);
        return;
      }
      await this.probeModel(account);
    }));
  }

  private probeModel(account: Account): Promise<void> {
    const pending = this.modelProbes.get(account.id);
    if (pending) return pending.done;
    this.probed.add(account.id);
    const adapter = this.adapters[account.provider];
    const models = adapter?.models?.bind(adapter);
    if (this.stopping || !models) return Promise.resolve();
    this.probedWith.set(account.id, adapter?.binaryKey?.());
    this.probedAt.set(account.id, this.clock.now());
    this.probeRetryAt.delete(account.id);

    const abort = new AbortController();
    const probe = Promise.resolve().then(async () => {
      let timer: TimerHandle | undefined;
      let timedOut = false;
      try {
        if (this.stopping || abort.signal.aborted) return;
        const deadline = new Promise<never>((_, reject) => {
          abort.signal.addEventListener('abort', () => reject(abort.signal.reason), { once: true });
          timer = this.clock.setTimeout(() => {
            timedOut = true;
            abort.abort(new Error('the model probe timed out'));
          }, MODEL_LIST_TIMEOUT_MS);
        });
        let published: ModelChoice[] | undefined;
        const publish = (list: ModelChoice[], pending?: ReadonlySet<string>) => {
          if (this.stopping || abort.signal.aborted || this.modelProbes.get(account.id)?.abort !== abort) return;
          published = list;
          if (pending?.size) this.pendingEfforts.set(account.id, pending);
          else this.pendingEfforts.delete(account.id);
          this.learnAccount(account.id, { models: list }, account.provider === 'opencode');
        };
        const list = await Promise.race([models(account, abort.signal, publish), deadline]);
        if (list !== published) publish(list);
        if (abort.signal.aborted || !this.pendingEfforts.get(account.id)?.size) return;
        // A partial effort read can keep its choices and retry the rest.
      } catch (e) {
        if (abort.signal.aborted && !timedOut) return; // Superseded by a CLI update.
        // `agy` keeps its Google sign-in in the Keychain, which it can't read
        // while the Mac is locked or asleep (a dark wake): there it says
        // "Authentication required" with the login fine once unlocked
        // (THREADBEAR-1H, 11-15 Dec 2026). The last list stands and is read
        // again later, as for any failed read.
        const locked = account.provider === 'antigravity' && isAgyAuthError(String(e)) && (await this.screenLocked?.().catch(() => false)) === true;
        if (locked) this.log.info("could not read the model list with the Mac locked; Antigravity can't reach its sign-in there", { accountId: account.id });
        else this.log.warn('could not read the model list', { accountId: account.id, error: String(e) });
      } finally {
        timer?.cancel();
        this.modelProbes.delete(account.id);
      }
      this.probed.delete(account.id);
      this.probeRetryAt.set(account.id, this.clock.now() + MODEL_LIST_RETRY_MS);
    });
    this.modelProbes.set(account.id, { done: probe, abort });
    return probe;
  }

  // The routing exception comes from drafting, before a thread or its
  // first turn exists. Re-read account and pool state after the probes.
  // `params` as a function: worked out again for the second try, from what
  // holds once the lists are in (a follow-up's source, startFollowUp).
  async createAfterModelProbe(params: Parameters<NewThreadsPart['create']>[0] | (() => Parameters<NewThreadsPart['create']>[0])): Promise<ReturnType<NewThreadsPart['create']>> {
    const make = typeof params === 'function' ? params : () => params;
    const first = make();
    try {
      return this.create(first);
    } catch (e) {
      if (!(e instanceof ModelListsPending)) throw e;
      const pending = new Set(e.accountIds);
      await this.probeModels((a) => pending.has(a.id) && a.models === undefined);
      if (first.origin === 'schedule' && first.scheduleId && this.wasScheduleDeleted(first.scheduleId)) {
        throw new RpcError(ErrorCode.other, 'The schedule was deleted before its thread could start.');
      }
      return this.create(make(), { probed: pending });
    }
  }

  learnAccount(accountId: string, info: LearnedAccountInfo, immediate = false): void {
    if (!this.accounts.learn(accountId, info)) return;
    // Don't fold the first OpenCode list and its later efforts into a
    // single update behind another login's startup or usage notification.
    if (immediate) {
      this.accountsTimer?.cancel();
      this.accountsTimer = undefined;
      this.sendAccounts();
    } else this.accountsChanged();
  }

  // accounts.useReset (docs/protocol/settings.md, "Usage resets"): spends one of a
  // Codex login's usage-limit resets, on Mike's click in the limit box. The
  // reading taken after it goes into the usage store like a turn's, so the
  // block lifts and any thread waiting for room on that login carries on by
  // itself (sendAccounts arms the room timer).
  private resetting = new Set<string>();
  limitRecheck?: LimitRecheck;

  // A draining runner leaves the logins' limits to the primary (beginDrain).
  stopLimitRecheck(): void {
    this.limitRecheck?.stop();
  }

  // On-demand quota refresh (usage.refresh).
  async refreshLimits(opts?: { force?: boolean }): Promise<void> {
    if (!this.limitRecheck) return;
    await this.limitRecheck.refreshNow(opts);
  }

  // accounts.findWork: the Usage panel's Find work for it (spare-week.ts).
  // The thread comes back with it, so the app can open it before
  // threads.created arrives.
  findWork(accountId: string): { threadId: string; started: boolean; thread: ThreadSummary } {
    if (!this.spareWeek) throw new RpcError(ErrorCode.methodNotFound, 'This runner has no spare week check.');
    if (!this.safeAccounts().some((a) => a.id === accountId)) throw new RpcError(ErrorCode.accountNotFound, `No login ${accountId} on this runner.`);
    const r = this.spareWeek.findWork(accountId);
    return { ...r, thread: this.get(r.threadId) };
  }

  async useReset(accountId: string): Promise<{ outcome: UseResetOutcome; account?: Account }> {
    const account = this.safeAccounts().find((a) => a.id === accountId);
    if (!account) throw new RpcError(ErrorCode.accountNotFound, `No login ${accountId} on this runner.`);
    const adapter = this.adapters[account.provider];
    if (!adapter?.useReset) throw new RpcError(ErrorCode.badParams, unsupportedResetMessage(account.provider));
    // A second click while the first is out would spend a second reset.
    if (this.resetting.has(accountId)) throw new RpcError(ErrorCode.busy, 'A reset for this login is already on its way.');
    this.resetting.add(accountId);
    try {
      const r = await adapter.useReset(account);
      this.log.info('used a usage reset', { accountId, outcome: r.outcome });
      if (r.limits) {
        const l = r.limits;
        this.usage?.record(accountId, {
          windows: l.windows,
          ...(l.blocked !== undefined ? { blocked: l.blocked } : {}),
          ...(l.plan ? { plan: l.plan } : {}),
          ...(l.resets ? { resets: l.resets } : {}),
        });
      }
      const after = this.safeAccounts().find((a) => a.id === accountId);
      return after ? { outcome: r.outcome, account: after } : { outcome: r.outcome };
    } catch (e) {
      if (e instanceof RpcError) throw e;
      this.log.warn('could not use a usage reset', { accountId, error: String(e) });
      throw new RpcError(ErrorCode.other, `Codex couldn't use the reset: ${String((e as Error)?.message ?? e)}`);
    } finally {
      this.resetting.delete(accountId);
    }
  }

  // A reading limit-recheck.ts took of a login that read as out. One that
  // says it isn't blocked, with room in every window it names (a model's
  // own week or bucket too, which a turn on that model can run dry while
  // the login's main windows have room), also ends the block the turn that
  // ran dry put on it (ranDry), so a top-up or a reset made outside
  // Threadbear lets the pools use it again before the time that block
  // guessed. Only these: a turn's reading on another of the login's
  // sessions says nothing about the model that ran out. And only with more
  // room than it read as when it ran dry: a login refused while its own
  // reading said it had room isn't back because it says so again.
  recordReading(usage: UsageSink, accountId: string, reading: UsageReading): void {
    // Another email signed into the same login folder doesn't inherit the
    // previous email's ran-dry block or room threshold.
    const prevEmail = this.dryEmail?.get(accountId) ?? this.safeAccounts().find((a) => a.id === accountId)?.email;
    const switched = reading.email && prevEmail && reading.email.toLowerCase() !== prevEmail.toLowerCase();
    if (switched) {
      this.ranDry.delete(accountId);
      this.dryRoom.delete(accountId);
      this.dryEmail?.delete(accountId);
      this.claudeModelDry.delete(accountId);
    }
    // Only windows that can decide: Gemini's Claude and GPT group out says
    // nothing about the Gemini models its threads run on. Where the login
    // runs both groups (`agy`), either one coming back lifts a block.
    reading = this.holdAntigravityGroups(accountId, reading);
    reading = { ...reading, windows: this.holdClaudeModelWindows(accountId, reading.windows) };
    // The plan endpoint cannot measure a separate spend cap. Update the
    // bars without moving its retry time or waking waiting threads early.
    if (!switched && usage.spendLimitHeld?.(accountId)) {
      usage.record(accountId, { ...reading, blocked: undefined });
      return;
    }
    const deciding = decidingWindows(reading);
    const account = this.safeAccounts().find((a) => a.id === accountId);
    const bothGroups = account && antigravityRunsBothGroups(account) ? antigravityBestGroupRoom(reading.windows) : undefined;
    const least = bothGroups ?? (deciding.length ? Math.min(...deciding.map((w) => w.remainingPercent)) : undefined);
    const was = this.dryRoom.get(accountId);
    const dryUntil = this.ranDry.get(accountId);
    // Grok running on a prepaid or on-demand balance past its plan reads as
    // the 1% floor whatever it read before; that balance is room.
    const funded = reading.windows.some((w) => w.detail === FUNDED_DETAIL);
    if (reading.blocked === false && least !== undefined && least >= MIN_ROOM_PERCENT && (was === undefined || least > was || funded)) {
      this.ranDry.delete(accountId);
      this.dryRoom.delete(accountId);
      this.dryEmail?.delete(accountId);
      this.readBack.add(accountId);
    } else if (dryUntil !== undefined && dryUntil > this.clock.now()) {
      // Not enough to count as back. What it read is the room to beat from
      // now on (a reading lost after the turn left none), and the store
      // keeps the block too: a login it showed as having room would get no
      // more rechecks.
      if (was !== undefined) this.dryRoom.set(accountId, Math.min(was, reading.blocked ? 0 : (least ?? was)));
      if (reading.blocked === false) reading = { ...reading, blocked: true, blockedUntil: dryUntil };
    }
    usage.record(accountId, reading);
    // A thread waiting on that login hears now, not at the reset it named.
    this.armRoomTimer();
  }

  safeAccounts(): Account[] {
    try {
      return this.accounts.list();
    } catch (e) {
      this.log.warn('could not list the accounts', { error: String(e) });
      return [];
    }
  }

  // Reads the account list again every ACCOUNT_RESCAN_MS, so a login added
  // in Token Stats shows up in the app (and gets its models asked for)
  // without a reconnect.
  armRescan(): void {
    this.rescanTimer?.cancel();
    this.rescanTimer = this.clock.setTimeout(() => {
      this.rescanTimer = undefined;
      if (this.stopping) return;
      this.rescanAccounts();
      if (this.clock.now() - this.landRecheckAt >= WAITING_TO_LAND_RECHECK_MS) {
        this.landRecheckAt = this.clock.now();
        this.recheckWaitingToLand();
      }
      this.armRescan();
    }, ACCOUNT_RESCAN_MS);
  }

  // accounts.recheck (docs/protocol.md): the app ran Terminal on a login's
  // sign-in, or made a folder for another. The list is read again (a new
  // claude-N folder) and the CLI asked about that login's sign-in now,
  // not at the next sweep (up to 10 minutes), so the setup card stops
  // spinning as soon as it's done.
  async recheckAccounts(accountId?: string): Promise<{ accounts: Account[] }> {
    this.rescanAccounts();
    await this.signIn?.checkNow?.(accountId);
    return { accounts: this.safeAccounts() };
  }

  // accounts.yearToken (docs/protocol.md): Year-long token… for one of this
  // runner's Claude logins, asked from a Mac's Settings > Runners.
  async yearToken(accountId: string, p: YearTokenParams): Promise<YearTokenAnswer> {
    if (!this.tokenMaker) throw new RpcError(ErrorCode.methodNotFound, "This runner can't make tokens.");
    const account = this.safeAccounts().find((a) => a.id === accountId);
    if (!account) throw new RpcError(ErrorCode.accountNotFound, `No login ${accountId} on this runner.`);
    const r = await this.tokenMaker.step(account, p);
    // The new file is seen by the folder watch; this makes it at once.
    if (r.state === 'done') this.rescanAccounts();
    return r;
  }

  rescanAccounts(): void {
    let listed: Account[] | undefined;
    try {
      listed = this.accounts.list();
    } catch (e) {
      this.log.warn('could not list the accounts', { error: String(e) });
    }
    const list = listed ?? [];
    if (listed) this.renewTokens(listed);
    // New logins, ones whose list couldn't be read once it's time to try
    // again, ones whose install changed (an `agy` signed in where a
    // .par ran, which offers other models) and ones read over an hour ago
    // (a model added on the lab's side) are read.
    const now = this.clock.now();
    const moved = (a: Account) => this.probedWith.has(a.id) && this.adapters[a.provider]?.binaryKey?.() !== this.probedWith.get(a.id);
    const stale = (a: Account) => this.probed.has(a.id) && !this.modelProbes.has(a.id) && now - (this.probedAt.get(a.id) ?? now) >= MODEL_LIST_REFRESH_MS;
    const fresh = new Set(list.filter((a) => (!this.probed.has(a.id) && !((this.probeRetryAt.get(a.id) ?? 0) > now)) || moved(a) || stale(a)).map((a) => a.id));
    if (fresh.size) void this.probeModels((a) => fresh.has(a.id), true);
    if (accountsKey(list) !== this.accountsShown) this.accountsChanged();
  }

  // accounts.updated, level-triggered: the first change goes out at once,
  // then at most one every ACCOUNTS_THROTTLE_MS, read when it goes so it's
  // always the latest list.
  accountsChanged(): void {
    if (this.accountsTimer || this.stopping) return;
    const wait = this.accountsSentAt + ACCOUNTS_THROTTLE_MS - this.clock.now();
    if (wait <= 0) {
      this.sendAccounts();
      return;
    }
    this.accountsTimer = this.clock.setTimeout(() => {
      this.accountsTimer = undefined;
      if (!this.stopping) this.sendAccounts();
    }, wait);
  }

  // A login's year-long token made, renewed or taken away (year-token.ts):
  // its CLIs got their token when they started, so each lets go of its
  // session (once its turn is over) and the next turn starts on the new
  // one. Else Send again after New token… runs on the old token, and its
  // refusal marks the new one out (Codex's review, 17 Nov).
  private tokenKeys = new Map<string, string>();
  // Threads whose `releaseWhenIdle` was set solely because a scan missed their
  // login; cleared if the login reappears before the session closes (#17).
  private removedLeave = new Set<string>();
  // Told after each change to the login list goes out (a token made or
  // renewed, a login added, hidden or noted): login-share.ts sends again.
  onAccountsChanged?: () => void;
  // A new thread waits here to start on Cloud (cloud-starts.ts).
  onCloudStart?: () => void;
  formatLoginNotice(accountId: string, provider: Provider, pooled = false): string {
    const where = this.ownName ?? this.cfg.sync.name ?? this.cfg.sync.runnerId ?? 'this runner';
    const lead = `${MISSING_LOGIN_PREFIX}${where}.`;
    if (this.cfg.hiddenLogins?.includes(accountId)) {
      return `${lead} The ${accountId} login is hidden. Show it on that runner or choose another login.`;
    }
    // A pool might retry on another login, so don't tell the user to resend.
    if (pooled) return `${lead} Sign in to ${providerName(provider)} there to use ${accountId} again.`;
    const action = accountId === 'codex-main' ? 'Sign in to Codex there'
      : `Reconnect the ${providerName(provider)} login ${accountId} there or choose another login`;
    return `${lead} ${action}, then send your message again.`;
  }

  createMissingLoginError(rec: ThreadRecord): MissingLoginError {
    return new MissingLoginError(this.formatLoginNotice(rec.accountId, rec.provider));
  }

  // If the user switched logins during the turn, the old refusal doesn't
  // describe the login the thread will use next.
  private findCodexSignInNotice({ rec, rt }: ThreadState): string | undefined {
    if (rec.provider !== 'codex' || (rt.sessionAccountId && rt.sessionAccountId !== rec.accountId)) return undefined;
    return this.formatLoginNotice(rec.accountId, rec.provider, Boolean(rec.poolId));
  }

  accountRemoved(accountId: string): boolean {
    if (this.accounts.get(accountId)) return false;
    return !(this.accounts as { lastScanIncomplete?: boolean }).lastScanIncomplete;
  }

  renewTokens(accounts: Account[]): void {
    const incomplete = Boolean((this.accounts as { lastScanIncomplete?: boolean }).lastScanIncomplete);
    const present = new Set(accounts.map((a) => a.id));
    // If a login that was temporarily missed reappears before its session
    // closed, undo the removal-only `leave` so a follow-up won't kill its shell.
    for (const id of [...this.removedLeave]) {
      const st = this.threads.get(id);
      if (!st || !st.rt.session) {
        this.removedLeave.delete(id);
        continue;
      }
      if (present.has(st.rec.accountId)) {
        this.removedLeave.delete(id);
        this.cli(st, { kind: 'stay' });
      }
    }
    if (!incomplete) {
      for (const id of [...this.tokenKeys.keys()]) {
        if (!present.has(id)) this.tokenKeys.delete(id);
      }
      for (const st of this.threads.values()) {
        if (!st.rt.session || present.has(st.rec.accountId)) continue;
        if (!st.rt.releaseWhenIdle) {
          this.cli(st, { kind: 'leave' });
          this.removedLeave.add(st.rec.id);
        }
        // Keep a session alive until its foreground turn and background shells end.
        if (!st.rt.turn && st.rt.tasks.length === 0) this.releaseSession(st);
        this.log.info('a login was removed; its session is released', { threadId: st.rec.id, accountId: st.rec.accountId });
      }
    }
    for (const a of accounts) {
      if (a.provider !== 'claude') continue;
      const key = JSON.stringify(a.yearToken ?? null);
      const was = this.tokenKeys.get(a.id);
      this.tokenKeys.set(a.id, key);
      if (was === undefined || was === key) continue;
      this.signIn?.noteWorked(a.id);
      for (const st of this.threads.values()) {
        if (st.rec.accountId !== a.id || !st.rt.session) continue;
        this.cli(st, { kind: 'leave' });
        if (!st.rt.turn) this.releaseSession(st);
      }
      this.log.info('a login changed its year-long token; its sessions start again on it', { accountId: a.id });
    }
  }

  sendAccounts(): void {
    // A login added, or a usage reading that shows room again, can carry
    // on a thread waiting for room in its pool.
    this.armRoomTimer();
    let listed: Account[] | undefined;
    try {
      listed = this.accounts.list();
    } catch (e) {
      this.log.warn('could not list the accounts', { error: String(e) });
    }
    const accounts = listed ?? [];
    if (listed) this.renewTokens(listed);
    // The built-in pools follow the login list.
    const pools = this.pools(accounts);
    const poolsKey = JSON.stringify(pools);
    if (poolsKey !== this.poolsShown) {
      this.poolsShown = poolsKey;
      this.notify({ method: 'pools.updated', params: { pools } });
    }
    const key = accountsKey(accounts);
    // A change that went back to what clients already have isn't news.
    if (key === this.accountsShown) return;
    this.accountsShown = key;
    this.accountsSentAt = this.clock.now();
    this.notify({ method: 'accounts.updated', params: { accounts } });
    this.onAccountsChanged?.();
  }

  // A thread folder whose thread.json can't be read: rebuild what can be
  // read from its events, rather than have it disappear. Settings that live
  // only in thread.json (folder, account, session) fall back to defaults,
  // and the next message starts a new session with a handoff note.
  rebuild(id: string): ThreadRecord | undefined {
    const log = this.store.log(id);
    if (log.lastSeq === 0) return undefined;
    // Only events that are events: the log may be another runner's (a
    // move), and a line of `null` or a number threw here at every start.
    const events = log.read(1, log.lastSeq).filter((e) => typeof e === 'object' && e !== null && typeof (e as { type?: unknown }).type === 'string');
    if (!events.length) return undefined;
    const first = events[0];
    const last = events[events.length - 1];
    const firstMsg = events.find((e) => e.type === 'user.message');
    const lastText = [...events].reverse().find((e) => e.type === 'assistant.text');
    const lastStarted = [...events].reverse().find((e) => e.type === 'turn.started');
    const open = lastStarted && !events.some((e) => e.type === 'turn.completed' && e.turnId === lastStarted.turnId);
    const lastCompleted = [...events].reverse().find((e) => e.type === 'turn.completed');
    const rewinds = events.flatMap((e) => (e.type === 'thread.rewound' ? [{ from: e.fromSeq, to: e.toSeq }] : []));
    const accountId = this.defaultAccountId();
    const rec: ThreadRecord = {
      id,
      title: firstMsg && firstMsg.type === 'user.message' && typeof firstMsg.text === 'string' ? titleFrom(firstMsg.text) : 'Untitled',
      cwd: this.cfg.defaults.cwd,
      accountId,
      // The account's own, so a Codex default never starts the Claude CLI
      // with CLAUDE_CONFIG_DIR=~/.codex.
      provider: this.accounts.get(accountId)?.provider ?? 'claude',
      // Unknown, so the safer one.
      permissionMode: 'ask',
      status: open ? 'running' : 'idle',
      createdAt: typeof first.ts === 'string' ? first.ts : this.isoNow(),
      updatedAt: typeof last.ts === 'string' ? last.ts : this.isoNow(),
      lastActivityAt: typeof last.ts === 'string' ? last.ts : this.isoNow(),
      preview: lastText && lastText.type === 'assistant.text' && typeof lastText.text === 'string' ? oneLine(lastText.text, LIMITS.previewChars) : '',
      lastSeq: log.lastSeq,
      lastSeenSeq: log.lastSeq,
      nativeSessionId: crypto.randomUUID(),
      sessionUsed: false,
      lastTurnCompletedSeq: lastCompleted?.seq ?? 0,
      queue: [],
      pendingApprovals: [],
      handoff: { fromCwd: this.cfg.defaults.cwd, fromAccountId: accountId, rebuilt: true },
      // Its events don't say which folder it was in, whether that was
      // private, nor which messages were withheld: taken for private, so
      // none of it is indexed, uploaded as archive text or shown to another model.
      wasPrivate: true,
    };
    // Each only with this thread's own copies of its files, as recoverReviews
    // takes one from the log (Daybreak 159, Gemini's second review): a moved
    // thread's log is the other runner's word.
    const reviews = new Map<string, DesignReview>();
    const media = this.store.mediaDir(id);
    for (const event of events) {
      if (event.type !== 'review.updated') continue;
      const review = fitReview(event.review, { threadId: id, now: media, final: media }, true);
      if (review) reviews.set(review.id, review);
    }
    if (reviews.size) rec.reviews = [...reviews.values()];
    const buttons = new Map<string, ReplyButton>();
    for (const event of events) if (event.type === 'button.updated') buttons.set(event.button.id, event.button);
    if (buttons.size) rec.buttons = [...buttons.values()].slice(-MAX_BUTTONS);
    if (rewinds.length) rec.rewinds = rewinds;
    if (open && lastStarted) rec.turnId = lastStarted.turnId;
    this.log.warn("thread.json was missing or corrupt; rebuilt it from the event log, and as nothing says whether it was private, it's treated as private from now on", { threadId: id });
    this.store.setAside(id);
    try {
      this.store.save(rec);
    } catch (e) {
      this.log.error('could not save a rebuilt thread', { threadId: id, error: String(e) });
    }
    const st: ThreadState = { rec, rt: newRuntime(0) };
    this.emit(st, {
      type: 'system.note',
      text: `This thread's settings couldn't be read, so its folder, account and permission mode were reset to ${rec.cwd}, ${accountId} and ask. The next message starts a new session.`,
    });
    return rec;
  }

  // Returns true if the thread was mid-turn.
  recover(st: ThreadState): boolean {
    const { rec } = st;
    // A sub-agent can't outlive the runner that started its CLI.
    this.stopSubagents(st);
    // Waiting with no turn is only a subagent's card, and that subagent is
    // gone: there's no turn to pick up again.
    const onlyCards = rec.status === 'waiting' && !rec.turnId;
    if (onlyCards) rec.status = 'idle';
    const midTurn = rec.status === 'starting' || rec.status === 'running' || rec.status === 'waiting';
    // The message that woke it, if the turn about it got as far as saying or
    // doing something: its agent has read it (runner/mail.ts, noteWakeRead).
    const wake = rec.putBack ?? rec.keepWait;
    if (midTurn && rec.turnId && wake && !wake.read) {
      const last = this.store.log(rec.id).read(Math.max(1, rec.lastSeq - 63), rec.lastSeq);
      if (last.some((e) => e.turnId === rec.turnId && (e.type === 'assistant.text' || e.type === 'reasoning' || e.type === 'tool.call'))) wake.read = true;
    }
    // "Not it, keep waiting" was stopping that turn: ended here as it would
    // have been (endPutBack). What its watcher is to sort again waits for it.
    const back = this.takePutBack(st);
    // A turn the restart cut off may never have read what it was told of
    // presses (a crash, or Codex still holding the message). One that isn't
    // mid-turn settled already, unless the runner's stop ended it (stopTurn).
    if (!midTurn) {
      this.settlePresses(rec, false);
      this.notePutBack(st, back);
    }
    if (!midTurn && rec.pendingApprovals.length === 0 && rec.queue.length === 0) return false;
    // The turn may have ended on disk just before a crash stopped
    // thread.json being saved; then it only needs its status back.
    const ended = midTurn && rec.turnId ? this.findTurnCompleted(rec.id, rec.turnId) : undefined;
    // Only a turn that completed kept what it was told (Codex's second look).
    if (midTurn && ended?.type === 'turn.completed' && ended.outcome === 'completed' && rec.wakeNews?.check && rec.wakeNews.check === rec.turnId) delete rec.wakeNews;
    if (midTurn) this.settlePresses(rec, ended?.type === 'turn.completed' && ended.outcome === 'completed');
    // thread.json can be behind the log (a crash before it was saved): a card
    // may have been answered there, and a later "expired" would replace the
    // answer. A turn that ended there closed its own cards, but a subagent's
    // outlives its turn, so go by what the log says (Codex review).
    const resolved = new Set<string>();
    if (rec.pendingApprovals.length) {
      const log = this.store.log(rec.id);
      for (const e of log.read(1, log.lastSeq)) if (e.type === 'approval.resolved') resolved.add(e.approvalId);
    }
    for (const approvalId of rec.pendingApprovals) {
      if (resolved.has(approvalId)) continue;
      this.emit(st, { type: 'approval.resolved', approvalId, decision: 'expired', message: 'The runner restarted.' }, ended ? undefined : rec.turnId);
    }
    rec.pendingApprovals = [];
    if (midTurn && ended) {
      rec.lastTurnCompletedSeq = Math.max(rec.lastTurnCompletedSeq, ended.seq);
      rec.status = ended.type === 'turn.completed' && ended.outcome === 'failed' ? 'error' : 'idle';
      rec.turnId = undefined;
    } else if (midTurn) {
      if (rec.turnId) {
        const ev = this.emit(
          st,
          { type: 'turn.completed', turnId: rec.turnId, outcome: 'interrupted', durationMs: 0, ...(back ? { turnedAway: back.id } : { error: 'The runner stopped during this turn.' }) },
          rec.turnId,
        );
        rec.lastTurnCompletedSeq = ev.seq;
        // When it was last doing something: a crash or a power cut leaves
        // no time of its own.
        if (!back) rec.stoppedMidTurn = { turnId: rec.turnId, at: rec.lastActivityAt };
      }
      rec.turnId = undefined;
      rec.status = back ? 'idle' : 'stopped';
    }
    if (midTurn && back && !(ended && this.store.log(rec.id).read(ended.seq + 1, rec.lastSeq).some((e) => e.type === 'system.note' && e.text === back.note))) this.notePutBack(st, back);
    // A snoozed or archived thread holds its queue until it comes back, and
    // nothing sends it before then anyway, so a restart (planned or not)
    // leaves it for the wake-up to send. That includes a snooze that ended
    // while the runner was down: start() wakes it straight after loading.
    // A queue held for saved user input is durable too, and one waiting to
    // start on Cloud (cloud-starts.ts); other unsent inputs were cut off.
    if (rec.queue.length && !midTurn && (rec.snoozedUntil !== undefined || rec.archivedAt !== undefined || rec.cloudStart !== undefined || this.queueHeld(st))) {
      this.markDirty(st);
      return false;
    }
    const keepSilentWake = (q: QueuedSend) => (isSilentWakeNudge(q) || (rec.reviewOf && isReviewReminder(q))) && this.bucket(rec) === 'inbox' && !rec.interruptedMessages?.length;
    const keptQueue = rec.queue.filter(q => q.reviewId || ((q.waitForRoom || keepSilentWake(q)) && !this.scheduledDelivery(st, q.turnId, 0, q.origin ?? null)?.started));
    if (rec.waitingForRoom && rec.queue.some(q => q.waitForRoom) && !keptQueue.some(q => q.waitForRoom)) delete rec.waitingForRoom;
    // A stale thread.json may still hold an input whose receipt is already
    // in the log. It was delivered; neither replay it nor call it unsent.
    rec.queue = rec.queue.filter(q => !q.reviewId && !q.waitForRoom && !keepSilentWake(q));
    if (rec.queue.length) {
      const texts = rec.queue.map((q) => q.text).filter(Boolean);
      // Someone's words, not only the runner's or a schedule's: a resume after
      // the restart mustn't talk over them (restart.ts), nor a carry-on.
      const queuedUserInput = rec.queue.some((q) => q.origin !== 'runner' && q.origin !== 'schedule');
      if (queuedUserInput) delete rec.stoppedMidTurn;
      this.emit(st, {
        type: 'system.note',
        queuedUserInput,
        text: `The runner restarted before ${rec.queue.length === 1 ? 'a queued message was' : `${rec.queue.length} queued messages were`} sent:\n\n${texts.join('\n\n')}`,
      });
      rec.queue = [];
    }
    rec.queue.push(...keptQueue);
    this.markDirty(st);
    return midTurn && !ended && !back;
  }

  findTurnCompleted(threadId: string, turnId: string): PersistedEvent | undefined {
    const log = this.store.log(threadId);
    return log
      .read(Math.max(1, log.lastSeq - 200), log.lastSeq)
      .reverse()
      .find((e) => e.type === 'turn.completed' && e.turnId === turnId);
  }

  // Called before the CLIs are killed. Turns in flight end the way startup
  // recovery would end them, rather than as failures when their CLI dies.
  // `save: false` abandons kept threads without touching thread.json or
  // events.ndjson (e.g. a draining runner whose drain file disappeared).
  async shutdown(opts?: { save?: boolean }): Promise<void> {
    this.stopping = true;
    this.dropSpare('runner stopping');
    this.tokenMaker?.stopAll();
    this.snoozeTimer?.cancel();
    this.inboxTimer?.cancel();
    this.prWatchTimer?.cancel();
    this.roomTimer?.cancel();
    this.netTimer?.cancel();
    this.rescanTimer?.cancel();
    this.accountsTimer?.cancel();
    this.liveTimer?.cancel();
    this.saveRetryTimer?.cancel();
    this.draining?.timer?.cancel();
    this.limitRecheck?.stop();
    for (const off of this.unsubs.splice(0)) off();
    if (opts?.save === false || this.drainLost()) {
      this.abandonKeptThreads();
      return;
    }
    for (const st of [...this.threads.values()]) {
      if (st.rt.deleted || this.drainLost()) break;
      try {
        this.prepareThreadForShutdown(st, false);
      } catch (e) {
        if (this.drainLost()) break;
        throw e;
      }
    }
    this.flush();
  }

  // Drops every thread in memory without writing to disk, so a draining runner
  // whose drain file vanished can never overwrite a newer thread.json.
  abandonKeptThreads(): void {
    this.dirty.clear();
    this.summaryDirty.clear();
    this.saveRetryTimer?.cancel();
    this.saveRetryTimer = undefined;
    this.liveTimer?.cancel();
    this.liveTimer = undefined;
    for (const st of this.threads.values()) {
      const { rt } = st;
      rt.deleted = true;
      rt.idleTimer?.cancel();
      rt.deltaTimer?.cancel();
      rt.ciTimer?.cancel();
      rt.wakeTimer?.cancel();
      rt.queueRetry?.cancel();
      rt.queueRetry = undefined;
      rt.turn?.interruptTimer?.cancel();
      this.cli(st, { kind: 'drop', forget: false });
      this.store.forget(st.rec.id);
    }
    this.threads.clear();
  }

  private prepareThreadForShutdown(st: ThreadState, forgetCli: boolean): void {
    const { rec, rt } = st;
    rt.idleTimer?.cancel();
    rt.deltaTimer?.cancel();
    rt.ciTimer?.cancel();
    rt.queueRetry?.cancel();
    rt.queueRetry = undefined;
    // A shell its last turn ended waiting on has ended and the CLI is still
    // to wake for it (a 90 s grace on OpenCode), or the runner's nudge for
    // one waits in the queue, which recovery would clear: stopping loses
    // either, so the next runner tells the thread, as for work the stop
    // kills, and a done card held for it isn't settled on the waiting turn
    // (Codex's and Gemini's review, 28 Nov 2026). Only where a nudge could
    // go: in the Inbox, nothing left unread by Mike, nothing queued but
    // other automatic messages (recovery clears those anyway) for a queued
    // nudge, nothing at all for a grace, and one the next runner would act
    // on: under the cap, which a queued nudge already counted itself within.
    // A queued nudge comes out either way.
    const nudges = rec.queue.filter(isUnreadShellsNudge).length;
    const unread = !rt.turn && rt.wakeTimer && this.adapters[rt.sessionProvider ?? rec.provider]?.nudgesUnreadShells ? this.unreadAwaited(st) : [];
    const queueOk = nudges > 0 ? rec.queue.every(isAutomaticInput) : rec.queue.length === 0;
    const tell = (unread.length > 0 || nudges > 0) && this.bucket(rec) === 'inbox' && !rec.interruptedMessages?.length && queueOk && (nudges > 0 || (rec.stoppedWorkWakes ?? 0) < STOPPED_WORK_WAKES);
    if (nudges > 0) this.withdrawNudge(st, { unreadShellsOnly: true });
    if (tell) {
      const what = rt.finished.filter((t) => unread.includes(t.id)).map((t) => `${t.description || t.type} (it had finished; you hadn't read its result yet)`);
      rec.stoppedWork = { what: [...(rec.stoppedWork?.what ?? []), ...(what.length ? what : ['a background shell that had finished; you hadn\'t read its result yet'])], at: this.isoNow() };
      this.markDirty(st);
    }
    // A done card held back for the wake grace: no turn can come now, so
    // it finishes (a review it's due is owed to the next runner), or a
    // stop within those 15 s would leave it unfinished for good.
    else if (!rt.turn) this.settlePendingFinish(st);
    rt.wakeTimer?.cancel();
    rt.wakeTimer = undefined;
    delete rt.awaitedShells;
    this.flushDeltas(st);
    // Output and exits from CLIs that are about to be killed no longer count.
    this.cli(st, { kind: 'drop', forget: forgetCli });
    if (rt.turn) this.stopTurn(st);
    else if (forgetCli) this.expireApprovals(st, 'The runner stopped.');
    // Killing the CLIs kills their background shells and subagents too.
    // Say so in the thread, as releaseSession does, or it would wait for
    // a result that never comes with nothing to say why.
    rt.finished = [];
    this.stopSubagents(st);
    if (rt.tasks.length) {
      const what = rt.tasks.map((t) => t.description || t.type).join('; ');
      this.rememberStoppedWork(st);
      this.cli(st, { kind: 'stopTasks' });
      try {
        this.emit(st, { type: 'system.note', text: `Stopped background work when the runner stopped: ${what}` });
      } catch (e) {
        this.log.error('could not save a note', { threadId: st.rec.id, error: String(e) });
      }
    }
  }

  // ------------------------------------------------------------- handovers
  // docs/protocol/updates.md, "Handovers".

  // Settle any active turn before closing its CLI so restart recovery can
  // carry it on.
  async stopThreadForHandover(st: ThreadState): Promise<void> {
    this.holdTurns(st.rec.id, 'handover');
    const { session, closing, turn } = st.rt;
    if (turn) {
      // Output can confirm the only input when this provider sends no
      // receipts. It cannot confirm a later message waiting in its queue.
      const onlyInputWasRead = !turn.auto && !turn.deliveryKnown && turn.modelOutput && turn.inputs?.size === 1;
      const unread = onlyInputWasRead ? [] : turn.messages.filter(id => !turn.startedMessages?.has(id));
      if (unread.length) {
        this.saveInterruptedMessages(st, { outcome: 'interrupted', durationMs: 0, unreceived: unread }, true);
      }
    }
    this.prepareThreadForShutdown(st, true);
    if (closing) {
      session?.kill();
      await closing;
    } else await session?.end({ hard: true });
  }

  // ---------------------------------------------------- stopped background work
  // docs/protocol/updates.md, "Stopped background work". A handover or restart stops
  // work the thread is counting on, usually a wait it promised to report
  // back from (1 Nov: Mike asked "Is this still going?" 4.5 hours later).
  // The note alone wakes nobody, so the next runner tells the thread.

  // From the moment a restart begins until the runner exits, a new turn
  // would only be cut off straight away, so sends and new threads are
  // refused with a message saying to send again in a moment.
  refuseNewTurns(message: string): void {
    this.refusing = message;
  }

  checkAccepting(): void {
    if (this.refusing) throw new RpcError(ErrorCode.busy, this.refusing);
  }

  stopTurn(st: ThreadState): void {
    const { rec, rt } = st;
    const turn = rt.turn!;
    if (turn.putBack) return this.endPutBack(st);
    this.noteWakeRead(st);
    this.keepHeldMessage(st);
    this.persistInProgress(st, turn.turnId);
    this.expireApprovals(st, 'The runner stopped.');
    const ev = this.emit(
      st,
      {
        type: 'turn.completed',
        turnId: turn.turnId,
        outcome: 'interrupted',
        durationMs: Math.max(0, this.clock.now() - turn.startedAt),
        error: turn.interruptRequested ? 'Interrupted.' : 'The runner stopped during this turn.',
      },
      turn.turnId,
    );
    turn.interruptTimer?.cancel();
    rt.turn = undefined;
    rec.turnId = undefined;
    rec.lastTurnCompletedSeq = ev.seq;
    rec.status = 'stopped';
    if (turn.interruptRequested) delete rec.stoppedMidTurn;
    else rec.stoppedMidTurn = { turnId: turn.turnId, at: this.isoNow() };
    // Stopped before the runner did: a wait for the network ends with it.
    if (turn.interruptRequested) this.netWait(st, { kind: 'turnEnded', turnId: turn.turnId, outcome: 'interrupted', reached: false, stopped: true });
    rec.lastActivityAt = this.isoNow();
    this.markDirty(st);
  }

  // Text that streamed but never got its complete frame is kept as what the
  // user saw.
  persistInProgress(st: ThreadState, turnId: string): void {
    const { rt } = st;
    this.flushDeltas(st);
    for (const item of rt.inProgress.values()) {
      if (!item.text) continue;
      this.emit(
        st,
        item.type === 'assistant.text'
          ? { type: 'assistant.text', itemId: item.itemId, text: item.text }
          : { type: 'reasoning', itemId: item.itemId, text: item.text },
        turnId,
      );
    }
    rt.inProgress.clear();
  }

  // ------------------------------------------------------------- listeners

  onNotification(fn: (n: Notification) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  // For the runner's neighbours (schedules.ts) to tell every client.
  publish(n: Notification): void {
    this.notify(n);
    // Whether a schedule will message a thread is part of its wait state.
    if (n.method === 'schedules.updated') this.recheckWaitStates();
  }

  // Re-sends each thread a schedule will now message by itself, or no longer
  // will (booked, paused or deleted): that's part of its wait state, and its
  // record didn't change. Compared with the last list, not with a summary,
  // as any summary made meanwhile would already have the new state.
  recheckWaitStates(): void {
    const now = new Map<string, string>();
    for (const st of this.threads.values()) if (this.hibernatesForSchedule(st.rec.id)) now.set(st.rec.id, this.workKey(st.rec.id));
    // The first time, every thread a summary has said is scheduled counts
    // as before, so the first schedule removed after a start is sent too.
    // A thread adopted since (a handover) was never in the last list: what
    // its summary said counts too.
    const before = new Map(this.scheduledThreads ?? []);
    for (const st of this.threads.values()) {
      if (before.has(st.rec.id)) continue;
      if (st.rt.waitState === 'scheduled' || st.rt.workKey) before.set(st.rec.id, st.rt.workKey ?? '');
    }
    this.scheduledThreads = now;
    for (const id of new Set([...now.keys(), ...before.keys()])) {
      if (now.get(id) === before.get(id)) continue;
      const st = this.threads.get(id);
      if (!st || st.rt.deleted) continue;
      this.markSummaryDirty(st);
      // Its card's booked check says whether it's for that work.
      this.recheckLooseEnds(st);
    }
  }

  // The threads a schedule would message, as of the last schedules.updated.
  // Each with the work it watches (workKey), as that decides its section and words.
  private scheduledThreads?: Map<string, string>;

  // The soonest booked schedule that will message the thread.
  nextSchedule(threadId: string, only: (s: Schedule) => boolean = () => true): Schedule | undefined {
    return (this.schedulesFor?.(threadId) ?? [])
      .filter((x) => x.threadId === threadId && !x.paused && !x.finishedAt && x.nextRunAt && !Number.isNaN(Date.parse(x.nextRunAt)) && only(x))
      .sort((a, b) => Date.parse(a.nextRunAt!) - Date.parse(b.nextRunAt!))[0];
  }

  scheduled(threadId: string): boolean {
    return this.nextSchedule(threadId) !== undefined;
  }

  // Whether a booked schedule moves this thread under Hibernating.
  hibernatesForSchedule(threadId: string): boolean {
    return this.scheduled(threadId);
  }

  // The thread's own work that a schedule it booked watches (waitingFor),
  // and when it's looked at. The soonest, when several do. A one-off's time
  // is its own; a repeating one's next run is only the next look, so its
  // line says how often instead.
  workWatched(threadId: string): { what: string; line: string } | undefined {
    const sc = this.nextSchedule(threadId, (x) => Boolean(x.waitingFor));
    if (!sc?.waitingFor) return undefined;
    const every = sc.cron && /^Every (?:\d+ )?(?:minutes?|hours?)\b/.test(sc.whenText) ? sc.whenText.replace(/^E/, 'e').replace(/ \(.*\)$/, '') : undefined;
    const line = every ? `Checked ${every}. Carries on by itself once it's over.` : sc.cron ? "Checked regularly. Carries on by itself once it's over." : `Checks again: ${sc.whenText.replace(/^Once, /, '')}.`;
    return { what: sc.waitingFor, line };
  }

  private workKey(threadId: string): string {
    return workKeyOf(this.workWatched(threadId)) ?? '';
  }

  // The line for a move into or out of Hibernating for a schedule, once
  // the summary that saw it is made. Checked again, as a turn may have
  // started in between.
  sayScheduled(st: ThreadState, into: boolean): void {
    if (st.rt.deleted || this.stopping || this.refusing || this.draining) return;
    if ((st.rt.waitState === 'scheduled') !== into) return;
    // Its schedule's own message already woke it: the state above was worked
    // out just before that turn began, and the line came out under the
    // message saying a schedule would bring it back that same minute (Mike,
    // 18 Dec 2026: "Hibernating until", the check, then "Moved to
    // Hibernating").
    if (into && (st.rt.turn || st.rec.queue.length > 0)) return;
    const now = this.clock.now();
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (!into) {
      // Out for news while its schedule is still booked (a turn's reply, a
      // wake): that has its own line, and "no schedule is booked" would be
      // wrong (25 Nov 2026).
      if (this.scheduled(st.rec.id)) return;
      this.emit(st, { type: 'system.note', text: unscheduledNote({ now, timeZone }) });
      return;
    }
    const next = this.nextSchedule(st.rec.id);
    this.emit(st, { type: 'system.note', text: scheduledNote({ title: next?.title, next: next?.nextRunAt ? Date.parse(next.nextRunAt) : undefined, now, timeZone }) });
  }

  private waitState(st: ThreadState, sum: ThreadSummary): WaitState {
    // A message already taken and about to start a turn (a wake waiting on
    // the folder's settings look, rt.preLook) isn't
    // "nothing needs you": without this the thread read as Hibernating, with
    // its line, for the moment before the turn began (Gemini's review, 26 Nov
    // 2026).
    const starting = st.rec.queue.length > 0 && !st.rt.turn;
    return waitStateOf(sum, {
      now: this.clock.now(),
      scheduled: this.hibernatesForSchedule(st.rec.id) && !starting,
      queued: this.queueStarts(st),
      agentSnooze: Boolean(st.rec.snoozedByAgent) || st.rec.wakeWhen?.by === 'agent',
    });
  }

  // A message from Mike (or another thread) waits in the queue and will
  // start a turn by itself: waitStateOf's `queued`, so the thread is under
  // Running at once rather than in the Inbox while a busy Mac gets to it
  // (Mike, 1 Dec 2026). Only when nothing kickQueue waits on for a person
  // or for long is in the way: any hold, a deferred
  // schedule at the front, a saved cancellation ahead of a reminder, or a
  // start that failed (Codex's and Gemini's review). A schedule's or the
  // runner's own input doesn't count.
  private queueStarts(st: ThreadState): boolean {
    const { rec, rt } = st;
    if (!rec.queue.some((q) => !isAutomaticInput(q) && !q.waitForRoom)) return false;
    // Being started on Cloud (cloud-starts.ts).
    if (rec.cloudStart?.step === 'starting') return true;
    if (rt.holds?.size || rt.queueFailed) return false;
    const head = rec.queue[0]!;
    // A deferred schedule at the front starts only when the room timer or
    // a message kicks it, whatever its flag says: turning Carry on at reset
    // off and on again leaves it 'reset' with no wait and no kick
    // (OpenCode's review, 1 Dec 2026).
    if (head.waitForRoom) return false;
    return !(isAutomaticInput(head) && rec.interruptedMessages?.length);
  }

  // Turn ends and folder moves, for the librarian.
  onThreadActivity(fn: (a: ThreadActivity) => void): () => void {
    this.activity.add(fn);
    return () => this.activity.delete(fn);
  }

  tellActivity(a: ThreadActivity): void {
    for (const fn of this.activity) {
      try {
        fn(a);
      } catch (e) {
        this.log.error('activity listener failed', { error: String(e) });
      }
    }
  }

  // ---------------------------------------------------- for projects.ts

  notify(n: Notification): void {
    // A kept thread's summary changing can be it becoming free to go.
    if (this.draining && n.method === 'thread.updated') this.queueHandoverCheck();
    for (const fn of this.listeners) {
      try {
        fn(n);
      } catch (e) {
        this.log.error('listener failed', { error: String(e) });
      }
    }
  }

  notice(level: 'info' | 'warning' | 'error', message: string): void {
    this.notify({ method: 'runner.notice', params: { level, message } });
  }

  // A notice about startup, also sent to clients that connect in the next
  // few minutes (the app is rarely connected while the runner starts).
  startupNotice(level: 'info' | 'warning' | 'error', message: string): void {
    this.startupNotices.push({ level, message });
    this.notice(level, message);
  }

  // Sent to each client after its hello.
  noticesForNewClient(): { level: 'info' | 'warning' | 'error'; message: string }[] {
    const out = this.clock.now() - this.startedAt < STARTUP_NOTICE_MS ? [...this.startupNotices] : [];
    if (!fs.existsSync(this.cfg.claudePath)) {
      out.push({ level: 'error', message: `The claude CLI isn't at ${this.cfg.claudePath}, so no Claude turn can start. Install Claude Code, or set claudePath in runner.json.` });
    }
    return out;
  }

  // --------------------------------------------------------------- queries

  hello(): { runnerVersion: string; protocol: number; accounts: Account[]; providers: ProviderInfo[]; pools: Pool[]; defaults: RunnerDefaults; clis?: CliStatus[] } {
    const accounts = this.accounts.list();
    const pools = this.pools(accounts);
    const defaults: RunnerDefaults = { cwd: this.cfg.defaults.cwd, accountId: this.defaultAccountId(accounts) };
    const poolId = this.defaultPoolId(pools, this.usable(accounts), defaults.accountId);
    if (poolId) defaults.poolId = poolId;
    // `model` is Claude's, for apps that predate `models`.
    const claudeModel = this.defaultModelFor('claude');
    if (claudeModel) defaults.model = claudeModel;
    if (this.cfg.defaults.models) defaults.models = { ...this.cfg.defaults.models };
    if (this.cfg.defaults.efforts) defaults.efforts = { ...this.cfg.defaults.efforts };
    // The app's composer starts a new thread on it.
    if (this.cfg.defaults.permissionMode) defaults.permissionMode = this.cfg.defaults.permissionMode;
    const out: ReturnType<Runner['hello']> = { runnerVersion: RUNNER_VERSION, protocol: PROTOCOL_VERSION, accounts, providers: providersForHello(), pools, defaults };
    const clis = this.cliList();
    if (clis) out.clis = clis;
    return out;
  }

  // The account a thread made without one starts on (tb new, create_thread,
  // schedules) and hello's defaults.accountId: the one with the most room
  // among the last-used account's provider (usage.ts, pickAccount), worked
  // out again each time so it follows usage. Without usage it's the last
  // one used.
  defaultAccountId(all = this.accounts.list()): string {
    // Only accounts this runner can start a CLI for, and not a login only
    // pools kept for certain folders hold: that's for their folders' work.
    const pools = this.pools(all);
    const keptOnly = (id: string) => {
      const holding = pools.filter((p) => p.accountIds.includes(id));
      return holding.length > 0 && holding.every((p) => p.folders?.length);
    };
    const runnable = all.filter((a) => this.adapters[a.provider]);
    const open = runnable.filter((a) => !keptOnly(a.id));
    const json = peekRunnerJson(this.cfg.home).defaults;
    const accounts = open.length && !json?.keepAccount ? open : runnable;
    const saved = json?.accountId ?? this.cfg.defaults.accountId;
    const last = saved && accounts.some((a) => a.id === saved) ? saved : (accounts.find((a) => a.id === 'claude-main')?.id ?? accounts[0]?.id);
    // A dev runner's keepAccount pins its login, unless that login's plan
    // has ended: every turn there fails, so the usual pick moves off it.
    if (json?.keepAccount && last && !accounts.find((a) => a.id === last)?.planEnded) return last;
    let picked: string | undefined;
    try {
      picked = this.pickAccount(accounts, last);
    } catch (e) {
      this.log.warn('could not pick an account', { error: String(e) });
    }
    if (picked && accounts.some((a) => a.id === picked)) return picked;
    return last ?? 'claude-main';
  }

  // What a thread on this provider gets when it names no model: the
  // runner's default for that provider, or for Claude the older single
  // default. Undefined means the account's own.
  defaultModelFor(provider: Provider): string | undefined {
    return this.cfg.defaults.models?.[provider] ?? (provider === 'claude' ? this.cfg.defaults.model : undefined);
  }

  defaultEffortFor(provider: Provider): EffortLevel | undefined {
    return this.cfg.defaults.efforts?.[provider];
  }

  // ------------------------------------------------------------------ pools
  // docs/protocol/settings.md, "Pools". The rules are in pools.ts; this is where
  // they meet threads.

  // With ids, only those threads (threads.list's ids): a draining runner
  // looking one up mustn't be sent all 900 (docs/protocol/updates.md, "Handovers").
  list(include: ('inbox' | 'snoozed' | 'archived')[] = ['inbox'], ids?: string[]): ThreadSummary[] {
    const want = new Set(include);
    const out: ThreadSummary[] = [];
    const states = ids ? [...new Set(ids)].flatMap((id) => this.threads.get(id) ?? []) : this.threads.values();
    for (const st of states) {
      if (want.has(this.bucket(st.rec))) out.push(this.summary(st));
    }
    return sortByActivity(out);
  }

  // Thread ids across every bucket without building summaries or touching
  // patches (used by sync heartbeats, cache seeding and pruning).
  listedIds(): string[] {
    return [...this.threads.keys()];
  }

  // Summaries only for threads that have ever been shared, so cached sync
  // startup doesn't summarise thousands of unshared archived threads.
  sharedSummaries(): ThreadSummary[] {
    const out: ThreadSummary[] = [];
    for (const st of this.threads.values()) {
      if (!st.rec.share) continue;
      out.push(this.summary(st));
    }
    return out;
  }

  // Threads a schedule or the runner itself started since `since` (ms),
  // archived ones too, for Recipes' run counts (recipes.ts): only those are
  // summarised, as it looks every 30 seconds and a runner can have thousands
  // of threads.
  recipeRunsSince(since: number): ThreadSummary[] {
    const out: ThreadSummary[] = [];
    for (const st of this.threads.values()) {
      if ((st.rec.schedule || st.rec.startedBy?.kind === 'runner') && Date.parse(st.rec.createdAt) >= since) out.push(this.summary(st));
    }
    return out;
  }

  bucket(rec: ThreadRecord): 'inbox' | 'snoozed' | 'archived' {
    return placeBucket(placeOf(rec), this.clock.now());
  }

  search(query: string, limit = 50): ThreadSummary[] {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const out: ThreadSummary[] = [];
    for (const st of this.threads.values()) {
      const hay = `${st.rec.title}\n${st.rec.preview}\n${st.rec.keywords ?? ''}`.toLowerCase();
      if (words.every((w) => hay.includes(w))) out.push(this.summary(st));
    }
    return sortByActivity(out).slice(0, Math.max(0, Math.floor(limit)));
  }

  // For end_turn's handler: whether the Stop hook sent the running turn back
  // to call it.
  endTurnNudged(threadId: string): boolean {
    return this.threads.get(threadId)?.rt.turn?.endTurnNudged === true;
  }

  // For end_turn's handler: whether the Stop hook sent the running turn back
  // for a card its reply asked for, so this call isn't a repeat.
  cardReopened(threadId: string): boolean {
    return this.threads.get(threadId)?.rt.turn?.cardReopened === true;
  }
  // ...for dead file links in its reply: the reply written doesn't stand.
  replyRewrite(threadId: string): boolean {
    return this.threads.get(threadId)?.rt.turn?.replyRewrite === true;
  }

  // For end_turn's handler: event seq where an earlier CLI part of this turn
  // ended with queued messages left to answer (so events at or before it
  // belong to the earlier part, not this one).
  replyResetSeq(threadId: string): number | undefined {
    return this.threads.get(threadId)?.rt.turn?.replyResetSeq;
  }

  // For end_turn's handler: whether a message sent into the running turn is
  // one the agent can't have read when it wrote the call (needs.ts,
  // UNREAD_MESSAGE). It counts as a refusal for each (adapters/types.ts).
  // A message from another thread (send_message's line), by its short id.
  // Not the brief a thread started with (create_thread's has the same line),
  // nor a report from a thread this one started, here or on another Mac
  // (far-reports.ts).
  private noteFromThread(st: ThreadState, turn: Turn, text: string, seq: number): void {
    const id8 = senderPrefix(text);
    if (!id8 || seq === this.store.log(st.rec.id).firstSeq || FAR_REPORT.test(text)) return;
    for (const o of this.threads.values()) if (o.rec.id.startsWith(id8) && o.rec.startedBy?.kind === 'thread' && o.rec.startedBy.threadId === st.rec.id) return;
    (turn.fromThreads ??= new Set()).add(id8);
  }

  // Another thread told this one its work is done, and its agent archives
  // it: never over a reply to Mike's own message he hasn't seen yet, as
  // Quiet inbox keeps those (runner/inbox-guess.ts, unseenAnswerWhy). Not
  // in a turn with a message of his, which is his to judge. `seq`: where
  // this turn's reply ends (earlierAnswer reads back from before it).
  hidesUnseenAnswer(st: ThreadState, turn: Turn, seq: number): boolean {
    return Boolean(turn.fromThreads?.size && !turn.byMike && unseenAnswerWhy(st, earlierAnswer(this, st, seq)));
  }

  // For end_turn (threadbear-mcp.ts, settledHereNudge): the threads that
  // messaged this turn, and whether archiving would hide an unread answer.
  threadMessages(threadId: string): { from: string[]; hidesAnswer: boolean } | undefined {
    const st = this.threads.get(threadId);
    const turn = st?.rt.turn;
    if (!st || !turn?.fromThreads?.size) return undefined;
    return { from: [...turn.fromThreads], hidesAnswer: this.hidesUnseenAnswer(st, turn, this.store.log(threadId).lastSeq + 1) };
  }

  unreadMessage(threadId: string): boolean {
    return this.threads.get(threadId)?.rt.session?.unreadMessage?.() === true;
  }

  // For end_turn's handler: the thread's shell jobs still running, when
  // their end wakes it, so asks can wait for them (needs.ts, JOBS_NUDGE).
  // Codex doesn't wake for them, so its asks go to Mike at once.
  shellJobs(threadId: string): string[] {
    const st = this.threads.get(threadId);
    return st ? this.wakingShells(st).map((t) => t.description || t.type) : [];
  }

  // For end_turn's handler: shells still open on a CLI that doesn't wake
  // when background work ends (Codex). Combines earlier-turn background
  // shells with commands still open in the current turn that turn/completed
  // will promote to background shells (needs.ts, OPEN_SHELLS_NUDGE).
  openShells(threadId: string): string[] {
    const st = this.threads.get(threadId);
    if (!st || this.wakes(st)) return [];
    return [
      ...st.rt.tasks.filter((t) => t.kind === 'shell').map((t) => t.description || t.type),
      ...(st.rt.session?.openShells?.() ?? []),
    ];
  }

  private wakes(st: ThreadState): boolean {
    return this.adapters[st.rt.sessionProvider ?? st.rec.provider]?.wakesAfterTasks !== false;
  }

  private wakingShells(st: ThreadState): ThreadState['rt']['tasks'] {
    return this.wakes(st) ? st.rt.tasks.filter((t) => t.kind === 'shell') : [];
  }

  // The jobs a turn's asks wait for: its shell jobs still running as it
  // ends, by id, so a dev server started later (or one left after the
  // landing has gone) doesn't hold them. None on a CLI that doesn't wake
  // when its jobs end (Codex): nothing would bring the asks back.
  private afterJobs(st: ThreadState, said: { afterJobs?: true }): { afterJobs?: string[] } {
    if (!said.afterJobs) return {};
    const ids = this.wakingShells(st).map((t) => t.id);
    return ids.length ? { afterJobs: ids } : {};
  }

  // For end_turn's handler: asks the last turn held back for its jobs
  // (askWhen "jobsEnd") that Mike hasn't ticked, so the turn a job's end
  // opens doesn't end with needs "nothing" and lose them (HELD_NUDGE).
  heldAsks(threadId: string): string[] {
    // Whatever turn it's from: a turn that failed since leaves the record
    // as it was, and the asks are still unseen.
    const n = this.threads.get(threadId)?.rec.needs;
    if (!n?.afterJobs) return [];
    // Nor ones handled elsewhere meanwhile (a rule settled in Librarian, an
    // ask he answered in another thread): asking those again undoes that.
    const ticked = new Set([...(n.ticked ?? []), ...(n.resolved ?? [])]);
    return (n.asks ?? []).filter((_, i) => !ticked.has(i)).map((a) => a.action);
  }

  // Whether a job the last turn's asks wait for is still going, or has just
  // finished with its result still to be read (the wake grace).
  private asksHeld(st: ThreadState): boolean {
    const { rec, rt } = st;
    const ids = rec.needs?.seq === rec.lastTurnCompletedSeq ? rec.needs.afterJobs : undefined;
    if (!ids?.length) return false;
    // All of them: the first to end opens a turn, and if none comes the
    // asks are Mike's, rather than waiting on a dev server named with it.
    const going = new Set([...rt.tasks, ...(rt.wakeTimer ? rt.finished : [])].map((t) => t.id));
    return ids.every((id) => going.has(id));
  }

  // Whether a shell the last turn left running without end_turn is still
  // going, or has just ended with its result about to be read (awaitedShells).
  // Only with no card for the last turn: asks it carried for jobs
  // (afterJobs) go by asksHeld, as the sections do.
  private awaitingShells(st: ThreadState, card: boolean): boolean {
    const { rec, rt } = st;
    if (card) return false;
    // Its nudge is queued (a draining runner's goes across first): not Mike's yet.
    if (rec.queue.some(isWakeNudge)) return true;
    const ids = rt.awaitedShells;
    if (!ids?.length) return false;
    // One still running, or one ended and unread with its wake grace on.
    // An ended one is kept only until read (pruneAwaited), so a grace then
    // is for it, even one whose finished list a grace that ran out mid-turn
    // emptied (Gemini's review, 28 Nov 2026).
    const going = new Set(rt.tasks.map((t) => t.id));
    return ids.some((id) => going.has(id)) || (Boolean(rt.wakeTimer) && ids.some((id) => !going.has(id)));
  }

  // The awaited shells whose results have been read (a wake turn opened)
  // or never will be (the grace ran out with no turn going) come off.
  private pruneAwaited(st: ThreadState): void {
    const { rt } = st;
    if (!rt.awaitedShells) return;
    const going = new Set(rt.tasks.map((t) => t.id));
    const left = rt.awaitedShells.filter((id) => going.has(id));
    if (left.length) rt.awaitedShells = left;
    else delete rt.awaitedShells;
  }

  // For end_turn's handler: whether the thread's CLI still runs background
  // jobs or sub-agents of its own whose end wakes it (threadbear-mcp.ts,
  // projectStepNote). Codex doesn't wake for them (wakesAfterTasks).
  ownWorkRunning(threadId: string): boolean {
    const st = this.threads.get(threadId);
    if (!st || this.adapters[st.rt.sessionProvider ?? st.rec.provider]?.wakesAfterTasks === false) return false;
    return st.rt.tasks.length > 0 || Boolean(st.rec.subagents?.some((a) => a.status === 'running'));
  }

  get(threadId: string): ThreadSummary {
    return this.summary(this.mustGet(threadId), { loadPatches: true });
  }

  // Summary without forcing folder patch reads on untouched archived threads
  // (used by ConvexSync so error retries and share checks don't warm patches
  // across thousands of archived threads).
  peek(threadId: string): ThreadSummary {
    return this.summary(this.mustGet(threadId));
  }

  // Whether the thread is currently hibernating for a sleep that shouldn't be
  // cut short by a stale app-restart watch (Hibernate B3): Mike's own timed/
  // words snooze, runner restart/release, or waitFor threads. Agent backstop
  // snoozes (`by: 'agent'`) and `runs` (e.g. wait_for_app_restart paired with
  // end_turn snooze/waitForRuns) still wake on app restart.
  isHibernatingForOtherThanApp(threadId: string): boolean {
    const st = this.threads.get(threadId);
    if (!st) return false;
    const place = placeOf(st.rec);
    if (place.kind !== 'snoozed') return false;
    const until = Date.parse(place.sleep.until);
    if (Number.isFinite(until) && until <= this.clock.now()) return false;
    const kind = place.sleep.for;
    if (kind.kind === 'app' || kind.kind === 'runs') return false;
    if (kind.kind === 'time' && kind.by === 'agent') return false;
    if (kind.kind === 'words' && kind.wakeWhen.by === 'agent') return false;
    return true;
  }

  private subagentReads = new SubagentTranscripts();

  // A thread's queue, for a resume after a restart to find its own copy
  // there (restart.ts, resumeOne).
  queuedMessages(threadId: string): ReadonlyArray<Readonly<QueuedSend>> {
    return this.mustGet(threadId).rec.queue;
  }

  replaceQueuedText(threadId: string, turnId: string, text: string): void {
    const st = this.mustGet(threadId);
    const queued = st.rec.queue.find((q) => q.turnId === turnId);
    if (!queued) return;
    queued.text = text;
    this.markDirty(st);
  }
  private opencodeSubagentReads = new OpencodeSubagentTranscripts();

  // What a sub-agent has done so far, from the CLI's transcript of it.
  subagent(threadId: string, subagentId: string): { subagent?: Subagent; events: PersistedEvent[] } {
    const st = this.mustGet(threadId);
    const { rec } = st;
    const known = rec.subagents?.find((a) => a.id === subagentId);
    const cwd = known?.cwd ?? rec.cwd;
    const account = this.accounts.get(known?.accountId ?? rec.accountId);
    const sessionId = known?.sessionId ?? rec.nativeSessionId;
    const ctx = fileContext(cwd, this.store.mediaDir(rec.id), path.join(this.store.blobsDir(rec.id), 'subagents'));
    const isOpencode = account?.provider === 'opencode' || (!account && rec.provider === 'opencode');
    let read: ReturnType<typeof readSubagentTranscript>;
    if (isOpencode) {
      if (!sessionId) throw new RpcError(ErrorCode.subagentNotFound, `There's no record of sub-agent ${subagentId} in this thread`);
      let opencodeRead: ReturnType<OpencodeSubagentTranscripts['read']>;
      try {
        opencodeRead = this.opencodeSubagentReads.read(this.opencodeDbPath ?? defaultOpencodeDb(), sessionId, subagentId, ctx);
      } catch (e) {
        throw new RpcError(ErrorCode.subagentNotFound, `Couldn't read sub-agent ${subagentId}'s transcript: ${String(e)}`);
      }
      if (!opencodeRead) throw new RpcError(ErrorCode.subagentNotFound, `There's no record of sub-agent ${subagentId} in this thread`);
      read = opencodeRead;
    } else {
      const file = account && sessionId ? this.subagentTranscript(account.configDir, cwd, sessionId, subagentId) : null;
      if (!file) throw new RpcError(ErrorCode.subagentNotFound, `There's no record of sub-agent ${subagentId} in this thread`);
      try {
        read = this.subagentReads.read(file, ctx);
      } catch (e) {
        throw new RpcError(ErrorCode.subagentNotFound, `Couldn't read sub-agent ${subagentId}'s transcript: ${String(e)}`);
      }
    }
    const now = this.isoNow();
    const events = read.events.map((e, i) => ({ seq: i + 1, ts: e.ts ?? now, threadId, ...e.body }) as PersistedEvent);
    // The transcript is the one place that has its effort, and has its model
    // for a sub-agent the live stream didn't report one for (a resumed CLI).
    if (known && ((read.model && known.model !== read.model) || (read.effort && known.effort !== read.effort))) {
      if (read.model) known.model = read.model;
      if (read.effort) known.effort = read.effort;
      this.markDirty(st);
    }
    return known ? { subagent: publicSubagent(known), events } : { events };
  }

  events(threadId: string, opts: { afterSeq?: number; beforeSeq?: number; limit?: number } = {}) {
    const st = this.mustGet(threadId);
    const log = this.store.log(threadId);
    const last = log.lastSeq;
    if (st.rec.lastSeq !== last) st.rec.lastSeq = last;
    const limit = Math.min(Math.max(1, opts.limit ?? LIMITS.defaultEventsLimit), 10_000);
    let from: number;
    let to: number;
    if (opts.afterSeq !== undefined) {
      from = Math.max(opts.afterSeq + 1, log.firstSeq);
      to = Math.min(last, opts.beforeSeq !== undefined ? opts.beforeSeq - 1 : last, from + limit - 1);
    } else if (opts.beforeSeq !== undefined) {
      to = Math.min(last, opts.beforeSeq - 1);
      from = Math.max(1, to - limit + 1);
    } else {
      to = last;
      from = Math.max(1, last - limit + 1);
    }
    const events = log.read(from, to);
    // Flush first so inProgress holds exactly what subscribers have seen.
    this.flushDeltas(st);
    return {
      events,
      firstSeq: events.length ? events[0].seq : 0,
      lastSeq: events.length ? events[events.length - 1].seq : last,
      inProgress: [...st.rt.inProgress.values()].filter((i) => i.text),
    };
  }

  // Backlog for a subscriber, read in the same tick it starts listening so
  // nothing falls between the replay and the live stream.
  backlog(threadId: string, afterSeq = 0): { events: PersistedEvent[]; inProgress: InProgressItem[] } {
    const st = this.mustGet(threadId);
    this.flushDeltas(st);
    const log = this.store.log(threadId);
    if (st.rec.lastSeq !== log.lastSeq) st.rec.lastSeq = log.lastSeq;
    return {
      events: log.read(afterSeq + 1, log.lastSeq),
      inProgress: [...st.rt.inProgress.values()].filter((i) => i.text),
    };
  }

  // ------------------------------------------------------------- mutations

  // The first user.message's text and the first assistant.text after it,
  // read a page at a time from the start: both are nearly always within
  // the first few events, and a long thread's log is large.
  opening(id: string, rec?: Pick<ThreadRecord, 'rewinds' | 'withheldSeqs'>): { text?: string; images?: number; reply?: string } {
    const log = this.store.log(id);
    let text: string | undefined;
    let images = 0;
    const start = log.firstSeq;
    for (let from = start; from <= Math.min(log.lastSeq, start + 499); from += 50) {
      for (const e of log.read(from, from + 49)) {
        if (rec && cutOut(rec, e.seq)) continue;
        if (text === undefined && e.type === 'user.message') {
          text = e.text;
          images = e.images?.length ?? 0;
        } else if (text !== undefined && e.type === 'assistant.text' && e.text.trim()) return { text, images, reply: e.text };
      }
    }
    return { text, images };
  }

  // origin "runner" marks a message the runner sends by itself (restart.ts),
  // "schedule" one a schedule sent (schedules.ts). `queue` keeps it out of a
  // running turn: it waits and starts its own.
  // Cache only the keys looked up. New deliveries search backwards through
  // their possible lifetime, rather than parsing the thread's whole history.
  private scheduledMessages = new WeakMap<EventLog, Map<string, { through: number; since: number; message?: ScheduledDelivery }>>();

  private scheduledMessage(st: ThreadState, messageId: string, since: number) {
    const delivery = this.scheduledDelivery(st, messageId, since);
    // A receipt acknowledges delivery without supplying a user.message row.
    return delivery && 'seq' in delivery ? delivery : undefined;
  }

  private scheduledDelivery(st: ThreadState, messageId: string, since: number, origin: MessageOrigin | null = 'schedule'): ScheduledDelivery | undefined {
    // A schedule/request may have been timestamped by another runner.
    since = Math.max(0, since - 5 * 60_000);
    const log = this.store.log(st.rec.id);
    let index = this.scheduledMessages.get(log);
    if (!index) { index = new Map(); this.scheduledMessages.set(log, index); }
    const cacheKey = `${origin}:${messageId}`;
    const cached = index.get(cacheKey);
    if (cached?.message?.started && cached.through <= log.lastSeq) return cached.message;
    if (cached?.through === log.lastSeq && cached.since <= since) return cached.message;
    const last = log.lastSeq;
    // A miss already checked the prefix for this time window. Streaming
    // after it only makes the appended suffix new work. A wider window or
    // a shorter log must search again from the beginning.
    const reuse = cached && cached.through <= last && cached.since <= since;
    const from = reuse ? cached.through + 1 : 1;
    let message = reuse ? cached.message : undefined;
    let started = message?.started ?? false;
    const finish = () => {
      const found = message?.superseded ? message : message && { ...message, started };
      index.set(cacheKey, { through: last, since, message: found });
      return found;
    };
    for (let to = last; to >= from; to -= 128) {
      const events = log.read(Math.max(from, to - 127), to);
      for (let i = events.length - 1; i >= 0; i--) {
        const e = events[i];
        if (e.type === 'system.note' && e.supersededReminder === messageId) {
          message = { superseded: true, started: true };
          started = true;
          return finish();
        }
        if (e.turnId === messageId) {
          if (e.type === 'turn.started') {
            started = true;
            if (message) return finish();
          }
          if (e.type === 'user.message' && e.origin === (origin ?? undefined)) {
            message = { seq: e.seq, started, text: e.text, images: e.images };
            return finish();
          }
        }
        if (Date.parse(e.ts) < since) return finish();
      }
    }
    return finish();
  }

  findScheduledSend(threadId: string, scheduleId: string, run?: string, since = 0, origin: MessageOrigin = 'schedule'): { turnId: string } | undefined {
    if (!run) return undefined;
    const st = this.mustGet(threadId);
    const turnId = scheduledMessageId(threadId, scheduleId, run);
    if (st.rec.queue.some((q) => q.turnId === turnId) || this.scheduledDelivery(st, turnId, since, origin)?.started) return { turnId };
    return undefined;
  }

  // `outside`: the thread that made it is held back by outside content, so
  // this one is too (runner/outside.ts).
  sendScheduled(threadId: string, text: string, scheduleId: string, run?: string, since = 0, preserve?: boolean, ceiling?: PermissionMode, outside?: string): { turnId: string } {
    const prior = this.findScheduledSend(threadId, scheduleId, run, since);
    if (prior) return prior;
    const messageId = run ? scheduledMessageId(threadId, scheduleId, run) : undefined;
    // Deleted while this was on its way (a handover's fallback, a retry):
    // an idle thread would start it straight away, past prepareQueue.
    if (this.wasScheduleDeleted(scheduleId)) return { turnId: messageId ?? crypto.randomUUID() };
    const logged = messageId ? this.scheduledMessage(this.mustGet(threadId), messageId, since) : undefined;
    // A partial start retries the original logged input, including its check
    // output, so the model reads exactly what the transcript shows.
    return this.send(threadId, logged?.text ?? text, logged?.images ?? [], { origin: 'schedule', scheduleId, queue: true, ...(preserve !== undefined ? { preserveSchedule: preserve } : {}), ...(messageId ? { messageId, scheduledSince: since } : {}), ...(ceiling !== undefined ? { ceiling } : {}), ...(outside ? { outside } : {}) });
  }

  send(threadId: string, text: string, images: ImageRef[] = [], opts: SendOptions = {}): { turnId: string; held?: true } {
    const st = this.mustGet(threadId);
    this.checkAccepting();
    // A thread a draining runner is letting go of is about to be the new
    // runner's; a message queued here now would be lost on the way. The Mac
    // app sends it again on the new runner by these words
    // (AppModel.turnedAwayByRestart), so keep them.
    if (this.draining && !this.draining.keep.has(threadId)) throw new RpcError(ErrorCode.busy, 'The runner is handing over to a new one; send again in a moment.');
    // Packed for a move: what goes with it has been read, so a message
    // queued here now would be put away with this copy while its sender was
    // told it went. Refused instead (a phone's command fails with this);
    // before the pack it waits in the queue and moves with the thread.
    if (movingPacked(st.rt.moving)) throw new RpcError(ErrorCode.busy, PACKED_REFUSAL);
    if (!text && images.length === 0 && !opts.videos?.length) throw new RpcError(ErrorCode.badParams, 'text or images required');
    if ((opts.fastOnce || opts.persistentOnce) && st.rt.turn) throw new RpcError(ErrorCode.busy, 'A turn is already running. Send normally to add to it.');
    if (opts.sender) this.checkSender(opts.sender);
    // Its turn was made up; a real agent picking it up would only be lost.
    if (st.rec.sample) throw new RpcError(ErrorCode.badParams, "This is one of the tour's sample threads, so nothing can be sent to it. Start a new thread to try it for real.");
    checkImages(images);
    checkVideos(opts.videos ?? []);
    // A report to the thread that started the sender, kept until its other
    // threads finish (runner/nested.ts).
    if (this.holdReport(st, text, images, opts)) return { turnId: crypto.randomUUID(), held: true };
    // Another thread's message, allowed for this thread as it is now: if
    // it waits in the queue while Mike raises this thread, it's held as it
    // leaves (runner/ceiling.ts).
    // A move's `then` too: move_thread can send it to another thread.
    if (opts.ceiling === undefined && !opts.origin && sentByAgent(text)) opts = { ...opts, ceiling: this.agentCeiling(st) };
    // Mike writing: anything held goes in first, so he and it see the same.
    if (fromMike(text, opts) && st.rec.heldReports?.length) this.deliverHeld(st);
    st.rt.authRefused?.clear();
    return { turnId: this.sendTo(st, text, images, opts) };
  }

  sendTo(st: ThreadState, text: string, images: ImageRef[], opts: SendOptions = {}): string {
    const { rec, rt } = st;
    // Signed by a thread outside content holds back (send_message's line,
    // a button's, a relayed one's): it holds this one back too, whichever
    // way it came (runner/outside.ts).
    const signer = !opts.outside ? senderPrefix(text) : undefined;
    const signerMark = signer ? this.markOfId8(signer) : undefined;
    if (signerMark) opts = { ...opts, outside: signerMark };
    // Written with less access than it has now: Mike's to read, not its
    // agent's (runner/ceiling.ts). Checked again as it leaves the queue.
    if (!this.underCeiling(st, opts.ceiling)) {
      this.withholdMessage(st, { text, origin: opts.origin, scheduleId: opts.scheduleId, ...(opts.origin === 'runner' ? { reply: opts.reply } : {}) });
      return opts.messageId ?? crypto.randomUUID();
    }
    if (opts.answers?.length && fromMike(text, opts)) {
      try {
        this.settleRuleAnswers(st, opts.answers, opts.askViews);
      } catch (e) {
        this.log.warn('settling a rule card failed', { threadId: rec.id, error: String((e as Error)?.message ?? e) });
      }
      if (this.answered) {
        const open = rec.needs?.needs === 'you' && rec.needs.seq === rec.lastTurnCompletedSeq ? rec.needs.asks : undefined;
        try {
          this.answered(rec.id, opts.answers, open);
        } catch (e) {
          this.log.warn('acting on an answer failed', { threadId: rec.id, error: String((e as Error)?.message ?? e) });
        }
      }
    }
    // He has had his say: a wait's checks at its latest time count from here
    // (runner/hibernation.ts, wakeAtTime).
    if (fromMike(text, opts)) delete rec.lateChecks;
    if (opts.origin !== 'runner') {
      rt.hookTurns = undefined;
      rt.silentWakeNudges = undefined;
      rt.silentWakeGaveUp = undefined;
      delete rec.stoppedWorkWakes;
    }
    // Copy images into the thread's own media folder now, so a queued
    // message still works if inbox/ is cleaned before it's sent.
    const media = this.store.mediaDir(rec.id);
    const refs = images.map((img) => {
      if (!img?.path || !fs.existsSync(img.path)) throw new RpcError(ErrorCode.badParams, `Image not found: ${img?.path}`);
      if (path.dirname(img.path) === media) return imageRefFor(img.path, img.mediaType);
      try {
        return copyImageInto(media, img.path);
      } catch (e) {
        throw new RpcError(ErrorCode.badParams, (e as Error).message);
      }
    });
    const videoRefs = (opts.videos ?? []).map((video) => {
      if (!video?.path || !fs.existsSync(video.path)) throw new RpcError(ErrorCode.badParams, `Video not found: ${video?.path}`);
      try {
        return copyVideoInto(media, video.path, video.name);
      } catch (e) {
        throw new RpcError(ErrorCode.badParams, (e as Error).message);
      }
    });
    const bodyText = videoRefs.length ? placeVideoPaths(text, videoRefs) : text;
    // Someone else's message answers for the runner's nudge, which would
    // otherwise run after it, over its end_turn. Only once it's accepted:
    // a refused one leaves the nudge (the reviews, 28 Nov 2026).
    // Not a schedule's: automatic, it queues behind the nudge without
    // overtaking it, and isn't an answer to it.
    if (!isAutomaticInput(opts)) this.withdrawNudge(st);
    // New work: its last finish no longer says it's done, for threads
    // waiting on it (runner/hibernation.ts).
    delete rec.finished;
    // Sending to a snoozed or archived thread brings it back. A schedule's
    // message notes it came out of the archive, so the run can put it back
    // if it ends with nothing for Mike (the end of the turn, below).
    // Answering it from his phone without opening it counts as having seen
    // it woke (place.ts, message). Mike doing it is written down first, while
    // the record still says who put it away (runner/inbox-guess.ts).
    if (fromMike(text, opts)) {
      this.noteRevive(st, text);
      if (!this.commandPlan(st, text) && rec.needs?.next?.length) {
        delete rec.needs.next;
        delete rec.needs.carried;
        delete rec.needs.nextPick;
        delete rec.needs.nextSuggested;
        this.markDirty(st);
      }
    }
    const mikeWrote = fromMike(text, opts);
    if (mikeWrote) this.dropKeptWait(st);
    const localSlash = mikeWrote && Boolean(this.commandPlan(st, text));
    if (mikeWrote && !localSlash) {
      delete rec.labReviews;
      delete rec.labReview;
      this.abandonPendingReview(st, 'the thread it was reviewing moved on');
      // A council carries on, unlike a review (runner/council.ts). The
      // user has had their say, so its agent may ask one on its own again.
      delete rec.councilOwn;
      this.councilHeardUser(st);
    } else {
      // Preserve legacy waitingOn review entries before park() clears SLEEP_FIELDS.
      this.promoteLegacyReview(st);
      if (opts.origin !== 'runner' && !localSlash && !openFindings(rec.labReview).length && !this.hasPendingReview(rec)) {
        delete rec.labReviews;
        delete rec.labReview;
      }
    }
    if (placeOf(rec).kind !== 'inbox') this.cli(st, { kind: 'stay' });
    this.park(st, { kind: 'message', fromSchedule: opts.origin === 'schedule', fromMike: mikeWrote });
    this.supersedeReviews(st, text, opts);
    // He has seen the reply a waiting panel went with.
    if (rec.panelRequest && fromMike(text, opts)) {
      delete rec.panelRequest;
      this.endPanelWait(st, false);
      this.markDirty(st);
    }
    const turnId = opts.messageId ?? crypto.randomUUID();
    const msg: QueuedSend = { turnId, text: bodyText, images: refs, ...(videoRefs.length ? { videos: videoRefs } : {}) };
    if (opts.fastOnce) msg.fastOnce = opts.fastOnce;
    if (opts.persistentOnce) msg.persistentOnce = true;
    if (opts.origin) msg.origin = opts.origin;
    // Kept on the message and its event, so it still isn't his once it's
    // queued: the turn it starts, the card reviewer's "latest message" and
    // a message saved by Stop all read it there (9 Dec 2026: the mark
    // stopped here, and a key's plain send was his from the queue on).
    // Not a thing he did himself that only isn't his writing (mikesAct: a
    // plan he approved, a release he asked to bring in).
    if (opts.notOwner && !opts.mikesAct) msg.notOwner = true;
    if (opts.outside) msg.outside = opts.outside;
    // He wrote here himself (no ceiling: a thread's own key writing to it
    // has one, and every key's message says notOwner, rpc-gate.ts): as it
    // reaches the agent, outside content stops holding the thread back.
    // Not a slash command, which says nothing to the agent.
    else if (mikeWrote && opts.ceiling === undefined && !opts.notOwner && !localSlash && !this.commandPlan(st, text)) msg.byOwner = true;
    if (opts.wakeReason && opts.origin === 'runner') msg.wakeReason = opts.wakeReason;
    if (opts.reply && opts.origin === 'runner') msg.reply = opts.reply;
    if (opts.scheduleId) msg.scheduleId = opts.scheduleId;
    if (opts.preserveSchedule !== undefined) msg.preserveSchedule = opts.preserveSchedule;
    if (opts.scheduledSince !== undefined) msg.scheduledSince = opts.scheduledSince;
    // Without the parts an app says it drew (`rule`): those were for the check above.
    if (opts.answers?.length) msg.answers = opts.answers.map((a) => ({ action: a.action, answer: a.answer }));
    if (opts.editOf) msg.editOf = opts.editOf;
    // Every message this release queues says its ceiling ('full' for none),
    // so one with none at all is from an older release (legacyCeiling).
    msg.ceiling = opts.ceiling ?? 'full';
    rec.lastActivityAt = this.isoNow();
    if (rt.turn && !opts.queue && fromMike(text, opts) && this.switchWaiting(st)) {
      // He picked another login (another provider, usually) during this
      // turn, then wrote: the message is for the new one, now, as in T3
      // Code. This turn stops and the message starts the next one there,
      // with the handoff. Steering it into the old CLI would answer it on
      // the model he just moved away from.
      rec.queue.push(msg);
      this.emit(st, { type: 'system.note', text: `Stopped here so ${this.modelLabel(rec)} can take over.` }, rt.turn.turnId);
      this.markDirty(st);
      this.interrupt(rec.id);
      return turnId;
    }
    // A message from Mike while a plan waits (and isn't Claude's approval,
    // which the card-declining below sends back): he's answering it in
    // words, so it goes back for another go.
    if (rec.openPlan && fromMike(text, opts) && ![...rt.approvals.values()].some((p) => p.kind === 'tool' && p.plan === rec.openPlan)) {
      this.emit(st, { type: 'plan.resolved', itemId: rec.openPlan, decision: 'revise' }, rt.turn?.turnId);
      delete rec.openPlan;
      this.markDirty(st);
    }
    if (rt.turn && rt.approvals.size && fromMike(text, opts)) {
      // He wrote instead of using the card. The CLI is parked on the card's
      // answer and won't read anything else until it has one, so a message
      // steered or queued now would sit unread behind it for good. Declining
      // the card lets the CLI move on and take the message next.
      for (const [approvalId, pending] of [...rt.approvals]) {
        if (!pending.main) continue;
        this.resolveApproval(st, approvalId, 'deny', WROTE_INSTEAD);
        settleDeclined(pending, 'deny', WROTE_INSTEAD);
      }
    }
    // The same for a call the card reviewer is still deciding on: he may be
    // taking it back, and the reviewer read the thread before he wrote.
    if (rt.reviews?.size && fromMike(text, opts)) {
      for (const r of [...rt.reviews.values()]) {
        if (r.main) r.cancel({ decision: 'deny', message: WROTE_INSTEAD });
        else r.stale = true;
      }
    }
    // A slash command waits for the turn to end rather than going into it:
    // a CLI runs one only as a message of its own, and the runner's own
    // change settings for the next turn.
    // A schedule's or the runner's own note doesn't go past one already
    // waiting either: CI's "passed again" mustn't reach the agent before the
    // "failed again" queued while it compacted (Codex's review, 25 Nov). Nor
    // past a message of Mike's a Stop left unread, as it waits for that
    // below (Gemini's review).
    const overtakes = isAutomaticInput(msg) && (rec.queue.some(isAutomaticInput) || Boolean(rec.interruptedMessages?.length));
    // Nor does outside content: its turn starts held back (runner/outside.ts).
    if (rt.turn && !opts.queue && !opts.outside && !overtakes && this.canSteer(st) && !this.commandPlan(st, text)) {
      // Sent while a turn runs: it goes into that turn now, as typing into
      // the CLI would. The CLI takes it at its next step, or straight after
      // its reply if that was already finishing; either way the thread's
      // turn goes on until it's answered, so the caller gets that turn's id.
      this.steer(st, msg);
      return rt.turn.turnId;
    }
    // Moving to another runner (runner/moves.ts): it waits, and goes with the thread.
    if (rt.turn || rec.queue.length || this.draining || rt.editing || movingFreezes(rt.moving) || rt.holds?.size || (rec.interruptedMessages?.length && isAutomaticInput(msg))) {
      // Behind a running turn, or behind messages that couldn't start
      // earlier: they go first. On a draining runner a thread with no turn
      // is usually about to move across, and the message goes with it
      // (kickQueue starts it here if background work is holding the thread).
      // One of Mike's held back only by a cold compaction goes into the turn
      // once it has compacted (runner/cold-compact.ts).
      // Identical plain-text resends while a start keeps failing (e.g. a full
      // disk) retry the message already kept in the queue instead of adding a
      // duplicate copy to run later.
      const lastQueued = rec.queue.at(-1);
      const same = rt.queueFailed && !opts.queue && mikeWrote && !msg.answers && !msg.images.length && !msg.videos?.length && !msg.editOf && lastQueued &&
        !isAutomaticInput(lastQueued) &&
        fromMike(lastQueued.text, lastQueued) &&
        lastQueued.text === msg.text &&
        !lastQueued.answers &&
        !lastQueued.images.length &&
        !lastQueued.videos?.length &&
        !lastQueued.editOf &&
        !lastQueued.waitForRoom &&
        Boolean(lastQueued.byOwner) === Boolean(msg.byOwner) &&
        lastQueued.ceiling === msg.ceiling
        ? lastQueued
        : undefined;
      if (same) {
        this.kickQueue(st);
        return same.turnId;
      }
      if (rt.turn?.precompact && !opts.queue) this.noteQueuedMeanwhile(st, msg);
      if (rec.queue[0]?.waitForRoom === 'message' && fromMike(text, opts)) rec.queue[0].waitForRoom = 'reset';
      rec.queue.push(msg);
      this.markDirty(st);
      // This is all there is of it until Cloud has it (cloud-starts.ts): on disk before it's answered.
      if (rec.cloudStart) this.store.save(rec);
      if (!this.kickQueue(st) && this.queueHeld(st)) this.scheduleIdle(st);
      return turnId;
    }
    // Onto the live CLI: it waits in the queue (shown there) while the
    // folder's Claude Code settings are looked at (kickQueue, rt.preLook).
    if (this.needsPreLook(st)) {
      rec.queue.push(msg);
      this.markDirty(st);
      this.kickQueue(st);
      return turnId;
    }
    if (this.outsideOnCodex(st, msg)) {
      this.holdForOwner(st, msg);
      return turnId;
    }
    this.startTurn(st, msg);
    return turnId;
  }

  // A message sent during a turn can go into it only while the CLI is
  // there to take it and nothing is set to change under it: not while a
  // CLI is still starting or leaving, not behind ordinary messages waiting
  // (reminders never hold up a message from Mike or another thread),
  // not once a move or a fresh CLI is due on the next turn (the message is
  // meant for that), not after Stop was pressed (the CLI would cancel it
  // with the rest), and not into a turn opened only for a card, where
  // there's no CLI turn to join.
  // deliver's looks at the folder's Claude Code settings, on the trust
  // worker's urgent lane (never shared with a look begun earlier). Only
  // with a worker: without one (tests) checkClaude looks for itself as
  // before, and the turn starts its CLI synchronously. `forStart`: both
  // kinds startSession asks about; otherwise the thread's own kind, for
  // the check on a live CLI. A look that fails or times out throws: looking
  // again on this thread could hang it on the same file (a FIFO).
  async claudeLooks(st: ThreadState, forStart: boolean): Promise<ClaudeLook[] | undefined> {
    const { rec } = st;
    if (rec.provider !== 'claude' || !this.offThread || !this.patchTrust.lookClaude) return undefined;
    const cwd = rec.cwd;
    // In Full both kinds, looked at together in one go on the worker, as
    // close together as startSession's two checks were: two calls queued
    // apart could see the folder before and after a pull.
    const kinds = lookKinds(rec, forStart);
    if (this.patchTrust.lookClaudeKinds) return await this.patchTrust.lookClaudeKinds(cwd, kinds, 'urgent');
    return await Promise.all(kinds.map((grants) => this.patchTrust.lookClaude!(cwd, { grants }, 'urgent')));
  }

  // Whether the front of the queue waits for a look before its turn starts
  // on the live CLI (rt.preLook): only with a worker to look on.
  // Not on a draining runner: a schedule handed to it must start at once
  // or be refused (handover.ts sendScheduled), so it looks as before.
  needsPreLook(st: ThreadState): boolean {
    const { rec, rt } = st;
    return rec.provider === 'claude' && Boolean(this.offThread && this.patchTrust.lookClaude) && Boolean(runningSession(rt)) && !this.draining;
  }

  // Whether the look still answers for the front of the queue as it is.
  preLookFits(st: ThreadState, pre: NonNullable<Runtime['preLook']>): boolean {
    const { rec } = st;
    return pre.front === rec.queue[0]?.turnId && pre.cwd === rec.cwd && pre.grants === (claudeOptions(rec).grants === true);
  }

  startPreLook(st: ThreadState): void {
    const { rec, rt } = st;
    const token = {};
    const pre: NonNullable<Runtime['preLook']> = { token, front: rec.queue[0]!.turnId, cwd: rec.cwd, grants: claudeOptions(rec).grants === true };
    rt.preLook = pre;
    const done = () => {
      if (rt.preLook !== pre || rt.deleted) return;
      // A snoozed or archived thread keeps its queue until it comes back.
      if (this.bucket(st.rec) === 'inbox') this.kickQueue(st);
      // Not taken (a turn started meanwhile, the thread was snoozed): it's
      // dropped, and the next kick looks again.
      if (rt.preLook === pre) rt.preLook = undefined;
    };
    this.claudeLooks(st, false).then(
      (looks) => {
        pre.looks = looks ?? [];
        done();
      },
      (e: unknown) => {
        pre.failed = e instanceof Error ? e.message : String(e);
        done();
      },
    );
  }

  // `ahead`: what's queued in front of the message, the whole queue for a
  // new one; less for one already in it (steerQueuedMeanwhile).
  canSteer(st: ThreadState, ahead: QueuedSend[] = st.rec.queue): boolean {
    const { rec, rt } = st;
    const turn = rt.turn;
    if (!turn || !runningSession(rt) || this.stopping || rt.editing) return false;
    if (ahead.some(q => !isAutomaticInput(q)) || rec.handoff || rec.moved || rt.releaseWhenIdle || turn.interruptRequested || this.accountRemoved(rec.accountId)) return false;
    // A CLI off the pool its folder keeps it on takes nothing more: the
    // message waits for the next turn, which moves it (holdToKeptPool).
    if (this.offKeptPool(rec, rt.sessionAccountId)) return false;
    // Nor into a compaction or review (a skill's turn takes them).
    if (turn.noSteer || turn.local) return false;
    return !turn.auto || Boolean(turn.cliStarted);
  }

  // A move to another login is waiting for the next turn while this one
  // runs on the old login's CLI.
  switchWaiting(st: ThreadState): boolean {
    const { rec, rt } = st;
    const turn = rt.turn;
    if (!turn || !rt.session || turn.interruptRequested || (turn.auto && !turn.cliStarted) || rt.editing) return false;
    return Boolean(rec.handoff && rec.handoff.fromAccountId !== rec.accountId);
  }

  // "Opus 5.5", or the login's name when there's no model to name.
  modelLabel(rec: ThreadRecord): string {
    const account = this.accounts.get(rec.accountId);
    if (!account) return rec.accountId;
    const model = rec.model ?? account.defaultModel;
    return model ? modelTitle(account, model) : account.title;
  }

  // Shows the message in the running turn and hands it to the CLI. If the
  // event can't be written the message isn't sent, and the caller gets the
  // error (the app puts the draft back).
  // `queued`: it waited in the queue, so threads.send gave it its own id,
  // which the event names (sentAs) for anyone waiting on that id, and only
  // the automatic inputs queued before it (olderInputs) are older than it.
  steer(st: ThreadState, msg: QueuedSend, queued?: { olderInputs: ReadonlySet<string> }): void {
    const { rt } = st;
    const turn = rt.turn!;
    const event = this.emit(st, { ...userMessage(msg), ...(queued ? { sentAs: msg.turnId } : {}) }, turn.turnId);
    this.markOlderInputs(st, msg, queued?.olderInputs);
    this.dropKeptWait(st, msg);
    // A message into a running turn (one the CLI opened during a wait)
    // ends a wait for the network as one starting a turn does.
    this.netWait(st, { kind: 'turnStarted', turnId: msg.turnId });
    (turn.inputs ??= new Map()).set(msg.turnId, event.seq);
    if (msg.ceiling !== undefined) (turn.ceilings ??= new Map()).set(msg.turnId, msg.ceiling);
    this.noteTurnCeiling(st, msg.ceiling);
    if (msg.byOwner) this.liftOutside(st);
    if (msg.byOwner) turn.byOwner = true;
    if (msg.outside) this.markOutside(st, msg.outside, turn.turnId);
    turn.messages.push(msg.turnId);
    if (!isCarryOn(msg)) turn.newWork = true;
    if (fromMike(msg.text, msg)) turn.byMike = true;
    if (msg.byOwner) st.rec.lastMikeSeq = Math.max(st.rec.lastMikeSeq ?? 0, event.seq);
    if (msg.byOwner && this.crossThreadOn?.()) this.tellActivity({ kind: 'owner-message', threadId: st.rec.id });
    this.noteFromThread(st, turn, msg.text, event.seq);
    // He wrote again, so the turn owes him another reply; any earlier
    // end_turn, card, headline or archive is cleared so his message can't
    // inherit it. Shells started before a taken end_turn were already cleared
    // when that call was taken, so shells started after a wake stay intact.
    this.reply(st, { kind: 'message', steered: true });
    this.markDirty(st);
    // A change reaches a running turn too, or a clear could wait out as many
    // messages as were sent into it (Codex review).
    turn.dispatched = true;
    if (!turn.deliveryKnown) turn.foreignOutput = false;
    this.sendWithInstructionsNews(st, this.withInterruptedMessages(st, msg, this.forAgent(msg)));
  }

  // A turn that had its end_turn, opened again once the agent has read a
  // background task's notification (7 Nov 2026, thread 46de9389). Unlike a
  // message (steer) nothing new is owed to Mike, but the work after it is the
  // turn's latest: its text is kept and becomes the preview, and the card
  // that was taken stands only until the next end_turn. A "What I need from
  // you" the reply had (replyNeeds) stands until then too, as the agent may
  // stop without another. A one-reply turn's text stays its reply (replyAfter,
  // marked final), so a report written after the wake shows even without a
  // new end_turn (TranscriptReducer, reply(of:), picks among them).
  seeWake(st: ThreadState, ev: { type: string; itemId?: string; wake?: true }): void {
    const turn = st.rt.turn;
    if (!turn) return;
    turn.wake ??= new WakeRead();
    if (turn.wake.see(ev)) this.reply(st, { kind: 'wakeRead' });
  }

  // Moves the running turn's reply phase (reply-phase.ts), the only way
  // its fields change. A refusal (fields that fit no phase) leaves them
  // and is logged; the event then goes as in a turn with no end_turn.
  // The thread's CLI (cli-session.ts): the only way its fields change. A
  // stale event (for an older CLI) changes nothing and says nothing; a move
  // the table says never happens is made as the old writes made it, and
  // logged, so a real one shows up.
  cli(st: ThreadState, e: CliEvent): CliMove {
    if (e.kind === 'leave' || e.kind === 'release' || e.kind === 'exited' || e.kind === 'drop' || e.kind === 'stay') {
      this.removedLeave.delete(st.rec.id);
    }
    const from = cliOf(st.rt).kind;
    const res = cliRuntime(st.rt, e);
    if (!res.ok) {
      if (res.reason !== STALE) this.log.warn('refused a CLI session move', { threadId: st.rec.id, event: e.kind, from, reason: res.reason });
    } else if (res.unexpected) this.log.warn('an unexpected CLI session move', { threadId: st.rec.id, event: e.kind, from, to: res.state.kind, why: res.unexpected });
    return res;
  }

  reply(st: ThreadState, e: ReplyEvent): ReplyMove | undefined {
    const turn = st.rt.turn;
    if (!turn) return undefined;
    const res = replyTurn(turn, e);
    if (!res.ok) this.log.warn('refused a reply phase move', { threadId: st.rec.id, event: e.kind, reason: res.reason });
    return res;
  }

  private markOlderInputs(st: ThreadState, msg: QueuedSend, only?: ReadonlySet<string>): void {
    if (!isAutomaticInput(msg) || msg.retryAfterInterrupt) {
      for (const q of st.rec.queue) {
        if (only && !only.has(q.turnId)) continue;
        if (isAutomaticInput(q) && (!msg.retryAfterInterrupt || !q.retryAfterInterrupt)) q.beforeMessage = true;
      }
    }
  }

  // The text the agent gets for a message. One from the phone says so, and
  // whether he's still at the Mac, so the agent doesn't hand him a Mac-only
  // step while he's out and keeps the reply short. It goes on every phone
  // message rather than once, as he moves between the two. The transcript
  // keeps what he typed. "Phone app", not "iPhone app": the origin doesn't say
  // which, and an Android phone (android-native/, or Keith's) sends the same.
  forAgent(msg: { text: string; origin?: MessageOrigin; beforeMessage?: true }): string {
    if (msg.beforeMessage) return `${msg.text}\n\nThis ${msg.origin === 'schedule' ? 'reminder' : 'message'} was queued before a later message in this thread. Follow the later instructions, including any request to stop.`;
    if (msg.origin !== 'phone') return msg.text;
    const atMac = this.atMac?.();
    const where = atMac === true ? ', at the Mac' : atMac === false ? ', away from the Mac' : '';
    return `[Sent from the phone app${where}]\n${msg.text}`;
  }

  private applyPersistentOnce(st: ThreadState, input: UserInput, turnId: string): void {
    const rec = st.rec;
    const login = this.accounts.get(rec.accountId);
    if (login?.provider === 'codex' && rec.provider === 'codex' &&
        modelRow(login, rec.model ?? login.defaultModel)?.effortLevels?.includes('persistent')) {
      input.persistentOnce = true;
    } else {
      this.emit(st, { type: 'system.note', text: 'Persistent mode is unavailable here. Sending at the usual effort.' }, turnId);
    }
  }

  // Writes the turn's first events before changing any state, so if the
  // disk refuses (full, permissions) the thread is left as it was rather
  // than stuck on a turn that never started.
  // `live`: kickQueue's look at the folder for a turn on the live CLI.
  startTurn(st: ThreadState, msg: QueuedSend, live?: LiveLook): void {
    const { rec, rt } = st;
    const scheduledStart = rec.carryOnAtReset !== false
      && (msg.waitForRoom === 'reset' || (rec.modelFallback && !rec.sessionUsed && msg.origin === 'schedule'));
    if (scheduledStart) {
      const wait = this.beforeTurn(st, true);
      if (wait) {
        rec.queue.unshift({ ...msg, waitForRoom: 'reset', scheduledSince: msg.scheduledSince ?? 0 });
        try {
          this.startWait(st, wait, 'The schedule is waiting for a login with room.');
        } catch (e) {
          rec.queue.shift();
          throw e;
        }
        return;
      }
    }
    // Only the thread's own pictures go to the agent: everything queued was
    // copied into its media folder when it was sent (sendTo, a review's
    // answer), so anything else came from a record another runner wrote (a
    // moved thread's queue, which recovery steps that throw can leave
    // unchecked) and could name any file here (Codex's review, 17 Nov).
    // Here so the transcript shows what goes; every send to the CLI checks
    // again (startSession), which covers the paths that don't come by here.
    const checked = this.ownInput(st, { text: msg.text, images: msg.images });
    if (checked.text !== msg.text || checked.images !== msg.images) msg = { ...msg, text: checked.text, images: checked.images };
    // New work (a review's answer comes this way without sendTo).
    rt.reviewPausedByStop = undefined;
    delete rec.finished;
    // A retry after a partial append (e.g. user.message wrote before ENOSPC
    // failed turn.started or a later note) reuses the original rows for this
    // turnId rather than duplicating them in the transcript.
    const recent = rt.queueFailed && rec.lastSeq > 0 ? this.store.log(rec.id).read(Math.max(1, rec.lastSeq - 32), rec.lastSeq) : [];
    const existingMessage = recent.find(e => e.type === 'user.message' && e.turnId === msg.turnId);
    const reviewMessage = msg.reviewId ? (existingMessage ?? this.store.log(rec.id).read(1, rec.lastSeq).find(e => e.type === 'user.message' && e.reviewId === msg.reviewId && e.turnId === msg.turnId)) : undefined;
    const scheduledMessage = msg.scheduledSince !== undefined ? this.scheduledMessage(st, msg.turnId, msg.scheduledSince) : undefined;
    const messageSeq = existingMessage?.seq ?? reviewMessage?.seq ?? scheduledMessage?.seq ?? this.emit(st, userMessage(msg), msg.turnId).seq;
    const existingStarted = recent.find(e => e.type === 'turn.started' && e.turnId === msg.turnId);
    try {
      if (!existingStarted) this.emit(st, { type: 'turn.started', turnId: msg.turnId }, msg.turnId);
    } catch (e) {
      this.markDirty(st);
      throw e;
    }
    // Started: how this turn ends says whether it wants Mike now.
    delete rec.quietWake;
    this.dropKeptWait(st, msg);
    rt.idleTimer?.cancel();
    rt.idleTimer = undefined;
    rt.queueRetry?.cancel();
    rt.queueRetry = undefined;
    rt.queueFailed = undefined;
    rt.queueNoticed = undefined;
    // Mike's own message lifts outside content's hold as it reaches the
    // agent; outside content with nobody watching starts the turn held back
    // (runner/outside.ts).
    if (msg.byOwner) this.liftOutside(st);
    if (msg.outside) this.markOutside(st, msg.outside, msg.turnId);
    // Emails kept for its next message go with this one (deliver): one that
    // isn't Mike's starts held back as they reach the agent.
    else if (!msg.byOwner && rec.heldMail?.length && rec.provider === 'claude' && !msg.text.trimStart().startsWith('/')) this.markOutside(st, 'email', msg.turnId);
    // A retry's turn is as old as its turn.started, which is what the
    // transcript counts from.
    const startedAt = (existingStarted && Date.parse(existingStarted.ts)) || this.clock.now();
    rt.turn = { turnId: msg.turnId, startedAt, interruptRequested: false, messages: [msg.turnId], edited: new Set(), access: this.modeOf(rec) };
    // Set as the prompt goes (deliver), after any move or wait before it.
    rt.ranWith = undefined;
    if (rec.keepWait) rt.turn.replyWake = rec.keepWait.id;
    if (msg.persistentOnce) rt.turn.persistentOnce = true;
    if (msg.byOwner) rt.turn.byOwner = true;
    if (msg.outside) rt.turn.outside = msg.outside;
    // Holds switched off: nothing this turn passes on is held (runner/outside.ts).
    if ((msg.outside || rec.outside) && this.outsideHoldOn()) rt.turn.hadOutside = msg.outside ?? rec.outside!.source;
    const maintenance = /^\/(compact|clear)(?:\s|$)/i.exec(msg.text.trimStart());
    rt.turn.skipIdleCompaction = Boolean(maintenance);
    if (msg.origin === 'runner' && maintenance?.[1]?.toLowerCase() === 'compact') rt.turn.idleCompaction = true;
    rt.turn.inputs = new Map([[msg.turnId, messageSeq]]);
    if (!isCarryOn(msg)) rt.turn.newWork = true;
    if (fromMike(msg.text, msg)) rt.turn.byMike = true;
    if (msg.byOwner) rec.lastMikeSeq = Math.max(rec.lastMikeSeq ?? 0, messageSeq);
    if (msg.byOwner && this.crossThreadOn?.()) this.tellActivity({ kind: 'owner-message', threadId: rec.id });
    this.noteFromThread(st, rt.turn, msg.text, messageSeq);
    if (isSilentWakeNudge(msg)) rt.turn.silentWakeNudge = true;
    if (msg.ceiling !== undefined) rt.turn.ceilings = new Map([[msg.turnId, msg.ceiling]]);
    // New work from Mike or a sender with Full: what follows is his call,
    // whatever the session holds from before (Gemini's fourth review), once
    // it has reached the agent (not a command the runner answers itself).
    if (!isCarryOn(msg) && (msg.ceiling === undefined || ceilingMode(msg.ceiling) === 'full')) rt.turn.freshWork = true;
    this.noteTurnCeiling(st, msg.ceiling);
    this.markOlderInputs(st, msg);
    rt.activeAt = this.clock.now();
    rec.turnId = msg.turnId;
    rec.lastActivityAt = this.isoNow();
    // Any turn ends a wait for room: a message from Mike goes through the
    // same check as the runner's own carry-on would.
    if (rec.waitingForRoom) {
      delete rec.waitingForRoom;
      this.armRoomTimer();
    }
    delete rec.limitHitTurn;
    delete rec.limitHitKind;
    // Likewise a wait for the network: a message from Mike goes now, and
    // if the line's still down it fails and the wait starts over. A turn
    // that isn't the runner's carry-on ends that outage's count.
    this.netWait(st, { kind: 'turnStarted', turnId: msg.turnId });
    try {
      if (!scheduledStart) this.beforeTurn(st);
    } catch (e) {
      rt.turn = undefined;
      this.markDirty(st);
      throw e;
    }
    // A subagent's card can still be open (docs/protocol/needs-you.md, "A subagent's card").
    rec.status = runningSession(rt) ? (rt.approvals.size ? 'waiting' : 'running') : 'starting';
    this.markDirty(st);
    // A message to the thread (not a turn the CLI opened by itself), so the
    // librarian can file a new thread before its first turn is over.
    if (!this.stopping) this.tellActivity({ kind: 'turn.start', threadId: rec.id });
    this.deliver(st, msg, live).catch((e: unknown) => {
      this.log.error('could not start turn', { threadId: rec.id, error: String(e) });
      this.failTurn(st, e instanceof Error ? e : String(e));
    });
  }

  // Where a thread whose folder has gone carries on: the runner's default
  // folder, or undefined when it stays put and its turn fails with "Folder
  // not found" (deliver) for Mike to pick one. Not a thread in its own
  // worktree, whose branch may still hold its work (a removed one moves
  // itself, leaveRemovedWorktree); not a folder on a disk that isn't
  // plugged in, which comes back with it; and not into a default folder
  // inside a git checkout, where the agent could take someone else's repo
  // for its own.
  missingFolderMove(rec: ThreadRecord): string | undefined {
    if (isDirectory(rec.cwd)) return undefined;
    const from = path.resolve(rec.cwd);
    if (rec.worktreePending || (rec.worktree && isInside(from, path.resolve(rec.worktree.path)))) return undefined;
    if (onMissingDisk(from)) return undefined;
    const to = path.resolve(this.cfg.defaults.cwd);
    if (to === from || !isDirectory(to) || inGitCheckout(to)) return undefined;
    return to;
  }

  // A thread whose folder has gone carries on in the default folder rather
  // than failing every turn (Yukihiro Shinoda's fork, 29 Nov 2026). Its
  // transcript is in the data dir, so the conversation survives; what was in
  // the folder doesn't. The agent is told plainly with its next message, as
  // it would otherwise work on as if its old project were still there.
  leaveMissingFolder(st: ThreadState): boolean {
    const { rec } = st;
    const to = this.missingFolderMove(rec);
    if (!to) return false;
    const from = rec.cwd;
    if (rec.sessionUsed) {
      if (this.adapters[rec.provider]?.movesFolders) rec.moved ??= { fromCwd: from };
      else rec.handoff ??= { fromCwd: from, fromAccountId: rec.accountId };
    }
    rec.cwd = to;
    rec.cwdAt = rec.updatedAt = this.isoNow();
    this.tellActivity({ kind: 'moved', threadId: rec.id, from, to });
    // Between turns, worded as a login's move is so the desktop keeps it on
    // show (row.rs is_login_note): Mike didn't ask for this move.
    this.emit(st, { type: 'system.note', text: `Moved to the default folder, ${to}: this thread's folder ${from} wasn't there.`, folder: true });
    const notice = `[Threadbear] Your folder ${from} isn't there any more, so this thread now runs in ${to}, the default folder for new threads. It's a different folder: nothing that was in ${from} is here, and it isn't that project or checkout. Don't carry on the old work here as if it were. If you need those files, clone or recreate them first, or ask the user where the work went.`;
    rec.agentNotice = rec.agentNotice ? `${rec.agentNotice}\n\n${notice}` : notice;
    this.markDirty(st);
    return true;
  }

  // The notice waiting for the agent (agentNotice: a move it didn't ask
  // for) to go in front of a turn's first message, and what marks it told
  // once the CLI has taken that message. Kept on the record until then: a
  // send that throws (a picture it can't read), or a cold compaction that
  // goes first and is stopped (keepHeldMessage), leaves it for the next
  // message (Codex's reviews, 1 Dec 2026). With `again`, the notice the
  // turn's message already carried, for a fresh session put in for one that
  // couldn't be found (onExited). Never in front of a command, which it
  // would make words (runCommandPlan).
  noticeFor(st: ThreadState, command: boolean, again?: string): { notice?: string; told: (carrier: string) => void } {
    const { rec, rt } = st;
    const pending = typeof rec.agentNotice === 'string' ? rec.agentNotice : undefined;
    const parts = command ? [] : [again, pending !== again ? pending : undefined].filter((p): p is string => p !== undefined);
    const notice = parts.length ? parts.join('\n\n') : undefined;
    // The folder the notice names. A send that goes later (after a cold
    // compaction) once Mike has picked another mustn't arm it again
    // (Codex's fourth review, 1 Dec 2026).
    const cwd = rec.cwd;
    const told = (carrier: string) => {
      if (notice === undefined || rec.cwd !== cwd) return;
      if (rt.turn) {
        rt.turn.notice = notice;
        rt.turn.noticeCarrier = carrier;
      }
      if (pending === undefined || rec.agentNotice !== pending) return;
      delete rec.agentNotice;
      this.markDirty(st);
    };
    return { notice, told };
  }

  // A regular Codex transcript and a Web one can contain different tool
  // definitions. The model picker must never send one route the other's
  // native transcript. Keep the Threadbear thread and hand over its history.
  refreshCodexHandoff(st: ThreadState, account: Account | undefined, checkLegacy = false): void {
    const { rec, rt } = st;
    if (account?.provider !== 'codex') return;
    // /clear can leave the old CLI running its background tasks. A fresh
    // handoff can also have a live CLI before its first input is accepted.
    const starting = runningSession(rt) && rt.codexSessionId === rec.nativeSessionId && !rt.startingCodexHandoff;
    if (!rec.sessionUsed && !starting) return;
    const pending = rec.handoff;
    if (pending && (!pending.codexMode || pending.fromAccountId !== rec.accountId || pending.codexMode === 'incompatible')) return;
    const from = (rec.sessionUsed ? rec.codexSessionMode : undefined)
      ?? codexSessionMode(rt.codexStartModel ?? (rec.sessionUsed ? rec.modelInUse : account.defaultModel));
    const to = codexSessionMode(rec.model ?? account.defaultModel);
    // Older runners could overwrite modelInUse on the failed resume. Look
    // for the specific tool conflict in the recent Threadbear transcript.
    if (checkLegacy && rec.sessionUsed && !rec.codexSessionMode) {
      const log = this.store.log(rec.id);
      const clearedAt = rec.clearedAtSeq ?? 0;
      const first = Math.max(log.firstSeq, log.lastSeq - 200, cutOut(rec, clearedAt) ? 1 : clearedAt + 1);
      for (const event of log.read(first, log.lastSeq).reverse()) {
        if (cutOut(rec, event.seq)) continue;
        if (event.type === 'system.note' && /^(Started a new session in |Couldn't resume the earlier session|Cleared the conversation\.)/.test(event.text)) break;
        if (event.type === 'error' && /Function ['"`]?web\.run['"`]? is reserved for use by this model|unsupported custom tool call: exec\b/i.test(event.message)) {
          rec.handoff = { fromCwd: rec.moved?.fromCwd ?? rec.cwd, fromAccountId: rec.accountId, codexMode: 'incompatible' };
          return;
        }
      }
    }
    // With no known default, starting a fresh session is safe when either
    // side is explicitly Web. The old Codex session's default may be sticky.
    if ((from === 'web') !== (to === 'web')) {
      if (!pending) rec.handoff = { fromCwd: rec.moved?.fromCwd ?? rec.cwd, fromAccountId: rec.accountId, codexMode: 'switched' };
    } else if (pending) {
      // The picker went back to the original route before the next message.
      delete rec.handoff;
    }
  }

  async deliver(st: ThreadState, msg: QueuedSend, live?: LiveLook): Promise<void> {
    const { rec, rt } = st;
    const off = this.offKeptPool(rec);
    if (off) throw new Error(keptElsewhere(off));
    // Deleted (which leaves rt.turn as it was) or interrupted meanwhile.
    // Or its message turned away ("Not it, keep waiting"), which with a live
    // CLI keeps the turn till that says it has ended.
    const gone = () => rt.deleted || rt.turn?.turnId !== msg.turnId || rt.turn.putBack === true;
    // Looks at the folder's Claude Code settings on the trust worker, as a
    // folder outside git is walked, which held the main thread for seconds
    // at every message (19 Nov). After the look, the turn may have been
    // stopped: with a live CLI that keeps the turn for its grace period, so
    // it ends here, before anything is sent.
    const cantRead = (why: string) => new Error(`Couldn't read this folder's Claude Code settings: ${why}`);
    // A look that failed (a hung folder) fails the turn: looking again here
    // would be on the main thread, and could hang it on the same file.
    // Only while it's still a Claude thread: one moved to Codex meanwhile
    // (a pool, the account menu) doesn't read them.
    if (live && 'failed' in live && rec.provider === 'claude') throw cantRead(live.failed);
    // A look that fails while the folder or access changed is taken
    // again (the loop below), as it was of the old one.
    const look = async (): Promise<ClaudeLook[] | 'gone' | undefined> => {
      const cwd = rec.cwd;
      const kinds = lookKinds(rec, true).join();
      let looks: ClaudeLook[] | undefined;
      try {
        looks = await this.claudeLooks(st, true);
      } catch (e) {
        if (gone()) return 'gone';
        if (rec.provider !== 'claude' || rec.cwd !== cwd || lookKinds(rec, true).join() !== kinds) return [];
        throw cantRead(e instanceof Error ? e.message : String(e));
      }
      return gone() ? 'gone' : looks;
    };
    // A removed login with background shells still running must not accept a
    // new turn, and must not hard-stop the CLI and kill those shells either:
    // fail this turn cleanly so `scheduleIdle` releases the CLI once they end.
    if (runningSession(rt) && this.accountRemoved(rec.accountId) && rt.tasks.length > 0) {
      throw this.createMissingLoginError(rec);
    }
    this.refreshCodexHandoff(st, this.accounts.get(rec.accountId), true);
    // A folder, account or settings change asked for a fresh CLI, or a CLI
    // update came in since this one started. (One already closing goes
    // anyway: the turn waits for it below.)
    if (runningSession(rt) && (rt.releaseWhenIdle || rec.handoff || this.accountRemoved(rec.accountId) || (rt.versionMove && rt.tasks.length === 0))) this.releaseSession(st);
    // The folder's Claude Code hooks were trusted since the CLI started
    // without them, or new ones came that aren't (a pull): a fresh CLI
    // reads the folder's settings again.
    // Not for one already closing: the turn waits for it below, then looks
    // for the new one.
    else if (runningSession(rt) && rec.provider === 'claude') {
      const v = this.patchTrust.checkClaude(rec.cwd, claudeOptions(rec), lookFor(live && !('failed' in live) ? live : undefined, rec.cwd, claudeOptions(rec)));
      const silentNow = !v.trusted && v.reason === 'unchecked' && Boolean(v.silent);
      if (Boolean(rt.claudeSkipped) === v.trusted || (rt.claudeSkippedSilent && !silentNow)) this.releaseSession(st);
    }
    // Never two live CLIs on one session: wait for a releasing one to exit.
    while (rt.closing) await rt.closing;
    // An archive's worktree cleanup still running: where this turn starts
    // depends on whether it removed the folder (leaveRemovedWorktree), and
    // a CLI started there meanwhile would have the folder taken from under it.
    while (rt.cleaning) await rt.cleaning;
    if (gone()) return; // interrupted while waiting
    const local = this.runLocalCommand(st, msg);
    if (local === true || (local !== false && (await local))) return;
    // A slash command reaches the CLI as typed: anything put in front of it
    // (the phone's line, project news) would make it words to the model.
    const command = this.commandPlan(st, msg.text);
    if (command && /^\/clear\b/i.test(msg.text.trim())) {
      delete rec.interruptedMessages;
      delete rec.interruptedCeilings;
      delete rec.messageRecoveries;
    }
    if (command && rt.turn) {
      rt.turn.command = true;
      if (/^\/(compact|review|clear)\b/i.test(msg.text.trim())) rt.turn.noSteer = true;
      // Housekeeping, not work on what the session holds: it doesn't end
      // the carry ceiling (a /<skill> does). Codex's last review.
      if (/^\/(compact|clear|new|status|context|cost|usage)\b/i.test(msg.text.trim())) {
        rt.turn.housekeeping = true;
        rt.turn.freshWork = false;
      }
    }
    // Saved stopped messages are merged in after the last check below, as
    // nothing waits after it (Gemini's fifth review).
    // Claude's CLI starts a new session for /clear, which the runner follows
    // (its next init), but says nothing.
    if (command && rec.provider === 'claude' && /^\/clear\b/i.test(msg.text.trim())) {
      this.emit(st, { type: 'system.note', text: 'Cleared the conversation. The agent starts fresh from your next message; the transcript above stays here for you.' }, msg.turnId);
      // The same CLI goes on with the system prompt it started with, and
      // whatever a message told it has gone (Codex review), vault memory
      // included: the whole brief goes with the next message.
      if (rec.instructionsTold !== undefined) rec.instructionsTold = INSTRUCTIONS_REWOUND;
      if (rec.vaultNewsAt !== undefined) delete rec.vaultTold;
    }
    while (rt.preparing) await rt.preparing;
    if (gone()) return;
    // Before the look below, which is at the folder it starts in. A command
    // doesn't move it (runCommandPlan): the notice would make it words.
    if (!rt.session && !command) {
      this.leaveMissingFolder(st);
      // The folder it went to may keep its threads on a pool.
      this.holdToKeptPool(st);
    }
    // For a new CLI: looked at here, after the waits above, and used only
    // if nothing below waits again before startSession (the worktree steps
    // drop it), so it's as fresh as looking there.
    // A turn with a worktree step below waits there, so a look now would be
    // dropped: startSession looks for itself.
    // Or the look taken when the new thread's page opened, while nothing it
    // read has changed (runner/warm-start.ts, look-ahead.ts): checked here,
    // so the message goes on without waiting.
    let forStart = !rt.session && rec.provider === 'claude' && this.offThread && !rec.worktreePending && !this.leavesRemovedWorktree(rec) ? (this.patchTrust.takeAhead?.(rec.cwd, lookKinds(rec, true)) ?? (await look())) : undefined;
    // The folder or access changed while it looked: look again (a few
    // times at most, then startSession looks for itself, as before).
    for (let i = 0; forStart && forStart !== 'gone' && !looksCover(forStart, rec, true) && i < 3; i++) forStart = await look();
    if (forStart === 'gone') return;
    if (!rt.session && rec.worktreePending) {
      forStart = undefined;
      await this.runPreparing(st, () => this.prepareWorktree(st, msg.turnId));
      if (gone()) return; // interrupted or deleted during setup
    }
    // Raised above its ceiling while it waited for any of the above: before
    // anything below takes what's kept for the next message (runner/ceiling.ts).
    if (this.heldAtDispatch(st, msg)) return;
    // A slot it works in that has since gone back to the spares or to
    // someone else (lentFolder): it never carries on there beside their
    // work. Asked after every wait above (it may have moved, or the slot
    // been lent meanwhile), and a live CLI there goes too: a give-back in its
    // own session, a Codex session moved in with setCwd.
    const inSlot = !this.leavesRemovedWorktree(rec) && Boolean(this.slotFolderOf(rec));
    let lent = inSlot ? await this.lentFolder(rec).catch(() => undefined) : undefined;
    if (gone()) return;
    // Its look was taken before that wait: looked at again.
    if (inSlot && forStart && !lent) {
      forStart = await look();
      if (forStart === 'gone') return;
      if (forStart && !looksCover(forStart, rec, true)) forStart = undefined;
      if (gone()) return;
    }
    // A slash command would reach the CLI as words with the move's notice in
    // front of it, as a thread brought back to a removed worktree's would
    // (runCommandPlan): it waits for a message, which makes the move.
    if (lent && command && rt.turn) {
      this.runCommandPlan(st, msg, { kind: 'note', text: `This thread's folder ${lent.slot} ${lent.went}, so it moves to a fresh worktree with your next message. Send one first, then ${msg.text.trim().split(/\s/)[0]} again.` });
      return;
    }
    if (lent && runningSession(rt)) {
      this.releaseSession(st);
      while (rt.closing) await rt.closing;
      if (gone()) return;
      lent = !this.leavesRemovedWorktree(rec) && this.slotFolderOf(rec) ? await this.lentFolder(rec).catch(() => undefined) : undefined;
      if (gone()) return;
    }
    const leaving = !rt.session && Boolean(lent || this.leavesRemovedWorktree(rec));
    if (leaving) {
      forStart = undefined;
      // Held as a new thread's worktree is, so an archive that comes
      // meanwhile waits for it rather than cleaning up under it.
      // The notice it leaves is on the record (agentNotice), so one stopped
      // meanwhile still has it for its next message.
      await this.runPreparing(st, () => (lent ? this.leaveLentFolder(st, msg.turnId, lent) : this.leaveRemovedWorktree(st, msg.turnId)));
      if (gone()) return;
      if (this.heldAtDispatch(st, msg)) return;
    }
    // The model may have changed while the folder checks above were waiting.
    // Let the old CLI go before building the input or reading a new brief.
    while (rec.handoff?.codexMode && rt.session) {
      if (runningSession(rt)) this.releaseSession(st);
      if (!rt.closing) break;
      await rt.closing;
      if (gone()) return;
    }
    if (rec.handoff?.codexMode && command?.kind === 'cli' && this.runCommandPlan(st, msg, command)) return;
    // Once more after the slot and look waits above, as nothing below waits.
    if (this.heldAtDispatch(st, msg)) return;
    // Moved to Codex since sendTo looked (a pool's failover in beforeTurn,
    // the account menu while it waited): outside content waits for Mike.
    if (this.outsideAtDispatch(st, msg)) return;
    const left = !leaving && !rt.session ? this.tellTornDown(st, msg.turnId) : undefined;
    const input: UserInput = command ? { id: msg.turnId, text: msg.text, images: msg.images } : this.withInterruptedMessages(st, msg, this.forAgent(msg));
    let text = left ? `${left}\n\n${input.text}` : input.text;
    let images = input.images;
    const { notice, told } = this.noticeFor(st, Boolean(command));
    if (notice !== undefined) text = `${notice}\n\n${text}`;
    // Emails the email watcher kept for this thread's next message: with
    // Mike's, or into a turn held back (runner/outside.ts, mailMayGo).
    const held = this.heldMailFor(st, Boolean(command) || !this.mailMayGo(st, msg.byOwner));
    if (held.mail) text = `${held.mail}\n\n${text}`;
    if (runningSession(rt) && this.accountRemoved(rec.accountId)) {
      if (rt.tasks.length > 0) throw this.createMissingLoginError(rec);
      this.releaseSession(st);
      while (rt.closing) await rt.closing;
      if (gone()) return;
    }
    if (!rt.session) {
      const account = this.accounts.get(rec.accountId);
      if (!account) throw this.createMissingLoginError(rec);
      // Said in the thread as the turn's failure, so it says how to carry on.
      if (!isDirectory(rec.cwd)) throw new Error(`Folder not found: ${rec.cwd}. Pick another folder for this thread from the + menu by the message box, then send again.`);
      if (rec.handoff && this.carryTranscript(st, account)) {
        // A new folder, or another Claude login: the whole conversation
        // came along.
        const from = rec.handoff;
        const text =
          from.fromAccountId === rec.accountId
            ? `Moved to ${rec.cwd}. The session carries on there.`
            : from.fromCwd === rec.cwd
              ? `Resumed the session on ${account.title}, with the whole conversation.`
              : `Moved to ${rec.cwd} on ${account.title}. The session carries on there, with the whole conversation.`;
        this.emit(st, { type: 'system.note', text }, msg.turnId);
        rt.carried = rec.handoff;
        delete rec.handoff;
      } else if (rec.handoff) {
        // The new session gets the conversation's messages, not what went
        // in front of one: why the thread last woke is told again.
        this.retellWakeNews(rec);
        const handoff = this.handoffNote(st, account, text, images);
        text = handoff.text;
        images = handoff.images;
        const switchedCodex = rec.handoff.codexMode !== undefined && rec.handoff.fromAccountId === rec.accountId;
        this.emit(st, { type: 'system.note', text: switchedCodex
          ? `Started a new Codex session on ${this.modelLabel(rec)} with recent conversation history.`
          : `Started a new session in ${rec.cwd} on ${account.title}.` }, msg.turnId);
        rec.nativeSessionId = crypto.randomUUID();
        rec.sessionUsed = false;
        rec.sessionCostTotal = 0;
        delete rec.resumeAt;
        if (switchedCodex) {
          delete rec.contextTokens;
          delete rec.contextWindow;
          delete rec.moved;
        } else delete rec.handoff;
      } else if (rec.sessionUsed && !rec.moved) {
        this.emit(st, { type: 'system.note', text: 'Resumed session' }, msg.turnId);
      }
      this.makeRoomForCli(st);
      this.startSession(st, account, forStart);
    }
    // Projects the session hasn't been told about: one it was put in while
    // live, or since it last ran. A fresh session got them as instructions.
    // Kept for the next message when this one is a command.
    const tasks = !command && !rec.outside ? this.taskNews?.(rec.id, text) : undefined;
    if (tasks) text = tasks + '\n\n' + text;
    const news = command ? undefined : this.projectNews(rec);
    if (news) text = `${news}\n\n${text}`;
    if (rec.moved) {
      // A CLI that moves folders itself: the live session got setCwd, or a
      // released one resumes in the new folder (startSession passes it).
      this.emit(st, { type: 'system.note', text: `Moved to ${rec.cwd}. The session carries on there.` }, msg.turnId);
      delete rec.moved;
    }
    // Kept for the next message when this one is a command, as the news is.
    if (rt.turn) rt.turn.dispatched = true;
    rt.ranWith = { model: rec.model };
    const send = () => {
      // Mike's words reached the agent (Gemini's sixth review): not before.
      if (rt.turn?.freshWork) rt.turn.clearsCarry = true;
      // Recheck after pool selection and setup. A different provider has
      // different billing, and the model may have changed while it queued.
      if (msg.fastOnce) {
        const login = this.accounts.get(rec.accountId);
        if (login?.provider === msg.fastOnce && rec.provider === msg.fastOnce &&
            modelRow(login, rec.model ?? login.defaultModel)?.supportsFastMode) {
          input.fastOnce = true;
        } else {
          this.emit(st, { type: 'system.note', text: 'Fast is unavailable here. Sending at the usual speed.' }, msg.turnId);
        }
      }
      if (msg.persistentOnce) this.applyPersistentOnce(st, input, msg.turnId);
      this.sendWithInstructionsNews(st, { ...input, text, images });
      told(input.id ?? msg.turnId);
      held.told(input.id ?? msg.turnId);
    };
    if (command) {
      // A /<skill> is new work too (housekeeping reset freshWork): Codex's
      // last review.
      if (rt.turn?.freshWork) rt.turn.clearsCarry = true;
      rt.session!.send({ ...input, text, images });
    } else if (!this.compactFirst(st, msg, send)) send();
    if (msg.reviewId && !rec.reviewDeliveries?.includes(msg.reviewId)) {
      (rec.reviewDeliveries ??= []).push(msg.reviewId);
      // A persisted transcript row is not proof of dispatch: both initial
      // events are written before session.send. Mark receipt only afterwards.
      try { this.store.save(rec); } catch (e) {
        this.log.error('could not save review delivery', {threadId: rec.id, reviewId: msg.reviewId, error: String(e)});
      }
      this.markDirty(st);
    }
  }

  // Keeps the number of live CLIs at cfg.maxLive by releasing the one idle
  // the longest. CLIs with a turn, an approval, queued messages or
  // background work are never picked; if every other one is busy the cap
  // is passed rather than stopping work.
  // A folder move, or a move from one Claude login to another (a pool
  // move or a pick by hand), copies the session's transcript to the new
  // folder and config dir so it resumes with everything, rather than a
  // short note. Anything else (another provider, a rebuilt record, a
  // transcript that can't be found) gets the handoff note, as does a
  // resume that then fails (onExited).
  carryTranscript(st: ThreadState, account: Account): boolean {
    const { rec } = st;
    const from = rec.handoff;
    // Claude only: it copies Claude's own transcript files. Codex moves
    // folders in the same session (movesFolders) and never gets here.
    if (rec.provider !== 'claude') return false;
    if (!from || from.rebuilt) return false;
    const sameLogin = from.fromAccountId === rec.accountId;
    if (sameLogin && from.fromCwd === rec.cwd) return false;
    const fromAccount = sameLogin ? account : this.accounts.get(from.fromAccountId);
    if (fromAccount?.provider !== 'claude') return false;
    if (!rec.sessionUsed || !rec.nativeSessionId) return false;
    const ok = this.copyTranscript(fromAccount.configDir, account.configDir, from.fromCwd, rec.cwd, rec.nativeSessionId);
    if (!ok) this.log.info('could not carry the transcript across; using a handoff note', { threadId: rec.id, from: from.fromAccountId, to: rec.accountId });
    return ok;
  }

  // Threads working now: a turn, a background job or a sub-agent going,
  // for keeping the Mac awake (keep-awake.ts).
  workingThreads(): number {
    let n = 0;
    for (const { rec, rt } of this.threads.values()) {
      if (rt.deleted) continue;
      if (rt.turn || rt.tasks.length || rt.wakeTimer || rec.subagents?.some((a) => a.status === 'running')) n++;
    }
    return n;
  }

  makeRoomForCli(starting: ThreadState): void {
    const live = [...this.threads.values()].filter((t) => t !== starting && runningSession(t.rt));
    if (live.length < this.cfg.maxLive) return;
    const idle = live
      .filter((t) => !t.rt.turn && t.rt.approvals.size === 0 && t.rec.queue.length === 0 && t.rt.tasks.length === 0 && !t.rt.wakeTimer)
      .sort((a, b) => a.rt.activeAt - b.rt.activeAt);
    for (const t of idle.slice(0, live.length - this.cfg.maxLive + 1)) {
      this.log.info('releasing the longest-idle CLI to stay under the cap', { threadId: t.rec.id, maxLive: this.cfg.maxLive });
      this.releaseSession(t);
    }
  }

  // What a thread's CLI starts with, for startSession and for a CLI started
  // ahead of a new thread (runner/warm-start.ts), which only fits it while
  // these come out the same.
  sessionOptions(st: ThreadState, account: Account, looks: ClaudeLook[] | undefined, resume: boolean): { opts: StartSessionOptions; claude?: ClaudeVerdict; claudeSkipped?: string; heldGrants: boolean } {
    const { rec } = st;
    // Read now, not from the patch list's cache: a pull just before this
    // message may have brought hooks.
    // One the old sandbox experiment shut in, or in a folder it named.
    const retired = this.retiredSandbox(rec.cwd, rec);
    if (retired) throw new Error(retired);
    const claude = rec.provider === 'claude' ? this.patchTrust.checkClaude(rec.cwd, claudeOptions(rec), lookFor(looks, rec.cwd, claudeOptions(rec))) : undefined;
    const claudeSkipped = claude && !claude.trusted ? claude.hash : undefined;
    const heldGrants = Boolean(claude?.trusted && this.modeOf(rec) === 'full' && !this.patchTrust.checkClaude(rec.cwd, { grants: true }, lookFor(looks, rec.cwd, { grants: true })).trusted);
    const id = rec.id;
    const opts: StartSessionOptions = {
      threadId: rec.id,
      cwd: rec.cwd,
      account,
      model: rec.model,
      effort: rec.effort,
      ...(resume && rec.provider === 'codex' && rec.effortInUse ? { previousEffort: rec.effortInUse } : {}),
      permissionMode: this.modeOf(rec),
      ...(rec.outside ? { outside: true } : {}),
      sessionId: rec.nativeSessionId!,
      resume,
      ...(resume && rec.resumeAt ? { resumeAt: rec.resumeAt } : {}),
      mediaDir: this.store.mediaDir(rec.id),
      blobsDir: this.store.blobsDir(rec.id),
      tmpDir: path.join(paths.run(this.cfg.home), 'tmp'),
      allowRules: rec.allowRules ?? [],
      env: threadEnv(rec.id, this.cfg.home, undefined, this.threadKey?.(rec.id)),
      ...this.briefFor(rec, resume, st.rt),
      ...(claudeSkipped ? { untrustedProjectSettings: claudeSettingsWithoutCommands(rec.cwd) } : {}),
      ...(this.followCheckout ? { followCheckout: this.followCheckout } : {}),
      // Read at each call, from the thread's folder then (the thread's own
      // record once there is one: a CLI started ahead of it was started
      // with a stand-in).
      runsAsCode: (file) => this.writeRunsAsCode(this.threads.get(id)?.rec ?? rec, file),
      ...(heldGrants ? { heldGrants: true } : {}),
    };
    return { opts, claude, claudeSkipped, heldGrants };
  }

  // Tracks when any thread's CLI is active below Full access so RunnerUpdater
  // can refuse unvouched self-updates if refs/heads/main moved during that
  // window (`main-vouch.ts`).
  syncRestrictedWindow(st: ThreadState): void {
    const { rec, rt } = st;
    // Held back by an email, it's below Full whatever he picked (runner/outside.ts).
    const restricted = Boolean(runningSession(rt)) && (this.modeOf(rec) !== 'full' || (rt.turn && rt.restrictedWindow !== undefined));
    if (restricted && !rt.restrictedWindow) {
      rt.restrictedWindow = this.restrictedExposure.begin();
    } else if (!restricted && rt.restrictedWindow) {
      rt.restrictedWindow();
      rt.restrictedWindow = undefined;
    }
  }

  // `looks`: deliver's look at the folder's Claude Code settings, taken with
  // no wait since; without one, it looks here.
  startSession(st: ThreadState, account: Account, looks?: ClaudeLook[]): void {
    const { rec, rt } = st;
    const adapter = this.adapters[rec.provider];
    if (!adapter) throw new Error(`This runner can't run ${providerName(rec.provider)} threads.`);
    // Checked here, where every way a thread runs (a send, a carry-on, a
    // wake, a review) comes through, rather than at each of them.
    if (rec.copied) throw new Error(COPIED_REFUSAL);
    // The switch turned on, or the folder changed, since the turn's login was
    // picked (beforeTurn): the next one moves it.
    const off = this.offKeptPool(rec, account.id);
    if (off) throw new Error(nowKept(off));
    if (!rec.nativeSessionId) rec.nativeSessionId = crypto.randomUUID();
    const resume = Boolean(rec.sessionUsed);
    if (!resume) delete rec.codexSessionMode;
    // A new generation, so whatever an older CLI still says goes nowhere,
    // and this CLI is the fresh one anything asked for: a release asked of
    // the last one doesn't carry over to it (thread 8a971407).
    this.cli(st, { kind: 'begin', resume });
    // As held: a thread an email holds back runs below Full whatever he
    // picked (Gemini's review of the email watcher's pins, 11 Dec 2026).
    if (this.modeOf(rec) !== 'full' && !rt.restrictedWindow) {
      rt.restrictedWindow = this.restrictedExposure.begin();
    }
    const gen = rt.generation;
    const sink: SessionSink = {
      canFinishWithText: () => Boolean(rt.turn?.byMike && !rt.turn.command && !rt.turn.part &&
        !rt.turn.interruptRequested && !rt.turn.shellsStarted?.size && !rt.tasks.length && !rt.awaitedShells?.length &&
        !rt.approvals.size && rec.needs?.needs !== 'you' && !rec.needs?.afterJobs && !rec.reviews?.some(r => r.status === 'pending') &&
        !this.hasPendingReview(rec) && !this.reviewOwes(rec.id)),
      output: (o) => {
        if (cliHears(rt, gen) === 'stale') return;
        rt.lastOutputAt = this.clock.now();
        try {
          this.onOutput(st, o, gen);
        } catch (e) {
          // Most likely the disk (full, permissions). The CLI carries on;
          // say so rather than let the error look like a CLI crash.
          this.log.error('could not handle CLI output', { threadId: rec.id, kind: o.kind, error: String(e) });
          this.notice('error', `Couldn't save part of "${rec.title}": ${(e as Error).message}`);
        }
      },
      requestApproval: (req) => this.requestApproval(st, gen, req),
      requestQuestion: (req) => this.requestQuestion(st, gen, req),
      exited: (err, unreceived) => this.onExited(st, gen, err, unreceived),
    };
    rt.cliVersion = undefined;
    rt.sessionProvider = rec.provider;
    rt.sessionAccountId = account.id;
    rt.sessionModel = undefined;
    rt.startVersion = this.cliList()?.find((c) => c.provider === rec.provider)?.installedVersion;
    const { opts, claude, claudeSkipped, heldGrants } = this.sessionOptions(st, account, looks, resume);
    rt.codexStartModel = rec.provider === 'codex' ? opts.model : undefined;
    rt.codexSessionId = rec.provider === 'codex' ? opts.sessionId : undefined;
    rt.startingCodexHandoff = rec.provider === 'codex' && !resume && rec.handoff?.codexMode ? rec.handoff : undefined;
    rt.claudeSkipped = claudeSkipped;
    rt.claudeSkippedSilent = Boolean(claude && !claude.trusted && claude.reason === 'unchecked' && claude.silent);
    rt.claudeHeldGrants = heldGrants;
    // A CLI started ahead of this thread with these same options takes the
    // place of a new one (runner/warm-start.ts).
    const session = this.takeSpare(st, opts, sink) ?? adapter.start(opts, sink);
    this.cli(st, { kind: 'spawned', session });
    // Every input to the CLI (a turn, a steer, a retry after the session
    // went) sends only the thread's own pictures (ownInput), whichever path
    // it took (Codex's review, 17 Nov: a retry re-sent a logged message's
    // pictures as they were).
    const send = session.send.bind(session);
    session.send = (input) => {
      // The one way anything reaches this CLI, so whatever a path above it
      // waited for, nothing goes to a login the thread is now kept off.
      const now = this.offKeptPool(rec, account.id);
      if (now) throw new Error(nowKept(now));
      send(this.ownInput(st, input));
    };
    if (claude && !claude.trusted && !(claude.reason === 'unchecked' && claude.silent)) this.noteClaudeSkipped(st, claude);
    this.log.info('session started', { threadId: rec.id, resume, accountId: account.id, ...(rec.resumeAt ? { resumeAt: rec.resumeAt } : {}) });
    this.markDirty(st);
  }

  // `gen`: the CLI it came from (startSession's sink drops an older one's).
  onOutput(st: ThreadState, o: AdapterOutput, gen = st.rt.generation): void {
    const { rec, rt } = st;
    if (rt.turn?.dispatched && !rt.closing && !rt.turn.foreignOutput && ((o.kind === 'delta' && o.delta.text.length > 0) ||
      (o.kind === 'event' && ['assistant.text', 'reasoning', 'tool.call', 'tool.result', 'edit.diff', 'image'].includes(o.event.type)))) {
      rt.turn.modelOutput = true;
      if (rt.turn.raisedFull) this.noteFullSeen(st);
    }
    switch (o.kind) {
      case 'inputAccepted':
        if (rt.turn?.turnId === o.id && rt.startingCodexHandoff && rec.handoff === rt.startingCodexHandoff
          && rec.nativeSessionId === rt.codexSessionId && rec.accountId === rt.sessionAccountId) {
          rec.sessionUsed = true;
          delete rec.handoff;
          rt.startingCodexHandoff = undefined;
          this.refreshCodexHandoff(st, this.accounts.get(rec.accountId));
          this.markDirty(st);
        }
        break;
      case 'messageState': {
        const turn = rt.turn;
        if (o.state === 'started' && turn?.precompact) {
          turn.foreignOutput = turn.precompact.id !== o.id;
          break;
        }
        if (!turn?.inputs?.has(o.id)) break;
        turn.deliveryKnown = true;
        if (o.state === 'started') {
          (turn.startedMessages ??= new Set()).add(o.id);
          turn.foreignOutput = false;
          if (turn.recoveryInput === o.id) this.settleInterruptedMessages(st);
        } else if (o.state === 'cancelled') (turn.cancelledMessages ??= new Set()).add(o.id);
        break;
      }
      case 'event': {
        let ev = o.event;
        this.seeWake(st, ev);
        // The CLI's own line for a compaction this runner asked for ahead of
        // the turn says why (runner/cold-compact.ts).
        const pre = rt.turn?.precompact;
        if (ev.type === 'system.note' && ev.text === 'Compacted the conversation' && pre && pre.gen === gen && !pre.compacted && !rt.turn?.foreignOutput) {
          pre.compacted = true;
          ev = { ...ev, text: this.coldNote(pre) };
        }
        // A Codex child's items carry its prefix (<child>/<id>); Claude's
        // sub-agents never reach the thread's events.
        const own = !('itemId' in ev && ev.itemId?.includes('/'));
        // The agent's own words after an accepted end_turn (reply-phase.ts):
        // dropped before they can become the preview or a second message,
        // thinking too (Opus mused "I'd already wrapped up" under its
        // summary, 29 Oct 2026). Unless it's the reply (one reply), the real
        // message a narration block's summary stood for, in its place, or
        // the message bullets stood for.
        if (own && (ev.type === 'assistant.text' || ev.type === 'reasoning')) {
          const said = this.reply(st, ev.type === 'assistant.text' ? { kind: 'text', itemId: ev.itemId, text: ev.text, ...(ev.narration ? { narration: true } : {}) } : { kind: 'reasoning', itemId: ev.itemId });
          const out = said?.ok ? said.out : undefined;
          if (out?.tookCard) this.log.info('took the card from the reply', { threadId: rec.id, needs: out.tookCard.needs, asks: out.tookCard.asks?.length ?? 0 });
          if (out?.route === 'dropped') {
            rt.inProgress.delete(ev.itemId);
            rt.pendingDeltas.delete(ev.itemId);
            this.log.info(rt.turn?.yielding ? 'dropped yield text before next prompt' : 'dropped text after end_turn', { threadId: rec.id, chars: ev.text.length });
            break;
          }
          if (out?.route === 'summaryReplaced') {
            rt.inProgress.delete(ev.itemId);
            this.log.info('replaced a summary with the text after end_turn', { threadId: rec.id, chars: ev.text.length });
          }
          if (out?.route === 'owedKept') this.log.info('kept the message after end_turn its bullets stood for', { threadId: rec.id, chars: ev.text.length });
          if (out?.text && (out.route === 'reply' || out.route === 'summaryReplaced')) ev = { type: 'assistant.text', ...out.text };
        }
        if (ev.type === 'assistant.text' || ev.type === 'reasoning' || ev.type === 'usage.banner') {
          this.flushDeltas(st);
          rt.inProgress.delete(ev.itemId);
          rt.pendingDeltas.delete(ev.itemId);
        }
        // Once the turn has its summary, that is the reply: Codex's final
        // answer after it folds away in the app and isn't the preview.
        if (ev.type === 'assistant.text' && !rt.turn?.summarized && !rt.turn?.headline && ev.text.trim()) rec.preview = oneLine(ev.text, LIMITS.previewChars);
        if (own && ev.type === 'assistant.text' && ev.text.trim() && rt.turn) rt.turn.sawText = true;
        // end_turn's call and its result move the reply phase (reply-phase.ts):
        // what the result took, refused or added, and what it writes.
        let ended: ReplyOut | undefined;
        if (rt.turn) {
          if (ev.type === 'tool.call' && own && ev.name === `mcp__${SERVER_NAME}__${END_TURN_TOOL}`) {
            (rt.turn.endTurnShells ??= new Map()).set(ev.itemId, new Set(rt.turn.shellsStarted));
            this.noteWaitSeqs(st, ev.input);
            this.reply(st, { kind: 'call', itemId: ev.itemId, input: ev.input, by: leastAuthority(rt.turn.endTurnBy, this.authorityNow(rec.id)) });
          }
          let wasOwnEndTurn = false;
          if (ev.type === 'tool.result') {
            rt.turn.holdPasses?.delete(ev.itemId);
            const preShells = rt.turn.endTurnShells?.get(ev.itemId);
            if (preShells !== undefined) {
              wasOwnEndTurn = true;
              rt.turn.endTurnShells!.delete(ev.itemId);
              // Shells started before an accepted end_turn (e.g. a dev server
              // left for Mike) are accounted for by it — even if steer()
              // cleared endTurnCall while the call was in flight — while any
              // shell started afterward (e.g. after a wake or steer) stays.
              if (endTurnTaken(ev)) {
                if (rt.turn.shellsStarted) {
                  for (const id of preShells) rt.turn.shellsStarted.delete(id);
                  if (!rt.turn.shellsStarted.size) rt.turn.shellsStarted = undefined;
                }
                delete rt.awaitedShells;
              }
            }
          }
          if (ev.type === 'tool.result' && (ev.itemId === rt.turn.endTurnCall || (wasOwnEndTurn && !ev.ok && endTurnRefusedUnreadNextPrompt(ev)))) {
            const res = this.reply(st, { kind: 'result', itemId: ev.itemId, ok: ev.ok, text: ev.text });
            ended = res?.ok ? res.out : undefined;
            if (ended?.headline) rec.preview = oneLine(ended.headline, LIMITS.previewChars);
          }
          // For hooks and the librarian only, never trust: these include
          // previews (an edit.diff before approval) and edits that were
          // then denied or failed. Trust comes from 'wrote' alone.
          // Whole paths, from where the CLI is: a thread moved to another
          // folder mid-turn hasn't changed the file of that name there.
          const edited = (file: string) => rt.turn!.edited.add(path.resolve(rec.moved?.fromCwd ?? rec.handoff?.fromCwd ?? rec.cwd, file));
          if (ev.type === 'edit.diff') edited(ev.path);
          else if (ev.type === 'tool.call' && (ev.kind === 'edit' || ev.kind === 'write')) {
            const file = ev.input.file_path ?? ev.input.path ?? ev.input.notebook_path;
            if (typeof file === 'string') edited(file);
          } else if (ev.type === 'tool.call' && own && ev.kind === 'command') {
            const cmd = Array.isArray(ev.input.command) ? ev.input.command.join(' ') : ev.input.command;
            if (typeof cmd === 'string') {
              rt.turn.workedIn ??= new Set();
              for (const dir of commandFolders(cmd, rec.cwd, this.panelsRoot ?? os.homedir())) rt.turn.workedIn.add(dir);
            }
          }
        }
        // A Full access call that names the email watcher's scripts or
        // decisions is when a change there is its (mail-pins.ts).
        if (ev.type === 'tool.call' && this.modeOf(rec) === 'full' && !rt.restrictedWindow) mailPins()?.fullCall(`${rec.id}:${ev.itemId}`, ev.input, ev.kind);
        else if (ev.type === 'tool.result') mailPins()?.fullResult(`${rec.id}:${ev.itemId}`);
        const part = rt.turn?.part ? { part: rt.turn.part } : {};
        if (ev.type === 'assistant.text' && rt.turn?.part) ev = { ...ev, part: rt.turn.part };
        this.emit(st, ev, rt.turn?.turnId);
        // The reply a reopened turn wrote, again under the card it was sent
        // back for: the apps take a turn's reply from after its last card.
        if (ev.type === 'tool.result' && ended?.restate !== undefined) {
          this.emit(st, { type: 'assistant.text', itemId: `${ev.itemId}.reply`, text: ended.restate, final: true, ...part }, rt.turn?.turnId);
        }
        // end_turn's summary, written as the turn's reply straight after
        // the call it came in (docs/protocol/needs-you.md, "The summary").
        if (ev.type === 'tool.result' && ended?.summary !== undefined) {
          rec.preview = oneLine(ended.summary, LIMITS.previewChars);
          this.emit(st, { type: 'assistant.text', itemId: `${ev.itemId}.summary`, text: ended.summary, summary: true, ...(this.cfg.bulletReplies ? {} : { givesWay: true as const }), ...part }, rt.turn?.turnId);
        }
        break;
      }
      case 'delta':
        // Streamed text after an accepted end_turn, dropped like its frame
        // above, so it doesn't flash up and vanish.
        // That includes the message an owed reply keeps (owedReply): it
        // lands whole, as a sign-off line it drops would leave a row behind.
        if (o.delta.type === 'assistant.text.delta' || o.delta.type === 'reasoning.delta') this.seeWake(st, { type: 'assistant.text', itemId: o.delta.itemId });
        if (rt.turn && dropsStream(rt.turn) && (o.delta.type === 'assistant.text.delta' || o.delta.type === 'reasoning.delta') && !o.delta.itemId.includes('/')) break;
        this.addDelta(st, o.delta);
        break;
      case 'session':
        if (rt.sessionProvider === 'codex' && rec.nativeSessionId !== rt.codexSessionId) break;
        rec.nativeSessionId = o.nativeSessionId;
        rec.sessionUsed = !rt.startingCodexHandoff;
        if (rt.sessionProvider === 'codex') {
          rt.codexSessionId = o.nativeSessionId;
          rec.codexSessionMode ??= codexSessionMode(rt.codexStartModel ?? o.model);
        }
        // This session is there, so a later one that can't be found gets
        // its own fresh start.
        this.cli(st, { kind: 'init', gen });
        if (rec.status === 'starting') rec.status = rt.approvals.size ? 'waiting' : 'running';
        if (o.model) {
          rt.sessionModel = o.model;
          rec.modelInUse = o.model;
          // A thread with no model of its own shows what the account's
          // default really is, which the settings alone can only guess.
          if (!rec.model && !rt.codexStartModel && rec.accountId === rt.sessionAccountId) this.learnAccount(rec.accountId, { defaultModel: o.model });
        }
        this.markDirty(st);
        break;
      case 'effort':
        // A one-turn override mustn't become the chip's implicit setting.
        if (o.level === 'persistent' && rt.turn?.persistentOnce && rec.effort !== 'persistent') break;
        if (rec.effortInUse !== o.level) {
          rec.effortInUse = o.level;
          this.markDirty(st);
        }
        break;
      case 'context':
        rec.contextTokens = o.contextTokens;
        // When the cache was last used (runner/cold-compact.ts).
        rec.lastModelAt = this.isoNow();
        if (o.contextWindow !== undefined) rec.contextWindow = o.contextWindow;
        this.markDirty(st);
        break;
      case 'limits': {
        // The account's usage lives in D's UsageStore, which tells clients
        // through accounts.updated when it matters.
        const id = rt.sessionAccountId ?? rec.accountId;
        // Another email signed into the same login folder doesn't inherit the
        // previous email's ran-dry block.
        const prevEmail = this.dryEmail?.get(id) ?? this.safeAccounts().find((a) => a.id === id)?.email;
        if (o.email && prevEmail && o.email.toLowerCase() !== prevEmail.toLowerCase()) {
          this.ranDry.delete(id);
          this.dryRoom.delete(id);
          this.dryEmail?.delete(id);
          this.claudeModelDry.delete(id);
        }
        // A login that just ran dry: the reading its CLI took after the turn
        // is what it ran dry at, if less than the reading before it.
        const was = this.dryRoom.get(id);
        const now = this.clock.now();
        const provider = rt.sessionProvider ?? rec.provider;
        // Claude's plan read is optional. A year token alone has none.
        const needsFallbackEnd = provider === 'claude' || !this.adapters[provider]?.readLimits;
        let dry = was !== undefined && (this.ranDry.get(id) ?? 0) > now;
        // A Claude login told by its own CLI that it's allowed again (extra
        // usage switched on, a limit lifted early): back. Its plan read
        // may be unavailable for days. Not Grok's: its CLI can read room while billing
        // refuses (a 402), so its block holds until its own end. Nor a
        // spend limit's: the reading is of the plan's windows, which that
        // cap isn't one of, so another session's "allowed" says nothing.
        if (dry && provider === 'claude' && o.blocked === false && !this.usage?.spendLimitHeld?.(id)) {
          this.ranDry.delete(id);
          this.dryRoom.delete(id);
          this.dryEmail?.delete(id);
          dry = false;
        }
        // When a block no window explains ends, if the CLI said and it's ahead.
        const ownEnd = o.blocked && o.blockedUntil !== undefined && o.blockedUntil > now ? o.blockedUntil : undefined;
        // Else, if a recheck may be unavailable, the documented 30
        // minutes: markRanDry may never come (a pinned thread doesn't mark,
        // a restart or a turn that completes skips it), and nothing else
        // would end it. A window at its limit still wins (UsageStore.record).
        // An end an earlier reading named (days off, say) stands: a later
        // rejection naming none doesn't cut it to those 30 minutes.
        const named = o.blocked && needsFallbackEnd ? this.usage?.blockedUntil?.(id) : undefined;
        const end = ownEnd ?? (o.blocked && needsFallbackEnd ? Math.max(now + UNKNOWN_WAIT_MS, named ?? 0) : undefined);
        if (dry && was !== undefined) {
          const deciding = decidingWindows(o);
          const least = o.blocked ? 0 : deciding.length ? Math.min(...deciding.map((w) => w.remainingPercent)) : was;
          this.dryRoom.set(id, Math.min(was, least));
          // And it holds until the window at its limit resets, if it says.
          const ends = deciding.filter((w) => w.remainingPercent < MIN_ROOM_PERCENT && w.resetsAt).map((w) => Date.parse(w.resetsAt!)).filter(Number.isFinite);
          if (ownEnd !== undefined) ends.push(ownEnd);
          if (o.blocked && ends.length) this.ranDry.set(id, Math.max(this.ranDry.get(id) ?? 0, ...ends));
        }
        try {
          this.usage?.record(id, {
            windows: this.holdClaudeModelWindows(id, o.windows),
            // While it's dry the store keeps it blocked until the runner's
            // end for it, whatever this session's reading says (a 402 while
            // Grok still reads room, or another session's), so limit-recheck
            // goes on reading it; a blocked reading with no end of its own
            // mustn't leave a block nothing ends either.
            ...(dry ? { blocked: true, blockedUntil: this.ranDry.get(id) } : o.blocked !== undefined ? { blocked: o.blocked, ...(end !== undefined ? { blockedUntil: end } : {}) } : {}),
            ...(o.email ? { email: o.email } : {}),
            ...(o.plan ? { plan: o.plan } : {}),
            ...(o.resets ? { resets: o.resets } : {}),
            ...(o.aside ? { aside: o.aside } : {}),
          });
        } catch (e) {
          this.log.warn('could not record a usage reading', { accountId: id, error: String(e) });
        }
        break;
      }
      case 'promptModel':
        // What the agent really runs this turn on (deliver's guess before).
        rt.ranWith = { model: o.model };
        break;
      case 'cliVersion': {
        if (o.version) rt.cliVersion = o.version;
        // Started on the version an update wants: nothing to move.
        const said = this.cli(st, { kind: 'version', gen, atWanted: o.version !== undefined && this.wantedVersion[rec.provider] === o.version });
        if (said.ok && said.out.reportStart) this.tellStarted(rec.provider, o.version ?? rt.startVersion, true);
        // With no version said, it only got going.
        if (!o.version) break;
        if (rec.cliVersion && rec.cliVersion !== o.version) {
          this.emit(st, { type: 'system.note', text: `${cliName(rec.provider)} ${o.version} from this turn on (was ${rec.cliVersion})` }, rt.turn?.turnId);
        }
        if (rec.cliVersion !== o.version) {
          rec.cliVersion = o.version;
          this.markDirty(st);
        }
        break;
      }
      case 'cliTurn':
        if (rt.turn) rt.turn.foreignOutput = true;
        // The CLI started a turn of its own. Give it a turn in the thread so
        // its output isn't loose, the status says running, and the app
        // flags it when it ends. A message the runner already sent waits
        // in the CLI's queue; its turn takes this output too.
        if (!rt.turn) this.openCliTurn(st);
        // It reads the results that woke it, in a turn of Mike's too.
        else this.pruneAwaited(st);
        rt.turn!.cliStarted = true;
        if (o.note) {
          if (rt.turn!.auto) rt.turn!.wokeFromJob = true;
          this.emit(st, { type: 'system.note', text: o.note }, rt.turn!.turnId);
        }
        break;
      case 'endTurnNudge':
        // Sent back for a card under a reply already written: that reply
        // stands, so words from here are dropped like any after end_turn.
        this.reply(st, { kind: 'nudge', reopen: o.reopen === true, rewrite: o.rewrite === true });
        break;
      case 'tasks': {
        const endedTasks = rt.tasks.filter((t) => !o.tasks.some((n) => n.id === t.id));
        if (rt.turn) {
          for (const t of o.tasks) {
            if (t.kind === 'shell' && !rt.tasks.some((b) => b.id === t.id)) (rt.turn.shellsStarted ??= new Set()).add(t.id);
          }
        }
        // Claude starts a turn of its own to read a finished task's result;
        // Codex doesn't (wakesAfterTasks: false), so there it would only
        // look busy for WAKE_GRACE_MS for nothing.
        // The live CLI's provider: a thread switched to Codex during the
        // turn still has its Claude CLI here, which wakes.
        const wakes = this.adapters[rt.sessionProvider ?? rec.provider]?.wakesAfterTasks !== false;
        const ended = endedTasks.length > 0 && wakes;
        this.cli(st, { kind: 'tasks', gen, tasks: o.tasks });
        if (wakes) rt.finished.push(...endedTasks);
        // The CLI reports the list shrinking a moment before it starts the
        // turn that reads the result. A restart in between would lose that
        // turn, so the thread stays busy until it starts.
        if (ended && !rt.turn) this.startWakeGrace(st);
        else if (ended) rt.taskEndedInTurn = true;
        // The summary's background list changed: the app shows it, and a
        // pending restart waits on background work and re-checks on
        // thread.updated.
        this.markDirty(st);
        // A done card that lists a job as still running (loose-ends.ts),
        // and its starter's, which counts it as working while one runs.
        this.recheckLooseEnds(st);
        this.recheckStarter(st);
        // Background work keeps the CLI live; once it's done the idle
        // countdown starts again.
        if (o.tasks.length) {
          rt.idleTimer?.cancel();
          rt.idleTimer = undefined;
        } else if (!rt.turn) this.scheduleIdle(st);
        break;
      }
      case 'subagent':
        this.updateSubagent(st, o.update);
        break;
      case 'wrote':
        // Patch files, and helpers a trusted patch may import, an edit the
        // CLI says it made: trusted as that edit left them, and only while
        // the file still has those bytes (patch-trust.ts). Only one made on
        // Full access, by the mode recorded with the call: in Ask and Auto
        // permission to edit a file isn't permission to run it, so what it
        // wrote waits for Mike in Patches (code-writes.ts, Gautam's scan
        // F1 and F4). Only inside the thread's own folder.
        if (o.mode !== 'full') break;
        this.trustAgentPatches(
          o.files.map((f) => ({ ...f, path: path.resolve(rec.cwd, f.path) })),
          rec.cwd,
          true,
        );
        break;
      case 'planProposed':
        // A newer plan replaces one still waiting (Codex can propose
        // again in plan mode); the old card just stops offering Go ahead.
        if (rec.openPlan && rec.openPlan !== o.itemId) this.emit(st, { type: 'plan.resolved', itemId: rec.openPlan, decision: 'revise' }, rt.turn?.turnId);
        rec.openPlan = o.itemId;
        this.emit(st, { type: 'plan.proposed', itemId: o.itemId, text: o.text }, rt.turn?.turnId);
        this.markDirty(st);
        break;
      case 'approvalQueue': {
        const pending = [...rt.approvals.values()].find((p) => p.kind === 'tool' && p.itemId === o.toolUseId);
        if (pending?.kind !== 'tool') break;
        pending.queued = new Set(o.calls.map((c) => c.itemId));
        this.emit(st, { type: 'approval.queued', approvalId: pending.approvalId, calls: o.calls }, rt.turn?.turnId);
        break;
      }
      case 'allowRules': {
        const rules = new Set(rec.allowRules ?? []);
        for (const r of o.rules) rules.add(r);
        rec.allowRules = [...rules];
        this.markDirty(st);
        break;
      }
      case 'result': {
        const r = o.result;
        const turn = rt.turn;
        if (!turn) break;
        // A background turn can end before delivery starts a compaction.
        // Older CLIs will not send a started frame to clear this marker.
        if (r.own) turn.foreignOutput = false;
        // The compaction sent ahead of the message (runner/cold-compact.ts).
        // A turn the CLI ran by itself meanwhile isn't it: keep waiting.
        if (turn.precompact && cliHears(rt, turn.precompact.gen) !== 'stale') {
          if (compactionResult(turn.precompact, r)) this.compactDone(st, r);
          break;
        }
        // A folded-in message may have no started frame of its own. The
        // result's explicit receipts still mean the CLI took that input.
        if (!r.own && turn.deliveryKnown) {
          for (const id of r.answered ?? (r.answers ? [r.answers] : [])) {
            if (r.unreceived?.includes(id)) continue;
            (turn.startedMessages ??= new Set()).add(id);
            if (turn.recoveryInput === id) this.settleInterruptedMessages(st);
          }
        }
        this.saveInterruptedMessages(st, r);
        // Put back to its wait: over, whatever the CLI had left to answer.
        if (turn.putBack) {
          this.completeTurn(st, r);
          break;
        }
        if (!r.own && !turn.deliveryKnown && !r.unreceived?.includes(turn.recoveryInput ?? '') && ((!turn.interruptRequested && r.outcome === 'completed') || turn.modelOutput || (r.usage && Object.values(r.usage).some(n => typeof n === 'number' && n > 0)))) this.settleInterruptedMessages(st);
        // Which of this turn's messages the CLI's turn answered. The CLI
        // lists them in sending order, so everything up to the last one
        // named went with it. A CLI without lifecycle frames can only say
        // whether the turn was its own; if not, it answered the one at the
        // front.
        const named = r.answered ?? (r.answers !== undefined ? [r.answers] : r.own ? [] : turn.messages.slice(0, 1));
        const last = Math.max(-1, ...named.map((id) => turn.messages.indexOf(id)));
        if (last >= 0) turn.messages.splice(0, last + 1);
        if (turn.messages.length && (r.queuedTurns === 0 || r.errorKind === 'usageLimit')) {
          // The CLI has nothing left to run, so a message sent during the
          // turn went nowhere (an error ended its queue). Say so rather than
          // wait for an answer that won't come.
          const unsaved = turn.messages.some(id => !turn.startedMessages?.has(id) && !rec.interruptedMessages?.includes(turn.inputs?.get(id) ?? -1) && !turn.requeuedMessages?.has(id));
          turn.messages = [];
          if (!turn.interruptRequested || unsaved) {
            const droppedNote = 'A message sent during this turn was dropped by the CLI. Send it again.';
            this.emit(st, { type: 'system.note', text: droppedNote }, turn.turnId);
            rec.preview = oneLine(droppedNote, LIMITS.previewChars);
            // A dropped message must always reach Mike, never stay hidden behind
            // an earlier end_turn or an awaited shell.
            turn.shellsStarted = undefined;
            delete rt.awaitedShells;
            this.reply(st, { kind: 'message' });
          }
        }
        // Still something to answer: a turn the CLI ran by itself while
        // this thread's message waited in its queue, or a message sent
        // during the turn that the CLI runs next. The thread's turn goes on
        // until the CLI has answered everything, unless Stop cancelled the
        // rest. A failure in between is shown where it happened.
        if (turn.messages.length && !turn.interruptRequested && r.errorKind !== 'usageLimit') {
          this.flushDeltas(st);
          rt.inProgress.clear();
          // Any end_turn taken by the CLI turn that just finished happened
          // before the queued message(s) ran, so clear it for the next turn.
          // Its shells go with it: shells before an accepted end_turn were
          // already cleared on endTurnTaken, while any remaining shell is
          // awaited unless the part ended with a say (ended, or — when not
          // reopened by wakeRead — replyNeeds or a closing text section).
          const reopenedByWake = Boolean(turn.tookEndTurn && !turn.ended);
          const hadSay = Boolean(turn.ended || (!reopenedByWake && (turn.replyNeeds || (!turn.command && turn.lastText && needsFromText(turn.lastText)))));
          if (turn.shellsStarted?.size) {
            if (r.outcome === 'completed' && !hadSay && this.wakes(st)) rt.awaitedShells = [...new Set([...(rt.awaitedShells ?? []), ...turn.shellsStarted])];
            turn.shellsStarted = undefined;
          }
          if (r.outcome === 'completed' && hadSay) delete rt.awaitedShells;
          turn.endTurnShells = undefined;
          turn.sawText = undefined;
          this.reply(st, { kind: 'message' });
          turn.wake = undefined;
          if (r.outcome === 'failed' && r.error) this.emit(st, { type: 'error', message: r.error }, turn.turnId);
          turn.replyResetSeq = rec.lastSeq;
          turn.part = (turn.part ?? 0) + 1;
          break;
        }
        this.completeTurn(st, r);
        break;
      }
    }
  }

  startWakeGrace(st: ThreadState): void {
    const { rec, rt } = st;
    rt.wakeTimer?.cancel();
    const adapter = this.adapters[rt.sessionProvider ?? rec.provider];
    const graceMs = adapter?.wakeGraceMs ?? WAKE_GRACE_MS;
    rt.wakeTimer = this.clock.setTimeout(() => {
      rt.wakeTimer = undefined;
      const finished = rt.finished;
      rt.finished = [];
      this.markDirty(st);
      // No turn came to read the result: a done card held back for one
      // stands, and a helper's held turn ends its run.
      if (!rt.turn) {
        // Shells its last turn ended on without end_turn, waiting for them,
        // that have ended unread: nudged below rather than left with Mike.
        // First, so a review's finish isn't settled on the
        // turn that was still waiting: a queued or started nudge holds both
        // back until its own turn ends (Codex's and Gemini's review, 28 Nov).
        const unread = this.unreadAwaited(st);
        this.pruneAwaited(st);
        if (unread.length && adapter?.nudgesUnreadShells) this.nudgeUnreadShells(st, unread.length, finished.filter((t) => unread.includes(t.id)));
        this.settlePendingFinish(st);
      }
      // Mike's turn is running: the CLI may read the result after it, so it
      // counts as ended in that turn, and the grace starts again at its end
      // (Codex's review, 22 Nov 2026).
      else rt.taskEndedInTurn = true;
      // A version move, a fresh CLI, or an idle countdown that fired during
      // wake grace was waiting for the grace to end.
      if ((rt.versionMove || rt.releaseWhenIdle || this.queueHeld(st) || !rt.idleTimer) && !rt.turn) this.scheduleIdle(st);
    }, graceMs);
  }

  // The CLI never woke for a shell its last turn ended waiting on (no
  // end_turn): that turn said it would carry on, and nothing else will
  // make it, so the runner does, rather than the thread landing in Mike's
  // inbox with no card (28 Nov 2026, c2df7d18: OpenCode stopped tb land at
  // 30 minutes and its wake came after the grace, which an update's
  // handover then took as nothing coming). STOPPED_WORK_WAKES in a row at
  // most, reset by anyone else writing to the thread.
  private nudgeUnreadShells(st: ThreadState, count: number, ended: BackgroundTask[]): boolean {
    const { rec, rt } = st;
    // Not behind a message Mike's interrupted turn left unread: kickQueue
    // wouldn't start it, and it would go after his next one, stale.
    if (this.stopping || rt.deleted || rt.turn || rec.queue.length || rec.interruptedMessages?.length || this.bucket(rec) !== 'inbox') return false;
    const wakes = rec.stoppedWorkWakes ?? 0;
    if (wakes >= STOPPED_WORK_WAKES) return false;
    const what = ended.map((t) => t.description || t.type);
    try {
      rec.stoppedWorkWakes = wakes + 1;
      this.sendTo(st, unreadShellsMessage(count, what, wakes + 1 >= STOPPED_WORK_WAKES), [], { origin: 'runner', queue: true, wakeReason: UNREAD_SHELLS_WAKE, ...this.carryOnCeiling(st) });
      this.log.info('nudged a thread whose CLI never woke for its shell', { threadId: rec.id, what });
      return true;
    } catch (e) {
      rec.stoppedWorkWakes = wakes;
      this.log.error('could not nudge a thread whose CLI never woke for its shell', { threadId: rec.id, error: String(e) });
      return false;
    }
  }

  // A background wake turn ended without writing any reply or calling
  // end_turn, with nothing else still running: ask the agent once to report
  // where things stand, rather than leaving the thread in the inbox showing
  // its old "waiting for..." text.
  private nudgeSilentWake(st: ThreadState): boolean {
    const { rec, rt } = st;
    if (this.stopping || rt.deleted || rt.turn || rec.queue.length || rec.interruptedMessages?.length || this.bucket(rec) !== 'inbox') return false;
    if (rt.silentWakeGaveUp) return false;
    const nudges = rt.silentWakeNudges ?? 0;
    if (nudges >= SILENT_WAKE_MAX) return false;
    try {
      rt.silentWakeNudges = nudges + 1;
      this.sendTo(st, SILENT_WAKE_MESSAGE, [], { origin: 'runner', queue: true, wakeReason: SILENT_WAKE_REASON, ...this.carryOnCeiling(st) });
      this.log.info('nudged a thread whose background wake ended without a reply', { threadId: rec.id });
      return true;
    } catch (e) {
      rt.silentWakeNudges = nudges || undefined;
      this.log.error('could not nudge a thread whose background wake ended without a reply', { threadId: rec.id, error: String(e) });
      return false;
    }
  }

  // Awaited shells (the last turn ended waiting on them) that have ended.
  private unreadAwaited(st: ThreadState): string[] {
    const going = new Set(st.rt.tasks.map((t) => t.id));
    return (st.rt.awaitedShells ?? []).filter((id) => !going.has(id));
  }

  // Takes back the runner's nudge while it's still queued (the CLI woke
  // after all, someone else wrote, or the thread was put away), uncounted.
  // Found by its mark on the queued message, so one a handover carried
  // across is found too. Returns whether an unread-shells nudge was taken back.
  withdrawNudge(st: ThreadState, opts?: { unreadShellsOnly?: boolean }): boolean {
    const { rec, rt } = st;
    const match = opts?.unreadShellsOnly ? isUnreadShellsNudge : isWakeNudge;
    const removed = rec.queue.filter(match);
    if (!removed.length) return false;
    rec.queue = rec.queue.filter((m) => !match(m));
    const shellRemoved = removed.filter(isUnreadShellsNudge).length;
    const silentRemoved = removed.filter(isSilentWakeNudge).length;
    if (shellRemoved && rec.stoppedWorkWakes) rec.stoppedWorkWakes = Math.max(0, rec.stoppedWorkWakes - shellRemoved);
    if (silentRemoved && rt.silentWakeNudges) {
      const left = Math.max(0, rt.silentWakeNudges - silentRemoved);
      rt.silentWakeNudges = left || undefined;
    }
    this.markDirty(st);
    return removed.length > 0;
  }

  openCliTurn(st: ThreadState): void {
    const { rec, rt } = st;
    const turnId = crypto.randomUUID();
    // What finished and woke the CLI, so the transcript can mark the wait
    // between this turn and the last one with what ended it (Mike, 3 Nov:
    // "still waiting" and "it's back" read as one breath).
    const wokeBy = rt.finished.map((t) => ({ kind: t.kind, description: t.description }));
    this.flushDeltas(st);
    // Mark the turn open before cancelling wakeTimer, withdrawing nudges, or
    // emitting turn.started (which calls markDirty -> queueHandoverCheck): a
    // draining runner must never see a gap with neither wakeTimer nor rt.turn.
    rt.turn = { turnId, startedAt: this.clock.now(), interruptRequested: false, auto: true, messages: [], edited: new Set(), access: this.modeOf(rec), ...(wokeBy.length ? { wokeFromJob: true } : {}), ...(rec.outside ? { hadOutside: rec.outside.source } : {}) };
    rt.ranWith = { model: rec.model };
    try {
      this.emit(st, wokeBy.length ? { type: 'turn.started', turnId, wokeBy } : { type: 'turn.started', turnId }, turnId);
    } catch (e) {
      rt.turn = undefined;
      throw e;
    }
    rt.wakeTimer?.cancel();
    rt.wakeTimer = undefined;
    this.pruneAwaited(st);
    // The CLI woke after all: a nudge still queued for that wake would be
    // a second turn after it, and hold back its end_turn's archive or snooze
    // (Codex's and Gemini's review, 28 Nov 2026).
    if (this.withdrawNudge(st)) rt.turn.wokeFromJob = true;
    rt.finished = [];
    this.dropKeptWait(st);
    // Working again, so not finished for threads waiting on it.
    delete rec.finished;
    // Nor stopped at a limit any more: a move later, or the wait's timer,
    // mustn't carry on a turn this one has moved past (startTurn's same).
    delete rec.limitHitTurn;
    delete rec.limitHitKind;
    if (rec.waitingForRoom) {
      delete rec.waitingForRoom;
      this.armRoomTimer();
    }
    rt.idleTimer?.cancel();
    rt.idleTimer = undefined;
    rt.activeAt = this.clock.now();
    rec.turnId = turnId;
    rec.status = rt.approvals.size ? 'waiting' : 'running';
    rec.lastActivityAt = this.isoNow();
    this.markDirty(st);
  }

  // What a turn cost, added to the thread's total. total_cost_usd is a
  // running total for the native session (resume carries it on); a drop
  // means the CLI started counting again.
  countCost(st: ThreadState, r: TurnResult): number | undefined {
    const { rec } = st;
    if (r.totalCostUsd === undefined) return undefined;
    const prev = rec.sessionCostTotal ?? 0;
    const cost = r.totalCostUsd >= prev ? r.totalCostUsd - prev : r.totalCostUsd;
    rec.sessionCostTotal = r.totalCostUsd;
    rec.costUsd = round6((rec.costUsd ?? 0) + cost);
    return round6(cost);
  }

  completeTurn(st: ThreadState, r: TurnResult): void {
    const { rec, rt } = st;
    const turn = rt.turn;
    if (!turn) return;
    if (turn.putBack) return this.endPutBack(st, r);
    this.noteWakeRead(st, r);
    this.settleInstructionsNews(st, r.outcome === 'completed' && !turn.interruptRequested);
    this.flushDeltas(st);
    rt.inProgress.clear();
    // Not a subagent's card: it's waiting on Mike, not on this turn, and the
    // subagent carries on after it. Expiring them here killed two subagents
    // when their parent's next turn ended, while Mike was away, and the CLI
    // told the parent he had stopped them (7 Nov 2026, thread 7a98a6fd).
    this.expireApprovals(st, 'The turn ended.', { mainOnly: true });
    // A login whose turns bring no usage reading (Gemini) is read soon after:
    // the one the turn ran on, which a move mid-turn has taken off rec. Not
    // after a command the runner answered itself (/status), which ran nothing.
    if (!turn.local) this.limitRecheck?.afterTurn(rt.sessionAccountId ?? rec.accountId);
    const turnCost = this.countCost(st, r);
    const outcome = turn.interruptRequested && r.outcome !== 'completed' ? 'interrupted' : r.outcome;
    // A turn the CLI opened by itself during a wait (a background job
    // ended) that got through ends the wait: the agent has carried on. One
    // that never reached the API doesn't (net-wait.ts): on 7 Dec 2026 a
    // 5 ms, no-token "completed" turn ended the wait and the thread stopped.
    // Before turn.completed goes out, so what reads it sees the wait still
    // on for a turn like that. One that lost
    // the line waits from afterTurn (onNetworkLost).
    const waitedBefore = Boolean(rec.waitingForNetwork);
    if (!(outcome === 'failed' && r.errorKind === 'network')) {
      const errorKind = r.errorKind === 'usageLimit' || r.errorKind === 'auth' ? r.errorKind : undefined;
      this.netWait(st, { kind: 'turnEnded', turnId: turn.turnId, outcome, reached: reachedApi(r), stopped: turn.interruptRequested && !turn.released, ...(errorKind ? { errorKind } : {}) });
    }
    // Ended but not done: a turn during a wait that never reached the API
    // (Stop may have ended the wait). It answered nothing it was sent.
    const noReach = outcome === 'completed' && waitedBefore && !reachedApi(r);
    // The CLI resumed at the cut an edit asked for and has written a turn
    // after it, which is the conversation's end from now on. Kept until
    // then, so a CLI that died first cuts again on the next start.
    // Not a command the runner answered: no CLI resumed for it.
    if (rec.resumeAt && rt.resumed && !turn.local) delete rec.resumeAt;
    if (outcome === 'failed') {
      const loginNotice = r.errorKind === 'auth' ? this.findCodexSignInNotice(st) : undefined;
      const message = r.error || loginNotice;
      if (message) this.emit(st, { type: 'error', message, ...(loginNotice ? { loginNotice } : {}) }, turn.turnId);
    }
    const body: EventBody = {
      type: 'turn.completed',
      turnId: turn.turnId,
      outcome,
      durationMs: Math.max(0, this.clock.now() - turn.startedAt),
    };
    if (turnCost !== undefined) body.costUsd = turnCost;
    if (r.usage) body.usage = r.usage;
    if (outcome === 'failed' && r.error) body.error = r.error;
    // Why it failed (a limit, a full context, the login), so the app can
    // offer the fix without reading the message.
    if (outcome === 'failed' && r.errorKind) body.errorKind = r.errorKind;
    // What it needs from Mike: its end_turn call, else its closing "What I
    // need from you". Only a turn it finished; a stopped one says nothing.
    const prevNext =
      rec.needs?.needs === 'nothing' && rec.needs.seq === rec.lastTurnCompletedSeq && rec.needs.next?.length
        ? { next: rec.needs.next, ...(rec.needs.nextPick ? { nextPick: rec.needs.nextPick } : {}), ...(rec.needs.nextSuggested !== undefined ? { nextSuggested: rec.needs.nextSuggested } : {}) }
        : undefined;
    const agentSaid = outcome === 'completed'
      ? (turn.local && turn.localCard ? { ...turn.localCard, from: 'tool' as const } : turnNeeds(turn))
        ?? (r.plainTextDone ? { needs: 'nothing' as const, from: 'text' as const } : undefined)
      : undefined;
    // The rules it proposed this turn, as asks the runner writes (rule-cards.ts).
    const rules = outcome === 'completed' && !turn.local ? this.withRuleAsks(st, turn, agentSaid) : undefined;
    const said = rules?.said ?? agentSaid;
    // Ended without a say (no end_turn, nothing asked in its text) while a
    // shell it started still runs: it's waiting on that, not on Mike. A wake
    // turn that reads one result and goes on waiting keeps the rest (Codex
    // and Gemini's review, 28 Nov 2026). A runner-answered command changes
    // nothing.
    if (!turn.local) {
      // Earlier ones are kept: still running, or ended with the result
      // still to be read (pruneAwaited takes them off when it is).
      const awaited = outcome === 'completed' && !said && this.wakes(st) ? new Set([...(rt.awaitedShells ?? []), ...(turn.shellsStarted ?? [])]) : new Set<string>();
      if (awaited.size) rt.awaitedShells = [...awaited];
      else delete rt.awaitedShells;
    }
    const explicitNext = Boolean(turn.endTurn && typeof turn.endTurn === 'object' && 'next' in turn.endTurn && (turn.endTurn as Record<string, unknown>).next !== undefined);
    if (outcome === 'completed' && !turn.local && !turn.byMike && said?.needs === 'nothing' && !said.next?.length && !explicitNext && prevNext) {
      said.next = prevNext.next;
      if (prevNext.nextPick) said.nextPick = prevNext.nextPick;
      if (prevNext.nextSuggested !== undefined) said.nextSuggested = prevNext.nextSuggested;
    }
    if (said) {
      body.needs = said.needs;
      if (said.asks) body.asks = said.asks;
      if (said.next) body.next = said.next;
      if (said.nextPick) body.nextPick = said.nextPick;
      if (said.nextSuggested !== undefined) body.nextSuggested = said.nextSuggested;
      body.needsFrom = said.from;
    } else if (outcome === 'completed' && turn.idleCompaction && !turn.sawText) {
      // An empty completion would look like a new reply until the first read.
      // Use the effective card (a postponed decision can be quiet now), or
      // the read position for a plain reply. Never mark the conversation read.
      const { card, cleared } = this.getCardState(rec);
      if (card ? cleared || card.needs === 'nothing' : rec.lastSeenSeq >= rec.lastTurnCompletedSeq) {
        body.needs = 'nothing';
        if (prevNext) Object.assign(body, prevNext);
      }
    }
    // Here rather than only in end_turn's handler: a refused end_turn
    // leaves the asks in the reply's text, and that thread never heard
    // Mike had restarted (29 Oct 2026).
    if (said?.needs === 'you' && asksForAppRestart(agentSaid?.asks)) this.appRestartAsked?.(rec.id);
    // Review by another lab (runner/lab-review.ts): a review thread's
    // verdict is kept for the thread it reviewed (deliverReview), and the
    // turn that answers a round's findings takes the ledger to its card.
    if (outcome === 'completed' && !turn.local) {
      // The latest turn's say: one that ended without a verdict (a later
      // report on tests it left running) doesn't stand on an earlier pass.
      // One with no end_turn at all (Grok's, unseen) gave none either.
      if (rec.reviewOf && (turn.endTurn || this.awaitedReview(rec))) {
        const verdict = turn.endTurn ? parseVerdict(turn.endTurn) : undefined;
        if (verdict) rec.reviewVerdict = verdict;
        else delete rec.reviewVerdict;
        this.markDirty(st);
      }
      const ledger = rec.labReview;
      if (ledger && !noReach && ledger.delivered === ledger.rounds && ledger.answered !== ledger.rounds) {
        applyAnswers(ledger, turn.endTurn);
        // Fixes in the last round there is: no review will look at them.
        if (fixedSinceLastRound(ledger) && ledger.rounds >= LAB_REVIEW_ROUNDS) ledger.unchecked = true;
        body.review = ledgerCard(ledger);
        this.markDirty(st);
      }
    }
    const ev = this.emit(st, body, turn.turnId);
    // Any completed turn replaces the last one's card; one that said
    // neither leaves no card, and counts as before.
    if (outcome === 'completed') {
      if (body.needs !== undefined) {
        rec.needs = {
          seq: ev.seq,
          needs: body.needs,
          ...(body.asks ? openAskState(body.asks) : {}),
          ...(body.next?.length ? { next: body.next } : {}),
          ...(body.nextPick ? { nextPick: body.nextPick } : {}),
          ...(body.nextSuggested !== undefined ? { nextSuggested: body.nextSuggested } : {}),
          // The same rows carried forward keep the threads started from them (startFollowUp).
          ...(rec.needs?.carried?.length && body.next?.length && sameRows(rec.needs.next, body.next) ? { carried: rec.needs.carried } : {}),
          ...(said ? this.afterJobs(st, said) : {}),
        };
        // Which of its asks stand for which rule proposal, signed for this card.
        if (rules && body.asks) rec.ruleAsks = { seq: ev.seq, items: this.signRuleAsks(rec.id, ev.seq, rules.held) };
        else delete rec.ruleAsks;
      }
      // Said nothing at all (no end_turn): asks held for a job and never
      // seen stay as the card, rather than going with a "Landed".
      else if (rec.needs?.afterJobs) {
        rec.needs = { ...rec.needs, seq: ev.seq };
        if (rec.ruleAsks) {
          // Carried to this card only as its binding holds for the one before.
          const was = rec.ruleAsks;
          const host = this.ruleProposals;
          rec.ruleAsks = { seq: ev.seq, items: this.signRuleAsks(rec.id, ev.seq, was.items.filter((h) => host && ruleBindingHolds(host, rec.id, was.seq, h))) };
        }
      } else {
        delete rec.needs;
        delete rec.ruleAsks;
      }
      // How it came out replaces why it was started, on the row of a thread
      // Mike didn't start. His own threads have no byline, so it's dropped.
      const byline = bylineFromTool(turn.endTurn);
      if (byline && rec.startedBy) rec.startedBy.why = byline;
    }
    // A pool thread whose login ran dry moves and carries on (afterTurn).
    const limitHit = outcome === 'failed' && r.errorKind === 'usageLimit' ? turn.turnId : undefined;
    // One that couldn't reach the API carries on once it's back (afterTurn).
    const netLost = outcome === 'failed' && r.errorKind === 'network' ? turn.turnId : undefined;
    if (netLost) this.noteNetworkDisruption();
    // A refused login counts as signed out, and a pool thread moves off it
    // (afterTurn); a turn that went through says it's signed in.
    const signedOut = outcome === 'failed' && r.errorKind === 'auth' ? turn.turnId : undefined;
    const ranOn = rt.sessionAccountId ?? rec.accountId;
    // An org that turned Claude Code off, or a spent Codex refresh token, holds
    // the login out a day (sign-in-state.ts). Local slash commands (/model, etc.)
    // never talk to the CLI and must not clear an active sign-in refusal.
    if (signedOut) this.signIn?.noteRefused(ranOn, refusalHoldMs(r.error));
    else if (outcome === 'completed' && !turn.local) {
      rt.authRefused?.clear();
      this.signIn?.noteWorked(ranOn);
    }
    // Still in an outage: losing the line now, or a turn that never reached
    // the API with the wait still on. What finishes a thread's work (a
    // review's findings, a scheduled run, a held start) waits for the
    // carry-on, as it does for a turn that lost the line.
    const netHeld = Boolean(netLost || rec.waitingForNetwork);
    // The agent asked for its own thread to be archived (end_turn's
    // archive, which Mike asked it for). It can't archive itself mid-turn,
    // as that stops the CLI, so it happens here, once the turn is over.
    // Fresh messages still need an answer; automatic inputs already waiting
    // when a later ordinary message arrived may wait through its park.
    // Nor while a card is still waiting (a subagent's, which outlives the
    // turn): archiving or snoozing would hide it and stop the work behind it.
    // More likely now the runner's own threads run on the install's mode
    // (own-threads.ts; Codex review, 9 Nov 2026).
    // A turn the CLI opened by itself counts too: the one after a background
    // job ends is where an agent that waited on it says it's done. Skipping
    // those dropped its archive without a word, so a thread that said "I'm
    // archiving this thread" stayed in Mike's inbox (23 Nov 2026, df5c7153).
    // Nor while a message of Mike's that an interrupt left unread is saved
    // for later: a job ending opens a turn that never shows it, so it could
    // put the thread away past "keep this open" (Codex review).
    const away = outcome === 'completed' && said?.needs === 'nothing' && rec.queue.every(q => isAutomaticInput(q) && q.beforeMessage) && !rt.approvals.size && !rec.interruptedMessages?.length;
    // Not when the archive came of another thread's message and would hide a
    // reply to Mike he hasn't read (hidesUnseenAnswer): the card stays.
    const keptForMike = away && archiveFromTool(turn.endTurn) && this.hidesUnseenAnswer(st, turn, ev.seq);
    const archive = away && archiveFromTool(turn.endTurn) && !keptForMike;
    // Hibernating likewise (end_turn's snooze). Archive wins if it asked for both.
    // Kept for Mike, nothing it asked for alongside puts it away either.
    const snooze = away && !archive && !keptForMike ? snoozeFromTool(turn.endTurn) : undefined;
    // Waiting on other threads (end_turn's waitFor), with snooze as the
    // latest it wakes.
    const waitFor = away && !archive && !keptForMike ? waitForFromTool(turn.endTurn) : undefined;
    // Waiting on GitHub workflow runs (end_turn's waitForRuns), likewise.
    const forRuns = away && !archive && !keptForMike && !waitFor ? runsFromTool(turn.endTurn) : undefined;
    // Done for now but waiting to hear the app restarted onto its change
    // (wait_for_app_restart): it hibernates until that message wakes it,
    // a day at most as the request lapses then, rather than sitting in
    // Mike's inbox as done when it isn't (18 Nov 2026, 41324bd6).
    // Not while work of its own still runs: hibernating would stop it, and
    // the turn that work wakes ends here again (threadbear-mcp.ts, checkAway).
    const forApp = away && !archive && !keptForMike && !snooze && !waitFor && !forRuns && !!this.awaitingAppRestart?.(rec.id) && !this.ownWorkRunning(rec.id);
    // Done, with nothing left running: any thread waiting on this one hears.
    // Not if it put itself away to wait too, as it hasn't finished. An auto
    // turn counts (the one after a sub-agent or background job ends is
    // often where the report is), so this reads end_turn itself, not `away`.
    // Judged before endTurn, which starts any queued message.
    // A review the reviewed thread is waiting on (runner/lab-review.ts) is
    // finished however its turn completed: with no end_turn the runner saw,
    // or a question for Mike. Its reply goes back as the findings and the
    // review is put away (deliverReview), as a review is never Mike's to
    // answer. Grok's end_turn went unseen and the thread it reviewed, and
    // the one waiting on that, slept for hours (16 Nov 2026, 53cd067b).
    // Not one waiting on threads of its own, or hibernating for something,
    // as it asked: it finishes when its next turn does. One that failed is
    // released after endTurn (releaseFailedReview).
    const reviewEnded = !turn.local && outcome === 'completed' && !netHeld && this.awaitedReview(rec) &&
      !waitForFromTool(turn.endTurn) && !snoozeFromTool(turn.endTurn) && !runsFromTool(turn.endTurn);
    const done = (reviewEnded || (outcome === 'completed' && said?.needs === 'nothing' && !archive && !forApp &&
      !snoozeFromTool(turn.endTurn) && !waitForFromTool(turn.endTurn) && !runsFromTool(turn.endTurn))) && !rec.queue.length &&
      !rec.subagents?.some((a) => a.status === 'running') && !rt.tasks.length && !rt.approvals.size;
    // A job that ended mid-turn or just before: the CLI may open a turn to
    // read its result, so the finish waits for the wake grace to pass with
    // none (settlePendingFinish). Mid-turn it mostly reads it in this turn
    // and opens none: finishing only on a later turn left 17 done cards
    // unfinished, unguessed and their waiters asleep (19-22 Nov 2026).
    const finished = done && !rt.taskEndedInTurn && !rt.finished.length;
    this.dropPendingFinish(st);
    const holdQueue = Boolean(rec.queue.length && (archive || snooze || waitFor || forRuns || forApp));
    const loginBefore = rec.accountId;
    this.endTurn(st, ev.seq, outcome === 'failed' ? 'error' : 'idle', outcome, limitHit, netLost, holdQueue, signedOut, limitHit ? r.error : undefined);
    // A pool thread refused as signed out that endTurn moved to another
    // login (afterTurn, onSignedOut) carries on there, like a limit or a
    // lost network. One that stayed put (pinned, nowhere to go) waits on
    // Mike's sign-in, so it counts as failed.
    const movedOff = !!signedOut && rec.accountId !== loginBefore;
    // The done card's loose ends, unless it's going
    // away now; and the card of the thread that started this one, which
    // lists this one while it's working.
    if (outcome === 'completed' && said?.needs === 'nothing' && !archive) void this.checkLooseEnds(st);
    this.recheckStarter(st);
    // Reports its starter is holding may go now; at once if this one failed
    // or was stopped (one moving login or waiting for the network carries
    // on by itself). runner/nested.ts.
    if (rec.startedBy?.kind === 'thread' && !rec.detached) this.settleHeldSoon(rec.startedBy.threadId, outcome !== 'completed' && !limitHit && !netHeld && !movedOff);
    // A code change gets another lab's review before it counts as done
    // (runner/lab-review.ts, unless Settings turns it off): the thread waits on
    // the review, so anything waiting on it hears once it's been fixed.
    // One the last runner owed (a handover) is settled by the next turn to
    // complete: a finish gives this turn's change if it made one worth it,
    // else that earlier one; a turn that needs Mike, or waits, drops it,
    // as it would have stopped that review from starting too. Not a slash
    // command the runner answered itself (/model): that's no agent turn.
    // An earlier card's held finish this turn replaces gave back any review
    // it carried (dropPendingFinish, above), so it's settled here.
    const wasAwaitedReview = this.awaitedReview(rec);
    // If an in-flight lab review finished while this turn was running, deliver
    // its findings now that this turn is over (and before any finish/sleep/archive).
    // Stop pauses deferred delivery so Stop never immediately restarts the thread.
    let reviewDelivered = false;
    if (outcome === 'interrupted' && this.hasPendingReview(rec)) {
      rt.reviewPausedByStop = true;
    } else if (this.hasPendingReview(rec) && !rt.turn && !rec.queue.length && !archive && !this.stopping && !limitHit && !netHeld && !movedOff) {
      reviewDelivered = this.reconcilePendingReview(st);
    }
    const owed = outcome === 'completed' && !turn.local ? rec.labReviewOwed : undefined;
    if (owed) {
      delete rec.labReviewOwed;
      this.markDirty(st);
    }
    // Note: on Claude with an async folder trust check (startPreLook),
    // deliverPendingReview or kickQueue leaves rec.queue populated while
    // rt.turn is still undefined — treat both as busy so markFinished /
    // startLabReview never fire over queued findings.
    const nextQueued = Boolean(rt.turn) || rec.queue.length > 0 || reviewDelivered;
    const turnOutside = rec.outside?.source ?? turn.hadOutside;
    if (done && !finished && !turn.local && !nextQueued) rt.finishPending = { seq: ev.seq, turnId: turn.turnId, ...(turn.lastText !== undefined ? { lastText: turn.lastText } : {}), next: said?.next ?? [], ...(turnOutside ? { outside: turnOutside } : {}), ...(owed ? { owed } : {}) };
    let review = finished && !nextQueued && !this.hasPendingReview(rec) ? this.startLabReview(st, turn.turnId, turn.lastText, undefined, turnOutside) : undefined;
    if (!review && owed && finished && !nextQueued && !rec.labReviewOwed && !this.hasPendingReview(rec)) review = this.startLabReview(st, owed.turnId, owed.reply, owed.seq, owed.outside ?? turnOutside);
    if (review) this.waitOnReview(st, review);
    else if (finished && !nextQueued && this.hasPendingReview(rec)) this.reattachReviewWait(st);
    // Owed to the next runner (a handover): finished once it's reviewed.
    else if (finished && !nextQueued && !rec.labReviewOwed && !this.hasPendingReview(rec)) this.markFinished(st, turn.lastText, turnOutside, reviewEnded);
    // A failed review that won't carry on by itself on another login (a
    // pool move) or once the network is back: a pinned login at its limit
    // would sleep until it resets, and a refused one until Mike signs in.
    if (outcome === 'failed' && !turn.local && !netHeld && rec.accountId === loginBefore) this.releaseFailedReview(st, r.error, turn.lastText, !!limitHit);
    // Safety net: an untouched automatic Review: thread whose parent moved on,
    // archived or was deleted (e.g. across a runner handover) never strands in
    // the inbox. Reviews Mike stopped, took over, or held by authority are kept.
    if (!wasAwaitedReview && !turn.local && !rt.turn && !rec.queue.length && !this.stopping && outcome !== 'interrupted' && !limitHit && !netHeld && !movedOff && this.reviewUntouched(st) && !this.awaitedReview(rec)) {
      this.update({ threadId: rec.id, archived: true, archivedBy: 'threadbear', why: 'the thread it was reviewing moved on' });
    }
    // A council it asked for or sits on looks again (runner/council.ts).
    if (rec.council || rec.councilOf) this.councilTurnEnded(st, outcome, turn.lastText, Boolean(turn.local));
    // However the turn ended: a look that read the thread while it ran, and
    // came back after what it said next, marked it looked at past that, and
    // the sweep passes over it, so a stopped or failed turn needs a look as
    // much as a completed one (Codex's fifth review, 3 Dec 2026).
    if (this.waitedOnFor(rec.id).length) this.tellActivity({ kind: 'waited-on', threadId: rec.id });
    const spoke = Boolean(turn.sawText || turn.lastText?.trim());
    if (outcome === 'completed' && !turn.local && (said || spoke)) rt.silentWakeGaveUp = undefined;
    const hasPendingOptionsReview = Boolean(rec.reviews?.some((review) => review.status === 'pending'));
    const wordless = outcome === 'completed' && !turn.local && !turn.interruptRequested && !turn.released && !noReach && !reviewEnded && !said && !spoke &&
      !turn.deniedApproval && !rec.needs?.afterJobs && !hasPendingOptionsReview && !nextQueued && !limitHit && !netHeld && !movedOff && !this.hasPendingReview(rec) &&
      !rt.tasks.length && !rt.wakeTimer && !rt.finished.length && !rt.approvals.size && !rec.subagents?.some((a) => a.status === 'running');
    if (wordless && turn.silentWakeNudge && !turn.byMike && (turn.inputs?.size ?? 0) <= 1 && !this.stopping && !rt.deleted) {
      rt.silentWakeGaveUp = true;
      this.emit(st, { type: 'system.note', text: SILENT_WAKE_GAVE_UP_NOTE }, turn.turnId);
      rec.preview = oneLine(SILENT_WAKE_GAVE_UP_NOTE, LIMITS.previewChars);
      this.markDirty(st);
    }
    const wordlessAutoWake = wordless && Boolean(turn.auto && turn.cliStarted && turn.wokeFromJob) && this.wakes(st) && !turn.byMike && !turn.inputs?.size;
    const nudgedSilentWake = wordlessAutoWake && this.nudgeSilentWake(st);
    if (owed && !rec.labReviewOwed && (nudgedSilentWake || (turn.silentWakeNudge && !said && (rt.tasks.length > 0 || Boolean(rec.subagents?.some((a) => a.status === 'running')))))) {
      rec.labReviewOwed = owed;
      this.markDirty(st);
    }
    if (wordlessAutoWake && !nudgedSilentWake && !this.stopping && !rt.deleted && !rec.interruptedMessages?.length &&
      this.bucket(rec) === 'inbox' && (rt.silentWakeGaveUp || (rt.silentWakeNudges ?? 0) >= SILENT_WAKE_MAX)) {
      const note = rt.silentWakeGaveUp ? SILENT_WAKE_GAVE_UP_NOTE : SILENT_WAKE_CAP_NOTE;
      const preview = oneLine(note, LIMITS.previewChars);
      if (rec.preview !== preview) {
        this.emit(st, { type: 'system.note', text: note }, turn.turnId);
        rec.preview = preview;
        this.markDirty(st);
      }
    }
    // A schedule's message brought this thread out of the archive (sendTo).
    // A run that finishes with nothing for Mike puts it back, so a watcher he
    // archived doesn't land in his inbox each time it looks and finds
    // nothing (7 Nov 2026, a twice-daily Pebble check). One that needs him,
    // fails or is stopped stays out. One still going (a background job, a
    // sub-agent, a lab review, owed or started, a wait, a pool move or a lost
    // network) keeps the mark, so the turn that really ends the run decides;
    // a queued message decides at the end of its own turn.
    // A run that ends for good drops the mark even with another message
    // queued (endTurn may have started it already), so a later run that
    // finds nothing can't archive a question this one left for Mike.
    if (rec.unarchivedBySchedule) {
      const by = rec.unarchivedBySchedule.by;
      const stillRunningWork = rt.tasks.some((t) => rt.awaitedShells?.includes(t.id)) || Boolean(rec.subagents?.some((a) => a.status === 'running'));
      const goingOn = !!limitHit || netHeld || movedOff || nudgedSilentWake || (outcome === 'completed' && (said?.needs === 'nothing' || (!said && stillRunningWork)));
      const keepForVisual = outcome === 'completed' && Boolean(turnVisualOrPinWhy(this, st, ev.seq, turn.lastText ?? ''));
      // A task of his it finished is a decision, so that run stays out too.
      const keepForTask = outcome === 'completed' && Boolean(this.taskWaitWhy?.(rec.id));
      if (!goingOn || keepForVisual || keepForTask || rec.archivedAt) this.park(st, { kind: 'scheduleRunEnded' });
      else if (!nextQueued && !nudgedSilentWake && finished && !review && !this.hasPendingReview(rec) && !rec.labReviewOwed && !this.stopping) {
        this.park(st, { kind: 'scheduleRunEnded' });
        this.emit(st, { type: 'system.note', text: 'Back in the archive: the scheduled run ended with nothing for you.' });
        this.update({ threadId: rec.id, archived: true, archivedBy: by ?? 'threadbear', noted: true });
      }
      this.markDirty(st);
    }
    // Finished for good, with nothing for Mike: a helper thread with nothing
    // left open archives itself (runner/quiet-inbox.ts). Not one a schedule
    // had out of the archive: the lines above have dealt with it.
    const waitingReview = Boolean(review) || reviewDelivered || this.hasPendingReview(rec);
    let settling: Promise<void> | undefined;
    if (finished && !waitingReview && !rec.labReviewOwed && !nextQueued && !rt.turn && !rec.queue.length && !rec.archivedAt && !this.stopping) {
      settling = this.settleQuietly(st, Boolean(said?.next?.length));
      void settling;
      // And a guess at whether Mike needed to see it, only written down
      // (runner/inbox-guess.ts, Settings.quietInbox).
      void this.guessInbox(st, turn.lastText ?? '', said?.next ?? []);
    }
    if (keptForMike && !rt.turn) this.emit(st, { type: 'system.note', text: 'Kept in the inbox, not archived: an earlier reply to your message is still unread.' });
    if (archive && !rt.turn && !(reviewEnded && (rec.queue.length || rec.finished?.retryReview)) && !rec.archivedAt && !this.stopping) {
      this.emit(st, { type: 'system.note', text: 'Archived, as the agent was asked to once it had finished.' });
      this.update({ threadId: rec.id, archived: true, archivedBy: 'agent', noted: true });
    }
    if (waitFor && !rt.turn && !rec.archivedAt && !this.stopping) this.waitOn(st, waitFor, snooze, turn.endTurnBy, undefined, Array.isArray(turn.endTurn?.waitFor) ? turn.waitSeqs?.get(turn.endTurn.waitFor) : undefined);
    else if (forRuns && !rt.turn && !rec.archivedAt && !this.stopping) this.waitRuns(st, forRuns, snooze);
    else if (snooze && !rt.turn && !rec.archivedAt && !this.stopping) this.snoozeAfterTurn(st, snooze, turn.endTurnBy, turn.wakeCheck);
    else if (forApp && !rt.turn && !rec.archivedAt && !this.stopping) {
      this.emit(st, { type: 'system.note', text: 'Hibernating until the Threadbear app restarts onto the new build, a day at most.' });
      this.update({ threadId: rec.id, snoozedUntil: new Date(this.clock.now() + APP_RESTART_MAX_AGE_MS).toISOString(), noted: true }, { thenPark: [{ kind: 'forApp' }] });
      this.markDirty(st);
    }
    // The check a wake gave it (runner/hibernation.ts, wakeToCheck) is over
    // and it hasn't gone back to sleep: what it waited for has happened, or
    // its agent wants Mike. The wake wasn't marked unread, so this is. The
    // same when a turn ends with the check still owed and not waiting in
    // the queue (it failed, was stopped as it finished, or the CLI ran a
    // turn of its own instead): awake, and nothing else says so. Not while
    // the runner is about to carry the turn on (a full login, a lost
    // network), which may yet end asleep.
    const checkOwed = rec.wakeNews?.check;
    // Nor after a turn Mike's own message was in (he's there, and it would
    // only mark what he has just read: Gemini's review, 23 Nov 2026).
    if ((turn.wakeCheck || (checkOwed !== undefined && !rec.queue.some((q) => q.turnId === checkOwed))) && !turn.byMike && !limitHit && !netHeld && !movedOff && !nudgedSilentWake) {
      const mark = (later: boolean) => {
        if (rt.deleted || rec.archivedAt || this.bucket(rec) !== 'inbox') return;
        // Since the helper's check: a new turn, Mike has looked, or it's
        // to archive once the threads it started are done.
        if (later && (rt.turn || rec.lastSeenSeq >= rec.lastTurnCompletedSeq || rt.quietOnceChildrenDone !== undefined)) return;
        rec.forceUnread = true;
        this.markDirty(st);
      };
      // A helper thread that may archive itself now (runner/quiet-inbox.ts)
      // is marked only if it stays: its starter has its result, and a mark
      // meanwhile could reach Mike's phone (Codex's review, 23 Nov 2026).
      // One whose finish is held for a turn the CLI may open (finishPending)
      // settles, and may archive, later: left to a helper's own rules.
      const helper = (settling || rt.finishPending) && this.helperNobodyTouched(st);
      if (helper && settling) void settling.then(() => mark(true), () => mark(true));
      else if (!helper) mark(false);
    }
    // An invalid wait may leave the thread awake; do not strand its queue.
    if (holdQueue && !rt.turn && this.bucket(rec) === 'inbox') this.afterTurn(st);
    // No grace running (no live CLI to open a turn): nothing is coming.
    // One running since a job ended before this turn starts again, so the
    // CLI has the whole grace after the turn to open its own.
    if (rt.finishPending && !rt.wakeTimer) this.settlePendingFinish(st);
    else if (rt.finishPending) this.startWakeGrace(st);
    // Likewise for an awaited shell that ended before this turn and is
    // still to be read (Gemini's review, round 3).
    else if (rt.wakeTimer && !rt.turn && rt.awaitedShells?.some((id) => !rt.tasks.some((t) => t.id === id))) this.startWakeGrace(st);
  }

  // A held finish that won't happen: a review the last runner owed, which
  // completeTurn took for it, is owed again, for the turn that settles it
  // (completeTurn), as it would have been with no finish held.
  dropPendingFinish(st: ThreadState): void {
    const { rec, rt } = st;
    const owed = rt.finishPending?.owed;
    rt.finishPending = undefined;
    if (owed && !rec.labReviewOwed && !rt.deleted) {
      rec.labReviewOwed = owed;
      this.markDirty(st);
    }
  }

  // A finish completeTurn held back for a turn the CLI might open to read
  // a background result (finishPending): none came, so the done card
  // stands and the thread finishes, as completeTurn would have: a lab
  // review or markFinished (threads waiting on it hear), a schedule's run
  // back in the archive, the quiet-inbox helper and the inbox guess. A
  // runner stopping only finishes it, owing any review to the next one
  // (startLabReview), which also makes the guess (catchUpInboxGuess).
  settlePendingFinish(st: ThreadState): void {
    const { rec, rt } = st;
    const p = rt.finishPending;
    if (!p) return;
    // Going back to an earlier message (its CLI's exit lands here) undoes
    // the card rather than finishing on it (Codex's review, 22 Nov 2026).
    if (rt.turn || rt.deleted || rt.editing || rec.lastTurnCompletedSeq !== p.seq || rec.finished ||
      rec.queue.length || rt.tasks.length || rt.approvals.size || rec.subagents?.some((a) => a.status === 'running')) {
      this.dropPendingFinish(st);
      return;
    }
    rt.finishPending = undefined;
    // Put to sleep in the grace (Mike snoozing it lets the CLI go, and its
    // exit lands here): finished, but a review would hibernate it on its
    // own terms over his (Codex's review, 22 Nov 2026), so none starts.
    const asleep = this.bucket(rec) === 'snoozed';
    // A review the last runner owed waits for its next turn, as an owed one
    // found asleep does (startOwedReview), unfinished meanwhile.
    if (asleep && p.owed && !rec.labReviewOwed) {
      rec.labReviewOwed = p.owed;
      this.markDirty(st);
    }
    if (this.hasPendingReview(rec)) {
      const delivered = !this.stopping && this.reconcilePendingReview(st);
      if (delivered || rt.turn || rec.queue.length || rec.archivedAt || this.stopping) return;
      if (this.hasPendingReview(rec)) {
        if (!asleep) this.reattachReviewWait(st);
        return;
      }
    }
    let review = asleep ? undefined : this.startLabReview(st, p.turnId, p.lastText);
    if (!review && !asleep && p.owed && !rec.labReviewOwed) review = this.startLabReview(st, p.owed.turnId, p.owed.reply, p.owed.seq, p.owed.outside ?? p.outside);
    if (review) this.waitOnReview(st, review);
    else if (!rec.labReviewOwed) {
      this.markFinished(st, p.lastText, p.outside, this.awaitedReview(rec));
      if (rt.turn || rec.queue.length) return;
    }
    if (review || rec.labReviewOwed || rec.archivedAt || asleep || this.stopping || rt.holds?.has('handover')) return;
    if (rec.unarchivedBySchedule) {
      const by = rec.unarchivedBySchedule.by;
      this.park(st, { kind: 'scheduleRunEnded' });
      if (!turnVisualOrPinWhy(this, st, p.seq, p.lastText ?? '') && !this.taskWaitWhy?.(rec.id)) {
        this.emit(st, { type: 'system.note', text: 'Back in the archive: the scheduled run ended with nothing for you.' });
        this.update({ threadId: rec.id, archived: true, archivedBy: by ?? 'threadbear', noted: true });
      }
      this.markDirty(st);
      return;
    }
    void this.settleQuietly(st, Boolean(p.next.length));
    void this.guessInbox(st, p.lastText ?? '', p.next);
  }

  // end_turn's snooze, once the turn is over: a time as update_thread
  // reads it, or else words, read as Hibernate in words reads Mike's.
  // `askedBy`: its access when its agent called end_turn (turn.endTurnBy),
  // for the ceiling of a snooze in words (runner/ceiling.ts).
  // `afterCheck`: the turn was a wake's check (wakeCheck).
  snoozeAfterTurn(st: ThreadState, when: string, askedBy?: { mode: PermissionMode }, afterCheck = false): void {
    const { rec } = st;
    let until: string | undefined;
    if (when.toLowerCase() === 'restart' || when.toLowerCase() === 'release') until = when.toLowerCase();
    else {
      try {
        until = parseWhen(when, this.clock.now());
      } catch {
        until = undefined;
      }
    }
    if (until === undefined) {
      // A failure puts the thread back in the inbox (hibernateWhen), so
      // Mike sees it, with a note saying why.
      this.hibernateWhen({ threadId: rec.id, said: when, by: 'agent', ...(askedBy ? { askedBy } : {}) }).catch((e: unknown) => {
        if (st.rt.deleted) return;
        this.emit(st, { type: 'system.note', text: `Not hibernated, as the agent was asked to: ${e instanceof Error ? e.message : String(e)}` });
        this.notHibernatedAfterCheck(st, afterCheck);
      });
      return;
    }
    if (until !== 'restart' && until !== 'release' && Date.parse(until) <= this.clock.now()) {
      this.emit(st, { type: 'system.note', text: `Not hibernated: the agent asked to wake at ${when}, which has passed.` });
      this.notHibernatedAfterCheck(st, afterCheck);
      return;
    }
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const text = until === 'restart' ? 'Hibernating until the runner next starts, as the agent was asked to.'
      : until === 'release' ? 'Hibernating until the runner starts on a new release, as the agent was asked to.' : `Hibernating until ${localWhen(Date.parse(until), timeZone)}, as the agent was asked to.`;
    this.emit(st, { type: 'system.note', text });
    this.update({ threadId: rec.id, snoozedUntil: until, noted: true, byAgent: true });
  }

  // A snooze its agent asked for that didn't take, after a check a wake
  // gave it (runner/hibernation.ts, wakeToCheck) or while its checks at a
  // latest time are counted: that wake wasn't marked unread and the turn
  // said it needs nothing, so without this the thread would sit in the
  // inbox with nothing to say Mike should look (Gemini's second review,
  // 22 Nov 2026).
  notHibernatedAfterCheck(st: ThreadState, afterCheck = false): void {
    const { rec } = st;
    if ((!afterCheck && !rec.lateChecks) || this.bucket(rec) !== 'inbox') return;
    rec.forceUnread = true;
    this.markDirty(st);
  }

  endTurn(st: ThreadState, completedSeq: number, status: ThreadStatus, outcome?: TurnOutcome, limitHit?: string, netLost?: string, holdQueue = false, signedOut?: string, limitMessage?: string): void {
    const { rec, rt } = st;
    const finished = rt.turn;
    rt.turn?.interruptTimer?.cancel();
    rt.turn = undefined;
    this.syncRestrictedWindow(st);
    // Its agent got to the end of a turn: what it was sent, it has read.
    // Not while a wait for the network holds (a no-token turn the CLI
    // opened, net-wait.ts): the carry-on still goes under it. Not a turn the runner answered or held itself, which ran no agent.
    // Nor housekeeping (/compact, /status), which isn't work on them. New
    // work ends it once the model has started on it, however it ends: a
    // CLI that failed to start never had it (Codex's last review).
    // A raise to Full mid-turn that its agent acted on ends it too
    // (runner/ceiling.ts, raiseEndsCarry).
    if (finished && !finished.local && !finished.housekeeping && (outcome === 'completed' || (finished.clearsCarry && finished.modelOutput) || this.raiseEndsCarry(st, finished, outcome)) && !rec.waitingForNetwork) delete rec.carryCeiling;
    // The turn may have added a patch file or a convex/ folder.
    this.forgetFolders();
    // The folder's turn.end hooks, after a turn the agent finished itself
    // (not one the runner opened for a background task's approval).
    if (outcome === 'completed' && finished && !finished.auto && !this.stopping) void this.runHooks(st, finished).catch((e: unknown) => this.log.warn('turn.end hooks failed', { threadId: st.rec.id, error: String(e) }));
    // The turn may have changed what live state reads (comments resolved,
    // a handback): read it now rather than at the next poll. Through
    // rereadPatches, so a poll's read already going (which looked before
    // the turn's change) is read again once it ends, not left to stand.
    if (rt.patches?.live && !this.stopping) this.rereadPatches(st);
    if (outcome && finished && !finished.auto && !this.stopping) {
      this.tellActivity({ kind: 'turn.end', threadId: rec.id, outcome, edited: [...finished.edited].map((p) => path.resolve(rec.cwd, p)), workedIn: [...(finished.workedIn ?? [])] });
    } else if (outcome === 'completed' && finished?.auto && !this.stopping && this.crossThreadOn?.()) {
      this.tellActivity({ kind: 'card', threadId: rec.id });
    }
    if (rt.taskEndedInTurn) {
      rt.taskEndedInTurn = false;
      // Only while the CLI is there to start that turn.
      if (runningSession(rt) && !this.stopping) this.startWakeGrace(st);
    }
    rt.activeAt = this.clock.now();
    rec.turnId = undefined;
    rec.lastTurnCompletedSeq = completedSeq;
    // Nothing for Mike in a turn he stopped with "Not it, keep waiting".
    if (finished?.putBack) rec.lastSeenSeq = Math.max(rec.lastSeenSeq, completedSeq);
    // A subagent's card outlives the turn (completeTurn), so the thread is
    // still waiting on Mike.
    rec.status = rt.approvals.size ? 'waiting' : status;
    rec.lastActivityAt = this.isoNow();
    this.markDirty(st);
    const waiters = rt.turnEndWaiters ?? [];
    rt.turnEndWaiters = undefined;
    for (const w of waiters) w();
    // completeTurn applies the requested wait before older queued inputs
    // can start another turn. The inputs remain durable for a later wake.
    if (!holdQueue) this.afterTurn(st, limitHit, netLost, signedOut, limitMessage);
    // What the turn ran on was for its own limit: a wait worked out later
    // (endWait) goes by the thread's model now.
    if (!rt.turn) rt.ranWith = undefined;
  }

  // A turn that ended without a result from the CLI (spawn failure, crash).
  failTurn(st: ThreadState, failure: string | Error, errorKind?: 'usageLimit' | 'auth' | 'network'): void {
    const message = typeof failure === 'string' ? failure : failure.message;
    const { rec, rt } = st;
    const turn = rt.turn;
    if (!turn) return;
    if (turn.putBack) return this.endPutBack(st);
    this.noteWakeRead(st);
    // A failed turn is Mike's to see, whatever an earlier one waited on.
    delete rt.awaitedShells;
    // A message held for a compaction never reached the CLI (runner/cold-compact.ts).
    this.keepHeldMessage(st);
    this.saveInterruptedMessages(st);
    this.settleInstructionsNews(st, false);
    // A wake's check that failed before the CLI (its folder gone): unread
    // as a failed turn is, and its row says it woke.
    if (rec.wakeNews?.check && turn.inputs?.has(rec.wakeNews.check)) rec.forceUnread = true;
    this.persistInProgress(st, turn.turnId);
    this.expireApprovals(st, 'The turn ended.');
    const interrupted = turn.interruptRequested;
    const missing = failure instanceof MissingLoginError;
    const limit = !interrupted && !missing && (errorKind === 'usageLimit' || outOfUsage({ message }));
    const auth = !interrupted && !missing && !limit && (errorKind === 'auth' || (rec.provider === 'codex' && isCodexAuthError(message)));
    const network = !interrupted && !limit && !auth && errorKind === 'network';
    if (!interrupted) {
      const loginNotice = missing ? message : auth ? this.findCodexSignInNotice(st) : undefined;
      this.emit(st, { type: 'error', message, ...(loginNotice ? { loginNotice } : {}) }, turn.turnId);
    }
    if (auth) this.signIn?.noteRefused(rt.sessionAccountId ?? rec.accountId, refusalHoldMs(message));
    if (network) this.noteNetworkDisruption();
    // A CLI that died, or a turn someone stopped, during a wait for the
    // network: Stop, a limit or a refused login end the wait; a crash, or a
    // released CLI's own turn killed on its way out, leaves it (net-wait.ts).
    else this.netWait(st, { kind: 'turnEnded', turnId: turn.turnId, outcome: interrupted ? 'interrupted' : 'failed', reached: false, stopped: interrupted && !turn.released, crashed: !interrupted && !limit && !auth, ...(limit ? { errorKind: 'usageLimit' as const } : auth ? { errorKind: 'auth' as const } : {}) });
    const body: EventBody = {
      type: 'turn.completed',
      turnId: turn.turnId,
      outcome: interrupted ? 'interrupted' : 'failed',
      durationMs: Math.max(0, this.clock.now() - turn.startedAt),
    };
    if (!interrupted) {
      body.error = message;
      if (limit) body.errorKind = 'usageLimit';
      else if (auth) body.errorKind = 'auth';
      else if (network) body.errorKind = 'network';
    }
    const ev = this.emit(st, body, turn.turnId);
    this.endTurn(st, ev.seq, interrupted ? 'idle' : 'error', interrupted ? 'interrupted' : 'failed', limit ? turn.turnId : undefined, network ? turn.turnId : undefined, false, auth ? turn.turnId : undefined, limit ? message : undefined);
    // A crash, Stop, or terminal limit/auth failure (no carry-on turn and no
    // room/network wait) ends a scheduled run for good so a later run can't
    // silently archive the failed thread.
    if (rec.unarchivedBySchedule && !rt.turn && !rec.waitingForRoom && !rec.waitingForNetwork) this.park(st, { kind: 'scheduleRunEnded' });
    const wasAwaitedReview = this.awaitedReview(rec);
    const waitingNet = Boolean(rec.waitingForNetwork);
    // A review whose CLI died or wouldn't start: the thread it reviews
    // hears, rather than sleeping a day. Not one Mike stopped or still waiting for the network.
    if (!interrupted && !waitingNet) this.releaseFailedReview(st, message, turn.lastText, limit);
    if (interrupted && this.hasPendingReview(rec)) {
      rt.reviewPausedByStop = true;
    } else if (!interrupted && !limit && !auth && !waitingNet && !rt.turn && !rec.queue.length && !this.stopping && this.hasPendingReview(rec)) {
      this.reconcilePendingReview(st);
    }
    if (!wasAwaitedReview && !interrupted && !limit && !auth && !waitingNet && !rt.turn && !rec.queue.length && !this.stopping && this.reviewUntouched(st) && !this.awaitedReview(rec)) {
      this.update({ threadId: rec.id, archived: true, archivedBy: 'threadbear', why: 'the thread it was reviewing moved on' });
    }
  }

  afterTurn(st: ThreadState, limitHit?: string, netLost?: string, signedOut?: string, limitMessage?: string): void {
    if (this.stopping) return;
    if (limitHit) {
      try {
        this.onUsageLimit(st, limitHit, limitMessage);
      } catch (e) {
        this.log.error('could not move a thread off a login at its limit', { threadId: st.rec.id, error: String(e) });
      }
    }
    // In a box, its one login's cloud token was refused: the thread waits for a newer one (box-token.ts).
    if (signedOut && this.boxThread === st.rec.id && this.onBoxTokenRefused) {
      this.holdForToken(st, signedOut);
    } else if (signedOut) {
      try {
        this.onSignedOut(st);
      } catch (e) {
        this.log.error('could not move a thread off a signed-out login', { threadId: st.rec.id, error: String(e) });
      }
    }
    if (netLost) this.onNetworkLost(st, netLost);
    // A snoozed or archived thread keeps its queue until it comes back.
    if (this.bucket(st.rec) === 'inbox' && this.kickQueue(st)) return;
    this.scheduleIdle(st);
  }

  // ------------------------------------------------------- pools: moving

  // Before a pool thread's turn starts: if its login isn't OK (blocked or
  // under the minimum room) or isn't in its pool any more, it moves first
  // (docs/protocol/settings.md, "Pools"). With nowhere better, the turn starts
  // where it is. A pinned thread (no poolId) never moves.
  beforeTurn(st: ThreadState, deferred = false): { waitUntil: string; accountId?: string } | undefined {
    const { rec } = st;
    // One it can't hold here has no login to run on: deliver refuses it.
    if (!this.holdToKeptPool(st)) return;
    const pool = this.poolById(rec.poolId) ?? (deferred ? { id: '', title: 'this login', accountIds: [rec.accountId] } : undefined);
    if (!pool) return;
    const accounts = this.usableAccounts();
    const eligible = this.poolTurnAccounts(rec, pool, accounts, deferred);
    const current = accounts.find((a) => a.id === rec.accountId);
    const inPool = pool.accountIds.includes(rec.accountId);
    const now = this.clock.now();
    // By the model its turn here runs (a schedule's fallback, which the
    // move below switches it to).
    const threadModel = current ? this.turnModel(rec, current, now) : rec.model;
    if (current && eligible.includes(current) && inPool && modelLoginOk(current, threadModel)) {
      if (this.needsScheduledFallback(rec, current)) this.moveLogin(st, current, `${rec.model ?? current.defaultModel ? modelTitle(current, (rec.model ?? current.defaultModel)!) : 'The default model'} is unavailable on ${current.title}`, this.modelRanOut(rec, current));
      return;
    }
    // Each login as this thread's turn there would see it: another provider's
    // by the model a move gives it, an `agy` login by that model's group.
    const next = nextLogin(pool, this.modelViews(rec, eligible, now), rec, now, (id) => this.dryUntil(id));
    if ('waitUntil' in next) {
      if (deferred && accounts.some((a) => pool.accountIds.includes(a.id) && !a.signedOut && !a.planEnded)) {
        return this.poolRoomWait(rec, pool, accounts, now, true);
      }
      return;
    }
    const why = !current ? `${rec.accountId} isn't available on ${this.ownName ?? 'this runner'}` : !inPool ? `${current.title} isn't in ${pool.title}`
      : !eligible.includes(current) && modelLoginOk(current, threadModel) ? `${current.title} no longer lists the selected model`
        : current.planEnded ? `${current.title}'s plan has ended` : current.signedOut ? `${current.title} is signed out` : `${current.title} ${limitWhy(viewForModel(current, threadModel), now)}`;
    // Out because a turn hit its limit (a message was queued as it did):
    // the same amber note as a move at the limit.
    // Off the list (its picked model out, another login offering it) counts too.
    const ranOut = current && inPool ? this.heldRanOut(current, rec) : undefined;
    this.moveLogin(st, accounts.find((a) => a.id === next.accountId)!, why, ranOut);
    return undefined;
  }

  // ------------------------------------------------- the network dropping

  onExited(st: ThreadState, gen: number, err?: Error, unreceived?: string[]): void {
    const { rec, rt } = st;
    // An older CLI's exit is stale: nothing moves. Else the session goes,
    // and it says whether it was asked to stop.
    // A session to resume that was missing isn't the CLI failing: it was fine.
    const missing = err && (err instanceof SessionNotFoundError || err.name === 'SessionNotFoundError' || /no conversation found/i.test(err.message));
    const exit = this.cli(st, { kind: 'exited', gen, ...(err && !missing ? { failed: true } : {}) });
    if (!exit.ok) return;
    this.syncRestrictedWindow(st);
    const released = exit.out.released === true;
    // One that fell over before it got going (and wasn't asked to stop).
    if (exit.out.reportStart === false) this.tellStarted(rec.provider, rt.startVersion, false);
    rt.frozen = false;
    // Nothing's left to answer them: a subagent's card can be open with no
    // turn running, and no turn ending would close it.
    this.expireApprovals(st, 'The CLI stopped.');
    // Its background work went with it: only now, as the cards closing
    // above can look at the thread (a handover's readiness check) and must
    // still see the work.
    // A CLI that fell over in the wake grace of a shell its last turn ended
    // waiting on: a fresh one is nudged to read it, before a held finish or
    // helper run settles on the waiting turn (Gemini's review, 28 Nov 2026).
    // Read before its tasks go, so a shell the exit killed isn't counted
    // as one that finished.
    const ended = rt.finished;
    const unread = !released && !rt.turn && rt.wakeTimer && this.adapters[rt.sessionProvider ?? rec.provider]?.nudgesUnreadShells ? this.unreadAwaited(st) : [];
    this.cli(st, { kind: 'stopTasks' });
    rt.finished = [];
    rt.taskEndedInTurn = false;
    delete rt.awaitedShells;
    // Native sub-agents went with this CLI.
    this.stopSubagents(st);
    rt.wakeTimer?.cancel();
    rt.wakeTimer = undefined;
    // No CLI to open a turn reading a background result: a done card held
    // back for one stands. Not yet with a nudge to send, below, once this
    // exit is dealt with.
    if (!rt.turn && !unread.length) this.settlePendingFinish(st);
    rt.idleTimer?.cancel();
    rt.idleTimer = undefined;
    this.log.info('session ended', { threadId: rec.id, error: err?.message });
    if (released) {
      // A CLI we asked to stop. A turn that is waiting for it to go starts
      // the next CLI once it has. A turn it had started by itself while
      // shutting down ends with it.
      if (rt.turn?.auto) {
        rt.turn.interruptRequested = true;
        rt.turn.released = true;
        this.failTurn(st, 'The session was released.');
      }
      this.markDirty(st);
      return;
    }
    if (rt.turn) {
      // The session to resume doesn't exist. For Claude that only ever
      // meant the CLI died before its first message (it never wrote the
      // transcript); for Codex it also covers a thread deleted in Codex's
      // own app, a missing rollout or a moved CODEX_HOME, part way through
      // a conversation. Start a fresh session once.
      const notFound = err && (err instanceof SessionNotFoundError || err.name === 'SessionNotFoundError' || (/no conversation found/i.test(err.message) && rec.status === 'starting'));
      // The other way round: a session started fresh whose id the CLI
      // already has. Its first turn was cut off (a restart) after the CLI
      // wrote the transcript but before its init reached the runner, so
      // sessionUsed never got set. Resume it instead, once (4 Nov 2026).
      const inUse = Boolean(err && !rt.resumed && /Session ID \S+ is already in use/i.test(err.message));
      // Not for a turn someone has stopped: its message mustn't go after all.
      if (((notFound && rt.resumed) || inUse) && !rt.retriedFresh && !rt.turn.interruptRequested && !this.offKeptPool(rec)) {
        this.cli(st, { kind: 'retryFresh' });
        if (inUse) {
          rec.sessionUsed = true;
          // The old session goes on, not the fresh one the brief was for.
          if (rec.instructionsTold !== undefined) rec.instructionsTold = INSTRUCTIONS_REWOUND;
          // With what it had of the vault (Neon, 1 Dec).
          const before = rt.vaultBeforeFresh;
          if (before) {
            if (before.told === undefined) delete rec.vaultTold;
            else rec.vaultTold = before.told;
            if (before.views === undefined) delete rec.vaultViews;
            else rec.vaultViews = before.views;
            if (before.newsAt === undefined) delete rec.vaultNewsAt;
            else rec.vaultNewsAt = before.newsAt;
            if (before.inFlight) rec.vaultInFlight = true;
            else delete rec.vaultInFlight;
          }
        } else {
          rec.sessionUsed = false;
          rec.nativeSessionId = crypto.randomUUID();
          rec.sessionCostTotal = 0;
          delete rec.cliVersion;
        }
        const account = this.accounts.get(rec.accountId);
        if (account && rt.turn) {
          if (!inUse) this.emit(st, { type: 'system.note', text: "Couldn't resume the earlier session, so this is a new one." }, rt.turn.turnId);
          const turn = rt.turn;
          const log = this.store.log(rec.id);
          const msgs = log.read(Math.max(1, log.lastSeq - 200), log.lastSeq).filter((e) => e.type === 'user.message' && e.turnId === turn.turnId);
          const first = msgs[0];
          // Raised above a message's ceiling since it was first sent: held
          // before anything kept for the next message is taken.
          if (first && first.type === 'user.message' && this.heldAtDispatch(st, { ...first, turnId: turn.turnId, ceiling: turn.ceilings?.get(turn.turnId) })) return;
          // Moved to Codex meanwhile (Gemini's third review): as deliver's last look.
          if (first && first.type === 'user.message' && this.outsideAtDispatch(st, { turnId: turn.turnId, text: first.text, images: first.images, ...(turn.byOwner ? { byOwner: true as const } : {}), ...(turn.outside ? { outside: turn.outside } : {}) })) return;
          if (first && first.type === 'user.message') {
            // The fresh session starts knowing where the thread got to: a
            // transcript carried to a new folder that wouldn't resume gets
            // the move's note, any other thread with earlier turns the
            // not-found one.
            turn.deliveryKnown = false;
            turn.startedMessages = undefined;
            turn.foreignOutput = false;
            // A compaction sent to the CLI that's gone didn't happen; the
            // message goes as it is (runner/cold-compact.ts), and Mike's sent
            // while it compacted go after it (Gemini's review).
            const pre = turn.precompact;
            if (turn.precompact) {
              turn.precompact = undefined;
              turn.noSteer = false;
            }
            const input = this.withInterruptedMessages(st, { turnId: turn.turnId, text: first.text, images: first.images, origin: first.origin, ...(first.notOwner ? { notOwner: true as const } : {}) }, this.forAgent(first));
            if (turn.persistentOnce) this.applyPersistentOnce(st, input, turn.turnId);
            const command = this.commandPlan(st, first.text);
            let text = command ? first.text : input.text;
            let images = input.images;
            // A move's notice the message carried, or one still waiting
            // for it (a compaction went first): the fresh session hears it
            // too (Codex's review, 1 Dec 2026).
            const { notice, told } = this.noticeFor(st, Boolean(command), turn.notice);
            if (notice !== undefined) text = `${notice}\n\n${text}`;
            // And the emails it carried, or ones still kept for it.
            const held = this.heldMailFor(st, Boolean(command) || !this.mailMayGo(st, turn.byOwner), turn.mail);
            if (held.mail) text = `${held.mail}\n\n${text}`;
            // What it was told of presses went with the session that's gone:
            // a new one hears all it was told, the old one going on only this
            // turn's (Codex's second look).
            const pressed = this.toldPressNews(rec, inUse ? 'turn' : 'all');
            if (pressed && !command) text = `${pressed}\n\n${text}`;
            const woke = this.toldWakeNews(rec, inUse ? 'turn' : 'all');
            if (woke && !command) text = `${woke}\n\n${text}`;
            const siblingReplayed = !command ? this.toldSiblingNotes(st, inUse ? 'turn' : 'all') : undefined;
            if (siblingReplayed) {
              text = `${siblingReplayed.text}\n\n${text}`;
              if (siblingReplayed.ceiling !== 'full') {
                const key = input.id ?? turn.turnId;
                const prev = turn.mergedCeilings?.get(key);
                (turn.mergedCeilings ??= new Map()).set(key, prev ? lowerMode(prev, siblingReplayed.ceiling) : siblingReplayed.ceiling);
                this.noteTurnCeiling(st, siblingReplayed.ceiling);
              }
            }
            const earlier = rec.lastTurnCompletedSeq > 0;
            if (!inUse && (rt.carried || earlier) && !(command && /^\/clear\b/i.test(first.text.trim()))) {
              rec.handoff = rt.carried ?? { fromCwd: rec.cwd, fromAccountId: rec.accountId, lost: true };
              if (command) {
                // The command must stay bare. Keep the missing session's
                // context for the next ordinary send, rather than lose it.
                rec.handoff.lost = true;
                this.retellPressesFrom(rec, 0, true);
              } else {
                const handoff = this.handoffNote(st, account, text, images);
                text = handoff.text;
                images = handoff.images;
                delete rec.handoff;
              }
            }
            rt.carried = undefined;
            this.startSession(st, account);
            // With vault memory the session hasn't had: on "already in use"
            // what the old session was told was put back just above.
            if (command) rt.session!.send({ ...input, text, images });
            else this.sendWithVaultNews(st, { ...input, text, images }, (m) => rt.session!.send(m));
            told(input.id ?? turn.turnId);
            held.told(input.id ?? turn.turnId);
            // Messages sent into the turn before the CLI went go again, in
            // order, matched to their ids when the counts agree.
            if (msgs.length === turn.messages.length) {
              msgs.slice(1).forEach((m, i) => {
                if (m.type === 'user.message') {
                  const input = this.withInterruptedMessages(st, { turnId: turn.messages[i + 1], text: m.text, images: m.images, origin: m.origin, ...(m.notOwner ? { notOwner: true as const } : {}) }, this.forAgent(m));
                  rt.session!.send(input);
                }
              });
            }
            if (pre) this.steerQueuedMeanwhile(st, pre);
            return;
          }
        }
      }
      this.saveUnreadAtExit(st, unreceived);
      const exitKind = err instanceof SessionUsageLimitError ? 'usageLimit' : err instanceof SessionNetworkError ? 'network' : undefined;
      this.failTurn(st, err?.message || 'The CLI stopped unexpectedly.', exitKind);
    } else {
      if (unread.length && !this.nudgeUnreadShells(st, unread.length, ended.filter((t) => unread.includes(t.id)))) this.settlePendingFinish(st);
      this.markDirty(st);
    }
    // A CLI that exited by itself (not released) may have been all an
    // archive was waiting for.
    this.archiveWhenGone(st);
  }

  // byMike: his Stop, in the app or on the phone. Everything else that stops
  // a turn (an agent's interrupt_thread, an archive, a move) mustn't reach
  // the agent as his decision (docs/protocol/needs-you.md, "Who stopped it").
  interrupt(threadId: string, opts: { byMike?: boolean; controlCeiling?: PermissionMode } = {}): Record<string, never> {
    const st = this.mustGet(threadId);
    this.checkControlCeiling(threadId, opts.controlCeiling);
    const { rec, rt } = st;
    const turn = rt.turn;
    const closing = { stopped: opts.byMike === true };
    // Stop ends a council the thread is waiting on, as it would a turn.
    if (opts.byMike === true && !turn) this.stopCouncil(st, 'you stopped it');
    if (opts.byMike === true && rec.reviewOf && !rec.reviewHeldForMike) {
      rec.reviewHeldForMike = true;
      rec.queue = rec.queue.filter(q => !isReviewReminder(q));
      this.markDirty(st);
    }
    // Stop with only a subagent's card open: that card is what's waiting.
    if (!turn) {
      this.expireApprovals(st, 'Interrupted.', closing);
      return {};
    }
    turn.interruptRequested = true;
    this.expireApprovals(st, 'Interrupted.', closing);
    const session = runningSession(rt);
    // Nothing is running in the CLI for a turn that was only opened for a
    // background subagent's approval, so nothing would end it.
    if (!session || (turn.auto && !turn.cliStarted)) {
      this.failTurn(st, 'Interrupted.');
      return {};
    }
    turn.interruptTimer ??= this.clock.setTimeout(() => {
      if (rt.turn !== turn) return;
      this.log.warn('the CLI did not end an interrupted turn; ending it', { threadId });
      this.failTurn(st, 'Interrupted.');
      // It'd never read the next message either.
      if (rt.frozen) session.kill();
    }, INTERRUPT_GRACE_MS);
    session.interrupt().catch((e: unknown) => {
      // Before the CLI has initialised there's nothing to interrupt; stop it.
      this.log.warn('interrupt failed, stopping the CLI', { threadId, error: String(e) });
      session.kill();
    });
    return {};
  }

  update(params: {
    threadId: string;
    controlCeiling?: PermissionMode;
    title?: string;
    // Who the title is from. Mike's (the default: the app, tb) sticks: an
    // agent can't rename it after, unless it says Mike asked it to and
    // passes 'mike' itself.
    titleBy?: 'mike' | 'agent';
    cwd?: string;
    accountId?: string;
    // null pins the thread to its current login; a pool id puts it in that
    // pool (and onto one of its logins if its current one isn't in it).
    // accountId pins it to that login, poolId or not.
    poolId?: string | null;
    model?: string | null;
    effort?: EffortLevel | null;
    permissionMode?: PermissionMode;
    // Explicit user confirmation scoped to `rec.outside.since` to lift an
    // outside-content hold while a turn is active (`starting`, `running`,
    // `waiting`, or queued outside content). Never passed by an agent (`rpc-gate.ts`).
    liftOutsideSince?: string;
    snoozedUntil?: string | null; // an ISO time, 'restart' for until the runner next starts, or 'release' for until it starts on a new release
    // With an ISO snoozedUntil from Mike: or until his Inbox empties, if that
    // comes first (inbox-empty.ts). Ignored from an agent or with anything else.
    wakeOnEmptyInbox?: boolean;
    archived?: boolean;
    // Who's archiving it: Mike (the default: the app, the phone, tb), an
    // agent (update_thread, end_turn's archive) or Threadbear itself. With
    // Mike's verdict from the done card's Archive menu, so whoever reads
    // the thread later knows it was put away on purpose, and how it went.
    archivedBy?: ArchivedBy;
    // With archived: false, 'shouldHaveShown' (Quiet inbox's "Should have
    // shown me"): he brings it back and says it was wrongly hidden.
    verdict?: ArchiveVerdict | UnarchiveVerdict;
    starred?: boolean;
    // Out from under the thread that started it in the sidebar, or back
    // (docs/protocol/threads.md, "Nested threads").
    detached?: boolean;
    // Whether a turn that hits its login's limit waits for room and
    // carries on by itself (the limit box's menu). false also ends a wait
    // under way; true starts one if the thread is stuck at its limit now.
    carryOnAtReset?: boolean;
    // With accountId, on a thread whose last turn stopped at its login's
    // limit: carry on there now, rather than wait for a message (the limit
    // box's Continue now on).
    carryOn?: boolean;
    // An agent's call (update_thread, move_thread, tb from a thread): a
    // move it makes never starts a turn by itself, as the thread may have
    // more access than the agent (send_message asks for that).
    byAgent?: boolean;
    // Display only, supplied by the tool or thread connection.
    agentThreadId?: string;
    // With poolId: the provider picked in the menu (its column), for a
    // pool with logins of both. Else the model's, else the thread's own.
    provider?: Provider;
    // The caller has already said in the thread why it's hibernating or
    // archiving it (end_turn's snooze or archive, the quiet inbox): no
    // second line from here (place-notes.ts).
    noted?: boolean;
    // Why, for that line, when the caller knows and hasn't said it.
    why?: string;
  }, internal?: { thenPark?: PlaceEvent[]; liftNote?: string }): { thread: ThreadSummary; parked?: boolean } {
    const st = this.mustGet(params.threadId);
    this.threadTouched(params.threadId);
    this.checkControlCeiling(params.threadId, params.controlCeiling);
    const { rec, rt } = st;
    if (params.permissionMode !== undefined) this.checkRaiseOverCeiling(st, params.permissionMode);
    // Mike explicitly picking Full access from the app's permission menu lifts
    // an outside-content hold (docs/protocol/outside.md); an agent call
    // (`byAgent`) never lifts it. While an outside-held turn is active (or
    // outside mail is queued ahead), require explicit confirmation
    // (`liftOutside: true`) so a race or older client never lifts a live email
    // turn unconfirmed.
    const liftsOutside = !params.byAgent && params.permissionMode === 'full' && Boolean(rec.outside);
    const activeForOutside = Boolean(rt.turn) || rec.status === 'starting' || rec.status === 'running' || rec.status === 'waiting' || rec.queue.some((q) => Boolean(q.outside));
    const currentStamp = rec.outsideAt || rec.outside?.since || '';
    if (liftsOutside) {
      if (activeForOutside && (!currentStamp || params.liftOutsideSince !== currentStamp)) {
        throw new RpcError(ErrorCode.busy, 'An email or outside content is still active in this thread. Confirm lifting the hold before switching to Full access.');
      }
      if (!activeForOutside && params.liftOutsideSince !== undefined && params.liftOutsideSince !== currentStamp) {
        throw new RpcError(ErrorCode.busy, 'A newer email or outside hold arrived. Confirm again before switching to Full access.');
      }
    }
    // An agent never takes a thread out of Plan first: Mike does, by
    // approving its plan (approvals.ts) or picking a mode in the app
    // (Daybreak 232). Checked here too, below every agent path.
    if (params.byAgent && params.permissionMode !== undefined && rec.permissionMode && leavesPlan(params.permissionMode, rec.permissionMode)) throw new RpcError(ErrorCode.notAllowed, PLAN_EXIT_REFUSED);
    // Checked before anything changes, so a refused rename changes nothing else either.
    if (params.title !== undefined && params.titleBy === 'agent' && rec.titleByMike && params.title.trim() !== rec.title) {
      throw new RpcError(ErrorCode.badParams, `The user named this thread "${rec.title}" themselves, so it keeps that title. Only rename it if they ask you to.`);
    }
    // Continue now on can't start a turn while a restart refuses them, and
    // a carry-on put off till after it would be lost to "Carry on by itself:
    // No" or a second click (Codex's review): say so, and change nothing.
    if (params.carryOn && params.accountId !== undefined && (this.refusing || this.draining)) {
      throw new RpcError(ErrorCode.busy, 'Threadbear is restarting, so it can\'t carry on just now. Try again in a moment.');
    }
    const { now: keptNow, kept } = this.checkKeptPool(rec, {
      ...(params.cwd?.trim() ? { cwd: path.resolve(expandHome(params.cwd.trim())) } : {}),
      ...(params.accountId !== undefined ? { accountId: params.accountId } : {}),
      ...(params.poolId !== undefined ? { poolId: params.poolId } : {}),
    });
    let release = false;
    let stop = false;
    const pool = typeof params.poolId === 'string' && params.accountId === undefined ? this.poolById(params.poolId) : undefined;
    if (typeof params.poolId === 'string' && params.accountId === undefined && !pool) {
      throw new RpcError(ErrorCode.badParams, `No pool called ${params.poolId}. Pools: ${this.pools().map((p) => p.id).join(', ') || 'none'}`);
    }
    // The login to move to: the one named (which pins), or one of the pool's
    // when moving pools or picking a model from another provider in the same pool.
    const activePool = pool ?? (params.accountId === undefined && params.poolId === undefined && rec.poolId ? this.poolById(kept?.id ?? rec.poolId) : undefined);
    let toAccountId = params.accountId;
    const accounts = activePool ? this.usableAccounts() : [];
    const modelMembers = activePool && params.model
      ? modelAccounts(poolAccounts(activePool, accounts).filter((a) => !params.provider || a.provider === params.provider), params.model)
      : [];
    const wanted = params.provider ?? modelMembers.find((a) => a.provider === rec.provider)?.provider ?? modelMembers[0]?.provider;
    const otherProvider = wanted !== undefined && wanted !== rec.provider && activePool?.accountIds.some((id) => this.accounts.get(id)?.provider === wanted);
    const needsModelLogin = modelMembers.length > 0 && !modelMembers.some((a) => a.id === rec.accountId);
    if (activePool && (otherProvider || needsModelLogin || (pool && !pool.accountIds.includes(rec.accountId)))) {
      const provider = otherProvider ? wanted : rec.provider;
      const candidates = modelMembers.length ? modelMembers : accounts;
      let id = pickInPool(activePool, candidates, { provider });
      if (!id && !otherProvider && !modelMembers.length) {
        const next = nextLogin(activePool, accounts, rec, this.clock.now(), (accId) => this.dryUntil(accId));
        if (!('waitUntil' in next)) id = next.accountId;
      }
      const members = poolAccounts(activePool, candidates);
      toAccountId = id ?? members.find((a) => a.provider === provider)?.id ?? members[0]?.id;
    }
    if (params.title !== undefined) {
      rec.title = cutSafely(params.title.trim(), 200) || rec.title;
      rec.titleSet = true;
      if (params.titleBy !== 'agent') rec.titleByMike = true;
    }
    if (params.cwd !== undefined && !params.cwd.trim()) throw new RpcError(ErrorCode.badParams, 'cwd must not be blank');
    const newCwd = params.cwd !== undefined ? path.resolve(expandHome(params.cwd.trim())) : undefined;
    if (newCwd !== undefined && !isDirectory(newCwd)) throw new RpcError(ErrorCode.badParams, `Folder not found: ${newCwd}`);
    const newAccount = toAccountId !== undefined ? this.accounts.get(toAccountId) : undefined;
    if (toAccountId !== undefined && !newAccount) {
      throw new RpcError(ErrorCode.accountNotFound, `No account called ${toAccountId}`);
    }
    if (newAccount && toAccountId !== rec.accountId) this.checkProvider(newAccount);
    // Pinned (an account named, or poolId null), or into a pool.
    if (params.accountId !== undefined || params.poolId === null) {
      delete rec.poolId;
      delete rec.modelFallback;
      delete rec.waitingForRoom;
    } else if (pool) rec.poolId = pool.id;
    const cwdChanged = newCwd !== undefined && newCwd !== rec.cwd;
    const previousLogin = rec.accountId;
    const oldAccount = params.byAgent ? this.accounts.get(previousLogin) : undefined;
    const previousModel = rec.model ?? oldAccount?.defaultModel;
    const fromCwd = rec.cwd;
    // The repo it was a worktree of, even once the worktree's gone.
    const fromMain = rec.worktree?.mainCheckout;
    const accountChanged = toAccountId !== undefined && toAccountId !== rec.accountId;
    const providerChanged = accountChanged && newAccount!.provider !== rec.provider;
    const adapter = this.adapters[rec.provider];
    // Changes a CLI that applies settings from its next turn only (Codex)
    // can't take into a turn that's running; the thread says so.
    const nextTurn: string[] = [];
    const sayNextTurn = () => Boolean(rt.turn) && !rt.turn?.local && Boolean(adapter?.settingsApplyNextTurn) && !release;
    // Into a folder kept on a pool its login isn't in: the live session
    // isn't taken there, and the next turn starts on that pool.
    const intoKept = cwdChanged && this.offKeptPool({ ...rec, cwd: newCwd!, worktree: undefined });
    const codexHandoff = rec.handoff?.codexMode && rec.handoff.fromAccountId === rec.accountId;
    if (cwdChanged && !accountChanged && (!rec.handoff || codexHandoff) && !intoKept && adapter?.movesFolders) {
      // Same account on a CLI that moves folders itself: the same session
      // carries on in the new folder from its next turn, with no
      // transcript copy and no handoff. A live session is told now; a
      // released one gets the folder when it resumes.
      if (rec.sessionUsed || rt.session) rec.moved ??= { fromCwd: rec.cwd };
      rec.cwd = newCwd!;
      rec.cwdAt = this.isoNow();
      if (rec.moved?.fromCwd === rec.cwd) delete rec.moved;
      const session = runningSession(rt);
      if (session && (!codexHandoff || rec.handoff === rt.startingCodexHandoff)) {
        const gen = rt.generation;
        const fallback = () => {
          // Couldn't move the live session: a fresh CLI resumes there,
          // once any background work is done (scheduleIdle). Not one
          // started since, which started there.
          if (!this.cli(st, { kind: 'leave', gen }).ok) return;
          if (!rt.turn) this.scheduleIdle(st);
        };
        // The receiving Codex session may still be preparing its first
        // turn. Let it finish there, then resume it in the new folder.
        if (codexHandoff || !session.setCwd) fallback();
        else session.setCwd(rec.cwd).catch(fallback);
      }
      if (sayNextTurn()) nextTurn.push(`The move to ${rec.cwd}`);
    } else if (cwdChanged || accountChanged) {
      // Takes effect on the next turn as a new native session.
      if (rec.sessionUsed || rt.session) rec.handoff ??= { fromCwd: rec.moved?.fromCwd ?? rec.cwd, fromAccountId: rec.accountId };
      delete rec.moved;
      if (newCwd !== undefined && newCwd !== rec.cwd) {
        rec.cwd = newCwd;
        rec.cwdAt = this.isoNow();
      }
      if (toAccountId !== undefined) {
        rec.accountId = toAccountId;
        if (params.accountId !== undefined) this.rememberAccount(toAccountId);
      }
      release = true;
    }
    if (cwdChanged) {
      // Kept on its pool for good, though no turn has run since the switch.
      if (keptNow) rec.keptPoolId = keptNow.id;
      // From a private folder, or a worktree of one: private for good.
      const isPrivate = (c: string) => Boolean(this.models?.isPrivateFolder?.(c));
      if (isFolderPrivate(fromCwd, isPrivate) || isFolderPrivate(fromMain, isPrivate) || isFolderPrivate(mainCheckoutPath(fromCwd), isPrivate)) rec.wasPrivate = true;
      this.tellActivity({ kind: 'moved', threadId: rec.id, from: fromCwd, to: rec.cwd });
      // A notice of a move still waiting for the agent (a gone folder's, a
      // worktree's) says where it was moved to, which is no longer where it
      // is: Mike's pick goes as any other move does (Codex's review, 1 Dec
      // 2026).
      // One about a message it was told to forget holds anywhere.
      if (rec.agentNotice !== undefined) {
        const { notIt } = splitNotice(rec.agentNotice);
        if (notIt) rec.agentNotice = notIt;
        else delete rec.agentNotice;
        this.markDirty(st);
      }
      // And the copy a running turn keeps to tell a fresh session again
      // (onExited), or that session would start here being told it's in
      // the old place (Codex's third review, 1 Dec 2026).
      if (st.rt.turn) st.rt.turn.notice = st.rt.turn.noticeCarrier = undefined;
    }
    // The account the settings are checked against, after any change.
    const account = newAccount ?? this.accounts.get(rec.accountId);
    let model = rec.model;
    let effort = rec.effort;
    let touched = false;
    if (providerChanged) {
      // Another provider's CLI: its own defaults (unless this call sets
      // them), and none of the old CLI's "Always allow" rules, which are in
      // its own syntax.
      rec.provider = newAccount!.provider;
      delete rec.allowRules;
      delete rec.cliVersion;
      model = this.defaultModelFor(rec.provider);
      effort = this.defaultEffortFor(rec.provider);
      touched = true;
    }
    if (params.model !== undefined) {
      model = params.model || undefined;
      touched = true;
    }
    if (params.effort !== undefined) {
      effort = params.effort || undefined;
      touched = true;
    }
    if (touched && account) {
      const checked = this.checkSettings(account, model, effort);
      model = checked.model;
      effort = checked.effort;
      for (const text of checked.notes) this.emit(st, { type: 'system.note', text }, rt.turn?.turnId);
    }
    if (params.model !== undefined || providerChanged || model !== rec.model) {
      delete rec.modelFallback;
      if (account && model && model === params.model) rec.explicitModel = explicitModelKind(account, model);
      else delete rec.explicitModel;
    }
    const changingCodexSession = () => account?.provider === 'codex'
      && (rec.handoff || rt.codexSessionId !== rec.nativeSessionId);
    if ((model !== rec.model || effort !== rec.effort) && rt.session && !release
      && rt.startingCodexHandoff && rec.handoff === rt.startingCodexHandoff) {
      // Let the handoff use the settings it started with. The following
      // message gets the latest settings, even for a same-route pick.
      this.cli(st, { kind: 'leave' });
      if (!rt.turn) this.scheduleIdle(st);
    }
    if (model !== rec.model) {
      if (model) rec.model = model;
      else delete rec.model;
      const wasSwitching = rec.handoff?.codexMode === 'switched' && changingCodexSession();
      if (!accountChanged) this.refreshCodexHandoff(st, account);
      if (rt.session && !release) {
        if (wasSwitching && !changingCodexSession()) {
          // Resume with all current settings, including an effort picked
          // for the cancelled switch that the old CLI never took.
          this.cli(st, { kind: 'leave' });
          if (!rt.turn) this.scheduleIdle(st);
        } else if (!changingCodexSession()) {
          const gen = rt.generation;
          rt.session.setModel(model).catch(() => {
            this.cli(st, { kind: 'leave', gen });
          });
        }
        if (sayNextTurn()) nextTurn.push(model ? (account ? modelTitle(account, model) : model) : 'The default model');
      }
    }
    if (effort !== rec.effort) {
      if (effort) rec.effort = effort;
      else delete rec.effort;
      if (rt.session && !release && !changingCodexSession()) {
        const gen = rt.generation;
        rt.session.setEffort(effort).catch(() => {
          this.cli(st, { kind: 'leave', gen });
        });
        if (sayNextTurn()) nextTurn.push(effort ? `${effortTitle(effort)} effort` : "The model's own effort level");
      }
    }
    if (params.permissionMode !== undefined && (params.permissionMode !== rec.permissionMode || liftsOutside)) {
      const wasMode = rec.permissionMode;
      const wasHeld = this.modeOf(rec);
      // Emit the lift note before mutating in-memory state so a failed log
      // append leaves `rec.outside` and `rec.permissionMode` intact.
      if (liftsOutside) {
        this.emit(st, { type: 'system.note', text: internal?.liftNote ?? OUTSIDE_LIFTED_BY_MODE, outside: true }, rt.turn?.turnId);
        delete rec.outside;
      }
      // What approving a plan goes back to.
      if (params.permissionMode === 'plan') rec.modeBeforePlan = rec.permissionMode;
      else delete rec.modeBeforePlan;
      // Raised: what it said before is still words written with less (the
      // librarian's looks hold what they write to them; projects.ts, Brief
      // ceilings). Plan first's approval of a plan isn't this (approvals.ts).
      const modeBefore = wasMode ? lowerMode(wasMode, wasHeld) : wasHeld;
      if (modeBefore && raises(params.permissionMode, modeBefore)) rec.lowestMode = lowerMode(rec.lowestMode ?? modeBefore, modeBefore);
      rec.permissionMode = params.permissionMode;
      // Flush the cleared hold right after the lift note is appended so a
      // crash can't leave the persisted lift note and thread.json out of step.
      if (liftsOutside) {
        try {
          this.store.save(rec);
        } catch {
          // markDirty below retries on the next save tick.
        }
      }
      this.syncRestrictedWindow(st);
      // What its agent gets: held to Auto while outside content holds it
      // back, unless Mike just lifted the hold above (runner/outside.ts).
      const held = this.modeOf(rec);
      // Mike's change, told to its agent with his next message (modeNewsLine).
      if (!params.byAgent && held !== wasHeld) rec.modeNews = held;
      // An agent's change since makes what Mike picked stale news.
      else if (params.byAgent && held !== wasHeld) delete rec.modeNews;
      // The turn counts as having had the most access it was given: a
      // Claude CLI takes a raise now, and a lowered Codex turn carries on
      // as it started.
      if (rt.turn) rt.turn.access = moreAccess(rt.turn.access, held);
      // Raised to Full mid-turn: whether its agent then acts at Full
      // decides the carry ceiling as it ends (runner/ceiling.ts).
      this.noteRaiseMidTurn(st, held, wasHeld, release || Boolean(params.byAgent));
      // Out of Full with the folder's untrusted permission rules loaded:
      // they stop applying now, even to a turn the CLI starts by itself,
      // and the next message gets a CLI without them.
      if (rt.session && rt.claudeHeldGrants && held !== 'full') {
        rt.session.askBeforeEveryTool?.();
        this.cli(st, { kind: 'leave' });
      }
      // A session on its way out (another login or folder in the same
      // call) still hears it: its turn runs on till the next message, and
      // on Full a Codex one answers its own approvals.
      if (rt.session) {
        if (liftsOutside) rt.session.setOutside?.(false);
        const gen = rt.generation;
        rt.session.setPermissionMode(held).catch(() => {
          // A CLI started since started in this mode.
          if (!this.cli(st, { kind: 'leave', gen }).ok) return;
          if (!rt.turn) this.releaseSession(st);
        });
        // Full counts at once even on Codex: what the turn would ask, the
        // runner answers itself (codex/approvals.ts, fullAccess). Not out
        // of Plan first, whose turn keeps planning till it ends.
        // What it works on: held below Full while outside content holds it back.
        if (sayNextTurn() && (held !== 'full' || wasMode === 'plan')) {
          nextTurn.push(held === 'ask' ? 'Ask before edits' : held === 'auto' ? 'Auto' : held === 'plan' ? 'Plan first' : 'Full access');
        } else if (sayNextTurn()) {
          // Its sandbox is the turn's, though: a command that fails in it
          // without asking still fails till the next turn (Codex's review).
          this.emit(st, { type: 'system.note', text: "Full access allows what this turn asks from now on. Its sandbox opens from the next turn, so a command that fails in it now may need sending again." }, rt.turn?.turnId);
        }
      }
      // The cards showing that Full wouldn't have asked: allowed now, and
      // said so on the card, rather than left waiting under a composer that
      // says Full (Ian, 13 Nov).
      // Only Mike's own pick: an agent raising a thread (another Full thread
      // can, without a card) doesn't answer the cards waiting on him. A card
      // only the hold asked (holdOnly) goes only while his own pick was Full
      // throughout: lowered meanwhile, it asks for more than his pick.
      if (held === 'full' && !params.byAgent) {
        for (const p of [...rt.approvals.values()]) {
          // The hold's own cards only as it's lifted: one left from a
          // subagent after Mike's message lifted it isn't his to answer so.
          if (p.kind === 'tool' && p.fullAllows && (!p.holdOnly || wasMode === 'full') && (!p.outsideHold || liftsOutside)) this.respondApproval({ threadId: rec.id, approvalId: p.approvalId, decision: 'allow', message: 'Allowed by Full access' });
        }
        for (const r of [...(rt.reviews?.values() ?? [])]) {
          if (r.fullAllows) r.cancel({ decision: 'allow', message: 'Allowed by Full access' });
        }
      }
      // An agent's raise: a review finishing on Full still shows its card.
      if (held === 'full' && params.byAgent) for (const r of rt.reviews?.values() ?? []) r.agentRaised = true;
      // Passes are for cards Mike answered himself, under the hold that put
      // them up: none outlives it (runner/outside.ts, holdPass).
      if (liftsOutside && rt.turn) delete rt.turn.holdPasses;
    }
    const who = params.byAgent ? 'agent' as const : 'mike' as const;
    const noteZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const nextTurnText = nextTurn.length ? `${joinWords(nextTurn)} ${nextTurn.length === 1 ? 'applies' : 'apply'} from the next turn. This turn carries on as it started.` : '';
    const selectedModel = rec.model ?? account?.defaultModel;
    const agentSwitch = params.byAgent && (accountChanged || previousModel !== selectedModel);
    if (agentSwitch) {
      const source = params.agentThreadId;
      const agent = !source ? 'an agent' : source === rec.id ? 'this thread’s agent' : `an agent in thread ${source.slice(0, 8)}`;
      const when = shortWhen(this.clock.now(), noteZone);
      const switchLabel = (id: string, login: Account | undefined, model: string | undefined) => {
        const name = model && login ? modelTitle(login, model) : model ?? 'Default model';
        if (!accountChanged) return name;
        const title = login?.title && oldAccount?.title !== account?.title ? login.title : id;
        return previousModel === selectedModel ? title : `${title} (${name})`;
      };
      const from = switchLabel(previousLogin, oldAccount, previousModel);
      const to = switchLabel(rec.accountId, account, selectedModel);
      const change = `${accountChanged ? 'Login' : 'Model'} changed by ${agent} on ${when}: ${from} → ${to}.`;
      // Keep the existing handoff explanation on the same row.
      const handoff = accountChanged && (rt.turn ? rt.session : rec.handoff) && !params.archived && !params.snoozedUntil
        ? `${this.modelLabel(rec)} takes over from your next message${rt.turn ? ', which stops this turn' : ''}.` : '';
      this.emit(st, { type: 'system.note', login: true, text: [change, handoff, nextTurnText].filter(Boolean).join('\n') }, rt.turn?.turnId);
    } else if (nextTurnText) {
      this.emit(st, { type: 'system.note', text: nextTurnText }, rt.turn?.turnId);
    }
    if (params.snoozedUntil !== undefined && !params.noted) {
      if (params.snoozedUntil === null) {
        if (rec.snoozedUntil && !rec.archivedAt) this.emit(st, { type: 'system.note', text: wokenNote({ who, now: this.clock.now(), timeZone: noteZone }) });
      } else if (params.snoozedUntil === 'restart' || params.snoozedUntil === 'release' || !Number.isNaN(Date.parse(params.snoozedUntil))) {
        this.emit(st, { type: 'system.note', text: hibernatedNote({ who, until: params.snoozedUntil, now: this.clock.now(), timeZone: noteZone, ...(this.orInboxEmpty(params) ? { orInboxEmpty: true } : {}) }) });
      }
    }
    if (params.archived !== undefined && !params.noted) {
      if (params.archived && !rec.archivedAt) {
        // A verdict from the Archive menu says it already (ARCHIVE_NOTES).
        const verdict = (params.archivedBy ?? 'mike') === 'mike' && params.verdict && params.verdict !== 'shouldHaveShown';
        if (!verdict) this.emit(st, { type: 'system.note', text: archivedNote({ by: params.archivedBy ?? who, now: this.clock.now(), timeZone: noteZone, ...(params.why ? { why: params.why } : {}) }) });
      } else if (!params.archived && rec.archivedAt) {
        // "Should have shown me", from the archived row's menu or an agent's
        // `tb unarchive --wrong-hide` (the quiet inbox's daily review).
        const wrong = params.verdict === 'shouldHaveShown' ? { why: who === 'mike' ? "Quiet inbox shouldn't have hidden it" : "you said Quiet inbox shouldn't have hidden it" } : {};
        this.emit(st, { type: 'system.note', text: unarchivedNote({ who, now: this.clock.now(), timeZone: noteZone, ...(params.why ? { why: params.why } : {}), ...wrong }) });
      }
    }
    let parked = true;
    if (params.snoozedUntil !== undefined) {
      // Any wait it had ends; a snooze from the inbox or the archive starts
      // counting from now (place.ts, snooze).
      if (params.snoozedUntil === null) this.park(st, { kind: 'unsnooze' });
      else if (params.snoozedUntil === 'restart' || params.snoozedUntil === 'release') {
        // Until a start on another release than this one. From a source
        // checkout there's no release to tell apart, so any start does.
        this.park(st, { kind: 'snooze', until: { kind: 'restart', ...(params.snoozedUntil === 'release' && this.release ? { release: this.release } : {}) } });
        stop = true;
      } else {
        const t = Date.parse(params.snoozedUntil);
        if (Number.isNaN(t)) throw new RpcError(ErrorCode.badParams, 'snoozedUntil must be an ISO time, "restart" or "release"');
        this.park(st, { kind: 'snooze', until: { kind: 'time', at: new Date(t).toISOString(), ...(params.byAgent ? { by: 'agent' as const } : this.orInboxEmpty(params) ? { orInboxEmpty: true as const } : {}) } });
        stop = true;
      }
      if (internal?.thenPark) {
        for (const ev of internal.thenPark) {
          if (!this.park(st, ev)) {
            parked = false;
            break;
          }
        }
      }
      this.armSnoozeTimer();
    }
    let archiving = false;
    if (params.archived !== undefined) {
      // Mike (or an agent) archived or unarchived it himself: that settles
      // where it lives, not the schedule run that brought it back (place.ts).
      if (params.archived) {
        archiving = !rec.archivedAt;
        const by = params.archivedBy ?? 'mike';
        const verdict = by === 'mike' && params.verdict !== 'shouldHaveShown' ? params.verdict : undefined;
        // Said in the thread, for the agent or a sweeper reading it later.
        if (verdict && (archiving || verdict !== rec.archiveVerdict)) this.emit(st, { type: 'system.note', text: ARCHIVE_NOTES[verdict] });
        // The done card's Close rows go with it: a task of his he didn't tick
        // stays open (docs/protocol/task-workspace.md, "Closing on the done card").
        if (archiving && by === 'mike') this.forgetTaskRowsWith?.(rec.id);
        this.park(st, { kind: 'archive', by, ...(verdict ? { verdict } : {}) });
        stop = true;
      } else {
        // "Should have shown me" on a thread the quiet inbox archived:
        // written down beside the guesses (the line above says it).
        if (params.verdict === 'shouldHaveShown' && rec.archivedAt) this.noteWrongHide(st);
        // Brought back out by hand: it stays out, however its next turn ends
        // (runner/quiet-inbox.ts).
        this.park(st, { kind: 'unarchive' });
        // A wait on workflow runs goes on, and its looks stopped while archived.
        if (rec.waitingOnRuns) queueMicrotask(() => this.kickCiRuns(st));
        // So does one on other threads: one may have finished, been deleted,
        // or said what it was waited for, while the looks at it and the
        // checks of its waits passed this one over.
        if (rec.waitingOn?.length) {
          queueMicrotask(() => {
            this.reconcileWaits();
            this.askAboutWaits(st);
          });
        }
      }
    }
    if (archiving) {
      this.abandonPendingReview(st, 'the thread it was reviewing was archived', { controlCeiling: params.controlCeiling });
      this.reconcileWaits();
      this.recheckStarter(st);
      this.settleHeldSoon(rec.startedBy?.threadId);
    }
    if (params.starred === true) rec.starredAt ??= this.isoNow();
    else if (params.starred === false) delete rec.starredAt;
    if (params.detached !== undefined && rec.startedBy?.kind === 'thread' && rec.startedBy.threadId) {
      if (params.detached) rec.detached = true;
      else delete rec.detached;
      // Its starter may have been holding reports for it (runner/nested.ts).
      this.settleHeldSoon(rec.startedBy.threadId);
    }
    if (params.carryOnAtReset !== undefined) this.setCarryOnAtReset(st, params.carryOnAtReset);
    if (!agentSwitch && accountChanged && rt.turn && rt.session && !stop) {
      // The turn carries on where it started; say so, or the picker reads
      // as if the new model were already doing the work.
      this.emit(st, { type: 'system.note', text: `${this.modelLabel(rec)} takes over from your next message, which stops this turn.` }, rt.turn.turnId);
    }
    const deferredSchedule = rec.queue[0]?.waitForRoom ? rec.queue[0] : undefined;
    if (deferredSchedule && (params.accountId !== undefined || params.poolId !== undefined || params.model !== undefined)) {
      const leavingPoolOnSameLogin = !accountChanged && (params.accountId === undefined
        ? params.poolId === null
        : deferredSchedule.waitForRoom === 'reset');
      deferredSchedule.waitForRoom = params.byAgent || leavingPoolOnSameLogin || rec.carryOnAtReset === false ? 'message' : 'reset';
      delete rec.waitingForRoom;
      this.armRoomTimer();
    }
    if (!stop && this.bucket(rec) === 'inbox') this.kickQueue(st);
    if (stop) {
      // Snoozing or archiving stops the CLI: end any turn, then release.
      this.cli(st, { kind: 'leave' });
      if (rt.turn) this.interrupt(rec.id);
      else this.releaseSession(st);
    } else if (release) {
      // Another login or folder: the CLI goes now, or once its background
      // work is done (scheduleIdle). The next message gets the fresh one
      // either way.
      this.cli(st, { kind: 'leave' });
      if (!rt.turn) this.scheduleIdle(st);
    }
    // Its first turn on the new login releases the old CLI (deliver).
    // A thread whose last turn stopped at a usage limit carries on by
    // itself when it's moved to another login, from the model menu too,
    // not only Continue now on: picking a login with room is asking for
    // that (Ian, 13 Nov: after switching to Codex at the limit he couldn't
    // tell whether it was on the new model yet or waiting for him, and
    // the Swift limit box's Switch to promises it carries on now). Unless
    // Mike turned carrying on off for this thread, which the menu doesn't
    // ask about (Continue now on does), or an agent made the move.
    const carriesOn = accountChanged && !stop && !rt.turn && !rt.editing && !rec.queue.length && this.bucket(rec) === 'inbox' && rec.limitHitTurn !== undefined
      && (params.carryOn || (rec.carryOnAtReset !== false && !params.byAgent));
    if (carriesOn) this.carryOn(st, CARRY_ON_MOVED);
    // A wait for room was for the old login: moved anywhere else without
    // carrying on now, it ends, so its timer can't carry on later what an
    // agent's move (or "Carry on by itself: No") said waits for Mike.
    if (accountChanged && !carriesOn) delete rec.limitHitKind;
    if (accountChanged && !carriesOn && !deferredSchedule && rec.waitingForRoom) {
      delete rec.waitingForRoom;
      this.armRoomTimer();
    }
    if (!agentSwitch && !carriesOn && accountChanged && !stop && !rt.turn && rec.handoff) {
      // Idle, with a conversation to hand over: nothing runs until the
      // next message, so say so, or the picker reads as if the new model
      // had already picked up the thread.
      this.emit(st, { type: 'system.note', text: `${this.modelLabel(rec)} takes over from your next message.` });
    }
    // Archived here, archived in the CLI's own app too (Codex Desktop's
    // list), once the session has let go of it: a turn is interrupted
    // first, then released, so that can take a moment. Resuming unarchives.
    if (archiving) {
      this.worktreeOp(st, { kind: 'requestArchive' });
      // Its worktree's cleanup is owed, and its teardown due again.
      this.slot(st, { kind: 'archived' });
      this.archiveWhenGone(st);
    }
    rec.updatedAt = this.isoNow();
    this.markDirty(st);
    return { thread: this.summary(st), ...(internal?.thenPark ? { parked } : {}) };
  }

  // Stops the thread's CLI, moves its folder to trash/ in the data dir (so
  // a mistake can be undone by hand) and forgets it.
  delete(threadId: string, movedTo?: string): Record<string, never> {
    const st = this.mustGet(threadId);
    const parentAccess = this.accessOf(threadId);
    const { rec, rt } = st;
    rt.deleted = true;
    const trashed = this.worktreeOp(st, { kind: 'trash' }).out.trashAction!;
    this.threads.delete(threadId);
    // Its done card went with it, so nothing waits on that card any more.
    this.forgetTaskRowsWith?.(threadId, true);
    this.abandonPendingReview(st, 'the thread it was reviewing was deleted', { parentAccess });
    this.councilThreadDeleted(st);
    this.waitedOnDeleted(threadId);
    this.settleHeldSoon(rec.startedBy?.threadId);
    this.dirty.delete(threadId);
    this.summaryDirty.delete(threadId);
    // It may have been the last in the Inbox (inbox-empty.ts), with no save to say so.
    this.defer(() => this.checkInboxEmpty());
    rt.idleTimer?.cancel();
    rt.deltaTimer?.cancel();
    rt.ciTimer?.cancel();
    rt.wakeTimer?.cancel();
    rt.queueRetry?.cancel();
    rt.queueRetry = undefined;
    rt.turn?.interruptTimer?.cancel();
    // A new generation makes everything the old CLI still reports (output,
    // approvals, its exit) go nowhere; the CLI is forgotten and stopped.
    const dropped = this.cli(st, { kind: 'drop', forget: true });
    for (const [, p] of rt.approvals) {
      settleDeclined(p, 'expired', 'The thread was deleted.');
    }
    rt.approvals.clear();
    for (const r of [...(rt.reviews?.values() ?? [])]) r.cancel({ decision: 'expired', message: 'The thread was deleted.' });
    // Its turn never ends now (the CLI's result goes nowhere): an edit
    // waiting for it to end is let go, and finds the thread gone.
    const waiters = rt.turnEndWaiters ?? [];
    rt.turnEndWaiters = undefined;
    for (const w of waiters) w();
    const session = dropped.ok ? dropped.out.forgot : undefined;
    const ended = session?.end({ hard: true }).catch((e: unknown) => this.log.warn('stopping a deleted thread failed', { threadId, error: String(e) }));
    this.archiveNative(st, ended ?? rt.closing);
    // Its worktree goes once the CLI has let go of the folder, and after an
    // archive's cleanup still running, rather than beside it (that one may
    // already have removed it).
    // One still being made and set up is cleaned up by runPreparing.
    if (rec.worktree && !rec.worktree.removedAt && trashed.kind !== 'deferToPrepare') {
      const cleaning = trashed.kind === 'chainAfterCleaning' ? trashed.wait : undefined;
      void Promise.resolve(ended ?? rt.closing)
        .catch(() => undefined)
        .then(() => cleaning)
        .then(() => this.cleanUpWorktree(st, true))
        .catch((e: unknown) => this.log.error('worktree cleanup failed', { threadId, error: String(e) }));
    }
    this.store.trash(threadId, this.clock.now());
    this.log.info('thread deleted', { threadId, title: rec.title });
    this.armSnoozeTimer();
    this.notify({ method: 'thread.deleted', params: { threadId, ...(movedTo ? { movedTo } : {}) } });
    return {};
  }

  // Ticks one of the open card's asks. Nothing goes to the agent: ticks are
  // Mike's own list, and a reply is his to write.
  tickAsk(threadId: string, asksSeq: number, index: number, ticked: boolean): { thread: ThreadSummary } {
    const st = this.mustGet(threadId);
    const { rec } = st;
    const card = rec.needs;
    if (!card?.asks || card.seq !== asksSeq || card.seq !== rec.lastTurnCompletedSeq) throw new RpcError(ErrorCode.badParams, "That isn't the thread's open card of asks.");
    if (!Number.isInteger(index) || index < 0 || index >= card.asks.length) throw new RpcError(ErrorCode.badParams, 'No such ask.');
    if (card.resolved?.includes(index)) throw new RpcError(ErrorCode.badParams, 'That ask was already handled elsewhere.');
    const set = new Set(card.ticked);
    if (ticked) set.add(index);
    else set.delete(index);
    card.ticked = [...set].sort((a, b) => a - b);
    this.publishAskTicks(st, card);
    return { thread: this.summary(st) };
  }

  // The "Add this rule" card (rule-cards.ts). propose_rule notes each
  // proposal its agent makes on the turn it's made in (memory-vault.ts
  // memoryToolControl, which leaves out tainted threads and followers):
  // true when the card the turn ends with will have it.
  noteRuleProposal(threadId: string, note: RuleProposalNote): boolean {
    const st = this.threads.get(threadId);
    const turn = st?.rt.turn;
    if (!st || !turn || turn.local || !this.ruleProposals) return false;
    const noted = { ...note };
    // Another live project with its title: the card says which by its folder.
    const project = note.project && this.projects?.record(note.project.id);
    if (noted.project && project) {
      const title = (t: string) => t.trim().toLowerCase();
      if (this.projects!.list().filter((p) => title(p.title) === title(noted.project!.title)).length > 1) {
        const home = os.homedir();
        const folder = project.folders[0];
        noted.project = { ...noted.project, folder: folder ? (folder === home || folder.startsWith(`${home}${path.sep}`) ? `~${folder.slice(home.length)}` : folder) : project.id };
      }
    }
    (turn.ruleProposals ??= []).push(noted);
    noted.told = ruleCarded(turn.ruleProposals, this.ruleProposals, note.id);
    return noted.told;
  }

  // Each rule ask signed for this thread's card of `seq` (rule-cards.ts ruleBinding).
  private signRuleAsks(threadId: string, seq: number, items: RuleAsk[]): RuleAsk[] {
    const host = this.ruleProposals;
    return items.map(({ sig: _s, ...h }) => (host?.sign ? { ...h, sig: host.sign(ruleBinding(threadId, seq, h)) } : h));
  }

  // A completed turn's card with an ask for each rule it proposed that
  // still waits, after all of the agent's own, in the room they leave (an
  // answer names at most MAX_ASKS): needing Mike, or undefined when there
  // are none. One of its own in a rule ask's very words is that rule ask.
  // Its follow-ups go, as a card of asks has none. Rules with no room on
  // the card wait in Librarian, and the agent hears so.
  private withRuleAsks(st: ThreadState, turn: Turn, said: ReturnType<typeof turnNeeds>): { said: NonNullable<ReturnType<typeof turnNeeds>>; held: RuleAsk[] } | undefined {
    if (!this.ruleProposals || !turn.ruleProposals?.length) return undefined;
    const theirs = said?.needs === 'you' ? (said.asks ?? []) : [];
    const all = ruleAsks(turn.ruleProposals, this.ruleProposals, 0);
    const own = theirs.filter((a) => !all.held.some((h) => sameAsk(h, a.action)));
    const { asks, held, left, over } = ruleAsks(turn.ruleProposals, this.ruleProposals, own.length, MAX_ASKS - own.length);
    // One made already, or whose line changed while the turn ran so it
    // can't be made as proposed: it goes, and its agent hears, rather than
    // waiting unseen in Librarian. Then any other thread's card for it.
    if (over.length) {
      this.settlingRules = true;
      try {
        for (const x of over) this.ruleProposals.settle(x.id, false);
      } finally {
        this.settlingRules = false;
      }
      st.rec.ruleNews = [...(st.rec.ruleNews ?? []), ...over.map((x) => x.note)];
      // Never this turn's end for another thread's card.
      try {
        this.syncRuleAsks();
      } catch (e) {
        this.log.warn("another thread's rule card couldn't be settled", { error: String((e as Error)?.message ?? e) });
      }
    }
    // Only ones propose_rule said would have a card: the rest it said wait in Librarian.
    const unsaid = left.filter((id) => turn.ruleProposals!.some((n) => n.id === id && n.told)).length;
    if (unsaid) st.rec.ruleNews = [...(st.rec.ruleNews ?? []), `Your card had no room for ${unsaid === 1 ? 'the rule' : `${unsaid} rules`} you proposed, so ${unsaid === 1 ? 'it waits' : 'they wait'} in Librarian > Memory for the user to approve there: tell them.`];
    if (!held.length) return undefined;
    const { next: _n, nextPick: _p, nextSuggested: _s, ...rest } = said ?? { from: 'tool' as const };
    return { said: { ...rest, needs: 'you', asks: [...own, ...asks] }, held };
  }

  // Mike's answers to the open card's rule asks (sendTo: only a message of
  // his, from his apps, and never an agent's, which rpc-gate.ts strips):
  // Add approves the proposal the ask stands for, Skip dismisses it, by
  // the ask the runner put up (its signed binding), never the words. His
  // own words leave it waiting. An Add from somewhere that didn't show the
  // rule whole, or an answer that could have meant several, changes
  // nothing. What came of it goes to the agent with this message.
  private settleRuleAnswers(st: ThreadState, answers: AskAnswer[], views: AskViews = {}): void {
    const { rec } = st;
    const card = rec.needs;
    const open = rec.ruleAsks;
    const host = this.ruleProposals;
    if (!host || !open || !card?.asks || open.seq !== card.seq || card.seq !== rec.lastTurnCompletedSeq) return;
    const resolved: number[] = [];
    const notes: string[] = [];
    const open_ = (h: RuleAsk) => !card.resolved?.includes(h.index) && card.asks![h.index] !== undefined && sameAsk(h, card.asks![h.index]!.action);
    const unclear = open.items.filter((h) => open_(h) && views.unclear?.some((u) => sameAsk(h, u)));
    if (unclear.length) notes.push(unclearNote(unclear));
    this.settlingRules = true;
    try {
      const taken = new Set<number>();
      for (const a of answers) {
        // The first of its words still open on the card as the runner put it up.
        const held = open.items.find((h) => !taken.has(h.index) && open_(h) && sameAsk(h, a.action));
        const pick = held ? rulePick(a.answer, held) : undefined;
        if (!held || !pick) continue;
        taken.add(held.index);
        if (!ruleBindingHolds(host, rec.id, open.seq, held)) {
          this.log.warn("a rule card's binding doesn't hold; nothing was changed", { threadId: rec.id, proposal: held.id });
          notes.push(`The user picked ${pickButton(pick, held)} on a rule card, but the card's record was changed on disk, so nothing was changed and it waits in Librarian > Memory. Tell the user.`);
          continue;
        }
        if (pick === 'apply' && views.partial?.some((v) => sameAsk(held, v))) {
          notes.push(partialNote(held));
          continue;
        }
        const out = settleRuleAsk(held, pick, host, card.asks![held.index]!, { action: a.action, options: a.options, rule: a.rule, extras: a.extras });
        if (out.refused) this.log.warn("a rule card's proposal isn't what it showed; nothing was changed", { threadId: rec.id, proposal: held.id });
        notes.push(out.note);
        if (out.resolved) resolved.push(held.index);
      }
    } finally {
      this.settlingRules = false;
    }
    if (!notes.length) return;
    rec.ruleNews = [...(rec.ruleNews ?? []), ...notes];
    if (resolved.length) this.resolveAsks(st, resolved);
    else this.markDirty(st);
    // Another thread's card for the same proposal.
    this.syncRuleAsks();
  }

  // A proposal approved or dismissed elsewhere (Librarian, another thread's
  // card): its ask on any open card is done with, and that thread's agent
  // hears what came of it with its next message.
  syncRuleAsks(): void {
    const host = this.ruleProposals;
    if (!host || this.settlingRules) return;
    const dismiss = new Set<string>();
    const done: { st: ThreadState; settled: { index: number; note: string }[] }[] = [];
    // Every thread's card read first, so two with a card for one proposal hear the same.
    for (const st of this.threads.values()) {
      const { rec, rt } = st;
      const open = rec.ruleAsks;
      const card = rec.needs;
      if (!open || rt.deleted || !card?.asks || open.seq !== card.seq || card.seq !== rec.lastTurnCompletedSeq) continue;
      const settled = open.items.flatMap((h) => {
        const came = card.resolved?.includes(h.index) || !ruleBindingHolds(host, rec.id, open.seq, h) ? undefined : ruleAskSettled(h, host);
        if (came?.dismiss) dismiss.add(h.id);
        return came ? [{ index: h.index, note: came.note }] : [];
      });
      if (settled.length) done.push({ st, settled });
    }
    // One that can't be made as its card showed it any more goes from
    // Librarian too (its dismissal publishes, which mustn't come back here).
    this.settlingRules = true;
    try {
      for (const id of dismiss) host.settle(id, false);
    } finally {
      this.settlingRules = false;
    }
    for (const { st, settled } of done) {
      st.rec.ruleNews = [...(st.rec.ruleNews ?? []), ...settled.map((x) => x.note)];
      this.resolveAsks(st, settled.map((x) => x.index));
    }
  }

  resolveAsks(st: ThreadState, indexes: number[]): void {
    const card = st.rec.needs;
    if (!card?.asks || card.seq !== st.rec.lastTurnCompletedSeq) return;
    const resolved = new Set(card.resolved);
    const count = resolved.size;
    for (const index of indexes) resolved.add(index);
    if (resolved.size === count) return;
    const previous = card.resolved;
    card.resolved = [...resolved].sort((a, b) => a - b);
    try {
      this.publishAskTicks(st, card);
    } catch (error) {
      card.resolved = previous;
      throw error;
    }
  }

  private publishAskTicks(st: ThreadState, card: NonNullable<ThreadRecord['needs']>): void {
    const { rec } = st;
    const ticked = [...new Set([...(card.ticked ?? []), ...(card.resolved ?? [])])].sort((a, b) => a - b);
    const caughtUp = rec.lastSeenSeq >= rec.lastSeq;
    const ev = this.emit(st, { type: 'asks.ticked', asksSeq: card.seq, ticked, ...(card.resolved?.length ? { resolved: card.resolved } : {}) });
    if (caughtUp) rec.lastSeenSeq = ev.seq;
    this.markDirty(st);
  }

  // A quiet wake (HibernationPart.wake) wants Mike once no schedule will
  // bring the thread back: the same test as its wait state's, so the two
  // agree, and schedules.updated looks at it again (recheckWaitStates).
  quietWakeShows(rec: ThreadRecord): boolean {
    return Boolean(rec.quietWake) && this.bucket(rec) === 'inbox' && !this.hibernatesForSchedule(rec.id);
  }

  saidNothing(rec: ThreadRecord): boolean {
    return rec.needs?.needs === 'nothing' && rec.needs.seq === rec.lastTurnCompletedSeq;
  }

  markSeen(threadId: string, seq: number): { thread: ThreadSummary } {
    const st = this.mustGet(threadId);
    const { rec } = st;
    const last = Math.max(rec.lastSeq, this.store.log(threadId).lastSeq);
    const nextSeen = Math.max(rec.lastSeenSeq, Math.min(Math.floor(seq), last));
    this.threadTouched(threadId);
    const changed = nextSeen !== rec.lastSeenSeq || Boolean(rec.forceUnread) || Boolean(rec.quietWake) || Boolean(rec.woke);
    rec.lastSeenSeq = nextSeen;
    rec.forceUnread = false;
    delete rec.quietWake;
    this.park(st, { kind: 'seen' });
    if (changed) this.markDirty(st);
    return { thread: this.summary(st) };
  }

  // media.import from a thread's own key (Daybreak finding 157): off the
  // event loop, and below Full access metered (media-quota.ts). Whether it's
  // metered is the caller gate's call, by the thread's saved mode, as for
  // everything else it may do. The owner's imports (the app's paste and drop)
  // are importMedia's.
  readonly importQuota = new ImportQuota();

  async importMediaForThread(threadId: string, p: string, metered: boolean): Promise<{ image: ImageRef }> {
    const src = path.resolve(expandHome(p));
    const dir = paths.inbox(this.cfg.home);
    if (metered) return { image: await this.importQuota.run(threadId, src, dir) };
    try {
      return { image: await importImageInto(dir, src) };
    } catch (e) {
      throw new RpcError(ErrorCode.badParams, (e as Error).message);
    }
  }

  importMedia(p: string): { image: ImageRef } {
    const src = path.resolve(expandHome(p));
    if (!fs.existsSync(src)) throw new RpcError(ErrorCode.badParams, `File not found: ${src}`);
    try {
      return { image: copyImageInto(paths.inbox(this.cfg.home), src) };
    } catch (e) {
      throw new RpcError(ErrorCode.badParams, (e as Error).message);
    }
  }

  // ------------------------------------------------------------- approvals

  // ---------------------------------------------------------- idle release

  // ------------------------------------------------------------ CLI updates

  // Runs a pending archive once no CLI has the session: none live and none
  // closing. Skipped if the thread came back meanwhile. A turn-end hook still
  // running holds it too (runHooks comes back here): it's working in the
  // folder the cleanup would remove or hand on, and on 7 Nov a typecheck
  // lost its files that way, "failed", and woke the thread just archived.
  // Waiting also means a real failure finds the worktree still there, as
  // sendTo brings the thread back before the cleanup looks. A patch action
  // still running holds it the same way (runAction comes back here).
  archiveWhenGone(st: ThreadState): void {
    const { rec, rt } = st;
    if (rt.session || rt.closing || rt.deleted || rt.hooksRunning || rt.runningActions?.size) return;
    if (!this.worktreeOp(st, { kind: 'takeArchive' }).out.archiveTaken) return;
    if (rec.archivedAt) {
      this.archiveNative(st);
      if (rec.worktree && !rec.worktree.removedAt) {
        void this.runCleaning(st, () =>
          this.cleanUpWorktree(st).catch((e: unknown) => this.log.error('worktree cleanup failed', { threadId: rec.id, error: String(e) })),
        );
      }
    }
  }

  // Archives the native session in the CLI's own app (Codex Desktop) when
  // the thread is archived or deleted here, once `after` (the session
  // letting go) has settled. Best effort.
  archiveNative(st: ThreadState, after?: Promise<unknown>): void {
    const { rec } = st;
    const adapter = this.adapters[rec.provider];
    if (!adapter?.archive || !rec.sessionUsed || !rec.nativeSessionId) return;
    const account = this.accounts.get(rec.accountId);
    if (!account) return;
    const nativeId = rec.nativeSessionId;
    const threadId = rec.id;
    void Promise.resolve(after)
      .catch(() => undefined)
      .then(() => adapter.archive!(account, nativeId))
      .catch((e: unknown) => this.log.warn('could not archive the session in the CLI', { threadId, nativeSessionId: nativeId, error: String(e) }));
  }

  // ----------------------------------------------------------------- snooze

  // A zero-token interrupted result is not a receipt. Keep the original
  // log rows so their pictures and origin survive without duplicate user rows.
  saveInterruptedMessages(st: ThreadState, result?: TurnResult, forHandover = false): void {
    const { rec, rt } = st;
    const turn = rt.turn;
    if (!turn || (!turn.interruptRequested && !forHandover) || turn.local || rt.editing) return;
    const unreceived = new Set(result?.unreceived);
    // The notice in front of a message the CLI never read wasn't read
    // either (Codex takes one while it starts and drops it unread on Stop),
    // so it waits for the next message again, whatever becomes of that
    // message (Codex's third and fourth reviews, 1 Dec 2026).
    const renotice = () => {
      if (turn.notice === undefined) return;
      if (!rec.agentNotice?.includes(turn.notice)) rec.agentNotice = rec.agentNotice ? `${turn.notice}\n\n${rec.agentNotice}` : turn.notice;
      turn.notice = turn.noticeCarrier = undefined;
      this.markDirty(st);
    };
    // The emails kept for it, the same (runner/mail.ts).
    const remail = () => {
      if (!turn.mail?.length) return;
      const kept = rec.heldMail ?? [];
      rec.heldMail = [...turn.mail.filter((m) => !kept.some((k) => k.text === m.text && k.at === m.at)), ...kept].slice(-HELD_MAIL_MAX);
      turn.mail = turn.mailCarrier = undefined;
      this.markDirty(st);
    };
    if (turn.noticeCarrier !== undefined && unreceived.has(turn.noticeCarrier)) renotice();
    if (turn.mailCarrier !== undefined && unreceived.has(turn.mailCarrier)) remail();
    const usage = result?.own ? undefined : result?.usage;
    const zero = usage?.inputTokens === 0 && usage.outputTokens === 0 &&
      !Object.values(usage).some(n => typeof n === 'number' && n > 0);
    if (!unreceived.size && !turn.deliveryKnown && (turn.modelOutput || (usage && !zero) || (!zero && rt.started && turn.dispatched))) return;
    const ids = new Set(rec.interruptedMessages);
    const before = ids.size;
    const requeuedInputs: QueuedSend[] = [];
    for (const [id, seq] of turn.inputs ?? []) {
      if (unreceived.size && !unreceived.has(id)) continue;
      if (!unreceived.has(id) && (turn.startedMessages?.has(id) || (turn.deliveryKnown && !turn.cancelledMessages?.has(id) && (turn.modelOutput || (usage && !zero))))) continue;
      const e = this.store.log(rec.id).read(seq, seq)[0];
      if (e?.type !== 'user.message' || this.commandPlan(st, e.text) || cutOut(rec, seq)) continue;
      if (id === turn.noticeCarrier) renotice();
      if (id === turn.mailCarrier) remail();
      if (fromMike(e.text, e)) {
        ids.add(seq);
        this.noteInterruptedCeiling(st, seq, turn.ceilings?.get(id));
      } else if (id !== turn.turnId && !isAutomaticInput(e) && !turn.requeuedMessages?.has(id)) {
        // A peer's instruction is just as current as the user's. The CLI
        // explicitly rejected it, so deliver it again before older reminders.
        const ceiling = turn.ceilings?.get(id);
        requeuedInputs.push({ turnId: crypto.randomUUID(), retryAfterInterrupt: true, text: e.text, images: e.images ?? [], seq, ...(e.origin ? { origin: e.origin } : {}), ...(e.notOwner ? { notOwner: true as const } : {}), ...(ceiling !== undefined ? { ceiling } : {}) });
        (turn.requeuedMessages ??= new Set()).add(id);
      }
    }
    if (ids.size === before && !requeuedInputs.length) return;
    rec.queue.unshift(...requeuedInputs);
    if (ids.size !== before) {
      rec.interruptedMessages = [...ids];
      this.emit(st, { type: 'system.note', savedMessage: true, text: 'Your stopped message and pictures are saved for your next message.' }, turn.turnId);
    }
    if (requeuedInputs.length) this.emit(st, { type: 'system.note', text: 'Queued an unread message again after the CLI interrupted its delivery.' }, turn.turnId);
    this.markDirty(st);
  }

  // A CLI gone mid-turn by itself (a crash, an ACP stall stop): what it
  // never read is saved for the next message, as after Stop, rather than
  // lost (6 Dec 2026). The adapter names what it never sent on; a CLI that
  // says which it took (Claude's receipts) leaves the rest unread.
  // On a stopped turn only what the adapter names: failTurn's own save
  // covers the rest, as for any Stop.
  saveUnreadAtExit(st: ThreadState, unreceived?: string[]): void {
    const turn = st.rt.turn;
    if (!turn) return;
    const unread = new Set(unreceived);
    if (turn.deliveryKnown && !turn.interruptRequested) for (const id of turn.messages) if (!turn.startedMessages?.has(id)) unread.add(id);
    if (unread.size) this.saveInterruptedMessages(st, { outcome: 'failed', durationMs: 0, unreceived: [...unread] }, true);
  }

  settleInterruptedMessages(st: ThreadState): void {
    const recovered = st.rt.turn?.recoveredMessages;
    if (!recovered?.length) return;
    st.rec.interruptedMessages = st.rec.interruptedMessages?.filter(id => !recovered.includes(id));
    // Their ceilings stay: an edit of the carrying message puts them back.
    if (!st.rec.interruptedMessages?.length) delete st.rec.interruptedMessages;
    st.rt.turn!.recoveredMessages = undefined;
    st.rt.turn!.recoveryInput = undefined;
    this.markDirty(st);
  }

  withInterruptedMessages(st: ThreadState, msg: QueuedSend, text: string): UserInput {
    const { rec, rt } = st;
    if (rec.interruptedMessages?.length && !rt.turn?.recoveryInput && !isAutomaticInput(msg) && !fromMike(msg.text, msg) && !this.commandPlan(st, msg.text)) {
      return { id: msg.turnId, text: `${text}\n\n[An earlier turn stopped before a user message was read. That message remains saved for the user's next message. Keep the stopped work paused until the user writes again, even if this message asks to restart it.]`, images: msg.images };
    }
    if (!rec.interruptedMessages?.length || !fromMike(msg.text, msg) || this.commandPlan(st, msg.text) || (rt.turn?.recoveryInput && rt.turn.recoveryInput !== msg.turnId)) return { id: msg.turnId, text, images: msg.images };
    const readable = [...new Set(rec.interruptedMessages)].filter(seq => Number.isSafeInteger(seq) && seq > 0 && seq <= rec.lastSeq).sort((a, b) => a - b).flatMap(seq => this.store.log(rec.id).read(seq, seq)).filter(e => e.type === 'user.message' && fromMike(e.text, e) && !this.commandPlan(st, e.text) && !cutOut(rec, e.seq));
    // Another thread's words (a new thread's first message, say) saved by a
    // stop before its agent read them: not merged into Mike's message once
    // the thread is above what they were written with (Gemini's third
    // review of Daybreak finding 224).
    const saved = readable.filter((e) => {
      const ceiling = rec.interruptedCeilings?.[String(e.seq)];
      if (ceiling === undefined || this.underCeiling(st, ceiling) || e.type !== 'user.message') return true;
      rec.interruptedMessages = rec.interruptedMessages?.filter((seq) => seq !== e.seq);
      this.withholdMessage(st, { text: e.text, ...(e.origin ? { origin: e.origin } : {}), seq: e.seq });
      return false;
    });
    const images: ImageRef[] = [];
    const parts: string[] = [];
    const append = (words: string, refs: ImageRef[]) => {
      const numbers = refs.map(ref => {
        const file = this.ownPicture(st, ref);
        if (!file) return undefined;
        images.push({ ...ref, path: file });
        return images.length;
      });
      // Give unplaced pictures a marker too, so combining messages doesn't
      // move a later message's picture ahead of the earlier one's words.
      const placed = new Set<number>();
      const marker = (n: number) => numbers[n - 1] ? `[Picture ${numbers[n - 1]}]` : `[Picture ${n} unavailable]`;
      const shifted = rewritePictureMarkers(words, (_, n) => {
        placed.add(Number(n));
        return marker(Number(n));
      });
      const unplaced = refs.flatMap((_, i) => placed.has(i + 1) ? [] : [marker(i + 1)]);
      parts.push([...unplaced, shifted].join('\n'));
    };
    for (const e of saved) if (e.type === 'user.message') append(this.forAgent(e), e.images ?? []);
    if (!saved.length) {
      delete rec.interruptedMessages;
      return { id: msg.turnId, text, images: msg.images };
    }
    parts.push('[Latest message. Follow any corrections or cancellation here over the earlier requests.]');
    append(text, msg.images);
    // The combined message carries the lowest ceiling of what it brings,
    // so a raise before it reaches the agent still holds it (Codex's and
    // Gemini's fourth reviews).
    // Kept apart from the input's own, so a Stop saves Mike's words as his.
    const brought = saved.map((e) => rec.interruptedCeilings?.[String(e.seq)]).filter((c): c is PermissionMode => c !== undefined);
    if (brought.length) {
      const before = rt.turn?.mergedCeilings?.get(msg.turnId);
      const ceiling = brought.reduce<PermissionMode>((low, c) => lowerMode(low, ceilingMode(c)), before ?? 'full');
      if (rt.turn) (rt.turn.mergedCeilings ??= new Map()).set(msg.turnId, ceiling);
      this.noteTurnCeiling(st, ceiling);
    }
    if (rt.turn) {
      rt.turn.recoveredMessages = saved.map(e => e.seq);
      rt.turn.recoveryInput = msg.turnId;
      const seq = rt.turn.inputs?.get(msg.turnId);
      if (seq !== undefined) {
        const recoveries = rec.messageRecoveries ??= [];
        if (!recoveries.some(r => r.seq === seq)) recoveries.push({ seq, messages: [...rt.turn.recoveredMessages] });
        this.markDirty(st);
      }
    }
    return { id: msg.turnId, text: '[Earlier messages stopped before a reply. Answer them along with the latest message below.]\n\n' + parts.join('\n\n'), images };
  }

  // The input with only the thread's own pictures (ownPicture), at their
  // real paths. Each [Picture N] in the words follows its picture to its new
  // number, or says "[Picture N unavailable]" for one left out, as the
  // interrupted-messages merge does; a list that isn't one is none. The same
  // input back when nothing changed.
  ownInput<T extends { text: string; images: ImageRef[] }>(st: ThreadState, input: T): T {
    const refs: unknown[] = Array.isArray(input.images) ? input.images : [];
    const numbers: (number | undefined)[] = [];
    const images: ImageRef[] = [];
    for (const ref of refs) {
      const file = this.ownPicture(st, ref as ImageRef);
      if (file) images.push({ ...(ref as ImageRef), path: file });
      numbers.push(file ? images.length : undefined);
    }
    const same = Array.isArray(input.images) && images.length === refs.length && images.every((img, i) => img.path === (refs[i] as ImageRef).path);
    if (same) return input;
    if (images.length !== refs.length) this.log.warn('left out pictures that are not the thread\'s own', { threadId: st.rec.id, left: refs.length - images.length });
    const text = keepPictureMarkers(input.text, numbers.map(Boolean));
    return { ...input, text, images };
  }

  // A picture's real path if it's this thread's own, else undefined: a
  // regular file (not a link) directly in its media folder, where a sent
  // message's pictures are copied, or in a review's reply folder there,
  // where a review answer's are (runner/reviews.ts keepReplyImages).
  ownPicture(st: ThreadState, ref: ImageRef): string | undefined {
    if (!ref || typeof ref !== 'object' || typeof ref.path !== 'string') return undefined;
    try {
      const media = fs.realpathSync(this.store.mediaDir(st.rec.id));
      if (fs.lstatSync(ref.path).isSymbolicLink()) return undefined;
      const file = fs.realpathSync(ref.path);
      if (!fs.statSync(file).isFile()) return undefined;
      const dir = path.dirname(file);
      if (dir === media) return file;
      const reply = path.relative(media, dir).split(path.sep);
      return reply.length === 3 && reply[0] === 'reviews' && /^[A-Za-z0-9_-]{1,100}$/.test(reply[1]) && reply[2] === 'reply' ? file : undefined;
    } catch {
      return undefined;
    }
  }

  // Takes back a queued message that hasn't started: the runner's own,
  // gone stale before its turn came (fix-update.ts). Whether it was there.
  unqueue(threadId: string, turnId: string): boolean {
    const st = this.threads.get(threadId);
    const i = st?.rec.queue.findIndex((q) => q.turnId === turnId) ?? -1;
    if (!st || i < 0) return false;
    const removed = st.rec.queue[i];
    if (removed.waitForRoom) this.emit(st, { type: 'system.note', text: 'Removed the scheduled prompt from the queue.', supersededReminder: turnId });
    st.rec.queue.splice(i, 1);
    if (st.rec.queue.length === 0) {
      st.rt.queueRetry?.cancel();
      st.rt.queueRetry = undefined;
    }
    this.markDirty(st);
    if (removed.waitForRoom) this.releaseDeferredQueue(st);
    if (!st.rt.turn && st.rec.queue.length === 0 && st.rec.pendingReview?.every((w) => w.done)) this.reconcilePendingReview(st);
    return true;
  }

  // Takes back a deleted schedule's messages still waiting for the thread,
  // each with a receipt so a retry or an old runner doesn't send it again.
  // A thread busy in a long turn otherwise got every tick's copy after
  // delete_schedule said Deleted (ae88bd2c, 20 Nov). How many it dropped.
  dropScheduled(threadId: string, scheduleId: string): number {
    // Remembered first, so a receipt that fails now is dropped again before
    // its turn would start (wasScheduleDeleted), on a draining runner too,
    // whose own scheduler has stopped.
    this.droppedSchedules.add(scheduleId);
    const st = this.threads.get(threadId);
    if (!st || st.rt.deleted) return 0;
    const gone = st.rec.queue.filter((q) => isReminder(q) && q.scheduleId === scheduleId);
    if (!gone.length) return 0;
    // Each receipt is on disk before its message leaves the queue: one that
    // can't be written (disk full) leaves the rest queued, and the error
    // goes to the caller.
    const receipted = new Set<QueuedSend>();
    try {
      for (const q of gone) {
        // One already receipted or started (put back after a failed start)
        // needs no second note.
        const known = this.scheduledMessage(st, q.turnId, q.scheduledSince ?? 0);
        if (!known?.superseded && !known?.started) this.emit(st, { type: 'system.note', text: DELETED_REMINDER, supersededReminder: q.turnId }, st.rt.turn?.turnId);
        receipted.add(q);
      }
    } finally {
      if (receipted.size) {
        st.rec.queue = st.rec.queue.filter((q) => !receipted.has(q));
        if (st.rec.queue.length === 0) {
          st.rt.queueRetry?.cancel();
          st.rt.queueRetry = undefined;
        }
        this.markDirty(st);
        if ([...receipted].some(q => q.waitForRoom)) this.releaseDeferredQueue(st);
      }
    }
    return receipted.size;
  }

  dropDeferredSchedule(scheduleId: string): void {
    this.droppedSchedules.add(scheduleId);
    for (const { rec } of this.threads.values()) {
      if (!rec.queue.some(q => q.waitForRoom && q.scheduleId === scheduleId)) continue;
      try {
        this.dropScheduled(rec.id, scheduleId);
      } catch (e) {
        this.log.warn("could not drop a deleted schedule's queued messages", { scheduleId, threadId: rec.id, error: String(e) });
      }
    }
  }

  private releaseDeferredQueue(st: ThreadState): void {
    if (st.rec.queue.some(q => q.waitForRoom)) return;
    if (st.rec.waitingForRoom) {
      delete st.rec.waitingForRoom;
      this.markDirty(st);
      this.armRoomTimer();
    }
    if (this.bucket(st.rec) === 'inbox') this.kickQueue(st);
  }

  activeScheduledThread(scheduleId: string): string | undefined {
    let latest: ThreadRecord | undefined;
    for (const st of this.threads.values()) {
      const { rec, rt } = st;
      if (rt.deleted || rec.schedule?.id !== scheduleId) continue;
      if (!rec.archivedAt && rec.queue.some(q => q.waitForRoom && q.scheduleId === scheduleId)) return rec.id;
      if (!latest || rec.createdAt >= latest.createdAt) latest = rec;
    }
    return latest && !latest.archivedAt && (latest.status === 'starting' || latest.status === 'running' || latest.status === 'waiting') ? latest.id : undefined;
  }

  // A saved user message must be answered before automatic redelivery.
  // This queue remains durable while its idle CLI may be released.
  queueHeld(st: ThreadState): boolean {
    return Boolean(st.rec.interruptedMessages?.length && st.rec.queue.length && st.rec.queue.every(isAutomaticInput));
  }

  // Starts the next queued message if nothing is running. Returns true if
  // one started. One that can't be written (disk full) stays at the front.
  kickQueue(st: ThreadState): boolean {
    if (this.stopping || st.rt.editing || movingFreezes(st.rt.moving) || st.rt.holds?.size) return false;
    try {
      this.prepareQueue(st);
    } catch (e) {
      // Keep the queue intact and let other threads' wake/idle handling
      // continue even when a receipt cannot be saved (e.g. a full disk).
      if (!st.rt.queueFailed) this.log.error('could not prepare queued messages', { threadId: st.rec.id, error: String(e) });
      st.rt.queueFailed = true;
      this.markDirty(st);
      this.retryQueueSoon(st);
      return false;
    }
    if (st.rt.turn) return false;
    if (st.rec.queue.length === 0) {
      // Idle with nothing queued: a network carry-on the wait still carries
      // that never started a turn here went some way that ran none (held
      // back, dropped, an edit clearing the queue), so the wait ends
      // (net-wait.ts, withheld). One whose turn ran is that turn's to end,
      // as it lost the line again or not.
      const carrying = st.rec.netCarryOn?.turnId;
      if (carrying && carrying !== st.rt.netStartedTurn) this.netWait(st, { kind: 'withheld', turnId: carrying });
      return false;
    }
    const deferred = st.rec.queue[0].waitForRoom;
    if (deferred === 'message' || (deferred && st.rec.waitingForRoom)) return false;
    // A draining runner hands a thread over with its queue rather than
    // start another turn on the old release; the primary starts it. Not if
    // background work is holding the thread here: that can be half an hour
    // for a shell and hours for a subagent, with the message sitting unread
    // and its card still open (Mike's "Done" on 1 Nov waited behind a
    // 20-minute watcher). Its CLI is alive, so it answers now, and the
    // thread moves across once the turn and the work are over.
    const d = this.draining;
    if (d && (st.rt.tasks.length === 0 || d.going.has(st.rec.id))) {
      this.queueHandoverCheck();
      return false;
    }
    // A saved user cancellation must be read before automatic work resumes.
    if (isAutomaticInput(st.rec.queue[0]) && st.rec.interruptedMessages?.length) return false;
    // A queued silent-wake nudge is stale if an approval or new background work
    // opened before it dispatched (for example during an async folder pre-look).
    if (isSilentWakeNudge(st.rec.queue[0]) && (st.rt.approvals.size > 0 || st.rt.tasks.length > 0 || st.rt.wakeTimer || st.rec.subagents?.some((a) => a.status === 'running'))) {
      st.rec.queue.shift();
      if (st.rt.silentWakeNudges) {
        const left = Math.max(0, st.rt.silentWakeNudges - 1);
        st.rt.silentWakeNudges = left || undefined;
      }
      this.markDirty(st);
      return this.kickQueue(st);
    }
    // Onto the live CLI: first a look at the folder's Claude Code settings,
    // on the trust worker, with no turn open meanwhile. It comes back here.
    let live: LiveLook | undefined;
    if (this.needsPreLook(st)) {
      const pre = st.rt.preLook;
      if (pre && !pre.looks && pre.failed === undefined) return false;
      st.rt.preLook = undefined;
      // One taken for another message (that one was taken off the queue),
      // folder or kind of thread looks again, failed or not.
      if (!pre || !this.preLookFits(st, pre) || (pre.looks && !looksCover(pre.looks, st.rec, false))) {
        this.startPreLook(st);
        return false;
      }
      live = pre.failed !== undefined ? { failed: pre.failed } : pre.looks;
    }
    const next = st.rec.queue.shift()!;
    this.markDirty(st);
    if (isReviewReminder(next)) {
      // A folder check may have delayed this past a move or a change of
      // access. Settle the original reply instead of silently losing it.
      const { rec } = st;
      const first = rec.reviewReminder;
      const parent = rec.reviewOf ? this.threads.get(rec.reviewOf) : undefined;
      if (!first || rec.reviewHeldForMike || !this.reviewUntouched(st)) return this.kickQueue(st);
      if (first.cwd !== rec.cwd || (parent && parent.rec.cwd !== first.cwd) || !this.underCeiling(st, next.ceiling) || this.outsideOnCodex(st, next)) {
        if (!this.underCeiling(st, next.ceiling)) rec.reviewHeldForMike = true;
        this.markFinished(st, first.reply, first.outside);
        return this.kickQueue(st);
      }
    }
    // Raised since it was queued above what wrote it (runner/ceiling.ts):
    // held back, and the next one looked at instead.
    if (next.waitForRoom) {
      // Early releases saved these prompts with Full and never captured their
      // starting authority. Keep them at Ask when that snapshot is absent.
      next.ceiling = lowerMode(ceilingMode(next.ceiling), ceilingMode(st.rec.scheduleStartCeiling));
    } else if (next.ceiling === undefined) {
      const legacy = this.legacyCeiling(next);
      if (legacy !== undefined) next.ceiling = legacy;
    }
    try {
      if (!this.underCeiling(st, next.ceiling)) {
        this.withholdMessage(st, next);
        return this.kickQueue(st);
      }
      if (this.outsideOnCodex(st, next)) {
        this.holdForOwner(st, next);
        return this.kickQueue(st);
      }
      this.startTurn(st, next, live);
      return true;
    } catch (e) {
      st.rec.queue.unshift(next);
      // Report once per outage, not on every periodic retry (this reaches Sentry).
      if (!st.rt.queueNoticed) {
        st.rt.queueNoticed = true;
        this.log.error('could not start a queued message', { threadId: st.rec.id, error: String(e) });
        this.notice('error', `Couldn't start a message in "${st.rec.title}": ${(e as Error).message}. It's kept, and goes by itself once it can.`);
      }
      st.rt.queueFailed = true;
      this.markDirty(st);
      this.retryQueueSoon(st);
      return false;
    }
  }

  private retryQueueSoon(st: ThreadState): void {
    if (st.rt.queueRetry || this.stopping) return;
    st.rt.queueRetry = this.clock.setTimeout(() => {
      st.rt.queueRetry = undefined;
      if (this.stopping || st.rt.deleted || st.rt.turn) return;
      // A snoozed or archived thread keeps its queue until it comes back.
      if (this.bucket(st.rec) === 'inbox') this.kickQueue(st);
    }, SAVE_RETRY_MS);
  }

  // A schedule's ceiling (set by main.ts from the scheduler), for a reminder
  // queued before ceilings (runner/ceiling.ts, legacyCeiling).
  scheduleCeiling?: (scheduleId: string) => PermissionMode | undefined;

  // The saved mode of a thread a draining runner still has (set by main.ts
  // from the peers), for a thread it asks to have started here
  // (runner/new-threads.ts checkCreator).
  modeElsewhere?: (threadId: string) => PermissionMode | undefined;

  // Whether this runner's own email watcher is looking for new emails and
  // messages (set by main.ts from it: MailWatch.watching).
  mailWatching?: () => boolean;
  // Has it look soon, for the emails of mailToSortAgain.
  ringMail?: () => void;
  // Whether a thread's folder is marked private, or was (set by main.ts from
  // FolderPrivacy, which knows worktrees, links and moves).
  threadPrivate?: (rec: ThreadRecord) => boolean;
  // The same as last said on the summaries (runner/mail.ts, noteMailWatching).
  mailWatched = false;

  // Follow-ups being started now, by thread, row and words: a second tap
  // while the first is still going gets the same thread.
  followUpsGoing = new Map<string, Promise<{ thread: ThreadSummary }>>();

  // Whether a schedule has been deleted (set by main.ts from the scheduler).
  // Its reminders still queued are dropped before any turn starts, however
  // they got here: a handover adopting a queue, a retry after a lost reply,
  // a receipt that couldn't be written the first time (ae88bd2c, 20 Nov).
  scheduleDeleted?: (scheduleId: string) => boolean;
  private droppedSchedules = new Set<string>();
  private wasScheduleDeleted(scheduleId: string): boolean {
    return this.droppedSchedules.has(scheduleId) || Boolean(this.scheduleDeleted?.(scheduleId));
  }

  // Repair queues saved by older releases as well as direct queued sends.
  // Keep ordinary messages in order ahead of reminders, and only the latest
  // reminder for each schedule. Write receipts before removing anything:
  // an old runner can have sent the slot without its primary hearing back.
  prepareQueue(st: ThreadState): void {
    const queue = st.rec.queue;
    const receipted = new Set(queue.filter(q => isReminder(q) && this.scheduledDelivery(st, q.turnId, q.scheduledSince ?? 0)?.superseded));
    const seen = new Set<string>();
    const seenText = new Set<string>();
    const superseded = new Set<QueuedSend>();
    const deleted = new Set(queue.filter(q => isReminder(q) && !receipted.has(q) && q.scheduleId && this.wasScheduleDeleted(q.scheduleId)));
    for (let i = queue.length - 1; i >= 0; i--) {
      const q = queue[i];
      // Check output may contain new items already removed from the check's
      // storage when it was sent. Old queues have no separate check flag,
      // so preserve every reminder bearing the standard output suffix.
      if (receipted.has(q) || deleted.has(q) || !isReminder(q) || !q.scheduleId || typeof q.text !== 'string') continue;
      // A check that keeps printing the same thing while the thread is busy
      // queued one copy per tick, each delivered as its own turn (ae88bd2c,
      // 20 Nov): the same words twice say nothing new, so the newest stays.
      if (q.preserveSchedule ?? hasCheckOutput(q.text)) {
        const same = `${q.scheduleId}\n${sameOwnerSaid(q.text)}`;
        if (seenText.has(same)) superseded.add(q);
        seenText.add(same);
        continue;
      }
      if (seen.has(q.scheduleId)) superseded.add(q);
      seen.add(q.scheduleId);
    }
    for (const q of superseded) {
      if (!this.scheduledMessage(st, q.turnId, q.scheduledSince ?? 0)?.started) {
        this.emit(st, { type: 'system.note', text: SUPERSEDED_REMINDER, supersededReminder: q.turnId }, st.rt.turn?.turnId);
      }
    }
    for (const q of deleted) {
      if (!this.scheduledMessage(st, q.turnId, q.scheduledSince ?? 0)?.started) {
        this.emit(st, { type: 'system.note', text: DELETED_REMINDER, supersededReminder: q.turnId }, st.rt.turn?.turnId);
      }
    }
    const scheduled = queue.filter(q => isAutomaticInput(q) && !superseded.has(q) && !receipted.has(q) && !deleted.has(q));
    const ordered = [
      ...scheduled.filter(q => q.waitForRoom),
      ...queue.filter(q => !isAutomaticInput(q)),
      ...scheduled.filter(q => !q.waitForRoom),
    ];
    if (ordered.length === queue.length && ordered.every((q, i) => q === queue[i])) return;
    st.rec.queue = ordered;
    if (st.rec.waitingForRoom && queue.some(q => q.waitForRoom) && !ordered.some(q => q.waitForRoom)) {
      delete st.rec.waitingForRoom;
      this.armRoomTimer();
    }
    this.markDirty(st);
  }

  // ------------------------------------------------------ editing a message

  // ---------------------------------------------------------- design reviews

  // ---------------------------------------------------------------- events

  emit(st: ThreadState, body: EventBody, turnId?: string): PersistedEvent {
    if (st.rt.deleted || this.drainLost()) throw new Error('The thread was deleted.');
    this.flushDeltas(st);
    const log = this.store.log(st.rec.id);
    const event = { seq: log.lastSeq + 1, ts: this.isoNow(), threadId: st.rec.id, ...(turnId ? { turnId } : {}), ...body } as PersistedEvent;
    log.append(event);
    st.rec.lastSeq = event.seq;
    st.rec.updatedAt = event.ts;
    if (body.type === 'user.message') {
      // A rule card's words as the plain text they stand for (they hold
      // Markdown's characters escaped, which the sidebar would show and a
      // cut or the scrubbing on the way to the backend would read wrong).
      const ruleWords = (body.answers ?? []).filter((a) => st.rec.ruleAsks?.items.some((h) => sameAsk(h, a.action)));
      const asked = askedLine(ruleWords.length ? { ...body, text: ruleWords.reduce((text, a) => text.split(a.action).join(unliteral(a.action)), body.text) } : body, st.rec.reviews);
      if (asked) st.rec.asked = asked;
    }
    // Same-link matching (cross-thread.ts): a message typed or sent by a
    // thread counts 2, a schedule's or the runner's 1, like an agent's reply,
    // which counts once a turn however often it names the link.
    if (body.type === 'user.message') {
      st.rt.typedLinks = body.text.includes('://') ? linkKeys(body.text) : undefined;
      st.rt.typedText = body.origin === 'runner' || body.origin === 'schedule' || body.notOwner || sentByAgent(body.text) ? undefined : topicText(body.text);
    }
    if ((body.type === 'user.message' || (body.type === 'assistant.text' && !body.summary)) && body.text.includes('://') && !st.rec.schedule && this.crossThreadOn?.()) {
      const byMessage = body.type === 'user.message' && body.origin !== 'schedule' && body.origin !== 'runner';
      const seen = body.type === 'assistant.text' && st.rt.turn ? (st.rt.turn.linksTallied ??= new Set()) : undefined;
      const links = tallyLinks(st.rec.links, body.text, byMessage ? LINK_BY_MESSAGE : 1, seen);
      if (links) st.rec.links = links;
    }
    this.markDirty(st);
    this.ciRunsEvent(st, body);
    this.prWatchEvent(st, body);
    this.notify({ method: 'thread.event', params: { threadId: st.rec.id, event } });
    return event;
  }

  addDelta(st: ThreadState, d: DeltaBody): void {
    const { rt } = st;
    if (d.type !== 'tool.output.delta') {
      const type = d.type === 'assistant.text.delta' ? 'assistant.text' : 'reasoning';
      const item = rt.inProgress.get(d.itemId) ?? { itemId: d.itemId, type, text: '' };
      item.text += d.text;
      rt.inProgress.set(d.itemId, item);
    }
    const pending = rt.pendingDeltas.get(d.itemId);
    if (pending) pending.text += d.text;
    else rt.pendingDeltas.set(d.itemId, { type: d.type, text: d.text });
    if (rt.deltaTimer) return;
    const since = rt.deltaSentAt === undefined ? Infinity : this.clock.now() - rt.deltaSentAt;
    if (since >= DELTA_INTERVAL_MS || since < 0) return this.flushDeltas(st);
    rt.deltaTimer = this.clock.setTimeout(() => {
      rt.deltaTimer = undefined;
      this.flushDeltas(st);
    }, DELTA_INTERVAL_MS - since);
  }

  // Sends coalesced deltas. Transient events carry the seq of the last
  // persisted event and don't consume a number.
  flushDeltas(st: ThreadState): void {
    const { rt, rec } = st;
    rt.deltaTimer?.cancel();
    rt.deltaTimer = undefined;
    if (rt.pendingDeltas.size === 0) return;
    const seq = this.store.log(rec.id).lastSeq;
    const ts = this.isoNow();
    // Taken before they go: a listener that came back in here (addDelta
    // sends at once now) would send them again.
    const pending = [...rt.pendingDeltas];
    rt.pendingDeltas.clear();
    rt.deltaSentAt = this.clock.now();
    for (const [itemId, d] of pending) {
      const event = { seq, ts, threadId: rec.id, ...(rt.turn ? { turnId: rt.turn.turnId } : {}), type: d.type, itemId, text: d.text } as AnyEvent;
      this.notify({ method: 'thread.event', params: { threadId: rec.id, event } });
    }
  }

  // --------------------------------------------------------------- helpers

  // A sub-agent started or changed (AdapterOutput 'subagent').
  updateSubagent(st: ThreadState, u: SubagentUpdate): void {
    const { rec } = st;
    const list = (rec.subagents ??= []);
    let a = list.find((x) => x.id === u.id);
    if (!a) {
      // An update for one the list doesn't have (a resumed CLI reporting a
      // sub-agent from before) still gets a row.
      a = { id: u.id, description: '', status: 'running', background: false, startedAt: this.isoNow(), accountId: rec.accountId, cwd: rec.cwd };
      if (rec.nativeSessionId) a.sessionId = rec.nativeSessionId;
      list.push(a);
      // Keep the newest SUBAGENTS_KEPT, dropping finished ones first.
      while (list.length > SUBAGENTS_KEPT) {
        const i = list.findIndex((x) => x.status !== 'running');
        list.splice(i >= 0 ? i : 0, 1);
      }
    }
    if (u.itemId) a.itemId = u.itemId;
    if (u.parentId) a.parentId = u.parentId;
    if (u.description) a.description = u.description;
    if (u.agentType) a.agentType = u.agentType;
    if (u.model) a.model = u.model;
    if (u.background) a.background = true;
    if (u.toolUses !== undefined) a.toolUses = u.toolUses;
    if (u.summary) a.summary = u.summary;
    if (u.status) {
      if (u.status !== 'running' && a.status === 'running') a.endedAt = this.isoNow();
      else if (u.status === 'running' && a.status !== 'running') {
        delete a.endedAt;
        if (!u.summary) delete a.summary;
      }
      a.status = u.status;
    }
    if (a.status !== 'running') delete a.activity;
    else if (u.activity) a.activity = u.activity;
    this.markDirty(st);
  }

  // Marks running sub-agents stopped when their CLI or the runner goes away.
  stopSubagents(st: ThreadState): void {
    let any = false;
    for (const a of st.rec.subagents ?? []) {
      if (a.status !== 'running') continue;
      a.status = 'stopped';
      a.endedAt = this.isoNow();
      delete a.activity;
      any = true;
    }
    if (any) this.markDirty(st);
  }

  markDirty(st: ThreadState): void {
    if (st.rt.deleted || this.draining?.abandoned === true) return;
    st.rt.saveRetry = false;
    this.dirty.add(st.rec.id);
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    this.defer(() => this.flush());
  }

  // Schedules a thread.updated summary without rewriting thread.json: for
  // runtime-only state (live patch results, schedule wait state) that isn't
  // persisted in ThreadRecord.
  markSummaryDirty(st: ThreadState): void {
    if (st.rt.deleted || this.draining?.abandoned === true) return;
    this.summaryDirty.add(st.rec.id);
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    this.defer(() => this.flush());
  }

  // Saves changed thread.json files and sends thread.updated for them.
  // One that fails stays dirty and is tried again in a moment, rather than
  // waiting for the thread's next change (THREADBEAR-9: a new runner's
  // start once swept away a draining runner's temp file mid-save).
  flush(): void {
    this.flushScheduled = false;
    this.saveRetryTimer?.cancel();
    this.saveRetryTimer = undefined;
    if (this.drainLost()) {
      this.dirty.clear();
      this.summaryDirty.clear();
      return;
    }
    const saveIds = new Set(this.dirty);
    const summaryIds = new Set(this.summaryDirty);
    const ids = [...new Set([...this.dirty, ...this.summaryDirty])];
    this.dirty.clear();
    this.summaryDirty.clear();
    let failed = false;
    for (const id of ids) {
      const st = this.threads.get(id);
      if (!st || st.rt.deleted) continue;
      if (saveIds.has(id)) {
        const retry = st.rt.saveRetry;
        try {
          this.store.save(st.rec);
          st.rt.saveFailed = false;
          st.rt.saveRetry = false;
        } catch (e) {
          this.dirty.add(id);
          failed = true;
          st.rt.saveRetry = true;
          // Said once until it saves, as it reaches Sentry.
          if (!st.rt.saveFailed) this.log.error('could not save thread', { threadId: id, error: String(e) });
          st.rt.saveFailed = true;
          // A retry with nothing new: the app already has this summary.
          if (retry && !summaryIds.has(id)) continue;
        }
      }
      // One thread whose summary can't be made (a record another runner
      // wrote wrong) doesn't stop the others' saves and news.
      let thread: ThreadSummary;
      try {
        thread = this.summary(st);
      } catch (e) {
        this.log.error("couldn't make a thread's summary", { threadId: id, error: String(e) });
        continue;
      }
      this.notify({ method: 'thread.updated', params: { thread } });
    }
    if (failed && !this.stopping) this.saveRetryTimer = this.clock.setTimeout(() => this.flush(), SAVE_RETRY_MS);
    // Summaries just changed, so the Inbox may have emptied (inbox-empty.ts).
    this.checkInboxEmpty();
  }

  getCardState(rec: ThreadRecord) {
    const card = rec.needs?.seq === rec.lastTurnCompletedSeq ? rec.needs : undefined;
    const asks = card?.asks;
    // Every ask settled elsewhere (a rule approved or dismissed in
    // Librarian): nothing is left on it for him.
    const cleared = Boolean(asks?.length && asks.every((_, i) => card!.resolved?.includes(i)));
    return { card, asks, cleared };
  }

  summary(st: ThreadState, opts?: { loadPatches?: boolean }): ThreadSummary {
    const { rec, rt } = st;
    const running = rec.status === 'running' || rec.status === 'starting';
    const background = this.background(st);
    // Not finished yet, as far as Mike's concerned: no dot, notification or
    // phone push until they're done and the agent has had its say on them.
    // Asks the agent said wait for its shell jobs count them too.
    const afterJobs = this.asksHeld(st);
    const { card, asks, cleared } = this.getCardState(rec);
    const unfinished = running || this.awaitingShells(st, Boolean(card)) || agentsStillWorking(background, afterJobs);
    const pendingReviews = rec.reviews?.filter((review) => review.status === 'pending');
    const s: ThreadSummary = {
      id: rec.id,
      title: rec.title,
      cwd: rec.cwd,
      accountId: rec.accountId,
      provider: rec.provider,
      // What its agent works on: held to Auto while outside content holds it
      // back (runner/outside.ts); the record keeps Mike's pick.
      permissionMode: this.modeOf(rec),
      ...(rec.outside ? { outside: { ...rec.outside, ...(rec.permissionMode !== this.modeOf(rec) ? { savedMode: rec.permissionMode } : {}) } } : {}),
      ...(rec.outsideAt !== undefined ? { outsideAt: rec.outsideAt } : {}),
      status: rec.status,
      live: Boolean(rt.session),
      // A finished turn that said it needs nothing isn't waiting on Mike
      // (docs/protocol/needs-you.md, "Needs you"). A pending design review only
      // counts once the turn ends: show_options doesn't block, and Mike
      // didn't want a "Needs you" (or a phone push) mid-turn.
      needsYou: rec.cloudStart?.step === 'github' || rec.cloudStart?.step === 'failed' || (!unfinished && Boolean(pendingReviews?.length)) || rec.status === 'waiting' || Boolean(rec.forceUnread) || this.quietWakeShows(rec) || (!unfinished && rec.lastTurnCompletedSeq > rec.lastSeenSeq && !cleared && !this.saidNothing(rec)),
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
      lastActivityAt: rec.lastActivityAt,
      preview: rec.preview,
      lastSeq: rec.lastSeq,
      lastSeenSeq: rec.lastSeenSeq,
    };
    if (rt.turn) s.turnStartedAt = new Date(rt.turn.startedAt).toISOString();
    if (rec.poolId) s.poolId = rec.poolId;
    if (rec.keptPoolId) s.keptPoolId = rec.keptPoolId;
    if (rec.waitingForRoom) s.waitingForRoom = { ...rec.waitingForRoom };
    if (rec.carryOnAtReset === false) s.carryOnAtReset = false;
    if (rec.waitingForNetwork) s.waitingForNetwork = { since: rec.waitingForNetwork.since };
    if (rec.cloudStart) s.cloudStart = { step: rec.cloudStart.step, ...(rec.cloudStart.message ? { message: rec.cloudStart.message } : {}), ...(rec.cloudStart.repo ? { repo: rec.cloudStart.repo } : {}) };
    const council = rec.archivedAt ? undefined : councilProgress(rec.council);
    if (council) s.council = council;
    if (card) {
      s.needs = cleared ? 'nothing' : card.needs;
      if (afterJobs && !cleared) s.asksAfterJobs = true;
      if (asks && !cleared) {
        const ticked = new Set([...(card.ticked ?? []), ...(card.resolved ?? [])]);
        s.asks = asks.map((a, i) => (ticked.has(i) ? { ...a, ticked: true as const } : a));
        s.asksSeq = card.seq;
      }
    }
    if (pendingReviews?.length) s.pendingReviews = pendingReviews.length;
    if (rec.model) s.model = rec.model;
    if (rec.effort) s.effort = rec.effort;
    if (rec.modelInUse) s.modelInUse = rec.modelInUse;
    if (rec.effortInUse) s.effortInUse = rec.effortInUse;
    if (rec.snoozedUntil) s.snoozedUntil = rec.snoozedUntil;
    if (rec.snoozedUntilRestart) s.snoozedUntilRestart = true;
    if (rec.snoozedUntilRestart && rec.untilRelease) s.snoozedUntilRelease = true;
    if (rec.wakeOnEmptyInbox && rec.snoozedUntil) s.wakeOnEmptyInbox = true;
    if (rec.wakeWhen && rec.snoozedUntil) {
      // `agent`: the thread's own agent set it (WakeWhen.by), not Mike.
      const { by, ...wakeWhen } = rec.wakeWhen;
      s.wakeWhen = { ...wakeWhen, ...(this.mailWatched && !rec.archivedAt && this.mailShown(st) ? { watched: true as const } : {}), ...(by === 'agent' ? { agent: true as const } : {}) };
    }
    if (rec.keepWait && !rec.snoozedUntil && !rec.archivedAt) s.keepWaiting = { id: rec.keepWait.id, from: rec.keepWait.from, ...(rec.keepWait.app ? { app: rec.keepWait.app } : {}) };
    if (rec.waitingOn && rec.snoozedUntil) s.waitingOn = rec.waitingOn.map((w) => ({ threadId: w.threadId, title: w.title, ...(w.until ? { until: w.until } : {}), ...(w.done ? { done: true as const } : {}) }));
    // Only while something still listens for the restart: one archived when
    // it came isn't told, and its watch is spent (Codex's review, 19 Nov).
    if (rec.hibernatedForApp && rec.snoozedUntil && this.awaitingAppRestart?.(rec.id)) s.awaitingAppRestart = true;
    if (rec.waitingOnRuns && rec.snoozedUntil) s.awaitingRuns = true;
    const work = rec.archivedAt ? undefined : this.workWatched(rec.id);
    if (work) s.waitingForWork = work;
    rt.workKey = workKeyOf(work);
    // Any thread waiting on the app, hibernating or not: the Updates panel
    // lists them with whether the build on its way has their commit.
    const appWant = rec.archivedAt ? undefined : this.appRestartWant?.(rec.id);
    if (appWant) s.awaitingApp = appWant;
    if (rec.woke && (rec.forceUnread || this.quietWakeShows(rec))) s.woke = { ...rec.woke };
    if (rec.archivedAt) {
      s.archivedAt = rec.archivedAt;
      // Archived before who did it was kept: nobody can say.
      if (rec.archivedBy) s.archivedBy = rec.archivedBy;
      if (rec.archiveVerdict) s.archiveVerdict = rec.archiveVerdict;
      if (rec.quietlyArchived && rec.archivedBy === 'threadbear') s.quietlyArchived = { at: rec.quietlyArchived.at, why: rec.quietlyArchived.why };
    }
    if (rec.starredAt) s.starredAt = rec.starredAt;
    if (rec.nativeSessionId && rec.sessionUsed) s.nativeSessionId = rec.nativeSessionId;
    if (rec.contextTokens !== undefined) s.contextTokens = rec.contextTokens;
    if (rec.sample) s.sample = true;
    if (rec.contextWindow !== undefined) s.contextWindow = rec.contextWindow;
    if (rec.costUsd !== undefined) s.costUsd = rec.costUsd;
    // Untouched archived threads don't kick off folder patch reads when listed
    // (there can be thousands in the den): opening one (get / threads.subscribe)
    // loads rt.patches, and once loaded patchSet() handles refreshes as usual.
    const set = (opts?.loadPatches ?? (!rec.archivedAt || Boolean(rt.patches))) ? this.patchSet(st) : EMPTY_PATCH_SET;
    const actions = this.actionsOf(st, set);
    const builtins = [...(this.worktreeAction(rec) ? ['worktree'] : []), ...(actions.some((a) => a.patch === COUNCIL_PATCH) ? [COUNCIL_PATCH] : [])];
    const patches = builtins.length ? [...set.patches, ...builtins.map((id) => ({ id, source: 'builtin' as const }))] : set.patches;
    if (set.panels.length) s.panels = withThreadId(set.panels, rec.id);
    if (actions.length) s.actions = actions;
    if (set.hooks.length) s.hooks = set.hooks;
    if (patches.length) s.patches = patches;
    if (background.length) s.background = background;
    if (rec.subagents?.length) s.subagents = rec.subagents.map(publicSubagent);
    const projects = this.projects?.threadProjects(rec);
    if (projects) s.projects = projects;
    if (rec.highlightsAt) s.highlightsAt = rec.highlightsAt;
    if (rec.worktree && !rec.worktree.removedAt) {
      s.worktree = { branch: rec.worktree.branch, mainCheckout: rec.worktree.mainCheckout, path: rec.worktree.path };
    }
    if (rec.schedule) s.schedule = { ...rec.schedule };
    if (rec.startedBy) s.startedBy = { ...rec.startedBy };
    if (rec.detached) s.detached = true;
    if (rec.asked) s.asked = rec.asked;
    if (rec.keywords) s.keywords = rec.keywords;
    if (rec.panelRequest && !this.opensCommand(st, rec.panelRequest.panel)) s.panelRequest = { ...rec.panelRequest };
    // A record from 28 Oct may say "people" (sharing with specific people,
    // since dropped): that's not shared.
    if (rec.share) s.share = { access: rec.share.access === 'link' ? 'link' : 'off', slug: rec.share.slug, updatedAt: rec.share.updatedAt };
    // Only for the card it was checked for: a new turn's card waits for its own.
    if (rec.looseEnds && this.looseEndsCard(st) === rec.looseEnds.seq) s.looseEnds = { seq: rec.looseEnds.seq, ends: rec.looseEnds.ends.map((e) => ({ ...e })), at: rec.looseEnds.at };
    if (rt.moving) s.moving = { ...rt.moving };
    // What it's waiting on, worked out once here for every app
    // (docs/protocol/needs-you.md, "Wait state").
    const state = this.waitState(st, s);
    // Info, not a warning (which reaches Sentry): summaries are made a batch
    // at a time, so a quick turn can skip a step the table lists.
    if (rt.waitState && !waitMoveAllowed(rt.waitState, state)) this.log.info('wait state moved where the table has no move', { threadId: rec.id, from: rt.waitState, to: state });
    // Under Hibernating for a schedule, or back out when it's gone: said
    // in the thread, as nothing else there would (place-notes.ts). Not on
    // the first summary after a start, which has no state to move from.
    if (rt.waitState && rt.waitState !== state && (state === 'scheduled' || (rt.waitState === 'scheduled' && (state === 'done' || state === 'needsYou')))) {
      queueMicrotask(() => this.sayScheduled(st, state === 'scheduled'));
    }
    // Not kept until the schedules are in (main.ts sets schedulesFor just
    // after the threads load): a summary made before then has a scheduled
    // thread as done, so the next one would say it moved under Hibernating,
    // once per restart (Earshot thread, 24 Nov 2026: four lines in a row,
    // one per self-update).
    if (this.schedulesFor) rt.waitState = state;
    s.waitState = state;
    return s;
  }

  // ------------------------------------------------------------ highlights

  // ------------------------------------------------------- showing panels

  // Whether anyone with the link can read the thread on the website
  // (docs/protocol/runners.md, "Sharing"). The mirror carries it to Convex, which
  // serves the link. The slug stays when sharing goes off, so sharing
  // again brings the same link back, as a doc's sharing does; newLink
  // makes a fresh one, which stops the old link for good.
  share(threadId: string, args: { access: ShareAccess; newLink?: boolean }): { thread: ThreadSummary } {
    const st = this.mustGet(threadId);
    if (args.access !== 'off' && args.access !== 'link') throw new RpcError(ErrorCode.badParams, 'access is "off" or "link"');
    const slug = !st.rec.share || args.newLink ? crypto.randomBytes(16).toString('base64url') : st.rec.share.slug;
    st.rec.share = { access: args.access, slug, updatedAt: this.isoNow() };
    this.markDirty(st);
    return { thread: this.summary(st) };
  }


  // A thread by full id or unique prefix, for titles; undefined if unclear.
  findThread(q: string): ThreadSummary | undefined {
    const exact = this.threads.get(q);
    if (exact) return this.summary(exact);
    const hits = [...this.threads.values()].filter((t) => t.rec.id.startsWith(q));
    return hits.length === 1 ? this.summary(hits[0]) : undefined;
  }

  // The most access a thread's agent has now: its mode, or more while a
  // turn that started with (or was raised to) more is still running.
  // threadbear-mcp.ts, "Raising access", goes by it for messages.
  accessOf(threadId: string): PermissionMode {
    const { rec, rt } = this.mustGet(threadId);
    return moreAccess(rt.turn?.access, this.modeOf(rec));
  }

  // A mutation carries the caller's authority, or the access approved on
  // its card, to the final sink across a handover. Never from mirror data.
  private checkControlCeiling(threadId: string, ceiling?: PermissionMode): void {
    if (ceiling !== undefined && raises(this.accessOf(threadId), ceiling)) throw new RpcError(ErrorCode.notAllowed, 'This thread has more access now. Use update_thread or interrupt_thread to ask for this exact change.');
  }

  // Why a thread can't start, from the sandboxed-threads experiment taken
  // out on 16 Nov 2026, or undefined. One that ran shut in a container
  // (ThreadRecord.confined), or one in a folder runner.json's old
  // `sandbox` still names, would now run on the machine itself, which its
  // owner didn't choose: it waits for them to say so, by moving it or
  // taking the key out of runner.json.
  retiredSandbox(cwd: string, rec?: ThreadRecord): string | undefined {
    if (rec?.confined) return `This thread ran in a sandbox, which Threadbear no longer has, so it wasn't started. To run it on this machine, start a new thread in ${cwd}${this.inRetiredSandbox(cwd) ? " after taking `sandbox` out of runner.json" : ''}.`;
    if (this.inRetiredSandbox(cwd)) return `${cwd} is in a folder runner.json's \`sandbox\` names, and Threadbear no longer has a sandbox, so it wasn't started here. Take \`sandbox\` out of runner.json to run threads there on this machine.`;
    return undefined;
  }

  private inRetiredSandbox(cwd: string): boolean {
    const folders = this.cfg.retiredSandboxFolders;
    if (!folders?.length) return false;
    const real = (p: string) => {
      try {
        return fs.realpathSync(p);
      } catch {
        return path.resolve(p);
      }
    };
    const at = real(cwd);
    return folders.some((f) => {
      const rel = path.relative(real(f), at);
      return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
    });
  }

  mustGet(threadId: string): ThreadState {
    const st = typeof threadId === 'string' ? this.threads.get(threadId) : undefined;
    if (!st) {
      // Let go by this draining runner, which still answers on the runner's
      // port until its drain port is up (main.ts handOver), a few seconds:
      // the new runner has it in a moment. The Mac app tries again there on
      // these words (AppModel.turnedAwayByRestart); Mike saw "Thread not
      // found" picking an effort in that gap (7 Nov).
      if (this.draining?.gone.has(threadId)) throw new RpcError(ErrorCode.busy, 'The runner is handing over to a new one; try again in a moment.');
      throw new RpcError(ErrorCode.threadNotFound, `Thread not found: ${threadId}`);
    }
    return st;
  }

  // What a starting session is told about the thread's projects. Only a
  // fresh session: Claude Code keeps a resumed session's system prompt and
  // ignores an appended one, so a resume hears through projectNews.
  briefFor(rec: ThreadRecord, resume: boolean, rt?: Runtime): { instructions?: string } {
    if (resume) return {};
    const parts: string[] = [];
    // Mike's own standing instructions first: they're for everything.
    const standing = this.standingInstructions?.().trim() ?? '';
    if (standing) {
      rec.instructionsTold = instructionsHash(standing);
      parts.push(standingText(standing));
    } else if (rec.instructionsTold !== undefined) {
      // Not forgotten: a session id already in use goes back to the session
      // that held them (below, inUse). With none ever, nothing's written.
      rec.instructionsTold = INSTRUCTIONS_CLEARED;
    }
    if (this.projects) {
      rec.projectsTold = this.projects.briefIds(rec);
      const brief = this.projects.brief(rec);
      if (brief) parts.push(brief);
    }
    if (this.memoryBrief) {
      if (rt) rt.vaultBeforeFresh = { told: rec.vaultTold, views: rec.vaultViews, newsAt: rec.vaultNewsAt, inFlight: rec.vaultInFlight };
      const scope = this.vaultScope(rec);
      const vault = this.memoryBrief(rec, scope);
      // What this session has been given, for vaultNews: nothing when no
      // brief came, so a later one brings the whole of it.
      if (vault) rec.vaultTold = scope.projectIds;
      else delete rec.vaultTold;
      if (vault?.view) rec.vaultViews = [vault.view];
      else delete rec.vaultViews;
      delete rec.vaultNewsAt;
      delete rec.vaultInFlight;
      if (vault?.text) parts.push(vault.text);
    }
    // Where its worktree is and how its work gets to main.
    if (rec.worktree && !rec.worktree.removedAt) parts.push(worktreeInstructions(rec.worktree));
    return parts.length ? { instructions: parts.join('\n\n') } : {};
  }

  // Mike's standing instructions, when they've changed since the session
  // last heard them (or it never has): a resumed Claude session keeps its
  // first system prompt, so the change comes before his next message.
  instructionsNews(rec: ThreadRecord): string | undefined {
    if (!this.standingInstructions) return undefined;
    const standing = this.standingInstructions().trim();
    const before = rec.instructionsTold;
    if (!standing) {
      // Nothing written while it never held any: with the experiment off a
      // thread record doesn't change at all.
      if (before === undefined || before === INSTRUCTIONS_CLEARED) return undefined;
      rec.instructionsTold = INSTRUCTIONS_CLEARED;
      return 'Note from Threadbear: the user cleared their standing instructions; earlier ones no longer apply.';
    }
    const hash = instructionsHash(standing);
    if (before === hash) return undefined;
    rec.instructionsTold = hash;
    return `Note from Threadbear: the user's standing instructions${before === undefined || before === INSTRUCTIONS_CLEARED ? '' : ' have changed, and replace any earlier ones'}.\n\n${standingText(standing)}`;
  }

  // A press of one of the thread's reply buttons, for its agent. The Daily
  // brief, 8 Nov 2026: Mike pressed RSVP yes, then said go ahead in his
  // reply, and the agent, which hadn't seen the press, sent the same job
  // again with send_message. The line is made now, with what was sent, as
  // the button itself can be gone by the time it's told.
  notePress(rec: ThreadRecord, b: ReplyButton): void {
    if (!b.pressed) return;
    const brief = (b.send?.text ?? b.start?.text ?? '').replace(/\s+/g, ' ').trim();
    const where = b.send ? `messaged "${b.send.threadTitle}"` : 'started a thread';
    const line = `- "${b.title}" ${where} (${b.pressed.threadId.slice(0, 8)}): ${brief.length > 200 ? `${brief.slice(0, 200)}...` : brief}`;
    const list = (rec.presses ?? []).filter((p) => p.id !== b.id);
    list.push({ id: b.id, line });
    // Bounded: of the ones a completed turn heard, the last MAX_PRESS_NOTES
    // are kept for an edit or a fresh session. Untold and in-flight ones all
    // stay (Codex's third look); each is a press of a different button, and
    // a thread keeps at most MAX_BUTTONS.
    const settled = list.filter((p) => p.told && !p.told.inFlight);
    const pending = list.filter((p) => !p.told || p.told.inFlight);
    rec.presses = [...settled.slice(-MAX_PRESS_NOTES), ...pending.slice(-MAX_BUTTONS)];
  }

  pressNewsText(lines: string[]): string {
    const one = lines.length === 1;
    return `Note from Threadbear: the user pressed ${one ? 'this button' : 'these buttons'} in your reply, so ${one ? 'that job has' : 'those jobs have'} already been sent and ${one ? 'is' : 'are'} done or under way. Don't send ${one ? 'it' : 'them'} again; if the user now asks for something different from what a button sent, do only the difference.\n${lines.join('\n')}`;
  }

  // The presses its agent hasn't heard of, as a line to go before the
  // message being sent now, marked as told by that message.
  takePressNews(st: ThreadState): string | undefined {
    const untold = st.rec.presses?.filter((p) => !p.told) ?? [];
    if (!untold.length) return undefined;
    const seq = this.store.log(st.rec.id).lastSeq;
    for (const p of untold) p.told = { seq, inFlight: true };
    this.markDirty(st);
    return this.pressNewsText(untold.map((p) => p.line));
  }

  // Why the thread last woke at a wait's latest time (runner/hibernation.ts,
  // wakeAtTime), if its agent hasn't heard: a line to go before the message
  // being sent now, marked as told by it, as a press is.
  // `messageId`: the message being sent, which may be the check itself.
  takeWakeNews(st: ThreadState, messageId: string | undefined): string | undefined {
    const { rec, rt } = st;
    const news = rec.wakeNews;
    if (!news) return undefined;
    let end = '';
    let deferred = false;
    if (news.check) {
      // The check itself, or a message into the turn it runs in: it says it all.
      if (news.check === messageId || rt.turn?.inputs?.has(news.check)) return undefined;
      deferred = rec.queue.some((q) => q.turnId === news.check);
      // Told the check was coming, and it has gone without running (it
      // failed before the CLI, a restart dropped it): told again, to check
      // now (Codex's second review, 22 Nov 2026).
      if (news.told?.deferred && !news.told.inFlight && !deferred) delete news.told;
      end = ` ${deferred ? LATE_CHECK_QUEUED : LATE_CHECK_LOST}`;
    }
    if (news.told) {
      if (this.wakeNewsStale(rec)) {
        delete rec.wakeNews;
        this.markDirty(st);
      }
      return undefined;
    }
    news.told = { seq: this.store.log(rec.id).lastSeq, inFlight: true, ...(deferred ? { deferred: true as const } : {}) };
    this.markDirty(st);
    return `${this.wakeNewsText(st, news)}${end}`;
  }

  // The same, told in the turn now going or at all, for a session that
  // replays its first message.
  toldWakeNews(rec: ThreadRecord, which: 'turn' | 'all'): string | undefined {
    const news = rec.wakeNews;
    const told = news?.told;
    if (!news || !told || this.wakeNewsStale(rec)) return undefined;
    if (which !== 'all' && !told.inFlight) return undefined;
    // As it was told: with how a check's news ended.
    const text = this.wakeNewsText(this.mustGet(rec.id), news);
    return news.check ? `${text} ${told.deferred ? LATE_CHECK_QUEUED : LATE_CHECK_LOST}` : text;
  }

  // The news as its agent may be told it: without its own snooze words if
  // it has more access now than when it wrote them (runner/ceiling.ts).
  wakeNewsText(st: ThreadState, news: NonNullable<ThreadRecord['wakeNews']>): string {
    if (this.underCeiling(st, news.ceiling)) return news.text;
    return "Note from Threadbear: this thread woke by itself, for a wait in words its agent had set (at its latest time, or as another thread looked to show it had happened). Those words aren't repeated here, as the thread has more access now than when they were written; the user can read them in the thread.";
  }

  // Heard by a completed turn, and more than LATE_NEWS_KEPT_MS ago: a
  // fresh session weeks on has no use for it (Gemini's review, 22 Nov 2026).
  wakeNewsStale(rec: ThreadRecord): boolean {
    const news = rec.wakeNews;
    return Boolean(news?.told && !news.told.inFlight && !(this.clock.now() - Date.parse(news.at ?? '') <= LATE_NEWS_KEPT_MS));
  }

  // What it was told went with a session or a turn that's gone: told again
  // with the next message, unless it's old by now.
  retellWakeNews(rec: ThreadRecord): void {
    const news = rec.wakeNews;
    if (!news?.told) return;
    if (this.wakeNewsStale(rec)) delete rec.wakeNews;
    else delete news.told;
  }

  // The presses told in the turn now going, or every one told, for a
  // session that replays its first message (startSession's retry).
  toldPressNews(rec: ThreadRecord, which: 'turn' | 'all'): string | undefined {
    const lines = rec.presses?.filter((p) => (which === 'all' ? p.told : p.told?.inFlight)).map((p) => p.line) ?? [];
    return lines.length ? this.pressNewsText(lines) : undefined;
  }

  // A thread whose recovery threw at start or on a handover: said, and
  // left as it is, mid-turn or not, rather than taking the runner down.
  recoveryFailed(st: ThreadState, e: unknown): void {
    this.log.error("couldn't recover a thread at start", { threadId: st.rec.id, error: String(e) });
    this.startupNotice('warning', `"${st.rec.title}" couldn't be picked up where it left off (${e instanceof Error ? e.message : String(e)}). The other threads started as usual.`);
  }

  // Live status of a thread for cross-thread sharing (cross-thread.ts).
  // Bucket is checked first so an archived or snoozed thread winding down a
  // stopped turn during interrupt grace is never treated as running.
  threadStatus(threadId: string): SiblingStatus | undefined {
    const st = this.threads.get(threadId);
    if (!st || st.rt.deleted) return undefined;
    const b = this.bucket(st.rec);
    if (b !== 'inbox') return b;
    return st.rt.turn ? 'running' : 'inbox';
  }

  // Whether `senderId` may pass informational context or a relay to `receiverId`
  // under Threadbear's permission ceiling and outside-taint boundaries. Returns
  // the ceiling mode to attach to the delivered text, or undefined if refused.
  mayShareThreads(senderId: string, receiverId: string): PermissionMode | undefined {
    if (senderId === receiverId) return undefined;
    const sender = this.threads.get(senderId);
    const receiver = this.threads.get(receiverId);
    if (!sender || !receiver || sender.rt.deleted || receiver.rt.deleted) return undefined;
    const isPrivate = (cwd: string) => Boolean(this.models?.isPrivateFolder?.(cwd));
    if (!isEligibleSiblingRecord(sender.rec, isPrivate) || !isEligibleSiblingRecord(receiver.rec, isPrivate)) return undefined;
    // Never disclose an unshared sender's content into a link-shared thread.
    if (receiver.rec.share?.access === 'link') return undefined;
    const receiverAuth = this.authorityNow(receiverId);
    if (!this.mayTellOf(receiverAuth, senderId)) return undefined;
    const senderHeld = heldMode(sender.rec);
    const senderFloor = lowerMode(senderHeld, sender.rec.lowestMode ?? senderHeld);
    const receiverNow = receiverAuth.mode;
    if (raises(receiverNow, senderFloor)) return undefined;
    return lowerMode(senderFloor, receiverNow);
  }

  // Delivers an Opus-approved cross-thread relay strictly by the receiver's
  // live status (cross-thread.ts):
  // - running (steerable, Full ceiling): steers mid-turn
  // - inbox + settled_elsewhere (idle, Full ceiling): sends a check message so
  //   stale duplicates can auto-archive
  // - inbox + passive_note / active_message, non-Full ceilings, or unsteerable
  //   running turns: queues a ceiling-checked passive note for the next turn
  //   (never written as a user.message event, so a later handoff after raising
  //   access cannot replay low-access text at Full)
  // - snoozed / archived: never pushed to
  deliverCrossThreadRelay(req: { senderId: string; receiverId: string; action: RelayAction; summary: string; why: string }): RelayDeliveryOutcome {
    if (!this.crossThreadOn?.()) return 'skipped';
    const ceiling = this.mayShareThreads(req.senderId, req.receiverId);
    if (!ceiling) return 'skipped';
    const sender = this.threads.get(req.senderId);
    const receiver = this.threads.get(req.receiverId);
    if (!sender || !receiver || sender.rt.deleted || receiver.rt.deleted) return 'skipped';
    const status = this.threadStatus(req.receiverId);
    if (status !== 'running' && status !== 'inbox') return 'skipped';
    // Only Full-ceiling relays write active user.message turns via sendTo;
    // lower-access relays stay in ceiling-checked passive siblingNotes.
    if (
      ceiling === 'full' &&
      status === 'running' &&
      req.action !== 'passive_note' &&
      this.canSteer(receiver) &&
      !receiver.rt.turn?.precompact &&
      !receiver.rt.turn?.interruptRequested &&
      receiver.rec.queue.length === 0 &&
      !receiver.rec.interruptedMessages?.length
    ) {
      const mode = req.action === 'settled_elsewhere' ? 'settled_elsewhere' : 'steer_running';
      try {
        this.sendTo(receiver, formatActiveRelayMessage(sender.rec, req.summary, mode), [], { origin: 'runner', ceiling });
        return 'steered';
      } catch (e) {
        this.log.warn('could not steer thread with cross-thread update', { senderId: req.senderId, receiverId: req.receiverId, error: String(e) });
        return 'skipped';
      }
    }
    if (ceiling === 'full' && status === 'inbox' && req.action === 'settled_elsewhere' && !receiver.rt.turn && receiver.rec.queue.length === 0) {
      try {
        this.sendTo(receiver, formatActiveRelayMessage(sender.rec, req.summary, 'settled_elsewhere'), [], { origin: 'runner', ceiling });
        return 'settled';
      } catch (e) {
        this.log.warn('could not notify idle thread of settled work', { senderId: req.senderId, receiverId: req.receiverId, error: String(e) });
        return 'skipped';
      }
    }
    if (!this.queueSiblingNote(sender, receiver, req.summary.slice(0, 400), ceiling, false)) return 'skipped';
    try {
      this.emit(receiver, {
        type: 'system.note',
        text: `Related update from "${sender.rec.title}" (${sender.rec.id.slice(0, 8)}): ${req.summary.trim()}`,
      });
    } catch (e) {
      this.log.warn('could not emit cross-thread note', { receiverId: req.receiverId, error: String(e) });
    }
    return 'noted';
  }

  // A ceiling-checked note from `sender` for `receiver`'s agent, told with its
  // next message (takeSiblingNotes); one from the same thread still untold is
  // replaced. `keep`: word of a ticked ask, which replaces nothing and is
  // never replaced, as each says something the card no longer does.
  // Returns how to take it back, or nothing when it couldn't be kept.
  private queueSiblingNote(sender: ThreadState, receiver: ThreadState, summary: string, ceiling: PermissionMode, keep: boolean): { undo(): void } | undefined {
    const prevNotes = receiver.rec.siblingNotes;
    const existing = (prevNotes ?? []).filter((n) => keep || n.keep || n.fromId !== sender.rec.id || n.told);
    const settled = existing.filter((n) => n.told && !n.told.inFlight);
    const pending = existing.filter((n) => !n.told || n.told.inFlight);
    pending.push({ fromId: sender.rec.id, fromTitle: sender.rec.title, at: this.isoNow(), summary, ceiling, ...(keep ? { keep: true as const } : {}) });
    // Each kind has its own room: ordinary notes from other threads don't
    // push out word of a tick, which nothing else will say again.
    const room = new Set([...pending.filter((n) => n.keep).slice(-MAX_KEPT_NOTES), ...pending.filter((n) => !n.keep).slice(-MAX_SIBLING_NOTES)]);
    receiver.rec.siblingNotes = [...settled.slice(-MAX_SIBLING_NOTES), ...pending.filter((n) => room.has(n))];
    const undo = () => {
      if (prevNotes === undefined) delete receiver.rec.siblingNotes;
      else receiver.rec.siblingNotes = prevNotes;
    };
    // Flush the thread record immediately so a crash cannot leave librarian.json's
    // dedupe entry saved while the queued note was lost; roll back on write failure.
    try {
      this.store.save(receiver.rec);
    } catch (e) {
      undo();
      this.log.warn('could not persist cross-thread sibling note', { receiverId: receiver.rec.id, error: String(e) });
      return undefined;
    }
    this.markDirty(receiver);
    return { undo };
  }

  // The asks still open on an idle inbox thread's card, for the librarian's
  // check of what Mike has already settled in another thread (cross-thread.ts,
  // "Asks settled elsewhere"): not ones he ticked, ones already handled
  // elsewhere, or the runner's own rule asks. Nor any once a message waits to go to the
  // thread (his answer, held for a folder check or for room on a login),
  // while one of his is being edited, or after a Stop kept some back: the
  // card is as good as answered, though no turn has started.
  openAsksFor(threadId: string): OpenAskCard | undefined {
    if (!this.crossThreadOn?.()) return undefined;
    const st = this.threads.get(threadId);
    if (!st || st.rt.deleted || this.threadStatus(threadId) !== 'inbox') return undefined;
    const { rec } = st;
    if (this.messageOnItsWay(st)) return undefined;
    const card = rec.needs;
    if (!card?.asks?.length || card.needs !== 'you' || card.seq !== rec.lastTurnCompletedSeq) return undefined;
    const done = new Set([...(card.ticked ?? []), ...(card.resolved ?? [])]);
    const rules = new Set(rec.ruleAsks?.seq === card.seq ? rec.ruleAsks.items.map((h) => h.index) : []);
    const asks = card.asks.flatMap((a, index) =>
      done.has(index) || rules.has(index)
        ? []
        : [
            {
              index,
              action: a.action,
              ...(a.why ? { why: a.why } : {}),
              ...(a.where ? { where: a.where } : {}),
              ...(a.reply ? { reply: a.reply } : {}),
              ...(a.options?.length ? { options: a.options } : {}),
              ...(a.options?.length && a.optionNotes?.some((n) => n.trim()) ? { optionNotes: a.optionNotes } : {}),
              ...(a.links?.length ? { links: a.links.map((l) => l.url) } : {}),
            },
          ],
    );
    return asks.length ? { seq: card.seq, asks } : undefined;
  }

  // A message waits to go to the thread, is being edited or was kept back by
  // a Stop, or the thread is on its way to another runner.
  messageOnItsWay(st: ThreadState): boolean {
    const { rec, rt } = st;
    return Boolean(rec.queue.length || rec.interruptedMessages?.length || rec.waitingForRoom || rt.editing || rt.holds?.size || movingFreezes(rt.moving) || this.draining);
  }

  // Whether what Mike said in a thread at `seq` still stands as his latest
  // word there, for a tick that goes by it: it is his latest message and
  // hasn't been edited away, and nothing says he has more to say or took it
  // back. Not while another of his waits in the thread's queue (a "stop,
  // don't" sent when it couldn't be steered in leaves lastMikeSeq where it
  // was), while he's editing, once he has pressed Stop (from the press, not
  // only once it has landed) or a Stop kept messages back (one stopped
  // before its agent read it started nothing), while the thread moves, or
  // while his message started nothing: the turn failed, or waits for room
  // on a login or for the network.
  ownerStands(threadId: string, seq: number): boolean {
    const st = this.threads.get(threadId);
    if (!st || st.rt.deleted) return false;
    const { rec, rt } = st;
    if (rec.lastMikeSeq !== seq || cutOut(rec, seq)) return false;
    if (rec.status === 'error' || rec.waitingForRoom || rec.waitingForNetwork) return false;
    return !(rec.queue.some((q) => q.byOwner) || rt.editing || rt.turn?.interruptRequested || rec.interruptedMessages?.length || movingFreezes(rt.moving));
  }

  // Ticks asks off an idle inbox thread's card as handled elsewhere: Mike
  // already settled them by what he said in `senderId` (the librarian's Opus
  // gate agreed, cross-thread.ts). No turn starts. The transcript says which
  // and why, and the thread's agent hears with its next message, under the
  // same ceiling as any cross-thread note. With every ask ticked the card is
  // cleared (summary). Only the card the librarian judged, by the message
  // of his it judged (`saidSeq`): a card answered or replaced meanwhile is
  // left alone, and so is everything once he has written there again (he
  // may have taken it back) or edited that message away.
  settleAsksElsewhere(req: { senderId: string; saidSeq: number; receiverId: string; asksSeq: number; items: { index: number; summary: string }[] }): 'settled' | 'skipped' {
    if (!this.crossThreadOn?.()) return 'skipped';
    const ceiling = this.mayShareThreads(req.senderId, req.receiverId);
    if (!ceiling) return 'skipped';
    const sender = this.threads.get(req.senderId);
    const receiver = this.threads.get(req.receiverId);
    const card = this.openAsksFor(req.receiverId);
    if (!sender || !receiver || sender.rt.deleted || receiver.rt.deleted || !card || card.seq !== req.asksSeq) return 'skipped';
    if (!this.ownerStands(req.senderId, req.saidSeq)) return 'skipped';
    const items = req.items.flatMap((x) => {
      const ask = card.asks.find((a) => a.index === x.index);
      return ask && x.summary.trim() ? [{ index: x.index, action: ask.action, summary: x.summary.trim() }] : [];
    });
    if (!items.length) return 'skipped';
    const { rec } = receiver;
    const caughtUp = rec.lastSeenSeq >= rec.lastSeq;
    // The tick, then the note, whose save writes the ticked card with it:
    // the other way round, a crash between the two left an open ask beside
    // a note saying it was answered.
    try {
      this.resolveAsks(receiver, items.map((x) => x.index));
    } catch (e) {
      this.log.warn('could not tick asks settled in another thread', { senderId: req.senderId, receiverId: req.receiverId, error: String(e) });
      return 'skipped';
    }
    if (!this.queueSiblingNote(sender, receiver, formatAskSettledForAgent(items), ceiling, true)) this.log.warn("an ask was ticked for another thread, but the note for its agent couldn't be kept", { receiverId: req.receiverId });
    for (const x of items) {
      try {
        this.emit(receiver, { type: 'system.note', text: formatAskSettledNote(sender.rec, x.action, x.summary), elsewhere: true });
      } catch (e) {
        this.log.warn('could not emit asks-settled note', { receiverId: req.receiverId, error: String(e) });
      }
    }
    // He did it himself, in the other thread: a card he had already seen
    // doesn't go unread again for losing a question.
    if (caughtUp) rec.lastSeenSeq = rec.lastSeq;
    this.markDirty(receiver);
    // Its last question gone, Quiet inbox may put it away (clearedCard).
    this.guessSettledCard(receiver);
    return 'settled';
  }

  // Related recent threads prepended once to a fresh thread's first message
  // (cross-thread.ts). Runs locally in O(N)
  // with zero LLM calls and preserves prompt-cache identity on the system prompt.
  takeTurnStartSiblings(st: ThreadState, messageText: string): { text: string; ceiling: PermissionMode } | undefined {
    const { rec } = st;
    if (!this.crossThreadOn?.() || rec.siblingsTold || rec.sessionUsed) return undefined;
    if (messageText.trimStart().startsWith('/')) return undefined;
    const isPrivate = (cwd: string) => Boolean(this.models?.isPrivateFolder?.(cwd));
    if (!isEligibleSiblingRecord(rec, isPrivate)) return undefined;
    const nowMs = this.clock.now();
    const toCandidate = (t: ThreadRecord): SiblingCandidate => ({
      id: t.id,
      shortId: t.id.slice(0, 8),
      title: t.title,
      cwd: t.cwd,
      projects: (t.projects ?? []).map((p) => p.id),
      keywords: t.keywords ?? '',
      brief: t.brief?.text ?? '',
      preview: t.preview ?? '',
      status: this.threadStatus(t.id) ?? 'inbox',
      lastActivityMs: Date.parse(t.lastActivityAt) || nowMs,
      startedBy: t.startedBy?.threadId,
      ...(t.startedBy || t.schedule ? { automated: true as const } : {}),
      ...(t.links && !t.schedule ? { links: t.links } : {}),
    });
    const source = toCandidate(rec);
    const candidates: SiblingCandidate[] = [];
    const ceilings = new Map<string, PermissionMode>();
    for (const other of this.threads.values()) {
      if (other.rt.deleted || other.rec.id === rec.id) continue;
      const c = this.mayShareThreads(other.rec.id, rec.id);
      if (!c) continue;
      ceilings.set(other.rec.id, c);
      candidates.push(toCandidate(other.rec));
    }
    // A thread the user starts hears only of ones that look to be on the same
    // topic, to name in its reply. One an agent or a schedule started has
    // nobody to tell, so it gets the looser list, as context.
    const ranked = source.automated ? rankSiblingThreads(source, candidates, nowMs, { sourceExtraText: messageText }) : [];
    const sameTopic = !source.automated ? matchTopicSiblings(source, st.rt.typedText ?? '', candidates, nowMs) : [];
    // Links only from what was typed or sent, not what the runner put in
    // front of it (held mail, a handoff's transcript, project news).
    const picked = selectRelatedThreadsLead(ranked, matchLinkSiblings(source, st.rt.typedLinks ?? [], candidates, nowMs), sameTopic);
    if (!picked) {
      rec.siblingsTold = { seq: this.store.log(rec.id).lastSeq, inFlight: true };
      this.markDirty(st);
      return undefined;
    }
    let ceiling: PermissionMode = 'full';
    for (const id of picked.ids) {
      const c = ceilings.get(id);
      if (c) ceiling = lowerMode(ceiling, c);
    }
    rec.siblingsTold = { seq: this.store.log(rec.id).lastSeq, inFlight: true, text: picked.text, ceiling };
    this.markDirty(st);
    return { text: picked.text, ceiling };
  }

  // Passive cross-thread updates queued while this thread was idle, delivered
  // before its next message when still enabled, eligible, and within ceiling.
  takeSiblingNotes(st: ThreadState): { text: string; ceiling: PermissionMode } | undefined {
    const { rec } = st;
    if (!this.crossThreadOn?.() || !rec.siblingNotes?.length || rec.share?.access === 'link') return undefined;
    const isPrivate = (cwd: string) => Boolean(this.models?.isPrivateFolder?.(cwd));
    if (!isEligibleSiblingRecord(rec, isPrivate)) return undefined;
    const untold = rec.siblingNotes.filter((n) => !n.told);
    if (!untold.length) return undefined;
    const senderStillOk = (fromId: string): boolean => {
      const sender = this.threads.get(fromId);
      if (!sender) return true;
      if (sender.rt.deleted) return false;
      return isEligibleSiblingRecord(sender.rec, isPrivate);
    };
    const allowed = untold.filter((n) => this.underCeiling(st, n.ceiling) && senderStillOk(n.fromId));
    // Drop notes whose ceiling is now exceeded or whose sender became private/tainted.
    if (allowed.length !== untold.length) {
      const allowedSet = new Set(allowed);
      rec.siblingNotes = rec.siblingNotes.filter((n) => n.told || allowedSet.has(n));
    }
    if (!allowed.length) {
      this.markDirty(st);
      return undefined;
    }
    const seq = this.store.log(rec.id).lastSeq;
    let ceiling: PermissionMode = 'full';
    for (const n of allowed) {
      n.told = { seq, inFlight: true };
      ceiling = lowerMode(ceiling, n.ceiling);
    }
    this.markDirty(st);
    const text = formatSiblingNotesLead(allowed);
    return text ? { text, ceiling } : undefined;
  }

  // Turn-start sibling brief and passive sibling notes already told in this
  // turn (or at all), for automatic session retry when a native session is lost.
  toldSiblingNotes(st: ThreadState, which: 'turn' | 'all'): { text: string; ceiling: PermissionMode } | undefined {
    const { rec } = st;
    if (!this.crossThreadOn?.() || rec.share?.access === 'link') return undefined;
    const isPrivate = (cwd: string) => Boolean(this.models?.isPrivateFolder?.(cwd));
    if (!isEligibleSiblingRecord(rec, isPrivate)) return undefined;
    const parts: string[] = [];
    let ceiling: PermissionMode = 'full';
    if (rec.siblingsTold?.inFlight && rec.siblingsTold.text && this.underCeiling(st, rec.siblingsTold.ceiling)) {
      parts.push(rec.siblingsTold.text);
      if (rec.siblingsTold.ceiling) ceiling = lowerMode(ceiling, rec.siblingsTold.ceiling);
    }
    const notes = (rec.siblingNotes ?? []).filter((n) => {
      if (!(which === 'all' ? n.told : n.told?.inFlight)) return false;
      if (!this.underCeiling(st, n.ceiling)) return false;
      const sender = this.threads.get(n.fromId);
      if (sender && (sender.rt.deleted || !isEligibleSiblingRecord(sender.rec, isPrivate))) return false;
      return true;
    });
    if (notes.length) {
      for (const n of notes) ceiling = lowerMode(ceiling, n.ceiling);
      const formatted = formatSiblingNotesLead(notes);
      if (formatted) parts.push(formatted);
    }
    return parts.length ? { text: parts.join('\n\n'), ceiling } : undefined;
  }

  // A completed turn keeps what it told; any other end (a failure, Stop, a
  // restart part way) tells it again with the next message.
  settlePresses(rec: ThreadRecord, completed: boolean): void {
    // News of a wake goes by the same rule. A turn told to do a check that
    // was lost has done it: nothing is left to tell a later session (here
    // for a turn a restart cut off: settleInstructionsNews has the rest).
    const woke = rec.wakeNews?.told;
    if (woke?.inFlight) {
      if (!completed) delete rec.wakeNews!.told;
      else if (rec.wakeNews!.check && !woke.deferred) delete rec.wakeNews;
      else delete woke.inFlight;
    }
    if (rec.siblingsTold?.inFlight) {
      if (completed) {
        delete rec.siblingsTold.inFlight;
        delete rec.siblingsTold.text;
        delete rec.siblingsTold.ceiling;
      } else {
        delete rec.siblingsTold;
      }
    }
    if (Array.isArray(rec.siblingNotes)) {
      for (const n of rec.siblingNotes) {
        if (!n.told?.inFlight) continue;
        if (completed) delete n.told.inFlight;
        else delete n.told;
      }
    }
    this.settleVaultNews(rec, completed);
    if (!Array.isArray(rec.presses)) return;
    for (const p of rec.presses) {
      if (!p.told?.inFlight) continue;
      if (completed) delete p.told.inFlight;
      else delete p.told;
    }
  }

  // Vault memory a message carried (sendWithVaultNews): after a turn that
  // didn't complete the whole brief goes with the next message. Its folders
  // stay named, as it may have arrived.
  settleVaultNews(rec: ThreadRecord, completed: boolean): void {
    if (!rec.vaultInFlight) return;
    if (!completed) delete rec.vaultTold;
    delete rec.vaultInFlight;
  }

  // Going back to the message at seq cuts what it and later ones told; a
  // fresh session (the cut reached its first message) heard none of them.
  retellPressesFrom(rec: ThreadRecord, seq: number, fresh = false): void {
    for (const p of rec.presses ?? []) if (p.told && (fresh || p.told.seq >= seq)) delete p.told;
    if (rec.siblingsTold && (fresh || rec.siblingsTold.seq >= seq)) delete rec.siblingsTold;
    for (const n of rec.siblingNotes ?? []) if (n.told && (fresh || n.told.seq >= seq)) delete n.told;
    const woke = rec.wakeNews?.told;
    if (woke && (fresh || woke.seq >= seq)) this.retellWakeNews(rec);
  }

  // Sends a message with any change to the standing instructions in front.
  // They count as told only once the CLI has taken it: a send that throws
  // (a picture gone from the queue) would otherwise use up a clear that never
  // arrived (Codex review). In the transcript too, as a change anything made
  // reaches every thread, so it shouldn't only be something agents can see.
  sendWithInstructionsNews(st: ThreadState, message: UserInput): void {
    const { rec, rt } = st;
    const before = rec.instructionsTold;
    const standing = this.instructionsNews(rec);
    const presses = structuredClone(rec.presses);
    const pressed = this.takePressNews(st);
    const wokeBefore = structuredClone(rec.wakeNews);
    const woke = this.takeWakeNews(st, message.id);
    const siblingsToldBefore = structuredClone(rec.siblingsTold);
    const turnStartSiblings = this.takeTurnStartSiblings(st, message.text);
    const siblingNotesBefore = structuredClone(rec.siblingNotes);
    const siblingNotes = this.takeSiblingNotes(st);
    // Record any < 'full' ceiling of prepended sibling text against this
    // message id so checkRaiseOverCeiling blocks raising permissions while the
    // adapter still holds the combined message unstarted.
    let addedCeiling: PermissionMode | undefined;
    if (turnStartSiblings && turnStartSiblings.ceiling !== 'full') addedCeiling = turnStartSiblings.ceiling;
    if (siblingNotes && siblingNotes.ceiling !== 'full') {
      addedCeiling = addedCeiling ? lowerMode(addedCeiling, siblingNotes.ceiling) : siblingNotes.ceiling;
    }
    const ceilingKey = message.id ?? rt.turn?.turnId;
    const prevMergedCeiling = ceilingKey ? rt.turn?.mergedCeilings?.get(ceilingKey) : undefined;
    const hadMergedMap = Boolean(rt.turn?.mergedCeilings);
    const prevCarryCeiling = rec.carryCeiling;
    const prevFreshWork = rt.turn?.freshWork;
    const prevClearsCarry = rt.turn?.clearsCarry;
    if (addedCeiling && rt.turn && ceilingKey) {
      const next = prevMergedCeiling ? lowerMode(prevMergedCeiling, addedCeiling) : addedCeiling;
      (rt.turn.mergedCeilings ??= new Map()).set(ceilingKey, next);
      this.noteTurnCeiling(st, addedCeiling);
    }
    const prevNext =
      !rt.turn?.byMike &&
      !rt.turn?.nextReminded &&
      rec.needs?.needs === 'nothing' &&
      rec.needs.seq === rec.lastTurnCompletedSeq &&
      rec.needs.next?.length
        ? rec.needs
        : undefined;
    const nextNote = prevNext
      ? `[Threadbear note: your previous turn left these carry-on items for the user (${prevNext.nextPick === 'one' ? 'pick one' : 'pick any'}): ${prevNext.next!.map((s, i) => `${i + 1}. "${s}"${prevNext.nextPick === 'one' && prevNext.nextSuggested === i ? ' (recommended)' : ''}`).join('; ')}. If you end with needs "nothing" and omit next, Threadbear will keep them; pass next: [...] to replace them or next: [] to clear them.]`
      : '';
    if (nextNote && rt.turn) rt.turn.nextReminded = true;
    // What became of its rule cards (rule-cards.ts), told once.
    const ruleNews = rec.ruleNews;
    const rules = ruleNews?.length ? ruleNewsLine(ruleNews) : '';
    delete rec.ruleNews;
    const modeNews = rec.modeNews;
    delete rec.modeNews;
    const lead = [standing, woke, pressed, turnStartSiblings?.text, siblingNotes?.text, nextNote, rules, modeNews ? modeNewsLine(modeNews) : ''].filter(Boolean).join('\n\n');
    try {
      this.sendWithVaultNews(st, message, (m) => rt.session!.send(lead ? { ...m, text: `${lead}\n\n${m.text}` } : m));
    } catch (e) {
      if (before === undefined) delete rec.instructionsTold;
      else rec.instructionsTold = before;
      rec.presses = presses;
      if (wokeBefore) rec.wakeNews = wokeBefore;
      if (siblingsToldBefore === undefined) delete rec.siblingsTold;
      else rec.siblingsTold = siblingsToldBefore;
      if (siblingNotesBefore === undefined) delete rec.siblingNotes;
      else rec.siblingNotes = siblingNotesBefore;
      if (addedCeiling && rt.turn && ceilingKey) {
        if (!hadMergedMap) delete rt.turn.mergedCeilings;
        else if (prevMergedCeiling === undefined) rt.turn.mergedCeilings?.delete(ceilingKey);
        else rt.turn.mergedCeilings?.set(ceilingKey, prevMergedCeiling);
        if (prevCarryCeiling === undefined) delete rec.carryCeiling;
        else rec.carryCeiling = prevCarryCeiling;
        rt.turn.freshWork = prevFreshWork;
        rt.turn.clearsCarry = prevClearsCarry;
      }
      if (nextNote && rt.turn) delete rt.turn.nextReminded;
      if (ruleNews) rec.ruleNews = ruleNews;
      if (modeNews) rec.modeNews = modeNews;
      throw e;
    }
    if (!standing) return;
    // A turn that ends any other way may have dropped it (a message Codex was
    // still holding when Stop came), so the turn's end looks at this.
    rt.instructionsNewsSent = true;
    // Only a note: failing here would report a message the CLI has as lost.
    try {
      this.emit(st, { type: 'system.note', text: "Told this thread's agent about a change to your standing instructions." }, message.id);
    } catch (e) {
      this.log.warn('could not note the standing instructions change', { threadId: rec.id, error: String(e) });
    }
  }

  // Sends a message with the vault memory the session hasn't had in front
  // (vaultNews), told only once `send` has taken it, and in flight on the
  // record until its turn settles (settlePresses), so a turn that doesn't
  // complete, a runner stop or a crash included, tells it again.
  sendWithVaultNews(st: ThreadState, message: UserInput, send: (m: UserInput) => void): void {
    const { rec } = st;
    const before = { told: rec.vaultTold, views: rec.vaultViews };
    const vault = this.vaultNews(rec);
    try {
      send(vault ? { ...message, text: `${vault}\n\n${message.text}` } : message);
    } catch (e) {
      if (before.told === undefined) delete rec.vaultTold;
      else rec.vaultTold = before.told;
      if (before.views === undefined) delete rec.vaultViews;
      else rec.vaultViews = before.views;
      throw e;
    }
    if (!vault) return;
    rec.vaultInFlight = true;
    rec.vaultNewsAt = this.store.log(rec.id).lastSeq;
    this.markDirty(st);
  }

  // At a turn's end: news sent in a turn that didn't complete may never have
  // arrived, so the next message says what's current.
  settleInstructionsNews(st: ThreadState, completed: boolean): void {
    const { rec, rt } = st;
    // The check a wake sent (runner/hibernation.ts, wakeToCheck) has run,
    // in its own turn or in one told to do it as it was lost: nothing left
    // to say, and how this turn ends says whether Mike is needed.
    const news = rec.wakeNews;
    const told = news?.told;
    // (Not a turn that sent nothing: one held at dispatch, runner/ceiling.ts.)
    if (news?.check && completed && rt.turn && !rt.turn.local && (rt.turn.inputs?.has(news.check) || (told?.inFlight && !told.deferred))) {
      if (!rt.turn.byMike) rt.turn.wakeCheck = true;
      delete rec.wakeNews;
    }
    // A sleep backs off at the end of the check's own turn, or of one the
    // runner carried it on with (a lost network, a full login, a restart,
    // the CLI's own turn for a background job): a turn with new work in it
    // ending (Mike's message, a schedule's, another thread's, a report the
    // runner passes on) lets it go, unless the check still waits behind it.
    const backOff = rec.lateChecks?.backOff;
    if (backOff && rt.turn?.newWork && !rt.turn.inputs?.has(backOff) && !rec.queue.some((q) => q.turnId === backOff)) delete rec.lateChecks!.backOff;
    this.settlePresses(rec, completed);
    if (rt.instructionsNewsSent && !completed && rec.instructionsTold !== undefined) rec.instructionsTold = INSTRUCTIONS_REWOUND;
    rt.instructionsNewsSent = false;
  }

  // The thread's projects its session hasn't been told about, as lines to
  // put before its next message, or undefined. A thread whose session
  // predates projects (never told anything) gets the whole brief.
  projectNews(rec: ThreadRecord): string | undefined {
    if (!this.projects) return undefined;
    const ids = this.projects.briefIds(rec);
    const told = rec.projectsTold;
    const fresh = ids.filter((id) => !told?.includes(id));
    rec.projectsTold = ids;
    if (!fresh.length) return undefined;
    return told === undefined ? this.projects.brief(rec) : this.projects.joinedLines(fresh, rec);
  }

  // The vault role a thread's session gets and the projects its memory
  // covers.
  vaultScope(rec: ThreadRecord): VaultBriefRequest {
    return { projectIds: this.projects?.briefIds(rec) ?? [] };
  }

  // Vault memory the session hasn't been given, to
  // go before its next message (sendWithInstructionsNews, so a message sent
  // into a running turn carries it too): the projects it joined since it
  // started (the librarian files most threads after their first message,
  // and an agent's own join_project says nothing of the vault), each once.
  // The whole brief instead when the record doesn't say what it has
  // (vaultTold unset: a session from before vaultTold, one started before
  // the memory vault was standard (21 Dec 2026), or one whose messages carrying it may have gone: a
  // clear, a rewind, a turn that didn't complete), or when a snapshot folder
  // it was pointed at has gone (its thread was archived, or idle past
  // VAULT_VIEW_ACTIVE_MS).
  vaultNews(rec: ThreadRecord): string | undefined {
    if (!this.memoryBrief) return undefined;
    const scope = this.vaultScope(rec);
    const told = rec.vaultTold;
    // Every one looked at, which marks each as in use (MemoryVault.useView).
    const missing = this.memoryViewInUse ? (rec.vaultViews ?? []).filter((v) => !this.memoryViewInUse!(v)) : [];
    const gone = missing.length > 0;
    const whole = told === undefined || gone;
    const fresh = whole ? scope.projectIds : scope.projectIds.filter((id) => !told.includes(id));
    if (!whole && !fresh.length) return undefined;
    const vault = this.memoryBrief(rec, whole ? scope : { ...scope, projectIds: fresh, projectsOnly: true });
    if (!vault) return undefined;
    rec.vaultTold = scope.projectIds;
    rec.vaultViews = withView(rec.vaultViews?.filter((v) => !missing.includes(v)), vault.view, whole);
    if (!rec.vaultViews) delete rec.vaultViews;
    if (!vault.text) return undefined;
    if (!whole) return vault.text;
    const why = gone ? 'the memory snapshot folder this session was given has since been cleared, so here is its memory brief again with a fresh one' : "here is this session's memory brief, as what it had of it may be missing or out of date. It replaces any earlier one";
    return `Note from Threadbear: ${why}.\n\n${vault.text}`;
  }

  // Snapshot views (memory-vault-views/) a session may still read: those of
  // threads with a CLI running, or not archived and active within
  // VAULT_VIEW_ACTIVE_MS. The vault removes any other an hour after it was
  // made or last given out; one a thread comes back to is told again (vaultNews).
  vaultViewsInUse(): string[] {
    const since = this.clock.now() - VAULT_VIEW_ACTIVE_MS;
    const out: string[] = [];
    for (const { rec, rt } of this.threads.values()) {
      if (rt.deleted || !rec.vaultViews) continue;
      if (rt.session || (!rec.archivedAt && !(Date.parse(rec.lastActivityAt) < since))) out.push(...rec.vaultViews);
    }
    return out;
  }

  isoNow(): string {
    return new Date(this.clock.now()).toISOString();
  }

  // Test and CLI helpers.
  threadIds(): string[] {
    return [...this.threads.keys()];
  }

  isLive(threadId: string): boolean {
    return Boolean(this.threads.get(threadId)?.rt.session);
  }

  hasIdleTimer(threadId: string): boolean {
    return Boolean(this.threads.get(threadId)?.rt.idleTimer);
  }

  status(threadId: string): ThreadStatus | undefined {
    return this.threads.get(threadId)?.rec.status;
  }

  // Threads from before `asked` (3 Nov 2026) learn it from the end of
  // their log, once. Only the inbox's and hibernating ones: an archived
  // thread's row doesn't show it, and there can be thousands of those.
  backfillAsked(rec: ThreadRecord): void {
    const log = this.store.log(rec.id);
    const events = log.read(Math.max(1, log.lastSeq - 300), log.lastSeq);
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i];
      const asked = e.type === 'user.message' ? askedLine(e, rec.reviews) : undefined;
      if (asked) {
        rec.asked = asked;
        return;
      }
    }
  }

  // A note outside any turn (restart.ts: "Runner restarted: ...").
  note(threadId: string, text: string): void {
    this.emit(this.mustGet(threadId), { type: 'system.note', text });
  }

  // Something about this Mac rather than any thread's work (mac-screen.ts):
  // a note in a thread of its own, in Needs you, so it reaches the other
  // Macs and the phone. No turn: nothing here needs a model. One that's been
  // archived has been dealt with, so that gets a new one.
  noticeOnMac(threadId: string | undefined, title: string, text: string): string {
    let st = threadId ? this.threads.get(threadId) : undefined;
    if (!st || st.rt.deleted || st.rec.archivedAt) st = this.makeThread({
      text,
      title,
      worktree: false,
      origin: 'runner',
      // On the install's default mode, like the runner's other threads
      // (own-threads.ts): what it says comes from this Mac, but whoever
      // answers it may ask its agent to act.
      startedBy: { kind: 'runner', label: 'Threadbear' },
    }).st;
    st.rec.forceUnread = true;
    st.rec.preview = oneLine(text, LIMITS.previewChars);
    this.emit(st, { type: 'system.note', text });
    this.markDirty(st);
    return st.rec.id;
  }

  noticeOverOnMac(threadId: string, text: string, archive: boolean): void {
    const st = this.mustGet(threadId);
    // Without archive something in the thread is still to do (a dialog
    // still up, or the access still missing), so it stays in Needs you.
    if (archive) st.rec.forceUnread = false;
    this.emit(st, { type: 'system.note', text });
    this.markDirty(st);
    if (archive && !st.rt.turn && !st.rec.archivedAt && this.opening(threadId).text === undefined) this.update({ threadId, archived: true, archivedBy: 'threadbear', noted: true });
  }
}

// The Runner's other methods live in parts under runner/, one area each;
// they go onto its prototype here, as the class's own methods would be.
for (const part of [looseEndsPart, quietInboxPart, inboxGuessPart, nestedPart, ceilingPart, mailPart, outsidePart, coldCompactPart, labReviewPart, newThreadsPart, hibernationPart, titlesPart, highlightsPart, ciRunsPart, prWatchPart, patchesPart, editingPart, clisPart, reviewsPart, buttonsPart, approvalsPart, projectsHostPart, stoppedWorkPart, handoversPart, poolsPart, networkPart, worktreesPart, commandsPart, contextUsagePart, movesPart, warmStartPart, councilPart]) {
  for (const [key, d] of Object.entries(Object.getOwnPropertyDescriptors(part))) {
    Object.defineProperty(Runner.prototype, key, { ...d, enumerable: false });
  }
}

// answers: the asks the message answers (AskAnswer), for the app to show.
// `wakeReason`: for a message the runner sends by itself, what happened, in a few
// words ("The app restarted"), shown on the divider before the turn it
// starts ("14 h later · The app restarted", Mike 19 Nov).
// `ceiling`: the most access the thread may have when these words reach its
// agent, for words a thread with less access wrote earlier (runner/ceiling.ts).
// askViews: how the phone, the website or another Mac saw the asks its
// answers name (rule-cards.ts AskViews, from sync.ts), for rule asks.
// `outside`: outside content (an email) with nobody watching, which holds the
// thread back as its turn starts (runner/outside.ts). `notOwner`: not Mike's
// though nothing else says so (a thread's own key, the runner's release
// follow-up), so it doesn't lift that.
// `sender`: the thread an agent's send_message came from and the mode it was
// allowed at; lowered since, the send is refused here, where it's queued, so
// no wait after the tool's own check (a handover's reconnect) lets it through
// (finding 226, checkSender).
export type SendOptions = { persistentOnce?: true; fastOnce?: 'claude' | 'codex'; outside?: string; notOwner?: true; mikesAct?: true; ceiling?: PermissionMode; sender?: { threadId: string; mode: PermissionMode }; origin?: MessageOrigin; wakeReason?: string; reply?: MailReply; scheduleId?: string; preserveSchedule?: boolean; queue?: boolean; answers?: AskAnswer[]; askViews?: AskViews; editOf?: number; messageId?: string; scheduledSince?: number; videos?: PhoneVideoInput[] };

// What recheckWaitStates compares: a change to either is a new summary.
function workKeyOf(work: { what: string; line: string } | undefined): string | undefined {
  return work && `${work.what}\n${work.line}`;
}

type ScheduledDelivery = { seq: number; started: boolean; text: string; images: ImageRef[]; superseded?: false } | { superseded: true; started: true };

const DELETED_REMINDER = 'Dropped a queued reminder because its schedule was deleted.';
const SUPERSEDED_REMINDER = 'Skipped an older queued reminder because a newer reminder from the same schedule is waiting.';

function isReminder(q: QueuedSend): boolean {
  return q.origin === 'schedule';
}

// Successful output and failure output may contain consumed items; an
// empty failure report can safely be replaced by the next reminder.
function hasCheckOutput(text: string): boolean {
  const failed = text.lastIndexOf('\n\nIts check failed (');
  return text.includes(HELD_EXTRA) || text.lastIndexOf('\n\nIts check found this:') > failed || (failed >= 0 && text.indexOf('\n\n```\n', failed) >= 0);
}

// How many sub-agents a thread keeps in its summary.
const SUBAGENTS_KEPT = 20;

function publicSubagent(a: SubagentRecord): Subagent {
  const { sessionId: _s, cwd: _c, accountId: _a, ...rest } = a;
  return rest;
}

function sortByActivity(list: ThreadSummary[]): ThreadSummary[] {
  return list.sort((a, b) => (a.lastActivityAt < b.lastActivityAt ? 1 : a.lastActivityAt > b.lastActivityAt ? -1 : 0));
}

// "A", "A and B", "A, B and C".
function joinWords(words: string[]): string {
  return words.length <= 1 ? (words[0] ?? '') : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`;
}

// What clients were last told about the accounts, to tell a real change
// from a rescan that found the same list.
function accountsKey(accounts: Account[]): string {
  return JSON.stringify(accounts);
}

function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

// Opens a url action's page in the default browser. No shell: the url goes
// to `open` as one argument, so nothing in it can be read as a command, and
// it's checked again here as only a web page.
function openInBrowser(url: string): Promise<void> {
  const page = webPage(url);
  if (!page) return Promise.reject(new RpcError(ErrorCode.badParams, `Not a web page: ${url}`));
  return new Promise((resolve, reject) => {
    execFile('/usr/bin/open', [page], (err) => (err ? reject(new RpcError(ErrorCode.other, `Couldn't open ${page}: ${err.message}`)) : resolve()));
  });
}

const ACCESS_ORDER: PermissionMode[] = ['ask', 'auto', 'full'];
function moreAccess(a: PermissionMode | undefined, b: PermissionMode): PermissionMode {
  return a && ACCESS_ORDER.indexOf(a) > ACCESS_ORDER.indexOf(b) ? a : b;
}

// Mike's standing instructions as an agent is given them.
function standingText(text: string): string {
  return `The user's standing instructions (set in Threadbear, Settings > Instructions, the only place they can change: writing the file does nothing). Keep them in mind in everything you do for them:\n\n${text}`;
}

function instructionsHash(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
}

// Whether a folder that isn't there is on a disk that isn't either (an
// external drive unplugged, a share not mounted): nothing above it is left
// but the root or the place disks mount, so it may well come back. `under`
// is where those places are, for tests.
export function onMissingDisk(folder: string, under = '/'): boolean {
  let up = folder;
  while (!isDirectory(up)) {
    // A link whose target has gone, as one to a disk that isn't plugged in
    // is (Codex's review, 1 Dec 2026). One into a folder that was deleted
    // reads the same, and keeps its error: the safe side.
    if (isBrokenLink(up)) return true;
    if (path.dirname(up) === up) return true;
    up = path.dirname(up);
  }
  // Where it really is: a link to a disk's own folder left behind.
  try {
    up = fs.realpathSync(up);
  } catch {
    return true;
  }
  if (path.dirname(up) === up) return true;
  // Or the disk's own folder there, which an unmounted disk can leave
  // behind empty: /mnt/<disk>, /Volumes/<disk>, and in the folders Linux
  // mounts a user's disks in, /media/<user>/<disk> and
  // /run/media/<user>/<disk> (or the user's folder itself). A folder deleted
  // from right inside a disk that's there reads the same, and keeps its
  // error: the safe side.
  const mounts = ['Volumes', 'mnt', 'media', 'run/media'].map((m) => path.join(under, m));
  const userMounts = mounts.slice(2);
  return mounts.includes(up) || mounts.includes(path.dirname(up)) || userMounts.includes(path.dirname(path.dirname(up)));
}

function isBrokenLink(p: string): boolean {
  try {
    return fs.lstatSync(p).isSymbolicLink() && !fs.existsSync(p);
  } catch {
    return false;
  }
}

// Whether a folder is in a git checkout, by its files alone. Where it
// really is: a link to a folder inside a checkout is in it (Codex's review).
function inGitCheckout(dir: string): boolean {
  let real: string;
  try {
    real = fs.realpathSync(dir);
  } catch {
    return true;
  }
  for (let d = real; ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, '.git'))) return true;
    if (path.dirname(d) === d) return false;
  }
}

// Whether a card's follow-ups are the same rows, in the same places.
function sameRows(a: string[] | undefined, b: string[]): boolean {
  return a !== undefined && a.length === b.length && a.every((x, i) => x === b[i]);
}
