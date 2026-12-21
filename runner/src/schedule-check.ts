// A schedule's check: a shell
// command its runner runs before each run, in the schedule's folder. If it
// prints nothing, the run is skipped and no agent starts, so a watcher that
// polls every few minutes costs nothing until there's something to do.
// Whatever it prints goes into the message. A check that fails (exits
// non-zero or times out) doesn't skip the run: the run goes ahead with the
// error, so the agent can see the check is broken rather than it going
// quiet. Cloudroom, Intentic and Paradev gate their automations this way
// (6 Nov 2026, thread d698c77d).
//
// THREADBEAR_CHECK_STATE names a file of the schedule's own that the check
// may keep state in between runs (the last id it saw), and
// THREADBEAR_SCHEDULE_ID is the schedule's id.
//
// A check like that reports each thing once, so what it printed is kept in
// a file of the schedule's own (keptCheckFile) until a run carrying it has
// really been sent, and the run uses that rather than running the check
// again. A restart landing between the check and the send would otherwise
// lose it: the next runner's check finds nothing new (6 Nov 2026, schedule
// 54f11e8a in a handover).
import fs, { digestOf } from './trusted-fs.ts';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { sleepClock } from './awake-timer.ts';
import { atomicWriteFileSync } from './fsutil.ts';
import { realpath, repoTop } from './module-scan.ts';
import { IS_WINDOWS } from './platform.ts';
import { killGroup } from './proc.ts';
import { safeStart, safeStartOfPartial } from './safe-cut.ts';
import { DIRECT_SHELL_BUILTINS, executableAliasProblem, resolveProgramOnPath, sanitizeExecutionEnv } from './script-trust.ts';
import { startupEnv } from './startup-env.ts';
import { plainShell } from './system-tools.ts';
import { checkMetaFile, clearOwnerSaid, takeOwnerSaid } from './owner-said.ts';

// How long a check may run unless its schedule says (checkTimeoutSecs),
// and the most it can say: a Slack read through `codex exec` took 77 s by
// 6 Nov 2026 and failed every hour on the fixed minute (schedule 7a3a98d9).
// The cap keeps a stuck check from holding a runner's stop for long.
export const CHECK_TIMEOUT_MS = 60_000;
export const MAX_CHECK_TIMEOUT_SECS = 300;
const CHECK_OUTPUT_CHARS = 8000;
export const MAX_CHECK_CHARS = 2000;

// `ownerSaid`: what it left in THREADBEAR_CHECK_META (owner-said.ts).
export type CheckResult = { ok: true; output: string; ownerSaid?: string[] } | { ok: false; output: string; why: string };

export function checkStateFile(home: string, scheduleId: string): string {
  return path.join(home, 'schedule-checks', `${scheduleId}.state`);
}

// One per command: what a check kept is that command's news, so a changed
// check neither sends it nor writes over it, and it's sent if that check
// is put back.
export function keptCheckFile(home: string, scheduleId: string, check: string): string {
  const hash = digestOf('sha256', check).slice(0, 12);
  return path.join(home, 'schedule-checks', `${scheduleId}.${hash}.kept.json`);
}

// What a check printed that hasn't reached a thread yet, and the command
// that printed it.
// `cwd`: the folder it ran in, as only that folder's run may carry it (older files have none).
export type KeptCheck = { check: string; at: string; extra: string; cwd?: string };

export function readKeptCheck(home: string, scheduleId: string, check: string): KeptCheck | undefined {
  let kept: KeptCheck;
  try {
    kept = JSON.parse(fs.readFileSync(keptCheckFile(home, scheduleId, check), 'utf8'));
  } catch {
    return undefined;
  }
  if (!kept || typeof kept.extra !== 'string' || kept.check !== check) return undefined;
  return kept;
}

export function keepCheck(home: string, scheduleId: string, kept: KeptCheck): void {
  const file = keptCheckFile(home, scheduleId, kept.check);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // It can hold whatever the check printed, so it's the user's only.
  atomicWriteFileSync(file, JSON.stringify(kept), 0o600);
}

