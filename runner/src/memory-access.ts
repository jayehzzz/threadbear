// Which computers get this Mac's memory (docs/protocol/settings.md, "Shared
// memory", "Which runners get it"): the switch on each other runner's card in
// Settings > Runners, and `tb runner memory`. The main Mac's word, kept in
// the backend on that runner's row (sync:setRunnerMemoryAccess, API 144),
// which gives the files only to a runner switched on; memory-sync.ts on that
// runner does the rest. Covers both kinds of memory, the sharedMemory files
// and the memory vault's.
//
// The rules and words are here; main.ts wires them to `runners.memoryAccess`
// and `runners.setMemoryAccess`.
import { MEMORY_ACCESS_API_VERSION, type MemoryAccess } from './memory-sync.ts';

/** One runner's switch: `unset` is never chosen, which gets nothing, like `off`. */
export type MemoryAccessRow = { runnerId: string; access: MemoryAccess };

export type MemoryAccessDeps = {
  // The backend's API version once sync is on and it has answered; undefined with sync off.
  apiVersion: () => number | undefined;
  // This runner holds the main key.
  ownerKey: () => boolean;
  // sharedMemory or memoryVault is on here: with neither, this Mac puts no memory up.
  sharing: () => boolean;
  // This runner's own id: it has no switch.
  selfId: () => string | undefined;
  call: (kind: 'query' | 'mutation', fn: string, args: Record<string, unknown>) => Promise<unknown>;
};

/**
 * Why this runner has no switches (the app then draws none), or undefined.
 * Having no memory to give isn't one: what this Mac put up before is still
 * in the backend for a runner left switched on, so that one can always be
 * switched off (listMemoryAccess, setMemoryAccess).
 */
export function memoryAccessBlocked(deps: MemoryAccessDeps): string | undefined {
  const api = deps.apiVersion();
  if (api === undefined) return 'Choosing which computers get your memory needs sync on.';
  if (!deps.ownerKey()) return "Only the main Mac's runner chooses which computers get its memory.";
  if (api < MEMORY_ACCESS_API_VERSION) return `Choosing which computers get your memory needs backend API ${MEMORY_ACCESS_API_VERSION}; it's on ${api}. Deploy it from the main Mac.`;
  return undefined;
}

function isAccess(x: unknown): x is MemoryAccess {
  return x === 'on' || x === 'off' || x === 'unset';
}

/**
 * `runners.memoryAccess`: each other runner's switch, or why there are none.
 * With both experiments off here, only the runners someone has chosen for
 * (on or off): a Mac that never shared memory lists none.
 */
export async function listMemoryAccess(deps: MemoryAccessDeps): Promise<{ runners: MemoryAccessRow[]; blocked?: string }> {
  const blocked = memoryAccessBlocked(deps);
  if (blocked) return { runners: [], blocked };
  const rows = await deps.call('query', 'sync:listRunnerMemoryAccess', {});
  const self = deps.selfId();
  const sharing = deps.sharing();
  const runners: MemoryAccessRow[] = [];
  for (const r of Array.isArray(rows) ? (rows as { runnerId?: unknown; access?: unknown }[]) : []) {
    if (typeof r?.runnerId !== 'string' || !r.runnerId || r.runnerId === self) continue;
    // A word this runner doesn't know is drawn as not on.
    const access = isAccess(r.access) ? r.access : 'unset';
    if (sharing || access !== 'unset') runners.push({ runnerId: r.runnerId, access });
  }
  return { runners };
}

/**
 * `runners.setMemoryAccess`: sets one runner's switch and answers its row.
 * Throws with why it couldn't. Off is always allowed; on needs memory to give.
 */
export async function setMemoryAccess(deps: MemoryAccessDeps, runnerId: string, on: boolean): Promise<MemoryAccessRow> {
  const blocked = memoryAccessBlocked(deps);
  if (blocked) throw new Error(blocked);
  if (runnerId === deps.selfId()) throw new Error("This is the Mac whose memory it is: the switch is for your other computers.");
  if (on && !deps.sharing()) throw new Error('Shared memory and the memory vault are both off on this Mac, so it has no memory to give.');
  const access: MemoryAccess = on ? 'on' : 'off';
  await deps.call('mutation', 'sync:setRunnerMemoryAccess', { runnerId, access });
  return { runnerId, access };
}
