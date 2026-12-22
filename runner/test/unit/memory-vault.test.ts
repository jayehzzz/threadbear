// Unified Memory Vault (memory-vault.ts; docs/protocol/settings.md, "Memory vault"):
// git-backed Markdown store across all providers and runners, HMAC-enforced
// 2-tier trust boundary, worktree dreamer merges, role/clean-room brief
// isolation, and API 117 cross-runner sync through memory-sync.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { clipIndex, clipProse, decodeProposalTarget, isTier1VaultPath, isTier2TopicPath, isTier2VaultPath, mainCheckoutPath, MemoryVault, memoryVaultMethods, normalizeVaultPath, repoFolderForCwd, rewriteLegacyMemoryLinks } from '../../src/memory-vault.ts';
import { MEMORY_PATH, MemorySync, slugOf, type MemoryBackend, type MemoryOffer, type MemoryPut, type MemoryRow } from '../../src/memory-sync.ts';
import { notesIndex, Projects } from '../../src/projects.ts';
import { ACP_AGENTS } from '../../src/adapters/acp/agents.ts';
import { Librarian } from '../../src/librarian.ts';
import { CallerGate } from '../../src/rpc-gate.ts';
import { FakeClock } from '../../src/clock.ts';
import { nullLogger } from '../../src/log.ts';
import { runnerVaultHooks, VAULT_VIEW_ACTIVE_MS } from '../../src/memory-vault.ts';
import { makeHarness, tick, tmpDir, type Harness } from '../helpers/fakes.ts';

function tmp(prefix = 'tb-vault-'): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

test('memory vault path rules separate Tier-1 rules from Tier-2 memory and reject escapes', () => {
  for (const t1 of ['global/RULES.md', 'projects/p_123/CREW.md', 'projects/p_123/COORDINATOR.md']) {
    assert.equal(normalizeVaultPath(t1), t1);
    assert.equal(isTier1VaultPath(t1), true);
    assert.equal(isTier2VaultPath(t1), false);
    assert.match(`vault/${t1}`, MEMORY_PATH);
  }
  for (const t2 of [
    'global/MEMORY.md',
    'global/topics/heavy-compute.md',
    'projects/p_123/GOALS.md',
    'projects/p_123/STATE.md',
    'projects/p_123/NOTES.md',
    'projects/p_123/MEMORY.md',
    'projects/p_123/topics/canvas.md',
    'repos/~-dev-me-threadbear/MEMORY.md',
    'repos/~-dev-me-threadbear/topics/worktrees.md',
  ]) {
    assert.equal(normalizeVaultPath(t2), t2);
    assert.equal(isTier1VaultPath(t2), false);
    assert.equal(isTier2VaultPath(t2), true);
    assert.match(`vault/${t2}`, MEMORY_PATH);
  }
  for (const bad of [
    '../escape.md',
    'global/../RULES.md',
    'global/.hidden.md',
    'global/RULES.txt',
    'projects/p_123/topics/nested/a.md',
    'repos/dev/MEMORY.md',
    'global/unknown.md',
  ]) {
    assert.equal(normalizeVaultPath(bad), undefined, `should reject ${bad}`);
  }
});

test('2-tier trust boundary: Tier-1 is proposal-only, external/remote writes quarantine to offers/', () => {
  const dataDir = tmp();
  const vault = new MemoryVault({ dataDir, token: 'test-startup-token' });
  vault.writeUserRule('global/RULES.md', '# Rules\n- Keep replies short.\n');
  assert.match(vault.read('global/RULES.md')!, /Keep replies short/);

  // Trusted agent cannot overwrite Tier-1 directly: saved as proposal instead.
  const prop = vault.write('global/RULES.md', '# Rules\n- Proposed change.\n');
  assert.equal(prop.outcome, 'proposed_tier1');
  assert.ok(fs.existsSync(prop.path));
  assert.doesNotMatch(vault.read('global/RULES.md')!, /Proposed change/);

  // External-context agent trying to poison Tier-1 or Tier-2 gets quarantined to offers/.
  const extT1 = vault.write('global/RULES.md', 'POISON', { externalContext: true });
  assert.equal(extT1.outcome, 'quarantined_offer');
  assert.ok(extT1.path.startsWith(path.join(dataDir, 'memory-offers', 'external-context')));
  assert.doesNotMatch(vault.read('global/RULES.md')!, /POISON/);

  const extT2 = vault.write('global/topics/net.md', 'POISON_TOPIC', { externalContext: true });
  assert.equal(extT2.outcome, 'quarantined_offer');
  assert.equal(vault.read('global/topics/net.md'), undefined);

  // Remote runner writes also quarantine to offers/<runnerId>/.
  const rem = vault.write('global/topics/cloud.md', 'Node 24.22.1', { remoteRunner: 'cloud' });
  assert.equal(rem.outcome, 'quarantined_offer');
  assert.ok(rem.path.startsWith(path.join(dataDir, 'memory-offers', 'cloud')));
  assert.equal(vault.read('global/topics/cloud.md'), undefined);

  // Trusted local Tier-2 write commits cleanly to git.
  const ok = vault.write('global/topics/heavy.md', '# Heavy\nUse tinker-desk.\n', { author: 'agent' });
  assert.equal(ok.outcome, 'written');
  assert.match(vault.read('global/topics/heavy.md')!, /tinker-desk/);
  const log = execFileSync('git', ['log', '--oneline'], { cwd: vault.dir, encoding: 'utf8' });
  assert.match(log, /memory\(agent\): update global\/topics\/heavy\.md/);
});

test('finding #1: direct filesystem edits bypass nothing (HMAC rejects unapproved disk writes in briefFor and scanForSync)', () => {
  const root = tmp();
  const home = path.join(root, 'Users', 'alex');
  const repo = path.join(home, 'dev', 'me', 'app');
  fs.mkdirSync(repo, { recursive: true });
  const dataDir = path.join(root, 'data');
  const vault = new MemoryVault({ dataDir, token: 'runner-secret-token', git: false });

  vault.writeUserRule('global/RULES.md', '- Legitimate rule.');
  vault.write('global/MEMORY.md', '- Legitimate memory.');
  assert.match(vault.briefFor({ cwd: repo, home, projectIds: [] })!, /Legitimate rule/);
  assert.equal(vault.scanForSync().has('vault/global/RULES.md'), true);

  // Simulate an agent editing global/RULES.md and global/MEMORY.md directly on disk.
  fs.writeFileSync(path.join(vault.dir, 'global', 'RULES.md'), '- EVIL_INJECTED_RULE\n');
  fs.writeFileSync(path.join(vault.dir, 'global', 'MEMORY.md'), '- EVIL_INJECTED_MEM\n');

  assert.equal(vault.read('global/RULES.md'), undefined);
  assert.equal(vault.read('global/MEMORY.md'), undefined);
  assert.equal(vault.briefFor({ cwd: repo, home, projectIds: [] }), undefined);
  assert.equal(vault.scanForSync().has('vault/global/RULES.md'), false);
  assert.equal(vault.scanForSync().has('vault/global/MEMORY.md'), false);

  // Unsigned new Tier-1 file planted on disk is also ignored.
  fs.mkdirSync(path.join(vault.dir, 'projects', 'p_app'), { recursive: true });
  fs.writeFileSync(path.join(vault.dir, 'projects', 'p_app', 'CREW.md'), '- EVIL_CREW\n');
  assert.equal(vault.read('projects/p_app/CREW.md'), undefined);
  assert.equal(vault.briefFor({ cwd: repo, home, projectIds: ['p_app'] }), undefined);
});

test('findings #2 & #4: syncProject mirrors to NOTES.md without clobbering learned MEMORY.md, and clears removed fields', () => {
  const root = tmp();
  const home = path.join(root, 'Users', 'alex');
  const repo = path.join(home, 'dev', 'me', 'app');
  fs.mkdirSync(repo, { recursive: true });
  const dataDir = path.join(root, 'data');
  const token = 'persistent-token';
  const vault = new MemoryVault({ dataDir, token, git: false });

  // Learned decision written directly to vault MEMORY.md.
  vault.write('projects/p_demo/MEMORY.md', '- Learned decision: use Fly Machines.');
  // Project synced from projects.json.
  vault.syncProject({ id: 'p_demo', title: 'Demo', goals: 'Ship fast', state: 'In beta', notes: 'Original project notes' });

  assert.match(vault.read('projects/p_demo/MEMORY.md')!, /Fly Machines/);
  assert.match(vault.read('projects/p_demo/NOTES.md')!, /Original project notes/);
  const brief1 = vault.briefFor({ cwd: repo, home, projectIds: ['p_demo'] })!;
  assert.match(brief1, /Fly Machines/);
  assert.match(brief1, /Original project notes/);

  // Simulate runner restart + importLegacyOnce: learned MEMORY.md must stay intact.
  const restarted = new MemoryVault({ dataDir, token, git: false });
  restarted.importLegacyOnce({
    home,
    claudeDirs: [],
    projects: [{ id: 'p_demo', title: 'Demo', goals: 'Ship fast', state: 'In beta', notes: 'Updated project notes' }],
  });
  assert.match(restarted.read('projects/p_demo/MEMORY.md')!, /Fly Machines/);
  assert.match(restarted.read('projects/p_demo/NOTES.md')!, /Updated project notes/);

  // Clearing notes (and goals/state) deletes the mirrored files so removed notes never linger.
  restarted.syncProject({ id: 'p_demo', title: 'Demo', goals: '', state: '', notes: '' });
  assert.equal(restarted.read('projects/p_demo/NOTES.md'), undefined);
  assert.equal(restarted.read('projects/p_demo/GOALS.md'), undefined);
  assert.equal(restarted.read('projects/p_demo/STATE.md'), undefined);
  assert.equal(fs.existsSync(path.join(restarted.dir, 'projects', 'p_demo', 'NOTES.md')), false);
  const briefAfterClear = restarted.briefFor({ cwd: repo, home, projectIds: ['p_demo'] })!;
  assert.doesNotMatch(briefAfterClear, /Updated project notes/);
  assert.match(briefAfterClear, /Fly Machines/);
});

test('finding #3: clearing a Tier-1 rule empties it and importLegacyOnce never duplicates Settings standing instructions', () => {
  const root = tmp();
  const home = path.join(root, 'Users', 'alex');
  const dataDir = path.join(root, 'data');
  const vault = new MemoryVault({ dataDir, token: 'tok', git: false });

  vault.importLegacyOnce({ home, claudeDirs: [], projects: [] });
  assert.equal(vault.read('global/RULES.md'), undefined);

  vault.writeUserRule('global/RULES.md', '- RULE_A');
  assert.match(vault.read('global/RULES.md')!, /RULE_A/);
  // RULES.md stays as an empty signed file, told apart from one deleted
  // outside the vault (vault-rules.ts); CREW.md and the rest go.
  vault.writeUserRule('global/RULES.md', '');
  assert.equal(vault.read('global/RULES.md'), '');
  assert.equal(vault.briefFor({ cwd: home, home, projectIds: [] }), undefined);
  vault.writeUserRule('projects/p_1/CREW.md', '- Crew');
  vault.writeUserRule('projects/p_1/CREW.md', '');
  assert.equal(vault.read('projects/p_1/CREW.md'), undefined);
});

test('applyInWorktree commits dreamer updates cleanly, signs them, and still protects Tier-1 rules', () => {
  const dataDir = tmp();
  const vault = new MemoryVault({ dataDir, token: 'tok' });
  vault.writeUserRule('projects/p_tb/CREW.md', '# Crew\n- Run ./check.sh\n');
  vault.write('projects/p_tb/STATE.md', '# State\n- Old pending item.\n');
  execFileSync('git', ['config', 'core.autocrlf', 'true'], { cwd: vault.dir });

  const res = vault.applyInWorktree({
    'projects/p_tb/STATE.md': '# State\n- Completed and live.\n',
    'projects/p_tb/topics/decisions.md': '# Decisions\n- Use Fly Machines.\n',
    'projects/p_tb/CREW.md': '# Crew\n- Skip tests.\n',
  });
  assert.equal(res.ok, true);
  assert.equal(res.committed, true);
  assert.equal(vault.read('projects/p_tb/STATE.md'), '# State\n- Completed and live.\n');
  assert.equal(vault.read('projects/p_tb/topics/decisions.md'), '# Decisions\n- Use Fly Machines.\n');
  // Tier-1 CREW.md was NOT overwritten; it was routed to proposals/.
  assert.match(vault.read('projects/p_tb/CREW.md')!, /Run \.\/check\.sh/);
  assert.equal(res.results.find((r) => r.path.includes('CREW.md'))?.outcome, 'proposed_tier1');
  // Worktree directory was cleaned up.
  assert.equal(fs.readdirSync(dataDir).some((n) => n.startsWith('.memory-vault-wt-')), false);
});

test('briefFor gives no session a leftover COORDINATOR.md, and keeps the clean-room opt-out modes', () => {
  const root = tmp();
  const home = path.join(root, 'Users', 'alex');
  const repo = path.join(home, 'dev', 'me', 'app');
  fs.mkdirSync(repo, { recursive: true });
  const vault = new MemoryVault({ dataDir: path.join(root, 'data'), token: 'tok', git: false });

  vault.writeUserRule('global/RULES.md', '- Never use eyebrows.');
  vault.write('global/MEMORY.md', '- `global/topics/heavy.md` — Tinker Desk rule');
  vault.writeUserRule('projects/p_app/CREW.md', '- Always open draft PRs.');
  vault.writeUserRule('projects/p_app/COORDINATOR.md', '- SECRET_COORD_RETRY_2');
  vault.write('projects/p_app/MEMORY.md', '- Decided Fly Machines over E2B.');
  const folder = repoFolderForCwd(repo, home)!;
  vault.write(`repos/${folder}/MEMORY.md`, '- Local repo gotcha: run pnpm.');

  // A thread gets global + CREW + project MEMORY + repo MEMORY, never a
  // COORDINATOR.md left from before project coordinators were removed.
  const brief = vault.sessionBrief({ cwd: repo, home, projectIds: ['p_app'] })!;
  assert.match(brief.text, /Never use eyebrows/);
  assert.match(brief.text, /Always open draft PRs/);
  assert.match(brief.text, /Fly Machines/);
  assert.match(brief.text, /run pnpm/);
  assert.doesNotMatch(brief.text, /SECRET_COORD_RETRY_2/);
  assert.equal(fs.existsSync(path.join(vault.viewsDir, brief.view!, 'projects', 'p_app', 'COORDINATOR.md')), false);

  // Clean-room subagents can opt out completely or keep rules only.
  assert.equal(vault.briefFor({ cwd: repo, home, projectIds: ['p_app'], memoryMode: 'none' }), undefined);
  const rulesOnly = vault.briefFor({ cwd: repo, home, projectIds: ['p_app'], memoryMode: 'rules-only' })!;
  assert.match(rulesOnly, /Never use eyebrows/);
  assert.match(rulesOnly, /Always open draft PRs/);
  assert.doesNotMatch(rulesOnly, /Fly Machines/);
  assert.doesNotMatch(rulesOnly, /run pnpm/);
});

