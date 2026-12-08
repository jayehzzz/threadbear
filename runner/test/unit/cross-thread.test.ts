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
import { FakeClock } from '../../src/clock.ts';
import { nullLogger } from '../../src/log.ts';
import type { GenerateParams, ModelResult } from '../../src/models/index.ts';
import {
  canRelayPair,
  formatRelatedThreadsLead,
  isEligibleSiblingRecord,
  normalizeSiblingTitle,
  parseGateVerdict,
  parseRelayProposals,
  PINGPONG_WINDOW_MS,
  rankSiblingThreads,
  RELAY_COOLDOWN_MS,
  relayPairKey,
  SIBLING_WINDOW_MS,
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
}) {
  const root = tmpDir();
  const misc = path.join(root, 'dev/misc');
  fs.mkdirSync(misc, { recursive: true });
  const home = tmpDir();
  const projects = new Projects({ home, clock: new FakeClock(), log: nullLogger, userHome: root });
  const shortlistCalls: GenerateParams[] = [];
  const gateCalls: GenerateParams[] = [];
  const models = {
    generate: async (p: GenerateParams): Promise<ModelResult<string>> => {
      if (p.system === KEYWORDS_SYSTEM) return okJson({});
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
  return { h, root, misc, projects, librarian, shortlistCalls, gateCalls, finish };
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
  await s.finish(target.id, 'Replied.');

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