// That command's, or with none, all the schedule's (it's gone).
export function dropKeptCheck(home: string, scheduleId: string, check?: string): void {
  if (check !== undefined) {
    fs.rmSync(keptCheckFile(home, scheduleId, check), { force: true });
    return;
  }
  const dir = path.join(home, 'schedule-checks');
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const n of names) if (n.startsWith(`${scheduleId}.`) && (n.endsWith('.kept.json') || n.endsWith('.held'))) fs.rmSync(path.join(dir, n), { force: true });
}

// A check whose approval no longer holds (schedules.ts, `held`): the digest
// of what it'd run that a thread has been told about, so that's said once
// and later runs are skipped until it's approved again, rather than an agent
// starting every five minutes to hear the same thing.
function heldCheckFile(home: string, scheduleId: string): string {
  return path.join(home, 'schedule-checks', `${scheduleId}.held`);
}

export function heldToldAbout(home: string, scheduleId: string): string | undefined {
  try {
    return fs.readFileSync(heldCheckFile(home, scheduleId), 'utf8');
  } catch {
    return undefined;
  }
}

export function noteHeldTold(home: string, scheduleId: string, hash: string): void {
  fs.mkdirSync(path.join(home, 'schedule-checks'), { recursive: true });
  atomicWriteFileSync(heldCheckFile(home, scheduleId), hash);
}

export const HELD_EXTRA = "\n\nIts check wasn't run, as what it runs has changed since it was approved (or it was never approved on this runner). So this run went ahead without it, and later runs are skipped until it's approved again. Look at what it runs, and if that's fine, call update_schedule with the same check to approve it as it is now.";
export const HELD_SKIP = "Its check is waiting to be approved again, as what it runs has changed: update_schedule with the same check approves it.";

// A check under way in some runner process, so another one (the next
// release, in a handover) waits for it rather than running it again: the
// first will keep what it prints. A marker whose process has gone, or that
// is older than any check can run, doesn't count.
export function runningCheckFile(home: string, scheduleId: string): string {
  return path.join(home, 'schedule-checks', `${scheduleId}.running.json`);
}

// limitMs: its time limit, so another process knows when the marker has
// gone stale. A marker without one (an older release's) had a minute.
// `command` and `cwd`: what's running and where, so the runner on the
// other side of a handover keeps an edit of its scripts asking until it
// ends, though the schedule was changed or deleted there meanwhile
// (writeRunsAsCode; verify-fix on Daybreak 126).
export function markCheckRunning(home: string, scheduleId: string, at: number, limitMs = CHECK_TIMEOUT_MS, run?: { command: string; cwd: string }): void {
  atomicWriteFileSync(runningCheckFile(home, scheduleId), JSON.stringify({ pid: process.pid, at, limitMs, ...(run ? { command: run.command, cwd: run.cwd } : {}) }), 0o600);
}

// A schedule's own time limit for its check, in ms.
// A record from the backend hasn't been through checkedTimeout, so anything
// but a positive number is the default rather than a timer firing at once.
export function checkLimitMs(checkTimeoutSecs: unknown): number {
  if (typeof checkTimeoutSecs !== 'number' || !(checkTimeoutSecs > 0)) return CHECK_TIMEOUT_MS;
  return Math.min(checkTimeoutSecs, MAX_CHECK_TIMEOUT_SECS) * 1000;
}

// Moves this process's marker on by time the Mac slept mid-check, so it
// stays live as long as the check's awake-time limit does (runCheck).
function pushMarkerOn(home: string, scheduleId: string, sleptMs: number): void {
  const file = runningCheckFile(home, scheduleId);
  const m = readMarker(file);
  if (m?.pid !== process.pid || typeof m.at !== 'number') return;
  try {
    atomicWriteFileSync(file, JSON.stringify({ ...m, at: m.at + sleptMs }), 0o600);
  } catch {
    // Another process just can't see it's still running.
  }
}

export function clearCheckRunning(home: string, scheduleId: string): void {
  fs.rmSync(runningCheckFile(home, scheduleId), { force: true });
}

type RunningMarker = { pid?: unknown; at?: unknown; limitMs?: unknown; command?: unknown; cwd?: unknown };

function readMarker(file: string): RunningMarker | undefined {
  try {
    const m = JSON.parse(fs.readFileSync(file, 'utf8'));
    return m && typeof m === 'object' ? m : undefined;
  } catch {
    return undefined;
  }
}

