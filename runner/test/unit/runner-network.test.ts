// A turn that failed because the API couldn't be reached (errorKind
// network): the thread waits, probes with backoff, and carries on by
// itself once the API answers (Runner.onNetworkLost). Other failures
// never retry; a message from Alex ends the wait; it outlives a restart;
// and a carry-on that can't get through either gives up after five.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeHarness, tick } from '../helpers/fakes.ts';
import { checkSummary } from '../helpers/protocol-check.ts';
import { CARRY_ON_NETWORK } from '../../src/runner.ts';
import { SessionNetworkError } from '../../src/adapters/types.ts';
import type { Provider } from '../../src/protocol.ts';

const DOWN = "API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)";
const lose = (s: { result: (...a: any[]) => void }) => s.result('failed', undefined, DOWN, { errorKind: 'network' });

// A harness whose API is up or down as `net.up` says, counting probes.
function netHarness(home?: string, net = { up: false, probes: [] as Provider[] }) {
  const h = makeHarness(home, {}, { reachable: async (p) => (net.probes.push(p), net.up) });
  return { ...h, net, again: () => netHarness(h.home, net) };
}

const notes = (h: { events(id: string): any[] }, id: string): string[] => h.events(id).filter((e) => e.type === 'system.note').map((e) => e.text);
const runnerMessages = (h: { events(id: string): any[] }, id: string) => h.events(id).filter((e) => e.type === 'user.message' && e.origin === 'runner');

test('a turn that lost the API waits, probes with backoff, and carries on once it answers', async () => {
  const h = netHarness();
  const { thread } = h.runner.create({ text: 'build the thing' });
  const s = h.adapter.last;
  s.init();
  lose(s);
  await tick();
  const store = () => h.store.load(thread.id)!;
  assert.equal(store().waitingForNetwork?.tries, 0);
  // Clients see it, so the row can say it's waiting rather than Failed.
  const summary = h.runner.get(thread.id);
  assert.deepEqual(checkSummary(summary), []);
  assert.equal(summary.waitingForNetwork?.since, store().waitingForNetwork?.since);
  assert.deepEqual(notes(h, thread.id), ["Lost the connection to the API partway through that turn. This thread carries on by itself once it's back."]);
  // Probes at 5s, then 10s after that, while it's still down.
  h.clock.advance(4_000);
  await tick();
  assert.equal(h.net.probes.length, 0);
  h.clock.advance(1_000);
  await tick();
  assert.deepEqual(h.net.probes, ['claude']);
  h.clock.advance(9_000);
  await tick();
  assert.equal(h.net.probes.length, 1, 'backed off');
  h.net.up = true;
  h.clock.advance(1_000);
  await tick();
  assert.equal(h.net.probes.length, 2);
  // Carried on in the same session, as the runner's own message.
  assert.equal(h.adapter.sessions.length, 1);
  assert.equal(s.sent.at(-1)?.text, CARRY_ON_NETWORK);
  assert.equal(runnerMessages(h, thread.id).length, 1);
  assert.equal(store().waitingForNetwork, undefined);
  assert.equal(h.runner.get(thread.id).waitingForNetwork, undefined);
  assert.equal(store().netCarryOn?.tries, 1);
  // It finishes: nothing more happens, and the count is gone with the next turn.
  s.result('completed');
  await tick();
  h.clock.advance(120_000);
  await tick();
  assert.equal(runnerMessages(h, thread.id).length, 1);
  assert.equal(h.net.probes.length, 2, 'no probing with nothing waiting');
});

