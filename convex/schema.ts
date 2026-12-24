// The live mirror the phone reads (docs/convex-backend.md, shape A). Every
// row is "the current state of X" as the owning runner last wrote it; the
// runner stays the source of truth and this is never read back by it.
// Only what a phone needs: no transcripts or tool output, and the only images
// are what an agent showed Mike on purpose or he pasted (replyImages), or a shared thread's.
import { defineSchema, defineTable } from 'convex/server';
import { v } from 'convex/values';
import { machineTimers } from '@convex-dev/state-machines';
import { commandStateV } from './commandStates';
import { moveStateV } from './moveStates';
import { requestStateV } from './requestStates';
import { clearStateV } from './clearStates';
import { boxStateV } from './boxStates';
import { requiredUnlessStepping, steppingFor } from './stepping';
import { tokenStateV } from './cloudTokenStates';
import { hostStateV } from './cloudHostStates';
import { installStateV } from './relayInstallStates';
import { grantStateV } from './boxTokenGrantStates';
import { accessRequestStateV } from './artifactAccessRequestStates';

// A thread's sharing, as the runner mirrors it (ThreadShare in
// docs/protocol.md): "link" is readable by anyone with /s/<slug>; "off"
// (since API 8) only by Mike, so his page can offer Share again. A thread
// never shared has none. "people" and `people` came from API 7 runners
// (sharing with specific people, dropped 29 Oct) and read as off.
export const shareField = v.object({
  access: v.union(v.literal('off'), v.literal('link'), v.literal('people')),
  slug: v.string(),
  people: v.optional(v.array(v.string())),
});

// Someone's email or direct message, for showing: a name, never an address,
// `app` for a chat's, and the wake's own id (runner/src/protocol.ts MailReply).
export const mailReply = v.object({ id: v.string(), from: v.string(), app: v.optional(v.string()), subject: v.optional(v.string()), text: v.optional(v.string()), at: v.optional(v.string()), url: v.optional(v.string()) });

// The phone's view of a thread, named as in docs/protocol.md's
// ThreadSummary. Written on change, coalesced, never per token.
// A reply button as a message row carries it (API 59, docs/protocol/events.md
// "Reply buttons"): what the phone and website need to draw it, never the
// brief or message behind it, which stay on the runner. target is the new
// thread's folder name or the title of the thread it messages.
export const messageButton = v.object({
  id: v.string(),
  title: v.string(),
  kind: v.union(v.literal('start'), v.literal('send')),
  target: v.optional(v.string()),
  pressedThreadId: v.optional(v.string()),
  failed: v.optional(v.string()),
});

// What a note row's pill shows on the phones and the website (API 149): its
// kind (icon and colour), amber or not, the bold headline, the quieter words
// after it and the facts its box lists, label over value. The runner works
// it out from the note's sentence as the Mac does (runner/src/note-card.ts;
// docs/protocol/moves.md, "Messages"); a row without one is a plain pill.
// API 165: `full`, what the box says when it isn't the note's whole text (the
// sentence alone, its other lines being the pill and the facts), and the
// kind `model` (a cpu), which went as "other" before.
export const NOTE_CARD_KINDS = ['hibernate', 'wake', 'archive', 'inbox', 'schedule', 'login', 'folder', 'outside', 'saved', 'model', 'other'] as const;
export type NoteCardKind = (typeof NOTE_CARD_KINDS)[number];
const noteCardFields = {
  warning: v.optional(v.boolean()),
  headline: v.string(),
  detail: v.optional(v.string()),
  facts: v.optional(v.array(v.object({ label: v.string(), value: v.string() }))),
  full: v.optional(v.string()),
};
export const noteCard = v.object({
  kind: v.union(v.literal('hibernate'), v.literal('wake'), v.literal('archive'), v.literal('inbox'), v.literal('schedule'), v.literal('login'), v.literal('folder'), v.literal('outside'), v.literal('saved'), v.literal('model'), v.literal('other')),
  ...noteCardFields,
});
// As a runner sends it: a kind this backend doesn't know is kept as "other"
// (sync.ts fitNoteCard) rather than refusing the batch.
export const noteCardSent = v.object({ kind: v.string(), ...noteCardFields });

export const usagePool = v.object({ id: v.string(), title: v.string(), accountIds: v.array(v.string()), backup: v.optional(v.record(v.string(), v.boolean())), folderKept: v.optional(v.boolean()) });
// API 107: the runner's default pool, login, model per provider and effort per
// provider, for the phone's model picker and new-thread defaults.
export const runnerDefaults = v.object({
  poolId: v.optional(v.string()),
  accountId: v.optional(v.string()),
  models: v.optional(v.record(v.string(), v.string())),
  efforts: v.optional(v.record(v.string(), v.string())),
});
// API 118: last-used new-thread picker choices synced across Mac and phones.
export const lastPickerPrefs = v.object({
  poolId: v.optional(v.string()),
  poolProviders: v.optional(v.record(v.string(), v.string())),
  models: v.optional(v.record(v.string(), v.string())),
  efforts: v.optional(v.record(v.string(), v.string())),
});
// A project's task or open question (docs/protocol/projects.md, "Tasks",
// API 122). The runner that owns the project writes them; phones read them.
const taskOwner = v.union(v.object({ kind: v.literal('you') }), v.object({ kind: v.literal('agent') }), v.object({ kind: v.literal('person'), name: v.string() }));
export const taskActivityFields = {
  id: v.string(),
  taskId: v.string(),
  kind: v.union(v.literal('created'), v.literal('updated'), v.literal('comment')),
  body: v.string(),
  by: v.union(v.literal('you'), v.literal('agent'), v.literal('librarian')),
  createdAt: v.string(),
  threadId: v.optional(v.string()),
  // The agent's provider and model, on an agent's change.
  provider: v.optional(v.string()),
  model: v.optional(v.string()),
};
export const taskActivityItem = v.object(taskActivityFields);
export const taskActivityPage = v.object({ items: v.array(taskActivityItem), before: v.optional(v.string()) });
export const projectTaskFields = {
  unlinkedThreadIds: v.optional(v.array(v.string())),
  projectIds: v.optional(v.array(v.string())),
  tags: v.optional(v.array(v.string())),
  id: v.string(),
  number: v.number(),
  projectId: v.string(),
  type: v.union(v.literal('task'), v.literal('question')),
  title: v.string(),
  state: v.union(v.literal('todo'), v.literal('doing'), v.literal('waiting'), v.literal('done'), v.literal('dropped')),
  owner: v.optional(taskOwner),
  parentId: v.optional(v.string()),
  details: v.optional(v.string()),
  answer: v.optional(v.string()),
  options: v.optional(v.array(v.object({ label: v.string(), does: v.optional(v.string()) }))),
  due: v.optional(v.string()),
  list: v.optional(v.string()),
  priority: v.optional(v.union(v.literal('urgent'), v.literal('high'), v.literal('medium'), v.literal('low'))),
  kind: v.optional(v.union(v.literal('feature'), v.literal('bug'), v.literal('chore'))),
  links: v.optional(v.array(v.object({ title: v.optional(v.string()), url: v.string() }))),
  threadIds: v.array(v.string()),
  order: v.number(),
  by: v.union(v.literal('you'), v.literal('agent'), v.literal('librarian')),
  rev: v.number(),
  createdAt: v.string(),
  updatedAt: v.string(),
  closedAt: v.optional(v.string()),
  // API 153: the fields phone:createTask left for the runner's model to fill
  // in (autoFields, docs/protocol/projects.md "Tasks"). The runner fills them
  // once and its next write drops this; an older runner may send it back.
  autoFill: v.optional(v.array(v.string())),
};
export const projectTask = v.object(projectTaskFields);

export const taskBadgeValidator = v.object({ count: v.number(), tone: v.union(v.literal('amber'), v.literal('red')) });
// API 164: a pill per saved view holding a badge colour, the open tasks it
// matches (runner/src/task-badge.ts taskBadges; docs/protocol/task-workspace.md,
// "The Tasks badge"). The heartbeat's handler keeps it to what keepTaskBadges allows.
export const TASK_BADGES_MAX = 3;
export const TASK_BADGE_VIEW_MAX = 40;
export const taskBadgesValidator = v.array(v.object({ color: v.union(v.literal('red'), v.literal('amber'), v.literal('blue')), count: v.number(), view: v.string() }));
// API 161: the open tasks of the user's an agent says it finished, each with
// the thread whose Done card it's waiting on (docs/protocol/task-workspace.md,
// "Closing on the done card").
export const AGENT_FINISHED_MAX = 100;
export const agentFinishedValidator = v.array(v.object({ taskId: v.string(), threadId: v.string() }));
// API 158: the Mac's saved task views, the whole list. Each view is open
// (`v.any()`): a view keeps keys, clauses and "or" groups a newer app wrote, so
// saveUserPrefs checks only its shape and size (runner/src/task-view-limits.ts).
const taskViewsPref = v.array(v.any());
export const userPrefsPatch = v.object({
  recentSlash: v.optional(v.array(v.string())),
  lastPicker: v.optional(lastPickerPrefs),
  accent: v.optional(v.string()),
  dictationWords: v.optional(v.array(v.string())),
  taskViews: v.optional(taskViewsPref),
});
export const userPrefsSnapshot = v.object({
  recentSlash: v.optional(v.array(v.string())),
  lastPicker: v.optional(lastPickerPrefs),
  accent: v.optional(v.string()),
  dictationWords: v.optional(v.array(v.string())),
  taskViews: v.optional(taskViewsPref),
  revs: v.record(v.string(), v.number()),
});
// API 104: a Codex login's usage resets (with when they were read, so the
// newest read wins on every runner) and the hint to use one
// (docs/protocol/settings.md, "Telling Mike about resets").
export const usageResets = v.object({ available: v.number(), nextExpiresAt: v.optional(v.string()), readAt: v.optional(v.string()) });
export const resetHint = v.object({ why: v.string(), available: v.number(), nextExpiresAt: v.optional(v.string()) });

