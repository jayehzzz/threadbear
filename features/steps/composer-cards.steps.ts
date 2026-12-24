import { Given, Then, When } from '@cucumber/cucumber';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { okValue, type Dump } from '../support/driver.ts';
import type { ThreadbearWorld } from '../support/world.ts';

// What the composer's dump says about the open card and its picks.
type WithCard = Dump & {
  decisions?: string[] | null;
  composer: Dump['composer'] & { card?: string[] | null; stickyCard?: string | null };
};

const cardLines = (d: Dump): string[] => (d as WithCard).composer.card ?? [];
const stickyCard = (d: Dump): string | null => (d as WithCard).composer.stickyCard ?? null;

function decisions(d: Dump): string[] {
  return (d as WithCard).decisions ?? [];
}

Then('the card in the composer says {string}', async function (this: ThreadbearWorld, heading: string) {
  await this.until(`the card saying "${heading}"`, (d) => cardLines(d)[0] === heading);
});

Then('the card in the composer asks {string}', async function (this: ThreadbearWorld, ask: string) {
  await this.until(`the card asking "${ask}"`, (d) => cardLines(d).some((l) => l.endsWith(ask)));
});

Then('the card offers the follow-up {string}', async function (this: ThreadbearWorld, followUp: string) {
  await this.until(`the card offering "${followUp}"`, (d) => cardLines(d).some((l) => l.includes(followUp)));
});

Then('the follow-up {string} is ticked', async function (this: ThreadbearWorld, followUp: string) {
  await this.until(`"${followUp}" ticked`, (d) => cardLines(d).some((l) => l.startsWith('[x] ') && l.includes(followUp)));
});

Then("the follow-up {string} isn't ticked", async function (this: ThreadbearWorld, followUp: string) {
  await this.until(`"${followUp}" not ticked`, (d) => cardLines(d).some((l) => l.startsWith('[ ] ') && l.includes(followUp)));
});

When('I pick answer {int} of ask {int} on the card', async function (this: ThreadbearWorld, choice: number, ask: number) {
  await this.app.do({ cmd: 'decide', pick: `${ask}:${choice}` });
});

When('I write {string} as my own answer to ask {int}', async function (this: ThreadbearWorld, words: string, ask: number) {
  await this.app.do({ cmd: 'decide', write: `${ask}:${words}` });
});

// A click in the box, through the window's hit testing as a real one goes,
// so whatever's under it (the composer around it) has its say too.
When('I click into the Something else box of ask {int}', async function (this: ThreadbearWorld, ask: number) {
  const point = await this.app.do({ cmd: 'decide', boxPoint: ask });
  const [, x, y] = point.trim().split(/\s+/);
  assert.ok(x && y, point);
  await this.app.do({ cmd: 'click-at', x: Number(x), y: Number(y) });
});

// The same click through AppKit, as a person's arrives (the Mac only).
When('I click into the Something else box of ask {int} through AppKit', async function (this: ThreadbearWorld, ask: number) {
  const point = await this.app.do({ cmd: 'decide', boxPoint: ask });
  const [, x, y] = point.trim().split(/\s+/);
  assert.ok(x && y, point);
  await this.app.do({ cmd: 'native-click', x: Number(x), y: Number(y) });
});

When('I press Backspace {int} times on the keyboard', async function (this: ThreadbearWorld, times: number) {
  await this.app.do({ cmd: 'native-keys', text: '\u007f'.repeat(times) });
});

// Wherever the cursor is, not the message box first.
When('I type {string} where the cursor is', async function (this: ThreadbearWorld, text: string) {
  await this.app.do({ cmd: 'type', text, here: true });
});

When('I send my picks', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'decide', send: true });
});

Then('the decision shows {string} with {string}', async function (this: ThreadbearWorld, label: string, note: string) {
  await this.until(`the description under "${label}"`, (d) => decisions(d).some((line) => line.includes(`${label} (${note})`)));
});

Then('ask {int} on the card is answered {string}', async function (this: ThreadbearWorld, ask: number, answer: string) {
  await this.until(`ask ${ask} answered "${answer}"`, (d) => decisions(d).some((l) => l.includes(`${ask}. `) && l.endsWith(`-> ${answer}`)));
});

