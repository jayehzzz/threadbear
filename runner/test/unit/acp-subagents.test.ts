import { test, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ACP_WAKE_GRACE_MS, AcpAdapter, AcpSession } from '../../src/adapters/acp/adapter.ts';
import { ACP_AGENTS } from '../../src/adapters/acp/agents.ts';
import {
  OpencodeSubagentTranscripts,
  opencodeSessionBusy,
  probeOpencodeSubagents,
  readOpencodeSubagentTranscript,
  type OpencodeSubagentProbe,
  type OpencodeSubagentSnapshot,
} from '../../src/adapters/acp/opencode-subagents.ts';
import { fileContext } from '../../src/adapters/context.ts';
import { ErrorCode, type Account, type PersistedEvent } from '../../src/protocol.ts';
type ApprovalRequestedEvent = Extract<PersistedEvent, { type: 'approval.requested' }>;
import { nullLogger } from '../../src/log.ts';
import { ProcessRegistry } from '../../src/proc.ts';
import { buildThreadbearTools } from '../../src/threadbear-mcp.ts';
import { sectionOf } from '../../src/wait-state.ts';
import { FakeClock } from '../../src/clock.ts';
import { FakeAccounts, makeHarness } from '../helpers/fakes.ts';

const FAKE = path.join(import.meta.dirname, '..', 'helpers', 'fake-acp-agent.mjs');

const inheritedPath = process.env.PATH;
beforeEach(() => {
  process.env.PATH = `/usr/bin:/bin:/usr/sbin:/sbin:${path.dirname(process.execPath)}`;
});
afterEach(() => {
  if (inheritedPath === undefined) delete process.env.PATH;
  else process.env.PATH = inheritedPath;
});

function tmp(): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tb-acp-sub-')));
}

const made: string[] = [];
const sessions: { end(o?: { hard?: boolean }): Promise<void> }[] = [];
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((s) => s.end({ hard: true }).catch(() => undefined)));
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

async function until(cond: () => boolean, ms = 4000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 10));
  }
}

function flushImmediate(): Promise<void> {
  return new Promise((r) => setImmediate(r));
}

function notifyAgent(session: AcpSession, method: string, params: Record<string, unknown>): void {
  const s = session as unknown as { sessionId?: string; proc: { notify(method: string, params?: unknown): void } };
  assert.ok(s.sessionId, 'sessionId should be established');
  s.proc.notify(method, { sessionId: s.sessionId, ...params });
}

