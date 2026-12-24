// Runs plugins' panel scripts (docs/protocol/plugins.md, "A read") in
// processes of their own, plugin-engine-child.mjs, started when one is wanted
// and stopped when none has been for a while.
//
// Such a process is treated as if the script had taken it over: it's given a
// script and what the script may know, it can ask for things by name, and
// everything it sends is read as untrusted and in bounds. What an ask does
// is up to the caller's `host`, which holds it to what the user allowed.
// So one process only ever serves one version of one plugin (`owner`):
// sharing it, a script that took it over could ask for things as whichever
// plugin was read next (Codex's review, 22 Dec 2026).
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Logger } from './log.ts';

const CHILD = path.join(import.meta.dirname, 'plugin-engine-child.mjs');
const READ_MS = 25_000;
const IDLE_MS = 60_000;
// Each is some 60 MB: past this, a read waits for one that's free.
const MAX_PROCESSES = 4;
// How often it's asked if it's still there while it has reads, and how long
// it gets: a script's computing stops after a second, so a longer silence is
// something its interrupt can't reach.
const PING_MS = 1_000;
const SILENT_MS = 15_000;
const MAX_LINE = 8 * 1024 * 1024;
// Between two pings.
const MAX_HEARD = 16 * 1024 * 1024;
const MAX_MESSAGES = 5000;
// Sent but not yet taken in by the process.
const MAX_UNREAD = 32 * 1024 * 1024;
const MAX_ASKS = 50;
const MAX_RUNNING = 4;
// Going at once in one process, each an engine of its own in it.
const MAX_READS = 4;
const MAX_QUEUED = 200;
const MAX_GIVEN_CHARS = 2 * 1024 * 1024;

export type EngineHost = (kind: 'run' | 'git', arg: string, signal: AbortSignal) => Promise<unknown>;
/** `owner`: whose script it is, as what it was allowed goes by (plugin and version). */
/** `still`: whether it may run yet, asked again when its turn comes. */
export type EngineRead = { owner: string; script: string; ctx: Record<string, unknown>; host: EngineHost; still?: () => boolean };
export type EngineAnswer = { value: unknown; logs: string[] };
export class PluginReadError extends Error {
  logs: string[];
  constructor(message: string, logs: string[] = []) {
    super(message);
    this.logs = logs;
  }
}

type Job = {
  host: EngineHost;
  resolve: (a: EngineAnswer) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
  stop: AbortController;
  asks: number;
  running: number;
  queue: (() => void)[];
};

export type PluginEngineOptions = { log?: Logger; readMs?: number; idleMs?: number; silentMs?: number; child?: string };

/** Why scripts can't run here: before Node 25 its permission model leaves the network open. */
export function engineProblem(flags: { has(flag: string): boolean } = process.allowedNodeEnvironmentFlags): string | undefined {
  return flags.has('--allow-net') ? undefined : "it needs Node 25 or newer, which can keep a plugin's script off the network";
}