async function openCardRow(world: ThreadbearWorld): Promise<string> {
  const d = await world.app.dump();
  const row = d.transcript.rows.find((r) => r.kind === 'asks');
  assert.ok(row, 'no card row in the transcript');
  return row.id;
}

When('I press {string} on the card', async function (this: ThreadbearWorld, action: string) {
  await this.app.do({ cmd: 'ask', row: await openCardRow(this), action });
});

// The link button over an ask's answers, as a click on it goes.
When('I press link {int} of ask {int} on the card', async function (this: ThreadbearWorld, link: number, ask: number) {
  await this.app.do({ cmd: 'ask', row: await openCardRow(this), action: `link:${ask - 1}:${link - 1}` });
});

When('I rest on link {int} of ask {int} on the card', async function (this: ThreadbearWorld, link: number, ask: number) {
  await this.app.do({ cmd: 'ask', row: await openCardRow(this), action: `peek:${ask - 1}:${link - 1}` });
});

// The link button's card, as the dump's card lines give it last.
Then('the card shows the peek {string}', async function (this: ThreadbearWorld, words: string) {
  await this.until(`the peek "${words}"`, (d) => cardLines(d).includes(`peek: ${words}`));
});

When('I tick follow-up {int} on the card', async function (this: ThreadbearWorld, number: number) {
  await this.app.do({ cmd: 'ask', row: await openCardRow(this), action: `next:${number - 1}` });
});

// A sample picture the runner can read, as sending.steps.ts has it.
const samplePicture = fileURLToPath(new URL('../support/sample.png', import.meta.url));

// What another lab's review left on the turn that answered it (docs/protocol/needs-you.md,
// "Review by another lab"), through the mock's streamed turn.
When(/^the agent there finishes a turn (another lab reviewed|without a review verdict)$/, async function (this: ThreadbearWorld, kind: string) {
  const missing = kind === 'without a review verdict';
  const d = await this.app.dump();
  const review = {
    reviewer: 'Codex (codex-1)', independent: true, rounds: 1, threadId: d.selection?.id ?? '', passed: false,
    unstructured: missing,
    findings: missing ? [] : [
      { id: 1, round: 1, severity: 'high', claim: 'Drops the session on refresh.', where: 'auth.ts:40', outcome: 'fixed', note: 'Kept it across the refresh' },
      { id: 2, round: 1, severity: 'medium', claim: 'Keeps the old token after sign-out.', outcome: 'left' },
    ],
  };
  await this.app.do({ cmd: 'mock', method: 'stream', params: { threadId: d.selection?.id, text: missing ? 'The reviewer gave no verdict.' : 'Fixed the refresh, and left the sign-out one for you.', hz: 60, completed: { needs: 'nothing', review } } });
  await this.until('the reviewed turn finished', (d) => d.selection?.status === 'idle' && d.transcript.rows.some((r) => r.kind === 'footer' && r.turn === 'turn_stream'), 20_000);
});

// A reply tall enough to scroll the open decision card out of the viewport.
When('the agent there finishes a long reply that asks for a decision', async function (this: ThreadbearWorld) {
  const d = await this.app.dump();
  const paragraphs = Array.from(
    { length: 28 },
    (_, i) => `Section ${i + 1}: Here is a detailed comparison of frame ${i * 5} showing how the matte holds up around edges, lighting changes, and motion blur across the desk clip.`,
  ).join('\n\n');
  const asks = [
    {
      action: 'Ship the depth cutout prototype?',
      options: ['Ship it', 'Keep testing', 'Leave it here'],
      optionNotes: [
        'Use the new depth matte for the next build',
        'Run one more benchmark clip first',
        'Keep the existing cutout as is',
      ],
      suggested: 0,
    },
  ];
  await this.app.do({
    cmd: 'mock',
    method: 'stream',
    params: {
      threadId: d.selection?.id,
      text: paragraphs,
      hz: 120,
      completed: { needs: 'you', asks },
    },
  });
  // The new turn's card, not the done card the thread opened with: that one is
  // on screen and idle before the stream starts (11 Dec, red on Windows).
  await this.until(
    'the long decision turn finished',
    (now) =>
      now.selection?.status === 'idle' &&
      now.transcript.rows.some((r) => r.kind === 'asks' && r.turn === 'turn_stream' && r.onScreen && (r.height ?? 0) > 40),
    20_000,
  );
});

