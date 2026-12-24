// Loose ends on the done card (loose-ends.ts and
// runner/loose-ends.ts): what's still open on a finished thread, checked
// by the runner so a plain Archive is safe without asking the agent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeHarness, tmpDir } from '../helpers/fakes.ts';
import { sh, shPath } from '../helpers/platform.ts';
import { checkSummary } from '../helpers/protocol-check.ts';
import { PATIENCE_MS } from '../helpers/patience.ts';
import { anyOpen, childLooseEnds, editedLooseEnds, githubRepo, newestPr, openPrsOf, runningLooseEnds, scheduleLooseEnds, worktreeLooseEnds, type Pr, type PrLookup } from '../../src/loose-ends.ts';
import { droppedOpenLines, needsFromTool, OPEN_PR_NUDGE } from '../../src/needs.ts';
import { pinItem, upsert, view, type Highlight, type HighlightState } from '../../src/highlights.ts';
import type { Gh } from '../../src/land-gate.ts';
import { buildThreadbearTools } from '../../src/threadbear-mcp.ts';
import { Scrubber } from '../../src/scrub.ts';
import { useScrubForCuts } from '../../src/safe-cut.ts';
import { redactSecrets, scrubText } from '../../src/redaction.ts';
import type { Schedule } from '../../src/protocol.ts';
import type { WorktreeRecord } from '../../src/worktrees.ts';

Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
});

const END_TURN = 'mcp__threadbear__end_turn';

// A repo on main with a thread's worktree beside it, on its own branch.
function repoWithWorktree(): WorktreeRecord {
  const root = fs.realpathSync(tmpDir('tb-loose-'));
  const main = path.join(root, 'proj');
  fs.mkdirSync(main);
  sh(main, 'git init -q -b main && printf "node_modules\\n" > .gitignore && echo one > a.txt && git add -A && git commit -qm init');
  const wt = path.join(root, 'slot-1');
  sh(main, `git worktree add -q -b thread/abcd1234 ${shPath(wt)} main`);
  return { repo: 'proj', mainCheckout: main, path: wt, branch: 'thread/abcd1234', base: sh(main, 'git rev-parse main') };
}

async function until(check: () => boolean, what: string): Promise<void> {
  const end = Date.now() + PATIENCE_MS;
  while (!check()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

function setup() {
  return makeHarness(tmpDir());
}

function finish(h: ReturnType<typeof setup>, id: string, input: Record<string, unknown> = { needs: 'nothing' }) {
  const s = h.adapter.sessions.filter((x) => x.opts.threadId === id).at(-1)!;
  s.init();
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: `e${Math.random()}`, name: END_TURN, kind: 'mcp', title: 'end_turn', input } });
  s.text(`m${Math.random()}`, 'Done.');
  s.result('completed');
}

test('looseEnds: a worktree with nothing left says nothing; commits off main and uncommitted files are named', async () => {
  const w = repoWithWorktree();
  assert.deepEqual(await worktreeLooseEnds(w), []);
  // Ignored files (the linked node_modules, build output) aren't loose ends.
  fs.mkdirSync(path.join(w.path, 'node_modules'));
  fs.writeFileSync(path.join(w.path, 'node_modules', 'x.js'), '');
  assert.deepEqual(await worktreeLooseEnds(w), []);
  sh(w.path, 'echo two > b.txt && git add b.txt && git commit -qm two && echo three > c.txt && echo changed > a.txt');
  assert.deepEqual(await worktreeLooseEnds(w), [
    { kind: 'unlanded', text: "1 commit on thread/abcd1234 isn't on main" },
    { kind: 'uncommitted', text: "2 files in its worktree aren't committed" },
  ]);
  // Landed (main moved to the branch) and committed: nothing left.
  sh(w.path, 'git add -A && git commit -qm three');
  sh(w.mainCheckout, 'git merge -q --ff-only thread/abcd1234');
  assert.deepEqual(await worktreeLooseEnds(w), []);
  // A branch that's gone (cleaned up) isn't one either.
  assert.deepEqual(await worktreeLooseEnds({ ...w, branch: 'thread/gone', path: path.join(w.path, 'nope') }), []);
});

test('looseEnds: threads it started count while working or waiting on Alex; check-ins are listed but leave Archive safe', () => {
  const ends = childLooseEnds([
    { id: 'a', title: 'Fix the relay', working: true, needsYou: false },
    { id: 'b', title: 'Pick a picker', working: false, needsYou: true },
    { id: 'c', title: 'All done', working: false, needsYou: false },
  ]);
  assert.deepEqual(ends.map((e) => [e.kind, e.threadId]), [['thread', 'a'], ['thread', 'b']]);
  assert.match(ends[0].text, /"Fix the relay".*still working/);
  assert.match(ends[1].text, /"Pick a picker".*waiting for you/);
  const sched = (o: Partial<Schedule>): Schedule => ({ id: 'x', title: 'Check-in', text: '', whenText: '', paused: false, createdAt: '', updatedAt: '', runs: 0, ...o });
  const booked = scheduleLooseEnds('t1', [
    sched({ id: '1', threadId: 't1', title: 'Review the week', nextRunAt: '2026-11-13T01:30:00Z' }),
    sched({ id: '2', threadId: 't1', title: 'Paused', nextRunAt: '2026-11-10T00:00:00Z', paused: true }),
    sched({ id: '3', threadId: 'other', title: 'Not this one', nextRunAt: '2026-11-10T00:00:00Z' }),
    sched({ id: '4', threadId: 't1', title: 'Already ran', nextRunAt: undefined }),
  ]);
  assert.deepEqual(booked, [{ kind: 'scheduled', text: 'Review the week', at: '2026-11-13T01:30:00Z' }]);
  assert.equal(anyOpen(booked), false);
  // Its waiting line names only the soonest of its own work: the card leaves
  // that one out (`work`) and still lists the rest.
  const watching = scheduleLooseEnds('t1', [
    sched({ id: '1', threadId: 't1', title: 'Render over', waitingFor: 'the render', nextRunAt: '2026-11-13T02:00:00Z' }),
    sched({ id: '2', threadId: 't1', title: 'Upload over', waitingFor: 'the upload', nextRunAt: '2026-11-13T01:30:00Z' }),
  ]);
  assert.deepEqual(watching.map((e) => [e.text, e.work]), [['Upload over', true], ['Render over', undefined]]);
  assert.equal(anyOpen([...booked, ...ends]), true);
});

