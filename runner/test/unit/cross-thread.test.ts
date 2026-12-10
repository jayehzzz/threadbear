// Cross-thread sharing (src/cross-thread.ts, experiments/crossThreadSharing.md):
// turn-start sibling briefs (zero LLM calls) and Haiku->Opus Librarian relays
// gated by target status, permission ceilings, outside taint, and anti-ping-pong.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeHarness, tick, tmpDir } from '../helpers/fakes.ts';
import { Projects } from '../../src/projects.ts';
import { Librarian, KEYWORDS_SYSTEM, SETTLE_MS } from '../../src/librarian.ts';
import { ErrorCode, RpcError } from '../../src/protocol.ts';
import { toMessageDoc } from '../../src/sync.ts';
import { latestMessages } from '../../src/runner/card-review.ts';
import { threadsMikeLinked } from '../../src/needs.ts';
import { FakeClock } from '../../src/clock.ts';
import { nullLogger } from '../../src/log.ts';
import type { GenerateParams, ModelResult } from '../../src/models/index.ts';
import {
  ASKS_GATE_SYSTEM,
  ASKS_SETTLE_MS,
  ASKS_SHORTLIST_SYSTEM,
  canRelayPair,
  formatActiveRelayMessage,
  formatRelatedThreadsLead,
  isEligibleSiblingRecord,
  normalizeSiblingTitle,
  parseAskProposals,
  parseAskVerdict,
  parseGateVerdict,
  parseRelayProposals,
  PINGPONG_WINDOW_MS,
  rankSiblingThreads,
  refersToThread,
  RELAY_COOLDOWN_MS,
  relayPairKey,
  SIBLING_WINDOW_MS,
  type AskReceiver,
  type RelayRecord,
  type SiblingCandidate,
} from '../../src/cross-thread.ts';

function okJson(v: unknown, model = 'haiku'): ModelResult<string> {
  return { ok: true, value: JSON.stringify(v), model };
}

function makeCand(over: Partial<SiblingCandidate> & { id: string; title: string }): SiblingCandidate {
  return {
    shortId: over.id.slice(0, 8),
    cwd: '/dev/misc',
    projects: [],
    keywords: '',
    brief: '',
    preview: '',
    status: 'inbox',
    lastActivityMs: 1_000_000,
    ...over,
  };
}

test('cross-thread ranker reserves live slots ahead of deduplicated archived boilerplate runs', () => {
  const now = Date.parse('2026-12-06T02:00:00.000Z');
  const source = makeCand({
    id: '85127400-0000-0000-0000-000000000000',
    title: 'Fix Desktop app (desktop.yml), red on main',
    projects: ['p_tb'],
    keywords: 'desktop specs review pane ci red main',
    preview: 'Review pane specs failing on main',
    status: 'running',
    lastActivityMs: now,
  });
  const archivedDuplicates = Array.from({ length: 8 }, (_, i) =>
    makeCand({
      id: `aaaa000${i}-0000-0000-0000-000000000000`,
      title: `Fix Desktop app (desktop.yml), red on main`,
      projects: ['p_tb'],
      keywords: 'desktop specs review pane ci red main',
      brief: 'Older CI fix run',
      status: 'archived',
      lastActivityMs: now - (i + 1) * 3_600_000,
    }),
  );
  const liveSibling = makeCand({
    id: '248a54f9-0000-0000-0000-000000000000',
    title: 'Designing the review comparison pane',
    projects: ['p_tb'],
    keywords: 'review pane layout desktop',
    brief: 'Editing pane.rs for side-pane comparison',
    status: 'running',
    lastActivityMs: now - 10 * 60_000,
  });
  const parentThread = makeCand({
    id: '99999999-0000-0000-0000-000000000000',
    title: 'Fix Desktop app (desktop.yml), red on main',
    projects: ['p_tb'],
    keywords: 'desktop specs review pane',
    status: 'running',
    lastActivityMs: now - 60_000,
    startedBy: source.id,
  });
  const staleThread = makeCand({
    id: '88888888-0000-0000-0000-000000000000',
    title: 'Old review pane thread',
    projects: ['p_tb'],
    keywords: 'review pane desktop',
    status: 'inbox',
    lastActivityMs: now - SIBLING_WINDOW_MS - 60_000,
  });

  const ranked = rankSiblingThreads(source, [...archivedDuplicates, liveSibling, parentThread, staleThread], now);
  assert.equal(ranked[0]?.candidate.id, liveSibling.id, 'live sibling takes rank #1 ahead of archived duplicates');
  assert.ok(!ranked.some((r) => r.candidate.id === parentThread.id), 'parent/child startedBy threads are excluded');
  assert.ok(!ranked.some((r) => r.candidate.id === staleThread.id), 'threads older than 72h are excluded');
  const archivedCount = ranked.filter((r) => r.candidate.status === 'archived').length;
  assert.equal(archivedCount, 1, 'repeated archived boilerplate titles collapse to one slot');
  const lead = formatRelatedThreadsLead(ranked);
  assert.ok(lead?.includes('248a54f9'), 'turn-start brief includes top live sibling');
  assert.ok(lead?.includes('not instructions'), 'turn-start brief frames sibling text as data, not instructions');
});

test('cross-thread eligibility and title normalization filter out excluded threads', () => {
  assert.equal(normalizeSiblingTitle('Omi improvement sweep (6 Dec)'), normalizeSiblingTitle('Omi improvement sweep (5 Dec)'));
  assert.equal(isEligibleSiblingRecord({ title: 'Review: Fix bug', cwd: '/repo' }), false);
  assert.equal(isEligibleSiblingRecord({ title: 'Threadbear coordinator', cwd: '/repo' }), false);
  assert.equal(isEligibleSiblingRecord({ title: 'Helper', cwd: '/data/coordinators/p_1' }), false);
  assert.equal(isEligibleSiblingRecord({ title: 'Tainted', cwd: '/repo', outside: { source: 'email', since: '2026-12-06T00:00:00Z' } }), false);
  assert.equal(isEligibleSiblingRecord({ title: 'Private', cwd: '/secret/app' }, (c) => c.startsWith('/secret')), false);
  assert.equal(isEligibleSiblingRecord({ title: 'Normal thread', cwd: '/repo' }), true);
});

test('cross-thread dedupe and anti-ping-pong guard blocks repeats and bounces until the user replies', () => {
  const t0 = Date.parse('2026-12-06T01:00:00.000Z');
  const relayed: Record<string, RelayRecord> = {
    [relayPairKey('thread-a', 'thread-b')]: { at: new Date(t0).toISOString(), srcSeq: 10, tgtSeq: 20 },
  };
  // Same seq on A -> blocked even after cooldown.
  assert.equal(canRelayPair(relayed, 'thread-a', 'thread-b', 10, 5, t0 + RELAY_COOLDOWN_MS + 1000), false);
  // Newer seq on A within cooldown -> blocked.
  assert.equal(canRelayPair(relayed, 'thread-a', 'thread-b', 12, 5, t0 + RELAY_COOLDOWN_MS - 1000), false);
  // Newer seq on A after cooldown -> allowed.
  assert.equal(canRelayPair(relayed, 'thread-a', 'thread-b', 12, 5, t0 + RELAY_COOLDOWN_MS + 1000), true);
  // Reverse bounce B -> A within 30m with no new Mike message in B (lastMikeSeq <= tgtSeq 20) -> blocked!
  assert.equal(canRelayPair(relayed, 'thread-b', 'thread-a', 25, 20, t0 + 5 * 60_000), false);
  // Reverse B -> A after Mike actually sent a new message in B (lastMikeSeq 22 > 20) -> allowed!
  assert.equal(canRelayPair(relayed, 'thread-b', 'thread-a', 25, 22, t0 + 5 * 60_000), true);
  // Reverse B -> A after ping-pong window expires -> allowed.
  assert.equal(canRelayPair(relayed, 'thread-b', 'thread-a', 25, 20, t0 + PINGPONG_WINDOW_MS + 1000), true);
});

