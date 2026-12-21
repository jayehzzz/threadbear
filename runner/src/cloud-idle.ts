// An enrolled Fly machine boots the runner as its only process. Its normal
// exit stops the machine. The Convex queue can start it again.
export function cloudDelay(machine: string | undefined, raw: unknown): number | undefined {
  const rule = raw as { machineId?: unknown; seconds?: unknown } | null;
  if (!machine || rule?.machineId !== machine) return undefined;
  const seconds = rule.seconds;
  return typeof seconds === 'number' && Number.isInteger(seconds) && seconds >= 10 && seconds <= 7200 ? seconds * 1000 : undefined;
}

type Quiet = { generation: number; delay: number };
type Stage = { kind: 'busy' | 'checking' | 'closing' } | ({ kind: 'idle'; since: number } & Quiet);

export class CloudIdle {
  private stage: Stage = { kind: 'busy' };
  private deps: { ready: () => Quiet | null; prepare: () => Promise<boolean>; close: () => void };

  constructor(deps: CloudIdle['deps']) {
    this.deps = deps;
  }

  async poll(now: number): Promise<void> {
    if (this.stage.kind === 'checking' || this.stage.kind === 'closing') return;
    const quiet = this.deps.ready();
    if (!quiet) {
      this.stage = { kind: 'busy' };
      return;
    }
    if (this.stage.kind !== 'idle' || quiet.generation !== this.stage.generation || quiet.delay !== this.stage.delay) {
      this.stage = { kind: 'idle', since: now, ...quiet };
      return;
    }
    if (now - this.stage.since < quiet.delay) return;
    this.stage = { kind: 'checking' };
    const clear = await this.deps.prepare().catch(() => false);
    const after = this.deps.ready();
    if (!clear || !after || after.generation !== quiet.generation || after.delay !== quiet.delay) {
      this.stage = { kind: 'busy' };
      return;
    }
    // Synchronous through closing command intake. A command arriving later
    // stays in Convex for the next boot.
    this.stage = { kind: 'closing' };
    this.deps.close();
  }
}
