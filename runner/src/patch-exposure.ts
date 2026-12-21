// When an agent below Full access could have written a patch folder with
// nothing to stop it (docs/protocol/trust.md, "Trusting a repo's patches").
//
// A trusted repo's patches load as they are, later versions too, like an
// installed extension. The runner refuses an edit tool's write to a
// `.threadbear` folder below Full access for every agent, and in Auto
// Claude's classifier is told not to write one (auto-mode-rules.ts).
// Where more could write one, the runner notes the time, and a patch file
// changed in that time asks again rather than loading:
//
// - Claude's Edit, Write and NotebookEdit below Full access, as a link
//   swapped between the runner's check and the write could still land one
//   in a patch folder: each such call, from the check to its result.
// - On Linux and Windows, a Claude session below Full access as a whole,
//   from its start (or its switch down) to its end, as they always were.
//   Not on a Mac, where these windows were kept short when Claude's
//   sandbox covered its shell: since that went (Mike, 17 Dec 2026) a shell
//   below Full on a Mac can write a patch folder without a window noticing,
//   part of the same-user gap SECURITY.md accepts.
// - Codex's extra filesystem access, when you allow it for a turn: the turn.
//
// A file's ctime is when its bytes or name last changed, and nothing but the
// kernel sets it on a Mac or Linux, so a patch folder entry whose ctime falls
// in a window was changed while such an agent could have done it. Windows
// lets a program set it, so there the runner compares the folder's bytes
// with what it last saw instead (patch-trust.ts).
//
// Kept on disk, so a window survives a restart: the start of the windows open
// now is written before the first opens, and a runner that stopped with one
// open counts it as open until it starts again.
import fs from 'node:fs';
import { atomicWriteFileSync } from './fsutil.ts';

// A file's ctime and the runner's clock are the same clock, but a write can
// land a little after the tool's result is read, and a coarse disk rounds.
export const EXPOSURE_SLACK_MS = 2000;
// Windows older than this are forgotten (a patch folder first looked at
// later than that, untouched since, isn't held).
const EXPOSURE_KEPT_MS = 90 * 24 * 60 * 60 * 1000;
const MAX_WINDOWS = 5000;
// Closed windows are written a moment after the last closes, so a run of
// edits is one write; until then the open start on disk stands for them.
const FLUSH_MS = 5000;

// `openBy`: the runner (pid) whose window that is.
type FileShape = { version: 1; windows: [number, number][]; openSince?: number; openBy?: number };

export class Exposure {
  private windows: [number, number][] = [];
  private open = new Map<number, number>();
  private nextId = 1;
  // What the file says is open, if anything: the earliest start not yet
  // written as a closed window.
  private openOnDisk: number | undefined;
  private flushTimer: NodeJS.Timeout | undefined;
  private readonly file: string | undefined;
  private readonly now: () => number;

  constructor(opts: { file?: string; now?: () => number } = {}) {
    this.file = opts.file;
    this.now = opts.now ?? Date.now;
    if (!this.file) return;
    const raw = this.read();
    if (raw === 'broken') this.windows.push([0, this.now()]);
    // Open when the last runner stopped: open until now, the earliest any
    // agent of that runner can have written since.
    // Open when the last runner stopped (or crashed): closed at this start.
    // One still running (finishing turns after a handover) keeps its own.
    else if (raw && typeof raw.openSince === 'number' && !alive(raw.openBy)) {
      this.foreignOpen = undefined;
      this.windows.push([raw.openSince, this.now()]);
      this.tidy();
      this.write(true);
    }
  }

  // The file as another runner (one finishing turns after a handover) may
  // have written it since: its windows join these, and one it has open
  // counts as open here too. Unreadable: everything counts (`broken`).
  private fileMtime?: number | null;
  private foreignOpen: number | undefined;
  private foreignBy: number | undefined;
  // The open start this last wrote, to tell another runner's from its own.
  private lastWritten: number | undefined;
  private read(): Partial<FileShape> | 'broken' | undefined {
    if (!this.file) return undefined;
    let mtime: number | null;
    try {
      mtime = fs.statSync(this.file).mtimeMs;
    } catch {
      mtime = null;
    }
    if (mtime === this.fileMtime) return undefined;
    this.fileMtime = mtime;
    if (mtime === null) return undefined;
    let raw: Partial<FileShape>;
    try {
      raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<FileShape>;
    } catch {
      return 'broken';
    }
    for (const w of Array.isArray(raw?.windows) ? raw.windows : []) {
      if (Array.isArray(w) && typeof w[0] === 'number' && typeof w[1] === 'number' && w[0] <= w[1]) this.windows.push([w[0], w[1]]);
    }
    this.foreignOpen = typeof raw.openSince === 'number' && raw.openSince !== this.lastWritten ? raw.openSince : undefined;
    this.foreignBy = this.foreignOpen !== undefined ? raw.openBy : undefined;
    this.tidy();
    return raw;
  }

  private refresh(): void {
    if (this.read() === 'broken') this.windows.push([0, this.now()]);
    // Another runner's open window whose runner has gone: closed now.
    if (this.foreignOpen !== undefined && this.foreignBy !== process.pid && !alive(this.foreignBy)) {
      this.windows.push([this.foreignOpen, this.now()]);
      this.foreignOpen = undefined;
      this.tidy();
    }
  }