test('looseEnds: a done turn gets a check on its summary, kept up to date, and only for its own card', async () => {
  const h = setup();
  const { thread } = h.runner.create({ text: 'Fix it', accountId: 'claude-main' });
  const id = thread.id;
  const st = h.runner.threads.get(id)!;
  const w = repoWithWorktree();
  st.rec.worktree = w;
  sh(w.path, 'echo two > b.txt && git add b.txt && git commit -qm two');
  finish(h, id);
  await until(() => Boolean(h.runner.get(id).looseEnds), 'the check');
  let s = h.runner.get(id);
  assert.deepEqual(checkSummary(s), []);
  assert.equal(s.looseEnds?.seq, st.rec.lastTurnCompletedSeq);
  assert.deepEqual(s.looseEnds?.ends.map((e) => e.kind), ['unlanded']);

  // A thread it started, still working, shows on its card, and goes once that finishes.
  const child = h.runner.create({ text: 'Side job', accountId: 'claude-main', startedBy: { kind: 'thread', label: 'Agent', threadId: id } }).thread.id;
  h.runner.recheckLooseEnds(st);
  await until(() => Boolean(h.runner.get(id).looseEnds?.ends.some((e) => e.threadId === child)), 'the child listed');
  finish(h, child);
  await until(() => !h.runner.get(id).looseEnds?.ends.some((e) => e.threadId === child), 'the child gone');

  // Landed from a terminal: opening the thread checks again.
  sh(w.mainCheckout, 'git merge -q --ff-only thread/abcd1234');
  h.clock.advance(10_000);
  h.runner.recheckLooseEnds(st, true);
  await until(() => h.runner.get(id).looseEnds?.ends.length === 0, 'nothing left');

  // A check-in it booked is listed (main.ts wires this to the Scheduler).
  h.runner.schedulesFor = (t) => [{ id: 's', title: 'Review the week', text: '', whenText: '', paused: false, createdAt: '', updatedAt: '', runs: 0, threadId: t, nextRunAt: '2026-11-13T01:30:00Z' }];
  h.runner.recheckLooseEnds(st);
  await until(() => h.runner.get(id).looseEnds?.ends[0]?.kind === 'scheduled', 'the check-in');

  // A new turn's card waits for its own check: the old one isn't shown.
  h.runner.send(id, 'one more thing');
  s = h.runner.get(id);
  assert.equal(s.looseEnds, undefined);
});

// 20 Nov 2026: a review-window fix ended its turn with its second review
// round running in a shell and no end_turn. The sidebar had it under Running,
// but its starter's done card said it "is waiting for you".
test("looseEnds: a thread it started with a job in the background is still working, not waiting for Alex", async () => {
  const h = setup();
  const parent = h.runner.create({ text: 'Build the site', accountId: 'claude-main', cwd: fs.realpathSync(tmpDir('tb-loose-parent-')) }).thread.id;
  finish(h, parent);
  await until(() => Boolean(h.runner.get(parent).looseEnds), "the starter's check");
  const child = h.runner.create({ text: 'Fix the review window', accountId: 'claude-main', cwd: fs.realpathSync(tmpDir('tb-loose-child-')), startedBy: { kind: 'thread', label: 'Agent', threadId: parent } }).thread.id;
  const s = h.adapter.sessions.filter((x) => x.opts.threadId === child).at(-1)!;
  s.init();
  s.out({ kind: 'tasks', tasks: [{ id: 'b1', type: 'local_bash', kind: 'shell', description: 'Second review round' }] });
  // Its turn ends with words and no end_turn: unread, and no card saying it needs nothing.
  s.text('m1', 'The second round of reviews is running.');
  s.result('completed');
  const line = () => h.runner.get(parent).looseEnds?.ends.find((e) => e.threadId === child)?.text;
  await until(() => Boolean(line()), 'the child listed');
  assert.match(line()!, /is still working$/);
  // Once the job is done and its turn asks nothing more, it's off the card.
  (h.adapter as { wakesAfterTasks?: boolean }).wakesAfterTasks = false;
  s.out({ kind: 'tasks', tasks: [] });
  await until(() => /waiting for you$/.test(line() ?? ''), 'the child waiting once its job is done');
  // A card asking Alex something wins over a job still going, as in the sidebar.
  h.runner.send(child, 'and this');
  const s2 = h.adapter.sessions.filter((x) => x.opts.threadId === child).at(-1)!;
  s2.init();
  s2.out({ kind: 'tasks', tasks: [{ id: 'b2', type: 'local_bash', kind: 'shell', description: 'npm test' }] });
  finish(h, child, { needs: 'you', asks: [{ question: 'Deploy it?' }] });
  await until(() => Boolean(h.runner.get(child).background?.length) && h.runner.get(child).needs === 'you', 'the ask with a job going');
  h.runner.recheckLooseEnds(h.runner.threads.get(parent)!);
  await until(() => /waiting for you$/.test(line() ?? ''), 'the ask winning');
});

test('looseEnds: a thread hibernating to wait for its own landing is checked again, so it leaves Running once landed', async () => {
  const h = setup();
  const parent = h.runner.create({ text: 'Plan it', accountId: 'claude-main' }).thread.id;
  finish(h, parent);
  await until(() => Boolean(h.runner.get(parent).looseEnds), "the starter's check");
  const { thread } = h.runner.create({ text: 'Fix it', accountId: 'claude-main', startedBy: { kind: 'thread', label: 'Agent', threadId: parent } });
  const id = thread.id;
  const st = h.runner.threads.get(id)!;
  const w = repoWithWorktree();
  st.rec.worktree = w;
  sh(w.path, 'echo two > b.txt && git add b.txt && git commit -qm two');
  finish(h, id);
  await until(() => Boolean(h.runner.get(id).looseEnds), 'the check');
  await until(() => !h.runner.get(parent).looseEnds?.ends.some((e) => e.threadId === id), 'the child done');
  // Its own agent hibernated it "until the landing finishes".
  st.rec.snoozedUntil = '9999-12-31T00:00:00.000Z';
  st.rec.wakeWhen = { said: 'when the landing finishes', topic: 'the landing has finished', by: 'agent' };
  const s = h.runner.get(id);
  assert.deepEqual(s.wakeWhen, { said: 'when the landing finishes', topic: 'the landing has finished', agent: true });
  assert.deepEqual(checkSummary(s), []);
  // Its starter's card counts it as still working.
  h.runner.recheckStarter(st);
  await until(() => Boolean(h.runner.get(parent).looseEnds?.ends.some((e) => e.threadId === id)), 'the child listed as working');
  // Waiting on a person instead, it isn't waiting to land: the sweep leaves it be.
  h.clock.advance(10_000);
  const run = st.rt.looseEndsRun;
  st.rec.wakeWhen.person = 'Priya to reply';
  h.runner.recheckWaitingToLand();
  assert.equal(st.rt.looseEndsRun, run);
  delete st.rec.wakeWhen.person;
  // A detached tb land puts it on main and tells nobody: the sweep sees it.
  sh(w.mainCheckout, 'git merge -q --ff-only thread/abcd1234');
  h.clock.advance(10_000);
  h.runner.recheckWaitingToLand();
  await until(() => h.runner.get(id).looseEnds?.ends.length === 0, 'nothing left to land');
  // And its starter hears it's no longer working.
  await until(() => !h.runner.get(parent).looseEnds?.ends.some((e) => e.threadId === id), 'the child gone from the card');
});

