import { Then, When } from '@cucumber/cucumber';
import assert from 'node:assert/strict';
import { okValue } from '../support/driver.ts';
import type { ThreadbearWorld } from '../support/world.ts';

const reply = '| Choice | Time |\n|---|---|\n| First | 2 min |\n| Second | 5 min |\n\n- First item\n- Second item\n- Third item';
const wideReply = [
  'Prose stays in the reading column so paragraphs stay comfortable to scan across a wide window.',
  '',
  '| Surface | Instructions | Coordinators | Memory | Background | Approvals | Panels | Offline |',
  '|---|---|---|---|---|---|---|---|',
  '| Mac Desktop | Global + project + repo | Full desk & helpers | Project notes + archive | Schedules + checks | Inline card + badge | Patches, web, canvas | Local cache |',
  '| iPhone App | Read-only mirror | Status + approve | Pocket + notes | Push on finish | Native card + push | Highlights sheet | Pocket deck |',
  '',
  '| Short | Note |',
  '|---|---|',
  '| Prose | 780 pt |',
].join('\n');
type Line = {text: string; x: number; y: number; w: number; h: number};
let originalWidth: number;
async function lines(world: ThreadbearWorld): Promise<Line[]> {
  const row = [...(await world.app.dump()).transcript.rows].reverse().find(r => r.kind === 'assistant' && r.turn === 'turn_stream');
  assert.ok(row, 'the completed table reply');
  return JSON.parse(okValue(await world.app.do({cmd: 'text-lines', row: row.id}))) as Line[];
}
function tableWidth(drawn: Line[]): number {
  const cells = drawn.filter(l => ['Choice', 'Time', 'First', 'Second', '2 min', '5 min'].includes(l.text.trim()));
  assert.equal(cells.length, 6, 'all table cells are drawn');
  return Math.max(...cells.map(l => l.x + l.w)) - Math.min(...cells.map(l => l.x));
}
When('a reply with a short table and a list streams in', async function (this: ThreadbearWorld) {
  const threadId = (await this.app.dump()).selection?.id;
  await this.app.do({cmd: 'mock', method: 'stream', params: {threadId, text: reply, hz: 60}});
  await this.until('the finished table reply', d => d.transcript.rows.some(r => r.kind === 'footer' && r.turn === 'turn_stream'));
});
Then('the short table has a compact width', async function (this: ThreadbearWorld) {
  originalWidth = tableWidth(await lines(this));
  assert.ok(originalWidth > 50 && originalWidth < 320, `short table width: ${originalWidth}`);
});
When('I widen the window around the short table', async function (this: ThreadbearWorld) {
  await this.app.do({cmd: 'resize', w: 1420, h: 900});
});
Then('the short table keeps its width', async function (this: ThreadbearWorld) {
  assert.ok(Math.abs(tableWidth(await lines(this)) - originalWidth) <= 1);
});
Then('the list items have six points between their lines', async function (this: ThreadbearWorld) {
  const drawn = await lines(this);
  const a = drawn.find(l => l.text.trim() === 'First item');
  const b = drawn.find(l => l.text.trim() === 'Second item');
  assert.ok(a && b, 'both list items are drawn');
  const gap = b.y - (a.y + a.h);
  assert.ok(Math.abs(gap - 6) <= 1, `list gap: ${gap}`);
});
When('I make the window wide enough for table breakout', async function (this: ThreadbearWorld) {
  await this.app.do({cmd: 'panel', show: false});
  await this.app.do({cmd: 'resize', w: 1420, h: 900});
});
When('I narrow the window around the wide table', async function (this: ThreadbearWorld) {
  await this.app.do({cmd: 'panel', show: true});
  await this.app.do({cmd: 'resize', w: 1320, h: 900});
});
When('a reply with prose, a wide table and a short table streams in', async function (this: ThreadbearWorld) {
  const threadId = (await this.app.dump()).selection?.id;
  await this.app.do({cmd: 'mock', method: 'stream', params: {threadId, text: wideReply, hz: 60}});
  await this.until('the finished wide table reply', d => d.transcript.rows.some(r => r.kind === 'footer' && r.turn === 'turn_stream'));
});
Then('the wide table extends past both sides of the prose while the short table stays aligned', async function (this: ThreadbearWorld) {
  const drawn = await lines(this);
  const prose = drawn.find(l => l.text.includes('Prose stays in the reading column'));
  const firstCol = drawn.find(l => l.text.trim() === 'Surface');
  const lastCol = drawn.find(l => l.text.trim() === 'Offline');
  const shortCol = drawn.find(l => l.text.trim() === 'Short');
  assert.ok(prose && firstCol && lastCol && shortCol, `expected prose and table cells in ${JSON.stringify(drawn)}`);
  const proseRight = prose.x + prose.w;
  const wideRight = lastCol.x + lastCol.w;
  assert.ok(firstCol.x < prose.x - 10, `wide table left (${firstCol.x}) should break out left of prose (${prose.x})`);
  assert.ok(wideRight > proseRight + 10, `wide table right (${wideRight}) should break out right of prose (${proseRight})`);
  const proseMid = prose.x + prose.w / 2;
  const wideMid = (firstCol.x + wideRight) / 2;
  assert.ok(Math.abs(wideMid - proseMid) <= 40, `wide table should be centred symmetrically around prose: wideMid=${wideMid}, proseMid=${proseMid}`);
  assert.ok(Math.abs(shortCol.x - prose.x) <= 20, `short table (${shortCol.x}) should stay aligned with prose (${prose.x})`);
});
Then('the wide table keeps its headers on one line and overflows sideways instead of crushing them', async function (this: ThreadbearWorld) {
  const drawn = await lines(this);
  const instructions = drawn.find(l => l.text.trim() === 'Instructions');
  const coordinators = drawn.find(l => l.text.trim() === 'Coordinators');
  assert.ok(instructions && coordinators, `expected unbroken headers in ${JSON.stringify(drawn)}`);
  assert.ok(instructions.h <= 28, `Instructions header should stay on one line, got h=${instructions.h}`);
  assert.ok(coordinators.h <= 28, `Coordinators header should stay on one line, got h=${coordinators.h}`);
  assert.ok(!drawn.some(l => l.text.trim() === 'Offline'), `trailing column should sit outside the narrow scroll viewport instead of crushing the table`);
});
let tableSwipeReply = '';
let surfaceXBeforeSwipe: number | undefined;
When('I swipe sideways over the wide table to reveal its trailing columns', async function (this: ThreadbearWorld) {
  const drawn = await lines(this);
  const cell = drawn.find(l => l.text.trim() === 'Instructions');
  assert.ok(cell, `expected Instructions header to aim swipe at in ${JSON.stringify(drawn)}`);
  surfaceXBeforeSwipe = drawn.find(l => l.text.trim() === 'Surface')?.x;
  const x = Math.round(cell.x + cell.w / 2);
  const y = Math.round(cell.y + cell.h / 2);
  tableSwipeReply = okValue(await this.app.do({cmd: 'page-swipe', dx: -600, dy: 0, steps: 12, x, y}));
});
Then('the wide table scrolls sideways to show its trailing column without starting a page swipe', async function (this: ThreadbearWorld) {
  assert.ok(tableSwipeReply.includes('no swipe'), `swiping an overflowing table should not start a page swipe, got: ${tableSwipeReply}`);
  const drawn = await lines(this);
  const offline = drawn.find(l => l.text.trim() === 'Offline');
  assert.ok(offline && offline.w >= 30, `expected trailing Offline column fully in view after horizontal swipe in ${JSON.stringify(drawn)}`);
  const surfaceAfter = drawn.find(l => l.text.trim() === 'Surface');
  if (surfaceXBeforeSwipe !== undefined && surfaceAfter) {
    assert.ok(surfaceAfter.x < surfaceXBeforeSwipe - 50, `expected table to scroll left (Surface ${surfaceXBeforeSwipe} -> ${surfaceAfter.x})`);
  }
});
let surfaceXBeforeMiddleDrag: number | undefined;
When('I hold the middle mouse button over the wide table and drag right', async function (this: ThreadbearWorld) {
  const drawn = await lines(this);
  const cell = drawn.find(l => l.text.trim() === 'Offline');
  assert.ok(cell, `expected the Offline header in view to drag from in ${JSON.stringify(drawn)}`);
  surfaceXBeforeMiddleDrag = drawn.find(l => l.text.trim() === 'Surface')?.x;
  // Drag across the table's own visible width, from its leftmost visible
  // header to the trailing one, so both ends stay inside the window (Offline
  // sits at the pane's right edge; a fixed +400 ran off a Windows window).
  // Repeat until the first column is back, as one width may not be enough.
  for (let i = 0; i < 4; i++) {
    const now = await lines(this);
    if (now.some(l => l.text.trim() === 'Surface' && l.w >= 30)) break;
    const right = now.find(l => l.text.trim() === 'Offline') ?? cell;
    const row = now.filter(l => Math.abs(l.y - right.y) <= 4 && l.w > 0);
    const left = row.reduce((a, b) => (b.x < a.x ? b : a), right);
    const y = Math.round(right.y + right.h / 2);
    // The leftmost header may be clipped on its left; its right end is in view.
    const x = Math.round(left.x + left.w - 4);
    const toX = Math.round(right.x + right.w - 4);
    assert.ok(toX - x >= 50, `expected room to drag across the table header row in ${JSON.stringify(now)}`);
    okValue(await this.app.do({cmd: 'point', button: 'middle', x, y, toX, toY: y}));
  }
});
Then('the wide table scrolls back to show its first column', async function (this: ThreadbearWorld) {
  const drawn = await lines(this);
  const surface = drawn.find(l => l.text.trim() === 'Surface');
  assert.ok(surface && surface.w >= 30, `expected the Surface column back in view after a middle drag in ${JSON.stringify(drawn)}`);
  if (surfaceXBeforeMiddleDrag !== undefined) {
    assert.ok(surface.x > surfaceXBeforeMiddleDrag + 50, `expected the table to scroll right (Surface ${surfaceXBeforeMiddleDrag} -> ${surface.x})`);
  }
});
