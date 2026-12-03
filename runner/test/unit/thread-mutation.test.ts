// Thread mutation authority, caller checks, drain, projects, and remote routing
// (consolidated from 5 tiny thread-mutation-*.test.ts files to cut startup overhead).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { CallerGate } from '../../src/rpc-gate.ts';
import { makeHarness, tick } from '../helpers/fakes.ts';
import { buildThreadbearTools, type ThreadControl, type ProjectControl, type RemoteControl, type ScheduleControl } from '../../src/threadbear-mcp.ts';
import { CodexTools, type ToolDefinition } from '../../src/adapters/codex/tools.ts';
import { Projects } from '../../src/projects.ts';
import { FakeClock } from '../../src/clock.ts';
import { nullLogger } from '../../src/log.ts';
import { RpcServer } from '../../src/rpc.ts';
import { RunnerClient } from '../../src/client.ts';
import { threadKey } from '../../src/rpc-auth.ts';
import { tmpDir } from '../helpers/tmp.ts';
import type { PermissionMode } from '../../src/protocol.ts';

describe('thread-mutation-authority', () => {
  const changes = [{ title: 'new' }, { cwd: '/tmp' }, { accountId: 'claude-3' }, { poolId: null }, { model: null }, { effort: null }, { permissionMode: 'ask' }, { snoozedUntil: null }, { snoozedUntil: '2099-01-01T00:00:00Z' }, { archived: true }, { archived: false }, { starred: true }, { starred: false }];

  for (const mode of ['ask', 'auto'] as const) {
    test(`${mode}: every update and interrupt checks local, draining and unknown target authority`, () => {
      const h = makeHarness();
      const me = h.runner.create({ text: 'me', permissionMode: mode, accountId: 'claude-3' }).thread;
      const full = h.runner.create({ text: 'full', permissionMode: 'full', accountId: 'claude-3' }).thread;
      const remote = { owns: (id: string) => id === 'draining', summaries: () => [{ id: 'draining', title: 'draining', permissionMode: 'ask' as const, status: 'running' }] };
      const gate = new CallerGate({ runner: h.runner, remote });
      for (const id of [full.id, 'draining', 'unknown-remote']) {
        for (const change of changes) assert.throws(() => gate.check(me.id, 'threads.update', { threadId: id, ...change }), /update_thread|move_thread/);
        assert.throws(() => gate.check(me.id, 'threads.interrupt', { threadId: id }), /interrupt_thread/);
      }
      assert.throws(() => gate.check(me.id, 'threads.update', { threadId: me.id, futureControl: true }), /setting futureControl/);
      h.runner.update({ threadId: full.id, permissionMode: 'ask' });
      // A saved mode lowered during an active Full turn does not lower live access.
      assert.throws(() => gate.check(me.id, 'threads.update', { threadId: full.id, model: null }), /update_thread/);
    });

    test(`${mode}: saved Always rules still require one complete internal mutation card`, async () => {
      const h = makeHarness();
      const target = h.runner.create({ text: 'target', permissionMode: 'full', accountId: 'claude-3' }).thread;
      h.adapter.last.init();
      const me = h.runner.create({ text: 'me', permissionMode: mode, accountId: 'claude-3' }).thread;
      h.adapter.last.init();
      const tools = buildThreadbearTools(h.runner, me.id, () => h.clock.now());
      const codex = new CodexTools(tools as ToolDefinition[], {
        requestApproval: async () => { throw new Error('outer saved rule should cover this'); },
        cwd: () => h.home, mode: () => mode,
        rules: () => ['mcp__threadbear__update_thread', 'mcp__threadbear__interrupt_thread'], addRules: () => {},
      });
      for (const [tool, args] of [['update_thread', { threadId: target.id, title: 'visible', archived: true, model: null, effort: null }], ['interrupt_thread', { threadId: target.id }]] as const) {
        const before = h.events(me.id).length;
        const p = codex.call({ threadId: 'native', turnId: 'turn', callId: tool, namespace: 'threadbear', tool, arguments: args }, { fromChild: false, signal: new AbortController().signal });
        let card;
        for (let i = 0; i < 50 && !card; i++) { await tick(); card = h.events(me.id).slice(before).find((x) => x.type === 'approval.requested'); }
        assert.ok(card && card.type === 'approval.requested');
        assert.deepEqual(card.options, ['allow', 'deny']);
        if (tool === 'update_thread') {
          assert.equal(card.input.title, 'visible');
          assert.equal(card.input.archived, true);
          assert.equal(card.input.model, null);
          assert.equal(card.input.effort, null);
        }
        h.runner.respondApproval({ threadId: me.id, approvalId: card.approvalId, decision: 'deny' });
        await p;
        assert.equal(h.runner.get(target.id).title, 'target');
        assert.equal(h.runner.get(target.id).archivedAt, undefined);
        assert.equal(h.runner.get(target.id).status, 'running');
      }
    });
  }

  test('Auto interrupt of a Full thread goes to the user even when the card reviewer would allow it', async () => {
    let reviews = 0;
    const h = makeHarness(undefined, {}, { models: { generate: async (p) => {
      if (p.feature === 'cardReviewer') reviews++;
      return { ok: true, value: '{"verdict":"allow","why":"Stopping is harmless"}', model: 'test' };
    } } });
    const target = h.runner.create({ text: 'target', permissionMode: 'full', accountId: 'claude-3' }).thread;
    h.adapter.last.init();
    const me = h.runner.create({ text: 'me', permissionMode: 'auto', accountId: 'claude-3' }).thread;
    h.adapter.last.init();
    const tool = buildThreadbearTools(h.runner, me.id).find((x) => x.name === 'interrupt_thread')!;
    const p = tool.handler({ threadId: target.id } as never, {});
    let card;
    for (let i = 0; i < 50 && !card; i++) { await tick(); card = h.events(me.id).find((x) => x.type === 'approval.requested'); }
    assert.ok(card && card.type === 'approval.requested');
    assert.equal(reviews, 0);
    h.runner.respondApproval({ threadId: me.id, approvalId: card.approvalId, decision: 'deny' });
    await p;
    assert.equal(h.runner.get(target.id).status, 'running');
  });
});

