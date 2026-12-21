import { Then, When } from '@cucumber/cucumber';
import assert from 'node:assert/strict';
import { sleep } from '../support/driver.ts';
import type { ThreadbearWorld } from '../support/world.ts';

async function streamScreenshots(world: ThreadbearWorld, between: string) {
  const media = new URL('../../mock-runner/fixtures/demo-upload-resume/media/', import.meta.url);
  const text = `![Progress](${media}progress-after.png)${between}![Timings](${media}upload-times.png)`;
  const threadId = (await world.app.dump()).selection?.id;
  await world.app.do({ cmd: 'mock', method: 'stream', params: { threadId, text, hz: 60 } });
  await world.until('the finished reply', d => d.transcript.rows.some(r => r.kind === 'footer' && r.turn === 'turn_stream'));
}

When('a reply with two separate screenshots streams in', async function (this: ThreadbearWorld) {
  await streamScreenshots(this, '\n\n');
});

// One newline makes them one Markdown paragraph, which used to draw them at
// the height of a line of text.
When('a reply with two screenshots on back-to-back lines streams in', async function (this: ThreadbearWorld) {
  await streamScreenshots(this, '\n');
});

When('I click the second screenshot in the reply', async function (this: ThreadbearWorld) {
  const tip = 'Enlarge upload-times.png';
  await this.until('the second screenshot on screen', async () => {
    const labels = JSON.parse(await this.app.do({ cmd: 'labels' })) as { label: string }[];
    return labels.some(l => l.label === tip);
  });
  await this.app.do({ cmd: 'click', tip });
});

When('I click picture {int} of the row of {int} pictures', async function (this: ThreadbearWorld, number: number, count: number) {
  await this.until('a row of pictures', (d) => d.transcript.rows.some((r) => r.kind === 'images' || r.kind === 'user'));
  await sleep(300);
  await this.app.do({ cmd: 'tile', index: number - 1, count });
});

// The Swift app's own Quick Look would come over the desktop, so `viewer`
// says what a tile's click opened; in GPUI it's the real overlay.
async function viewerSays(world: ThreadbearWorld, pattern: RegExp): Promise<void> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const out = await world.app.do({ cmd: 'viewer' });
    if (pattern.test(out)) return;
    if (Date.now() > deadline) assert.fail(`viewer says "${out}", not ${pattern}`);
    await sleep(120);
  }
}

Then('the viewer shows picture {int} of {int} {string}', async function (this: ThreadbearWorld, number: number, total: number, file: string) {
  await viewerSays(this, new RegExp(`showing ${number} of ${total} .*${file.replace('.', '\\.')}$`));
});

When('I step the viewer forward', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'viewer', step: 1 });
});

When('I press Escape in the viewer', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'menu-key', key: 'escape' });
});

Then('the viewer is closed', async function (this: ThreadbearWorld) {
  await viewerSays(this, /closed/);
});

// Drawn, not just open: the overlay's label is among what the window drew.
Then('the picture viewer is on screen', async function (this: ThreadbearWorld) {
  const out = String(await this.app.do({ cmd: 'label-point', label: 'Picture viewer' }));
  assert.match(out, /^ok -?\d+ -?\d+$/, `the viewer isn't drawn: ${out}`);
});

// Where the viewer's picture is, and how far it's zoomed: "ok zoom 100% at x y".
async function viewerZoom(world: ThreadbearWorld): Promise<{ percent: number; x: number; y: number }> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const out = await world.app.do({ cmd: 'viewer', zoom: true });
    const m = /zoom (\d+)% at (-?\d+) (-?\d+)/.exec(out);
    if (m) return { percent: Number(m[1]), x: Number(m[2]), y: Number(m[3]) };
    if (Date.now() > deadline) assert.fail(`viewer says "${out}", not where its picture is`);
    await sleep(120);
  }
}

When("I pinch in on the viewer's picture", async function (this: ThreadbearWorld) {
  const { x, y } = await viewerZoom(this);
  await this.app.do({ cmd: 'pinch-at', x, y, delta: 0.15, steps: 6 });
});

When("I double-click the viewer's picture", async function (this: ThreadbearWorld) {
  const { x, y } = await viewerZoom(this);
  await this.app.do({ cmd: 'click-at', x, y, count: 2 });
});

Then("the viewer's picture is zoomed in", async function (this: ThreadbearWorld) {
  const { percent } = await viewerZoom(this);
  assert.ok(percent > 150, `zoomed to ${percent}% of fitted`);
});

Then("the viewer's picture is fitted", async function (this: ThreadbearWorld) {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const { percent } = await viewerZoom(this);
    if (percent === 100) return;
    if (Date.now() > deadline) assert.fail(`zoomed to ${percent}% of fitted, not fitted`);
    await sleep(120);
  }
});
