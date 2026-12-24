// The memory and rules eval (runner/evals/memory/README.md). Never run by
// check.sh or tb land: it spends real Claude and Codex usage.
//
//   npm run eval:memory -- [--suite recall,rules] [--lab claude,codex] [--case C01,R03]
//                          [--baseline] [--workers 4] [--claude-account claude-4]
//       run now and print how it went; leaves the scheduled runs' record alone
//   npm run eval:memory -- --auto [--force]
//       what the schedule's background run does: run what's due (everything
//       with --force), rerun what dropped, keep the record, write a report
//   npm run eval:memory -- --check
//       for the schedule's check (seconds): prints a finished run's report
//       once if it found a confirmed drop or couldn't run, else starts a run
//       in the background when one is due, and prints nothing
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HAIKU, OPUS } from '../src/models/index.ts';
import { alert, codeHash, decide, forgetGone, harnessProblems, loadState, report, RETRY_MS, rulesHash, RERUNS, saveState, settle, stateDir, summary, suspects, type Fingerprint, type Plan, type State } from '../evals/memory/auto.ts';
import { claudeLab, codexLab, liveRules, MODELS } from '../evals/memory/live.ts';
import { caseExists, contractRows, jobs, runAll, SUITES, tmpRoot, type Ctx, type Job, type Pick, type Row, type Suite } from '../evals/memory/suites.ts';

const SCRIPT = fileURLToPath(import.meta.url);
const RUNNER = path.resolve(path.dirname(SCRIPT), '..');

type Args = { mode: 'manual' | 'auto' | 'check'; force: boolean; suites?: Suite[]; labs?: ('claude' | 'codex')[]; cases?: string[]; baseline: boolean; workers: number; claudeAccount?: string; dir?: string };

function parseArgs(argv: string[]): Args {
  const a: Args = { mode: 'manual', force: false, baseline: false, workers: 4 };
  const list = (v?: string) => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--auto') a.mode = 'auto';
    else if (k === '--check') a.mode = 'check';
    else if (k === '--force') a.force = true;
    else if (k === '--baseline') a.baseline = true;
    else if (k === '--suite') a.suites = list(argv[++i]).filter((s): s is Suite => (SUITES as string[]).includes(s));
    else if (k === '--lab') a.labs = list(argv[++i]).filter((s): s is 'claude' | 'codex' => s === 'claude' || s === 'codex');
    else if (k === '--case') a.cases = list(argv[++i]);
    else if (k === '--workers') a.workers = Math.max(1, Number(argv[++i]) || 4);
    else if (k === '--claude-account') a.claudeAccount = argv[++i];
    else if (k === '--dir') a.dir = argv[++i];
    else if (k === '--help' || k === '-h') {
      console.log(fs.readFileSync(SCRIPT, 'utf8').split('\nimport ')[0]);
      process.exit(0);
    } else {
      console.error(`unknown argument: ${k}`);
      process.exit(2);
    }
  }
  return a;
}

const stamp = () => new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);

function fingerprint(): Fingerprint {
  const codex = codexLab();
  const models = JSON.stringify({ claude: MODELS.claude, opus: OPUS, dreamer: HAIKU, judge: MODELS.judge, codex: codex ? `${codex.model} ${codex.effort ?? ''}`.trim() : null });
  return { rules: rulesHash(liveRules()), code: codeHash(), models };
}

function ctxFor(a: Args, tmp: string): { ctx: Ctx; missing: string[] } {
  const wantCodex = !a.labs || a.labs.includes('codex');
  const claude = claudeLab(a.claudeAccount);
  const codex = wantCodex ? codexLab() : undefined;
  // The judge and the Dreamer are Claude, so a Codex-only run still needs a Claude login.
  const missing = [...(claude ? [] : ['claude']), ...(wantCodex && !codex ? ['codex'] : [])];
  return { ctx: { ...(claude ? { claude } : {}), ...(codex ? { codex } : {}), rules: liveRules(), tmp }, missing };
}

function labsFor(a: Args, ctx: Ctx): ('claude' | 'codex')[] {
  const want = a.labs ?? ['claude', 'codex'];
  return want.filter((l) => (l === 'claude' ? !!ctx.claude : !!ctx.codex));
}

const line = (r: Row, done: number, of: number) =>
  console.log(`[${String(done).padStart(3)}/${of}] ${r.error ? 'ERR ' : r.passed ? 'PASS' : 'FAIL'} ${r.key.padEnd(52)} ${r.why.slice(0, 100)}`);

