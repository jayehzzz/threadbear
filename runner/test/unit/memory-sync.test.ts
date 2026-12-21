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
import { folderOf, GLOBAL_PATH, MAX_MEMORY_FILE, MAX_OFFERS_ON_DISK, MEMORY_PATH, memoryAccessFrom, MemorySync, slugOf, type MemoryAccess, type MemoryBackend, type MemoryOffer, type MemoryPut, type MemoryRow } from '../../src/memory-sync.ts';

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
  // Each runner's switch on the main Mac (API 144). None: a backend from
  // before it, which says nothing and gives every runner the files.
  access: Record<string, MemoryAccess> = {};
  // The `after` of each memorySince, and offers from a runner that isn't on
  // (the backend refuses them).
  asked: number[] = [];
  refused = 0;
  as(owner: boolean, runnerId: string, vaultSync = false): MemoryBackend {
    return {
      owner,
      vaultSync,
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
        const access = owner ? undefined : this.access[runnerId];
        if (access === 'off' || access === 'unset') return { rows: [], more: false, seq: 0, access };
        const rows = [...this.files.values()].filter((r) => r.seq > after).sort((a, b) => a.seq - b.seq);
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

function syncFor(m: Mac, opts: { on?: () => boolean; scrub?: (t: string) => string; now?: () => number } = {}): MemorySync {
  return new MemorySync({
    home: m.home,
    dataDir: m.data,
    on: opts.on ?? (() => true),
    ...(opts.now ? { now: opts.now } : {}),
    claudeDirs: () => m.claude,
    codexDirs: () => m.codex,
    scrub: opts.scrub ?? ((t) => t),
    log: quiet,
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

test('off: nothing goes up or comes down; secrets are masked before anything goes up', async () => {
  const backend = new FakeBackend();
  const m5 = mac('m5mike');
  write(path.join(m5.home, '.claude', 'CLAUDE.md'), 'token sk-live-123\n');
  let on = false;
  const owner = syncFor(m5, { on: () => on, scrub: (t) => t.replace(/sk-live-\d+/g, '[secret]') });
  owner.attach(backend.as(true, 'm5'));
  await owner.tick();
  assert.equal(backend.files.size, 0);
  on = true;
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
    on: () => true,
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

const manifestOf = (m: Mac) => JSON.parse(fs.readFileSync(path.join(m.data, 'memory-sync.json'), 'utf8')) as { after: number; files: Record<string, string>; wrote: Record<string, { path: string; hash: string }>; adopted: Record<string, true>; vaultPulled?: boolean; removal?: 'unfinished' | 'done'; wasMain?: true };
const cached = (m: Mac) => fs.existsSync(path.join(m.data, 'memory-cache'));

test("a runner the main Mac hasn't chosen gets nothing, writes nothing and offers nothing; one chosen gets it all", async () => {
  const { backend, m5, bruce, misc, there, both, other } = pair();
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
  await other.tick();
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

test("a removal of the vault's files cut short is finished by the next runner, with both experiments off there too", async () => {
  // Stopped part way: the cache, one vault file and its signature had gone, and nothing was saved.
  const cutShort = async (experiments: 'vault on' | 'both off') => {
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
    r.state.vaultOn = experiments === 'vault on';
    return { ...r, backend, view, next: r.start() };
  };
  for (const experiments of ['vault on', 'both off'] as const) {
    // Still off: the rest goes, the snapshot with it.
    const off = await cutShort(experiments);
    off.backend.access.bruce = 'off';
    await off.next.tick();
    for (const n of ['a', 'b', 'c']) assert.equal(read(off.file(`vault/global/topics/${n}.md`)), undefined, `${experiments}: ${n}`);
    assert.equal(read(off.file('vault/global/MEMORY.md')), undefined, experiments);
    assert.equal(off.vault.hasViews(), false, experiments);
    const left = manifestOf(off.bruce);
    assert.deepEqual([left.after, left.files, left.wrote, left.removal], [0, {}, {}, 'done'], experiments);

    // Switched back on meanwhile: nothing more is removed.
    const on = await cutShort(experiments);
    on.backend.access.bruce = 'on';
    await on.next.tick();
    for (const n of ['b', 'c']) assert.equal(on.vault.read(`global/topics/${n}.md`), `- ${n}\n`, `${experiments}: ${n}`);
    assert.equal(on.vault.hasView(on.view), true, experiments);
    // With the vault on it takes part, so the file that went comes back; with both off it takes nothing.
    assert.equal(on.vault.read('global/topics/a.md'), experiments === 'vault on' ? '- a\n' : undefined, experiments);
  }
});

const TEN_MINUTES = 10 * 60_000;
const sha = (text: string) => crypto.createHash('sha256').update(text).digest('hex');

// A note of the other runner's own, for the folder its threads start in (vaultRunner's `repo`).
const OWN_NOTE = 'repos/~-dev-app/MEMORY.md';

// Another runner with the memory vault as memory-vault.ts has it: real
// signatures and real snapshot views. Shared memory is off there, as on
// Mike's cloud server: only the vault took part.
function vaultRunner(backend: FakeBackend, opts: { git?: boolean; shared?: boolean } = {}) {
  const bruce = mac('bruce');
  const named: string[] = [];
  const vault = new MemoryVault({ dataDir: bruce.data, token: 'bruce-tok', git: opts.git === true, viewsInUse: () => ({ views: named, complete: true }) });
  // `shared`: the sharedMemory experiment there. `refuse`: the vault won't remove a file.
  const state = { vaultOn: true, shared: opts.shared === true, refuse: false, now: 0 };
  // A runner on this data dir: the first, or the next one after a restart.
  const start = () => {
    const sync = new MemorySync({
      home: bruce.home,
      dataDir: bruce.data,
      on: () => state.shared,
      now: () => state.now,
      vault: {
        on: () => state.vaultOn,
        dir: vault.dir,
        scan: () => vault.scanForSync(),
        scanLocal: () => vault.scanLocalForOffers(),
        isVerified: (p) => vault.isVerified(p),
        apply: (p, text) => (text === undefined && state.refuse ? false : vault.applySynced(p, text)),
        hasViews: () => vault.hasViews(),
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

test("switched off removes the vault's synced files, their signatures and every snapshot view, with the vault turned off there too", async () => {
  const backend = new FakeBackend();
  const { bruce, vault, other, state, startThread, put, file } = vaultRunner(backend);
  put('vault/global/MEMORY.md', '- vault index\n');
  put('vault/projects/p_tb/NOTES.md', 'notes\n');
  backend.access.bruce = 'on';
  await other.tick();
  assert.equal(vault.read('global/MEMORY.md'), '- vault index\n');
  assert.equal(manifestOf(bruce).vaultPulled, true);
  const view = startThread();
  assert.equal(read(path.join(vault.viewsDir, view, 'global', 'MEMORY.md')), '- vault index\n', "the main Mac's memory is in the snapshot");
  fs.writeFileSync(file('vault/projects/p_tb/NOTES.md'), 'notes, edited on bruce\n');

  // The vault experiment is turned off here as well: the copy still goes.
  state.vaultOn = false;
  backend.asked.length = 0;
  backend.access.bruce = 'off';
  await other.tick();
  assert.deepEqual(backend.asked, [Number.MAX_SAFE_INTEGER], 'only its switch is asked for, with no files');
  assert.equal(read(file('vault/global/MEMORY.md')), undefined);
  assert.equal(vault.removedThroughVault('vault/global/MEMORY.md'), true, 'its signature is forgotten with it');
  assert.equal(vault.hasView(view), false, 'the snapshot a live thread names goes too');
  assert.equal(vault.hasViews(), false);
  assert.equal(cached(bruce), false);
  assert.equal(read(file('vault/projects/p_tb/NOTES.md')), 'notes, edited on bruce\n');
  const left = manifestOf(bruce);
  assert.deepEqual([left.after, left.files, left.vaultPulled, left.wrote], [0, {}, undefined, {}], "the edited file is this computer's own now");
  assert.deepEqual([backend.offers.length, backend.refused], [0, 0]);

  // Nothing of the main Mac's is left, so it stops asking: off, or on again.
  backend.asked.length = 0;
  for (const access of ['off', 'on'] as const) {
    backend.access.bruce = access;
    state.now += TEN_MINUTES + 1;
    await other.tick();
  }
  assert.deepEqual(backend.asked, []);
  assert.equal(read(file('vault/global/MEMORY.md')), undefined);
  assert.equal(cached(bruce), false);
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
  again.state.vaultOn = false;
  const idle = again.start();
  backend2.access.bruce = 'on';
  await idle.tick();
  assert.deepEqual([backend2.asked.length, manifestOf(again.bruce).removal], [1, 'unfinished'], 'still asking, with both experiments off and nothing else on record');
  backend2.access.bruce = 'off';
  again.state.now += TEN_MINUTES + 1;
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
    on: () => true,
    vault: {
      on: () => true,
      dir,
      scan: () => new Map([['vault/global/MEMORY.md', '- vault index\n']]),
      apply: (p, text) => (calls.push(`apply ${p} ${text === undefined ? 'gone' : 'text'}`), true),
      hasViews: () => true,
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

// Codex's second review, 16 Dec 2026: a follower with the vault off but shared
// memory on dropped a vault file's record when the main Mac deleted the
// topic, leaving the signed file there for a later off to miss.
test('with the vault off there but shared memory on, a vault file the main Mac deletes keeps its record, and a later off removes it', async () => {
  const backend = new FakeBackend();
  const { bruce, vault, other, state, put, gone, file } = vaultRunner(backend, { shared: true });
  put('vault/global/topics/heavy.md', '# Heavy\n- on the main Mac\n');
  backend.access.bruce = 'on';
  await other.tick();
  assert.equal(vault.read('global/topics/heavy.md'), '# Heavy\n- on the main Mac\n');

  state.vaultOn = false;
  gone('vault/global/topics/heavy.md');
  await other.tick();
  await other.tick();
  assert.equal(read(file('vault/global/topics/heavy.md')), '# Heavy\n- on the main Mac\n', 'out of reach with the vault off here');
  assert.deepEqual(Object.keys(manifestOf(bruce).wrote), [file('vault/global/topics/heavy.md')], 'but still on record');

  backend.access.bruce = 'off';
  await other.tick();
  assert.equal(read(file('vault/global/topics/heavy.md')), undefined);
  assert.equal(vault.removedThroughVault('vault/global/topics/heavy.md'), true);
  assert.deepEqual([manifestOf(bruce).wrote, manifestOf(bruce).removal], [{}, 'done']);

  // Switched on with the vault back on instead: the deleted topic goes then, as any gone path does.
  const b2 = new FakeBackend();
  const r = vaultRunner(b2, { shared: true });
  r.put('vault/global/topics/heavy.md', '# Heavy\n');
  b2.access.bruce = 'on';
  await r.other.tick();
  r.state.vaultOn = false;
  r.gone('vault/global/topics/heavy.md');
  await r.other.tick();
  r.state.vaultOn = true;
  await r.other.tick();
  assert.equal(read(r.file('vault/global/topics/heavy.md')), undefined);
  assert.deepEqual(manifestOf(r.bruce).wrote, {});
});

// A read that fails says nothing about whose the file is (Codex's second
// review): only a file known to be this computer's own is forgotten.
test('with both experiments off, a synced file that cannot be read keeps its record and is removed once it can', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  const backend = new FakeBackend();
  const m5 = mac('m5mike');
  const bruce = mac('bruce');
  const state = { on: true, now: 0 };
  const owner = syncFor(m5);
  owner.attach(backend.as(true, 'm5'));
  const other = syncFor(bruce, { on: () => state.on, now: () => state.now });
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

  state.on = false;
  backend.asked.length = 0;
  backend.access.bruce = 'off';
  await other.tick();
  const left = manifestOf(bruce);
  assert.deepEqual([left.removal, Object.keys(left.wrote)], ['unfinished', [global]], "the unreadable one stays on record; the other two are this computer's own now");
  assert.equal(fs.statSync(path.join(there, 'topic.md')).isDirectory(), true);
  assert.equal(fs.statSync(path.join(there, 'big.md')).size, MAX_MEMORY_FILE + 1);

  // Readable again by its next ask: removed, and only then does the asking stop.
  fs.chmodSync(global, 0o600);
  for (let i = 0; i < 3; i++) {
    state.now += TEN_MINUTES + 1;
    await other.tick();
  }
  assert.equal(read(global), undefined);
  assert.deepEqual([manifestOf(bruce).removal, manifestOf(bruce).wrote, backend.asked.length], ['done', {}, 2]);
});

test('snapshot views and a leftover cache folder count as a copy: a runner with both experiments off still clears them', async () => {
  const backend = new FakeBackend();
  const { bruce, vault, other, state, startThread } = vaultRunner(backend);
  state.vaultOn = false;
  vault.write(OWN_NOTE, '- learned on bruce\n');
  const view = startThread();
  // A removal by an earlier version stopped after its record was cleared, before the cache went.
  write(path.join(bruce.data, 'memory-cache', 'vault', 'global', 'MEMORY.md'), '- vault index\n');
  assert.equal(fs.existsSync(path.join(bruce.data, 'memory-sync.json')), false, 'nothing is recorded');

  // Never chosen: asked, and nothing is touched.
  backend.access.bruce = 'unset';
  await other.tick();
  assert.deepEqual(backend.asked, [Number.MAX_SAFE_INTEGER]);
  assert.deepEqual([vault.hasView(view), cached(bruce)], [true, true]);

  backend.access.bruce = 'off';
  state.now += TEN_MINUTES + 1;
  await other.tick();
  assert.deepEqual([vault.hasViews(), cached(bruce)], [false, false]);
  assert.equal(vault.read(OWN_NOTE), '- learned on bruce\n', "the vault's own files are not sync's to remove");
  // Then it has nothing left to ask about, a snapshot of its own notes made since included.
  const own = startThread();
  backend.asked.length = 0;
  state.now += TEN_MINUTES + 1;
  await other.tick();
  assert.deepEqual(backend.asked, []);
  assert.equal(vault.hasView(own), true);
});

test("a vault file the vault wouldn't remove keeps its record, isn't counted as deleted and is tried again", async () => {
  const backend = new FakeBackend();
  const bruce = mac('bruce');
  const dir = path.join(bruce.data, 'memory-vault');
  fs.mkdirSync(dir, { recursive: true });
  const file = (p: string) => path.join(dir, ...p.slice('vault/'.length).split('/'));
  const state = { vaultOn: true, refuse: true, now: 0 };
  const deleted: unknown[] = [];
  const other = new MemorySync({
    home: bruce.home,
    dataDir: bruce.data,
    on: () => false,
    now: () => state.now,
    vault: {
      on: () => state.vaultOn,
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

  state.vaultOn = false;
  deleted.length = 0;
  backend.access.bruce = 'off';
  await other.tick();
  assert.equal(read(file('vault/global/MEMORY.md')), 'vault index\n');
  assert.deepEqual(Object.keys(manifestOf(bruce).wrote), [file('vault/global/MEMORY.md')], 'still on record');
  assert.deepEqual(deleted, [0]);

  // Tried again at the next ask, and then it has nothing left to ask about.
  state.refuse = false;
  backend.asked.length = 0;
  state.now += TEN_MINUTES + 1;
  await other.tick();
  assert.equal(read(file('vault/global/MEMORY.md')), undefined);
  assert.deepEqual(manifestOf(bruce).wrote, {});
  state.now += TEN_MINUTES + 1;
  await other.tick();
  assert.equal(backend.asked.length, 1);
});

test('with both experiments off, a switched-off runner forgets the files it kept on purpose and stops asking', async () => {
  const backend = new FakeBackend();
  const m5 = mac('m5mike');
  const bruce = mac('bruce');
  const state = { on: true, now: 0 };
  const owner = syncFor(m5);
  owner.attach(backend.as(true, 'm5'));
  const other = syncFor(bruce, { on: () => state.on, now: () => state.now });
  other.attach(backend.as(false, 'bruce'));
  const misc = memDir(m5, m5.claude[0]!, '~-dev-me-misc');
  const there = memDir(bruce, bruce.claude[0]!, '~-dev-me-misc');
  backend.access.bruce = 'on';
  write(path.join(misc, 'MEMORY.md'), 'index v1\n');
  write(path.join(misc, 'topic.md'), 'a topic\n');
  write(path.join(misc, 'same.md'), 'the same on both\n');
  write(path.join(there, 'same.md'), 'the same on both\n');
  await owner.tick();
  await other.tick();
  write(path.join(there, 'MEMORY.md'), 'index v1 + bruce line\n');

  state.on = false;
  backend.asked.length = 0;
  backend.access.bruce = 'off';
  await other.tick();
  assert.equal(read(path.join(there, 'topic.md')), undefined);
  assert.equal(read(path.join(there, 'MEMORY.md')), 'index v1 + bruce line\n');
  assert.equal(read(path.join(there, 'same.md')), 'the same on both\n');
  assert.deepEqual(manifestOf(bruce).wrote, {}, "the edited file and the one there first are this computer's own now");

  // The edit is undone later: nobody is watching the file any more.
  write(path.join(there, 'MEMORY.md'), 'index v1\n');
  for (let i = 0; i < 3; i++) {
    state.now += TEN_MINUTES + 1;
    await other.tick();
  }
  assert.equal(read(path.join(there, 'MEMORY.md')), 'index v1\n', 'never deleted');
  assert.deepEqual(backend.asked, [Number.MAX_SAFE_INTEGER], 'asked once, and never again');
});

test('a runner taking no part that still holds a copy asks for its switch every ten minutes, not every minute', async () => {
  const backend = new FakeBackend();
  const m5 = mac('m5mike');
  const bruce = mac('bruce');
  const state = { on: true, now: 0 };
  const owner = syncFor(m5);
  owner.attach(backend.as(true, 'm5'));
  const other = syncFor(bruce, { on: () => state.on, now: () => state.now });
  other.attach(backend.as(false, 'bruce'));
  write(path.join(m5.home, '.claude', 'CLAUDE.md'), 'mike global\n');
  backend.access.bruce = 'on';
  await owner.tick();
  // With an experiment on it asks every pass.
  backend.asked.length = 0;
  for (let i = 0; i < 3; i++) {
    state.now += 60_000;
    await other.tick();
  }
  assert.equal(backend.asked.length, 3);

  // Both off, never chosen or still on: its copy stays, and it only waits on the switch.
  state.on = false;
  backend.asked.length = 0;
  for (const access of ['unset', 'on'] as const) {
    backend.access.bruce = access;
    for (let i = 0; i < 20; i++) {
      state.now += 60_000;
      await other.tick();
    }
  }
  assert.equal(backend.asked.length, 4, 'forty minutes, four asks');
  assert.equal(read(path.join(bruce.home, '.claude', 'CLAUDE.md')), 'mike global\n');

  // Off at last: removed at its next ask.
  backend.access.bruce = 'off';
  state.now += TEN_MINUTES + 1;
  await other.tick();
  assert.equal(read(path.join(bruce.home, '.claude', 'CLAUDE.md')), undefined);
});

test('a runner with both experiments off and no copy never asks', async () => {
  const backend = new FakeBackend();
  backend.access.bruce = 'off';
  const bruce = mac('bruce');
  const other = syncFor(bruce, { on: () => false });
  other.attach(backend.as(false, 'bruce'));
  await other.tick();
  assert.deepEqual(backend.asked, []);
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
    sharing: () => true,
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

// Both experiments off on the main Mac: it puts nothing more up, but what it
// put up before is still in the backend for any runner left switched on.
test('with both experiments off on the main Mac a runner can still be switched off, not on, and only chosen ones are listed', async () => {
  const { deps, calls } = accessDeps({
    sharing: () => false,
    call: async (kind, fn, args) => {
      calls.push({ kind, fn, args });
      return [{ runnerId: 'bruce', name: 'bruce', access: 'on' }, { runnerId: 'cloud', name: 'cloud', access: 'unset' }, { runnerId: 'desk', name: 'desk', access: 'off' }, { runnerId: 'new', name: 'new', access: 'paused' }];
    },
  });
  assert.equal(memoryAccessBlocked(deps), undefined);
  assert.deepEqual(await listMemoryAccess(deps), { runners: [{ runnerId: 'bruce', access: 'on' }, { runnerId: 'desk', access: 'off' }] });
  assert.deepEqual(await setMemoryAccess(deps, 'bruce', false), { runnerId: 'bruce', access: 'off' });
  assert.deepEqual(calls.at(-1), { kind: 'mutation', fn: 'sync:setRunnerMemoryAccess', args: { runnerId: 'bruce', access: 'off' } });
  await assert.rejects(setMemoryAccess(deps, 'desk', true), /both off on this Mac, so it has no memory to give/);
  assert.equal(calls.length, 2, 'the refused switch never reached the backend');
  // Someone who never used memory: no runner was ever chosen, so there's nothing to draw.
  const never = accessDeps({ sharing: () => false, call: async () => [{ runnerId: 'cloud', name: 'cloud', access: 'unset' }] });
  assert.deepEqual(await listMemoryAccess(never.deps), { runners: [] });
});