// Whether a marker is another live process's check, under its time limit.
function liveElsewhere(m: RunningMarker | undefined, now: number): boolean {
  if (typeof m?.pid !== 'number' || typeof m.at !== 'number' || m.pid === process.pid) return false;
  const limit = typeof m.limitMs === 'number' && m.limitMs > 0 ? Math.min(m.limitMs, MAX_CHECK_TIMEOUT_SECS * 1000) : CHECK_TIMEOUT_MS;
  if (now - m.at > limit * 2) return false;
  try {
    process.kill(m.pid, 0);
    return true;
  } catch (e) {
    // EPERM: it's there, just not ours to signal.
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function checkRunningElsewhere(home: string, scheduleId: string, now: number): boolean {
  return liveElsewhere(readMarker(runningCheckFile(home, scheduleId)), now);
}

// The checks another runner process (the old release, in a handover) is
// running now, with where. `unknown`: one is running whose marker doesn't
// say what (an older release's), so what it may open can't be told.
export function checksRunningElsewhere(home: string, now: number): { checks: { command: string; cwd: string }[]; unknown: boolean } {
  const dir = path.join(home, 'schedule-checks');
  const out = { checks: [] as { command: string; cwd: string }[], unknown: false };
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return out;
  }
  for (const n of names) {
    if (!n.endsWith('.running.json')) continue;
    const m = readMarker(path.join(dir, n));
    if (!liveElsewhere(m, now)) continue;
    if (typeof m!.command === 'string' && typeof m!.cwd === 'string') out.checks.push({ command: m!.command, cwd: m!.cwd });
    else out.unknown = true;
  }
  return out;
}

// Splits a single plain shell command (no operators, redirects, variables,
// globs, or assignments) into argv words so `prepareCheckSpawn` can execute a
// pre-resolved absolute executable directly without a shell PATH search.
function plainSimpleWords(command: string): string[] | undefined {
  const words: string[] = [];
  let cur = '';
  let inWord = false;
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (c === ' ' || c === '\t') {
      if (inWord) {
        words.push(cur);
        cur = '';
        inWord = false;
      }
      continue;
    }
    if (c === "'") {
      const end = command.indexOf("'", i + 1);
      if (end < 0) return undefined;
      cur += command.slice(i + 1, end);
      inWord = true;
      i = end;
      continue;
    }
    if (c === '"') {
      i++;
      let closed = false;
      while (i < command.length) {
        const d = command[i]!;
        if (d === '"') {
          closed = true;
          break;
        }
        if (d === '$' || d === '`' || d === '!' || d === '\\') return undefined;
        cur += d;
        i++;
      }
      if (!closed) return undefined;
      inWord = true;
      continue;
    }
    if (';&|<>\n\r`$(){}*?[]!~#^\\'.includes(c)) return undefined;
    cur += c;
    inWord = true;
  }
  if (inWord) words.push(cur);
  if (!words.length) return undefined;
  // Leading assignment (`VAR=1 cmd`) or empty program name needs the shell.
  if (!words[0] || /^[A-Za-z_]\w*=/.test(words[0])) return undefined;
  return words;
}

export type PreparedCheckSpawn =
  | { bin: string; args: string[]; cwd: string | undefined; env: NodeJS.ProcessEnv; resolved?: string }
  | { refused: string };

