// Each project's tasks and open questions (docs/protocol/projects.md,
// "Tasks"; the projectTasks experiment). Kept in Convex from API 122, so the
// phone and the web read the same list; this runner follows its rows there
// and keeps a copy in tasks.json, which is the store itself with sync off or
// an older backend. A change made here is written to the copy at once and
// sent to Convex in the background (`pending`), so the app and agents never
// wait on the network.
import { createActivity, listMemberships, type ActivityPage, type ActivityQuery, type TaskActivity } from './task-activity.ts';
import { readCurrentView, VIEW_TEXT_MAX, type ParsedView, type ParseViewResult } from './task-views.ts';
import type { AskTurn, TaskAskResult } from './task-ask.ts';
import { createReadyEntry, hasExpired, getTaskSnapshot, isConditionalTask, type ReadyEntry, type ReadyHint, type TaskMatch } from './task-ready.ts';
import crypto from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Clock } from './clock.ts';
import { settleSince } from './since-settle.ts';
import type { Logger } from './log.ts';
import type { Notification } from './runner.ts';
import type { Post, Subscribe } from './sync.ts';
import { ErrorCode, RpcError } from './protocol.ts';
import { atomicWriteFileSync, readJsonSync } from './fsutil.ts';
import { badProjectTask, MAX_TASK_BYTES_PER_RUNNER, MAX_TASKS_PER_CALL, MAX_TASKS_PER_RUNNER, taskBytes, TASK_ASK_SAID_MAX, TASK_ASK_TEXT_MAX, TASK_ASK_TURNS_MAX, TASK_AUTO_FIELDS, TASK_CHANGES_MAX, TASK_KINDS, TASK_LINKS_MAX, TASK_LIST_MAX, TASK_NUMBER_MAX, TASK_OPTIONS_MAX, TASK_PRIORITIES, TASK_TEXT_MAX, TASK_THREADS_MAX, TASK_TITLE_MAX } from './project-task-limits.ts';
import { PROJECT_TASK_METADATA_API_VERSION, TASK_DELETE_API_VERSION, TASK_SINCE_API_VERSION, TASK_WORKSPACE_API_VERSION } from './sync.ts';

export { TASK_KINDS, TASK_PRIORITIES, TASK_TITLE_MAX };
// Who adds what (docs/protocol/task-workspace.md): the top level of the list is
// the user's, agents work underneath it. update_tasks enforces the parts a
// check can (threadbear-mcp.ts); this is the rest.
export const TASK_GUIDANCE = 'Add milestones and research as subtasks of an existing task, with why in details. No tasks for steps, questions or finished work: keep an open question as a comment on its task or a project note. A top-level task only when the user asks for one (quote them in asked): otherwise offer it in end_turn.next. A check-back is a schedule.';
// One of the user's tasks an agent says it has finished: it stays open, on
// that thread's done card as a Close row, until they tick it there (`on`,
// which closes it at once; `was` is the state an untick puts back). Kept on
// this runner only (docs/protocol/task-workspace.md, "Closing on the done
// card"). Until 20 Dec 2026 `on` meant "closes when they archive the thread".
// `shelved`: they archived that thread without ticking it, so its row is
// gone from the card and it holds no thread, but the Tasks page still says
// an agent finished it.
export type TaskClosing = { threadId: string; on: boolean; was?: OpenTaskState; shelved?: true };
// The fields the New task box left for the small model to fill in
// (tasks.create's autoFields, task-autofill.ts), and the ones it has filled:
// shown on the task as automatic until someone else changes them. Kept on
// this runner only, like a closing note.
export type AutoField = (typeof TASK_AUTO_FIELDS)[number];
// Fills a saved task's automatic fields in (task-autofill.ts fillTask).
export type AutoFill = (task: ProjectTask, fields: AutoField[]) => unknown;
function autoFields(v: unknown): AutoField[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.some((f) => typeof f !== 'string' || !(TASK_AUTO_FIELDS as readonly string[]).includes(f))) throw bad(`autoFields is a list of ${TASK_AUTO_FIELDS.join(', ')}.`);
  return [...new Set(v as AutoField[])];
}
// Which shown fields an edit changes, by the names autoFields uses.
function editedFields(e: TaskEdit): AutoField[] {
  const out: AutoField[] = [];
  if (e.title !== undefined) out.push('title');
  if (e.list !== undefined) out.push('list');
  if (e.priority !== undefined) out.push('priority');
  if (e.projectIds !== undefined) out.push('projects');
  if (e.tags !== undefined) out.push('tags');
  if (e.due !== undefined) out.push('due');
  if (e.kind !== undefined) out.push('kind');
  return out;
}
// Which of those fields differ between two copies of a task, compared as
// fillTask compares them (task-autofill.ts).
function changedAutoFields(a: ProjectTask, b: ProjectTask): AutoField[] {
  const same: Record<AutoField, boolean> = {
    title: a.title === b.title,
    list: a.list === b.list,
    priority: a.priority === b.priority,
    projects: JSON.stringify(a.projectIds ?? []) === JSON.stringify(b.projectIds ?? []),
    tags: JSON.stringify(a.tags ?? []) === JSON.stringify(b.tags ?? []),
    due: a.due === b.due,
    kind: a.kind === b.kind,
  };
  return TASK_AUTO_FIELDS.filter((f) => !same[f]);
}
// The ones waiting on a thread, as its done card shows them off this Mac
// (the thread row's `doneTasks` in Convex, API 145;
// docs/protocol/task-workspace.md, "On the phone and the website").
export type DoneTasks = { closes: { taskId: string; number: number; title: string; on: boolean }[] };
// update_tasks' asked: the user's own words, found in what they said this
// turn. Long enough to be a request, compared without case or spacing.
const ASKED_MIN = 8;
const squash = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
export function quotesUser(asked: string | undefined, said: string[]): boolean {
  const quote = squash(asked ?? '');
  return quote.length >= ASKED_MIN && said.some((text) => squash(text).includes(quote));
}
export const TASK_TYPES = ['task', 'question'] as const;
export const TASK_STATES = ['todo', 'doing', 'waiting', 'done', 'dropped'] as const;
type TaskType = (typeof TASK_TYPES)[number];
type TaskState = (typeof TASK_STATES)[number];
type OpenTaskState = Exclude<TaskState, 'done' | 'dropped'>;
const isOpenState = (s: unknown): s is OpenTaskState => s === 'todo' || s === 'doing' || s === 'waiting';
// Whether a thread's write on a task links it, so its status, Needs you and
// card follow that thread. An agent's does when it takes the work up, or adds
// a subtask, a piece of what it's on (task-proof.ts closes those by their
// threads). One that writes an errand down, or comments on a task, is doing
// something else, and its own questions aren't the task's. The history names it either way
// (docs/protocol/task-workspace.md, "Which threads are linked"). With the
// workspace off there's no history, so the link is all that names it.
const linksThread = (workspace: boolean, by: TaskBy | undefined, state: TaskState | undefined, addsSubtask = false): boolean =>
  !workspace || by !== 'agent' || addsSubtask || state === 'doing' || state === 'waiting' || state === 'done';
type TaskPriority = (typeof TASK_PRIORITIES)[number];
type TaskKind = (typeof TASK_KINDS)[number];
type TaskLink = { title?: string; url: string };
export type TaskOwner = { kind: 'you' } | { kind: 'agent' } | { kind: 'person'; name: string };
type TaskOption = { label: string; does?: string };
type TaskBy = 'you' | 'agent' | 'librarian';

type WorkspaceFields = { projectIds?: string[]; tags?: string[] };

export type ProjectTask = WorkspaceFields & {
  id: string;
  number: number;
  projectId: string;
  type: TaskType;
  title: string;
  state: TaskState;
  owner?: TaskOwner;
  parentId?: string;
  details?: string;
  answer?: string;
  options?: TaskOption[];
  due?: string;
  list?: string;
  priority?: TaskPriority;
  kind?: TaskKind;
  links?: TaskLink[];
  threadIds: string[];
  unlinkedThreadIds?: string[];
  order: number;
  by: TaskBy;
  rev: number;
  createdAt: string;
  updatedAt: string;
  closedAt?: string;
};

export type TasksSource = { post: Post; subscribe: Subscribe; key: string; runnerId: string; apiVersion?: number };

export type NewTask = WorkspaceFields & {
  projectId: string;
  title: string;
  type?: TaskType;
  state?: TaskState;
  owner?: TaskOwner | null;
  parentId?: string | null;
  details?: string | null;
  options?: TaskOption[] | null;
  due?: string | null;
  list?: string | null;
  priority?: TaskPriority | null;
  kind?: TaskKind | null;
  links?: TaskLink[] | null;
  threadId?: string;
  by: TaskBy;
  agent?: TaskAgent;
  // The fields the model is about to fill (tasks.create's autoFields), shown
  // as still on their way from the first tasks.updated on.
  autoFilling?: AutoField[];
};

// null clears a field; undefined leaves it.
// The agent behind a change, for its activity (task-activity.ts).
type TaskAgent = { provider: string; model?: string };

export type TaskEdit = WorkspaceFields & {
  by?: TaskBy;
  agent?: TaskAgent;
  comment?: string;
  rev?: number;
  title?: string;
  type?: TaskType;
  state?: TaskState;
  owner?: TaskOwner | null;
  parentId?: string | null;
  details?: string | null;
  answer?: string | null;
  options?: TaskOption[] | null;
  due?: string | null;
  list?: string | null;
  priority?: TaskPriority | null;
  kind?: TaskKind | null;
  links?: TaskLink[] | null;
  addThread?: string;
  removeThread?: string;
  beforeId?: string | null;
  // The user asked this turn for the agent to close or drop it
  // (update_tasks' asked, found in their words): it happens at once. On the
  // librarian's edit, they told it to (task-ask.ts): the history says so.
  userAsked?: boolean;
  // The whole list, for merging two tasks and undoing it (applyChanges).
  threadIds?: string[];
};

// The fields a change can set (tasks.apply), null for unset; a list is always
// whole. `was` is what they were: it's made only while they still are, so
// other fields can have changed since, and undoing it is the same the other
// way round.
export type TaskFields = Pick<TaskEdit, 'title' | 'state' | 'owner' | 'parentId' | 'details' | 'due' | 'list' | 'priority' | 'kind' | 'links' | 'projectIds' | 'tags' | 'threadIds'>;
export type TaskChange = { taskId: string; set: TaskFields; was: TaskFields; comment?: string };
const TASK_FIELDS = ['title', 'state', 'owner', 'parentId', 'details', 'due', 'list', 'priority', 'kind', 'links', 'projectIds', 'tags', 'threadIds'] as const satisfies readonly (keyof TaskFields)[];
const isTaskField = (k: string): k is (typeof TASK_FIELDS)[number] => (TASK_FIELDS as readonly string[]).includes(k);

/** Those fields as the task has them now, as a change writes them. */
export function readTaskFields(t: ProjectTask, fields: readonly string[]): TaskFields {
  const now: Required<TaskFields> = {
    title: t.title, state: t.state, owner: t.owner ?? null, parentId: t.parentId ?? null, details: t.details ?? null, due: t.due ?? null, list: t.list ?? null,
    priority: t.priority ?? null, kind: t.kind ?? null, links: t.links ?? null, projectIds: listMemberships(t), tags: t.tags ?? [], threadIds: t.threadIds,
  };
  return Object.fromEntries(TASK_FIELDS.filter((f) => fields.includes(f)).map((f) => [f, now[f]]));
}

// Longer than a model call can take (models/index.ts waits 60 s for one).
const AUTO_FILL_GIVE_UP_MS = 90_000;
// How new a task the phone saved with autoFields must be when this runner
// first hears it for the model to fill it in: generous, as the Mac may have
// slept since. What stops a second fill is fillsHeard and the row's
// autoFill going, not this.
const AUTO_FILL_HEARD_MS = 7 * 24 * 3600_000;
// Done and dropped tasks stay listed this long after they close.
const CLOSED_SHOWN_MS = 30 * 24 * 3600_000;
const RETRY_MS = 30_000;
// How long a handover waits for task writes already on their way (freeze):
// longer than a post can take (sync.ts POST_TIMEOUT_MS), so one Convex took
// has answered by then.
const FREEZE_SETTLE_MS = 20_000;
// Following only what changed (sync:projectTasksSince), the runner reads
// again this long after hearing writes, from before them, for any that
// started first and landed second: a write's time is when it started in
// Convex (a mutation's code may run a second, but its reads can wait on the
// database longer).
export const SINCE_OVERLAP_MS = 60_000;