Then('the open decision card is on screen with no sticky bar', async function (this: ThreadbearWorld) {
  await this.until(
    'the open decision card on screen with no sticky bar',
    (d) =>
      d.transcript.rows.some((r) => r.kind === 'asks' && r.onScreen && (r.height ?? 0) > 40) &&
      stickyCard(d) === null,
  );
});

// In a narrow pane the follow-ups can push the card's heading above the viewport.
When('I scroll to the top of the Done card', async function (this: ThreadbearWorld) {
  const card = await this.until('the selected thread’s Done card', (d) =>
    d.transcript.threadId === d.selection?.id && d.transcript.state === 'loaded' &&
    d.transcript.rows.findLast((row) => row.kind === 'asks' && row.text.includes('nothing needed')),
  );
  await this.app.do({ cmd: 'scroll', row: card.id, offset: 0 });
});

When('I scroll to the top of the transcript', async function (this: ThreadbearWorld) {
  const d = await this.app.dump();
  const first = d.transcript.rows[0]?.id;
  assert.ok(first, 'no rows in the transcript');
  await this.app.do({ cmd: 'scroll', row: first, offset: 0 });
});

Then('the composer shows the sticky decision bar {string}', async function (this: ThreadbearWorld, expected: string) {
  await this.until(`the sticky decision bar "${expected}"`, (d) => stickyCard(d) === expected);
});

When('I click the sticky decision bar', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'click', title: 'Jump to decision card', tip: 'Jump to decision card' });
});

// A reply tall enough to scroll the open Done card with follow-ups out of the viewport.
When('the agent there finishes a long reply that is done with follow-ups', async function (this: ThreadbearWorld) {
  const d = await this.app.dump();
  const paragraphs = Array.from(
    { length: 28 },
    (_, i) => `Update ${i + 1}: Rebuilt the demo APK with the larger Gradle heap and verified that Tiny Island, Weather, Tower, Companion and Tea Flip launch cleanly after clearing the crash guard.`,
  ).join('\n\n');
  const next = [
    'Switch the Weather app from Busselton to San Francisco',
    'Remove the stuck trivia game building on the home screen',
    'Stop briefly opened apps getting blocked after screen sleep',
  ];
  await this.app.do({
    cmd: 'mock',
    method: 'stream',
    params: {
      threadId: d.selection?.id,
      text: paragraphs,
      hz: 120,
      completed: { needs: 'nothing', next },
    },
  });
  await this.until(
    'the long done turn finished',
    (now) =>
      now.selection?.status === 'idle' &&
      now.transcript.rows.some((r) => r.kind === 'asks' && r.turn === 'turn_stream' && r.onScreen && (r.height ?? 0) > 40),
    20_000,
  );
});

When('I click the sticky done bar', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'click', title: 'Jump to done card', tip: 'Jump to done card' });
});

When('I click Archive on the sticky done bar', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'click', title: 'Archive this thread' });
});

When('I remove the picked follow-up', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'click', title: 'Remove this follow-up', tip: 'Remove this follow-up' });
});

// Another lab's review is a row of the transcript over the reply, its text
// the heading then "; #1 fixed: <claim>" a finding (RowDebug).
Then("the transcript's review line says {string}", async function (this: ThreadbearWorld, words: string) {
  await this.until(`a review line saying "${words}"`, (d) => d.transcript.rows.some((r) => r.kind === 'labReview' && r.text.includes(words)));
});

// It folds like the line of work: its findings hidden till opened.
Then("the transcript's review line is folded", async function (this: ThreadbearWorld) {
  await this.until('a folded review line', (d) => d.transcript.rows.some((r) => r.kind === 'labReview' && r.expanded === false));
});

When("I open the transcript's review line", async function (this: ThreadbearWorld) {
  const row = await this.until('a review line', (d) => d.transcript.rows.find((r) => r.kind === 'labReview'));
  await this.app.do({ cmd: 'expand', row: row.id });
});

Then("the transcript's review line is open", async function (this: ThreadbearWorld) {
  await this.until('an open review line', (d) => d.transcript.rows.some((r) => r.kind === 'labReview' && r.expanded === true));
});

