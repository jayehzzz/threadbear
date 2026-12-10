import { Then, When } from '@cucumber/cucumber';
import assert from 'node:assert/strict';
import path from 'node:path';
import { coloursIn, readPng } from '../support/png.ts';
import { tempFolder } from '../support/temp.ts';
import type { ThreadbearWorld } from '../support/world.ts';

When('I give that thread a Convex panel', async function (this: ThreadbearWorld) {
  const id = (await this.app.dump()).selection?.id;
  assert.ok(id);
  await this.app.do({ cmd: 'mock', method: 'convexPanel', params: { threadId: id } });
  await this.until('the Convex panel', (d) => (d as unknown as { panels?: { items?: { id: string }[] } }).panels?.items?.some((p) => p.id === 'convex.dashboard'));
});

When('I select the production deployment through the script', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'convex', deployment: 'busy-bear-456' });
});

Then('the script reports the production Convex dashboard', async function (this: ThreadbearWorld) {
  const result = await this.app.do({ cmd: 'convex' });
  assert.match(String(result), /^ok busy-bear-456 browser=https:\/\/dashboard\.convex\.dev\//);
});

Then('the script refuses an unknown deployment', async function (this: ThreadbearWorld) {
  await assert.rejects(this.app.do({ cmd: 'convex', deployment: 'not-offered-000' }), /unknown deployment/);
  assert.match(String(await this.app.do({ cmd: 'convex' })), /^ok busy-bear-456 /);
});

When('I size the preview window to {int} by {int}', async function (this: ThreadbearWorld, width: number, height: number) {
  await this.app.do({ cmd: 'size', w: width, h: height });
});

Then('the script reports a window id and size {int} by {int}', async function (this: ThreadbearWorld, width: number, height: number) {
  // GPUI's Mac resize lands on a later turn of the main loop, so a read
  // straight after can still see the old size (once in 40 runs, 9 Dec).
  const want = new RegExp('^ok [0-9]+ ' + width + 'x' + height + '$');
  const deadline = Date.now() + 5_000;
  let result = String(await this.app.do({ cmd: 'window' }));
  while (!want.test(result) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 120));
    result = String(await this.app.do({ cmd: 'window' }));
  }
  assert.match(result, want);
});

When('I click Librarian by its coordinates', async function (this: ThreadbearWorld) {
  const result = await this.app.do({ cmd: 'label-point', label: 'Librarian', prefix: true });
  const match = /^ok ([-0-9.]+) ([-0-9.]+)$/.exec(String(result));
  assert.ok(match, String(result));
  await this.app.do({ cmd: 'point', x: Number(match[1]), y: Number(match[2]) });
});

When('I prepare anonymous logins with {int} percent room', async function (this: ThreadbearWorld, percent: number) {
  await this.app.do({ cmd: 'account-ids' });
  await this.app.do({ cmd: 'room', percent });
});

Then('the screenshot logins have anonymous names and {int} percent room', async function (this: ThreadbearWorld, percent: number) {
  const usage = await this.app.do({ cmd: 'usage' });
  const text = typeof usage === 'string' ? usage : JSON.stringify(usage);
  assert.ok(!text.includes('@'), text);
  assert.ok(text.includes(`${percent}%`), text);
});

Then('the script can read the streaming text', async function (this: ThreadbearWorld) {
  const result = await this.app.do({ cmd: 'streaming' });
  const text = typeof result === 'string' ? result.replace(/^ok /, '') : JSON.stringify(result);
  assert.equal(typeof JSON.parse(text), 'object');
});

Then("the script can copy a row's debug information", async function (this: ThreadbearWorld) {
  const dump = await this.app.dump();
  const row = dump.transcript.rows[0];
  assert.ok(row);
  const result = await this.app.do({ cmd: 'debug-info', row: row.id });
  assert.ok(String(result).includes(row.id), String(result));
});

// No dump or label-point before the shot: each draws a frame, which would
// move the panel along and hide what the shot itself does.
let shotFile = '';
When('I take a screenshot straight away', async function (this: ThreadbearWorld) {
  shotFile = path.join(tempFolder('threadbear-shot-'), 'window.png');
  await this.app.shot(shotFile);
});

Then('the screenshot shows the Usage tile {string} drawn where the panel has it', async function (this: ThreadbearWorld, label: string) {
  const picture = readPng(shotFile);
  const size = /^ok \S+ ([0-9.]+)x([0-9.]+)$/.exec(String(await this.app.do({ cmd: 'window' })));
  assert.ok(size, 'the window command gives its size');
  const scale = picture.width / Number(size[1]);
  const point = /^ok ([-0-9.]+) ([-0-9.]+)$/.exec(String(await this.app.do({ cmd: 'label-point', label, prefix: true })));
  assert.ok(point, `"${label}" is in the panel`);
  const [x, y] = [Number(point[1]) * scale, Number(point[2]) * scale];
  // Words drawn there have many shades (antialiased edges); a panel not
  // drawn yet, or another one's empty space, has one or two.
  const colours = coloursIn(picture, Math.round(x - 40 * scale), Math.round(y - 8 * scale), Math.round(80 * scale), Math.round(16 * scale));
  assert.ok(colours > 8, `the shot has ${colours} colours where "${label}" is, so it wasn't drawn there (${shotFile})`);
});