/** How the engine's process starts: Node, kept from files (but its own code), programs and the network. */
export function engineArgs(child = CHILD): string[] {
  const dir = path.dirname(child);
  const root = path.dirname(dir);
  const reads = new Set([child, path.join(dir, 'package.json'), path.join(root, 'package.json')]);
  // In a worktree node_modules is a link to the main checkout's. Node would
  // look where it leads, and letting it look at the folder lets it read every
  // package there, so it goes by the paths as they're written.
  const modules = path.join(root, 'node_modules');
  const linked = fs.lstatSync(modules, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
  for (const name of ['quickjs-emscripten-core', '@jitl']) {
    const at = path.join(modules, name);
    reads.add(path.join(at, '*'));
    try {
      reads.add(path.join(fs.realpathSync(at), '*'));
    } catch {
      // not installed: the import says so
    }
  }
  return ['--permission', ...(linked ? ['--preserve-symlinks'] : []), ...[...reads].map((r) => `--allow-fs-read=${r}`), '--max-old-space-size=128', '--no-warnings', child];
}

export class PluginEngine {
  private readonly opts: PluginEngineOptions;
  private processes = new Map<string, EngineProcess>();
  private queue: { r: EngineRead; by: number; timer: NodeJS.Timeout; resolve: (a: Promise<EngineAnswer>) => void; reject: (e: Error) => void }[] = [];
  private stopped = false;

  constructor(opts: PluginEngineOptions = {}) {
    this.opts = opts;
  }

  /** The processes there are now. */
  get pids(): number[] {
    return [...this.processes.values()].flatMap((p) => (p.pid === undefined ? [] : [p.pid]));
  }

  read(r: EngineRead): Promise<EngineAnswer> {
    if (this.stopped) return Promise.reject(new PluginReadError('Threadbear is stopping'));
    const problem = this.opts.child ? undefined : engineProblem();
    if (problem) return Promise.reject(new PluginReadError(problem));
    if (this.queue.length >= MAX_QUEUED) return Promise.reject(new PluginReadError('too many panels are being read just now'));
    const ms = this.opts.readMs ?? READ_MS;
    return new Promise((resolve, reject) => {
      // Its time runs from here, waiting or not.
      const timer = setTimeout(() => {
        this.queue = this.queue.filter((q) => q.timer !== timer);
        reject(new PluginReadError(`waited over ${Math.round(ms / 1000)} seconds for its turn`));
        // It may have been what the ones behind it were waiting for.
        this.place();
      }, ms);
      this.queue.push({ r, by: Date.now() + ms, timer, resolve, reject });
      this.place();
    });
  }

  stop(): void {
    this.stopped = true;
    for (const p of this.processes.values()) p.stop();
    this.processes.clear();
    for (const q of this.queue.splice(0)) {
      clearTimeout(q.timer);
      q.reject(new PluginReadError('Threadbear is stopping'));
    }
  }

  // In turn, so a plugin that's read all the time can't keep the others out:
  // each read ends within its time, and then a process is free. One whose own
  // process has enough to do holds up nobody else.
  private place(): void {
    for (let i = 0; i < this.queue.length && !this.stopped; ) {
      const { r, by, timer, resolve, reject } = this.queue[i]!;
      if (r.still && !r.still()) {
        this.queue.splice(i, 1);
        clearTimeout(timer);
        reject(new PluginReadError('it was turned off'));
        continue;
      }
      let p = this.processes.get(r.owner);
      if (p && p.reads >= MAX_READS) {
        i++;
        continue;
      }
      if (!p) {
        if (this.processes.size >= MAX_PROCESSES) {
          const free = [...this.processes].find(([, x]) => !x.busy);
          if (!free) return;
          this.processes.delete(free[0]);
          free[1].stop();
        }
        const owner = r.owner;
        const made = new EngineProcess(this.opts, () => {
          if (!made.pid && !made.busy && this.processes.get(owner) === made) this.processes.delete(owner);
          this.place();
        });
        p = made;
        this.processes.set(owner, p);
      }
      this.queue.splice(i, 1);
      clearTimeout(timer);
      resolve(p.read(r, Math.max(1, by - Date.now())));
      // That can have ended a process, and the queue moved on meanwhile.
      i = 0;
    }
  }
}

// One process, for one owner.
class EngineProcess {
  private child?: ChildProcess;
  private jobs = new Map<number, Job>();
  private next = 1;
  private buffer = '';
  private heardAt = 0;
  private heardChars = 0;
  private idleChars = 0;
  private messages = 0;
  private on?: number;
  private watch?: NodeJS.Timeout;
  private idle?: NodeJS.Timeout;
  private readonly opts: PluginEngineOptions;
  private freed: () => void;

  /** `freed`: it has done a read, or has ended. */
  constructor(opts: PluginEngineOptions, freed: () => void) {
    this.opts = opts;
    this.freed = freed;
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  get reads(): number {
    return this.jobs.size;
  }

  get busy(): boolean {
    return this.jobs.size > 0;
  }

  read(r: EngineRead, ms: number): Promise<EngineAnswer> {
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.send({ t: 'drop', id });
        this.settle(id, new PluginReadError(`took over ${Math.round((this.opts.readMs ?? READ_MS) / 1000)} seconds`));
      }, ms);
      this.idleChars = 0;
      this.jobs.set(id, { host: r.host, resolve, reject, timer, stop: new AbortController(), asks: 0, running: 0, queue: [] });
      try {
        this.start();
        this.send({ t: 'read', id, script: r.script, ctx: r.ctx });
      } catch (e) {
        this.settle(id, new PluginReadError(`couldn't start: ${(e as Error).message}`));
      }
    });
  }

  /** For its pool, which knows it's gone: it isn't told. */
  stop(): void {
    this.freed = () => {};
    this.end('Threadbear is stopping');
  }

  private start(): void {
    clearTimeout(this.idle);
    this.idle = undefined;
    if (this.child) return;
    // Nothing of the runner's environment, which holds its keys: Windows
    // can't start a program without these two.
    const env = process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP } : {};
    const child = spawn(process.execPath, engineArgs(this.opts.child), { cwd: path.dirname(this.opts.child ?? CHILD), env: env as NodeJS.ProcessEnv, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.child = child;
    this.buffer = '';
    this.heardAt = Date.now();
    this.heardChars = 0;
    this.messages = 0;
    this.on = undefined;
    let said = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d: string) => this.child === child && this.heard(d));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d: string) => {
      said = (said + d).slice(0, 2000);
      if (this.child === child && this.tooMuch(d)) this.end('it sent too much', this.on);
    });
    child.stdin.on('error', () => {});
    child.on('error', (e) => this.child === child && this.end(`couldn't start: ${e.message}`));
    child.on('exit', (code, signal) => {
      if (this.child !== child) return;
      this.opts.log?.warn('plugin engine stopped by itself', { code, signal, said: said.split('\n').find((l) => l.trim())?.slice(0, 300) });
      this.end('the engine it runs in stopped');
    });
    this.watch = setInterval(() => {
      this.heardChars = 0;
      this.messages = 0;
      if (!this.jobs.size) return;
      if (Date.now() - this.heardAt > (this.opts.silentMs ?? SILENT_MS)) {
        this.opts.log?.warn('plugin engine stopped answering, so it was ended');
        return this.end('it stopped the engine from answering', this.on);
      }
      this.send({ t: 'ping', n: 0 });
    }, PING_MS);
    this.watch.unref();
  }

  // Ends the process and every read in it. `blame`: the read it was on when
  // it hung; the others are told it wasn't theirs.
  private end(why: string, blame?: number): void {
    const child = this.child;
    this.child = undefined;
    clearInterval(this.watch);
    clearTimeout(this.idle);
    child?.kill('SIGKILL');
    for (const id of [...this.jobs.keys()]) {
      this.settle(id, new PluginReadError(blame === undefined || blame === id ? why : 'another of its panels stopped the engine, so this is read again'));
    }
    this.freed();
  }

  private settle(id: number, out: EngineAnswer | PluginReadError): void {
    const job = this.jobs.get(id);
    if (!job) return;
    this.jobs.delete(id);
    clearTimeout(job.timer);
    job.queue.length = 0;
    job.stop.abort();
    if (out instanceof Error) job.reject(out);
    else job.resolve(out);
    if (!this.child) return;
    if (!this.jobs.size) {
      clearTimeout(this.idle);
      this.idle = setTimeout(() => this.end(''), this.opts.idleMs ?? IDLE_MS);
      this.idle.unref();
    }
    this.freed();
  }

  private send(m: Record<string, unknown>): void {
    const to = this.child?.stdin;
    if (!to?.writable) return;
    to.write(`${JSON.stringify(m)}\n`);
    if (to.writableLength > MAX_UNREAD) this.end('it stopped taking in what it asked for', this.on);
  }

  private tooMuch(d: string): boolean {
    this.heardChars += d.length;
    // With nothing to do it has nothing to say but the end of its last read.
    if (!this.jobs.size) this.idleChars += d.length;
    return this.heardChars > MAX_HEARD || this.idleChars > MAX_LINE;
  }

  private heard(d: string): void {
    this.heardAt = Date.now();
    this.buffer += d;
    if (this.tooMuch(d) || this.buffer.length > MAX_LINE) return this.end('it sent too much', this.on);
    const lines = this.buffer.split('\n');
    this.buffer = lines.pop()!;
    for (const line of lines) {
      if (++this.messages > MAX_MESSAGES) return this.end('it sent too much', this.on);
      try {
        this.message(JSON.parse(line) as Record<string, unknown>);
      } catch {
        return this.end('it sent something unreadable', this.on);
      }
      if (!this.child) return;
    }
  }

  private message(m: Record<string, unknown>): void {
    const id = typeof m?.id === 'number' ? m.id : -1;
    const job = this.jobs.get(id);
    if (!job) return;
    if (m.t === 'on') this.on = id;
    else if (m.t === 'done') {
      const logs = Array.isArray(m.logs) ? m.logs.filter((l): l is string => typeof l === 'string').slice(0, 50) : [];
      if (m.ok !== true || typeof m.value !== 'string') return this.settle(id, new PluginReadError(typeof m.error === 'string' && m.error ? m.error.slice(0, 500) : 'it failed', logs));
      try {
        this.settle(id, { value: JSON.parse(m.value), logs });
      } catch {
        this.settle(id, new PluginReadError("its answer isn't data", logs));
      }
    } else if (m.t === 'ask') this.ask(id, job, m);
  }

  private ask(id: number, job: Job, m: Record<string, unknown>): void {
    // Sent back as it came, so only ever a number.
    const n = m.n;
    if (!Number.isSafeInteger(n)) throw new Error('not an ask');
    const got = (ok: boolean, value: string) => this.jobs.has(id) && this.send({ t: 'got', id, n, ok, value });
    if (++job.asks > MAX_ASKS) return void got(false, `asked for over ${MAX_ASKS} things`);
    if ((m.kind !== 'run' && m.kind !== 'git') || typeof m.arg !== 'string') return void got(false, "that isn't something a plugin can ask for");
    const kind = m.kind;
    const arg = m.arg;
    const go = () => {
      job.running++;
      Promise.resolve()
        .then(() => job.host(kind, arg, job.stop.signal))
        .then(
          (v) => {
            const text = JSON.stringify(v ?? null);
            if (text.length > MAX_GIVEN_CHARS) got(false, 'what it asked for is over 2 MB');
            else got(true, text);
          },
          (e: unknown) => got(false, String((e as Error)?.message ?? e).slice(0, 500)),
        )
        .finally(() => {
          job.running--;
          job.queue.shift()?.();
        })
        .catch(() => {});
    };
    if (job.running < MAX_RUNNING) go();
    else job.queue.push(go);
  }
}
