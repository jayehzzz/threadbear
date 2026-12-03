// How much memory the app holds once agent threads have streamed, as
// ADEMark's weight tests have it: five new threads each streaming a long
// reply with TypeScript and diff fences at the same time (A7 Fight Weight,
// 57,600 characters in about three minutes each), then twenty threads with
// replies like that opened one after another (A10). It prints the app
// process's phys footprint (what Activity Monitor and ADEMark count) and its
// Malloc Small, idle, every 20 s while the five stream, after they end, and
// with the twenty opened.
//
// The window has to be drawn for the replies to be laid out, so like the
// other perf tools it runs on Tinker Desk's desktop:
//
//   desktop/scripts/remote.sh tinker-desk --desk --perf -- bash -c 'cd desktop &&
//     cargo build --release -p threadbear-gpui --features automation &&
//     cd .. && TB_GPUI_PROFILE=release node features/tools/memory-perf.ts'
//
// MEMORY_PERF_CHARS sets each reply's length (57600), MEMORY_PERF_HZ the
// deltas a second (45, about ADEMark's 320 characters a second),
// MEMORY_PERF_FENCES=plain leaves the fences without a language, so nothing
// is coloured, and MEMORY_PERF_JSON=<file> writes the numbers.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { GpuiDriver } from '../support/gpui.ts';
import { sleep } from '../support/driver.ts';
import { ensurePerfLock } from './perf-lock.ts';

await ensurePerfLock();

const chars = Number(process.env.MEMORY_PERF_CHARS ?? 57_600);
const hz = Number(process.env.MEMORY_PERF_HZ ?? 45);
const plain = process.env.MEMORY_PERF_FENCES === 'plain';

/** A reply like ADEMark's streams: prose, a TypeScript fence and a diff
 * fence by turns, every block its own text. */
function reply(seed: number): string {
  const ts = plain ? '' : 'ts';
  const diff = plain ? '' : 'diff';
  let out = 'Here is how the pagination fits together, and the change that fixes the last page.\n\n';
  for (let n = 0; out.length < chars; n += 1) {
    const id = `${seed}_${n}`;
    out += `The page boundary is worked out once, in a helper, so both call sites agree on where page ${n} starts. ` +
      'The empty list is the case to check first: it must give an empty page and a null cursor, not a crash.\n\n';
    out += `\`\`\`${ts}\nexport interface Page${id}<T> {\n  items: T[];\n  nextCursor: string | null;\n  limit: number;\n}\n\n` +
      `export function toPage${id}<T>(items: T[], decode: (item: T) => string, limit = ${20 + n}): Page${id}<T> {\n` +
      '  const next = items.length > limit ? decode(items[limit] as T) : null;\n' +
      '  return { items: items.slice(0, limit), nextCursor: next, limit };\n}\n```\n\n';
    out += 'A single item and an exact multiple of the page size are the two edges worth pinning down.\n\n';
    out += `\`\`\`${diff}\n-  const end = start + pageSize + ${n};\n-  items: all.slice(start, end),\n` +
      `+  const end = Math.min(totalItems, start + pageSize); // ${id}\n+  items: all.slice(start, end),\n\`\`\`\n\n`;
  }
  return out;
}

function footprint(pid: number): { footprintMb: number; mallocSmallMb: number } {
  const text = execFileSync('footprint', [String(pid)], { encoding: 'utf8' });
  const mb = (value: string, unit: string) => Number(value) * ({ B: 1 / 1024 / 1024, KB: 1 / 1024, MB: 1, GB: 1024 }[unit] ?? 1);
  const total = /Footprint: ([\d.]+) (B|KB|MB|GB)/.exec(text);
  const small = /^\s*([\d.]+) (B|KB|MB|GB)\s.*Malloc Small$/m.exec(text);
  return {
    footprintMb: total ? Math.round(mb(total[1], total[2])) : NaN,
    mallocSmallMb: small ? Math.round(mb(small[1], small[2])) : 0,
  };
}

const results: Record<string, unknown> = { chars, hz, fences: plain ? 'plain' : 'ts and diff' };
const note = (name: string, pid: number) => {
  const f = footprint(pid);
  results[name] = f;
  console.log(`  ${name.padEnd(22)} footprint ${String(f.footprintMb).padStart(5)} MB, Malloc Small ${String(f.mallocSmallMb).padStart(5)} MB`);
};

const app = new GpuiDriver();
await app.start();
try {
  for (let i = 0; i < 600; i += 1) {
    const d = await app.dump();
    if (d.connection === 'connected' && d.sidebar.sections.some((s) => s.threads.length)) break;
    await sleep(50);
  }
  await app.do({ cmd: 'resize', w: 1600, h: 1000 });
  await app.do({ cmd: 'front' });
  const pid = app.pid!;
  const open = async (id: string) => {
    await app.do({ cmd: 'open', id });
    for (let i = 0; i < 400 && (await app.dump()).transcript.state !== 'loaded'; i += 1) await sleep(50);
  };
  const thread = async (title: string) => {
    const made = JSON.parse(await app.do({ cmd: 'mock', method: 'thread', params: { title } })) as { thread?: { id: string }; id?: string };
    const id = made.thread?.id ?? made.id ?? '';
    if (!id) throw new Error(`mock.thread gave no id: ${JSON.stringify(made)}`);
    return id;
  };
  console.log(`\nFive replies of ${chars} characters streaming at once, fences ${plain ? 'without a language' : 'in ts and diff'}`);
  await sleep(5000);
  note('idle', pid);

  // A7: each new thread opened and its reply started, as sending does.
  let longest = 0;
  for (let i = 1; i <= 5; i += 1) {
    const id = await thread(`Stream ${i}`);
    await open(id);
    const started = JSON.parse(await app.do({ cmd: 'mock', method: 'stream', params: { threadId: id, hz, text: reply(i) } })) as { ticks: number };
    longest = Math.max(longest, started.ticks);
    await sleep(1500);
  }
  const streamMs = (longest / hz) * 1000;
  const began = Date.now();
  for (let s = 20; s * 1000 < streamMs; s += 20) {
    await sleep(Math.max(0, began + s * 1000 - Date.now()));
    note(`streaming ${s} s`, pid);
  }
  await sleep(Math.max(0, began + streamMs + 3000 - Date.now()));
  note('after the five', pid);
  await sleep(20_000);
  note('20 s later', pid);

  // A10: fifteen more threads with replies like those, then all twenty opened.
  for (let i = 6; i <= 20; i += 1) {
    const id = await thread(`Seeded ${i}`);
    await app.do({ cmd: 'mock', method: 'stream', params: { threadId: id, hz: 1000, text: reply(i) } });
  }
  await sleep(15_000);
  const all = (await app.dump()).sidebar.sections.flatMap((s) => s.threads).filter((t) => /^(Stream|Seeded) /.test(t.title));
  for (const t of all) {
    await open(t.id);
    await sleep(1000);
  }
  await sleep(5000);
  note(`${all.length} threads opened`, pid);
  if (process.env.MEMORY_PERF_JSON) fs.writeFileSync(process.env.MEMORY_PERF_JSON, JSON.stringify(results, null, 2));
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await app.stop();
  process.exit();
}