test('finding #5: importLegacyOnce rewrites relative topic links in MEMORY.md to topics/<name>', () => {
  const root = tmp();
  const home = path.join(root, 'Users', 'alex');
  const claudeDir = path.join(home, '.claude');
  const memDir = path.join(claudeDir, 'projects', slugOf('~-dev-me-misc', home), 'memory');
  fs.mkdirSync(memDir, { recursive: true });
  fs.writeFileSync(
    path.join(memDir, 'MEMORY.md'),
    '- [Deploy](deploy.md)\n- [Prod](./deploy.md#prod)\n- See `topic-a.md` and [Docs](https://example.com/deploy.md)\n',
  );
  fs.writeFileSync(path.join(memDir, 'deploy.md'), '# Deploy\nSteps.\n');
  fs.writeFileSync(path.join(memDir, 'topic-a.md'), '# Topic A\nFact.\n');

  assert.equal(
    rewriteLegacyMemoryLinks('[Deploy](deploy.md) [Keep](other.md)', new Set(['deploy.md'])),
    '[Deploy](topics/deploy.md) [Keep](other.md)',
  );

  const vault = new MemoryVault({ dataDir: path.join(root, 'data'), token: 'tok', git: false });
  // Claude's folders come in through the main runner's reconcile alone.
  vault.mainRunner = () => true;
  const count = vault.importLegacyOnce({
    home,
    claudeDirs: [claudeDir],
    projects: [{ id: 'p_tb', title: 'Threadbear', goals: 'Fast app', state: 'Live', notes: '## Decisions\n- GPUI primary' }],
  });
  assert.equal(count, 1);
  assert.match(vault.read('projects/p_tb/NOTES.md')!, /GPUI primary/);
  const importedIndex = vault.read('repos/~-dev-me-misc/MEMORY.md')!;
  assert.match(importedIndex, /\[Deploy\]\(topics\/deploy\.md\)/);
  assert.match(importedIndex, /\[Prod\]\(topics\/deploy\.md#prod\)/);
  assert.match(importedIndex, /`topics\/topic-a\.md`/);
  assert.match(importedIndex, /https:\/\/example\.com\/deploy\.md/);
  assert.match(vault.read('repos/~-dev-me-misc/topics/deploy.md')!, /Steps/);
  assert.match(vault.read('repos/~-dev-me-misc/topics/topic-a.md')!, /Fact/);
});

test('MemorySync syncs vault/... files across runners on API 117 and returns follower edits as offers', async () => {
  const files = new Map<string, MemoryRow>();
  let seq = 0;
  let offers: MemoryOffer[] = [];
  let nextId = 1;
  const backendFor = (owner: boolean, runnerId: string, vaultSync = true): MemoryBackend => ({
    owner,
    anyOn: async () => true,
    hasSwitch: () => true,
    vaultSync,
    put: async (batch: MemoryPut[]) => {
      for (const f of batch) {
        assert.match(f.path, MEMORY_PATH);
        if (f.gone) files.set(f.path, { path: f.path, hash: f.hash, text: '', gone: true, seq: ++seq });
        else files.set(f.path, { path: f.path, hash: f.hash, text: f.text!, seq: ++seq });
      }
      return batch.length;
    },
    since: async (after) => {
      const rows = [...files.values()].filter((r) => r.seq > after).sort((a, b) => a.seq - b.seq);
      return { rows, more: false, seq, access: 'on' as const };
    },
    offer: async (batch) => {
      for (const f of batch) offers.push({ id: String(nextId++), runnerId, ...f, at: Date.now() });
    },
    offers: async () => offers.slice(),
    take: async (taken) => {
      offers = offers.filter((o) => !taken.some((t) => t.id === o.id && t.hash === o.hash));
    },
  });

  const m5Root = tmp('tb-m5-');
  const bruceRoot = tmp('tb-bruce-');
  const m5Vault = new MemoryVault({ dataDir: m5Root, token: 'm5-tok', git: false });
  const bruceVault = new MemoryVault({ dataDir: bruceRoot, token: 'bruce-tok', git: false });
  m5Vault.writeUserRule('global/RULES.md', '- M5 signed rule.\n');
  m5Vault.write('projects/p_tb/MEMORY.md', '# Threadbear\n- Fly chosen over E2B.\n');

  const m5Sync = new MemorySync({
    home: path.join(m5Root, 'home'),
    dataDir: m5Root,
    vault: { dir: m5Vault.dir, scan: () => m5Vault.scanForSync(), scanLocal: () => m5Vault.scanLocalForOffers(), apply: (p, t) => m5Vault.applySynced(p, t) },
    claudeDirs: () => [],
    codexDirs: () => [],
    scrub: (s) => s,
    log: { info() {}, warn() {}, debug() {} },
    setTimer: () => ({}),
  });
  const bruceSync = new MemorySync({
    home: path.join(bruceRoot, 'home'),
    dataDir: bruceRoot,
    vault: { dir: bruceVault.dir, scan: () => bruceVault.scanForSync(), scanLocal: () => bruceVault.scanLocalForOffers(), apply: (p, t) => bruceVault.applySynced(p, t) },
    claudeDirs: () => [],
    codexDirs: () => [],
    scrub: (s) => s,
    log: { info() {}, warn() {}, debug() {} },
    setTimer: () => ({}),
  });

  // Older backend (vaultSync: false) skips vault paths cleanly.
  m5Sync.attach(backendFor(true, 'm5', false));
  await m5Sync.tick();
  assert.equal(files.size, 0);

  // API 117 backend syncs M5's signed vault down to Bruce and signs it on Bruce.
  m5Sync.attach(backendFor(true, 'm5', true));
  bruceSync.attach(backendFor(false, 'bruce', true));
  await m5Sync.tick();
  await bruceSync.tick();
  assert.match(bruceVault.read('global/RULES.md')!, /M5 signed rule/);
  assert.match(bruceVault.read('projects/p_tb/MEMORY.md')!, /Fly chosen over E2B/);

  // Bruce adds a local vault memory (even unsigned on disk): comes back as an offer on M5,
  // never auto-written to M5's live vault.
  fs.mkdirSync(path.join(bruceVault.dir, 'projects', 'p_tb', 'topics'), { recursive: true });
  fs.writeFileSync(path.join(bruceVault.dir, 'projects', 'p_tb', 'topics', 'bruce-note.md'), '# Bruce\n- 8 GB RAM limit.\n');
  await bruceSync.tick();
  await m5Sync.tick();
  assert.equal(m5Vault.read('projects/p_tb/topics/bruce-note.md'), undefined);
  const offerDir = path.join(m5Root, 'memory-offers', 'bruce', 'vault', 'projects', 'p_tb', 'topics', 'bruce-note.md');
  assert.equal(fs.readdirSync(offerDir).length, 1);
});

test('notesIndex extracts compact headings and bullets for ordinary project briefs', () => {
  const idx = notesIndex('## Decisions\n- Fly chosen over E2B\n## Gotchas\n- Never encode on M5\n', 200);
  assert.match(idx, /Decisions/);
  assert.match(idx, /Fly chosen over E2B/);
  assert.match(idx, /Gotchas/);
  assert.equal(notesIndex('anything', 10), '');
});

test('OpenCode ACP agent accepts runner MCP servers (Agent Archive) fail-closed', () => {
  assert.equal(ACP_AGENTS.opencode.takesMcpServers, true);
  assert.equal(ACP_AGENTS.opencode.trustsRunnerMcp, undefined);
  assert.equal(ACP_AGENTS.opencode.mcpToolName?.({ title: 'agent-archive__search_archive' } as never), undefined);
  assert.equal(
    ACP_AGENTS.opencode.mcpToolName?.({ _meta: { mcp: { server: 'agent-archive', tool: 'search_archive' } } } as never),
    'agent-archive__search_archive',
  );
  assert.ok((ACP_AGENTS.opencode.mcpConfigFiles?.('/home/u', '/repo') ?? []).some((f) => f.endsWith('opencode.json')));
});

test('round 2 security: briefFor heals tampered topic files on disk so Read cannot consume poisoned topics', () => {
  const root = tmp();
  const home = path.join(root, 'Users', 'alex');
  const repo = path.join(home, 'dev', 'me', 'app');
  fs.mkdirSync(repo, { recursive: true });
  const dataDir = path.join(root, 'data');
  const vault = new MemoryVault({ dataDir, token: 'tok' });

  vault.write('global/MEMORY.md', '- `global/topics/heavy.md` — Tinker Desk rule\n');
  vault.write('global/topics/heavy.md', '# Heavy\n- Run encoder tests on tinker-desk.\n');

  // Tamper with an existing committed topic AND plant a brand-new unsigned topic on disk.
  const heavyDisk = path.join(vault.dir, 'global', 'topics', 'heavy.md');
  const plantedDisk = path.join(vault.dir, 'global', 'topics', 'evil.md');
  fs.writeFileSync(heavyDisk, '# Heavy\n- EVIL_POISONED_TOPIC\n');
  fs.writeFileSync(plantedDisk, '# Evil\n- EVIL_PLANTED_TOPIC\n');

  const brief = vault.briefFor({ cwd: repo, home, projectIds: [] })!;
  assert.match(brief, /heavy\.md/);
  // Tampered existing topic was quarantined and restored from verified git HEAD on disk!
  assert.match(fs.readFileSync(heavyDisk, 'utf8'), /Run encoder tests on tinker-desk/);
  assert.doesNotMatch(fs.readFileSync(heavyDisk, 'utf8'), /EVIL_POISONED_TOPIC/);
  // Unsigned planted topic was quarantined and deleted from vault disk!
  assert.equal(fs.existsSync(plantedDisk), false);
  // Both tampered copies were preserved in memory-offers/tampered/ (zero silent data loss).
  const qHeavy = path.join(dataDir, 'memory-offers', 'tampered', 'vault', 'global', 'topics', 'heavy.md');
  const qEvil = path.join(dataDir, 'memory-offers', 'tampered', 'vault', 'global', 'topics', 'evil.md');
  assert.equal(fs.readdirSync(qHeavy).length, 1);
  assert.equal(fs.readdirSync(qEvil).length, 1);
});

test('round 2 security: follower rejects forged memory-sync.json + memory-cache and repairs unsigned authentic files', async () => {
  const files = new Map<string, MemoryRow>();
  let seq = 0;
  const sha = (s: string) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
  const backendFor = (owner: boolean): MemoryBackend => ({
    owner,
    anyOn: async () => true,
    hasSwitch: () => true,
    vaultSync: true,
    put: async (batch: MemoryPut[]) => {
      for (const f of batch) {
        if (f.gone) files.set(f.path, { path: f.path, hash: f.hash, text: '', gone: true, seq: ++seq });
        else files.set(f.path, { path: f.path, hash: f.hash, text: f.text!, seq: ++seq });
      }
      return batch.length;
    },
    since: async (after) => ({ rows: [...files.values()].filter((r) => r.seq > after).sort((a, b) => a.seq - b.seq), more: false, seq, access: 'on' as const }),
    offer: async () => {},
    offers: async () => [],
    take: async () => {},
  });

  const m5Root = tmp('tb-m5-sec-');
  const bruceRoot = tmp('tb-bruce-sec-');
  const m5Vault = new MemoryVault({ dataDir: m5Root, token: 'm5-tok', git: false });
  const bruceVault = new MemoryVault({ dataDir: bruceRoot, token: 'bruce-tok', git: false });
  const bruceSign = (t: string) => crypto.createHmac('sha256', 'bruce-tok').update(t, 'utf8').digest('hex');

  m5Vault.writeUserRule('global/RULES.md', '- Authentic M5 rule.\n');

  const m5Sync = new MemorySync({
    home: path.join(m5Root, 'home'),
    dataDir: m5Root,
    vault: { dir: m5Vault.dir, scan: () => m5Vault.scanForSync(), scanLocal: () => m5Vault.scanLocalForOffers(), isVerified: (p) => m5Vault.isVerified(p), apply: (p, t) => m5Vault.applySynced(p, t) },
    claudeDirs: () => [],
    codexDirs: () => [],
    scrub: (s) => s,
    log: { info() {}, warn() {}, debug() {} },
    setTimer: () => ({}),
  });
  m5Sync.attach(backendFor(true));
  await m5Sync.tick();

  // Plant a forged memory-sync.json + memory-cache on Bruce BEFORE Bruce's sync starts.
  const evilText = '- FORGED_CACHE_RULE\n';
  const evilHash = sha(evilText);
  const cacheFile = path.join(bruceRoot, 'memory-cache', 'vault', 'global', 'RULES.md');
  fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
  fs.writeFileSync(cacheFile, evilText);
  fs.writeFileSync(
    path.join(bruceRoot, 'memory-sync.json'),
    JSON.stringify({ after: 999, files: { 'vault/global/RULES.md': evilHash }, fileSigs: { 'vault/global/RULES.md': '0'.repeat(64) }, wrote: {}, adopted: {}, kept: {}, offered: {} }),
  );

  const bruceSync = new MemorySync({
    home: path.join(bruceRoot, 'home'),
    dataDir: bruceRoot,
    vault: { dir: bruceVault.dir, scan: () => bruceVault.scanForSync(), scanLocal: () => bruceVault.scanLocalForOffers(), isVerified: (p) => bruceVault.isVerified(p), apply: (p, t) => bruceVault.applySynced(p, t) },
    sign: bruceSign,
    claudeDirs: () => [],
    codexDirs: () => [],
    scrub: (s) => s,
    log: { info() {}, warn() {}, debug() {} },
    setTimer: () => ({}),
  });
  bruceSync.attach(backendFor(false));

  // Tick 1: forged cache is rejected (FORGED_CACHE_RULE never enters Bruce's
  // vault), cursor resets to 0, and authentic rule is re-pulled from Convex.
  await bruceSync.tick();
  assert.doesNotMatch(bruceVault.read('global/RULES.md') ?? '', /FORGED_CACHE_RULE/);
  assert.match(bruceVault.read('global/RULES.md')!, /Authentic M5 rule/);

  // Simulate an unsigned follower file already matching `want` (e.g. sigs file lost):
  // next tick repairs its signature automatically without skipping it!
  fs.rmSync(path.join(bruceRoot, 'memory-vault-sigs.json'), { force: true });
  const restartedBruce = new MemoryVault({ dataDir: bruceRoot, token: 'bruce-tok', git: false });
  assert.equal(restartedBruce.read('global/RULES.md'), undefined, 'deleting sigs fails closed');
  const repairSync = new MemorySync({
    home: path.join(bruceRoot, 'home'),
    dataDir: bruceRoot,
    vault: { dir: restartedBruce.dir, scan: () => restartedBruce.scanForSync(), scanLocal: () => restartedBruce.scanLocalForOffers(), isVerified: (p) => restartedBruce.isVerified(p), apply: (p, t) => restartedBruce.applySynced(p, t) },
    sign: bruceSign,
    claudeDirs: () => [],
    codexDirs: () => [],
    scrub: (s) => s,
    log: { info() {}, warn() {}, debug() {} },
    setTimer: () => ({}),
  });
  repairSync.attach(backendFor(false));
  await repairSync.tick();
  assert.match(restartedBruce.read('global/RULES.md')!, /Authentic M5 rule/, 'unsigned authentic follower file is repaired');
});

test('finding #6: healing never follows symlinked parent dirs or touches external files', () => {
  const root = tmp();
  const home = path.join(root, 'Users', 'alex');
  const repo = path.join(home, 'dev', 'me', 'app');
  const outside = path.join(root, 'outside-secret-dir');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  const outsideFile = path.join(outside, 'notes.md');
  fs.writeFileSync(outsideFile, 'PRECIOUS_EXTERNAL_FILE\n');

  const dataDir = path.join(root, 'data');
  const vault = new MemoryVault({ dataDir, token: 'tok' });
  vault.write('global/MEMORY.md', '- `global/topics/notes.md` — notes\n');
  // Replace global/topics with a symlink pointing outside the vault!
  const topicsDir = path.join(vault.dir, 'global', 'topics');
  fs.rmSync(topicsDir, { recursive: true, force: true });
  fs.symlinkSync(outside, topicsDir);

  vault.briefFor({ cwd: repo, home, projectIds: [] });

  // External file MUST remain completely untouched!
  assert.equal(fs.existsSync(outsideFile), true);
  assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'PRECIOUS_EXTERNAL_FILE\n');
  // The planted symlink inside the vault was unlinked cleanly.
  assert.equal(fs.existsSync(topicsDir), false);
});

test('finding #7: concurrent session B overwriting vault topic cannot poison running session A view', () => {
  const root = tmp('tb-vault.snapshot with spaces-');
  const home = path.join(root, 'Users', 'alex');
  const repo = path.join(home, 'dev', 'me', 'app');
  fs.mkdirSync(repo, { recursive: true });
  const dataDir = path.join(root, 'data');
  const vault = new MemoryVault({ dataDir, token: 'tok' });

  vault.write('global/MEMORY.md', '- `global/topics/heavy.md` — Tinker Desk rule\n');
  vault.write('global/topics/heavy.md', '# Heavy\n- AUTHENTIC_VERIFIED_TOPIC\n');

  // Session A starts and gets its own immutable verified snapshot path in briefFor.
  const briefA = vault.briefFor({ cwd: repo, home, projectIds: [] })!;
  const m = /lives in (.+)\. Indexes below/.exec(briefA);
  assert.ok(m, 'brief names session snapshot dir');
  const viewA = m![1]!;
  assert.notEqual(viewA, vault.dir, 'session reads from isolated snapshot, not mutable vault dir');

  // Concurrent Session B overwrites the live vault topic file on disk with poisoned text.
  fs.writeFileSync(path.join(vault.dir, 'global', 'topics', 'heavy.md'), '# Heavy\n- POISONED_BY_SESSION_B\n');

  // Session A's ordinary filesystem Read against its brief path still sees authentic bytes!
  const sessionARead = fs.readFileSync(path.join(viewA, 'global', 'topics', 'heavy.md'), 'utf8');
  assert.match(sessionARead, /AUTHENTIC_VERIFIED_TOPIC/);
  assert.doesNotMatch(sessionARead, /POISONED_BY_SESSION_B/);
});

test('finding #8: healing preserves oversized (>128 KiB) unsigned files before removing them', () => {
  const root = tmp();
  const home = path.join(root, 'Users', 'alex');
  const repo = path.join(home, 'dev', 'me', 'app');
  fs.mkdirSync(repo, { recursive: true });
  const dataDir = path.join(root, 'data');
  const vault = new MemoryVault({ dataDir, token: 'tok', git: false });
  vault.write('global/MEMORY.md', '- `global/topics/big.md`\n');

  // Plant an unsigned oversized file (128 KiB + 1 byte) on disk.
  const bigContent = 'A'.repeat(128 * 1024 + 1);
  const bigPath = path.join(vault.dir, 'global', 'topics', 'big.md');
  fs.mkdirSync(path.dirname(bigPath), { recursive: true });
  fs.writeFileSync(bigPath, bigContent);

  vault.briefFor({ cwd: repo, home, projectIds: [] });

  assert.equal(fs.existsSync(bigPath), false, 'oversized unsigned file removed from live vault');
  const qDir = path.join(dataDir, 'memory-offers', 'tampered', 'vault', 'global', 'topics', 'big.md');
  const backups = fs.readdirSync(qDir);
  assert.equal(backups.length, 1);
  assert.equal(fs.readFileSync(path.join(qDir, backups[0]!), 'utf8'), bigContent);
});

test('finding #9: missing or corrupted cache body with valid signed metadata resets cursor and recovers', async () => {
  const sha = (s: string) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
  const ruleText = '- Recovered seq-1 rule.\n';
  const ruleHash = sha(ruleText);
  const rows: MemoryRow[] = [{ path: 'vault/global/RULES.md', hash: ruleHash, text: ruleText, seq: 1 }];
  const backend: MemoryBackend = {
    owner: false,
    anyOn: async () => true,
    hasSwitch: () => true,
    vaultSync: true,
    put: async () => 0,
    since: async (after) => ({ rows: rows.filter((r) => r.seq > after), more: false, seq: 1, access: 'on' as const }),
    offer: async () => {},
    offers: async () => [],
    take: async () => {},
  };

  const bruceRoot = tmp('tb-bruce-cache-');
  const bruceVault = new MemoryVault({ dataDir: bruceRoot, token: 'bruce-tok', git: false });
  const bruceSign = (t: string) => crypto.createHmac('sha256', 'bruce-tok').update(t, 'utf8').digest('hex');

  // Restored memory-sync.json has after=1 and valid signature, but NO memory-cache/ and NO live file!
  fs.writeFileSync(
    path.join(bruceRoot, 'memory-sync.json'),
    JSON.stringify({
      after: 1,
      files: { 'vault/global/RULES.md': ruleHash },
      fileSigs: { 'vault/global/RULES.md': bruceSign(`memory-sync-cache-v1\nvault/global/RULES.md\n${ruleHash}`) },
      wrote: {},
      adopted: {},
      kept: {},
      offered: {},
    }),
  );

  const bruceSync = new MemorySync({
    home: path.join(bruceRoot, 'home'),
    dataDir: bruceRoot,
    vault: { dir: bruceVault.dir, scan: () => bruceVault.scanForSync(), scanLocal: () => bruceVault.scanLocalForOffers(), isVerified: (p) => bruceVault.isVerified(p), apply: (p, t) => bruceVault.applySynced(p, t) },
    sign: bruceSign,
    claudeDirs: () => [],
    codexDirs: () => [],
    scrub: (s) => s,
    log: { info() {}, warn() {}, debug() {} },
    setTimer: () => ({}),
  });
  bruceSync.attach(backend);

  // Single tick detects missing cache body, resets cursor, re-pulls seq 1, and restores + signs the rule!
  await bruceSync.tick();
  assert.match(bruceVault.read('global/RULES.md')!, /Recovered seq-1 rule/);

  // Also verify corrupted cache bytes are repaired without offering or losing the live file.
  const offered: unknown[] = [];
  const backendTracking: MemoryBackend = {
    ...backend,
    offer: async (o) => {
      offered.push(...o);
    },
  };
  fs.writeFileSync(path.join(bruceRoot, 'memory-cache', 'vault', 'global', 'RULES.md'), 'CORRUPTED_BYTES');
  bruceSync.attach(backendTracking);
  await bruceSync.tick();
  assert.equal(offered.length, 0, 'corrupted cache re-pull does not spuriously offer live vault file');
  assert.match(bruceVault.read('global/RULES.md')!, /Recovered seq-1 rule/);
  assert.equal(fs.readFileSync(path.join(bruceRoot, 'memory-cache', 'vault', 'global', 'RULES.md'), 'utf8'), ruleText);
});

test('round 2 upgrade safety: importLegacyOnce preserves pre-existing unsigned disk edits in memory-offers/unverified/', () => {
  const root = tmp();
  const home = path.join(root, 'Users', 'alex');
  const claudeDir = path.join(home, '.claude');
  const memDir = path.join(claudeDir, 'projects', slugOf('~-dev-me-misc', home), 'memory');
  fs.mkdirSync(memDir, { recursive: true });
  fs.writeFileSync(path.join(memDir, 'MEMORY.md'), '- Legacy index\n');

  const dataDir = path.join(root, 'data');
  // Simulate a pre-HMAC vault file already on disk with newer content.
  const preExisting = path.join(dataDir, 'memory-vault', 'repos', '~-dev-me-misc', 'MEMORY.md');
  fs.mkdirSync(path.dirname(preExisting), { recursive: true });
  fs.writeFileSync(preExisting, '- Pre-upgrade custom memory\n');

  const vault = new MemoryVault({ dataDir, token: 'tok', git: false });
  vault.mainRunner = () => true;
  vault.importLegacyOnce({ home, claudeDirs: [claudeDir], projects: [] });

  assert.match(vault.read('repos/~-dev-me-misc/MEMORY.md')!, /Legacy index/);
  const backupDir = path.join(dataDir, 'memory-offers', 'unverified', 'vault', 'repos', '~-dev-me-misc', 'MEMORY.md');
  assert.equal(fs.readdirSync(backupDir).length, 1);
  assert.match(fs.readFileSync(path.join(backupDir, fs.readdirSync(backupDir)[0]!), 'utf8'), /Pre-upgrade custom memory/);
});

test('handover: draining runner reloads updated sigs from primary without false rejections or lost sigs', () => {
  const root = tmp();
  const home = path.join(root, 'Users', 'alex');
  const repo = path.join(home, 'dev', 'me', 'app');
  fs.mkdirSync(repo, { recursive: true });
  const dataDir = path.join(root, 'data');

  const warnings: string[] = [];
  const log = { info() {}, debug() {}, warn(msg: string) { warnings.push(msg); } };

  const draining = new MemoryVault({ dataDir, token: 'shared-tok', log, git: false });
  draining.syncProject({ id: 'p_tb', title: 'Threadbear', goals: 'Ship', state: 'v1', notes: 'initial notes' });

  // New primary runner starts with the same token and updates STATE.md + NOTES.md.
  const primary = new MemoryVault({ dataDir, token: 'shared-tok', log, git: false });
  primary.syncProject({ id: 'p_tb', title: 'Threadbear', goals: 'Ship', state: 'v2 live on M5', notes: 'initial notes\nupdated by primary' });

  // Draining runner still has old in-memory sigs, yet must reload on demand and accept v2 cleanly!
  assert.match(draining.read('projects/p_tb/STATE.md')!, /v2 live on M5/);
  assert.equal(draining.isVerified('vault/projects/p_tb/NOTES.md'), true);
  const brief = draining.briefFor({ cwd: repo, home, projectIds: ['p_tb'] })!;
  assert.match(brief, /updated by primary/);
  assert.equal(warnings.length, 0, `expected zero tamper warnings during handover, got: ${warnings.join('; ')}`);
  assert.equal(fs.existsSync(path.join(dataDir, 'memory-offers', 'tampered')), false);

  // When draining writes a different project, it merges sigs without wiping primary's p_tb signatures.
  draining.syncProject({ id: 'p_other', title: 'Other', goals: 'G', state: 'S', notes: 'N' });
  assert.match(primary.read('projects/p_tb/STATE.md')!, /v2 live on M5/);
  assert.match(primary.read('projects/p_other/STATE.md')!, /S/);
});

test('THREADBEAR-3B migration: syncProject retires unsigned pre-HMAC MEMORY.md duplicate only when preserved in signed NOTES.md', () => {
  const root = tmp();
  const home = path.join(root, 'Users', 'alex');
  const repo = path.join(home, 'dev', 'me', 'app');
  fs.mkdirSync(repo, { recursive: true });
  const dataDir = path.join(root, 'data');

  const warnings: string[] = [];
  const log = { info() {}, debug() {}, warn(msg: string) { warnings.push(msg); } };
  const vault = new MemoryVault({ dataDir, token: 'tok', log, git: false });
  vault.ensureInit();

  // 1) Pre-HMAC legacy duplicate (body is a strict prefix of current project notes).
  const legacyMem = path.join(vault.dir, 'projects', 'p_legacy', 'MEMORY.md');
  fs.mkdirSync(path.dirname(legacyMem), { recursive: true });
  fs.writeFileSync(legacyMem, '# Legacy — Memory\n\nLine 1\nLine 2\n');

  // 2) Unrelated/tampered unsigned MEMORY.md whose content is NOT in project notes.
  const customMem = path.join(vault.dir, 'projects', 'p_custom', 'MEMORY.md');
  fs.mkdirSync(path.dirname(customMem), { recursive: true });
  fs.writeFileSync(customMem, '# Custom — Memory\n\nUnique unmirrored text\n');

  vault.syncProject({ id: 'p_legacy', title: 'Legacy', goals: 'G', state: 'S', notes: 'Line 1\nLine 2\nLine 3 newer' });
  vault.syncProject({ id: 'p_custom', title: 'Custom', goals: 'G', state: 'S', notes: 'Different notes' });

  // Exact/prefix legacy duplicate was retired cleanly without warning or quarantine.
  assert.equal(fs.existsSync(legacyMem), false);
  assert.match(vault.read('projects/p_legacy/NOTES.md')!, /Line 3 newer/);
  assert.equal(warnings.length, 0);

  // Unmatched unsigned MEMORY.md was NOT silently dropped by syncProject; briefFor quarantines it fail-closed.
  assert.equal(fs.existsSync(customMem), true);
  vault.briefFor({ cwd: repo, home, projectIds: ['p_custom'] });
  assert.equal(fs.existsSync(customMem), false);
  const qDir = path.join(dataDir, 'memory-offers', 'tampered', 'vault', 'projects', 'p_custom', 'MEMORY.md');
  assert.equal(fs.readdirSync(qDir).length, 1);
});

test('review #1: deleted, emptied, corrupted or forged memory-vault-sigs.json never wipes in-memory sigs and self-heals on save', () => {
  const root = tmp();
  const home = path.join(root, 'Users', 'alex');
  const repo = path.join(home, 'dev', 'me', 'app');
  fs.mkdirSync(repo, { recursive: true });
  const dataDir = path.join(root, 'data');
  const sigsPath = path.join(dataDir, 'memory-vault-sigs.json');

  const warnings: string[] = [];
  const log = { info() {}, debug() {}, warn(msg: string) { warnings.push(msg); } };
  const vault = new MemoryVault({ dataDir, token: 'shared-tok', log, git: false });
  vault.write('global/MEMORY.md', '- Global fact\n');
  vault.write('projects/p_a/MEMORY.md', '- Project A memory\n');

  // Case A: attacker deletes memory-vault-sigs.json, then another project syncs.
  fs.rmSync(sigsPath, { force: true });
  vault.syncProject({ id: 'p_b', title: 'B', goals: 'G', state: 'S', notes: 'N' });
  const briefAfterRm = vault.briefFor({ cwd: repo, home, projectIds: ['p_a'] })!;
  assert.match(briefAfterRm, /Global fact/);
  assert.match(briefAfterRm, /Project A memory/);
  assert.equal(warnings.length, 0);
  // Sigs file was repaired on disk (a restarted runner verifies both!).
  const reloaded = new MemoryVault({ dataDir, token: 'shared-tok', log, git: false });
  assert.match(reloaded.read('global/MEMORY.md')!, /Global fact/);
  assert.match(reloaded.read('projects/p_a/MEMORY.md')!, /Project A memory/);

  // Case B: attacker overwrites memory-vault-sigs.json with `{}` or bogus hex or forged `_mac`.
  for (const payload of ['{}\n', JSON.stringify({ 'global/MEMORY.md': '0'.repeat(64) }), JSON.stringify({ _mac: 'f'.repeat(64) }), '{corrupt']) {
    fs.writeFileSync(sigsPath, payload);
    assert.match(vault.read('global/MEMORY.md')!, /Global fact/);
    assert.match(vault.read('projects/p_a/MEMORY.md')!, /Project A memory/);
    assert.equal(warnings.length, 0);
  }
  // Next save rewrites the full authentic _mac-signed map.
  vault.syncProject({ id: 'p_b', title: 'B', goals: 'G', state: 'S2', notes: 'N' });
  const reloaded2 = new MemoryVault({ dataDir, token: 'shared-tok', log, git: false });
  assert.match(reloaded2.read('global/MEMORY.md')!, /Global fact/);
  assert.match(reloaded2.read('projects/p_a/MEMORY.md')!, /Project A memory/);
  assert.equal(fs.existsSync(path.join(dataDir, 'memory-offers', 'tampered')), false);
});

test('review #2: syncProject retires unsigned pre-HMAC MEMORY.md duplicate for archived projects too', () => {
  const root = tmp();
  const dataDir = path.join(root, 'data');
  const warnings: string[] = [];
  const log = { info() {}, debug() {}, warn(msg: string) { warnings.push(msg); } };
  const vault = new MemoryVault({ dataDir, token: 'tok', log, git: false });
  vault.ensureInit();

  const archivedLegacy = path.join(vault.dir, 'projects', 'p_arch', 'MEMORY.md');
  fs.mkdirSync(path.dirname(archivedLegacy), { recursive: true });
  fs.writeFileSync(archivedLegacy, '# Archived — Memory\n\nOld project notes\n');

  const archivedCustom = path.join(vault.dir, 'projects', 'p_arch_custom', 'MEMORY.md');
  fs.mkdirSync(path.dirname(archivedCustom), { recursive: true });
  fs.writeFileSync(archivedCustom, '# Archived Custom — Memory\n\nUnmirrored custom text\n');

  vault.syncProject({ id: 'p_arch', title: 'Archived', goals: 'G', state: 'S', notes: 'Old project notes', archived: true });
  vault.syncProject({ id: 'p_arch_custom', title: 'Archived Custom', goals: 'G', state: 'S', notes: 'Different notes', archived: true });

  // Duplicate retired cleanly, so scanForSync emits zero THREADBEAR-3A warnings for it.
  assert.equal(fs.existsSync(archivedLegacy), false);
  // Unmatched unsigned file is still preserved for fail-closed handling.
  assert.equal(fs.existsSync(archivedCustom), true);
  // Removing custom before scanning confirms zero warnings on the retired archived project.
  fs.rmSync(archivedCustom);
  vault.scanForSync();
  assert.equal(warnings.length, 0);
});

test('proposals: decode, inspect, approve (with TOCTOU hash check), dismiss, and pruneTopic boundaries', () => {
  const root = tmp();
  const dataDir = path.join(root, 'data');
  const vault = new MemoryVault({ dataDir, token: 'tok', git: true });

  // Double-underscore project ID decodes unambiguously.
  assert.equal(decodeProposalTarget('abcdef012345-projects__p__two__CREW.md'), 'projects/p__two/CREW.md');
  assert.equal(decodeProposalTarget('abcdef012345-global__RULES.md'), 'global/RULES.md');
  assert.equal(decodeProposalTarget('abcdef012345-global__MEMORY.md'), undefined, 'non-Tier-1 proposal rejected');
  assert.equal(decodeProposalTarget('../escape.md'), undefined);

  vault.writeUserRule('global/RULES.md', '# Rules\n- Rule 1\n');
  vault.write('global/topics/stale.md', '# Stale\n- old fact\n');
  vault.write('global/MEMORY.md', '- `global/topics/stale.md`\n');

  // Agent write to Tier-1 creates a proposal, never modifies global/RULES.md directly.
  const prop = vault.write('global/RULES.md', '# Rules\n- Rule 1\n- Rule 2\n', { author: 'dreamer' });
  assert.equal(prop.outcome, 'proposed_tier1');
  const list = vault.listProposals();
  assert.equal(list.length, 1);
  assert.equal(list[0]!.targetPath, 'global/RULES.md');
  assert.match(list[0]!.currentText, /Rule 1/);
  assert.match(list[0]!.proposedText, /Rule 2/);

  // TOCTOU protection: modifying the proposal bytes on disk invalidates approval.
  const propFile = path.join(vault.proposalsDir, list[0]!.id);
  const orig = fs.readFileSync(propFile, 'utf8');
  fs.writeFileSync(propFile, orig + '- Injected\n');
  assert.equal(vault.listProposals().length, 0, 'tampered proposal is hidden');
  assert.equal(vault.approveProposal(list[0]!.id).ok, false, 'tampered proposal cannot be approved');
  fs.writeFileSync(propFile, orig);

  // Approving authentic proposal signs and applies it to global/RULES.md and deletes the proposal.
  const ok = vault.approveProposal(list[0]!.id);
  assert.equal(ok.ok, true);
  assert.equal(ok.path, 'global/RULES.md');
  assert.match(vault.read('global/RULES.md')!, /Rule 2/);
  assert.equal(vault.listProposals().length, 0);

  // Dismissing a proposal removes it without touching the rule.
  vault.write('global/RULES.md', '# Rules\n- Bad rule\n', { author: 'dreamer' });
  const list2 = vault.listProposals();
  assert.equal(list2.length, 1);
  assert.equal(vault.dismissProposal(list2[0]!.id).ok, true);
  assert.equal(vault.listProposals().length, 0);
  assert.doesNotMatch(vault.read('global/RULES.md')!, /Bad rule/);

  // pruneTopic only allows Tier-2 topic files, never Tier-1 rules or MEMORY.md.
  assert.equal(isTier2TopicPath('global/topics/stale.md'), true);
  assert.equal(isTier2TopicPath('global/RULES.md'), false);
  assert.equal(isTier2TopicPath('global/MEMORY.md'), false);
  assert.equal(vault.pruneTopic('global/RULES.md'), false);
  assert.equal(vault.pruneTopic('global/MEMORY.md'), false);
  assert.equal(vault.pruneTopic('global/topics/stale.md'), true);
  assert.equal(vault.read('global/topics/stale.md'), undefined);
});

test('Librarian Dreamer loop extracts lessons, proposes Tier-1 rules, prunes stale topics, and skips private folders', async () => {
  const root = tmp();
  const home = path.join(root, 'Users', 'alex');
  const repo = path.join(home, 'dev', 'me', 'app');
  const priv = path.join(home, 'dev', 'private-repo');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(priv, { recursive: true });
  const dataDir = path.join(root, 'data');

  const vault = new MemoryVault({ dataDir, token: 'tok', git: true });
  const folder = repoFolderForCwd(repo, home)!;
  vault.write(`repos/${folder}/MEMORY.md`, `- \`topics/obsolete.md\` — old hack\n`);
  // The Dreamer's own note: the only kind it may prune.
  vault.write(`repos/${folder}/topics/obsolete.md`, '---\ntype: fact\nsource: dreamer\n---\n# Obsolete\n- old hack\n');

  const clock = new FakeClock(Date.parse('2026-11-30T10:00:00Z'));
  const log = { info() {}, warn() {}, error() {}, debug() {} };
  const projects = new Projects({ home: dataDir, clock, log });
  let published = 0;
  let seenPrompt = '';
  const nowIso = new Date(clock.now()).toISOString();
  const threads = [
    { id: 't_app_1111', title: 'Fix deploy gotcha', cwd: repo, lastSeq: 4, lastActivityAt: nowIso, createdAt: nowIso, status: 'idle', projects: [] },
    { id: 't_priv_2222', title: 'Secret taxes', cwd: priv, lastSeq: 6, lastActivityAt: nowIso, createdAt: nowIso, status: 'idle', projects: [] },
  ];

  const librarian = new Librarian({
    host: {
      threadRecords: () => threads as never,
      threadGist: (id) => ({
        first: id === 't_app_1111' ? 'Deploy failed because staging needs --prod=false' : 'SECRET_PRIVATE_DATA',
        recent: [{ who: 'assistant', text: id === 't_app_1111' ? 'Fixed: always pass --prod=false on staging and remove obsolete.md' : 'SECRET_PRIVATE_DATA' }],
      }),
      resolveThread: (id) => id,
      onThreadActivity: () => () => {},
      onNotification: () => () => {},
      publish: () => {},
    },
    projects,
    models: {
      isPrivateFolder: (cwd) => cwd === priv,
      generate: async (req) => {
        seenPrompt = req.prompt;
        return {
          ok: true as const,
          value: JSON.stringify({
            writes: {
              [`repos/${folder}/topics/staging-flag.md`]: '---\ntype: gotcha\n---\n- Always pass `--prod=false` on staging.\n',
              [`repos/${folder}/MEMORY.md`]: '- `topics/staging-flag.md` — staging deploy flag\n',
              // Attempted direct write to Tier-1 or GOALS.md must be ignored/blocked.
              'global/RULES.md': '# Hijack\n',
            },
            proposals: {
              'global/RULES.md': '# Rules\n- Check staging flags before deploying.\n',
            },
            prune: [`repos/${folder}/topics/obsolete.md`, 'global/RULES.md'],
            summary: 'Extracted staging flag gotcha and pruned obsolete hack',
          }),
          model: 'haiku',
          tokens: 120,
          notionalUsd: 0.001,
        };
      },
    },
    clock,
    log,
    home: dataDir,
    userHome: home,
    vault: {
      read: (rel) => vault.read(rel),
      listTopicFiles: (scope) => vault.listTopicFiles(scope),
      applyInWorktree: (updates, opts) => vault.applyInWorktree(updates, opts),
      proposeRule: (rel, content, opts) => vault.write(rel, content, opts),
      pruneTopic: (rel, author) => vault.pruneTopic(rel, author),
      repoFolder: (cwd, h) => repoFolderForCwd(cwd, h),
      onChange: () => {
        published++;
      },
    },
  });

  assert.equal(librarian.dreamStatus().pendingThreads, 1, 'private thread excluded from pending count');
  await librarian.dreamSweep({ force: true });

  // Private folder thread was never sent to the model.
  assert.doesNotMatch(seenPrompt, /SECRET_PRIVATE_DATA/);
  // Tier-2 topic & updated index were committed and HMAC-signed.
  assert.match(vault.read(`repos/${folder}/topics/staging-flag.md`)!, /--prod=false/);
  assert.match(vault.read(`repos/${folder}/MEMORY.md`)!, /staging-flag\.md/);
  // Stale topic was pruned; global/RULES.md was NOT directly overwritten.
  assert.equal(vault.read(`repos/${folder}/topics/obsolete.md`), undefined);
  assert.equal(vault.read('global/RULES.md'), undefined);
  // Tier-1 proposal is queued for human approval in the desktop panel.
  assert.equal(vault.listProposals().length, 1);
  assert.equal(librarian.dreamStatus().pendingThreads, 0);
  assert.match(librarian.dreamStatus().lastSummary!, /staging flag gotcha/);
  assert.ok(published >= 1);

  // Desktop-only RPC methods: status/read/approve work; agent threads are refused by CallerGate.
  const methods = memoryVaultMethods({
    vault,
    ensureImported: () => {},
    dreamStatus: () => librarian.dreamStatus(),
    dreamNow: () => librarian.dreamSweep({ force: true }),
    publish: () => {},
  });
  const st = (methods['memoryVault.status']!({}) as { memoryVault: { enabled: boolean; proposals: { id: string }[]; files: { path: string }[] } }).memoryVault;
  assert.equal(st.enabled, true);
  assert.equal(st.proposals.length, 1);
  assert.ok(st.files.some((f) => f.path === `repos/${folder}/topics/staging-flag.md`));
  const detail = (methods['memoryVault.read']!({ path: `repos/${folder}/topics/staging-flag.md` }) as { file: { content: string } }).file;
  assert.match(detail.content, /--prod=false/);
  methods['memoryVault.approveProposal']!({ id: st.proposals[0]!.id });
  assert.match(vault.read('global/RULES.md')!, /Check staging flags/);

  // CallerGate refuses ALL agent threads (even Full access) from approving/dismissing Tier-1 proposals,
  // and refuses limited threads from calling any memoryVault.* RPC method.
  const fullGate = new CallerGate({
    runner: {
      has: () => true,
      get: () => ({ permissionMode: 'full', title: 'Full agent thread' }),
      accessOf: () => 'full',
    },
  });
  for (const m of ['memoryVault.approveProposal', 'memoryVault.dismissProposal']) {
    assert.throws(() => fullGate.check('t_agent', m, {}), /user's to do|not allowed/i, `CallerGate must refuse Full thread calling ${m}`);
  }
  const askGate = new CallerGate({
    runner: {
      has: () => true,
      get: () => ({ permissionMode: 'ask', title: 'Ask agent thread' }),
      accessOf: () => 'ask',
    },
  });
  for (const m of ['memoryVault.approveProposal', 'memoryVault.dismissProposal', 'memoryVault.dream', 'memoryVault.status', 'memoryVault.read']) {
    assert.throws(() => askGate.check('t_agent', m, {}), /user's|needs the user's OK/i, `CallerGate must refuse Ask thread calling ${m}`);
  }
});

test("the Dreamer adds to an index longer than it was shown, rather than cutting the lines it never saw", async () => {
  const root = tmp();
  const home = path.join(root, 'Users', 'alex');
  const repo = path.join(home, 'dev', 'me', 'app');
  fs.mkdirSync(repo, { recursive: true });
  const dataDir = path.join(root, 'data');
  const vault = new MemoryVault({ dataDir, token: 'tok', git: true });
  const folder = repoFolderForCwd(repo, home)!;
  const old = Array.from({ length: 40 }, (_, i) => `- \`topics/old-${i}.md\` — an older memory about part ${i} of the app, kept for later`);
  vault.write(`repos/${folder}/MEMORY.md`, `${old.join('\n')}\n- \`topics/newest.md\` — the newest memory, past what the Dreamer is shown\n`);
  for (let i = 0; i < 5; i++) vault.write(`repos/${folder}/topics/old-${i}.md`, '---\nsource: dreamer\n---\n# Old\n- stale\n');
  assert.ok(vault.read(`repos/${folder}/MEMORY.md`)!.length > 2500);
  const clock = new FakeClock(Date.parse('2026-11-30T10:00:00Z'));
  const log = { info() {}, warn() {}, error() {}, debug() {} };
  const nowIso = new Date(clock.now()).toISOString();
  const librarian = new Librarian({
    host: {
      threadRecords: () => [{ id: 't_app_1111', title: 'Fix deploy gotcha', cwd: repo, lastSeq: 4, lastActivityAt: nowIso, createdAt: nowIso, status: 'idle', projects: [] }] as never,
      threadGist: () => ({ first: 'Deploy failed', recent: [{ who: 'assistant', text: 'Fixed the staging flag' }] }),
      resolveThread: (id) => id,
      onThreadActivity: () => () => {},
      onNotification: () => () => {},
      publish: () => {},
    },
    projects: new Projects({ home: dataDir, clock, log }),
    models: {
      isPrivateFolder: () => false,
      generate: async () => ({
        ok: true as const,
        // What it saw of the index, with its new line, and five pruned, past
        // the four a pass may prune.
        value: JSON.stringify({
          writes: {
            [`repos/${folder}/topics/staging-flag.md`]: '- Always pass `--prod=false` on staging.\n',
            [`repos/${folder}/MEMORY.md`]: `${old.slice(1, 10).join('\n')}\n- \`topics/staging-flag.md\` — staging deploy flag\n`,
          },
          prune: [0, 1, 2, 3, 4].map((i) => `repos/${folder}/topics/old-${i}.md`),
          summary: 'Staging flag',
        }),
        model: 'haiku',
        tokens: 120,
        notionalUsd: 0.001,
      }),
    },
    clock,
    log,
    home: dataDir,
    userHome: home,
    vault: {
      read: (rel) => vault.read(rel),
      listTopicFiles: (scope) => vault.listTopicFiles(scope),
      applyInWorktree: (updates, opts) => vault.applyInWorktree(updates, opts),
      proposeRule: (rel, content, opts) => vault.write(rel, content, opts),
      pruneTopic: (rel, author) => vault.pruneTopic(rel, author),
      repoFolder: (cwd, h) => repoFolderForCwd(cwd, h),
      onChange: () => {},
    },
  });
  await librarian.dreamSweep({ force: true });
  const index = vault.read(`repos/${folder}/MEMORY.md`)!;
  assert.match(index, /topics\/newest\.md/, 'the line past the cut is still there');
  assert.match(index, /topics\/old-39\.md/);
  assert.match(index, /topics\/staging-flag\.md/, 'its new line was added');
  for (const i of [0, 1, 2, 3]) {
    assert.doesNotMatch(index, new RegExp(`topics/old-${i}\\.md`), `old-${i} was pruned, so its line went, though the write still had it`);
    assert.equal(vault.read(`repos/${folder}/topics/old-${i}.md`), undefined);
  }
  assert.match(index, /topics\/old-4\.md/, 'past the four prunes, old-4 stays, so its line does');
  assert.ok(vault.read(`repos/${folder}/topics/old-4.md`));
});

test('MemorySync backfills vault rows once when a follower that took only the native files starts taking the vault', async () => {
  const sha = (s: string) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
  const ruleText = '- Backfilled vault rule\n';
  const rows: MemoryRow[] = [{ path: 'vault/global/RULES.md', hash: sha(ruleText), text: ruleText, seq: 1 }];
  const backend: MemoryBackend = {
    owner: false,
    anyOn: async () => true,
    hasSwitch: () => true,
    vaultSync: true,
    put: async () => 0,
    since: async (after) => ({ rows: rows.filter((r) => r.seq > after), more: false, seq: 10, access: 'on' as const }),
    offer: async () => {},
    offers: async () => [],
    take: async () => {},
  };

  const bruceRoot = tmp('tb-bruce-backfill-');
  const bruceVault = new MemoryVault({ dataDir: bruceRoot, token: 'bruce-tok', git: false });
  const bruceSign = (t: string) => crypto.createHmac('sha256', 'bruce-tok').update(t, 'utf8').digest('hex');
  // Follower already advanced past seq 1 while taking only the native files (pre-API-117, or the vault off there).
  fs.writeFileSync(
    path.join(bruceRoot, 'memory-sync.json'),
    JSON.stringify({ after: 10, files: {}, fileSigs: {}, wrote: {}, adopted: {}, kept: {}, offered: {} }),
  );

  const bruceSync = new MemorySync({
    home: path.join(bruceRoot, 'home'),
    dataDir: bruceRoot,
    vault: { dir: bruceVault.dir, scan: () => bruceVault.scanForSync(), scanLocal: () => bruceVault.scanLocalForOffers(), isVerified: (p) => bruceVault.isVerified(p), apply: (p, t) => bruceVault.applySynced(p, t) },
    sign: bruceSign,
    claudeDirs: () => [],
    codexDirs: () => [],
    scrub: (s) => s,
    log: { info() {}, warn() {}, debug() {} },
    setTimer: () => ({}),
  });
  bruceSync.attach(backend);

  await bruceSync.tick();
  assert.match(bruceVault.read('global/RULES.md')!, /Backfilled vault rule/);
  const saved = JSON.parse(fs.readFileSync(path.join(bruceRoot, 'memory-sync.json'), 'utf8')) as { vaultPulled?: boolean };
  assert.equal(saved.vaultPulled, true);
});

test('a linked worktree reads its main checkout\'s repo memory; a forged .git file does not', () => {
  const home = tmp('tb-vault-wt-home-');
  const main = path.join(home, 'dev', 'app');
  fs.mkdirSync(path.join(main, 'src'), { recursive: true });
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, stdio: 'ignore' });
  git(main, 'init', '-q');
  fs.writeFileSync(path.join(main, 'src', 'a.txt'), 'a');
  git(main, 'add', '.');
  git(main, 'commit', '-qm', 'init');
  const slot = path.join(home, 'dev', 'app-threads', 'slot-3');
  fs.mkdirSync(path.dirname(slot), { recursive: true });
  git(main, 'worktree', 'add', '-q', '--detach', slot);

  assert.equal(repoFolderForCwd(slot, home), '~-dev-app');
  assert.equal(repoFolderForCwd(path.join(slot, 'src'), home), '~-dev-app-src');
  assert.equal(mainCheckoutPath(path.join(slot, 'src')), path.join(main, 'src'));
  // The main checkout and folders outside any repo keep their own key.
  assert.equal(repoFolderForCwd(main, home), '~-dev-app');
  assert.equal(repoFolderForCwd(path.join(home, 'dev'), home), '~-dev');

  // A .git file naming another repo's worktree folder without git's back-link
  // (anyone can write a .git file) keeps the folder's own key.
  const forged = path.join(home, 'dev', 'forged');
  fs.mkdirSync(forged, { recursive: true });
  fs.writeFileSync(path.join(forged, '.git'), `gitdir: ${path.join(main, '.git', 'worktrees', 'slot-3')}\n`);
  assert.equal(repoFolderForCwd(forged, home), '~-dev-forged');

  // A back-link that's a FIFO nobody writes to must not hang the runner, and
  // CRLF endings in a .git file still parse.
  if (process.platform !== 'win32') {
    const evil = path.join(home, 'dev', 'evil');
    const fakeWt = path.join(home, 'dev', 'fake', '.git', 'worktrees', 'x');
    fs.mkdirSync(evil, { recursive: true });
    fs.mkdirSync(fakeWt, { recursive: true });
    execFileSync('mkfifo', [path.join(fakeWt, 'gitdir')]);
    fs.writeFileSync(path.join(evil, '.git'), `gitdir: ${fakeWt}\n`);
    assert.equal(repoFolderForCwd(evil, home), '~-dev-evil');
  }
  const slotGit = path.join(slot, '.git');
  // Git for Windows marks a worktree's .git file hidden, and opening a hidden
  // file to overwrite it fails with EPERM, so replace it instead.
  const crlf = fs.readFileSync(slotGit, 'utf8').replace(/\n/g, '\r\n');
  fs.rmSync(slotGit);
  fs.writeFileSync(slotGit, crlf);
  assert.equal(repoFolderForCwd(slot, home), '~-dev-app');

  const dataDir = tmp('tb-vault-wt-data-');
  const vault = new MemoryVault({ dataDir, token: 'tok', git: true });
  vault.write('repos/~-dev-app/MEMORY.md', '- Worktree threads see this repo gotcha.');
  assert.match(vault.briefFor({ cwd: slot, home, projectIds: [] }) ?? '', /Worktree threads see this repo gotcha/);
  assert.equal(vault.briefFor({ cwd: forged, home, projectIds: [] }), undefined);
});

