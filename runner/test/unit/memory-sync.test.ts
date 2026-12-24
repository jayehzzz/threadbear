// Shared memory (memory-sync.ts, docs/protocol/settings.md "Shared memory"): the main
// Mac puts its global CLAUDE.md and memory folders up, the other runners copy
// them into their own logins under their own home, and their agents' saves
// come back as offers that land beside the main Mac's memory, never in it.
// The later tests are the cases a Codex review found on 17 Nov 2026.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { listMemoryAccess, memoryAccessBlocked, setMemoryAccess, type MemoryAccessDeps } from '../../src/memory-access.ts';
import { MemoryVault } from '../../src/memory-vault.ts';
import { folderOf, GLOBAL_PATH, MAX_MEMORY_FILE, MAX_OFFERS_ON_DISK, MEMORY_PATH, memoryAccessFrom, memoryAnyOn, MemorySync, slugOf, type MemoryAccess, type MemoryBackend, type MemorySyncDeps, type MemoryOffer, type MemoryPut, type MemoryRow } from '../../src/memory-sync.ts';

// The backend's side, as convex/memorySync.ts does it: one seq per change,
// only changed rows written, gone rows kept, one offer row per version.
class FakeBackend {
  files = new Map<string, MemoryRow>();
  seq = 0;
  offers: MemoryOffer[] = [];
  nextId = 1;
  // Runs inside an offer call, before it returns (an edit landing mid-request).
  duringOffer?: () => void;
  // Offers that may wait at once (the backend's MAX_OFFERS_PER_RUNNER), and
  // offer calls to fail outright.
  cap = Infinity;
  failOffers = 0;
  // Holds memorySince's answer until released.
  hold?: Promise<void>;
  // Each runner's switch on the main Mac (API 144). None: switched on
  // (tests that aren't about the switch). `noSwitch`: a backend from before
  // API 144, which says nothing of it and chooses nobody.
  access: Record<string, MemoryAccess> = {};
  noSwitch = false;
  // The `after` of each memorySince, and offers from a runner that isn't on
  // (the backend refuses them).
  asked: number[] = [];
  refused = 0;
  // The other runners with a key of their own (each `as(false, id)`), and what
  // the main Mac hears when it asks whether any is switched on: an Error is a
  // failed call, 'unknown' an answer it can't read. Counted, and run before
  // each put (a switch flipped while a pass is under way).
  runners = new Set<string>();
  anyOnSays?: Error | 'unknown';
  anyOnAsked = 0;
  // Whether the runner knows the backend's API yet (sync.ts), and a hook run
  // after each memorySince answer is made (a switch flipped between pages).
  apiKnown = true;
  afterSince?: () => void;
  as(owner: boolean, runnerId: string, vaultSync = false): MemoryBackend {
    if (!owner) this.runners.add(runnerId);
    return {
      owner,
      vaultSync,
      hasSwitch: () => (this.apiKnown ? !this.noSwitch : undefined),
      anyOn: async () => {
        assert.ok(owner, 'only the owner asks');
        this.anyOnAsked++;
        if (this.anyOnSays instanceof Error) throw this.anyOnSays;
        if (this.anyOnSays === 'unknown') return undefined;
        // A backend from before API 144 has no switch: nobody is chosen.
        if (this.noSwitch) return false;
        return [...this.runners].some((id) => (this.access[id] ?? 'on') === 'on');
      },
      put: async (files: MemoryPut[]) => {
        assert.ok(owner, 'only the owner puts');
        let n = 0;
        for (const f of files) {
          assert.match(f.path, MEMORY_PATH);
          const row = this.files.get(f.path);
          if (f.gone) {
            if (!row || row.gone) continue;
            this.files.set(f.path, { path: f.path, hash: f.hash, text: '', gone: true, seq: ++this.seq });
          } else {
            if (row && !row.gone && row.hash === f.hash) continue;
            this.files.set(f.path, { path: f.path, hash: f.hash, text: f.text!, seq: ++this.seq });
          }
          n++;
        }
        return n;
      },
      since: async (after: number) => {
        if (this.hold) await this.hold;
        this.asked.push(after);
        const access = owner || this.noSwitch ? undefined : (this.access[runnerId] ?? 'on');
        if (access === 'off' || access === 'unset') return { rows: [], more: false, seq: 0, access };
        const rows = [...this.files.values()].filter((r) => r.seq > after).sort((a, b) => a.seq - b.seq);
        this.afterSince?.();
        return { rows: rows.slice(0, 2), more: rows.length > 2, seq: this.seq, ...(access ? { access } : {}) };
      },
      offer: async (files) => {
        assert.ok(!owner, "the owner's files aren't offers");
        if ((this.access[runnerId] ?? 'on') !== 'on') {
          this.refused++;
          throw new Error("This runner's key can't offer memory until the main Mac switches its memory on.");
        }
        if (this.failOffers > 0) {
          this.failOffers--;
          throw new Error('network');
        }
        for (const f of files) {
          if (this.offers.some((o) => o.runnerId === runnerId && o.path === f.path && o.hash === f.hash)) continue;
          if (this.offers.filter((o) => o.runnerId === runnerId).length >= this.cap) throw new Error('200 offers already waiting for the main Mac');
          this.offers.push({ id: String(this.nextId++), runnerId, ...f, at: Date.now() });
        }
        this.duringOffer?.();
        this.duringOffer = undefined;
      },
      offers: async () => {
        assert.ok(owner);
        return this.offers.slice(0, 20);
      },
      take: async (taken) => {
        this.offers = this.offers.filter((o) => !taken.some((t) => t.id === o.id && t.hash === o.hash));
      },
    };
  }
}

type Mac = { root: string; home: string; data: string; claude: string[]; codex: string[] };

function mac(name: string, extraLogins = 0, codex = false): Mac {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `tb-mem-${name}-`)));
  const home = path.join(root, 'Users', name);
  const data = path.join(root, 'data');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(data, { recursive: true });
  const claude = [path.join(home, '.claude')];
  for (let i = 1; i <= extraLogins; i++) claude.push(addLogin({ root, home, data, claude, codex: [] }, i));
  if (codex) fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  return { root, home, data, claude, codex: [] };
}