  // A window opens now; the function closes it (once). Written to disk
  // before it returns when nothing else is open there.
  begin(): () => void {
    const id = this.nextId++;
    const at = this.now();
    this.open.set(id, at);
    if (this.openOnDisk === undefined) {
      this.openOnDisk = at;
      this.write();
    }
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const start = this.open.get(id);
      this.open.delete(id);
      if (start === undefined) return;
      this.windows.push([start, this.now()]);
      this.tidy();
      if (!this.open.size) this.scheduleFlush();
    };
  }

  // Whether `t` (a ctime) is in a window, or after the start of one still open.
  covers(t: number): boolean {
    this.refresh();
    if (this.foreignOpen !== undefined && t >= this.foreignOpen - EXPOSURE_SLACK_MS) return true;
    for (const start of this.open.values()) if (t >= start - EXPOSURE_SLACK_MS) return true;
    if (this.openOnDisk !== undefined && t >= this.openOnDisk - EXPOSURE_SLACK_MS) return true;
    return this.windows.some(([s, e]) => t >= s - EXPOSURE_SLACK_MS && t <= e + EXPOSURE_SLACK_MS);
  }

  // Whether any window was open at some time from `from` to `to`.
  overlaps(from: number, to: number): boolean {
    this.refresh();
    const starts = [...this.open.values(), ...(this.openOnDisk !== undefined ? [this.openOnDisk] : []), ...(this.foreignOpen !== undefined ? [this.foreignOpen] : [])];
    if (starts.some((s) => s - EXPOSURE_SLACK_MS <= to)) return true;
    return this.windows.some(([s, e]) => s - EXPOSURE_SLACK_MS <= to && e + EXPOSURE_SLACK_MS >= from);
  }

  // Whether any window was open at some time after `t`.
  since(t: number): boolean {
    this.refresh();
    if (this.open.size || this.openOnDisk !== undefined || this.foreignOpen !== undefined) return true;
    return this.windows.some(([, e]) => e + EXPOSURE_SLACK_MS >= t);
  }

  // Whether a window is open now.
  active(): boolean {
    return this.open.size > 0;
  }

  // Writes what's pending now (tests, and the runner stopping).
  flush(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    if (!this.open.size) this.openOnDisk = undefined;
    this.write();
  }

  private scheduleFlush(): void {
    if (!this.file) {
      this.openOnDisk = undefined;
      return;
    }
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      // Something opened meanwhile: the open start on disk still stands.
      if (this.open.size) return;
      this.openOnDisk = undefined;
      this.write();
    }, FLUSH_MS);
    this.flushTimer.unref?.();
  }

  // Sorted, joined where they touch, the old ones dropped, and at most
  // MAX_WINDOWS (the closest two merged first: a merge only widens).
  private tidy(): void {
    const cutoff = this.now() - EXPOSURE_KEPT_MS;
    const sorted = this.windows.filter(([, e]) => e >= cutoff).sort((a, b) => a[0] - b[0]);
    const out: [number, number][] = [];
    for (const w of sorted) {
      const last = out.at(-1);
      if (last && w[0] <= last[1] + EXPOSURE_SLACK_MS) last[1] = Math.max(last[1], w[1]);
      else out.push([w[0], w[1]]);
    }
    while (out.length > MAX_WINDOWS) {
      let best = 1;
      for (let i = 2; i < out.length; i++) if (out[i][0] - out[i - 1][1] < out[best][0] - out[best - 1][1]) best = i;
      out[best - 1][1] = Math.max(out[best - 1][1], out[best][1]);
      out.splice(best, 1);
    }
    this.windows = out;
  }

  // Writes the windows, merged with what another runner wrote since
  // (read), keeping its open start. `startup`: the one taken over from the
  // last runner is closed now, not another's.
  private write(startup = false): void {
    if (!this.file) return;
    if (!startup) this.refresh();
    const open = [this.openOnDisk, this.foreignOpen].filter((x): x is number => x !== undefined);
    const since = open.length ? Math.min(...open) : undefined;
    const by = since === undefined ? undefined : since === this.openOnDisk ? process.pid : this.foreignBy;
    const out: FileShape = { version: 1, windows: this.windows, ...(since !== undefined ? { openSince: since, ...(by !== undefined ? { openBy: by } : {}) } : {}) };
    try {
      atomicWriteFileSync(this.file, JSON.stringify(out) + '\n', 0o600);
      this.lastWritten = out.openSince;
      this.fileMtime = fs.statSync(this.file).mtimeMs;
    } catch {
      // A full disk: the windows are still kept here, and a restart then
      // counts from whatever was last written.
    }
  }
}

// Whether the process `pid` runs (none given: not known to).
function alive(pid: number | undefined): boolean {
  if (typeof pid !== 'number' || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

// The runner's one record (main.ts gives it its file); tests make their own.
let current = new Exposure();

export function exposure(): Exposure {
  return current;
}

export function setExposure(e: Exposure): Exposure {
  const was = current;
  current = e;
  return was;
}

// Whether a Claude session below Full access is a window as a whole on this
// platform (Linux and Windows), or only its edit tool calls are (a Mac).
// How strict this is didn't change when Threadbear stopped sending Claude
// a sandbox (Mike, 17 Dec 2026): a whole-session window on a Mac would hold
// every ordinary patch change while any restricted CLI sat warm.
export function sessionExposed(platform: NodeJS.Platform = process.platform): boolean {
  return platform !== 'darwin';
}