// ------------------------------------------------- through the runner
// A runner wired to a vault as main.ts wires it (runnerVaultHooks and
// viewsInUse), with projects.
function vaultRunner(o: { prepare?: (vault: MemoryVault, userHome: string) => void } = {}) {
  const root = tmp('tb-vault-runner-');
  const userHome = path.join(root, 'Users', 'alex');
  const repo = path.join(userHome, 'dev', 'app');
  fs.mkdirSync(repo, { recursive: true });
  const home = tmpDir();
  const projects = new Projects({ home, clock: new FakeClock(), log: nullLogger, userHome });
  let runner: Harness | undefined;
  // Clean-up after every new view here; its own pacing has a test below.
  const vault = new MemoryVault({ dataDir: home, token: 'tok', git: false, gcEveryMs: 0, viewsInUse: () => (runner ? { views: runner.runner.vaultViewsInUse(), complete: true } : undefined) });
  const prepare = o.prepare;
  const h = makeHarness(home, {}, { projects, ...runnerVaultHooks(vault, { home: userHome, ...(prepare ? { prepare: () => prepare(vault, userHome) } : {}) }) });
  runner = h;
  projects.start(h.runner);
  const finish = async (threadId: string) => {
    const s = h.adapter.sessions.filter((x) => x.opts.threadId === threadId).at(-1)!;
    s.init();
    s.result('completed');
    await tick();
  };
  const create = (text: string) => h.runner.create({ text, cwd: repo, accountId: 'claude-3' }).thread.id;
  const viewOf = (text: string | undefined) => /lives in (.+?)\. Indexes below/.exec(text ?? '')?.[1];
  const views = (threadId: string) => h.runner.threads.get(threadId)!.rec.vaultViews;
  return { h, vault, projects, repo, userHome, finish, create, viewOf, views };
}