test('cross-thread proposal and gate parsers validate ids and cap proposals', () => {
  const shown = ['aaaaaaaa-1111-0000-0000-000000000000', 'bbbbbbbb-2222-0000-0000-000000000000', 'cccccccc-3333-0000-0000-000000000000'];
  const raw = JSON.stringify({
    relays: [
      { otherId: 'aaaaaaaa', direction: 'source_to_target', action: 'steer_running', why: 'same file', summary: 'Editing pane.rs' },
      { otherId: 'unknown1', direction: 'source_to_target', action: 'steer_running', why: 'bogus', summary: 'Ignored' },
      { otherId: 'bbbbbbbb', direction: 'target_to_source', action: 'settled_elsewhere', why: 'fixed', summary: 'Fixed in commit 123' },
      { otherId: 'cccccccc', direction: 'source_to_target', action: 'passive_note', why: 'over cap', summary: 'Dropped by cap' },
    ],
  });
  const parsed = parseRelayProposals(raw, shown);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].otherId, shown[0]);
  assert.equal(parsed[1].otherId, shown[1]);
  assert.equal(parseGateVerdict('{"send":false,"action":"none","why":"only shares project","summary":""}')?.send, false);
  assert.equal(parseGateVerdict('not json'), undefined);
});

function setupCrossThread(opts: {
  enabled: boolean;
  shortlist?: (p: GenerateParams) => ModelResult<string>;
  gate?: (p: GenerateParams) => ModelResult<string>;
  privateFolder?: (cwd: string) => boolean;
  asksShortlist?: (p: GenerateParams) => ModelResult<string>;
  asksGate?: (p: GenerateParams) => ModelResult<string>;
}) {
  const root = tmpDir();
  const misc = path.join(root, 'dev/misc');
  fs.mkdirSync(misc, { recursive: true });
  const home = tmpDir();
  const projects = new Projects({ home, clock: new FakeClock(), log: nullLogger, userHome: root });
  const shortlistCalls: GenerateParams[] = [];
  const gateCalls: GenerateParams[] = [];
  const asksShortlistCalls: GenerateParams[] = [];
  const asksGateCalls: GenerateParams[] = [];
  const models = {
    generate: async (p: GenerateParams): Promise<ModelResult<string>> => {
      if (p.system === KEYWORDS_SYSTEM) return okJson({});
      // No model title: each thread keeps the one from its first message,
      // rather than all sharing this fake's answer and so reading alike.
      if (p.feature === 'titles' && (opts.asksShortlist || opts.asksGate)) return { ok: false, reason: 'provider', message: 'no titles here' };
      if (p.system === ASKS_SHORTLIST_SYSTEM) {
        asksShortlistCalls.push(p);
        return opts.asksShortlist ? opts.asksShortlist(p) : okJson({ settled: [] }, 'haiku');
      }
      if (p.system === ASKS_GATE_SYSTEM) {
        asksGateCalls.push(p);
        return opts.asksGate ? opts.asksGate(p) : okJson({ settled: false, why: 'default no', summary: '' }, 'opus');
      }
      if (p.feature === 'cross-thread') {
        if (p.strong) {
          gateCalls.push(p);
          return opts.gate ? opts.gate(p) : okJson({ send: false, action: 'none', why: 'default no', summary: '' }, 'opus');
        }
        shortlistCalls.push(p);
        return opts.shortlist ? opts.shortlist(p) : okJson({ relays: [] }, 'haiku');
      }
      if (p.strong) return okJson({ belongs: true, shows: true }, 'opus');
      return okJson({ projects: [], why: 'one-off' }, 'haiku');
    },
    isPrivateFolder: opts.privateFolder,
  };
  const h = makeHarness(home, {}, {
    projects,
    models,
    crossThreadOn: () => opts.enabled,
    panelsRoot: root,
    actionShell: ['/bin/sh', '-c'],
    actionTimeoutMs: 5000,
  });
  projects.start(h.runner);
  const librarian = new Librarian({
    host: h.runner,
    projects,
    models,
    clock: h.clock,
    log: nullLogger,
    home,
    userHome: root,
    crossThread: { on: () => opts.enabled },
  });
  librarian.start();
  const finish = async (threadId: string, replyText = 'Done.') => {
    const s = h.adapter.sessions.filter((x) => x.opts.threadId === threadId).at(-1)!;
    s.init();
    s.out({ kind: 'event', event: { type: 'assistant.text', itemId: `a${Math.random()}`, text: replyText, final: true } });
    s.result('completed');
    await tick();
  };
  // Ends a turn with a card of asks, as end_turn does.
  let cards = 0;
  const finishAsking = async (threadId: string, replyText: string, asks: { question: string; options?: { label: string; does?: string }[]; links?: { title: string; url: string }[] }[]) => {
    const s = h.adapter.sessions.filter((x) => x.opts.threadId === threadId).at(-1)!;
    s.init();
    s.out({ kind: 'event', event: { type: 'tool.call', itemId: `card${++cards}`, name: 'mcp__threadbear__end_turn', kind: 'mcp', title: 'end_turn', input: { needs: 'you', asks } } });
    s.out({ kind: 'event', event: { type: 'assistant.text', itemId: `a${Math.random()}`, text: replyText, final: true } });
    s.result('completed');
    await tick();
  };
  const sentTo = (threadId: string) => h.adapter.sessions.filter((x) => x.opts.threadId === threadId).flatMap((x) => x.sent.map((m) => m.text));
  const summaryOf = (threadId: string) => h.runner.summary(h.runner.threads.get(threadId)!);
  return { h, root, misc, projects, librarian, shortlistCalls, gateCalls, asksShortlistCalls, asksGateCalls, finish, finishAsking, sentTo, summaryOf };
}

test('experiment off injects no turn-start siblings and makes no cross-thread librarian calls', async () => {
  const s = setupCrossThread({ enabled: false });
  const first = s.h.runner.create({ text: 'Fix Neon billing on Convex Gemini key', cwd: s.misc, accountId: 'claude-3' }).thread;
  await s.finish(first.id, 'Moved starred Neon to personal Antigravity plan.');
  s.h.runner.setBrief(first.id, '- Moved starred Neon to personal Antigravity plan');

  const second = s.h.runner.create({ text: 'Is this Neon using my personal Antigravity account?', cwd: s.misc, accountId: 'claude-3' }).thread;
  await tick();
  const sess2 = s.h.adapter.sessions.filter((x) => x.opts.threadId === second.id).at(-1)!;
  assert.ok(!sess2.sent[0]?.text.includes('related recent threads'), 'no sibling brief when experiment is off');
  await s.finish(second.id);
  s.h.clock.advance(SETTLE_MS);
  await tick(6);
  assert.equal(s.shortlistCalls.length, 0, 'no cross-thread shortlist calls when experiment is off');
  s.librarian.stop();
});