Then("the card doesn't show {string}", async function (this: ThreadbearWorld, words: string) {
  const d = await this.app.dump();
  if (cardLines(d).some((l) => l.includes(words))) throw new Error(`The card shows "${words}": ${JSON.stringify(cardLines(d))}`);
});

type WithAnswers = Dump & { composer: Dump['composer'] & { answers?: string[] | null } };

Then('the box shows the picked answers {string}', async function (this: ThreadbearWorld, list: string) {
  const wanted = list.split(' | ');
  await this.until(`the picked answers ${JSON.stringify(wanted)}`, (d) => JSON.stringify((d as WithAnswers).composer.answers ?? []) === JSON.stringify(wanted));
});

Then('the box shows no picked answers', async function (this: ThreadbearWorld) {
  await this.until('no picked answers', (d) => ((d as WithAnswers).composer.answers ?? []).length === 0);
});

// The chip's ×, by its tooltip (Swift) or its name (GPUI), which are the same.
When('I take the picked answer back', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'click', title: 'Take this answer back', tip: 'Take this answer back' });
});

When('I put the picture in my own answer to ask {int}', async function (this: ThreadbearWorld, ask: number) {
  await this.app.do({ cmd: 'decide', picture: `${ask}:${samplePicture}` });
});

Then('ask {int} on the card is answered with {int} picture(s)', async function (this: ThreadbearWorld, ask: number, count: number) {
  const tail = `+${count} picture${count === 1 ? '' : 's'}`;
  await this.until(`ask ${ask} answered with ${tail}`, (d) => decisions(d).some((l) => l.includes(`${ask}. `) && l.endsWith(tail)));
});

Then('the transcript shows my message {string} with the chip {string}', async function (this: ThreadbearWorld, words: string, chip: string) {
  await this.until(`my message "${words}" with the chip "${chip}"`, (d) => d.transcript.rows.some((r) => r.kind === 'user' && r.text.startsWith(words) && (r.chips ?? []).includes(chip)));
});

// The answer's row on the card, as a click on it (both apps' `ask`).
When('I press answer {int} of ask {int} on the card', async function (this: ThreadbearWorld, choice: number, ask: number) {
  await this.app.do({ cmd: 'ask', row: await openCardRow(this), action: `pick:${ask - 1}:${choice - 1}` });
});

// Long enough for a paged card to move on to the next unanswered ask, which
// it does a beat after a pick (300 ms) so the tick shows first.
When('the card has had a moment to move on', async function () {
  await new Promise((done) => setTimeout(done, 900));
});

Then('the app beeps', async function (this: ThreadbearWorld) {
  for (let tries = 0; tries < 30; tries += 1) {
    const out = await this.app.do({ cmd: 'beeps' });
    if (Number(/ok (\d+)/.exec(out)?.[1] ?? 0) > 0) return;
    await new Promise((done) => setTimeout(done, 100));
  }
  assert.fail('no beep');
});

// The runner's loose-ends check on a thread's done card, as the summary
// brings it (mock.looseEnds): before the thread's opened, or while it is.
async function looseEnds(world: ThreadbearWorld, title: string, ends?: { kind: string; text: string }[], quiet = false) {
  await world.app.do({ cmd: 'mock', method: 'looseEnds', params: { title, ends, quiet } });
}

Given('the runner found {string} still open on {string}', async function (this: ThreadbearWorld, text: string, title: string) {
  await looseEnds(this, title, [{ kind: 'unpushed', text }]);
});

When('the runner finds {string} still open on {string}', async function (this: ThreadbearWorld, text: string, title: string) {
  await looseEnds(this, title, [{ kind: 'unlanded', text }]);
});

// Set on the runner with no thread.updated, as a check that finished while
// the app was away: only the list it reads on reconnecting has it.
When('the runner finds {string} still open on {string} without saying so', async function (this: ThreadbearWorld, text: string, title: string) {
  await looseEnds(this, title, [{ kind: 'uncommitted', text }], true);
});

When('the runner finds nothing left open on {string}', async function (this: ThreadbearWorld, title: string) {
  await looseEnds(this, title, []);
});