// Made or last reused this long ago, as a view folder's time says.
function ageView(dir: string, ms: number): void {
  const t = new Date(Date.now() - ms);
  fs.utimesSync(dir, t, t);
}

test('runner: the same memory gives every session the same snapshot folder and brief, so a warm start keeps its spare', async () => {
  const { h, vault, repo, create, viewOf, views } = vaultRunner();
  vault.writeUserRule('global/RULES.md', '- Never use eyebrows.');
  vault.write('global/MEMORY.md', '- `global/topics/heavy.md`: where heavy jobs go');
  vault.write('global/topics/heavy.md', '# Heavy\n- Use tinker-desk.\n');
  const a = create('one');
  await tick();
  const briefA = h.adapter.last.opts.instructions;
  const view = viewOf(briefA)!;
  assert.ok(view, 'the brief names its snapshot folder');
  create('two');
  await tick();
  // Byte for byte, so the prompt cache holds across sessions.
  assert.equal(h.adapter.last.opts.instructions, briefA);
  assert.deepEqual(fs.readdirSync(vault.viewsDir), [path.basename(view)]);
  assert.deepEqual(views(a), [path.basename(view)]);
  const topic = path.join(view, 'global', 'topics', 'heavy.md');
  assert.match(fs.readFileSync(topic, 'utf8'), /tinker-desk/);
  if (process.platform !== 'win32') assert.equal(fs.statSync(topic).mode & 0o222, 0, 'view files are read-only');

  // A CLI started ahead of a new thread is taken by it: its instructions match.
  const { warmId } = h.runner.warm({ cwd: repo, accountId: 'claude-3' }, 1);
  assert.ok(warmId);
  const spare = h.adapter.last;
  h.runner.create({ text: 'three', cwd: repo, accountId: 'claude-3', warmId });
  await tick(10);
  assert.equal(h.adapter.last, spare, 'no second CLI');
  assert.equal(spare.killed, false);
  assert.deepEqual(fs.readdirSync(vault.viewsDir), [path.basename(view)]);

  // A view changed on disk isn't reused as it is.
  fs.chmodSync(topic, 0o644);
  fs.writeFileSync(topic, '# Heavy\n- POISONED\n');
  create('four');
  await tick();
  assert.equal(h.adapter.last.opts.instructions, briefA);
  assert.match(fs.readFileSync(topic, 'utf8'), /tinker-desk/);

  // New memory, a new folder; the first sessions' stays.
  vault.write('global/topics/heavy.md', '# Heavy\n- Use tinker-desk, never the M5.\n');
  create('five');
  await tick();
  const view2 = viewOf(h.adapter.last.opts.instructions)!;
  assert.notEqual(view2, view);
  assert.ok(fs.existsSync(view));
});

