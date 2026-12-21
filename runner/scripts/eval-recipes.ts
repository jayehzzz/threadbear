// On-demand eval runner for habit recipes (never run by check.sh or tb land).
// Usage:
//   npm run eval:recipes
//   npm run eval:recipes -- show-a-few-options
//   npm run eval:recipes -- show-a-few-options --case gpui-canvas-reframer
//   npm run eval:recipes -- --provider gemini|claude|codex|opencode --model <id>
import { execFile, type ExecFileOptions } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BUILTIN_RECIPES_DIR, readRecipes } from '../src/recipes.ts';
import {
  buildEvalPrompt,
  buildJudgePrompt,
  checkDeterministic,
  parseJudgeVerdict,
  readRecipeEvals,
  type RecipeEvalCase,
} from '../src/recipe-evals.ts';

function execFileAsync(file: string, args: string[], options: ExecFileOptions): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, options, (err, stdout, stderr) => {
      if (err) reject(err);
      else resolve({ stdout: String(stdout), stderr: String(stderr) });
    });
    child.stdin?.end();
  });
}

type Provider = 'gemini' | 'claude' | 'codex' | 'opencode';

type Args = {
  recipeId?: string;
  caseId?: string;
  provider: Provider;
  model?: string;
  concurrency: number;
  verbose: boolean;
};

function parseArgs(argv: string[]): Args {
  const args: Args = { provider: defaultProvider(), concurrency: 4, verbose: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--provider' && argv[i + 1]) args.provider = argv[++i] as Provider;
    else if (a === '--model' && argv[i + 1]) args.model = argv[++i];
    else if (a === '--case' && argv[i + 1]) args.caseId = argv[++i];
    else if (a === '--concurrency' && argv[i + 1]) args.concurrency = Math.max(1, Number(argv[++i]) || 1);
    else if (a === '--verbose' || a === '-v') args.verbose = true;
    else if (a === '--help' || a === '-h') {
      console.log('Usage: npm run eval:recipes -- [recipe-id] [--case <id>] [--provider gemini|claude|codex|opencode] [--model <id>] [--concurrency N] [--verbose]');
      process.exit(0);
    } else if (!a.startsWith('-')) {
      args.recipeId = a;
    }
  }
  return args;
}

function geminiKey(): string | undefined {
  if (process.env.GOOGLE_GENERATIVE_AI_API_KEY) return process.env.GOOGLE_GENERATIVE_AI_API_KEY.trim();
  if (process.env.GEMINI_API_KEY) return process.env.GEMINI_API_KEY.trim();
  const keyFile = path.join(os.homedir(), '.config', 'gemini', 'api-key');
  if (fs.existsSync(keyFile)) return fs.readFileSync(keyFile, 'utf8').trim() || undefined;
  return undefined;
}

function defaultProvider(): Provider {
  if (geminiKey()) return 'gemini';
  return 'claude';
}

function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(CLAUDE|ANTHROPIC)/.test(k)) continue;
    env[k] = v;
  }
  return env;
}