// A done turn whose follow-ups link a PR and another thread, as an agent
// writes them (end_turn's `next`).
When('the agent there finishes done with follow-ups linking the PR {string} and the thread {string} as {string}', async function (this: ThreadbearWorld, url: string, title: string, words: string) {
  const d = await this.app.dump();
  const other = this.thread(d, title)?.id;
  assert.ok(other, `no thread called "${title}"`);
  const next = [`Check [uploads](${url}) for reviewer comments`, `Then pick up [${words}](thread:${other})`];
  await this.app.do({ cmd: 'mock', method: 'stream', params: { threadId: d.selection?.id, text: 'Done.', hz: 120, completed: { needs: 'nothing', next } } });
  await this.until('the done card with its follow-ups', (now) => now.selection?.status === 'idle' && cardLines(now).some((l) => l.includes('Check uploads')));
});

// An open PR the runner found, as its check sends it with the chip's fields.
When('the runner finds the PR {string} unmerged on {string}', async function (this: ThreadbearWorld, url: string, title: string) {
  const number = url.split('/').pop();
  await this.app.do({ cmd: 'mock', method: 'looseEnds', params: { title, ends: [
    { kind: 'unmerged', text: `PR #${number} in app isn't merged`, url, label: `app #${number}`, after: "isn't merged" },
  ] } });
});

Then('the done card shows {string} still open', async function (this: ThreadbearWorld, words: string) {
  await this.until(`"${words}" still open on the done card`, (d) => cardLines(d).includes(`still open: ${words}`));
});

// Through the window's hit testing, as a real click goes, by the chip's words.
When('I click the chip {string} on the done card', async function (this: ThreadbearWorld, label: string) {
  await this.app.do({ cmd: 'click', title: label });
});

// A follow-up's ⋯ (A of Mike's mockups, 21 Dec 2026), clicked where it's
// drawn, through the window's hit testing, so the row under it has its say.
When('I open the menu of follow-up {int} on the card', async function (this: ThreadbearWorld, number: number) {
  let point = '';
  await this.until(`follow-up ${number}'s ⋯ on screen`, async () => {
    try {
      point = await this.app.do({ cmd: 'decide', morePoint: number });
      return true;
    } catch {
      return false;
    }
  });
  const [x, y] = okValue(point).split(/\s+/).map(Number);
  assert.ok(Number.isFinite(x) && Number.isFinite(y), point);
  await this.app.do({ cmd: 'click-at', x, y });
});

// A note's pill, clicked where it's drawn: the runner's note that a
// follow-up started a thread opens that thread (rows/note.rs).
When('I click the pill of the note starting {string}', async function (this: ThreadbearWorld, start: string) {
  const row = await this.until(`the note "${start}"`, (d) => d.transcript.rows.find((r) => r.kind === 'note' && !r.inGroup && r.text.startsWith(start)));
  let point = '';
  await this.until(`the pill of the note "${start}" on screen`, async () => {
    try {
      point = await this.app.do({ cmd: 'decide', notePoint: row.id });
      return true;
    } catch {
      return false;
    }
  });
  const [x, y] = okValue(point).split(/\s+/).map(Number);
  assert.ok(Number.isFinite(x) && Number.isFinite(y), point);
  await this.app.do({ cmd: 'click-at', x, y });
});

// The menu's items, in order, as drawn (a separator has no title).
Then("the follow-up's menu offers {string}", async function (this: ThreadbearWorld, list: string) {
  const wanted = list.split(' | ');
  let menus: string[][] = [];
  await this.until(`a menu offering ${wanted.join(', ')}`, async () => {
    menus = JSON.parse(okValue(await this.app.do({ cmd: 'context-menus' }))) as string[][];
    return menus.some((items) => JSON.stringify(items) === JSON.stringify(wanted));
  });
});

When("I choose {string} in the follow-up's menu", async function (this: ThreadbearWorld, title: string) {
  await this.until(`"${title}" in the open menu`, async () => {
    const menus = JSON.parse(okValue(await this.app.do({ cmd: 'context-menus' }))) as string[][];
    return menus.some((items) => items.includes(title));
  });
  await this.app.do({ cmd: 'click', title });
});

// Ask what this means is on for the row: the dump marks it " (?)".
const followUpLine = (d: Dump, followUp: string) => cardLines(d).find((l) => /^\[[ x]\] /.test(l) && l.includes(followUp));

