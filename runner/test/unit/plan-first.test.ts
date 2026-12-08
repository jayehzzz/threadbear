// "Plan first" (docs/protocol.md): a plan card Alex approves or sends back.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeHarness, tick } from '../helpers/fakes.ts';
import { RpcError } from '../../src/protocol.ts';
import { PLAN_GO_AHEAD } from '../../src/runner/approvals.ts';
import { WROTE_INSTEAD } from '../../src/runner.ts';
import { gateThreadbearTool } from '../../src/adapters/tool-gate.ts';
import type { ToolApprovalAnswer, ToolApprovalRequest } from '../../src/adapters/types.ts';
import { buildThreadbearTools } from '../../src/threadbear-mcp.ts';
import { CallerGate } from '../../src/rpc-gate.ts';
import { PLAN_EXIT_REFUSED } from '../../src/access.ts';

function planThread(h: ReturnType<typeof makeHarness>, from: 'full' | 'ask' = 'full') {
  const { thread } = h.runner.create({ text: 'Add CSV export', accountId: 'claude-3', permissionMode: from });
  h.runner.update({ threadId: thread.id, permissionMode: 'plan' });
  const s = h.adapter.last;
  s.init();
  return { id: thread.id, s };
}

// Claude's part: the plan, then its ExitPlanMode call waiting on an approval.
function propose(s: ReturnType<typeof planThread>['s'], itemId = 'tu-plan') {
  s.out({ kind: 'planProposed', itemId, text: '1. Add toCsv\n2. Add a button' });
  return s.sink.requestApproval({ toolUseId: itemId, name: 'ExitPlanMode', title: 'Finish the plan', input: { plan: '...' }, canAlwaysAllow: false, signal: new AbortController().signal });
}

test('choosing Plan first remembers the mode to go back to', () => {
  const h = makeHarness();
  const { id, s } = planThread(h, 'ask');
  assert.equal(h.runner.get(id).permissionMode, 'plan');
  assert.deepEqual(s.modes, ['plan']);
});

test('Go ahead allows the ExitPlanMode call and leaves plan mode for the earlier mode', async () => {
  const h = makeHarness();
  const { id, s } = planThread(h, 'ask');
  const answer = propose(s);
  const proposed = h.events(id).find((e) => e.type === 'plan.proposed');
  assert.equal(proposed.itemId, 'tu-plan');
  assert.match(proposed.text, /toCsv/);
  assert.equal(h.runner.get(id).needsYou, true);
  h.runner.approvePlan({ threadId: id, itemId: 'tu-plan' });
  assert.deepEqual(await answer, { decision: 'allow', message: undefined, mode: 'ask' });
  const types = h.events(id).map((e) => e.type);
  assert.ok(types.indexOf('plan.resolved') > types.indexOf('approval.resolved'));
  assert.equal(h.events(id).find((e) => e.type === 'plan.resolved').decision, 'go');
  assert.equal(h.runner.get(id).permissionMode, 'ask');
  // The CLI switches through the approval's answer, not a second call.
  assert.deepEqual(s.modes, ['plan']);
  assert.throws(() => h.runner.approvePlan({ threadId: id, itemId: 'tu-plan' }), RpcError);
});

test('allowing the plan from any card (Return, the phone) goes ahead too, to full by default', async () => {
  const h = makeHarness();
  const { id, s } = planThread(h);
  const answer = propose(s);
  const req = h.events(id).find((e) => e.type === 'approval.requested');
  assert.deepEqual(req.options, ['allow', 'deny']);
  h.runner.respondApproval({ threadId: id, approvalId: req.approvalId, decision: 'allow' });
  assert.equal((await answer).mode, 'full');
  assert.equal(h.runner.get(id).permissionMode, 'full');
});

test('writing instead of approving sends the plan back and stays in plan mode', async () => {
  const h = makeHarness();
  const { id, s } = planThread(h);
  const answer = propose(s);
  h.runner.send(id, 'Use the existing export helper instead');
  assert.deepEqual(await answer, { decision: 'deny', message: WROTE_INSTEAD });
  assert.deepEqual(h.events(id).filter((e) => e.type === 'plan.resolved').map((e) => e.decision), ['revise']);
  assert.equal(h.runner.get(id).permissionMode, 'plan');
  assert.throws(() => h.runner.approvePlan({ threadId: id, itemId: 'tu-plan' }), /no longer waiting/);
});

