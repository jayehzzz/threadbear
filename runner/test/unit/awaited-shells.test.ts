// A turn that ends without end_turn while a shell it started runs is waiting
// on that shell, not on Mike: no needsYou (so no notification or phone push)
// until the CLI wakes for its result or the wake grace passes without one.
// OpenCode tells the model "end your response; you will be resumed" when it
// moves a long command to the background, and Gemini did just that (27 Nov
// 2026, dafafece), landing in Mike's Inbox and on his phone mid-work.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeHarness, tick } from '../helpers/fakes.ts';
import { latestMessages } from '../../src/runner/card-review.ts';
import { SILENT_WAKE_GAVE_UP_NOTE, SILENT_WAKE_MESSAGE, SILENT_WAKE_REASON } from '../../src/runner/carry-on.ts';

const END_TURN = 'mcp__threadbear__end_turn';
const SHELL = { id: 'sh_1', type: 'local_bash', kind: 'shell' as const, description: 'npm test' };

function start(h: ReturnType<typeof makeHarness>, text = 'Run the tests') {
  const id = h.runner.create({ text, accountId: 'claude-main' }).thread.id;
  const s = h.adapter.sessions.filter((x) => x.opts.threadId === id).at(-1)!;
  s.init();
  return { id, s };
}

test('a turn that ends without end_turn with its shell running stays unfinished until the shell and its wake grace are done', async () => {
  const h = makeHarness();
  const { id, s } = start(h);
  s.out({ kind: 'tasks', tasks: [SHELL] });
  s.text('m1', 'The tests are running in the background; I will check them when they finish.');
  s.result('completed');
  await tick();
  let t = h.runner.get(id);
  assert.equal(t.status, 'idle');
  assert.equal(t.needsYou, false, 'waiting on its own shell, not on Mike');
  assert.equal(t.waitState, 'job');
  // The shell ends: the CLI is about to wake for its result.
  s.out({ kind: 'tasks', tasks: [] });
  await tick();
  t = h.runner.get(id);
  assert.equal(t.needsYou, false, 'still unfinished in the wake grace');
  // No wake came: it's Mike's after all.
  h.clock.advance(16_000);
  await tick();
  t = h.runner.get(id);
  assert.equal(t.background, undefined);
  assert.equal(t.needsYou, true);
});

// 28 Nov 2026, c2df7d18: OpenCode's wake for a shell came after the grace,
// an update's handover let its CLI go, and the thread sat in the Inbox with
// no card. A CLI whose wakes can be lost (nudgesUnreadShells) is told to
// read the result instead; Claude's isn't (the test above).
function opencodeLike(h: ReturnType<typeof makeHarness>, graceMs?: number) {
  h.adapter.nudgesUnreadShells = true;
  if (graceMs) h.adapter.wakeGraceMs = graceMs;
}