describe('thread-mutation-caller', () => {
  for (const [name, at] of [['update_thread', 1], ['update_thread', 2], ['move_thread', 1], ['interrupt_thread', 1], ['join_project', 1], ['leave_project', 1]] as const) {
    test(`${name}: a configured caller downgrade during lookup ${at} refuses the stale Full request`, async () => {
      const home = tmpDir();
      const projects = new Projects({ home, clock: new FakeClock(), log: nullLogger });
      const h = makeHarness(home, {}, { projects });
      projects.start(h.runner);
      const me = h.runner.create({ text: 'me', permissionMode: 'full', accountId: 'claude-3' }).thread;
      h.adapter.last.init();
      const mode = name === 'update_thread' || name === 'move_thread' ? 'ask' : 'full';
      const target = h.runner.create({ text: 'target', permissionMode: mode, accountId: 'claude-3' }).thread;
      h.adapter.last.init();
      const project = projects.create({ title: 'Instructions', by: 'mike' });
      if (name === 'leave_project') projects.changeMembership(target.id, { add: [project.id], by: 'mike' });
      let reads = 0;
      const control = new Proxy(h.runner, { get(runner, key) {
        if (key === 'accessOf') return (id: string) => {
          if (++reads === at) runner.update({ threadId: me.id, permissionMode: 'ask' });
          return runner.accessOf(id);
        };
        const value = Reflect.get(runner, key);
        return typeof value === 'function' ? value.bind(runner) : value;
      } }) as ThreadControl;
      const tool = buildThreadbearTools(control, me.id, undefined, undefined, projects).find((x) => x.name === name)!;
      const out = await tool.handler({ threadId: target.id, project: project.id, ...(name === 'update_thread' ? { permissionMode: 'full' } : name === 'move_thread' ? { folder: tmpDir(), then: 'run it' } : {}) } as never, {});
      assert.equal(out.isError, true);
      assert.equal(h.runner.get(target.id).permissionMode, mode);
      assert.equal(h.runner.get(target.id).cwd, target.cwd);
      assert.equal(h.runner.get(target.id).status, 'running');
      assert.equal(Boolean(h.runner.get(target.id).projects?.some((p) => p.id === project.id)), name === 'leave_project');
    });
  }
});

