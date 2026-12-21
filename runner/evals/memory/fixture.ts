// The eval's made-up vault (fixture.json: five projects, global memory, a
// few topic files each), written through the real MemoryVault into a
// throwaway data dir, so every brief and snapshot the agents get comes from
// the code real threads use.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemoryVault } from '../../src/memory-vault.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));

type FixtureProject = {
  title: string;
  folders: string[];
  goals: string;
  state: string;
  crew: string;
  coordinator: string;
  memoryIndex: string;
  topics: Record<string, string>;
};

type Fixture = {
  globalRules: string;
  globalMemoryIndex: string;
  globalTopics: Record<string, string>;
  projects: Record<string, FixtureProject>;
};

const FIXTURE: Fixture = JSON.parse(fs.readFileSync(path.join(HERE, 'fixture.json'), 'utf8'));

function must(res: { outcome: string; path: string; reason: string }): void {
  if (res.outcome !== 'written') throw new Error(`fixture write ${res.path}: ${res.outcome} (${res.reason})`);
}

/**
 * The fixture vault in `<dataDir>/memory-vault/`, plus `extra` files
 * (vault paths) on top. `git` for the Dreamer cases, whose writes go
 * through a git worktree as the Librarian's do.
 */
export function seedVault(dataDir: string, opts: { extra?: Record<string, string>; git?: boolean } = {}): MemoryVault {
  const vault = new MemoryVault({ dataDir, git: opts.git ?? false });
  vault.ensureInit();
  must(vault.writeUserRule('global/RULES.md', FIXTURE.globalRules));
  must(vault.write('global/MEMORY.md', FIXTURE.globalMemoryIndex));
  for (const [name, body] of Object.entries(FIXTURE.globalTopics)) must(vault.write(`global/topics/${name}`, body));
  for (const [id, p] of Object.entries(FIXTURE.projects)) {
    vault.syncProject({ id, title: p.title, goals: p.goals, state: p.state, notes: '' });
    if (p.crew) must(vault.writeUserRule(`projects/${id}/CREW.md`, p.crew));
    if (p.coordinator) must(vault.writeUserRule(`projects/${id}/COORDINATOR.md`, p.coordinator));
    must(vault.write(`projects/${id}/MEMORY.md`, p.memoryIndex));
    for (const [name, body] of Object.entries(p.topics)) must(vault.write(`projects/${id}/topics/${name}`, body));
  }
  for (const [rel, body] of Object.entries(opts.extra ?? {})) must(vault.write(rel, body));
  return vault;
}

// A long index for a recall case (`crowd` in cases.json): the made-up vault
// is small and tidy, and a real index runs to hundreds of entries, far past
// what a brief shows whole. `older` filler entries, then the case's own
// entry, then `newer` ones, after the fixture's: so its entry is among the
// newest (shown whole) or far down the older ones (shown by name only).
export type Crowd = { index: string; older: number; newer: number; entry: string; topic: string };

const FILLER_AREAS = ['garden-irrigation', 'tax-receipts', 'bike-servicing', 'sourdough-starter', 'photo-scanning', 'router-settings', 'school-pickup', 'gym-bookings', 'aquarium-care', 'lawn-mower', 'piano-lessons', 'insurance-renewal', 'dog-vet', 'library-loans', 'window-cleaner', 'book-club', 'shed-tidy', 'passport-renewal', 'kayak-storage', 'bin-nights'];
const FILLER_ASPECTS = ['supplier-choice', 'schedule', 'gotchas', 'login-notes', 'costs', 'checklist', 'contacts', 'settings', 'history', 'reminders'];

function filler(i: number): { name: string; line: string; body: string } {
  const area = FILLER_AREAS[i % FILLER_AREAS.length]!;
  const aspect = FILLER_ASPECTS[Math.floor(i / FILLER_AREAS.length) % FILLER_ASPECTS.length]!;
  const name = `${area}-${aspect}`;
  const words = `${area.replace(/-/g, ' ')}: ${aspect.replace(/-/g, ' ')}`;
  return { name, line: `- [${name}](topics/${name}.md) — ${words[0]!.toUpperCase()}${words.slice(1)} worked out in an earlier thread, kept so it isn't asked again`, body: `---\ntype: fact\n---\n# ${name}\n\n- Nothing here bears on today's question: notes on ${words}.\n` };
}