export const TASK_WAIT_WHY = 'A task of his is finished here, for him to tick off.';
const isClosed = (t: Pick<ProjectTask, 'state'>): boolean => t.state === 'done' || t.state === 'dropped';
const bad = (message: string): RpcError => new RpcError(ErrorCode.badParams, message);

export type ProjectTaskDeps = {
  home: string;
  clock: Clock;
  log: Logger;
  on: () => boolean;
  workspace?: () => boolean;
  readyOn?: () => boolean;
  publish: (n: Notification) => void;
  // The link to Convex, when the backend keeps tasks (Sync.tasksSource).
  source: () => TasksSource | undefined;
  projectExists: (projectId: string) => boolean;
};

// What putProjectTasks answers for each task. `full`: this runner key has
// as many tasks, or bytes of them, as Convex keeps for one (API 128), so
// it wasn't written.
type PutResult = { id: string; rev?: number; conflict?: ProjectTask; full?: boolean };

export class ProjectTaskStore {
  private ready = new Map<string, ReadyEntry>();
  private closing = new Map<string, TaskClosing>();
  private autoFilled = new Map<string, AutoField[]>();
  // The fields the model is filling in right now (task-autofill.ts): the
  // app greys them out until they land. Not saved: a restart drops the fill.
  private autoFilling = new Map<string, AutoField[]>();
  private fill?: AutoFill;
  // Tasks the phone saved with autoFields (the row's `autoFill`, API 153)
  // whose fill has started, with the rev their row last asked at (null once
  // it stops asking), kept in tasks.json so a restart or the next snapshot
  // doesn't fill one again. Kept while one could still start
  // (AUTO_FILL_HEARD_MS), so a row an older runner writes back as it heard
  // it isn't filled twice either.
  private fillsHeard = new Map<string, number | null>();
  // Phone fills a restart cut short, with the fields still to fill, until
  // setAutoFill starts them again.
  private resumeFills = new Map<string, AutoField[]>();
  private file: string;
  private items = new Map<string, ProjectTask>();
  // Changed here and not yet in Convex: the rev Convex had when the change
  // began (undefined for a task Convex hasn't seen).
  private pending = new Map<string, number | undefined>();
  private adopted = false;
  // Part of the same atomic file as pending tasks, so a restart cannot
  // separate a task update from its history. Only unacknowledged entries
  // remain here once connected to a workspace backend.
  private activityQueue = new Map<string,TaskActivity[]>();
  private adopting?: Promise<void>;
  // Put up already by a first upload that failed part way, kept in
  // tasks.json until it's done: adopted again, one changed since would come
  // back as a row Convex had, and its change go. A change to one goes by
  // flush, from Convex's rev.
  private uploaded = new Set<string>();
  // Deleted for good here (tasks.delete) and not yet in Convex: kept in
  // tasks.json until sync:deleteProjectTasks has them, and their rows
  // ignored meanwhile, so a delete made offline isn't undone by the next
  // snapshot.
  private deleting = new Set<string>();
  private deletingNow?: Promise<void>;
  private unsubscribe?: () => void;
  // Which query `unsubscribe` follows: the whole list (sync:projectTasks,
  // before API 160) or only what changed (sync:projectTasksSince).
  private following?: 'whole' | 'since';
  // Deleted for good here and gone from Convex too (sync:deleteProjectTasks
  // answered). An answer on its way before that can still hold one, and an
  // answer of only what changed never says it's gone, so they're ignored for
  // as long as this runs (a task id is never used again).
  private gone = new Set<string>();
  // Convex's copy of a task, heard while a change made here was on its way
  // (heard keeps this copy meanwhile). Following only what changed, Convex
  // may not send it again, so once the change lands a newer one is taken.
  private held = new Map<string, ProjectTask>();
  private timer?: NodeJS.Timeout;
  private flushing?: Promise<void>;
  private frozen = false;
  // Frozen and settled: what was on its way when it froze has answered (or
  // FREEZE_SETTLE_MS passed), so tasks.json is the new runner's from here.
  private sealed = false;
  private deps: ProjectTaskDeps;

  constructor(deps: ProjectTaskDeps) {
    this.deps = deps;
    this.file = path.join(deps.home, 'tasks.json');
    const saved = readJsonSync<{ ready?: [string, ReadyEntry][]; closing?: [string, TaskClosing][]; autoFilled?: [string, string[]][]; autoFillHeard?: [string, number | null][]; autoFillRunning?: [string, string[]][]; tasks?: ProjectTask[]; activity?: TaskActivity[]; pending?: [string, number | null][]; adopted?: boolean; uploaded?: string[]; deleting?: string[] }>(this.file);
    for (const t of saved?.tasks ?? []) if (t && typeof t.id === 'string') this.items.set(t.id, { ...withoutAutoFill(t), threadIds: t.threadIds ?? [] });
    for (const [id, rev] of saved?.autoFillHeard ?? []) if (this.items.has(id)) this.fillsHeard.set(id, typeof rev === 'number' ? rev : null);
    for (const [id, entry] of saved?.ready ?? []) if (this.items.has(id)) this.ready.set(id, entry);
    // A tick saved before 20 Dec 2026 meant "closes on archive", on a task
    // still open: that one waits for a tick again. One saved since (it has
    // `was`) on a task that isn't done was overtaken elsewhere, and goes.
    for (const [id, c] of saved?.closing ?? []) {
      const t = this.items.get(id);
      if (!t || typeof c?.threadId !== 'string') continue;
      const on = c.on === true && t.state === 'done';
      const overtaken = c.on === true && !on && c.was !== undefined;
      if (on || (!isClosed(t) && !overtaken)) this.closing.set(id, { threadId: c.threadId, on, ...(on && isOpenState(c.was) ? { was: c.was } : {}), ...(!on && c.shelved === true ? { shelved: true } : {}) });
    }
    for (const [id, fields] of saved?.autoFilled ?? []) {
      const kept = Array.isArray(fields) ? fields.filter((f): f is AutoField => (TASK_AUTO_FIELDS as readonly string[]).includes(f)) : [];
      if (this.items.has(id) && kept.length) this.autoFilled.set(id, kept);
    }
    for (const [id, base] of saved?.pending ?? []) if (this.items.has(id)) this.pending.set(id, base ?? undefined);
    // A phone's fill a restart cut short: started again when its row is
    // next heard (heard), whatever the row says by then (a change made here
    // before the restart may already have gone up without autoFill).
    for (const [id, fields] of saved?.autoFillRunning ?? []) {
      const kept = Array.isArray(fields) ? fields.filter((f): f is AutoField => (TASK_AUTO_FIELDS as readonly string[]).includes(f)) : [];
      if (typeof id === 'string' && this.items.has(id) && kept.length) this.resumeFills.set(id, kept);
    }
    for (const item of saved?.activity ?? []) this.queueActivity(item);
    this.adopted = saved?.adopted === true;
    for (const id of saved?.deleting ?? []) if (typeof id === 'string') this.deleting.add(id);
    if (!this.adopted) for (const id of saved?.uploaded ?? []) if (typeof id === 'string' && this.items.has(id)) this.uploaded.add(id);
  }

  // Follows Convex once it can, and checks again every 30 seconds (sync can
  // come on, the backend can be updated, the experiment can be turned on).
  // Until 23 Dec 2026 an agent's write always linked its thread. A top-level
  // to do it added that nothing has changed since was only written down, so the link
  // goes. None are made now, so this finds nothing the next time.
  private unlinkNoters(): void {
    if (!this.workspace() || this.frozen || (!this.adopted && this.deps.source())) return;
    const noted = [...this.items.values()].filter((t) => t.by === 'agent' && !t.parentId && t.rev === 1 && t.state === 'todo' && t.threadIds.length && this.pending.get(t.id) === undefined && !this.closing.has(t.id));
    if (!noted.length) return;
    for (const t of noted) {
      if (!this.pending.has(t.id)) this.pending.set(t.id, t.rev);
      this.items.set(t.id, { ...t, threadIds: [], rev: t.rev + 1 });
    }
    this.deps.log.info('unlinked threads that only wrote a task down', { tasks: noted.length });
    this.changed(noted.map((t) => t.projectId), false);
  }