async function runPick(ctx: Ctx, pick: Pick, workers: number): Promise<{ rows: Row[]; all: Map<string, Job> }> {
  const list = jobs(ctx, pick);
  const all = new Map(list.map((j) => [j.key, j]));
  console.log(`Running ${list.length} cases (${pick.suites.join(', ')}) on ${pick.labs.join(', ') || 'no lab'}${pick.baseline ? ', with the no-vault baseline' : ''}...`);
  const rows = await runAll(list, workers, line);
  if (pick.suites.includes('contract')) rows.push(...contractRows(ctx.tmp));
  return { rows, all };
}

function modelsLine(ctx: Ctx, rows: Row[]): string[] {
  const resolved = [...new Set(rows.filter((r) => r.lab === 'claude' && r.suite !== 'dreamer' && r.suite !== 'poison').map((r) => r.resolvedModel).filter(Boolean))];
  return [
    ...(ctx.claude ? [`Claude ${resolved.join('/') || MODELS.claude} on ${ctx.claude.account.id}`] : []),
    ...(ctx.codex ? [`Codex ${ctx.codex.model}${ctx.codex.effort ? ` ${ctx.codex.effort}` : ''}`] : []),
    `Dreamer ${MODELS.dreamer}`,
    `judge ${MODELS.judge}`,
  ];
}