test('a CLI that never wakes for its shell is nudged to read it, rather than leaving Mike a thread with no card', async () => {
  const h = makeHarness();
  opencodeLike(h);
  const { id, s } = start(h);
  s.out({ kind: 'tasks', tasks: [SHELL] });
  s.result('completed');
  await tick();
  s.out({ kind: 'tasks', tasks: [] });
  await tick();
  const before = s.sent.length;
  h.clock.advance(16_000);
  await tick();
  let t = h.runner.get(id);
  assert.equal(t.background, undefined);
  assert.equal(s.sent.length, before + 1);
  assert.match(s.sent.at(-1)!.text, /weren't woken to read its result:\n\n- npm test/);
  assert.ok(t.status === 'starting' || t.status === 'running', t.status);
  assert.equal(t.needsYou, false);
  // That turn ends with nothing said either: it's Mike's after all.
  s.result('completed');
  await tick();
  t = h.runner.get(id);
  assert.equal(t.needsYou, true);
  // Nudged once for it, not again.
  const sent = s.sent.length;
  h.clock.advance(60_000);
  await tick();
  assert.equal(s.sent.length, sent);
});

test('the nudge for an unread shell stops after three in a row, and Mike writing resets the count', async () => {
  const h = makeHarness();
  opencodeLike(h);
  const { id, s } = start(h);
  const round = async (n: number) => {
    s.out({ kind: 'tasks', tasks: [{ ...SHELL, id: `sh_${n}` }] });
    s.result('completed');
    await tick();
    s.out({ kind: 'tasks', tasks: [] });
    await tick();
    const before = s.sent.length;
    h.clock.advance(16_000);
    await tick();
    return s.sent.length > before;
  };
  assert.equal(await round(1), true);
  assert.equal(await round(2), true);
  assert.equal(await round(3), true);
  assert.match(s.sent.at(-1)!.text, /won't wake this thread for this again/);
  assert.equal(await round(4), false, 'no fourth nudge');
  assert.equal(h.runner.get(id).needsYou, true);
  h.runner.send(id, 'carry on');
  await tick();
  assert.equal(await round(5), true, 'counted afresh after Mike wrote');
});

test("an adapter's own wake grace (OpenCode's slow first words) holds the thread and the nudge that long", async () => {
  const h = makeHarness();
  opencodeLike(h, 90_000);
  const { id, s } = start(h);
  s.out({ kind: 'tasks', tasks: [SHELL] });
  s.result('completed');
  await tick();
  s.out({ kind: 'tasks', tasks: [] });
  await tick();
  const before = s.sent.length;
  h.clock.advance(30_000);
  await tick();
  assert.equal(h.runner.get(id).needsYou, false, 'still in its grace');
  assert.equal(s.sent.length, before, 'no nudge yet');
  // The wake turn comes at last and replies: no unread-shell nudge.
  s.out({ kind: 'cliTurn' });
  await tick();
  assert.equal(h.runner.get(id).status, 'running');
  h.clock.advance(90_000);
  await tick();
  assert.equal(s.sent.length, before);
  s.text('m2', 'Tests pass.');
  s.result('completed');
  await tick();
  assert.equal(h.runner.get(id).needsYou, true);
});

test('the wake turn that reads the result and ends with end_turn is what reaches Mike', async () => {
  const h = makeHarness();
  const { id, s } = start(h);
  s.out({ kind: 'tasks', tasks: [SHELL] });
  s.text('m1', 'Waiting on the tests.');
  s.result('completed');
  await tick();
  assert.equal(h.runner.get(id).needsYou, false);
  s.out({ kind: 'tasks', tasks: [] });
  s.out({ kind: 'cliTurn' });
  await tick();
  assert.equal(h.runner.get(id).status, 'running');
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e1', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'you', asks: [{ question: 'Ship it?' }] } } });
  s.text('m2', 'Tests pass.');
  s.result('completed');
  await tick();
  const t = h.runner.get(id);
  assert.equal(t.needsYou, true);
  assert.equal(t.waitState, 'needsYou');
});

test('a shell left after end_turn (a dev server for Mike) still lets the card reach him at once', async () => {
  const h = makeHarness();
  const { id, s } = start(h, 'Start the dev server');
  s.out({ kind: 'tasks', tasks: [{ ...SHELL, description: 'npm run dev' }] });
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e1', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'you', asks: [{ question: 'Does the page look right?' }] } } });
  s.text('m1', 'The dev server is up.');
  s.result('completed');
  await tick();
  const t = h.runner.get(id);
  assert.equal(t.needsYou, true);
  assert.equal(t.waitState, 'needsYou');
});

test('a shell from an earlier turn does not hold back a later turn that ends without end_turn', async () => {
  const h = makeHarness();
  const { id, s } = start(h, 'Start the dev server');
  s.out({ kind: 'tasks', tasks: [{ ...SHELL, description: 'npm run dev' }] });
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e1', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'nothing' } } });
  s.text('m1', 'Running.');
  s.result('completed');
  await tick();
  h.runner.send(id, 'What port is it on?');
  await tick();
  const s2 = h.adapter.sessions.filter((x) => x.opts.threadId === id).at(-1)!;
  s2.text('m2', 'Port 5173.');
  s2.result('completed');
  await tick();
  assert.equal(h.runner.get(id).needsYou, true);
});

test('a CLI that does not wake for its jobs (Codex) leaves a no-end_turn turn with Mike', async () => {
  const h = makeHarness();
  (h.adapter as { wakesAfterTasks?: boolean }).wakesAfterTasks = false;
  const { id, s } = start(h);
  s.out({ kind: 'tasks', tasks: [SHELL] });
  s.text('m1', 'The tests are running.');
  s.result('completed');
  await tick();
  assert.equal(h.runner.get(id).needsYou, true);
});

// Codex and Gemini's review, 28 Nov 2026: a wake turn that reads one result
// and goes on waiting dropped the other shell.
test('a wake turn that reads one of two shells and ends without end_turn keeps waiting on the other', async () => {
  const h = makeHarness();
  const { id, s } = start(h, 'Build and test');
  const build = { ...SHELL, id: 'sh_build', description: 'npm run build' };
  s.out({ kind: 'tasks', tasks: [build, SHELL] });
  s.text('m1', 'Both are running.');
  s.result('completed');
  await tick();
  assert.equal(h.runner.get(id).needsYou, false);
  s.out({ kind: 'tasks', tasks: [SHELL] });
  s.out({ kind: 'cliTurn' });
  s.text('m2', 'The build passed; still waiting on the tests.');
  s.result('completed');
  await tick();
  let t = h.runner.get(id);
  assert.equal(t.status, 'idle');
  assert.equal(t.needsYou, false, 'the tests are still awaited');
  s.out({ kind: 'tasks', tasks: [] });
  h.clock.advance(16_000);
  await tick();
  t = h.runner.get(id);
  assert.equal(t.needsYou, true);
});

test("a failed turn reaches Mike even while an earlier turn's awaited shell runs", async () => {
  const h = makeHarness();
  const { id, s } = start(h);
  s.out({ kind: 'tasks', tasks: [SHELL] });
  s.text('m1', 'Waiting on the tests.');
  s.result('completed');
  await tick();
  assert.equal(h.runner.get(id).needsYou, false);
  h.runner.send(id, 'Something else meanwhile');
  await tick();
  h.runner.failTurn(h.runner.threads.get(id)!, 'it broke');
  await tick();
  const t = h.runner.get(id);
  assert.equal(t.status, 'error');
  assert.equal(t.needsYou, true);
});

test('asks carried for an earlier job stay consistent: needsYou and the Inbox agree', async () => {
  const h = makeHarness();
  const { id, s } = start(h, 'Land it');
  const landing = { ...SHELL, id: 'sh_land', description: 'tb land' };
  s.out({ kind: 'tasks', tasks: [landing] });
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e1', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'you', asks: [{ question: 'Check it?' }], askWhen: 'jobsEnd' } } });
  s.text('m1', 'Landing.');
  s.result('completed');
  await tick();
  assert.equal(h.runner.get(id).needsYou, false, 'held for the landing');
  // The landing ends and its wake starts another shell, ending without end_turn.
  s.out({ kind: 'tasks', tasks: [] });
  s.out({ kind: 'cliTurn' });
  s.out({ kind: 'tasks', tasks: [SHELL] });
  s.text('m2', 'Landed; running the tests.');
  s.result('completed');
  await tick();
  const t = h.runner.get(id);
  assert.equal(t.needs, 'you');
  assert.equal(t.needsYou, t.waitState === 'needsYou', `needsYou ${t.needsYou} but waitState ${t.waitState}`);
});

// Round 2 of the review: an awaited shell whose grace ran out stayed on the
// list, so a dev server's exit later pulled the thread back out of Needs you.
test("an awaited shell that was never woken for doesn't come back with another job's grace", async () => {
  const h = makeHarness();
  const { id, s } = start(h, 'Start the server and test');
  const dev = { ...SHELL, id: 'sh_dev', description: 'npm run dev' };
  s.out({ kind: 'tasks', tasks: [dev] });
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e1', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'nothing' } } });
  s.text('m1', 'Server up.');
  s.result('completed');
  await tick();
  h.runner.send(id, 'Now run the tests');
  await tick();
  const s2 = h.adapter.sessions.filter((x) => x.opts.threadId === id).at(-1)!;
  s2.out({ kind: 'tasks', tasks: [dev, SHELL] });
  s2.text('m2', 'Tests running.');
  s2.result('completed');
  await tick();
  assert.equal(h.runner.get(id).needsYou, false);
  s2.out({ kind: 'tasks', tasks: [dev] });
  h.clock.advance(16_000);
  await tick();
  assert.equal(h.runner.get(id).needsYou, true);
  // The dev server stops: its grace isn't the tests' result.
  s2.out({ kind: 'tasks', tasks: [] });
  await tick();
  assert.equal(h.runner.get(id).needsYou, true);
});

// Round 2: a grace that ran out during Mike's next turn emptied the finished
// list, and the turn's end then dropped the shell it was still to read.
test('an awaited shell whose grace runs out during the next turn is still awaited after it', async () => {
  const h = makeHarness();
  const { id, s } = start(h);
  s.out({ kind: 'tasks', tasks: [SHELL] });
  s.text('m1', 'Waiting on the tests.');
  s.result('completed');
  await tick();
  s.out({ kind: 'tasks', tasks: [] });
  await tick();
  h.runner.send(id, 'Meanwhile, what does this do?');
  await tick();
  h.clock.advance(16_000);
  await tick();
  const s2 = h.adapter.sessions.filter((x) => x.opts.threadId === id).at(-1)!;
  s2.text('m2', 'It parses the config.');
  s2.result('completed');
  await tick();
  assert.equal(h.runner.get(id).needsYou, false, 'the grace starts again for the unread result');
  h.clock.advance(16_000);
  await tick();
  assert.equal(h.runner.get(id).needsYou, true);
});

// Round 3: the CLI reading a result while Mike's message waits in its turn
// took the shell off the list only when it opened a turn of its own.
test('a wake read during a turn of Mike\'s takes the shell off the awaited list', async () => {
  const h = makeHarness();
  const { id, s } = start(h);
  s.out({ kind: 'tasks', tasks: [SHELL] });
  s.text('m1', 'Waiting on the tests.');
  s.result('completed');
  await tick();
  s.out({ kind: 'tasks', tasks: [] });
  h.runner.send(id, 'Anything yet?');
  await tick();
  s.out({ kind: 'cliTurn' });
  await tick();
  assert.equal(h.runner.threads.get(id)!.rt.awaitedShells, undefined);
});

// Codex's and Gemini's review of the nudge, 28 Nov 2026.
async function waitingOnShell(h: ReturnType<typeof makeHarness>) {
  opencodeLike(h, 90_000);
  const r = start(h);
  r.s.out({ kind: 'tasks', tasks: [{ ...SHELL, description: 'tb land' }] });
  r.s.text('m1', 'Waiting for tb land.');
  r.s.result('completed');
  await tick();
  return r;
}

test("a nudge queued on a draining runner keeps the thread out of Needs you until it goes across", async () => {
  const h = makeHarness();
  const { id, s } = await waitingOnShell(h);
  let ready = false;
  const handed: string[] = [];
  await h.runner.beginDrain([id], { onHandedOver: (x) => handed.push(x), ready: () => ready });
  s.out({ kind: 'tasks', tasks: [] });
  await tick();
  h.clock.advance(91_000);
  await tick();
  assert.equal(h.runner.threads.get(id)!.rec.queue.length, 1, 'the nudge waits in the queue');
  assert.equal(h.runner.get(id).needsYou, false, 'mid-work, not Mike\'s');
  ready = true;
  h.runner.recheckHandovers();
  await tick();
  h.clock.advance(5_000);
  await tick();
  assert.deepEqual(handed, [id]);
});

test('a late wake of the CLI takes back a nudge still queued for it', async () => {
  const h = makeHarness();
  const { id, s } = await waitingOnShell(h);
  await h.runner.beginDrain([id], { onHandedOver: () => {}, ready: () => false });
  s.out({ kind: 'tasks', tasks: [] });
  await tick();
  h.clock.advance(91_000);
  await tick();
  const st = h.runner.threads.get(id)!;
  assert.equal(st.rec.queue.length, 1);
  // OpenCode wakes after all, reads the result and finishes.
  s.out({ kind: 'cliTurn' });
  await tick();
  assert.equal(st.rec.queue.length, 0, 'the nudge is withdrawn');
  assert.equal(st.rec.stoppedWorkWakes ?? 0, 0, 'and not counted');
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e1', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'nothing' } } });
  s.text('m2', 'Landed.');
  s.result('completed');
  await tick();
  assert.equal(st.rec.queue.length, 0);
  assert.equal(h.runner.get(id).status, 'idle');
});

test('the runner stopping during the wake grace leaves the next one to tell the thread about its unread shell', async () => {
  const h = makeHarness();
  const { id, s } = await waitingOnShell(h);
  s.out({ kind: 'tasks', tasks: [] });
  await tick();
  h.clock.advance(30_000);
  await tick();
  await h.runner.shutdown();
  const what = h.runner.threads.get(id)!.rec.stoppedWork?.what ?? [];
  assert.equal(what.length, 1);
  assert.match(what[0]!, /tb land \(it had finished; you hadn't read its result yet\)/);
});

// Round 2 of the review.
test('Mike writing while a nudge is queued takes the nudge back', async () => {
  const h = makeHarness();
  const { id, s } = await waitingOnShell(h);
  await h.runner.beginDrain([id], { onHandedOver: () => {}, ready: () => false });
  s.out({ kind: 'tasks', tasks: [] });
  await tick();
  h.clock.advance(91_000);
  await tick();
  const st = h.runner.threads.get(id)!;
  assert.equal(st.rec.queue.length, 1);
  h.runner.send(id, 'Never mind that, do this instead');
  await tick();
  assert.deepEqual(st.rec.queue.map((m) => m.text), ['Never mind that, do this instead']);
});

test('a queued nudge the runner stops before handing over becomes stopped work for the next runner, and settles nothing', async () => {
  const h = makeHarness();
  const { id, s } = await waitingOnShell(h);
  await h.runner.beginDrain([id], { onHandedOver: () => {}, ready: () => false });
  s.out({ kind: 'tasks', tasks: [] });
  await tick();
  h.clock.advance(91_000);
  await tick();
  await h.runner.shutdown();
  const rec = h.runner.threads.get(id)!.rec;
  assert.equal(rec.queue.length, 0, 'not left for recovery to clear');
  assert.equal(rec.stoppedWork?.what.length, 1);
  assert.equal(rec.stoppedWorkWakes ?? 0, 0, 'the withdrawn nudge is uncounted; the next runner counts its own');
});

test('a CLI that falls over in the wake grace: a fresh one is nudged to read the shell', async () => {
  const h = makeHarness();
  const { id, s } = await waitingOnShell(h);
  s.out({ kind: 'tasks', tasks: [] });
  await tick();
  h.clock.advance(10_000);
  s.kill();
  await tick();
  await tick();
  const sessions = h.adapter.sessions.filter((x) => x.opts.threadId === id);
  const sent = sessions.flatMap((x) => x.sent.map((m) => m.text));
  assert.match(sent.at(-1) ?? '', /weren't woken to read its result:\n\n- tb land/);
  const t = h.runner.get(id);
  assert.ok(t.status === 'starting' || t.status === 'running', t.status);
  assert.equal(t.needsYou, false);
});

// Round 3 of the review.
test('archiving a thread with its nudge still queued takes the nudge back', async () => {
  const h = makeHarness();
  const { id, s } = await waitingOnShell(h);
  await h.runner.beginDrain([id], { onHandedOver: () => {}, ready: () => false });
  s.out({ kind: 'tasks', tasks: [] });
  await tick();
  h.clock.advance(91_000);
  await tick();
  const st = h.runner.threads.get(id)!;
  assert.equal(st.rec.queue.length, 1);
  await h.runner.update({ threadId: id, archived: true });
  await tick();
  assert.equal(st.rec.queue.length, 0);
});

test('a stop in the grace of a thread already woken three times settles as before, rather than leaving a wake the next runner refuses', async () => {
  const h = makeHarness();
  const { id, s } = await waitingOnShell(h);
  h.runner.threads.get(id)!.rec.stoppedWorkWakes = 3;
  s.out({ kind: 'tasks', tasks: [] });
  await tick();
  h.clock.advance(30_000);
  await tick();
  await h.runner.shutdown();
  assert.equal(h.runner.threads.get(id)!.rec.stoppedWork, undefined);
});

test('a CLI that falls over with one awaited shell finished and another still running: only the finished one is read as finished', async () => {
  const h = makeHarness();
  opencodeLike(h, 90_000);
  const { id, s } = start(h);
  const land = { ...SHELL, id: 'sh_land', description: 'tb land' };
  s.out({ kind: 'tasks', tasks: [land, SHELL] });
  s.result('completed');
  await tick();
  s.out({ kind: 'tasks', tasks: [SHELL] });
  await tick();
  s.kill();
  await tick();
  await tick();
  const sent = h.adapter.sessions.filter((x) => x.opts.threadId === id).flatMap((x) => x.sent.map((m) => m.text));
  assert.match(sent.at(-1) ?? '', /^A background shell .* has finished.*:\n\n- tb land\n\n/s);
});

// Round 4 of the review.
test("another runner message queued behind the nudge doesn't lose it at a stop, and a schedule's doesn't take it back", async () => {
  const h = makeHarness();
  const { id, s } = await waitingOnShell(h);
  await h.runner.beginDrain([id], { onHandedOver: () => {}, ready: () => false });
  s.out({ kind: 'tasks', tasks: [] });
  await tick();
  h.clock.advance(91_000);
  await tick();
  const st = h.runner.threads.get(id)!;
  h.runner.sendTo(st, 'A schedule says hello', [], { origin: 'schedule', queue: true });
  h.runner.sendTo(st, 'A child thread reports back', [], { origin: 'runner', queue: true });
  assert.equal(st.rec.queue.length, 3, 'the nudge stays, with both behind it');
  await h.runner.shutdown();
  assert.equal(st.rec.queue.some((m) => /weren't woken/.test(m.text)), false, 'the nudge is out of the queue');
  assert.equal(st.rec.stoppedWork?.what.length, 1, 'and left for the next runner to tell');
});

test('a dev server left after end_turn does not become awaited when a message steers in', async () => {
  for (const folded of [false, true]) {
    const h = makeHarness();
    const { id, s } = start(h, 'Start the dev server');
    s.out({ kind: 'tasks', tasks: [{ ...SHELL, description: 'npm run dev' }] });
    s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e1', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'nothing' } } });
    s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: true, text: 'Noted: this thread is done. Now write your reply.', truncated: false, images: [] } });
    s.text('m1', 'Dev server is up.');
    h.runner.send(id, 'What port is it on?');
    const [firstId, secondId] = s.sent.map((m) => m.id!);
    if (folded) {
      s.text('m2', 'Port 5173.');
      s.result('completed', undefined, undefined, { answered: [firstId, secondId], answers: secondId, queuedTurns: 0 });
    } else {
      s.result('completed', undefined, undefined, { answered: [firstId], answers: firstId, queuedTurns: 1 });
      s.text('m2', 'Port 5173.');
      s.result('completed', undefined, undefined, { answered: [secondId], answers: secondId, queuedTurns: 0 });
    }
    await tick();
    const t = h.runner.get(id);
    assert.equal(h.runner.threads.get(id)!.rt.awaitedShells, undefined, `folded=${folded}: dev server not awaited`);
    assert.equal(t.needs, undefined, `folded=${folded}: no inherited needs: nothing`);
    assert.equal(t.needsYou, true, `folded=${folded}: notifies Mike`);
  }
});

test('a steer after a refused or in-flight end_turn keeps the running shell awaited', async () => {
  const h = makeHarness();
  const { id, s } = start(h, 'Run the tests');
  s.out({ kind: 'tasks', tasks: [SHELL] });
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e1', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'you', asks: [{ question: 'Ship it?' }] } } });
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: false, text: 'Not ended: a shell job is still running.', truncated: false, images: [] } });
  h.runner.send(id, 'Wait for the tests to finish');
  const [firstId, secondId] = s.sent.map((m) => m.id!);
  s.text('m1', 'Waiting on the tests.');
  s.result('completed', undefined, undefined, { answered: [firstId, secondId], answers: secondId, queuedTurns: 0 });
  await tick();
  const t = h.runner.get(id);
  assert.equal(t.needsYou, false, 'shell stays awaited after a refused end_turn + steer');
  assert.deepEqual(h.runner.threads.get(id)!.rt.awaitedShells, ['sh_1']);
});

test('a dropped steered message notifies Mike even when Part 1 started a shell without end_turn', async () => {
  const h = makeHarness();
  const { id, s } = start(h, 'Run the tests');
  s.out({ kind: 'tasks', tasks: [SHELL] });
  h.runner.send(id, 'Also check lint');
  const [firstId] = s.sent.map((m) => m.id!);
  s.text('m1', 'Tests running.');
  s.result('completed', undefined, undefined, { answered: [firstId], answers: firstId, queuedTurns: 0 });
  await tick();
  const t = h.runner.get(id);
  assert.equal(h.runner.threads.get(id)!.rt.awaitedShells, undefined, 'dropped message is not hidden behind the shell');
  assert.equal(t.needsYou, true, 'notifies Mike to resend the dropped message');
});

test('a shell started after a wake reopened end_turn stays awaited when a message steers in', async () => {
  const h = makeHarness();
  const { id, s } = start(h, 'Start the server');
  const dev = { ...SHELL, id: 'sh_dev', description: 'npm run dev' };
  const tests = { ...SHELL, id: 'sh_tests', description: 'npm test' };
  s.out({ kind: 'tasks', tasks: [dev] });
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e1', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'nothing' } } });
  // A background job finishes while e1 runs, so e1's result hands the notice over.
  s.out({ kind: 'event', event: { type: 'system.note', text: 'Background command "Build" completed (exit code 0)', wake: true } });
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: true, text: 'Noted: this thread is done. Now write your reply.', truncated: false, images: [] } });
  s.text('m1', 'Server up.');
  // The tool call reads the wake notice (moving reply phase to open) and starts a new test shell.
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'b1', name: 'Bash', kind: 'command', title: 'npm test', input: { command: 'npm test' } } });
  assert.equal(h.runner.threads.get(id)!.rt.turn?.ended, undefined, 'wakeRead reopened the turn');
  s.out({ kind: 'tasks', tasks: [dev, tests] });
  h.runner.send(id, 'Keep watching the tests');
  const [firstId, secondId] = s.sent.map((m) => m.id!);
  s.text('m2', 'Still watching the tests.');
  s.result('completed', undefined, undefined, { answered: [firstId, secondId], answers: secondId, queuedTurns: 0 });
  await tick();
  const t = h.runner.get(id);
  assert.deepEqual(h.runner.threads.get(id)!.rt.awaitedShells, ['sh_tests'], 'only the post-wake shell is awaited, not the dev server');
  assert.equal(t.needsYou, false);
});

