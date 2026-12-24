// Pictures of Ask librarian in the task panel: the box as it opens, an answer
// with its buttons, a merge, a change with Undo, and one it couldn't answer,
// on the mock runner:
//
//   desktop/scripts/remote.sh tinker-desk --desk -- bash -c 'cd desktop && cargo build -p threadbear-gpui --features automation && cd ../features && node tools/task-librarian-shots.ts /tmp/task-librarian'
//
// Everything goes through the app's automation commands, none through the
// real pointer.
import fs from 'node:fs';
import path from 'node:path';
import { GpuiDriver } from '../support/gpui.ts';
import { sleep } from '../support/driver.ts';
import { ensurePerfLock } from './perf-lock.ts';

await ensurePerfLock();

const [outArg] = process.argv.slice(2);
if (!outArg) throw new Error('usage: task-librarian-shots.ts <out folder>');
const out = path.resolve(outArg);
fs.mkdirSync(out, { recursive: true });
process.env.TB_MOCK_TASK_WORKSPACE = '1';

const app = new GpuiDriver();
async function until(what: string, ok: () => Promise<boolean>, ms = 15_000) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (await ok()) return;
    await sleep(100);
  }
  throw new Error(`waited for ${what}`);
}
async function labels(): Promise<string[]> {
  return (JSON.parse(await app.do({ cmd: 'labels' })) as { label: string }[]).map((l) => l.label);
}
async function press(tip: string) {
  await until(`"${tip}"`, async () => (await labels()).includes(tip));
  await app.do({ cmd: 'click', tip });
  await sleep(400);
}
async function shot(name: string, offControls = true) {
  // Off every control, so a click's tooltip doesn't sit in the picture.
  if (offControls) await app.do({ cmd: 'pointer-move', x: 500, y: 720 });
  await sleep(700);
  const file = path.join(out, name);
  await app.saveWindowShot(file);
  console.log(`saved ${file}`);
}
async function ask(text: string) {
  await app.do({ cmd: 'type', text, here: true });
  await app.do({ cmd: 'return' });
  await sleep(500);
}

await app.start();
try {
  await app.do({ cmd: 'appearance', mode: 'dark' });
  await app.do({ cmd: 'resize', w: 1500, h: 860 });
  await until('Tasks in the activity bar', async () => (await app.dump()).rails?.activity.some((b) => b.title === 'Tasks') ?? false, 30_000);
  await app.do({ cmd: 'click', tip: 'Tasks' });
  await sleep(600);
  await press('Show All tasks in Tasks');
  await press('Open task Compare SQLite and plain files');
  await shot('01-closed.png');
  await press('Ask the librarian about this task');
  await shot('02-open.png');
  await ask('Is this a duplicate?');
  await shot('03-duplicate.png');
  await press('Merge #5 into this');
  await shot('04-merged.png');
  await press('Put it back as it was');
  await ask('Put this in Ideas');
  await shot('05-changed.png');
  await ask('no room');
  await shot('06-problem.png');
  await app.do({ cmd: 'appearance', mode: 'light' });
  await shot('07-light.png');
  await app.do({ cmd: 'resize', w: 1000, h: 760 });
  await shot('08-narrow.png');
  await press('Close this (Esc)');
  await shot('09-closed-narrow.png');
} finally {
  await app.stop();
}