  start(): void {
    this.unlinkNoters();
    const tick = () => {
      this.expireReady();
      this.connect();
      void this.flush();
      void this.sendDeletes();
    };
    tick();
    this.timer = setInterval(tick, RETRY_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  // A draining runner (handover): the new one owns the tasks now.
  // Changes stop at once; a write already on its way to Convex gets a moment
  // to answer and be saved, so the new runner starts from the rev it left
  // (a change made after it would otherwise go from the old rev and be lost
  // as a conflict). After that, nothing here writes tasks.json.
  async freeze(settleMs = FREEZE_SETTLE_MS): Promise<void> {
    this.frozen = true;
    this.stop();
    const out = [this.flushing, this.adopting, this.deletingNow].filter((p): p is Promise<void> => p !== undefined);
    if (out.length) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled(out),
        new Promise<void>((r) => {
          timer = setTimeout(r, settleMs);
          timer.unref?.();
        }),
      ]);
      clearTimeout(timer);
    }
    this.sealed = true;
  }

  on(): boolean {
    return this.deps.on();
  }

  workspace(): boolean {
    return this.on() && this.deps.workspace?.() === true;
  }

  readyOn(): boolean {
    return !this.frozen && this.workspace() && this.deps.readyOn?.() === true;
  }

  private expireReady(): void {
    if (!this.ready.size) return;
    const changed: string[] = [];
    for (const [id, entry] of this.ready) {
      const task = this.items.get(id);
      if (!task || !isConditionalTask(task) || entry.snapshot !== getTaskSnapshot(task)
        || hasExpired(entry, this.deps.clock.now())) {
        this.ready.delete(id);
        if (task) changed.push(task.projectId);
      }
    }
    if (changed.length) {
      this.save();
      if (this.on()) this.publish(changed);
    }
  }

  canSuggest(task: ProjectTask): boolean {
    if (!isConditionalTask(task)) return false;
    const entry = this.ready.get(task.id);
    return !entry || entry.snapshot !== getTaskSnapshot(task) || hasExpired(entry, this.deps.clock.now());
  }

  forDisplay(task: ProjectTask): ProjectTask & { ready?: ReadyHint; closing?: TaskClosing; autoFilled?: AutoField[]; autoFilling?: AutoField[] } {
    const closing = this.closingNote(task);
    const autoFilled = this.autoFilled.get(task.id);
    const autoFilling = this.autoFilling.get(task.id);
    const shown = closing || autoFilled || autoFilling ? { ...task, ...(closing ? { closing } : {}), ...(autoFilled ? { autoFilled } : {}), ...(autoFilling ? { autoFilling } : {}) } : task;
    const entry = this.ready.get(task.id);
    if (entry?.state !== 'ready' || !this.readyOn() || !isConditionalTask(task) || this.canSuggest(task)) return shown;
    return { ...shown, ready: entry.hint };
  }

  // How a saved task's automatic fields get filled in (main.ts: fillTask
  // with the runner's model), for tasks.create and the phone's.
  setAutoFill(fill: AutoFill | undefined): void {
    this.fill = fill;
  }

  // The fields the model will be asked for: a title only for long text, as
  // fillTask decides, and none without a model.
  autoFillFields(auto: readonly AutoField[], details: string | null | undefined, fill: AutoFill | undefined = this.fill): AutoField[] {
    const hasDetails = typeof details === 'string' && Boolean(details.trim());
    return fill ? auto.filter((f) => f !== 'title' || hasDetails) : [];
  }

  // Starts the model on a saved task's automatic fields, in the background;
  // `filling` (autoFillFields) is already shown as filling. A model that
  // never answers still lets go after AUTO_FILL_GIVE_UP_MS.
  startAutoFill(task: ProjectTask, auto: AutoField[], filling: readonly AutoField[], fill: AutoFill | undefined = this.fill): void {
    // A guessed project shows as automatic from the start.
    if (auto.includes('projects') && task.projectIds?.length) this.markAutoFilled(task.id, ['projects']);
    if (!filling.length || !fill) return;
    // Ended a turn later, so the reply or update that shows it filling is
    // out before the tasks.updated that says it's done.
    const end = () => setTimeout(() => this.endAutoFilling(task.id), 0);
    const giveUp = setTimeout(end, AUTO_FILL_GIVE_UP_MS);
    giveUp.unref?.();
    void Promise.resolve(fill(task, auto)).catch(() => undefined).finally(() => { clearTimeout(giveUp); end(); });
  }

  // The model has answered, or given up: whatever it didn't fill stays as
  // saved, and the app stops greying it out.
  endAutoFilling(id: string): void {
    // Handing over: its change can't be made here, so it stays listed as
    // running for the new runner to start again.
    if (this.frozen) return;
    if (!this.autoFilling.delete(id) || !this.items.has(id)) return;
    if (this.queueAutoFillDrop(id)) this.changed([this.items.get(id)!.projectId]);
    else {
      // No longer running, so a restart doesn't start it again.
      if (this.fillsHeard.has(id)) this.save();
      this.publish([this.items.get(id)!.projectId]);
    }
  }

  // Fields the small model filled on a task (task-autofill.ts), added to
  // any it filled before; the task shows them as automatic.
  markAutoFilled(id: string, fields: readonly AutoField[]): void {
    if (!this.items.has(id) || !fields.length) return;
    const had = this.autoFilled.get(id) ?? [];
    const all = [...new Set([...had, ...fields])];
    if (all.length === had.length) return;
    this.autoFilled.set(id, all);
    this.save();
    this.publish([this.items.get(id)!.projectId]);
  }

  // Someone other than the small model changed these fields: they're theirs
  // now, so no longer shown as automatic, and one changed while the model is
  // still thinking stops waiting at once (fillTask leaves it as they set it).
  // True when that changed what the task shows.
  private forgetAutoFields(id: string, edited: readonly AutoField[]): boolean {
    let noted = false;
    // A fill a restart cut short, still to start again: not for these.
    const resume = this.resumeFills.get(id);
    if (resume) {
      const left = resume.filter((f) => !edited.includes(f));
      if (left.length) this.resumeFills.set(id, left);
      else this.resumeFills.delete(id);
    }
    for (const notes of [this.autoFilled, this.autoFilling]) {
      const had = notes.get(id);
      if (!had) continue;
      const left = had.filter((f) => !edited.includes(f));
      if (left.length === had.length) continue;
      noted = true;
      if (left.length) notes.set(id, left);
      else notes.delete(id);
    }
    return noted;
  }

  // The top level of the list is the user's, and so is anything they added:
  // an agent that finishes one doesn't close it, and can't drop it. Done
  // waits on the done card of the thread that finished it for their tick;
  // either happens at once when they asked the agent for it (update's
  // userAsked).
  private isUsersToClose(task: ProjectTask): boolean {
    return this.workspace() && task.type === 'task' && !isClosed(task) && (task.by === 'you' || !task.parentId);
  }

  // A task's note while it holds: waiting for a tick on an open task, or
  // ticked on one that tick closed.
  private closingNote(task: ProjectTask): TaskClosing | undefined {
    const c = this.closing.get(task.id);
    return c && (c.on ? task.state === 'done' : !isClosed(task)) ? c : undefined;
  }

  // The tasks an agent finished in this thread that wait for the user's tick.
  awaitingTick(threadId: string): ProjectTask[] {
    const out: ProjectTask[] = [];
    for (const [id, c] of this.closing) {
      const t = this.items.get(id);
      if (!c.on && !c.shelved && c.threadId === threadId && t && !isClosed(t)) out.push(t);
    }
    return out.sort((a, b) => a.number - b.number);
  }

  // The user's tick on the done card's Close row: on closes the task there
  // and then, as theirs; off opens it again as it was. From the phone or
  // the website the thread whose card it was on is named, and has to be the
  // one the task waits on.
  setClosing(id: string, on: boolean, threadId?: string): ProjectTask {
    const t = this.items.get(id);
    const c = t && this.closingNote(t);
    // The row went first (they archived the thread with the tick still on
    // its way, 20 Dec 2026): the tick is theirs all the same, so it closes.
    if (t && !c && on) return isClosed(t) ? t : this.update(id, { state: 'done', by: 'you' });
    if (!t || !c || (threadId !== undefined && c.threadId !== threadId)) throw bad("That task isn't waiting on a thread's done card.");
    if (c.on === on) return t;
    return on
      ? this.update(id, { state: 'done', by: 'you' }, { threadId: c.threadId, on: true, ...(isOpenState(t.state) ? { was: t.state } : {}) })
      : this.update(id, { state: c.was ?? 'todo', by: 'you' }, { threadId: c.threadId, on: false });
  }

  // The user says a task an agent finished isn't (the phone's or the
  // website's Tasks, setting the status it has, as the desktop sends
  // tasks.update): the note goes and nothing else changes.
  settleClosing(id: string, threadId: string): ProjectTask {
    const t = this.items.get(id);
    const c = t && this.closingNote(t);
    if (!t || !c || c.on || c.threadId !== threadId) throw bad("An agent isn't waiting on that task.");
    return this.update(id, { state: t.state, by: 'you' });
  }

  // The open tasks an agent says it finished, on a done card or shelved,
  // newest first, for the phone's and the website's Tasks (heartbeat
  // agentFinished, backend API 161). Empty with Tasks off.
  agentFinished(max = 100): { taskId: string; threadId: string }[] {
    if (!this.workspace()) return [];
    const out: { task: ProjectTask; threadId: string }[] = [];
    for (const [id, c] of this.closing) {
      const t = this.items.get(id);
      if (!c.on && t && !isClosed(t)) out.push({ task: t, threadId: c.threadId });
    }
    out.sort((a, b) => b.task.updatedAt.localeCompare(a.task.updatedAt) || b.task.number - a.task.number);
    return out.slice(0, max).map(({ task, threadId }) => ({ taskId: task.id, threadId }));
  }

  // The user archived a thread: its done card's rows go with it. Nothing
  // closes: a task they didn't tick stays open, shelved, so the Tasks page
  // goes on saying an agent finished it. Whoever else archives it leaves
  // the rows for them. `gone`: the thread was deleted, and so are its notes.
  forgetClosingWith(threadId: string, gone = false): void {
    if (!this.workspace()) return;
    const projects = new Set<string>();
    for (const [id, c] of this.closing) {
      if (c.threadId !== threadId || (c.shelved && !gone)) continue;
      const t = this.items.get(id);
      if (gone || c.on || !t || isClosed(t)) this.closing.delete(id);
      else this.closing.set(id, { threadId, on: false, shelved: true });
      if (t) projects.add(t.projectId);
    }
    if (!projects.size) return;
    this.save();
    this.publish([...projects]);
  }

  // The done card's Tasks strip for a thread off this Mac (the phone and the
  // website, through its Convex row): the tasks an agent finished there,
  // ticked (closed by that tick) or not. Undefined with Tasks off or nothing
  // to show.
  doneTasks(threadId: string): DoneTasks | undefined {
    if (!this.workspace()) return undefined;
    const closes: DoneTasks['closes'] = [];
    for (const [id, c] of this.closing) {
      const t = this.items.get(id);
      if (c.threadId === threadId && !c.shelved && t && this.closingNote(t)) closes.push({ taskId: id, number: t.number, title: t.title, on: c.on });
    }
    closes.sort((a, b) => a.number - b.number);
    return closes.length ? { closes } : undefined;
  }

  // The threads whose done card a change to the tasks could change.
  doneTaskThreads(): Set<string> {
    return new Set([...this.closing.values()].map((c) => c.threadId));
  }

  // What keeps a finished thread in the inbox: one of the user's tasks an
  // agent finished there, theirs to tick off or leave (inbox-guess.ts).
  waitingWhy(threadId: string): string | undefined {
    if (!this.workspace()) return undefined;
    return this.awaitingTick(threadId).length ? TASK_WAIT_WHY : undefined;
  }

  markReady(shown: ProjectTask, match: TaskMatch): void {
    const current = this.items.get(shown.id);
    if (!this.readyOn() || !current || !this.canSuggest(current) || getTaskSnapshot(current) !== getTaskSnapshot(shown)) return;
    this.ready.set(current.id, createReadyEntry(current, match, this.deps.clock.now()));
    this.save();
    this.publish([current.projectId]);
  }

  dismissReady(id: string, matchId: string): ProjectTask {
    const task = this.items.get(id);
    const hint = task && this.forDisplay(task).ready;
    if (!task || !hint || hint.id !== matchId) throw bad('This suggestion is no longer current.');
    this.ready.set(id, { state: 'dismissed', snapshot: getTaskSnapshot(task), until: hint.expiresAt });
    this.save();
    this.publish([task.projectId]);
    return task;
  }

  private queueActivity(item: TaskActivity): void {
    const entries = this.activityQueue.get(item.taskId) ?? [];
    entries.push(item);
    this.activityQueue.set(item.taskId, entries);
  }

  async activity(query: ActivityQuery): Promise<ActivityPage> {
    if (!this.workspace()) throw bad('Tasks workspace is off.');
    if (!!query.taskId === !!query.threadId) throw bad('Give a taskId or a threadId.');
    const src = this.deps.source();
    let page: ActivityPage = { items: [] };
    // Read before asking Convex: an entry that lands while it answers leaves
    // the queue, and may be in neither.
    const queued = query.before ? [] : [...this.activityQueue.values()].flat().filter((item) => (query.taskId ? query.taskId === item.taskId : query.threadId === item.threadId));
    const remote = src && (src.apiVersion ?? 0) >= TASK_WORKSPACE_API_VERSION;
    if (src && remote) {
      page = (await src.post('query', 'sync:taskActivity', { key: src.key, runnerId: src.runnerId, ...query })) as ActivityPage;
    }
    const items = new Map(page.items.map((item) => [item.id, item]));
    for (const item of queued) items.set(item.id, item);
    return { ...page, items: [...items.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt)) };
  }

  // Leave room for the task documents and event bodies in the same
  // mutation, even when replaying a long offline history.
  private batchSize(): number {
    return this.activityQueue.size ? 5 : MAX_TASKS_PER_CALL;
  }

  private prepareActivity(task: ProjectTask, src: TasksSource): { activity?: TaskActivity[] } {
    if ((src.apiVersion ?? 0) < TASK_WORKSPACE_API_VERSION) return {};
    const activity = this.activityQueue.get(task.id)?.slice(0, 20);
    return activity?.length ? { activity } : {};
  }

  private acknowledgeActivity(result: PutResult, sent?: TaskActivity[]): void {
    if (result.full || !sent?.length) return;
    const items = this.activityQueue.get(result.id) ?? [];
    // A remote edit won the revision race. Retain independent comments,
    // but don't tell the story of a local state change that never landed.
    const keep = result.conflict ? items.filter((item) => item.kind === 'comment') : items.slice(sent.length);
    if (keep.length) this.activityQueue.set(result.id, keep);
    else this.activityQueue.delete(result.id);
  }

  private applyWorkspaceFields(task: ProjectTask, fields: WorkspaceFields): void {
    if (fields.projectIds === undefined && fields.tags === undefined) return;
    if (!this.workspace()) throw bad('Tasks workspace is off.');
    if (fields.projectIds !== undefined) {
      const ids = [...new Set(fields.projectIds)];
      for (const id of ids) if (!this.deps.projectExists(id)) throw bad('No project ' + id + '.');
      task.projectIds = ids;
    }
    if (fields.tags !== undefined) task.tags = [...new Set(fields.tags.map((s) => s.trim()).filter(Boolean))];
  }

  // `text` is the message the brief goes before: a task chip in it
  // (`[#41 Title](task:t_…)`, docs/protocol/projects.md) stands for the
  // task's words, so the agent is told which task to read.
  threadBrief(threadId: string, text = ''): string | undefined {
    const open = this.list().filter((t) => !isClosed(t) && t.threadIds.includes(threadId));
    const refs = open.slice(0, 10).map((t) => t.id + ' (' + (this.closingNote(t) ? "finished, the user's to tick off" : t.state) + ')');
    const named = [...new Set([...text.matchAll(/\(task:(t_[A-Za-z0-9]{10})\)/g)].map((m) => m[1]))]
      .map((id) => this.items.get(id))
      .filter((t): t is ProjectTask => !!t && !t.threadIds.includes(threadId))
      .slice(0, 10)
      .map((t) => t.id + ' (#' + t.number + ', ' + t.state + ')');
    const context = (refs.length
      ? 'Linked open tasks: ' + refs.join(', ') + '. A link never asks you to start work. '
      : '') + (named.length ? 'Tasks named in this message: ' + named.join(', ') + '. Read each with list_tasks task. ' : '');
    return '[Threadbear] ' + context +
      'Check list_tasks for existing work. Keep its status and key decisions current with update_tasks. ' + TASK_GUIDANCE;
  }

  // ---------------------------------------------------------------- reads

  list(opts: { projectId?: string; all?: boolean } = {}): ProjectTask[] {
    const now = this.deps.clock.now();
    return [...this.items.values()]
      .filter((t) => !opts.projectId || (opts.projectId === 'unfiled' ? !listMemberships(t).length : listMemberships(t).includes(opts.projectId)))
      .filter((t) => opts.all || !isClosed(t) || !t.closedAt || now - Date.parse(t.closedAt) < CLOSED_SHOWN_MS)
      .sort((a, b) => a.order - b.order || a.number - b.number);
  }

  get(id: string): ProjectTask | undefined {
    return this.items.get(id);
  }

  // A task by id, or by #number in a project.
  find(ref: string, projectId?: string): ProjectTask | undefined {
    const byId = this.items.get(ref);
    if (byId) return byId;
    const n = /^#?(\d+)$/.exec(ref.trim());
    if (!n || !projectId) return undefined;
    const matches = this.list({ projectId, all: true }).filter((t) => t.number === Number(n[1]));
    if (matches.length > 1) throw bad('More than one task has that number here. Use its id.');
    return matches[0];
  }

  // ---------------------------------------------------------------- writes

  create(p: NewTask): ProjectTask {
    this.writable();
    if (!(p.projectId === 'unfiled' && this.workspace()) && !this.deps.projectExists(p.projectId)) throw bad(`No project ${p.projectId}.`);
    // As many as Convex keeps for a runner (closed ones count): it would
    // turn a new one down, so the agent hears it here.
    if (this.items.size >= MAX_TASKS_PER_RUNNER) throw bad(`This runner has ${MAX_TASKS_PER_RUNNER} tasks, the most Convex keeps for one (closed ones count).`);
    const now = this.iso();
    const siblings = [...this.items.values()].filter((t) => t.projectId === p.projectId && (t.parentId ?? null) === (p.parentId ?? null));
    const task: ProjectTask = {
      id: newTaskId(),
      number: Math.min(TASK_NUMBER_MAX, Math.max(0, ...[...this.items.values()].filter((t) => t.projectId === p.projectId).map((t) => t.number)) + 1),
      projectId: p.projectId,
      type: p.type ?? 'task',
      title: cleanTitle(p.title),
      state: p.state ?? 'todo',
      threadIds: p.threadId && linksThread(this.workspace(), p.by, p.state, Boolean(p.parentId)) ? [p.threadId] : [],
      order: Math.max(0, ...siblings.map((t) => t.order)) + 1,
      by: p.by,
      rev: 1,
      createdAt: now,
      updatedAt: now,
    };
    applyOptional(task, p);
    this.applyWorkspaceFields(task, p);
    if (this.workspace() && p.parentId && !p.projectIds) {
      const parent = this.find(p.parentId,p.projectId);
      if (parent?.projectIds) task.projectIds = [...parent.projectIds];
    }
    if (isClosed(task)) task.closedAt = now;
    this.checkParent(task, p.parentId ?? undefined);
    this.check(task);
    this.checkRoom([task]);
    this.items.set(task.id, task);
    if (p.autoFilling?.length) this.autoFilling.set(task.id, [...p.autoFilling]);
    if (this.workspace()) for (const item of createActivity(task, undefined, { by:p.by, addThread:p.threadId, agent:p.agent })) this.queueActivity(item);
    this.pending.set(task.id, undefined);
    this.changed([task.projectId]);
    return task;
  }

  // `note` is setClosing's: the tick's own note, kept where any other state
  // change would settle it.
  update(id: string, e: TaskEdit, note?: TaskClosing): ProjectTask {
    this.writable();
    const old = this.items.get(id);
    if (!old) throw bad(`No task ${id}.`);
    // An agent's done on one of the user's tasks waits for the user: the
    // rest of the edit goes through, and the task waits on the thread's done
    // card. Its dropped doesn't happen at all. Unless they asked for it,
    // which is them doing it.
    // Dropping drops what's under it, so one with a task of theirs beneath
    // it is theirs to drop too.
    const theirs = e.by === 'agent' && !e.userAsked && (e.state === 'done' || e.state === 'dropped')
      && (this.isUsersToClose(old) || (e.state === 'dropped' && this.descendants(id).some((t) => this.isUsersToClose(t))));
    const withThread = theirs && e.state === 'done' && e.addThread ? e.addThread : undefined;
    if (theirs) e = { ...e, state: undefined };
    if (e.rev !== undefined && e.rev !== old.rev) throw new RpcError(ErrorCode.other, `Task #${old.number} changed meanwhile. Load it again.`);
    const link = e.addThread && linksThread(this.workspace(), e.by, withThread ? 'done' : e.state) ? e.addThread : undefined;
    const task: ProjectTask = structuredClone(old);
    if (e.title !== undefined) task.title = cleanTitle(e.title);
    if (e.type) task.type = e.type;
    applyOptional(task, e);
    this.applyWorkspaceFields(task, e);
    if (e.comment !== undefined) {
      if (!this.workspace()) throw bad('Tasks workspace is off.');
      if (!clip(e.comment).trim()) throw bad('A comment cannot be empty.');
    }
    if (e.answer !== undefined) setOrClear(task, 'answer', e.answer === null ? undefined : clip(e.answer));
    if (e.parentId !== undefined) this.checkParent(task, e.parentId ?? undefined);
    if (e.removeThread) {
      if (!this.workspace() || (e.by && e.by !== 'you') || e.addThread) throw bad('Only the user can unlink a thread in Tasks.');
      if (task.threadIds.includes(e.removeThread)) {
        task.threadIds = task.threadIds.filter((id) => id !== e.removeThread);
        task.unlinkedThreadIds = [...(task.unlinkedThreadIds ?? []), e.removeThread].slice(-TASK_THREADS_MAX);
      }
    }
    if (link && task.unlinkedThreadIds?.includes(link)) {
      if (e.by && e.by !== 'you') throw bad('The user unlinked this thread from that task.');
      task.unlinkedThreadIds = task.unlinkedThreadIds.filter((id) => id !== link);
    }
    if (e.threadIds) {
      task.threadIds = [...new Set(e.threadIds)].slice(-TASK_THREADS_MAX);
      if (task.unlinkedThreadIds) task.unlinkedThreadIds = task.unlinkedThreadIds.filter((id) => !task.threadIds.includes(id));
    }
    if (link && !task.threadIds.includes(link)) task.threadIds = [...task.threadIds, link].slice(-TASK_THREADS_MAX);
    if (e.beforeId !== undefined) task.order = this.orderBefore(task, e.beforeId ?? undefined);
    const now = this.iso();
    const changes: ProjectTask[] = [task];
    if (e.state && e.state !== old.state) {
      task.state = e.state;
      if (isClosed(task)) task.closedAt = now;
      else delete task.closedAt;
      // Dropping a task drops what's under it that's still open.
      if (e.state === 'dropped') {
        for (const child of this.descendants(task.id)) {
          if (isClosed(child)) continue;
          changes.push({ ...child, state: 'dropped', closedAt: now, updatedAt: now, rev: child.rev + 1 });
        }
      }
    }
    this.check(task);
    // Any other state anyone sets settles it: closed, or back to work.
    let noted = false;
    if (e.by !== 'librarian' || e.userAsked) noted = this.forgetAutoFields(id, editedFields(e)) || noted;
    // The notes this edit leaves, written only once it holds up (the checks
    // below can refuse it). A ticked row stays while its task is still done.
    const setNotes = (): boolean => {
      let set = false;
      if (withThread) {
        this.closing.set(id, { threadId: withThread, on: false });
        set = true;
      } else if (e.state) {
        for (const t of changes) {
          const c = this.closing.get(t.id);
          if (c && !(c.on && t.state === 'done')) set = this.closing.delete(t.id) || set;
        }
      }
      if (note) {
        this.closing.set(id, note);
        set = true;
      }
      return set;
    };
    if (!e.comment && JSON.stringify({ ...task, rev: 0, updatedAt: '' }) === JSON.stringify({ ...old, rev: 0, updatedAt: '' })) {
      // Only the note changed: nothing for Convex, but the card should know.
      noted = setNotes() || noted;
      if (noted) {
        this.save();
        this.publish([old.projectId]);
      }
      return old;
    }
    task.updatedAt = now;
    task.rev = old.rev + 1;
    // Each as it will go up (a later rev can be a digit longer, a dropped
    // subtask gains closedAt): one Convex refuses holds up every later write.
    for (const t of changes) this.check(t);
    this.checkRoom(changes);
    setNotes();
    for (const t of changes) {
      const before = this.items.get(t.id)!;
      if (this.workspace()) {
        const source = t.id === id ? e : {by:e.by, addThread:e.addThread, agent:e.agent};
        for (const item of createActivity(t,before,source)) this.queueActivity(item);
      }
      if (!this.pending.has(t.id)) this.pending.set(t.id, before.rev);
      this.items.set(t.id, t);
    }
    this.changed([task.projectId, old.projectId]);
    return task;
  }

  // Several changes together, all or none (tasks.apply, task-ask.ts): checked
  // first, and one refused part way puts back those before it. Answers what
  // undoes it, a dropped task's subtasks included.
  applyChanges(changes: readonly TaskChange[], by: 'you' | 'librarian'): { tasks: ProjectTask[]; undo: TaskChange[] } {
    this.writable();
    for (const c of changes) {
      const t = this.items.get(c.taskId);
      if (!t) throw bad("One of those tasks isn't here any more.");
      // Not by its JSON: an app may hand an object's keys back in another order.
      if (!isDeepStrictEqual(readTaskFields(t, Object.keys(c.set)), { ...c.was })) throw new RpcError(ErrorCode.other, `Task #${t.number} has changed since, so it was left alone.`);
    }
    const before = new Map(this.items);
    const undoing = (): TaskChange[] => {
      const out: TaskChange[] = [];
      for (const [id, now] of this.items) {
        const old = before.get(id);
        if (!old || old === now) continue;
        const [is, was] = [readTaskFields(now, TASK_FIELDS), readTaskFields(old, TASK_FIELDS)];
        const fields = TASK_FIELDS.filter((f) => !isDeepStrictEqual(is[f], was[f]));
        if (fields.length) out.push({ taskId: id, set: readTaskFields(old, fields), was: readTaskFields(now, fields) });
      }
      return out;
    };
    const write = (c: TaskChange) => this.update(c.taskId, { ...c.set, by, ...(c.comment ? { comment: c.comment } : {}), ...(by === 'librarian' ? { userAsked: true } : {}) });
    try {
      for (const c of changes) write(c);
    } catch (e) {
      for (const c of undoing()) write(c);
      throw e;
    }
    return { tasks: changes.map((c) => this.items.get(c.taskId)!), undo: undoing() };
  }

  // Gone for good, with everything under it and their history: only the
  // user's app asks (tasks.delete); agents drop. Answers every id removed.
  remove(ref: string): string[] {
    this.writable();
    const task = this.items.get(ref);
    if (!task) throw bad(`No task ${ref}.`);
    const src = this.deps.source();
    if (src && (src.apiVersion ?? 0) < TASK_DELETE_API_VERSION) {
      throw new RpcError(ErrorCode.other, "This Convex backend can't delete tasks yet: update it, or drop the task instead.");
    }
    const gone = [task, ...this.descendants(task.id)];
    for (const t of gone) {
      // Convex may have it (or will, from a first upload part way): it goes
      // there too. One only ever made here just goes.
      if (this.adopted || this.adopting !== undefined || this.uploaded.has(t.id) || this.pending.get(t.id) !== undefined) this.deleting.add(t.id);
      this.items.delete(t.id);
      this.pending.delete(t.id);
      this.uploaded.delete(t.id);
      this.activityQueue.delete(t.id);
      this.ready.delete(t.id);
      this.closing.delete(t.id);
      this.autoFilled.delete(t.id);
      this.autoFilling.delete(t.id);
      this.fillsHeard.delete(t.id);
      this.resumeFills.delete(t.id);
      this.held.delete(t.id);
    }
    this.save();
    this.publish([...new Set(gone.map((t) => t.projectId))]);
    void Promise.resolve().then(() => this.sendDeletes());
    return gone.map((t) => t.id);
  }

  // Deletes made here, to Convex, a call's worth at a time.
  private sendDeletes(): Promise<void> {
    const src = !this.frozen && this.deps.on() ? this.deps.source() : undefined;
    if (!src || !this.deleting.size || (src.apiVersion ?? 0) < TASK_DELETE_API_VERSION) return Promise.resolve();
    this.deletingNow ??= (async () => {
      try {
        while (this.deleting.size && !this.frozen) {
          // After any write already on its way, which could put a row back:
          // before each call, as one can start while the last was out.
          await this.adopting?.catch(() => undefined);
          await this.flushing;
          if (this.frozen) break;
          const ids = [...this.deleting].slice(0, MAX_TASKS_PER_CALL);
          if (!ids.length) break;
          await src.post('mutation', 'sync:deleteProjectTasks', { key: src.key, runnerId: src.runnerId, ids });
          for (const id of ids) (this.deleting.delete(id), this.gone.add(id));
          this.save();
        }
      } catch (e) {
        this.deps.log.warn('project tasks: deleting in Convex failed, trying again later', { error: String(e) });
      } finally {
        this.deletingNow = undefined;
      }
    })();
    return this.deletingNow;
  }

  // ------------------------------------------------------------- Convex

  private connect(): void {
    if (this.frozen || !this.deps.on()) return;
    const src = this.deps.source();
    // Following the whole list and the backend has since gone to 160 (it was
    // deployed while this runner ran): over to following what changed.
    if (this.unsubscribe && this.following === 'whole' && src && (src.apiVersion ?? 0) >= TASK_SINCE_API_VERSION) {
      this.unsubscribe();
      this.unsubscribe = undefined;
    }
    if (this.unsubscribe) return;
    if (!src || (!this.adopted && (src.apiVersion ?? 0) < TASK_WORKSPACE_API_VERSION && this.activityQueue.size)) return;
    void this.adopt(src).then(() => {
      if (this.unsubscribe || this.frozen) return;
      if ((src.apiVersion ?? 0) >= TASK_SINCE_API_VERSION) {
        this.follow(src);
        return;
      }
      let live = true;
      let unsubscribe: (() => void) | undefined;
      const stop = () => {
        live = false;
        unsubscribe?.();
      };
      this.unsubscribe = stop;
      this.following = 'whole';
      unsubscribe = src.subscribe(
        'sync:projectTasks',
        { key: src.key, runnerId: src.runnerId },
        (rows) => {
          if (live) this.heard(Array.isArray(rows) ? (rows as ProjectTask[]) : []);
        },
        (err) => {
          if (!live) return;
          this.deps.log.warn('project tasks: following Convex failed', { error: String(err) });
          stop();
          if (this.unsubscribe === stop) this.unsubscribe = undefined;
        },
      );
      if (!live) unsubscribe();
    }).catch(() => undefined); // said in adopt; the next tick tries again
  }

  // API 160: every task first, then only the ones written since, from just
  // past the newest write heard, so a change reads its row rather than the
  // whole list; and a while after hearing writes, one fresh read from the
  // last time it had heard everything before, for a write that started first
  // and landed second (since-settle.ts; as schedule-follow.ts and
  // thread-index.ts follow theirs). Until a row has a write time (rows from
  // before 160 have none until they're next written) it stays on the whole
  // list. More changed than one answer holds: every task again; that twice
  // in a row (a burst bigger than an answer inside the overlap), the whole
  // list from then on, as before 160, rather than ask from past rows it
  // hasn't read. A failure drops it, and the next tick starts again from
  // every task, as a restart does: that's how a task gone from Convex some
  // other way goes from here.
  private follow(src: TasksSource): void {
    let since: number | undefined;
    let newest: number | undefined;
    let whole = false;
    let moreAt = -Infinity;
    let asked = 0;
    let inner: (() => void) | undefined;
    let stopped = false;
    const settle = settleSince(
      (run, ms) => {
        const timer = this.deps.clock.setTimeout(run, ms);
        return () => timer.cancel();
      },
      SINCE_OVERLAP_MS,
      // The fresh read: its first answer, taken as any since answer is, and
      // none once closed (a start over closes it).
      (from, done) => {
        let first = true;
        const close = src.subscribe(
          'sync:projectTasksSince',
          { key: src.key, runnerId: src.runnerId, since: from.get('')! },
          (value) => {
            if (!first || stopped) return;
            first = false;
            done(take(value));
          },
          () => {
            if (!first) return;
            first = false;
            done(false);
          },
        );
        return () => {
          first = false;
          close();
        };
      },
    );
    const stop = () => {
      stopped = true;
      settle.reset();
      inner?.();
      inner = undefined;
    };
    const ask = () => {
      inner?.();
      inner = undefined;
      if (stopped) return;
      const mine = ++asked;
      const from = since;
      const unsubscribe = src.subscribe(
        'sync:projectTasksSince',
        { key: src.key, runnerId: src.runnerId, ...(from !== undefined ? { since: from } : {}) },
        // An answer or error from an ask that's been replaced says nothing about now.
        (value) => {
          if (mine === asked && !stopped) answer(value, from);
        },
        (err) => {
          if (mine !== asked || stopped) return;
          this.deps.log.warn('project tasks: following Convex failed', { error: String(err) });
          stop();
          if (this.unsubscribe === stop) this.unsubscribe = undefined;
        },
      );
      if (mine === asked && !stopped) inner = unsubscribe;
      else unsubscribe();
    };
    // On from just past the newest write heard; settle reads again later for
    // any stamped before it that lands after.
    const moveTo = (t: number) => {
      settle.heard('', t);
      if (since === undefined || t + 1 > since) {
        since = t + 1;
        ask();
      }
    };
    // More changed than one answer holds: every task again.
    const startOver = () => {
      const now = this.deps.clock.now();
      whole = now - moreAt < 2 * SINCE_OVERLAP_MS;
      moreAt = now;
      if (whole) this.deps.log.warn('project tasks: more changed at once than one answer holds; following the whole list until the runner restarts');
      since = undefined;
      newest = undefined;
      settle.reset();
      ask();
    };
    // An answer from a time (the live ask's or settle's): false if it said more.
    const take = (value: unknown): boolean => {
      const a = (value && typeof value === 'object' ? value : {}) as { tasks?: unknown; newest?: unknown; more?: unknown };
      if (a.more === true) {
        startOver();
        return false;
      }
      this.heard(Array.isArray(a.tasks) ? (a.tasks as ProjectTask[]) : [], true);
      if (typeof a.newest === 'number' && Number.isFinite(a.newest) && (newest === undefined || a.newest > newest)) newest = a.newest;
      if (newest !== undefined) moveTo(newest);
      return true;
    };
    const answer = (value: unknown, from: number | undefined) => {
      if (from !== undefined) {
        take(value);
        return;
      }
      const a = (value && typeof value === 'object' ? value : {}) as { tasks?: unknown; newest?: unknown; more?: unknown };
      // Every task didn't fit one answer (the main key keeps more than a
      // runner key may): one beyond them shows up only when another goes, as
      // the whole list re-read, so it stays on that, as before 160.
      if (a.more === true && !whole) {
        whole = true;
        this.deps.log.warn("project tasks: more tasks than one answer holds; following the whole list until the runner restarts");
      }
      this.heard(Array.isArray(a.tasks) ? (a.tasks as ProjectTask[]) : [], false);
      if (whole) {
        settle.reset();
        return;
      }
      if (typeof a.newest === 'number' && Number.isFinite(a.newest) && (newest === undefined || a.newest > newest)) newest = a.newest;
      if (newest === undefined) return;
      // Everything stamped a while before the newest was in this read.
      settle.start('', newest - SINCE_OVERLAP_MS);
      moveTo(newest);
    };
    this.unsubscribe = stop;
    this.following = 'since';
    ask();
  }

  // The first time this runner reaches a backend that keeps tasks, what it
  // has in tasks.json goes up, without overwriting anything already there.
  private adopt(src: TasksSource): Promise<void> {
    if (this.adopted) return Promise.resolve();
    // One at a time: the 30-second tick can come round while one is still
    // on its way.
    this.adopting ??= this.adoptNow(src).finally(() => (this.adopting = undefined));
    return this.adopting;
  }

  private async adoptNow(src: TasksSource): Promise<void> {
    const all = [...this.items.values()].filter((t) => !this.uploaded.has(t.id));
    const supportsMeta = (src.apiVersion ?? PROJECT_TASK_METADATA_API_VERSION) >= PROJECT_TASK_METADATA_API_VERSION;
    try {
      for (let i = 0; i < all.length;) {
        // Handing over: the rest is the new runner's to send.
        if (this.frozen) return;
        const chunk = all.slice(i, i + this.batchSize());
        i += chunk.length;
        const tasks = chunk.map((task) => ({ task: forConvex(task, supportsMeta), ...this.prepareActivity(task,src) }));
        const res = (await src.post('mutation', 'sync:putProjectTasks', { key: src.key, runnerId: src.runnerId, adopt: true, tasks })) as PutResult[];
        // Handed over and settled: tasks.json is the new runner's (freeze).
        if (this.sealed) return;
        const projects = new Set<string>();
        for (const r of res ?? []) {
          const sent = chunk.find((t) => t.id === r.id);
          if (!sent) continue;
          // Deleted here while this was on its way: Convex's goes next.
          if (this.deleting.has(r.id) || this.gone.has(r.id)) {
            this.uploaded.add(r.id);
            continue;
          }
          this.acknowledgeActivity(r,tasks.find(s=>s.task.id===r.id)?.activity);
          this.uploaded.add(r.id);
          const now = this.items.get(r.id);
          if (r.full) {
            // No room for it in Convex: kept here, sent later as a new one.
            this.uploaded.add(r.id);
            if (!this.pending.has(r.id)) this.pending.set(r.id, undefined);
            this.deps.log.warn("project tasks: Convex has no room for more of this runner's tasks; trying again later", { id: r.id });
            continue;
          }
          if (r.conflict) {
            // One Convex had: adopting never overwrites it, even with a
            // change made here while this was on its way (that change's
            // base, a rev of this copy, could match Convex's and overwrite
            // it), as a flush's conflict takes Convex's copy too.
            this.pending.delete(r.id);
            if (now && now.state !== r.conflict.state) this.closing.delete(r.id);
            this.items.set(r.id, mergeLegacyMeta(withoutAutoFill(r.conflict), now, supportsMeta));
            projects.add(r.conflict.projectId);
            if (this.activityQueue.has(r.id)) this.pending.set(r.id,r.conflict.rev);
          } else if (now === sent && !this.activityQueue.has(r.id)) {
            // As Convex has it now, at the rev it took it at, so the next
            // change starts from that rev.
            this.pending.delete(r.id);
            if (r.rev !== undefined) {
              this.items.set(r.id, { ...sent, rev: r.rev });
              projects.add(sent.projectId);
            }
          } else if (now && r.rev !== undefined && this.pending.has(r.id)) {
            // Changed again meanwhile: that goes next, from the rev Convex
            // has now, or it would be refused and lost.
            this.pending.set(r.id, r.rev);
          }
        }
        // Each part as it lands, so a restart before the rest knows what's up.
        this.save();
        if (projects.size) this.publish([...projects]);
        this.replayHeld();
      }
      this.adopted = true;
      this.uploaded.clear();
      this.save();
      this.unlinkNoters();
      if (this.pending.size) void this.flush();
    } catch (e) {
      this.deps.log.warn('project tasks: first upload failed, trying again later', { error: String(e) });
      throw e;
    }
  }

  // Convex's rows, as they change: they replace this copy, except tasks
  // changed here that are still on their way. `partial`: only the rows that
  // changed (sync:projectTasksSince), so the rest stay as they are.
  heard(rows: ProjectTask[], partial = false): void {
    const src = this.deps.source();
    const supportsMeta = (src?.apiVersion ?? PROJECT_TASK_METADATA_API_VERSION) >= PROJECT_TASK_METADATA_API_VERSION;
    const projects = new Set<string>();
    const next = new Map<string, ProjectTask>();
    const fills: [ProjectTask, AutoField[]][] = [];
    // Rows still asking for a fill (autoFill), filled here or not, by rev.
    const asking = new Map<string, number>();
    for (const row of rows) {
      if (!row || typeof row.id !== 'string' || this.deleting.has(row.id) || this.gone.has(row.id)) continue;
      const local = this.items.get(row.id);
      if (this.pending.has(row.id) && local) {
        next.set(row.id, local);
        // A later answer at the same rev is the newer copy (a scrub keeps the rev).
        if (!((this.held.get(row.id)?.rev ?? -1) > row.rev)) this.held.set(row.id, row);
      } else {
        this.held.delete(row.id);
        next.set(row.id, mergeLegacyMeta({ ...withoutAutoFill(row), threadIds: row.threadIds ?? [] }, local, supportsMeta));
      }
      let auto = heardAutoFill(row);
      if (auto.length) asking.set(row.id, row.rev);
      // Changed here and not up yet (someone set it, or the model did before
      // a restart): those fields are left as they are.
      if (auto.length && this.pending.has(row.id) && local) {
        const mine = changedAutoFields(row, local);
        auto = auto.filter((f) => !mine.includes(f));
      }
      if (auto.length && this.fill && !this.frozen && !this.fillsHeard.has(row.id) && this.newEnoughToFill(row)) fills.push([next.get(row.id)!, auto]);
    }
    const answered = new Set(next.keys());
    if (!partial) for (const id of [...this.held.keys()]) if (!answered.has(id)) this.held.delete(id);
    if (partial) for (const [id, local] of this.items) if (!next.has(id)) next.set(id, local);
    // One the phone saved with autoFields: filled in once, as tasks.create's.
    // A row not in a partial answer still asks as it did.
    for (const id of this.fillsHeard.keys()) {
      const task = next.get(id);
      if (!task || !this.newEnoughToFill(task)) this.fillsHeard.delete(id);
      else if (answered.has(id)) this.fillsHeard.set(id, asking.get(id) ?? null);
    }
    // Fills a restart cut short, on Convex's copy now: less what the model
    // filled before, what's been set elsewhere since (the row no longer
    // asks for it, or it changed), and, as the row's own fills, what a
    // change made here sets.
    if (this.fill && !this.frozen) {
      for (const [id, fields] of [...this.resumeFills]) {
        if (!answered.has(id)) continue;
        this.resumeFills.delete(id);
        const task = next.get(id)!;
        const row = rows.find((r) => r?.id === id)!;
        const before = this.items.get(id);
        const asks = heardAutoFill(row);
        const done = this.autoFilled.get(id) ?? [];
        const elsewhere = before && before !== task ? changedAutoFields(before, task) : [];
        const mine = this.pending.has(id) ? changedAutoFields(row, task) : [];
        // Written elsewhere since and no longer asking: the phone picked
        // what was left (even "none", which changes nothing), so nothing's
        // filled. One this runner wrote is at the rev it saved.
        if (!asks.length && before && row.rev !== before.rev && !this.pending.has(id)) continue;
        const left = fields.filter((f) => !done.includes(f) && !elsewhere.includes(f) && !mine.includes(f) && (!asks.length || asks.includes(f)));
        if (left.length && this.newEnoughToFill(task)) fills.push([task, left]);
      }
    }
    const started = fills.map(([task, auto]) => {
      this.fillsHeard.set(task.id, task.rev);
      const filling = this.autoFillFields(auto, task.details);
      if (filling.length) {
        this.autoFilling.set(task.id, filling);
        projects.add(task.projectId);
      }
      return { task, auto, filling };
    });
    for (const [id, local] of this.items) {
      // Made here and not up yet.
      if (!next.has(id) && this.pending.has(id)) next.set(id, local);
    }
    for (const [id, t] of next) if (this.items.get(id) !== t && JSON.stringify(this.items.get(id)) !== JSON.stringify(t)) projects.add(t.projectId);
    // Changed elsewhere (the phone's phone:updateTask, API 155), as a change
    // made here would leave it: a field set there is no longer automatic, and
    // any new state settles a closing note.
    let noted = false;
    for (const [id, t] of next) {
      const was = this.items.get(id);
      if (!was || was === t) continue;
      noted = this.forgetAutoFields(id, changedAutoFields(was, t)) || noted;
      if (was.state !== t.state) noted = this.closing.delete(id) || noted;
    }
    for (const [id, t] of this.items) if (!next.has(id)) projects.add(t.projectId);
    this.items = next;
    const dropping = [...this.fillsHeard.keys()].filter((id) => this.queueAutoFillDrop(id));
    if (projects.size) this.changed([...projects], false);
    else if (started.length || dropping.length || noted) this.save();
    if (dropping.length) void Promise.resolve().then(() => this.flush());
    for (const { task, auto, filling } of started) this.startAutoFill(task, auto, filling);
  }

  // A phone's fill starts only for a task saved in the last week (the Mac
  // can sleep for a while), so a row an older runner wrote back long after
  // never sets the model off again.
  private newEnoughToFill(t: Pick<ProjectTask, 'createdAt'>): boolean {
    const at = Date.parse(t.createdAt);
    return Number.isFinite(at) && this.deps.clock.now() - at <= AUTO_FILL_HEARD_MS;
  }

  // A filled task whose row still asks (the model changed nothing, or a
  // change made elsewhere won): this copy, which has no autoFill, goes up as
  // it is, so the row stops asking. Not while the model is still on it:
  // its change carries the drop.
  private queueAutoFillDrop(id: string): boolean {
    const task = this.items.get(id);
    // Written since the row asked (the model's change): that write dropped it.
    const asked = this.fillsHeard.get(id);
    if (!task || asked === null || asked === undefined || task.rev !== asked || this.frozen || this.autoFilling.has(id) || this.resumeFills.has(id) || this.pending.has(id)) return false;
    this.pending.set(id, task.rev);
    return true;
  }

  // Convex rows heard while a change here was on its way, once that change
  // has landed: any newer than what this copy now has goes in, as heard
  // would have taken it (`held`).
  private replayHeld(): void {
    const rows: ProjectTask[] = [];
    for (const [id, row] of this.held) {
      if (this.pending.has(id)) continue;
      this.held.delete(id);
      const now = this.items.get(id);
      // The same rev is Convex's copy of the change that landed, which can
      // differ (its secrets scrubbed); an older one is from before it. At the
      // same rev it beats a conflict answer too: either can be the newer
      // (a scrub keeps the rev), but the live query ends on the latest copy,
      // so an answer newer than this one is heard again next, and one older
      // never is.
      if (now && row.rev >= now.rev) rows.push(row);
    }
    if (rows.length) this.heard(rows, true);
  }

  async flush(): Promise<void> {
    if (this.flushing) return this.flushing;
    const src = this.adopted && !this.frozen && this.deps.on() ? this.deps.source() : undefined;
    if (!src || !this.pending.size) return;
    const supportsMeta = (src.apiVersion ?? PROJECT_TASK_METADATA_API_VERSION) >= PROJECT_TASK_METADATA_API_VERSION;
    this.flushing = Promise.resolve().then(async () => {
      let sentSome = false;
      let full = false;
      try {
        // One deleted while its write was out has nothing left to send.
        for (const id of [...this.pending.keys()]) if (!this.items.has(id)) this.pending.delete(id);
        const ids = [...this.pending.keys()].filter(id => {
          if ((src.apiVersion ?? 0) >= TASK_WORKSPACE_API_VERSION) return true;
          const task = this.items.get(id);
          return !this.activityQueue.has(id) && !task?.unlinkedThreadIds && !task?.projectIds && !task?.tags && task?.projectId !== 'unfiled';
        }).slice(0, this.batchSize());
        if (!ids.length) return;
        const sent = ids.map((id) => ({ task: this.items.get(id)!, baseRev: this.pending.get(id), ...this.prepareActivity(this.items.get(id)!,src) }));
        const res = (await src.post('mutation', 'sync:putProjectTasks', {
          key: src.key,
          runnerId: src.runnerId,
          tasks: sent.map(({task,baseRev,...extra}) => ({ task: forConvex(task, supportsMeta), ...(baseRev !== undefined ? {baseRev} : {}), ...extra })),
        })) as PutResult[];
        // Handed over and settled: tasks.json is the new runner's (freeze).
        if (this.sealed) return;
        const projects = new Set<string>();
        for (const r of res ?? []) {
          // Deleted here while this was on its way: Convex's goes next.
          if (this.deleting.has(r.id) || this.gone.has(r.id)) continue;
          const now = this.items.get(r.id);
          const packet = sent.find((s) => s.task.id === r.id);
          const was = packet?.task;
          if (!r.conflict || now === was) this.acknowledgeActivity(r,packet?.activity);
          // Changed again while this was on its way: send that next time,
          // from the rev Convex has now. With the old one it would be
          // refused as a change made elsewhere and the newer change here
          // lost to Convex's copy.
          if (now !== was) {
            if (now && !r.conflict && r.rev !== undefined) this.pending.set(r.id, r.rev);
            continue;
          }
          if (r.full) {
            // Kept here and still to send, at the back of the queue, tried
            // again on the next tick rather than at once.
            const base = this.pending.get(r.id);
            this.pending.delete(r.id);
            this.pending.set(r.id, base);
            full = true;
            this.deps.log.warn("project tasks: Convex has no room for more of this runner's tasks; trying again later", { id: r.id });
            continue;
          }
          this.pending.delete(r.id);
          if (this.activityQueue.has(r.id)) this.pending.set(r.id, r.conflict?.rev ?? r.rev);
          if (r.conflict) {
            this.deps.log.warn('project tasks: changed elsewhere meanwhile; kept that change', { id: r.id });
            // Its state as Convex has it settles a note, as any change heard does.
            if (now && now.state !== r.conflict.state) this.closing.delete(r.id);
            this.items.set(r.id, mergeLegacyMeta(withoutAutoFill(r.conflict), now, supportsMeta));
            projects.add(r.conflict.projectId);
          } else if (r.rev !== undefined && now) {
            this.items.set(r.id, { ...now, rev: r.rev });
            projects.add(now.projectId);
          }
        }
        this.save();
        if (projects.size) this.publish([...projects]);
        this.replayHeld();
        sentSome = true;
      } catch (e) {
        this.deps.log.warn('project tasks: sending to Convex failed, trying again later', { error: String(e) });
      } finally {
        this.flushing = undefined;
      }
      // More than one call's worth, or changed again on the way: on with
      // the rest. After a failure the 30-second tick tries again.
      if (sentSome && !full && this.pending.size) void this.flush();
    });
    return this.flushing;
  }

  // --------------------------------------------------------------- helpers

  private writable(): void {
    if (!this.deps.on()) throw new RpcError(ErrorCode.other, 'Project tasks are an experiment that is off (projectTasks).');
    if (this.frozen) throw new RpcError(ErrorCode.other, 'This runner is handing over; tasks are changed on the new one.');
  }

  // Convex keeps a runner key's tasks only up to MAX_TASK_BYTES_PER_RUNNER
  // (and reads no more than that for any runner): a write past it is
  // refused here, so the agent hears it rather than Convex answering `full`.
  // Only a write that grows them: one that shrinks them always goes, so
  // there's a way back under. `changes` is the write's every task (a drop's
  // subtasks too).
  private checkRoom(changes: ProjectTask[]): void {
    let grows = 0;
    for (const t of changes) {
      const was = this.items.get(t.id);
      grows += taskBytes(t) - (was ? taskBytes(was) : 0);
    }
    if (grows <= 0) return;
    let total = grows;
    for (const other of this.items.values()) total += taskBytes(other);
    if (total > MAX_TASK_BYTES_PER_RUNNER) throw bad(`This runner's tasks would be over ${MAX_TASK_BYTES_PER_RUNNER / 1024 / 1024} MB in all, the most Convex keeps for one: shorten some first.`);
  }

  private check(t: ProjectTask): void {
    const problem = badProjectTask(t);
    if (problem) throw bad(problem.charAt(0).toUpperCase() + problem.slice(1) + '.');
    // Convex refuses anything else, and one it refuses holds up every later write.
    oneOf(t.type ?? null, TASK_TYPES, 'type');
    oneOf(t.state ?? null, TASK_STATES, 'state');
    oneOf(t.by ?? null, ['you', 'agent', 'librarian'] as const, 'by');
    if (t.owner) oneOf(t.owner.kind ?? null, ['you', 'agent', 'person'] as const, 'owner');
    if (t.owner?.kind === 'person' && typeof t.owner.name !== 'string') throw bad('A person owner needs a name.');
    if (t.due !== undefined && typeof t.due !== 'string') throw bad('due must be an ISO date or time.');
    if (t.due !== undefined && Number.isNaN(Date.parse(t.due))) throw bad('due must be an ISO date or time.');
    if (t.owner?.kind === 'person' && !t.owner.name.trim()) throw bad("A person owner needs a name.");
  }

  private checkParent(task: ProjectTask, parentId: string | undefined): void {
    if (!parentId) {
      delete task.parentId;
      return;
    }
    const parent = this.items.get(parentId) ?? this.find(parentId, task.projectId);
    if (!parent) throw bad(`No task ${parentId}.`);
    if (parent.projectId !== task.projectId) throw bad('A task can only go under a task of the same project.');
    // A loop already there (rows from elsewhere) is refused, not walked for ever.
    const seen = new Set<string>();
    for (let at: ProjectTask | undefined = parent; at; at = at.parentId ? this.items.get(at.parentId) : undefined) {
      if (at.id === task.id) throw bad('That would put the task under itself.');
      if (seen.has(at.id)) throw bad(`Task ${parent.id}'s parents go round in a loop.`);
      seen.add(at.id);
    }
    task.parentId = parent.id;
  }

  private descendants(id: string): ProjectTask[] {
    const out: ProjectTask[] = [];
    const seen = new Set<string>([id]);
    const walk = (pid: string) => {
      for (const t of this.items.values()) if (t.parentId === pid && !seen.has(t.id)) {
        seen.add(t.id);
        out.push(t);
        walk(t.id);
      }
    };
    walk(id);
    return out;
  }

  private orderBefore(task: ProjectTask, beforeId: string | undefined): number {
    const siblings = [...this.items.values()]
      .filter((t) => t.id !== task.id && t.projectId === task.projectId && (t.parentId ?? null) === (task.parentId ?? null))
      .sort((a, b) => a.order - b.order);
    if (!beforeId) return (siblings.at(-1)?.order ?? 0) + 1;
    const i = siblings.findIndex((t) => t.id === beforeId);
    if (i < 0) throw bad(`No task ${beforeId} beside this one.`);
    const prev = i > 0 ? siblings[i - 1].order : siblings[i].order - 1;
    return (prev + siblings[i].order) / 2;
  }

  private changed(projectIds: string[], local = true): void {
    if (local) void Promise.resolve().then(() => this.flush());
    this.save();
    this.publish(projectIds);
  }

  private publish(projectIds: string[]): void {
    for (const projectId of new Set(projectIds)) {
      this.deps.publish({ method: 'tasks.updated', params: { projectId, tasks: this.list().filter(t=>t.projectId===projectId).map(t => this.forDisplay(t)) } });
    }
  }

  // A phone's fills the model is on now, or still to start again after a
  // restart (autoFillRunning in tasks.json).
  private runningPhoneFills(): [string, AutoField[]][] {
    const out = new Map(this.resumeFills);
    for (const [id, fields] of this.autoFilling) if (this.fillsHeard.has(id)) out.set(id, fields);
    return [...out].filter(([id]) => this.items.has(id));
  }

  private save(): void {
    // Handed over: tasks.json is the new runner's, and an answer here later
    // than freeze waits for mustn't write over its tasks.
    if (this.sealed) return;
    try {
      atomicWriteFileSync(this.file, JSON.stringify({ ...(this.ready.size ? { ready: [...this.ready] } : {}), ...(this.closing.size ? { closing: [...this.closing].filter(([id]) => this.items.has(id)) } : {}), ...(this.autoFilled.size ? { autoFilled: [...this.autoFilled].filter(([id]) => this.items.has(id)) } : {}), ...(this.fillsHeard.size ? { autoFillHeard: [...this.fillsHeard].filter(([id]) => this.items.has(id)) } : {}), ...(this.runningPhoneFills().length ? { autoFillRunning: this.runningPhoneFills() } : {}), adopted: this.adopted, ...(this.activityQueue.size ? {activity:[...this.activityQueue.values()].flat()} : {}), pending: [...this.pending].map(([id, base]) => [id, base ?? null]), ...(this.uploaded.size ? { uploaded: [...this.uploaded] } : {}), ...(this.deleting.size ? { deleting: [...this.deleting] } : {}), tasks: [...this.items.values()] }, null, 2));
    } catch (e) {
      this.deps.log.error('tasks.json not saved', { error: String(e) });
    }
  }

  private iso(): string {
    return new Date(this.deps.clock.now()).toISOString();
  }
}

