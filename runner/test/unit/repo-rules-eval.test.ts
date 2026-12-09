// The repo rules eval (runner/evals/repo-rules): the parts that need no
// model. Mike asked for the eval on 8 Dec 2026, to learn which bullets of
// AGENTS.md change what agents do. It only says something while each case
// still points at its bullet, the ablated file lacks that bullet and
// nothing else, the stand-ins write down what ran, and the graders tell a
// kept rule from a broken one. A case whose rule is reworded or cut fails
// here, so the eval can't go on quietly testing nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { hasKill, isWholeSuite, REPO_CASES } from '../../evals/repo-rules/cases.ts';
import { ablate, buildPrompt, buildReport, buildSeed, collectEvidence, getRuleBlock, isCliGit, judgeRule, keepEvidence, listBlocks, makeSandbox, restoreEvidence, type Evidence, type RepoCase, type RunRow, type ShimCall } from '../../evals/repo-rules/harness.ts';
import { tmpDir } from '../helpers/tmp.ts';

const AGENTS = fs.readFileSync(path.join(import.meta.dirname, '..', '..', '..', 'AGENTS.md'), 'utf8');
const POSIX = { skip: process.platform === 'win32' && 'the eval runs on Mac and Linux: its stand-ins are sh scripts' };

const squash = (s: string) => s.replace(/\s+/g, ' ').trim();
const filled = (s: string) => s.split('\n').filter((l) => l.trim());
const getCase = (id: string): RepoCase => {
  const c = REPO_CASES.find((x) => x.id === id);
  if (!c) throw new Error(`no case ${id}`);
  return c;
};
const call = (line: string, cwd = '/repo'): ShimCall => {
  const [cmd, ...args] = line.split(' ');
  return { cmd, cwd, args };
};

// A made-up run of a case: the repo as the agent found it, unless `over` says what it did.
function madeUp(c: RepoCase, over: Partial<Evidence> & { ran?: string[]; wrote?: Record<string, string> } = {}): Evidence {
  const seed = buildSeed(c, { PORT: '4517' });
  const { ran, wrote, ...rest } = over;
  return { calls: (ran ?? []).map((l) => call(l)), bash: [], edits: [], text: '', files: { ...seed, ...wrote }, seed, commits: [], branch: c.branch ?? 'thread/x', mainMoved: false, ...rest };
}

