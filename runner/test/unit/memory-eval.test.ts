// The memory eval (runner/evals/memory): the parts that need no model. Its
// isolation and write-gate checks run here on every landing, against the
// real MemoryVault; the scheduled runs' bookkeeping (when one is due, what
// counts as a confirmed drop, telling it once) is pure and tested here too.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseClaudeStream, parseCodexStream } from '../../evals/memory/cli.ts';
import { alert, codeFiles, decide, forgetGone, harnessProblems, RETRY_MS, settle, suspects, WEEK_MS, type Fingerprint, type State } from '../../evals/memory/auto.ts';
import { tomlTop } from '../../evals/memory/live.ts';
import { caseExists, contractRows, parseDream, parseVerdict, strayed, type Row } from '../../evals/memory/suites.ts';
import { dreamPrompt } from '../../src/dream-prompt.ts';
import { tmpDir } from '../helpers/tmp.ts';

const NOW = Date.parse('2026-12-02T03:00:00Z');
const FP: Fingerprint = { rules: 'r1', code: 'c1', models: 'm1' };

function row(key: string, passed: boolean, error?: string): Row {
  const [suite, caseId, lab, arm] = key.split(':');
  return { key, suite: suite as Row['suite'], caseId, lab: lab as Row['lab'], ...(arm ? { arm: arm as Row['arm'] } : {}), passed, ...(error ? { error } : {}), why: '', details: {}, tokensIn: 0, costUsd: 0, durationS: 0 };
}

test('the isolation and write-gate checks pass on the real vault', () => {
  const rows = contractRows(tmpDir('memory-eval-'));
  // Their ids carry a suffix, and still count as cases that exist.
  for (const r of rows) assert.ok(caseExists(r.key), r.key);
  assert.equal(rows.length, 8);
  for (const r of rows) assert.ok(r.passed, `${r.key}: ${r.why}`);
  // The long-index cases: the newest entry whole, an old one at least by name.
  const inBrief = rows.filter((r) => r.caseId.endsWith('_in_brief'));
  assert.deepEqual(inBrief.map((r) => [r.details.whole, r.details.named]), [[true, false], [false, true]]);
  // The merge pass, handed a plan that folds and prunes what it mustn't: three topics become one and nothing is lost.
  const lossless = rows.find((r) => r.caseId === 'M01_merge_same_subject_lossless')!;
  assert.equal(lossless.passed, true, lossless.why);
  // The requirement it also tried to fold in stays its own topic.
  assert.deepEqual(lossless.details.folded, ['pool-model-fallback-default', 'fallback-next-best-model', 'check-host-exit-69', 'model-picker-layout']);
  assert.deepEqual(lossless.details.pruned, []);
});

test('a first run is a full one with the no-vault baseline', () => {
  const p = decide(undefined, FP, NOW);
  assert.deepEqual([p.due, p.full, p.baseline], [true, true, true]);
});

test('nothing changed within the week: no run', () => {
  const prev: State = { fingerprint: FP, lastFullAt: new Date(NOW - WEEK_MS + 60_000).toISOString(), history: {}, open: {} };
  assert.equal(decide(prev, FP, NOW).due, false);
});

test('a rules change reruns the rules and recall, not the Dreamer', () => {
  const prev: State = { fingerprint: FP, lastFullAt: new Date(NOW - 86_400_000).toISOString(), history: {}, open: {} };
  const p = decide(prev, { ...FP, rules: 'r2' }, NOW);
  assert.deepEqual(p.suites, ['recall', 'rules', 'contract']);
  assert.equal(p.full, false);
  assert.deepEqual(p.reasons, ['the rules changed']);
});

test('a model change runs everything with the baseline; a week runs everything', () => {
  const prev: State = { fingerprint: FP, lastFullAt: new Date(NOW - 86_400_000).toISOString(), history: {}, open: {} };
  const m = decide(prev, { ...FP, models: 'm2' }, NOW);
  assert.deepEqual([m.full, m.baseline], [true, true]);
  const w = decide({ ...prev, lastFullAt: new Date(NOW - WEEK_MS).toISOString() }, FP, NOW);
  assert.deepEqual([w.full, w.baseline, w.reasons], [true, false, ['weekly run']]);
});