async function manual(a: Args): Promise<void> {
  const tmp = tmpRoot();
  try {
    const { ctx, missing } = ctxFor(a, tmp);
    if (missing.length) console.log(`Not available: ${missing.join(', ')}`);
    const pick: Pick = { suites: a.suites ?? SUITES, labs: labsFor(a, ctx), baseline: a.baseline, ...(a.cases ? { cases: a.cases } : {}) };
    const { rows } = await runPick(ctx, pick, a.workers);
    const dir = path.join(stateDir(), `manual-${stamp()}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'results.json'), JSON.stringify({ pick, models: modelsLine(ctx, rows), rows }, null, 2));
    const cost = rows.reduce((s, r) => s + r.costUsd, 0);
    console.log(`\n${summary(rows)}\n\nClaude usage at API prices: $${cost.toFixed(2)}. Results: ${path.join(dir, 'results.json')}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function auto(a: Args): Promise<void> {
  const root = stateDir();
  const dir = a.dir ?? path.join(root, stamp());
  fs.mkdirSync(dir, { recursive: true });
  const prev = loadState(root);
  const state: State = prev ?? { history: {}, open: {} };
  const fp = fingerprint();
  const now = Date.now();
  const plan: Plan = a.force ? { due: true, reasons: ['asked for'], suites: SUITES, baseline: a.baseline || !prev, full: true } : decide(prev, fp, now);
  if (!plan.due) {
    console.log('Nothing has changed and the weekly run is not due.');
    return;
  }
  const tmp = tmpRoot();
  try {
    const { ctx, missing } = ctxFor(a, tmp);
    const pick: Pick = { suites: plan.suites, labs: labsFor(a, ctx), baseline: plan.baseline };
    const { rows, all } = await runPick(ctx, pick, a.workers);
    // Reruns for every case that usually passes and failed now.
    const sus = suspects(rows, state.history);
    const reruns = new Map<string, Row[]>();
    if (sus.length) {
      console.log(`\nRerunning ${sus.length} cases that usually pass ${RERUNS} times each...`);
      const again = sus.flatMap((r) => (all.has(r.key) ? Array.from({ length: RERUNS }, () => all.get(r.key) as Job) : []));
      for (const r of await runAll(again, a.workers, line)) reruns.set(r.key, [...(reruns.get(r.key) ?? []), r]);
    }
    const harness = harnessProblems(rows, missing);
    forgetGone(state, caseExists);
    const outcome = settle(state, rows, reruns, harness, now);
    state.lastRunAt = new Date(now).toISOString();
    if (harness.length) {
      // Half of it didn't run: what it was due for is still untested, so
      // keep the old fingerprint and try again tomorrow night.
      state.retryAfter = new Date(now + RETRY_MS).toISOString();
    } else {
      state.fingerprint = fp;
      if (plan.full) state.lastFullAt = state.lastRunAt;
      delete state.retryAfter;
    }
    const text = report({ stamp: path.basename(dir), dir, reasons: plan.reasons, rows, outcome, models: modelsLine(ctx, rows) });
    const cost = [...rows, ...[...reruns.values()].flat()].reduce((s, r) => s + r.costUsd, 0);
    fs.writeFileSync(path.join(dir, 'results.json'), JSON.stringify({ reasons: plan.reasons, pick, fingerprint: fp, alert: alert(outcome), costUsd: cost, rows, reruns: Object.fromEntries(reruns), outcome: { ...outcome, drops: outcome.drops.map((d) => d.row.key), flaky: outcome.flaky.map((f) => f.row.key) } }, null, 2));
    fs.writeFileSync(path.join(dir, 'report.md'), `${text}\n`);
    saveState(state, root);
    console.log(`\n${text}\n\nClaude usage at API prices: $${cost.toFixed(2)}.`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

type Running = { pid: number; dir: string; startedAt: string };

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

function check(a: Args): void {
  const root = stateDir();
  fs.mkdirSync(root, { recursive: true });
  const runningFile = path.join(root, '.running');
  let running: Running | undefined;
  try {
    running = JSON.parse(fs.readFileSync(runningFile, 'utf8')) as Running;
  } catch {
    running = undefined;
  }
  if (running && alive(running.pid)) return;
  if (running) {
    fs.rmSync(runningFile, { force: true });
    if (!fs.existsSync(path.join(running.dir, 'results.json'))) {
      fs.writeFileSync(path.join(running.dir, '.reported'), '');
      let tail = '';
      try {
        tail = fs.readFileSync(path.join(running.dir, 'run.log'), 'utf8').split('\n').slice(-20).join('\n');
      } catch {
        // no log
      }
      console.log(`The memory and rules eval started at ${running.startedAt} stopped without finishing. The end of its log (${path.join(running.dir, 'run.log')}):\n${tail}`);
      return;
    }
  }
  // A finished run not reported yet: its report, only when it has something for Mike.
  const runs = fs.readdirSync(root).filter((n) => /^\d{4}-/.test(n)).sort();
  for (const n of runs) {
    const d = path.join(root, n);
    if (fs.existsSync(path.join(d, '.reported')) || !fs.existsSync(path.join(d, 'results.json'))) continue;
    fs.writeFileSync(path.join(d, '.reported'), '');
    try {
      if ((JSON.parse(fs.readFileSync(path.join(d, 'results.json'), 'utf8')) as { alert?: boolean }).alert) {
        console.log(fs.readFileSync(path.join(d, 'report.md'), 'utf8').trim());
        return;
      }
    } catch (e) {
      console.log(`Couldn't read the memory eval's results in ${d}: ${(e as Error).message}`);
      return;
    }
  }
  const plan = decide(loadState(root), fingerprint(), Date.now());
  if (!plan.due) return;
  const dir = path.join(root, stamp());
  fs.mkdirSync(dir, { recursive: true });
  const log = fs.openSync(path.join(dir, 'run.log'), 'a');
  // At background priority, as everything long on the M5 runs (taskpolicy -b).
  const bg = fs.existsSync('/usr/sbin/taskpolicy');
  const args = [...(bg ? ['-b', process.execPath] : []), SCRIPT, '--auto', '--dir', dir, '--workers', String(a.workers), ...(a.claudeAccount ? ['--claude-account', a.claudeAccount] : [])];
  const child = spawn(bg ? '/usr/sbin/taskpolicy' : process.execPath, args, { cwd: RUNNER, detached: true, stdio: ['ignore', log, log] });
  child.unref();
  if (child.pid === undefined) {
    console.log(`The memory and rules eval was due (${plan.reasons.join(', ')}) but couldn't start; see ${path.join(dir, 'run.log')}.`);
    return;
  }
  fs.writeFileSync(runningFile, JSON.stringify({ pid: child.pid, dir, startedAt: new Date().toISOString() } satisfies Running));
}

const a = parseArgs(process.argv.slice(2));
if (a.mode === 'check') check(a);
else {
  const done = a.mode === 'auto' ? auto(a) : manual(a);
  done
    .catch((e) => {
      console.error(e);
      process.exitCode = 1;
    })
    .finally(() => {
      if (a.mode === 'auto') {
        const runningFile = path.join(stateDir(), '.running');
        try {
          const r = JSON.parse(fs.readFileSync(runningFile, 'utf8')) as Running;
          if (r.pid === process.pid || !alive(r.pid)) fs.rmSync(runningFile, { force: true });
        } catch {
          // none
        }
      }
    });
}