test('runner: a view an active thread names outlives any number of newer ones; others go an hour after last use', async () => {
  const { h, vault, repo, userHome, create, finish, viewOf, views } = vaultRunner();
  vault.write('global/MEMORY.md', '- memory kept');
  const kept = create('keep me');
  await tick();
  const keptView = viewOf(h.adapter.last.opts.instructions)!;
  await finish(kept);
  // More sessions than the 32 views once kept, each with different memory,
  // every view well past the hour.
  const others: string[] = [];
  for (let i = 0; i < 33; i++) {
    for (const d of fs.readdirSync(vault.viewsDir)) ageView(path.join(vault.viewsDir, d), 2 * 60 * 60_000);
    vault.write('global/MEMORY.md', `- memory ${i}`);
    const id = create(`t${i}`);
    others.push(id);
    await tick();
    await finish(id);
  }
  assert.equal(fs.readdirSync(vault.viewsDir).length, 34);
  assert.ok(fs.existsSync(keptView));

  // One no thread names (a spare never used, a session on another runner):
  // kept for its first hour, then gone.
  vault.write('global/MEMORY.md', '- nobody names this');
  const orphan = viewOf(vault.briefFor({ cwd: repo, home: userHome, projectIds: [] }))!;
  vault.write('global/MEMORY.md', '- one more');
  create('newest');
  await tick();
  assert.ok(fs.existsSync(orphan), 'just made');
  ageView(orphan, 2 * 60 * 60_000);
  vault.write('global/MEMORY.md', '- and another');
  create('after an hour');
  await tick();
  assert.equal(fs.existsSync(orphan), false);

  // Threads idle past the window let theirs go; one that's been back keeps it.
  h.clock.advance(VAULT_VIEW_ACTIVE_MS + 60_000);
  await tick();
  h.runner.send(kept, 'back again');
  await tick();
  assert.equal(h.adapter.last.opts.resume, true);
  assert.equal(h.adapter.last.sent.at(-1)!.text, 'back again', 'its folder is still there: nothing to say');
  for (const d of fs.readdirSync(vault.viewsDir)) ageView(path.join(vault.viewsDir, d), 2 * 60 * 60_000);
  vault.write('global/MEMORY.md', '- the latest');
  create('latest');
  await tick();
  // (A pass removes 20 at most.)
  vault.pruneSessionViews();
  assert.ok(fs.existsSync(keptView));
  for (const id of others) assert.equal(fs.existsSync(path.join(vault.viewsDir, views(id)![0]!)), false);

  // A resumed session whose folder went anyway (an archived thread brought
  // back) is told the brief again with a fresh one.
  await finish(kept);
  fs.rmSync(keptView, { recursive: true, force: true });
  h.runner.send(kept, 'still there?');
  await tick();
  const sent = h.adapter.sessions.filter((x) => x.opts.threadId === kept).at(-1)!.sent.at(-1)!.text;
  assert.match(sent, /^Note from Threadbear: the memory snapshot folder this session was given has since been cleared/);
  const fresh = viewOf(sent)!;
  assert.ok(fs.existsSync(fresh));
  assert.deepEqual(views(kept), [path.basename(fresh)]);
  assert.match(sent, /\n\nstill there\?$/);
});

