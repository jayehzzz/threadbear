// Invoked by a Threadbear schedule from runner/. Only alerts go to stdout.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../../src/config.ts';
import { listComparisons } from './compare.ts';
import { planWatch, runWatchStep, startWatch } from './watch.ts';

const runner = fileURLToPath(new URL('../../', import.meta.url));
const root = process.argv[2];
if (!root || !path.isAbsolute(root)) throw new Error('Pass an absolute folder for private recipe scores');
fs.mkdirSync(root, { recursive: true, mode: 0o700 });
const stateFile = path.join(root, 'state.json');
const backup = path.join(root, 'last-good.json');
const report = path.join(root, 'history.md');
const options = { cwd: runner, encoding: 'utf8', stdio: 'pipe' } as const;

// A busy runner can take a while to answer; one slow reply shouldn't skip the whole check.
function tb(...args: string[]): string {
  for (let attempt = 1; ; attempt++) {
    try {
      return execFileSync(process.execPath, ['bin/tb', ...args], { ...options, timeout: 40_000 });
    } catch (error) {
      if (attempt >= 2 || (error as NodeJS.ErrnoException).code !== 'ETIMEDOUT') throw error;
    }
  }
}

function writeAtomic(file: string, text: string) {
  const temp = file + '.' + process.pid;
  fs.writeFileSync(temp, text, { mode: 0o600 });
  fs.renameSync(temp, file);
}

function check() {
  const old = fs.existsSync(stateFile) ? fs.readFileSync(stateFile, 'utf8') : '';
  const catalog: { models: { model: string; effortLevels?: string[] }[] } = JSON.parse(
    tb('accounts', 'codex-main', '--json'));
  const models = [...new Set(catalog.models.filter(m => !m.effortLevels?.length || m.effortLevels.includes('low')).map(m => m.model))];
  let state: ReturnType<typeof startWatch>;
  try {
    state = !old && !fs.existsSync(backup) ? startWatch(models, 'gpt-6-luna') : JSON.parse(old);
    if (!Array.isArray(state.history) || !state.history.every(s => s?.recipe && s.model && s.prompt && s.questions
      && [s.on, s.off, s.controls, s.total].every(Number.isSafeInteger))
      || !Array.isArray(state.known) || !Array.isArray(state.pending) || !state.anchor || !state.retries) {
      throw new Error('Invalid recipe check state');
    }
  } catch (error) {
    if (!fs.existsSync(backup)) throw error;
    state = JSON.parse(fs.readFileSync(backup, 'utf8'));
  }
  const suites = listComparisons();
  const now = new Date();
  const month = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0');
  const job = planWatch(state, suites, models, month);
  let alert = '';
  const before = state.history.length;
  if (job) {
    const suite = suites.find(s => s.id === job.recipe)!;
    alert = runWatchStep(root, state, job, suite, (round, file) => {
      const cfg = loadConfig(process.env, { readOnly: true });
      const status: { clis: { provider: string; path: string }[] } = JSON.parse(
        tb('rpc', 'clis.list', '{}'));
      const binary = status.clis.find(c => c.provider === 'codex')?.path;
      if (!binary) throw new Error('No Codex CLI reported by the runner');
      const env = { ...process.env, CODEX_HOME: cfg.codexMainDir, THREADBEAR_CODEX_PATH: binary };
      execFileSync('bash', ['evals/recipes/clean.sh', '--model', job.model, '--from', String(round), '--out', file, job.recipe],
        { ...options, env });
    });
  }
  if (before !== state.history.length || !fs.existsSync(report)) {
    const lines = ['# Recipe scores', '', 'Three rounds per row. Open a recipe to see the paired answers. Controls count correct decisions when a rule should stay quiet or respect a limit.', '',
      '| Date (UTC) | Recipe | Model | Without | With | Controls correct |', '|---|---|---|---|---|---|'];
    for (const r of state.history.toReversed()) {
      lines.push(`| ${r.finished?.slice(0, 10) ?? r.month} | [${r.recipe}](./${r.evidence}/) | ${r.model} | ${r.off}/${r.total} | ${r.on}/${r.total} | ${r.controls} |`);
    }
    writeAtomic(report, lines.join('\n') + '\n');
  }
  const updated = JSON.stringify(state, null, 2);
  if (old !== updated || !fs.existsSync(backup)) {
    writeAtomic(backup, updated);
    writeAtomic(stateFile, updated);
  }
  if (alert) console.log(alert + '\nHistory: ' + report);
}

// A picker outage or a retired reference model should only wake one thread.
const problem = path.join(root, 'unavailable.txt');
try {
  check();
  fs.rmSync(problem, { force: true });
} catch (error) {
  if (!fs.existsSync(problem)) {
    writeAtomic(problem, (error as Error).message.slice(0, 500));
    console.log('Recipe checks could not run. See ' + problem);
  }
}
