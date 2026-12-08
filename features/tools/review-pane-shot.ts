// Pictures of a design review beside its thread (the reviewPane experiment),
// from the real screen: its page is a native web view, which the app's own
// `screenshot` leaves out. Run on Tinker Desk's desktop, never on Mike's:
//
//   desktop/scripts/remote.sh tinker-desk --desk -- bash -c 'cd features && TB_GPUI_BIN=... node tools/review-pane-shot.ts /tmp/review-pane'
//
// Writes on.png (the agent's marks showing), off.png (the pen pressed) and
// b.png (the strip's second picture pressed) to the folder named.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GpuiDriver } from '../support/gpui.ts';
import { sleep, type Dump } from '../support/driver.ts';
import { assertOwnScreen, mainWindow, recording } from './real-screen.ts';

const out = path.resolve(process.argv[2] ?? '/tmp/review-pane');
fs.mkdirSync(out, { recursive: true });
if (os.hostname().split('.')[0] !== 'tinker-desk') throw new Error('Run through remote.sh tinker-desk --desk; this brings a window to the front');
if (recording()) throw new Error('Another job is recording this desktop');
assertOwnScreen();
process.env.TB_MOCK_REVIEW_PANE = '1';
process.env.TB_MOCK_REVIEW_NOTES = '1';

type Pane = { option?: string | null; marks: boolean; showing: boolean };
const pane = (d: Dump) => (d as { reviewPane?: Pane | null }).reviewPane ?? null;
const app = new GpuiDriver();
async function until(test: (d: Dump) => boolean, label: string): Promise<void> {
  const end = Date.now() + 30_000;
  let last: Dump | undefined;
  while (Date.now() < end) {
    last = await app.dump();
    if (test(last)) return;
    await sleep(150);
  }
  throw new Error(`Timed out: ${label}; the pane was ${JSON.stringify(last && pane(last))}`);
}
async function shot(name: string): Promise<void> {
  assertOwnScreen();
  await app.do({ cmd: 'front' });
  // The page's pictures and a live page's first paint.
  await sleep(2500);
  assert.ok(app.pid, 'the app is running');
  const w = mainWindow(app.pid);
  assertOwnScreen();
  execFileSync('screencapture', ['-x', '-o', '-l', String(w.id), path.join(out, name)]);
  console.log(`saved ${path.join(out, name)}`);
}

await app.start();
try {
  let thread = '';
  await until((d) => {
    thread = d.sidebar.sections.flatMap((s) => s.threads).find((t) => t.title === 'Compare account picker designs')?.id ?? '';
    return !!thread;
  }, 'the demo thread');
  await app.do({ cmd: 'appearance', mode: 'dark' });
  await app.do({ cmd: 'resize', w: 1440, h: 900 });
  await app.do({ cmd: 'open', id: thread });
  await until((d) => d.transcript.state === 'loaded' && d.selection?.id === thread, 'the thread open');
  for (let i = 0; ; i += 1) {
    try {
      await app.do({ cmd: 'click', title: 'Compare 4 images' });
      break;
    } catch (e) {
      if (i > 40) throw e;
      await sleep(250);
    }
  }
  await until((d) => pane(d)?.option === 'A' && pane(d)?.showing === true, 'the review beside the thread');
  await shot('on.png');
  await app.do({ cmd: 'click', tip: "Hide the agent's marks. One still shows while you point at its note" });
  await until((d) => pane(d)?.marks === false, 'the marks hidden');
  await shot('off.png');
  await app.do({ cmd: 'click', tip: 'Show B · One picker' });
  await until((d) => pane(d)?.option === 'B', 'option B on show');
  await shot('b.png');
} finally {
  await app.stop();
}