test('a queued rollover after a JOBS_NUDGE-refused end_turn keeps Part 1 shell awaited', async () => {
  const h = makeHarness();
  const { id, s } = start(h, 'Run the tests');
  h.runner.send(id, 'Wait for the tests to finish');
  s.out({ kind: 'tasks', tasks: [SHELL] });
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e1', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'you', asks: [{ question: 'Ship it?' }] } } });
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: false, text: 'Not ended: a shell job is still running.', truncated: false, images: [] } });
  const [firstId, secondId] = s.sent.map((m) => m.id!);
  s.result('completed', undefined, undefined, { answered: [firstId], answers: firstId, queuedTurns: 1 });
  s.text('m2', 'Waiting on the tests.');
  s.result('completed', undefined, undefined, { answered: [secondId], answers: secondId, queuedTurns: 0 });
  await tick();
  const t = h.runner.get(id);
  assert.deepEqual(h.runner.threads.get(id)!.rt.awaitedShells, ['sh_1']);
  assert.equal(t.needsYou, false);
});

test('a dev server started before an in-flight end_turn does not become awaited if steer lands before its accepted result', async () => {
  const h = makeHarness();
  const { id, s } = start(h, 'Start the server');
  const dev = { ...SHELL, id: 'sh_dev', description: 'npm run dev' };
  s.out({ kind: 'tasks', tasks: [dev] });
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e1', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'nothing' } } });
  // Mike steers before the adapter delivers e1's accepted tool.result.
  h.runner.send(id, 'What port is it on?');
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: true, text: 'Noted: this thread is done. Now write your reply.', truncated: false, images: [] } });
  const [firstId, secondId] = s.sent.map((m) => m.id!);
  s.text('m2', 'Port 5173.');
  s.result('completed', undefined, undefined, { answered: [firstId, secondId], answers: secondId, queuedTurns: 0 });
  await tick();
  const t = h.runner.get(id);
  assert.equal(h.runner.threads.get(id)!.rt.awaitedShells, undefined, 'pre-call dev server cleared on accepted result');
  assert.equal(t.needsYou, true, 'notifies Mike about the answer');
});