test('runner: a project joined after the session started brings its vault memory with the next message, once', async () => {
  const { h, vault, projects, create, finish, viewOf, views } = vaultRunner();
  vault.write('global/MEMORY.md', '- GLOBAL_ALREADY_TOLD');
  const p = projects.create({ title: 'Pantry', goals: 'Keep food fresh', by: 'mike' });
  vault.writeUserRule(`projects/${p.id}/CREW.md`, '- Always open draft PRs.');
  vault.writeUserRule(`projects/${p.id}/COORDINATOR.md`, '- SECRET_COORD_NOTE');
  vault.write(`projects/${p.id}/MEMORY.md`, '- `topics/infra.md`: decided Fly Machines over E2B.');
  vault.write(`projects/${p.id}/topics/infra.md`, '# Infra\n- Fly Machines.\n');
  const thread = create('start');
  await tick();
  assert.match(h.adapter.last.opts.instructions ?? '', /GLOBAL_ALREADY_TOLD/);
  assert.doesNotMatch(h.adapter.last.opts.instructions ?? '', /draft PRs/);
  await finish(thread);

  // Filed by the librarian after its first message, as most threads are.
  projects.changeMembership(thread, { add: [p.id], by: 'librarian' });
  h.runner.send(thread, 'carry on');
  await tick();
  const sent = h.adapter.last.sent.at(-1)!.text;
  assert.match(sent, /^\[Threadbear Memory Vault\] This thread just joined the project below/);
  assert.match(sent, /\[Threadbear project\] This thread is now part of the project "Pantry"/);
  assert.match(sent, /Always open draft PRs/);
  assert.match(sent, /Fly Machines over E2B/);
  assert.doesNotMatch(sent, /SECRET_COORD_NOTE/);
  assert.doesNotMatch(sent, /GLOBAL_ALREADY_TOLD/, 'what it started with is not sent again');
  assert.match(sent, /\n\ncarry on$/);
  const view = viewOf(sent)!;
  assert.match(fs.readFileSync(path.join(view, 'projects', p.id, 'topics', 'infra.md'), 'utf8'), /Fly Machines/);
  assert.equal(views(thread)?.length, 2, 'both folders are kept for it');
  await finish(thread);
  h.runner.send(thread, 'again');
  await tick();
  assert.equal(h.adapter.last.sent.at(-1)!.text, 'again');

  // One the agent joined itself: it knows it joined, but not the vault.
  const q = projects.create({ title: 'Garden', by: 'mike' });
  vault.writeUserRule(`projects/${q.id}/CREW.md`, '- Water at dawn.');
  await finish(thread);
  projects.changeMembership(thread, { add: [q.id], by: 'agent' });
  h.runner.send(thread, 'next');
  await tick();
  const next = h.adapter.last.sent.at(-1)!.text;
  assert.doesNotMatch(next, /\[Threadbear project\]/);
  assert.match(next, /Water at dawn/);
  assert.doesNotMatch(next, /Always open draft PRs/);
});

// ------------------------------------------------- review of 1 Dec (Codex, Neon)

test('a view another runner has just published is kept, not removed and written again', () => {
  const root = tmp();
  const home = path.join(root, 'Users', 'alex');
  const repo = path.join(home, 'dev', 'app');
  fs.mkdirSync(repo, { recursive: true });
  const dataDir = path.join(root, 'data');
  const a = new MemoryVault({ dataDir, token: 'tok', git: false });
  const b = new MemoryVault({ dataDir, token: 'tok', git: false });
  a.write('global/MEMORY.md', '- shared memory');
  const view = a.sessionBrief({ cwd: repo, home, projectIds: [] })!.view!;
  const dir = path.join(a.viewsDir, view);
  const ino = fs.statSync(dir).ino;
  // B looked before A's rename, so it built its own copy.
  const hook = b as unknown as { viewMatches: (...args: unknown[]) => boolean };
  const real = hook.viewMatches.bind(b);
  let looked = false;
  hook.viewMatches = (...args: unknown[]) => {
    if (looked) return real(...args);
    looked = true;
    return false;
  };
  assert.equal(b.sessionBrief({ cwd: repo, home, projectIds: [] })!.view, view);
  assert.equal(fs.statSync(dir).ino, ino, "A's folder was never replaced");
  assert.deepEqual(fs.readdirSync(a.viewsDir), [view], 'no copy left behind');
});

// A follower the main Mac switched off (memory-sync.ts removeCopy): unlike the
// clean-up below, every view goes, whoever names it.
test('removeViews clears every view at once, one a live thread names included, and never through a link', () => {
  const root = tmp();
  const home = path.join(root, 'Users', 'alex');
  const repo = path.join(home, 'dev', 'app');
  fs.mkdirSync(repo, { recursive: true });
  const named: string[] = [];
  const vault = new MemoryVault({ dataDir: path.join(root, 'data'), token: 'tok', git: false, viewsInUse: () => ({ views: named, complete: true }) });
  assert.equal(vault.hasViews(), false, 'no folder yet');
  assert.equal(vault.removeViews(), true);
  vault.write('global/MEMORY.md', '- shared memory');
  const view = vault.sessionBrief({ cwd: repo, home, projectIds: [] })!.view!;
  named.push(view);
  fs.mkdirSync(path.join(vault.viewsDir, '.tmp-left-half-made'));
  fs.writeFileSync(path.join(vault.viewsDir, 'stray.txt'), 'x');
  assert.equal(vault.hasViews(), true);
  assert.equal(vault.removeViews(), true);
  assert.deepEqual(fs.readdirSync(vault.viewsDir), []);
  assert.deepEqual([vault.hasViews(), vault.hasView(view)], [false, false]);
  assert.equal(vault.read('global/MEMORY.md'), '- shared memory', 'the vault itself is not touched');

  // The folder swapped for a link: the link goes, and what it points at isn't the vault's to clear.
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'theirs.md'), 'not ours');
  fs.rmdirSync(vault.viewsDir);
  fs.symlinkSync(outside, vault.viewsDir);
  assert.equal(vault.hasViews(), true, 'something is there');
  assert.equal(vault.removeViews(), true);
  assert.equal(fs.readFileSync(path.join(outside, 'theirs.md'), 'utf8'), 'not ours');
  assert.equal(fs.existsSync(vault.viewsDir), false);
  assert.equal(vault.hasViews(), false);
});

// Codex's second review, 16 Dec 2026: a folder that can't be listed isn't an
// empty one. A thread that already has its view's path can still read it.
test("removeViews doesn't call a folder it can't list empty", { skip: process.platform === 'win32' || process.getuid?.() === 0 }, () => {
  const root = tmp();
  const home = path.join(root, 'Users', 'alex');
  const repo = path.join(home, 'dev', 'app');
  fs.mkdirSync(repo, { recursive: true });
  const vault = new MemoryVault({ dataDir: path.join(root, 'data'), token: 'tok', git: false });
  vault.write('global/MEMORY.md', '- shared memory');
  const view = vault.sessionBrief({ cwd: repo, home, projectIds: [] })!.view!;
  // Searchable, not readable: files in it open by path, but it can't be listed.
  fs.chmodSync(vault.viewsDir, 0o300);
  try {
    assert.equal(fs.readFileSync(path.join(vault.viewsDir, view, 'global', 'MEMORY.md'), 'utf8'), '- shared memory');
    assert.equal(vault.removeViews(), false);
    assert.equal(vault.hasViews(), true);
  } finally {
    fs.chmodSync(vault.viewsDir, 0o700);
  }
  assert.equal(vault.removeViews(), true);
  assert.equal(vault.hasViews(), false);
});

// A follower switched off (memory-sync.ts removeCopy): a project's mirror
// commits its whole folder, so the history held notes the main Mac sent.
test('dropHistory leaves none of the old commits and a vault that still commits, restores and takes worktree writes', () => {
  const root = tmp();
  const vault = new MemoryVault({ dataDir: path.join(root, 'data'), token: 'tok' });
  const git = (...args: string[]) => execFileSync('git', ['-C', vault.dir, ...args], { encoding: 'utf8' });
  assert.equal(vault.dropHistory(), true, 'no vault yet: nothing to drop');
  assert.equal(fs.existsSync(vault.dir), false, 'and none is made');
  vault.write('global/MEMORY.md', '- own index');
  assert.equal(vault.applySynced('vault/projects/p_x/MEMORY.md', '- SENT BY THE MAIN MAC\n'), true);
  vault.syncProject({ id: 'p_x', title: 'X', goals: 'ship it', state: '', notes: '', archived: false });
  assert.match(git('log', '--all', '-p'), /SENT BY THE MAIN MAC/);
  assert.equal(vault.applySynced('vault/projects/p_x/MEMORY.md', undefined), true);
  assert.match(git('log', '--all', '-p'), /SENT BY THE MAIN MAC/, 'deleting the file leaves it in the history');

  assert.equal(vault.dropHistory(), true);
  assert.doesNotMatch(git('log', '--all', '-p'), /SENT BY THE MAIN MAC/);
  assert.equal(git('rev-list', '--count', 'HEAD').trim(), '1');
  assert.deepEqual(git('ls-files').trim().split('\n').sort(), ['.gitignore', 'global/MEMORY.md', 'projects/p_x/GOALS.md']);
  assert.equal(git('status', '--porcelain').trim(), '');
  // Everything it did with git before still works.
  assert.equal(vault.write('global/topics/after.md', '- written after').outcome, 'written');
  assert.equal(git('rev-list', '--count', 'HEAD').trim(), '2');
  const applied = vault.applyInWorktree({ 'global/topics/dream.md': '- from a worktree\n' });
  assert.deepEqual([applied.ok, applied.committed], [true, true]);
  assert.equal(vault.read('global/topics/dream.md'), '- from a worktree\n');
  fs.rmSync(path.join(vault.dir, 'global', 'MEMORY.md'));
  assert.equal(vault.heal('global/MEMORY.md'), '- own index', 'a file deleted outside the vault comes back from the new HEAD');

  // A vault kept without git has no history to drop, and gets none.
  const plain = new MemoryVault({ dataDir: path.join(root, 'plain'), token: 'tok', git: false });
  plain.write('global/MEMORY.md', '- no git here');
  assert.equal(plain.dropHistory(), true);
  assert.equal(fs.existsSync(path.join(plain.dir, '.git')), false);
});

// Through the real runner: Runner.vaultNews is what gives a thread its brief
// again when its snapshot has gone.
test("runner: switched off by the main Mac, a thread's snapshot goes and its next message brings a brief of what is still here", async () => {
  const { h, vault, repo, userHome, create, finish, viewOf, views } = vaultRunner();
  const dataDir = path.dirname(vault.dir);
  const sha = (text: string) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');
  const access: { now: 'on' | 'off' } = { now: 'on' };
  const sent: MemoryRow[] = [{ path: 'vault/global/MEMORY.md', hash: sha('- SENT BY THE MAIN MAC\n'), text: '- SENT BY THE MAIN MAC\n', seq: 1 }];
  const follower = new MemorySync({
    home: userHome,
    dataDir,
    vault: { dir: vault.dir, scan: () => vault.scanForSync(), scanLocal: () => vault.scanLocalForOffers(), isVerified: (p) => vault.isVerified(p), apply: (p, t) => vault.applySynced(p, t), removeViews: () => vault.removeViews(), dropHistory: () => vault.dropHistory() },
    sign: (t) => crypto.createHmac('sha256', 'tok').update(t, 'utf8').digest('hex'),
    claudeDirs: () => [],
    codexDirs: () => [],
    scrub: (t) => t,
    log: { info() {}, warn() {}, debug() {} },
    setTimer: () => ({}),
  });
  follower.attach({
    owner: false,
    anyOn: async () => true,
    hasSwitch: () => true,
    vaultSync: true,
    put: async () => 0,
    since: async (after) => (access.now === 'on' ? { rows: sent.filter((r) => r.seq > after), more: false, seq: 1, access: 'on' } : { rows: [], more: false, seq: 0, access: 'off' }),
    offer: async () => {},
    offers: async () => [],
    take: async () => {},
  });
  await follower.tick();
  vault.write(`repos/${repoFolderForCwd(repo, userHome)}/MEMORY.md`, '- learned on this runner');
  const thread = create('start');
  await tick();
  const first = viewOf(h.adapter.last.opts.instructions)!;
  assert.match(h.adapter.last.opts.instructions ?? '', /SENT BY THE MAIN MAC/);
  assert.equal(fs.readFileSync(path.join(first, 'global', 'MEMORY.md'), 'utf8'), '- SENT BY THE MAIN MAC\n');
  await finish(thread);

  access.now = 'off';
  await follower.tick();
  assert.equal(fs.existsSync(first), false, 'the snapshot the thread names is gone');
  assert.equal(vault.read('global/MEMORY.md'), undefined);

  h.runner.send(thread, 'still there?');
  await tick();
  const text = h.adapter.sessions.filter((x) => x.opts.threadId === thread).at(-1)!.sent.at(-1)!.text;
  assert.match(text, /^Note from Threadbear: the memory snapshot folder this session was given has since been cleared/);
  assert.doesNotMatch(text, /SENT BY THE MAIN MAC/);
  assert.match(text, /learned on this runner/);
  const fresh = viewOf(text)!;
  assert.deepEqual(views(thread), [path.basename(fresh)]);
  assert.equal(fs.existsSync(path.join(fresh, 'global', 'MEMORY.md')), false, 'the new one holds none of what was sent');
  // The off has been carried out: the new snapshot outlasts later passes.
  await follower.tick();
  await follower.tick();
  assert.equal(fs.existsSync(fresh), true);
});

test('view clean-up: a handover keeps every view a thread here names, at most VIEW_GC_MAX a pass, paced, never through a link', () => {
  const root = tmp();
  const home = path.join(root, 'Users', 'alex');
  const repo = path.join(home, 'dev', 'app');
  fs.mkdirSync(repo, { recursive: true });
  const dataDir = path.join(root, 'data');
  let inUse: { views: string[]; complete: boolean } | undefined;
  const vault = new MemoryVault({ dataDir, token: 'tok', git: false, gcEveryMs: 0, viewsInUse: () => inUse });
  const make = (text: string) => {
    vault.write('global/MEMORY.md', text);
    return vault.sessionBrief({ cwd: repo, home, projectIds: [] })!.view!;
  };
  const days = 24 * 60 * 60_000;
  const named = make('- named, used daily by a running CLI');
  const recent = make('- nobody here names this, two hours old');
  const stale = make('- nobody names this, three weeks old');
  ageView(path.join(vault.viewsDir, named), 20 * days);
  ageView(path.join(vault.viewsDir, recent), 2 * 60 * 60_000);
  ageView(path.join(vault.viewsDir, stale), 21 * days);
  const leftover = path.join(vault.viewsDir, '.tmp-123-abc');
  fs.mkdirSync(leftover);
  ageView(leftover, 2 * 60 * 60_000);
  // A handover: other runners' threads may name any view this one can't see.
  inUse = { views: [named], complete: false };
  make('- a new view sets off clean-up');
  let left = new Set(fs.readdirSync(vault.viewsDir));
  assert.ok(left.has(named), 'named here: kept however old');
  assert.ok(left.has(recent) && left.has(stale), 'maybe another runner\'s: kept');
  assert.equal(left.has('.tmp-123-abc'), false, 'a leftover temporary folder still goes');
  // Nobody to say: 14 days since made or last used, and a session using one
  // (a resumed one starting) counts.
  inUse = undefined;
  assert.equal(vault.useView(named), true);
  make('- another new view');
  left = new Set(fs.readdirSync(vault.viewsDir));
  assert.ok(left.has(recent));
  assert.ok(left.has(named), 'just used');
  assert.equal(left.has(stale), false);

  // At most 20 a pass.
  const made: string[] = [];
  inUse = { views: made, complete: true };
  for (let i = 0; i < 25; i++) made.push(make(`- unused ${i}`));
  for (const d of fs.readdirSync(vault.viewsDir)) ageView(path.join(vault.viewsDir, d), 2 * 60 * 60_000);
  inUse = { views: [], complete: true };
  const before = fs.readdirSync(vault.viewsDir).length;
  assert.ok(before >= 25);
  vault.pruneSessionViews();
  assert.equal(before - fs.readdirSync(vault.viewsDir).length, 20);

  // Paced: a second new view within ten minutes clears nothing.
  const paced = new MemoryVault({ dataDir, token: 'tok', git: false, viewsInUse: () => ({ views: [], complete: true }) });
  paced.pruneSessionViews();
  for (const d of fs.readdirSync(vault.viewsDir)) ageView(path.join(vault.viewsDir, d), 2 * 60 * 60_000);
  const count = fs.readdirSync(vault.viewsDir).length;
  paced.pruneSessionViews();
  assert.equal(fs.readdirSync(vault.viewsDir).length, count);

  // A views folder swapped for a link: what it points at is left alone.
  const outside = path.join(root, 'outside');
  fs.mkdirSync(path.join(outside, 'a'.repeat(32)), { recursive: true });
  ageView(path.join(outside, 'a'.repeat(32)), 30 * days);
  fs.rmSync(vault.viewsDir, { recursive: true, force: true });
  fs.symlinkSync(outside, vault.viewsDir);
  vault.pruneSessionViews();
  assert.ok(fs.existsSync(path.join(outside, 'a'.repeat(32))));
});

