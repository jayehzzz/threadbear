// The quilt's one look back through old events (quilt.ts): when the user first
// wrote from the phone or the website, and when a thread first wrote a patch.
// Neither is on a thread's record, and a long history is gigabytes, so it's
// read a piece at a time, away from the event loop, and only once.
import fs from 'node:fs';
import type { PersistedEvent } from './protocol.ts';

const PIECE = 1 << 20;
// A line longer than this is passed over (the longest of Mike's was 360 KB on 22 Dec 2026).
const MAX_LINE = 8 << 20;

const PATCH = /(?:^|[\\/])\.threadbear[\\/]patches[\\/].+\.ts$/;

/** A message sent from the phone or the website, which share one origin. */
export function fromAway(e: PersistedEvent): boolean {
  return e.type === 'user.message' && e.origin === 'phone';
}

/**
 * A patch written with an edit tool. Plugins replace patches, and aren't
 * built yet (22 Dec 2026): the square is theirs too once they are.
 */
export function writesPlugin(e: PersistedEvent): boolean {
  if (e.type === 'edit.diff') return PATCH.test(e.path);
  if (e.type !== 'tool.call' || (e.kind !== 'edit' && e.kind !== 'write')) return false;
  const file = e.input.file_path ?? e.input.path;
  return typeof file === 'string' && PATCH.test(file);
}

export type Firsts = { away?: string; plugin?: string };

// What a line must hold to be worth parsing, for each.
const LOOKS: { key: keyof Firsts; bytes: string; is: (e: PersistedEvent) => boolean }[] = [
  { key: 'away', bytes: '"origin":"phone"', is: fromAway },
  { key: 'plugin', bytes: '.threadbear', is: writesPlugin },
];

/**
 * The first of each, or undefined when `stopped` said to give up. Threads go
 * oldest first, so it ends at the first thread begun after both were found.
 */
export async function findFirsts(threads: readonly { file: string; createdAt: string }[], stopped: () => boolean): Promise<Firsts | undefined> {
  const found: Firsts = {};
  for (const t of [...threads].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
    if (stopped()) return undefined;
    const open = LOOKS.filter((l) => !(found[l.key] && found[l.key]! <= t.createdAt));
    if (!open.length) break;
    try {
      await readWholeLines(t.file, (lines) => {
        for (const look of open) {
          for (const line of linesWith(lines, look.bytes)) {
            const at = matchTime(line, look.is);
            if (at && !(found[look.key] && found[look.key]! <= at)) found[look.key] = at;
          }
        }
        return !stopped();
      });
    } catch (e) {
      // Deleted meanwhile, or it never wrote one.
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
  }
  return stopped() ? undefined : found;
}

function matchTime(line: string, is: (e: PersistedEvent) => boolean): string | undefined {
  try {
    const e = JSON.parse(line) as PersistedEvent;
    return is(e) && typeof e.ts === 'string' ? e.ts : undefined;
  } catch {
    return undefined;
  }
}

function* linesWith(lines: Buffer, bytes: string): Generator<string> {
  for (let hit = lines.indexOf(bytes); hit >= 0; ) {
    const end = lines.indexOf(0x0a, hit);
    yield lines.toString('utf8', lines.lastIndexOf(0x0a, hit) + 1, end);
    hit = lines.indexOf(bytes, end);
  }
}

// Hands `each` a buffer of whole lines at a time, until it answers false.
async function readWholeLines(file: string, each: (lines: Buffer) => boolean): Promise<void> {
  let rest: Buffer = Buffer.alloc(0);
  let skipping = false;
  for await (const piece of fs.createReadStream(file, { highWaterMark: PIECE }) as AsyncIterable<Buffer>) {
    let next = piece;
    if (skipping) {
      const nl = next.indexOf(0x0a);
      if (nl < 0) continue;
      next = next.subarray(nl + 1);
      skipping = false;
    }
    const all = rest.length ? Buffer.concat([rest, next]) : next;
    const end = all.lastIndexOf(0x0a) + 1;
    if (end > 0 && !each(all.subarray(0, end))) return;
    rest = all.subarray(end);
    if (rest.length > MAX_LINE) {
      rest = Buffer.alloc(0);
      skipping = true;
    }
  }
}