Then('the follow-up {string} asks what it means', async function (this: ThreadbearWorld, followUp: string) {
  await this.until(`"${followUp}" asking what it means`, (d) => followUpLine(d, followUp)?.includes(' (?)') ?? false);
});

Then("the follow-up {string} doesn't ask what it means", async function (this: ThreadbearWorld, followUp: string) {
  await this.until(`"${followUp}" not asking what it means`, (d) => followUpLine(d, followUp)?.includes(' (?)') === false);
});

type CarryOn = { threadId?: string; index?: number; text?: string; startedThreadId?: string };

async function lastCarryOn(world: ThreadbearWorld): Promise<CarryOn | null> {
  const out = await world.app.do({ cmd: 'mock', method: 'lastCarryOn', params: {} });
  return (JSON.parse(okValue(out)) as { params?: CarryOn | null }).params ?? null;
}

Then('the runner was asked to start follow-up {int} {string} of {string} in a new thread', async function (this: ThreadbearWorld, number: number, text: string, title: string) {
  let last: CarryOn | null = null;
  await this.until('the runner asked to carry a follow-up on', async () => Boolean((last = await lastCarryOn(this))));
  const d = await this.app.dump();
  assert.deepEqual(
    { threadId: last!.threadId, index: last!.index, text: last!.text },
    { threadId: this.thread(d, title)?.id, index: number - 1, text },
  );
});

// The row's own line once the runner's made the thread ("Started in a new thread: <id>"
// in the dump, under its why).
Then('the follow-up {string} links to the thread it started', async function (this: ThreadbearWorld, followUp: string) {
  let started: string | undefined;
  await this.until('the runner to start a thread', async () => Boolean((started = (await lastCarryOn(this))?.startedThreadId)));
  await this.until(`"${followUp}" linking to its new thread`, (d) => {
    const lines = cardLines(d);
    const at = lines.findIndex((l) => /^\[[ x]\] /.test(l) && l.includes(followUp));
    return at >= 0 && lines.slice(at + 1, at + 3).includes(`    Started in a new thread: ${started}`);
  });
});

Then('the follow-up {string} links to no new thread', async function (this: ThreadbearWorld, followUp: string) {
  await this.until(`"${followUp}" with no new thread`, (d) => {
    const lines = cardLines(d);
    const at = lines.findIndex((l) => /^\[[ x]\] /.test(l) && l.includes(followUp));
    return at >= 0 && !lines.slice(at + 1, at + 3).some((l) => /^ {4}(Started in a )?new thread:/.test(l));
  });
});

Given('the runner refuses the next follow-up started in a new thread with {string}', async function (this: ThreadbearWorld, message: string) {
  await this.app.do({ cmd: 'mock', method: 'refuseCarryOn', params: { message } });
});

Given('the runner holds the next follow-up started in a new thread', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'mock', method: 'holdCarryOn', params: {} });
});

When('the runner lets the follow-up start', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'mock', method: 'releaseCarryOn', params: {} });
});

// While the runner's still making the thread ("new thread: starting").
Then('the follow-up {string} is starting in a new thread', async function (this: ThreadbearWorld, followUp: string) {
  await this.until(`"${followUp}" starting in a new thread`, (d) => {
    const lines = cardLines(d);
    const at = lines.findIndex((l) => /^\[[ x]\] /.test(l) && l.includes(followUp));
    return at >= 0 && lines.slice(at + 1, at + 3).includes('    new thread: starting');
  });
});

Then('no follow-up on the card is ticked', async function (this: ThreadbearWorld) {
  await new Promise((done) => setTimeout(done, 300));
  const lines = cardLines(await this.app.dump());
  assert.ok(lines.some((l) => l.startsWith('[ ] ')), lines.join('\n'));
  assert.ok(!lines.some((l) => l.startsWith('[x] ')), lines.join('\n'));
});

// Both apps' dump gives the done card's row as RowDebug has it: "open,
// nothing needed, Still open: <each>; <next>", under the label the card draws.
const doneRow = (d: Dump) => d.transcript.rows.find((r) => r.kind === 'asks' && r.text.includes('nothing needed'))?.text ?? '';

Then('the done card lists {string} as still open', async function (this: ThreadbearWorld, text: string) {
  await this.until(`"${text}" still open on the done card`, (d) => /Still open: .*/.exec(doneRow(d))?.[0].includes(text) ?? false);
});

