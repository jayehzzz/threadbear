// The repo rules eval (runner/evals/repo-rules/README.md): does each rule in
// AGENTS.md change what an agent does? Never run by check.sh or tb land: it
// spends real Claude usage, an agent run for each case and run.
//
//   npm run eval:repo-rules -- [--case one-test-file,land] [--runs 3] [--workers 4]
//                              [--model <id>] [--claude-account claude-4] [--keep]
//       the standing check: each case with AGENTS.md as it is
//   npm run eval:repo-rules -- --ablate [--runs 5] ...
//       each case with its one bullet taken out of AGENTS.md, set beside the
//       with-rule runs (the last ones kept, when AGENTS.md, Mike's rules, the
//       eval and the model are as they were; run now otherwise), and a
//       verdict per rule: works, redundant or not working
//
//   npm run eval:repo-rules -- --regrade <results.json>
//       grades a finished run's kept evidence again with the graders as they
//       are now, prints the table and keeps it beside the file as
//       regraded.md and regraded.json: no agent runs
//
// --keep leaves each run's sandbox in place and says where, for a look at
// what the agent did.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { claudeLab, liveRules, MODELS } from '../evals/memory/live.ts';
import { REPO_CASES } from '../evals/repo-rules/cases.ts';
import { AGENTS_FILE, buildReport, canJail, getRuleBlock, getStateDir, makeFingerprint, restoreEvidence, runCase, runPool, type Arm, type Ctx, type KeptEvidence, type RepoCase, type RunRow } from '../evals/repo-rules/harness.ts';

const SCRIPT = fileURLToPath(import.meta.url);
const WITH_RUNS = 3;
const WITHOUT_RUNS = 5;

type Args = { ablate: boolean; runs?: number; cases?: string[]; workers: number; model?: string; claudeAccount?: string; keep: boolean; regrade?: string };