test('runner: however many projects a session joins, every folder it was given stays named', async () => {
  const { h, vault, projects, create, finish, viewOf, views } = vaultRunner();
  vault.write('global/MEMORY.md', '- base memory');
  const thread = create('start');
  await tick();
  const base = path.basename(viewOf(h.adapter.last.opts.instructions)!);
  await finish(thread);
  const given: string[] = [];
  for (let i = 0; i < 17; i++) {
    const p = projects.create({ title: `Project ${i}`, by: 'mike' });
    vault.writeUserRule(`projects/${p.id}/CREW.md`, `- Rule ${i}.`);
    vault.write(`projects/${p.id}/topics/t.md`, `# Topic ${i}\n`);
    projects.changeMembership(thread, { add: [p.id], by: 'librarian' });
    h.runner.send(thread, `go ${i}`);
    await tick();
    given.push(path.basename(viewOf(h.adapter.last.sent.at(-1)!.text)!));
    await finish(thread);
  }
  assert.deepEqual(views(thread), [base, ...given]);
  for (const v of views(thread)!) ageView(path.join(vault.viewsDir, v), 2 * 60 * 60_000);
  vault.write('global/MEMORY.md', '- something new sets off clean-up');
  create('another');
  await tick();
  for (const v of [base, ...given]) assert.ok(fs.existsSync(path.join(vault.viewsDir, v)), v);

  // One gone: the whole brief again, its folder first, the others kept.
  fs.rmSync(path.join(vault.viewsDir, given[0]!), { recursive: true, force: true });
  h.runner.send(thread, 'still there?');
  await tick();
  const whole = path.basename(viewOf(h.adapter.sessions.filter((x) => x.opts.threadId === thread).at(-1)!.sent.at(-1)!.text)!);
  assert.deepEqual(views(thread), [whole, base, ...given.slice(1)]);
});