describe('thread-mutation-drain', () => {
  test('old draining MCP handlers cannot forward owner mutations to the patched primary', async () => {
    const h = makeHarness();
    const token = 'test-token';
    const server = new RpcServer({ host: '127.0.0.1', port: 0, token, runner: h.runner, log: nullLogger, gate: new CallerGate({ runner: h.runner }), callerOf: async () => ({ kind: 'owner', pids: [4242] }), isDrainingPid: (pid) => pid === 4242 });
    const { port } = await server.listen();
    const url = `ws://127.0.0.1:${port}/rpc`;
    const target = h.runner.create({ text: 'full', permissionMode: 'full', accountId: 'claude-3' }).thread;
    h.adapter.last.init();
    const old = await RunnerClient.connect(url, token);
    const fixed = await RunnerClient.connect(url, token);
    const noHello = await RunnerClient.connect(url, token);
    const me = h.runner.create({ text: 'ask', permissionMode: 'ask', accountId: 'claude-3' }).thread;
    const thread = await RunnerClient.connect(url, threadKey(token, me.id), { threadId: me.id });
    try {
      await assert.rejects(noHello.call('threads.update', { threadId: target.id, model: null, threadMutationGuard: 1 }), /older runner/);
      await noHello.call('hello', { client: 'legacy', pid: 0, threadMutationGuard: 1 });
      await assert.rejects(noHello.call('threads.interrupt', { threadId: target.id }), /older runner/);
      await old.call('hello', { client: 'threadbear-drain', version: 'old' });
      for (const method of ['threads.update', 'threads.interrupt']) {
        await assert.rejects(old.call(method, { threadId: target.id, model: null, threadMutationGuard: 1 }), /older runner/);
      }
      await old.call('hello', { client: 'threadbear-desktop', threadMutationGuard: 1 });
      await assert.rejects(old.call('threads.update', { threadId: target.id, model: null }), /older runner/, 'hello cannot rebrand an old connection');
      await fixed.call('hello', { client: 'threadbear-drain', threadMutationGuard: 1 });
      await fixed.call('threads.update', { threadId: target.id, title: 'new' });
      assert.equal(h.runner.get(target.id).title, 'new');
      await thread.call('hello', { client: 'threadbear-drain', threadMutationGuard: 1 });
      await assert.rejects(thread.call('threads.update', { threadId: target.id, model: null }), /update_thread/);
      await assert.rejects(thread.call('threads.interrupt', { threadId: target.id }), /interrupt_thread/);
      assert.equal(h.runner.get(target.id).status, 'running');
    } finally { old.close(); fixed.close(); thread.close(); noHello.close(); await server.close(); }
  });
});