Then('the done card lists nothing as still open', async function (this: ThreadbearWorld) {
  await this.until('nothing still open on the done card', (d) => doneRow(d).includes('Still open: none'));
});

// What the runner got with the archive: the verdict, or "" for none.
Then('the runner was told I archived {string} as {string}', async function (this: ThreadbearWorld, title: string, verdict: string) {
  type Archived = { threadId?: string; verdict?: string | null };
  let last: Archived | null = null;
  for (let tries = 0; tries < 50 && !last; tries += 1) {
    const text = await this.app.do({ cmd: 'mock', method: 'lastArchive', params: {} });
    last = ((typeof text === 'string' ? JSON.parse(text) : text) as { params?: Archived }).params ?? null;
    if (!last) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const d = await this.app.dump();
  assert.equal(last?.threadId, this.thread(d, title)?.id);
  assert.equal(last?.verdict ?? '', verdict);
});

// The done card's Archive button, by its label: Archive, or the way back
// out of Archived on a thread that's already there.
Then("the done card's button is {string}", async function (this: ThreadbearWorld, label: string) {
  await this.until('the Done card', (d) => d.composer.card?.[0] === 'Done');
  const others = ['Archive this thread', 'Unarchive this thread'].filter((l) => l !== label);
  let seen: string[] = [];
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const labels = JSON.parse(await this.app.do({ cmd: 'labels' })) as { label: string }[];
    seen = labels.map((control) => control.label);
    if (seen.includes(label) && !others.some((l) => seen.includes(l))) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.fail(`the done card's button wasn't "${label}": ${seen.filter((l) => l.endsWith('this thread')).join(', ')}`);
});

// Called once the card's heading has changed, so the button had its turn to go.
Then('the done card has no Archive button', async function (this: ThreadbearWorld) {
  let seen: string[] = [];
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const labels = JSON.parse(await this.app.do({ cmd: 'labels' })) as { label: string }[];
    seen = labels.map((control) => control.label);
    if (seen.length && !seen.includes('Archive this thread')) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.fail(`the done card still has "Archive this thread"`);
});

When('the next turn asks about the beta group again before a new question', async function (this: ThreadbearWorld) {
  const { selection } = await this.app.dump();
  const asks = [
    { action: 'Check who gets the beta', why: 'My picks are in brackets:\n- Just the internal testers first? (yes)\n- Send the external group a day later? (yes)' },
    { action: 'When should the beta go out?' },
  ];
  await this.app.do({ cmd: 'mock', method: 'stream', params: {
    threadId: selection?.id, text: 'The agreement is sorted.', hz: 60, completed: { needs: 'you', asks },
  } });
});

// As the runner sends a rule card (rule-cards.ts): the whole change as one
// sentence in `action`, for an app that can't draw the parts, and the parts.
When('the next turn asks to replace one of my rules', async function (this: ThreadbearWorld) {
  const { selection } = await this.app.dump();
  const out = '- For a Slack link, run slack-read.';
  const add = '- For a Slack link, try the connector first, then slack-read.';
  const asks = [
    {
      action: `Replace this rule in your global rules: "${out}" with: "${add}"`,
      options: ['Replace', 'Skip'],
      rule: { title: 'Replace this rule in your global rules?', remove: [out], add: [add] },
    },
  ];
  await this.app.do({ cmd: 'mock', method: 'stream', params: {
    threadId: selection?.id, text: 'That rule is out of date.', hz: 60, completed: { needs: 'you', asks },
  } });
});

const ruleLine = (kind: 'rule' | 'out' | 'in', words: string) => (d: Dump) => decisions(d).some((l) => l.trim() === `${kind}: ${words}`);

Then('the rule card asks {string}', async function (this: ThreadbearWorld, title: string) {
  await this.until(`the rule card asking "${title}"`, ruleLine('rule', title));
});

Then('the rule card takes out {string}', async function (this: ThreadbearWorld, line: string) {
  await this.until(`the rule card taking out "${line}"`, ruleLine('out', line));
});

Then('the rule card puts in {string}', async function (this: ThreadbearWorld, line: string) {
  await this.until(`the rule card putting in "${line}"`, ruleLine('in', line));
});