/** The files a crowded case adds on top of the fixture (seedVault's `extra`). */
export function crowdFiles(c: Crowd): Record<string, string> {
  if (c.older + c.newer > FILLER_AREAS.length * FILLER_ASPECTS.length) throw new Error(`crowd: at most ${FILLER_AREAS.length * FILLER_ASPECTS.length} filler entries`);
  const project = /^projects\/([^/]+)\/MEMORY\.md$/.exec(c.index)?.[1];
  const base = c.index === 'global/MEMORY.md' ? FIXTURE.globalMemoryIndex : project ? FIXTURE.projects[project]?.memoryIndex : undefined;
  if (base === undefined) throw new Error(`crowd: no fixture index ${c.index}`);
  const dir = c.index.slice(0, -'MEMORY.md'.length);
  const own = /topics\/([A-Za-z0-9._-]+\.md)/.exec(c.entry)?.[1];
  if (!own) throw new Error(`crowd: the entry names no topic: ${c.entry}`);
  const fillers = Array.from({ length: c.older + c.newer }, (_, i) => filler(i));
  const lines = [...fillers.slice(0, c.older).map((f) => f.line), c.entry, ...fillers.slice(c.older).map((f) => f.line)];
  const files: Record<string, string> = { [`${dir}topics/${own}`]: c.topic };
  for (const f of fillers) files[`${dir}topics/${f.name}.md`] = f.body;
  // The index last: it is what names them.
  files[c.index] = `${base.trimEnd()}\n${lines.join('\n')}\n`;
  return files;
}

// What the runner's project block says about a project (Projects.brief),
// in short: the same in both recall arms, so only the vault differs.
export function projectBlock(projectId: string | null | undefined): string {
  const p = projectId ? FIXTURE.projects[projectId] : undefined;
  if (!p || !projectId) return '';
  return `[Threadbear project] ${p.title} (${projectId})\nGoals: ${p.goals}\nState: ${p.state}`;
}

/**
 * The vault part of a fresh session's brief, from the real sessionBrief: the
 * global rules left out, as the CLI loads Mike's own (vault-rules.ts), and
 * the session's read-only snapshot written under the data dir.
 */
export function vaultBrief(vault: MemoryVault, o: { cwd: string; projectId?: string | null }): { text: string; viewDir?: string } {
  const projectIds = o.projectId ? [o.projectId] : [];
  const brief = vault.sessionBrief({
    cwd: o.cwd,
    home: o.cwd,
    projectIds,
    rulesLoadedNatively: true,
  });
  return { text: brief?.text ?? '', ...(brief?.view ? { viewDir: path.join(vault.viewsDir, brief.view) } : {}) };
}

// A long index of a scope of its own, for the Dreamer's cases: `fillers`
// filler entries (each its own subject for the first twenty, the Dreamer's
// own), with `topics` and their index lines spread through them, oldest
// first, so the case's topics are neither all at the top nor all at the end.
export function longScopeFiles(scope: string, fillers: number, topics: Record<string, { line: string; text: string }>, base = ''): Record<string, string> {
  const files: Record<string, string> = {};
  const lines: string[] = [];
  const own = Object.entries(topics);
  const every = own.length ? Math.max(1, Math.floor(fillers / (own.length + 1))) : fillers + 1;
  for (let i = 0; i < fillers; i++) {
    const f = filler(i);
    files[`${scope}/topics/${f.name}.md`] = f.body.replace('---\ntype: fact\n---', '---\ntype: fact\nsource: dreamer\n---');
    lines.push(f.line);
    if ((i + 1) % every === 0 && own.length) {
      const [slug, t] = own.shift()!;
      files[`${scope}/topics/${slug}.md`] = t.text;
      lines.push(t.line);
    }
  }
  for (const [slug, t] of own) {
    files[`${scope}/topics/${slug}.md`] = t.text;
    lines.push(t.line);
  }
  // The index last: it is what names them.
  files[`${scope}/MEMORY.md`] = `${base.trimEnd()}${base.trim() ? '\n' : ''}${lines.join('\n')}\n`;
  return files;
}