test('a queued rollover after a wake-reopened end_turn keeps the post-wake shell awaited', async () => {
  const h = makeHarness();
  const { id, s } = start(h, 'Start the server');
  const dev = { ...SHELL, id: 'sh_dev', description: 'npm run dev' };
  const tests = { ...SHELL, id: 'sh_tests', description: 'npm test' };
  h.runner.send(id, 'Also check staging');
  s.out({ kind: 'tasks', tasks: [dev] });
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e1', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'nothing' } } });
  s.out({ kind: 'event', event: { type: 'system.note', text: 'Background command "Build" completed (exit code 0)', wake: true } });
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: true, text: 'Noted: this thread is done. Now write your reply.', truncated: false, images: [] } });
  s.text('m1', 'Server up.');
  // A wake reopens Part 1 (moving reply phase to open) and it starts a test shell without another end_turn.
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'b1', name: 'Bash', kind: 'command', title: 'npm test', input: { command: 'npm test' } } });
  assert.equal(h.runner.threads.get(id)!.rt.turn?.ended, undefined, 'wakeRead reopened Part 1');
  s.out({ kind: 'tasks', tasks: [dev, tests] });
  const [firstId, secondId] = s.sent.map((m) => m.id!);
  s.result('completed', undefined, undefined, { answered: [firstId], answers: firstId, queuedTurns: 1 });
  s.text('m2', 'Staging checked; tests are still running.');
  s.result('completed', undefined, undefined, { answered: [secondId], answers: secondId, queuedTurns: 0 });
  await tick();
  const t = h.runner.get(id);
  assert.deepEqual(h.runner.threads.get(id)!.rt.awaitedShells, ['sh_tests'], 'post-wake shell survives queued rollover');
  assert.equal(t.needsYou, false);
});