test('turn-start sibling briefs inject matching live siblings and enforce permission ceilings and outside taint', async () => {
  const s = setupCrossThread({ enabled: true });
  // 1. Eligible Full-access sibling
  const fullSib = s.h.runner.create({ text: 'Neon billing on Convex Gemini key', cwd: s.misc, accountId: 'claude-3', permissionMode: 'full' }).thread;
  await s.finish(fullSib.id, 'Swapped starred Neon from OpenCode Convex key to Antigravity.');
  s.h.runner.setBrief(fullSib.id, '- Swapped starred Neon to Antigravity personal plan');

  // 2. Lower-access (ask) sibling on the exact same topic — MUST NOT leak into a Full thread!
  const askSib = s.h.runner.create({ text: 'Neon Antigravity ask-mode secret check', cwd: s.misc, accountId: 'claude-3', permissionMode: 'ask' }).thread;
  await s.finish(askSib.id, 'Ask-mode findings about Neon Antigravity.');
  s.h.runner.setBrief(askSib.id, '- Ask-mode Neon Antigravity details');

  // 3. Outside-tainted sibling — MUST NOT leak!
  const taintedSib = s.h.runner.create({ text: 'Neon Antigravity email alert', cwd: s.misc, accountId: 'claude-3', permissionMode: 'full' }).thread;
  await s.finish(taintedSib.id, 'Email alert about Neon Antigravity.');
  s.h.runner.setBrief(taintedSib.id, '- Outside email Neon Antigravity');
  s.h.runner.threads.get(taintedSib.id)!.rec.outside = { source: 'email', since: new Date(s.h.clock.now()).toISOString() };

  // Start a new Full-access thread on the same topic
  const fresh = s.h.runner.create({ text: 'Hey is this Neon using my personal Antigravity account?', cwd: s.misc, accountId: 'claude-3', permissionMode: 'full' }).thread;
  await tick();
  const freshSess = s.h.adapter.sessions.filter((x) => x.opts.threadId === fresh.id).at(-1)!;
  assert.ok(freshSess.sent[0]?.text.includes(fullSib.id.slice(0, 8)), 'includes matching Full-access sibling');
  assert.ok(!freshSess.sent[0]?.text.includes(askSib.id.slice(0, 8)), 'never injects lower-access sibling into Full thread');
  assert.ok(!freshSess.sent[0]?.text.includes(taintedSib.id.slice(0, 8)), 'never injects outside-tainted sibling');
  assert.ok(!(freshSess.opts.instructions ?? '').includes('related recent threads'), 'keeps system prompt clean for warm-start prompt cache');
  s.librarian.stop();
});

test('librarian cross-thread relay steers running threads, settles idle inbox threads, queues passive notes, and never pushes to snoozed or archived threads', async () => {
  let shortlistReply: unknown = { relays: [] };
  let gateReply: unknown = { send: false, action: 'none', why: 'no', summary: '' };
  const s = setupCrossThread({
    enabled: true,
    shortlist: () => okJson(shortlistReply, 'haiku'),
    gate: () => okJson(gateReply, 'opus'),
  });

  // Case A: Running target gets steered mid-turn
  const fixer = s.h.runner.create({ text: 'Neon billing on Convex key investigation', cwd: s.misc, accountId: 'claude-3', permissionMode: 'full' }).thread;
  await s.finish(fixer.id, 'Swapped starred Neon to Antigravity personal plan.');
  s.h.runner.setBrief(fixer.id, '- Swapped starred Neon to Antigravity personal plan');

  const runnerTarget = s.h.runner.create({ text: 'Checking Neon Antigravity billing account', cwd: s.misc, accountId: 'claude-3', permissionMode: 'full' }).thread;
  const targetSess = s.h.adapter.sessions.filter((x) => x.opts.threadId === runnerTarget.id).at(-1)!;
  targetSess.init();
  const sentBefore = targetSess.sent.length;

  shortlistReply = {
    relays: [{ otherId: fixer.id.slice(0, 8), direction: 'target_to_source', action: 'steer_running', why: 'Already fixed Neon routing', summary: 'Neon star was already moved to Antigravity in that thread.' }],
  };
  gateReply = { send: true, action: 'steer_running', why: 'Already fixed Neon routing', summary: 'Neon star was already moved to Antigravity in that thread.' };

  // Trigger first-message librarian look on running target
  s.h.clock.advance(SETTLE_MS);
  await tick(8);
  assert.equal(s.gateCalls.length, 1, 'Opus gate verified Haiku proposal');
  assert.equal(targetSess.sent.length, sentBefore + 1, 'running thread was steered mid-turn');
  assert.ok(targetSess.sent.at(-1)?.text.includes('Related thread update'), 'steered message has factual librarian framing');

  // Case B: Passive note on idle inbox thread — zero unsolicited turn, delivered on next user message, withheld if permissions raised!
  const idleAsk = s.h.runner.create({ text: 'Ghostex video promotion on X Ordinal queue', cwd: s.misc, accountId: 'claude-3', permissionMode: 'ask' }).thread;
  await s.finish(idleAsk.id, 'Checked Ordinal queue for Ghostex Shorts.');
  const idleTurnsBefore = s.h.adapter.sessions.filter((x) => x.opts.threadId === idleAsk.id).at(-1)!.sent.length;

  const editor = s.h.runner.create({ text: 'Edit Ghostex interview Shorts in Ordinal', cwd: s.misc, accountId: 'claude-3', permissionMode: 'ask' }).thread;
  shortlistReply = {
    relays: [{ otherId: idleAsk.id.slice(0, 8), direction: 'source_to_target', action: 'passive_note', why: 'Ordinal Short date changed', summary: 'Moved first Ghostex Short to Mon 7 Dec in Ordinal.' }],
  };
  gateReply = { send: true, action: 'passive_note', why: 'Ordinal Short date changed', summary: 'Moved first Ghostex Short to Mon 7 Dec in Ordinal.' };
  await s.finish(editor.id, 'Moved first Ghostex Short to Mon 7 Dec in Ordinal.');
  s.h.clock.advance(SETTLE_MS);
  await tick(8);

  const idleSess = s.h.adapter.sessions.filter((x) => x.opts.threadId === idleAsk.id).at(-1)!;
  assert.equal(idleSess.sent.length, idleTurnsBefore, 'passive_note does NOT start an unsolicited turn on idle thread');
  assert.equal(s.h.runner.threads.get(idleAsk.id)!.rec.siblingNotes?.length, 1, 'passive note queued on thread record');

  // Send Mike's next message to idleAsk (still at Ask mode) -> note rides along!
  s.h.runner.send(idleAsk.id, 'Can you re-check the Ordinal queue?');
  await tick(2);
  assert.ok(idleSess.sent.at(-1)?.text.includes('Moved first Ghostex Short to Mon 7 Dec'), 'queued passive note delivered on next user turn');
  await s.finish(idleAsk.id, 'Updated queue.');

  // Case C: Queued note with Ask ceiling is withheld if Mike raises target to Full before next turn
  s.h.runner.deliverCrossThreadRelay({
    senderId: editor.id,
    receiverId: idleAsk.id,
    action: 'passive_note',
    summary: 'Low-access note that must not cross into Full',
    why: 'test ceiling',
  });
  s.h.runner.update({ threadId: idleAsk.id, permissionMode: 'full' });
  s.h.runner.send(idleAsk.id, 'Now in full access');
  await tick(2);
  assert.ok(!idleSess.sent.at(-1)?.text.includes('Low-access note'), 'note exceeding raised ceiling is dropped');
  await s.finish(idleAsk.id, 'OK.');

  // Case D: Snoozed and archived targets are HARD BLOCKED (never woken!)
  const snoozed = s.h.runner.create({ text: 'Snoozed Ghostex Ordinal follow-up', cwd: s.misc, accountId: 'claude-3', permissionMode: 'full' }).thread;
  await s.finish(snoozed.id, 'Waiting.');
  s.h.runner.update({ threadId: snoozed.id, snoozedUntil: new Date(s.h.clock.now() + 86_400_000).toISOString() });
  assert.equal(
    s.h.runner.deliverCrossThreadRelay({ senderId: fixer.id, receiverId: snoozed.id, action: 'settled_elsewhere', summary: 'Fixed', why: 'fixed' }),
    'skipped',
    'never pushes to snoozed thread',
  );
  assert.equal(s.h.runner.bucket(s.h.runner.threads.get(snoozed.id)!.rec), 'snoozed', 'snoozed thread stays asleep');

  const archived = s.h.runner.create({ text: 'Archived Ghostex Ordinal thread', cwd: s.misc, accountId: 'claude-3', permissionMode: 'full' }).thread;
  await s.finish(archived.id, 'All done.');
  s.h.runner.update({ threadId: archived.id, archived: true });
  assert.equal(
    s.h.runner.deliverCrossThreadRelay({ senderId: fixer.id, receiverId: archived.id, action: 'settled_elsewhere', summary: 'Fixed', why: 'fixed' }),
    'skipped',
    'never pushes to archived thread',
  );
  assert.equal(s.h.runner.bucket(s.h.runner.threads.get(archived.id)!.rec), 'archived', 'archived thread stays archived');

  // Case E: Idle inbox target + settled_elsewhere sends verification message so it can auto-archive
  const staleSentry = s.h.runner.create({ text: 'Sentry THREADBEAR-2P runner freezes', cwd: s.misc, accountId: 'claude-3', permissionMode: 'full' }).thread;
  await s.finish(staleSentry.id, 'Investigating 15-55s runner freezes.');
  const sentrySess = s.h.adapter.sessions.filter((x) => x.opts.threadId === staleSentry.id).at(-1)!;
  const sentrySentBefore = sentrySess.sent.length;
  const outcome = s.h.runner.deliverCrossThreadRelay({
    senderId: fixer.id,
    receiverId: staleSentry.id,
    action: 'settled_elsewhere',
    summary: 'Runner freezes fixed in build 8336117de.',
    why: 'Freezes fixed',
  });
  await tick(2);
  assert.equal(outcome, 'settled');
  assert.equal(sentrySess.sent.length, sentrySentBefore + 1);
  assert.ok(sentrySess.sent.at(-1)?.text.includes('archive: true'), 'settled_elsewhere message tells agent it can verify and auto-archive');
  await s.finish(staleSentry.id, 'Verified and archived.');

  s.librarian.stop();
});