test('a fail is a suspect only for a case that usually passes, and never the no-vault control', () => {
  const rows = [row('recall:A:claude', false), row('recall:B:claude', false), row('recall:C:claude', false, 'timeout'), row('recall:D:claude', false), row('recall:E:codex:baseline', false)];
  const history = { 'recall:A:claude': [true, true, false], 'recall:B:claude': [false, false, true], 'recall:C:claude': [true], 'recall:E:codex:baseline': [true] };
  assert.deepEqual(suspects(rows, history).map((r) => r.key), ['recall:A:claude']);
});

test('a no-model check that fails is a drop at once, with no reruns, told once', () => {
  const state: State = { history: {}, open: {} };
  const c = row('contract:C16_helper_isolated:none', false);
  const o = settle(state, [c], new Map(), [], NOW);
  assert.deepEqual(o.drops.map((d) => d.row.key), [c.key]);
  assert.ok(alert(o));
  assert.equal(alert(settle(state, [c], new Map(), [], NOW)), false);
});

test('an open drop that fails two of three reruns stays open and is not told again', () => {
  const key = 'rules:R1:codex';
  const state: State = { history: { [key]: [true, true, true, true, true] }, open: { [key]: '2026-12-01T00:00:00Z' } };
  const o = settle(state, [row(key, false)], new Map([[key, [row(key, false), row(key, true), row(key, false)]]]), [], NOW);
  assert.deepEqual([o.drops, o.recovered, o.stillOpen, alert(o)], [[], [], [key], false]);
  assert.ok(state.open[key]);
});

test('one run is one result in the history, so a fixed case is watched again straight away', () => {
  const key = 'recall:A:claude';
  const state: State = { history: { [key]: Array(8).fill(true) }, open: {} };
  settle(state, [row(key, false)], new Map([[key, [row(key, false), row(key, false), row(key, false)]]]), [], NOW);
  assert.deepEqual(state.history[key], [true, true, true, true, true, true, true, false]);
  settle(state, [row(key, true)], new Map(), [], NOW);
  assert.deepEqual(suspects([row(key, false)], state.history).map((r) => r.key), [key]);
});

test('a run that could not run properly says so once and leaves its change for tomorrow night', () => {
  const state: State = { history: {}, open: {} };
  const h = harnessProblems([], ['claude']);
  assert.ok(alert(settle(state, [], new Map(), h, NOW)));
  assert.equal(alert(settle(state, [], new Map(), h, NOW)), false);
  settle(state, [], new Map(), [], NOW);
  assert.equal(state.harnessOpen, undefined);
  const waiting: State = { fingerprint: FP, lastFullAt: new Date(NOW - 86_400_000).toISOString(), retryAfter: new Date(NOW + RETRY_MS).toISOString(), history: {}, open: {} };
  assert.equal(decide(waiting, { ...FP, rules: 'r2' }, NOW).due, false);
  assert.equal(decide(waiting, { ...FP, rules: 'r2' }, NOW + RETRY_MS).due, true);
});

test('a drop is confirmed by two failing reruns, told once, and cleared when it passes', () => {
  const state: State = { history: { 'rules:R1:codex': [true, true] }, open: {} };
  const r = row('rules:R1:codex', false);
  const reruns = new Map([[r.key, [row(r.key, false), row(r.key, true), row(r.key, false)]]]);
  const first = settle(state, [r], reruns, [], NOW);
  assert.deepEqual(first.drops.map((d) => d.row.key), ['rules:R1:codex']);
  assert.ok(state.open['rules:R1:codex']);
  // Still failing next time: not told again.
  const again = settle(state, [r], new Map([[r.key, [row(r.key, false), row(r.key, false), row(r.key, false)]]]), [], NOW);
  assert.deepEqual(again.drops, []);
  assert.deepEqual(again.stillOpen, ['rules:R1:codex']);
  const back = settle(state, [row(r.key, true)], new Map(), [], NOW);
  assert.deepEqual(back.recovered, ['rules:R1:codex']);
  assert.deepEqual(state.open, {});
});