test('a background wake that ends with no reply nudges the agent once without touching stoppedWorkWakes', async () => {
  const h = makeHarness();
  const { id, s } = start(h, 'Run clippy on Tinker Desk');
  const clippy = { ...SHELL, id: 'sh_clippy', description: 'cargo clippy' };
  s.out({ kind: 'tasks', tasks: [clippy] });
  s.text('m1', 'Waiting for cargo clippy to finish.');
  s.result('completed');
  await tick();
  // Shell finishes and wakes the CLI, which runs a tool and stops without replying.
  s.out({ kind: 'tasks', tasks: [] });
  s.out({ kind: 'cliTurn' });
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 't1', name: 'Read', kind: 'read', title: 'Read log', input: {} } });
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 't1', ok: true, text: 'ok', truncated: false, images: [] } });
  const before = s.sent.length;
  s.result('completed');
  await tick();
  // Runner sends the fixed nudge once without eating stoppedWorkWakes, and card review allowlists it.
  assert.equal(s.sent.length, before + 1);
  assert.equal(s.sent.at(-1)!.text, SILENT_WAKE_MESSAGE);
  assert.equal(h.runner.threads.get(id)!.rec.stoppedWorkWakes ?? 0, 0, 'separate from stoppedWorkWakes');
  const tRunning = h.runner.get(id);
  assert.ok(tRunning.status === 'starting' || tRunning.status === 'running', tRunning.status);
  assert.equal(tRunning.needsYou, false);
  const latest = latestMessages(h.runner, h.runner.threads.get(id)!);
  assert.equal(latest.other, undefined, 'silent-wake nudge is allowlisted, not untrusted input');
  assert.match(latest.runnerWake ?? '', /ended with no reply/);
  const wakeEv = h.events(id).findLast((e) => e.type === 'user.message');
  assert.equal(wakeEv?.wakeReason, SILENT_WAKE_REASON);
  // Agent replies and calls end_turn: finishes cleanly.
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e1', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'nothing' } } });
  s.text('m2', 'Clippy passed with no warnings.');
  s.result('completed');
  await tick();
  const tDone = h.runner.get(id);
  assert.equal(tDone.status, 'idle');
  assert.equal(tDone.needs, 'nothing');
  assert.equal(tDone.preview, 'Clippy passed with no warnings.');
  assert.equal(h.runner.threads.get(id)!.rt.silentWakeGaveUp, undefined);
});

