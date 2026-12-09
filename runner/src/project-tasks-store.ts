// Each project's tasks and open questions (docs/protocol/projects.md,
// "Tasks"; the projectTasks experiment). Kept in Convex from API 122, so the
// phone and the web read the same list; this runner follows its rows there
// and keeps a copy in tasks.json, which is the store itself with sync off or
// an older backend. A change made here is written to the copy at once and
// sent to Convex in the background (`pending`), so the app and agents never
// wait on the network.
import crypto from 'node:crypto';
import path from 'node:path';
import type { Clock } from './clock.ts';
import type { Logger } from './log.ts';
import type { Notification } from './runner.ts';
import type { Post, Subscribe } from './sync.ts';
import { ErrorCode, RpcError } from './protocol.ts';
import { atomicWriteFileSync, readJsonSync } from './fsutil.ts';
import { badProjectTask, MAX_TASK_BYTES_PER_RUNNER, MAX_TASKS_PER_CALL, MAX_TASKS_PER_RUNNER, taskBytes, TASK_KINDS, TASK_LINKS_MAX, TASK_LIST_MAX, TASK_NUMBER_MAX, TASK_OPTIONS_MAX, TASK_PRIORITIES, TASK_TEXT_MAX, TASK_THREADS_MAX, TASK_TITLE_MAX } from './project-task-limits.ts';
import { PROJECT_TASK_METADATA_API_VERSION } from './sync.ts';

export { TASK_KINDS, TASK_PRIORITIES, TASK_TITLE_MAX };
export const TASK_TYPES = ['task', 'question'] as const;
export const TASK_STATES = ['todo', 'doing', 'waiting', 'done', 'dropped'] as const;
export type TaskType = (typeof TASK_TYPES)[number];
export type TaskState = (typeof TASK_STATES)[number];
type TaskPriority = (typeof TASK_PRIORITIES)[number];
type TaskKind = (typeof TASK_KINDS)[number];
type TaskLink = { title?: string; url: string };
export type TaskOwner = { kind: 'you' } | { kind: 'agent' } | { kind: 'person'; name: string };
export type TaskOption = { label: string; does?: string };
export type TaskBy = 'you' | 'agent' | 'librarian';

export type ProjectTask = {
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
  order: number;
  by: TaskBy;
  rev: number;
  createdAt: string;
  updatedAt: string;
  closedAt?: string;
};

export type TasksSource = { post: Post; subscribe: Subscribe; key: string; runnerId: string; apiVersion?: number };

export type NewTask = {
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
};

// null clears a field; undefined leaves it.
export type TaskEdit = {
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
  beforeId?: string | null;
};

// Done and dropped tasks stay listed this long after they close.
export const CLOSED_SHOWN_MS = 30 * 24 * 3600_000;
const RETRY_MS = 30_000;

const isClosed = (t: Pick<ProjectTask, 'state'>): boolean => t.state === 'done' || t.state === 'dropped';
const bad = (message: string): RpcError => new RpcError(ErrorCode.badParams, message);