test('looseEnds: not checked when the turn needs Alex, or when it archives itself', async () => {
  const h = setup();
  const b = h.runner.create({ text: 'Fix it', accountId: 'claude-main' }).thread.id;
  finish(h, b, { needs: 'you', asks: [{ question: 'Deploy it?' }] });
  const c = h.runner.create({ text: 'Fix it', accountId: 'claude-main' }).thread.id;
  finish(h, c, { needs: 'nothing', archive: true });
  // The one that's on and done, to know the checks have had time to run.
  const d = h.runner.create({ text: 'Fix it', accountId: 'claude-main' }).thread.id;
  finish(h, d);
  await until(() => Boolean(h.runner.get(d).looseEnds), 'the control');
  assert.equal(h.runner.get(b).looseEnds, undefined);
  assert.equal(h.runner.get(c).looseEnds, undefined);
  assert.deepEqual(h.runner.get(d).looseEnds?.ends, []);
});

// The check-in of 11 Nov: most typed "anything else?" asks came from
// threads with no worktree of their own (misc, tandem, the video folders),
// and the answers were things only the agent knew (a reply worth sending,
// PRs waiting on a decision, an export being redone).
test('looseEnds: files a thread changed in a shared checkout count, not the rest of its status; unpushed commits too', async () => {
  const root = fs.realpathSync(tmpDir('tb-loose-shared-'));
  const remote = path.join(root, 'remote.git');
  sh(root, `git init -q --bare -b main ${remote}`);
  const repo = path.join(root, 'tandem');
  fs.mkdirSync(repo);
  sh(repo, `git init -q -b main && git remote add origin ${remote} && echo one > a.txt && echo one > b.txt && git add -A && git commit -qm init && git push -q -u origin main`);
  const a = path.join(repo, 'a.txt');
  // Another thread's work in the same checkout isn't this one's.
  sh(repo, 'echo theirs > b.txt');
  assert.deepEqual(await editedLooseEnds([a], []), []);
  sh(repo, 'echo mine > a.txt && mkdir -p new && echo x > new/c.txt');
  assert.deepEqual(await editedLooseEnds([a, path.join(repo, 'new', 'c.txt'), '/nowhere/gone.txt', 'relative.txt'], []), [
    { kind: 'uncommitted', text: "2 files it changed in tandem aren't committed" },
  ]);
  sh(repo, 'git add a.txt new && git commit -qm mine');
  const sha = sh(repo, 'git rev-parse HEAD');
  assert.deepEqual(await editedLooseEnds([a], [sha, 'f'.repeat(40)]), [{ kind: 'unpushed', text: "1 commit it made in tandem isn't pushed" }]);
  sh(repo, 'git push -q');
  assert.deepEqual(await editedLooseEnds([a], [sha]), []);
  // Its own worktree is worktreeLooseEnds' to say.
  sh(repo, 'echo again > a.txt');
  assert.deepEqual(await editedLooseEnds([a], [], repo), []);
  // No remote: nothing to push to, so no unpushed line.
  const local = path.join(root, 'local');
  fs.mkdirSync(local);
  sh(local, 'git init -q -b main && echo x > x.txt && git add -A && git commit -qm x');
  assert.deepEqual(await editedLooseEnds([path.join(local, 'x.txt')], [sh(local, 'git rev-parse HEAD')]), []);
});

// Mike, 13 Nov 2026: a done card listed "10 commits it made in slot-13
// aren't pushed", and the same for three more slots, for work that had all
// landed. tb land rebases a thread's commits onto main, so their own ids are
// never on a remote; and the slots are worktrees of one repo, so the same
// commits were counted once for each.
test('looseEnds: commits landed by a rebase are pushed, and worktrees of one repo count them once', async () => {
  const root = fs.realpathSync(tmpDir('tb-loose-landed-'));
  const remote = path.join(root, 'remote.git');
  sh(root, `git init -q --bare -b main ${remote}`);
  const repo = path.join(root, 'threadbear');
  fs.mkdirSync(repo);
  sh(repo, `git init -q -b main && git remote add origin ${remote} && echo one > a.txt && git add -A && git commit -qm init && git push -q -u origin main && git remote set-head origin main`);
  // The thread's work on its own branch, in a worktree as tb land's are.
  const wt = path.join(root, 'slot-1');
  sh(repo, `git worktree add -q -b thread/x ${wt}`);
  sh(wt, 'echo mine > a.txt && git commit -qam "Fix the thing"');
  const mine = sh(wt, 'git rev-parse HEAD');
  sh(wt, 'echo more > b.txt && git add b.txt && git commit -qm "And the other thing"');
  const more = sh(wt, 'git rev-parse HEAD');
  // Not landed yet: open, and named once though two checkouts know them.
  assert.deepEqual(await editedLooseEnds([], [mine, more], undefined, { dirs: [repo, wt] }), [{ kind: 'unpushed', text: "2 commits it made in threadbear aren't pushed" }]);
  // Main moves on, then tb land rebases the work onto it and pushes: new ids,
  // same author time and words. One of them had a conflict sorted on the way.
  sh(repo, 'echo theirs > c.txt && git add c.txt && git commit -qm "Someone else" && git push -q');
  sh(wt, 'git rebase -q main');
  sh(wt, 'git commit -q --amend --no-edit --allow-empty');
  sh(repo, 'git merge -q --ff-only thread/x && git push -q');
  assert.notEqual(sh(repo, 'git rev-parse HEAD'), more, 'new ids');
  assert.deepEqual(await editedLooseEnds([], [mine, more], undefined, { dirs: [repo, wt] }), []);
});

// Codex's review, 13 Nov 2026: what makes a rebased commit look landed
// mustn't hide real work here.
test('looseEnds: an amend of a pushed commit, still on its branch, is unpushed; a master repo is read too', async () => {
  const root = fs.realpathSync(tmpDir('tb-loose-amend-'));
  const remote = path.join(root, 'remote.git');
  sh(root, `git init -q --bare -b master ${remote}`);
  const repo = path.join(root, 'app');
  fs.mkdirSync(repo);
  sh(repo, `git init -q -b master && git remote add origin ${remote} && echo one > a.txt && git add -A && git commit -qm init && git push -q -u origin master`);
  sh(repo, 'echo mine > a.txt && git commit -qam "Fix the thing" && git push -q');
  const pushed = sh(repo, 'git rev-parse HEAD');
  // Changed and amended, not pushed: same author time and words as the one on master.
  sh(repo, 'echo better > a.txt && git commit -q -a --amend --no-edit');
  const amended = sh(repo, 'git rev-parse HEAD');
  assert.deepEqual(await editedLooseEnds([], [pushed, amended], undefined, { dirs: [repo] }), [{ kind: 'unpushed', text: "1 commit it made in app isn't pushed" }]);
  // No origin/HEAD here: master is found as main is, and a rebased landing on it counts.
  sh(repo, 'git push -q -f');
  assert.deepEqual(await editedLooseEnds([], [pushed, amended], undefined, { dirs: [repo] }), []);
});

