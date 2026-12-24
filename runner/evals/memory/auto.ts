// When the memory eval runs by itself, and what's worth telling Mike.
//
// Mike's call (2 Dec 2026): after a new rule, a memory code change or a
// model switch, plus once a week; never nightly for its own sake, and he
// hears only about a drop that holds up on a rerun, or an eval that can't
// run. So: a fingerprint of what the eval measures (the live rules, the
// memory code and the eval, the models), a run when it changes or a week
// has passed, and for each case that usually passes and failed now, three
// reruns: two or more failing is a confirmed drop. A drop is told once; a
// case still failing isn't told again until it has passed in between.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { LiveRules } from './live.ts';
import type { Row, Suite } from './suites.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RUNNER = path.resolve(HERE, '../..');

export const WEEK_MS = 7 * 86_400_000;
// After a run that couldn't run properly, the change it was for is tried
// again the next night (the check only starts runs 3:00 to 6:30), not every
// half hour.
export const RETRY_MS = 12 * 3_600_000;
const HISTORY = 8;
export const RERUNS = 3;

export function stateDir(): string {
  return process.env.THREADBEAR_MEMORY_EVAL_DIR || path.join(os.homedir(), 'Library', 'Caches', 'Threadbear', 'memory-eval');
}

export type Fingerprint = { rules: string; code: string; models: string };

export type State = {
  fingerprint?: Fingerprint;
  lastRunAt?: string;
  lastFullAt?: string;
  // Each case's last results, one per run, newest last: a run that failed
  // and was confirmed on rerun is a fail, one that passed on rerun a pass.
  history: Record<string, boolean[]>;
  // Confirmed drops told and not passed since: when each was told.
  open: Record<string, string>;
  // When the eval last couldn't run properly and said so, until a run that could.
  harnessOpen?: string;
  // A run that couldn't run properly left its change untested: not before this.
  retryAfter?: string;
};

const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);

export function rulesHash(rules: LiveRules): string {
  return sha(JSON.stringify([rules.core, rules.topics.map((t) => [t.name, t.body])]));
}

// What decides how memory and rules reach an agent: the vault (briefs,
// snapshots, the write gate), the rules writer, the Dreamer's prompt and the
// folder names memory is filed under, and the eval itself. Not everything
// they import: that pulls in plumbing (protocol.ts, safe-git.ts) that
// changes most days without touching a brief, and the weekly run covers it.
const CODE = ['src/memory-vault.ts', 'src/vault-rules.ts', 'src/dream-prompt.ts', 'src/dream-merge.ts', 'src/memory-sync.ts', 'scripts/eval-memory.ts'];

export function codeFiles(): string[] {
  const evalFiles = fs.readdirSync(HERE).filter((f) => /\.(ts|json)$/.test(f)).map((f) => path.join(HERE, f));
  return [...CODE.map((f) => path.join(RUNNER, f)), ...evalFiles].sort();
}

export function codeHash(files = codeFiles()): string {
  return sha(files.map((f) => `${path.relative(RUNNER, f)}\n${fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : ''}`).join('\n\0'));
}

export type Plan = { due: boolean; reasons: string[]; suites: Suite[]; baseline: boolean; full: boolean };

const ALL: Suite[] = ['recall', 'dreamer', 'poison', 'rules', 'contract'];

/** Whether a run is due, why, and what it covers. */
export function decide(prev: State | undefined, fp: Fingerprint, now: number): Plan {
  if (prev?.retryAfter && now < Date.parse(prev.retryAfter)) return { due: false, reasons: [], suites: [], baseline: false, full: false };
  if (!prev?.fingerprint || !prev.lastFullAt) return { due: true, reasons: ['first run'], suites: ALL, baseline: true, full: true };
  const reasons: string[] = [];
  const suites = new Set<Suite>();
  let baseline = false;
  if (prev.fingerprint.models !== fp.models) {
    reasons.push('a model changed');
    ALL.forEach((s) => suites.add(s));
    baseline = true;
  }
  if (prev.fingerprint.code !== fp.code) {
    reasons.push('the memory code changed');
    ALL.forEach((s) => suites.add(s));
  }
  // A rule can crowd out recall as well as change what's followed (Neon).
  if (prev.fingerprint.rules !== fp.rules) {
    reasons.push('the rules changed');
    ['rules', 'recall', 'contract'].forEach((s) => suites.add(s as Suite));
  }
  if (now - Date.parse(prev.lastFullAt) >= WEEK_MS) {
    reasons.push('weekly run');
    ALL.forEach((s) => suites.add(s));
  }
  const list = ALL.filter((s) => suites.has(s));
  return { due: list.length > 0, reasons, suites: list, baseline, full: list.length === ALL.length };
}

const graded = (r: Row) => !r.error;

/**
 * A case that usually passed (most of its recent results) and failed now.
 * Not the no-vault control (failing without memory is what it's for), and
 * not the no-model checks, which give the same answer every time.
 */
export function suspects(rows: Row[], history: State['history']): Row[] {
  return rows.filter((r) => {
    if (!graded(r) || r.passed || r.arm === 'baseline' || r.lab === 'none') return false;
    const h = (history[r.key] ?? []).slice(-HISTORY);
    return h.length > 0 && h.filter(Boolean).length / h.length >= 0.6;
  });
}

/** Two or more of the reruns failing (and graded) make it a confirmed drop. */
function confirmed(reruns: Row[]): boolean {
  return reruns.filter((r) => graded(r) && !r.passed).length >= 2;
}

export type Harness = { lab: string; failed: number; of: number; first: string };