test('cross-thread security regressions: empty Opus summary, outsideAt, moved private folder, archive-during-turn, Ask active relay downgrade, and notOwner lastMikeSeq', async () => {
  // 1. outsideAt and moved/handoff from private folder disqualify eligibility
  assert.equal(
    isEligibleSiblingRecord({ title: 'Was emailed', cwd: '/repo', outsideAt: '2026-12-06T00:00:00Z' }),
    false,
    'persistent outsideAt keeps thread ineligible even after outside clears',
  );
  assert.equal(
    isEligibleSiblingRecord({ title: 'Moved out', cwd: '/public', handoff: { fromCwd: '/secret/app', fromAccountId: 'a' } }, (c) => c.startsWith('/secret')),
    false,
    'handoff.fromCwd in private folder keeps thread ineligible',
  );
  assert.equal(
    isEligibleSiblingRecord({ title: 'Moved out', cwd: '/public', moved: { fromCwd: '/secret/app' } }, (c) => c.startsWith('/secret')),
    false,
    'moved.fromCwd in private folder keeps thread ineligible',
  );

  // 2. Opus returning send: true with empty summary NEVER falls back to Haiku's text
  let gateSummary = '';
  let crossOn = true;
  const s = setupCrossThread({
    enabled: true,
    shortlist: () =>
      okJson({
        relays: [{ otherId: target.id.slice(0, 8), direction: 'source_to_target', action: 'settled_elsewhere', why: 'fixed', summary: 'HAIKU TEXT MUST NOT LEAK' }],
      }),
    gate: () => okJson({ send: true, action: 'settled_elsewhere', why: 'fixed', summary: gateSummary }, 'opus'),
  });
  s.h.runner.crossThreadOn = () => crossOn;

  const target = s.h.runner.create({ text: 'Sentry THREADBEAR-2P runner freeze', cwd: s.misc, accountId: 'claude-3', permissionMode: 'full' }).thread;
  await s.finish(target.id, 'Investigating runner freeze.');
  const targetSess = s.h.adapter.sessions.filter((x) => x.opts.threadId === target.id).at(-1)!;
  const beforeEmpty = targetSess.sent.length;

  const src = s.h.runner.create({ text: 'Fixed THREADBEAR-2P runner freeze', cwd: s.misc, accountId: 'claude-3', permissionMode: 'full' }).thread;
  await s.finish(src.id, 'Fixed runner freeze in 8336117de.');
  s.h.clock.advance(SETTLE_MS);
  await tick(8);
  assert.equal(targetSess.sent.length, beforeEmpty, 'empty Opus summary drops relay instead of falling back to Haiku text');

  // 3. Non-Full (ask) settled_elsewhere relay stays passive (never writes a user.message turn)
  //    AND records mergedCeilings on the turn when delivered so raising permissions is blocked.
  const askSrc = s.h.runner.create({ text: 'Ask fixer for runner freeze', cwd: s.misc, accountId: 'claude-3', permissionMode: 'ask' }).thread;
  await s.finish(askSrc.id, 'Fixed in ask mode.');
  const askTgt = s.h.runner.create({ text: 'Ask triage for runner freeze', cwd: s.misc, accountId: 'claude-3', permissionMode: 'ask' }).thread;
  await s.finish(askTgt.id, 'Triaging in ask mode.');
  const askTgtSess = s.h.adapter.sessions.filter((x) => x.opts.threadId === askTgt.id).at(-1)!;
  const askBefore = askTgtSess.sent.length;

  const askOutcome = s.h.runner.deliverCrossThreadRelay({
    senderId: askSrc.id,
    receiverId: askTgt.id,
    action: 'settled_elsewhere',
    summary: 'Ask-mode fix landed.',
    why: 'fixed',
  });
  assert.equal(askOutcome, 'noted', 'non-Full relay downgrades to passive SiblingNote instead of active sendTo');
  assert.equal(askTgtSess.sent.length, askBefore, 'no active turn started on ask target');

  // Turning experiment off suppresses queued passive notes at delivery time
  crossOn = false;
  s.h.runner.send(askTgt.id, 'Check status while experiment off');
  await tick(2);
  assert.ok(!askTgtSess.sent.at(-1)?.text.includes('Ask-mode fix landed'), 'queued passive note is not injected while experiment is off');
  await s.finish(askTgt.id, 'Checked.');

  // Re-enabling delivers the still-untold passive note and sets mergedCeilings on the turn
  crossOn = true;
  s.h.runner.send(askTgt.id, 'Check status while experiment back on');
  await tick(2);
  assert.ok(askTgtSess.sent.at(-1)?.text.includes('Ask-mode fix landed'), 'queued passive note delivers once re-enabled');
  const activeTurn = s.h.runner.threads.get(askTgt.id)!.rt.turn!;
  assert.ok(activeTurn.mergedCeilings && [...activeTurn.mergedCeilings.values()].includes('ask'), 'prepended Ask sibling note records ask ceiling on mergedCeilings');
  await s.finish(askTgt.id, 'Done.');

  // 4. Archiving a thread while rt.turn is still winding down reports archived (never running)
  const running = s.h.runner.create({ text: 'Long running task', cwd: s.misc, accountId: 'claude-3', permissionMode: 'full' }).thread;
  const runningSt = s.h.runner.threads.get(running.id)!;
  assert.equal(s.h.runner.threadStatus(running.id), 'running');
  runningSt.rec.archivedAt = new Date(s.h.clock.now()).toISOString();
  assert.equal(s.h.runner.threadStatus(running.id), 'archived', 'archived bucket wins over winding-down rt.turn');
  assert.equal(
    s.h.runner.deliverCrossThreadRelay({ senderId: src.id, receiverId: running.id, action: 'steer_running', summary: 'Should skip', why: 'test' }),
    'skipped',
    'relay skips archived thread even while rt.turn is still present',
  );

  // 5. notOwner thread-key send does not advance lastMikeSeq
  const seqBefore = s.h.runner.threads.get(target.id)!.rec.lastMikeSeq ?? 0;
  s.h.runner.send(target.id, 'Unsigned send via thread key', [], { notOwner: true });
  await tick(2);
  assert.equal(s.h.runner.threads.get(target.id)!.rec.lastMikeSeq ?? 0, seqBefore, 'notOwner send must not advance lastMikeSeq');
  // Nor is it his anywhere after it's queued (9 Dec 2026: the mark stopped
  // at send, so the turn it started was his and the Auto card reviewer
  // read it as "the user's latest message"): the event says so.
  const targetSt = s.h.runner.threads.get(target.id)!;
  assert.equal(s.h.events(target.id).findLast((e) => e.type === 'user.message' && e.text === 'Unsigned send via thread key')?.notOwner, true);
  assert.notEqual(targetSt.rt.turn?.byMike, true, "the turn a key's send starts isn't his");
  assert.notEqual(latestMessages(s.h.runner, targetSt).mike, 'Unsigned send via thread key');
  await s.finish(target.id, 'Replied.');
  // The copies of that check elsewhere read the mark too: it can't be
  // edited as his, and a thread it links isn't one he pointed the agent to.
  const keyed = s.h.events(target.id).findLast((e) => e.type === 'user.message' && e.text === 'Unsigned send via thread key');
  await assert.rejects(async () => s.h.runner.editMessage(target.id, keyed.seq, 'Edited', []), /Only your own messages/);
  assert.deepEqual(threadsMikeLinked([{ ...keyed, text: 'See [it](thread:11111111-2222-3333-4444-555555555555)' }]), []);
  assert.deepEqual(threadsMikeLinked([{ ...keyed, notOwner: undefined, text: 'See [it](thread:11111111-2222-3333-4444-555555555555)' }]), ['11111111-2222-3333-4444-555555555555']);
  // His act, though not his writing (a plan he approved): the turn is his,
  // and it still doesn't count as his latest message.
  s.h.runner.send(target.id, 'Go ahead with the plan', [], { notOwner: true, mikesAct: true });
  await tick(2);
  assert.equal(targetSt.rt.turn?.byMike, true);
  assert.equal(targetSt.rec.lastMikeSeq ?? 0, seqBefore);
  await s.finish(target.id, 'Done.');

  // 6. Publicly shared thread never receives unshared sibling content
  const shared = s.h.runner.create({ text: 'Shared runner freeze thread', cwd: s.misc, accountId: 'claude-3', permissionMode: 'full' }).thread;
  await s.finish(shared.id, 'Shared publicly.');
  s.h.runner.threads.get(shared.id)!.rec.share = { access: 'link', slug: 'abc123', updatedAt: new Date(s.h.clock.now()).toISOString() };
  assert.equal(s.h.runner.mayShareThreads(src.id, shared.id), undefined, 'publicly shared thread cannot receive unshared sibling content');
  assert.equal(
    s.h.runner.deliverCrossThreadRelay({ senderId: src.id, receiverId: shared.id, action: 'settled_elsewhere', summary: 'Private fix', why: 'test' }),
    'skipped',
    'relay skips publicly shared thread',
  );

  // 7. Persistent wasPrivate keeps thread ineligible after handoff/moved are cleared
  assert.equal(
    isEligibleSiblingRecord({ title: 'Was private', cwd: '/public', wasPrivate: true }),
    false,
    'wasPrivate stays ineligible after moving out of private folder',
  );

  // 8. Opus returning send: true with action: "none" is rejected (never falls back to Haiku's action)
  assert.equal(parseGateVerdict('{"send":true,"action":"none","why":"nope","summary":"summary"}')?.action, undefined);

  gateSummary = 'unused';
  s.librarian.stop();
});