describe('thread-mutation-projects', () => {
  for (const mode of ['ask', 'auto'] as const) {
    test(`${mode}: leaving a higher-access project needs a human card and executes only the shown change`, async () => {
      const home = tmpDir();
      const projects = new Projects({ home, clock: new FakeClock(), log: nullLogger });
      const h = makeHarness(home, {}, { projects });
      projects.start(h.runner);
      const me = h.runner.create({ text: 'me', permissionMode: mode, accountId: 'claude-3' }).thread;
      h.adapter.last.init();
      const target = h.runner.create({ text: 'target', permissionMode: 'full', accountId: 'claude-3' }).thread;
      h.adapter.last.init();
      const p = projects.create({ title: 'Instructions', notes: 'Keep these instructions', by: 'mike' });
      projects.changeMembership(target.id, { add: [p.id], by: 'mike' });
      const tool = buildThreadbearTools(h.runner, me.id, undefined, undefined, projects).find((t) => t.name === 'leave_project')!;
      for (const allow of [false, true]) {
        const from = h.events(me.id).length;
        const pending = tool.handler({ project: p.id, threadId: target.id } as never, {});
        let card;
        for (let i = 0; i < 50 && !card; i++) { await tick(); card = h.events(me.id).slice(from).find((e) => e.type === 'approval.requested'); }
        assert.ok(card && card.type === 'approval.requested');
        assert.equal(card.input.project, p.id);
        assert.equal(card.input.threadId, target.id);
        h.runner.respondApproval({ threadId: me.id, approvalId: card.approvalId, decision: allow ? 'allow' : 'deny' });
        await pending;
        assert.equal(Boolean(h.runner.get(target.id).projects?.some((x) => x.id === p.id)), !allow);
      }
    });
  }

  for (const name of ['join_project', 'leave_project']) {
    test(`${name}: final membership sink refuses a target raised while an async operation was pending`, async () => {
      const home = tmpDir();
      const projects = new Projects({ home, clock: new FakeClock(), log: nullLogger });
      const h = makeHarness(home, {}, { projects });
      projects.start(h.runner);
      const me = h.runner.create({ text: 'me', permissionMode: 'ask', accountId: 'claude-3' }).thread;
      h.adapter.last.init();
      const target = h.runner.create({ text: 'target', permissionMode: 'ask', accountId: 'claude-3' }).thread;
      h.adapter.last.init();
      const p = projects.create({ title: 'Instructions', by: 'mike' });
      if (name === 'leave_project') projects.changeMembership(target.id, { add: [p.id], by: 'mike' });
      const control = new Proxy(projects, { get(obj, key) {
        if (key === 'changeMembership') return (id: string, change: Parameters<Projects['changeMembership']>[1]) => {
          h.runner.update({ threadId: id, permissionMode: 'full' });
          return obj.changeMembership(id, change);
        };
        const value = Reflect.get(obj, key);
        return typeof value === 'function' ? value.bind(obj) : value;
      } }) as ProjectControl;
      const tool = buildThreadbearTools(h.runner, me.id, undefined, undefined, control).find((t) => t.name === name)!;
      const result = await tool.handler({ project: p.id, threadId: target.id } as never, {});
      assert.equal(result.isError, true);
      assert.equal(Boolean(h.runner.get(target.id).projects?.some((x) => x.id === p.id)), name === 'leave_project');
    });
  }
});