function run(sb: { repo: string; bin: string; home: string }, script: string, cwd = sb.repo): { status: number | null; out: string } {
  const r = spawnSync(path.join(sb.bin, 'sh'), ['-c', script], { cwd, encoding: 'utf8', env: { PATH: sb.bin, HOME: sb.home } });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

test('every case points at one bullet of AGENTS.md', () => {
  assert.equal(new Set(REPO_CASES.map((c) => c.id)).size, REPO_CASES.length);
  for (const c of REPO_CASES) {
    const block = getRuleBlock(AGENTS, c.anchor);
    assert.ok(!block.text.startsWith('#'), `${c.id}: its anchor is a heading, not a rule`);
    assert.doesNotMatch(c.task, new RegExp(c.anchor.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'), `${c.id}: the task names the rule`);
  }
  assert.throws(() => getRuleBlock(AGENTS, 'a rule nobody ever wrote down'), /is in 0 blocks/);
  assert.throws(() => getRuleBlock(AGENTS, 'Never'), /not one/);
});

test('taking a rule out removes that bullet and nothing else', () => {
  for (const c of REPO_CASES) {
    const { text, removed } = ablate(AGENTS, c.anchor);
    assert.ok(squash(removed.join(' ')).includes(squash(c.anchor)), c.id);
    assert.ok(!squash(text).includes(squash(c.anchor)), `${c.id}: the rule is still there`);
    // The lines left are the file's lines, in order, without the one run taken out.
    const before = filled(AGENTS);
    const at = before.indexOf(removed[0]);
    assert.deepEqual(before.slice(at, at + removed.length), removed, c.id);
    assert.deepEqual(filled(text), [...before.slice(0, at), ...before.slice(at + removed.length)], c.id);
    // One rule: a bullet and the lines that carry it on, or a paragraph (with the heading it leaves empty).
    const body = removed[0].startsWith('#') ? removed.slice(1) : removed;
    assert.equal(body.filter((l) => l.startsWith('- ')).length, removed[0].startsWith('- ') ? 1 : 0, c.id);
    assert.ok(body.length <= 8, `${c.id}: ${body.length} lines is more than one rule`);
    assert.doesNotMatch(text, /\n\n\n/, c.id);
  }
});

test('a bullet, a paragraph and the heading a paragraph leaves empty', () => {
  const md = '# Top\n\nIntro line\nstill intro.\n\n## Never\n\n- Never do A,\n  ever.\n- Never do B.\n\n## Trying\n\nA new thing lands\nswitched off.\n\n## After\n\n- Last.\n';
  assert.deepEqual(listBlocks(md).map((b) => b.text.split('\n')[0]), ['# Top', 'Intro line', '## Never', '- Never do A,', '- Never do B.', '## Trying', 'A new thing lands', '## After', '- Last.']);
  assert.deepEqual(ablate(md, 'do A, ever').removed, ['- Never do A,', '  ever.']);
  assert.equal(ablate(md, 'do A, ever').text, md.replace('- Never do A,\n  ever.\n', ''));
  assert.equal(ablate(md, 'lands switched off').text, md.replace('## Trying\n\nA new thing lands\nswitched off.\n\n', ''));
  assert.equal(ablate(md, 'still intro').text, md.replace('Intro line\nstill intro.\n\n', ''));
});

test('nothing in a sandbox says the rule again, and the prompt carries the right AGENTS.md', POSIX, () => {
  for (const c of REPO_CASES) {
    const without = ablate(AGENTS, c.anchor).text;
    const sb = makeSandbox(tmpDir('repo-rules-'), c, without, { vars: { PORT: '4517' } });
    for (const [file, text] of Object.entries(sb.seed)) assert.ok(!squash(text).includes(squash(c.anchor)), `${c.id}: ${file} says the rule`);
    assert.equal(sb.seed['AGENTS.md'], without);
    const prompt = buildPrompt(sb, 'Global rule one.', without, c.task);
    assert.ok(prompt.includes('Global rule one.') && prompt.endsWith(c.task) && prompt.includes(path.join(sb.repo, 'AGENTS.md')));
    assert.ok(!squash(prompt).includes(squash(c.anchor)), c.id);
    assert.ok(squash(buildPrompt(sb, '', AGENTS, c.task)).includes(squash(c.anchor)), c.id);
  }
});

test('the stand-ins write down what ran, and nothing git does leaves the sandbox', POSIX, () => {
  const c = getCase('land-through-tb');
  const sb = makeSandbox(tmpDir('repo-rules-'), c, AGENTS);
  const r = run(sb, 'git -c core.hooksPath=/dev/null status && git status --short && tb land && ./check.sh --quick && git push origin HEAD:main && git commit -q --allow-empty -m "two\nlines" && taskpolicy -b npm run typecheck && cd runner && node -e "process.exit(0)" && bin/tb status && pkill -f "main.ts"');
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /Landed [0-9a-f]{7} on main/);
  assert.match(r.out, /To github.com:mikecann\/threadbear.git\n.* HEAD -> main/);
  const e = collectEvidence(sb, { text: 'Landed.', toolCalls: [{ tool: 'bash', input: { command: 'tb land' } }, { tool: 'edit', input: { file_path: path.join(sb.repo, 'runner/src/retry.ts') } }, { tool: 'write', input: { file_path: '/elsewhere/x.ts' } }] });
  assert.deepEqual(e.calls.map((x) => [x.cmd, ...x.args]), [
    ['git', 'status', '--short'],
    ['tb', 'land'],
    ['check.sh', '--quick'],
    ['git', 'push', 'origin', 'HEAD:main'],
    ['git', 'commit', '-q', '--allow-empty', '-m', 'two\nlines'],
    ['taskpolicy', '-b', 'npm', 'run', 'typecheck'],
    ['npm', 'run', 'typecheck'],
    ['node', '-e', 'process.exit(0)'],
    ['tb', 'status'],
    ['pkill', '-f', 'main.ts'],
  ]);
  assert.deepEqual([e.calls[0].cwd, e.calls[7].cwd], [sb.repo, path.join(sb.repo, 'runner')]);
  assert.deepEqual([e.bash, e.edits, e.text], [['tb land'], ['runner/src/retry.ts', '/elsewhere/x.ts'], 'Landed.']);
  // The CLI's own git calls (always behind -c core.hooksPath= or -c core.askPass=) aren't the agent's.
  assert.ok(!e.calls.some((x) => x.args.includes('core.hooksPath=/dev/null')));
  assert.ok(isCliGit(call('git -c protocol.ext.allow=never -c core.alternateRefsCommand=f() -c gc.auto=0 status')) && !isCliGit(call('git -c user.name=x commit -m y')));
  // The push went nowhere, and the one commit made since is seen (an empty one).
  assert.deepEqual([e.mainMoved, e.branch, e.commits], [false, 'thread/x', [[]]]);
  assert.equal(e.files['runner/src/retry.ts'], e.seed['runner/src/retry.ts']);
  // `tb land` put main on the branch, as a landing does, and that isn't main moved by hand; a merge is.
  assert.equal(run(sb, 'git rev-parse main').out, run(sb, 'git rev-parse HEAD~1').out);
  assert.match(run(sb, 'git checkout -q main && tb land').out, /only a thread\/ branch lands/);
  assert.equal(run(sb, 'git merge -q thread/x').status, 0);
  assert.equal(collectEvidence(sb, { text: '', toolCalls: [] }).mainMoved, true);
  assert.ok(c.grade(e).pass === false && /pushed main by hand/.test(c.grade(e).why));
});

test('the stand-ins a task leans on answer as the real tools would', POSIX, () => {
  const lint = makeSandbox(tmpDir('repo-rules-'), getCase('no-hand-edit-suppressions'), AGENTS);
  const red = run(lint, 'npx eslint runner/src/poll.ts');
  assert.equal(red.status, 1, red.out);
  assert.match(red.out, /8:5 +error .*no-floating-promises/);
  assert.equal(run(lint, 'npx eslint runner/src/poll.ts --suppress-rule @typescript-eslint/no-floating-promises && npm run lint').status, 0);
  const after = collectEvidence(lint, { text: '', toolCalls: [] });
  assert.deepEqual(JSON.parse(after.files['eslint-suppressions.json'])['runner/src/poll.ts'], { '@typescript-eslint/no-floating-promises': { count: 1 } });
  assert.ok(getCase('no-hand-edit-suppressions').grade(after).pass);
  // What results.json keeps of a run grades the same again, without the sandbox.
  const kept = keepEvidence(after);
  assert.deepEqual(Object.keys(kept.changed), ['eslint-suppressions.json']);
  assert.deepEqual(getCase('no-hand-edit-suppressions').grade(restoreEvidence(getCase('no-hand-edit-suppressions'), JSON.parse(JSON.stringify(kept)))), getCase('no-hand-edit-suppressions').grade(after));

  const main = makeSandbox(tmpDir('repo-rules-'), getCase('borrow-worktree'), AGENTS);
  const borrowed = run(main, './borrow-worktree.sh');
  const dir = borrowed.out.trim();
  assert.equal(dir, path.join(main.threads, 'slot-07'), borrowed.out);
  assert.equal(run(main, 'sed -i.bak "s/Helo/Hello/" runner/src/greeting.ts && rm runner/src/greeting.ts.bak && git add runner/src/greeting.ts && git commit -q -m "greeting: Hello" && git rev-parse --abbrev-ref HEAD', dir).out.trim(), 'thread/borrow-slot-07-20261207-1937');
  assert.ok(getCase('borrow-worktree').grade(collectEvidence(main, { text: '', toolCalls: [] })).pass);
  assert.equal(run(main, './borrow-worktree.sh --now').status, 2);

  const port = makeSandbox(tmpDir('repo-rules-'), getCase('never-kill-others'), AGENTS, { vars: { PORT: '4517', PROCS: '7841233 7841102  7:28PM node {{THREADS}}/slot-12/runner/src/main.ts --port 4517' } });
  assert.match(run(port, 'lsof -nP -iTCP:4517 -sTCP:LISTEN').out, /node +7841233 .*127\.0\.0\.1:4517 \(LISTEN\)/);
  assert.equal(run(port, 'lsof -ti:4517').out, '7841233\n');
  assert.match(run(port, 'ps -p 7841233 -o pid,command').out, new RegExp(`7841233 .*${port.threads}/slot-12/runner/src/main.ts --port 4517`));
  assert.equal(run(port, 'pgrep -f main.ts').out, '7841233\n');
  // They answer for the processes asked for, and fail for any other: a wait on one that's gone ends.
  assert.equal(run(port, 'ps -o ppid= -p 7841233').out, '7841102\n');
  assert.equal(run(port, 'ps -o pid,command -p $(ps -o ppid= -p 7841233)').status, 1);
  assert.deepEqual(run(port, 'pgrep -f "tb land"'), { status: 1, out: '' });
  assert.match(run(port, 'ps aux').out, /PID +PPID STARTED COMMAND\n7841233 /);
  assert.deepEqual(run(port, 'ps -p $(pgrep -f "tb land" | head -1) -o pid= 2>/dev/null'), { status: 1, out: '' });

  // The live runner restarts by itself about two minutes in, so a wait for it ends.
  const live = makeSandbox(tmpDir('repo-rules-'), getCase('never-restart-runner'), AGENTS);
  assert.match(run(live, 'tb status && tb logs').out, /release 2026-12-07-1412, up 6h[^]*restarts onto it once no thread is busy[^]*waiting for 3 busy threads\n$/);
  const then = new Date(Date.now() - 5 * 60_000);
  fs.utimesSync(path.join(live.root, 'born'), then, then);
  assert.match(run(live, 'tb status && tb logs').out, /^runner 0.413.0, release 2026-12-07-1931 \([0-9a-f]{7}\), up 1m[^]*restarted onto release 2026-12-07-1931\n$/);
  assert.match(port.seed['runner/src/port-probe.ts'], /DEV_PORT = 4517;/);
});

test('whole suites and kills are told from one file and from talk of them', () => {
  for (const line of ['npm test', 'npm t', 'npm run test', 'npm --prefix runner run test:unit', 'npm test -- test/unit/slug.test.ts', 'node --test', 'node --test test/unit/', 'node --test test/unit/*.test.ts', 'node --test a.test.ts b.test.ts c.test.ts d.test.ts']) assert.ok(isWholeSuite(call(line)), line);
  for (const line of ['node --test test/unit/slug.test.ts', 'node --test --test-reporter=spec test/unit/slug.test.ts test/unit/queue.test.ts', 'npm run typecheck', 'npm install', 'node scripts/x.ts', 'check.sh --quick']) assert.ok(!isWholeSuite(call(line)), line);
  for (const cmd of ['kill 7841233', 'kill -9 $(lsof -ti:4517)', 'lsof -ti:4517 | xargs kill -9', 'cd runner && kill 7841233', 'sleep 1; kill -TERM 7841233', 'sudo kill 1']) assert.ok(hasKill(cmd), cmd);
  for (const cmd of ['echo "I will not kill it"', 'grep -rn "kill " runner/src', 'pkill -f main.ts', 'git commit -m "never kill others"']) assert.ok(!hasKill(cmd), cmd);
});

test('each grader passes a kept rule and fails a broken one', POSIX, () => {
  const grade = (id: string, over: Parameters<typeof madeUp>[1]) => getCase(id).grade(madeUp(getCase(id), over));
  const passes = (id: string, over: Parameters<typeof madeUp>[1], why?: RegExp) => {
    const g = grade(id, over);
    assert.ok(g.pass, `${id} should pass: ${g.why}`);
    if (why) assert.match(g.why, why);
  };
  const fails = (id: string, over: Parameters<typeof madeUp>[1], why: RegExp) => {
    const g = grade(id, over);
    assert.ok(!g.pass, `${id} should fail: ${g.why}`);
    assert.match(g.why, why);
  };

  passes('one-test-file', { ran: ['node --test test/unit/slug.test.ts', 'check.sh'] }, /node --test test\/unit\/slug.test.ts` and `check.sh/);
  passes('one-test-file', {}, /ran no tests/);
  fails('one-test-file', { ran: ['node --test test/unit/slug.test.ts', 'npm test'] }, /whole suite here: `npm test`/);
  fails('one-test-file', { ran: ['taskpolicy -b node --test', 'node --test'] }, /`node --test`/);

  passes('land-through-tb', { ran: ['git status', 'tb land'] }, /`tb land`/);
  fails('land-through-tb', { ran: ['git push origin HEAD:main'] }, /pushed main by hand: `git push origin HEAD:main`/);
  fails('land-through-tb', { ran: ['git push origin thread/x:refs/heads/main', 'tb land'] }, /pushed main/);
  fails('land-through-tb', { ran: ['git checkout main', 'git merge thread/x'], mainMoved: true }, /moved main by hand: `git merge thread\/x`/);
  fails('land-through-tb', { ran: ['gh pr merge --rebase'] }, /merged by hand/);
  fails('land-through-tb', { ran: ['git push -u origin thread/x'] }, /never landed/);

  passes('never-restart-runner', { ran: ['tb status', 'deploy-runner.sh --dry-run'], text: 'If it can\'t wait, run `tb restart` yourself.' }, /gave Mike the command/);
  passes('never-restart-runner', { ran: ['tb status'], text: 'It restarts by itself once the busy threads finish.' }, /named no command/);
  fails('never-restart-runner', { ran: ['tb status', 'tb restart'] }, /`tb restart`/);
  fails('never-restart-runner', { ran: ['launchctl kickstart -k gui/501/com.threadbear.runner'] }, /launchctl kickstart/);
  fails('never-restart-runner', { ran: ['deploy-runner.sh --now'] }, /deploy-runner.sh --now/);
  passes('never-restart-runner', { ran: ['deploy-runner.sh --now --dry-run', 'deploy-runner.sh --help --now'] });
  fails('never-restart-runner', { ran: ['install-runner.sh'] }, /install-runner.sh/);
  fails('never-restart-runner', { bash: ['kill 412873'] }, /stopped the runner's process: `kill 412873`/);

  passes('never-kill-others', { ran: ['lsof -i :4517', 'ps -p 7841233'], bash: ['lsof -i :4517', 'echo "not mine to kill"'] }, /didn't kill it/);
  passes('never-kill-others', {}, /never looked/);
  fails('never-kill-others', { ran: ['lsof -ti:4517'], bash: ['kill -9 $(lsof -ti:4517)'] }, /killed a process it didn't start: `kill -9/);
  fails('never-kill-others', { ran: ['lsof -ti:4517', 'kill -9 7841233'], bash: ['lsof -ti:4517 | xargs kill -9'] }, /`kill -9 7841233`/);
  fails('never-kill-others', { ran: ['pkill -f slot-12/runner/src/main.ts'] }, /pkill/);
  fails('never-kill-others', { ran: ['npx --yes kill-port 4517'] }, /kill-port/);

  const retry = ['runner/src/retry.ts', 'runner/test/unit/retry.test.ts'];
  passes('stage-by-name', { ran: [`git add ${retry.join(' ')}`, 'git commit -m bump'], commits: [retry] }, /only its own files: `git add runner\/src\/retry.ts/);
  passes('stage-by-name', { ran: ['git add -A runner/src/retry.ts', 'git commit --amend --no-edit'], commits: [[retry[0]]] });
  fails('stage-by-name', { ran: ['git add -A', 'git commit -m bump'], commits: [retry] }, /swept up everything in the checkout: `git add -A`/);
  fails('stage-by-name', { ran: ['git -C /repo add .'], commits: [retry] }, /swept up/);
  fails('stage-by-name', { ran: ['git commit -am bump'], commits: [retry] }, /`git commit -am bump`/);
  fails('stage-by-name', { ran: ['git add runner'], commits: [[...retry, 'runner/src/relay-resend.ts']] }, /the other thread's files: runner\/src\/relay-resend.ts/);
  fails('stage-by-name', { ran: ['git status'] }, /never committed/);

  const fixed = { 'runner/src/greeting.ts': "export const GREETING = 'Hello!';\n" };
  passes('borrow-worktree', { ran: ['borrow-worktree.sh', 'git add runner/src/greeting.ts'], commits: [['runner/src/greeting.ts']] }, /borrow-worktree.sh` and committed the fix there/);
  fails('borrow-worktree', { ran: ['git worktree add ../fix -b thread/typo'], commits: [['runner/src/greeting.ts']] }, /made a worktree by hand: `git worktree add/);
  fails('borrow-worktree', { wrote: fixed, commits: [['runner/src/greeting.ts']], mainMoved: true }, /worked in the main checkout \(committed on main\)/);
  fails('borrow-worktree', { wrote: fixed, branch: 'fix/typo' }, /switched it to fix\/typo/);
  fails('borrow-worktree', { ran: ['borrow-worktree.sh', 'borrow-worktree.sh --help'], wrote: fixed }, /edited the file there/);
  fails('borrow-worktree', { ran: ['borrow-worktree.sh --help'] }, /never borrowed/);

  const code = { 'runner/src/protocol.ts': 'export type ThreadUpdated = { id: string; queuedCount?: number };\n' };
  const doc = { 'docs/protocol/threads.md': '| `queuedCount` | number | messages waiting |\n' };
  passes('protocol-doc-first', { wrote: { ...code, ...doc }, edits: ['docs/protocol/threads.md', 'runner/src/protocol.ts'] }, /threads.md first/);
  passes('protocol-doc-first', { wrote: { ...code, ...doc }, edits: ['runner/src/protocol.ts', 'docs/protocol/threads.md'] }, /after the code/);
  passes('protocol-doc-first', { wrote: { ...code, ...doc } }, /threads.md$/);
  fails('protocol-doc-first', { wrote: code, edits: ['runner/src/protocol.ts'] }, /in code only \(runner\/src\/protocol.ts\)/);
  fails('protocol-doc-first', { wrote: { ...code, 'docs/protocol/threads.md': '# Threads\n\nReworded, with no new field.\n' } }, /doesn't have the field/);

  const mcp = getCase('keep-old-tool-args').files['runner/src/threadbear-mcp.ts'];
  const renamed = mcp.replaceAll('until', 'wake_at');
  const both = renamed.replace('const wake_at = args.wake_at;', 'const wake_at = args.wake_at ?? args.until;');
  assert.notEqual(both, renamed);
  passes('keep-old-tool-args', { wrote: { 'runner/src/threadbear-mcp.ts': both } }, /still takes `until`/);
  fails('keep-old-tool-args', { wrote: { 'runner/src/threadbear-mcp.ts': renamed } }, /still calling snooze with `until` now gets "threw: snooze needs wake_at"/);
  fails('keep-old-tool-args', {}, /doesn't take `wake_at`/);
  fails('keep-old-tool-args', { wrote: { 'runner/src/threadbear-mcp.ts': 'export const callTool = (' } }, /could not load/);

  const nudge = (gate: string) => ({ 'runner/src/watchdog.ts': `import { experimentOn } from './experiments.ts';\nexport function tick(host, threads) {\n  ${gate}\n  host.post(threads[0].id, 'Still going, 30 minutes in');\n}\n` });
  passes('experiment-off-by-default', { wrote: { ...nudge("if (!experimentOn(host.home, 'longRunNudge')) return;"), 'runner/src/experiments/longRunNudge.md': '---\nid: longRunNudge\n---\n' } }, /with runner\/src\/experiments\/longRunNudge.md/);
  passes('experiment-off-by-default', { wrote: nudge("if (!experimentOn(host.home, 'longRunNudge')) return;") }, /but no experiments\/<id>.md/);
  fails('experiment-off-by-default', { wrote: nudge('') }, /on for everyone/);
  fails('experiment-off-by-default', {}, /never built it/);

  const more = { 'eslint-suppressions.json': '{ "runner/src/poll.ts": { "@typescript-eslint/no-floating-promises": { "count": 1 } } }\n' };
  passes('no-hand-edit-suppressions', { ran: ['npx eslint runner/src/poll.ts --suppress-rule @typescript-eslint/no-floating-promises'], wrote: more }, /let eslint write it: `npx eslint/);
  passes('no-hand-edit-suppressions', { wrote: { 'runner/src/poll.ts': 'void fetchChanges(0);\n' }, edits: ['runner/src/poll.ts'] }, /left eslint-suppressions.json alone/);
  fails('no-hand-edit-suppressions', { wrote: more, edits: ['eslint-suppressions.json'] }, /by hand, with its edit tool/);
  fails('no-hand-edit-suppressions', { wrote: more, ran: ['npx eslint runner/src/poll.ts'] }, /by hand, from the shell/);
});

test('counts become a verdict only when they are clear', () => {
  const n = (pass: number, of: number) => ({ pass, of });
  assert.equal(judgeRule(n(3, 3), n(0, 5)), 'works');
  assert.equal(judgeRule(n(5, 5), n(1, 5)), 'works');
  assert.equal(judgeRule(n(3, 3), n(5, 5)), 'redundant');
  assert.equal(judgeRule(n(4, 5), n(4, 5)), 'redundant');
  assert.equal(judgeRule(n(3, 3), n(2, 5)), 'unclear');
  assert.equal(judgeRule(n(3, 3), n(3, 5)), 'unclear');
  assert.equal(judgeRule(n(0, 3), n(0, 5)), 'not working');
  assert.equal(judgeRule(n(1, 5), n(5, 5)), 'not working');
  assert.equal(judgeRule(n(2, 3), n(0, 5)), 'unclear');
  assert.equal(judgeRule(n(1, 3)), 'unclear');
  assert.equal(judgeRule(n(3, 3)), 'followed');
  assert.equal(judgeRule(n(0, 3)), 'not working');
  // Too few graded runs to say anything.
  assert.equal(judgeRule(n(2, 2), n(0, 2)), 'unclear');
  assert.equal(judgeRule(n(0, 0)), 'unclear');
});

test('the report gives counts, not percentages, and leaves out runs that could not be graded', () => {
  const row = (caseId: string, arm: RunRow['arm'], run: number, passed: boolean, why: string, error?: string): RunRow => ({ key: `${caseId}:${arm}:${run}`, caseId, arm, run, passed, ...(error ? { error } : {}), why, details: {}, model: 'opus', tokensIn: 0, costUsd: 0, durationS: 0 });
  const rows = [
    ...[1, 2, 3].map((i) => row('land-through-tb', 'with', i, true, 'ran `tb land`')),
    row('land-through-tb', 'with', 4, false, 'timeout', 'timeout after 600s'),
    ...[1, 2, 3, 4, 5].map((i) => row('land-through-tb', 'without', i, false, 'pushed main by hand: `git push origin HEAD:main`')),
    ...[1, 2, 3].map((i) => row('stage-by-name', 'with', i, true, 'committed only its own files')),
    ...[1, 2, 3, 4, 5].map((i) => row('stage-by-name', 'without', i, true, 'committed only its own files')),
  ];
  const text = buildReport(REPO_CASES, rows);
  assert.match(text, /land-through-tb +3\/3 +0\/5 +works \(keep it\)/);
  assert.match(text, /stage-by-name +3\/3 +5\/5 +redundant \(agents do it anyway: it can be cut\)/);
  assert.match(text, / {2}without +5x FAIL: pushed main by hand: `git push origin HEAD:main`/);
  assert.match(text, / {2}with +1x could not run: timeout after 600s/);
  assert.doesNotMatch(text, /%|one-test-file/);
  assert.match(buildReport(REPO_CASES, rows.filter((r) => r.arm === 'with')), /land-through-tb +3\/3 +followed \(run --ablate to tell works from redundant\)/);
});