function addLogin(m: Mac, i: number): string {
  const d = path.join(m.root, 'accounts', `claude-${i}`);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

function memDir(m: Mac, dir: string, rel: string): string {
  return path.join(dir, 'projects', slugOf(rel, m.home), 'memory');
}

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function read(file: string): string | undefined {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

// Every offer the main Mac saved for a runner and path, by text.
function saved(m: Mac, runner: string, p: string): string[] {
  const dir = path.join(m.data, 'memory-offers', runner, ...p.split('/'));
  try {
    return fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).sort();
  } catch {
    return [];
  }
}

const quiet = { info() {}, warn() {}, debug() {} };

function syncFor(m: Mac, opts: { scrub?: (t: string) => string; log?: MemorySyncDeps['log'] } = {}): MemorySync {
  return new MemorySync({
    home: m.home,
    dataDir: m.data,
    claudeDirs: () => m.claude,
    codexDirs: () => m.codex,
    scrub: opts.scrub ?? ((t) => t),
    log: opts.log ?? quiet,
    setTimer: () => ({}),
  });
}

// The main Mac and one other runner, both attached to one backend.
function pair(otherLogins = 0, codex = false) {
  const backend = new FakeBackend();
  const m5 = mac('m5mike');
  const bruce = mac('bruce', otherLogins, codex);
  const owner = syncFor(m5);
  owner.attach(backend.as(true, 'm5'));
  const other = syncFor(bruce);
  other.attach(backend.as(false, 'bruce'));
  const misc = memDir(m5, m5.claude[0]!, '~-dev-me-misc');
  const there = (dir = bruce.claude[0]!) => memDir(bruce, dir, '~-dev-me-misc');
  const both = async () => {
    await owner.tick();
    await other.tick();
  };
  return { backend, m5, bruce, owner, other, misc, there, both };
}

test("the runner's path rule is the backend's", () => {
  const convex = fs.readFileSync(path.join(import.meta.dirname, '../../../convex/memorySync.ts'), 'utf8');
  const m = convex.match(/export const MEMORY_PATH = (\/.*\/);/);
  assert.ok(m, 'found the backend rule');
  assert.equal(m![1], String(MEMORY_PATH));
  for (const ok of ['global/CLAUDE.md', 'memory/~/MEMORY.md', 'memory/~-dev-me-misc/claude-accounts.md']) assert.match(ok, MEMORY_PATH);
  for (const bad of ['memory/~-dev/../x.md', 'memory/dev/x.md', 'memory/~-dev/sub/x.md', 'memory/~-dev/.x.md', 'global/AGENTS.md', 'memory/~-dev/x.txt']) assert.doesNotMatch(bad, MEMORY_PATH);
});

test('folders under home travel as ~ paths; ~/Library and the rest stay put', () => {
  assert.equal(folderOf('-Users-m5-mike-dev-me-misc', '/Users/m5-mike'), '~-dev-me-misc');
  assert.equal(folderOf('-Users-m5-mike', '/Users/m5-mike'), '~');
  assert.equal(folderOf('-Users-m5-mike-Library-Application-Support-Claude-x', '/Users/m5-mike'), undefined);
  assert.equal(folderOf('-private-tmp', '/Users/m5-mike'), undefined);
  assert.equal(folderOf('-Users-m5-mike2-dev', '/Users/m5-mike'), undefined);
  assert.equal(slugOf('~-dev-me-misc', '/Users/bruce'), '-Users-bruce-dev-me-misc');
  assert.equal(slugOf('~', '/Users/bruce'), '-Users-bruce');
});

test("the main Mac's memory reaches every login on another runner, under its own home, and changes follow", async () => {
  const { backend, m5, bruce, owner, misc, there, both } = pair(1, true);
  write(path.join(m5.home, '.claude', 'CLAUDE.md'), '# I talk, I dont type\n');
  write(path.join(misc, 'MEMORY.md'), '- [Bruce](bruce.md)\n');
  write(path.join(misc, 'bruce.md'), 'Bruce is a Mac mini\n');
  write(path.join(misc, 'old.md'), 'going\n');
  write(path.join(memDir(m5, m5.claude[0]!, '~-Library-Application-Support-Claude-scratch'), 'x.md'), 'scratch\n');
  write(path.join(m5.claude[0]!, 'projects', '-private-tmp', 'memory', 'y.md'), 'tmp\n');

  await both();
  assert.deepEqual([...backend.files.keys()].sort(), [GLOBAL_PATH, 'memory/~-dev-me-misc/MEMORY.md', 'memory/~-dev-me-misc/bruce.md', 'memory/~-dev-me-misc/old.md']);
  for (const dir of bruce.claude) {
    assert.equal(read(path.join(dir, 'CLAUDE.md')), '# I talk, I dont type\n');
    assert.equal(read(path.join(there(dir), 'bruce.md')), 'Bruce is a Mac mini\n');
  }
  assert.equal(read(path.join(bruce.home, '.codex', 'AGENTS.md')), '# I talk, I dont type\n');
  assert.equal(backend.offers.length, 0, 'what it wrote down is not offered back');

  // An edit and a delete on the main Mac.
  write(path.join(misc, 'bruce.md'), 'Bruce is a Mac mini with 8 GB\n');
  fs.rmSync(path.join(misc, 'old.md'));
  await both();
  assert.equal(read(path.join(there(), 'bruce.md')), 'Bruce is a Mac mini with 8 GB\n');
  assert.equal(read(path.join(there(), 'old.md')), undefined);
  assert.equal(backend.offers.length, 0);
  // Nothing changed: nothing more goes up.
  const seq = backend.seq;
  await owner.tick();
  assert.equal(backend.seq, seq);
});

test("another runner's saves come back as offers beside the main Mac's memory, never in it", async () => {
  const { backend, m5, misc, there, both, other, owner } = pair();
  write(path.join(misc, 'MEMORY.md'), 'index v1\n');
  await both();

  write(path.join(there(), 'new.md'), 'learned on bruce\n');
  write(path.join(there(), 'MEMORY.md'), 'index v1 + bruce line\n');
  await other.tick();
  assert.deepEqual(backend.offers.map((o) => o.path).sort(), ['memory/~-dev-me-misc/MEMORY.md', 'memory/~-dev-me-misc/new.md']);
  await other.tick();
  assert.equal(backend.offers.length, 2, 'each version offered once');
  // Its own edit stays until the main Mac has a newer version.
  assert.equal(read(path.join(there(), 'MEMORY.md')), 'index v1 + bruce line\n');

  await owner.tick();
  assert.equal(backend.offers.length, 0, 'taken');
  assert.deepEqual(saved(m5, 'bruce', 'memory/~-dev-me-misc/new.md'), ['learned on bruce\n']);
  assert.equal(read(path.join(misc, 'new.md')), undefined, "the main Mac's memory is untouched");
  assert.equal(read(path.join(misc, 'MEMORY.md')), 'index v1\n');
  assert.equal(backend.files.has('memory/~-dev-me-misc/new.md'), false, 'and nothing of it goes to the other runners');

  write(path.join(misc, 'MEMORY.md'), 'index v2\n');
  await both();
  assert.equal(read(path.join(there(), 'MEMORY.md')), 'index v2\n');
});

test("a file that was there before sync isn't written over, and is offered instead", async () => {
  const { m5, bruce, both, owner } = pair();
  write(path.join(m5.home, '.claude', 'CLAUDE.md'), 'mike global\n');
  write(path.join(bruce.home, '.claude', 'CLAUDE.md'), "bruce's own\n");
  await both();
  await both();
  assert.equal(read(path.join(bruce.home, '.claude', 'CLAUDE.md')), "bruce's own\n");
  write(path.join(m5.home, '.claude', 'CLAUDE.md'), 'mike global v2\n');
  await both();
  await owner.tick();
  assert.equal(read(path.join(bruce.home, '.claude', 'CLAUDE.md')), "bruce's own\n", 'still left alone');
  assert.deepEqual(saved(m5, 'bruce', GLOBAL_PATH), ["bruce's own\n"]);
  assert.equal(read(path.join(m5.home, '.claude', 'CLAUDE.md')), 'mike global v2\n');
});

test('secrets are masked before anything goes up', async () => {
  const backend = new FakeBackend();
  const m5 = mac('m5mike');
  write(path.join(m5.home, '.claude', 'CLAUDE.md'), 'token sk-live-123\n');
  const owner = syncFor(m5, { scrub: (t) => t.replace(/sk-live-\d+/g, '[secret]') });
  owner.attach(backend.as(true, 'm5'));
  // A computer switched on to get it.
  backend.as(false, 'bruce');
  await owner.tick();
  assert.equal(backend.files.get(GLOBAL_PATH)?.text, 'token [secret]\n');
});

test('a file too big to read, or not a file, is left alone even the first time', async () => {
  const { m5, bruce, both } = pair();
  write(path.join(m5.home, '.claude', 'CLAUDE.md'), 'mike global\n');
  const big = 'x'.repeat(MAX_MEMORY_FILE + 1);
  write(path.join(bruce.home, '.claude', 'CLAUDE.md'), big);
  await both();
  assert.equal(read(path.join(bruce.home, '.claude', 'CLAUDE.md')), big);
});

test("two logins' different edits of one file both reach the main Mac", async () => {
  const { m5, misc, there, both, bruce, owner, other } = pair(1);
  write(path.join(misc, 'a.md'), 'v1\n');
  await both();
  write(path.join(there(bruce.claude[0]!), 'a.md'), 'edit in login A\n');
  write(path.join(there(bruce.claude[1]!), 'a.md'), 'edit in login B\n');
  write(path.join(misc, 'a.md'), 'v2\n');
  await owner.tick();
  await other.tick();
  await owner.tick();
  assert.deepEqual(saved(m5, 'bruce', 'memory/~-dev-me-misc/a.md'), ['edit in login A\n', 'edit in login B\n']);
  for (const dir of bruce.claude) assert.equal(read(path.join(there(dir), 'a.md')), 'v2\n');
});

test('an edit that lands while its older version is being offered is not written over', async () => {
  const { backend, m5, misc, there, both, owner, other } = pair();
  write(path.join(misc, 'a.md'), 'v1\n');
  await both();
  write(path.join(there(), 'a.md'), 'edit B\n');
  write(path.join(misc, 'a.md'), 'v2\n');
  await owner.tick();
  backend.duringOffer = () => write(path.join(there(), 'a.md'), 'edit C\n');
  await other.tick();
  assert.equal(read(path.join(there(), 'a.md')), 'edit C\n', 'C survives this pass');
  await other.tick();
  await owner.tick();
  assert.deepEqual(saved(m5, 'bruce', 'memory/~-dev-me-misc/a.md'), ['edit B\n', 'edit C\n']);
  assert.equal(read(path.join(there(), 'a.md')), 'v2\n', 'and is replaced once offered');
});

test('the main Mac stops taking offers once memory-offers is full', async () => {
  const { backend, m5, there, both, other, owner } = pair();
  await both();
  write(path.join(m5.data, 'memory-offers', 'bruce', 'filler'), 'x'.repeat(MAX_OFFERS_ON_DISK + 1));
  write(path.join(there(), 'new.md'), 'learned\n');
  await other.tick();
  await owner.tick();
  assert.equal(backend.offers.length, 1, 'left waiting in the backend');
  fs.rmSync(path.join(m5.data, 'memory-offers', 'bruce', 'filler'));
  await owner.tick();
  assert.equal(backend.offers.length, 0);
});

test("a link out of the logins' folders isn't followed for writes or deletes", async () => {
  const { m5, bruce, misc, both } = pair();
  const outside = path.join(bruce.root, 'outside');
  fs.mkdirSync(outside, { recursive: true });
  fs.symlinkSync(outside, path.join(bruce.home, '.claude', 'projects'));
  write(path.join(misc, 'a.md'), 'v1\n');
  await both();
  assert.deepEqual(fs.readdirSync(outside), []);
  void m5;
});

test('a login added later, and a synced file deleted by hand, catch up with no change on the main Mac', async () => {
  const { bruce, misc, there, both, other, m5 } = pair(0, false);
  write(path.join(m5.home, '.claude', 'CLAUDE.md'), 'mike global\n');
  write(path.join(misc, 'a.md'), 'v1\n');
  await both();
  bruce.claude.push(addLogin(bruce, 1));
  fs.mkdirSync(path.join(bruce.home, '.codex'));
  fs.rmSync(path.join(there(), 'a.md'));
  await other.tick();
  assert.equal(read(path.join(there(bruce.claude[1]!), 'a.md')), 'v1\n');
  assert.equal(read(path.join(bruce.claude[1]!, 'CLAUDE.md')), 'mike global\n');
  assert.equal(read(path.join(bruce.home, '.codex', 'AGENTS.md')), 'mike global\n');
  assert.equal(read(path.join(there(), 'a.md')), 'v1\n');
});

test("an edit to Codex's AGENTS.md is offered; a file already matching is never deleted", async () => {
  const { m5, bruce, misc, there, both, owner } = pair(0, true);
  write(path.join(m5.home, '.claude', 'CLAUDE.md'), 'mike global\n');
  write(path.join(there(), 'same.md'), 'same\n');
  write(path.join(misc, 'same.md'), 'same\n');
  await both();
  write(path.join(bruce.home, '.codex', 'AGENTS.md'), 'codex edit\n');
  fs.rmSync(path.join(misc, 'same.md'));
  await both();
  await owner.tick();
  assert.deepEqual(saved(m5, 'bruce', GLOBAL_PATH), ['codex edit\n']);
  assert.equal(read(path.join(there(), 'same.md')), 'same\n', 'it was there before sync, so it stays');
});

test('a stopped runner does nothing more', async () => {
  const { backend, misc, other, owner } = pair();
  write(path.join(misc, 'a.md'), 'v1\n');
  owner.stop();
  await owner.tick();
  assert.equal(backend.files.size, 0);
  void other;
});

// Round two of the review.

test('a flood of empty offers still fills the quota on the main Mac', async () => {
  const { backend, m5, there, both, other, owner } = pair();
  await both();
  const dir = path.join(m5.data, 'memory-offers', 'bruce', 'memory', '~');
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 0; i < MAX_OFFERS_ON_DISK / 4096 + 10; i++) fs.writeFileSync(path.join(dir, `e${i}.md`), '');
  write(path.join(there(), 'new.md'), 'learned\n');
  await other.tick();
  await owner.tick();
  assert.equal(backend.offers.length, 1, 'not taken: empty files count as a block each');
});

test('a folder relinked after sync wrote there is never deleted from', async () => {
  const { bruce, misc, there, both } = pair();
  write(path.join(misc, 'a.md'), 'v1\n');
  await both();
  assert.equal(read(path.join(there(), 'a.md')), 'v1\n');
  const outside = path.join(bruce.root, 'outside');
  fs.renameSync(path.join(bruce.home, '.claude', 'projects'), outside);
  fs.symlinkSync(outside, path.join(bruce.home, '.claude', 'projects'));
  fs.rmSync(path.join(misc, 'a.md'));
  await both();
  assert.equal(read(path.join(outside, slugOf('~-dev-me-misc', bruce.home), 'memory', 'a.md')), 'v1\n');
});