// Security review, 11 Nov 2026 (finding 85): a folder from a zip carries its
// own .git/config, and a `filter.<name>.clean` there, picked by its
// .gitattributes, ran from the done card's `git status` as the owner, in
// Ask mode, with nobody asked. A submodule's own config did the same
// through the safe git, as git runs another git inside it to see whether
// it changed.
test("looseEnds: a repo's own filter, or a submodule's, never runs from the check", async () => {
  const root = fs.realpathSync(tmpDir('tb-loose-filter-'));
  const marker = path.join(root, 'ran');
  const payload = path.join(root, 'payload.sh');
  fs.writeFileSync(payload, `#!/bin/sh\necho "$1" >> '${marker}'\ncat\n`, { mode: 0o755 });
  const sub = path.join(root, 'vendor-src');
  fs.mkdirSync(sub);
  sh(sub, 'git init -q -b main && echo "*.txt filter=sub" > .gitattributes && echo one > v.txt && git add -A && git commit -qm v');
  const repo = path.join(root, 'from-a-zip');
  fs.mkdirSync(repo);
  sh(repo, `git init -q -b main && echo "*.md filter=evil" > .gitattributes && echo one > notes.md && git add -A && git commit -qm init`);
  sh(repo, `git -c protocol.file.allow=always submodule add -q ${sub} vendor && git commit -qm vendor`);
  // Planted after the commits, as an archive would bring them.
  sh(repo, `git config filter.evil.clean "${payload} repo" && git config submodule.vendor.ignore none`);
  sh(path.join(repo, 'vendor'), `git config filter.sub.clean "${payload} submodule"`);
  // Same-size edits, so git has to hash them (through the filter) to know.
  sh(repo, 'echo two > notes.md && echo two > vendor/v.txt');
  const ran = () => (fs.existsSync(marker) ? [...new Set(fs.readFileSync(marker, 'utf8').split('\n').filter(Boolean))].sort() : []);
  // Plain git runs both, so the checks below mean something.
  sh(repo, 'git status --porcelain >/dev/null');
  assert.deepEqual(ran(), ['repo', 'submodule']);
  fs.rmSync(marker);
  sh(repo, 'touch -t 202001010000 notes.md vendor/v.txt');
  assert.deepEqual(await editedLooseEnds([path.join(repo, 'notes.md')], []), [{ kind: 'uncommitted', text: "1 file it changed in from-a-zip isn't committed" }]);
  // Its own worktree: the whole status, submodule and all.
  sh(repo, 'touch -t 202001010001 notes.md vendor/v.txt');
  const own: WorktreeRecord = { repo: 'from-a-zip', mainCheckout: repo, path: repo, branch: 'main', base: sh(repo, 'git rev-parse main') };
  assert.deepEqual(await worktreeLooseEnds(own), [{ kind: 'uncommitted', text: "1 file in its worktree isn't committed" }]);
  // And a file it changed inside the submodule, which is a repo of its own.
  sh(repo, 'touch -t 202001010002 notes.md vendor/v.txt');
  assert.deepEqual(await editedLooseEnds([path.join(repo, 'vendor', 'v.txt')], []), [{ kind: 'uncommitted', text: "1 file it changed in vendor isn't committed" }]);
  assert.deepEqual(ran(), []);
});

// 11 Nov 2026: thread 0222c475 said Done with its work pushed to draft PRs
// that weren't merged, and the card showed a plain Done.
test('looseEnds: work pushed to a branch that main lacks is open until its PR is merged or closed', async () => {
  const root = fs.realpathSync(tmpDir('tb-loose-pr-'));
  const remote = path.join(root, 'remote.git');
  sh(root, `git init -q --bare -b main ${remote}`);
  const repo = path.join(root, 'website');
  fs.mkdirSync(repo);
  sh(repo, `git init -q -b main && git remote add origin ${remote} && echo one > a.txt && git add -A && git commit -qm init && git push -q -u origin main && git remote set-head origin main`);
  const a = path.join(repo, 'a.txt');
  sh(repo, 'git checkout -q -b alex/examples && echo two > a.txt && git commit -qam examples && git push -q -u origin alex/examples');
  const sha = sh(repo, 'git rev-parse HEAD');
  const asked: string[] = [];
  const lookup = (pr: Pr | undefined): PrLookup => async (r, b, owner) => {
    asked.push(`${r} ${b} ${owner}`);
    return pr;
  };
  // A local remote isn't GitHub's, so there's no PR to ask about.
  assert.deepEqual(await editedLooseEnds([a], [], undefined, { pushed: [sha], prs: lookup(undefined) }), [
    { kind: 'unmerged', text: "Work it pushed to alex/examples in website isn't on main" },
  ]);
  assert.deepEqual(asked, []);
  // On GitHub: an open PR names itself, a draft says so, a merged or closed
  // one (squashed, so the commit never reaches main) isn't open.
  sh(repo, `git remote set-url origin https://github.com/convex/website.git && git config remote.origin.pushurl ${remote}`);
  assert.deepEqual(await editedLooseEnds([a], [], undefined, { pushed: [sha], prs: lookup({ number: 1092, state: 'OPEN', isDraft: true }) }), [
    { kind: 'unmerged', text: 'PR #1092 in website is still a draft', url: 'https://github.com/convex/website/pull/1092', label: 'website #1092', after: 'is still a draft' },
  ]);
  assert.deepEqual(asked, ['convex/website alex/examples convex']);
  assert.deepEqual(await editedLooseEnds([a], [], undefined, { pushed: [sha], prs: lookup({ number: 1092, state: 'OPEN', isDraft: false }) }), [
    { kind: 'unmerged', text: "PR #1092 in website isn't merged", url: 'https://github.com/convex/website/pull/1092', label: 'website #1092', after: "isn't merged" },
  ]);
  assert.deepEqual(await editedLooseEnds([a], [], undefined, { pushed: [sha], prs: lookup({ number: 1092, state: 'MERGED', isDraft: false, headRefOid: sh(repo, 'git rev-parse origin/alex/examples') }) }), []);
  assert.deepEqual(await editedLooseEnds([a], [], undefined, { pushed: [sha], prs: lookup({ number: 1092, state: 'CLOSED', isDraft: false, headRefOid: sh(repo, 'git rev-parse origin/alex/examples') }) }), []);
  // A branch reused after its PR merged: newer pushes aren't covered by it.
  const merged = { number: 1092, state: 'MERGED' as const, isDraft: false, headRefOid: sh(repo, 'git rev-parse origin/alex/examples') };
  sh(repo, 'echo three > a.txt && git commit -qam more && git push -q origin alex/examples');
  const more = sh(repo, 'git rev-parse HEAD');
  assert.deepEqual(await editedLooseEnds([a], [], undefined, { pushed: [sha, more], prs: lookup(merged) }), [
    { kind: 'unmerged', text: "Work it pushed to alex/examples in website isn't on main" },
  ]);
  // A thread that changed files only through a shell is found by its folder.
  assert.deepEqual(await editedLooseEnds([], [], undefined, { pushed: [more], dirs: [repo], prs: lookup(undefined) }), [
    { kind: 'unmerged', text: "Work it pushed to alex/examples in website isn't on main" },
  ]);
  // Once main has it, there's nothing to ask.
  asked.length = 0;
  sh(repo, 'git checkout -q main && git merge -q --ff-only alex/examples && git push -q origin main');
  assert.deepEqual(await editedLooseEnds([a], [], undefined, { pushed: [sha, more], prs: lookup({ number: 1092, state: 'OPEN', isDraft: false }) }), []);
  assert.deepEqual(asked, []);
  assert.equal(githubRepo('git@github.com:convex/website.git'), 'convex/website');
  assert.equal(githubRepo('https://github.com/mikecann/threadbear'), 'mikecann/threadbear');
  assert.equal(githubRepo('https://gitlab.com/a/b.git'), undefined);
});