export type ProjectTaskDeps = {
  home: string;
  clock: Clock;
  log: Logger;
  on: () => boolean;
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
  private file: string;
  private items = new Map<string, ProjectTask>();
  // Changed here and not yet in Convex: the rev Convex had when the change
  // began (undefined for a task Convex hasn't seen).
  private pending = new Map<string, number | undefined>();
  private adopted = false;
  private adopting?: Promise<void>;
  // Put up already by a first upload that failed part way, kept in
  // tasks.json until it's done: adopted again, one changed since would come
  // back as a row Convex had, and its change go. A change to one goes by
  // flush, from Convex's rev.
  private uploaded = new Set<string>();
  private unsubscribe?: () => void;
  private timer?: NodeJS.Timeout;
  private flushing?: Promise<void>;
  private frozen = false;
  private deps: ProjectTaskDeps;

  constructor(deps: ProjectTaskDeps) {
    this.deps = deps;
    this.file = path.join(deps.home, 'tasks.json');
    const saved = readJsonSync<{ tasks?: ProjectTask[]; pending?: [string, number | null][]; adopted?: boolean; uploaded?: string[] }>(this.file);
    for (const t of saved?.tasks ?? []) if (t && typeof t.id === 'string') this.items.set(t.id, { ...t, threadIds: t.threadIds ?? [] });
    for (const [id, base] of saved?.pending ?? []) if (this.items.has(id)) this.pending.set(id, base ?? undefined);
    this.adopted = saved?.adopted === true;
    if (!this.adopted) for (const id of saved?.uploaded ?? []) if (typeof id === 'string' && this.items.has(id)) this.uploaded.add(id);
  }

  // Follows Convex once it can, and checks again every 30 seconds (sync can
  // come on, the backend can be updated, the experiment can be turned on).
  start(): void {
    const tick = () => {
      this.connect();
      void this.flush();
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
  freeze(): void {
    this.frozen = true;
    this.stop();
  }

  on(): boolean {
    return this.deps.on();
  }

  // ---------------------------------------------------------------- reads

  list(opts: { projectId?: string; all?: boolean } = {}): ProjectTask[] {
    const now = this.deps.clock.now();
    return [...this.items.values()]
      .filter((t) => !opts.projectId || t.projectId === opts.projectId)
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
    return [...this.items.values()].find((t) => t.projectId === projectId && t.number === Number(n[1]));
  }

  // ---------------------------------------------------------------- writes

  create(p: NewTask): ProjectTask {
    this.writable();
    if (!this.deps.projectExists(p.projectId)) throw bad(`No project ${p.projectId}.`);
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
      threadIds: p.threadId ? [p.threadId] : [],
      order: Math.max(0, ...siblings.map((t) => t.order)) + 1,
      by: p.by,
      rev: 1,
      createdAt: now,
      updatedAt: now,
    };
    applyOptional(task, p);
    if (isClosed(task)) task.closedAt = now;
    this.checkParent(task, p.parentId ?? undefined);
    this.check(task);
    this.checkRoom([task]);
    this.items.set(task.id, task);
    this.pending.set(task.id, undefined);
    this.changed([task.projectId]);
    return task;
  }

  update(id: string, e: TaskEdit): ProjectTask {
    this.writable();
    const old = this.items.get(id);
    if (!old) throw bad(`No task ${id}.`);
    if (e.rev !== undefined && e.rev !== old.rev) throw new RpcError(ErrorCode.other, `Task #${old.number} changed meanwhile. Load it again.`);
    const task: ProjectTask = structuredClone(old);
    if (e.title !== undefined) task.title = cleanTitle(e.title);
    if (e.type) task.type = e.type;
    applyOptional(task, e);
    if (e.answer !== undefined) setOrClear(task, 'answer', e.answer === null ? undefined : clip(e.answer));
    if (e.parentId !== undefined) this.checkParent(task, e.parentId ?? undefined);
    if (e.addThread && !task.threadIds.includes(e.addThread)) task.threadIds = [...task.threadIds, e.addThread].slice(-TASK_THREADS_MAX);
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
    if (JSON.stringify({ ...task, rev: 0, updatedAt: '' }) === JSON.stringify({ ...old, rev: 0, updatedAt: '' })) return old;
    task.updatedAt = now;
    task.rev = old.rev + 1;
    // Each as it will go up (a later rev can be a digit longer, a dropped
    // subtask gains closedAt): one Convex refuses holds up every later write.
    for (const t of changes) this.check(t);
    this.checkRoom(changes);
    for (const t of changes) {
      const before = this.items.get(t.id)!;
      if (!this.pending.has(t.id)) this.pending.set(t.id, before.rev);
      this.items.set(t.id, t);
    }
    this.changed([task.projectId, old.projectId]);
    return task;
  }

  // ------------------------------------------------------------- Convex

  private connect(): void {
    if (this.frozen || this.unsubscribe || !this.deps.on()) return;
    const src = this.deps.source();
    if (!src) return;
    void this.adopt(src).then(() => {
      if (this.unsubscribe || this.frozen) return;
      this.unsubscribe = src.subscribe(
        'sync:projectTasks',
        { key: src.key, runnerId: src.runnerId },
        (rows) => this.heard(Array.isArray(rows) ? (rows as ProjectTask[]) : []),
        (err) => {
          this.deps.log.warn('project tasks: following Convex failed', { error: String(err) });
          this.unsubscribe?.();
          this.unsubscribe = undefined;
        },
      );
    }).catch(() => undefined); // said in adopt; the next tick tries again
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
      for (let i = 0; i < all.length; i += MAX_TASKS_PER_CALL) {
        const chunk = all.slice(i, i + MAX_TASKS_PER_CALL);
        const res = (await src.post('mutation', 'sync:putProjectTasks', { key: src.key, runnerId: src.runnerId, adopt: true, tasks: chunk.map((task) => ({ task: forConvex(task, supportsMeta) })) })) as PutResult[];
        // A runner handing over writes nothing more (freeze).
        if (this.frozen) return;
        const projects = new Set<string>();
        for (const r of res ?? []) {
          const sent = chunk.find((t) => t.id === r.id);
          if (!sent) continue;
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
            this.items.set(r.id, mergeLegacyMeta(r.conflict, now, supportsMeta));
            projects.add(r.conflict.projectId);
          } else if (now === sent) {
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
      }
      this.adopted = true;
      this.uploaded.clear();
      this.save();
      if (this.pending.size) void this.flush();
    } catch (e) {
      this.deps.log.warn('project tasks: first upload failed, trying again later', { error: String(e) });
      throw e;
    }
  }

  // Convex's rows, as they change: they replace this copy, except tasks
  // changed here that are still on their way.
  heard(rows: ProjectTask[]): void {
    const src = this.deps.source();
    const supportsMeta = (src?.apiVersion ?? PROJECT_TASK_METADATA_API_VERSION) >= PROJECT_TASK_METADATA_API_VERSION;
    const projects = new Set<string>();
    const next = new Map<string, ProjectTask>();
    for (const row of rows) {
      if (!row || typeof row.id !== 'string') continue;
      const local = this.items.get(row.id);
      if (this.pending.has(row.id) && local) next.set(row.id, local);
      else next.set(row.id, mergeLegacyMeta({ ...row, threadIds: row.threadIds ?? [] }, local, supportsMeta));
    }
    for (const [id, local] of this.items) {
      // Made here and not up yet.
      if (!next.has(id) && this.pending.has(id)) next.set(id, local);
    }
    for (const [id, t] of next) if (JSON.stringify(this.items.get(id)) !== JSON.stringify(t)) projects.add(t.projectId);
    for (const [id, t] of this.items) if (!next.has(id)) projects.add(t.projectId);
    this.items = next;
    if (projects.size) this.changed([...projects], false);
  }

  async flush(): Promise<void> {
    if (this.flushing) return this.flushing;
    const src = this.adopted && !this.frozen && this.deps.on() ? this.deps.source() : undefined;
    if (!src || !this.pending.size) return;
    const supportsMeta = (src.apiVersion ?? PROJECT_TASK_METADATA_API_VERSION) >= PROJECT_TASK_METADATA_API_VERSION;
    this.flushing = (async () => {
      let sentSome = false;
      let full = false;
      try {
        const ids = [...this.pending.keys()].slice(0, MAX_TASKS_PER_CALL);
        const sent = ids.map((id) => ({ task: this.items.get(id)!, baseRev: this.pending.get(id) }));
        const res = (await src.post('mutation', 'sync:putProjectTasks', {
          key: src.key,
          runnerId: src.runnerId,
          tasks: sent.map((s) => (s.baseRev === undefined ? { task: forConvex(s.task, supportsMeta) } : { task: forConvex(s.task, supportsMeta), baseRev: s.baseRev })),
        })) as PutResult[];
        const projects = new Set<string>();
        for (const r of res ?? []) {
          const now = this.items.get(r.id);
          const was = sent.find((s) => s.task.id === r.id)?.task;
          // Changed again while this was on its way: send that next time,
          // from the rev Convex has now. With the old one it would be
          // refused as a change made elsewhere and the newer change here
          // lost to Convex's copy.
          if (now !== was) {
            if (!r.conflict && r.rev !== undefined) this.pending.set(r.id, r.rev);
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
          if (r.conflict) {
            this.deps.log.warn('project tasks: changed elsewhere meanwhile; kept that change', { id: r.id });
            this.items.set(r.id, mergeLegacyMeta(r.conflict, now, supportsMeta));
            projects.add(r.conflict.projectId);
          } else if (r.rev !== undefined && now) {
            this.items.set(r.id, { ...now, rev: r.rev });
            projects.add(now.projectId);
          }
        }
        this.save();
        if (projects.size) this.publish([...projects]);
        sentSome = true;
      } catch (e) {
        this.deps.log.warn('project tasks: sending to Convex failed, trying again later', { error: String(e) });
      } finally {
        this.flushing = undefined;
      }
      // More than one call's worth, or changed again on the way: on with
      // the rest. After a failure the 30-second tick tries again.
      if (sentSome && !full && this.pending.size) void this.flush();
    })();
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
      this.deps.publish({ method: 'tasks.updated', params: { projectId, tasks: this.list({ projectId }) } });
    }
  }

  private save(): void {
    try {
      atomicWriteFileSync(this.file, JSON.stringify({ adopted: this.adopted, pending: [...this.pending].map(([id, base]) => [id, base ?? null]), ...(this.uploaded.size ? { uploaded: [...this.uploaded] } : {}), tasks: [...this.items.values()] }, null, 2));
    } catch (e) {
      this.deps.log.error('tasks.json not saved', { error: String(e) });
    }
  }

  private iso(): string {
    return new Date(this.deps.clock.now()).toISOString();
  }
}

export function newTaskId(): string {
  return `t_${crypto.randomBytes(8).toString('hex').slice(0, 10)}`;
}

// Titles stay short and plain: one line, no trailing full stop.
export function cleanTitle(title: string): string {
  const t = title.replace(/\s+/g, ' ').trim().replace(/\.$/, '');
  if (!t) throw bad('A task needs a title.');
  if (t.length > TASK_TITLE_MAX) throw bad(`Keep the title to ${TASK_TITLE_MAX} characters or fewer (it has ${t.length}), like a Linear issue's: put the rest in details.`);
  return t;
}

function clip(text: string): string {
  if (text.length > TASK_TEXT_MAX) throw bad(`At most ${TASK_TEXT_MAX} characters.`);
  return text;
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

export function taskEdit(p: Record<string, unknown>): TaskEdit {
  if (p.rev !== undefined && typeof p.rev !== 'number') throw bad('rev must be a number.');
  return {
    ...(typeof p.rev === 'number' ? { rev: p.rev } : {}),
    title: str(p.title, 'title'),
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
    beforeId: strOrNull(p.beforeId, 'beforeId'),
  };
}

export function taskMethods(store: ProjectTaskStore): Record<string, (p: Record<string, unknown>) => unknown> {
  return {
    'tasks.list': (p) => {
      const projectId = str(p.projectId, 'projectId');
      return store.on() ? { on: true, tasks: store.list({ projectId, all: p.all === true }) } : { on: false, tasks: [] };
    },
    'tasks.create': (p) => {
      const projectId = str(p.projectId, 'projectId');
      const title = str(p.title, 'title');
      if (!projectId || title === undefined) throw bad('projectId and title are needed.');
      const e = taskEdit(p);
      return {
        task: store.create({ projectId, title, type: e.type, state: e.state, owner: e.owner, parentId: e.parentId, details: e.details, options: e.options, due: e.due, list: e.list, priority: e.priority, kind: e.kind, links: e.links, threadId: str(p.threadId, 'threadId'), by: 'you' }),
      };
    },
    'tasks.update': (p) => {
      const taskId = str(p.taskId, 'taskId');
      if (!taskId) throw bad('taskId is needed.');
      return { task: store.update(taskId, taskEdit(p)) };
    },
  };
}

// What the task tools drive: this runner's store, or once it is handing
// over, the new runner's (taskRouter in handover.ts), as this store stops
// at the handover and a kept turn can last an hour.
export type TaskControl = {
  on(): boolean;
  list(opts?: { projectId?: string; all?: boolean }): Promise<ProjectTask[]>;
  find(ref: string, projectId?: string): Promise<ProjectTask | undefined>;
  create(p: NewTask): Promise<ProjectTask>;
  update(id: string, e: TaskEdit): Promise<ProjectTask>;
};

export const DRAIN_TASK_OPS = ['list', 'find', 'create', 'update'] as const;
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
          return { result: store.create({ projectId, title, type: e.type, state: e.state, owner: e.owner, parentId: e.parentId, details: e.details, options: e.options, due: e.due, list: e.list, priority: e.priority, kind: e.kind, links: e.links, threadId: str(o.threadId, 'threadId'), by: 'agent' }) };
        }
        case 'update': {
          const id = str((p.args as unknown[])[0], 'id');
          if (!id) throw bad('id is needed.');
          return { result: store.update(id, taskEdit(arg(1))) };
        }
      }
    },
  };
}