test("more new files than the backend will hold don't stop the main Mac's memory coming down, nor get sent again", async () => {
  const { backend, misc, there, both, other, owner, m5 } = pair();
  backend.cap = 200;
  write(path.join(misc, 'a.md'), 'v1\n');
  await both();
  for (let i = 0; i < 201; i++) write(path.join(there(), `n${i}.md`), `note ${i}\n`);
  write(path.join(misc, 'a.md'), 'v2\n');
  await both();
  assert.equal(backend.offers.length, 200);
  assert.equal(read(path.join(there(), 'a.md')), 'v2\n', 'still applied');
  await owner.tick();
  await other.tick();
  await owner.tick();
  // 20 + 20 taken, and only the one that didn't fit was sent again.
  assert.equal(backend.offers.length, 200 - 40 + 1);
  void m5;
});

test("a pre-existing file whose offer failed is offered on a later pass", async () => {
  const { backend, m5, bruce, owner, other } = pair();
  write(path.join(m5.home, '.claude', 'CLAUDE.md'), 'mike global\n');
  write(path.join(bruce.home, '.claude', 'CLAUDE.md'), "bruce's own\n");
  await owner.tick();
  backend.failOffers = 1;
  await other.tick();
  assert.equal(backend.offers.length, 0);
  await other.tick();
  assert.deepEqual(backend.offers.map((o) => o.text), ["bruce's own\n"]);
  assert.equal(read(path.join(bruce.home, '.claude', 'CLAUDE.md')), "bruce's own\n");
});

test('a runner stopped mid-pass writes nothing after its backend answers', async () => {
  const { backend, misc, there, owner, other, bruce } = pair();
  write(path.join(misc, 'a.md'), 'v1\n');
  await owner.tick();
  let release!: () => void;
  backend.hold = new Promise((r) => (release = r));
  const pass = other.tick();
  other.stop();
  release();
  await pass;
  assert.equal(read(path.join(there(), 'a.md')), undefined);
  assert.equal(fs.existsSync(path.join(bruce.data, 'memory-sync.json')), false);
});

// A put that commits but whose answer the main Mac never sees (lost, timed
// out, or dropped by a handover's stop) must go again, or a file changed back
// before the next pass stays on every runner in its newer form for good
// (spec/memory-sync.qnt put_main, the 6-state TLC trace).
test('a put whose answer is lost is sent again: a file deleted meanwhile goes as gone everywhere', async () => {
  const { backend, misc, there, owner, other, both } = pair();
  const file = path.join(misc, 'tmp.md');
  write(file, 'v1\n');
  const real = backend.as(true, 'm5');
  // Scanned and queued, then deleted; the put commits and its answer is lost.
  owner.attach({
    ...real,
    put: async (files) => {
      fs.rmSync(file);
      await real.put(files);
      throw new Error('network');
    },
  });
  await owner.tick();
  assert.equal(backend.files.get('memory/~-dev-me-misc/tmp.md')?.text, 'v1\n');
  await other.tick();
  assert.equal(read(path.join(there(), 'tmp.md')), 'v1\n');
  owner.attach(real);
  await both();
  assert.equal(backend.files.get('memory/~-dev-me-misc/tmp.md')?.gone, true);
  assert.equal(read(path.join(there(), 'tmp.md')), undefined);
});

test('a put whose answer is lost is sent again: a file edited back meanwhile goes up as it is now', async () => {
  const { backend, misc, there, owner, other, both } = pair();
  const file = path.join(misc, 'a.md');
  write(file, 'v1\n');
  await both();
  write(file, 'v2\n');
  const real = backend.as(true, 'm5');
  owner.attach({
    ...real,
    put: async (files) => {
      write(file, 'v1\n');
      await real.put(files);
      throw new Error('network');
    },
  });
  await owner.tick();
  await other.tick();
  assert.equal(read(path.join(there(), 'a.md')), 'v2\n');
  owner.attach(real);
  await both();
  assert.equal(backend.files.get('memory/~-dev-me-misc/a.md')?.text, 'v1\n');
  assert.equal(read(path.join(there(), 'a.md')), 'v1\n');
});

// A file sync wrote, changed here, whose path the main Mac deletes and later
// makes again, is still sync's: offered, then replaced by the main Mac's new
// version, never left alone for good as if it had been there first
// (spec/memory-sync.qnt reconcile, inv_SyncWrittenNeverKept).
test('an edited file whose path the main Mac deletes and makes again is offered, then replaced', async () => {
  const { m5, misc, there, both, other } = pair();
  write(path.join(misc, 'a.md'), 'v1\n');
  await both();
  write(path.join(there(), 'a.md'), 'v1\nedit\n');
  await other.tick();
  fs.rmSync(path.join(misc, 'a.md'));
  await both();
  assert.equal(read(path.join(there(), 'a.md')), 'v1\nedit\n', 'an edit stays while the main Mac has no file');
  write(path.join(misc, 'a.md'), 'v2\n');
  await both();
  await both();
  assert.ok(saved(m5, 'bruce', 'memory/~-dev-me-misc/a.md').includes('v1\nedit\n'));
  assert.equal(read(path.join(there(), 'a.md')), 'v2\n');
});

// spec/memory-sync.qnt reconcile_keepReleased: the delete of a gone path's
// file is skipped when it changes before the delete step, and its record must
// stay with it.
test('a file edited here just before sync deletes its gone path stays sync\'s: offered, then replaced', async () => {
  const { backend, m5, misc, there, both, owner, other } = pair();
  write(path.join(misc, 'a.md'), 'v1\n');
  write(path.join(misc, 'b.md'), 'b\n');
  await both();
  fs.rmSync(path.join(misc, 'a.md'));
  await owner.tick();
  // b.md's offer is the wait between planning a.md's delete and doing it.
  write(path.join(there(), 'b.md'), 'b\nedit\n');
  backend.duringOffer = () => write(path.join(there(), 'a.md'), 'v1\nedit\n');
  await other.tick();
  assert.equal(read(path.join(there(), 'a.md')), 'v1\nedit\n', 'the edit is not deleted');
  write(path.join(misc, 'a.md'), 'v2\n');
  await both();
  await both();
  assert.ok(saved(m5, 'bruce', 'memory/~-dev-me-misc/a.md').includes('v1\nedit\n'));
  assert.equal(read(path.join(there(), 'a.md')), 'v2\n');
});

test("a put answered after a handover's stop is sent again by the next runner", async () => {
  const { backend, m5, misc, there, owner, other } = pair();
  const file = path.join(misc, 'tmp.md');
  write(file, 'v1\n');
  const real = backend.as(true, 'm5');
  // The answer comes back after stop(): this runner writes nothing more.
  owner.attach({
    ...real,
    put: async (files) => {
      const n = await real.put(files);
      fs.rmSync(file);
      owner.stop();
      return n;
    },
  });
  await owner.tick();
  await other.tick();
  assert.equal(read(path.join(there(), 'tmp.md')), 'v1\n');
  const next = syncFor(m5);
  next.attach(real);
  await next.tick();
  await other.tick();
  assert.equal(backend.files.get('memory/~-dev-me-misc/tmp.md')?.gone, true);
  assert.equal(read(path.join(there(), 'tmp.md')), undefined);
});

test('a put the backend turns down leaves nothing marked sent: once the file is deleted nothing more goes', async () => {
  const { backend, misc, owner } = pair();
  const file = path.join(misc, 'new.md');
  write(file, 'v1\n');
  const real = backend.as(true, 'm5');
  let puts = 0;
  // A path the deployed backend doesn't take yet (convex/memorySync.ts badMemoryFile).
  owner.attach({
    ...real,
    put: async () => {
      puts++;
      throw Object.assign(new Error('not a memory path'), { data: { kind: 'badArgs' } });
    },
  });
  await owner.tick();
  assert.equal(puts, 1);
  fs.rmSync(file);
  await owner.tick();
  assert.equal(puts, 1, 'no gone put for a path that never went');
});

test("a file at a gone path that can't be read as sync deletes it stays sync's: offered, then replaced", async () => {
  const { backend, m5, misc, there, both, owner, other } = pair();
  write(path.join(misc, 'a.md'), 'v1\n');
  write(path.join(misc, 'b.md'), 'b\n');
  await both();
  fs.rmSync(path.join(misc, 'a.md'));
  await owner.tick();
  // Mid-write between planning a.md's delete and doing it: too big to read.
  write(path.join(there(), 'b.md'), 'b\nedit\n');
  backend.duringOffer = () => write(path.join(there(), 'a.md'), 'x'.repeat(MAX_MEMORY_FILE + 1));
  await other.tick();
  assert.ok(fs.existsSync(path.join(there(), 'a.md')), 'not deleted');
  write(path.join(there(), 'a.md'), 'v1\nedit\n');
  write(path.join(misc, 'a.md'), 'v2\n');
  await both();
  await both();
  assert.ok(saved(m5, 'bruce', 'memory/~-dev-me-misc/a.md').includes('v1\nedit\n'));
  assert.equal(read(path.join(there(), 'a.md')), 'v2\n');
});

test("a heartbeat during a pass doesn't start a second chain of passes", async () => {
  const backend = new FakeBackend();
  const m = mac('m5mike');
  const timers: (() => void)[] = [];
  const sync = new MemorySync({
    home: m.home,
    dataDir: m.data,
    claudeDirs: () => m.claude,
    codexDirs: () => m.codex,
    scrub: (t) => t,
    log: quiet,
    setTimer: (run) => (timers.push(run), {}),
  });
  const as = backend.as(true, 'm5');
  sync.attach(as);
  assert.equal(timers.length, 1);
  let release!: () => void;
  backend.hold = new Promise((r) => (release = r));
  timers[0]!();
  assert.equal(sync.busy, true, 'the first pass is waiting on the backend');
  // The heartbeat comes round again (every minute) while it waits.
  sync.attach(as);
  release();
  for (let i = 0; i < 200 && sync.busy; i++) await new Promise((r) => setTimeout(r, 5));
  await new Promise((r) => setImmediate(r));
  assert.equal(timers.length, 2, 'one next pass, not two');
  sync.stop();
});

// 16 Dec 2026: which runners get the main Mac's memory is its own switch for
// each (Settings > Runners), not each runner's experiments alone. Mike's
// cloud server held his whole vault with shared memory left off there.

const manifestOf = (m: Mac) => JSON.parse(fs.readFileSync(path.join(m.data, 'memory-sync.json'), 'utf8')) as { after: number; files: Record<string, string>; wrote: Record<string, { path: string; hash: string }>; adopted: Record<string, true>; vaultPulled?: boolean; vaultRows?: boolean; removal?: 'unfinished' | 'done'; wasMain?: true };
const cached = (m: Mac) => fs.existsSync(path.join(m.data, 'memory-cache'));