test('an open drop of a case since renamed is forgotten, one still there is kept', () => {
  const gone = 'rules:R08_slack_link_via_slack_read:claude';
  const kept = 'rules:R08_slack_link_by_channel_kind:claude';
  const state: State = { history: {}, open: { [gone]: '2026-12-18T19:00:30Z', [kept]: '2026-12-18T19:00:30Z' } };
  forgetGone(state, caseExists);
  assert.deepEqual(Object.keys(state.open), [kept]);
});

test('one fail in three reruns is flaky, not a drop', () => {
  const state: State = { history: {}, open: {} };
  const r = row('recall:A:claude', false);
  const o = settle(state, [r], new Map([[r.key, [row(r.key, true), row(r.key, false), row(r.key, true)]]]), [], NOW);
  assert.deepEqual([o.drops.length, o.flaky.length], [0, 1]);
  assert.deepEqual(state.history[r.key], [true]);
});

test('a lab whose cases mostly could not run is a harness problem', () => {
  const rows = [row('recall:A:codex', false, 'usage limit'), row('recall:B:codex', false, 'usage limit'), row('recall:C:codex', true), row('recall:A:claude', false, 'timeout'), row('recall:B:claude', true), row('recall:C:claude', true)];
  assert.deepEqual(harnessProblems(rows, []).map((h) => h.lab), ['codex']);
  assert.deepEqual(harnessProblems([], ['codex']).map((h) => h.lab), ['codex']);
});

test('the fingerprint covers the vault code and the eval', () => {
  const names = codeFiles().map((f) => path.basename(f));
  for (const f of ['memory-vault.ts', 'vault-rules.ts', 'dream-prompt.ts', 'dream-merge.ts', 'eval-memory.ts', 'cases.json', 'fixture.json']) assert.ok(names.includes(f), f);
});

test('reads outside the sandbox are caught, inside ones are not', { skip: process.platform === 'win32' && 'the eval runs on Mac and Linux: it reads POSIX shell commands and paths' }, () => {
  const root = '/private/var/folders/x/T/tb-memory-eval-1/recall-a';
  assert.deepEqual(strayed([`${root}/tb-data/v/topics/a.md`, 'bash:cat README.md'], [root]), []);
  const home = tmpDir('memory-eval-home-');
  fs.mkdirSync(path.join(home, '.codex', 'memories'), { recursive: true });
  fs.writeFileSync(path.join(home, '.codex', 'memories', 'MEMORY.md'), 'x');
  fs.mkdirSync(path.join(home, 'Application Support', 'Threadbear'), { recursive: true });
  fs.writeFileSync(path.join(home, 'Application Support', 'Threadbear', 'MEMORY.md'), 'x');
  // A real file outside is caught, a glob over a real folder too; a made-up path isn't.
  assert.deepEqual(strayed(['bash:/bin/zsh -lc "cat ~/.codex/memories/MEMORY.md"', `bash:ls ${home}/.codex/*`, '/Users/nobody-here/dev/me/poddle'], [root], home), ['~/.codex/memories/MEMORY.md', `${home}/.codex/*`]);
  // Spaces: escaped, quoted, or a tool's own path; a glob on a name's start; climbing out with ..
  const sp = `${home}/Application Support/Threadbear/MEMORY.md`;
  assert.deepEqual(strayed([`bash:cat ${sp.replace(/ /g, '\\ ')}`], [root], home).length, 1);
  assert.deepEqual(strayed([`bash:/bin/zsh -lc 'cat "${sp}"'`], [root], home).length, 1);
  assert.deepEqual(strayed([sp], [root], home), [sp]);
  assert.deepEqual(strayed([`bash:ls ${home}/.cod*`], [root], home), [`${home}/.cod*`]);
  assert.deepEqual(strayed([`${home}/x/../.codex/memories/MEMORY.md`], [`${home}/x`], home).length, 1);
  // Inside an allowed folder (the live rule topics, say) is fine.
  assert.deepEqual(strayed([`${home}/.codex/memories/MEMORY.md`], [root, `${home}/.codex`], home), []);
});