test('other failures never carry on by themselves', async () => {
  const h = netHarness();
  h.net.up = true;
  for (const [error, extra] of [
    ['API Error: 500 Internal server error', {}],
    ["You've hit your usage limit", { errorKind: 'usageLimit' }],
    ['Failed to authenticate', { errorKind: 'auth' }],
  ] as const) {
    const { thread } = h.runner.create({ text: 'x' });
    const s = h.adapter.last;
    s.init();
    s.result('failed', undefined, error, extra);
    await tick();
    assert.equal(h.store.load(thread.id)!.waitingForNetwork, undefined, error);
  }
  h.clock.advance(600_000);
  await tick();
  assert.equal(h.net.probes.length, 0);
  // An interrupted turn isn't a failure either.
  const { thread } = h.runner.create({ text: 'y' });
  h.adapter.last.init();
  h.adapter.last.result('interrupted', undefined, DOWN, { errorKind: 'network' });
  await tick();
  assert.equal(h.store.load(thread.id)!.waitingForNetwork, undefined);
});

test('a message from Alex ends the wait; one already queued goes instead of a carry-on', async () => {
  const h = netHarness();
  const { thread } = h.runner.create({ text: 'x' });
  const s = h.adapter.last;
  s.init();
  lose(s);
  await tick();
  h.runner.send(thread.id, 'sorry, internet went down, continue');
  await tick();
  assert.equal(h.store.load(thread.id)!.waitingForNetwork, undefined);
  h.net.up = true;
  h.clock.advance(60_000);
  await tick();
  assert.equal(runnerMessages(h, thread.id).length, 0);
  assert.equal(s.sent.at(-1)?.text, 'sorry, internet went down, continue');
  // Queued while the failing turn ran: that message goes, no wait.
  s.result('completed');
  await tick();
  h.runner.send(thread.id, 'next');
  h.runner.send(thread.id, 'and then this');
  await tick();
  lose(s);
  await tick();
  assert.equal(h.store.load(thread.id)!.waitingForNetwork, undefined);
  assert.equal(s.sent.at(-1)?.text, 'and then this');
});

test('a carry-on that cannot get through either waits again, then gives up after five', async () => {
  const h = netHarness();
  const { thread } = h.runner.create({ text: 'x' });
  const s = h.adapter.last;
  s.init();
  lose(s);
  await tick();
  // The probe says yes but the CLI still can't get through, five times.
  h.net.up = true;
  for (let i = 1; i <= 5; i++) {
    h.clock.advance(5_000);
    await tick();
    assert.equal(s.sent.at(-1)?.text, CARRY_ON_NETWORK, `carry-on ${i}`);
    assert.equal(h.store.load(thread.id)!.netCarryOn?.tries, i);
    lose(s);
    await tick();
  }
  assert.equal(runnerMessages(h, thread.id).length, 5);
  assert.equal(h.store.load(thread.id)!.waitingForNetwork, undefined);
  const said = notes(h, thread.id);
  assert.equal(said.filter((n) => n.startsWith('Lost the connection')).length, 1, 'one note for the outage');
  assert.equal(said.at(-1), "Still can't reach the API, so this thread has stopped trying by itself. Send a message to carry on.");
  h.clock.advance(600_000);
  await tick();
  assert.equal(runnerMessages(h, thread.id).length, 5);
});

test('the wait outlives a restart', async () => {
  const h = netHarness();
  const { thread } = h.runner.create({ text: 'x' });
  h.adapter.last.init();
  lose(h.adapter.last);
  await tick();
  await h.runner.shutdown();
  const h2 = h.again();
  assert.equal(h2.store.load(thread.id)!.waitingForNetwork?.tries, 0);
  h2.net.up = true;
  h2.clock.advance(5_000);
  await tick();
  assert.equal(h2.adapter.sessions.length, 1);
  assert.equal(h2.adapter.last.sent[0].text, CARRY_ON_NETWORK);
  assert.equal(h2.adapter.last.opts.resume, true);
});

