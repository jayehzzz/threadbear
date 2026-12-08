import os from 'node:os';

// A timeout that counts only the time this process was awake to act.
//
// The auth handshake's timers (client.ts, rpc.ts) are plain deadlines, and
// a stalled process misses them unfairly: on a loaded Mac (a load of 60+
// from other threads' Swift builds, 6 Nov) node can sit unscheduled for
// seconds with the other side's reply already in the socket. When it wakes,
// the event loop runs due timers before it reads the socket, so a plain
// setTimeout fires "too late" even though the answer was there. Here a
// stall doesn't count: the clock ticks in small steps and a tick counts
// for at most one step however late it came, so a process starved bit by
// bit (not just in one long stall) gets its time too. When the time is up
// the callback still waits a turn of the loop (setImmediate runs after the
// socket reads) in case the answer arrived during the last stall.
export type AwakeTimer = { clear(): void };

export function awakeTimeout(ms: number, fn: () => void, now: () => number = () => performance.now()): AwakeTimer {
  const step = Math.max(10, Math.min(100, ms / 4));
  let awake = 0;
  let last = now();
  let done = false;
  let immediate: NodeJS.Immediate | undefined;
  const tick = setInterval(() => {
    const t = now();
    // A tick later than `step` means the process wasn't running for the
    // rest of the gap, so that part doesn't count.
    awake += Math.min(t - last, step);
    last = t;
    if (awake < ms) return;
    clearInterval(tick);
    immediate = setImmediate(() => {
      if (!done) {
        done = true;
        fn();
      }
    });
  }, step);
  tick.unref();
  return {
    clear() {
      done = true;
      clearInterval(tick);
      if (immediate) clearImmediate(immediate);
    },
  };
}

// How long the machine has slept in all, while this process watched: on a
// Mac Node's own clock (and so setTimeout) runs on through sleep
// (THREADBEAR-3S, 6 Dec 2026). The CPUs' time counters stop in sleep, so a
// gap between ticks where they moved less than the clock is sleep; a stalled
// or starved process sees them move with it, and that stays awake time.
// `slept` looks at the clock itself too, so a timer that fires on waking,
// before the next tick, sees the sleep.
export const SLEEP_TICK_MS = 1_000;
const SLEEP_MS = 5 * SLEEP_TICK_MS;

// Time the CPUs have been up, in ms (the busiest one's counters), or
// undefined where they aren't to be had.
function cpuUpMs(): number | undefined {
  let most: number | undefined;
  for (const c of os.cpus()) {
    const t = c.times.user + c.times.nice + c.times.sys + c.times.idle + c.times.irq;
    if (most === undefined || t > most) most = t;
  }
  return most;
}

export type SleepClockDeps = { now?: () => number; up?: () => number | undefined };

export class SleepClock {
  private last: number;
  private lastUp: number | undefined;
  private asleep = 0;
  readonly now: () => number;
  private readonly up: () => number | undefined;
  constructor(d: SleepClockDeps = {}) {
    this.now = d.now ?? (() => performance.now());
    this.up = d.up ?? cpuUpMs;
    this.last = this.now();
    this.lastUp = this.up();
  }

  tick(): void {
    const t = this.now();
    const up = this.up();
    const gap = t - this.last;
    const sleep = up === undefined || this.lastUp === undefined ? 0 : gap - (up - this.lastUp);
    this.last = t;
    this.lastUp = up;
    // A sleep is most of its gap; the counters running a little slow over a
    // long stall is not one.
    if (sleep > SLEEP_MS && sleep > gap / 2) this.asleep += sleep;
  }

  slept(): number {
    this.tick();
    return this.asleep;
  }
}

let processClock: SleepClock | undefined;

// The process's one sleep clock, ticking from its first use.
export function sleepClock(): SleepClock {
  if (!processClock) {
    const clock = new SleepClock();
    setInterval(() => clock.tick(), SLEEP_TICK_MS).unref();
    processClock = clock;
  }
  return processClock;
}