function newTaskId(): string {
  return `t_${crypto.randomBytes(8).toString('hex').slice(0, 10)}`;
}

// Titles stay short and plain: one line, no trailing full stop.
function cleanTitle(title: string): string {
  const t = title.replace(/\s+/g, ' ').trim().replace(/\.$/, '');
  if (!t) throw bad('A task needs a title.');
  if (t.length > TASK_TITLE_MAX) throw bad(`Keep the title to ${TASK_TITLE_MAX} characters or fewer (it has ${t.length}), like a Linear issue's: put the rest in details.`);
  return t;
}

function clip(text: string): string {
  if (text.length > TASK_TEXT_MAX) throw bad(`At most ${TASK_TEXT_MAX} characters.`);
  return text;
}

// A Convex row without `autoFill` (API 153), which only says what to fill
// in when it's first heard: kept off this copy, so the next write drops it.
function withoutAutoFill(row: ProjectTask): ProjectTask {
  if (!('autoFill' in row)) return row;
  const { autoFill: _a, ...task } = row as ProjectTask & { autoFill?: unknown };
  return task;
}

// The fields a heard row asks the model for, the ones this runner knows.
function heardAutoFill(row: ProjectTask): AutoField[] {
  const asked = (row as ProjectTask & { autoFill?: unknown }).autoFill;
  if (!Array.isArray(asked)) return [];
  return [...new Set(asked.filter((f): f is AutoField => (TASK_AUTO_FIELDS as readonly string[]).includes(f as string)))];
}