async function runGemini(prompt: string, model: string): Promise<string> {
  const key = geminiKey();
  if (!key) throw new Error('No Gemini API key found (set GOOGLE_GENERATIVE_AI_API_KEY or ~/.config/gemini/api-key)');
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.2 },
    }),
  });
  if (!res.ok) throw new Error(`Gemini HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const data = (await res.json()) as { candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] } }[] };
  const parts = data.candidates?.[0]?.content?.parts ?? [];
  return parts.filter((p) => !p.thought && typeof p.text === 'string').map((p) => p.text).join('').trim();
}

async function runClaude(prompt: string, model: string): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-recipe-eval-'));
  try {
    const { stdout } = await execFileAsync(
      'claude',
      ['-p', '--model', model, '--setting-sources', '', '--system-prompt', 'You are a helpful, concise software engineering assistant.', '--tools', '', '--strict-mcp-config', '--no-session-persistence', prompt],
      { cwd: dir, env: cleanEnv(), timeout: 180_000, maxBuffer: 4 * 1024 * 1024 },
    );
    return stdout.trim();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function runCodex(prompt: string, model: string): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-recipe-eval-'));
  const out = path.join(dir, 'out.md');
  try {
    await execFileAsync(
      'codex',
      ['exec', '--ignore-user-config', '--disable', 'apps', '--disable', 'plugins', '-m', model, '-s', 'read-only', '--skip-git-repo-check', '-C', dir, '-o', out, prompt],
      { cwd: dir, timeout: 180_000, maxBuffer: 4 * 1024 * 1024 },
    );
    return fs.existsSync(out) ? fs.readFileSync(out, 'utf8').trim() : '';
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function runOpencode(prompt: string, model: string): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-recipe-eval-'));
  const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-recipe-eval-cfg-'));
  const bin = process.env.OPENCODE_BIN || path.join(os.homedir(), '.opencode', 'bin', 'opencode');
  try {
    const { stdout } = await execFileAsync(
      bin,
      ['run', '--standalone', '-m', model, prompt],
      {
        cwd: dir,
        env: {
          ...cleanEnv(),
          OPENCODE_PURE: '1',
          OPENCODE_DISABLE_PROJECT_CONFIG: '1',
          OPENCODE_CONFIG_PROJECT_DISABLE: '1',
          OPENCODE_CONFIG_DIR: cfgDir,
          OPENCODE_CONFIG: '',
          OPENCODE_DISABLE_CLAUDE_CODE: '1',
          OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission: { '*': 'deny' }, mcp: {}, plugins: ['-*', 'opencode.*'] }),
        },
        timeout: 180_000,
        maxBuffer: 4 * 1024 * 1024,
      },
    );
    return stdout.trim();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(cfgDir, { recursive: true, force: true });
  }
}

function defaultModel(provider: Provider): string {
  switch (provider) {
    case 'gemini': return 'gemini-4-neon';
    case 'claude': return 'sonnet';
    case 'codex': return 'gpt-6.1-sol';
    case 'opencode': return 'google/gemini-4-neon';
  }
}

async function complete(provider: Provider, model: string, prompt: string): Promise<string> {
  switch (provider) {
    case 'gemini': return runGemini(prompt, model);
    case 'claude': return runClaude(prompt, model);
    case 'codex': return runCodex(prompt, model);
    case 'opencode': return runOpencode(prompt, model);
  }
}

type CaseResult = {
  recipeId: string;
  c: RecipeEvalCase;
  pass: boolean;
  reason: string;
  answer: string;
  ms: number;
};

async function runCase(recipeId: string, habit: string, c: RecipeEvalCase, provider: Provider, model: string): Promise<CaseResult> {
  const t0 = Date.now();
  const answer = await complete(provider, model, buildEvalPrompt(habit, c));
  const det = checkDeterministic(c, answer);
  if (!det.ok) {
    return { recipeId, c, pass: false, reason: `deterministic: ${det.reason}`, answer, ms: Date.now() - t0 };
  }
  const judgeRaw = await complete(provider, model, buildJudgePrompt(c, answer));
  const verdict = parseJudgeVerdict(judgeRaw);
  return { recipeId, c, pass: verdict.pass, reason: verdict.reason, answer, ms: Date.now() - t0 };
}

async function runPool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await fn(items[idx]);
    }
  });
  await Promise.all(workers);
  return results;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const model = args.model ?? defaultModel(args.provider);
  const recipes = new Map(readRecipes(BUILTIN_RECIPES_DIR, undefined).map((r) => [r.id, r]));
  const suites = readRecipeEvals(BUILTIN_RECIPES_DIR).filter((s) => !args.recipeId || s.id === args.recipeId);
  if (!suites.length) {
    console.error(args.recipeId ? `No evals.json found for recipe "${args.recipeId}".` : 'No recipe evals.json files found.');
    process.exit(1);
  }

  const jobs: { recipeId: string; habit: string; c: RecipeEvalCase }[] = [];
  for (const s of suites) {
    const recipe = recipes.get(s.id);
    if (!recipe?.habit) throw new Error(`${s.file}: recipe "${s.id}" has no ## Habit section`);
    for (const c of s.suite.cases) {
      if (args.caseId && c.id !== args.caseId) continue;
      jobs.push({ recipeId: s.id, habit: recipe.habit, c });
    }
  }
  if (!jobs.length) {
    console.error(`No matching eval cases for --case "${args.caseId}".`);
    process.exit(1);
  }

  console.log(`Running ${jobs.length} recipe eval case(s) via ${args.provider} (${model})...`);
  const results = await runPool(jobs, args.concurrency, (j) => runCase(j.recipeId, j.habit, j.c, args.provider, model));

  let failed = 0;
  for (const r of results) {
    const mark = r.pass ? 'PASS' : 'FAIL';
    if (!r.pass) failed++;
    console.log(`[${mark}] ${r.recipeId}/${r.c.id} (${(r.ms / 1000).toFixed(1)}s) - ${r.reason}`);
    if (args.verbose || !r.pass) {
      console.log('--- answer ---');
      console.log(r.answer);
      console.log('--------------');
    }
  }
  console.log(`\nSummary: ${results.length - failed}/${results.length} passed.`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