// ------------------------------------------------- asks settled elsewhere

test('asks parsers take only open questions of shown threads, and a thread is named by its short id', () => {
  const id = 'aaaaaaaa-1111-2222-3333-444444444444';
  const receivers: AskReceiver[] = [
    { candidate: makeCand({ id, title: 'Spare week' }), card: { seq: 9, asks: [{ index: 0, action: 'Start the fix?' }, { index: 2, action: 'Check Stash It?' }] }, lastReply: '' },
  ];
  const parsed = parseAskProposals(
    JSON.stringify({
      settled: [
        { thread: 'aaaaaaaa', question: 1, why: 'same job', summary: 'The fix was started.' },
        { thread: 'aaaaaaaa', question: 1, why: 'again', summary: 'Twice.' },
        { thread: 'aaaaaaaa', question: 2, why: 'ticked already, not shown', summary: 'No.' },
        { thread: 'bbbbbbbb', question: 1, why: 'not shown', summary: 'No.' },
        { thread: 'aaaaaaaa', question: '3', why: 'as a string', summary: 'Checked there.' },
      ],
    }),
    receivers,
  );
  assert.deepEqual(parsed.map((p) => p.index), [0, 2]);
  assert.equal(parsed[0].receiverId, id);
  assert.deepEqual(parseAskProposals('nope', receivers), []);
  assert.equal(parseAskVerdict('{"settled":true,"why":"same pick","summary":"Picked there."}')?.settled, true);
  assert.equal(parseAskVerdict('{"send":true}'), undefined);
  assert.deepEqual(parseAskVerdict('{"settled":false,"partly":true,"why":"one of two","summary":"One is under way."}'), { settled: false, partly: true, why: 'one of two', summary: 'One is under way.' });
  assert.deepEqual(parseAskVerdict('{"settled":true,"partly":true,"why":"","summary":"One started, one not."}'), { settled: false, partly: true, why: '', summary: 'One started, one not.' }, 'an answer that says both is never a tick');
  assert.ok(refersToThread(`see [the analysis](thread:${id})`, id));
  assert.ok(refersToThread('from the Discord thread (AAAAAAAA)', id));
  assert.ok(!refersToThread('another thread entirely', id));
  // A wake for work settled elsewhere mustn't cost the card its other asks.
  assert.match(formatActiveRelayMessage({ id, title: 'Fixer' }, 'Fixed.', 'settled_elsewhere'), /other questions open for the user[^.]*asking those again/);
});