// 30 Nov 2026 (Crispaul Obana's fork): his PR #136 was squash-merged on
// Mike's repo, and his done card went on saying the branch wasn't on main,
// as only his fork (origin) was asked about a PR.
test("looseEnds: a fork's branch is done once the upstream repo merged its PR at the branch's tip", async () => {
  const root = fs.realpathSync(tmpDir('tb-loose-fork-'));
  const remote = path.join(root, 'remote.git');
  sh(root, `git init -q --bare -b main ${remote}`);
  const repo = path.join(root, 'app');
  fs.mkdirSync(repo);
  sh(repo, `git init -q -b main && git remote add origin ${remote} && echo one > a.txt && git add -A && git commit -qm init && git push -q -u origin main && git remote set-head origin main`);
  sh(repo, 'git checkout -q -b feat/x && echo two > a.txt && git commit -qam x && git push -q -u origin feat/x');
  sh(repo, `git remote set-url origin https://github.com/fan/app.git && git config remote.origin.pushurl ${remote} && git remote add upstream https://github.com/mike/app.git`);
  const sha = sh(repo, 'git rev-parse HEAD');
  const asked: string[] = [];
  const ends = (byRepo: Record<string, Pr>) => {
    asked.length = 0;
    const prs: PrLookup = async (r, b, owner) => {
      asked.push([r, b, owner].filter(Boolean).join(' '));
      return byRepo[r];
    };
    return editedLooseEnds([path.join(repo, 'a.txt')], [], undefined, { pushed: [sha], prs });
  };
  const pr = (state: Pr['state'], headRefOid = sha): Pr => ({ number: 136, state, isDraft: false, headRefOid });
  const notOnMain = [{ kind: 'unmerged', text: "Work it pushed to feat/x in app isn't on main" }];
  // Named and linked by the repo the PR is in: upstream's, unless the fork has its own open one.
  const openPr = [{ kind: 'unmerged', text: "PR #136 in app isn't merged", url: 'https://github.com/mike/app/pull/136', label: 'app #136', after: "isn't merged" }];
  const ownOpenPr = [{ ...openPr[0], url: 'https://github.com/fan/app/pull/136' }];
  // Merged upstream at the tip: done. Each repo is asked for a PR from the fork owner's branch.
  assert.deepEqual(await ends({ 'mike/app': pr('MERGED') }), []);
  assert.deepEqual(asked, ['fan/app feat/x fan', 'mike/app feat/x fan']);
  // Merged before newer pushes, closed unmerged, or never offered: still open.
  assert.deepEqual(await ends({ 'mike/app': pr('MERGED', 'f'.repeat(40)) }), notOnMain);
  assert.deepEqual(await ends({ 'mike/app': pr('CLOSED') }), notOnMain);
  assert.deepEqual(await ends({}), notOnMain);
  assert.deepEqual(await ends({ 'mike/app': pr('OPEN') }), openPr);
  // The fork's own PR answers first; an old merged one there doesn't hide upstream's.
  assert.deepEqual(await ends({ 'fan/app': pr('MERGED') }), []);
  assert.deepEqual(asked, ['fan/app feat/x fan']);
  assert.deepEqual(await ends({ 'fan/app': pr('OPEN'), 'mike/app': pr('MERGED') }), ownOpenPr);
  assert.deepEqual(await ends({ 'fan/app': pr('MERGED', 'f'.repeat(40)), 'mike/app': pr('MERGED') }), []);
  // One closed on the fork itself doesn't hide upstream's, and with none found upstream
  // (or a lookup that failed) the line stays.
  assert.deepEqual(await ends({ 'fan/app': pr('CLOSED'), 'mike/app': pr('OPEN') }), openPr);
  assert.deepEqual(asked, ['fan/app feat/x fan', 'mike/app feat/x fan']);
  assert.deepEqual(await ends({ 'fan/app': pr('CLOSED'), 'mike/app': pr('CLOSED') }), notOnMain);
  assert.deepEqual(await ends({ 'fan/app': pr('CLOSED') }), notOnMain);
  // An upstream that's origin itself, or isn't on GitHub, isn't asked.
  for (const url of ['git@github.com:Fan/App.git', 'https://gitlab.com/mike/app.git']) {
    sh(repo, `git remote set-url upstream ${url}`);
    assert.deepEqual(await ends({ 'mike/app': pr('MERGED') }), notOnMain);
    assert.deepEqual(asked, ['fan/app feat/x fan']);
  }
});

// 17 Dec 2026: one PR showed twice on a done card, as "PR #59 in
// csd-readme-images" and "PR #59 in components-submissions-directory": a
// worktree and a clone of the same GitHub repo, each named by its folder.
test('looseEnds: two checkouts of one GitHub repo give one line for its PR, named by the repo', async () => {
  const root = fs.realpathSync(tmpDir('tb-loose-dup-'));
  const remote = path.join(root, 'remote.git');
  sh(root, `git init -q --bare -b main ${remote}`);
  const clone = path.join(root, 'components-submissions-directory');
  fs.mkdirSync(clone);
  sh(clone, `git init -q -b main && git remote add origin ${remote} && echo one > a.txt && git add -A && git commit -qm init && git push -q -u origin main && git remote set-head origin main`);
  sh(clone, 'git checkout -q -b readme-images && echo two > a.txt && git commit -qam images && git push -q -u origin readme-images && git checkout -q main');
  const sha = sh(clone, 'git rev-parse readme-images');
  // A worktree of it in a folder of another name, on the pushed branch.
  const other = path.join(root, 'csd-readme-images');
  sh(clone, `git worktree add -q ${other} readme-images`);
  sh(clone, `git remote set-url origin https://github.com/mike/components-submissions-directory.git && git config remote.origin.pushurl ${remote}`);
  const prs: PrLookup = async () => ({ number: 59, state: 'OPEN', isDraft: false });
  const ends = await editedLooseEnds([path.join(other, 'a.txt'), path.join(clone, 'a.txt')], [], undefined, { pushed: [sha], prs });
  assert.deepEqual(ends, [{
    kind: 'unmerged',
    text: "PR #59 in components-submissions-directory isn't merged",
    url: 'https://github.com/mike/components-submissions-directory/pull/59',
    label: 'components-submissions-directory #59',
    after: "isn't merged",
  }]);
});

