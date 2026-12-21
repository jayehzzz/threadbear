// Design review entry points and lifecycle (review.feature). Reviews open in
// the pane beside their thread (review_window/pane.rs).
import { Then, When } from '@cucumber/cucumber';
import assert from 'node:assert/strict';
import type { Dump } from '../support/driver.ts';
import { clickInTranscript } from './cards.steps.ts';
import type { ThreadbearWorld } from '../support/world.ts';

type Pane = { review: string; status: string; option?: string | null; picked: string[]; showing: boolean };
const pane = (d: Dump) => (d as { reviewPane?: Pane | null }).reviewPane ?? null;

When('I press the picture of {string} on the review\'s card', async function (this: ThreadbearWorld, label: string) {
  await clickInTranscript(this, { tip: `Open the review on ${label}` });
});

When('I close the {string} review beside the thread', async function (this: ThreadbearWorld, title: string) {
  await this.until('the review beside the thread open', (d) => pane(d) !== null);
  // The × on its tab in the dock, named for what it closes.
  await this.app.do({ cmd: 'click', title: `Close ${title}` });
  await this.until('the review beside the thread closed', (d) => pane(d) === null);
});

When('I follow the link {string} in the agent\'s last reply', async function (this: ThreadbearWorld, url: string) {
  const row = await this.until('a reply from the agent', (d) => [...d.transcript.rows].reverse().find((r) => r.kind === 'assistant'));
  await this.app.do({ cmd: 'link', row: row.id, url });
});

Then('the bar over the thread says {string}', async function (this: ThreadbearWorld, words: string) {
  await this.until(`the bar over the thread saying "${words}"`, (d) => (d.header as { pendingReviews?: string | null } | undefined)?.pendingReviews === words);
});

When('I press the bar\'s {string}', async function (this: ThreadbearWorld, words: string) {
  await this.until(`the bar saying "${words}"`, (d) => (d.header as { pendingReviews?: string | null } | undefined)?.pendingReviews === words);
  await this.app.do({ cmd: 'click', tip: 'Review the options the agent made beside the thread' });
});

// The list fills from a reviews.list call after the bar's click
// (review_window.rs, toggle_pending_reviews), so the row may not be there yet
// (CI, 10 Dec): keep trying until it is.
When('I press the review {string} in the bar\'s list', async function (this: ThreadbearWorld, title: string) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      await this.app.do({ cmd: 'click', title });
      return;
    } catch (e) {
      if (!(e instanceof Error && /no button called/.test(e.message)) || Date.now() > deadline) throw e;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
});

Then('the review beside the thread is answered with {string}', async function (this: ThreadbearWorld, id: string) {
  const p = await this.until(`answered review with ${id}`, (d) => {
    const cur = pane(d);
    return cur?.status === 'answered' && cur.showing ? cur : undefined;
  }, 20_000);
  assert.ok(p.picked.includes(id), `expected ${id} in ${JSON.stringify(p.picked)}`);
});