test("a plan with no call waiting (Codex's, or after a restart) goes ahead in words", async () => {
  const h = makeHarness();
  const { id, s } = planThread(h);
  s.out({ kind: 'planProposed', itemId: 'item-7', text: 'Step one' });
  s.result();
  await tick();
  h.runner.approvePlan({ threadId: id, itemId: 'item-7' });
  await tick();
  assert.equal(h.runner.get(id).permissionMode, 'full');
  assert.deepEqual(s.modes, ['plan', 'full']);
  const sent = h.events(id).filter((e) => e.type === 'user.message').at(-1);
  assert.equal(sent.text, PLAN_GO_AHEAD);
  // Its own Go ahead isn't read as sending the plan back.
  assert.deepEqual(h.events(id).filter((e) => e.type === 'plan.resolved').map((e) => e.decision), ['go']);
});

test('a message to a waiting Codex plan sends it back; a newer plan replaces an older one', async () => {
  const h = makeHarness();
  const { id, s } = planThread(h);
  s.out({ kind: 'planProposed', itemId: 'a', text: 'One' });
  s.out({ kind: 'planProposed', itemId: 'b', text: 'Two' });
  s.result();
  await tick();
  h.runner.send(id, 'Smaller steps please');
  assert.deepEqual(
    h.events(id).filter((e) => e.type === 'plan.resolved').map((e) => [e.itemId, e.decision]),
    [['a', 'revise'], ['b', 'revise']],
  );
  assert.equal(h.runner.get(id).permissionMode, 'plan');
});

