// Pictures of the task panel (task #175) through one task's work: ready,
// working, asking, finished and the menus, on the mock runner:
//
//   desktop/scripts/remote.sh tinker-desk --desk -- bash -c 'cd desktop && cargo build -p threadbear-gpui --features automation && cd ../features && node tools/task-panel-shots.ts /tmp/task-panel'
//
// Everything goes through the app's automation commands, none through the
// real pointer.
import fs from 'node:fs';
import path from 'node:path';
import { GpuiDriver } from '../support/gpui.ts';
import { okValue, sleep } from '../support/driver.ts';
import { ensurePerfLock } from './perf-lock.ts';

await ensurePerfLock();

const [outArg] = process.argv.slice(2);
if (!outArg) throw new Error('usage: task-panel-shots.ts <out folder>');
const out = path.resolve(outArg);
fs.mkdirSync(out, { recursive: true });
process.env.TB_MOCK_TASK_WORKSPACE = '1';

const title = 'Show the labelling count on the app icon';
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
async function mock<T>(method: string, params: Record<string, unknown>): Promise<T> {
  return JSON.parse(okValue(await app.do({ cmd: 'mock', method, params }))) as T;
}
async function threadId(): Promise<string> {
  let id: string | undefined;
  await until('the task’s thread', async () => {
    id = (await mock<{ task?: { threadIds: string[] } }>('taskByTitle', { title })).task?.threadIds[0];
    return id !== undefined;
  });
  return id!;
}
async function turnOver(id: string) {
  await until('the turn’s end', async () => (await mock<{ events: { type: string }[] }>('threadEvents', { threadId: id })).events.at(-1)?.type === 'turn.completed', 40_000);
}

await app.start();
try {
  await app.do({ cmd: 'appearance', mode: 'dark' });
  await app.do({ cmd: 'resize', w: 1500, h: 860 });
  await until('Tasks in the activity bar', async () => (await app.dump()).rails?.activity.some((b) => b.title === 'Tasks') ?? false, 30_000);
  await app.do({ cmd: 'click', tip: 'Tasks' });
  await sleep(600);
  await press('New task from anywhere');
  await app.do({ cmd: 'type', text: title, here: true });
  await app.do({ cmd: 'return' });
  await sleep(500);
  await mock('taskAutoFilled', { title, fields: { kind: 'feature', tags: ['earshot', 'ios'], due: '2026-12-26', list: 'Backlog' } });
  await press('Show No project in Tasks');
  await press(`Open task ${title}`);
  await shot('01-ready.png');
  await press('Add another field');
  await shot('02-add-field.png', false);
  await app.do({ cmd: 'escape' });
  await press('Choose the folder it starts in');
  await shot('03-folder.png', false);
  await app.do({ cmd: 'escape' });
  await press('Start work on #1 and stay here');
  await shot('04-working.png');
  const id = await threadId();
  await turnOver(id);
  await shot('05-stopped.png');
  const asks = [{ action: 'Count unlabelled people, or unlabelled conversations?', options: ['People', 'Conversations'], optionNotes: ['Fewer, bigger numbers', 'Matches the list in the app'], suggested: 0 }];
  await mock('stream', { threadId: id, text: 'One thing to settle first.', hz: 120, completed: { needs: 'you', asks } });
  await until('the question', async () => (await labels()).some((l) => l.startsWith('Answer “People”')));
  await shot('06-asking.png');
  await mock('taskClosing', { title, threadId: id });
  await mock('stream', { threadId: id, text: 'The icon shows the count now.', hz: 120, completed: { needs: 'nothing' } });
  await until('the finished card', async () => !(await labels()).includes('More for this task') || !(await labels()).some((l) => l.startsWith('Answer “')));
  await sleep(1500);
  await shot('07-finished.png');
  await press('More for this task');
  await shot('08-more-menu.png', false);
  await app.do({ cmd: 'escape' });
  await app.do({ cmd: 'appearance', mode: 'light' });
  await shot('09-light.png');
  await app.do({ cmd: 'resize', w: 1000, h: 760 });
  await shot('10-narrow.png');
  await press('Mark this task complete');
  await sleep(800);
  await shot('11-closed.png');
} finally {
  await app.stop();
}