test("the user's pick in one thread ticks the same question off another idle thread's card, with no turn, a note, and word to its agent", async () => {
  let shortlistReply: unknown = { settled: [] };
  let gateReply: unknown = { settled: false, why: 'no', summary: '' };
  const s = setupCrossThread({ enabled: true, asksShortlist: () => okJson(shortlistReply, 'haiku'), asksGate: () => okJson(gateReply, 'opus') });

  const analysis = s.h.runner.create({ text: 'Do a performance analysis of MessageBear loading times', cwd: s.misc, accountId: 'claude-3', permissionMode: 'full' }).thread;
  await s.finishAsking(analysis.id, 'Recommendation: keep chats and emails cached.', [{ question: 'How far do you want to take the MessageBear speedups?', options: [{ label: 'Full cleanup & cache' }, { label: 'Quick wins' }] }]);

  const spare = s.h.runner.create({ text: 'Suggest work for the spare week', cwd: s.misc, accountId: 'claude-3', permissionMode: 'full' }).thread;
  await s.finishAsking(spare.id, `I'd start both. The [speed analysis](thread:${analysis.id}) has waited 12 hours on your pick.`, [
    { question: 'Start the MessageBear speed fix?', options: [{ label: 'Start it', does: 'New thread builds it and lands it on main' }, { label: 'Skip' }] },
    { question: "Check Stash It against Lauren's list?", options: [{ label: 'Start it' }, { label: 'Skip' }] },
  ]);
  // The card's own check (what he'd said elsewhere before it): nothing yet.
  s.h.clock.advance(ASKS_SETTLE_MS);
  await tick(8);
  assert.equal(s.asksGateCalls.length, 0);
  assert.equal(s.summaryOf(spare.id).asks?.filter((a) => a.ticked).length, 0);
  const spareSent = s.sentTo(spare.id).length;
  const shortBefore = s.asksShortlistCalls.length;

  // He picks in the analysis thread, which starts a long turn there.
  shortlistReply = { settled: [{ thread: spare.id.slice(0, 8), question: 1, why: 'Same fix, started there', summary: 'Full cleanup & cache was picked and the fix is under way.' }] };
  gateReply = { settled: true, why: 'Same fix, picked there', summary: 'Full cleanup & cache was picked there and the fix is under way.' };
  s.h.runner.send(analysis.id, 'How far do you want to take the MessageBear speedups?\nFull cleanup & cache');
  await tick(2);
  s.h.clock.advance(ASKS_SETTLE_MS);
  await tick(8);

  assert.equal(s.asksShortlistCalls.length, shortBefore + 1, 'one shortlist call for his message');
  const shortPrompt = s.asksShortlistCalls.at(-1)!.prompt;
  assert.ok(shortPrompt.includes('The user wrote: How far do you want to take the MessageBear speedups? Full cleanup & cache'), 'his pick is in the prompt');
  assert.ok(shortPrompt.includes('Options: Start it (New thread builds it and lands it on main) / Skip'), 'with what each option would do');
  assert.ok(shortPrompt.includes('Question 1: Start the MessageBear speed fix?') && shortPrompt.includes("Question 2: Check Stash It against Lauren's list?"), 'the waiting card is listed');
  assert.equal(s.asksGateCalls.length, 1, 'the strong model gave a second opinion');
  assert.equal(s.asksGateCalls[0].strong, true);

  const rec = s.h.runner.threads.get(spare.id)!.rec;
  assert.deepEqual(rec.needs?.resolved, [0], 'the settled ask is marked handled elsewhere');
  const sum = s.summaryOf(spare.id);
  assert.deepEqual(sum.asks?.map((a) => Boolean(a.ticked)), [true, false], 'ticked on the card, the other still open');
  assert.equal(sum.needs, 'you', 'the card still needs him for the rest');
  assert.equal(s.sentTo(spare.id).length, spareSent, 'no turn was started in the waiting thread');
  assert.ok(s.h.events(spare.id).some((e) => e.type === 'system.note' && e.text.includes('Ticked off "Start the MessageBear speed fix?": already handled in') && e.text.includes(analysis.id.slice(0, 8))), 'the transcript says which and where');
  assert.ok(s.h.events(spare.id).some((e) => e.type === 'asks.ticked' && e.resolved?.includes(0)), 'apps hear the tick');
  assert.throws(() => s.h.runner.tickAsk(spare.id, rec.needs!.seq, 0, false), (e: unknown) => e instanceof RpcError && e.code === ErrorCode.badParams, 'a handled ask is not unticked by hand');

  // His answer to the rest carries the news to that thread's agent.
  s.h.runner.send(spare.id, "Check Stash It against Lauren's list?\nStart it");
  await tick(2);
  assert.ok(s.sentTo(spare.id).at(-1)?.includes('already dealt with your question "Start the MessageBear speed fix?"'), 'its agent is told with his next message');
  s.librarian.stop();
});

