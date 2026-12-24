// Threads the main Mac starts on this cloud runner (docs/protocol/cloud-start.md):
// each under an id the Mac chose, each message under the id it had there. The
// Mac asks again after a lost answer, a restart or a deploy, so every id is
// taken once, whatever was cut off part way. A thread the Mac ran itself
// instead is never started here, however late what it asked for arrives.
import fs from 'node:fs';
import { atomicWriteFileSync } from './fsutil.ts';

// The messages a thread has been given, or the promise not to start it.
type Kept = string[] | 'refused';

export type CloudArrivalsDeps = {
  // What each thread has had, or that it's never to start.
  file: string;
  has(threadId: string): boolean;
  // Whether the thread has had that message.
  had(threadId: string, messageId: string): boolean;
  now(): number;
};

// A thread can wait on the Mac, able to ask again, for as long as it's left there.
const KEEP_MS = 400 * 24 * 60 * 60_000;

export class CloudArrivals {
  private tails = new Map<string, Promise<unknown>>();
  private deps: CloudArrivalsDeps;
  constructor(deps: CloudArrivalsDeps) {
    this.deps = deps;
  }

  /** `make` or `add`, whichever it needs, unless it has had that message. */
  async take(id: string, messageId: string, make: () => Promise<unknown> | unknown, add: () => Promise<unknown> | unknown): Promise<void> {
    await this.inTurn(id, async () => {
      const was = this.kept()[id];
      if (was === 'refused') throw new Error('That thread runs on the Mac it came from instead.');
      const had = was?.includes(messageId);
      if (!this.deps.has(id)) {
        // Deleted here since, or moved to another runner.
        if (was && !had) throw new Error('It started on Cloud and has since been moved or deleted there, so this message has nowhere to go. Copy it to where you want it.');
        if (!had) await make();
      } else if (!had && !this.deps.had(id, messageId)) await add();
      if (!had) this.keep(id, [...(was ?? []), messageId]);
    });
  }

  /** Whether it was started here, or never will be; with `refuse`, a promise that it never is if it wasn't. */
  async thread(id: string, refuse: boolean): Promise<{ had: boolean; refused?: true }> {
    return this.inTurn(id, async () => {
      const was = this.kept()[id];
      const had = this.deps.has(id) || Array.isArray(was);
      if (had) return { had };
      if (refuse) this.keep(id, 'refused');
      return { had, ...(refuse || was === 'refused' ? { refused: true as const } : {}) };
    });
  }

  private read(): Record<string, { at: number; is: Kept }> {
    try {
      return JSON.parse(fs.readFileSync(this.deps.file, 'utf8')) as Record<string, { at: number; is: Kept }>;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw e;
    }
  }

  private kept(): Record<string, Kept | undefined> {
    return Object.fromEntries(Object.entries(this.read()).map(([id, k]) => [id, k.is]));
  }

  private keep(id: string, is: Kept): void {
    const now = this.deps.now();
    const rest = Object.entries(this.read()).filter(([k, { at }]) => k !== id && now - at < KEEP_MS);
    atomicWriteFileSync(this.deps.file, JSON.stringify(Object.fromEntries([...rest, [id, { at: now, is }]])) + '\n', 0o600);
  }

  // One at a time for a thread, so the same thing asked twice at once is seen by the second.
  private async inTurn<T>(id: string, f: () => Promise<T>): Promise<T> {
    const run = (this.tails.get(id) ?? Promise.resolve()).then(f, f);
    this.tails.set(id, run);
    try {
      return await run;
    } finally {
      if (this.tails.get(id) === run) this.tails.delete(id);
    }
  }
}