function forConvex(task: ProjectTask, supportsMeta: boolean): ProjectTask {
  if (supportsMeta) return task;
  const { list: _l, priority: _p, kind: _k, links: _lk, ...legacy } = task;
  return legacy;
}

function mergeLegacyMeta(row: ProjectTask, local: ProjectTask | undefined, supportsMeta: boolean): ProjectTask {
  if (supportsMeta || !local) return row;
  return {
    ...row,
    ...(local.list !== undefined ? { list: local.list } : {}),
    ...(local.priority !== undefined ? { priority: local.priority } : {}),
    ...(local.kind !== undefined ? { kind: local.kind } : {}),
    ...(local.links !== undefined ? { links: local.links } : {}),
  };
}

function setOrClear<K extends 'owner' | 'details' | 'answer' | 'options' | 'due' | 'list' | 'priority' | 'kind' | 'links'>(task: ProjectTask, key: K, value: ProjectTask[K] | undefined): void {
  if (value === undefined) delete task[key];
  else task[key] = value;
}

function cleanList(list: string): string | undefined {
  const s = list.replace(/\s+/g, ' ').trim();
  if (!s) return undefined;
  if (s.length > TASK_LIST_MAX) throw bad(`A list name is at most ${TASK_LIST_MAX} characters.`);
  return s;
}