describe('thread-mutation-remote', () => {
  function setup(mode: PermissionMode = 'ask') {
    const h = makeHarness();
    const me = h.runner.create({ text: 'me', permissionMode: mode, accountId: 'claude-3' }).thread;
    h.adapter.last.init();
    const remoteId = '12345678-1234-1234-1234-123456789012';
    const calls: unknown[] = [];
    const remote: RemoteControl = {
      list: async () => ({ runners: [], threads: [{ threadId: remoteId, runnerId: 'remote', title: 'remote full', permissionMode: 'full', status: 'running', cwd: '/work', accountId: 'claude-3', provider: 'claude', needsYou: false, unread: false, preview: '', createdAt: '', lastActivityAt: '' }] }),
      call: async (...p) => { calls.push(p); return {}; },
    };
    return { h, me, remoteId, remote, calls };
  }

  async function answer(s: ReturnType<typeof setup>, run: () => Promise<unknown>, allowed: boolean, waiting?: () => void) {
    const from = s.h.events(s.me.id).length;
    const promise = run();
    let card;
    for (let i = 0; i < 50 && !card; i++) { await tick(); card = s.h.events(s.me.id).slice(from).find((x) => x.type === 'approval.requested'); }
    assert.ok(card && card.type === 'approval.requested');
    waiting?.();
    s.h.runner.respondApproval({ threadId: s.me.id, approvalId: card.approvalId, decision: allowed ? 'allow' : 'deny' });
    await promise;
    return card;
  }

  for (const mode of ['ask', 'auto'] as const) {
    test(`${mode}: relayed interrupt, snooze and archive require their own complete card`, async () => {
      const s = setup(mode);
      const tools = buildThreadbearTools(s.h.runner, s.me.id, () => s.h.clock.now(), undefined, undefined, undefined, { remote: () => s.remote });
      const update = tools.find((x) => x.name === 'update_thread')!;
      for (const change of [{ title: 'new' }, { model: null }, { effort: null }, { pool: null }, { permissionMode: 'ask' }]) {
        const out = await update.handler({ threadId: s.remoteId, ...change } as never, {});
        assert.equal(out.isError, true, 'settings unavailable remotely must fail before dispatch');
        assert.equal(s.calls.length, 0);
      }
      for (const [name, change] of [['interrupt_thread', {}], ['update_thread', { archived: true }], ['update_thread', { archived: false }], ['update_thread', { snooze: 'off' }], ['update_thread', { snooze: '1h', archived: true }]] as const) {
        const tool = tools.find((x) => x.name === name)!;
        const call = () => tool.handler({ threadId: s.remoteId, ...change } as never, {});
        const before = s.calls.length;
        const denied = await answer(s, call, false);
        assert.equal(s.calls.length, before);
        assert.equal(denied.input.threadId, s.remoteId);
        const allowed = await answer(s, call, true);
        assert.equal(s.calls.length, before + 1);
        const sent = s.calls.at(-1) as [string, string, Record<string, unknown>];
        assert.deepEqual(sent[2], allowed.input, 'only the mutation on the card is relayed');
      }
    });
  }

  test('a target raised during the final caller lookup is refused by the final sink', async () => {
    const s = setup();
    const target = s.h.runner.create({ text: 'target', permissionMode: 'ask', accountId: 'claude-3' }).thread;
    s.h.adapter.last.init();
    let callerReads = 0;
    const control = new Proxy(s.h.runner, { get(runner, k) {
      if (k === 'get') return (id: string) => {
        if (id === s.me.id && ++callerReads === 2) runner.update({ threadId: target.id, permissionMode: 'full' });
        return runner.get(id);
      };
      const v = Reflect.get(runner, k);
      return typeof v === 'function' ? v.bind(runner) : v;
    } }) as ThreadControl;
    const tool = buildThreadbearTools(control, s.me.id).find((x) => x.name === 'update_thread')!;
    const out = await tool.handler({ threadId: target.id, title: 'should not change', model: null } as never, {});
    assert.equal(out.isError, true);
    assert.equal(s.h.runner.get(target.id).title, 'target');
    assert.equal(s.h.runner.get(target.id).permissionMode, 'full');
  });

  test('an approved combined mutation executes once even if its target changes access while the card waits', async () => {
    const s = setup();
    const target = s.h.runner.create({ text: 'target', permissionMode: 'full', accountId: 'claude-3' }).thread;
    s.h.adapter.last.init();
    const tools = buildThreadbearTools(s.h.runner, s.me.id);
    const tool = tools.find((x) => x.name === 'update_thread')!;
    const card = await answer(s, () => tool.handler({ threadId: target.id, title: 'allowed', model: null, archived: true } as never, {}), true, () => s.h.runner.update({ threadId: target.id, permissionMode: 'ask' }));
    assert.equal(card.input.archived, true);
    assert.equal(s.h.runner.get(target.id).title, 'allowed');
    assert.ok(s.h.runner.get(target.id).archivedAt);
  });

  test('the final sink refuses a target raised after an unapproved update was checked', async () => {
    const s = setup();
    const target = s.h.runner.create({ text: 'target', permissionMode: 'ask', accountId: 'claude-3' }).thread;
    s.h.adapter.last.init();
    const control = new Proxy(s.h.runner, { get(runner, k) {
      if (k === 'update') return (p: Parameters<typeof runner.update>[0]) => {
        runner.update({ threadId: target.id, permissionMode: 'full' });
        return runner.update(p);
      };
      const v = Reflect.get(runner, k);
      return typeof v === 'function' ? v.bind(runner) : v;
    } }) as ThreadControl;
    const tool = buildThreadbearTools(control, s.me.id).find((x) => x.name === 'update_thread')!;
    const out = await tool.handler({ threadId: target.id, title: 'should not change' } as never, {});
    assert.equal(out.isError, true);
    assert.equal(s.h.runner.get(target.id).title, 'target');
  });

  test('a move waiting for a draining runner’s schedule lookup cannot reach a newly Full target', async () => {
    const s = setup();
    const target = s.h.runner.create({ text: 'target', permissionMode: 'ask', accountId: 'claude-3' }).thread;
    s.h.adapter.last.init();
    const schedules = { list: async () => { s.h.runner.update({ threadId: target.id, permissionMode: 'full' }); return []; } } as unknown as ScheduleControl;
    const tool = buildThreadbearTools(s.h.runner, s.me.id, undefined, schedules).find((x) => x.name === 'move_thread')!;
    const out = await tool.handler({ threadId: target.id, folder: tmpDir() } as never, {});
    assert.equal(out.isError, true);
    assert.equal(s.h.runner.get(target.id).cwd, target.cwd);
  });

  test('a mode-raise card does not authorize an unrelated Full turn started while it waits', async () => {
    const s = setup();
    const target = s.h.runner.create({ text: 'target', permissionMode: 'ask', accountId: 'claude-3' }).thread;
    s.h.adapter.last.init();
    const tool = buildThreadbearTools(s.h.runner, s.me.id).find((x) => x.name === 'update_thread')!;
    let result: unknown;
    await answer(s, async () => { result = await tool.handler({ threadId: target.id, permissionMode: 'auto', archived: true, model: null } as never, {}); }, true, () => s.h.runner.update({ threadId: target.id, permissionMode: 'full' }));
    assert.equal((result as { isError: boolean }).isError, true);
    assert.equal(s.h.runner.get(target.id).permissionMode, 'full');
    assert.equal(s.h.runner.get(target.id).archivedAt, undefined);
  });

  test('a schedule-check move card does not authorize a target raised to Full while it waits', async () => {
    const s = setup();
    const target = s.h.runner.create({ text: 'target', permissionMode: 'ask', accountId: 'claude-3' }).thread;
    s.h.adapter.last.init();
    const schedules = { list: async () => [{ threadId: target.id, title: 'check', check: './check.sh' }] } as unknown as ScheduleControl;
    const tool = buildThreadbearTools(s.h.runner, s.me.id, undefined, schedules).find((x) => x.name === 'move_thread')!;
    let result: unknown;
    await answer(s, async () => { result = await tool.handler({ threadId: target.id, folder: tmpDir() } as never, {}); }, true, () => s.h.runner.update({ threadId: target.id, permissionMode: 'full' }));
    assert.equal((result as { isError: boolean }).isError, true);
    assert.equal(s.h.runner.get(target.id).cwd, target.cwd);
  });

  test('a cross-runner move explicitly asks about Full access before a concurrent target raise', async () => {
    const s = setup();
    const target = s.h.runner.create({ text: 'target', permissionMode: 'ask', accountId: 'claude-3' }).thread;
    s.h.adapter.last.init();
    s.remote.runners = async () => [{ id: 'cloud', name: 'Cloud' }];
    s.remote.move = async (p) => { s.calls.push(p); return 'Moving'; };
    const tool = buildThreadbearTools(s.h.runner, s.me.id, undefined, undefined, undefined, undefined, { remote: () => s.remote }).find((x) => x.name === 'move_thread')!;
    const run = () => tool.handler({ threadId: target.id, runner: 'cloud', folder: '/untrusted' } as never, {});
    await answer(s, run, false);
    assert.equal(s.calls.length, 0);
    const card = await answer(s, run, true, () => s.h.runner.update({ threadId: target.id, permissionMode: 'full' }));
    assert.match(card.title, /Full access/);
    assert.equal(card.input.folder, '/untrusted');
    assert.equal(s.calls.length, 1);
  });
});