test('a turn the CLI opens by itself during the wait is part of the same outage', async () => {
  const h = netHarness();
  const { thread } = h.runner.create({ text: 'x' });
  const s = h.adapter.last;
  s.init();
  lose(s);
  await tick();
  // A background job ends while the line's still down: that turn fails too.
  s.out({ kind: 'cliTurn', note: 'Background command "sleep 30" completed (exit code 0)' });
  lose(s);
  await tick();
  assert.equal(notes(h, thread.id).filter((n) => n.startsWith('Lost the connection')).length, 1, 'no second note');
  assert.equal(h.store.load(thread.id)!.waitingForNetwork?.tries, 0);
  // Another wakes it once the line is back and gets through: no carry-on.
  s.out({ kind: 'cliTurn', note: 'Background command "npm test" completed (exit code 0)' });
  s.text('m1', 'Tests passed.');
  s.result('completed');
  await tick();
  assert.equal(h.store.load(thread.id)!.waitingForNetwork, undefined);
  h.net.up = true;
  h.clock.advance(120_000);
  await tick();
  assert.equal(runnerMessages(h, thread.id).length, 0);
});

test('a CLI exiting with SessionNetworkError enters waitingForNetwork and carries on once reachable', async () => {
  const h = netHarness();
  const { thread } = h.runner.create({ text: 'build the thing' });
  const s = h.adapter.last;
  s.init();
  s.sink.exited(new SessionNetworkError('OpenCode stopped responding (20 minutes with no update), so the session was stopped.'));
  await tick();
  assert.equal(h.store.load(thread.id)!.waitingForNetwork?.tries, 0);
  const completed = h.events(thread.id).findLast((e) => e.type === 'turn.completed');
  assert.equal(completed?.outcome, 'failed');
  assert.equal(completed?.errorKind, 'network');
  assert.ok(h.runner.hadNetworkDisruptionSince(0));
  // Still down: probes back off.
  h.clock.advance(5_000);
  await tick();
  assert.equal(h.net.probes.length, 1);
  // Waking from sleep (onClockJump) resets the backoff so the next probe goes in 5s, not 10s.
  h.net.up = true;
  h.runner.onClockJump(120_000);
  h.clock.advance(5_000);
  await tick();
  assert.equal(h.net.probes.length, 2);
  assert.equal(h.adapter.sessions.length, 2);
  assert.equal(h.adapter.last.opts.resume, true);
  assert.equal(h.adapter.last.sent[0]?.text, CARRY_ON_NETWORK);
  assert.equal(h.store.load(thread.id)!.waitingForNetwork, undefined);
});

test('a CLI exiting with SessionNetworkError and an unread message does not queue a stuck carry-on behind it', async () => {
  const h = netHarness();
  const { thread } = h.runner.create({ text: 'first' });
  const s = h.adapter.last;
  s.init();
  const sentId = s.sent[0]!.id!;
  s.sink.exited(new SessionNetworkError('lost connection before taking input'), [sentId]);
  await tick();
  assert.ok(h.store.load(thread.id)!.interruptedMessages?.length, 'unread message was saved');
  assert.equal(h.store.load(thread.id)!.waitingForNetwork, undefined);
});

test('a continuously offline wait expires after 24 hours instead of carrying on after a day', async () => {
  const h = netHarness();
  const { thread } = h.runner.create({ text: 'build the thing' });
  const s = h.adapter.last;
  s.init();
  lose(s);
  await tick();
  assert.ok(h.store.load(thread.id)!.waitingForNetwork);
  // Advance past 24 hours while still offline, then reconnect: wait expires with a note and no carry-on.
  h.clock.advance(25 * 3_600_000);
  await tick();
  h.net.up = true;
  h.clock.advance(60_000);
  await tick();
  assert.equal(h.store.load(thread.id)!.waitingForNetwork, undefined);
  assert.equal(runnerMessages(h, thread.id).length, 0);
  assert.equal(notes(h, thread.id).at(-1), "Still can't reach the API, so this thread has stopped trying by itself. Send a message to carry on.");
});

// 7 Dec 2026, thread 96dea95b on plane wifi: right after the turn that lost
// the API, the Claude CLI opened a turn of its own for a killed shell and
// "completed" it in 5 ms with no tokens. Taken as the agent carrying on, it
// ended the wait, and nothing carried the thread on.
const NO_TOKENS = { usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } };
const SOME_TOKENS = { usage: { inputTokens: 18, outputTokens: 351, cacheReadTokens: 5000, cacheWriteTokens: 0 } };