function applyOptional(task: ProjectTask, p: Pick<TaskEdit, 'owner' | 'details' | 'options' | 'due' | 'list' | 'priority' | 'kind' | 'links'>): void {
  if (p.owner !== undefined) setOrClear(task, 'owner', p.owner === null ? undefined : p.owner.kind === 'person' ? { kind: 'person', name: typeof p.owner.name === 'string' ? p.owner.name.trim() : '' } : { kind: p.owner.kind });
  if (p.details !== undefined) setOrClear(task, 'details', p.details === null || !p.details.trim() ? undefined : clip(p.details));
  if (p.options !== undefined) {
    if ((p.options?.length ?? 0) > TASK_OPTIONS_MAX) throw bad(`At most ${TASK_OPTIONS_MAX} options.`);
    setOrClear(task, 'options', p.options === null || !p.options.length ? undefined : p.options.map((o) => ({ label: o.label.trim(), ...(o.does?.trim() ? { does: o.does.trim() } : {}) })));
  }
  if (p.due !== undefined) setOrClear(task, 'due', p.due === null ? undefined : p.due);
  if (p.list !== undefined) setOrClear(task, 'list', p.list === null ? undefined : cleanList(p.list));
  if (p.priority !== undefined) setOrClear(task, 'priority', p.priority === null ? undefined : p.priority);
  if (p.kind !== undefined) setOrClear(task, 'kind', p.kind === null ? undefined : p.kind);
  if (p.links !== undefined) {
    if ((p.links?.length ?? 0) > TASK_LINKS_MAX) throw bad(`At most ${TASK_LINKS_MAX} links.`);
    setOrClear(
      task,
      'links',
      p.links === null || !p.links.length
        ? undefined
        : p.links.map((l) => ({ url: l.url.trim(), ...(l.title?.trim() ? { title: l.title.trim() } : {}) })),
    );
  }
}

