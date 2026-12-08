// Pictures of the Settings window's sections in the GPUI app.
//
//   node features/tools/settings-shot.ts <out folder> [section ...]
//
// Sections by their names (general, models, pools, runners, devices,
// keyboard); with none, all of them. TB_APPEARANCE sets the look. Needs the
// app built with automation and a desktop, so on Tinker Desk:
//
//   desktop/scripts/remote.sh tinker-desk --desk -- bash -c '(cd desktop && cargo build -p threadbear-gpui --features automation | tail -1) && node features/tools/settings-shot.ts <out folder> ...'
import fs from 'node:fs';
import path from 'node:path';
import { GpuiDriver } from '../support/gpui.ts';
import { sleep, type Driver } from '../support/driver.ts';
import { ensurePerfLock } from './perf-lock.ts';

await ensurePerfLock();

const [outArg, ...wanted] = process.argv.slice(2);
if (!outArg) throw new Error('usage: settings-shot.ts <out folder> [section ...]');
const out = path.resolve(outArg);
fs.mkdirSync(out, { recursive: true });
const sections = wanted.length ? wanted : ['general', 'appearance', 'notifications', 'keyboard', 'instructions', 'code-review', 'models', 'pools', 'runners', 'devices', 'advanced'];

async function shoot(name: 'gpui', app: Driver): Promise<void> {
  await app.start();
  try {
    for (let i = 0; i < 400; i += 1) {
      if ((await app.dump()).connection === 'connected') break;
      await sleep(50);
    }
    if (process.env.TB_APPEARANCE) await app.do({ cmd: 'appearance', mode: process.env.TB_APPEARANCE });
    for (const section of sections) {
      await app.do({ cmd: 'settings', tab: section });
      await sleep(1200);
      await app.do({ cmd: 'screenshot', settings: true, path: path.join(out, `${section}-${name}.png`) });
      console.log(`${name}: ${section}`);
    }
  } finally {
    await app.stop();
  }
}

await shoot('gpui', new GpuiDriver());
process.exit(0);
