// Pictures of the Tasks page's status groups and Needs you badge, on the
// mock runner:
//
//   desktop/scripts/remote.sh tinker-desk --desk -- bash -c 'cd desktop && cargo build -p threadbear-gpui --features automation && cd ../features && node tools/task-status-shots.ts /tmp/task-status'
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
if (!outArg) throw new Error('usage: task-status-shots.ts <out folder>');
const out = path.resolve(outArg);
fs.mkdirSync(out, { recursive: true });
process.env.TB_MOCK_TASK_WORKSPACE = '1';

// Saved through the New task box, then given a list as a pick would.
const added: [string, Record<string, unknown>][] = [
  ['Which icon should ship?', { list: 'Up next', priority: 'high' }],
  ['Write down the tea order', {}],
  ['An idea for later', { list: 'Backlog', priority: 'low' }],
];

const app = new GpuiDriver();
async function labels(): Promise<string[]> {
  return (JSON.parse(await app.do({ cmd: 'labels' })) as { label: string }[]).map((l) => l.label);
}
async function press(tip: string) {
  for (const end = Date.now() + 15_000; !(await labels()).includes(tip); await sleep(100)) {
    if (Date.now() > end) throw new Error(`waited for "${tip}"`);
  }
  await app.do({ cmd: 'click', tip });
  await sleep(400);
}
async function choose(title: string) {
  await app.do({ cmd: 'menu-popover', click: title });
  await sleep(400);
}
async function shot(name: string, offControls = true) {
  if (offControls) await app.do({ cmd: 'pointer-move', x: 1000, y: 720 });
  await sleep(800);
  const file = path.join(out, name);
  await app.saveWindowShot(file);
  console.log(`saved ${file}`);
}

await app.start();
try {
  await app.do({ cmd: 'appearance', mode: 'dark' });
  await app.do({ cmd: 'resize', w: 1500, h: 860 });
  await press('Tasks');
  for (const [title, fields] of added) {
    await press('New task from anywhere');
    await app.do({ cmd: 'type', text: title, here: true });
    await app.do({ cmd: 'return' });
    await sleep(500);
    await app.do({ cmd: 'mock', method: 'taskAutoFilled', params: { title, fields } });
  }
  await press('Group tasks');
  await choose('Status');
  await shot('01-list.png');
  // Two moments apart: the ring has turned.
  await sleep(300);
  await shot('02-list-later.png');
  await press('Show in columns');
  await shot('03-columns.png');
  await press('Show as a list');
  await press('Show Backlog in Tasks');
  await press('Remove List is Backlog');
  await press('Choose which status it shows');
  await choose('Backlog');
  await choose('In progress');
  await shot('04-filter-menu.png', false);
  await app.do({ cmd: 'escape' });
  await press('Show Needs you in Tasks');
  await shot('05-needs-you.png');
  await press('Show All tasks in Tasks');
  await press('Open task Make uploads resume after a crash');
  await shot('06-drawer.png');
  await press('Open task Pick a sidebar layout for tasks');
  await shot('06b-drawer-question.png');
  await press('Open task An idea for later');
  await press('Change task status');
  await shot('07-status-menu.png', false);
  await app.do({ cmd: 'escape' });
  await press('Close task details (Esc)');
  await app.do({ cmd: 'appearance', mode: 'light' });
  await shot('08-light.png');
} finally {
  await app.stop();
}