export const threadFields = {
  threadId: v.string(),
  runnerId: v.string(),
  title: v.string(),
  cwd: v.string(),
  accountId: v.string(),
  poolId: v.optional(v.string()), // since API 107
  provider: v.string(),
  model: v.optional(v.string()),
  modelInUse: v.optional(v.string()), // since API 107
  effort: v.optional(v.string()), // since API 107
  effortInUse: v.optional(v.string()), // since API 107
  status: v.string(),
  needsYou: v.boolean(),
  unread: v.boolean(), // lastSeq > lastSeenSeq
  preview: v.string(),
  createdAt: v.string(),
  lastActivityAt: v.string(),
  lastActivityMs: v.number(), // lastActivityAt as a number, for the index
  snoozedUntil: v.optional(v.string()),
  snoozedUntilRestart: v.optional(v.boolean()),
  // What a hibernating thread waits for when it's more than a time ("\"Convex I/O\" finishes",
  // "the runner updates"), for the row (runner/src/wake-note.ts).
  wakeNote: v.optional(v.string()),
  // Back from hibernating by itself and not opened yet: the row says
  // "Woke up" (docs/protocol.md, ThreadSummary.woke).
  woke: v.optional(v.object({ at: v.string(), since: v.optional(v.string()) })),
  // Who started it, when that wasn't Mike: the row's byline
  // (docs/protocol/threads.md, "Who started a thread"). Since API 22.
  startedBy: v.optional(v.object({ kind: v.string(), label: v.string(), icon: v.optional(v.string()), why: v.optional(v.string()) })),
  // What Mike last said to it, one line: the row's "You: ..."
  // (docs/protocol/threads.md, "What Mike last asked"). Since API 31.
  asked: v.optional(v.string()),
  // The recap box's text, from API 70. The box went on 11 Nov; kept so rows that have it still load.
  recap: v.optional(v.string()),
  // The librarian's search words, space-separated: phone:search matches them
  // (runner/src/keywords.ts). Since API 74.
  keywords: v.optional(v.string()),
  archivedAt: v.optional(v.string()),
  // Mike starred it: the phone's Starred section. Since API 27.
  starredAt: v.optional(v.string()),
  coordinatorProjectId: v.optional(v.string()),
  costUsd: v.optional(v.number()),
  projects: v.optional(v.array(v.object({ id: v.string(), title: v.string() }))),
  working: v.optional(v.string()), // the working line: what the CLI is doing in the background
  earliestSeq: v.optional(v.number()), // seq of the thread's first text message, for "Load earlier messages"
  // Whether anyone with the /s/<slug> link can read it (docs/website.md,
  // "Sharing"). Absent: never shared.
  share: v.optional(shareField),
  // The open card of asks from the agent's end_turn (docs/protocol/needs-you.md,
  // "Needs you"), since API 14: what Mike has to do, which the phone shows
  // under the reply with its options as buttons. asksSeq says which card a
  // picked answer belongs to. Only links the phone can open (web pages,
  // thread:<id>, review:<id>): it can't open a file on the Mac.
  asks: v.optional(
    v.array(
      v.object({
        action: v.string(),
        why: v.optional(v.string()),
        reply: v.optional(v.string()),
        options: v.optional(v.array(v.string())),
        // What each option does if Mike picks it (end_turn's { label, does }),
        // one per option: the Mac's relay card draws the answers as rows with
        // these under them, as it does for its own runner's threads. Since API 64.
        optionNotes: v.optional(v.array(v.string())),
        // A rule card's change in parts (the runner's rule-cards.ts), which an
        // app draws in a block of its own in place of the ask's words: the
        // question, the rule line taken out and the lines put in, each plain
        // text. The words in `action` say all of it too. Since API 150.
        rule: v.optional(v.object({ title: v.string(), remove: v.optional(v.array(v.string())), add: v.optional(v.array(v.string())) })),
        suggested: v.optional(v.number()),
        links: v.optional(v.array(v.object({ title: v.string(), url: v.string() }))),
        ticked: v.optional(v.boolean()),
        // Run on the card's command (API 71). Taken out 14 Nov 2026: no runner sends it
        // now, but rows from before can still have it, so it stays until a schema tidy.
        run: v.optional(v.object({ command: v.string(), buttonId: v.string(), cwd: v.optional(v.string()), running: v.optional(v.boolean()), failed: v.optional(v.string()) })),
      }),
    ),
  ),
  asksSeq: v.optional(v.number()),
  // A finished turn's suggested follow-ups (end_turn's `next`), since API 14.
  next: v.optional(v.array(v.string())),
  // "one" when `next` items are mutually exclusive directions (API 103); absent means multi-pick.
  nextPick: v.optional(v.literal('one')),
  // Index into `next` of the agent's recommendation when nextPick is "one" (API 103).
  nextSuggested: v.optional(v.number()),
  // Retired 23 Dec 2026: why each of `next` was suggested (API 163). Nothing
  // draws it; kept for an older runner's rows and ones already stored.
  nextNotes: v.optional(v.array(v.string())),
  // The done card's loose ends (docs/protocol/threads.md, "Loose ends"; experiment
  // looseEnds), since API 73: what the runner found still open on a thread
  // whose last turn needs nothing, for the phone's done card. kind is
  // unlanded, uncommitted, unpushed, unmerged, thread, scheduled or open, and a later
  // one shows as its text; threadId for a thread one, at (ISO) for a
  // booked check-in.
  looseEnds: v.optional(v.array(v.object({ kind: v.string(), text: v.string(), threadId: v.optional(v.string()), at: v.optional(v.string()) }))),
  // The done card's Tasks strip (docs/protocol/task-workspace.md, "On the
  // phone and the website"), since API 145, only with the Tasks experiment
  // on: the user's tasks an agent finished here, which close when they
  // archive it unless unticked (`on`). `offers` (its "Track: " rows) was
  // retired on 18 Dec 2026 and is no longer written; kept for old rows.
  doneTasks: v.optional(
    v.object({
      closes: v.array(v.object({ taskId: v.string(), number: v.number(), title: v.string(), on: v.boolean() })),
      offers: v.optional(v.array(v.object({ text: v.string(), number: v.optional(v.number()) }))),
    }),
  ),
  // The turn (its id's first 8 characters, as message rows have it) that
  // the row's done-card fields describe, `review` and `looseEnds`, since
  // API 76: another Mac's relay puts them on that turn's end only, not on an
  // older one whose rows have come while the new turn's haven't yet.
  cardTurn: v.optional(v.string()),
  // Another lab's review of the last turn's change and what was done about
  // each finding (docs/protocol.md, LabReviewLedger, the turn.completed's
  // `review`), since API 76: while that turn is the last word, so another
  // Mac draws its ledger row as this runner's does. Text scrubbed and cut.
  review: v.optional(
    v.object({
      reviewer: v.string(),
      independent: v.boolean(),
      rounds: v.number(),
      threadId: v.string(),
      passed: v.boolean(),
      unstructured: v.optional(v.boolean()),
      unchecked: v.optional(v.boolean()),
      findings: v.array(
        v.object({
          id: v.number(),
          round: v.number(),
          severity: v.string(),
          claim: v.string(),
          where: v.optional(v.string()),
          case: v.optional(v.string()),
          outcome: v.optional(v.string()),
          note: v.optional(v.string()),
        }),
      ),
    }),
  ),
  // The thread's patch link buttons (url actions, docs/protocol/patches.md
  // "Patches"), since API 28: the phone shows them and opens them itself.
  // icon is an SF Symbol.
  links: v.optional(v.array(v.object({ title: v.string(), url: v.string(), icon: v.optional(v.string()) }))),
  // What the phone's sections need to match the Mac's (app ThreadSections),
  // since API 15: what the last turn said it needs, the design reviews
  // waiting on Mike, and whether it's waiting for a login with room.
  needs: v.optional(v.union(v.literal('you'), v.literal('nothing'))),
  pendingReviews: v.optional(v.number()),
  waitingForRoom: v.optional(v.object({ until: v.string(), accountId: v.optional(v.string()) })),
  // Its last turn couldn't reach the API (the internet went), and it
  // carries on by itself once the runner can, since API 34: the phone's
  // row says "Waiting for connection" rather than Failed.
  waitingForNetwork: v.optional(v.object({ since: v.string() })),
  // A council under way in the thread, for the stage bar the phone and the
  // website draw (docs/protocol/threads.md, "A council"), since API 157:
  // its stage, when it started, the attack round when there's a third,
  // whether it's finishing early, whether Finish now still does anything,
  // and a few words per model. A string stage, so a newer one doesn't turn
  // the row down.
  council: v.optional(
    v.object({
      stage: v.string(),
      startedAt: v.string(),
      round: v.optional(v.number()),
      finishing: v.optional(v.boolean()),
      canFinish: v.optional(v.boolean()),
      models: v.array(v.object({ name: v.string(), status: v.string(), active: v.optional(v.boolean()), out: v.optional(v.boolean()) })),
    }),
  ),
  // Whose email or message woke it from a wait in words, while another Mac
  // may still put it back ("Not it, keep waiting"; docs/protocol/hibernation.md),
  // since API 173.
  keepWaiting: v.optional(v.object({ id: v.string(), from: v.string(), app: v.optional(v.string()) })),
  // Whom a hibernating thread waits for, for another Mac's waiting card,
  // since API 173 too: only a wait on a person, and not in a private folder.
  wakeWhen: v.optional(v.object({ said: v.string(), topic: v.optional(v.string()), person: v.string(), agent: v.optional(v.boolean()), watched: v.optional(v.boolean()) })),
  // What it's waiting on, worked out by its runner for every app to draw
  // (docs/protocol/needs-you.md, "Wait state"). Since API 99; a string, so a
  // state a newer runner adds doesn't turn the row down.
  waitState: v.optional(v.string()),
  // When the turn under way started, for a working row's timer. Since API 170.
  turnStartedAt: v.optional(v.string()),
  // The approval or question the thread is waiting on, if any (step 2).
  pendingApproval: v.optional(
    v.union(
      v.object({
        approvalId: v.string(),
        kind: v.literal('approval'),
        // The approval.requested event's seq (API 44), so the main Mac's
        // runner can place the card in another runner's transcript.
        seq: v.optional(v.number()),
        name: v.string(),
        title: v.string(),
        options: v.array(v.string()),
        inputSummary: v.optional(v.string()),
        // Claude's ExitPlanMode card: the seq of the plan row it waits on
        // (API 72), so the phone shows that plan and never an older one.
        planSeq: v.optional(v.number()),
        // What made it ask, in a sentence (API 113): Auto's safety check,
        // a rule, a hook.
        reason: v.optional(v.string()),
      }),
      v.object({
        approvalId: v.string(),
        kind: v.literal('question'),
        seq: v.optional(v.number()),
        questions: v.array(
          v.object({
            question: v.string(),
            header: v.optional(v.string()),
            multiSelect: v.boolean(),
            options: v.array(v.object({ label: v.string(), description: v.optional(v.string()) })),
          }),
        ),
      }),
      // An agent asking for a secret (API 35, docs/protocol/threads.md "Secrets"):
      // `key` is the runner's X25519 public key, which the phone seals its
      // answer to, so the value never reaches this deployment in the clear.
      v.object({
        approvalId: v.string(),
        kind: v.literal('secret'),
        seq: v.optional(v.number()),
        label: v.string(),
        reason: v.string(),
        placeholder: v.optional(v.string()),
        key: v.string(),
      }),
    ),
  ),
};

// Which list a thread is in on the phone, worked out by the runner so the
// phone and the Mac app agree: "inbox", "hibernating" (snoozed) or "den"
// (archived). A starred thread that's snoozed stays in "inbox", as Starred
// is at the top of the phone's inbox.
// A following runner's failed update to main, in its heartbeat (API 91).
// A runner's own screen (API 132, the runner screens experiment, taken
// out on 19 Dec 2026): an older runner's heartbeat may still send it, and a
// row may still hold one, so both still take it. Nothing reads it.
export const screenKept = v.object({ state: v.string(), needs: v.optional(v.array(v.string())), message: v.optional(v.string()), host: v.optional(v.string()), port: v.optional(v.number()) });

export const updateFailedValidator = v.object({
  kind: v.union(v.literal('build'), v.literal('backend')),
  commit: v.string(),
  subject: v.string(),
  error: v.string(),
  logFile: v.string(),
});

export const views = ['inbox', 'hibernating', 'den'] as const;

// A move's states, in order (docs/protocol/moves.md, "Moving a thread to another runner").
export const moveStates = ['asking', 'ready', 'packing', 'unpacking', 'claimed', 'done', 'failed', 'cancelled'] as const;