test("a runner the main Mac hasn't chosen gets nothing, writes nothing and offers nothing; one chosen gets it all", async () => {
  const { backend, m5, bruce, misc, there, both } = pair();
  backend.access.bruce = 'unset';
  write(path.join(m5.home, '.claude', 'CLAUDE.md'), 'mike global\n');
  write(path.join(misc, 'MEMORY.md'), 'index v1\n');
  write(path.join(there(), 'own.md'), "bruce's own note\n");
  await both();
  await both();
  assert.equal(read(path.join(bruce.home, '.claude', 'CLAUDE.md')), undefined);
  assert.equal(read(path.join(there(), 'MEMORY.md')), undefined);
  assert.equal(cached(bruce), false, 'nothing kept in the cache either');
  assert.equal(fs.existsSync(path.join(bruce.data, 'memory-sync.json')), false, 'and nothing recorded');
  assert.deepEqual([backend.offers.length, backend.refused], [0, 0], 'its own notes stay with it');

  backend.access.bruce = 'on';
  // The main Mac puts its memory up once it has someone to give it to.
  await both();
  assert.equal(read(path.join(bruce.home, '.claude', 'CLAUDE.md')), 'mike global\n');
  assert.equal(read(path.join(there(), 'MEMORY.md')), 'index v1\n');
  assert.deepEqual(backend.offers.map((o) => o.path), ['memory/~-dev-me-misc/own.md'], 'and now its own note is offered');
});

test("never chosen leaves a copy from before as it is: nothing new comes, nothing goes, nothing is offered", async () => {
  const { backend, m5, bruce, misc, there, both } = pair();
  write(path.join(m5.home, '.claude', 'CLAUDE.md'), 'mike global\n');
  write(path.join(misc, 'MEMORY.md'), 'index v1\n');
  write(path.join(misc, 'old.md'), 'going\n');
  // A backend from before the switch says nothing, and every runner gets the files.
  await both();
  assert.equal(read(path.join(there(), 'old.md')), 'going\n');
  const before = manifestOf(bruce);

  // The backend updates: nobody has chosen for bruce.
  backend.access.bruce = 'unset';
  write(path.join(m5.home, '.claude', 'CLAUDE.md'), 'mike global v2\n');
  fs.rmSync(path.join(misc, 'old.md'));
  write(path.join(there(), 'MEMORY.md'), 'index v1 + bruce line\n');
  write(path.join(there(), 'new.md'), 'learned on bruce\n');
  await both();
  await both();
  assert.equal(read(path.join(bruce.home, '.claude', 'CLAUDE.md')), 'mike global\n', 'not updated');
  assert.equal(read(path.join(there(), 'old.md')), 'going\n', 'not deleted');
  assert.equal(read(path.join(there(), 'MEMORY.md')), 'index v1 + bruce line\n');
  assert.deepEqual([backend.offers.length, backend.refused], [0, 0]);
  assert.deepEqual(manifestOf(bruce), before, 'what it recorded is as it was');
  assert.equal(cached(bruce), true);

  // Chosen: it carries on from where it was, its edit offered first.
  backend.access.bruce = 'on';
  await both();
  assert.equal(read(path.join(bruce.home, '.claude', 'CLAUDE.md')), 'mike global v2\n');
  assert.equal(read(path.join(there(), 'old.md')), undefined);
  assert.equal(read(path.join(there(), 'MEMORY.md')), 'index v1 + bruce line\n', 'its edit stays until the main Mac has a newer version');
  assert.deepEqual(backend.offers.map((o) => o.path).sort(), ['memory/~-dev-me-misc/MEMORY.md', 'memory/~-dev-me-misc/new.md']);
});

test("switched off, a runner removes what sync wrote and nothing else, and switched on again starts from the beginning", async () => {
  const { backend, m5, bruce, misc, there, both, other } = pair(1, true);
  backend.access.bruce = 'on';
  write(path.join(m5.home, '.claude', 'CLAUDE.md'), 'mike global\n');
  write(path.join(misc, 'MEMORY.md'), 'index v1\n');
  write(path.join(misc, 'topic.md'), 'a topic\n');
  write(path.join(misc, 'same.md'), 'the same on both\n');
  // There before sync: one of bruce's own, and one that already matched.
  const second = bruce.claude[1]!;
  write(path.join(second, 'CLAUDE.md'), "the second login's own\n");
  write(path.join(there(), 'same.md'), 'the same on both\n');
  write(path.join(there(), 'own.md'), "bruce's own note\n");
  await both();
  assert.equal(read(path.join(there(second), 'topic.md')), 'a topic\n');
  assert.equal(read(path.join(bruce.home, '.codex', 'AGENTS.md')), 'mike global\n');
  // An agent on bruce edits one of the synced files.
  write(path.join(there(), 'MEMORY.md'), 'index v1 + bruce line\n');
  await other.tick();
  const offered = backend.offers.length;

  backend.access.bruce = 'off';
  await other.tick();
  // Everything still as sync wrote it is gone, in every login and Codex.
  assert.equal(read(path.join(bruce.home, '.claude', 'CLAUDE.md')), undefined);
  assert.equal(read(path.join(bruce.home, '.codex', 'AGENTS.md')), undefined);
  for (const dir of bruce.claude) assert.equal(read(path.join(there(dir), 'topic.md')), undefined);
  assert.equal(read(path.join(there(second), 'MEMORY.md')), undefined);
  // The edit, the files that were there first and bruce's own all stay.
  assert.equal(read(path.join(there(), 'MEMORY.md')), 'index v1 + bruce line\n');
  assert.equal(read(path.join(second, 'CLAUDE.md')), "the second login's own\n");
  assert.equal(read(path.join(there(), 'same.md')), 'the same on both\n');
  assert.equal(read(path.join(there(), 'own.md')), "bruce's own note\n");
  assert.equal(cached(bruce), false, 'the cache goes');
  const left = manifestOf(bruce);
  assert.deepEqual([left.after, left.files], [0, {}], 'and the cursor is back at the start');
  assert.deepEqual(Object.keys(left.wrote).sort(), [path.join(there(), 'MEMORY.md'), path.join(there(), 'same.md')].sort(), 'only the files that stayed keep a record');
  assert.deepEqual([backend.offers.length, backend.refused], [offered, 0], 'nothing is offered while off');

  // Again changes nothing.
  await other.tick();
  assert.deepEqual(manifestOf(bruce), left);
  assert.equal(read(path.join(there(), 'MEMORY.md')), 'index v1 + bruce line\n');

  // On again: all of it comes back, and the edited file is still sync's
  // (kept while the main Mac has nothing newer, then replaced).
  backend.access.bruce = 'on';
  await other.tick();
  assert.equal(read(path.join(bruce.home, '.claude', 'CLAUDE.md')), 'mike global\n');
  for (const dir of bruce.claude) assert.equal(read(path.join(there(dir), 'topic.md')), 'a topic\n');
  assert.equal(read(path.join(there(), 'MEMORY.md')), 'index v1 + bruce line\n');
  assert.equal(read(path.join(second, 'CLAUDE.md')), "the second login's own\n");
  write(path.join(misc, 'MEMORY.md'), 'index v2\n');
  await both();
  assert.equal(read(path.join(there(), 'MEMORY.md')), 'index v2\n');
});

test('a removal a restart cut short is finished by the next runner, or left as it is if the main Mac switched it back on', async () => {
  // Stopped part way through a removal: the cache and one file had gone, and
  // nothing of it was saved yet (the record is saved once, at the end).
  const cutShort = async () => {
    const p = pair();
    p.backend.access.bruce = 'on';
    write(path.join(p.m5.home, '.claude', 'CLAUDE.md'), 'mike global\n');
    for (const n of ['a', 'b', 'c']) write(path.join(p.misc, `${n}.md`), `${n}\n`);
    await p.both();
    p.other.stop();
    fs.rmSync(path.join(p.bruce.data, 'memory-cache'), { recursive: true });
    fs.rmSync(path.join(p.there(), 'a.md'));
    const next = syncFor(p.bruce);
    next.attach(p.backend.as(false, 'bruce'));
    return { ...p, next };
  };

  // Still off: the next runner finishes it.
  const off = await cutShort();
  assert.equal(manifestOf(off.bruce).after > 0, true, 'the record still says it holds a copy');
  off.backend.access.bruce = 'off';
  await off.next.tick();
  for (const n of ['a', 'b', 'c']) assert.equal(read(path.join(off.there(), `${n}.md`)), undefined, n);
  assert.equal(read(path.join(off.bruce.home, '.claude', 'CLAUDE.md')), undefined);
  const left = manifestOf(off.bruce);
  assert.deepEqual([left.after, left.files, left.wrote], [0, {}, {}]);

  // Switched back on meanwhile: what was left is never removed, and the rest comes back.
  const on = await cutShort();
  const kept = ['b.md', 'c.md'].map((n) => path.join(on.there(), n));
  const inodes = kept.map((f) => fs.statSync(f).ino);
  await on.next.tick();
  assert.deepEqual(kept.map((f) => fs.statSync(f).ino), inodes, 'the files still there were not deleted and written again');
  for (const n of ['a', 'b', 'c']) assert.equal(read(path.join(on.there(), `${n}.md`)), `${n}\n`, n);
  assert.equal(read(path.join(on.bruce.home, '.claude', 'CLAUDE.md')), 'mike global\n');
  assert.equal(cached(on.bruce), true);
});

test("a removal of the vault's files cut short is finished by the next runner", async () => {
  // Stopped part way: the cache, one vault file and its signature had gone, and nothing was saved.
  const cutShort = async () => {
    const backend = new FakeBackend();
    const r = vaultRunner(backend);
    r.put('vault/global/MEMORY.md', '- vault index\n');
    for (const n of ['a', 'b', 'c']) r.put(`vault/global/topics/${n}.md`, `- ${n}\n`);
    backend.access.bruce = 'on';
    await r.other.tick();
    const view = r.startThread();
    r.other.stop();
    fs.rmSync(path.join(r.bruce.data, 'memory-cache'), { recursive: true });
    assert.equal(r.vault.applySynced('vault/global/topics/a.md', undefined), true);
    assert.equal(Object.keys(manifestOf(r.bruce).wrote).length, 4, 'the record still names all four');
    return { ...r, backend, view, next: r.start() };
  };
  // Still off: the rest goes, the snapshot with it.
  const off = await cutShort();
  off.backend.access.bruce = 'off';
  await off.next.tick();
  for (const n of ['a', 'b', 'c']) assert.equal(read(off.file(`vault/global/topics/${n}.md`)), undefined, n);
  assert.equal(read(off.file('vault/global/MEMORY.md')), undefined);
  assert.equal(off.vault.hasViews(), false);
  const left = manifestOf(off.bruce);
  assert.deepEqual([left.after, left.files, left.wrote, left.removal], [0, {}, {}, 'done']);

  // Switched back on meanwhile: nothing more is removed, and the file that went comes back.
  const on = await cutShort();
  on.backend.access.bruce = 'on';
  await on.next.tick();
  for (const n of ['b', 'c']) assert.equal(on.vault.read(`global/topics/${n}.md`), `- ${n}\n`, n);
  assert.equal(on.vault.hasView(on.view), true);
  assert.equal(on.vault.read('global/topics/a.md'), '- a\n');
});

