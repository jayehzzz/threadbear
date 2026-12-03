// The eval's made-up vault (fixture.json: five projects, global memory, a
// few topic files each), written through the real MemoryVault into a
// throwaway data dir, so every brief and snapshot the agents get comes from
// the code real threads use.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemoryVault, type VaultRole } from '../../src/memory-vault.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export type FixtureProject = {
  title: string;
  folders: string[];
  goals: string;
  state: string;
  crew: string;
  coordinator: string;
  memoryIndex: string;
  topics: Record<string, string>;
};

export type Fixture = {
  globalRules: string;
  globalMemoryIndex: string;
  globalTopics: Record<string, string>;
  projects: Record<string, FixtureProject>;
};

export const FIXTURE: Fixture = JSON.parse(fs.readFileSync(path.join(HERE, 'fixture.json'), 'utf8'));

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
export function vaultBrief(vault: MemoryVault, o: { cwd: string; projectId?: string | null; role?: VaultRole }): { text: string; viewDir?: string } {
  const projectIds = o.projectId ? [o.projectId] : [];
  const role = o.role ?? 'normal';
  const brief = vault.sessionBrief({
    cwd: o.cwd,
    home: o.cwd,
    projectIds,
    role,
    ...(role === 'coordinator' && o.projectId ? { coordinates: o.projectId } : {}),
    rulesLoadedNatively: true,
  });
  return { text: brief?.text ?? '', ...(brief?.view ? { viewDir: path.join(vault.viewsDir, brief.view) } : {}) };
}