test('a turn the CLI opens by itself that never reaches the API leaves the wait, and the thread still carries on', async () => {
  const h = netHarness();
  const { thread } = h.runner.create({ text: 'x' });
  const s = h.adapter.last;
  s.init();
  lose(s);
  await tick();
  s.out({ kind: 'cliTurn', note: 'Background command "tb land" was stopped' });
  s.result('completed', undefined, undefined, NO_TOKENS);
  await tick();
  assert.equal(h.store.load(thread.id)!.waitingForNetwork?.tries, 0, 'still waiting');
  h.net.up = true;
  h.clock.advance(5_000);
  await tick();
  assert.equal(s.sent.at(-1)?.text, CARRY_ON_NETWORK);
  assert.equal(runnerMessages(h, thread.id).length, 1);
});

test('one that does reach the API ends the wait with no carry-on', async () => {
  const h = netHarness();
  const { thread } = h.runner.create({ text: 'x' });
  const s = h.adapter.last;
  s.init();
  lose(s);
  await tick();
  s.out({ kind: 'cliTurn', note: 'Background command "tb land" completed' });
  s.text('m1', 'Landed.');
  s.result('completed', undefined, undefined, SOME_TOKENS);
  await tick();
  assert.equal(h.store.load(thread.id)!.waitingForNetwork, undefined);
  h.net.up = true;
  h.clock.advance(120_000);
  await tick();
  assert.equal(runnerMessages(h, thread.id).length, 0);
});

test('the API coming back while the CLI is in a turn of its own waits for that turn to say how it went', async () => {
  const h = netHarness();
  const { thread } = h.runner.create({ text: 'x' });
  const s = h.adapter.last;
  s.init();
  lose(s);
  await tick();
  s.out({ kind: 'cliTurn', note: 'Background command "tb land" completed' });
  h.net.up = true;
  h.clock.advance(5_000);
  await tick();
  assert.equal(runnerMessages(h, thread.id).length, 0, 'no carry-on into a running turn');
  assert.ok(h.store.load(thread.id)!.waitingForNetwork, 'the wait stays while it runs');
  // That turn can't get through either: the same outage, and once idle the
  // next probe carries the thread on.
  lose(s);
  await tick();
  assert.equal(notes(h, thread.id).filter((n) => n.startsWith('Lost the connection')).length, 1);
  h.clock.advance(60_000);
  await tick();
  assert.equal(s.sent.at(-1)?.text, CARRY_ON_NETWORK);
});

test("a released CLI's own turn, killed on its way out, leaves the wait for the carry-on", async () => {
  const h = netHarness();
  const { thread } = h.runner.create({ text: 'x' });
  const s = h.adapter.last;
  s.slowExit = true;
  s.init();
  lose(s);
  await tick();
  // Idle long enough to be released; as its input ends the CLI opens a turn
  // for a shell's result, which can't reach the API, and is killed.
  h.clock.advance(60 * 60_000);
  await tick();
  assert.ok(s.ended, 'released');
  s.out({ kind: 'cliTurn', note: 'Background command "tb land" was stopped' });
  s.exit();
  await tick();
  assert.equal(h.events(thread.id).findLast((e) => e.type === 'turn.completed')?.outcome, 'interrupted');
  assert.ok(h.store.load(thread.id)!.waitingForNetwork, 'still waiting');
  h.net.up = true;
  h.clock.advance(60_000);
  await tick();
  assert.equal(h.adapter.last.sent.at(-1)?.text, CARRY_ON_NETWORK);
});

