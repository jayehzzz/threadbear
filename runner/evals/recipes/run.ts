import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { codexAsker } from '../../src/models/codex-oneshot.ts';
import { buildTrial, countChanges, listComparisons, scoreTrial } from './compare.ts';
import type { Comparison } from './cases.ts';

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  runs: { type: 'string', default: '1' }, model: { type: 'string', default: 'gpt-6-luna' },
  from: { type: 'string', default: '1' }, out: { type: 'string' }, list: { type: 'boolean' },
} });
const runs = Number(values.runs);
const start = Number(values.from);
if (!Number.isSafeInteger(start) || start < 1 || !Number.isSafeInteger(start + runs)) throw new Error('Invalid round range');
if (!Number.isSafeInteger(runs) || runs < 1) throw new Error('Use a positive integer for --runs');
const all = listComparisons();
for (const id of positionals) if (!all.some(s => s.id === id)) throw new Error('Unknown recipe: ' + id);
const suites = all.filter(s => !positionals.length || positionals.includes(s.id));
if (values.list) {
  for (const s of suites) console.log(s.id, s.cases.length, s.draft ? 'draft' : 'built-in');
  process.exit(0);
}
const configDir = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
for (const name of ['AGENTS.md', 'AGENTS.override.md']) {
  if (fs.existsSync(path.join(configDir, name))) throw new Error('Use a Codex environment without personal ' + name + ' to avoid biasing both arms.');
}
const ask = codexAsker({ codexBinary: () => process.env.THREADBEAR_CODEX_PATH || 'codex' });
const account = { id: 'eval', title: 'Eval', provider: 'codex' as const, configDir };
const output = values.out ?? path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'recipe-comparison-')), 'pairs.jsonl');
fs.writeFileSync(output, '', { flag: 'wx', mode: 0o600 });
console.log('Paired decisions via Codex', values.model, 'Evidence:', output);

async function runTrial(s: Comparison, enabled: boolean) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'recipe-trial-'));
  try {
    const reply = await ask({ account, cwd, model: values.model, timeoutMs: 90000, ...buildTrial(s, enabled) });
    if (!reply.ok) throw new Error(reply.message);
    return { results: scoreTrial(s, reply.text), text: reply.text, inputTokens: reply.inputTokens, outputTokens: reply.outputTokens };
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

const totals = new Map<string, ReturnType<typeof countChanges> & { controlLosses: number }>();
for (let round = start; round < start + runs; round++) {
  for (const suite of suites) {
    // Alternate order and rotate the same cases for both arms of a pair.
    const offset = (round - 1) % suite.cases.length;
    const s = { ...suite, cases: [...suite.cases.slice(offset), ...suite.cases.slice(0, offset)] };
    const onFirst = (round + all.indexOf(suite)) % 2 === 0;
    try {
      const first = await runTrial(s, onFirst);
      const second = await runTrial(s, !onFirst);
      const [off, on] = onFirst ? [second, first] : [first, second];
      const changes = countChanges(off.results, on.results);
      fs.appendFileSync(output, JSON.stringify({ model: values.model, round, suite: s, onFirst, off, on, changes }) + '\n');
      const sum = totals.get(s.id) ?? { wins: 0, losses: 0, bothPass: 0, bothFail: 0, controlLosses: 0 };
      sum.controlLosses += countChanges(off.results.filter(c => c.control), on.results.filter(c => c.control)).losses;
      for (const key of ['wins', 'losses', 'bothPass', 'bothFail'] as const) sum[key] += changes[key];
      totals.set(s.id, sum);
      console.log(round, s.id, changes);
    } catch (error) {
      console.error(round, s.id, 'Incomplete pair:', (error as Error).message);
      process.exitCode = 1;
    }
  }
}

console.log('Wins = only with instructions. Losses = only without. Incomplete pairs excluded.');
console.table(Object.fromEntries(totals));
