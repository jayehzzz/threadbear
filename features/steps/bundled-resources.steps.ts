// The bundled artwork must actually paint: an Image accessibility label
// remains even when its bytes are missing. Diagrams use rich-blocks.steps.ts.
import assert from 'node:assert/strict';
import path from 'node:path';
import { Then } from '@cucumber/cucumber';
import { sleep } from '../support/driver.ts';
import { coloursIn, readPng } from '../support/png.ts';
import { tempFolder } from '../support/temp.ts';
import type { ThreadbearWorld } from '../support/world.ts';

Then('the home-page illustration {string} is drawn', async function (this: ThreadbearWorld, label: string) {
  const file = path.join(tempFolder('threadbear-bundled-art-'), 'window.png');
  const size = /^ok \S+ ([0-9.]+)x([0-9.]+)$/.exec(String(await this.app.do({ cmd: 'window' })));
  assert.ok(size, 'the window command gives its size');
  const point = /^ok ([-0-9.]+) ([-0-9.]+)$/.exec(String(await this.app.do({ cmd: 'label-point', label })));
  assert.ok(point, `the illustration "${label}" is on screen`);

  // Retry while the image decodes. The square stays well inside either
  // illustration, away from the page's text, borders and statistics.
  const deadline = Date.now() + 15_000;
  for (;;) {
    await this.app.shot(file);
    const picture = readPng(file);
    const scale = picture.width / Number(size[1]);
    const x = Number(point[1]) * scale;
    const y = Number(point[2]) * scale;
    const colours = coloursIn(picture, Math.round(x - 60 * scale), Math.round(y - 60 * scale), Math.round(120 * scale), Math.round(120 * scale));
    if (colours > 500) return;
    assert.ok(Date.now() < deadline, `"${label}" has only ${colours} colours: its illustration wasn't drawn`);
    await sleep(120);
  }
});