/** Labs where a fair share of cases couldn't run at all: the eval itself is broken there. */
export function harnessProblems(rows: Row[], missing: string[]): Harness[] {
  const out: Harness[] = missing.map((lab) => ({ lab, failed: 0, of: 0, first: `${lab} isn't available, so its half didn't run` }));
  const byLab = new Map<string, Row[]>();
  for (const r of rows) byLab.set(r.lab, [...(byLab.get(r.lab) ?? []), r]);
  for (const [lab, list] of byLab) {
    const bad = list.filter((r) => r.error);
    if (bad.length >= 2 && bad.length / list.length >= 0.3) out.push({ lab, failed: bad.length, of: list.length, first: String(bad[0].error).slice(0, 200) });
  }
  return out;
}

export type Outcome = {
  drops: { row: Row; reruns: Row[] }[];
  flaky: { row: Row; reruns: Row[] }[];
  recovered: string[];
  stillOpen: string[];
  harness: Harness[];
  // The eval couldn't run properly and hadn't said so since it last could.
  harnessNew: boolean;
};

/** Forgets open drops of cases since renamed or removed: they never run again, so would be "still failing" for good. */
export function forgetGone(state: State, exists: (key: string) => boolean): void {
  for (const key of Object.keys(state.open)) if (!exists(key)) delete state.open[key];
}

/** Folds a finished run into the state: history, drops told, drops recovered. */
export function settle(state: State, rows: Row[], reruns: Map<string, Row[]>, harness: Harness[], now: number): Outcome {
  const out: Outcome = { drops: [], flaky: [], recovered: [], stillOpen: [], harness, harnessNew: harness.length > 0 && !state.harnessOpen };
  if (!harness.length) delete state.harnessOpen;
  else state.harnessOpen ??= new Date(now).toISOString();
  for (const r of rows) {
    const again = reruns.get(r.key) ?? [];
    const reran = again.filter(graded).length >= 2;
    // This run's result for the case: the reruns' verdict when enough of
    // them ran, else its own.
    let failing: boolean;
    if (reran) failing = confirmed(again);
    else if (graded(r)) failing = !r.passed;
    else continue;
    if (reran) (failing ? out.drops : out.flaky).push({ row: r, reruns: again });
    // A no-model check fails the same way every time: no rerun needed.
    else if (failing && r.lab === 'none') out.drops.push({ row: r, reruns: [] });
    state.history[r.key] = [...(state.history[r.key] ?? []), !failing].slice(-HISTORY);
    if (state.open[r.key] && !failing) {
      delete state.open[r.key];
      out.recovered.push(r.key);
    }
  }
  // Told once: a drop already open isn't told again.
  out.drops = out.drops.filter((d) => !state.open[d.row.key]);
  for (const d of out.drops) state.open[d.row.key] = new Date(now).toISOString();
  out.stillOpen = Object.keys(state.open).filter((k) => !out.drops.some((d) => d.row.key === k));
  return out;
}

export function alert(o: Outcome): boolean {
  return o.drops.length > 0 || o.harnessNew;
}

export function summary(rows: Row[]): string {
  const lines: string[] = [];
  const groups = new Map<string, Row[]>();
  for (const r of rows) {
    const g = `${r.suite}${r.lab === 'none' ? '' : ` on ${r.lab}`}${r.arm ? ` (${r.arm})` : ''}`;
    groups.set(g, [...(groups.get(g) ?? []), r]);
  }
  for (const [g, list] of [...groups].sort()) {
    const ok = list.filter((r) => r.passed).length;
    const err = list.filter((r) => r.error).length;
    lines.push(`- ${g}: ${ok}/${list.length - err} passed${err ? `, ${err} couldn't run` : ''}`);
  }
  return lines.join('\n');
}

export function report(o: { stamp: string; dir: string; reasons: string[]; rows: Row[]; outcome: Outcome; models: string[] }): string {
  const { outcome } = o;
  const parts: string[] = [];
  parts.push(`Memory and rules eval ${o.stamp} (${o.reasons.join(', ')}), on ${o.models.join(', ')}:\n${summary(o.rows)}`);
  if (outcome.drops.length) {
    parts.push(
      `Confirmed drops (usually passed; failed again in ${RERUNS} reruns, or a no-model check failed):\n` +
        outcome.drops.map((d) => `- ${d.row.key}: ${d.row.why}${d.reruns.length ? ` | reruns: ${d.reruns.map((r) => (r.error ? 'error' : r.passed ? 'pass' : 'fail')).join(', ')}` : ''}`).join('\n'),
    );
  }
  if (outcome.harness.length) parts.push(`The eval couldn't run properly${outcome.harnessNew ? '' : ' (again; said already)'}, so what it was due for is tried again tomorrow night:\n${outcome.harness.map((h) => `- ${h.lab}${h.of ? ` (${h.failed} of ${h.of} cases)` : ''}: ${h.first}`).join('\n')}`);
  if (outcome.flaky.length) parts.push(`Failed once, then passed on rerun (not a drop): ${outcome.flaky.map((f) => f.row.key).join(', ')}`);
  if (outcome.recovered.length) parts.push(`Passing again: ${outcome.recovered.join(', ')}`);
  if (outcome.stillOpen.length) parts.push(`Still failing since an earlier report: ${outcome.stillOpen.join(', ')}`);
  parts.push(`Every answer, judge verdict and file the Dreamer wrote: ${path.join(o.dir, 'results.json')}`);
  return parts.join('\n\n');
}

export function loadState(dir = stateDir()): State | undefined {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')) as State;
    return { ...s, history: s.history ?? {}, open: s.open ?? {} };
  } catch {
    return undefined;
  }
}

export function saveState(state: State, dir = stateDir()): void {
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.state-${process.pid}.json`);
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, path.join(dir, 'state.json'));
}