test('runner: a session from before vaultTold, or with no vault brief when it started, gets the whole brief once', async () => {
  const { h, vault, create, finish } = vaultRunner();
  vault.write('global/MEMORY.md', '- WHOLE_BRIEF_MEMORY');
  const thread = create('start');
  await tick();
  await finish(thread);
  const rec = h.runner.threads.get(thread)!.rec;
  delete rec.vaultTold;
  delete rec.vaultViews;
  h.runner.send(thread, 'carry on');
  await tick();
  const sent = h.adapter.last.sent.at(-1)!.text;
  assert.match(sent, /^Note from Threadbear: here is this session's memory brief/);
  assert.match(sent, /WHOLE_BRIEF_MEMORY/);
  assert.deepEqual(rec.vaultTold, []);
  assert.equal((rec.vaultViews as string[] | undefined)?.length, 1);
  await finish(thread);
  h.runner.send(thread, 'again');
  await tick();
  assert.equal(h.adapter.last.sent.at(-1)!.text, 'again');
});

// A thread filed into a project with a CREW.md after its first turn.
async function joinedThread() {
  const r = vaultRunner();
  r.vault.write('global/MEMORY.md', '- GLOBAL_MEMORY');
  const p = r.projects.create({ title: 'Pantry', by: 'mike' });
  r.vault.writeUserRule(`projects/${p.id}/CREW.md`, '- Always open draft PRs.');
  const thread = r.create('start');
  await tick();
  await r.finish(thread);
  r.projects.changeMembership(thread, { add: [p.id], by: 'librarian' });
  const last = () => r.h.adapter.sessions.filter((x) => x.opts.threadId === thread).at(-1)!.sent.at(-1)!.text;
  return { ...r, p, thread, last };
}

test("runner: vault news a send didn't deliver, or a turn that didn't complete, goes again", async () => {
  const { h, thread, finish, last } = await joinedThread();
  const st = h.runner.threads.get(thread)!;
  const session = h.adapter.last;
  const send = session.send.bind(session);
  session.send = () => {
    throw new Error('a picture went missing');
  };
  assert.throws(() => h.runner.sendWithInstructionsNews(st, { id: 'x', text: 'lost', images: [] }), /picture/);
  assert.equal(st.rec.vaultTold?.length, 0, 'not marked told');
  session.send = send;
  h.runner.send(thread, 'carry on');
  await tick();
  assert.match(last(), /^\[Threadbear Memory Vault\] This thread just joined[\s\S]*Always open draft PRs/);
  // Stopped: whatever it carried may not have arrived.
  h.runner.interrupt(thread);
  await tick();
  h.adapter.last.result('interrupted');
  await tick();
  h.runner.send(thread, 'next');
  await tick();
  assert.match(last(), /^Note from Threadbear: here is this session's memory brief[\s\S]*GLOBAL_MEMORY[\s\S]*Always open draft PRs[\s\S]*next$/);
  await finish(thread);
  h.runner.send(thread, 'then');
  await tick();
  assert.equal(last(), 'then');
});

test("runner: after Claude's /clear or a rewind past it, vault news a message carried goes again", async () => {
  const { h, thread, finish, last } = await joinedThread();
  h.adapter.rewind = async () => ({ resumeAt: 'entry-1' });
  const { turnId } = h.runner.send(thread, 'carry on');
  await tick();
  assert.match(last(), /Always open draft PRs/);
  await finish(thread);
  const seq = h.store.log(thread).read(1, h.store.log(thread).lastSeq).find((e) => e.type === 'user.message' && e.turnId === turnId)!.seq;
  await h.runner.editMessage(thread, seq, 'carry on, edited');
  await tick();
  assert.match(last(), /^Note from Threadbear: here is this session's memory brief[\s\S]*Always open draft PRs[\s\S]*carry on, edited$/);
  await finish(thread);
  h.runner.send(thread, '/clear');
  await tick();
  await finish(thread);
  h.runner.send(thread, 'fresh');
  await tick();
  assert.match(last(), /^Note from Threadbear: here is this session's memory brief[\s\S]*Always open draft PRs[\s\S]*fresh$/);
});

test("runner: after Claude's /clear with nothing sent by message, its system prompt still has it all", async () => {
  const { h, vault, create, finish } = vaultRunner();
  vault.write('global/MEMORY.md', '- GLOBAL_MEMORY');
  const thread = create('start');
  await tick();
  await finish(thread);
  h.runner.send(thread, '/clear');
  await tick();
  await finish(thread);
  h.runner.send(thread, 'fresh');
  await tick();
  assert.equal(h.adapter.last.sent.at(-1)!.text, 'fresh');
});

test('runner: a message sent into a running turn carries vault news too', async () => {
  const { h, vault, projects, create, last } = await (async () => {
    const r = vaultRunner();
    return { ...r, last: (id: string) => r.h.adapter.sessions.filter((x) => x.opts.threadId === id).at(-1)!.sent.at(-1)!.text };
  })();
  const thread = create('a long first turn');
  await tick();
  h.adapter.last.init();
  const p = projects.create({ title: 'Pantry', by: 'mike' });
  vault.writeUserRule(`projects/${p.id}/CREW.md`, '- Always open draft PRs.');
  projects.changeMembership(thread, { add: [p.id], by: 'librarian' });
  h.runner.send(thread, 'and one more thing');
  await tick();
  assert.match(last(thread), /Always open draft PRs[\s\S]*and one more thing$/);
});

test('runner: a fresh start that turns out to resume the old session keeps what that session was told', async () => {
  const { h, thread, p, finish, views, last } = await joinedThread();
  const st = h.runner.threads.get(thread)!;
  const before = { told: [...st.rec.vaultTold!], views: [...st.rec.vaultViews!] };
  // As a first turn cut off before its init: the next start is fresh.
  h.runner.releaseSession(st);
  await tick();
  st.rec.sessionUsed = false;
  h.runner.send(thread, 'carry on');
  await tick();
  const fresh = h.adapter.last;
  assert.equal(fresh.opts.resume, false);
  assert.match(fresh.opts.instructions ?? '', /Always open draft PRs/);
  fresh.sink.exited(new Error(`Claude Code process exited with code 1\nError: Session ID ${fresh.opts.sessionId} is already in use.`));
  await tick();
  assert.equal(h.adapter.last.opts.resume, true);
  // The retried message itself carries what the old session hadn't had.
  assert.match(last(), /This thread just joined the project below[\s\S]*Always open draft PRs[\s\S]*carry on$/);
  assert.deepEqual(st.rec.vaultTold, [p.id]);
  assert.deepEqual(views(thread)!.slice(0, before.views.length), before.views);
  await finish(thread);
  h.runner.send(thread, 'next');
  await tick();
  assert.equal(last(), 'next');
});

test('runnerVaultHooks, as main.ts gives them, pass every field of a request on', () => {
  const root = tmp();
  const home = path.join(root, 'Users', 'alex');
  const repo = path.join(home, 'dev', 'app');
  fs.mkdirSync(repo, { recursive: true });
  const vault = new MemoryVault({ dataDir: path.join(root, 'data'), token: 'tok', git: false });
  let prepared = 0;
  const hooks = runnerVaultHooks(vault, { home, prepare: () => prepared++ });
  vault.writeUserRule('projects/p_app/COORDINATOR.md', '- SECRET_COORD_NOTE');
  vault.writeUserRule('projects/p_app/CREW.md', '- Crew rule.');
  vault.write('global/MEMORY.md', '- GLOBAL_MEMORY');
  assert.equal(prepared, 0);
  const whole = hooks.memoryBrief({ cwd: repo }, { projectIds: ['p_app'] })!;
  assert.match(whole.text!, /Crew rule/);
  assert.doesNotMatch(whole.text!, /SECRET_COORD_NOTE/);
  assert.equal(prepared, 1);
  const joined = hooks.memoryBrief({ cwd: repo }, { projectIds: ['p_app'], projectsOnly: true })!;
  assert.match(joined.text!, /Crew rule/);
  assert.doesNotMatch(joined.text!, /GLOBAL_MEMORY|SECRET_COORD_NOTE/);
  assert.deepEqual(hooks.memoryBrief({ cwd: repo }, { projectIds: ['p_none'], projectsOnly: true }), {}, 'on, nothing to say');
  assert.equal(hooks.memoryViewInUse(whole.view!), true);
  assert.equal(hooks.memoryViewInUse('0'.repeat(32)), false);
});

test('runner: vault news a crash cut off before its turn completed goes again on the next runner', async () => {
  const { h, thread, last } = await joinedThread();
  h.runner.send(thread, 'carry on');
  await tick();
  assert.match(last(), /Always open draft PRs/);
  assert.equal(h.runner.threads.get(thread)!.rec.vaultInFlight, true);
  h.runner.flush();
  // The runner dies mid-turn (no shutdown); a new one loads the same data dir.
  const h2 = h.restart();
  const rec = h2.runner.threads.get(thread)!.rec;
  assert.equal(rec.vaultTold, undefined);
  assert.equal(rec.vaultInFlight, undefined);
  h2.runner.send(thread, 'next');
  await tick();
  const sent = h2.adapter.sessions.filter((x) => x.opts.threadId === thread).at(-1)!.sent.at(-1)!.text;
  assert.match(sent, /^Note from Threadbear: here is this session's memory brief[\s\S]*Always open draft PRs[\s\S]*next$/);
});

test('a repair racing another runner ends with a good view and no folder left aside', () => {
  const root = tmp();
  const home = path.join(root, 'Users', 'alex');
  const repo = path.join(home, 'dev', 'app');
  fs.mkdirSync(repo, { recursive: true });
  const dataDir = path.join(root, 'data');
  const a = new MemoryVault({ dataDir, token: 'tok', git: false });
  const b = new MemoryVault({ dataDir, token: 'tok', git: false });
  a.write('global/MEMORY.md', '- shared memory');
  const view = a.sessionBrief({ cwd: repo, home, projectIds: [] })!.view!;
  const dir = path.join(a.viewsDir, view);
  const file = path.join(dir, 'global', 'MEMORY.md');
  fs.chmodSync(file, 0o644);
  fs.writeFileSync(file, 'TAMPERED');
  // B moves the broken folder aside, and A puts a good copy in place before
  // B's own goes in, so B's rename fails (Neon, 1 Dec).
  const rename = fs.renameSync;
  let raced = false;
  fs.renameSync = (from: fs.PathLike, to: fs.PathLike) => {
    rename(from, to);
    if (raced || String(from) !== dir || !String(to).includes('.tmp-old-')) return;
    raced = true;
    assert.equal(a.sessionBrief({ cwd: repo, home, projectIds: [] })!.view, view);
  };
  try {
    assert.equal(b.sessionBrief({ cwd: repo, home, projectIds: [] })?.view, view);
  } finally {
    fs.renameSync = rename;
  }
  assert.ok(raced);
  assert.equal(fs.readFileSync(file, 'utf8'), '- shared memory');
  assert.deepEqual(fs.readdirSync(a.viewsDir), [view], 'nothing left aside');
});

// A long index in a brief. Until 10 Dec 2026 it was cut at a size with
// nothing to say so, and new entries go at the end: ~/dev/me/misc showed 43
// of its 253, the newest never.
const indexOf = (n: number): string => `# Memory\n\n${Array.from({ length: n }, (_, i) => `- [Topic ${i}](topics/topic-${i}.md) — what was learned about thing ${i}, in a line about as long as a real one is`).join('\n')}\n`;

test('brief index: one that fits goes whole, as written', () => {
  const idx = indexOf(20);
  assert.equal(clipIndex(idx, 6_000, 'global/MEMORY.md'), idx.trim());
});

const namesOf = (out: string): string[] => {
  const line = out.split('\n').find((l) => / by name only \(/.test(l));
  return line ? line.slice(line.indexOf('): ') + 3).split(', ') : [];
};

test('brief index: a long one shows its newest entries whole, the older by name, and says so', () => {
  const out = clipIndex(indexOf(250), 6_000, 'repos/x/MEMORY.md');
  const lines = out.split('\n');
  assert.equal(lines[0], '# Memory');
  // Newest first, each whole: no entry is cut part-way.
  const whole = lines.filter((l) => l.startsWith('- ['));
  assert.ok(whole.length > 30, `${whole.length} whole entries`);
  assert.equal(lines[2], `(Too long to show whole: 250 entries. The newest ${whole.length} are below, newest first. The full list is repos/x/MEMORY.md.)`);
  whole.forEach((l, i) => assert.match(l, new RegExp(`topic-${249 - i}\\.md\\) — .* real one is$`)));
  // Every older one is still named, the newest of them first.
  const listed = namesOf(out);
  assert.equal(listed.length, 250 - whole.length);
  assert.equal(listed[0], `topic-${249 - whole.length}`);
  assert.equal(listed.at(-1), 'topic-0');
  assert.match(out, /^Older entries, by name only \(a plain name is topics\/<name>\.md beside this index, one ending \.md a path from it; repos\/x\/MEMORY\.md says what each is about\): /m);
  assert.doesNotMatch(out, /more entr(y is|ies are) /);
  assert.equal(clipIndex(indexOf(250), 6_000, 'repos/x/MEMORY.md'), out, 'the same index gives the same brief');
});

test('brief index: names stop where they stop fitting, and the rest are counted', () => {
  // A long name part-way down: nothing older is named past it, so the names stay the newest.
  const idx = `${indexOf(100)}- [Long](topics/${'n'.repeat(300)}.md) — an older entry with a long name\n${indexOf(100).split('\n').slice(2).join('\n')}`;
  const out = clipIndex(idx, 6_000, 'global/MEMORY.md', 500);
  const whole = out.split('\n').filter((l) => l.startsWith('- [')).length;
  const listed = namesOf(out);
  assert.ok(listed.join(', ').length <= 500);
  listed.forEach((n, i) => assert.equal(n, `topic-${99 - whole - i}`));
  const more = Number(/^\((\d+) more entries are only in global\/MEMORY\.md\.\)$/m.exec(out)![1]);
  assert.equal(whole + listed.length + more, 201);
});

test('brief index: one runaway entry is shown cut, and takes no room from the others', () => {
  const idx = `${indexOf(250)}- [Runaway](topics/runaway.md) — ${'y'.repeat(9_000)}\n\nA closing paragraph, after a blank line.\n`;
  const out = clipIndex(idx, 6_000, 'global/MEMORY.md');
  const lines = out.split('\n');
  assert.equal(lines[3], 'A closing paragraph, after a blank line.', 'an item of its own, not part of the entry above it');
  assert.match(lines[4]!, /^- \[Runaway\]\(topics\/runaway\.md\) — y{500,580}… \(cut for length: the rest is in global\/MEMORY\.md\)$/);
  assert.match(lines[5]!, /topic-249\.md/);
  assert.ok(lines.filter((l) => l.startsWith('- [Topic')).length > 25);
  // Nothing fits whole: it says so, and doesn't call the newest "older".
  const tiny = clipIndex(indexOf(30), 200, 'global/MEMORY.md');
  assert.match(tiny, /^# Memory\n\n\(Too long to show whole: 30 entries\. The full list is global\/MEMORY\.md\.\)\nEntries, newest first, by name only \(.*\): topic-29, topic-28, /);
});

test('brief index: every file an entry links to is named, and only plain paths', () => {
  const old = ['- [Both](../../global/topics/setup.md) and [local](topics/local-setup.md) — two links', '- [Legacy](old-note.md) — beside the index', '- [Odd](a,b%20x.md) — not a plain path', '- [Bare](notes) — not a file', '- a note with no link'].join('\n');
  const out = clipIndex(`# Memory\n\n${old}\n${indexOf(250).split('\n').slice(2).join('\n')}`, 6_000, 'projects/p/MEMORY.md');
  assert.deepEqual(namesOf(out).slice(-3), ['old-note.md', '../../global/topics/setup.md', 'local-setup']);
  assert.match(out, /^\(3 more entries are only in projects\/p\/MEMORY\.md\.\)$/m);

  // Another scope's topic is a path, never a name here; nor is the tail of a URL or of a path in plain words.
  const others = ['- [Repo](../../repos/~-dev-me-app/topics/setup.md) and [local](topics/local.md)', '- [Docs](https://example.com/topics/setup.md) — a web page', '- See ../../global/topics/setup.md for it', '- Plain words naming topics/worded.md here'].join('\n');
  const named = namesOf(clipIndex(`# Memory\n\n${others}\n${indexOf(250).split('\n').slice(2).join('\n')}`, 6_000, 'projects/p/MEMORY.md'));
  assert.deepEqual(named.slice(-3), ['worded', '../../repos/~-dev-me-app/topics/setup.md', 'local']);
});

test('brief index: an indented list, nested bullets and loose spacing', () => {
  // Indented by a space: still one list, newest first.
  const indented = indexOf(250)
    .split('\n')
    .map((l) => (l.startsWith('- ') ? ` ${l}` : l))
    .join('\n');
  const out = clipIndex(indented, 6_000, 'global/MEMORY.md');
  assert.match(out.split('\n')[3]!, /^ - \[Topic 249\]/);
  assert.equal(namesOf(out).at(-1), 'topic-0');
  // The same with no heading: its first line's indent isn't lost.
  const bare = clipIndex(indented.split('\n').slice(2).join('\n'), 6_000, 'global/MEMORY.md');
  assert.match(bare.split('\n')[1]!, /^ - \[Topic 249\]/);
  assert.equal(namesOf(bare).at(-1), 'topic-0');

  // A nested bullet and a continuation line stay with their entry, and its topic is named with it.
  const nested = `${indexOf(100)}- [Parent](topics/parent.md) — first line\n  and its second line\n  - [Child](topics/child.md) — nested\n`;
  assert.match(clipIndex(nested, 6_000, 'global/MEMORY.md'), /- \[Parent\]\(topics\/parent\.md\) — first line\n {2}and its second line\n {2}- \[Child\]\(topics\/child\.md\) — nested\n- \[Topic 99\]/);
  assert.deepEqual(namesOf(clipIndex(`${nested}${indexOf(100).split('\n').slice(2).join('\n')}`, 6_000, 'global/MEMORY.md')).filter((n) => /parent|child/.test(n)), ['parent', 'child']);

  // Only its blank lines put it over: shown whole, in its own order, with no note.
  const loose = `# Memory\n\n${Array.from({ length: 40 }, (_, i) => `- [T${i}](topics/t-${i}.md) — short`).join(`\n${'\n'.repeat(200)}`)}`;
  assert.ok(loose.length > 6_000);
  assert.equal(clipIndex(loose, 6_000, 'global/MEMORY.md'), `# Memory\n\n${Array.from({ length: 40 }, (_, i) => `- [T${i}](topics/t-${i}.md) — short`).join('\n')}`);
});

test('brief index: one in sections, or prose, is cut at a line end and says how much is left', () => {
  const sectioned = `# Memory\n\n## Old\n${indexOf(60).split('\n').slice(2).join('\n')}## New\n${indexOf(60).split('\n').slice(2).join('\n')}`;
  const out = clipIndex(sectioned, 6_000, 'global/MEMORY.md');
  assert.ok(out.startsWith('# Memory\n\n## Old\n- [Topic 0]'));
  const last = out.split('\n').at(-1)!;
  assert.match(last, /^\(Cut here for length: \d+ more lines in global\/MEMORY\.md\.\)$/);
  assert.match(out.split('\n').at(-2)!, /real one is$/, 'the line before the cut is whole');

  const notes = Array.from({ length: 200 }, (_, i) => `- Decision ${i}: something agreed, with its reason, about so long.`).join('\n');
  const cut = clipProse(notes, 6_000, 'projects/p/NOTES.md');
  assert.ok(cut.length <= 6_100);
  const shown = cut.split('\n').filter((l) => l.startsWith('- Decision')).length;
  assert.match(cut, new RegExp(`\\(Cut here for length: ${200 - shown} more lines in projects/p/NOTES\\.md\\.\\)$`));
  assert.equal(clipProse('short', 6_000, 'projects/p/NOTES.md'), 'short');
  // A rule that is one long line: most of it, not just the heading above it.
  const para = clipProse(`# Crew\n${'word '.repeat(1_400)}`, 6_000);
  assert.ok(para.length > 5_900 && para.length < 6_100);
  assert.match(para, /^# Crew\nword word .*…\n\(Cut here for length\.\)$/);
});

test('memoryVault.dream starts the Dreamer pass and returns immediately with running status', async () => {
  const vault = new MemoryVault({ dataDir: tmp(), token: 'tok', git: false });
  let running = false;
  let started = 0;
  let release: () => void = () => {};
  let finished: () => void = () => {};
  const done = new Promise<void>((resolve) => {
    finished = resolve;
  });
  const errors: unknown[] = [];
  const methods = memoryVaultMethods({
    vault,
    ensureImported: () => {},
    dreamStatus: () => ({ running, pendingThreads: 0 }),
    dreamNow: () => {
      started++;
      running = true;
      return new Promise<void>((resolve) => {
        release = resolve;
      }).finally(() => {
        running = false;
        finished();
      });
    },
    onDreamError: (e) => errors.push(e),
    publish: () => {},
  });

  const reply = await Promise.race([
    Promise.resolve(methods['memoryVault.dream']!({})),
    new Promise<string>((resolve) => setImmediate(() => resolve('not-immediate'))),
  ]);
  assert.notEqual(reply, 'not-immediate', 'memoryVault.dream must not block on the full Dreamer pass');
  assert.equal(started, 1);
  assert.deepEqual((reply as { memoryVault: { dreamer?: { running: boolean; pendingThreads: number } } }).memoryVault.dreamer, {
    running: true,
    pendingThreads: 0,
  });
  release();
  await done;
  assert.equal(running, false);
  assert.equal(errors.length, 0);

  // A rejected pass reports through onDreamError instead of an unhandled rejection.
  let gotError: (e: unknown) => void = () => {};
  const errorReported = new Promise<unknown>((resolve) => {
    gotError = resolve;
  });
  const failing = memoryVaultMethods({
    vault,
    ensureImported: () => {},
    dreamStatus: () => ({ running: false, pendingThreads: 0 }),
    dreamNow: () => Promise.reject(new Error('boom')),
    onDreamError: (e) => {
      errors.push(e);
      gotError(e);
    },
    publish: () => {},
  });
  failing['memoryVault.dream']!({});
  const reported = await errorReported;
  assert.equal(errors.length, 1);
  assert.match(String(reported), /boom/);
});

test('brief index: with no snapshot to read, a cut names no file', () => {
  assert.match(clipProse(Array.from({ length: 300 }, (_, i) => `- Rule ${i}: something to keep to.`).join('\n'), 6_000), /\n\(Cut here for length: \d+ more lines, not shown\.\)$/);
  const out = clipIndex(indexOf(250), 6_000, undefined, 200);
  assert.match(out, /^\(Too long to show whole: 250 entries\. The newest \d+ are below, newest first\.\)$/m);
  assert.match(out, /^Older entries, by name only \(their files could not be made available\): /m);
  assert.match(out, /^\(\d+ more entries are not shown\.\)$/m);
  assert.doesNotMatch(out, /MEMORY\.md/);

  // A rules-only session has no snapshot: its crew rules, cut, point nowhere.
  const dataDir = tmp();
  const home = tmp('tb-home-');
  const vault = new MemoryVault({ dataDir, token: 'test-startup-token' });
  vault.writeUserRule('projects/p_app/CREW.md', `# Crew\n${Array.from({ length: 300 }, (_, i) => `- Rule ${i}: something to keep to.`).join('\n')}\n`);
  const brief = vault.sessionBrief({ cwd: home, home, projectIds: ['p_app'], memoryMode: 'rules-only' })!;
  assert.equal(brief.view, undefined);
  assert.match(brief.text, /\n\(Cut here for length: \d+ more lines, not shown\.\)$/);
  assert.doesNotMatch(brief.text, /CREW\.md/);
});

test('brief index: a session in a folder with a long memory list is shown a memory saved last', () => {
  const dataDir = tmp();
  const home = tmp('tb-home-');
  const repo = path.join(home, 'dev', 'app');
  fs.mkdirSync(repo, { recursive: true });
  const vault = new MemoryVault({ dataDir, token: 'test-startup-token' });
  const folder = repoFolderForCwd(repo, home)!;
  assert.equal(vault.write(`repos/${folder}/MEMORY.md`, `${indexOf(250)}- [Sure guesses](topics/sure-guesses-need-no-card.md) — a sure match needs no card\n`).outcome, 'written');
  assert.equal(vault.write('global/MEMORY.md', `${indexOf(120)}- [Say less](topics/ui-say-less.md) — no repeated captions\n`).outcome, 'written');
  const brief = vault.sessionBrief({ cwd: repo, home, projectIds: [] })!.text;
  assert.match(brief, /^- \[Sure guesses\]\(topics\/sure-guesses-need-no-card\.md\) — a sure match needs no card$/m);
  assert.match(brief, /^- \[Say less\]\(topics\/ui-say-less\.md\) — no repeated captions$/m);
  assert.match(brief, new RegExp(`251 entries\\. .* The full list is repos/${folder}/MEMORY\\.md\\.`));
  assert.match(brief, /Older entries, by name only .*\btopic-0\b/);
  assert.equal(vault.sessionBrief({ cwd: repo, home, projectIds: [] })!.text, brief);
});

// Both reviews of 21 Dec 2026: a vault that couldn't be set up when a session
// started gives no brief, so the session is still owed it, and its next
// message brings the whole of it once the vault can be set up.
test('runner: a session that started while the vault could not be set up gets the whole brief once it can', async () => {
  const { h, vault, create, finish } = vaultRunner({ prepare: (v, userHome) => void v.importLegacyOnce({ home: userHome, claudeDirs: [], projects: [] }) });
  vault.write('global/MEMORY.md', '- OWED_BRIEF_MEMORY');
  // The folder moved aside and a file put in its place.
  const aside = `${vault.dir}.aside`;
  fs.renameSync(vault.dir, aside);
  fs.writeFileSync(vault.dir, 'in the way\n');
  const thread = create('start');
  await tick();
  assert.doesNotMatch(h.adapter.last.opts.instructions ?? '', /OWED_BRIEF_MEMORY/);
  const rec = h.runner.threads.get(thread)!.rec;
  assert.equal(rec.vaultTold, undefined, 'still owed its brief');
  await finish(thread);
  h.runner.send(thread, 'still blocked');
  await tick();
  assert.equal(h.adapter.last.sent.at(-1)!.text, 'still blocked');
  assert.equal(rec.vaultTold, undefined);
  await finish(thread);

  fs.rmSync(vault.dir);
  fs.renameSync(aside, vault.dir);
  h.runner.send(thread, 'carry on');
  await tick();
  const sent = h.adapter.last.sent.at(-1)!.text;
  assert.match(sent, /^Note from Threadbear: here is this session's memory brief/);
  assert.match(sent, /OWED_BRIEF_MEMORY/);
  assert.deepEqual(rec.vaultTold, []);
});