// Gemini's second review of Daybreak finding 224: approving a plan that
// would raise the thread above a message its CLI hasn't started on yet is
// refused before the card is touched, so it stays up and can be approved
// once the agent has the message.
test('a plan approval refused by a held message keeps its card up', async () => {
  const h = makeHarness();
  const { id, s } = planThread(h);
  const answer = propose(s);
  const st = h.runner.threads.get(id)!;
  const turn = st.rt.turn!;
  turn.ceilings = new Map([[turn.turnId, 'ask']]);
  const session = s as unknown as { unstarted?: () => string[] };
  session.unstarted = () => [turn.turnId];
  const req = h.events(id).find((e) => e.type === 'approval.requested');
  assert.throws(() => h.runner.respondApproval({ threadId: id, approvalId: req.approvalId, decision: 'allow' }), /hasn't started on a message/);
  assert.ok(st.rt.approvals.has(req.approvalId), 'the card is still pending');
  assert.ok(!h.events(id).some((e) => e.type === 'approval.resolved'));
  assert.equal(h.runner.get(id).permissionMode, 'plan');
  assert.equal(st.rec.openPlan, 'tu-plan');
  session.unstarted = () => [];
  h.runner.respondApproval({ threadId: id, approvalId: req.approvalId, decision: 'allow' });
  assert.equal((await answer).mode, 'full');
});

// Daybreak 232 (5 Dec 2026): Plan first ranked with Ask, and an Always allow
// saved for update_thread (or any tool that changes something) under Ask or
// Auto still counted once the thread was in Plan first, so its agent could
// switch itself to Ask with no plan approved. In Plan first those rules
// don't count, and only Mike takes a thread out of it.
test('Plan first: saved Always allow rules for update_thread and another changing tool still ask', async () => {
  let mode: 'plan' | 'ask' = 'plan';
  const asked: ToolApprovalRequest[] = [];
  const added: string[][] = [];
  const deps = {
    requestApproval: async (req: ToolApprovalRequest): Promise<ToolApprovalAnswer> => (asked.push(req), { decision: 'allowAlways' }),
    cwd: () => '/tmp',
    mode: () => mode,
    rules: () => ['mcp__threadbear__update_thread', 'mcp__threadbear__update_project'],
    addRules: (r: string[]) => void added.push(r),
  };
  const call = (fullName: string, args: Record<string, unknown> = {}) => gateThreadbearTool(deps, { fullName, args, signal: new AbortController().signal });
  for (const name of ['mcp__threadbear__update_thread', 'mcp__threadbear__update_project']) assert.deepEqual(await call(name, { permissionMode: 'ask' }), { allowed: true });
  assert.deepEqual(asked.map((a) => [a.name, a.canAlwaysAllow]), [['mcp__threadbear__update_thread', false], ['mcp__threadbear__update_project', false]], 'each asked Mike, with no Always allow');
  assert.deepEqual(added, [], 'and an Always answer saves nothing in Plan first');
  // A read is never asked about.
  assert.deepEqual(await call('mcp__threadbear__list_threads'), { allowed: true });
  assert.equal(asked.length, 2);
  // In Ask the same rules let both through unasked, so the check above means something.
  mode = 'ask';
  for (const name of ['mcp__threadbear__update_thread', 'mcp__threadbear__update_project']) assert.deepEqual(await call(name), { allowed: true });
  assert.equal(asked.length, 2);
});

test('Plan first: a card shown in Ask and answered Always after the switch keeps no rule', async () => {
  let mode: 'plan' | 'ask' = 'ask';
  const added: string[][] = [];
  const gate = gateThreadbearTool({
    requestApproval: async (): Promise<ToolApprovalAnswer> => {
      mode = 'plan';
      return { decision: 'allowAlways' };
    },
    cwd: () => '/tmp',
    mode: () => mode,
    rules: () => [],
    addRules: (r: string[]) => void added.push(r),
  }, { fullName: 'mcp__threadbear__update_project', args: {}, signal: new AbortController().signal });
  assert.deepEqual(await gate, { allowed: true });
  assert.deepEqual(added, []);
});

test('Plan first: no agent takes a thread out of it, through update_thread, a thread key or the runner; Mike still does', async () => {
  const h = makeHarness();
  const { id } = planThread(h, 'ask');
  const other = h.runner.create({ text: 'Busy elsewhere', accountId: 'claude-3', permissionMode: 'full' }).thread.id;
  const run = async (self: string, args: Record<string, unknown>) => {
    const t = buildThreadbearTools(h.runner, self, () => h.clock.now(), undefined, undefined, undefined, { sleep: async () => {}, otherThreadsNote: false }).find((x) => x.name === 'update_thread')!;
    const r = (await t.handler(args as never, {})) as { content: { text: string }[]; isError?: boolean };
    return { error: Boolean(r.isError), text: r.content.map((c) => c.text).join('\n') };
  };
  for (const to of ['ask', 'auto', 'full']) {
    const self = await run(id, { permissionMode: to });
    assert.equal(self.error, true, to);
    assert.match(self.text, /Plan first/);
    const fromFull = await run(other, { threadId: id, permissionMode: to });
    assert.equal(fromFull.error, true, `${to} from a Full thread`);
    assert.equal(h.runner.get(id).permissionMode, 'plan');
  }
  assert.equal(h.events(id).filter((e) => e.type === 'approval.requested').length, 0, 'no card stands in for the plan');
  const gate = new CallerGate({ runner: h.runner });
  for (const caller of [id, other]) assert.throws(() => gate.check(caller, 'threads.update', { threadId: id, permissionMode: 'ask' }), (e: unknown) => e instanceof RpcError && e.message === PLAN_EXIT_REFUSED, caller);
  assert.throws(() => h.runner.update({ threadId: id, permissionMode: 'ask', byAgent: true }), (e: unknown) => e instanceof RpcError && e.message === PLAN_EXIT_REFUSED);
  assert.equal(h.runner.get(id).permissionMode, 'plan');
  // A key may still rename it, and Mike picking the mode in the app moves it.
  assert.doesNotThrow(() => gate.check(id, 'threads.update', { threadId: id, title: 'CSV export' }));
  h.runner.update({ threadId: id, permissionMode: 'ask' });
  assert.equal(h.runner.get(id).permissionMode, 'ask');
});
