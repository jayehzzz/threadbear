// The GPUI app's part of mac-shots.sh: on the dev runner in <runner home>,
// opens each scenario's thread, checks its rows show the words the scenario
// must show, and saves a picture. Prints JSON: each scenario's file and the
// words it didn't find. It drives the app through the same driver as the
// behaviour specs (features/support/gpui.ts), on a real runner rather than
// the mock (TB_RUNNER_HOME), with the binary in TB_GPUI_BIN.
//
//   node scripts/parity/gpui-shots.ts <seed.json> <out dir>
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { GpuiDriver } from '../../features/support/gpui.ts';
import { sleep } from '../../features/support/driver.ts';
import { ensurePerfLock } from '../../features/tools/perf-lock.ts';

await ensurePerfLock();

const [seedFile, out] = process.argv.slice(2);
const seed = JSON.parse(fs.readFileSync(seedFile, 'utf8')) as { threads: { name: string; threadId: string; shows: string[] }[] };
// Every string in the app's dump, keys and values, as the app holds them.
const strings = (v: unknown): string[] =>
  typeof v === 'string' ? [v] : v && typeof v === 'object' ? Object.entries(v).flatMap(([k, x]) => [k, ...strings(x)]) : [];

const app = new GpuiDriver();
const results: { name: string; file: string; missing: string[] }[] = [];
// Progress on stderr, into the run's mac.log, so a stopped run says where.
const say = (m: string) => console.error(`${new Date().toTimeString().slice(0, 8)} ${m}`);
try {
  say('starting the app');
  await app.start();
  await app.do({ cmd: 'appearance', mode: 'dark' });
  for (const [i, t] of seed.threads.entries()) {
    say(`scenario ${i + 1}: ${t.name}`);
    let missing = t.shows;
    let dump = '';
    // The relay's list and the thread's rows take a moment to come through Convex.
    for (let tries = 0; tries < 20 && missing.length; tries++) {
      try {
        await app.do({ cmd: 'open', id: t.threadId });
        const raw = await app.dump();
        dump = JSON.stringify(raw);
        // Against the dump's own strings, not its JSON: a word with a quote
        // in it is \" there, and a rule the agent proposed never matched (2 Dec).
        const text = strings(raw).join('\n');
        missing = t.shows.filter((w) => !text.includes(w));
      } catch {}
      if (missing.length) await sleep(1000);
    }
    const file = `mac-${i + 1}.png`;
    await app.shot(path.join(out, file));
    // What's needed to tell the app's drawing from the data when words are
    // missing: the app's rows and the runner's row for the thread (where a
    // done card's loose ends come from), beside the picture.
    if (missing.length) {
      let row: unknown = null;
      try {
        const raw = execFileSync(path.join(process.env.TB_RUNNER_HOME!, 'tb'), ['rpc', 'remoteThreads.list'], { encoding: 'utf8' });
        const list = JSON.parse(raw);
        row = (list.threads ?? list.result?.threads ?? []).find((r: { threadId?: string }) => r.threadId === t.threadId) ?? { notInList: raw.slice(0, 2000) };
      } catch (e) { row = String(e); }
      fs.writeFileSync(path.join(out, `mac-${i + 1}.debug.json`), JSON.stringify({ missing, row, dump: dump ? JSON.parse(dump) : null }, null, 2));
    }
    results.push({ name: t.name, file, missing });
  }
} finally {
  await app.stop();
}
console.log(JSON.stringify(results, null, 2));
// The driver's children can hold the event loop open after stop.
process.exit(0);