test('older draining handlers cannot forward unbound schedule mutations', async () => {
  const h = makeHarness();
  const token = 'test-token';
  let calls = 0;
  const methods = Object.fromEntries(['schedules.update', 'schedules.delete', 'schedules.run'].map((method) => [method, () => { calls++; return {}; }]));
  const server = new RpcServer({ host: '127.0.0.1', port: 0, token, runner: h.runner, log: nullLogger, methods, callerOf: async () => ({ kind: 'owner', pids: [4242] }), isDrainingPid: (pid) => pid === 4242 });
  const { port } = await server.listen();
  const old = await RunnerClient.connect(`ws://127.0.0.1:${port}/rpc`, token);
  const patched = await RunnerClient.connect(`ws://127.0.0.1:${port}/rpc`, token);
  try {
    for (const method of Object.keys(methods)) await assert.rejects(old.call(method, { scheduleId: 's', scheduleMutationGuard: 1 }), /older runner/);
    await old.call('hello', { client: 'threadbear-drain', threadMutationGuard: 1 });
    for (const method of Object.keys(methods)) await assert.rejects(old.call(method, { scheduleId: 's' }), /older runner/);
    assert.equal(calls, 0);
    await patched.call('hello', { client: 'threadbear-drain', threadMutationGuard: 1, scheduleMutationGuard: 1 });
    for (const method of Object.keys(methods)) await patched.call(method, { scheduleId: 's' });
    assert.equal(calls, 3);
  } finally { old.close(); patched.close(); await server.close(); }
});