const sha = (text: string) => crypto.createHash('sha256').update(text).digest('hex');

// A note of the other runner's own, for the folder its threads start in (vaultRunner's `repo`).
const OWN_NOTE = 'repos/~-dev-app/MEMORY.md';

// Another runner with the memory vault as memory-vault.ts has it: real
// signatures and real snapshot views. The main Mac here sends vault files only.
function vaultRunner(backend: FakeBackend, opts: { git?: boolean } = {}) {
  const bruce = mac('bruce');
  const named: string[] = [];
  const vault = new MemoryVault({ dataDir: bruce.data, token: 'bruce-tok', git: opts.git === true, viewsInUse: () => ({ views: named, complete: true }) });
  // `refuse`: the vault won't remove a file.
  const state = { refuse: false };
  // A runner on this data dir: the first, or the next one after a restart.
  const start = () => {
    const sync = new MemorySync({
      home: bruce.home,
      dataDir: bruce.data,
      vault: {
        dir: vault.dir,
        scan: () => vault.scanForSync(),
        scanLocal: () => vault.scanLocalForOffers(),
        isVerified: (p) => vault.isVerified(p),
        apply: (p, text) => (text === undefined && state.refuse ? false : vault.applySynced(p, text)),
        removeViews: () => vault.removeViews(),
        dropHistory: () => vault.dropHistory(),
      },
      sign: (text) => crypto.createHmac('sha256', 'bruce-tok').update(text, 'utf8').digest('hex'),
      claudeDirs: () => bruce.claude,
      codexDirs: () => bruce.codex,
      scrub: (t) => t,
      log: quiet,
      setTimer: () => ({}),
    });
    sync.attach(backend.as(false, 'bruce', true));
    return sync;
  };
  const other = start();
  const repo = path.join(bruce.home, 'dev', 'app');
  fs.mkdirSync(repo, { recursive: true });
  // What a thread starting here is given (MemoryVault.sessionBrief, which
  // Runner.vaultNews calls; that path itself is in memory-vault.test.ts): a
  // snapshot view, which the thread's record names from then on.
  const startThread = () => {
    const view = vault.sessionBrief({ cwd: repo, home: bruce.home, projectIds: [] })!.view!;
    named.push(view);
    return view;
  };
  const put = (p: string, text: string) => backend.files.set(p, { path: p, hash: sha(text), text, seq: ++backend.seq });
  const gone = (p: string) => backend.files.set(p, { path: p, hash: sha(''), text: '', gone: true, seq: ++backend.seq });
  const file = (p: string) => path.join(vault.dir, ...p.slice('vault/'.length).split('/'));
  return { bruce, vault, other, state, start, startThread, put, gone, file };
}

test("switched off removes the vault's synced files, their signatures and every snapshot view", async () => {
  const backend = new FakeBackend();
  const { bruce, vault, other, startThread, put, file } = vaultRunner(backend);
  put('vault/global/MEMORY.md', '- vault index\n');
  put('vault/projects/p_tb/NOTES.md', 'notes\n');
  backend.access.bruce = 'on';
  await other.tick();
  assert.equal(vault.read('global/MEMORY.md'), '- vault index\n');
  assert.equal(manifestOf(bruce).vaultPulled, true);
  const view = startThread();
  assert.equal(read(path.join(vault.viewsDir, view, 'global', 'MEMORY.md')), '- vault index\n', "the main Mac's memory is in the snapshot");
  fs.writeFileSync(file('vault/projects/p_tb/NOTES.md'), 'notes, edited on bruce\n');

  backend.access.bruce = 'off';
  await other.tick();
  assert.equal(read(file('vault/global/MEMORY.md')), undefined);
  assert.equal(vault.removedThroughVault('vault/global/MEMORY.md'), true, 'its signature is forgotten with it');
  assert.equal(vault.hasView(view), false, 'the snapshot a live thread names goes too');
  assert.equal(vault.hasViews(), false);
  assert.equal(cached(bruce), false);
  assert.equal(read(file('vault/projects/p_tb/NOTES.md')), 'notes, edited on bruce\n');
  const left = manifestOf(bruce);
  // The edited file keeps its record: switched on again, it's offered, then replaced.
  assert.deepEqual([left.after, left.files, left.vaultPulled, left.wrote, left.removal], [0, {}, undefined, { [file('vault/projects/p_tb/NOTES.md')]: { path: 'vault/projects/p_tb/NOTES.md', hash: sha('notes\n') } }, 'done']);
  assert.deepEqual([backend.offers.length, backend.refused], [0, 0]);
});

test('with the vault still on there, an off is carried out once: snapshots made afterwards, of its own notes, stay', async () => {
  const backend = new FakeBackend();
  const { bruce, vault, other, startThread, put } = vaultRunner(backend);
  put('vault/global/MEMORY.md', '- vault index\n');
  backend.access.bruce = 'on';
  await other.tick();
  // A note of this runner's own, which the vault signed here.
  vault.write(OWN_NOTE, '- learned on bruce\n');
  const before = startThread();
  backend.access.bruce = 'off';
  await other.tick();
  assert.equal(vault.hasView(before), false);
  assert.equal(vault.read('global/MEMORY.md'), undefined);
  assert.equal(manifestOf(bruce).removal, 'done');
  // The view a thread is given at its next message is of what is still here.
  const after = startThread();
  assert.notEqual(after, before);
  await other.tick();
  await other.tick();
  assert.equal(vault.hasView(after), true, 'an off already carried out removes nothing more');
  assert.equal(read(path.join(vault.viewsDir, after, ...OWN_NOTE.split('/'))), '- learned on bruce\n');

  // Switched on and off again: a new off, carried out afresh.
  backend.access.bruce = 'on';
  await other.tick();
  assert.equal(manifestOf(bruce).removal, undefined);
  assert.equal(vault.read('global/MEMORY.md'), '- vault index\n');
  const again = startThread();
  backend.access.bruce = 'off';
  await other.tick();
  assert.deepEqual([vault.hasView(again), vault.hasView(after), vault.read('global/MEMORY.md'), manifestOf(bruce).removal], [false, false, undefined, 'done']);
});