// ------------------------------------------------------------- the methods

const OWNER_KINDS = new Set(['you', 'agent', 'person']);

function owner(v: unknown): TaskOwner | null | undefined {
  if (v === undefined || v === null) return v;
  const o = v as { kind?: unknown; name?: unknown };
  if (typeof o !== 'object' || !OWNER_KINDS.has(String(o.kind))) throw bad('owner must be { kind: "you" | "agent" | "person", name? }.');
  if (o.kind === 'person') {
    if (typeof o.name !== 'string' || !o.name.trim()) throw bad('A person owner needs a name.');
    return { kind: 'person', name: o.name };
  }
  return { kind: o.kind as 'you' | 'agent' };
}

function oneOf<T extends string>(v: unknown, list: readonly T[], name: string): T | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || !(list as readonly string[]).includes(v)) throw bad(`${name} must be one of ${list.join(', ')}.`);
  return v as T;
}

function oneOfOrNull<T extends string>(v: unknown, list: readonly T[], name: string): T | null | undefined {
  return v === null ? null : oneOf(v, list, name);
}

function str(v: unknown, name: string): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'string') throw bad(`${name} must be a string.`);
  return v;
}

function strOrNull(v: unknown, name: string): string | null | undefined {
  return v === null ? null : str(v, name);
}

function options(v: unknown): TaskOption[] | null | undefined {
  if (v === undefined || v === null) return v;
  if (!Array.isArray(v) || v.some((o) => typeof o?.label !== 'string' || (o.does !== undefined && typeof o.does !== 'string'))) throw bad('options must be a list of { label, does? }.');
  return v as TaskOption[];
}

function links(v: unknown): TaskLink[] | null | undefined {
  if (v === undefined || v === null) return v;
  if (!Array.isArray(v) || v.some((l) => typeof l?.url !== 'string' || (l.title !== undefined && typeof l.title !== 'string'))) throw bad('links must be a list of { url, title? }.');
  return v as TaskLink[];
}

function stringList(v: unknown, name: string): string[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.some(item=>typeof item!=='string')) throw bad(name+' must be a list of strings.');
  return v as string[];
}

function taskEdit(p: Record<string, unknown>): TaskEdit {
  if (p.rev !== undefined && typeof p.rev !== 'number') throw bad('rev must be a number.');
  return {
    ...(typeof p.rev === 'number' ? { rev: p.rev } : {}),
    title: str(p.title, 'title'),
    tags: stringList(p.tags,'tags'),
    projectIds: stringList(p.projectIds,'projectIds'),
    comment: str(p.comment,'comment'),
    type: oneOf(p.type, TASK_TYPES, 'type'),
    state: oneOf(p.state, TASK_STATES, 'state'),
    owner: owner(p.owner),
    parentId: strOrNull(p.parentId, 'parentId'),
    details: strOrNull(p.details, 'details'),
    answer: strOrNull(p.answer, 'answer'),
    options: options(p.options),
    due: strOrNull(p.due, 'due'),
    list: strOrNull(p.list, 'list'),
    priority: oneOfOrNull(p.priority, TASK_PRIORITIES, 'priority'),
    kind: oneOfOrNull(p.kind, TASK_KINDS, 'kind'),
    links: links(p.links),
    addThread: str(p.addThread, 'addThread'),
    removeThread: str(p.removeThread, 'removeThread'),
    beforeId: strOrNull(p.beforeId, 'beforeId'),
  };
}