// Named as well as the default, so the state machines (machines.ts) can be
// defined against it.
export const appSchema = defineSchema({
  // Keep the PNG off the rows the Live pages list reads.
  artifactCards: defineTable({ png: v.bytes() }),

  // The gate and access-status poll only need the metadata, even on old links.
  artifactBodies: defineTable({ html: v.string() }),

  // One current version of each uploaded HTML artifact (API 109, file storage +
  // private/public visibility since API 110, optional component tables since API 121).
  // Legacy rows default to public. The backfill moves their HTML off this row.
  artifacts: defineTable({
    previewId: v.optional(v.id('artifactCards')),
    previewVersion: v.optional(v.number()),
    slug: v.string(),
    title: v.string(),
    html: v.optional(steppingFor('artifactBodies') ? v.string() : v.null()),
    bodyId: v.optional(v.id('artifactBodies')),
    storageId: v.optional(v.id('_storage')),
    bytes: v.optional(v.number()),
    digest: v.optional(v.string()),
    visibility: v.optional(v.union(v.literal('private'), v.literal('public'))),
    hasTables: v.optional(v.boolean()),
    // Bumped when the page's last table is taken out: owner tokens from an
    // earlier generation stop working (API 121).
    dataEpoch: v.optional(v.number()),
    source: v.optional(v.string()),
    updatedAt: v.optional(v.number()),
    // Last time an access-request push went out for this page (API 129), so
    // repeated visitors can't flood the owner's phone.
    lastAccessPushAt: v.optional(v.number()),
  })
    .index('by_slug', ['slug'])
    .index('by_source', ['source'])
    .index('by_storageId', ['storageId']),
  // Visitor requests to view a private hosted HTML page (API 129), managed by
  // artifactAccessRequestMachine.ts.
  artifactAccessRequests: defineTable({
    slug: v.string(),
    artifactTitle: v.string(),
    // Opaque push thread-id derived from slug so the raw slug never leaves the deployment.
    pushId: v.string(),
    // eslint-disable-next-line machines/no-optional-on-machine-tables -- Visitor name is optional user-supplied metadata in every state.
    requesterName: v.optional(v.string()),
    sourceHash: v.string(),
    globalSourceHash: v.string(),
    requestedAt: v.number(),
    requestState: accessRequestStateV,
    requestStateTimers: machineTimers,
  })
    .index('by_slug_state', ['slug', 'requestState.kind'])
    .index('by_slug_sourceHash_state', ['slug', 'sourceHash', 'requestState.kind'])
    .index('by_state_requestedAt', ['requestState.kind', 'requestedAt'])
    .index('by_sourceHash_requestedAt', ['sourceHash', 'requestedAt'])
    .index('by_globalSourceHash_requestedAt', ['globalSourceHash', 'requestedAt'])
    .index('by_slug_requestedAt', ['slug', 'requestedAt'])
    .index('by_requestedAt', ['requestedAt']),
  // One-use 30 s view tickets minted by POST /a/auth so a browser signed in to
  // Threadbear can load a private artifact at its clean /a/<slug> URL.
  artifactViews: defineTable({
    ticketHash: v.string(),
    slug: v.string(),
    // The browser sign-in the ticket was traded for (API 121), so an owner
    // token minted from it ends when that sign-in is revoked.
    tokenId: v.optional(v.id('tokens')),
    expiresAt: v.number(),
  })
    .index('by_ticketHash', ['ticketHash'])
    .index('by_expiresAt', ['expiresAt'])
    // A sign-in's tickets, oldest first: at most a few live at once, and
    // dropped when it's revoked (Daybreak 247).
    .index('by_tokenId_expiresAt', ['tokenId', 'expiresAt']),
  // Short-lived owner capability tokens scoped strictly to one artifact's
  // /a/<slug>/data endpoint, minted when a signed-in owner loads a page with tables.
  artifactDataTokens: defineTable({
    tokenHash: v.string(),
    slug: v.string(),
    tokenId: v.id('tokens'),
    epoch: v.number(),
    expiresAt: v.number(),
  })
    .index('by_tokenHash', ['tokenHash'])
    .index('by_slug', ['slug'])
    .index('by_expiresAt', ['expiresAt'])
    // A sign-in's owner tokens, oldest first: a few a page and a few dozen
    // in all live at once, dropped when it's revoked (Daybreak 247).
    .index('by_tokenId_expiresAt', ['tokenId', 'expiresAt']),
  // Private, completed intervals from Fly's event history. A gap is unknown.
  // The owner's cloud runner (cloudHost.ts, docs/cloud-runner.md): one row
  // at most, from the moment it's asked for until nothing of it is left on
  // Fly, its lifecycle on a machine (cloudHostMachine.ts).
  cloudHosts: defineTable({
    runnerId: v.string(),
    name: v.string(),
    // The main Mac's own id, which a runner key can never be for.
    ownerRunnerId: v.string(),
    // The Fly app that's its alone, who pays for it as Fly names them, and where it is.
    app: v.string(),
    org: v.string(),
    region: v.string(),
    url: v.string(),
    disk: v.string(),
    // The release its first boot installs.
    commit: v.string(),
    // The app's Fly key and the machine's boot token, under BOX_SEAL_KEY
    // (cloudHost.ts). Empty once there's nothing on Fly to reach.
    sealed: v.string(),
    keyExpiresAt: v.number(),
    // What its machine trades for its runner key. Empty once the runner has checked in.
    bootTokenHash: v.string(),
    // Its runnerKeys row: a place kept for it, until its machine gives that a hash.
    keyId: v.id('runnerKeys'),
    // While an action is asking Fly for something (cloudHost.ts begin). 0 when none is.
    busyUntil: v.number(),
    createdAt: v.number(),
    hostState: hostStateV,
    hostStateTimers: machineTimers,
  }).index('by_bootTokenHash', ['bootTokenHash']),
  cloudIntervals: defineTable({
    machineId: v.string(),
    from: v.number(),
    until: v.number(),
    running: v.boolean(),
  }).index('by_machine_until', ['machineId', 'until']),
  // One row per runner (the Mac, Tinker Desk later), written every minute.
  // A phone treats one not seen for 3 minutes as offline.
  runners: defineTable({
    runnerId: v.string(),
    name: v.string(),
    version: v.string(),
    release: v.optional(v.string()),
    lastSeenAt: v.number(),
    startedAt: v.string(),
    draining: v.boolean(),
    threadCount: v.number(),
    usagePools: v.optional(v.array(usagePool)), // since API 101
    defaults: v.optional(runnerDefaults), // since API 107
    // Whether Mike is at this Mac (the Mac app connected and the keyboard or
    // mouse used in the last two minutes), from sync:setPresence (API 3).
    // Only believed while lastSeenAt is recent: a sleeping Mac counts as away.
    atMac: v.optional(v.boolean()),
    atMacAt: v.optional(v.number()),
    // An SF Symbol for the runner's Mac ("laptopcomputer", "macmini"), so
    // lists can tell runners apart at a glance (API 10).
    icon: v.optional(v.string()),
    // "memory" or "disk" while one's running low (API 45), for the website's
    // runner tiles. On this row since it rarely changes; the figures have a
    // row of their own (runnerStats), read only by the Runners view.
    pressure: v.optional(v.string()),
    // Set while this runner isn't following GitHub's main properly (API 67,
    // runner/src/follow-origin.ts): why, in a sentence or two, for the main
    // Mac's Updates panel and the canary.
    followProblem: v.optional(v.string()),
    // Set while this following runner's update to main has failed (API 91,
    // runner/src/fix-update.ts): the main Mac's runner starts the fix thread
    // there, rather than this runner asking it to on a card.
    updateFailed: v.optional(updateFailedValidator),
    // Its own screen, from the runner screens experiment (taken out): left on
    // older rows until their runner's next heartbeat, which drops it.
    screen: v.optional(screenKept),
    taskWorkspace: v.optional(v.boolean()),
    // API 159: it reads the website's saved view sentences (a `parseView`
    // command, phone:parseView). Only with taskWorkspace; never a box's.
    parseView: v.optional(v.boolean()),
    // API 175: it answers a phone's or browser's prStates commands (phone:prStates). Never a box's.
    prStates: v.optional(v.boolean()),
    // API 177: it answers a task's Ask librarian box (phone:askTask). Only with taskWorkspace; never a box's.
    askTask: v.optional(v.boolean()),
    // API 148: how many open tasks are overdue, due today or urgent, and red
    // when any is overdue (runner/src/task-badge.ts), for the Tasks button on
    // the phone and the website. Absent when none is.
    taskBadge: v.optional(taskBadgeValidator),
    // API 164: the saved views' badges, red, amber, blue (taskBadgesValidator).
    // [] when the views hold badges that count nothing, or none any more;
    // absent from a runner before, or with Tasks off.
    taskBadges: v.optional(taskBadgesValidator),
    // API 161: the tasks the phone's and website's Tasks say "Agent finished"
    // on, at most AGENT_FINISHED_MAX. Absent when none is or Tasks is off.
    agentFinished: v.optional(agentFinishedValidator),
    // Its active schedules have been copied to scheduleWakes (API 45), once.
    wakesSeeded: v.optional(v.boolean()),
    // How a Mac app reaches this runner to open one of its threads (API 12):
    // wss://<MagicDNS name>:<port>/rpc, only on the tailnet (sync.rpcUrl).
    rpcUrl: v.optional(v.string()),
    // Its last heartbeat came with the owner key (docs/protocol/keys.md, "Runner
    // keys"), so it's the main Mac: a phone's new thread goes there first.
    byOwner: v.optional(v.boolean()),
    // A thread's box on a virtual runner (docs/virtual-runners.md), not a
    // machine: hidden from the Runs-on menu and Settings' machine list. Set
    // when the box is made; a heartbeat keeps it.
    box: v.optional(v.object({ serviceId: v.id('runnerServices') })),
    // Whether this runner gets the main Mac's memory (API 144, memorySync.ts):
    // the owner's word alone (sync:setRunnerMemoryAccess), never the
    // runner's. Absent: never chosen, which gets nothing. A heartbeat keeps
    // it; a new or revoked key of its own clears it.
    memoryAccess: v.optional(v.union(v.literal('on'), v.literal('off'))),
  }).index('by_runnerId', ['runnerId']),

  // The box image main's workflow last promoted for a Fly app, by digest:
  // what a virtual runner that follows main boots (boxImage.ts). One row an app.
  // One bounded cache and admission window for the public promotion endpoint.
  boxImageVerification: defineTable({
    keys: v.string(),
    missingKids: v.array(v.object({ kid: v.string(), at: v.number() })),
    fetchedAt: v.number(),
    refreshToken: v.string(),
    refreshAfter: v.number(),
  }),
  boxImages: defineTable({
    app: v.string(),
    image: v.string(),
    // The main commit the workflow ran on, from its OIDC token.
    commit: v.string(),
    // That token's iat (seconds): promotions only go forward.
    issuedAt: v.number(),
    promotedAt: v.number(),
  }).index('by_app', ['app']),
  // Virtual runners (docs/virtual-runners.md, decision 2): one row each, a
  // service that starts a box per thread on a provider as needed.
  runnerServices: defineTable({
    name: v.string(),
    // Which adapter (convex/boxProviders/<provider>.ts, boxService.ts PROVIDERS): 'fly'.
    provider: v.string(),
    box: v.object({ cpus: v.number(), memoryMb: v.number() }),
    // The OCI image every box starts from (the runner in box mode), pinned
    // by digest, or registry.fly.io/<FLY_APP>:latest for one that follows
    // main: its boxes boot the digest promoted then (boxImage.ts), never the tag.
    image: v.string(),
    region: v.optional(v.string()),
    // Defaults in BOX_LIMITS (boxes.ts): 5 boxes awake at once, sleep after
    // 10 idle minutes, 8 awake hours a box a day, saves of archived threads
    // kept 14 days.
    limits: v.object({ maxBoxes: v.number(), idleSleepMinutes: v.number(), maxAwakeHoursPerDay: v.number(), deleteAfterDays: v.number() }),
    createdAt: v.number(),
  }),

  // One per thread on a virtual runner, for the thread's life (decision 3):
  // every box that ever runs the thread uses its runnerId, and each new box
  // gets a fresh box key that replaces the last one's (boxes.ts exchange).
  // Its lifecycle is its state machine (boxMachine.ts).
  boxes: defineTable({
    serviceId: v.id('runnerServices'),
    threadId: v.string(),
    runnerId: v.string(),
    provider: v.string(),
    // The provider's id for the box running now, once it has made one.
    providerBoxId: v.optional(v.string()),
    boxState: boxStateV,
    boxStateTimers: machineTimers,
    // The SHA-256 of the one boot token that may start a box now (single
    // use, BOOT_MS), and of the box key in use. Never the plain values.
    bootTokenHash: v.optional(v.string()),
    bootExpiresAt: v.optional(v.number()),
    boxKeyHash: v.optional(v.string()),
    // The last exchange (boxes.ts exchange): its boot token's hash and when
    // that token would have expired, so the same box asking again (its
    // answer lost) gets the same answer, never another box.
    exchanged: v.optional(v.object({ bootHash: v.string(), until: v.number() })),
    // Each boot token is for one attempt at a box, numbered from 1
    // (`boxAttempt`, the newest minted): the token's, the key's (the box
    // that traded it) and the provider box's. A loss reported for an
    // attempt ends what was that attempt's or older (boxMachine.ts lostBox).
    boxAttempt: v.optional(v.number()),
    bootAttempt: v.optional(v.number()),
    keyAttempt: v.optional(v.number()),
    providerAttempt: v.optional(v.number()),
    // Its runner's last heartbeat (sync:heartbeat), which renews the lease.
    lastHeartbeatAt: v.optional(v.number()),
    // Awake time on `day` (UTC, YYYY-MM-DD), added as it leaves awake.
    awakeToday: v.optional(v.object({ day: v.string(), ms: v.number() })),
    // The thread saved out of the box (decision 7), sealed with its thread
    // key by the box: the last one only.
    // `attempt`: the box that made it (boxMachine.ts saveOf).
    save: v.optional(v.object({ storageId: v.id('_storage'), at: v.number(), bytes: v.number(), attempt: v.optional(v.number()) })),
    // The per-thread key a box seals its saves with, itself sealed under
    // BOX_SEAL_KEY (boxes.ts seal). Handed only to this thread's boxes.
    sealedThreadKey: v.string(),
    // Fixed by the owner when the thread starts, never from what a box writes
    // (decision 11): the address without credentials.
    repo: v.object({ origin: v.string(), subfolder: v.string(), baseBranch: v.string() }),
    // Which Claude login the box runs on: its cloudTokens row's `login`.
    login: v.string(),
    // The size the newest attempt's box was made at (boxService.ts
    // claimAttempt), which says whether it can pause: the virtual runner's
    // size may change after.
    size: v.optional(v.object({ attempt: v.number(), cpus: v.number(), memoryMb: v.number() })),
    // A message wants it awake, but its virtual runner has maxBoxes up: it
    // wakes, oldest first, when one sleeps or goes (boxes.ts wakeWaiting).
    wantsWakeAt: v.optional(v.number()),
    // The service's action calling the provider for this box now, so two
    // never overlap (a sleep's suspend and a wake's start); another waits.
    op: v.optional(v.object({ id: v.string(), name: v.string(), until: v.number() })),
    // Mike woke it past its day's hours on this day (UTC, boxes.ts wakePastHours).
    hoursWaivedOn: v.optional(v.string()),
    // A message wants it awake but it's been up its day's hours: it waits
    // for the day after this one (UTC), apart from those waiting for room.
    waitsForHours: v.optional(v.string()),
    // A pause of attempt `attempt`'s box that failed `n` times in a row: the
    // billing guard tries again after `next` (boxService.ts suspendFailed).
    // `providerBoxId`: the machine, as two can share an attempt (a duplicate).
    suspendFails: v.optional(v.object({ attempt: v.number(), providerBoxId: v.optional(v.string()), n: v.number(), next: v.number() })),
    // Asleep or shelved with work newer than its save, and unable to pause:
    // kept running (never deleted with that work in it) since then, and asked
    // to save again on a backoff (`saveAsks`) until it does (boxService.ts).
    keptRunningSince: v.optional(v.number()),
    saveAsks: v.optional(v.object({ n: v.number(), next: v.number() })),
    // No heartbeat since then, but the provider hasn't said the box is gone
    // (boxService.ts checkBox): kept, its key working, until it says so.
    unreachableSince: v.optional(v.number()),
    // The provider's id for the machine that traded the key holder's boot
    // token (boxes.ts exchange, `machineId`): the key holder's machine,
    // whatever else is tagged with its attempt. Unknown for a box that
    // didn't say, which keeps every machine of its attempt protected.
    keyMachineId: v.optional(v.string()),
    // While the key holder's machine isn't made sure of (unknown, with more
    // than one machine of its attempt, or known only by the others being
    // gone; boxService.ts identify): the machines a wake has tried in turn
    // (`pickedFor`: the wake, by its `since`, that made the last pick), the one
    // resumed with no other of its attempt running (a key heartbeat after
    // that says it's the holder, sync.ts heartbeat), and `surfaced` once a
    // wake or its resumed box ended with it still unresolved (shown on the
    // thread, RemoteRunner.box.unsure).
    unsure: v.optional(v.object({ since: v.number(), tried: v.array(v.string()), pickedFor: v.optional(v.number()), resumed: v.optional(v.object({ machine: v.string(), at: v.number() })), surfaced: v.optional(v.boolean()) })),
    // Attempts whose boxes may hold work newer than the newest save each
    // made (invariant W, boxMachine.ts holdsWork).
    workAttempts: v.optional(v.array(v.number())),
    // When the billing guard last saw each attempt's machine (boxService.ts
    // observe), so each is charged from its own last observation; and
    // (seenRunningAt) when it last saw a machine of it running while its row
    // isn't in a running state: it counts toward maxBoxes then (invariant M).
    observedAt: v.optional(v.array(v.object({ providerBoxId: v.string(), at: v.number() }))),
    seenRunningAt: v.optional(v.number()),
    // When its archived thread was deleted from the app (boxes.ts deleteThread):
    // blocks any stale wake, skips deleteAfterDays, and lets archive completion
    // or timeout trigger cleanup even past deleteNow's retry window.
    // eslint-disable-next-line machines/no-optional-on-machine-tables -- cross-state delete marker set when an archived thread is deleted in archiving/destroying/retiring/shelved/gone/expired
    deletedAt: v.optional(v.number()),
    createdAt: v.number(),
  })
    .index('by_threadId', ['threadId'])
    .index('by_runnerId', ['runnerId'])
    .index('by_boot_hash', ['bootTokenHash'])
    .index('by_box_key', ['boxKeyHash'])
    .index('by_box_state', ['boxState.kind'])
    .index('by_service_state', ['serviceId', 'boxState.kind'])
    // Boxes waiting on a login's cloud token (needsToken), released when one is set.
    .index('by_login_state', ['login', 'boxState.kind'])
    .index('by_service_wants', ['serviceId', 'wantsWakeAt'])
    .index('by_service_hours', ['serviceId', 'waitsForHours'])
    .index('by_kept', ['keptRunningSince'])
    .index('by_service_seen', ['serviceId', 'seenRunningAt'])
    .index('by_save', ['save.storageId']),

  // A Claude login's year-long token for boxes (decision 10), made with
  // `claude setup-token` and sealed under BOX_SEAL_KEY: a data export or
  // backup doesn't carry it in the clear. Only boxes:exchange unseals it,
  // for a box of a thread on that login.
  // A provider machine whose delete failed (boxService.ts deleteFailed): it's
  // tried again after `next`, so one that keeps failing doesn't hold up the
  // rest. Gone once a delete works or the machine is.
  boxDeleteBackoff: defineTable({
    serviceId: v.id('runnerServices'),
    providerBoxId: v.string(),
    n: v.number(),
    next: v.number(),
  })
    .index('by_box', ['providerBoxId'])
    .index('by_service', ['serviceId']),

  // A reaper step queued for a provider machine (boxService.ts reapOne), so
  // the next pass doesn't queue a second for it. Gone when it ends, or
  // taken as stale after REAP_PENDING_MS.
  // `job`: which queued step it is (unique, made by the pass that queued it), so an older step ending doesn't clear a newer one's mark.
  // Machines a delete fence has decided to delete (boxService.ts reapStep,
  // deleteFence), one row each, `at` when it was decided, until the
  // provider's delete succeeds or a listing taken after `at` has it no
  // more: none may take the key (boxes.ts claimBoot), nor be named the key
  // holder's by a heartbeat (sync.ts heardFrom).
  boxCondemned: defineTable({ boxId: v.id('boxes'), providerBoxId: v.string(), attempt: v.number(), at: v.number() })
    .index('by_box_attempt', ['boxId', 'attempt'])
    .index('by_machine', ['providerBoxId']),
  reapQueued: defineTable({ providerBoxId: v.string(), at: v.number(), job: v.optional(v.string()) }).index('by_box', ['providerBoxId']),

  boxTokenGrants: defineTable({
    boxId: v.id('boxes'), login: v.string(), keyHash: v.string(), sealedToken: v.string(), grantState: grantStateV,
  }).index('by_box', ['boxId']).index('by_login_state', ['login', 'grantState.kind', 'grantState.afterSetAt']),

  cloudTokens: defineTable({
    login: v.string(),
    sealed: v.string(),
    // When the token was made (it lasts a year), and when it was set here.
    madeAt: v.number(),
    setAt: v.number(),
    // Its lifecycle (cloudTokenMachine.ts): valid, or dead once a box's
    // turn on it was refused. Since API 94.
    tokenState: requiredUnlessStepping('tokenState', tokenStateV),
  }).index('by_login', ['login']),

  // Runner keys (docs/protocol/keys.md, "Runner keys"): each authenticates as its
  // runnerId alone, where the owner key (RUNNER_KEY) can do everything. Only
  // the SHA-256 of a key is kept; the plain key goes back once, to the owner
  // that made it (sync:addRunnerKey). Making another for the same runner
  // revokes the one before.
  runnerKeys: defineTable({
    runnerId: v.string(),
    keyHash: v.string(),
    name: v.string(),
    createdAt: v.number(),
    revokedAt: v.optional(v.number()),
  })
    .index('by_hash', ['keyHash'])
    .index('by_runnerId', ['runnerId'])
    .index('by_revokedAt', ['revokedAt']),

  // The logins each runner key's runner shares with the main Mac, by
  // provider and email (lowercase), written by the owner key alone
  // (sync:setRunnerLogins, `tb runner logins`). sync:sharedUsage goes by
  // these, never by the accounts rows a runner key writes for itself, which
  // say whatever that key likes (docs/protocol/keys.md, "Runner keys").
  runnerLogins: defineTable({
    runnerId: v.string(),
    provider: v.string(),
    email: v.string(),
    at: v.number(),
  }).index('by_runnerId', ['runnerId']),

  // Runner ids the main key has named as its own (sync:addRunnerKey's
  // ownerRunnerId), so the audit can flag a runner key made for one.
  ownerRunnerIds: defineTable({
    runnerId: v.string(),
    at: v.number(),
  }).index('by_runnerId', ['runnerId']),

  // One small row per thread, just what a sidebar row shows (API 12), so a
  // Mac app can list other runners' threads without the busy fields of
  // `threads`: a runner writes a row only when one of these changes, apart
  // from preview and lastActivityAt, which ride along but never cause a
  // write (docs/archive/step6-plan.md, part 2).
  threadIndex: defineTable({
    runnerId: v.string(),
    threadId: v.string(),
    title: v.string(),
    cwd: v.string(),
    accountId: v.string(),
    poolId: v.optional(v.string()), // since API 101
    provider: v.string(),
    model: v.optional(v.string()),
    status: v.string(),
    needsYou: v.boolean(),
    unread: v.boolean(),
    preview: v.string(),
    createdAt: v.string(),
    lastActivityAt: v.string(),
    snoozedUntil: v.optional(v.string()),
    archivedAt: v.optional(v.string()),
    starredAt: v.optional(v.string()), // since API 27
    coordinatorProjectId: v.optional(v.string()), // since API 102
    // Who started it, when that wasn't Mike: the row's byline. Since API 23.
    startedBy: v.optional(v.object({ kind: v.string(), label: v.string(), icon: v.optional(v.string()), threadTitle: v.optional(v.string()), why: v.optional(v.string()) })),
    // What Mike last said to it, one line: the Mac row's "You: ...". Since API 32.
    asked: v.optional(v.string()),
    // What Mike first asked it, one line, for the Feed (API 96). The Feed
    // was taken out on 23 Nov 2026 and runners stopped sending it, so
    // nothing reads it; runners from before still send it, and old rows
    // have it, so it stays until a schema tidy.
    request: v.optional(v.string()),
    recap: v.optional(v.string()), // the recap box's, gone 11 Nov; kept so old rows load
    keywords: v.optional(v.string()), // the librarian's search words, since API 74
    // Its access mode, so another Mac's composer shows it. Since API 88.
    permissionMode: v.optional(v.string()),
    // What it's waiting on (docs/protocol/needs-you.md, "Wait state"), so
    // another Mac sorts it as its own runner does. Since API 99.
    waitState: v.optional(v.string()),
    turnStartedAt: v.optional(v.string()), // since API 170
    // Since API 29: when the backend last wrote the row, so a watching
    // runner reads only rows changed since its last answer
    // (sync:threadIndexSince), and `deleted` marks a thread that's gone,
    // kept for a day so watchers hear of it (pruneOld drops it then).
    updatedMs: v.optional(v.number()),
    deleted: v.optional(v.boolean()),
  })
    .index('by_runnerId', ['runnerId'])
    .index('by_runner_thread', ['runnerId', 'threadId'])
    .index('by_runner_updated', ['runnerId', 'updatedMs'])
    .index('by_deleted_updated', ['deleted', 'updatedMs'])
    // Whether another runner already lists a thread id (sync.ts claimable).
    .index('by_threadId', ['threadId'])
    // A runner key's live rows, for its cap (sync.ts setThreadIndex).
    .index('by_runner_deleted', ['runnerId', 'deleted']),

  // Every thread row ever deleted (removeThreads, prune), so a runner key
  // can't later make a row under that id and so read or show what was
  // left under it (docs/protocol/keys.md, "Runner keys"). One small row per
  // deleted thread, kept for good; the owner key may reuse any id.
  // A row with `slug` is a share link that thread had (deleted, or replaced
  // by Share again with a new link): no runner key may take it up.
  threadTombstones: defineTable({
    threadId: v.string(),
    runnerId: v.string(),
    at: v.number(),
    slug: v.optional(v.string()),
  })
    .index('by_threadId', ['threadId'])
    .index('by_slug', ['slug'])
    // pruneOld: thread tombstones (no slug) go after TOMBSTONE_DAYS.
    .index('by_slug_at', ['slug', 'at']),

  // Upload URLs handed to a runner key (sync:iconUploadUrl): one use each,
  // redeemed by convex/http.ts /runner/upload, which records the file in
  // storageOwners. Counted for the hourly limit; pruneOld drops old ones.
  uploadTickets: defineTable({
    ticketHash: v.string(),
    runnerId: v.string(),
    // The runnerKeys row that asked: a ticket dies with its key.
    keyId: v.optional(v.id('runnerKeys')),
    // Or the box whose key asked, and that key's hash: a ticket dies when the
    // box's key is replaced or revoked (sync.ts ticketKeyLive).
    boxId: v.optional(v.id('boxes')),
    boxKeyHash: v.optional(v.string()),
    issuedAt: v.number(),
    usedAt: v.optional(v.number()),
    // What was uploaded with it: the hour's allowance counts these, which
    // stay a day whatever happens to the file.
    bytes: v.optional(v.number()),
    // A move's chunk (moves.ts moveChunkUrl): outside the runner's picture
    // allowances, bounded by the move instead, and gone when it ends.
    moveId: v.optional(v.string()),
    // Set when /runner/upload claims the ticket, before it reads the body
    // (sync:claimUpload), and cleared when it finishes: only the request
    // that claimed it can store a file with it (uploads.ts takeUpload).
    claim: v.optional(v.string()),
  })
    .index('by_hash', ['ticketHash'])
    .index('by_move', ['moveId'])
    .index('by_runner_issued', ['runnerId', 'issuedAt'])
    .index('by_issued', ['issuedAt']),

  // All a runner key's runner keeps in file storage, against its cap
  // (sync:finishUpload), less what's been deleted.
  // Also its message count (CAP.messages) and its pushes this minute.
  runnerStorage: defineTable({
    runnerId: v.string(),
    bytes: v.number(),
    messages: v.optional(v.number()),
    // Its messages' bytes, against its budget (sync.ts appendMessages).
    messageBytes: v.optional(v.number()),
    // Its tool output's bytes (eventBodies), against CAP.bodyBytes.
    bodyBytes: v.optional(v.number()),
    // messageBytes counted again from its rows (sync.ts recountMessageBytes), once.
    messagesRecounted: v.optional(v.boolean()),
    // Its project tasks, rows and bytes (sync.ts taskUsage), against
    // MAX_TASKS_PER_RUNNER and MAX_TASK_BYTES_PER_RUNNER. Unset: not counted yet.
    taskRows: v.optional(v.number()),
    taskBytes: v.optional(v.number()),
    taskActivityBytes: v.optional(v.number()),
    // Its rows from before the counts were more than a call may count: full
    // until they're purged, whatever is taken out meanwhile.
    taskCountFull: v.optional(v.boolean()),
    pushMinute: v.optional(v.number()),
    pushes: v.optional(v.number()),
  }).index('by_runnerId', ['runnerId']),

  // Which runner key's runner uploaded a stored file: such a key attaches
  // or deletes only files of its own. Files with no row here (the owner's,
  // the phone's) are no runner key's. `attachedAt`: first named in a row;
  // one never attached goes after a day (pruneOld).
  storageOwners: defineTable({
    storageId: v.id('_storage'),
    runnerId: v.string(),
    at: v.number(),
    bytes: v.optional(v.number()),
    attachedAt: v.optional(v.number()),
    // A move's chunk (moves.ts moveChunkUrl): charged to its runner like
    // any upload, and deleted with the rest of the move's when it ends,
    // whether or not movePacked ever named it.
    moveId: v.optional(v.string()),
  })
    .index('by_storageId', ['storageId'])
    .index('by_move', ['moveId'])
    // A runner's bytes uploaded in the last hour (sync:finishUpload's cap).
    .index('by_runner_at', ['runnerId', 'at'])
    .index('by_unattached', ['attachedAt', 'at']),

  // The archive's text (convex/archive.ts, API 151; docs/archive-search-plan.md
  // stage 2): files of each thread's scrubbed events, uploaded by the runner
  // that ran them through /archive/upload, whatever its key, owner's too.
  // Apart from the pictures' records and allowance (storageOwners,
  // runnerStorage) on purpose: archive bytes are never charged to, or given
  // back to, the picture allowance.
  //
  // One upload: its one-use ticket, then the file it stored, counted at its
  // real size (at least MIN_TEXT_CHARGE) from the moment it's stored.
  // Attached once a row names it; one never attached in a day is deleted and
  // given back (archiveFiles.ts pruneTextUploads). The row stays a day
  // whatever happens to its file, as the hourly count of URLs counts it.
  archiveUploads: defineTable({
    ticketHash: v.string(),
    runnerId: v.string(),
    // The runnerKeys row that asked (a ticket dies with its key); none for the owner key.
    keyId: v.optional(v.id('runnerKeys')),
    issuedAt: v.number(),
    usedAt: v.optional(v.number()),
    claim: v.optional(v.string()),
    storageId: v.optional(v.id('_storage')),
    bytes: v.optional(v.number()),
    attachedAt: v.optional(v.number()),
    // A ticket for text Convex held before (API 152), for the thread and the
    // stretch's end it names: the thread's mark said so as it was asked for
    // (past its throughSeq, at or below its `high`), and says so again as
    // the file arrives, so it may go past the limit, up to the re-send
    // ceiling (archiveFiles.ts). Its file not named within TEXT_TICKET_MS
    // is deleted then (archive.ts expireResend), not a day later.
    resend: v.optional(v.object({ threadId: v.string(), toSeq: v.number() })),
    // What the upload is (stage 3): a text file or an index segment's part,
    // counted as that kind in archiveUsage (archiveFiles.ts countArchive).
    // None (stage 2's tickets): text.
    kind: v.optional(v.union(v.literal('text'), v.literal('index'))),
    // An index part's ticket (stage 3, archive:indexUploadUrl): the live
    // segments the put it's for will replace, deduped and sorted (none or
    // empty: a segment where there's none now). The room rule goes by it
    // (archiveFiles.ts indexRoom).
    replaces: v.optional(v.array(v.id('archiveSegments'))),
    // An index part's put (the runner's own name for one try at a put) and
    // the size its ticket asked for. Whether it's in flight is the runner's
    // staging record's to say (archiveStaging), never these.
    put: v.optional(v.string()),
    asked: v.optional(v.number()),
    // An index part stored and not in a segment: when it's deleted and given
    // back (an hour on, archive.ts expireIndexUpload, and pruneFiles's sweep
    // if that never ran). Only that: set as it's stored, cleared as it's
    // attached, dropped, discarded or expired. Read only with
    // `.gt('expireAt', ...)`: an unset field sorts before every number.
    expireAt: v.optional(v.number()),
  })
    .index('by_hash', ['ticketHash'])
    .index('by_runner_issued', ['runnerId', 'issuedAt'])
    .index('by_storageId', ['storageId'])
    .index('by_issued', ['issuedAt'])
    .index('by_expireAt', ['expireAt']),
  // The one index put a runner has in flight (stage 3, piece B;
  // archiveFiles.ts indexRoom), at most one row a runner: its name, the
  // live segments it replaces, its tickets not yet stored (each counted at
  // the size it asked for until `until`, when it can no longer be used:
  // dead from then, pruned at the next write) and its parts stored and not
  // yet in a segment (at their charge). At most PUT_MAX_PARTS of both. A
  // ticket for another put drops it; a part attached, dropped, discarded or
  // expired leaves it; it goes once nothing's left in it.
  archiveStaging: defineTable({
    runnerId: v.string(),
    put: v.string(),
    replaces: v.array(v.id('archiveSegments')),
    tickets: v.array(v.object({ upload: v.id('archiveUploads'), asked: v.number(), until: v.number() })),
    parts: v.array(v.object({ upload: v.id('archiveUploads'), bytes: v.number() })),
  }).index('by_runnerId', ['runnerId']),
  // A runner's index segments in Convex (stage 3, piece B;
  // docs/archive-search-plan.md): each covers its runner's text from t0 up
  // to t1 (ms, t1 not in it; null, no end yet), built from the stretches
  // with `rev` at most builtRev. Live until retireAt is set; then its files
  // go. Written only by putSegment (archive.ts), one a put. Every scan of
  // by_retireAt is written `.gt('retireAt', 0)` first: an unset field sorts
  // before every number, so without it a scan matches every live segment.
  // by_runner_retire_t0 with `.eq('retireAt', undefined)` is a runner's live
  // ones in t0 order.
  archiveSegments: defineTable({
    runnerId: v.string(),
    // The put that wrote it and the segments it replaced (sorted): a put's
    // answer is given again, when it's lost, only to the same call. Required
    // with no migration: no runner puts a segment before S6, so no row
    // without it can exist.
    put: v.string(),
    replaces: v.array(v.id('archiveSegments')),
    t0: v.number(),
    t1: v.union(v.number(), v.null()),
    builtRev: v.number(),
    // The runner's own count of its builds (it never orders anything here).
    buildSeq: v.number(),
    // Its files, and their bytes as counted in archiveUsage (indexFiles,
    // indexBytes): each part's charge, at least 4 KiB (front.bytes is its length).
    parts: v.number(),
    bytes: v.number(),
    at: v.number(),
    retireAt: v.optional(v.number()),
    // Its header's fields the columns above don't have (runner/src/archive-segment.ts
    // SegmentHeader; dictStart is always SLOT_BYTES), read from part 0 at the
    // put: a search opens the segment from these and the columns, never
    // fetching its front. `bytes` here is the segment's real length (the
    // header's); the `bytes` column above is its charge, which is more when
    // the last part is under 4 KiB.
    front: v.object({ format: v.number(), tokenizer: v.string(), rules: v.number(), seed: v.number(), docs: v.number(), tokens: v.number(), slots: v.number(), postingsStart: v.number(), bytes: v.number() }),
  })
    .index('by_runner_retire_t0', ['runnerId', 'retireAt', 't0'])
    .index('by_retireAt', ['retireAt']),
  // One file of a segment, `part` from 0 (PART_BYTES each but the last).
  archiveSegmentFiles: defineTable({
    segmentId: v.id('archiveSegments'),
    part: v.number(),
    storageId: v.id('_storage'),
    bytes: v.number(),
  })
    .index('by_segment', ['segmentId', 'part'])
    .index('by_storageId', ['storageId']),
  // A file of one thread's events fromSeq..toSeq (one stretch, `part` of
  // `parts` when too big for one file), in archive-format.ts's layout.
  archiveText: defineTable({
    threadId: v.string(),
    runnerId: v.string(),
    fromSeq: v.number(),
    toSeq: v.number(),
    part: v.number(),
    parts: v.number(),
    storageId: v.id('_storage'),
    // As stored, read from the file, never the runner's word.
    bytes: v.number(),
    events: v.number(),
    sha256: v.string(),
    // redaction.ts SCRUB_RULES_VERSION its text was scrubbed under, and archive-format.ts's version.
    rules: v.number(),
    format: v.number(),
    at: v.number(),
    // The runner whose addText stored it (stage 3): never changed, a move
    // included (runnerId says whose it is now). None: stage 2's, before this.
    uploadedBy: v.optional(v.string()),
    // The deployment's archive revision its addText took (archiveCounters
    // `rev`): newer rows have higher ones. None: stage 2's, read as 0.
    rev: v.optional(v.number()),
  })
    .index('by_thread_seq', ['threadId', 'fromSeq', 'part'])
    .index('by_storageId', ['storageId'])
    .index('by_runnerId', ['runnerId']),
  // How far each thread's text is uploaded: every seq up to throughSeq is in
  // a file or had nothing to keep, but for `holes`. Moves with the thread.
  archiveMarks: defineTable({
    threadId: v.string(),
    runnerId: v.string(),
    throughSeq: v.number(),
    // The rules its last upload was scrubbed under: older, the runner uploads it again.
    rules: v.optional(v.number()),
    // Stretches up to throughSeq the archive doesn't hold and nobody will
    // upload again (archiveFiles.ts addHole): a move-in's gap before its
    // note, a file a move had no room for. Never a silent hole. `mixed`:
    // past MAX_HOLES two were joined, so some of it may be stored after all.
    holes: v.optional(v.array(v.object({ from: v.number(), to: v.number(), mixed: v.optional(v.boolean()) }))),
    // The end of the furthest stretch of this runner's text Convex has
    // stored files of (API 152; none: none known, as stage 2's marks). A
    // stretch past throughSeq and up to it is text Convex held before, sent
    // again (a redo), which the limit holds back less (archiveFiles.ts
    // archiveRoom). Only this runner's stored files raise it (an empty
    // stretch doesn't, nor does another runner's mark mid-move), and a move
    // clears it as it reaches the thread's text. The other runner's files a
    // move gives it are its own after that, so a drop of them can raise it
    // again: re-sends over seqs it never sends, bounded by its allowance
    // like anything it stores. A runner's drop keeps the mark (`keep`), at -1 when
    // nothing's left, so this stays; a thread cleared, a runner purged, a
    // thread made private or an older runner's drop deletes it.
    high: v.optional(v.number()),
    // The `rev` of the thread's newest stored stretch (stage 3; none: 0).
    // Kept through a drop to -1, as `high` is, and through a move (its
    // rows keep their stamps).
    rev: v.optional(v.number()),
    updatedAt: v.number(),
  })
    .index('by_threadId', ['threadId'])
    .index('by_runner_thread', ['runnerId', 'threadId']),
  // The archive's deployment-wide counters (stage 3): `rev`, the newest
  // revision an addText took, and `num`, the last thread number given.
  // A row each, made at first use; only ever raised.
  archiveCounters: defineTable({
    name: v.union(v.literal('rev'), v.literal('num')),
    value: v.number(),
  }).index('by_name', ['name']),
  // Each archived thread's number (stage 3; the index's segments name
  // threads by it): given once, by addText or archive:nums, from the `num`
  // counter, so never two threads one number. The thread's, not a
  // runner's: a move keeps it. Deleted with the thread's rows (clearRows)
  // and its runner's purge; a number is never given again.
  archiveNums: defineTable({
    threadId: v.string(),
    num: v.number(),
  })
    .index('by_threadId', ['threadId'])
    .index('by_num', ['num']),
  // The owner's limits for the archive (archive:setLimits, API 152): one row,
  // or none for the defaults (archiveFiles.ts DEFAULT_TEXT_LIMIT).
  archiveSettings: defineTable({
    textLimit: v.number(),
    updatedAt: v.number(),
  }),
  // Each runner's archive bytes and files in storage (a row a runner, so
  // runners don't write one row at once), and whether the owner lets a
  // runner key upload at all. The deployment's total is their sum.
  archiveUsage: defineTable({
    runnerId: v.string(),
    // Text files (stage 2's, and every upload with no kind).
    bytes: v.number(),
    files: v.number(),
    // Index segments' parts (stage 3); none: 0.
    indexBytes: v.optional(v.number()),
    indexFiles: v.optional(v.number()),
    allowed: v.optional(v.boolean()),
  }).index('by_runnerId', ['runnerId']),

  // A phone's photo uploads (phone:imageUploadUrl, convex/http.ts
  // /phone/upload): the one-use ticket, and once it's used the file it
  // stored, so the photo is that phone token's. A command takes only its own
  // token's photos, phone:discardImage deletes only those, and one never sent
  // goes after a day (sync:pruneFiles). The rows stay a day whatever happens
  // to the file, as the allowances count them (phone.ts PHONE_UPLOADS).
  phoneUploads: defineTable({
    ticketHash: v.string(),
    tokenId: v.id('tokens'),
    issuedAt: v.number(),
    usedAt: v.optional(v.number()),
    storageId: v.optional(v.id('_storage')),
    bytes: v.optional(v.number()),
    // The upload's claim, from before its body is read until it's stored (uploads.ts takeUpload).
    claim: v.optional(v.string()),
  })
    .index('by_hash', ['ticketHash'])
    .index('by_token_issued', ['tokenId', 'issuedAt'])
    .index('by_storageId', ['storageId'])
    .index('by_issued', ['issuedAt']),

  // Pictures the main Mac's runner uploads for a message to another runner's
  // thread (relay:pictureUploadUrl, convex/http.ts /relay/upload, API 63): the
  // one-use ticket, and once used the file it stored. A command names only
  // these (relay.ts commandPictures), relay:discardPictures deletes only
  // these, and the rows go after a day with any file nothing names any more
  // (sync:pruneFiles), so an upload that never went out doesn't stay.
  relayUploads: defineTable({
    ticketHash: v.string(),
    issuedAt: v.number(),
    usedAt: v.optional(v.number()),
    storageId: v.optional(v.id('_storage')),
    // The upload's claim, from before its body is read until it's stored (uploads.ts takeUpload).
    claim: v.optional(v.string()),
  })
    .index('by_hash', ['ticketHash'])
    .index('by_storageId', ['storageId'])
    .index('by_issued', ['issuedAt']),

  // The stored files a command names (its args.images), so whether a file is
  // still on its way to a runner is one index read (sync.ts storageInUse)
  // rather than a look through every waiting command. Written with the
  // command (phone.ts queue); a finished command's go when it does (pruneOld).
  // A thread id whose old rows are more than one mutation may read (a thread
  // removed, or one the owner is taking over): they go in runs (sync.ts
  // dropThreadRows), and nothing is written under the id meanwhile. A
  // takeover (`moving`) goes through on the owner's next write once `done`.
  threadClears: defineTable({
    threadId: v.string(),
    runnerId: v.string(),
    // Rows from before clearState: the backfill reads them. Nothing writes them now.
    moving: v.optional(v.boolean()),
    done: v.optional(v.boolean()),
    // Its state machine (clearMachine.ts). Required, once the backfill has
    // given every row one (migrations.ts); optional only in the deploy
    // that runs it (stepping.ts).
    clearState: requiredUnlessStepping('clearState', clearStateV),
    clearStateTimers: requiredUnlessStepping('clearState', machineTimers),
  })
    .index('by_threadId', ['threadId'])
    // The Machines page, and the sweep that arms backfilled rows' timers.
    .index('by_clear_state', ['clearState.kind']),

  commandFiles: defineTable({
    storageId: v.id('_storage'),
    commandId: v.id('commands'),
  })
    .index('by_storageId', ['storageId'])
    .index('by_commandId', ['commandId']),

  // pushedAt is the mirror's own: when a push last went out for the thread
  // (push.ts), kept across the runner's writes.
  // pushHeldAt: a push to "when I'm away" phones held back because Mike was
  // at the Mac; it goes out if he leaves while the thread still needs him.
  // alertedAt: when push:notify last delivered an alert for it still up on
  // a phone; the clear that takes it down (push:clear) unsets it, so each
  // alert is cleared at most once (sync.ts upsertThreads).
  // view "overflow": a runner key's thread past its view's cap (sync.ts
  // upsertThreads): out of the lists the phone reads whole, everything
  // else kept; wantView is the view it's really in, which reads by id show.
  threads: defineTable({ ...threadFields, view: v.union(...[...views, 'overflow' as const].map((x) => v.literal(x))), wantView: v.optional(v.union(...views.map((x) => v.literal(x)))), pushedAt: v.optional(v.number()), pushHeldAt: v.optional(v.number()), alertedAt: v.optional(v.number()), updatedMs: v.optional(v.number()) })
    // phone:threadsSince (API 43): the rows written since a client last heard.
    // updatedMs moves with what a list shows, not with the mirror's own push
    // marks, so those re-run nothing.
    .index('by_updated', ['updatedMs'])
    // The overflowed thread to bring back first when its list has room (sync.ts refill).
    .index('by_runner_want', ['runnerId', 'wantView', 'lastActivityMs'])
    .index('by_threadId', ['threadId'])
    .index('by_share_slug', ['share.slug'])
    .index('by_runnerId', ['runnerId'])
    // sync:sharedThreads: a runner's rows anyone with the link can read, which
    // it checks against its own threads on every start and every hour.
    .index('by_runner_share', ['runnerId', 'share.access'])
    // How many of a runner key's threads are in a view the phone reads whole (its cap).
    .index('by_runner_view', ['runnerId', 'view', 'lastActivityMs'])
    // setPresence finds held pushes with this, rather than reading every
    // thread the runner has ever had each time Mike leaves the Mac.
    .index('by_runner_pushHeld', ['runnerId', 'pushHeldAt'])
    .index('by_view_activity', ['view', 'lastActivityMs'])
    // phone:search, for archived threads older than the phone's den list.
    .searchIndex('search_title', { searchField: 'title', filterFields: ['view'] })
    .searchIndex('search_preview', { searchField: 'preview', filterFields: ['view'] })
    // The librarian's search words (API 74), so "dentist" finds a thread
    // about a wisdom tooth appointment.
    .searchIndex('search_keywords', { searchField: 'keywords', filterFields: ['view'] }),

  // Every text message of every thread, and one line per tool call (role
  // "tool", since API 2; docs/setup-and-updates.md step 2). Tool output and
  // diffs stay on the Mac; pictures are in replyImages and shareImages. pagedAt marks rows an old phone asked
  // for with loadEarlier, so phone:thread still shows them to it for a day.
  messages: defineTable({
    threadId: v.string(),
    seq: v.number(),
    // "note" (since API 78): a runner's note that the thread's login ran
    // out and it moved to another or is waiting for room. Only the other
    // runners read those (relay.ts); the phone's and the shared page's
    // queries leave them out, as a note names logins.
    role: v.union(v.literal('user'), v.literal('assistant'), v.literal('tool'), v.literal('note')),
    text: v.string(),
    origin: v.optional(v.string()),
    toolKind: v.optional(v.string()), // the protocol's ToolKind, for a tool row
    summary: v.optional(v.boolean()), // end_turn's bullets, the turn's reply (since API 14)
    plan: v.optional(v.boolean()), // a Plan first plan in full, for the phone's plan card (since API 72)
    // What became of that plan (its plan.resolved), sent again on its row
    // once it's known, so another Mac's plan card says it (since API 76).
    planDecision: v.optional(v.union(v.literal('go'), v.literal('revise'))),
    turn: v.optional(v.string()), // the start of its turn's id (since API 26)
    wokeBy: v.optional(v.array(v.object({ kind: v.string(), description: v.string() }))), // what finished and woke this turn, on its first row (since API 33)
    buttons: v.optional(v.array(messageButton)), // the reply buttons its text links, as they are now (since API 59)
    pictures: v.optional(v.number()), // how many pictures a user's message came with (since API 87), for another Mac's relay
    // The open card's asks a user's message answered, each its question and
    // the pick (since API 89), so the phone draws them as answers, as the Mac does.
    answers: v.optional(v.array(v.object({ action: v.string(), answer: v.string() }))),
    // Why the runner sent its own message (origin "runner"), a few words
    // (since API 98): the header of its quiet note, as the Mac draws it.
    wakeReason: v.optional(v.string()),
    // The email or direct message that woke a thread waiting for it (since
    // API 173), on the runner's message about it or a Codex thread's note
    // (sync.ts fitReply): another Mac draws it.
    reply: v.optional(mailReply),
    // What a note's pill shows on the phones and the website (since API
    // 149), only on a note row (sync.ts fitNoteCard).
    noteCard: v.optional(noteCard),
    // The thread a done card's follow-up was started in (since API 167), only
    // on its note row: the note's pill opens it.
    startedThreadId: v.optional(v.string()),
    at: v.string(),
    pagedAt: v.optional(v.number()),
    // The runner key's runner that wrote it, so past its message budget its
    // oldest anywhere give way (sync.ts appendMessages). Absent: the main key's.
    runnerId: v.optional(v.string()),
  })
    .index('by_thread_seq', ['threadId', 'seq'])
    // A runner key's newest row of its own in a thread (sync.ts messageHeads, Daybreak 178).
    .index('by_thread_runner_seq', ['threadId', 'runnerId', 'seq'])
    .index('by_thread_pagedAt', ['threadId', 'pagedAt'])
    .index('by_pagedAt', ['pagedAt'])
    .index('by_runnerId', ['runnerId'])
    // phone:search (API 74): a word said anywhere in a thread, not only its
    // title or last reply. The rows are capped per runner (messageBytes), so
    // this index is too: about the size of the text, tens of MB at most.
    .searchIndex('search_text', { searchField: 'text' }),

  // What the phone asks a runner to do (step 3). The owning runner takes
  // pending ones for its runnerId (or "any"), applies them through the
  // same code the Mac app uses, and marks them done or failed.
  commands: defineTable({
    // eslint-disable-next-line machines/no-optional-on-machine-tables -- Only mobile text starts supply this immutable retry key. It survives every state, including completion.
    startKey: v.optional(v.string()), // phone:create retries, even once args have been dropped
    runnerId: v.string(), // or "any"
    threadId: v.optional(v.string()),
    // interrupt and call (API 44) come only from the main Mac's runner (relay.ts queueCommand).
    // save only from the backend, for a thread's box before it sleeps (boxService.ts askToSave).
    // quickAsk is legacy (retained so existing rows still validate on deploy).
    kind: v.union(v.literal('send'), v.literal('respond'), v.literal('update'), v.literal('create'), v.literal('page'), v.literal('share'), v.literal('quickAsk'), v.literal('interrupt'), v.literal('call'), v.literal('schedule'), v.literal('picture'), v.literal('press'), v.literal('slashCommands'), v.literal('designReviews'), v.literal('respondReview'), v.literal('save'), v.literal('parseView'), v.literal('prStates'), v.literal('askTask')),
    args: v.any(),
    // The phone or browser token that queued it (phone.ts queue), so only that
    // token can cancel it, and its runner runs it only while that token is
    // still good (commandSender.ts senderGone). None on a runner's or the backend's own
    // (commandSender.ts queuedByBackend), and on a phone's from before 7 Dec 2026,
    // which no token can cancel and no runner takes. The id as
    // plain text, not v.id('tokens'): an id field on a machine's table makes
    // the Machines page list the table it names (viewer.ts), and tokens has
    // every token's hash.
    // eslint-disable-next-line machines/no-optional-on-machine-tables -- app data set once at insert and the same in every state; absent on rows no token queued
    issuerTokenId: v.optional(v.string()),
    state: v.union(v.literal('pending'), v.literal('taken'), v.literal('done'), v.literal('failed')),
    // The same, as its state machine has it (commandMachine.ts), which writes
    // `state` from it on every move. Required, once the backfill has given
    // every row one (migrations.ts, convex/migrations.json); optional only in
    // the deploy that runs it (stepping.ts).
    commandState: requiredUnlessStepping('commandState', commandStateV),
    commandStateTimers: requiredUnlessStepping('commandState', machineTimers),
    note: v.optional(v.string()),
    createdAt: v.number(),
    takenAt: v.optional(v.number()),
    doneAt: v.optional(v.number()),
    // The runner's own id for its take (API 85, sync:takeCommand): the same
    // attempt asking again gets true, so a take whose answer was lost on the
    // way back is run, not dropped. Any other ask still gets false.
    attempt: v.optional(v.string()),
    // When a taken command's lease ran out with no finish (sync:lapseCommands):
    // it shows as failed, and its runner's late finish still says how it went.
    lapsedAt: v.optional(v.number()),
    resultThreadId: v.optional(v.string()), // for create, once it lands
    result: v.optional(v.string()), // a call's answer as JSON text (API 44), from an allow-listed method (relay.ts CALLS); a slashCommands list (API 62); a design review for the phone (API 86); a parseView answer (API 159); a prStates list (API 175); an askTask answer (API 177)
    // What it wakes of a sleeping box (boxHooks.ts wakeLevelOf): 1 an asleep
    // one, 2 an archived one too. None for a box's own save.
    wakeLevel: v.optional(v.number()),
  })
    .index('by_runner_state', ['runnerId', 'state'])
    .index('by_runner_wake', ['runnerId', 'state', 'wakeLevel'])
    .index('by_state', ['state'])
    // phone:waiting (API 57): a thread's messages its runner hasn't taken yet.
    .index('by_thread_state', ['threadId', 'state'])
    // sync:dropSenderCommands: what a revoked phone or browser left waiting (Daybreak 242).
    .index('by_issuer_start', ['issuerTokenId', 'startKey'])
    .index('by_issuer_state', ['issuerTokenId', 'state'])
    // pruneOld: finished ones by when they finished.
    .index('by_state_done', ['state', 'doneAt'])
    // pruneOld: ones no runner took in COMMAND_KEEP_MS, by when they were made.
    .index('by_state_created', ['state', 'createdAt'])
    // lapseCommands: taken ones whose lease has run out, by when they were taken.
    .index('by_state_taken', ['state', 'takenAt'])
    // The Machines page's counts and lists of commands in a state (viewer.ts).
    .index('by_command_state', ['commandState.kind']),

  // A thread moving from one runner to another (docs/protocol/moves.md, "Moving a
  // thread to another runner", API 64). Only the owner key starts one; each
  // step is the runner whose turn it is (moves.ts), and the switch itself
  // (moveClaim) is the one mutation where the thread changes hands.
  threadMoves: defineTable({
    moveId: v.string(),
    threadId: v.string(),
    from: v.string(),
    to: v.string(),
    state: v.union(...moveStates.map((x) => v.literal(x))),
    // The same, as its state machine has it (moveMachine.ts), which writes
    // `state` from it on every move. Required, once the backfill has given
    // every row one (migrations.ts, convex/migrations.json); optional only in
    // the deploy that runs it (stepping.ts).
    moveState: requiredUnlessStepping('moveState', moveStateV),
    moveStateTimers: requiredUnlessStepping('moveState', machineTimers),
    cwd: v.optional(v.string()), // what Mike picked; absent, T chooses
    accountId: v.optional(v.string()),
    // What the Move sheet's preview showed, as a digest T checks (moveBinding).
    expect: v.optional(v.string()),
    info: v.optional(v.any()), // S's description of the thread (moveInfo), JSON at most 16 KB
    plan: v.optional(v.any()), // T's answer (moveReady), JSON at most 16 KB
    key: v.optional(v.string()), // T's sealing key, raw X25519 base64
    chunks: v.optional(v.array(v.id('_storage'))),
    sha256: v.optional(v.string()),
    bytes: v.optional(v.number()),
    note: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
    frozenAt: v.optional(v.number()),
    // Rows from before moveState: the backfill reads them (moveStates.ts
    // moveStateFrom), and its states `handedOver` and `claimed.doneAsked`
    // hold them since. Nothing writes them now.
    rehomedAt: v.optional(v.number()),
    doneAsked: v.optional(v.boolean()),
  })
    .index('by_moveId', ['moveId'])
    .index('by_thread', ['threadId', 'createdAt'])
    .index('by_from', ['from', 'updatedAt'])
    .index('by_to', ['to', 'updatedAt'])
    .index('by_state', ['state', 'updatedAt'])
    // The Machines page's counts and lists of moves in a state (viewer.ts).
    .index('by_move_state', ['moveState.kind']),

  // A runner on a runner key asking for a new thread on another runner
  // (docs/protocol/runners.md, "Asking another runner"). It can't queue work there
  // itself, so it files the whole request here, where nothing can change it
  // after, and the main Mac shows Mike exactly this before its runner (the
  // owner key) starts it. requestId is the card's approvalId.
  runnerRequests: defineTable({
    requestId: v.string(),
    runnerId: v.string(), // who asked, from its key, never from the request
    threadId: v.string(), // its thread that asked (one of its own)
    target: v.string(), // the runner asked for, as the agent named it ("main", a name or an id)
    text: v.string(),
    title: v.optional(v.string()),
    cwd: v.optional(v.string()),
    model: v.optional(v.string()),
    effort: v.optional(v.string()),
    permissionMode: v.optional(v.string()),
    why: v.optional(v.string()),
    // What holds the asking thread back, if outside content does (relay.ts
    // requestFields): the thread started for it starts held back too.
    // eslint-disable-next-line machines/no-optional-on-machine-tables -- Said by the asking runner as it files, or not at all, and the same in every state.
    outside: v.optional(v.string()),
    createdAt: v.number(),
    // claimed: the main Mac's runner is starting it (so a retry can't start
    // a second); closed: the asking runner gave up on it (its card expired,
    // or was declined there), so it no longer counts against its cap.
    state: v.union(v.literal('pending'), v.literal('claimed'), v.literal('allowed'), v.literal('denied'), v.literal('closed')),
    // The same, as its state machine has it (requestMachine.ts), which writes
    // `state`, `claim`, `result` and `decidedAt` on every move. Required, once
    // the backfill has given every row one (migrations.ts,
    // convex/migrations.json); optional only in the deploy that runs it
    // (stepping.ts). It has no timers.
    requestState: requiredUnlessStepping('requestState', requestStateV),
    // The asking runner closed the card after accepting Start it. Its proof
    // can still claim the request, but a failed start should close it.
    // eslint-disable-next-line machines/no-optional-on-machine-tables -- The asking card has a separate lifetime from the backend request and can close independently.
    closeWhenHandedBack: v.optional(v.literal(true)),
    // Once allowed: where it was started.
    result: v.optional(v.object({ runnerId: v.string(), runnerName: v.string(), threadId: v.string() })),
    decidedAt: v.optional(v.number()),
    // The main Mac's runner's id for its claim (API 85): the same claim
    // asking again gets it, so a claim whose answer was lost can still start.
    claim: v.optional(v.string()),
  })
    .index('by_requestId', ['requestId'])
    .index('by_runnerId', ['runnerId'])
    .index('by_runner_state', ['runnerId', 'state'])
    // The Machines page's counts and lists of requests in a state (viewer.ts).
    .index('by_request_state', ['requestState.kind']),

  // Full sync (API 52, docs/archive/full-convex.md step 4; sync.full in runner.json).
  // One row per tool call, under the seq of its one-line `messages` row, with
  // its output, input, diffs and the reasoning before it. Convex charges a read
  // for the whole document, so these are never in a list read: each is fetched
  // once, by seq, when someone opens that tool (sync:remoteBody, phone:eventBody).
  // `withheld`: its command or file can hold secrets (runner/src/withhold.ts), so
  // nothing of it came up. input and diffs are JSON text. Kept 30 days (pruneBodies).
  eventBodies: defineTable({
    threadId: v.string(),
    seq: v.number(),
    runnerId: v.optional(v.string()), // a runner key's, for its budget (CAP.bodyBytes)
    at: v.number(), // when it was stored
    withheld: v.optional(v.boolean()),
    reason: v.optional(v.string()),
    text: v.optional(v.string()),
    ok: v.optional(v.boolean()),
    truncated: v.optional(v.boolean()),
    input: v.optional(v.string()),
    diffs: v.optional(v.string()),
    reasoning: v.optional(v.string()),
    images: v.optional(v.number()), // how many pictures the tool handed back (see heldPictures)
    cut: v.optional(v.boolean()), // shortened to fit (docs/convex-backend.md, "Full sync")
  })
    .index('by_thread_seq', ['threadId', 'seq'])
    .index('by_at', ['at'])
    .index('by_runner_at', ['runnerId', 'at']),

  // A tool's picture someone tapped to see (API 52): the runner uploads that
  // one for a day, on a `picture` command. Screenshots otherwise stay on it.
  heldPictures: defineTable({
    threadId: v.string(),
    seq: v.number(),
    index: v.number(),
    storageId: v.id('_storage'),
    mediaType: v.string(),
    width: v.optional(v.number()),
    height: v.optional(v.number()),
    at: v.number(),
  })
    .index('by_thread_seq', ['threadId', 'seq', 'index'])
    .index('by_at', ['at'])
    .index('by_storageId', ['storageId']),

  // Phone tokens: only the hash is kept. Issued from the Mac app through
  // the runner (sync:issueToken) or by hand with
  // `npx convex run tokens:issue '{"name":"iphone","days":90}'`. `kind`
  // says whether a phone or a browser holds it (rows from before 28 Oct
  // have none: tokens.ts works it out from the name).
  tokens: defineTable({
    hash: v.string(),
    name: v.string(),
    kind: v.optional(v.union(v.literal('phone'), v.literal('browser'))),
    createdAt: v.number(),
    expiresAt: v.number(),
    revokedAt: v.optional(v.number()),
    // Since runner keys: which key issued it ("owner", the only one that
    // may), and the first 8 hex of that key's SHA-256, so after a rotation
    // `tb runner audit` can tell tokens the old shared key made.
    issuedBy: v.optional(v.string()),
    ownerKeyPrint: v.optional(v.string()),
  })
    .index('by_hash', ['hash'])
    // The audit's live tokens, without reading revoked ones.
    .index('by_revokedAt', ['revokedAt'])
    // sync:dropExpiredSenders: the ones whose sign-in just ran out (Daybreak 242).
    .index('by_expiresAt', ['expiresAt']),

  // One-use pairing codes (API 80, tokens.ts): what the Mac's QR code
  // carries in place of a token. Only the code's SHA-256; the phone trades
  // the code for a token with tokens:claim within ten minutes, once.
  pairingCodes: defineTable({
    hash: v.string(),
    name: v.string(),
    kind: v.union(v.literal('phone'), v.literal('browser')),
    days: v.optional(v.number()),
    createdAt: v.number(),
    expiresAt: v.number(),
    usedAt: v.optional(v.number()),
    issuedBy: v.optional(v.string()),
    ownerKeyPrint: v.optional(v.string()),
  })
    .index('by_hash', ['hash'])
    .index('by_expiresAt', ['expiresAt']),

  // The runner's projects, schedules and accounts (docs/protocol.md), one
  // row each, replaced as a whole when the runner's list changes.
  projects: defineTable({
    runnerId: v.string(),
    id: v.string(),
    title: v.string(),
    folders: v.array(v.string()),
    goals: v.string(),
    state: v.string(),
    notes: v.string(),
    createdBy: v.string(),
    archived: v.boolean(),
    createdAt: v.string(),
    updatedAt: v.string(),
    threadCount: v.number(),
    lastActivityAt: v.optional(v.string()),
    // The project's icon (docs/protocol/projects.md, "Icons"), since API 5: its SF
    // Symbol, and `picture` naming the copy of its picture the runner has
    // put in projectIcons (the file's hash is in the name, so a changed
    // picture is a new name).
    icon: v.optional(v.object({ symbol: v.optional(v.string()), picture: v.optional(v.string()), by: v.string() })),
  })
    .index('by_runnerId', ['runnerId'])
    // sync:upsertProjects (API 30) finds the one project it changes.
    .index('by_runner_id', ['runnerId', 'id'])
    // Whether another runner has a project with an id (sync.ts heldElsewhere).
    .index('by_project_id', ['id']),

  // A project's notes, apart from its row (API 50, projectNotes.ts). Notes
  // are most of a project's bytes (16 KB of the Threadbear project's 17.7),
  // and Convex charges a write for the whole document, so with them in
  // `projects` every state update or new thread count rewrote them, about
  // 50 KB a time. `projects.notes` is '' for a row written since; an older
  // row's notes move here the first time it's written.
  projectNotes: defineTable({
    runnerId: v.string(),
    id: v.string(),
    notes: v.string(),
  })
    .index('by_runnerId', ['runnerId'])
    .index('by_runner_id', ['runnerId', 'id']),

  // One small row per project, what a list shows (API 48, projectHeads.ts):
  // the phone follows the list all the time, and a read costs the whole
  // document, so reading `projects` for it cost every project's notes. Goals,
  // state, notes and folders stay in `projects`, read for one project by
  // phone:project. Only written when one of these fields changes.
  // Marks that a one-off copy of old rows has been done for the whole
  // deployment, so readers know the new table is complete.
  // A one-off job's marks; `at`: when it last got on, and `cursor`: how far, for a run that may need starting again (sync.ts, shareRekey).
  backendMarks: defineTable({ name: v.string(), at: v.optional(v.number()), cursor: v.optional(v.string()) }).index('by_name', ['name']),

  projectHeads: defineTable({
    runnerId: v.string(),
    id: v.string(),
    title: v.string(),
    createdBy: v.string(),
    archived: v.boolean(),
    createdAt: v.string(),
    updatedAt: v.string(),
    threadCount: v.number(),
    lastActivityAt: v.optional(v.string()),
    icon: v.optional(v.object({ symbol: v.optional(v.string()), picture: v.optional(v.string()), by: v.string() })),
  })
    .index('by_runnerId', ['runnerId'])
    .index('by_runner_id', ['runnerId', 'id'])
    // Which runner an id is when two have it (phone.ts projectOwners).
    .index('by_project_id', ['id']),

  // How many of a runner's threads are in each of the phone's tucked-away
  // views (API 30), kept by the writes that move a thread between views, so
  // phone:counts reads a row per runner rather than every thread. A runner's
  // prune (each start) counts them again from scratch.
  // Since runner keys also its inbox and overflow threads and all of them,
  // which a runner key's caps are checked against without reading its rows.
  viewCounts: defineTable({
    runnerId: v.string(),
    hibernating: v.number(),
    den: v.number(),
    // Set once linkProjects has been run over every thread the runner had
    // when projectThreads arrived (API 40); later writes keep links current.
    projectsLinked: v.optional(v.boolean()),
    inbox: v.optional(v.number()),
    overflow: v.optional(v.number()),
    total: v.optional(v.number()),
  }).index('by_runnerId', ['runnerId']),

  // Which threads are in which project (API 40), one row per pair, kept by
  // the writes to `threads`. A thread's projects are an array on its row,
  // which Convex can't index, so without this a project's page would have
  // to read every thread to find its own, archived ones included.
  projectThreads: defineTable({
    runnerId: v.string(),
    projectId: v.string(),
    threadId: v.string(),
    // Written by the first links only (5 Nov): keeping it current cost a
    // patch per turn, so nothing reads or writes it now.
    lastActivityMs: v.optional(v.number()),
  })
    // Newest joined first, by _creationTime, which every index ends with.
    // A project is (runnerId, projectId), as `projects` is keyed: ids are
    // only each runner's own, and a link a runner key writes always carries
    // its own runnerId, so one runner's threads can't turn up in another
    // runner's project by taking its id (Daybreak finding 141, 16 Nov 2026).
    .index('by_runner_project', ['runnerId', 'projectId'])
    .index('by_threadId', ['threadId']),

  // A thread row gone in the last day, so a client following phone:threadsSince
  // hears of it. One away for longer loads the whole list when it's back anyway.
  threadGone: defineTable({ threadId: v.string(), at: v.number() }).index('by_at', ['at']),

  // legacy: retained so existing rows don't block schema push (Pocket was removed).
  pocketCards: defineTable({
    key: v.string(),
    title: v.string(),
    text: v.string(),
    place: v.optional(v.string()),
    icon: v.optional(v.string()),
    threadId: v.optional(v.string()),
    source: v.optional(v.string()),
    updatedAt: v.string(),
    runnerId: v.optional(v.string()),
  })
    .index('by_key', ['key'])
    .index('by_runnerId', ['runnerId']),

  // A project's picture, in file storage, as the phone shows it: PNG at
  // most 256 px (an SVG is drawn to PNG by the runner, since the phone
  // can't draw SVG). One row per project; the runner replaces it when the
  // picture changes and setProjects drops it with the project.
  projectIcons: defineTable({
    runnerId: v.string(),
    projectId: v.string(),
    picture: v.string(), // the projects row's icon.picture this is
    storageId: v.id('_storage'),
    mediaType: v.string(),
    updatedAt: v.number(),
  })
    .index('by_runner_project', ['runnerId', 'projectId'])
    // Who else uses a stored file, before one is attached or deleted (sync.ts storageUsers).
    .index('by_storageId', ['storageId']),

  schedules: defineTable({
    runnerId: v.string(),
    id: v.string(),
    title: v.string(),
    text: v.string(),
    at: v.optional(v.string()),
    cron: v.optional(v.string()),
    timezone: v.optional(v.string()),
    whenText: v.string(),
    threadId: v.optional(v.string()),
    cwd: v.optional(v.string()),
    accountId: v.optional(v.string()),
    model: v.optional(v.string()),
    paused: v.boolean(),
    createdAt: v.string(),
    updatedAt: v.string(),
    nextRunAt: v.optional(v.string()),
    finishedAt: v.optional(v.string()),
    runs: v.number(),
    lastRun: v.optional(v.object({ at: v.string(), outcome: v.string(), threadId: v.optional(v.string()), note: v.optional(v.string()) })),
    // Since API 9 a row can be the schedule itself rather than a runner's
    // mirror of its own file (docs/protocol/projects.md, Schedules, "Runners"):
    // `owned` marks those, which only the sync:*Schedule functions write
    // and setSchedules never touches. They also keep what the mirror left
    // out, a run being sent (`claim`, which lapses at `until`), and a
    // schedules.run made on another runner (`runRequestedAt`).
    owned: v.optional(v.boolean()),
    effort: v.optional(v.string()),
    permissionMode: v.optional(v.string()),
    createdBy: v.optional(v.string()),
    // Since API 36: the pool that picks its threads' login, instead of
    // accountId.
    poolId: v.optional(v.string()),
    // Since API 51: a shell command its runner runs before each run; a run
    // whose check prints nothing is skipped (docs/protocol.md, Schedules).
    check: v.optional(v.string()),
    // Since API 55: how long that check may take, in seconds.
    checkTimeoutSecs: v.optional(v.number()),
    // Since API 97: with poolId, the kind of login ("opencode") a pool of
    // several kinds starts its threads on.
    provider: v.optional(v.string()),
    // Since API 100: each thread it starts begins starred.
    starThreads: v.optional(v.boolean()),
    // Since API 115: a scheduled model can fall back within its named pool.
    modelFallback: v.optional(v.boolean()),
    // Since API 168: the thread's own work it watches ("the YouTube upload").
    waitingFor: v.optional(v.string()),
    claim: v.optional(v.object({ holder: v.string(), until: v.number() })),
    runRequestedAt: v.optional(v.string()),
    runRequestedAuthority: v.optional(v.string()),
    runRequestedBy: v.optional(v.union(v.literal('full'), v.literal('ask'), v.literal('auto'))),
    // Internal rearm tracking (stripped from schedules/schedulesSince queries):
    // `postRearm` lists the `updatedAt` strings written at or after the latest
    // explicit `rearm: true` (clock-skew-safe), and `supersededRunAt` records a
    // pre-rearm run's `lastRun.at` so runner retries with the rearmed revision
    // cannot cancel the replacement. (`rearmedAt` kept optional for rows from 8e437fe06.)
    rearmedAt: v.optional(v.string()),
    postRearm: v.optional(v.array(v.string())),
    supersededRunAt: v.optional(v.string()),
    // When what a runner reads last changed (API 48), for sync:schedulesSince.
    // A claim doesn't move it: runners aren't told about claims, so a claim
    // re-runs nobody. Rows from before have none until they're next written,
    // and are read when a runner first reads the whole table.
    updatedMs: v.optional(v.number()),
  })
    .index('by_runnerId', ['runnerId'])
    .index('by_scheduleId', ['id'])
    .index('by_updated', ['updatedMs'])
    .index('by_runner_updated', ['runnerId', 'updatedMs']),

  // A schedule gone or moved off a runner in the last day, so a runner
  // following sync:schedulesSince hears of it. One away for longer reads the
  // whole table when it's back anyway.
  scheduleGone: defineTable({ id: v.string(), runnerId: v.string(), at: v.number() })
    .index('by_at', ['at'])
    // A gone id stays its runner's while this lasts (scheduleIdTaken).
    .index('by_scheduleId', ['id'])
    .index('by_runner_at', ['runnerId', 'at']),

  // Pools shared by every runner (API 38, docs/protocol/settings.md, "Pools"): one
  // row per pool, in `order`. Members are logins by provider and email, as
  // login ids are each runner's own; one with no email is named by the
  // runner that has it and its id there.
  pools: defineTable({
    id: v.string(),
    title: v.string(),
    members: v.array(v.object({ provider: v.string(), email: v.optional(v.string()), runnerId: v.optional(v.string()), accountId: v.optional(v.string()), backup: v.optional(v.boolean()) })),
    folders: v.optional(v.array(v.string())),
    keepThreads: v.optional(v.boolean()), // since API 171
    icon: v.optional(v.string()),
    order: v.number(),
    updatedAt: v.string(),
    updatedBy: v.string(),
  }).index('by_poolId', ['id']),

  // What a client needs to know about schedules all the time, one small row
  // per active one (API 45): the website's sidebar uses them to put threads
  // waiting on a schedule under Hibernating and to count them. A live read of
  // `schedules` costs about 150 KB and re-runs on every claim and run, as each
  // writes the row with its whole message. Kept by the sync:*Schedule
  // functions, and only written when one of these fields changes.
  scheduleWakes: defineTable({
    scheduleId: v.string(),
    runnerId: v.string(),
    threadId: v.optional(v.string()),
    nextRunAt: v.optional(v.string()),
  }).index('by_scheduleId', ['scheduleId']),

  // A machine's figures for the website's Runners view (API 45,
  // runner/src/runner-stats.ts), written only while runnerWatch is fresh.
  runnerStats: defineTable({
    runnerId: v.string(),
    at: v.number(),
    cpuPercent: v.number(),
    cores: v.number(),
    memUsed: v.number(),
    memTotal: v.number(),
    diskFree: v.number(),
    diskTotal: v.number(),
    load1: v.optional(v.number()),
    uptimeSec: v.number(),
    machine: v.optional(v.string()),
    os: v.optional(v.string()),
  }).index('by_runnerId', ['runnerId']),

  // One row: until when someone has the Runners view open. Runners subscribe,
  // and report only while it's in the future.
  runnerWatch: defineTable({ until: v.number() }),

  // One row: the order Mike put his runners in on the phone (API 56). A new
  // thread from the phone starts on the first of them that's online, and so
  // does one that names no runner (phone.ts mainRunner). Only a phone token
  // sets it, so a runner key can never move itself up.
  runnerOrder: defineTable({ runnerIds: v.array(v.string()) }),

  // One row: models Mike starred in the model picker ("<provider>:<id>", in
  // the order starred, API 116). Synced across Mac, iPhone and Android.
  // `rev` increases on each change so a delayed save reply never overwrites
  // a newer live subscription snapshot from another device.
  starredModels: defineTable({ models: v.array(v.string()), rev: v.optional(v.number()) }),

  // Stable opt-in for live queries. They should not read the whole task
  // list again every time the runner sends its heartbeat.
  taskWorkspaces: defineTable({ runnerId: v.string() }).index('by_runnerId', ['runnerId']),
  taskActivity: defineTable({ runnerId: v.string(), ...taskActivityFields })
    .index('by_runner_id_task', ['runnerId', 'id', 'taskId'])
    .index('by_runner_task', ['runnerId', 'taskId'])
    .index('by_runner_thread', ['runnerId', 'threadId']),
  // Each project's tasks and open questions (API 122), keyed like
  // projects by (runnerId, id). docs/protocol/projects.md, "Tasks".
  // `changedMs` (API 160): Convex's time at each write, so the runner
  // follows only what changed (sync:projectTasksSince). Never sent out.
  projectTasks: defineTable({ runnerId: v.string(), changedMs: v.optional(v.number()), ...projectTaskFields })
    .index('by_runner_closedAt', ['runnerId', 'closedAt'])
    .index('by_runner_id', ['runnerId', 'id'])
    .index('by_runner_project_closedAt', ['runnerId', 'projectId', 'closedAt'])
    .index('by_runner_changed', ['runnerId', 'changedMs']),

  // One row: cross-device user preferences synced across Mac, iPhone and
  // Android (API 118): recent slash commands, last-used new-thread picker
  // choices, accent colour, and dictation custom words, with per-field `revs`;
  // from API 158 the Mac's saved task views too.
  userPrefs: defineTable({
    recentSlash: v.optional(v.array(v.string())),
    lastPicker: v.optional(lastPickerPrefs),
    accent: v.optional(v.string()),
    dictationWords: v.optional(v.array(v.string())),
    taskViews: v.optional(taskViewsPref),
    revs: v.optional(v.record(v.string(), v.number())),
  }),

  accounts: defineTable({
    runnerId: v.string(),
    id: v.string(),
    provider: v.string(),
    title: v.string(),
    note: v.optional(v.string()),
    email: v.optional(v.string()),
    plan: v.optional(v.string()),
    defaultModel: v.optional(v.string()),
    // API 20: what the phone's new thread pickers offer; model & description since API 107.
    models: v.optional(v.array(v.object({ id: v.string(), model: v.optional(v.string()), title: v.string(), description: v.optional(v.string()), effortLevels: v.optional(v.array(v.string())), defaultEffort: v.optional(v.string()) }))),
    defaultEffort: v.optional(v.string()),
    // API 91: a Claude login's sign-in, for the Mac's Runners panel.
    loginEndsAt: v.optional(v.string()),
    signedOut: v.optional(v.boolean()),
    planEnded: v.optional(v.boolean()), // since API 107
    yearToken: v.optional(v.object({ madeAt: v.optional(v.string()) })),
    resetHint: v.optional(resetHint),
    usage: v.optional(
      v.object({
        windows: v.array(v.object({ kind: v.string(), title: v.string(), remainingPercent: v.number(), resetsAt: v.optional(v.string()), detail: v.optional(v.string()) })),
        readAt: v.string(),
        source: v.string(),
        stale: v.optional(v.boolean()),
        blocked: v.optional(v.boolean()),
        spendLimitUntil: v.optional(v.string()),
        notice: v.optional(v.string()),
        resets: v.optional(usageResets),
      }),
    ),
  })
    .index('by_runnerId', ['runnerId'])
    // sync:upsertAccounts (API 37) finds the one account it changes.
    .index('by_runner_id', ['runnerId', 'id']),

  // A copy of each accounts row's usage reading and nothing else, which is
  // all sync:sharedUsage needs. Reading accounts rows for it read their model
  // lists too (48 of 58 KB on Mike's runners, about 44 MB a day). Kept in step
  // by setAccounts and upsertAccounts; filled from accounts the first time
  // either runs on a deployment (backendMarks `usage-readings-filled`).
  usageReadings: defineTable({
    runnerId: v.string(),
    accountId: v.string(),
    provider: v.string(),
    email: v.string(),
    usage: v.object({
      windows: v.array(v.object({ kind: v.string(), title: v.string(), remainingPercent: v.number(), resetsAt: v.optional(v.string()), detail: v.optional(v.string()) })),
      readAt: v.string(),
      source: v.string(),
      stale: v.optional(v.boolean()),
      blocked: v.optional(v.boolean()),
      spendLimitUntil: v.optional(v.string()),
      notice: v.optional(v.string()),
      resets: v.optional(usageResets),
    }),
  })
    .index('by_runner_account', ['runnerId', 'accountId']),

  // APNs tokens for push (step 4), one row per phone install.
  devices: defineTable({
    apnsToken: v.string(),
    environment: v.union(v.literal('sandbox'), v.literal('production')),
    tokenName: v.string(),
    // The phone token it registered with, so revoking that token stops its
    // pushes (tokens.ts, devices:targets). Rows from before 5 Nov 2026 only
    // have tokenName and get no pushes (pushTargets.ts).
    tokenId: v.optional(v.id('tokens')),
    updatedAt: v.number(),
    // When this phone wants a push (phone:setNotifications, API 3):
    // "away" (the default) only while Mike isn't at the Mac, "always", or "off".
    notify: v.optional(v.union(v.literal('away'), v.literal('always'), v.literal('off'))),
    // The phone's own key for encrypting what goes through the push relay
    // (API 4): base64 of 32 bytes, made on the phone and sent only here.
    pushKey: v.optional(v.string()),
    // "android" (API 66): apnsToken is the phone's Firebase token, and a push
    // goes through the relay to Firebase. "webpush" (API 93, the F-Droid
    // build): apnsToken is its UnifiedPush endpoint, an https address this
    // deployment posts to itself (push.ts, webPushEndpoint.ts), with the keys
    // in webPush. Absent: an Apple token.
    platform: v.optional(v.union(v.literal('android'), v.literal('webpush'))),
    // For "webpush": the subscription's p256dh and auth, base64url (RFC 8291).
    webPush: v.optional(v.object({ p256dh: v.string(), auth: v.string() })),
    // The thread this phone has open on screen (phone:setViewing), stamped
    // each half minute while it stays open: no push for that thread goes to
    // this phone while it's fresh (pushTargets.ts viewingThread).
    viewing: v.optional(v.object({ threadId: v.string(), at: v.number() })),
  })
    .index('by_apnsToken', ['apnsToken'])
    // A token's phones: at most MAX_DEVICES_PER_TOKEN (phone:registerDevice),
    // deleted a batch at a time once it's revoked (tokens.ts dropDevices).
    .index('by_tokenId', ['tokenId', 'updatedAt'])
    // Rows from before tokenId, by name (tokens.ts dropDevices).
    .index('by_tokenName', ['tokenName', 'tokenId']),

  // The pictures of a shared thread (API 8), in file storage, uploaded by
  // the runner while the thread is shared and dropped when it stops
  // (sync:addShareImage, sync:dropShareImages). `path` is the file on the
  // Mac it came from, so the runner sends each once; `src` is set for one
  // the agent wrote into its text as Markdown, the address the page swaps.
  shareImages: defineTable({
    threadId: v.string(),
    seq: v.number(),
    path: v.string(),
    src: v.optional(v.string()),
    storageId: v.id('_storage'),
    mediaType: v.string(),
    width: v.optional(v.number()),
    height: v.optional(v.number()),
  })
    .index('by_thread_seq', ['threadId', 'seq'])
    .index('by_storageId', ['storageId']),

  // Pictures an agent showed Mike, for the phone (API 24), from any thread:
  // ones in its replies (`src`, the address it wrote, which the phone swaps)
  // and image files it pinned (`pinned`). In file storage, uploaded by the
  // runner, and gone with the thread (sync:removeThreads). Apart from
  // shareImages, as stopping sharing drops those and readers of a shared
  // page must only ever get what was uploaded for it.
  replyImages: defineTable({
    threadId: v.string(),
    seq: v.number(),
    path: v.string(),
    src: v.optional(v.string()),
    pinned: v.optional(v.boolean()),
    storageId: v.id('_storage'),
    mediaType: v.string(),
    width: v.optional(v.number()),
    height: v.optional(v.number()),
  })
    .index('by_thread_seq', ['threadId', 'seq'])
    .index('by_thread_src', ['threadId', 'src'])
    .index('by_storageId', ['storageId']),

  sharedPreviews: defineTable({
    threadId: v.string(),
    pathHash: v.string(),
    name: v.string(),
    storageId: v.id('_storage'),
    mediaType: v.string(),
    modifiedAt: v.string(),
  })
    .index('by_thread_seq', ['threadId', 'pathHash'])
    .index('by_storageId', ['storageId']),

  // This backend's registration with the push relay (docs/push-relay.md),
  // made the first time a push goes that way. One row.
  // This deployment's VAPID key pair (RFC 8292) for the F-Droid build's
  // UnifiedPush notifications (API 93): one row, made the first time a
  // phone asks for it (phone:webPushKey) or a web push goes out. The
  // private part (d) never leaves the deployment; the phone gets x and y.
  webPushVapid: defineTable({
    x: v.string(),
    y: v.string(),
    d: v.string(),
    createdAt: v.number(),
  }),
  // The install saved before relayRegistrations (20 Nov 2026): the first
  // send after the update takes it over (devices.ts takeRelayInstall) and
  // deletes it. Nothing writes it now.
  relayInstall: defineTable({
    installId: v.string(),
    installKey: v.string(),
    url: v.string(),
    createdAt: v.number(),
  }),

  // This deployment's install with the push relay, one row per relay
  // address (push.ts), its lifecycle on a machine (relayInstallMachine.ts):
  // registering, registered with its id and key, or unregistered.
  relayRegistrations: defineTable({
    url: v.string(),
    installState: installStateV,
    installStateTimers: machineTimers,
  }).index('by_url', ['url']),

  // Whether pushes are getting through (pushHealth.ts): one row, written
  // by push.ts after each send, read by the owner runner's heartbeat.
  pushHealth: defineTable({
    lastOkAt: v.optional(v.number()),
    failingSince: v.optional(v.number()),
    lastFailAt: v.optional(v.number()),
    failed: v.optional(v.number()),
    lastFailure: v.optional(v.string()),
    via: v.optional(v.union(v.literal('apple'), v.literal('relay'))),
  }),

  // A registration with the push relay in progress (push.ts relayInstall):
  // the nonce sent with it, which the relay posts back to /relay/verify
  // (http.ts) to check the request came from this deployment. Used once,
  // and gone within minutes either way. `attempt` (20 Nov 2026): the
  // registration it's for (relayInstallStates.ts), which must still hold the
  // install, with time to spare, for the relay to be told yes.
  relayChecks: defineTable({
    nonce: v.string(),
    createdAt: v.number(),
    attempt: v.optional(v.string()),
  }).index('by_nonce', ['nonce']),

  // Shared memory (API 84, memorySync.ts): the main Mac's global CLAUDE.md
  // and memory files, which the other runners copy down. Only the owner key
  // writes them. A deleted file stays as a row with `gone`, so a runner that
  // was away hears it went. `seq` goes up by one for each change.
  memoryFiles: defineTable({
    path: v.string(),
    hash: v.string(),
    text: v.string(),
    gone: v.optional(v.boolean()),
    seq: v.number(),
    updatedMs: v.number(),
  })
    .index('by_path', ['path'])
    .index('by_seq', ['seq']),

  // What a runner key's agents saved to memory there (API 84), waiting for
  // the main Mac to take it: one row per version, so two logins' edits of
  // one file are both kept. Only the owner reads these, as data.
  memoryOffers: defineTable({
    runnerId: v.string(),
    path: v.string(),
    hash: v.string(),
    text: v.string(),
    at: v.number(),
  })
    .index('by_runner_path_hash', ['runnerId', 'path', 'hash'])
    .index('by_at', ['at']),

  // How many offers each runner has waiting, so the cap is checked without
  // reading every waiting offer's text.
  memoryOfferCounts: defineTable({
    runnerId: v.string(),
    count: v.number(),
  }).index('by_runnerId', ['runnerId']),
});
export default appSchema;