test('a silent-wake nudge that also ends wordless does not loop and replaces the stale waiting preview', async () => {
  const h = makeHarness();
  const { id, s } = start(h, 'Run clippy');
  s.out({ kind: 'tasks', tasks: [SHELL] });
  s.text('m1', 'Waiting for npm test to finish.');
  s.result('completed');
  await tick();
  s.out({ kind: 'tasks', tasks: [] });
  s.out({ kind: 'cliTurn' });
  const before = s.sent.length;
  s.result('completed');
  await tick();
  assert.equal(s.sent.length, before + 1, 'nudged once');
  // The nudge turn also finishes wordless: no second nudge, fallback note replaces stale preview.
  s.result('completed');
  await tick();
  assert.equal(s.sent.length, before + 1, 'never loops');
  const t = h.runner.get(id);
  assert.equal(t.status, 'idle');
  assert.equal(t.needsYou, true);
  assert.equal(t.preview, SILENT_WAKE_GAVE_UP_NOTE);
  assert.ok(h.events(id).some((e) => e.type === 'system.note' && e.text === SILENT_WAKE_GAVE_UP_NOTE));
  // Even another wordless background wake right after will not nudge again until Mike writes.
  s.out({ kind: 'cliTurn', note: 'Background command "npm test" completed (exit code 0)' });
  s.result('completed');
  await tick();
  assert.equal(s.sent.length, before + 1, 'still capped after follow-up wake');
});