// Builds the exact process invocation for a schedule check (Daybreak 209):
// strips shell startup vars, sanitizes PATH (removing empty, relative, repo,
// temporary and writable entries), and pre-resolves a simple bare command to
// its exact analyzed absolute executable immediately before execution.
export function prepareCheckSpawn(p: {
  command: string;
  cwd: string;
  home: string;
  scheduleId: string;
  env?: NodeJS.ProcessEnv;
  // Where this run may leave words the user said aloud (owner-said.ts).
  meta?: string;
}): PreparedCheckSpawn {
  const state = checkStateFile(p.home, p.scheduleId);
  const cwd = fs.existsSync(p.cwd) ? p.cwd : undefined;
  const top = cwd ? repoTop(realpath(cwd)) : realpath(p.home);
  const home = os.homedir();
  // The environment as it was before any patch's code ran (Daybreak 221).
  const baseEnv = p.env ?? startupEnv();
  const sanitized = sanitizeExecutionEnv(baseEnv, { home, top });
  const env: NodeJS.ProcessEnv = {
    ...(sanitized as NodeJS.ProcessEnv),
    THREADBEAR_SCHEDULE_ID: p.scheduleId,
    THREADBEAR_CHECK_STATE: state,
    ...(p.meta ? { THREADBEAR_CHECK_META: p.meta } : {}),
  };
  if (!IS_WINDOWS) {
    const entries = (env.PATH ?? '').split(path.delimiter).filter(Boolean);
    const words = plainSimpleWords(p.command);
    if (words && words[0]!.includes('/')) {
      const target = path.isAbsolute(words[0]!) ? words[0]! : cwd ? path.resolve(cwd, words[0]!) : undefined;
      if (target && fs.existsSync(target)) {
        const real = realpath(target);
        const aliasWhy = executableAliasProblem(path.basename(target), target, real);
        if (aliasWhy) return { refused: `its command "${words[0]}" ${aliasWhy}` };
      }
    } else if (words && !DIRECT_SHELL_BUILTINS.has(words[0]!)) {
      const res = resolveProgramOnPath(words[0]!, entries, { home, top, strict: true, cwd });
      if (!res.ok) return { refused: `its command "${words[0]}" could not be safely resolved on PATH (${res.reason})` };
      if (res.resolved) {
        return { bin: res.resolved.real, args: words.slice(1), cwd, env, resolved: res.resolved.real };
      }
    } else if (!words) {
      // Compound shell commands: also check leading command tokens of simple
      // segments against executable aliases / untrusted targets on the
      // sanitized PATH (Gemini R3 #3).
      for (const seg of p.command.split(/(?:&&|\|\||[;\n|])/)) {
        const head = seg.trim().split(/\s+/).find((w) => w && !/^[A-Za-z_]\w*=/.test(w));
        if (!head || /['"`$()<>\\]/.test(head) || DIRECT_SHELL_BUILTINS.has(head)) continue;
        if (head.includes('/')) {
          const target = path.isAbsolute(head) ? head : cwd ? path.resolve(cwd, head) : undefined;
          if (target && fs.existsSync(target)) {
            const aliasWhy = executableAliasProblem(path.basename(target), target, realpath(target));
            if (aliasWhy) return { refused: `its command "${head}" ${aliasWhy}` };
          }
        } else {
          const res = resolveProgramOnPath(head, entries, { home, top, strict: true, cwd });
          if (!res.ok && res.fatalExecutable) return { refused: `its command "${head}" could not be safely resolved on PATH (${res.reason})` };
        }
      }
    }
  }
  // sh -c, or Git Bash on Windows (never a login shell).
  const [shell, ...shellArgs] = plainShell();
  return { bin: shell, args: [...shellArgs, p.command], cwd, env };
}

// `ownerVoice`: the schedule is one the user listed as hearing their own
// voice, as it was when the check began: only then is it given a file for
// the words it matched, and only then is that file read (owner-said.ts).
export function runCheck(p: { command: string; cwd: string; home: string; scheduleId: string; timeoutMs?: number; env?: NodeJS.ProcessEnv; clock?: { now(): number; slept(): number }; ownerVoice?: boolean }): Promise<CheckResult> {
  const state = checkStateFile(p.home, p.scheduleId);
  try {
    fs.mkdirSync(path.dirname(state), { recursive: true });
  } catch {
    // The check can still run; it just has nowhere to keep state.
  }
  const meta = p.ownerVoice ? checkMetaFile(p.home, p.scheduleId) : undefined;
  const prepared = prepareCheckSpawn({ ...p, meta });
  if ('refused' in prepared) return Promise.resolve({ ok: false, output: '', why: prepared.refused });
  return new Promise((resolve) => {
    let out = '';
    let done = false;
    const finish = (r: CheckResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      // Whatever is left there (a failed run's, one that timed out) is nobody's.
      if (meta) clearOwnerSaid(meta);
      resolve(r);
    };
    const child = spawn(prepared.bin, prepared.args, {
      cwd: prepared.cwd,
      env: prepared.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      // Its own process group, so a timeout stops whatever it started too
      // (Windows stops the whole tree with taskkill instead).
      detached: !IS_WINDOWS,
    });
    // Whether what's kept has lost its start, maybe in a secret whose start is gone.
    let cutFront = false;
    const take = (b: Buffer) => {
      // Keep the end: the last lines of a long output say the most.
      out += b.toString('utf8');
      if (out.length > CHECK_OUTPUT_CHARS * 2) {
        out = out.slice(-CHECK_OUTPUT_CHARS * 2);
        cutFront = true;
      }
    };
    child.stdout?.on('data', take);
    child.stderr?.on('data', take);
    const limit = p.timeoutMs ?? CHECK_TIMEOUT_MS;
    const timeOut = () => {
      if (child.pid && !killGroup(child.pid, 'SIGKILL')) child.kill('SIGKILL');
      // Says how to give it longer, for the agent that reads it.
      finish({ ok: false, output: clip(out, cutFront), why: `it took longer than ${Math.round(limit / 1000)} seconds; the schedule's checkTimeoutSecs can give it up to ${MAX_CHECK_TIMEOUT_SECS}` });
    };
    // Only awake time counts: on a Mac setTimeout runs on through sleep, and
    // a check begun in a dark wake timed out on waking (red-watch, 7 Dec 2026).
    const clock = p.clock ?? sleepClock();
    const at = clock.now();
    const sleptAtStart = clock.slept();
    const arm = (ms: number): NodeJS.Timeout =>
      setTimeout(() => {
        const slept = clock.slept() - sleptAtStart;
        const awake = clock.now() - at - slept;
        if (awake >= limit) return timeOut();
        pushMarkerOn(p.home, p.scheduleId, slept - pushed);
        pushed = slept;
        timer = arm(limit - awake);
      }, ms);
    let pushed = 0;
    let timer = arm(limit);
    child.on('error', (e) => finish({ ok: false, output: clip(out, cutFront), why: e.message }));
    child.on('close', (code, signal) => {
      // One that timed out may have written its file since it was cleared.
      if (meta && done) clearOwnerSaid(meta);
      if (code === 0) {
        // Not once it has timed out: that run is over, and so is its file.
        const ownerSaid = meta && !done ? takeOwnerSaid(meta) : [];
        finish({ ok: true, output: clip(out, cutFront), ...(ownerSaid.length ? { ownerSaid } : {}) });
      }
      else finish({ ok: false, output: clip(out, cutFront), why: signal ? `it was stopped by ${signal}` : `it exited with ${code}` });
    });
  });
}

// Its last part, begun where no secret is cut in two (safe-cut.ts). One whose
// start was let go of (cutFront) is never begun in the run it was let go in,
// and the place is found in the buffer as kept, before anything's trimmed:
// it's always CHECK_OUTPUT_CHARS in, so that much before it is looked at.
// Trimmed first, spaces at the end pulled a password's middle to the front
// with its start gone (Codex's review, 8 Nov).
function clip(s: string, cutFront: boolean): string {
  if (cutFront) return '…' + s.slice(safeStartOfPartial(s, Math.max(0, s.length - CHECK_OUTPUT_CHARS))).trim();
  const t = s.trim();
  return t.length > CHECK_OUTPUT_CHARS ? '…' + t.slice(safeStart(t, t.length - CHECK_OUTPUT_CHARS)) : t;
}

// What goes under the scheduled message, or that the run is skipped.
// `said`: the signed line for words the check matched to the user's voice
// (owner-said.ts), for a schedule the user vouched for; '' for any other.
export function checkOutcome(r: CheckResult, said?: (words: string[], block: string) => string): { skip: string } | { extra: string } {
  if (r.ok && !r.output) return { skip: 'Its check found nothing new.' };
  const block = r.output ? `\n\n\`\`\`\n${r.output.replaceAll('```', "'''")}\n\`\`\`` : '';
  if (r.ok) {
    const found = `\n\nIts check found this:${block}`;
    return { extra: `${found}${r.ownerSaid?.length && said ? said(r.ownerSaid, found) : ''}` };
  }
  return { extra: `\n\nIts check failed (${r.why}), so this run went ahead anyway. If it keeps failing, fix the check with update_schedule.${block}` };
}