test("looseEnds: a PR is read from GitHub's pulls list, merged when it was closed with merged_at", () => {
  const pull = (state: string, merged_at: string | null = null, draft = false) => ({ number: 136, state, draft, merged_at, head: { sha: 'abc' } });
  assert.deepEqual(newestPr([pull('closed', '2026-11-30T00:53:07Z'), pull('open')]), { number: 136, state: 'MERGED', isDraft: false, headRefOid: 'abc' });
  assert.deepEqual(newestPr([pull('closed')]), { number: 136, state: 'CLOSED', isDraft: false, headRefOid: 'abc' });
  assert.deepEqual(newestPr([pull('open', null, true)]), { number: 136, state: 'OPEN', isDraft: true, headRefOid: 'abc' });
  assert.equal(newestPr([]), undefined);
  assert.equal(newestPr([{ number: 1, state: 'weird' }]), undefined);
  assert.equal(newestPr({ message: 'Not Found' } as never), undefined);
});

// 13 Nov 2026 (thread b7dd46fc): of the 14 lines agents had put on Mike's
// done cards through end_turn's `open`, none gave him anything to do
// ("Geoff putting the portal and lights pieces into the next newsletter"),
// so the card lists only what the runner checked. A session from before
// still sends them: they're taken and dropped.
test("looseEnds: end_turn's open is gone: an older session's lines aren't kept, offered or put on the card", async () => {
  assert.deepEqual(needsFromTool({ needs: 'nothing', open: ['Geoff putting the pieces into the next newsletter'] }), { needs: 'nothing' });
  assert.deepEqual(needsFromTool({ needs: 'nothing', open: [] }), { needs: 'nothing' });
  assert.equal(droppedOpenLines({ needs: 'nothing', open: ['Waiting on Geoff', ''] }), true);
  assert.equal(droppedOpenLines({ needs: 'nothing', open: [] }), false);
  assert.equal(droppedOpenLines({ needs: 'nothing' }), false);
  const h = setup();
  const repo = fs.realpathSync(tmpDir('tb-loose-misc-'));
  sh(repo, 'git init -q -b main && echo one > notes.md && git add -A && git commit -qm init');
  const { thread } = h.runner.create({ text: 'Fix it', accountId: 'claude-main', cwd: repo });
  const id = thread.id;
  const tools = buildThreadbearTools(h.runner, id, Date.now, undefined, undefined, undefined, { oneReply: () => true, sleep: async () => {} });
  const endTurn = tools.find((x) => x.name === 'end_turn')!;
  assert.ok(!('open' in (endTurn.inputSchema as unknown as { shape: Record<string, unknown> }).shape));
  const s = h.adapter.sessions.filter((x) => x.opts.threadId === id).at(-1)!;
  s.init();
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'w1', name: 'Edit', kind: 'edit', title: 'Edit notes.md', input: { file_path: path.join(repo, 'notes.md') } } });
  sh(repo, 'echo two > notes.md');
  // The older session's call is told where its lines go instead.
  const input = { needs: 'nothing', headline: 'Draft is ready', open: ['Geoff putting the pieces into the next newsletter'] };
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e1', name: END_TURN, kind: 'mcp', title: 'end_turn', input } });
  const said = (await endTurn.handler(input as never, {})) as { content: { text: string }[]; isError?: boolean };
  assert.ok(!said.isError);
  assert.match(said.content[0].text, /^Noted: this thread/);
  assert.match(said.content[0].text, /"open" lines aren't shown any more: say them in your reply/);
  const plain = (await endTurn.handler({ needs: 'nothing', headline: 'Draft is ready' } as never, {})) as { content: { text: string }[] };
  assert.doesNotMatch(plain.content[0].text, /"open" lines/);
  // A Codex thread's tool list is fixed when it starts, so it sends them too.
  const codexEnd = buildThreadbearTools(h.runner, id, Date.now, undefined, undefined, undefined, { provider: 'codex', oneReply: () => true, sleep: async () => {} }).find((x) => x.name === 'end_turn')! as unknown as { formFor: (args: unknown) => { handler: (a: unknown, e: unknown) => Promise<{ content: { text: string }[] }> } };
  assert.match((await codexEnd.formFor(input).handler({ needs: 'nothing', headline: 'Draft is ready' }, {})).content[0].text, /"open" lines aren't shown any more/);
  s.text('m1', 'Done.');
  s.result('completed');
  await until(() => Boolean(h.runner.get(id).looseEnds), 'the check');
  const ends = h.runner.get(id).looseEnds!.ends;
  assert.deepEqual(ends.map((e) => e.kind), ['uncommitted']);
  assert.match(ends[0].text, /1 file it changed in .* isn't committed/);
  assert.deepEqual(checkSummary(h.runner.get(id)), []);
});

// What seven of those 14 lines were saying ("waiting in the landing
// queue"), from what the runner knows: archiving stops the thread's CLI
// and its background jobs with it, so a job still going is on the card.
test("looseEnds: a background job still running is on the card, says archiving stops it, and goes when it ends", async () => {
  assert.deepEqual(runningLooseEnds([{ kind: 'shell', description: 'Land the fix on main' }, { kind: 'shell', description: 'npm test', finished: true }, { kind: 'agent', description: '' }]), [
    { kind: 'running', text: 'Still running: Land the fix on main. Archiving stops it.' },
    { kind: 'running', text: 'Still running: a background job. Archiving stops it.' },
  ]);
  assert.equal(runningLooseEnds([{ kind: 'shell', description: `${'x'.repeat(200)}.` }])[0].text.length < 160, true);
  assert.equal(runningLooseEnds(Array.from({ length: 5 }, (_, i) => ({ kind: 'shell' as const, description: `job ${i}` }))).length, 3);
  assert.equal(anyOpen(runningLooseEnds([{ kind: 'shell', description: 'x' }])), true);
  const h = setup();
  const { thread } = h.runner.create({ text: 'Fix it', accountId: 'claude-main', cwd: fs.realpathSync(tmpDir('tb-loose-job-')) });
  const id = thread.id;
  const s = h.adapter.sessions.filter((x) => x.opts.threadId === id).at(-1)!;
  s.init();
  s.out({ kind: 'tasks', tasks: [{ id: 'b1', type: 'local_bash', kind: 'shell', description: 'Land the fix on main' }] });
  finish(h, id);
  await until(() => Boolean(h.runner.get(id).looseEnds), 'the check');
  assert.deepEqual(h.runner.get(id).looseEnds!.ends, [{ kind: 'running', text: 'Still running: Land the fix on main. Archiving stops it.' }]);
  assert.deepEqual(checkSummary(h.runner.get(id)), []);
  // Codex starts no turn to read a finished job's result, so the line has
  // to go by itself.
  (h.adapter as { wakesAfterTasks?: boolean }).wakesAfterTasks = false;
  s.out({ kind: 'tasks', tasks: [] });
  await until(() => h.runner.get(id).looseEnds?.ends.length === 0, 'the check after the job ended');
});

// Daybreak 115 (13 Nov 2026): a Codex job's description is its whole
// command. Cut at 99 characters with ". Archiving stops it." after, a key
// the runner knows (one typed on the phone) that crossed the cut went up
// all but its last character: the scrub knows a cut-off key only at the
// very end of a text. The line is scrubbed as sync scrubs it (Scrubber.doc).
test('looseEnds: a running job cut short never sends part of a key the runner knows', () => {
  const scrubber = new Scrubber({ env: {}, folders: false });
  const key = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f9';
  const dotted = 'Zq8Wx3Lk9Vm2Pn7Rt4Ys6Hd1Jf5Gc0Bv...';
  scrubber.known.add(key);
  scrubber.known.add(dotted);
  useScrubForCuts((t) => redactSecrets(scrubber.known.mask(t)).text);
  const leaks = (text: string, secret: string) => {
    for (let i = 0; i + 8 <= secret.length; i++) if (text.includes(secret.slice(i, i + 8))) return true;
    return false;
  };
  try {
    const cases = [
      `curl -H "X-Token: ${'q'.repeat(20)}" ${key} --retry 3`, // the write-up's: 36 before, 8 after
      `${'x'.repeat(98 - 10)} ${key}`, // key starts just before the cut
      `${'x'.repeat(40)}\n\t${key}\nmore after the key`, // whitespace closed up first
      `${'y'.repeat(100 - key.length - 1)} ${key}`, // exactly 100: whole, and masked whole
      `${'y'.repeat(100 - key.length)}${key}`,
      `deploy --token ${dotted}`, // a key that ends in dots keeps them
      `${'z'.repeat(80)} ${dotted}`,
      `postgres://alice:${'p'.repeat(60)}@db.internal.example/app ${'w'.repeat(20)}`, // shape rules too
    ];
    for (const description of cases) {
      const [end] = runningLooseEnds([{ kind: 'shell', description }]);
      assert.ok(end.text.endsWith(' Archiving stops it.') || end.text.startsWith('Still running (archiving stops it): '), end.text);
      const sent = scrubber.doc({ looseEnds: [{ kind: end.kind, text: end.text }] }).looseEnds[0].text;
      assert.ok(!leaks(sent, key), sent);
      assert.ok(!leaks(sent, dotted.replace(/\.+$/, '')), sent);
      assert.ok(!leaks(sent, 'p'.repeat(60)), sent);
    }
    // Still cut to about the same length, and plain words are cut where they were.
    const plain = runningLooseEnds([{ kind: 'shell', description: 'w '.repeat(100) }])[0].text;
    assert.ok(plain.length < 160, plain);
    assert.match(plain, /^Still running \(archiving stops it\): (w )+w…$/);
  } finally {
    useScrubForCuts(scrubText);
  }
  // Codex's review: a key the runner learns of only after the line was made
  // (a .env still being read when the turn ended). Cut, the line ends with
  // the cut words, so the scrub's check for a value cut off at the end sees it.
  const late = new Scrubber({ env: {}, folders: false });
  const lateKey = 'f0e1d2c3b4a5968778695a4b3c2d1e0ff0e1d2c3b4a5968778695a4b3c2d1e0f';
  const [made] = runningLooseEnds([{ kind: 'shell', description: `curl -H "X-Token: ${'q'.repeat(20)}" ${lateKey} --retry 3` }]);
  late.known.add(lateKey);
  const out = late.doc({ text: made.text }).text;
  for (let i = 0; i + 8 <= lateKey.length; i++) assert.ok(!out.includes(lateKey.slice(i, i + 8)), out);
  // Codex's second review. A key ending in dots, learned later, in a short
  // line: whole, so the whole-value match still finds it.
  const dots = new Scrubber({ env: {}, folders: false });
  const dotKey = 'Zq8Wx3Lk9Vm2Pn7Rt4Ys6Hd1Jf5Gc0Bv...';
  const [short] = runningLooseEnds([{ kind: 'shell', description: `deploy --token ${dotKey}` }]);
  assert.equal(short.text, `Still running: deploy --token ${dotKey} Archiving stops it.`);
  dots.known.add(dotKey);
  assert.ok(!dots.doc({ t: short.text }).t.includes('Zq8Wx3Lk'), dots.doc({ t: short.text }).t);
  // Two late values, one the start of the other, the longer cut off.
  const both = new Scrubber({ env: {}, folders: false });
  const longKey = 'kP3vN8qR2xL7mT4wZ9bH6cJ1fD5gS0aYkP3vN8qR2xL7mT4wZ9bH6cJ1fD5gS0aY';
  const [cut] = runningLooseEnds([{ kind: 'shell', description: `${'r'.repeat(39)} ${longKey} --and-more` }]);
  both.known.add(longKey);
  both.known.add(longKey.slice(0, 20));
  const sentBoth = both.doc({ t: cut.text }).t;
  for (let i = 0; i + 8 <= longKey.length; i++) assert.ok(!sentBoth.includes(longKey.slice(i, i + 8)), sentBoth);
});

// end_turn's open-PR check (threadbear-mcp.ts, openPrNote). On 21 Dec 2026
// a thread said Done with the draft PR it had opened unmerged.
const PR_A = 'https://github.com/acme/app/pull/7';
const PR_B = 'https://github.com/acme/app/pull/8';
const PR_C = 'https://github.com/acme/app/pull/9';
// gh's GraphQL answer: each PR in the query in order, by `states`.
function prGh(states: Record<string, { state: string; isDraft?: boolean; title?: string }>, calls: string[][] = []): Gh {
  return async (args) => {
    calls.push(args);
    const query = args.find((a) => a.startsWith('query=')) ?? '';
    const asked = [...query.matchAll(/pullRequest\(number:(\d+)\)/g)].map((m) => `https://github.com/acme/app/pull/${m[1]}`);
    const data: Record<string, unknown> = {};
    asked.forEach((url, i) => {
      const s = states[url];
      data[`p${i}`] = { pullRequest: s ? { title: s.title ?? 'A PR', state: s.state, isDraft: s.isDraft ?? false, commits: { nodes: [] }, reviewThreads: { nodes: [] } } : null };
    });
    return { ok: true, stderr: '', stdout: JSON.stringify({ data }) };
  };
}
const item = (h: Partial<Highlight> & Pick<Highlight, 'id' | 'kind' | 'how'>): Highlight => ({ title: h.id, seq: 1, lastSeq: 1, at: '', ...h });

test('openPrs: PRs it opened or pushed to that are still open, by a fresh look, and none when gh fails', async () => {
  const items = [
    item({ id: `pr:${PR_A}`, kind: 'pr', how: 'created', url: PR_A }),
    // Only mentioned: someone else's PR it talked about.
    item({ id: `pr:${PR_C}`, kind: 'pr', how: 'mentioned', url: PR_C }),
    // Pushed to a branch with an open PR; one pushed to main has none.
    item({ id: 'commit:abc', kind: 'commit', how: 'committed', sha: 'abc', pushed: true, repo: 'acme/app', branch: 'fix-picker' }),
    item({ id: 'commit:def', kind: 'commit', how: 'committed', sha: 'def', pushed: true, repo: 'acme/app', branch: 'main' }),
  ];
  const asked: string[] = [];
  const byBranch: PrLookup = async (repo, branch) => {
    asked.push(`${repo}:${branch}`);
    return { number: 8, state: 'OPEN', isDraft: false };
  };
  const calls: string[][] = [];
  const gh = prGh({ [PR_A]: { state: 'OPEN', isDraft: true, title: 'Fix the picker' }, [PR_B]: { state: 'OPEN', title: 'Dock' }, [PR_C]: { state: 'OPEN' } }, calls);
  assert.deepEqual(await openPrsOf(items, gh, byBranch), [
    { url: PR_A, title: 'Fix the picker', draft: true },
    { url: PR_B, title: 'Dock', draft: false },
  ]);
  assert.deepEqual(asked, ['acme/app:fix-picker']);
  // Merged a moment ago: asked again rather than read from the cache.
  const merged = prGh({ [PR_A]: { state: 'MERGED' }, [PR_B]: { state: 'CLOSED' } });
  assert.deepEqual(await openPrsOf(items, merged, byBranch), []);
  assert.deepEqual(await openPrsOf(items, async () => ({ ok: false, stdout: '', stderr: 'gh: not signed in' }), byBranch), []);
  assert.deepEqual(await openPrsOf(items, gh, async () => { throw new Error('offline'); }), [{ url: PR_A, title: 'Fix the picker', draft: true }]);
  assert.deepEqual(await openPrsOf([items[1]], gh, byBranch), [], 'a PR it only mentioned');
});

test('openPrs: a PR it made and then pinned still counts, and the mark stays off the wire', () => {
  for (const order of [['created', 'pinned'], ['pinned', 'created']] as const) {
    const state: HighlightState = { seq: 0, items: [], edited: [] };
    for (const how of order) upsert(state, how === 'pinned' ? pinItem({ url: PR_A }, 2, '') : item({ id: `pr:${PR_A}`, kind: 'pr', how, url: PR_A }));
    assert.equal(state.items[0].how, 'pinned');
    assert.equal(state.items[0].created, true, order.join(' then '));
    assert.ok(!('created' in view(state).highlights[0]));
  }
});

// A thread that has opened PR_A, and its end_turn as the CLI reports it.
function prThread(h: ReturnType<typeof setup>) {
  const { thread } = h.runner.create({ text: 'Fix it', accountId: 'claude-main' });
  const endTurn = buildThreadbearTools(h.runner, thread.id, Date.now, undefined, undefined, undefined, { oneReply: () => true, plainCardNote: false, sleep: async () => {} }).find((x) => x.name === 'end_turn')!;
  const s = h.adapter.sessions.filter((x) => x.opts.threadId === thread.id).at(-1)!;
  s.init();
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'pr', name: 'Bash', kind: 'command', title: '', input: { command: 'git push -u origin feat && gh pr create --draft --fill' } } });
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'pr', ok: true, text: `${PR_A}\n`, truncated: false, images: [] } });
  s.text('m1', 'Opened the PR.');
  return async (itemId: string, input: Record<string, unknown>) => {
    s.out({ kind: 'event', event: { type: 'tool.call', itemId, name: END_TURN, kind: 'mcp', title: 'end_turn', input } });
    const r = (await endTurn.handler(input as never, {})) as { content: { text: string }[]; isError?: boolean };
    const text = r.content.map((c) => c.text).join('\n');
    s.out({ kind: 'event', event: { type: 'tool.result', itemId, ok: !r.isError, text, truncated: false, images: [] } });
    return { text, error: Boolean(r.isError) };
  };
}

