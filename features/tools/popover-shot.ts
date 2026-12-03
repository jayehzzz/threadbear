// Pictures of a composer chip's popover (the model picker, the login picker,
// the context ring's) in the GPUI app. It's drawn in the main window, which is
// taken whole.
//
//   node features/tools/popover-shot.ts <out folder> <thread title> <menu> ['<json command>' ...]
//
// `menu` is model, account or context, as `composer-menu` takes them. Commands
// after it run once the thread's open, before the popover does, each as the
// app's automation takes them, or {"sleep":500}. TB_APPEARANCE sets the look;
// `@remote-threads`' threads need TB_REMOTE_THREADS=1. Needs the app built
// with automation and a desktop, so on Tinker Desk:
//
//   desktop/scripts/remote.sh tinker-desk --desk -- bash -c '(cd desktop && cargo build -p threadbear-gpui --features automation | tail -1) && node features/tools/popover-shot.ts <out folder> <thread title> <menu> ...'
import fs from 'node:fs';
import path from 'node:path';
import { GpuiDriver } from '../support/gpui.ts';
import { sleep, type Driver } from '../support/driver.ts';
import { ensurePerfLock } from './perf-lock.ts';

await ensurePerfLock();

const [outArg, title, menu, ...steps] = process.argv.slice(2);
if (!outArg || !title || !menu) throw new Error('usage: popover-shot.ts <out folder> <thread title> <menu> [command ...]');
const out = path.resolve(outArg);
fs.mkdirSync(out, { recursive: true });
if (process.env.TB_REMOTE_THREADS) process.env.TB_MOCK_REMOTE = '1';

async function shoot(name: 'gpui', app: Driver): Promise<void> {
  await app.start();
  try {
    let id = '';
    for (let i = 0; i < 400 && !id; i += 1) {
      const d = await app.dump();
      id = d.sidebar.sections.flatMap((s) => s.threads).find((t) => t.title === title)?.id ?? '';
      if (!id) await sleep(50);
    }
    if (!id) throw new Error(`${name}: no thread called ${title}`);
    if (process.env.TB_APPEARANCE) await app.do({ cmd: 'appearance', mode: process.env.TB_APPEARANCE });
    await app.do({ cmd: 'open', id });
    await sleep(1500);
    for (const raw of steps) {
      const step = JSON.parse(raw) as Record<string, unknown>;
      if (typeof step.sleep === 'number') await sleep(step.sleep);
      else await app.do(step);
    }
    await app.do({ cmd: 'composer-menu', menu, show: true });
    // A breakdown or a picker that reads from the runner, a moment to come.
    await sleep(1500);
    const file = path.join(out, `${menu}-${name}.png`);
    await app.shot(file);
    console.log(`${name}: ${file}`);
  } finally {
    await app.stop();
  }
}

await shoot('gpui', new GpuiDriver());
process.exit(0);