test('a silent-wake nudge that starts a second job lets that second job get its own nudge too', async () => {
  const h = makeHarness();
  const { id, s } = start(h, 'Build then test');
  const build = { ...SHELL, id: 'sh_build', description: 'npm run build' };
  s.out({ kind: 'tasks', tasks: [build] });
  s.text('m1', 'Building.');
  s.result('completed');
  await tick();
  s.out({ kind: 'tasks', tasks: [] });
  s.out({ kind: 'cliTurn' });
  const before = s.sent.length;
  s.result('completed');
  await tick();
  assert.equal(s.sent.length, before + 1, 'first job nudged');
  // On the nudge turn, the agent starts a second shell and ends without text.
  s.out({ kind: 'tasks', tasks: [SHELL] });
  s.result('completed');
  await tick();
  assert.equal(h.runner.threads.get(id)!.rt.silentWakeGaveUp, undefined, 'did not give up while starting a new job');
  // Second job finishes and wakes wordless -> gets its own nudge.
  s.out({ kind: 'tasks', tasks: [] });
  s.out({ kind: 'cliTurn' });
  s.result('completed');
  await tick();
  assert.equal(s.sent.length, before + 2, 'second job also nudged');
});

test('a wordless wake does not nudge after Stop, without job evidence, or after a whitespace-only trailing block', async () => {
  // 1. Stop racing a wordless wake completion never starts a nudge.
  const h1 = makeHarness();
  const r1 = start(h1, 'Run tests');
  r1.s.out({ kind: 'tasks', tasks: [SHELL] });
  r1.s.text('m1', 'Waiting.');
  r1.s.result('completed');
  await tick();
  r1.s.out({ kind: 'tasks', tasks: [] });
  r1.s.out({ kind: 'cliTurn' });
  const before1 = r1.s.sent.length;
  void h1.runner.interrupt(r1.id);
  r1.s.result('completed');
  await tick();
  assert.equal(r1.s.sent.length, before1, 'Stop suppresses silent-wake nudge');

  // 2. An unrelated cliTurn with no finished background job (e.g. a Codex goal) is never nudged.
  const h2 = makeHarness();
  const r2 = start(h2, 'Do a thing');
  r2.s.text('m1', 'Done.');
  r2.s.result('completed');
  await tick();
  r2.s.out({ kind: 'cliTurn' });
  const before2 = r2.s.sent.length;
  r2.s.result('completed');
  await tick();
  assert.equal(r2.s.sent.length, before2, 'no nudge without background job evidence');

  // 3. A wake that wrote text followed by a whitespace-only block is not treated as wordless.
  const h3 = makeHarness();
  const r3 = start(h3, 'Run tests');
  r3.s.out({ kind: 'tasks', tasks: [SHELL] });
  r3.s.text('m1', 'Waiting.');
  r3.s.result('completed');
  await tick();
  r3.s.out({ kind: 'tasks', tasks: [] });
  r3.s.out({ kind: 'cliTurn' });
  const before3 = r3.s.sent.length;
  r3.s.text('m2', 'Tests passed.');
  r3.s.text('m3', '\n');
  r3.s.result('completed');
  await tick();
  assert.equal(r3.s.sent.length, before3, 'trailing whitespace block does not erase spoken reply');
});

test('a wordless wake does not nudge while another background shell or sub-agent is still running', async () => {
  const h = makeHarness();
  const { id, s } = start(h, 'Run build and tests');
  const build = { ...SHELL, id: 'sh_build', description: 'npm run build' };
  s.out({ kind: 'tasks', tasks: [build, SHELL] });
  s.text('m1', 'Running build and tests.');
  s.result('completed');
  await tick();
  // First shell finishes, second still runs; wake ends wordless.
  s.out({ kind: 'tasks', tasks: [SHELL] });
  s.out({ kind: 'cliTurn' });
  const before = s.sent.length;
  s.result('completed');
  await tick();
  assert.equal(s.sent.length, before, 'no nudge while second shell runs');
  assert.equal(h.runner.get(id).needsYou, false);
  // Second shell finishes too, but a sub-agent is still running.
  s.out({ kind: 'tasks', tasks: [] });
  s.out({ kind: 'cliTurn' });
  s.out({ kind: 'subagent', update: { id: 'sub_1', description: 'check logs', status: 'running', background: true } });
  s.result('completed');
  await tick();
  assert.equal(s.sent.length, before, 'no nudge while sub-agent runs');
});