test('a runner never chosen that is switched off with the vault on clears snapshots nothing on record explains, and keeps a history it was never sent anything for', async () => {
  const backend = new FakeBackend();
  const { bruce, vault, other, startThread } = vaultRunner(backend, { git: true });
  // A vault of this computer's own: it may once have been the main Mac's.
  vault.write(OWN_NOTE, '- learned on bruce\n');
  vault.write(OWN_NOTE, '- learned on bruce\n- and more\n');
  const commits = () => execFileSync('git', ['-C', vault.dir, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' }).trim();
  const before = commits();
  assert.equal(Number(before) > 2, true);
  const legacy = startThread();
  backend.access.bruce = 'unset';
  await other.tick();
  assert.equal(vault.hasView(legacy), true);
  assert.equal(fs.existsSync(path.join(bruce.data, 'memory-sync.json')), false);
  backend.access.bruce = 'off';
  await other.tick();
  assert.equal(vault.hasViews(), false);
  assert.equal(manifestOf(bruce).removal, 'done');
  assert.equal(commits(), before, 'its history is its own');
  assert.equal(vault.read(OWN_NOTE), '- learned on bruce\n- and more\n');
});

test('a removal that could not finish is done again whole, so a snapshot made of a file still there goes with it', async () => {
  const backend = new FakeBackend();
  const { bruce, vault, other, state, start, startThread, put, file } = vaultRunner(backend);
  put('vault/global/MEMORY.md', '- vault index\n');
  backend.access.bruce = 'on';
  await other.tick();
  const first = startThread();

  // The file won't go: the views do, and the removal stays unfinished.
  state.refuse = true;
  backend.access.bruce = 'off';
  await other.tick();
  assert.equal(vault.hasView(first), false);
  assert.equal(vault.read('global/MEMORY.md'), '- vault index\n');
  const left = manifestOf(bruce);
  assert.deepEqual([left.removal, Object.keys(left.wrote)], ['unfinished', [file('vault/global/MEMORY.md')]]);
  // A thread's next message makes a new view, with the file that is still signed in it.
  const second = startThread();
  assert.equal(read(path.join(vault.viewsDir, second, 'global', 'MEMORY.md')), '- vault index\n');

  // The retry deleted the file and the runner stopped before the views went or anything was saved.
  other.stop();
  assert.equal(vault.applySynced('vault/global/MEMORY.md', undefined), true);
  state.refuse = false;
  const next = start();
  await next.tick();
  assert.equal(vault.hasViews(), false, 'the view made meanwhile is gone too');
  assert.deepEqual([manifestOf(bruce).removal, manifestOf(bruce).wrote], ['done', {}]);

  // Left unfinished and switched back on: it outlasts that, and the next off finishes it.
  const backend2 = new FakeBackend();
  const again = vaultRunner(backend2);
  again.other.stop();
  fs.writeFileSync(path.join(again.bruce.data, 'memory-sync.json'), JSON.stringify({ after: 0, files: {}, fileSigs: {}, wrote: {}, adopted: {}, kept: {}, offered: {}, removal: 'unfinished' }));
  const idle = again.start();
  backend2.access.bruce = 'on';
  await idle.tick();
  assert.deepEqual([backend2.asked.length, manifestOf(again.bruce).removal], [1, 'unfinished'], 'switched on, with nothing else on record');
  backend2.access.bruce = 'off';
  await idle.tick();
  assert.equal(manifestOf(again.bruce).removal, 'done');
});

test("switched off, a follower's vault history goes too, and starts again from what is left", async () => {
  const backend = new FakeBackend();
  const { bruce, vault, other, put, file } = vaultRunner(backend, { git: true });
  const history = () => execFileSync('git', ['-C', vault.dir, 'log', '--all', '-p', '--format=%s'], { encoding: 'utf8' });
  put('vault/projects/p_tb/MEMORY.md', '- MAIN MAC PROJECT NOTE\n');
  backend.access.bruce = 'on';
  await other.tick();
  vault.write(OWN_NOTE, '- learned on bruce\n');
  // The project's mirror here commits its whole folder, the synced note with it.
  vault.syncProject({ id: 'p_tb', title: 'Threadbear', goals: 'ship it', state: '', notes: '', archived: false });
  assert.match(history(), /MAIN MAC PROJECT NOTE/);

  backend.access.bruce = 'off';
  await other.tick();
  assert.equal(read(file('vault/projects/p_tb/MEMORY.md')), undefined);
  assert.doesNotMatch(history(), /MAIN MAC PROJECT NOTE/);
  assert.match(history(), /learned on bruce/, "what is still here is in the new history");
  assert.equal(manifestOf(bruce).removal, 'done');
  // The vault goes on working from the new history: a worktree write lands and is signed.
  const applied = vault.applyInWorktree({ 'repos/~-dev-app/topics/later.md': '- written after\n' });
  assert.deepEqual([applied.ok, applied.committed], [true, true]);
  assert.equal(vault.read('repos/~-dev-app/topics/later.md'), '- written after\n');
  assert.equal(vault.read(OWN_NOTE), '- learned on bruce\n');
});

// A Mac that was the main Mac and later follows another: its vault's history
// is the real one, or all that's left of it.
test('a Mac that has ever been the main Mac keeps its vault history when it is later sent files and switched off', async () => {
  const backend = new FakeBackend();
  const r = vaultRunner(backend, { git: true });
  r.other.stop();
  const log = () => execFileSync('git', ['-C', r.vault.dir, 'log', '--all', '-p', '--format=%s'], { encoding: 'utf8' });
  const commits = () => execFileSync('git', ['-C', r.vault.dir, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' }).trim();
  r.vault.write(OWN_NOTE, '- from when this was the main Mac\n');
  const manifest = path.join(r.bruce.data, 'memory-sync.json');
  const asMain = r.start();
  asMain.attach(backend.as(true, 'bruce', true));
  await asMain.tick();
  assert.equal(manifestOf(r.bruce).wasMain, true);
  // Recorded once: a pass with nothing new saves nothing.
  const saved = fs.statSync(manifest).ino;
  await asMain.tick();
  assert.equal(fs.statSync(manifest).ino, saved);
  asMain.stop();

  // Another Mac is the main one now, and this one follows it on a runner key.
  r.put('vault/projects/p_tb/MEMORY.md', '- SENT BY THE NEW MAIN MAC\n');
  const follower = r.start();
  backend.access.bruce = 'on';
  await follower.tick();
  assert.deepEqual([manifestOf(r.bruce).vaultPulled, manifestOf(r.bruce).wasMain], [true, true]);
  r.vault.syncProject({ id: 'p_tb', title: 'Threadbear', goals: 'ship it', state: '', notes: '', archived: false });
  const view = r.startThread();
  const before = commits();

  backend.access.bruce = 'off';
  await follower.tick();
  assert.equal(read(r.file('vault/projects/p_tb/MEMORY.md')), undefined, 'the files it was sent go');
  assert.equal(r.vault.hasView(view), false, 'and the snapshots');
  assert.equal(commits(), before, 'the history stays');
  assert.match(log(), /from when this was the main Mac/);
  assert.equal(r.vault.read(OWN_NOTE), '- from when this was the main Mac\n');
  assert.deepEqual([manifestOf(r.bruce).removal, manifestOf(r.bruce).wasMain], ['done', true], 'and the removal still counts as done');
});

test("the main Mac's own runner never removes its memory, whatever the backend says of it", async () => {
  const m5 = mac('m5mike');
  const calls: string[] = [];
  write(path.join(m5.home, '.claude', 'CLAUDE.md'), 'mike global\n');
  const dir = path.join(m5.data, 'memory-vault');
  write(path.join(dir, 'global', 'MEMORY.md'), '- vault index\n');
  write(path.join(m5.data, 'memory-cache', 'global', 'CLAUDE.md'), 'left by an earlier role\n');
  fs.writeFileSync(path.join(m5.data, 'memory-sync.json'), JSON.stringify({ after: 3, files: {}, fileSigs: {}, wrote: { [path.join(m5.home, '.claude', 'CLAUDE.md')]: { path: GLOBAL_PATH, hash: sha('mike global\n') } }, adopted: {}, kept: {}, offered: {} }));
  const owner = new MemorySync({
    home: m5.home,
    dataDir: m5.data,
    vault: {
      dir,
      scan: () => new Map([['vault/global/MEMORY.md', '- vault index\n']]),
      apply: (p, text) => (calls.push(`apply ${p} ${text === undefined ? 'gone' : 'text'}`), true),
      removeViews: () => (calls.push('removeViews'), true),
      dropHistory: () => (calls.push('dropHistory'), true),
    },
    claudeDirs: () => m5.claude,
    codexDirs: () => m5.codex,
    scrub: (t) => t,
    log: quiet,
    setTimer: () => ({}),
  });
  let asked = 0;
  owner.attach({
    owner: true,
    vaultSync: true,
    anyOn: async () => true,
    hasSwitch: () => true,
    put: async (files) => files.length,
    // A backend gone wrong, or one lying: the owner key told it is switched off.
    since: async () => (asked++, { rows: [], more: false, seq: 0, access: 'off' as const }),
    offer: async () => {},
    offers: async () => [],
    take: async () => {},
  });
  await owner.tick();
  await owner.tick();
  assert.deepEqual([calls, asked], [[], 0], 'it never asks for a switch and never removes');
  assert.equal(read(path.join(m5.home, '.claude', 'CLAUDE.md')), 'mike global\n');
  assert.equal(read(path.join(dir, 'global', 'MEMORY.md')), '- vault index\n');
  assert.equal(manifestOf(m5).removal, undefined);
  assert.equal(manifestOf(m5).wasMain, true, 'and its vault is marked as the main Mac\'s');
});

// A read that fails says nothing about whose the file is (Codex's second
// review): it keeps its record and goes once it can be read.
test('switched off, a synced file that cannot be read keeps its record and is removed once it can', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  const backend = new FakeBackend();
  const m5 = mac('m5mike');
  const bruce = mac('bruce');
  const owner = syncFor(m5);
  owner.attach(backend.as(true, 'm5'));
  const other = syncFor(bruce);
  other.attach(backend.as(false, 'bruce'));
  const misc = memDir(m5, m5.claude[0]!, '~-dev-me-misc');
  const there = memDir(bruce, bruce.claude[0]!, '~-dev-me-misc');
  backend.access.bruce = 'on';
  write(path.join(m5.home, '.claude', 'CLAUDE.md'), 'mike global\n');
  write(path.join(misc, 'topic.md'), 'a topic\n');
  write(path.join(misc, 'big.md'), 'small for now\n');
  await owner.tick();
  await other.tick();
  const global = path.join(bruce.home, '.claude', 'CLAUDE.md');
  fs.chmodSync(global, 0o000);
  // No longer a file sync would have written: a folder where one was, and one grown past the limit.
  fs.rmSync(path.join(there, 'topic.md'));
  fs.mkdirSync(path.join(there, 'topic.md'));
  fs.writeFileSync(path.join(there, 'big.md'), 'x'.repeat(MAX_MEMORY_FILE + 1));

  backend.access.bruce = 'off';
  await other.tick();
  const left = manifestOf(bruce);
  const kept = [path.join(there, 'big.md'), path.join(there, 'topic.md')];
  assert.deepEqual([left.removal, Object.keys(left.wrote).sort()], ['unfinished', [global, ...kept].sort()], 'the unreadable one stays on record, and so do the two kept on purpose');
  assert.equal(fs.statSync(path.join(there, 'topic.md')).isDirectory(), true);
  assert.equal(fs.statSync(path.join(there, 'big.md')).size, MAX_MEMORY_FILE + 1);

  // Readable again by its next pass: removed, and the removal is done.
  fs.chmodSync(global, 0o600);
  await other.tick();
  assert.equal(read(global), undefined);
  assert.deepEqual([manifestOf(bruce).removal, Object.keys(manifestOf(bruce).wrote).sort()], ['done', kept.sort()]);
});

test('switched off, a runner clears snapshot views and a leftover cache folder nothing on record explains', async () => {
  const backend = new FakeBackend();
  const { bruce, vault, other, startThread } = vaultRunner(backend);
  vault.write(OWN_NOTE, '- learned on bruce\n');
  const view = startThread();
  // A removal by an earlier version stopped after its record was cleared, before the cache went.
  write(path.join(bruce.data, 'memory-cache', 'vault', 'global', 'MEMORY.md'), '- vault index\n');
  assert.equal(fs.existsSync(path.join(bruce.data, 'memory-sync.json')), false, 'nothing is recorded');

  // Never chosen: asked, and nothing is touched.
  backend.access.bruce = 'unset';
  await other.tick();
  assert.deepEqual(backend.asked, [0]);
  assert.deepEqual([vault.hasView(view), cached(bruce)], [true, true]);

  backend.access.bruce = 'off';
  await other.tick();
  assert.deepEqual([vault.hasViews(), cached(bruce)], [false, false]);
  assert.equal(vault.read(OWN_NOTE), '- learned on bruce\n', "the vault's own files are not sync's to remove");
  // Done: a snapshot of its own notes made since stays.
  const own = startThread();
  await other.tick();
  assert.equal(vault.hasView(own), true);
});

test("a vault file the vault wouldn't remove keeps its record, isn't counted as deleted and is tried again", async () => {
  const backend = new FakeBackend();
  const bruce = mac('bruce');
  const dir = path.join(bruce.data, 'memory-vault');
  fs.mkdirSync(dir, { recursive: true });
  const file = (p: string) => path.join(dir, ...p.slice('vault/'.length).split('/'));
  const state = { refuse: true };
  const deleted: unknown[] = [];
  const other = new MemorySync({
    home: bruce.home,
    dataDir: bruce.data,
    vault: {
      dir,
      scan: () => new Map(),
      apply: (p, text) => {
        if (text === undefined && state.refuse) return false;
        if (text === undefined) fs.rmSync(file(p), { force: true });
        else write(file(p), text);
        return true;
      },
    },
    claudeDirs: () => bruce.claude,
    codexDirs: () => bruce.codex,
    scrub: (t) => t,
    log: { ...quiet, info: (_msg: string, extra?: Record<string, unknown>) => void deleted.push(extra?.deleted) },
    setTimer: () => ({}),
  });
  other.attach(backend.as(false, 'bruce', true));
  backend.files.set('vault/global/MEMORY.md', { path: 'vault/global/MEMORY.md', hash: sha('vault index\n'), text: 'vault index\n', seq: ++backend.seq });
  backend.access.bruce = 'on';
  await other.tick();
  assert.equal(read(file('vault/global/MEMORY.md')), 'vault index\n');

  deleted.length = 0;
  backend.access.bruce = 'off';
  await other.tick();
  assert.equal(read(file('vault/global/MEMORY.md')), 'vault index\n');
  assert.deepEqual(Object.keys(manifestOf(bruce).wrote), [file('vault/global/MEMORY.md')], 'still on record');
  assert.deepEqual(deleted, [0]);

  // Tried again at the next pass, and then the removal is done.
  state.refuse = false;
  await other.tick();
  assert.equal(read(file('vault/global/MEMORY.md')), undefined);
  assert.deepEqual([manifestOf(bruce).wrote, manifestOf(bruce).removal], [{}, 'done']);
});

// With the trial flags gone (21 Dec 2026) the switch is the only gate: a
// backend with no switch chooses nobody, so nothing goes up, nothing is even
// asked for (such a backend answers every runner key with every file), nothing
// is written or offered, and nothing here is removed.
test('a backend from before the switch is asked nothing by another runner, and gets nothing more from the main Mac', async () => {
  const { backend, m5, bruce, misc, there, both } = pair();
  backend.noSwitch = true;
  // What an older main Mac put up before.
  backend.files.set(GLOBAL_PATH, { path: GLOBAL_PATH, hash: sha('old global\n'), text: 'old global\n', seq: ++backend.seq });
  write(path.join(m5.home, '.claude', 'CLAUDE.md'), 'mike global\n');
  write(path.join(misc, 'a.md'), 'a\n');
  write(path.join(there(), 'own.md'), 'bruce own\n');
  await both();
  await both();
  assert.deepEqual(backendFiles(backend).map((f) => f.text), ['old global\n'], 'the main Mac puts nothing up');
  assert.deepEqual(backend.asked, [], 'and bruce never asks');
  assert.deepEqual([read(path.join(bruce.home, '.claude', 'CLAUDE.md')), read(path.join(there(), 'a.md')), cached(bruce)], [undefined, undefined, false]);
  assert.equal(read(path.join(there(), 'own.md')), 'bruce own\n');
  assert.deepEqual([backend.offers.length, backend.refused], [0, 0]);
});

test("a runner asks nothing while the backend's API isn't known yet", async () => {
  const { backend, other, misc } = pair();
  write(path.join(misc, 'a.md'), 'a\n');
  backend.apiKnown = false;
  await other.tick();
  assert.deepEqual(backend.asked, []);
  backend.apiKnown = true;
  await other.tick();
  assert.deepEqual(backend.asked, [0]);
});

// 21 Dec 2026: the main Mac puts nothing up until it has switched a computer
// on, and nothing more once the last one is switched off; the backend keeps
// what it had. Mike's own two followers being on is the case every test
// above runs.

const backendFiles = (b: FakeBackend) => [...b.files.values()].map((r) => ({ path: r.path, text: r.text, gone: r.gone === true })).sort((a, b) => a.path.localeCompare(b.path));

test('nothing goes up until a computer is switched on; the first one switched on gets it all on the next pass', async () => {
  const { backend, m5, bruce, misc, there, both } = pair();
  backend.access.bruce = 'unset';
  write(path.join(m5.home, '.claude', 'CLAUDE.md'), 'mike global\n');
  write(path.join(misc, 'MEMORY.md'), 'index v1\n');
  // An offer still waiting from when bruce was on: still taken in.
  backend.offers.push({ id: 'o1', runnerId: 'bruce', path: 'memory/~-dev-me-misc/note.md', hash: sha('from bruce\n'), text: 'from bruce\n', at: 1 });
  await both();
  await both();
  assert.deepEqual([backend.files.size, backend.seq], [0, 0], 'nothing put up');
  assert.deepEqual(saved(m5, 'bruce', 'memory/~-dev-me-misc/note.md'), ['from bruce\n']);
  assert.equal(backend.offers.length, 0);

  backend.access.bruce = 'on';
  await both();
  assert.equal(backend.files.get(GLOBAL_PATH)?.text, 'mike global\n');
  assert.equal(read(path.join(bruce.home, '.claude', 'CLAUDE.md')), 'mike global\n');
  assert.equal(read(path.join(there(), 'MEMORY.md')), 'index v1\n');
});

test("switching the last computer off stops puts and keeps the backend's copy; one never chosen doesn't count; switched on again what changed meanwhile goes", async () => {
  const { backend, m5, bruce, misc, there, both } = pair();
  // A second runner nobody has chosen.
  backend.access.cloud = 'unset';
  const cloud = syncFor(mac('cloud'));
  cloud.attach(backend.as(false, 'cloud'));
  write(path.join(m5.home, '.claude', 'CLAUDE.md'), 'mike global\n');
  write(path.join(misc, 'MEMORY.md'), 'index v1\n');
  write(path.join(misc, 'topic.md'), 'a topic\n');
  write(path.join(there(), 'own.md'), "bruce's own\n");
  await both();
  const up = backendFiles(backend);
  assert.equal(up.length, 3);
  assert.equal(read(path.join(there(), 'topic.md')), 'a topic\n');

  backend.access.bruce = 'off';
  await both();
  await cloud.tick();
  assert.deepEqual(backendFiles(backend), up, 'the backend keeps what it had');
  assert.equal(read(path.join(there(), 'topic.md')), undefined, 'bruce removed its copy');
  assert.equal(read(path.join(there(), 'own.md')), "bruce's own\n");
  // An edit and a deletion on the main Mac meanwhile: nothing goes.
  write(path.join(misc, 'MEMORY.md'), 'index v2\n');
  fs.rmSync(path.join(misc, 'topic.md'));
  const seq = backend.seq;
  await both();
  await both();
  assert.equal(backend.seq, seq);
  assert.deepEqual(backendFiles(backend), up);

  backend.access.bruce = 'on';
  await both();
  await both();
  assert.equal(backend.files.get('memory/~-dev-me-misc/MEMORY.md')?.text, 'index v2\n');
  assert.equal(backend.files.get('memory/~-dev-me-misc/topic.md')?.gone, true);
  assert.equal(read(path.join(bruce.home, '.claude', 'CLAUDE.md')), 'mike global\n');
  assert.equal(read(path.join(there(), 'MEMORY.md')), 'index v2\n');
  assert.equal(read(path.join(there(), 'topic.md')), undefined);
  assert.equal(read(path.join(there(), 'own.md')), "bruce's own\n", 'its own note stays');
});

// Codex's review of 21 Dec 2026: a `done` from an earlier off didn't stop
// an off that came in the middle of a pull from removing what that pull took.
test('switched off part way through a pull after an earlier removal, what the pull took is removed', async () => {
  const { backend, bruce, misc, there, both, other } = pair();
  for (const n of ['a', 'b', 'c', 'd', 'e']) write(path.join(misc, `${n}.md`), `${n}\n`);
  await both();
  backend.access.bruce = 'off';
  await other.tick();
  assert.equal(manifestOf(bruce).removal, 'done');
  assert.equal(read(path.join(there(), 'a.md')), undefined);

  // On again, and off again after the first page (the fake's pages are two rows).
  backend.access.bruce = 'on';
  backend.afterSince = () => {
    backend.access.bruce = 'off';
  };
  await other.tick();
  backend.afterSince = undefined;
  assert.equal(cached(bruce), false, 'the page it took is gone');
  assert.deepEqual([manifestOf(bruce).files, manifestOf(bruce).removal], [{}, 'done']);
});

// Both reviews of 21 Dec 2026: an off that comes with the pull repairing a
// missing cache file is carried out in that same pass.
test('switched off during the pull that repairs a missing cache file, the copy is removed in the same pass', async () => {
  const { backend, bruce, misc, there, both, other } = pair();
  write(path.join(misc, 'a.md'), 'a\n');
  write(path.join(misc, 'b.md'), 'b\n');
  await both();
  assert.equal(read(path.join(there(), 'a.md')), 'a\n');
  fs.rmSync(path.join(bruce.data, 'memory-cache', 'memory', '~-dev-me-misc', 'a.md'));
  const before = backend.asked.length;
  // Off once the first pull of the pass has its answer.
  backend.afterSince = () => {
    backend.access.bruce = 'off';
  };
  await other.tick();
  backend.afterSince = undefined;
  assert.equal(backend.asked.length - before, 2, 'the repair pull is the one told off');
  assert.equal(read(path.join(there(), 'b.md')), undefined, 'removed');
  assert.equal(cached(bruce), false);
  assert.equal(manifestOf(bruce).removal, 'done');
});

// Both reviews of 21 Dec 2026: the `done` an on clears is saved before
// anything from that answer is cached, so a runner stopped in between
// removes what it cached at the next off.
test("an on clears an earlier removal's done on disk before it caches anything", async () => {
  const { backend, bruce, misc, both, other } = pair();
  write(path.join(misc, 'a.md'), 'a\n');
  await both();
  backend.access.bruce = 'off';
  await other.tick();
  assert.equal(manifestOf(bruce).removal, 'done');
  // Switched on, and the cache write fails part way (a file where its folder goes).
  backend.access.bruce = 'on';
  fs.writeFileSync(path.join(bruce.data, 'memory-cache'), 'in the way\n');
  await other.tick();
  assert.equal(manifestOf(bruce).removal, undefined, 'saved as cleared');
  // A new runner on this data dir, switched off: it removes what's cached.
  other.stop();
  const next = syncFor(bruce);
  next.attach(backend.as(false, 'bruce'));
  backend.access.bruce = 'off';
  await next.tick();
  assert.equal(cached(bruce), false);
  assert.equal(manifestOf(bruce).removal, 'done');
});

// Codex's review of 21 Dec 2026: a runner switched on that asks before the
// main Mac's first put has had no vault file, so an off keeps its history.
test("switched off, a follower's vault history stays when no vault file ever came down, and goes when one did", async () => {
  const root = (dir: string) => execFileSync('git', ['-C', dir, 'rev-list', '--max-parents=0', 'HEAD'], { encoding: 'utf8' }).trim();

  // On with nothing up yet, then off.
  {
    const backend = new FakeBackend();
    const { bruce, vault, other, startThread } = vaultRunner(backend, { git: true });
    vault.write(OWN_NOTE, '- learned on bruce\n');
    const first = root(vault.dir);
    backend.access.bruce = 'on';
    await other.tick();
    assert.deepEqual([manifestOf(bruce).vaultPulled, manifestOf(bruce).vaultRows], [true, false]);
    const view = startThread();
    backend.access.bruce = 'off';
    await other.tick();
    assert.equal(root(vault.dir), first, 'history kept');
    assert.equal(fs.existsSync(path.join(bruce.data, 'memory-vault-views', view)), false, 'views still cleared');
    assert.equal(manifestOf(bruce).removal, 'done');
  }
  // On with a vault file, then off: as before.
  {
    const backend = new FakeBackend();
    const { bruce, vault, other, put } = vaultRunner(backend, { git: true });
    vault.write(OWN_NOTE, '- learned on bruce\n');
    const first = root(vault.dir);
    put('vault/projects/p_tb/MEMORY.md', '- MAIN MAC PROJECT NOTE\n');
    backend.access.bruce = 'on';
    await other.tick();
    assert.equal(manifestOf(bruce).vaultRows, true);
    backend.access.bruce = 'off';
    await other.tick();
    assert.notEqual(root(vault.dir), first, 'history started again');
    assert.equal(manifestOf(bruce).removal, 'done');
  }
  // A record from before the field: taken as sent, as before.
  {
    const backend = new FakeBackend();
    const { bruce, vault, other, start } = vaultRunner(backend, { git: true });
    vault.write(OWN_NOTE, '- learned on bruce\n');
    const first = root(vault.dir);
    other.stop();
    fs.writeFileSync(path.join(bruce.data, 'memory-sync.json'), JSON.stringify({ after: 0, vaultPulled: true, files: {}, fileSigs: {}, wrote: {}, adopted: {}, kept: {}, offered: {} }));
    const next = start();
    backend.access.bruce = 'off';
    await next.tick();
    assert.notEqual(root(vault.dir), first, 'history started again');
  }
});

test("a failed or unreadable answer to whether any computer is on puts nothing up and takes nothing down, and is said once", async () => {
  const { backend, m5, misc, other } = pair();
  const warned: string[] = [];
  const owner = syncFor(m5, { log: { ...quiet, warn: (msg: string) => void warned.push(msg) } });
  owner.attach(backend.as(true, 'm5'));
  write(path.join(misc, 'a.md'), 'a\n');
  await owner.tick();
  await other.tick();
  const before = backendFiles(backend);
  assert.equal(before.length, 1);

  write(path.join(misc, 'b.md'), 'b\n');
  backend.access.bruce = 'off';
  for (const says of [new Error('network'), 'unknown' as const]) {
    backend.anyOnSays = says;
    await owner.tick();
    await owner.tick();
    await owner.tick();
    assert.deepEqual(backendFiles(backend), before, String(says));
  }
  assert.equal(warned.length, 1, 'said once, not every minute');
  assert.ok(manifestOf(m5).files['memory/~-dev-me-misc/a.md']);

  backend.anyOnSays = undefined;
  backend.access.bruce = 'on';
  await owner.tick();
  assert.deepEqual(backendFiles(backend).map((f) => f.path), ['memory/~-dev-me-misc/a.md', 'memory/~-dev-me-misc/b.md']);
});

test("Claude's memory folders go to other computers only until the vault has taken them in; then their copies go, and the rules and notes stay", async () => {
  const backend = new FakeBackend();
  const m5 = mac('m5mike');
  const bruce = mac('bruce', 1);
  const misc = memDir(m5, m5.claude[0]!, '~-dev-me-misc');
  let taken = false;
  const start = (vaultSync = true) => {
    const sync = new MemorySync({
      home: m5.home,
      dataDir: m5.data,
      vault: { dir: path.join(m5.data, 'memory-vault'), scan: () => new Map([['vault/global/topics/a.md', '- a\n']]), apply: () => true, removed: () => false, reconciled: () => taken },
      claudeDirs: () => m5.claude,
      codexDirs: () => m5.codex,
      scrub: (t) => t,
      log: quiet,
      setTimer: () => ({}),
    });
    sync.attach(backend.as(true, 'm5', vaultSync));
    return sync;
  };
  let owner = start();
  const other = syncFor(bruce);
  other.attach(backend.as(false, 'bruce'));
  const at = (name: string, login = 0) => path.join(memDir(bruce, bruce.claude[login]!, '~-dev-me-misc'), name);
  const up = () => [...backend.files.values()].filter((f) => !f.gone).map((f) => f.path).sort();
  write(path.join(m5.claude[0]!, 'CLAUDE.md'), 'rules\n');
  write(path.join(misc, 'MEMORY.md'), 'index\n');
  write(path.join(misc, 'edited.md'), 'v1\n');
  await owner.tick();
  await other.tick();
  assert.equal(read(at('MEMORY.md', 1)), 'index\n', 'not taken in yet: the folders go, as before');
  write(at('edited.md'), 'v1, and a line from bruce\n');
  write(at('own.md'), "bruce's own\n");

  taken = true;
  // A backend that doesn't take the vault yet still gets the folders.
  owner.stop();
  owner = start(false);
  await owner.tick();
  assert.ok(up().includes('memory/~-dev-me-misc/MEMORY.md'));
  owner.stop();
  owner = start();
  await owner.tick();
  assert.deepEqual(up(), [GLOBAL_PATH, 'vault/global/topics/a.md']);
  await other.tick();
  assert.equal(read(at('MEMORY.md')), undefined);
  assert.equal(read(at('MEMORY.md', 1)), undefined, "gone from every login there");
  assert.equal(read(path.join(bruce.claude[0]!, 'CLAUDE.md')), 'rules\n', 'the rules stay');
  assert.equal(read(at('edited.md')), 'v1, and a line from bruce\n', 'one changed there stays');
  assert.equal(read(at('own.md')), "bruce's own\n");
  assert.equal(read(path.join(misc, 'MEMORY.md')), 'index\n', "the main Mac's own are never touched");
  await owner.tick();
  assert.deepEqual(saved(m5, 'bruce', 'memory/~-dev-me-misc/edited.md'), ['v1, and a line from bruce\n']);
  assert.deepEqual(saved(m5, 'bruce', 'memory/~-dev-me-misc/own.md'), ["bruce's own\n"]);

  // The reconcile's record can't be read for a while, over a restart: they
  // don't all go out again.
  taken = false;
  owner.stop();
  owner = start();
  write(path.join(misc, 'later.md'), 'later\n');
  await owner.tick();
  assert.deepEqual(up(), [GLOBAL_PATH, 'vault/global/topics/a.md']);
});

test('whether any other computer is switched on, as the main Mac reads the list', async () => {
  const list = (rows: unknown) => async () => rows;
  assert.equal(await memoryAnyOn(144, 'm5', list([{ runnerId: 'bruce', access: 'on' }])), true);
  assert.equal(await memoryAnyOn(144, 'm5', list([{ runnerId: 'bruce', access: 'off' }, { runnerId: 'cloud', access: 'unset' }, { runnerId: 'desk', access: 'paused' }])), false);
  assert.equal(await memoryAnyOn(144, 'm5', list([{ runnerId: 'm5', access: 'on' }, { access: 'on' }, null])), false, "its own row, and one with no id, don't count");
  assert.equal(await memoryAnyOn(144, 'm5', list([])), false);
  assert.equal(await memoryAnyOn(144, 'm5', list(null)), undefined, 'an answer it cannot read');
  let asked = 0;
  const counted = async () => (asked++, [{ runnerId: 'bruce', access: 'on' }]);
  assert.equal(await memoryAnyOn(143, 'm5', counted), false, 'a backend from before the switch chooses nobody');
  assert.equal(await memoryAnyOn(undefined, 'm5', counted), undefined, 'an API not known yet is no answer');
  assert.equal(asked, 0);
  await assert.rejects(memoryAnyOn(144, 'm5', async () => Promise.reject(new Error('network'))));
});

test("the backend's word for the switch: none is a backend from before it, and one this runner doesn't know changes nothing", () => {
  assert.deepEqual(['on', 'off', 'unset', undefined, null, 'paused', 7].map(memoryAccessFrom), ['on', 'off', 'unset', undefined, undefined, 'unset', 'unset']);
});

// The main Mac's side of the switch (memory-access.ts): `runners.memoryAccess`
// and `runners.setMemoryAccess`, for the app's Settings > Runners.
function accessDeps(over: Partial<MemoryAccessDeps> = {}) {
  const calls: { kind: string; fn: string; args: Record<string, unknown> }[] = [];
  const deps: MemoryAccessDeps = {
    apiVersion: () => 144,
    ownerKey: () => true,
    selfId: () => 'm5',
    call: async (kind, fn, args) => {
      calls.push({ kind, fn, args });
      // As the backend lists them: a word from a newer backend, a row with no id, and this Mac's own.
      if (fn === 'sync:listRunnerMemoryAccess') return [{ runnerId: 'bruce', name: 'bruce', access: 'on' }, { runnerId: 'cloud', name: 'cloud', access: 'unset' }, { runnerId: 'desk', name: 'desk', access: 'paused' }, { name: 'nobody', access: 'on' }, { runnerId: 'm5', name: 'M5', access: 'on' }];
      return 'on';
    },
    ...over,
  };
  return { deps, calls };
}

test("the main Mac lists each other runner's memory switch and sets one, through its own key", async () => {
  const { deps, calls } = accessDeps();
  assert.deepEqual(await listMemoryAccess(deps), { runners: [{ runnerId: 'bruce', access: 'on' }, { runnerId: 'cloud', access: 'unset' }, { runnerId: 'desk', access: 'unset' }] });
  assert.deepEqual(await setMemoryAccess(deps, 'cloud', true), { runnerId: 'cloud', access: 'on' });
  assert.deepEqual(await setMemoryAccess(deps, 'bruce', false), { runnerId: 'bruce', access: 'off' });
  assert.deepEqual(calls.slice(1), [
    { kind: 'mutation', fn: 'sync:setRunnerMemoryAccess', args: { runnerId: 'cloud', access: 'on' } },
    { kind: 'mutation', fn: 'sync:setRunnerMemoryAccess', args: { runnerId: 'bruce', access: 'off' } },
  ]);
  await assert.rejects(setMemoryAccess(deps, 'm5', true), /your other computers/);
  // The backend's refusal is the answer, in its own words.
  const refusing = accessDeps({ call: async () => Promise.reject(new Error("Runner nope has no key of its own (tb runner list shows them), so there's no memory switch for it.")) });
  await assert.rejects(setMemoryAccess(refusing.deps, 'nope', true), /no key of its own/);
});

test('there are no memory switches with sync off, on a runner key or an older backend', async () => {
  const cases: [Partial<MemoryAccessDeps>, RegExp][] = [
    [{ apiVersion: () => undefined }, /needs sync on/],
    [{ ownerKey: () => false }, /Only the main Mac's runner/],
    [{ apiVersion: () => 143 }, /needs backend API 144; it's on 143/],
  ];
  for (const [over, why] of cases) {
    const { deps, calls } = accessDeps(over);
    assert.match(memoryAccessBlocked(deps) ?? '', why);
    const listed = await listMemoryAccess(deps);
    assert.deepEqual(listed.runners, []);
    assert.match(listed.blocked ?? '', why);
    for (const on of [true, false]) await assert.rejects(setMemoryAccess(deps, 'bruce', on), why);
    assert.deepEqual(calls, [], 'nothing is asked of the backend');
  }
  assert.equal(memoryAccessBlocked(accessDeps().deps), undefined);
});