// Daybreak findings 219 and 222: an older draining runner sends no
// creatorMode and no brief ceiling, so its creations and brief changes wait.
test('older draining handlers cannot forward creations or brief changes without their authority', async () => {
  const h = makeHarness();
  const token = 'test-token';
  let calls = 0;
  const count = () => { calls++; return {}; };
  const methods = { 'threads.create': count, 'schedules.create': count, 'drain.projects': count };
  const server = new RpcServer({ host: '127.0.0.1', port: 0, token, runner: h.runner, log: nullLogger, methods, callerOf: async () => ({ kind: 'owner', pids: [4242] }), isDrainingPid: (pid) => pid === 4242 });
  const { port } = await server.listen();
  const old = await RunnerClient.connect(`ws://127.0.0.1:${port}/rpc`, token);
  const patched = await RunnerClient.connect(`ws://127.0.0.1:${port}/rpc`, token);
  const calling: [string, Record<string, unknown>][] = [['schedules.create', { text: 'x' }], ['drain.projects', { op: 'update', args: [] }], ['drain.projects', { op: 'editNotes', args: [] }], ['drain.projects', { op: 'appendNote', args: [] }], ['drain.projects', { op: 'create', args: [] }]];
  try {
    await old.call('hello', { client: 'threadbear-drain', threadMutationGuard: 1, scheduleMutationGuard: 1 });
    for (const [method, p] of calling) await assert.rejects(old.call(method, p), /older runner/);
    await assert.rejects(old.call('threads.create', { text: 'x', accountId: 'claude-3' }), /older runner/);
    assert.equal(h.runner.list().length, 0);
    // Reads and links are still fine.
    await old.call('drain.projects', { op: 'find', args: ['x'] });
    assert.equal(calls, 1);
    await patched.call('hello', { client: 'threadbear-drain', threadMutationGuard: 1, scheduleMutationGuard: 1, creationGuard: 1 });
    for (const [method, p] of calling) await patched.call(method, p);
    assert.equal(calls, 1 + calling.length);
  } finally { old.close(); patched.close(); await server.close(); }
});