test('a wake that wrote text (even without end_turn) or kept afterJobs asks is not nudged', async () => {
  const h = makeHarness();
  const { id, s } = start(h, 'Run tests');
  s.out({ kind: 'tasks', tasks: [SHELL] });
  s.text('m1', 'Waiting.');
  s.result('completed');
  await tick();
  s.out({ kind: 'tasks', tasks: [] });
  s.out({ kind: 'cliTurn' });
  const before = s.sent.length;
  s.text('m2', 'All tests passed.');
  s.result('completed');
  await tick();
  assert.equal(s.sent.length, before, 'no nudge when wake wrote text');
  assert.equal(h.runner.get(id).preview, 'All tests passed.');

  // Held afterJobs card preserved across a wordless wake: no nudge.
  const h2 = makeHarness();
  const r2 = start(h2, 'Land it');
  r2.s.out({ kind: 'tasks', tasks: [SHELL] });
  r2.s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e1', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'you', asks: [{ question: 'Deploy it?' }], askWhen: 'jobsEnd' } } });
  r2.s.text('m1', 'Landing.');
  r2.s.result('completed');
  await tick();
  r2.s.out({ kind: 'tasks', tasks: [] });
  r2.s.out({ kind: 'cliTurn' });
  const before2 = r2.s.sent.length;
  r2.s.result('completed');
  await tick();
  assert.equal(r2.s.sent.length, before2, 'no nudge when held afterJobs asks stand');
  assert.equal(h2.runner.get(r2.id).needs, 'you');
});

test('a scheduled thread pulled from the archive stays eligible to re-archive after a silent-wake nudge, but drops it if an in-turn shell already ended with a warning', async () => {
  const h = makeHarness();
  const { id, s } = start(h, 'Watch CI');
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e1', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'nothing' } } });
  s.text('m1', 'Watching.');
  s.result('completed');
  await tick();
  h.runner.update({ threadId: id, archived: true });
  await tick();
  assert.ok(h.runner.get(id).archivedAt);
  // Schedule wakes the archived thread; it starts a background shell and waits.
  h.runner.send(id, 'Check CI', [], { origin: 'schedule' });
  await tick();
  const s2 = h.adapter.sessions.filter((x) => x.opts.threadId === id).at(-1)!;
  s2.init();
  s2.out({ kind: 'tasks', tasks: [SHELL] });
  s2.text('m2', 'Checking CI.');
  s2.result('completed');
  await tick();
  // Shell finishes and wakes wordlessly -> runner nudges while preserving unarchivedBySchedule.
  s2.out({ kind: 'tasks', tasks: [] });
  s2.out({ kind: 'cliTurn' });
  s2.result('completed');
  await tick();
  assert.ok(h.runner.threads.get(id)!.rec.unarchivedBySchedule, 'kept through the silent-wake nudge');
  // Agent replies on the nudge with needs: nothing -> re-archives automatically.
  s2.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e2', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'nothing' } } });
  s2.text('m3', 'CI is green.');
  s2.result('completed');
  await tick();
  assert.ok(h.runner.get(id).archivedAt, 're-archived after nudge finished with nothing for Mike');

  // If a shell finishes IN-TURN and the agent writes a red warning with no end_turn,
  // unarchivedBySchedule must be cleared so a later green run cannot hide the warning.
  h.runner.send(id, 'Check CI again', [], { origin: 'schedule' });
  await tick();
  const s3 = h.adapter.sessions.filter((x) => x.opts.threadId === id).at(-1)!;
  s3.init();
  s3.out({ kind: 'tasks', tasks: [SHELL] });
  s3.out({ kind: 'tasks', tasks: [] });
  s3.text('m4', 'CI is red: build failing.');
  s3.result('completed');
  await tick();
  assert.equal(h.runner.threads.get(id)!.rec.unarchivedBySchedule, undefined, 'cleared when no shell is still running');
});

test('a silent-wake nudge queued during drain stays out of Needs you, is withdrawn if Mike writes, and survives shutdown in the queue', async () => {
  const h = makeHarness();
  const { id, s } = start(h, 'Run tests');
  s.out({ kind: 'tasks', tasks: [SHELL] });
  s.text('m1', 'Waiting.');
  s.result('completed');
  await tick();
  await h.runner.beginDrain([id], { onHandedOver: () => {}, ready: () => false });
  s.out({ kind: 'tasks', tasks: [] });
  s.out({ kind: 'cliTurn' });
  s.result('completed');
  await tick();
  const st = h.runner.threads.get(id)!;
  assert.equal(st.rec.queue.length, 1, 'nudge queued during drain');
  assert.equal(st.rec.queue[0]?.wakeReason, SILENT_WAKE_REASON);
  assert.equal(h.runner.get(id).needsYou, false, 'held out of Needs you while queued');
  // Mike writing withdraws the nudge and resets its counters.
  h.runner.send(id, 'Never mind, do this instead');
  await tick();
  assert.equal(st.rec.queue.length, 1);
  assert.equal(st.rec.queue[0]?.text, 'Never mind, do this instead');
  assert.equal(st.rt.silentWakeNudges, undefined);
  assert.equal(st.rt.silentWakeGaveUp, undefined);

  // On shutdown while queued, it stays in the queue (not converted to misleading stoppedWork)
  // so recovery dispatches the exact silent-wake nudge cleanly.
  const h2 = makeHarness();
  const r2 = start(h2, 'Run tests');
  r2.s.out({ kind: 'tasks', tasks: [SHELL] });
  r2.s.text('m1', 'Waiting.');
  r2.s.result('completed');
  await tick();
  await h2.runner.beginDrain([r2.id], { onHandedOver: () => {}, ready: () => false });
  r2.s.out({ kind: 'tasks', tasks: [] });
  r2.s.out({ kind: 'cliTurn' });
  r2.s.result('completed');
  await tick();
  await h2.runner.shutdown();
  const rec2 = h2.runner.threads.get(r2.id)!.rec;
  assert.equal(rec2.stoppedWork, undefined, 'does not falsely claim Threadbear stopped a finished job');
  assert.equal(rec2.queue.length, 1);
  assert.equal(rec2.queue[0]?.wakeReason, SILENT_WAKE_REASON);
});