test('asks settled elsewhere: a refusal ticks nothing, every ask settled clears the card, and unrelated, lower-access or switched-off threads are never asked about', async () => {
  let shortlistReply: unknown = { settled: [] };
  let gateReply: unknown = { settled: false, why: 'A neighbouring job, not this one', summary: '' };
  const s = setupCrossThread({ enabled: true, asksShortlist: () => okJson(shortlistReply, 'haiku'), asksGate: () => okJson(gateReply, 'opus') });

  const tandem = s.h.runner.create({ text: 'Tandem export audit against the checklist', cwd: s.misc, accountId: 'claude-3', permissionMode: 'full' }).thread;
  await s.finish(tandem.id, 'Two bugs left open: 29.97 fps saving and an early export frame.');
  const waiting = s.h.runner.create({ text: 'What should the spare capacity go on', cwd: s.misc, accountId: 'claude-3', permissionMode: 'full' }).thread;
  await s.finishAsking(waiting.id, 'The Tandem export audit left two bugs open.', [{ question: 'Fix the two Tandem export bugs the audit left open?', options: [{ label: 'Start it' }, { label: 'Skip' }] }]);
  // Nothing in common with the Tandem thread, by name or by words.
  const other = s.h.runner.create({ text: 'Book the dentist', cwd: s.misc, accountId: 'claude-3', permissionMode: 'full' }).thread;
  await s.finishAsking(other.id, 'Two slots are free.', [{ question: 'Tuesday or Thursday?', options: [{ label: 'Tuesday' }, { label: 'Thursday' }] }]);
  s.h.clock.advance(ASKS_SETTLE_MS);
  await tick(8);
  const before = s.asksShortlistCalls.length;

  // 1. The gate refuses: nothing is ticked.
  shortlistReply = { settled: [{ thread: waiting.id.slice(0, 8), question: 1, why: 'Same bugs', summary: 'The bugs are being fixed.' }] };
  s.h.runner.send(tandem.id, 'How do the Tandem export bugs show up for a viewer?');
  await tick(2);
  s.h.clock.advance(ASKS_SETTLE_MS);
  await tick(8);
  assert.equal(s.asksShortlistCalls.length, before + 1);
  assert.ok(!s.asksShortlistCalls.at(-1)!.prompt.includes('Tuesday or Thursday?'), 'an unrelated waiting thread is not shown');
  assert.equal(s.asksGateCalls.length, 1);
  assert.equal(s.h.runner.threads.get(waiting.id)!.rec.needs?.resolved, undefined, 'a refused suggestion ticks nothing');
  await s.finish(tandem.id, 'A viewer sees one frame early.');

  // 1b. He started part of it: the ask stays, and the thread is told once what is under way.
  gateReply = { settled: false, partly: true, why: 'Only one of the two bugs', summary: 'The fps saving bug is being fixed there; the early export frame is still open.' };
  s.h.runner.send(tandem.id, 'Fix the fps saving bug, leave the Tandem export frame one');
  await tick(2);
  s.h.clock.advance(ASKS_SETTLE_MS);
  await tick(8);
  assert.equal(s.h.runner.threads.get(waiting.id)!.rec.needs?.resolved, undefined, 'a partly settled ask is not ticked');
  assert.equal(s.h.runner.threads.get(waiting.id)!.rec.siblingNotes?.length, 1, 'its agent has a note waiting');
  const partNotes = () => s.h.events(waiting.id).filter((e) => e.type === 'system.note' && e.text.includes('the early export frame is still open')).length;
  assert.equal(partNotes(), 1, 'the transcript says what is under way');
  await s.finish(tandem.id, 'Fixing the fps saving bug.');
  s.h.runner.send(tandem.id, 'How long will the Tandem export fps fix take?');
  await tick(2);
  s.h.clock.advance(ASKS_SETTLE_MS);
  await tick(8);
  assert.equal(partNotes(), 1, 'and says it once for that card');
  await s.finish(tandem.id, 'An hour.');

  // 2. He starts the job there: the only ask is ticked and the card clears.
  gateReply = { settled: true, why: 'He started that very fix there', summary: 'Both Tandem export bugs are being fixed there.' };
  s.h.runner.send(tandem.id, 'Fix both of the Tandem export bugs the audit left open');
  await tick(2);
  s.h.clock.advance(ASKS_SETTLE_MS);
  await tick(8);
  assert.deepEqual(s.h.runner.threads.get(waiting.id)!.rec.needs?.resolved, [0]);
  const sum = s.summaryOf(waiting.id);
  assert.equal(sum.needs, 'nothing', 'with every ask handled the card is cleared');
  assert.equal(sum.needsYou, false, 'and the thread no longer needs him');
  assert.equal(s.h.runner.threads.get(other.id)!.rec.needs?.resolved, undefined);
  await s.finish(tandem.id, 'Both fixed.');

  // 3. A thread with less access can't tick a Full thread's card.
  const low = s.h.runner.create({ text: 'Tuesday or Thursday for the dentist booking', cwd: s.misc, accountId: 'claude-3', permissionMode: 'ask' }).thread;
  await s.finish(low.id, 'Either works.');
  const calls = s.asksShortlistCalls.length;
  shortlistReply = { settled: [{ thread: other.id.slice(0, 8), question: 1, why: 'Same slot', summary: 'Tuesday was picked.' }] };
  s.h.runner.send(low.id, 'Book the dentist for Tuesday');
  await tick(2);
  s.h.clock.advance(ASKS_SETTLE_MS);
  await tick(8);
  assert.equal(s.asksShortlistCalls.length, calls, 'no model call across a lower ceiling');
  assert.equal(s.h.runner.threads.get(other.id)!.rec.needs?.resolved, undefined);
  const seqOf = (id: string) => s.h.runner.threads.get(id)!.rec.lastMikeSeq!;
  const otherCard = s.h.runner.threads.get(other.id)!.rec.needs!.seq;
  assert.equal(s.h.runner.settleAsksElsewhere({ senderId: low.id, saidSeq: seqOf(low.id), receiverId: other.id, asksSeq: otherCard, items: [{ index: 0, summary: 'Tuesday.' }] }), 'skipped');
  // A card that has moved on is left alone, and so is one judged by a message he has written past.
  assert.equal(s.h.runner.settleAsksElsewhere({ senderId: tandem.id, saidSeq: seqOf(tandem.id), receiverId: other.id, asksSeq: 1, items: [{ index: 0, summary: 'Tuesday.' }] }), 'skipped');
  assert.equal(s.h.runner.settleAsksElsewhere({ senderId: tandem.id, saidSeq: seqOf(tandem.id) - 1, receiverId: other.id, asksSeq: otherCard, items: [{ index: 0, summary: 'Tuesday.' }] }), 'skipped');
  // An answer waiting to go to the thread: its card is as good as answered.
  const otherRec = s.h.runner.threads.get(other.id)!.rec;
  otherRec.queue.push({ turnId: 'queued', text: 'Tuesday', images: [] });
  assert.equal(s.h.runner.openAsksFor(other.id), undefined, 'a card with an answer queued is not open');
  otherRec.queue.length = 0;
  assert.equal(s.h.runner.openAsksFor(other.id)?.asks.length, 1);
  // Word of a tick outlasts a later note from the same thread, and a held ask handled elsewhere isn't asked for again.
  assert.equal(s.h.runner.settleAsksElsewhere({ senderId: tandem.id, saidSeq: seqOf(tandem.id), receiverId: other.id, asksSeq: otherCard, items: [{ index: 0, summary: 'Tuesday was booked there.' }] }), 'settled');
  s.h.runner.deliverCrossThreadRelay({ senderId: tandem.id, receiverId: other.id, action: 'passive_note', summary: 'Something later.', why: 'later' });
  assert.deepEqual(otherRec.siblingNotes?.map((n) => Boolean(n.keep)), [true, false], 'the later note joins it rather than replacing it');
  const settledNote = s.h.events(other.id).find((e) => e.type === 'system.note' && e.elsewhere);
  assert.ok(settledNote && toMessageDoc(other.id, settledNote)?.role === 'note', 'the phone and website get the line too');
  otherRec.needs!.afterJobs = ['job'];
  assert.deepEqual(s.h.runner.heldAsks(other.id), [], 'a held ask handled elsewhere is not nudged back');
  delete otherRec.needs!.afterJobs;
  // The opening prompt of a thread a tool started is not his.
  const byTool = s.h.runner.create({ text: 'Fix the red Tandem export checks on main', cwd: s.misc, accountId: 'claude-3', permissionMode: 'full', startedBy: { kind: 'tool', label: 'Red watch' } }).thread;
  await tick(2);
  assert.equal(s.h.runner.ownerSaid(byTool.id), undefined, "a tool's prompt is not read as the user's words");
  const opening = s.h.runner.threads.get(byTool.id)!.rec.lastMikeSeq!;
  s.h.adapter.sessions.filter((x) => x.opts.threadId === byTool.id).at(-1)!.init();
  s.h.runner.send(byTool.id, 'Only the export checks, leave the rest');
  await tick(2);
  const followUp = s.h.runner.ownerSaid(byTool.id, { seqs: [opening] });
  assert.equal(followUp?.said, 'Only the export checks, leave the rest', 'but what he then says there is, without the prompt before it');
  // Two of his read together share the room, so the later one is never the one cut off.
  const long = s.h.runner.create({ text: `Start the fix. ${'detail '.repeat(400)}`, cwd: s.misc, accountId: 'claude-3', permissionMode: 'full' }).thread;
  await tick(2);
  const longFirst = s.h.runner.threads.get(long.id)!.rec.lastMikeSeq!;
  s.h.adapter.sessions.filter((x) => x.opts.threadId === long.id).at(-1)!.init();
  s.h.runner.send(long.id, "Actually, don't start it");
  await tick(2);
  const both = s.h.runner.ownerSaid(long.id, { seqs: [longFirst] })!;
  assert.ok(both.said.endsWith("Actually, don't start it") && both.said.length < 1600 && both.from === longFirst, 'his last word survives the cut');
  assert.match(both.said, /^Start the fix\. detail .* … .*detail \nActually/s, 'and a long message keeps its end as well as its start');
  // A take-back still waiting in the thread's queue, or a Stop that kept his message back: what he said before doesn't stand.
  const longRec = s.h.runner.threads.get(long.id)!.rec;
  assert.equal(s.h.runner.ownerStands(long.id, longRec.lastMikeSeq!), true);
  longRec.queue.push({ turnId: 'later', text: 'No wait', images: [], byOwner: true });
  assert.equal(s.h.runner.ownerStands(long.id, longRec.lastMikeSeq!), false, 'a message of his waiting in the queue');
  assert.equal(s.h.runner.ownerSaid(long.id), undefined);
  longRec.queue.length = 0;
  longRec.interruptedMessages = [longRec.lastMikeSeq!];
  assert.equal(s.h.runner.ownerStands(long.id, longRec.lastMikeSeq!), false, 'a message stopped before its agent read it');
  delete longRec.interruptedMessages;
  assert.equal(s.h.runner.ownerStands(long.id, longRec.lastMikeSeq!), true);
  s.h.runner.threads.get(long.id)!.rt.turn!.interruptRequested = true;
  assert.equal(s.h.runner.ownerStands(long.id, longRec.lastMikeSeq!), false, 'Stop pressed, before it has landed');
  s.h.runner.threads.get(long.id)!.rt.turn!.interruptRequested = false;
  longRec.status = 'error';
  assert.equal(s.h.runner.ownerStands(long.id, longRec.lastMikeSeq!), false, 'a turn that failed started nothing');
  longRec.status = 'running';
  // Word of a tick isn't pushed out by ordinary notes from other threads.
  for (let i = 0; i < 6; i++) {
    const noisy = s.h.runner.create({ text: `Side job number ${i}`, cwd: s.misc, accountId: 'claude-3', permissionMode: 'full' }).thread;
    await tick(2);
    s.h.runner.deliverCrossThreadRelay({ senderId: noisy.id, receiverId: other.id, action: 'passive_note', summary: `Note ${i}.`, why: 'noise' });
  }
  assert.equal(otherRec.siblingNotes?.filter((n) => n.keep).length, 1, 'the tick note is still there');
  assert.equal(otherRec.siblingNotes?.filter((n) => !n.keep).length, 5);
  s.librarian.stop();

  // 4. Experiment off: nothing is asked and nothing can be ticked.
  const off = setupCrossThread({ enabled: false, asksShortlist: () => okJson(shortlistReply, 'haiku') });
  const a = off.h.runner.create({ text: 'Tandem export audit against the checklist', cwd: off.misc, accountId: 'claude-3', permissionMode: 'full' }).thread;
  await off.finish(a.id, 'Two bugs left open.');
  const b = off.h.runner.create({ text: 'Spare capacity ideas', cwd: off.misc, accountId: 'claude-3', permissionMode: 'full' }).thread;
  await off.finishAsking(b.id, `The [audit](thread:${a.id}) left two bugs.`, [{ question: 'Fix the two Tandem export bugs?' }]);
  off.h.runner.send(a.id, 'Fix both Tandem export bugs');
  await tick(2);
  off.h.clock.advance(ASKS_SETTLE_MS);
  await tick(8);
  assert.equal(off.asksShortlistCalls.length, 0);
  assert.equal(off.h.runner.openAsksFor(b.id), undefined);
  off.librarian.stop();
});