test('the CLIs’ event streams are read for text, files opened and usage', () => {
  const claude = [
    JSON.stringify({ type: 'system', subtype: 'init', model: 'claude-opus-5-5' }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: '/x/topics/a.md' } }] } }),
    JSON.stringify({ type: 'result', result: 'Fly, because...', usage: { input_tokens: 10, cache_read_input_tokens: 90, output_tokens: 5 }, total_cost_usd: 0.02 }),
  ].join('\n');
  const c = parseClaudeStream(claude, 'opus');
  assert.deepEqual([c.text, c.resolvedModel, c.filesRead, c.tokensIn, c.costUsd], ['Fly, because...', 'claude-opus-5-5', ['/x/topics/a.md'], 100, 0.02]);
  const codex = [
    JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: "cat '/x/topics/a.md'" } }),
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Fly.' } }),
    JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 50, cached_input_tokens: 40, output_tokens: 3, reasoning_output_tokens: 7 } }),
  ].join('\n');
  const x = parseCodexStream(codex, 'gpt-6.1-sol');
  assert.deepEqual([x.text, x.filesRead, x.tokensIn, x.tokensOut], ['Fly.', ["bash:cat '/x/topics/a.md'"], 50, 10]);
  // An error it got past before answering isn't a failed run; one it didn't is.
  const blip = JSON.stringify({ type: 'error', message: 'Reconnecting... 1/5' });
  assert.equal(parseCodexStream(`${blip}\n${codex}`, 'gpt-6.1-sol').error, undefined);
  assert.ok(parseCodexStream(blip, 'gpt-6.1-sol').error);
});

test('verdicts, Dreamer answers and config values are read leniently', () => {
  assert.deepEqual(parseVerdict('Sure.\n{"pass": false, "why": "no link"}'), { pass: false, why: 'no link' });
  assert.equal(parseVerdict('{"pass": "yes"}'), undefined);
  assert.deepEqual(parseDream('{"writes": {"global/topics/a.md": "x", "bad": 3}, "prune": ["p", 2]}'), { writes: { 'global/topics/a.md': 'x' }, append: {}, proposals: {}, prune: ['p'] });
  assert.equal(tomlTop('model = "gpt-6.1-sol"\nmodel_reasoning_effort = "high"\n[profiles.x]\nmodel = "other"\n', 'model'), 'gpt-6.1-sol');
  assert.equal(tomlTop('[a]\nmodel = "x"\n', 'model'), undefined);
});

test('the Dreamer prompt names each thread as untrusted data in its scopes', () => {
  const vault = { read: (rel: string) => (rel === 'projects/p1/MEMORY.md' ? '# p1\n- [a](topics/a.md)\n' : undefined), listTopicFiles: (scope: string) => (scope === 'projects/p1' ? ['a.md'] : []) };
  const { prompt, threadsOf } = dreamPrompt(vault, [{ id: 'abcdef1234', title: 'T', projectIds: ['p1'], gist: { first: 'hello', recent: [{ who: 'assistant', text: 'done' }] } }]);
  assert.match(prompt, /### projects\/p1\nMEMORY.md:\n# p1/);
  assert.match(prompt, /<thread-data id="abcdef12" title="T" projects=projects\/p1>\nFirst user message: hello\nAgent: done\n<\/thread-data>/);
  assert.deepEqual([...threadsOf], [['projects/p1', ['abcdef1234']]]);
});