// tasks.apply's changes: a button of the librarian's, or its Undo.
function taskChanges(v: unknown): TaskChange[] {
  if (!Array.isArray(v) || !v.length || v.length > TASK_CHANGES_MAX) throw bad(`changes must be 1 to ${TASK_CHANGES_MAX} changes.`);
  const fields = (f: unknown, name: string): TaskFields => {
    if (typeof f !== 'object' || f === null || Array.isArray(f) || !Object.keys(f).length) throw bad(`${name} must be an object of fields.`);
    const unknown = Object.keys(f).find((k) => !isTaskField(k));
    if (unknown) throw bad(`A change can't set ${unknown}.`);
    const p = f as Record<string, unknown>;
    const e = taskEdit(p);
    const threadIds = stringList(p.threadIds, 'threadIds');
    return Object.fromEntries(TASK_FIELDS.filter((k) => p[k] !== undefined).map((k) => [k, k === 'threadIds' ? threadIds : e[k]]));
  };
  return v.map((c: unknown) => {
    if (typeof c !== 'object' || c === null) throw bad('Each change is an object.');
    const o = c as Record<string, unknown>;
    const taskId = str(o.taskId, 'taskId');
    if (!taskId) throw bad('taskId is needed.');
    const [set, was] = [fields(o.set, 'set'), fields(o.was, 'was')];
    if (Object.keys(set).sort().join() !== Object.keys(was).sort().join()) throw bad('set and was must have the same fields.');
    const comment = str(o.comment, 'comment');
    return { taskId, set, was, ...(comment ? { comment } : {}) };
  });
}

// What was said before in the box, for a follow-up (tasks.ask).
function askTurns(v: unknown): AskTurn[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw bad('turns must be a list.');
  return v.slice(-TASK_ASK_TURNS_MAX).flatMap((t: unknown) => {
    const o = t as { asked?: unknown; said?: unknown } | null;
    return typeof o?.asked === 'string' && typeof o.said === 'string' ? [{ asked: o.asked.slice(0, TASK_ASK_TEXT_MAX), said: o.said.slice(0, TASK_ASK_SAID_MAX) }] : [];
  });
}

export type AskTask = { warm(): void; ask(taskId: string, text: string, turns: AskTurn[]): Promise<TaskAskResult> };

// tasks.ask and tasks.apply (docs/protocol/task-workspace.md, "Asking the
// librarian about a task"), for the Mac's box and the phones' and website's
// askTask command (sync.ts) alike: the same checks, the same model.
export async function answerTaskAsk(store: ProjectTaskStore, ask: AskTask | undefined, p: Record<string, unknown>): Promise<TaskAskResult> {
  if (!store.workspace()) throw new RpcError(ErrorCode.methodNotFound, 'Unknown method tasks.ask');
  const taskId = str(p.taskId, 'taskId');
  if (!taskId) throw bad('taskId is needed.');
  const text = str(p.text, 'text')?.trim();
  if (!text || text.length > TASK_ASK_TEXT_MAX) throw bad(`text must be 1 to ${TASK_ASK_TEXT_MAX} characters.`);
  const turns = askTurns(p.turns);
  return ask ? ask.ask(taskId, text, turns) : { reason: 'No model is set up on this runner to answer that.' };
}

export function applyTaskChanges(store: ProjectTaskStore, p: Record<string, unknown>): { tasks: ProjectTask[]; undo: TaskChange[] } {
  if (!store.workspace()) throw new RpcError(ErrorCode.methodNotFound, 'Unknown method tasks.apply');
  return store.applyChanges(taskChanges(p.changes), p.undo === true ? 'you' : 'librarian');
}

export type ReadView = (text: string, current?: ParsedView) => Promise<ParseViewResult>;

// tasks.parseView (docs/protocol/task-workspace.md, "Saved views (desktop)"),
// for the Mac's request and the website's parseView command (sync.ts) alike:
// the same checks, the same model. Changes nothing. read: the model's
// reading (task-views.ts parseView); without one, it says there's no model.
export async function answerParseView(store: ProjectTaskStore, read: ReadView | undefined, p: Record<string, unknown>): Promise<ParseViewResult> {
  if (!store.workspace()) throw new RpcError(ErrorCode.methodNotFound, 'Unknown method tasks.parseView');
  if (typeof p.text !== 'string' || !p.text.trim() || p.text.length > VIEW_TEXT_MAX) throw bad(`text must be 1 to ${VIEW_TEXT_MAX} characters.`);
  // current: the open view to change. A bad one is refused, never guessed at.
  const current = p.current == null ? undefined : readCurrentView(p.current);
  if (typeof current === 'string') throw bad(current);
  if (!read) return { unused: [], reason: 'No model is set up on this runner to read that.', ...(current ? { changed: true as const } : {}) };
  return current ? read(p.text.trim(), current) : read(p.text.trim());
}

// autoFill: fills in a task's fields left on automatic (`autoFields`, or
// the older `autoTitle` for its title alone) in the background
// (task-autofill.ts); the reply doesn't wait for it. Without one, the
// store's (setAutoFill). parseView: reads a saved view's sentence with the
// model (task-views.ts), with the open view when it's being changed; without
// one, tasks.parseView says there's no model.
export function taskMethods(store: ProjectTaskStore, opts: { autoFill?: AutoFill; parseView?: ReadView; ask?: AskTask } = {}): Record<string, (p: Record<string, unknown>) => unknown> {
  return {
    // docs/protocol/task-workspace.md, "Asking the librarian about a task".
    'tasks.askWarm': () => {
      // Only with Tasks on: without it there's no box to ask from.
      if (!store.workspace()) throw new RpcError(ErrorCode.methodNotFound, 'Unknown method tasks.askWarm');
      opts.ask?.warm();
      return {};
    },
    'tasks.ask': (p) => answerTaskAsk(store, opts.ask, p),
    'tasks.apply': (p) => {
      const { tasks, undo } = applyTaskChanges(store, p);
      return { tasks: tasks.map((t) => store.forDisplay(t)), undo };
    },
    'tasks.parseView': (p) => answerParseView(store, opts.parseView, p),
    'tasks.list': (p) => {
      const projectId = str(p.projectId, 'projectId');
      return store.on() ? { on: true, ...(store.workspace()?{workspace:true}:{}), tasks: store.list({ projectId, all: p.all === true }).map(t => store.forDisplay(t)) } : { on: false, tasks: [] };
    },
    'tasks.activity': (p) => {
      const taskId = str(p.taskId,'taskId');
      const threadId = str(p.threadId,'threadId');
      const before = str(p.before,'before');
      return store.activity({ ...(taskId ? {taskId}:{}), ...(threadId ? {threadId}:{}), ...(before ? {before}:{}) });
    },
    'tasks.create': (p) => {
      const projectId = str(p.projectId, 'projectId') || (store.workspace() ? stringList(p.projectIds,'projectIds')?.[0] ?? 'unfiled' : undefined);
      const title = str(p.title, 'title');
      if (!projectId || title === undefined) throw bad('projectId and title are needed.');
      const e = taskEdit(p);
      const auto = autoFields(p.autoFields) ?? [];
      if (p.autoTitle === true && !auto.includes('title')) auto.push('title');
      const filling = store.autoFillFields(auto, e.details, opts.autoFill);
      const task = store.create({ projectId, title, projectIds:e.projectIds, tags:e.tags, type: e.type, state: e.state, owner: e.owner, parentId: e.parentId, details: e.details, options: e.options, due: e.due, list: e.list ?? (store.workspace() && !e.parentId && !e.state && !p.projectId ? 'Backlog' : undefined), priority: e.priority, kind: e.kind, links: e.links, threadId: str(p.threadId, 'threadId'), by: 'you', autoFilling: filling });
      store.startAutoFill(task, auto, filling, opts.autoFill);
      // With its local hints, as tasks.updated sends it: the app keeps
      // whichever copy came last.
      return { task: store.forDisplay(task) };
    },
    'tasks.update': (p) => {
      const taskId = str(p.taskId, 'taskId');
      if (!taskId) throw bad('taskId is needed.');
      if (p.dismissReady !== undefined) return { task: store.dismissReady(taskId, str(p.dismissReady, 'dismissReady') ?? '') };
      if (p.closing !== undefined) {
        if (typeof p.closing !== 'boolean') throw bad('closing is true or false.');
        return { task: store.forDisplay(store.setClosing(taskId, p.closing)) };
      }
      return { task: store.forDisplay(store.update(taskId, taskEdit(p))) };
    },
    'tasks.delete': (p) => {
      const taskId = str(p.taskId, 'taskId');
      if (!taskId) throw bad('taskId is needed.');
      return { deleted: store.remove(taskId) };
    },
  };
}

// What the task tools drive: this runner's store, or once it is handing
// over, the new runner's (taskRouter in handover.ts), as this store stops
// at the handover and a kept turn can last an hour.
export type TaskControl = {
  workspace?(): boolean;
  activity?(query: ActivityQuery): Promise<ActivityPage>;
  on(): boolean;
  list(opts?: { projectId?: string; all?: boolean }): Promise<ProjectTask[]>;
  find(ref: string, projectId?: string): Promise<ProjectTask | undefined>;
  create(p: NewTask): Promise<ProjectTask>;
  update(id: string, e: TaskEdit): Promise<ProjectTask>;
  // What keeps a finished thread in the inbox over a task (waitingWhy). On
  // a draining runner, the new runner's answer once a change went there.
  waitingWhy?(threadId: string): string | undefined;
  // The user archived or deleted a thread (forgetClosingWith): on a
  // draining runner, done on the new runner, which has the notes.
  forgetClosingWith?(threadId: string, gone?: boolean): Promise<void>;
  // The words a scheduled message (its text, and when it was logged in ms)
  // carries that its schedule's check matched to the user's voice, only for
  // a schedule the user vouched for (owner-said.ts); `undefined` when that
  // schedule isn't one.
  ownerSaid?(text: string, scheduleId: string, ts: number): string[] | undefined;
};

const DRAIN_TASK_OPS = ['list', 'find', 'create', 'update', 'waitingWhy', 'forgetClosingWith'] as const;
export type DrainTaskOp = (typeof DRAIN_TASK_OPS)[number];

// drain.tasks (docs/protocol/updates.md, "Handovers"): a kept thread's task
// tool call, made here as the tasks are this runner's now. The arguments
// are the ones the tool built on the draining runner, maker included.
export function drainTaskMethods(store: ProjectTaskStore): Record<string, (p: Record<string, unknown>) => unknown> {
  return {
    'drain.tasks': (p) => {
      const op = str(p.op, 'op') ?? '';
      if (!(DRAIN_TASK_OPS as readonly string[]).includes(op)) throw bad(`drain.tasks has no ${op}`);
      if (!Array.isArray(p.args)) throw bad('args must be a list');
      const arg = (i: number): Record<string, unknown> => {
        const v = (p.args as unknown[])[i] ?? {};
        if (typeof v !== 'object' || v === null || Array.isArray(v)) throw bad('args must be objects');
        return v as Record<string, unknown>;
      };
      // Each read again as the tools would build it: only an agent's tool
      // call comes this way, so the maker is always the agent.
      switch (op as DrainTaskOp) {
        case 'list': {
          const o = arg(0);
          if (!store.on()) return { result: [] };
          return { result: store.list({ projectId: str(o.projectId, 'projectId'), all: o.all === true }) };
        }
        case 'find': {
          const ref = str((p.args as unknown[])[0], 'ref');
          if (!ref) throw bad('ref is needed.');
          if (!store.on()) return { result: null };
          return { result: store.find(ref, str((p.args as unknown[])[1], 'projectId')) ?? null };
        }
        case 'create': {
          const o = arg(0);
          const projectId = str(o.projectId, 'projectId');
          const title = str(o.title, 'title');
          if (!projectId || title === undefined) throw bad('projectId and title are needed.');
          const e = taskEdit(o);
          return { result: store.create({ projectId, title, projectIds:e.projectIds, tags:e.tags, type: e.type, state: e.state, owner: e.owner, parentId: e.parentId, details: e.details, options: e.options, due: e.due, list: e.list, priority: e.priority, kind: e.kind, links: e.links, threadId: str(o.threadId, 'threadId'), by: 'agent' }) };
        }
        case 'update': {
          const id = str((p.args as unknown[])[0], 'id');
          if (!id) throw bad('id is needed.');
          // userAsked is the old runner's own check of the user's words
          // (threadbear-mcp.ts), which taskEdit doesn't read.
          return { result: store.update(id, {...taskEdit(arg(1)),by:'agent',...((arg(1) as { userAsked?: unknown }).userAsked === true ? { userAsked: true } : {})}) };
        }
        case 'waitingWhy': {
          const threadId = str((p.args as unknown[])[0], 'threadId');
          if (!threadId) throw bad('threadId is needed.');
          return { result: store.waitingWhy(threadId) ?? null };
        }
        case 'forgetClosingWith': {
          const threadId = str((p.args as unknown[])[0], 'threadId');
          if (!threadId) throw bad('threadId is needed.');
          store.forgetClosingWith(threadId, (p.args as unknown[])[1] === true);
          return { result: null };
        }
      }
    },
  };
}