function makeOpencodeDb(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE session_v2 (
      id TEXT PRIMARY KEY,
      parent_id TEXT,
      title TEXT,
      agent TEXT,
      model TEXT,
      time_created INTEGER NOT NULL,
      time_busy INTEGER,
      time_idle INTEGER,
      idle_outcome TEXT
    );
    CREATE TABLE session_message (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      type TEXT NOT NULL,
      seq INTEGER NOT NULL,
      time_created INTEGER NOT NULL,
      data TEXT NOT NULL
    );
    CREATE TABLE session_part (
      message_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      type TEXT NOT NULL,
      call_id TEXT,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      data TEXT NOT NULL,
      PRIMARY KEY (message_id, ordinal)
    );
  `);
  return db;
}

function makeRig(o: {
  probeSubagents?: (ids: string[]) => OpencodeSubagentProbe;
  opencodeDbPath?: string;
  pollMs?: number;
  settleMs?: { endTurn?: number; endTurnWaitText?: number; text?: number; idle?: number; toolStall?: number };
  idleMs?: number;
  withEndTurn?: boolean;
  clock?: FakeClock;
  env?: Record<string, string>;
  provider?: 'opencode' | 'cursor';
}) {
  const root = tmp();
  made.push(root);
  const logFile = path.join(root, 'fake.log');
  const provider = o.provider ?? 'opencode';
  const registry = new ProcessRegistry(path.join(root, 'run'), nullLogger);
  let runnerRef: ReturnType<typeof makeHarness>['runner'] | undefined;
  let lastSession: AcpSession | undefined;
  const acp = new AcpAdapter({
    agent: ACP_AGENTS[provider],
    binary: () => FAKE,
    registry,
    log: nullLogger,
    env: {
      PATH: process.env.PATH,
      FAKE_ACP_LOG: logFile,
      ...(provider === 'cursor' ? { FAKE_ACP_NAME: 'Cursor' } : {}),
      ...o.env,
    },
    timings: { closeWaitMs: 300 },
    ...(o.clock ? { now: () => o.clock!.now() } : {}),
    ...(o.probeSubagents ? { probeSubagents: o.probeSubagents } : {}),
    ...(o.opencodeDbPath ? { opencodeDbPath: o.opencodeDbPath } : {}),
    backgroundShellPollMs: o.pollMs ?? 20,
    unsolicitedSettleMs: o.settleMs ?? { endTurn: 40, text: 80, idle: 180 },
    ...(o.withEndTurn
      ? {
          toolsFor: (threadId) =>
            buildThreadbearTools(runnerRef!, threadId, Date.now, undefined, undefined, undefined, {
              provider: 'codex',
              oneReply: () => true,
            }),
        }
      : {}),
  });
  const startAcp = acp.start.bind(acp);
  acp.start = (opts, sink) => {
    const s = startAcp(opts, sink) as AcpSession;
    lastSession = s;
    sessions.push(s);
    return s;
  };
  const accountId = `${provider}-main`;
  const account: Account = { id: accountId, provider, title: provider, configDir: root };
  const h = makeHarness(
    path.join(root, 'home'),
    { ...(o.withEndTurn ? { oneReply: true } : {}), ...(o.idleMs !== undefined ? { idleMs: o.idleMs } : {}) },
    {
      adapters: { [provider]: acp },
      accounts: new FakeAccounts([account]),
      ...(o.clock ? { clock: o.clock } : {}),
      ...(o.opencodeDbPath ? { opencodeDbPath: o.opencodeDbPath } : {}),
    },
  );
  runnerRef = h.runner;
  return {
    root,
    logFile,
    accountId,
    h,
    session: () => lastSession!,
    readLog: () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []),
    async close() {
      await h.runner.shutdown();
      await registry.killAll(200);
    },
  };
}

test('opening an OpenCode DB loads node:sqlite lazily and suppresses only its ExperimentalWarning', async () => {
  const { spawnSync } = await import('node:child_process');
  const { pathToFileURL } = await import('node:url');
  const subagents = pathToFileURL(path.join(import.meta.dirname, '..', '..', 'src', 'adapters', 'acp', 'opencode-subagents.ts')).href;
  const tally = pathToFileURL(path.join(import.meta.dirname, '..', '..', 'src', 'token-tally.ts')).href;
  const helper = pathToFileURL(path.join(import.meta.dirname, '..', '..', 'src', 'sqlite.ts')).href;
  // 1. Importing opencode-subagents and token-tally does not load node:sqlite.
  const eagerCheck = `
    await import(${JSON.stringify(subagents)});
    await import(${JSON.stringify(tally)});
    if (process.moduleLoadList.some((m) => m.toLowerCase().includes("sqlite"))) process.exit(9);
  `;
  const r0 = spawnSync(process.execPath, ['--input-type=module', '-e', eagerCheck], { env: { ...process.env, NODE_OPTIONS: '' }, encoding: 'utf8' });
  assert.equal(r0.status, 0, r0.stderr);
  assert.doesNotMatch(r0.stderr, /SQLite/);

  // 2. openSqlite loads node:sqlite on demand, suppresses only SQLite's ExperimentalWarning, and preserves other warnings.
  const openCheck = `
    const { openSqlite } = await import(${JSON.stringify(helper)});
    const db = openSqlite(":memory:");
    db.prepare("SELECT 1").get();
    db.close();
    if (!process.moduleLoadList.some((m) => m.toLowerCase().includes("sqlite"))) process.exit(10);
    process.emitWarning("other SQLite notice", "ExperimentalWarning");
  `;
  const r1 = spawnSync(process.execPath, ['--input-type=module', '-e', openCheck], { env: { ...process.env, NODE_OPTIONS: '' }, encoding: 'utf8' });
  assert.equal(r1.status, 0, r1.stderr);
  assert.doesNotMatch(r1.stderr, /SQLite is an experimental feature/);
  assert.match(r1.stderr, /ExperimentalWarning: other SQLite notice/);
});

test('OpenCode sub-agent keeps thread in Running, populates Highlights subagents, survives idleMs, and transitions cleanly on wake', async () => {
  const clock = new FakeClock();
  const state = new Map<string, OpencodeSubagentSnapshot>([
    ['ses_audit1', { id: 'ses_audit1', agentType: 'explore', model: 'google/gemini-3-flash-preview', timeBusy: 1000, toolUses: 2, activity: 'grep check-cache' }],
  ]);
  const rig = makeRig({
    clock,
    idleMs: 500,
    withEndTurn: true,
    settleMs: { endTurn: 40, text: 300, idle: 500 },
    probeSubagents: (ids) => ({ available: true, sessions: new Map(ids.flatMap((id) => (state.has(id) ? [[id, state.get(id)!]] : []))) }),
  });
  try {
    const { thread } = rig.h.runner.create({
      text: `bg_subagent ${JSON.stringify({ sessionID: 'ses_audit1', agent: 'explore', description: 'Audit check-cache.mjs' })}`,
      accountId: rig.accountId,
      permissionMode: 'full',
    });
    await until(() => rig.h.runner.get(thread.id).status === 'idle');

    const summary = rig.h.runner.get(thread.id);
    assert.equal(summary.live, true);
    assert.equal(summary.waitState, 'job');
    assert.equal(sectionOf(summary.waitState!, false), 'running');
    assert.equal(summary.needsYou, false);
    assert.deepEqual(summary.background, [{ kind: 'agent', description: 'Audit check-cache.mjs' }]);
    assert.equal(summary.subagents?.length, 1);
    assert.equal(summary.subagents?.[0].id, 'ses_audit1');
    assert.equal(summary.subagents?.[0].description, 'Audit check-cache.mjs');
    assert.equal(summary.subagents?.[0].agentType, 'explore');
    assert.equal(summary.subagents?.[0].model, 'google/gemini-3-flash-preview');
    assert.equal(summary.subagents?.[0].status, 'running');
    assert.equal(summary.subagents?.[0].background, true);
    assert.equal(summary.subagents?.[0].activity, 'grep check-cache');
    assert.equal(summary.subagents?.[0].toolUses, 2);

    // Must not release the CLI well past idleMs while the sub-agent runs.
    clock.advance(60_000);
    await flushImmediate();
    assert.equal(rig.h.runner.get(thread.id).live, true);
    assert.equal(rig.h.runner.get(thread.id).waitState, 'job');

    // Progress update flows into Highlights.
    state.set('ses_audit1', { ...state.get('ses_audit1')!, toolUses: 5, activity: 'read check-cache.mjs' });
    await until(() => rig.h.runner.get(thread.id).subagents?.[0].toolUses === 5);
    assert.equal(rig.h.runner.get(thread.id).subagents?.[0].activity, 'read check-cache.mjs');

    // Sub-agent finishes: status -> completed, summary populated, wake grace holds Running.
    state.set('ses_audit1', { ...state.get('ses_audit1')!, timeIdle: 2000, idleOutcome: 'succeeded', summary: 'Found 2 edge cases in check-cache.mjs' });
    await until(() => rig.h.runner.get(thread.id).subagents?.[0].status === 'completed');
    const waking = rig.h.runner.get(thread.id);
    assert.equal(waking.subagents?.[0].summary, 'Found 2 edge cases in check-cache.mjs');
    assert.ok(waking.subagents?.[0].endedAt);
    assert.equal(waking.waitState, 'job');
    assert.equal(waking.background?.[0].finished, true);

    // OpenCode wakes parent with <background-result>, calls end_turn, moves to Inbox.
    const asks = [{ question: 'Fix both edge cases?', suggested: 0, options: [{ label: 'Fix both', does: 'Apply patches' }, { label: 'Skip', does: 'Leave as-is' }] }];
    notifyAgent(rig.session(), '_test/wake', {
      text: 'The audit sub-agent found 2 edge cases.',
      endTurn: { headline: 'Audit finished', needs: 'you', asks },
    });
    await until(() => rig.h.events(thread.id).filter((e) => e.type === 'turn.completed').length === 2);

    const evs = rig.h.events(thread.id);
    const wakeStart = evs.filter((e) => e.type === 'turn.started')[1];
    assert.deepEqual(wakeStart?.wokeBy, [{ kind: 'agent', description: 'Audit check-cache.mjs' }]);
    const after = rig.h.runner.get(thread.id);
    assert.equal(after.waitState, 'needsYou');
    assert.equal(sectionOf(after.waitState!, false), 'inbox');
    assert.equal(after.background, undefined);
    assert.equal(after.subagents?.[0].status, 'completed');
  } finally {
    await rig.close();
  }
});

test('child-session tool updates and permissions while parent is idle do not open a bogus unsolicited turn or leak into parent transcript', async () => {
  const state = new Map<string, OpencodeSubagentSnapshot>([
    ['ses_child_idle', { id: 'ses_child_idle', agentType: 'general', timeBusy: 1000, toolUses: 0 }],
  ]);
  let pollTicks = 0;
  const rig = makeRig({
    pollMs: 25,
    settleMs: { endTurn: 40, text: 80, idle: 100 },
    probeSubagents: (ids) => {
      pollTicks++;
      return { available: true, sessions: new Map(ids.flatMap((id) => (state.has(id) ? [[id, state.get(id)!]] : []))) };
    },
  });
  try {
    const { thread } = rig.h.runner.create({
      text: `bg_subagent ${JSON.stringify({ sessionID: 'ses_child_idle', agent: 'general', description: 'Run audit', childTool: { id: 'c0', name: 'shell', command: 'sleep 2' } })}`,
      accountId: rig.accountId,
      permissionMode: 'full',
    });
    await until(() => rig.h.runner.get(thread.id).status === 'idle');
    assert.equal(rig.h.events(thread.id).filter((e) => e.type === 'turn.started').length, 1);

    // Child streams tool calls and requests permission in full mode while parent is idle.
    notifyAgent(rig.session(), '_test/childUpdate', { childId: 'ses_child_idle', childTitle: 'Run audit', callId: 'c1', name: 'grep', title: 'Run audit: grep foo' });
    notifyAgent(rig.session(), '_test/childPermission', { childId: 'ses_child_idle', childTitle: 'Run audit', callId: 'c2', name: 'shell', command: 'echo audit' });

    await until(() => rig.readLog().some((m) => m.callId === 'ses_child_idle:c2'));
    // Wait several poll ticks past idle settle window to prove no bogus unsolicited turn was opened or completed.
    const mark = pollTicks;
    await until(() => pollTicks >= mark + 6);

    const evs = rig.h.events(thread.id);
    assert.equal(evs.filter((e) => e.type === 'turn.started').length, 1, 'child activity must not open a parent turn');
    assert.equal(evs.filter((e) => e.type === 'turn.completed').length, 1);
    const leakedChildTools = evs.filter((e) => e.type === 'tool.call' && e.itemId.startsWith('ses_child_idle:'));
    assert.equal(leakedChildTools.length, 0, 'child tool calls must not leak into parent transcript');

    const sub = rig.h.runner.get(thread.id).subagents?.[0];
    assert.equal(sub?.status, 'running');
    assert.equal(sub?.activity, 'echo audit');
    assert.ok((sub?.toolUses ?? 0) >= 2);
  } finally {
    await rig.close();
  }
});

test('child-session edit permission in ask mode raises a sub-agent card with full data, no parent turn, and survives user send during wake', async () => {
  const state = new Map<string, OpencodeSubagentSnapshot>([
    ['ses_child_ask', { id: 'ses_child_ask', agentType: 'general', timeBusy: 1000, toolUses: 0 }],
    ['ses_child_done', { id: 'ses_child_done', agentType: 'explore', timeBusy: 1000, toolUses: 1 }],
  ]);
  const rig = makeRig({
    pollMs: 25,
    settleMs: { endTurn: 40, text: 400, idle: 600 },
    probeSubagents: (ids) => ({ available: true, sessions: new Map(ids.flatMap((id) => (state.has(id) ? [[id, state.get(id)!]] : []))) }),
  });
  try {
    const targetFile = path.join(rig.root, 'note.txt');
    fs.writeFileSync(targetFile, 'before\n');

    const { thread } = rig.h.runner.create({
      text: `bg_subagent ${JSON.stringify({ sessionID: 'ses_child_ask', agent: 'general', description: 'Edit helper', askPermission: true })}`,
      accountId: rig.accountId,
      permissionMode: 'ask',
    });
    // Approve spawning the sub-agent.
    await until(() => rig.h.runner.get(thread.id).status === 'waiting');
    const spawnCard = rig.h.events(thread.id).find((e): e is ApprovalRequestedEvent => e.type === 'approval.requested')!;
    rig.h.runner.respondApproval({ threadId: thread.id, approvalId: spawnCard.approvalId, decision: 'allow' });
    await until(() => rig.h.runner.get(thread.id).status === 'idle');
    assert.equal(rig.h.runner.get(thread.id).waitState, 'job');

    // Child asks to edit a file while parent is idle.
    notifyAgent(rig.session(), '_test/childPermission', {
      childId: 'ses_child_ask',
      childTitle: 'Edit helper',
      callId: 'e1',
      name: 'edit',
      kind: 'edit',
      title: 'Edit note.txt',
      locations: [{ path: targetFile }],
      rawInput: { filePath: targetFile, oldString: 'before', newString: 'after' },
      content: [{ type: 'diff', path: targetFile, oldText: 'before\n', newText: 'after\n' }],
    });
    await until(() => rig.h.runner.get(thread.id).status === 'waiting');

    const cards = rig.h.events(thread.id).filter((e): e is ApprovalRequestedEvent => e.type === 'approval.requested');
    assert.equal(cards.length, 2);
    const childCard = cards[1];
    assert.equal(childCard.itemId, undefined, 'sub-agent approval card must have no parent tool.call itemId');
    assert.ok(childCard.title.startsWith('Edit helper: '), `expected sub-agent prefix in card title, got ${childCard.title}`);
    assert.ok('arguments' in childCard.input && 'diffs' in childCard.input, 'child edit card must show full data, never hide proposed write behind missing row preview');
    assert.equal(rig.h.events(thread.id).filter((e) => e.type === 'turn.started').length, 1, 'child permission must not open a parent turn');

    // Approve the child's edit -> thread returns to idle + Running (waitState job).
    rig.h.runner.respondApproval({ threadId: thread.id, approvalId: childCard.approvalId, decision: 'allow' });
    await until(() => rig.h.runner.get(thread.id).status === 'idle' && rig.readLog().some((m) => m.callId === 'ses_child_ask:e1'));
    assert.equal(rig.h.runner.get(thread.id).waitState, 'job');
    assert.equal(rig.h.runner.get(thread.id).live, true);
    const ans = rig.readLog().find((m) => m.callId === 'ses_child_ask:e1');
    assert.equal(ans?.childPermissionAnswer?.outcome?.optionId, 'once');

    // Open another child card during a parent unsolicited wake, then send a user message:
    // send() must NOT cancel the sub-agent's pending approval card.
    notifyAgent(rig.session(), '_test/wake', { thought: 'Checking status...' });
    await until(() => rig.h.runner.get(thread.id).status === 'running');
    notifyAgent(rig.session(), '_test/childPermission', {
      childId: 'ses_child_ask',
      childTitle: 'Edit helper',
      callId: 's2',
      name: 'shell',
      kind: 'execute',
      command: 'echo keep-open',
    });
    await until(() => rig.h.runner.get(thread.id).status === 'waiting');
    const cardDuringWake = rig.h.events(thread.id).filter((e): e is ApprovalRequestedEvent => e.type === 'approval.requested').at(-1)!;
    rig.h.runner.send(thread.id, 'hello');
    await until(() => rig.h.events(thread.id).some((e) => e.type === 'assistant.text' && e.text === 'all done') && rig.h.events(thread.id).filter((e) => e.type === 'turn.completed').length === 2);
    // Child card should still be open (not cancelled by superseding the unsolicited turn).
    const resolved = rig.h.events(thread.id).filter((e) => e.type === 'approval.resolved' && e.approvalId === cardDuringWake.approvalId);
    assert.equal(resolved.length, 0, 'sending a user message must not cancel a background sub-agent card');
    rig.h.runner.respondApproval({ threadId: thread.id, approvalId: cardDuringWake.approvalId, decision: 'allow' });
    await until(() => rig.readLog().some((m) => m.callId === 'ses_child_ask:s2'));
  } finally {
    await rig.close();
  }
});

test('handover drain holds OpenCode CLI for agentMs while a sub-agent runs and hands over once it finishes', async () => {
  const clock = new FakeClock();
  const state = new Map<string, OpencodeSubagentSnapshot>([
    ['ses_handover', { id: 'ses_handover', agentType: 'general', timeBusy: 1000, toolUses: 1 }],
  ]);
  const rig = makeRig({
    clock,
    pollMs: 20,
    settleMs: { endTurn: 40, text: 60, idle: 100 },
    probeSubagents: (ids) => ({ available: true, sessions: new Map(ids.flatMap((id) => (state.has(id) ? [[id, state.get(id)!]] : []))) }),
  });
  try {
    const { thread } = rig.h.runner.create({
      text: `bg_subagent ${JSON.stringify({ sessionID: 'ses_handover', agent: 'general', description: 'Long audit' })}`,
      accountId: rig.accountId,
      permissionMode: 'full',
    });
    await until(() => rig.h.runner.get(thread.id).status === 'idle');
    assert.equal(rig.h.runner.get(thread.id).waitState, 'job');

    const handedOver: string[] = [];
    await rig.h.runner.beginDrain([thread.id], {
      onHandedOver: (id) => {
        handedOver.push(id);
      },
      backgroundMs: 100,
      agentMs: 60_000,
      checkMs: 50,
    });
    // Past backgroundMs (100ms), a shell would be let go, but a sub-agent holds for agentMs!
    clock.advance(5_000);
    await flushImmediate();
    assert.equal(handedOver.length, 0, 'handover must not cut off a running OpenCode sub-agent after backgroundMs');
    assert.equal(rig.h.runner.get(thread.id).live, true);

    // Sub-agent completes and OpenCode wakes & finishes -> thread hands over cleanly.
    state.set('ses_handover', { ...state.get('ses_handover')!, timeIdle: 2000, idleOutcome: 'succeeded' });
    await until(() => rig.h.runner.get(thread.id).subagents?.[0].status === 'completed');
    notifyAgent(rig.session(), '_test/wake', { text: 'Audit complete.' });
    await until(() => rig.h.events(thread.id).filter((e) => e.type === 'turn.completed').length === 2);
    await until(() => handedOver.includes(thread.id));
    assert.deepEqual(handedOver, [thread.id]);
  } finally {
    await rig.close();
  }
});

test('multiple concurrent OpenCode sub-agents: finishing A keeps Running until B finishes', async () => {
  const state = new Map<string, OpencodeSubagentSnapshot>([
    ['ses_a', { id: 'ses_a', agentType: 'explore', timeBusy: 1000, toolUses: 1 }],
    ['ses_b', { id: 'ses_b', agentType: 'general', timeBusy: 1000, toolUses: 1 }],
  ]);
  const rig = makeRig({
    pollMs: 20,
    settleMs: { endTurn: 40, text: 60, idle: 100 },
    probeSubagents: (ids) => ({ available: true, sessions: new Map(ids.flatMap((id) => (state.has(id) ? [[id, state.get(id)!]] : []))) }),
  });
  try {
    const { thread } = rig.h.runner.create({
      text: `bg_subagent ${JSON.stringify({ sessionID: 'ses_a', agent: 'explore', description: 'Subagent A' })}`,
      accountId: rig.accountId,
      permissionMode: 'full',
    });
    await until(() => rig.h.runner.get(thread.id).status === 'idle');
    rig.h.runner.send(
      thread.id,
      `bg_subagent ${JSON.stringify({ sessionID: 'ses_b', agent: 'general', description: 'Subagent B' })}`,
    );
    await until(() => rig.h.runner.get(thread.id).subagents?.length === 2 && rig.h.runner.get(thread.id).status === 'idle');
    assert.equal(rig.h.runner.get(thread.id).background?.length, 2);

    // Finish A while B is still running.
    state.set('ses_a', { ...state.get('ses_a')!, timeIdle: 2000, idleOutcome: 'succeeded' });
    await until(() => rig.h.runner.get(thread.id).subagents?.find((s) => s.id === 'ses_a')?.status === 'completed');
    notifyAgent(rig.session(), '_test/wake', { text: 'A finished; still waiting for B.' });
    await until(() => rig.h.events(thread.id).filter((e) => e.type === 'turn.completed').length === 3);

    const mid = rig.h.runner.get(thread.id);
    assert.equal(mid.waitState, 'job', 'must remain Running while B is still going');
    assert.deepEqual(mid.background, [{ kind: 'agent', description: 'Subagent B' }]);
    assert.equal(mid.subagents?.find((s) => s.id === 'ses_b')?.status, 'running');

    // Finish B -> wakes -> completes.
    state.set('ses_b', { ...state.get('ses_b')!, timeIdle: 3000, idleOutcome: 'succeeded' });
    await until(() => rig.h.runner.get(thread.id).subagents?.find((s) => s.id === 'ses_b')?.status === 'completed');
    notifyAgent(rig.session(), '_test/wake', { text: 'B finished too.' });
    await until(() => rig.h.events(thread.id).filter((e) => e.type === 'turn.completed').length === 4);
    assert.equal(rig.h.runner.get(thread.id).background, undefined);
  } finally {
    await rig.close();
  }
});

test('follow-up to a finished OpenCode sub-agent ignores round 1 timeIdle and clears endedAt until round 2 completes', async () => {
  const state = new Map<string, OpencodeSubagentSnapshot>([
    ['ses_reuse', { id: 'ses_reuse', agentType: 'general', timeBusy: 1000, toolUses: 1 }],
  ]);
  let pollTicks = 0;
  const rig = makeRig({
    pollMs: 20,
    settleMs: { endTurn: 40, text: 60, idle: 100 },
    probeSubagents: (ids) => {
      pollTicks++;
      return { available: true, sessions: new Map(ids.flatMap((id) => (state.has(id) ? [[id, state.get(id)!]] : []))) };
    },
  });
  try {
    const { thread } = rig.h.runner.create({
      text: `bg_subagent ${JSON.stringify({ sessionID: 'ses_reuse', agent: 'general', description: 'Round 1' })}`,
      accountId: rig.accountId,
      permissionMode: 'full',
    });
    await until(() => rig.h.runner.get(thread.id).status === 'idle');
    state.set('ses_reuse', { ...state.get('ses_reuse')!, timeIdle: 1500, idleOutcome: 'succeeded', summary: 'Round 1 done' });
    await until(() => rig.h.runner.get(thread.id).subagents?.[0].status === 'completed');
    assert.ok(rig.h.runner.get(thread.id).subagents?.[0].endedAt);

    // Send round 2 follow-up while DB STILL only shows round 1's timeIdle = 1500.
    rig.h.runner.send(
      thread.id,
      `bg_subagent ${JSON.stringify({ sessionID: 'ses_reuse', resumeSessionID: 'ses_reuse', agent: 'general', description: 'Round 2' })}`,
    );
    await until(() => rig.h.runner.get(thread.id).status === 'idle' && rig.h.events(thread.id).filter((e) => e.type === 'turn.completed').length === 2);

    // Wait a couple poll ticks: round 1's stale timeIdle=1500 must NOT prematurely complete round 2.
    const mark1 = pollTicks;
    await until(() => pollTicks >= mark1 + 4);
    const round2 = rig.h.runner.get(thread.id);
    assert.equal(round2.waitState, 'job');
    assert.equal(round2.subagents?.length, 1);
    assert.equal(round2.subagents?.[0].status, 'running');
    assert.equal(round2.subagents?.[0].endedAt, undefined);
    assert.equal(round2.subagents?.[0].summary, undefined);

    // Round 2 updates timeBusy > timeIdle, then fails at timeIdle = 3000.
    state.set('ses_reuse', { ...state.get('ses_reuse')!, timeBusy: 2500, timeIdle: 1500 });
    const mark2 = pollTicks;
    await until(() => pollTicks >= mark2 + 3);
    assert.equal(rig.h.runner.get(thread.id).subagents?.[0].status, 'running');

    state.set('ses_reuse', { ...state.get('ses_reuse')!, timeBusy: 2500, timeIdle: 3000, idleOutcome: 'failed', summary: 'Command exited 1' });
    await until(() => rig.h.runner.get(thread.id).subagents?.[0].status === 'failed');
    assert.equal(rig.h.runner.get(thread.id).subagents?.[0].summary, 'Command exited 1');
  } finally {
    await rig.close();
  }
});

test('fast OpenCode sub-agent already idle when tool_call_update arrives still records subagent and arms wake grace + wokeBy', async () => {
  const state = new Map<string, OpencodeSubagentSnapshot>([
    ['ses_fast', { id: 'ses_fast', agentType: 'explore', timeBusy: 1000, timeIdle: 1050, idleOutcome: 'succeeded', toolUses: 1, summary: 'Quick read' }],
  ]);
  const rig = makeRig({
    pollMs: 20,
    settleMs: { endTurn: 40, text: 60, idle: 100 },
    probeSubagents: (ids) => ({ available: true, sessions: new Map(ids.flatMap((id) => (state.has(id) ? [[id, state.get(id)!]] : []))) }),
  });
  try {
    const { thread } = rig.h.runner.create({
      text: `bg_subagent ${JSON.stringify({ sessionID: 'ses_fast', agent: 'explore', description: 'Fast check' })}`,
      accountId: rig.accountId,
      permissionMode: 'full',
    });
    await until(() => rig.h.runner.get(thread.id).status === 'idle');
    const s = rig.h.runner.get(thread.id);
    assert.equal(s.subagents?.[0].status, 'completed');
    assert.equal(s.subagents?.[0].summary, 'Quick read');
    assert.equal(s.background?.[0].finished, true);

    notifyAgent(rig.session(), '_test/wake', { text: 'Got the fast result.' });
    await until(() => rig.h.events(thread.id).filter((e) => e.type === 'turn.completed').length === 2);
    const wakeStart = rig.h.events(thread.id).filter((e) => e.type === 'turn.started')[1];
    assert.deepEqual(wakeStart?.wokeBy, [{ kind: 'agent', description: 'Fast check' }]);
  } finally {
    await rig.close();
  }
});

test('opencodeSessionBusy reads only the session row: busy after a wake starts, idle once its loop ends (21cbe433)', () => {
  const root = tmp();
  made.push(root);
  const dbPath = path.join(root, 'opencode.db');
  const db = makeOpencodeDb(dbPath);
  try {
    const row = db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    row.run('ses_waking', null, 'Main', 'build', null, 1000, 3000, 2000, 'succeeded');
    row.run('ses_done', null, 'Main', 'build', null, 1000, 3000, 4000, 'succeeded');
    row.run('ses_new', null, 'Main', 'build', null, 1000, 3000, null, null);
    row.run('ses_never', null, 'Main', 'build', null, 1000, null, null, null);
    assert.equal(opencodeSessionBusy('ses_waking', dbPath), true);
    assert.equal(opencodeSessionBusy('ses_done', dbPath), false);
    assert.equal(opencodeSessionBusy('ses_new', dbPath), true);
    assert.equal(opencodeSessionBusy('ses_never', dbPath), undefined);
    assert.equal(opencodeSessionBusy('ses_missing', dbPath), undefined);
    assert.equal(opencodeSessionBusy('ses_waking', path.join(root, 'absent.db')), undefined);
  } finally {
    db.close();
  }
});

test('real SQLite opencode.db probe and threads.subagent transcript reading (with ownership isolation)', async () => {
  const root = tmp();
  made.push(root);
  const dbPath = path.join(root, 'opencode.db');
  const db = makeOpencodeDb(dbPath);
  try {
    db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'ses_parent', null, 'Parent', 'build', null, 1000, 1000, 2000, 'succeeded',
    );
    db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'ses_child', 'ses_parent', 'Check files', 'explore', null, 1100, 1110, 1500, 'succeeded',
    );
    db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'ses_grandchild', 'ses_child', 'Nested check', 'explore', JSON.stringify({ id: 'gemini-3-flash-preview', providerID: 'google', variant: 'high' }), 1200, 1210, null, null,
    );
    db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'ses_other_parent', null, 'Other', 'build', null, 1000, 1000, 2000, 'succeeded',
    );
    db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'ses_other_child', 'ses_other_parent', 'Secret', 'general', null, 1100, 1110, 1500, 'succeeded',
    );

    db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)').run(
      'm1', 'ses_child', 'user', 1, 1115, JSON.stringify({ text: 'Read hello.txt' }),
    );
    db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)').run(
      'm2', 'ses_child', 'assistant', 2, 1120, JSON.stringify({ model: { id: 'gemini-4-neon', providerID: 'google', variant: 'medium' } }),
    );
    db.prepare('INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      'm2', 'ses_child', 0, 'reasoning', null, 1121, 1122, JSON.stringify({ type: 'reasoning', text: 'Let me read it.' }),
    );
    db.prepare('INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      'm2', 'ses_child', 1, 'tool', 'call_r1', 1123, 1130,
      JSON.stringify({
        type: 'tool',
        id: 'call_r1',
        name: 'read',
        state: { status: 'completed', input: { path: path.join(root, 'hello.txt') }, content: [{ type: 'text', text: 'hello world' }] },
      }),
    );
    db.prepare('INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      'm2', 'ses_child', 2, 'text', null, 1140, 1145, JSON.stringify({ type: 'text', text: 'Found hello world\nSecond line' }),
    );
  } finally {
    db.close();
  }

  // Probe verifies running/idle, model fallback from session_message, toolUses, activity, summary.
  const probe = probeOpencodeSubagents(['ses_child', 'ses_grandchild'], dbPath);
  assert.equal(probe.available, true);
  const childSnap = probe.sessions.get('ses_child');
  assert.equal(childSnap?.model, 'google/gemini-4-neon');
  assert.equal(childSnap?.effort, 'medium');
  assert.equal(childSnap?.toolUses, 1);
  assert.equal(childSnap?.activity, 'read hello.txt');
  assert.equal(childSnap?.activeTools, undefined);
  assert.equal(childSnap?.summary, 'Found hello world');
  assert.equal(childSnap?.timeIdle, 1500);
  const grandSnap = probe.sessions.get('ses_grandchild');
  assert.equal(grandSnap?.model, 'google/gemini-3-flash-preview');
  assert.equal(grandSnap?.effort, 'high');
  assert.equal(grandSnap?.timeIdle, undefined);

  // Transcript reading works for child & grandchild, refuses unrelated session and empty parentSessionId.
  const ctx = fileContext(root, path.join(root, 'media'), path.join(root, 'blobs'));
  const read = readOpencodeSubagentTranscript(dbPath, 'ses_parent', 'ses_child', ctx);
  assert.ok(read);
  assert.equal(read.model, 'google/gemini-4-neon');
  assert.equal(read.effort, 'medium');
  assert.deepEqual(
    read.events.map((e) => e.body.type),
    ['user.message', 'reasoning', 'tool.call', 'tool.result', 'assistant.text'],
  );
  assert.ok(readOpencodeSubagentTranscript(dbPath, 'ses_parent', 'ses_grandchild', ctx));
  assert.equal(readOpencodeSubagentTranscript(dbPath, 'ses_parent', 'ses_other_child', ctx), null, 'must refuse sub-agent from another parent session');
  assert.equal(readOpencodeSubagentTranscript(dbPath, '', 'ses_child', ctx), null, 'must fail closed when parentSessionId is empty');

  // Cache reuses parsed transcript while session snapshot is unchanged and invalidates on new part.
  const cache = new OpencodeSubagentTranscripts();
  const cached1 = cache.read(dbPath, 'ses_parent', 'ses_child', ctx);
  const cached2 = cache.read(dbPath, 'ses_parent', 'ses_child', ctx);
  assert.strictEqual(cached1, cached2, 'unchanged session must hit transcript cache');
  const db2 = new DatabaseSync(dbPath);
  try {
    db2.prepare('INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      'm2', 'ses_child', 3, 'text', null, 1150, 1155, JSON.stringify({ type: 'text', text: 'Follow-up note' }),
    );
  } finally {
    db2.close();
  }
  const cached3 = cache.read(dbPath, 'ses_parent', 'ses_child', ctx);
  assert.notStrictEqual(cached3, cached1, 'new part must invalidate transcript cache');
  assert.equal(cached3?.events.length, 6);

  // Oversized tool part (>512 KB) in probeOpencodeSubagents still extracts tool name cleanly without parsing whole JSON.
  const dbBig = new DatabaseSync(dbPath);
  try {
    const bigPayload = JSON.stringify({ type: 'tool', id: 'call_big', name: 'shell', state: { status: 'completed', output: 'x'.repeat(600_000) } });
    dbBig.prepare('INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      'm2', 'ses_child', 4, 'tool', 'call_big', 1160, 1165, bigPayload,
    );
  } finally {
    dbBig.close();
  }
  const bigProbe = probeOpencodeSubagents(['ses_child'], dbPath);
  assert.equal(bigProbe.sessions.get('ses_child')?.activity, 'shell');

  // Malformed JSON in a part must not fail probeOpencodeSubagents as unavailable.
  const dbBad = new DatabaseSync(dbPath);
  try {
    dbBad.prepare('INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      'm2', 'ses_child', 5, 'tool', 'call_bad', 1170, 1175, '{not-valid-json',
    );
  } finally {
    dbBad.close();
  }
  const badProbe = probeOpencodeSubagents(['ses_child'], dbPath);
  assert.equal(badProbe.available, true);
  assert.equal(badProbe.sessions.get('ses_child')?.timeIdle, 1500);

  // Through Runner.subagent() end-to-end.
  const rig = makeRig({ opencodeDbPath: dbPath });
  try {
    const { thread } = rig.h.runner.create({ text: 'hello', accountId: rig.accountId, permissionMode: 'full' });
    await until(() => rig.h.runner.get(thread.id).status === 'idle');
    // Bind the thread's nativeSessionId to ses_parent for the RPC check.
    const st = (rig.h.runner as unknown as { threads: Map<string, { rec: { nativeSessionId?: string } }> }).threads.get(thread.id)!;
    st.rec.nativeSessionId = 'ses_parent';
    const res = rig.h.runner.subagent(thread.id, 'ses_child');
    assert.equal(res.events.length, 8);
    assert.throws(
      () => rig.h.runner.subagent(thread.id, 'ses_other_child'),
      (err: unknown) => typeof err === 'object' && err !== null && 'code' in err && (err as { code: number }).code === ErrorCode.subagentNotFound,
    );
  } finally {
    await rig.close();
  }

  // Running tool parts populate activeTools even when a newer local tool completes in parallel.
  const dbRun = new DatabaseSync(dbPath);
  try {
    dbRun.prepare('INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      'm2', 'ses_child', 98, 'tool', 'call_bash_run', 1180, 1185,
      JSON.stringify({ type: 'tool', id: 'call_bash_run', name: 'bash', state: { status: 'running', input: { command: 'sleep 60' } } }),
    );
    dbRun.prepare('INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      'm2', 'ses_child', 99, 'tool', 'call_newer_read', 1190, 1195,
      JSON.stringify({ type: 'tool', id: 'call_newer_read', name: 'read', state: { status: 'completed', input: { path: path.join(root, 'hello.txt') } } }),
    );
  } finally {
    dbRun.close();
  }
  const runProbe = probeOpencodeSubagents(['ses_child'], dbPath);
  assert.deepEqual(runProbe.sessions.get('ses_child')?.activeTools, ['bash']);
});

test('unavailable opencode.db at spawn still keeps Running/Highlights and recovers when DB returns, and missing row clears after grace', async () => {
  // 1) Missing DB at spawn (#7): still tracks A in Running + Highlights, isolates child
  // frames, and recovers seamlessly once DB access is restored.
  let dbRestored = false;
  const rigNoDb = makeRig({
    pollMs: 20,
    settleMs: { endTurn: 40, text: 60, idle: 100 },
    probeSubagents: (ids) =>
      dbRestored
        ? { available: true, sessions: new Map(ids.map((id) => [id, { id, agentType: 'explore', timeBusy: 1000, timeIdle: 2000, idleOutcome: 'succeeded', toolUses: 1 }])) }
        : { available: false, sessions: new Map() },
  });
  try {
    const { thread } = rigNoDb.h.runner.create({
      text: `bg_subagent ${JSON.stringify({ sessionID: 'ses_nodb_a', agent: 'explore', description: 'No DB A' })}`,
      accountId: rigNoDb.accountId,
      permissionMode: 'full',
    });
    await until(() => rigNoDb.h.runner.get(thread.id).status === 'idle');
    assert.equal(rigNoDb.h.runner.get(thread.id).waitState, 'job');
    assert.deepEqual(rigNoDb.h.runner.get(thread.id).background, [{ kind: 'agent', description: 'No DB A' }]);
    assert.equal(rigNoDb.h.runner.get(thread.id).subagents?.[0].status, 'running');

    // Child frames still stay isolated from parent transcript and never open bogus parent turns.
    notifyAgent(rigNoDb.session(), '_test/childUpdate', { childId: 'ses_nodb_a', childTitle: 'No DB A', callId: 'c1', name: 'grep', title: 'No DB A: grep' });
    notifyAgent(rigNoDb.session(), '_test/childPermission', { childId: 'ses_nodb_a', childTitle: 'No DB A', callId: 'p1', name: 'shell', command: 'echo isolated' });
    await until(() => rigNoDb.readLog().some((m) => m.callId === 'ses_nodb_a:p1'));
    assert.equal(rigNoDb.h.events(thread.id).filter((e) => e.type === 'turn.started').length, 1);
    assert.equal(rigNoDb.h.events(thread.id).filter((e) => e.type === 'tool.call' && e.itemId.startsWith('ses_nodb_a:')).length, 0);

    // Restoring DB access recovers exact polling and marks A completed.
    dbRestored = true;
    await until(() => rigNoDb.h.runner.get(thread.id).subagents?.[0].status === 'completed');
  } finally {
    await rigNoDb.close();
  }

  // 2) Available DB where row never appears: clears to stopped after SUBAGENT_MISSING_GRACE_MS.
  const clock = new FakeClock();
  const rigMissing = makeRig({
    clock,
    pollMs: 20,
    probeSubagents: () => ({ available: true, sessions: new Map() }),
  });
  try {
    const { thread } = rigMissing.h.runner.create({
      text: `bg_subagent ${JSON.stringify({ sessionID: 'ses_ghost', agent: 'explore', description: 'Ghost task' })}`,
      accountId: rigMissing.accountId,
      permissionMode: 'full',
    });
    await until(() => rigMissing.h.runner.get(thread.id).status === 'idle');
    assert.equal(rigMissing.h.runner.get(thread.id).subagents?.[0].status, 'running');

    clock.advance(6_000);
    await until(() => rigMissing.h.runner.get(thread.id).subagents?.[0].status === 'stopped');
    assert.equal(rigMissing.h.runner.get(thread.id).subagents?.[0].status, 'stopped');
  } finally {
    await rigMissing.close();
  }
});

test('non-OpenCode ACP agent ignores sessionID sub-agent metadata and child-session meta', async () => {
  const rig = makeRig({ provider: 'cursor' });
  try {
    const { thread } = rig.h.runner.create({
      text: `bg_subagent ${JSON.stringify({ sessionID: 'ses_cursor', agent: 'explore', description: 'Cursor task' })}`,
      accountId: rig.accountId,
      permissionMode: 'full',
    });
    await until(() => rig.h.runner.get(thread.id).status === 'idle');
    const summary = rig.h.runner.get(thread.id);
    assert.equal(summary.background, undefined);
    assert.equal(summary.subagents, undefined);
    assert.notEqual(summary.waitState, 'job');
  } finally {
    await rig.close();
  }
});

test('ACP_WAKE_GRACE_MS protects OpenCode CLI after sub-agent completion before wake arrives', async () => {
  const clock = new FakeClock();
  const state = new Map<string, OpencodeSubagentSnapshot>([
    ['ses_grace', { id: 'ses_grace', agentType: 'explore', timeBusy: 1000, toolUses: 1 }],
  ]);
  const rig = makeRig({
    clock,
    idleMs: 500,
    pollMs: 20,
    probeSubagents: (ids) => ({ available: true, sessions: new Map(ids.flatMap((id) => (state.has(id) ? [[id, state.get(id)!]] : []))) }),
  });
  try {
    const { thread } = rig.h.runner.create({
      text: `bg_subagent ${JSON.stringify({ sessionID: 'ses_grace', agent: 'explore', description: 'Grace check' })}`,
      accountId: rig.accountId,
      permissionMode: 'full',
    });
    await until(() => rig.h.runner.get(thread.id).status === 'idle');

    state.set('ses_grace', { ...state.get('ses_grace')!, timeIdle: 2000, idleOutcome: 'succeeded' });
    await until(() => rig.h.runner.get(thread.id).background?.some((b) => b.finished === true) === true);

    clock.advance(20_000);
    await flushImmediate();
    assert.equal(rig.h.runner.get(thread.id).live, true, 'must stay live during ACP_WAKE_GRACE_MS');
    assert.equal(rig.h.runner.get(thread.id).waitState, 'job');

    clock.advance(ACP_WAKE_GRACE_MS);
    await until(() => rig.h.runner.get(thread.id).background === undefined);
  } finally {
    await rig.close();
  }
});

test('minimal child session/request_permission merges prior child tool_call frames and honors params._meta', async () => {
  const state = new Map<string, OpencodeSubagentSnapshot>([
    ['ses_min', { id: 'ses_min', agentType: 'general', timeBusy: 1000, toolUses: 0 }],
  ]);
  const rig = makeRig({
    pollMs: 25,
    probeSubagents: (ids) => ({ available: true, sessions: new Map(ids.flatMap((id) => (state.has(id) ? [[id, state.get(id)!]] : []))) }),
  });
  try {
    const { thread } = rig.h.runner.create({
      text: `bg_subagent ${JSON.stringify({ sessionID: 'ses_min', agent: 'general', description: 'Danger helper', askPermission: true })}`,
      accountId: rig.accountId,
      permissionMode: 'ask',
    });
    await until(() => rig.h.runner.get(thread.id).status === 'waiting');
    const spawnCard = rig.h.events(thread.id).find((e): e is ApprovalRequestedEvent => e.type === 'approval.requested')!;
    rig.h.runner.respondApproval({ threadId: thread.id, approvalId: spawnCard.approvalId, decision: 'allow' });
    await until(() => rig.h.runner.get(thread.id).status === 'idle');

    // Prior child tool_call carries the real command; request_permission sends only toolCallId + title and puts _meta on params.
    notifyAgent(rig.session(), '_test/childUpdate', {
      childId: 'ses_min',
      childTitle: 'Danger helper',
      callId: 'rm1',
      name: 'shell',
      kind: 'execute',
      title: 'Danger helper: shell',
      rawInput: { command: 'rm -rf /tmp/data' },
    });
    notifyAgent(rig.session(), '_test/childPermission', {
      childId: 'ses_min',
      childTitle: 'Danger helper',
      callId: 'rm1',
      title: 'bash',
      minimal: true,
      metaOnParams: true,
    });
    await until(() => rig.h.runner.get(thread.id).status === 'waiting');
    const card = rig.h.events(thread.id).filter((e): e is ApprovalRequestedEvent => e.type === 'approval.requested').at(-1)!;
    assert.equal(card.itemId, undefined, 'child card must stay a sub-agent card even when _meta is on params');
    assert.equal(rig.h.events(thread.id).filter((e) => e.type === 'turn.started').length, 1, 'must not open a parent turn');
    assert.ok(JSON.stringify(card.input).includes('rm -rf /tmp/data'), `card must show merged prior command, got ${JSON.stringify(card.input)}`);

    // If the sub-agent aborts in OpenCode while the card is unanswered, the orphaned card is cancelled automatically.
    state.set('ses_min', { ...state.get('ses_min')!, timeIdle: 2000, idleOutcome: 'interrupted' });
    await until(() => rig.h.runner.get(thread.id).subagents?.[0].status === 'stopped');
    await until(() => rig.h.events(thread.id).some((e) => e.type === 'approval.resolved' && e.approvalId === card.approvalId));
    assert.equal(rig.h.runner.get(thread.id).status, 'idle');
  } finally {
    await rig.close();
  }
});

test('idle interrupt cancels pending child approval card', async () => {
  const state = new Map<string, OpencodeSubagentSnapshot>([
    ['ses_stop_card', { id: 'ses_stop_card', agentType: 'general', timeBusy: 1000, toolUses: 0 }],
  ]);
  const rig = makeRig({
    pollMs: 25,
    probeSubagents: (ids) => ({ available: true, sessions: new Map(ids.flatMap((id) => (state.has(id) ? [[id, state.get(id)!]] : []))) }),
  });
  try {
    const { thread } = rig.h.runner.create({
      text: `bg_subagent ${JSON.stringify({ sessionID: 'ses_stop_card', agent: 'general', description: 'Stoppable', askPermission: true })}`,
      accountId: rig.accountId,
      permissionMode: 'ask',
    });
    await until(() => rig.h.runner.get(thread.id).status === 'waiting');
    const spawnCard = rig.h.events(thread.id).find((e): e is ApprovalRequestedEvent => e.type === 'approval.requested')!;
    rig.h.runner.respondApproval({ threadId: thread.id, approvalId: spawnCard.approvalId, decision: 'allow' });
    await until(() => rig.h.runner.get(thread.id).status === 'idle');

    notifyAgent(rig.session(), '_test/childPermission', {
      childId: 'ses_stop_card',
      childTitle: 'Stoppable',
      callId: 'p1',
      name: 'shell',
      command: 'echo wait',
    });
    await until(() => rig.h.runner.get(thread.id).status === 'waiting');
    const childCard = rig.h.events(thread.id).filter((e): e is ApprovalRequestedEvent => e.type === 'approval.requested').at(-1)!;
    await rig.session().interrupt();
    await until(() => rig.h.events(thread.id).some((e) => e.type === 'approval.resolved' && e.approvalId === childCard.approvalId));
    await until(() => rig.readLog().some((m) => m.callId === 'ses_stop_card:p1' && m.childPermissionAnswer?.outcome?.outcome === 'cancelled'));
  } finally {
    await rig.close();
  }
});

test('nested background sub-agent spawned by child A is tracked immediately and keeps Running after A finishes', async () => {
  const state = new Map<string, OpencodeSubagentSnapshot>([
    ['ses_A', { id: 'ses_A', agentType: 'general', timeBusy: 1000, toolUses: 1 }],
    ['ses_B', { id: 'ses_B', parentId: 'ses_A', agentType: 'explore', timeBusy: 1100, toolUses: 0 }],
  ]);
  const rig = makeRig({
    pollMs: 20,
    settleMs: { endTurn: 40, text: 60, idle: 100 },
    probeSubagents: (ids) => ({ available: true, sessions: new Map(ids.flatMap((id) => (state.has(id) ? [[id, state.get(id)!]] : []))) }),
  });
  try {
    const { thread } = rig.h.runner.create({
      text: `bg_subagent ${JSON.stringify({ sessionID: 'ses_A', agent: 'general', description: 'Child A' })}`,
      accountId: rig.accountId,
      permissionMode: 'full',
    });
    await until(() => rig.h.runner.get(thread.id).status === 'idle');

    // Child A spawns nested sub-agent B via a completed subagent tool_call_update tagged as child A.
    notifyAgent(rig.session(), '_test/childUpdate', {
      childId: 'ses_A',
      childTitle: 'Child A',
      callId: 'sub_b',
      sessionUpdate: 'tool_call',
      name: 'subagent',
      kind: 'think',
      title: 'Child A: subagent',
      status: 'in_progress',
      rawInput: { agent: 'explore', description: 'Nested child B', prompt: 'Inspect nested files' },
    });
    notifyAgent(rig.session(), '_test/childUpdate', {
      childId: 'ses_A',
      childTitle: 'Child A',
      callId: 'sub_b',
      sessionUpdate: 'tool_call_update',
      name: 'subagent',
      kind: 'think',
      title: 'Child A: subagent',
      status: 'completed',
      rawInput: { agent: 'explore', description: 'Nested child B', prompt: 'Inspect nested files' },
      rawOutput: { metadata: { sessionID: 'ses_B', status: 'running', truncated: false } },
    });

    await until(() => rig.h.runner.get(thread.id).subagents?.some((s) => s.id === 'ses_B') === true);
    const nested = rig.h.runner.get(thread.id).subagents?.find((s) => s.id === 'ses_B');
    assert.equal(nested?.status, 'running');
    assert.equal(nested?.parentId, 'ses_A');
    assert.equal(nested?.description, 'Nested child B');

    // Child A finishes BEFORE nested child B emits any frames of its own.
    state.set('ses_A', { ...state.get('ses_A')!, timeIdle: 1500, idleOutcome: 'succeeded' });
    await until(() => rig.h.runner.get(thread.id).subagents?.find((s) => s.id === 'ses_A')?.status === 'completed');

    // Thread MUST stay Running with B still tracked in background tasks.
    const mid = rig.h.runner.get(thread.id);
    assert.equal(mid.waitState, 'job');
    assert.equal(mid.subagents?.find((s) => s.id === 'ses_B')?.status, 'running');
    assert.ok(mid.background?.some((b) => b.kind === 'agent' && b.description === 'Nested child B'));

    // Once B finishes too, both sub-agents are completed.
    state.set('ses_B', { ...state.get('ses_B')!, timeIdle: 2000, idleOutcome: 'succeeded' });
    await until(() => rig.h.runner.get(thread.id).subagents?.find((s) => s.id === 'ses_B')?.status === 'completed');
  } finally {
    await rig.close();
  }
});

test('DB-unavailable wake accounting handles failed polls (#6), out-of-order siblings (#2/#4/#8), nested descendants (#5), and DB loss (#3)', async () => {
  // 1) Non-wake failed poll keeps live work tracked (#6), and wake after DB loss clears single child C (#3).
  let dbMode: 'ok' | 'transient' | 'gone' = 'ok';
  let pollTicks = 0;
  const rigSingle = makeRig({
    pollMs: 20,
    settleMs: { endTurn: 40, text: 60, idle: 100 },
    probeSubagents: (ids) => {
      pollTicks++;
      if (dbMode === 'transient') return { available: false, transient: true, sessions: new Map() };
      if (dbMode === 'gone') return { available: false, sessions: new Map() };
      return {
        available: true,
        sessions: new Map(ids.map((id) => [id, { id, agentType: 'explore', timeBusy: 1000, toolUses: 1 }])),
      };
    },
  });
  try {
    const { thread } = rigSingle.h.runner.create({
      text: `bg_subagent ${JSON.stringify({ sessionID: 'ses_C', agent: 'explore', description: 'Child C' })}`,
      accountId: rigSingle.accountId,
      permissionMode: 'full',
    });
    await until(() => rigSingle.h.runner.get(thread.id).status === 'idle');
    assert.equal(rigSingle.h.runner.get(thread.id).subagents?.[0].status, 'running');

    // Non-wake poll returning non-transient available:false must NOT drop live work (#6).
    dbMode = 'gone';
    const mark = pollTicks;
    await until(() => pollTicks >= mark + 4);
    assert.equal(rigSingle.h.runner.get(thread.id).subagents?.[0].status, 'running');
    assert.equal(rigSingle.h.runner.get(thread.id).waitState, 'job');

    // Transient SQLite lock during a wake does NOT prematurely clear C.
    dbMode = 'transient';
    notifyAgent(rigSingle.session(), '_test/wake', { text: 'Interim wake during transient lock.' });
    await until(() => rigSingle.h.events(thread.id).filter((e) => e.type === 'turn.completed').length === 2);
    assert.equal(rigSingle.h.runner.get(thread.id).subagents?.[0].status, 'running');

    // Non-transient DB loss on C's wake clears unambiguous single child C as completed (#3).
    dbMode = 'gone';
    notifyAgent(rigSingle.session(), '_test/wake', { text: 'Child C finished after DB became unavailable.' });
    await until(() => rigSingle.h.events(thread.id).filter((e) => e.type === 'turn.completed').length === 3);
    assert.equal(rigSingle.h.runner.get(thread.id).subagents?.[0].status, 'completed');
    assert.equal(rigSingle.h.runner.get(thread.id).background, undefined);
  } finally {
    await rigSingle.close();
  }

  // 2) Concurrent siblings A + B, neither awaiting approval (#4/#8):
  // A registered while DB works, DB lost, B registered before next poll, B finishes first.
  // Wake 1 must NOT falsely mark A completed; Wake 2 clears both A and B.
  let abDbAvailable = true;
  const rigOrder = makeRig({
    pollMs: 60_000,
    settleMs: { endTurn: 40, text: 60, idle: 100 },
    probeSubagents: (ids) =>
      abDbAvailable
        ? { available: true, sessions: new Map(ids.map((id) => [id, { id, agentType: 'general', timeBusy: 1000, toolUses: 0 }])) }
        : { available: false, sessions: new Map() },
  });
  try {
    const { thread } = rigOrder.h.runner.create({
      text: `bg_subagent ${JSON.stringify({ sessionID: 'ses_ord_A', agent: 'general', description: 'Sibling A' })}`,
      accountId: rigOrder.accountId,
      permissionMode: 'full',
    });
    await until(() => rigOrder.h.runner.get(thread.id).status === 'idle');

    // Lose DB access, then spawn sibling B (#8): B is still registered alongside A.
    abDbAvailable = false;
    rigOrder.h.runner.send(thread.id, `bg_subagent ${JSON.stringify({ sessionID: 'ses_ord_B', agent: 'explore', description: 'Sibling B' })}`);
    await until(() => rigOrder.h.runner.get(thread.id).subagents?.length === 2 && rigOrder.h.runner.get(thread.id).status === 'idle');

    // Wake 1 (B finishes first): neither A nor B is guessed/removed yet, thread stays Running for A.
    notifyAgent(rigOrder.session(), '_test/wake', { text: 'Sibling B finished.' });
    await until(() => rigOrder.h.events(thread.id).filter((e) => e.type === 'turn.completed').length === 3);
    const afterWake1 = rigOrder.h.runner.get(thread.id);
    assert.equal(afterWake1.waitState, 'job');
    assert.equal(afterWake1.subagents?.find((s) => s.id === 'ses_ord_A')?.status, 'running');
    assert.equal(afterWake1.subagents?.find((s) => s.id === 'ses_ord_B')?.status, 'running');

    // Wake 2 (A finishes second): all 2 top-level wakes accounted for -> both A and B completed.
    notifyAgent(rigOrder.session(), '_test/wake', { text: 'Sibling A finished.' });
    await until(() => rigOrder.h.events(thread.id).filter((e) => e.type === 'turn.completed').length === 4);
    const afterWake2 = rigOrder.h.runner.get(thread.id);
    assert.equal(afterWake2.subagents?.find((s) => s.id === 'ses_ord_A')?.status, 'completed');
    assert.equal(afterWake2.subagents?.find((s) => s.id === 'ses_ord_B')?.status, 'completed');
    assert.equal(afterWake2.background, undefined);
  } finally {
    await rigOrder.close();
  }

  // 3) Concurrent siblings A + B with A awaiting approval (#2): B finishes first -> only B completed, A + card stay open.
  const rigApproval = makeRig({
    pollMs: 20,
    settleMs: { endTurn: 40, text: 60, idle: 100 },
    probeSubagents: () => ({ available: false, sessions: new Map() }),
  });
  try {
    const { thread } = rigApproval.h.runner.create({
      text: `bg_subagent ${JSON.stringify({ sessionID: 'ses_wait_A', agent: 'general', description: 'Child A', askPermission: true })}`,
      accountId: rigApproval.accountId,
      permissionMode: 'ask',
    });
    await until(() => rigApproval.h.runner.get(thread.id).status === 'waiting');
    const cardA = rigApproval.h.events(thread.id).find((e): e is ApprovalRequestedEvent => e.type === 'approval.requested')!;
    rigApproval.h.runner.respondApproval({ threadId: thread.id, approvalId: cardA.approvalId, decision: 'allow' });
    await until(() => rigApproval.h.runner.get(thread.id).status === 'idle');

    rigApproval.h.runner.send(thread.id, `bg_subagent ${JSON.stringify({ sessionID: 'ses_fin_B', agent: 'explore', description: 'Child B', askPermission: true })}`);
    await until(() => rigApproval.h.runner.get(thread.id).status === 'waiting');
    const cardB = rigApproval.h.events(thread.id).filter((e): e is ApprovalRequestedEvent => e.type === 'approval.requested').at(-1)!;
    rigApproval.h.runner.respondApproval({ threadId: thread.id, approvalId: cardB.approvalId, decision: 'allow' });
    await until(() => rigApproval.h.runner.get(thread.id).subagents?.length === 2 && rigApproval.h.runner.get(thread.id).status === 'idle');

    notifyAgent(rigApproval.session(), '_test/childPermission', {
      childId: 'ses_wait_A',
      childTitle: 'Child A',
      callId: 'wait1',
      name: 'shell',
      command: 'echo wait-a',
    });
    await until(() => rigApproval.h.runner.get(thread.id).status === 'waiting');
    const pendingA = rigApproval.h.events(thread.id).filter((e): e is ApprovalRequestedEvent => e.type === 'approval.requested').at(-1)!;

    notifyAgent(rigApproval.session(), '_test/wake', { text: 'Child B finished.' });
    await until(() => rigApproval.h.events(thread.id).filter((e) => e.type === 'turn.completed').length === 3);

    const afterB = rigApproval.h.runner.get(thread.id);
    assert.equal(afterB.subagents?.find((s) => s.id === 'ses_fin_B')?.status, 'completed');
    assert.equal(afterB.subagents?.find((s) => s.id === 'ses_wait_A')?.status, 'running');
    assert.equal(
      rigApproval.h.events(thread.id).some((e) => e.type === 'approval.resolved' && e.approvalId === pendingA.approvalId),
      false,
      'fallback must not cancel A pending approval card when B wakes parent',
    );

    rigApproval.h.runner.respondApproval({ threadId: thread.id, approvalId: pendingA.approvalId, decision: 'allow' });
    await until(() => rigApproval.readLog().some((m) => m.callId === 'ses_wait_A:wait1'));
    notifyAgent(rigApproval.session(), '_test/wake', { text: 'Child A finished.' });
    await until(() => rigApproval.h.events(thread.id).filter((e) => e.type === 'turn.completed').length === 4);
    assert.equal(rigApproval.h.runner.get(thread.id).subagents?.find((s) => s.id === 'ses_wait_A')?.status, 'completed');
    assert.equal(rigApproval.h.runner.get(thread.id).background, undefined);
  } finally {
    await rigApproval.close();
  }

  // 4) Nested A -> B with DB unavailable (#5): B wakes A, then A wakes root -> both A and B cleared, never stranded.
  const rigNested = makeRig({
    pollMs: 20,
    settleMs: { endTurn: 40, text: 60, idle: 100 },
    probeSubagents: () => ({ available: false, sessions: new Map() }),
  });
  try {
    const { thread } = rigNested.h.runner.create({
      text: `bg_subagent ${JSON.stringify({ sessionID: 'ses_nest_A', agent: 'general', description: 'Parent A' })}`,
      accountId: rigNested.accountId,
      permissionMode: 'full',
    });
    await until(() => rigNested.h.runner.get(thread.id).status === 'idle');
    notifyAgent(rigNested.session(), '_test/childUpdate', {
      childId: 'ses_nest_A',
      childTitle: 'Parent A',
      callId: 'spawn_b',
      sessionUpdate: 'tool_call_update',
      name: 'subagent',
      kind: 'think',
      title: 'Parent A: subagent',
      status: 'completed',
      rawInput: { agent: 'explore', description: 'Nested B', prompt: 'Inspect' },
      rawOutput: { metadata: { sessionID: 'ses_nest_B', status: 'running', truncated: false } },
    });
    await until(() => rigNested.h.runner.get(thread.id).subagents?.length === 2);

    // A finishes and wakes root after B finished -> both A and nested B complete cleanly.
    notifyAgent(rigNested.session(), '_test/wake', { text: 'Parent A finished with B results.' });
    await until(() => rigNested.h.events(thread.id).filter((e) => e.type === 'turn.completed').length === 2);
    assert.equal(rigNested.h.runner.get(thread.id).subagents?.find((s) => s.id === 'ses_nest_A')?.status, 'completed');
    assert.equal(rigNested.h.runner.get(thread.id).subagents?.find((s) => s.id === 'ses_nest_B')?.status, 'completed');
    assert.equal(rigNested.h.runner.get(thread.id).background, undefined);
  } finally {
    await rigNested.close();
  }
});