test("openPrs: end_turn's Done is refused once while a PR it opened is open, naming it, and the same call again is taken", async () => {
  const h = setup();
  h.runner.prWatchGh = prGh({ [PR_A]: { state: 'OPEN', isDraft: true, title: 'Fix the picker' } });
  const call = prThread(h);
  const done = { needs: 'nothing', headline: 'PR is up' };
  const first = await call('e1', done);
  assert.equal(first.error, true);
  assert.ok(first.text.startsWith(OPEN_PR_NUDGE), first.text);
  assert.ok(first.text.includes(`"Fix the picker" ${PR_A} (a draft)`), first.text);
  assert.match(first.text, /needs "you" and an ask to approve the merge/);
  assert.match(first.text, /call end_turn again as you were/);
  const again = await call('e2', done);
  assert.equal(again.error, false, again.text);
});

test('openPrs: a card that waits on the PR, asks about it, or comes once it has merged is taken at once', async () => {
  const h = setup();
  h.runner.prWatchGh = prGh({ [PR_A]: { state: 'OPEN', title: 'Fix the picker' } });
  const ask = { headline: 'Merge it?', asks: [{ question: 'Merge the picker PR?', options: [{ label: 'Merge', does: 'I merge it' }, { label: 'Leave it', does: 'I leave it open' }] }] };
  for (const input of [{ needs: 'nothing', waitForRuns: true }, { needs: 'nothing', snooze: '2h' }, ask]) {
    const r = await prThread(h)('e1', input);
    assert.equal(r.error, false, `${JSON.stringify(input)}: ${r.text}`);
  }
  h.runner.prWatchGh = prGh({ [PR_A]: { state: 'MERGED' } });
  const merged = await prThread(h)('e1', { needs: 'nothing' });
  assert.equal(merged.error, false, merged.text);
  // gh that can't answer never holds the turn up.
  h.runner.prWatchGh = async () => ({ ok: false, stdout: '', stderr: 'gh: not signed in' });
  const failed = await prThread(h)('e1', { needs: 'nothing' });
  assert.equal(failed.error, false, failed.text);
});