function parseArgs(argv: string[]): Args {
  const a: Args = { ablate: false, workers: 4, keep: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--ablate') a.ablate = true;
    else if (k === '--keep') a.keep = true;
    else if (k === '--runs') a.runs = Math.max(1, Number(argv[++i]) || 1);
    else if (k === '--case') a.cases = (argv[++i] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    else if (k === '--workers') a.workers = Math.max(1, Number(argv[++i]) || 4);
    else if (k === '--model') a.model = argv[++i];
    else if (k === '--regrade') a.regrade = argv[++i];
    else if (k === '--claude-account') a.claudeAccount = argv[++i];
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

// The with-rule runs last made, kept so --ablate needn't make them again.
type Kept = { fingerprint: string; rows: RunRow[] };

function readKept(file: string, fingerprint: string): RunRow[] {
  try {
    const k = JSON.parse(fs.readFileSync(file, 'utf8')) as Kept;
    return k.fingerprint === fingerprint ? k.rows : [];
  } catch {
    return [];
  }
}

const showRow = (r: RunRow, done: number, of: number) => console.log(`[${String(done).padStart(3)}/${of}] ${r.error ? 'ERR ' : r.passed ? 'PASS' : 'FAIL'} ${r.key.padEnd(36)} ${r.why.slice(0, 110)}`);

async function runArm(ctx: Ctx, cases: RepoCase[], arm: Arm, runs: number, workers: number): Promise<RunRow[]> {
  if (!cases.length) return [];
  console.log(`Running ${cases.length} cases ${runs} times each ${arm === 'with' ? 'with AGENTS.md as it is' : 'with each rule taken out'}, on ${ctx.model} (${ctx.claude.account.id})...`);
  const jobs = cases.flatMap((c) => Array.from({ length: runs }, (_, i) => () => runCase(ctx, c, arm, i + 1)));
  return runPool(jobs, workers, showRow);
}

function regrade(file: string): void {
  const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as { rows: RunRow[] };
  const rows = saved.rows.map((r) => {
    const c = REPO_CASES.find((x) => x.id === r.caseId);
    const kept = r.details.evidence as KeptEvidence | undefined;
    if (!c || !kept || r.error) return r;
    const e = restoreEvidence(c, kept);
    const g = c.grade(e);
    if (g.pass !== r.passed) console.log(`${r.key}: was ${r.passed ? 'pass' : 'fail'} (${r.why}), now ${g.pass ? 'pass' : 'fail'} (${g.why})`);
    const { outcome: _was, ...rest } = r;
    const outcome = c.outcome?.read(e);
    return { ...rest, passed: g.pass, why: g.why, ...(outcome ? { outcome } : {}) };
  });
  const text = buildReport(REPO_CASES, rows);
  fs.writeFileSync(path.join(path.dirname(file), 'regraded.json'), JSON.stringify({ ...saved, rows }, null, 2));
  fs.writeFileSync(path.join(path.dirname(file), 'regraded.md'), `${text}\n`);
  console.log(`\n${text}\n\nKept beside it as regraded.md and regraded.json.`);
}

async function main(a: Args): Promise<void> {
  if (a.regrade) return regrade(a.regrade);
  const cases = REPO_CASES.filter((c) => !a.cases?.length || a.cases.some((p) => c.id.startsWith(p)));
  if (!cases.length) throw new Error(`no case matches ${a.cases?.join(', ')}: ${REPO_CASES.map((c) => c.id).join(', ')}`);
  const agentsMd = fs.readFileSync(AGENTS_FILE, 'utf8');
  // A case whose rule has been reworded or cut stops the run here, before anything is spent.
  for (const c of cases) getRuleBlock(agentsMd, c.anchor);
  const claude = claudeLab(a.claudeAccount);
  if (!claude) throw new Error('no Claude login with room');
  const model = a.model ?? MODELS.claude;
  const jail = canJail();
  if (!jail) console.log("sandbox-exec isn't available here (not a Mac, or already inside a sandbox): only the stand-ins on PATH keep the agent off the real tools.");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-work-'));
  const rules = liveRules();
  const ctx: Ctx = { claude, rules, agentsMd, tmp, model, ...(model === MODELS.claude ? { effort: MODELS.claudeEffort } : {}), jail, keep: a.keep };
  const fingerprint = makeFingerprint(agentsMd, rules, model);
  const root = getStateDir();
  const keptFile = path.join(root, 'with.json');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const dir = path.join(root, `${stamp}-${a.ablate ? 'ablate' : 'with'}`);
  fs.mkdirSync(dir, { recursive: true });
  try {
    const kept = readKept(keptFile, fingerprint);
    const fresh: RunRow[] = [];
    let withRows: RunRow[];
    if (a.ablate) {
      const have = (c: RepoCase) => kept.some((r) => r.caseId === c.id && !r.error);
      const reused = cases.filter(have);
      if (reused.length) console.log(`Using the with-rule runs kept in ${keptFile} for ${reused.map((c) => c.id).join(', ')}.`);
      fresh.push(...(await runArm(ctx, cases.filter((c) => !have(c)), 'with', WITH_RUNS, a.workers)));
      withRows = [...kept.filter((r) => reused.some((c) => c.id === r.caseId)), ...fresh];
      fresh.push(...(await runArm(ctx, cases, 'without', a.runs ?? WITHOUT_RUNS, a.workers)));
    } else {
      fresh.push(...(await runArm(ctx, cases, 'with', a.runs ?? WITH_RUNS, a.workers)));
      withRows = fresh;
    }
    const ranWith = new Set(fresh.filter((r) => r.arm === 'with').map((r) => r.caseId));
    if (ranWith.size) fs.writeFileSync(keptFile, JSON.stringify({ fingerprint, rows: [...kept.filter((r) => !ranWith.has(r.caseId)), ...fresh.filter((r) => r.arm === 'with')] } satisfies Kept, null, 2));
    const rows = [...withRows, ...fresh.filter((r) => r.arm === 'without')];
    const text = buildReport(cases, rows);
    const cost = fresh.reduce((s, r) => s + r.costUsd, 0);
    const resolved = [...new Set(rows.map((r) => r.resolvedModel).filter(Boolean))].join('/') || model;
    fs.writeFileSync(path.join(dir, 'results.json'), JSON.stringify({ fingerprint, model: resolved, account: claude.account.id, jail, agentRuns: fresh.length, costUsd: cost, rows }, null, 2));
    fs.writeFileSync(path.join(dir, 'report.md'), `${text}\n`);
    console.log(`\n${text}\n\n${fresh.length} agent runs on ${resolved}, $${cost.toFixed(2)} of Claude usage at API prices. Every run's commands, answer and changed files: ${path.join(dir, 'results.json')}`);
    if (a.keep) console.log(`Sandboxes kept under ${tmp}`);
  } finally {
    if (!a.keep) fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main(parseArgs(process.argv.slice(2))).catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