test("Stop on the CLI's own turn during a wait ends the wait", async () => {
  const h = netHarness();
  const { thread } = h.runner.create({ text: 'x' });
  const s = h.adapter.last;
  s.init();
  lose(s);
  await tick();
  s.out({ kind: 'cliTurn', note: 'Background command "tb land" completed' });
  h.runner.interrupt(thread.id, { byMike: true });
  s.result('interrupted');
  await tick();
  assert.equal(h.store.load(thread.id)!.waitingForNetwork, undefined);
  h.net.up = true;
  h.clock.advance(120_000);
  await tick();
  assert.equal(runnerMessages(h, thread.id).length, 0);
});

test('Stop racing a no-token "completed" from the CLI still ends the wait', async () => {
  const h = netHarness();
  const { thread } = h.runner.create({ text: 'x' });
  const s = h.adapter.last;
  s.init();
  lose(s);
  await tick();
  s.out({ kind: 'cliTurn', note: 'Background command "tb land" completed' });
  h.runner.interrupt(thread.id, { byMike: true });
  s.result('completed', undefined, undefined, NO_TOKENS);
  await tick();
  assert.equal(h.store.load(thread.id)!.waitingForNetwork, undefined);
  h.net.up = true;
  h.clock.advance(120_000);
  await tick();
  assert.equal(runnerMessages(h, thread.id).length, 0);
});

test('a limit hit in a turn the CLI opens during the wait ends it: no network carry-on into the limit', async () => {
  const h = netHarness();
  const { thread } = h.runner.create({ text: 'x' });
  const s = h.adapter.last;
  s.init();
  lose(s);
  await tick();
  s.out({ kind: 'cliTurn', note: 'Background command "tb land" completed' });
  s.result('failed', undefined, "You've hit your usage limit", { errorKind: 'usageLimit', ...NO_TOKENS });
  await tick();
  assert.equal(h.store.load(thread.id)!.waitingForNetwork, undefined);
  h.net.up = true;
  h.clock.advance(120_000);
  await tick();
  assert.ok(!runnerMessages(h, thread.id).some((m) => m.text === CARRY_ON_NETWORK));
});

test("a message steered into the CLI's own turn during a wait ends the wait", async () => {
  const h = netHarness();
  const { thread } = h.runner.create({ text: 'x' });
  const s = h.adapter.last;
  s.init();
  lose(s);
  await tick();
  s.out({ kind: 'cliTurn', note: 'Background command "tb land" completed' });
  h.runner.send(thread.id, 'what happened?');
  await tick();
  assert.equal(s.sent.at(-1)?.text, 'what happened?', 'steered into the running turn');
  assert.equal(h.store.load(thread.id)!.waitingForNetwork, undefined);
  s.result('completed', undefined, undefined, NO_TOKENS);
  h.net.up = true;
  h.clock.advance(120_000);
  await tick();
  assert.equal(runnerMessages(h, thread.id).length, 0);
});

test('a CLI aborting its own turn as it closes leaves the wait', async () => {
  const h = netHarness();
  const { thread } = h.runner.create({ text: 'x' });
  const s = h.adapter.last;
  s.init();
  lose(s);
  await tick();
  s.out({ kind: 'cliTurn', note: 'Background command "tb land" completed' });
  s.result('interrupted');
  await tick();
  assert.ok(h.store.load(thread.id)!.waitingForNetwork);
  h.net.up = true;
  h.clock.advance(5_000);
  await tick();
  assert.equal(s.sent.at(-1)?.text, CARRY_ON_NETWORK);
});

test('Stop the CLI never answered before the runner stopped still ends the wait', async () => {
  const h = netHarness();
  const { thread } = h.runner.create({ text: 'x' });
  const s = h.adapter.last;
  s.init();
  lose(s);
  await tick();
  s.out({ kind: 'cliTurn', note: 'Background command "tb land" completed' });
  h.runner.interrupt(thread.id, { byMike: true });
  await h.runner.shutdown();
  const h2 = h.again();
  assert.equal(h2.store.load(thread.id)!.waitingForNetwork, undefined);
  h2.net.up = true;
  h2.clock.advance(120_000);
  await tick();
  assert.equal(runnerMessages(h2, thread.id).length, 0);
});