test('a card written while he was settling the same thing elsewhere is checked as its turn ends', async () => {
  let shortlistReply: unknown = { settled: [] };
  const s = setupCrossThread({
    enabled: true,
    asksShortlist: () => okJson(shortlistReply, 'haiku'),
    asksGate: () => okJson({ settled: true, why: 'He started that fix there first', summary: 'The Tandem export bugs are already being fixed there.' }, 'opus'),
  });
  const tandem = s.h.runner.create({ text: 'Tandem export audit against the checklist', cwd: s.misc, accountId: 'claude-3', permissionMode: 'full' }).thread;
  await s.finish(tandem.id, 'Two bugs left open.');
  const ideas = s.h.runner.create({ text: 'What should the spare capacity go on', cwd: s.misc, accountId: 'claude-3', permissionMode: 'full' }).thread;
  // While the ideas thread is still writing, he starts the fix in the audit thread.
  s.h.runner.send(tandem.id, 'Fix both of the export bugs you left open');
  await tick(2);
  s.h.clock.advance(ASKS_SETTLE_MS);
  await tick(8);
  assert.equal(s.asksShortlistCalls.length, 0, 'no card is waiting yet, so nothing is asked');

  shortlistReply = { settled: [{ thread: ideas.id.slice(0, 8), question: 1, why: 'Same fix', summary: 'Already being fixed.' }] };
  await s.finishAsking(ideas.id, `The [Tandem audit](thread:${tandem.id}) left two bugs open.`, [
    { question: 'Fix the two Tandem bugs the audit left open?', options: [{ label: 'Start it' }, { label: 'Skip' }] },
    { question: 'Anything else worth a look?' },
  ]);
  s.h.clock.advance(ASKS_SETTLE_MS);
  await tick(8);
  assert.equal(s.asksShortlistCalls.length, 1);
  assert.ok(s.asksShortlistCalls[0].prompt.includes('The user wrote: Fix both of the export bugs you left open'));
  assert.deepEqual(s.h.runner.threads.get(ideas.id)!.rec.needs?.resolved, [0]);
  assert.deepEqual(s.summaryOf(ideas.id).asks?.map((a) => Boolean(a.ticked)), [true, false]);
  s.librarian.stop();
});

test('asks settled elsewhere: two quick messages are judged together, and a pick taken back while a later ask is judged ticks nothing', async () => {
  let onGate: (() => void) | undefined;
  let gates = 0;
  let shortlistReply: unknown = { settled: [] };
  const s = setupCrossThread({
    enabled: true,
    asksShortlist: () => okJson(shortlistReply, 'haiku'),
    asksGate: () => {
      if (++gates === 2) onGate?.();
      return okJson({ settled: true, why: 'Same job, started there', summary: 'Started there.' }, 'opus');
    },
  });
  const tandem = s.h.runner.create({ text: 'Tandem export audit against the checklist', cwd: s.misc, accountId: 'claude-3', permissionMode: 'full' }).thread;
  await s.finish(tandem.id, 'Two bugs left open.');
  const ideas = s.h.runner.create({ text: 'What should the spare capacity go on', cwd: s.misc, accountId: 'claude-3', permissionMode: 'full' }).thread;
  await s.finishAsking(ideas.id, `The [Tandem audit](thread:${tandem.id}) left two bugs open.`, [{ question: 'Fix the Tandem fps saving bug?' }, { question: 'Fix the Tandem early export frame?' }]);
  s.h.clock.advance(ASKS_SETTLE_MS);
  await tick(8);
  const before = s.asksShortlistCalls.length;

  // Two messages inside the check's few seconds: both are read.
  shortlistReply = {
    settled: [
      { thread: `[${ideas.id.slice(0, 8).toUpperCase()}]`, question: 1, why: 'Same bug', summary: 'Being fixed.' },
      { thread: ideas.id.slice(0, 8), question: 2, why: 'Same bug', summary: 'Being fixed.' },
    ],
  };
  // While the second ask is with the strong model, he takes it back.
  onGate = () => s.h.runner.send(tandem.id, "Stop, don't fix either of them yet");
  s.h.runner.send(tandem.id, 'Fix the fps saving bug');
  await tick(2);
  s.h.clock.advance(1000);
  s.h.runner.send(tandem.id, 'And the early export frame too');
  await tick(2);
  s.h.clock.advance(ASKS_SETTLE_MS);
  await tick(12);
  assert.equal(s.asksShortlistCalls.length, before + 1, 'one check for the two messages');
  assert.match(s.asksShortlistCalls.at(-1)!.prompt, /The user wrote: Fix the fps saving bug And the early export frame too/);
  assert.equal(gates, 2, 'both asks reached the strong model');
  assert.equal(s.h.runner.threads.get(ideas.id)!.rec.needs?.resolved, undefined, 'neither is ticked once he has written again');
  assert.equal(s.h.runner.threads.get(ideas.id)!.rec.siblingNotes, undefined);
  s.librarian.stop();
});
